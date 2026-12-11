/** Backend plumbing shared by the long-term memory tools (retain, recall, reflect, memory_edit). */
import { logger, toError } from "@oh-my-pi/pi-utils";
import { isHindsightConfigured, loadHindsightConfig } from "../hindsight/config";
import type { HindsightSessionState } from "../hindsight/state";
import { cfgMemoryBackend } from "../memory-backend/settings";
import type { MnemopiBankTarget, MnemopiSessionState } from "../mnemopi/state";
import { loadOptmemConfig, type OptmemConfig } from "../optmem/config";
import type { ToolSession } from "./registry";

/**
 * Whether the session's memory backend serves retain/recall: Mnemopi, a
 * configured Hindsight, or OptMem. OptMem subagents are inert: they cannot
 * judge what the primary already knows, so they neither recall nor write.
 */
export function hasRecallBackend(session: ToolSession): boolean {
	const backend = cfgMemoryBackend.get(session.settings);
	if (backend === "mnemopi") return true;
	if (backend === "optmem") return isOptmemWriter(session);
	return backend === "hindsight" && isHindsightConfigured(loadHindsightConfig(session.settings));
}

/** Whether the backend synthesizes an answer across memories; OptMem has no `reflect`. */
export function hasReflectBackend(session: ToolSession): boolean {
	const backend = cfgMemoryBackend.get(session.settings);
	if (backend === "mnemopi") return true;
	return backend === "hindsight" && isHindsightConfigured(loadHindsightConfig(session.settings));
}

function isOptmemWriter(session: ToolSession): boolean {
	return (
		(session.taskDepth ?? 0) === 0 &&
		session.agentKind !== "sub" &&
		session.tanFork !== true &&
		session.advisor !== true
	);
}

/** Whether the session may use the OptMem tools (main sessions only). */
export function hasOptmemBackend(session: ToolSession): boolean {
	return cfgMemoryBackend.get(session.settings) === "optmem" && isOptmemWriter(session);
}

/** The active OptMem store configuration for this session. */
export function optmemConfig(session: ToolSession): OptmemConfig {
	return loadOptmemConfig(session.settings, session.settings.getAgentDir());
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
