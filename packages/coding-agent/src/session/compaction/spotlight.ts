/**
 * Spotlight-ranked contextual compaction driver (`spotlight`).
 *
 * Given a followup query (or the latest turn context when none is supplied),
 * scores candidate turns/regions via Stencil Spotlight under both a
 * followup-relevance probe and an active-state continuity probe, then feeds the
 * ranked scores into the progressive trimmer (`planProgressiveShake`) until
 * context fits under the target token budget.
 *
 * Does not require the active model's warm prompt prefix (`requiresWarmPrefix: false`),
 * so idle compaction applies it on cold resumption using the user's real followup
 * query rather than firing speculatively on an idle timer.
 *
 * When Spotlight is unavailable (no credential, offline, timeout), degrades
 * cleanly to deterministic algorithmic ranking so compaction still completes.
 */

import {
	collectAllShakeRegions,
	planProgressiveShake,
	type ProgressiveShakePlan,
	type ShakeConfig,
	type ShakeRegion,
	scoreShakeRegionsAlgorithmically,
	type SessionEntry,
	shakeRegionKey,
	type Tokenizer,
} from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";
import { DEFAULT_SPOTLIGHT_URL } from "@oh-my-pi/pi-wire";
import { cfgNoSpotlight, cfgOffline } from "../../config/auxiliary-model-policy";
import type { Settings } from "../../config/settings";
import compactFollowupProbe from "../../prompts/spotlight/compact-followup-probe.md" with { type: "text" };
import compactStateProbe from "../../prompts/spotlight/compact-state-probe.md" with { type: "text" };
import {
	isSpotlightAccessDenied,
	SpotlightError,
	type SpotlightReply,
	type SpotlightRequest,
} from "../../spotlight/client";
import { cfgSpotlightUrl } from "../../spotlight/settings";
import type { SpotlightThinking } from "../../spotlight/types";
import { peekStencilAuth } from "../../stencil/credential";
import type { AuthStorage } from "../auth-storage";
import type { CompactionDriver } from "./types";

/** Default target token budget for Spotlight contextual compaction. */
export const DEFAULT_SPOTLIGHT_COMPACT_TARGET_TOKENS = 64_000;

/**
 * Character budget across all items in one unsplit Spotlight request.
 * The deployed Spotlight backend handles up to 1,048,576 tokens natively via
 * server-side windowing + Pass-2 global calibration; 680K chars keeps JSON
 * bodies safely under the `cloud.stencil.so` 1 MiB HTTP proxy limit.
 */
const SINGLE_REQUEST_ITEMS_CHAR_BUDGET = 680_000;
const MIN_BRIEF_CHARS = 180;
const MAX_REGION_BRIEF_CHARS = 1_600;
const MAX_TURN_BRIEF_CHARS = 3_600;
/** Switch from region-level to turn-level Spotlight briefs when a multi-turn session has many regions. */
const TURN_LEVEL_MIN_TURNS = 3;
const TURN_LEVEL_MIN_REGIONS = 40;
const MAX_TASK_CHARS = 900;
const MAX_SAID_CHARS = 1_500;
const MAX_INTENT_CHARS = 1_500;
/** Weight of active-state continuity probe relative to direct followup relevance when a query is present. */
const STATE_PROBE_WEIGHT = 0.72;
/** Floor fraction of a turn's peak relevance shared with sibling regions in the same turn. */
const TURN_COHERENCE_FLOOR = 0.35;
/** Recency weight blended with Spotlight's semantic score so recent working state stays anchored without overriding strong semantic hits. */
const RECENCY_WEIGHT = 0.18;

const FOLLOWUP_PROBE = compactFollowupProbe.trimEnd();
const STATE_PROBE = compactStateProbe.trimEnd();

