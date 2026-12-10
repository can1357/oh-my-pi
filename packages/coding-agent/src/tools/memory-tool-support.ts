/** Backend plumbing shared by the long-term memory tools (retain, recall, reflect, memory_edit). */
import { logger, toError } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { isHindsightConfigured, loadHindsightConfig } from "../hindsight/config";
import type { HindsightSessionState } from "../hindsight/state";
import { cfgMemoryBackend } from "../memory-backend/settings";
import type { MnemopiBankTarget, MnemopiSessionState } from "../mnemopi/state";
import { isSupermemoryConfigured, loadSupermemoryConfig } from "../supermemory/config";
import type { SupermemorySessionState } from "../supermemory/state";
import type { ToolSession } from "./registry";

/**
 * Whether the session's memory backend serves retain/recall: Mnemopi, or a configured Hindsight or Supermemory.
 * Supermemory has no reflect; see {@link hasReflectBackend}.
 */
export function hasRecallBackend(session: ToolSession): boolean {
	const backend = cfgMemoryBackend.get(session.settings);
	if (backend === "mnemopi") return true;
	if (backend === "supermemory") return hasSupermemoryToolState(session);
	return backend === "hindsight" && isHindsightConfigured(loadHindsightConfig(session.settings));
}

/**
 * Whether a Supermemory state will back this session's tools. A restricted session never starts a
 * memory backend; otherwise this mirrors {@link willHaveSupermemoryState}.
 */
export function hasSupermemoryToolState(session: ToolSession): boolean {
	return (
		session.restrictToolNames !== true &&
		willHaveSupermemoryState(session.settings, session.taskDepth ?? 0, session.hasParentSupermemoryState === true)
	);
}

/**
 * Whether `supermemoryBackend.start` installs a state: a subagent aliases its parent's; otherwise only a
 * main-thread session with a configured backend owns one. A worker without a parent state stays inert.
 */
export function willHaveSupermemoryState(settings: Settings, taskDepth: number, hasParentState: boolean): boolean {
	if (taskDepth > 0 && hasParentState) return true;
	return Bun.isMainThread && isSupermemoryConfigured(loadSupermemoryConfig(settings));
}

/** Whether the session's memory backend serves reflect: Mnemopi, or a configured Hindsight. */
export function hasReflectBackend(session: ToolSession): boolean {
	return cfgMemoryBackend.get(session.settings) !== "supermemory" && hasRecallBackend(session);
}

/** The session's Supermemory state, or the error a tool reports when it is missing. */
export function requireSupermemory(session: ToolSession): SupermemorySessionState {
	const state = session.getSupermemorySessionState?.();
	if (!state) throw new Error("Supermemory backend is not initialised for this session.");
	return state;
}

/** The session's Mnemopi state, or the error a tool reports when it is missing. */
export function requireMnemopi(session: ToolSession): MnemopiSessionState {
	const state = session.getMnemopiSessionState?.();
	if (!state) throw new Error("Mnemopi backend is not initialised for this session.");
	return state;
}

/** The session's Hindsight state, or the error a tool reports when it is missing. */
export function requireHindsight(session: ToolSession): HindsightSessionState {
	const state = session.getHindsightSessionState?.();
	if (!state) throw new Error("Hindsight backend is not initialised for this session.");
	return state;
}

/** Runs a backend call, logging `<op> failed` with `fields` and rethrowing as an Error when it fails. */
export async function logFailure<T>(op: string, fields: Record<string, unknown>, run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (err) {
		logger.warn(`${op} failed`, { ...fields, error: String(err) });
		throw toError(err);
	}
}

/** Stores `content` from the `tool` tool as an extracted Mnemopi bank fact in `target` (the scoped bank when omitted). */
export function rememberToolFact(
	state: MnemopiSessionState,
	content: string,
	fact: { tool: "retain" | "learn"; importance: number; context: string | undefined },
	target: MnemopiBankTarget | undefined,
): Promise<string> {
	return state.rememberScoped(
		content,
		{
			source: `coding-agent-${fact.tool}`,
			importance: fact.importance,
			metadata: {
				session_id: state.sessionId,
				cwd: state.session.sessionManager.getCwd(),
				context: fact.context ?? null,
				tool: fact.tool,
			},
			scope: "bank",
			extract: true,
			extractEntities: true,
			veracity: "tool",
			memoryType: "fact",
		},
		target,
	);
}
