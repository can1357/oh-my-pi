import { popLoopPhase, pushLoopPhase, withLoopPhase } from "@oh-my-pi/pi-utils";
import {
	importedWeight,
	inferredWeight,
	normalizedRecallWeights,
	polyphonicRecallEnabled,
	statedWeight,
	temporalHalflifeHours,
	tier1Weight,
	tier2Weight,
	tier3Weight,
	toolWeight,
	unknownWeight,
} from "../../config";
import { hasCjk, matchesWordForm } from "../../util/regex";
import { currentEmbeddingModel, embedQuery } from "../embeddings";
import { mmrRerank } from "../mmr";
import { type OrchestratedRecallResult, orchestrateRecall } from "../orchestrator";
import { POLYPHONIC_MAX_COMBINED_SCORE } from "../polyphonic-recall";
import { isQueryCacheEnabled, QueryCache } from "../query-cache";
import { adjustWeights, classifyIntent } from "../query-intent";
import { getSynonyms, STOP_WORDS as QUERY_STOP_WORDS } from "../synonyms";
import { extractTemporal } from "../temporal-parser";
import { cosineSimilarity } from "../vector-math";
import type { BeamMemoryState, RecallEnhancedOptions, RecallOptions, RecallResult } from "./types";

type DbValue = string | number | null | Uint8Array;
type Row = Record<string, unknown>;
type TierLabel = "working" | "episodic";

type RecallOptionsInternal = RecallOptions & {
	source?: string | null;
	topic?: string | null;
	veracity?: string | null;
	memoryType?: string | null;
	temporalWeight?: number;
	temporalHalflife?: number;
	vecWeight?: number;
	ftsWeight?: number;
	importanceWeight?: number;
	queryEmbedding?: readonly number[] | null;
	useSynonyms?: boolean;
	useIntent?: boolean;
	useMmr?: boolean;
	mmrLambda?: number;
	ignoreSessionScope?: boolean;
	currentSensitive?: boolean;
	updateRecallCounts?: boolean;
};

type CandidateSignals = {
	fts: number;
	ftsMatched: boolean;
	dense: number;
	keyword: number;
	candidateSource: "fts" | "vec" | "fallback";
};

type MemoryCandidate = {
	row: Row;
	tierLabel: TierLabel;
	signals: CandidateSignals;
};

type FactRecallResult = RecallResult & {
	fact_id?: string;
	subject?: string;
	predicate?: string;
};

type RecallMmrItem = {
	readonly content?: string;
	readonly score?: number;
	readonly result: RecallResult;
	readonly [key: string]: unknown;
};

/**
 * Score multipliers for a candidate's stored `veracity` label and, for episodic
 * rows, its degradation tier. Resolved once per {@link recall} from the
 * `MNEMOPI_<LABEL>_WEIGHT` and `MNEMOPI_TIER<N>_WEIGHT` readers in `config.ts`,
 * clamped at 0 like the hybrid weights so a negative value cannot rank a row
 * below one labelled `false`; `true`, `likely_true` and `false` have no override.
 */
interface TrustWeights {
	readonly veracity: Readonly<Record<string, number>> & { readonly unknown: number };
	readonly tiers: readonly [tier1: number, tier2: number, tier3: number];
}

function resolveTrustWeights(): TrustWeights {
	return {
		veracity: {
			stated: Math.max(0, statedWeight()),
			true: 1.0,
			likely_true: 1.0,
			unknown: Math.max(0, unknownWeight()),
			inferred: Math.max(0, inferredWeight()),
			imported: Math.max(0, importedWeight()),
			tool: Math.max(0, toolWeight()),
			false: 0,
		},
		tiers: [Math.max(0, tier1Weight()), Math.max(0, tier2Weight()), Math.max(0, tier3Weight())],
	};
}

/**
 * Default per-result content preview cap enforced by {@link recall}. Content
 * longer than this is clipped (see {@link clipRecallContent}) and each cut end
 * marked with `…` so callers see the truncation; the full row remains reachable via
 * `Mnemopi.get()` (and, in the coding-agent, `memory://<id>`). Overridable per
 * call via {@link RecallOptions.contentPreviewChars}.
 */
export const RECALL_CONTENT_PREVIEW_CHARS = 500;

interface RecallPreviewOptions {
	query?: string;
	maxWindows?: number;
	minWindowCoverage?: number;
	useSynonyms?: boolean;
}

interface RecallPreview {
	content: string;
	truncated: boolean;
	fullLength: number;
}

/**
 * Clip `content` to at most `limit` characters per window, including outer
 * ellipses but excluding separators between disjoint windows. Returns the
 * original string (and `truncated: false`) when clipping is disabled or the
 * content fits within one window.
 *
 * The preview is the head of the row unless `query` is given and another
 * stretch of the row matches more of its words: then it is the window around
 * that stretch, so a row recalled for a passage past its head shows the passage.
 */
export function clipRecallContent(
	content: string,
	limit: number = RECALL_CONTENT_PREVIEW_CHARS,
	queryOrOptions?: string | RecallPreviewOptions,
): RecallPreview {
	const options = typeof queryOrOptions === "string" ? { query: queryOrOptions } : queryOrOptions;
	const relaxedMatching = useRelaxedPreviewMatching(options?.maxWindows, options?.minWindowCoverage);
	const groups = options?.query ? expandedTokenGroups(options.query, options.useSynonyms, relaxedMatching) : [];
	return clipToQueryGroups(content, limit, groups, options?.maxWindows, relaxedMatching);
}

function clipToQueryGroups(
	content: string,
	limit: number,
	queryGroups: readonly (readonly string[])[],
	maxWindows = 1,
	relaxedMatching = false,
): RecallPreview {
	const fullLength = content.length;
	if (limit <= 0 || fullLength <= limit) {
		return { content, truncated: false, fullLength };
	}
	const width = limit - 2;
	const hits = width <= 0 || queryGroups.length === 0 ? [] : queryWordHits(content, queryGroups, relaxedMatching);
	const start = queryWindowStart(content, width, hits);
	let preview: string;
	if (start === 0) {
		preview = `${content.slice(0, Math.max(0, limit - 1))}…`;
	} else if (start + width >= fullLength) {
		const tail = codePointStart(content, fullLength - (limit - 1));
		preview = `…${content.slice(tail)}`;
	} else {
		preview = `…${content.slice(codePointStart(content, start), codePointEnd(content, start + width))}…`;
	}
	if (maxWindows > 1 && hits.length > 1 && queryGroups.length > 1) {
		preview = multiWindowPreview(content, limit, queryGroups, maxWindows, hits, preview);
	}
	return { content: preview, truncated: true, fullLength };
}

/** `at`, moved past the low half of a surrogate pair so a cut never starts on half a character. */
function codePointStart(content: string, at: number): number {
	return (content.charCodeAt(at) & 0xfc00) === 0xdc00 ? at + 1 : at;
}

/** `at`, moved before a surrogate pair if a cut would retain only its high half. */
function codePointEnd(content: string, at: number): number {
	return (content.charCodeAt(at - 1) & 0xfc00) === 0xd800 ? at - 1 : at;
}

/** Where a query word starts and ends in a row, and the index of the query group it matches. */
interface QueryWordHit {
	start: number;
	end: number;
	group: number;
}

/**
 * Start of the `width`-character window centered on the tightest stretch that covers the most
 * query groups; 0 when no stretch covers more groups than the head of the row.
 */
function queryWindowStart(content: string, width: number, hits: readonly QueryWordHit[], headExtra = 1): number {
	if (width <= 0 || hits.length === 0) return 0;
	const headGroups = new Set<number>();
	for (const hit of hits) {
		if (hit.start > width) break;
		if (hit.end <= width + headExtra) headGroups.add(hit.group);
	}
	let best = { groups: headGroups.size, span: 0, from: -1, to: -1 };
	const inWindow = new Map<number, number>();
	let lo = 0;
	for (let hi = 0; hi < hits.length; hi++) {
		inWindow.set(hits[hi].group, (inWindow.get(hits[hi].group) ?? 0) + 1);
		// Drop hits that leave the window, and leading repeats of a group the window still covers.
		while (lo <= hi && (hits[hi].end - hits[lo].start > width || (inWindow.get(hits[lo].group) ?? 0) > 1)) {
			const left = hits[lo].group;
			const count = (inWindow.get(left) ?? 1) - 1;
			if (count === 0) inWindow.delete(left);
			else inWindow.set(left, count);
			lo += 1;
		}
		if (lo > hi) continue;
		const span = hits[hi].end - hits[lo].start;
		if (inWindow.size > best.groups || (inWindow.size === best.groups && best.from >= 0 && span < best.span)) {
			best = { groups: inWindow.size, span, from: lo, to: hi };
		}
	}
	if (best.from < 0) return 0;
	const from = hits[best.from].start;
	let to = 0;
	// CJK hits can nest, so the stretch ends at its furthest hit end.
	for (let index = best.from; index <= best.to; index++) to = Math.max(to, hits[index].end);
	const centered = from - Math.floor((width - (to - from)) / 2);
	return Math.max(1, Math.min(centered, content.length - width));
}