const HIGH_SIGNAL_LINE =
	/(?:^|\s)(?:error|fail(?:ed|ure)?|panic|exception|traceback|warn(?:ing)?)\b|^(?:@@\s|---\s|\+\+\+\s|#{1,3}\s|(?:export\s+)?(?:function|class|interface|type)\s|(?:pub\s+)?(?:fn|struct|impl|enum)\s|def\s)/i;

/** Unified {@link CompactionDriver} descriptor for Spotlight contextual compaction (`spotlight`). */
export const spotlightCompactionDriver: CompactionDriver = {
	method: "spotlight",
	requiresWarmPrefix: false,
	canRun: ({ spotlightAvailable }) => spotlightAvailable !== false,
};

/**
 * Whether `cause` from a failed Spotlight ranking means the user lacks Stencil
 * auth, Spotlight privileges, or policy permission (as opposed to a transient
 * network/timeout failure).
 */
export function isSpotlightUnavailableCause(cause: string | undefined): boolean {
	return (
		cause === "no_credential" ||
		cause === "waitlisted" ||
		cause === "forbidden" ||
		cause === "policy" ||
		cause === "http_401" ||
		cause === "http_403"
	);
}

/**
 * Whether Spotlight compaction can run for this session without hitting the network:
 * permitted by `models.noSpotlight` / `models.offline` policy, backed by a Stencil
 * credential (`STENCIL_API_KEY`, `authStorage`, or Tern), and not currently under
 * a 403 `waitlisted`/`forbidden` denial for that account.
 */
export function isSpotlightCompactionAvailable(
	settings: Settings,
	authStorage?: AuthStorage,
	sessionProvider?: string,
	env: Record<string, string | undefined> = process.env,
): boolean {
	const url = cfgSpotlightUrl.get(settings);
	const allowed =
		(!cfgNoSpotlight.get(settings) && !cfgOffline.get(settings)) ||
		(url === DEFAULT_SPOTLIGHT_URL && sessionProvider === "stencil");
	if (!allowed) return false;
	const auth = peekStencilAuth(authStorage, env);
	if (auth.status === "missing") return false;
	if (auth.status === "present" && auth.token && isSpotlightAccessDenied(url, auth.token)) {
		return false;
	}
	return true;
}

/** Minimal Spotlight ranking interface (satisfied by {@link SpotlightClient} and test doubles). */
export interface SpotlightRanker {
	rank(request: SpotlightRequest, signal?: AbortSignal): Promise<SpotlightReply>;
}

/** Outcome of ranking candidate shake regions with Spotlight (or algorithmic fallback). */
export interface SpotlightCompactionRankResult {
	scores: Map<string, number>;
	usedSpotlight: boolean;
	calls: number;
	ms: number;
	inputTokens: number;
	costUsd: number;
	fallbackCause?: string;
}

/** Options for {@link rankShakeRegionsWithSpotlight}. */
export interface RankShakeRegionsOptions {
	client: SpotlightRanker;
	/** Followup query or compaction focus instructions. */
	query?: string;
	/** Entry index of the active compaction boundary (entries before it are excluded from state extraction). */
	boundaryIndex?: number;
	thinking?: SpotlightThinking;
	signal?: AbortSignal;
	/** Force `"turn"` or `"region"` granularity instead of the automatic heuristic. */
	granularity?: "auto" | "turn" | "region";
}

/** Options for {@link planSpotlightCompaction}. */
export interface PlanSpotlightCompactionOptions extends RankShakeRegionsOptions {
	artifactId?: string;
	toolResultsOnly?: boolean;
}

function collapseWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function extractEntryPlainText(entry: SessionEntry): string {
	if (entry.type === "message") {
		if (!("content" in entry.message)) return "";
		const content = entry.message.content;
		if (typeof content === "string") return content;
		if (!Array.isArray(content)) return "";
		const parts: string[] = [];
		for (const block of content) {
			if (block.type === "text" && block.text) parts.push(block.text);
		}
		return parts.join("\n");
	}
	if (entry.type === "custom_message") {
		if (typeof entry.content === "string") return entry.content;
		return entry.content
			.filter(
				(block): block is { type: "text"; text: string } => block.type === "text" && typeof block.text === "string",
			)
			.map(block => block.text)
			.join("\n");
	}
	return "";
}

/**
 * Extract Spotlight state context (`task`, `said`, `intent`) from the active branch.
 *
 * `task` captures the original goal (first user turn); `said` captures the tail
 * of the latest assistant reply (anchoring anaphoric followups like "do 1" or
 * "fix what you noted"); `intent` carries the followup query (or falls back to
 * the latest user message).
 */
export function extractSpotlightSessionContext(
	entries: readonly SessionEntry[],
	boundaryIndex = 0,
	query?: string,
): { task: string; said: string; intent: string } {
	let firstUser = "";
	let latestUser = "";
	let latestAssistant = "";

	for (let i = Math.max(0, boundaryIndex); i < entries.length; i++) {
		const entry = entries[i];
		if (entry.type !== "message") continue;
		const text = extractEntryPlainText(entry).trim();
		if (!text) continue;
		if (entry.message.role === "user") {
			if (!firstUser) firstUser = text;
			latestUser = text;
		} else if (entry.message.role === "assistant") {
			latestAssistant = text;
		}
	}

	const rawIntent = query?.trim() ? query.trim() : latestUser;
	return {
		task: firstUser.slice(0, MAX_TASK_CHARS).toWellFormed(),
		said: latestAssistant.slice(-MAX_SAID_CHARS).toWellFormed(),
		intent: rawIntent.slice(0, MAX_INTENT_CHARS).toWellFormed(),
	};
}

/**
 * Render one {@link ShakeRegion} into a compact, self-contained Spotlight item brief.
 *
 * Includes turn number, region kind/tool/target, head context, the first
 * high-signal line (error/heading/declaration) when present, and tail context
 * within `maxChars`.
 */
export function buildRegionBrief(region: ShakeRegion, maxChars: number): string {
	const header =
		region.kind === "toolResult" || region.kind === "toolExchange"
			? `[t${region.turnIndex} ${region.toolName}${region.toolArgsSummary ? ` ${region.toolArgsSummary}` : ""}${region.isError ? " ERROR" : ""}]`
			: region.kind === "toolCallArg"
				? `[t${region.turnIndex} call ${region.toolName}.${region.argKey}${region.toolArgsSummary ? ` ${region.toolArgsSummary}` : ""}]`
				: region.kind === "block"
					? `[t${region.turnIndex} ${region.label} block ~${region.tokens}t]`
					: region.kind === "thinking"
						? `[t${region.turnIndex} assistant thinking ~${region.tokens}t]`
						: `[t${region.turnIndex} ${region.label} prose ~${region.tokens}t]`;

	const budget = Math.max(40, maxChars - header.length - 1);
	const lines = region.originalText
		.split("\n")
		.map(line => collapseWhitespace(line))
		.filter(line => line.length > 0);
	if (lines.length === 0) return header;

	const headBudget = Math.floor(budget * 0.55);
	const tailBudget = Math.floor(budget * 0.25);
	const signalBudget = Math.max(0, budget - headBudget - tailBudget);

	let head = "";
	let headUsedLines = 0;
	for (let i = 0; i < lines.length && head.length < headBudget; i++) {
		const sep = head ? " | " : "";
		const next = `${head}${sep}${lines[i]}`;
		head = next.length <= headBudget ? next : `${next.slice(0, Math.max(1, headBudget - 1))}…`;
		headUsedLines = i + 1;
	}

	let signal = "";
	if (signalBudget >= 24 && headUsedLines < lines.length - 1) {
		for (let i = headUsedLines; i < lines.length - 1; i++) {
			if (!HIGH_SIGNAL_LINE.test(lines[i])) continue;
			signal = lines[i].length <= signalBudget ? lines[i] : `${lines[i].slice(0, signalBudget - 1)}…`;
			break;
		}
	}

	let tail = "";
	if (tailBudget >= 24 && headUsedLines < lines.length) {
		const last = lines[lines.length - 1];
		tail = last.length <= tailBudget ? last : `${last.slice(0, tailBudget - 1)}…`;
	}

	const parts = [head];
	if (signal) parts.push(signal);
	if (tail && tail !== signal) parts.push(tail);
	const body = parts.join(" // ");
	const full = `${header} ${body}`;
	const clipped = full.length <= maxChars ? full : `${full.slice(0, maxChars - 1)}…`;
	return clipped.toWellFormed();
}

/**
 * Build one rich, self-contained Spotlight brief for a whole user turn
 * (user prompt + assistant notes + tool targets + high-signal output lines).
 */
export function buildTurnBrief(
	turnIndex: number,
	entries: readonly SessionEntry[],
	boundaryIndex: number,
	turnRegions: readonly ShakeRegion[],
	maxChars: number,
): string {
	const header = `[Turn #${turnIndex}]`;
	const budget = Math.max(120, maxChars - header.length - 1);

	let userText = "";
	const assistantParts: string[] = [];
	const toolTargets: string[] = [];
	const seenTargets = new Set<string>();
	const errorSignals: string[] = [];

	let curTurn = 0;
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		if (entry.type === "message" && entry.message.role === "user") curTurn++;
		if (i < boundaryIndex || curTurn !== turnIndex) continue;
		if (entry.type !== "message") continue;
		const text = collapseWhitespace(extractEntryPlainText(entry));
		if (entry.message.role === "user" && text) {
			userText = userText ? `${userText} ${text}` : text;
		} else if (entry.message.role === "assistant" && text) {
			assistantParts.push(text);
		}
	}

	for (const region of turnRegions) {
		if (region.kind === "toolResult" || region.kind === "toolExchange") {
			const tag = `${region.toolName}${region.toolArgsSummary ? `(${region.toolArgsSummary.slice(0, 60)})` : ""}${region.isError ? "!" : ""}`;
			if (!seenTargets.has(tag)) {
				seenTargets.add(tag);
				toolTargets.push(tag);
			}
			if (region.isError && errorSignals.length < 3) {
				const firstLine = collapseWhitespace(region.originalText.split("\n")[0] ?? "");
				if (firstLine) errorSignals.push(firstLine.slice(0, 140));
			}
		}
	}

	const userBudget = Math.floor(budget * 0.25);
	const asstBudget = Math.floor(budget * 0.45);
	const toolsBudget = Math.max(60, budget - userBudget - asstBudget);

	const parts: string[] = [];
	if (userText) {
		parts.push(`User: ${userText.length <= userBudget ? userText : `${userText.slice(0, userBudget - 1)}…`}`);
	}
	if (assistantParts.length > 0) {
		const joined = assistantParts.join(" / ");
		const clip =
			joined.length <= asstBudget
				? joined
				: `${joined.slice(0, Math.floor(asstBudget * 0.55))} … ${joined.slice(-Math.floor(asstBudget * 0.4))}`;
		parts.push(`Assistant: ${clip}`);
	}
	if (toolTargets.length > 0) {
		const toolsStr = toolTargets.slice(0, 18).join(", ");
		parts.push(`Tools: ${toolsStr.length <= toolsBudget ? toolsStr : `${toolsStr.slice(0, toolsBudget - 1)}…`}`);
	}
	if (errorSignals.length > 0) {
		parts.push(`Errors: ${errorSignals.join("; ").slice(0, 220)}`);
	}
	const full = `${header} ${parts.join(" | ")}`;
	return (full.length <= maxChars ? full : `${full.slice(0, maxChars - 1)}…`).toWellFormed();
}

