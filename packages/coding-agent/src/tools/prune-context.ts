import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult, ToolApprovalDecision } from "@oh-my-pi/pi-agent-core";
import { formatCount, formatNumber, isRecord, prompt, spillUrl } from "@oh-my-pi/pi-utils";
import pruneContextDescription from "../prompts/tools/prune-context.md" with { type: "text" };
import type { ContextPruneInspection, PruneContextHost } from "../session/context-prune";
import type { OutputMeta } from "./output-meta-format";
import { ToolError, throwIfAborted } from "./tool-errors";
import { toolResult } from "./tool-result";

const pruneContextSchema = type({
	"mode?": type("'inspect' | 'images' | 'elide' | 'shake'").describe("inspect (default), images, elide, or shake"),
	"limit?": type("number").describe("inspect: tool results listed, default 15"),
	"keepRecent?": type("number").describe(
		"images: newest images kept, default 0; elide: recent turns minTokens never touches, default 2",
	),
	"toolCallIds?": type("string[]").describe("elide: tool call ids from inspect"),
	"minTokens?": type("number").describe("elide: also elide results of at least this many tokens outside recent turns"),
	"summary?": type("string").describe("elide: one-line note replacing the output"),
});

type PruneContextParams = typeof pruneContextSchema.infer;
type PruneContextMode = NonNullable<PruneContextParams["mode"]>;

/** Session capability the tool needs; sessions without it never get the tool. */
export interface PruneContextToolSession {
	getContextPruneHost?: () => PruneContextHost | undefined;
}

export interface PruneContextToolDetails {
	mode: PruneContextMode;
	inspection?: ContextPruneInspection;
	removed?: number;
	elided?: number;
	toolResultsDropped?: number;
	blocksDropped?: number;
	tokensFreed?: number;
	artifactId?: string;
	skippedIds?: string[];
	meta?: OutputMeta;
}

/** A whole-number argument of at least `min`, or undefined when omitted. */
function countArg(value: number | undefined, name: string, min: number): number | undefined {
	if (value === undefined) return undefined;
	if (!Number.isInteger(value) || value < min) throw new ToolError(`${name} must be an integer >= ${min}.`);
	return value;
}

function formatInspection(inspection: ContextPruneInspection): string {
	const lines = [
		`Context: ${formatCount("message", inspection.totalMessages)}, ${formatCount("image", inspection.totalImages)} (~${formatNumber(inspection.totalImageTokens)} tokens), ${formatCount("prunable tool result", inspection.prunableToolResults)}.`,
	];
	if (inspection.topToolResults.length === 0) {
		lines.push("No unprotected tool results in context.");
		return lines.join("\n");
	}
	lines.push("Heaviest tool results (toolCallId · tool · turn · tokens):");
	for (const item of inspection.topToolResults) {
		const images = item.imageCount > 0 ? ` · ${formatCount("image", item.imageCount)}` : "";
		const pruned = item.alreadyPruned ? " · pruned" : "";
		lines.push(
			`- ${item.toolCallId} · ${item.toolName} · turn ${item.turnIndex} · ${formatNumber(item.tokens)}${images}${pruned} · ${JSON.stringify(item.preview)}`,
		);
	}
	lines.push('Next: mode "elide" with toolCallIds or minTokens; mode "images" for old images.');
	return lines.join("\n");
}

export class PruneContextTool implements AgentTool<typeof pruneContextSchema, PruneContextToolDetails> {
	readonly name = "prune_context";
	readonly approval = (args: unknown): ToolApprovalDecision => {
		const mode = isRecord(args) ? args.mode : undefined;
		return mode === undefined || mode === "inspect" ? "read" : "write";
	};
	readonly label = "Prune Context";
	readonly summary = "Inspect or surgically prune stale images and bulky tool outputs from active context";
	readonly description = prompt.render(pruneContextDescription);
	readonly parameters = pruneContextSchema;
	// Strict mode marks every property required; the fields that apply differ by mode.
	readonly strict = false;
	readonly loadMode = "discoverable";
	readonly intent = (args: Partial<PruneContextParams>): string =>
		args.mode === undefined || args.mode === "inspect" ? "inspecting context" : `pruning context: ${args.mode}`;
	readonly #session: PruneContextToolSession;

