/**
 * Live external task handles, addressable by OMP's IRC bus and kill paths.
 *
 * Native agents are addressable through `AgentRef.session`; an external
 * runtime has no `AgentSession`, so this registry is the delivery seam for
 * `write agent://<id>` and `write proc://<id>/kill` while its handle lives.
 */
import type { TaskRuntimeAgentDeliveryResult, TaskRuntimeHandle } from "./types";

export interface LiveExternalAgent {
	readonly agentId: string;
	readonly runtimeId: string;
	readonly parentAgentId?: string;
	readonly handle: TaskRuntimeHandle;
	/** Deliver an OMP message into the live handle; rejects when the handle is gone. */
	deliver(
		message: { readonly from: string; readonly body: string; readonly replyTo?: string; readonly progress?: boolean },
		mode: "steer" | "aside" | "followUp",
	): Promise<TaskRuntimeAgentDeliveryResult>;
	/** Kill path: cancel any turn, then dispose and unregister. Idempotent. */
	dispose(reason?: string): Promise<void>;
}

const live = new Map<string, LiveExternalAgent>();

/** Register `entry` for the life of its handle; returns an idempotent release. */
export function registerLiveExternalAgent(entry: LiveExternalAgent): () => void {
	live.set(entry.agentId, entry);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		if (live.get(entry.agentId) === entry) live.delete(entry.agentId);
	};
}

export function getLiveExternalAgent(agentId: string): LiveExternalAgent | undefined {
	return live.get(agentId);
}

/** Test-only: drop every registered handle without running its dispose. */
export function resetLiveExternalAgentsForTests(): void {
	live.clear();
}
