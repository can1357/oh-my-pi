/**
 * `codemode`: one JavaScript script that calls other tools in a QuickJS/WASM sandbox.
 *
 * The model writes a short script (`await tools.read({...})`, `Promise.all(...)`, loops) and only
 * the script's `text()`/returned value reaches its context; nested results never enter the
 * transcript. Nested calls go through the eval bridge (`callSessionTool`), so validation,
 * approval tiers, extension hooks, and ACP permission apply exactly as for a direct call.
 * `eval` stays the full Bun/Python power tool; `codemode` is the confined orchestrator.
 */
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { codemodeDescription } from "../codemode/catalog";
import codemodeGuide from "../prompts/tools/codemode.md" with { type: "text" };
import {
	buildCodemodeSnapshot,
	CODEMODE_TOOL_NAME,
	executeCodemode,
	type CodemodeToolDetails,
	resolveCodemodeDeadline,
	resolveCodemodeMaxToolCalls,
} from "../codemode/runtime";
import { cfgToolsMaxTimeout } from "./settings";
import type { ToolSession } from ".";

const codemodeSchema = type({
	code: type("string").describe("Raw JavaScript body of an async function. No code fence."),
});

export type CodemodeParams = typeof codemodeSchema.infer;

/** `codemode` — run one JavaScript script that calls other tools in a QuickJS sandbox. */
export class CodemodeTool implements AgentTool<typeof codemodeSchema, CodemodeToolDetails> {
	readonly name = CODEMODE_TOOL_NAME;
	readonly approval = "exec" as const;
	readonly loadMode = "essential" as const;
	readonly label = "Codemode";
	readonly strict = true;
	readonly parameters = codemodeSchema;

	readonly formatApprovalDetails = (args: unknown): string[] => {
		const code =
			args !== null && typeof args === "object" && typeof (args as CodemodeParams).code === "string"
				? (args as CodemodeParams).code
				: "";
		return [`Code:\n${code.length > 2000 ? `${code.slice(0, 2000)}…` : code}`];
	};

	readonly intent = (): string => "running a codemode script";

	get summary(): string {
		return "Run JavaScript in a sandbox that calls other tools; only the script's output reaches the context";
	}

	/**
	 * The script environment plus the catalog the prompt surface committed: the advertised
	 * snapshot, never a live recomputation, so an already-rendered description stays byte-stable
	 * when tools arrive later. The policy (deadline, ceiling, call budget) is the session's.
	 */
	get description(): string {
		const session = this.session;
		const snapshot = session?.getAdvertisedCodemodeSnapshot?.();
		return codemodeDescription(snapshot, {
			defaultSec: resolveCodemodeDeadline(session, undefined).deadlineMs / 1000,
			maxTimeout: session ? cfgToolsMaxTimeout.get(session.settings) : undefined,
			maxToolCalls: resolveCodemodeMaxToolCalls(session),
		});
	}

	/**
	 * `help://codemode/<topic>` docs follow the live catalog, unlike the frozen provider
	 * description: a tool enabled mid-session is readable at once.
	 */
	docTopics(): Record<string, string> {
		const snapshot = this.session ? buildCodemodeSnapshot(this.session) : undefined;
		return { overview: codemodeGuide, ...(snapshot?.section ? { tools: snapshot.section } : {}) };
	}

	constructor(private readonly session?: ToolSession) {}

	async execute(
		toolCallId: string,
		params: CodemodeParams,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<CodemodeToolDetails>,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<CodemodeToolDetails>> {
		if (!this.session) {
			throw new Error("codemode requires a session");
		}
		return await executeCodemode({ toolCallId, code: params.code, session: this.session, signal, onUpdate });
	}
}
