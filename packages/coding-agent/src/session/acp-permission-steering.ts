import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { ToolAbortError } from "../tools/tool-errors";
import type { ClientBridgePermissionOutcome } from "./client-bridge";
import type { SessionToolsHost } from "./session-tools";

type PermissionHost = Pick<
	SessionToolsHost,
	| "steeringArrivalSignal"
	| "steeringArrivalSeq"
	| "steeringArrivalAdmitted"
	| "steeringArrivalPromote"
	| "steeringArrivalRelease"
	| "waitForUser"
>;

/** Runs an ACP permission wait with the owning turn's user-steering and abort semantics. */
export async function requestPermissionWithSteering(
	host: PermissionHost,
	signal: AbortSignal | undefined,
	context: AgentToolContext | undefined,
	request: (steeringSignal: AbortSignal) => Promise<ClientBridgePermissionOutcome>,
	beforeWait?: () => void | Promise<void>,
	arrivalStartSeq?: number,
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
	const steeringSignal = context?.primarySessionToolCall
		? (context.toolCall?.steeringSignal ?? host.steeringArrivalSignal())
		: host.steeringArrivalSignal();
	// Only a user arrival after this snapshot can supersede this dialog.
	// Promotion is shared across open waiters to keep their user steers in order.
	const arrivalParkSeq = host.steeringArrivalSeq();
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
	const userSteering = new AbortController();
	let superseded = false;
	const finishSteer = (since = arrivalParkSeq): void => {
		host.steeringArrivalPromote(since);
		userSteering.abort();
		resolveSteer({ kind: "steered" });
		superseded = true;
	};
	const onLoopSteer = () => {
		if (superseded) return;
		const arrived = host.steeringArrivalAdmitted(arrivalParkSeq) ?? [];
		// Empty window: agent-authored or IRC steering. Keep
		// waiting — the arrival listener below still catches a
		// user steer admitted later.
		if (arrived.length > 0) {
			finishSteer();
		} else if (
			arrivalStartSeq !== undefined &&
			(host.steeringArrivalAdmitted(arrivalStartSeq, true)?.length ?? 0) > 0
		) {
			// The user may have steered during preflight, before this waiter parked.
			finishSteer(arrivalStartSeq);
		}
	};
	// The arrival channel re-arms on every user-steering
	// admission, so it also covers the case where an
	// agent-authored steer already spent the loop's single
	// soft abort: the loop signal being aborted is the proof
	// the interruptMode policy allowed an interrupt this
	// batch, so a user steer admitted afterwards still
	// supersedes. In "wait" mode the loop signal never
	// aborts and this listener stays inert, preserving the
	// policy.
	const arrivalSignal = host.steeringArrivalSignal();
	const onArrival = () => {
		if (superseded) return;
		if (!steeringSignal.aborted) return;
		const arrived = host.steeringArrivalAdmitted(arrivalParkSeq) ?? [];
		if (arrived.length === 0) return;
		finishSteer();
	};
	// Side loops observe the session queue directly; primary calls must also satisfy
	// the loop's interrupt policy, signalled by its batch steering signal.
	const canInterrupt = !context?.primarySessionToolCall || steeringSignal.aborted;
	if (canInterrupt && (host.steeringArrivalAdmitted()?.length ?? 0) > 0) finishSteer(0);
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
		host.steeringArrivalRelease(arrivalParkSeq);
	}
}