function fuseQuestionScores(reply: SpotlightReply, count: number, hasFollowupProbe: boolean): number[] {
	const followup = hasFollowupProbe ? reply.scores.followup : undefined;
	const state = reply.scores.state;
	const fused: number[] = [];
	for (let i = 0; i < count; i++) {
		const f = followup?.[i] ?? 0;
		const s = state?.[i] ?? 0;
		fused.push(hasFollowupProbe ? Math.max(f, STATE_PROBE_WEIGHT * s) : s);
	}
	return fused;
}

/**
 * Rank candidate transcript regions for contextual retention in one unsplit
 * Stencil Spotlight request (using rich turn-level briefs on multi-turn
 * sessions and region-level briefs on small/single-turn sessions), with
 * turn-neighborhood coherence smoothing and algorithmic fallback on failure.
 */
export async function rankShakeRegionsWithSpotlight(
	entries: readonly SessionEntry[],
	regions: readonly ShakeRegion[],
	options: RankShakeRegionsOptions,
): Promise<SpotlightCompactionRankResult> {
	const fallback = () => scoreShakeRegionsAlgorithmically(regions, entries.length);
	if (regions.length === 0) {
		return { scores: new Map(), usedSpotlight: false, calls: 0, ms: 0, inputTokens: 0, costUsd: 0 };
	}

	const { task, said, intent } = extractSpotlightSessionContext(entries, options.boundaryIndex ?? 0, options.query);
	const hasIntent = intent.length > 0;
	const questions: Record<string, string> = hasIntent
		? { followup: FOLLOWUP_PROBE, state: STATE_PROBE }
		: { state: STATE_PROBE };
	const state = {
		...(task ? { task } : {}),
		...(said ? { said } : {}),
		...(hasIntent ? { intent } : {}),
	};

	const toolResultCallIds = new Set<string>();
	for (const region of regions) {
		if (region.kind === "toolResult") toolResultCallIds.add(region.toolCallId);
	}
	const primaryIndices: number[] = [];
	const seenExchangeCallIds = new Set<string>();
	for (let i = 0; i < regions.length; i++) {
		const region = regions[i];
		if (region.kind === "toolExchange") {
			if (toolResultCallIds.has(region.toolCallId) || seenExchangeCallIds.has(region.toolCallId)) continue;
			seenExchangeCallIds.add(region.toolCallId);
		} else if (region.kind === "toolCallArg") {
			if (toolResultCallIds.has(region.toolCallId)) continue;
		}
		primaryIndices.push(i);
	}

	const regionsByTurn = new Map<number, ShakeRegion[]>();
	for (const region of regions) {
		const list = regionsByTurn.get(region.turnIndex);
		if (list) list.push(region);
		else regionsByTurn.set(region.turnIndex, [region]);
	}
	const turnIds = [...regionsByTurn.keys()].sort((a, b) => a - b);
	const granularity = options.granularity ?? "auto";
	const useTurnGranularity =
		granularity === "turn" ||
		(granularity === "auto" &&
			turnIds.length >= TURN_LEVEL_MIN_TURNS &&
			primaryIndices.length >= TURN_LEVEL_MIN_REGIONS);

	let briefs: string[];
	if (useTurnGranularity) {
		const perTurnChars = Math.max(
			MIN_BRIEF_CHARS,
			Math.min(MAX_TURN_BRIEF_CHARS, Math.floor(SINGLE_REQUEST_ITEMS_CHAR_BUDGET / Math.max(1, turnIds.length))),
		);
		briefs = turnIds.map(turnId =>
			buildTurnBrief(turnId, entries, options.boundaryIndex ?? 0, regionsByTurn.get(turnId) ?? [], perTurnChars),
		);
	} else {
		const perItemChars = Math.max(
			MIN_BRIEF_CHARS,
			Math.min(
				MAX_REGION_BRIEF_CHARS,
				Math.floor(SINGLE_REQUEST_ITEMS_CHAR_BUDGET / Math.max(1, primaryIndices.length)),
			),
		);
		briefs = primaryIndices.map(idx => buildRegionBrief(regions[idx], perItemChars));
	}

	let calls = 0;
	let ms = 0;
	let inputTokens = 0;
	let costUsd = 0;
	let itemScores: number[];

	try {
		calls = 1;
		const reply = await options.client.rank(
			{
				state,
				source: useTurnGranularity
					? "earlier conversation turns of this coding agent session (user prompt, assistant notes, tools, errors), oldest first"
					: "earlier turns and tool outputs of this coding agent session, oldest first",
				items: briefs,
				questions,
				...(options.thinking ? { thinking: options.thinking } : {}),
			},
			options.signal,
		);
		ms = reply.ms;
		inputTokens = reply.inputTokens;
		costUsd = reply.costUsd;
		itemScores = fuseQuestionScores(reply, briefs.length, hasIntent);
	} catch (error) {
		if (!(error instanceof SpotlightError)) throw error;
		const cause = error.code ?? `http_${error.status}`;
		logger.debug("spotlight compaction ranking failed; falling back to algorithmic rank", {
			status: error.status,
			code: error.code,
			error: error.message,
		});
		return {
			scores: fallback(),
			usedSpotlight: false,
			calls,
			ms,
			inputTokens,
			costUsd,
			fallbackCause: cause,
		};
	}

	const normalizedItems = itemScores.slice();
	if (itemScores.length >= 4) {
		const order = itemScores.map((s, idx) => ({ s, idx })).sort((a, b) => a.s - b.s);
		const denom = Math.max(1, order.length - 1);
		for (let i = 0; i < order.length;) {
			let j = i + 1;
			while (j < order.length && Math.abs(order[j].s - order[i].s) <= 1e-9) j++;
			const pct = (i + j - 1) / (2 * denom);
			for (let k = i; k < j; k++) {
				const { s, idx } = order[k];
				normalizedItems[idx] = Math.min(1, Math.max(0, 0.65 * pct + 0.35 * s));
			}
			i = j;
		}
	}

	const rawScores = Array.from({ length: regions.length }, () => 0);
	if (useTurnGranularity) {
		const turnScoreMap = new Map<number, number>();
		for (let t = 0; t < turnIds.length; t++) turnScoreMap.set(turnIds[t], normalizedItems[t]);
		const algScores = scoreShakeRegionsAlgorithmically(regions, entries.length);
		for (let i = 0; i < regions.length; i++) {
			const region = regions[i];
			const turnScore = turnScoreMap.get(region.turnIndex) ?? 0;
			const localQuality = algScores.get(shakeRegionKey(region)) ?? 0.5;
			rawScores[i] = Math.min(1, Math.max(0, 0.85 * turnScore + 0.15 * localQuality));
		}
	} else {
		const scoreByToolCallId = new Map<string, number>();
		for (let p = 0; p < primaryIndices.length; p++) {
			const idx = primaryIndices[p];
			const region = regions[idx];
			rawScores[idx] = normalizedItems[p];
			if (region.kind === "toolResult" || region.kind === "toolCallArg" || region.kind === "toolExchange") {
				const prev = scoreByToolCallId.get(region.toolCallId) ?? 0;
				if (normalizedItems[p] > prev) scoreByToolCallId.set(region.toolCallId, normalizedItems[p]);
			}
		}
		for (let i = 0; i < regions.length; i++) {
			const region = regions[i];
			if (region.kind === "toolCallArg" || region.kind === "toolExchange") {
				const paired = scoreByToolCallId.get(region.toolCallId);
				if (paired !== undefined) rawScores[i] = paired;
			}
		}
	}

	const turnMax = new Map<number, number>();
	for (let i = 0; i < regions.length; i++) {
		const region = regions[i];
		if (
			(region.kind === "toolResult" || region.kind === "toolExchange") &&
			((region.useless && !region.isError) || region.superseded)
		) {
			continue;
		}
		const prev = turnMax.get(region.turnIndex) ?? 0;
		if (rawScores[i] > prev) turnMax.set(region.turnIndex, rawScores[i]);
	}

	const maxEntry = Math.max(1, entries.length - 1);
	const scores = new Map<string, number>();
	for (let i = 0; i < regions.length; i++) {
		const region = regions[i];
		const key = shakeRegionKey(region);
		if ((region.kind === "toolResult" || region.kind === "toolExchange") && region.useless && !region.isError) {
			scores.set(key, 0);
			continue;
		}
		const peerFloor = (turnMax.get(region.turnIndex) ?? 0) * TURN_COHERENCE_FLOOR;
		const semantic = Math.max(rawScores[i], peerFloor);
		let score = Math.min(
			1,
			Math.max(0, (1 - RECENCY_WEIGHT) * semantic + RECENCY_WEIGHT * (region.entryIndex / maxEntry)),
		);
		if ((region.kind === "toolResult" || region.kind === "toolExchange") && region.superseded) {
			score = Math.min(score * 0.25, 0.15);
		}
		scores.set(key, score);
	}

	return { scores, usedSpotlight: true, calls, ms, inputTokens, costUsd };
}

