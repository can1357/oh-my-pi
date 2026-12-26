import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { ToolAbortError } from "../tools/tool-errors";
import type { SessionToolsHost } from "./session-tools";

export interface PermissionHost extends Pick<SessionToolsHost, "steeringArrivalSignal" | "steeringArrivalPromote"> {
	agent: Pick<SessionToolsHost["agent"], "getInterruptMode">;
}

/**
 * Runs an ACP permission wait with the owning turn's user-steering and abort semantics. `request` gets one
 * signal that aborts on a hard abort or on a superseding user steer; either one rejects this wait.
 */
export async function requestPermissionWithSteering<T>(
	host: PermissionHost,
	signal: AbortSignal | undefined,
	context: Pick<AgentToolContext, "primarySessionToolCall" | "toolCall"> | undefined,
	request: (signal: AbortSignal) => Promise<T>,
	beforeWait?: () => void | Promise<void>,
): Promise<T> {
	if (signal?.aborted) throw new ToolAbortError("Permission request cancelled");
	type PermissionRaceResult = { kind: "permission"; outcome: T } | { kind: "aborted" } | { kind: "steered" };
	const { promise: abortPromise, resolve: resolveAbort } = Promise.withResolvers<PermissionRaceResult>();
	const onAbort = () => resolveAbort({ kind: "aborted" });
	signal?.addEventListener("abort", onAbort, { once: true });
	// A primary call also waits for its loop's batch steering signal, which aborts only once the loop's
	// interrupt policy lets a queued steer preempt the batch. Advisor, detached and direct calls have no
	// such signal for the primary queue and react to the session's user arrivals alone.
	const loopSignal = context?.primarySessionToolCall ? context.toolCall?.steeringSignal : undefined;
	const arrivalSignal = host.steeringArrivalSignal();
	const steering = new AbortController();
	const { promise: steerPromise, resolve: resolveSteer } = Promise.withResolvers<PermissionRaceResult>();
	// Only queued user steers supersede, and never in wait mode. Agent asides and IRC (which also abort
	// the loop signal) keep their queue position and inject at the next batch boundary.
	const trySupersede = (): void => {
		if (steering.signal.aborted || host.agent.getInterruptMode() === "wait") return;
		if (loopSignal && !loopSignal.aborted) return;
		if (!host.steeringArrivalPromote()) return;
		steering.abort();
		resolveSteer({ kind: "steered" });
	};
	trySupersede();
	loopSignal?.addEventListener("abort", trySupersede);
	arrivalSignal.addEventListener("abort", trySupersede);

	try {
		// The announcement may flush the journal; keep the steering window active throughout it.
		if (beforeWait) await beforeWait();
		if (steering.signal.aborted) throw new ToolAbortError("Permission request superseded by user steering");
		if (signal?.aborted) throw new ToolAbortError("Permission request cancelled");
		const requestSignal = signal ? AbortSignal.any([signal, steering.signal]) : steering.signal;
		const raced = await Promise.race([
			request(requestSignal).then(outcome => ({ kind: "permission" as const, outcome })),
			abortPromise,
			steerPromise,
		]);
		if (raced.kind === "steered") throw new ToolAbortError("Permission request superseded by user steering");
		if (raced.kind === "aborted" || signal?.aborted) throw new ToolAbortError("Permission request cancelled");
		return raced.outcome;
	} finally {
		signal?.removeEventListener("abort", onAbort);
		loopSignal?.removeEventListener("abort", trySupersede);
		arrivalSignal.removeEventListener("abort", trySupersede);
	}
}
