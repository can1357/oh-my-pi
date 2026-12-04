import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { ToolAbortError } from "../tools/tool-errors";
import type { ClientBridgePermissionOutcome } from "./client-bridge";
import type { SessionToolsHost } from "./session-tools";

type PermissionHost = Pick<
	SessionToolsHost,
	"steeringArrivalSignal" | "steeringArrivalAdmitted" | "steeringArrivalPromote" | "waitForUser"
>;

/** Runs an ACP permission wait with the owning turn's user-steering and abort semantics. */
export async function requestPermissionWithSteering(
	host: PermissionHost,
	signal: AbortSignal | undefined,
	context: AgentToolContext | undefined,
	request: (steeringSignal: AbortSignal) => Promise<ClientBridgePermissionOutcome>,
	beforeWait?: () => void | Promise<void>,
): Promise<Extract<ClientBridgePermissionOutcome, { outcome: "selected" }>> {
	if (signal?.aborted) throw new ToolAbortError("Permission request cancelled");
	type PermissionRaceResult =
		| { kind: "permission"; outcome: ClientBridgePermissionOutcome }
		| { kind: "aborted" }
		| { kind: "steered" };
	const { promise: abortPromise, resolve: resolveAbort } = Promise.withResolvers<PermissionRaceResult>();
	const onAbort = () => resolveAbort({ kind: "aborted" });
	signal?.addEventListener("abort", onAbort, { once: true });
	// The tool call's loop-owned steer signal: aborted when a
	// queued steer is detected while this batch runs, gated on
	// `interruptMode` ("wait" spares side-effecting work — the
	// dialog then simply waits, and the message injects at the
	// next boundary). Racing it instead of a session-level third
	// signal keeps the primary gate on the loop's own policy. Advisor,
	// detached and direct calls use the owning session's arrival signal:
	// their own loop signals do not observe the primary steering queue.
	const primarySteeringSignal = context?.toolCall?.steeringSignal ?? context?.permissionSteeringSignal;
	const steeringSignal = context?.primarySessionToolCall
		? (primarySteeringSignal ?? host.steeringArrivalSignal())
		: host.steeringArrivalSignal();
	// The shared promotion includes user-arrival groups only; agent-authored
	// steering stays in its original queue position. Identity avoids matching
	// an older, equal-looking message.
	const { promise: steerPromise, resolve: resolveSteer } = Promise.withResolvers<PermissionRaceResult>();
	// Only user steering may supersede the dialog. The
	// loop-owned signal aborts — once per run — for ANY queued
	// steering source (agent-authored asides, IRC interrupts
	// included), none of which the user asked to preempt
	// their own dialog, so re-check the arrival channel at
	// the loop abort and only then classify the dialog as
	// superseded. The loop's own interruptMode policy is
	// untouched: a queued non-user steer still injects at
	// the next batch boundary once the call this dialog
	// guards finishes normally.
	const userSteeringInterruptible =
		!context?.primarySessionToolCall ||
		(context.toolCall?.userSteeringInterruptible ?? context.userSteeringInterruptible) !== false;
	const userSteering = new AbortController();
	let superseded = false;
	const finishSteer = (): void => {
		host.steeringArrivalPromote();
		userSteering.abort();
		resolveSteer({ kind: "steered" });
		superseded = true;
	};
	const onLoopSteer = () => {
		if (superseded || !userSteeringInterruptible) return;
		// Only queued user arrivals supersede; promote every one in admission order.
		if ((host.steeringArrivalAdmitted()?.length ?? 0) > 0) finishSteer();
	};
	// User arrivals also wake an already-aborted cooperative signal. IRC can
	// abort that signal in wait mode, so onLoopSteer checks the batch policy.
	const arrivalSignal = host.steeringArrivalSignal();
	const onArrival = () => {
		if (superseded) return;
		if (!steeringSignal.aborted) return;
		onLoopSteer();
	};
	// Side loops observe the session queue directly; primary calls must also satisfy
	// the loop's interrupt policy, signalled by its batch steering signal.
	const canInterrupt = !context?.primarySessionToolCall || !primarySteeringSignal || steeringSignal.aborted;
	if (canInterrupt) onLoopSteer();
	if (steeringSignal.aborted) {
		onLoopSteer();
	} else {
		steeringSignal.addEventListener("abort", onLoopSteer);
	}
	if (arrivalSignal.aborted) {
		onArrival();
	} else {
		arrivalSignal.addEventListener("abort", onArrival);
	}

	try {
		// The announcement may flush the journal; keep the parked steering window active throughout it.
		if (beforeWait) await beforeWait();
		if (superseded) throw new ToolAbortError("Permission request superseded by user steering");
		if (signal?.aborted) throw new ToolAbortError("Permission request cancelled");
		const raced = await host.waitForUser(() => {
			const permissionPromise = request(userSteering.signal).then(outcome => ({
				kind: "permission" as const,
				outcome,
			}));
			return Promise.race([permissionPromise, abortPromise, steerPromise]);
		});
		if (raced.kind === "steered") throw new ToolAbortError("Permission request superseded by user steering");
		if (raced.kind === "aborted" || signal?.aborted || raced.outcome.outcome === "cancelled")
			throw new ToolAbortError("Permission request cancelled");
		return raced.outcome;
	} finally {
		signal?.removeEventListener("abort", onAbort);
		steeringSignal.removeEventListener("abort", onLoopSteer);
		arrivalSignal.removeEventListener("abort", onArrival);
	}
}