const PREVIEW_SEPARATOR = "\n[…]\n";

function multiWindowPreview(
	content: string,
	limit: number,
	queryGroups: readonly (readonly string[])[],
	maxWindows: number,
	hits: readonly QueryWordHit[],
	single: string,
): string {
	const width = Math.floor(limit) - 2;
	if (width <= 0 || maxWindows < 2) return single;
	const singleCoverage = matchedQueryGroups(single, queryGroups);
	if (singleCoverage === queryGroups.length) return single;
	const count = Math.min(5, Math.floor(maxWindows), queryGroups.length);
	const covered = new Set<number>();
	const spans: Array<{ start: number; end: number }> = [];
	for (let index = 0; index < count; index++) {
		const remaining = hits.filter(hit => !covered.has(hit.group) && hit.end - hit.start <= width);
		if (remaining.length === 0) break;
		const start = queryWindowStart(content, width, remaining, 0);
		const end = codePointEnd(content, start + width);
		const from = codePointStart(content, start);
		const previousCoverage = covered.size;
		for (const hit of remaining) {
			if (hit.start >= end) break;
			if (hit.start >= from && hit.end <= end) covered.add(hit.group);
		}
		if (covered.size === previousCoverage) break;
		spans.push({ start: from, end });
	}
	if (spans.length < 2) return single;
	spans.sort((left, right) => left.start - right.start);
	const parts: string[] = [];
	let { start, end } = spans[0];
	const prefix = start === 0 ? "" : "…";
	for (let index = 1; index < spans.length; index++) {
		const span = spans[index];
		if (span.start <= end) {
			end = Math.max(end, span.end);
		} else {
			parts.push(content.slice(start, end));
			({ start, end } = span);
		}
	}
	parts.push(content.slice(start, end));
	const preview = `${prefix}${parts.join(PREVIEW_SEPARATOR)}${end === content.length ? "" : "…"}`;
	return matchedQueryGroups(preview, queryGroups) > singleCoverage ? preview : single;
}

function matchedQueryGroups(content: string, queryGroups: readonly (readonly string[])[]): number {
	return new Set(queryWordHits(content, queryGroups, true).map(hit => hit.group)).size;
}

const CONTENT_WORD_RE = /[\p{L}\p{N}_]+/gu;
const MARKED_WORD_RE = /[\p{L}\p{N}_][\p{L}\p{N}_\p{M}]*/gu;

function stripDiacritics(word: string): string {
	return word.normalize("NFD").replace(/\p{M}+/gu, "");
}

/** Shared prefix of at least five code points and 70% of the shorter word. */
function matchesPreviewPrefix(left: string, right: string): boolean {
	let offset = 0;
	let shared = 0;
	for (const point of left) {
		if (point.codePointAt(0) !== right.codePointAt(offset)) break;
		offset += point.length;
		shared++;
	}
	if (shared < 5) return false;
	let leftEnd = offset;
	let rightEnd = offset;
	// At 70% coverage, the shorter word may have at most 3/7 as many unmatched points as shared points.
	let remaining = Math.floor((shared * 3) / 7);
	while (remaining > 0 && leftEnd < left.length && rightEnd < right.length) {
		leftEnd += left.codePointAt(leftEnd)! > 0xffff ? 2 : 1;
		rightEnd += right.codePointAt(rightEnd)! > 0xffff ? 2 : 1;
		remaining--;
	}
	return leftEnd === left.length || rightEnd === right.length;
}

/** Word and CJK substring hits in source order, with optional diacritic and prefix matching. */
function queryWordHits(
	content: string,
	queryGroups: readonly (readonly string[])[],
	relaxedMatching: boolean,
): QueryWordHit[] {
	const wordGroups = relaxedMatching
		? queryGroups.map(group => group.filter(token => !hasCjk(token)).map(stripDiacritics))
		: queryGroups;
	const groupsOf = new Map<string, number | number[]>();
	const matchGroups = (word: string): number | number[] => {
		let groups = groupsOf.get(word);
		if (groups === undefined) {
			const folded = relaxedMatching ? stripDiacritics(word) : word;
			const forms = folded.includes("_") ? [folded, ...folded.split("_")] : [folded];
			const matches = (tokens: readonly string[]) =>
				tokens.some(
					token =>
						(relaxedMatching || !hasCjk(token)) &&
						forms.some(
							form =>
								form === token ||
								matchesWordForm(token, form) ||
								(relaxedMatching && matchesPreviewPrefix(token, form)),
						),
				);
			if (relaxedMatching) {
				groups = [];
				for (let index = 0; index < wordGroups.length; index++) {
					if (matches(wordGroups[index])) groups.push(index);
				}
			} else {
				groups = wordGroups.findIndex(matches);
			}
			groupsOf.set(word, groups);
		}
		return groups;
	};
	const hits: QueryWordHit[] = [];
	for (const match of content.matchAll(relaxedMatching ? MARKED_WORD_RE : CONTENT_WORD_RE)) {
		const groups = matchGroups(match[0].toLowerCase());
		const start = match.index;
		const end = start + match[0].length;
		if (typeof groups === "number") {
			if (groups >= 0) hits.push({ start, end, group: groups });
		} else {
			for (const group of groups) hits.push({ start, end, group });
		}
	}
	// CJK text need not separate words with spaces.
	queryGroups.forEach((tokens, group) => {
		for (const token of tokens) {
			if (!hasCjk(token)) continue;
			for (let at = content.indexOf(token); at >= 0; at = content.indexOf(token, at + token.length)) {
				hits.push({ start: at, end: at + token.length, group });
			}
		}
	});
	return hits.sort((left, right) => left.start - right.start);
}

const DEFAULT_LIMIT = 500;
const STOP_WORDS = new Set([
	"a",
	"an",
	"and",
	"are",
	"as",
	"at",
	"be",
	"by",
	"for",
	"from",
	"how",
	"i",
	"in",
	"is",
	"it",
	"of",
	"on",
	"or",
	"that",
	"the",
	"this",
	"to",
	"was",
	"what",
	"when",
	"where",
	"who",
	"with",
]);

const FACT_QUERY_FILLER_WORDS = new Set([
	...QUERY_STOP_WORDS,
	"active",
	"current",
	"currently",
	"d",
	"know",
	"latest",
	"ll",
	"m",
	"please",
	"present",
	"re",
	"recent",
	"remind",
	"remember",
	"s",
	"t",
	"tell",
	"today",
	"ve",
]);

const FACT_CLITIC_FRAGMENTS = new Set(["d", "ll", "m", "re", "s", "t", "ve"]);
const FLAT_FACT_SEARCH_NOISE: Record<string, true> = { entity: true, fact: true };

function nowIso(): string {
	return new Date().toISOString();
}

function asNumber(value: unknown, fallback = 0): number {
	const n = typeof value === "number" ? value : Number(value);
	return Number.isFinite(n) ? n : fallback;
}

