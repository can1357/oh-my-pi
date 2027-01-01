import {
	type ProgressiveShakePlan,
	type ShakeConfig,
	type ShakeRegion,
	shakeRegionKey,
	type Tokenizer,
	type ToolResultShakeRegion,
} from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";
import { shakeCompactFooter, shakePlaceholder } from "@oh-my-pi/pi-utils/shake-text";
import type { ExtensionRunner } from "../../extensibility/extensions/runner";

interface SpotlightPlanInput {
	candidates: readonly ShakeRegion[];
	scores: ReadonlyMap<string, number>;
	config: ShakeConfig;
	tokensBefore: number;
	artifactId: string;
	query?: string;
	signal?: AbortSignal;
}

interface Candidate {
	region: ToolResultShakeRegion;
	score: number;
	elide: boolean;
	keep?: readonly number[];
}

function reject(reason: string): undefined {
	logger.warn("spotlight_plan rejected; using the built-in plan", { reason });
	return undefined;
}

/** Extensions select original lines, never replacement text, recovery links or token counts. */
function renderSelection(
	text: string,
	keep: readonly number[],
	footer: (omitted: number) => string,
): string | undefined {
	const lines = text.split("\n");
	if (keep.length >= lines.length) return;
	const output: string[] = [];
	function gap(count: number) {
		if (count > 0) output.push(`… [${count} ${count === 1 ? "line" : "lines"} omitted]`);
	}
	let previous = 0;
	for (const line of keep) {
		if (!Number.isSafeInteger(line) || line <= previous || line > lines.length) return;
		gap(line - previous - 1);
		output.push(lines[line - 1]);
		previous = line;
	}
	gap(lines.length - previous);
	output.push(footer(lines.length - keep.length));
	return output.join("\n");
}

/** A proposal replaces the entire plan or none of it. Keep live entries inside the session. */
export async function extensionSpotlightPlan(
	runner: ExtensionRunner,
	tokenizer: Tokenizer,
	input: SpotlightPlanInput,
): Promise<ProgressiveShakePlan | undefined> {
	const { config, tokensBefore, artifactId, query, signal } = input;
	const { targetTokens } = config;
	if (targetTokens === undefined || config.compactStage === false) return;
	const candidates = new Map<string, Candidate>();
	const results = [];
	for (const region of input.candidates) {
		if (region.kind !== "toolResult" || region.isError || (region.inProtectTail && !region.useless)) continue;
		const { id, message } = region.entry;
		// Preserve Shake's first stage, including useless results inside the protected tail.
		if (region.useless || region.superseded) {
			candidates.set(id, { region, score: 0, elide: true });
			continue;
		}
		if (
			message.role !== "toolResult" ||
			message.providerMetadata ||
			message.compactedAt !== undefined ||
			message.content.length !== 1
		)
			continue;
		const block = message.content[0];
		if (block.type !== "text" || block.textSignature) continue;
		const score = input.scores.get(shakeRegionKey(region));
		if (score === undefined) continue;
		candidates.set(id, { region, score, elide: false });
		results.push({
			entryId: id,
			toolCallId: region.toolCallId,
			toolName: region.toolName,
			text: region.originalText,
			tokens: region.tokens,
			score,
		});
	}
	if (!results.length) return;
	const proposal = await runner.emit({ type: "spotlight_plan", query, signal, tokensBefore, targetTokens, results });
	if (proposal === undefined) return;
	if (!Array.isArray(proposal?.selections) || !proposal.selections.length)
		return reject("expected a non-empty selections array");
	for (const pick of proposal.selections) {
		const candidate = candidates.get(pick?.entryId);
		if (!candidate || candidate.elide) return reject("unknown or ineligible entryId");
		if (candidate.keep) return reject("duplicate entryId");
		if (!Array.isArray(pick.keepLines)) return reject("expected a keepLines array");
		candidate.keep = pick.keepLines;
	}

	const items: ProgressiveShakePlan["items"] = [];
	let tokensFreed = 0;
	let toolResultsDropped = 0;
	for (const { region, score, elide, keep } of candidates.values()) {
		if (!elide && !keep) continue;
		const regionNumber = items.length + 1;
		const replacement = keep
			? renderSelection(region.originalText, keep, omitted =>
					shakeCompactFooter(omitted, region.tokens, regionNumber, artifactId),
				)
			: shakePlaceholder(region.tokens, regionNumber, artifactId);
		if (!replacement) return reject("keepLines must be an increasing proper subset of one-based line numbers");
		const replacementTokens = tokenizer.countTokens(replacement);
		if (replacementTokens >= region.tokens) {
			if (elide) continue;
			return reject("replacement saves no tokens");
		}
		if (elide) toolResultsDropped++;
		tokensFreed += region.tokens - replacementTokens;
		items.push({ region, level: elide ? "elide" : "compact", regionNumber, score, replacement, replacementTokens });
	}
	const tokensAfter = tokensBefore - tokensFreed;
	if (tokensAfter > targetTokens || tokensFreed < config.minSavings) {
		logger.debug("spotlight_plan rejected; using the built-in plan", {
			reason: tokensAfter > targetTokens ? "target exceeded" : "minimum savings not met",
			tokensAfter,
			targetTokens,
			tokensFreed,
			minSavings: config.minSavings,
		});
		return;
	}
	return {
		items,
		artifactRegions: items.map(item => item.region),
		tokensBefore,
		tokensAfter,
		tokensFreed,
		toolResultsCompacted: items.length - toolResultsDropped,
		toolResultsDropped,
		blocksCompacted: 0,
		blocksDropped: 0,
		proseCompacted: 0,
		proseDropped: 0,
		thinkingBlocksDropped: 0,
		stageReached: 2,
	};
}
