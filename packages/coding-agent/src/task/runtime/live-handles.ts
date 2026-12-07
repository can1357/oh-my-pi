/**
 * Live external task handles, addressable by OMP's IRC bus and kill paths.
 *
 * Native agents are addressable through `AgentRef.session`; an external
 * runtime has no `AgentSession`, so this registry is the delivery seam for
 * `write agent://<id>` and `write proc://<id>/kill` while its handle lives.
 */
import type { TaskRuntimeAgentDeliveryResult, TaskRuntimeHandle } from "./types";
import { rememberAgentOutputOwner } from "./output-owners";

export interface LiveExternalAgent {
	readonly agentId: string;
	readonly runtimeId: string;
	readonly parentAgentId?: string;
	/** Top-level session tree that owns this handle. */
	readonly sessionKey?: string;
	/** Exact spawning AgentSession; session close disposes only its own handles. */
	readonly ownerSessionKey?: string;
	/** Registry generation this handle was admitted for. */
	readonly refGeneration?: number;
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
	// The artifact outlives the handle; retain its root-session provenance so
	// `agent://` can keep denying foreign readers after retirement.
	rememberAgentOutputOwner(entry.agentId, entry.sessionKey);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		if (live.get(entry.agentId) === entry) live.delete(entry.agentId);
	};
}

export function getLiveExternalAgent(
	agentId: string,
	expected?: { readonly sessionKey?: string; readonly refGeneration?: number },
): LiveExternalAgent | undefined {
	const entry = live.get(agentId);
	if (!entry) return undefined;
	if (expected?.sessionKey !== undefined && entry.sessionKey !== expected.sessionKey) return undefined;
	if (
		expected?.refGeneration !== undefined &&
		entry.refGeneration !== undefined &&
		entry.refGeneration !== expected.refGeneration
	)
		return undefined;
	return entry;
}

/** Dispose every live external handle owned by one closing AgentSession. */
export async function disposeLiveExternalAgentsForSession(
	ownerSessionKey: string | undefined,
	reason = "Owner session closed",
): Promise<void> {
	if (!ownerSessionKey) return;
	const targets = [...live.values()].filter(entry => entry.ownerSessionKey === ownerSessionKey);
	await Promise.allSettled(targets.map(entry => entry.dispose(reason)));
	for (const entry of targets) {
		if (live.get(entry.agentId) === entry) live.delete(entry.agentId);
	}
}

/** Test-only: drop every registered handle without running its dispose. */
export function resetLiveExternalAgentsForTests(): void {
	live.clear();
}