function asString(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function asNullableString(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

function round4(value: number): number {
	return Math.round(value * 10000) / 10000;
}

function clamp01(value: number): number {
	if (value <= 0) return 0;
	if (value >= 1) return 1;
	return value;
}

function tokenize(text: string, includeMarks = false): string[] {
	const lowered = text.toLowerCase();
	const matches = lowered.match(includeMarks ? MARKED_WORD_RE : CONTENT_WORD_RE) ?? [];
	const tokens: string[] = [];
	for (const token of matches) {
		if (token.length === 0 || STOP_WORDS.has(token)) continue;
		tokens.push(token);
	}
	return tokens;
}

function recallSynonyms(token: string, useSynonyms: boolean): string[] {
	if (!useSynonyms) return [token];
	const variants = getSynonyms(token);
	switch (token) {
		case "branding":
			return [...variants, "positioning", "wording", "headline"];
		case "preference":
		case "prefer":
		case "preferred":
			return [...variants, "wants", "want", "prefers"];
		default:
			return variants;
	}
}

function expandedTokens(query: string, useSynonyms = true): string[] {
	const seen = new Set<string>();
	for (const token of tokenize(query)) {
		for (const variant of recallSynonyms(token, useSynonyms)) {
			for (const part of tokenize(variant)) seen.add(part);
		}
	}
	return [...seen];
}

function expandedTokenGroups(query: string, useSynonyms = true, includeMarks = false): string[][] {
	const groups: string[][] = [];
	for (const token of tokenize(query, includeMarks)) {
		const seen = new Set<string>();
		for (const variant of recallSynonyms(token, useSynonyms)) {
			for (const part of tokenize(variant, includeMarks)) seen.add(part);
		}
		if (seen.size > 0) groups.push([...seen]);
	}
	return groups;
}

function factExpandedTokenGroups(query: string, content: string): string[][] {
	const contentLower = content.toLowerCase();
	const contentTokens = new Set(tokenize(contentLower));
	const groups: string[][] = [];
	for (const token of tokenize(query)) {
		if (FACT_QUERY_FILLER_WORDS.has(token) && (FACT_CLITIC_FRAGMENTS.has(token) || !contentTokens.has(token))) {
			continue;
		}
		const seen = new Set<string>();
		for (const variant of recallSynonyms(token, true)) {
			for (const part of tokenize(variant)) {
				if (!FACT_QUERY_FILLER_WORDS.has(part) || (!FACT_CLITIC_FRAGMENTS.has(part) && contentTokens.has(part))) {
					seen.add(part);
				}
			}
		}
		if (seen.size > 0) groups.push([...seen]);
	}
	return groups;
}

// Match whole tokens or another form of the same word; CJK text need not separate words with spaces.
function lexicalGroupRelevance(queryGroups: readonly (readonly string[])[], content: string): number {
	if (queryGroups.length === 0) return 0;
	const tokens = tokenize(content);
	const contentTokens = new Set(tokens);
	// Split document identifiers only; a query synonym such as data_store must stay atomic.
	for (const token of tokens) {
		if (!token.includes("_")) continue;
		for (const part of token.split("_")) {
			if (part.length > 0) contentTokens.add(part);
		}
	}
	const cjkContent = queryGroups.some(group => group.some(hasCjk)) ? content.toLowerCase() : null;
	let matched = 0;
	let partial = 0;
	for (const group of queryGroups) {
		if (group.some(token => contentTokens.has(token) || (hasCjk(token) && cjkContent?.includes(token)))) {
			matched += 1;
		} else if (
			group.some(token => {
				for (const contentToken of contentTokens) {
					if (matchesWordForm(token, contentToken)) return true;
				}
				return false;
			})
		) {
			partial += 1;
		}
	}
	if (queryGroups.length !== 1) return (matched + partial * 0.5) / queryGroups.length;
	if (matched === 0) return partial > 0 ? 0.35 : 0;
	const token = queryGroups[0]?.[0];
	let count = 0;
	if (token && hasCjk(token) && cjkContent !== null) {
		for (
			let offset = cjkContent.indexOf(token);
			offset >= 0;
			offset = cjkContent.indexOf(token, offset + token.length)
		) {
			count += 1;
		}
	} else {
		for (const contentToken of tokens) {
			if (contentToken === token) count += 1;
		}
	}
	return clamp01(0.7 + Math.min(Math.max(count - 1, 0), 3) * 0.1);
}

function queryAsksCurrent(query: string): boolean {
	return /\b(?:now|current|currently|latest|recent|today|active|present)\b/i.test(query);
}

function currentContentAdjustment(content: string, currentSensitive: boolean): number {
	if (!currentSensitive) return 1;
	const lowered = content.toLowerCase();
	let factor = 1;
	if (/\b(?:current|currently|latest|now|active|present)\b/.test(lowered)) factor *= 1.35;
	if (/\b(?:was|previous|previously|legacy|old|stale|former|deprecated)\b/.test(lowered)) factor *= 0.72;
	return factor;
}

function minimumRelevance(tokens: readonly string[]): number {
	if (tokens.length <= 1) return 0.08;
	if (tokens.length === 2) return 0.18;
	if (tokens.length === 3) return 0.34;
	return 0.22;
}

function recencyDecay(timestamp: unknown, halfLifeHours = 72): number {
	const raw = asString(timestamp);
	if (raw.length === 0) return 0;
	const parsed = Date.parse(raw);
	if (!Number.isFinite(parsed)) return 0;
	const ageHours = Math.max(0, (Date.now() - parsed) / 3_600_000);
	return Math.exp(-ageHours / Math.max(halfLifeHours, 0.001));
}

export function parseQueryTime(value: RecallOptionsInternal["queryTime"]): Date {
	if (value == null) return new Date();
	if (value instanceof Date) {
		if (!Number.isFinite(value.getTime())) throw new RangeError("Invalid query time");
		return value;
	}
	if (typeof value === "string") {
		const normalized = /^\d{4}-\d{2}-\d{2}$/.test(value)
			? `${value}T00:00:00.000Z`
			: /(?:Z|[+-]\d{2}:?\d{2})$/.test(value)
				? value
				: `${value}Z`;
		const parsed = new Date(normalized);
		if (Number.isFinite(parsed.getTime())) return parsed;
	}
	throw new TypeError("queryTime must be null, an ISO date string, or a valid Date");
}

export function temporalBoost(timestamp: unknown, queryTime: Date, halfLifeHours: number): number {
	const raw = asString(timestamp);
	if (raw.length === 0) return 0;
	const parsed = Date.parse(raw);
	if (!Number.isFinite(parsed)) return 0;
	const distanceHours = Math.max(0, queryTime.getTime() - parsed) / 3_600_000;
	return Math.exp(-distanceHours / Math.max(halfLifeHours, 0.001));
}

function inferTemporalOptions(query: string, options: RecallOptionsInternal): RecallOptionsInternal {
	const copy: RecallOptionsInternal = { ...options };
	const info = extractTemporal(query, options.queryTime ?? undefined);
	if (info.event_date !== null) {
		copy.queryTime ??= info.event_date;
		copy.temporalWeight ??= 0.35;
	}
	return copy;
}

function ftsPhrase(token: string): string {
	return `"${token.replaceAll('"', '""')}"`;
}

function ftsQuery(query: string, useSynonyms = true): string {
	const tokens = expandedTokens(query, useSynonyms).slice(0, 12);
	if (tokens.length === 0) return ftsPhrase(query.trim());
	return tokens.map(ftsPhrase).join(" OR ");
}

function placeholders(count: number): string {
	// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
	return new Array<string>(count).fill("?").join(",");
}

function queryAll(beam: BeamMemoryState, sql: string, params: readonly DbValue[] = []): Row[] {
	return beam.db.query(sql).all(...params) as Row[];
}

function queryGet(beam: BeamMemoryState, sql: string, params: readonly DbValue[] = []): Row | null {
	return (beam.db.query(sql).get(...params) as Row | null) ?? null;
}

function tableExists(beam: BeamMemoryState, table: string): boolean {
	return (
		queryGet(beam, "SELECT 1 FROM sqlite_master WHERE type IN ('table', 'virtual table') AND name = ?", [table]) !==
		null
	);
}

function factsHaveScopeColumn(beam: BeamMemoryState): boolean {
	const rows = queryAll(beam, "PRAGMA table_info(facts)");
	return rows.some(row => asString(row.name) === "scope");
}

function factVisibilityWhere(beam: BeamMemoryState, tableAlias: string): { where: string; params: DbValue[] } {
	const prefix = tableAlias.length === 0 ? "" : `${tableAlias}.`;
	const scope = factsHaveScopeColumn(beam)
		? `(${prefix}session_id = ? OR ${prefix}scope = 'global')`
		: `${prefix}session_id = ?`;
	// A fact is a derivative of the working_memory row it was extracted from: once that row is
	// explicitly superseded (`memory_edit invalidate`) or has expired, the fact must stop
	// surfacing — otherwise an explicit invalidation is silently defeated at the fact layer.
	// Correlated EXISTS probes the source's primary key (same shape as the fts_working /
	// fts_episodes visibility predicates). Facts whose source row no longer exists stay
	// visible: nothing contradicts them.
	const sourceSuperseded = `NOT EXISTS (SELECT 1 FROM working_memory w WHERE w.id = ${prefix}source_msg_id AND (w.superseded_by IS NOT NULL OR (w.valid_until IS NOT NULL AND w.valid_until <= ?)))`;
	return { where: `${scope} AND ${sourceSuperseded}`, params: [beam.sessionId, nowIso()] };
}

function buildWhere(
	beam: BeamMemoryState,
	tableAlias: string,
	options: RecallOptionsInternal,
): { where: string; params: DbValue[] } {
	const prefix = tableAlias.length === 0 ? "" : `${tableAlias}.`;
	const clauses = [`(${prefix}valid_until IS NULL OR ${prefix}valid_until > ?)`, `${prefix}superseded_by IS NULL`];
	const params: DbValue[] = [nowIso()];
	const channelId = options.channelId ?? null;
	const authorId = options.authorId ?? null;
	const authorType = options.authorType ?? null;
	if (options.ignoreSessionScope === true) {
		clauses.push("1=1");
	} else if (channelId !== null && channelId !== "") {
		clauses.push(`(${prefix}session_id = ? OR ${prefix}scope = 'global' OR ${prefix}channel_id = ?)`);
		params.push(beam.sessionId, channelId);
	} else if (authorId !== null || authorType !== null) {
		clauses.push("1=1");
	} else {
		clauses.push(`(${prefix}session_id = ? OR ${prefix}scope = 'global')`);
		params.push(beam.sessionId);
	}
	if (options.fromDate !== undefined && options.fromDate !== null) {
		clauses.push(`${prefix}timestamp >= ?`);
		params.push(`${options.fromDate}T00:00:00`);
	}
	if (options.toDate !== undefined && options.toDate !== null) {
		clauses.push(`${prefix}timestamp <= ?`);
		params.push(`${options.toDate}T23:59:59`);
	}
	if (options.source) {
		clauses.push(`${prefix}source = ?`);
		params.push(options.source);
	}
	if (options.topic) {
		clauses.push(`${prefix}source = ?`);
		params.push(options.topic);
	}
	if (options.veracity) {
		clauses.push(`${prefix}veracity = ?`);
		params.push(options.veracity);
	}
	if (options.memoryType) {
		clauses.push(`${prefix}memory_type = ?`);
		params.push(options.memoryType);
	}
	if (authorId !== null) {
		clauses.push(`${prefix}author_id = ?`);
		params.push(authorId);
	}
	if (authorType !== null) {
		clauses.push(`${prefix}author_type = ?`);
		params.push(authorType);
	}
	return { where: clauses.join(" AND "), params };
}

const MEMORY_COLUMNS =
	"id, content, source, timestamp, session_id, importance, metadata_json, veracity, memory_type, recall_count, last_recalled, valid_until, superseded_by, scope, author_id, author_type, channel_id, event_date, event_date_precision, temporal_tags";
const WORKING_MEMORY_COLUMNS =
	"id, content, embed_text, source, timestamp, session_id, importance, metadata_json, veracity, memory_type, recall_count, last_recalled, valid_until, superseded_by, scope, author_id, author_type, channel_id, event_date, event_date_precision, temporal_tags";
const EPISODIC_COLUMNS = `${MEMORY_COLUMNS}, rowid, summary_of, tier`;

function ftsRows(
	beam: BeamMemoryState,
	table: "fts_working" | "fts_episodes",
	query: string,
	limit: number,
	useSynonyms = true,
): Row[] {
	if (!tableExists(beam, table)) return [];
	try {
		// Superseded rows stay in the FTS mirrors (their content never changed) but must not
		// occupy LIMIT slots — visibility filtering would drop them AFTER they displaced live rows.
		if (table === "fts_working") {
			return queryAll(
				beam,
				// Correlated EXISTS, never `id IN (SELECT ...)`: the IN form makes SQLite build a
				// LIST SUBQUERY over the whole live table on every lexical recall, before the small
				// LIMIT applies. Measured on a 40k-row bank with a selective query: 9.19ms vs
				// 0.042ms. EXISTS probes the primary key only for rows MATCH actually produced.
				`SELECT f.id, f.rank FROM fts_working f
				 WHERE f.fts_working MATCH ?
				   AND EXISTS (SELECT 1 FROM working_memory w WHERE w.id = f.id AND w.superseded_by IS NULL
				       AND (w.valid_until IS NULL OR w.valid_until > ?))
				 ORDER BY f.rank, f.id LIMIT ?`,
				[ftsQuery(query, useSynonyms), nowIso(), limit],
			);
		}
		return queryAll(
			beam,
			`SELECT f.rowid, f.rank FROM fts_episodes f
			 WHERE f.fts_episodes MATCH ?
			   AND EXISTS (SELECT 1 FROM episodic_memory e WHERE e.rowid = f.rowid AND e.superseded_by IS NULL
			       AND (e.valid_until IS NULL OR e.valid_until > ?))
			 ORDER BY f.rank, f.rowid LIMIT ?`,
			[ftsQuery(query, useSynonyms), nowIso(), limit],
		);
	} catch {
		return [];
	}
}

function normalizeRanks(rows: readonly Row[], key: string): Map<string | number, number> {
	const out = new Map<string | number, number>();
	if (rows.length === 0) return out;
	let min = Number.POSITIVE_INFINITY;
	let max = Number.NEGATIVE_INFINITY;
	for (const row of rows) {
		const rank = asNumber(row.rank, 0);
		if (rank < min) min = rank;
		if (rank > max) max = rank;
	}
	const range = max === min ? 1 : max - min;
	for (const row of rows) {
		const id = row[key] as string | number | undefined;
		if (id === undefined) continue;
		out.set(id, 1 - (asNumber(row.rank, 0) - min) / range);
	}
	return out;
}

function parseEmbedding(raw: unknown): number[] | null {
	if (typeof raw !== "string") return null;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return null;
		// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
		const vector = new Array<number>(parsed.length);
		for (let i = 0; i < parsed.length; i += 1) {
			const value = Number(parsed[i]);
			if (!Number.isFinite(value)) return null;
			vector[i] = value;
		}
		return vector;
	} catch {
		return null;
	}
}

function vectorSimilarities(
	beam: BeamMemoryState,
	memoryIds: readonly string[],
	queryEmbedding: readonly number[] | null | undefined,
): Map<string, number> {
	const out = new Map<string, number>();
	if (
		queryEmbedding == null ||
		queryEmbedding.length === 0 ||
		memoryIds.length === 0 ||
		!tableExists(beam, "memory_embeddings")
	) {
		return out;
	}
	// Only vectors stamped with the active embedding model are comparable to the
	// query embedding; stale-model rows stay on disk for the rebuild but must not score.
	const model = currentEmbeddingModel();
	for (let offset = 0; offset < memoryIds.length; offset += 500) {
		const chunk = memoryIds.slice(offset, offset + 500);
		const rows = queryAll(
			beam,
			`SELECT memory_id, embedding_json FROM memory_embeddings WHERE model IS ? AND memory_id IN (${placeholders(chunk.length)})`,
			[model, ...chunk],
		);
		for (const row of rows) {
			const vector = parseEmbedding(row.embedding_json);
			const id = asString(row.memory_id);
			if (vector !== null && id.length > 0) out.set(id, Math.max(0, cosineSimilarity(queryEmbedding, vector)));
		}
	}
	return out;
}

function allVisibleIds(
	beam: BeamMemoryState,
	table: "working_memory" | "episodic_memory",
	options: RecallOptionsInternal,
): string[] {
	const { where, params } = buildWhere(beam, "", options);
	const rows = queryAll(beam, `SELECT id FROM ${table} WHERE ${where} ORDER BY timestamp DESC LIMIT ?`, [
		...params,
		DEFAULT_LIMIT,
	]);
	return rows.map(row => asString(row.id)).filter(Boolean);
}

function fetchCandidates(
	beam: BeamMemoryState,
	tierLabel: TierLabel,
	idsOrRowids: readonly (string | number)[],
	ftsScores: Map<string | number, number>,
	vecScores: Map<string, number>,
	options: RecallOptionsInternal,
): MemoryCandidate[] {
	if (idsOrRowids.length === 0) return [];
	const table = tierLabel === "working" ? "working_memory" : "episodic_memory";
	const keyColumn = tierLabel === "working" ? "id" : "rowid";
	const columns = tierLabel === "working" ? WORKING_MEMORY_COLUMNS : EPISODIC_COLUMNS;
	const { where, params } = buildWhere(beam, "m", options);
	const rows = queryAll(
		beam,
		`SELECT ${columns
			.split(", ")
			.map(column => `m.${column}`)
			.join(", ")} FROM ${table} m WHERE m.${keyColumn} IN (${placeholders(idsOrRowids.length)}) AND ${where}`,
		[...idsOrRowids, ...params],
	);
	const out: MemoryCandidate[] = [];
	for (const row of rows) {
		const rowKey = tierLabel === "working" ? asString(row.id) : asNumber(row.rowid);
		const id = asString(row.id);
		const fts = ftsScores.get(rowKey) ?? 0;
		const ftsMatched = ftsScores.has(rowKey);
		const dense = vecScores.get(id) ?? 0;
		out.push({
			row,
			tierLabel,
			signals: {
				fts,
				ftsMatched,
				dense,
				keyword: 0,
				candidateSource: ftsMatched ? "fts" : dense > 0 ? "vec" : "fallback",
			},
		});
	}
	return out;
}

function fallbackCandidates(
	beam: BeamMemoryState,
	tierLabel: TierLabel,
	options: RecallOptionsInternal,
): MemoryCandidate[] {
	const table = tierLabel === "working" ? "working_memory" : "episodic_memory";
	const columns = tierLabel === "working" ? WORKING_MEMORY_COLUMNS : EPISODIC_COLUMNS;
	const { where, params } = buildWhere(beam, "", options);
	const rows = queryAll(beam, `SELECT ${columns} FROM ${table} WHERE ${where} ORDER BY timestamp DESC LIMIT ?`, [
		...params,
		Math.min(DEFAULT_LIMIT, 2000),
	]);
	return rows.map(row => ({
		row,
		tierLabel,
		signals: { fts: 0, ftsMatched: false, dense: 0, keyword: 0, candidateSource: "fallback" },
	}));
}

function scoreCandidate(
	candidate: MemoryCandidate,
	queryTokens: readonly string[],
	queryGroups: readonly (readonly string[])[],
	weights: readonly [number, number, number],
	trust: TrustWeights,
	options: RecallOptionsInternal,
	previewGroups?: readonly (readonly string[])[],
): RecallResult | null {
	const content = asString(candidate.row.content);
	const searchableContent = asString(candidate.row.embed_text) || content;
	const lexical = lexicalGroupRelevance(queryGroups, searchableContent);
	const minRel = minimumRelevance(queryTokens);
	if (lexical < minRel && candidate.signals.dense < 0.65) return null;
	const [vecWeight, ftsWeight, importanceWeight] = weights;
	const importance = asNumber(candidate.row.importance, 0.5);
	const decay =
		options.queryTime == null
			? recencyDecay(candidate.row.timestamp, 72)
			: temporalBoost(candidate.row.timestamp, parseQueryTime(options.queryTime), 72);
	const keyword = Math.max(lexical, candidate.signals.fts * 0.6);
	let baseScore: number;
	if (candidate.tierLabel === "episodic") {
		baseScore = Math.max(
			candidate.signals.dense * vecWeight + candidate.signals.fts * ftsWeight + importance * importanceWeight,
			lexical * 0.8,
		);
	} else {
		const kwShare = (1 - importanceWeight) * 0.6;
		baseScore = keyword * kwShare + importance * importanceWeight + keyword * keyword * 0.08;
		if (candidate.signals.dense > 0) baseScore = baseScore * 0.8 + candidate.signals.dense * 0.2;
	}
	let score = baseScore * (0.7 + 0.3 * decay);
	const temporalWeight = options.temporalWeight ?? 0;
	let temporalScore = 0;
	if (temporalWeight > 0) {
		temporalScore = temporalBoost(
			candidate.row.timestamp,
			parseQueryTime(options.queryTime),
			options.temporalHalflife ?? temporalHalflifeHours(),
		);
		const eventBoost = temporalBoost(
			candidate.row.event_date,
			parseQueryTime(options.queryTime),
			(options.temporalHalflife ?? temporalHalflifeHours()) * 2,
		);
		temporalScore = Math.max(temporalScore, eventBoost);
		score *= 1 + temporalWeight * temporalScore;
	}
	const veracity = asString(candidate.row.veracity) || "unknown";
	const veracityWeight = trust.veracity[veracity] ?? trust.veracity.unknown;
	const degradationTier = candidate.tierLabel === "episodic" ? asNumber(candidate.row.tier, 1) : undefined;
	if (candidate.tierLabel === "episodic") {
		const [tier1, tier2, tier3] = trust.tiers;
		score *= degradationTier === 1 ? tier1 : degradationTier === 2 ? tier2 : tier3;
	}
	score *= veracityWeight * currentContentAdjustment(searchableContent, options.currentSensitive === true);
	const preview = clipToQueryGroups(
		content,
		options.contentPreviewChars ?? RECALL_CONTENT_PREVIEW_CHARS,
		previewGroups ?? queryGroups,
		options.contentPreviewWindows,
		previewGroups !== undefined,
	);
	const result: RecallResult = {
		...candidate.row,
		id: asString(candidate.row.id),
		content: preview.content,
		source: asNullableString(candidate.row.source),
		timestamp: asNullableString(candidate.row.timestamp),
		importance,
		score: round4(score),
		rank: candidate.signals.fts,
		tier: candidate.tierLabel,
		tier_label: candidate.tierLabel,
		degradation_tier: degradationTier,
		keyword_score: round4(lexical),
		dense_score: round4(candidate.signals.dense),
		fts_score: round4(candidate.signals.fts),
		importance_score: round4(importance),
		recency_score: round4(decay),
		temporal_score: round4(temporalScore),
		recall_count: asNumber(candidate.row.recall_count, 0),
		last_recalled: asNullableString(candidate.row.last_recalled),
		explanation: explain(candidate.tierLabel, candidate.signals, lexical, temporalScore),
		voice_scores: {
			vec: round4(candidate.signals.dense),
			fts: round4(candidate.signals.fts),
			keyword: round4(lexical),
			importance: round4(importance),
			recency_decay: round4(decay),
			temporal: round4(temporalScore),
		},
		truncated: preview.truncated,
		full_length: preview.fullLength,
	};
	return result;
}

function explain(tierLabel: TierLabel, signals: CandidateSignals, lexical: number, temporalScore: number): string {
	const parts: string[] = [tierLabel, signals.candidateSource];
	if (lexical > 0) parts.push(`keyword=${round4(lexical)}`);
	if (signals.dense > 0) parts.push(`dense=${round4(signals.dense)}`);
	if (temporalScore > 0) parts.push(`temporal=${round4(temporalScore)}`);
	return parts.join(" ");
}

function dedupeResults(results: readonly RecallResult[]): RecallResult[] {
	const seen = new Set<string>();
	const out: RecallResult[] = [];
	for (const result of results) {
		const key = `${result.tier_label ?? ""}:${result.id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(result);
	}
	return out;
}

function dedupCrossTierSummaryLinks(beam: BeamMemoryState, results: readonly RecallResult[]): RecallResult[] {
	const episodicIds = results
		.filter(result => (result.tier_label ?? result.tier) === "episodic")
		.map(result => result.id)
		.filter(id => id.length > 0);
	if (episodicIds.length === 0) return [...results];

	const workingScores = new Map<string, number>();
	const episodicScores = new Map<string, number>();
	for (const result of results) {
		const tier = result.tier_label ?? result.tier;
		if (tier === "working") workingScores.set(result.id, result.score ?? 0);
		else if (tier === "episodic") episodicScores.set(result.id, result.score ?? 0);
	}
	if (workingScores.size === 0 || episodicScores.size === 0) return [...results];

	const summaryRows = queryAll(
		beam,
		`SELECT id, summary_of FROM episodic_memory WHERE id IN (${placeholders(episodicIds.length)})`,
		episodicIds,
	);
	const dropWorking = new Set<string>();
	const dropEpisodic = new Set<string>();
	for (const row of summaryRows) {
		const episodicId = asString(row.id);
		const episodicScore = episodicScores.get(episodicId);
		if (episodicScore === undefined) continue;
		const covered = asString(row.summary_of)
			.split(",")
			.map(id => id.trim())
			.filter(id => id.length > 0 && workingScores.has(id));
		if (covered.length === 0) continue;
		dropEpisodic.add(episodicId);
	}
	if (dropWorking.size === 0 && dropEpisodic.size === 0) return [...results];
	return results.filter(result => {
		const tier = result.tier_label ?? result.tier;
		if (tier === "working") return !dropWorking.has(result.id);
		if (tier === "episodic") return !dropEpisodic.has(result.id);
		return true;
	});
}

function rerankRecallResults(results: readonly RecallResult[], lambdaParam: number, topK: number): RecallResult[] {
	const items: RecallMmrItem[] = results.map(result => ({
		content: result.content,
		score: result.score,
		result,
	}));
	return mmrRerank(items, lambdaParam, topK).map(item => item.result);
}

function updateRecallCounts(
	beam: BeamMemoryState,
	results: readonly RecallResult[],
	options: RecallOptionsInternal,
): void {
	const timestamp = nowIso();
	for (const tierLabel of ["working", "episodic"] as const) {
		const ids = results.filter(r => r.tier_label === tierLabel).map(r => r.id);
		if (ids.length === 0) continue;
		const table = tierLabel === "working" ? "working_memory" : "episodic_memory";
		const { where, params } = buildWhere(beam, "", options);
		beam.db.run(
			`UPDATE ${table} SET recall_count = COALESCE(recall_count, 0) + 1, last_recalled = ? WHERE id IN (${placeholders(ids.length)}) AND ${where}`,
			[timestamp, ...ids, ...params],
		);
	}
}

function collectMemoryCandidates(
	beam: BeamMemoryState,
	query: string,
	topK: number,
	options: RecallOptionsInternal,
): MemoryCandidate[] {
	const limit = Math.max(topK * 3, 50);
	const useSynonyms = options.useSynonyms !== false;
	const wmFtsRows = options.includeWorking === false ? [] : ftsRows(beam, "fts_working", query, limit, useSynonyms);
	const emFtsRows = ftsRows(beam, "fts_episodes", query, limit, useSynonyms);
	const wmFts = normalizeRanks(wmFtsRows, "id");
	const emFts = normalizeRanks(emFtsRows, "rowid");

	let wmIds = [...wmFts.keys()].filter((id): id is string => typeof id === "string");
	let emRowids = [...emFts.keys()].filter((id): id is number => typeof id === "number");
	const queryEmbedding = options.queryEmbedding ?? null;
	let wmVec = new Map<string, number>();
	let emVec = new Map<string, number>();
	if (queryEmbedding !== null && queryEmbedding !== undefined) {
		const allWmIds = options.includeWorking === false ? [] : allVisibleIds(beam, "working_memory", options);
		const allEmIds = allVisibleIds(beam, "episodic_memory", options);
		wmVec = vectorSimilarities(beam, allWmIds, queryEmbedding);
		emVec = vectorSimilarities(beam, allEmIds, queryEmbedding);
		wmIds = [
			...new Set([
				...wmIds,
				...[...wmVec.entries()]
					.sort((a, b) => b[1] - a[1])
					.slice(0, limit)
					.map(([id]) => id),
			]),
		];
		const emIds = [...emVec.entries()]
			.sort((a, b) => b[1] - a[1])
			.slice(0, limit)
			.map(([id]) => id);
		if (emIds.length > 0) {
			const rows = queryAll(
				beam,
				`SELECT rowid, id FROM episodic_memory WHERE id IN (${placeholders(emIds.length)})`,
				emIds,
			);
			emRowids = [...new Set([...emRowids, ...rows.map(row => asNumber(row.rowid)).filter(n => n > 0)])];
		}
	}

	const candidates: MemoryCandidate[] = [];
	if (wmIds.length > 0) candidates.push(...fetchCandidates(beam, "working", wmIds, wmFts, wmVec, options));
	else if (options.includeWorking !== false) candidates.push(...fallbackCandidates(beam, "working", options));
	if (emRowids.length > 0) candidates.push(...fetchCandidates(beam, "episodic", emRowids, emFts, emVec, options));
	else candidates.push(...fallbackCandidates(beam, "episodic", options));
	if (candidates.length === 0) return candidates;
	void useSynonyms;
	return candidates;
}

export async function recall(
	beam: BeamMemoryState,
	query: string,
	topK = 40,
	options: RecallOptionsInternal = {},
): Promise<RecallResult[]> {
	return recallRanked(beam, query, topK, options);
}

async function recallRanked(
	beam: BeamMemoryState,
	query: string,
	topK: number,
	options: RecallOptionsInternal,
	deferCoverage = false,
): Promise<RecallResult[]> {
	if (topK <= 0) return [];
	const temporalOptions = inferTemporalOptions(query, options);
	if (queryAsksCurrent(query)) {
		temporalOptions.queryTime ??= options.queryTime ?? new Date();
		temporalOptions.temporalWeight ??= 0.45;
		temporalOptions.currentSensitive = true;
	}
	if (temporalOptions.queryEmbedding === undefined) {
		// Honour `null` (explicit "no embedding"); `undefined` means "derive from query text".
		// `embedQuery()` returns null when embeddings are disabled or no provider is configured,
		// so this is a no-op when the user has not wired one up. Float32Array → number[]
		// because RecallOptions exposes the narrower public shape.
		const derived = query.length > 0 ? await embedQuery(query) : null;
		temporalOptions.queryEmbedding = derived === null ? null : Array.from(derived);
	}
	return withLoopPhase("mnemopi.recall", () => {
		let weights = normalizedRecallWeights(
			options.vecWeight ?? beam.config.vecWeight,
			options.ftsWeight ?? beam.config.ftsWeight,
			options.importanceWeight ?? beam.config.importanceWeight,
		);
		if (options.useIntent === true) {
			const intent = classifyIntent(query);
			weights = adjustWeights(weights[0], weights[1], weights[2], intent);
		}
		const useSynonyms = options.useSynonyms !== false;
		const tokens = expandedTokens(query, useSynonyms);
		const tokenGroups = expandedTokenGroups(query, useSynonyms);
		const previewGroups = useRelaxedPreviewMatching(options.contentPreviewWindows, options.minWindowCoverage)
			? expandedTokenGroups(query, useSynonyms, true)
			: undefined;
		const candidates = collectMemoryCandidates(beam, query, topK, temporalOptions);
		const trust = resolveTrustWeights();
		const scored: RecallResult[] = [];
		for (const candidate of candidates) {
			const result = scoreCandidate(candidate, tokens, tokenGroups, weights, trust, temporalOptions, previewGroups);
			if (result !== null) scored.push(result);
		}
		scored.sort((left, right) => (right.score ?? 0) - (left.score ?? 0));
		let finalResults = dedupCrossTierSummaryLinks(beam, dedupeResults(scored));
		if (query.length > 0 && tokens.length >= 4 && finalResults.length > topK)
			finalResults = diversifyByCoverage(finalResults, tokens, topK);
		if (options.useMmr === true && finalResults.length > 1) {
			finalResults = rerankRecallResults(finalResults, options.mmrLambda ?? 0.7, topK);
		} else {
			finalResults = finalResults.slice(0, topK);
		}
		if (!deferCoverage) finalResults = filterByWindowCoverage(finalResults, previewGroups ?? tokenGroups, options);
		if (temporalOptions.updateRecallCounts !== false) updateRecallCounts(beam, finalResults, temporalOptions);
		return finalResults;
	});
}

function minPreviewCoverage(minimum = 0): number {
	return Number.isFinite(minimum) && minimum > 0 ? Math.min(1, minimum) : 0;
}

function useRelaxedPreviewMatching(maxWindows = 1, minimum?: number): boolean {
	return maxWindows > 1 || minPreviewCoverage(minimum) > 0;
}

function filterByWindowCoverage(
	results: RecallResult[],
	queryGroups: readonly (readonly string[])[],
	options: RecallOptions,
): RecallResult[] {
	const minimum = minPreviewCoverage(options.minWindowCoverage);
	if (queryGroups.length === 0 || !(minimum > 0 || (options.contentPreviewWindows ?? 1) > 1)) return results;
	return results.filter(result => {
		const coverage = matchedQueryGroups(result.content, queryGroups) / queryGroups.length;
		result.window_lex_cov = coverage;
		return coverage >= minimum;
	});
}

function diversifyByCoverage(
	results: readonly RecallResult[],
	tokens: readonly string[],
	topK: number,
): RecallResult[] {
	const selected: RecallResult[] = [];
	const covered = new Set<string>();
	const pool = [...results];
	const querySet = new Set(tokens);
	while (pool.length > 0 && selected.length < topK) {
		let bestIdx = 0;
		let bestScore = Number.NEGATIVE_INFINITY;
		for (let i = 0; i < pool.length; i += 1) {
			const row = pool[i];
			if (row === undefined) continue;
			let additions = 0;
			for (const token of tokenize(row.content)) {
				if (querySet.has(token) && !covered.has(token)) additions += 1;
			}
			const score = (row.score ?? 0) + 0.06 * additions;
			if (score > bestScore) {
				bestScore = score;
				bestIdx = i;
			}
		}
		const picked = pool.splice(bestIdx, 1)[0];
		if (picked === undefined) break;
		selected.push(picked);
		for (const token of tokenize(picked.content)) if (querySet.has(token)) covered.add(token);
	}
	return selected;
}

/** Upper bound on cached `recallEnhanced` rankings per beam. */
const ENHANCED_RECALL_CACHE_MAX_ENTRIES = 256;
/**
 * Rankings also drift with wall-clock time (recency decay, `valid_until` expiry)
 * without any write, so a cached ranking is only trusted briefly.
 */
const ENHANCED_RECALL_CACHE_TTL_SECONDS = 300;

/**
 * Enhanced recall: linear hybrid recall with synonyms, intent weighting and MMR,
 * optionally merged with extracted facts.
 *
 * Two opt-in layers sit on top, each gated per instance (`BeamConfig`) with the
 * `MNEMOPI_POLYPHONIC_RECALL` / `MNEMOPI_ENHANCED_RECALL` env vars winning:
 * - polyphonic recall fuses this ranking with the vector, graph, fact and temporal
 *   voices (see {@link orchestrateRecall});
 * - the enhanced recall cache serves repeated or similar queries whose options all
 *   match, and is dropped by any database write.
 * With both off the linear path runs unchanged.
 */
export async function recallEnhanced(
	beam: BeamMemoryState,
	query: string,
	topK = 40,
	options: RecallEnhancedOptions & RecallOptionsInternal = {},
): Promise<RecallResult[]> {
	const polyphonic = polyphonicRecallEnabled(process.env, beam.config?.polyphonicRecall);
	const cacheEnabled = isQueryCacheEnabled(options.useCache !== false, process.env, beam.config?.enhancedRecall);
	if (!polyphonic && !cacheEnabled) return linearRecallEnhanced(beam, query, topK, options);

	// Derive the query embedding once: it feeds the cache's semantic tiers, the linear
	// ranking and the polyphonic vector voice. Same three-state contract as `recall()`.
	let queryEmbedding = options.queryEmbedding;
	if (queryEmbedding === undefined) {
		const derived = query.length > 0 ? await embedQuery(query) : null;
		queryEmbedding = derived === null ? null : Array.from(derived);
	}
	const runOptions: RecallEnhancedOptions & RecallOptionsInternal = {
		...options,
		queryEmbedding,
		updateRecallCounts: false,
	};
	const countRecalls = options.updateRecallCounts !== false;

	let cache: QueryCache<RecallResult> | null = null;
	let token = "";
	let scope = "";
	pushLoopPhase("mnemopi.recall");
	try {
		if (cacheEnabled) {
			beam.caches.queryCache ??= new QueryCache<RecallResult>({
				maxSize: ENHANCED_RECALL_CACHE_MAX_ENTRIES,
				ttlSeconds: ENHANCED_RECALL_CACHE_TTL_SECONDS,
			});
			cache = beam.caches.queryCache;
			// Explicit hooks invalidate on this beam's own writes; the token also catches writes
			// no hook covers (sleep, graph ingest) and commits from other connections.
			token = databaseWriteToken(beam);
			if (beam.caches.queryCacheToken !== token) {
				cache.invalidate();
				beam.caches.queryCacheToken = token;
			}
			scope = enhancedRecallCacheScope(beam, topK, options, polyphonic, query);
			const cached = cache.get(query, queryEmbedding, scope);
			if (cached !== null) {
				const results = structuredClone(cached) as RecallResult[];
				if (countRecalls) countRecallsKeepingCache(beam, results, runOptions, token);
				return results;
			}
		}
	} finally {
		popLoopPhase();
	}

	const results = polyphonic
		? await polyphonicRecallEnhanced(beam, query, topK, runOptions)
		: await linearRecallEnhanced(beam, query, topK, runOptions);
	return withLoopPhase("mnemopi.recall", () => {
		// A write committed while recall awaited may be missing from this ranking: skip the
		// put and keep the stale token so the next lookup starts from an empty cache.
		const cacheable = cache !== null && databaseWriteToken(beam) === token;
		if (cacheable) cache?.put(query, structuredClone(results), queryEmbedding, scope);
		if (countRecalls) countRecallsKeepingCache(beam, results, runOptions, cacheable ? token : null);
		return results;
	});
}

async function linearRecallEnhanced(
	beam: BeamMemoryState,
	query: string,
	topK: number,
	options: RecallEnhancedOptions & RecallOptionsInternal,
	deferCoverage = false,
): Promise<RecallResult[]> {
	const useSynonyms = options.useSynonyms !== false;
	const enhancedOptions: RecallOptionsInternal = {
		...options,
		useSynonyms,
		useIntent: options.useIntent !== false,
		useMmr: options.useMmr !== false,
	};
	const results = await recallRanked(
		beam,
		query,
		Math.max(topK * 2, topK),
		{ ...enhancedOptions, updateRecallCounts: false },
		true,
	);
	return withLoopPhase("mnemopi.recall", () => {
		const previewEnabled = useRelaxedPreviewMatching(options.contentPreviewWindows, options.minWindowCoverage);
		const queryGroups = previewEnabled ? expandedTokenGroups(query, useSynonyms, true) : [];
		if (options.includeFacts === true) {
			const facts = factRecall(beam, query, factRecallLimit(topK));
			if (previewEnabled) {
				for (const fact of facts) applyRecallPreview(fact, queryGroups, options);
			}
			results.push(...facts);
		}
		results.sort((left, right) => (right.score ?? 0) - (left.score ?? 0));
		const ranked = rerankRecallResults(results, options.mmrLambda ?? 0.7, topK);
		const finalResults = deferCoverage ? ranked : filterByWindowCoverage(ranked, queryGroups, options);
		if (enhancedOptions.updateRecallCounts !== false) updateRecallCounts(beam, finalResults, enhancedOptions);
		return finalResults;
	});
}

function applyRecallPreview(
	result: RecallResult,
	queryGroups: readonly (readonly string[])[],
	options: RecallOptions,
): void {
	const preview = clipToQueryGroups(
		result.content,
		options.contentPreviewChars ?? RECALL_CONTENT_PREVIEW_CHARS,
		queryGroups,
		options.contentPreviewWindows,
		useRelaxedPreviewMatching(options.contentPreviewWindows, options.minWindowCoverage),
	);
	result.content = preview.content;
	result.truncated = preview.truncated;
	result.full_length = preview.fullLength;
}

/**
 * Polyphonic recall: the linear enhanced ranking becomes the `hybrid` voice and is
 * fused by reciprocal rank with the vector, graph, fact and temporal voices. Scores
 * are rescaled to 0..1 (1 = ranked first by every voice) so they stay comparable
 * across banks; the raw fusion score stays in `combined_score`.
 */
async function polyphonicRecallEnhanced(
	beam: BeamMemoryState,
	query: string,
	topK: number,
	options: RecallEnhancedOptions & RecallOptionsInternal,
): Promise<RecallResult[]> {
	if (topK <= 0) return [];
	// A wider pool than requested so filters applied below still leave `topK` rows.
	const pool = Math.max(topK * 2, topK);
	const baseline = await linearRecallEnhanced(beam, query, pool, options, true);
	const fused = await orchestrateRecall(beam, query, pool, {
		...options,
		includeFacts: options.includeFacts === true,
		baseline,
		forcePolyphonic: true,
		// `recallEnhanced` promises `topK` rows, not a token budget.
		contextBudget: Number.POSITIVE_INFINITY,
	});
	const queryGroups = expandedTokenGroups(
		query,
		options.useSynonyms !== false,
		useRelaxedPreviewMatching(options.contentPreviewWindows, options.minWindowCoverage),
	);
	const results: RecallResult[] = [];
	for (const result of fused) {
		if (results.length >= topK) break;
		if (!matchesRecallFilters(result, options)) continue;
		const mapped: RecallResult = {
			...result,
			score: round4((result.combined_score ?? 0) / POLYPHONIC_MAX_COMBINED_SCORE),
		};
		// Rows reached only through the graph/fact/temporal/vector voices are hydrated in full.
		if (typeof mapped.truncated !== "boolean") applyRecallPreview(mapped, queryGroups, options);
		results.push(mapped);
	}
	return filterByWindowCoverage(results, queryGroups, options);
}

/**
 * The polyphonic voices only enforce session/channel visibility; apply the remaining
 * linear-recall filters to the rows they contribute. Fact rows come from the linear
 * ranking and already passed them.
 */
function matchesRecallFilters(result: OrchestratedRecallResult, options: RecallOptionsInternal): boolean {
	if (result.tier_label === "fact") return true;
	if (options.includeWorking === false && result.tier_label === "working") return false;
	const timestamp = result.timestamp ?? "";
	if (options.fromDate && timestamp < `${options.fromDate}T00:00:00`) return false;
	if (options.toDate && timestamp > `${options.toDate}T23:59:59`) return false;
	const required: ReadonlyArray<readonly [unknown, string | null | undefined]> = [
		[result.source, options.source],
		[result.source, options.topic],
		[result.veracity, options.veracity],
		[result.memory_type, options.memoryType],
		[result.author_id, options.authorId],
		[result.author_type, options.authorType],
	];
	return required.every(([actual, wanted]) => !wanted || actual === wanted);
}

/** Changes whenever any connection commits to the database or this connection changes a row. */
function databaseWriteToken(beam: BeamMemoryState): string {
	const version = beam.db.query("PRAGMA data_version").get() as { data_version: number };
	const changes = beam.db.query("SELECT total_changes() AS changes").get() as { changes: number };
	return `${version.data_version}:${changes.changes}`;
}

/**
 * Bump recall counts for results served while the cache is valid against `validToken`,
 * without letting that write invalidate the cache. The stored token only advances past
 * our own UPDATE when nothing else changed: no commit from another connection before it
 * (token still `validToken`) or during it (`data_version` unchanged), so the only
 * `total_changes` delta is ours. Otherwise the stored token stays stale and the next
 * lookup drops the cache. `null` means the cache is already known to be stale.
 */
function countRecallsKeepingCache(
	beam: BeamMemoryState,
	results: readonly RecallResult[],
	options: RecallOptionsInternal,
	validToken: string | null,
): void {
	const before = validToken === null ? null : databaseWriteToken(beam);
	updateRecallCounts(beam, results, options);
	if (before === null || before !== validToken) return;
	const after = databaseWriteToken(beam);
	if (after.split(":")[0] === before.split(":")[0]) beam.caches.queryCacheToken = after;
}

/**
 * Cache scope for one `recallEnhanced` call: every input except the query text, so
 * no cache tier can serve a ranking computed for a different limit, filter,
 * visibility channel, anchor time, bank or ranking mode.
 */
function enhancedRecallCacheScope(
	beam: BeamMemoryState,
	topK: number,
	options: RecallEnhancedOptions & RecallOptionsInternal,
	polyphonic: boolean,
	query: string,
): string {
	const scope: Record<string, unknown> = {
		bank: beam.dbPath ?? null,
		sessionId: beam.sessionId,
		polyphonic,
		topK,
	};
	// Query-dependent excerpts and gates cannot reuse rankings for a merely similar query.
	if (useRelaxedPreviewMatching(options.contentPreviewWindows, options.minWindowCoverage)) scope.previewQuery = query;
	const record = options as Record<string, unknown>;
	for (const key of Object.keys(record).sort()) {
		const value = record[key];
		if (key === "useCache" || key === "queryEmbedding" || value === undefined) continue;
		scope[key] = value instanceof Date ? value.toISOString() : value;
	}
	// A caller-supplied embedding changes the ranking; a derived one is a function of the query.
	if (options.queryEmbedding === null) scope.queryEmbedding = null;
	else if (options.queryEmbedding !== undefined) {
		scope.queryEmbedding = Bun.hash(JSON.stringify(options.queryEmbedding)).toString(36);
	}
	return JSON.stringify(scope);
}

function factRecallLimit(topK: number): number {
	const requested = Math.max(0, Math.floor(topK));
	if (requested === 0) return 0;
	return Math.min(requested, Math.max(3, Math.ceil(requested / 2)));
}

function sandwichOrder(results: readonly RecallResult[]): {
	high: RecallResult[];
	medium: RecallResult[];
	closing: RecallResult[];
} {
	const scored = [...results].sort((left, right) => (right.score ?? 0) - (left.score ?? 0));
	const highLimit = scored.length > 0 && scored.length < 4 ? 1 : 3;
	const high = scored.slice(0, highLimit);
	const medium = scored.slice(high.length, high.length + 5);
	const closing = scored.slice(high.length + medium.length, high.length + medium.length + 3);
	return { high, medium, closing };
}
function factSearchableText(subject: string, predicate: string, object: string): string {
	const objectText = object.trim();
	if (objectText.length === 0) return `${subject} ${predicate}`.trim();
	const structuralParts = [subject, predicate].filter(part => {
		const token = part.trim().toLowerCase();
		return token.length > 0 && FLAT_FACT_SEARCH_NOISE[token] !== true;
	});
	return [...structuralParts, objectText].join(" ").trim();
}

function factLine(result: RecallResult): string {
	const content = clipRecallContent(result.content.trim(), 200).content;
	const ts = typeof result.timestamp === "string" && result.timestamp.length > 0 ? result.timestamp.slice(0, 10) : "?";
	const source = result.source ?? "unknown";
	const score = result.score ?? result.importance ?? 0;
	return `${content} (${ts}, ${source}, c:${score.toFixed(1)})`;
}

export function formatContext(beam: BeamMemoryState, results: readonly RecallResult[], format = "bullet"): string {
	void beam;
	const sandwich = sandwichOrder(results);
	if (format === "json") {
		return JSON.stringify(
			{
				top_facts: sandwich.high.map(factLine),
				supporting_context: sandwich.medium.map(factLine),
				recent_memories: sandwich.closing.map(factLine),
				total_memories: sandwich.high.length + sandwich.medium.length + sandwich.closing.length,
			},
			null,
			2,
		);
	}
	const lines = ["## Top Facts"];
	for (const result of sandwich.high) lines.push(`- ${factLine(result)}`);
	if (sandwich.medium.length > 0) {
		lines.push("", "## Supporting Context");
		for (const result of sandwich.medium) lines.push(`- ${factLine(result)}`);
	}
	if (sandwich.closing.length > 0) {
		lines.push("", "## Recent Signals");
		for (const result of sandwich.closing) lines.push(`- ${factLine(result)}`);
	}
	lines.push(`\n_(${sandwich.high.length + sandwich.medium.length + sandwich.closing.length} memories retrieved)_`);
	return lines.join("\n");
}

export function factRecall(beam: BeamMemoryState, query: string, topK = 30): FactRecallResult[] {
	if (topK <= 0 || !tableExists(beam, "facts")) return [];
	let matched: Row[] = [];
	if (tableExists(beam, "fts_facts")) {
		try {
			const visibility = factVisibilityWhere(beam, "facts");
			matched = queryAll(
				beam,
				`SELECT fts_facts.rowid, fts_facts.rank
				 FROM fts_facts
				 JOIN facts ON facts.rowid = fts_facts.rowid
				 WHERE fts_facts MATCH ? AND ${visibility.where}
				 ORDER BY fts_facts.rank, fts_facts.rowid
				 LIMIT ?`,
				[ftsQuery(query), ...visibility.params, topK * 3],
			);
		} catch {
			matched = [];
		}
	}
	if (matched.length === 0) {
		const seen = new Set<number>();
		for (const token of expandedTokens(query).slice(0, 6)) {
			const visibility = factVisibilityWhere(beam, "");
			const rows = queryAll(
				beam,
				`SELECT rowid
				 FROM facts
				 WHERE (subject LIKE ? OR predicate LIKE ? OR object LIKE ?) AND ${visibility.where}
				 LIMIT ?`,
				[`%${token}%`, `%${token}%`, `%${token}%`, ...visibility.params, topK],
			);
			for (const row of rows) {
				const rowid = asNumber(row.rowid);
				if (rowid > 0 && !seen.has(rowid)) {
					seen.add(rowid);
					matched.push({ rowid, rank: 0 });
				}
			}
		}
	}
	if (matched.length === 0) return [];
	const rowids = matched.map(row => asNumber(row.rowid)).filter(rowid => rowid > 0);
	if (rowids.length === 0) return [];
	const visibility = factVisibilityWhere(beam, "");
	const ranks = normalizeRanks(matched, "rowid");
	const rows = queryAll(
		beam,
		`SELECT rowid, fact_id, subject, predicate, object, timestamp, confidence
		 FROM facts
		 WHERE rowid IN (${placeholders(rowids.length)}) AND ${visibility.where}
		 ORDER BY confidence DESC
		 LIMIT ?`,
		[...rowids, ...visibility.params, rowids.length],
	);
	return rows
		.map(row => {
			const subject = asString(row.subject);
			const predicate = asString(row.predicate);
			const object = asString(row.object);
			const confidence = asNumber(row.confidence, 0.5);
			const content = object.length > 0 ? object : `${subject} ${predicate}`.trim();
			const searchable = factSearchableText(subject, predicate, object);
			const queryGroups = factExpandedTokenGroups(query, searchable);
			const lexical = lexicalGroupRelevance(queryGroups, searchable);
			const rank = ranks.get(asNumber(row.rowid)) ?? 0;
			const result: FactRecallResult = {
				id: asString(row.fact_id),
				content,
				score: round4(lexical * (0.7 + confidence * 0.2 + rank * 0.1)),
				fact_id: asString(row.fact_id),
				subject,
				predicate,
				timestamp: asNullableString(row.timestamp),
				tier_label: "fact",
				tier: "fact",
				source: "facts",
				keyword_score: round4(lexical),
				fts_score: round4(rank),
				importance_score: round4(confidence),
				explanation: `fact keyword=${round4(lexical)}`,
				voice_scores: {
					keyword: round4(lexical),
					fts: round4(rank),
					importance: round4(confidence),
				},
			};
			return result;
		})
		.filter(result => (result.score ?? 0) > 0)
		.sort((left, right) => (right.score ?? 0) - (left.score ?? 0))
		.slice(0, topK);
}
