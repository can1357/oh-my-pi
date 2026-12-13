/** Backend plumbing shared by the long-term memory tools (retain, recall, reflect, memory_edit). */
import { logger, toError } from "@oh-my-pi/pi-utils";
import { isCogneeConfigured, isCogneeOperatorEnabled, loadCogneeConfig } from "../cognee/config";
import type { CogneeSessionState } from "../cognee/state";
import { isHindsightConfigured, loadHindsightConfig } from "../hindsight/config";
import type { HindsightSessionState } from "../hindsight/state";
import { cfgMemoryBackend } from "../memory-backend/settings";
import type { MnemopiBankTarget, MnemopiSessionState } from "../mnemopi/state";
import type { ToolSession } from "./registry";

/** Whether the session's memory backend serves retain/recall/reflect: Mnemopi, or a configured Hindsight/Cognee. */
export function hasRecallBackend(session: ToolSession): boolean {
	const backend = cfgMemoryBackend.get(session.settings);
	if (backend === "mnemopi") return true;
	if (backend === "cognee")
		return isCogneeOperatorEnabled(session.settings) && isCogneeConfigured(loadCogneeConfig(session.settings));
	return backend === "hindsight" && isHindsightConfigured(loadHindsightConfig(session.settings));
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

/** The session's Cognee state, or the error a tool reports when it is missing. */
export function requireCognee(session: ToolSession): CogneeSessionState {
	const state = session.getCogneeSessionState?.();
	if (!state) throw new Error("Cognee backend is not initialised for this session.");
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
