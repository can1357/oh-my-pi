import {
	type ProgressiveShakePlan,
	type ShakeConfig,
	type ShakeRegion,
	shakeRegionKey,
	type Tokenizer,
	type ToolResultShakeRegion,
} from "@oh-my-pi/pi-agent-core";
import { shakeCompactFooter } from "@oh-my-pi/pi-utils/shake-text";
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
	const eligible = new Map<string, { region: ToolResultShakeRegion; score: number }>();
	const results = [];
	for (const region of input.candidates) {
		if (region.kind !== "toolResult" || region.inProtectTail || region.isError || region.useless) continue;
		const { id, message } = region.entry;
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
		eligible.set(id, { region, score });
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
	if (
		!Array.isArray(proposal?.selections) ||
		!proposal.selections.length ||
		proposal.selections.length > eligible.size
	)
		return;
	const selections = new Map<string, readonly number[]>();
	for (const pick of proposal.selections) {
		if (!pick || !eligible.has(pick.entryId) || selections.has(pick.entryId) || !Array.isArray(pick.keepLines))
			return;
		selections.set(pick.entryId, pick.keepLines);
	}

	const items: ProgressiveShakePlan["items"] = [];
	let tokensFreed = 0;
	for (const [id, { region, score }] of eligible) {
		const keep = selections.get(id);
		if (!keep) continue;
		const regionNumber = items.length + 1;
		const replacement = renderSelection(region.originalText, keep, omitted =>
			shakeCompactFooter(omitted, region.tokens, regionNumber, artifactId),
		);
		if (!replacement) return;
		const replacementTokens = tokenizer.countTokens(replacement);
		if (replacementTokens >= region.tokens) return;
		tokensFreed += region.tokens - replacementTokens;
		items.push({ region, level: "compact", regionNumber, score, replacement, replacementTokens });
	}
	const tokensAfter = tokensBefore - tokensFreed;
	if (tokensAfter > targetTokens || tokensFreed < config.minSavings) return;
	return {
		items,
		artifactRegions: items.map(item => item.region),
		tokensBefore,
		tokensAfter,
		tokensFreed,
		toolResultsCompacted: items.length,
		toolResultsDropped: 0,
		blocksCompacted: 0,
		blocksDropped: 0,
		proseCompacted: 0,
		proseDropped: 0,
		thinkingBlocksDropped: 0,
		stageReached: 2,
	};
}
