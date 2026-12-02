import type { AgentMessage, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { ToolAbortError } from "../tools/tool-errors";
import type { ClientBridgePermissionOutcome } from "./client-bridge";
import type { SessionToolsHost } from "./session-tools";

type PermissionHost = Pick<
	SessionToolsHost,
	| "agent"
	| "steeringArrivalSignal"
	| "steeringArrivalSeq"
	| "steeringArrivalAdmitted"
	| "steeringArrivalRelease"
	| "waitForUser"
>;

/** Runs an ACP permission wait with the owning turn's user-steering and abort semantics. */
export async function requestPermissionWithSteering(
	host: PermissionHost,
	signal: AbortSignal | undefined,
	context: AgentToolContext | undefined,
	request: (steeringSignal: AbortSignal) => Promise<ClientBridgePermissionOutcome>,
	beforeWait?: () => void,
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
	// signal keeps the gate on the loop's own policy. Direct
	// executors without a loop context (e.g. the Cursor bridge)
	// fall back to the session's steering-arrival signal.
	const steeringSignal = context?.toolCall?.steeringSignal ?? host.steeringArrivalSignal();
	// Park marker: only arrivals fired after this snapshot
	// belong to this dialog's supersede window — a steer
	// that fired before the dialog opened must keep its
	// natural queue position, not ride this promotion.
	const arrivalParkSeq = host.steeringArrivalSeq();
	// The message that supersedes this dialog delivers at the
	// next batch boundary ahead of older queued steers, so the
	// agent reads the question that stopped the call first —
	// the same "denying steer first" semantics as the TUI
	// approval dialog (agent.prioritizeSteering, #15642).
	// Promote exactly the group whose admission fired the
	// session arrival signal — never whatever else appeared on
	// the queue in the same window: an agent-authored steer
	// enqueued after the dialog opened does not fire it, and
	// promoting it along would deliver it first under the
	// one-at-a-time boundary, making the user's superseding
	// message wait another boundary. Identity-based promotion:
	// text matching could hit an older equal-looking steer.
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
	const finishSteer = (arrived: readonly AgentMessage[]): void => {
		const queued = new Set(host.agent.peekSteeringQueue());
		const promotable = arrived.filter(message => queued.has(message));
		if (promotable.length > 0) {
			host.agent.prioritizeSteering(promotable);
		}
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
		if (arrived.length === 0) {
			return;
		}
		finishSteer(arrived);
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
		finishSteer(arrived);
	};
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
		beforeWait?.();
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
