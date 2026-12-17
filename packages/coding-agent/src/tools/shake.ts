import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";
import shakeDescription from "../prompts/tools/shake.md" with { type: "text" };
import type { ShakeMode } from "../session/compaction";
import {
	cfgCompactionShakeToolCooldownTurns,
	cfgCompactionShakeToolEnabled,
	cfgCompactionShakeToolMinContextPercent,
} from "../session/context-settings";
import type { SessionEntry } from "../session/session-entries";
import type { ToolSession } from ".";
import { ToolError } from "./tool-errors";

type SessionManagerHandle = NonNullable<ToolSession["sessionManager"]>;

const shakeSchema = type({
	"mode?": type("'elide' | 'thinking' | 'images'").describe("what to remove; default elide"),
});

export interface ShakeToolDetails {
	requested: true;
	mode: ShakeMode;
}

/**
 * The shake a successful `shake` tool result requested; undefined for any other result. The tool is
 * `essential`, so it is never mounted as a bash tool command. The session runs the shake at the next
 * tool-loop boundary.
 */
export function shakeToolRequest(result: {
	toolName: string;
	isError?: boolean;
	details?: unknown;
}): ShakeMode | undefined {
	if (result.isError || result.toolName !== "shake" || !isRecord(result.details)) return undefined;
	return result.details.requested === true ? (result.details.mode as ShakeMode) : undefined;
}

/** Model requests since the last accepted `shake` call on `branch`, counted up to `limit`. */
function requestsSinceLastShake(branch: readonly SessionEntry[], limit: number): number {
	let requests = 0;
	for (let index = branch.length - 1; index >= 0 && requests < limit; index--) {
		const entry = branch[index]!;
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "assistant") requests++;
		else if (message.role === "toolResult" && shakeToolRequest(message)) return requests;
	}
	return limit;
}

/** Lets the model shake its own context; `compaction.shakeTool.*` gates when a call is accepted. */
export class ShakeTool implements AgentTool<typeof shakeSchema, ShakeToolDetails> {
	readonly name = "shake";
	readonly approval = "write" as const;
	readonly label = "Shake";
	readonly description = shakeDescription;
	readonly parameters = shakeSchema;
	readonly strict = false;
	readonly loadMode = "essential" as const;
	readonly summary = "Drop old tool output, thinking or images from your own context";

	constructor(
		private readonly session: ToolSession,
		private readonly manager: SessionManagerHandle,
	) {}

	/**
	 * Only a session that owns its journal gets the tool: the cooldown is read from the branch, and only the
	 * owner's turn end runs the shake. An advisor borrows the primary's journal under its own session id.
	 */
	static createIf(session: ToolSession): ShakeTool | null {
		const manager = session.sessionManager;
		const ownerId = session.getSessionId?.();
		if (!manager || !ownerId || manager.getSessionId?.() !== ownerId) return null;
		return cfgCompactionShakeToolEnabled.get(session.settings) ? new ShakeTool(session, manager) : null;
	}

	async execute(_id: string, params: typeof shakeSchema.infer): Promise<AgentToolResult<ShakeToolDetails>> {
		const settings = this.session.settings;
		const minPercent = cfgCompactionShakeToolMinContextPercent.get(settings);
		const usage = this.session.getContextUsage?.();
		if (!usage?.contextWindow) {
			throw new ToolError(
				"Shake refused: the model's context window is unknown, so context usage cannot be measured.",
			);
		}
		if (usage.percent < minPercent) {
			throw new ToolError(
				`Shake refused: context is at ${Math.round(usage.percent)}% of the window; shake is allowed from ${minPercent}%.`,
			);
		}

		const cooldown = cfgCompactionShakeToolCooldownTurns.get(settings);
		const since = requestsSinceLastShake(this.manager.getBranch(), cooldown);
		if (since < cooldown) {
			throw new ToolError(
				`Shake refused: the last shake was ${since} model request${since === 1 ? "" : "s"} ago; the next is allowed in ${cooldown - since}.`,
			);
		}

		const mode = params.mode ?? "elide";
		return {
			content: [
				{
					type: "text",
					text: `Shake (${mode}) scheduled before your next request.`,
				},
			],
			details: { requested: true, mode },
		};
	}
}