/**
 * End-to-end pure planning helper for Spotlight contextual compaction:
 * collects candidate regions, ranks them against `query` via Spotlight (with
 * algorithmic fallback), and runs progressive budget-targeted trimming.
 */
export async function planSpotlightCompaction(
	entries: SessionEntry[],
	tokenizer: Tokenizer,
	config: ShakeConfig,
	options: PlanSpotlightCompactionOptions,
): Promise<{ plan: ProgressiveShakePlan; ranking: SpotlightCompactionRankResult }> {
	const effectiveConfig: ShakeConfig = {
		...config,
		targetTokens: config.targetTokens ?? DEFAULT_SPOTLIGHT_COMPACT_TARGET_TOKENS,
	};
	const boundaryIndex =
		effectiveConfig.keepBoundaryId === undefined
			? 0
			: Math.max(
					0,
					entries.findIndex(entry => entry.id === effectiveConfig.keepBoundaryId),
				);
	const candidates = collectAllShakeRegions(entries, tokenizer, effectiveConfig);
	const filtered = options.toolResultsOnly ? candidates.filter(region => region.kind === "toolResult") : candidates;
	const ranking = await rankShakeRegionsWithSpotlight(entries, filtered, {
		...options,
		boundaryIndex,
	});
	const plan = planProgressiveShake(entries, tokenizer, effectiveConfig, {
		scores: ranking.scores,
		artifactId: options.artifactId,
		toolResultsOnly: options.toolResultsOnly,
	});
	return { plan, ranking };
}