	constructor(session: PruneContextToolSession) {
		this.#session = session;
	}

	static createIf(session: PruneContextToolSession): PruneContextTool | null {
		return typeof session.getContextPruneHost === "function" ? new PruneContextTool(session) : null;
	}

	async execute(
		_toolCallId: string,
		params: PruneContextParams,
		signal?: AbortSignal,
	): Promise<AgentToolResult<PruneContextToolDetails>> {
		const host = this.#session.getContextPruneHost?.();
		if (!host) throw new ToolError("Context pruning is unavailable in this session.");
		const mode = params.mode ?? "inspect";
		switch (mode) {
			case "inspect": {
				const inspection = host.inspectContext(countArg(params.limit, "limit", 1));
				return toolResult<PruneContextToolDetails>({ mode, inspection }).text(formatInspection(inspection)).done();
			}
			case "images": {
				const keepRecent = countArg(params.keepRecent, "keepRecent", 0);
				throwIfAborted(signal);
				const { removed, tokensFreed } = await host.pruneImages({ keepRecent });
				const text =
					removed === 0
						? "No images to prune."
						: `Pruned ${formatCount("image", removed)}, ~${formatNumber(tokensFreed)} tokens freed.`;
				return toolResult<PruneContextToolDetails>({ mode, removed, tokensFreed }).text(text).done();
			}
			case "elide": {
				const toolCallIds = (params.toolCallIds ?? []).map(id => id.trim()).filter(id => id.length > 0);
				const minTokens = countArg(params.minTokens, "minTokens", 1);
				if (toolCallIds.length === 0 && minTokens === undefined) {
					throw new ToolError('elide needs toolCallIds or minTokens; run mode "inspect" to find candidates.');
				}
				const keepRecentTurns = countArg(params.keepRecent, "keepRecent", 0);
				const summary = params.summary?.trim();
				throwIfAborted(signal);
				const { elided, tokensFreed, artifactId, skippedIds } = await host.elideToolResults({
					toolCallIds: toolCallIds.length > 0 ? toolCallIds : undefined,
					minTokens,
					keepRecentTurns,
					summary: summary || undefined,
				});
				const lines = [
					elided === 0
						? "No tool results elided."
						: `Elided ${formatCount("tool result", elided)}, ~${formatNumber(tokensFreed)} tokens freed.${artifactId === undefined ? "" : ` Full output: ${spillUrl(artifactId)}`}`,
				];
				if (skippedIds.length > 0) {
					lines.push(`Skipped (unknown, protected, already pruned, or too small): ${skippedIds.join(", ")}`);
				}
				return toolResult<PruneContextToolDetails>({ mode, elided, tokensFreed, artifactId, skippedIds })
					.text(lines.join("\n"))
					.done();
			}
			case "shake": {
				throwIfAborted(signal);
				const { toolResultsDropped, blocksDropped, tokensFreed, artifactId } = await host.shakeContext();
				const text =
					toolResultsDropped + blocksDropped === 0
						? "Nothing to shake."
						: `Shook ${formatCount("tool result", toolResultsDropped)} and ${formatCount("block", blocksDropped)}, ~${formatNumber(tokensFreed)} tokens freed.${artifactId === undefined ? "" : ` Recover: ${spillUrl(artifactId)}`}`;
				return toolResult<PruneContextToolDetails>({
					mode,
					toolResultsDropped,
					blocksDropped,
					tokensFreed,
					artifactId,
				})
					.text(text)
					.done();
			}
			default:
				throw new ToolError(`Unknown prune_context mode: ${String(mode)}`);
		}
	}
}
