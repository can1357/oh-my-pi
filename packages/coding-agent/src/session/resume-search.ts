/**
 * Hybrid semantic search over past coding-agent sessions for `/resume` and
 * `omp --resume --search`.
 *
 * Pipeline:
 * 0. Local recall (`transcripts.db` FTS5, `session_titles`, `session_recaps`,
 *    prompt history, literal matching, recency) + optional `smol` keyword expansion.
 * 1. Stage 1 card scoring via native `judge` (`NoulQuestion` batches) or a
 *    single `smol` listwise rerank call when no native judge is configured.
 * 2. Stage 2 passage verification over deeper transcript turns from
 *    `transcripts.db` (falling back to streaming JSONL for unsynced files).
 */
import {
	completeSimple,
	type Judge,
	type JudgmentResult,
	type JsonValue,
	judgeQuestions,
	type Model,
	type NoulQuestion,
	renderQuestion,
	retryTransientCompletion,
} from "@oh-my-pi/pi-ai";
import { flattenLine } from "@oh-my-pi/pi-tui/text/sanitize";
import {
	formatAge,
	isRecord,
	logger,
	parseJsonWithRepair,
	prompt,
	sanitizeText,
	truncate,
	untilAborted,
} from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import { resolveRoleSelection } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import { syncTranscripts } from "../daemon/modules/transcripts";
import { hasNativeJudge, journalJudgmentUsage, resolveJudge, sharedJudgmentCache } from "../judgment";
import {
	type SessionHistoryMatcher,
	SessionSearch,
	type SessionSelectorEntry,
	type SessionSemanticSearcher,
} from "../modes/view-model/overlays/session-selector";
import resumeSearchQuestions from "../prompts/judge/resume-search.json" with { type: "json" };
import expandPromptTemplate from "../prompts/session/resume-search-expand.md" with { type: "text" };
import rerankPromptTemplate from "../prompts/session/resume-search-rerank.md" with { type: "text" };
import { shortenPath } from "../utils/render-utils";
import type { CostGateApi } from "./cost-gate";
import { journalCompletion, type ModelUsageLedger } from "./model-usage-journal";
import { matchingExcerpt, type WordQuery, wordQuery } from "./search-query";
import { listSessionRecaps } from "./session-index";
import { visitEntriesFromFileStream } from "./session-loader";
import { textContent } from "./transcript/transcript-entry";
import {
	isTranscriptIndexFresh,
	type TranscriptMessageRecord,
	type TranscriptRole,
	transcriptMatchedMessages,
	transcriptMatchesByPaths,
	transcriptSessionPaths,
	transcriptSessionMessages,
} from "./transcript-index";

const DEFAULT_LIMIT = 25;
const DEFAULT_THRESHOLD = 0.25;
const DEFAULT_TIMEOUT_MS = 20_000;

const TRANSCRIPT_FRESH_MS = 30_000;
const TRANSCRIPT_SYNC_WAIT_MS = 1_000;

const EXPAND_TIMEOUT_MS = 3_500;
const EXPAND_MAX_KEYWORDS = 8;
const EXPAND_MAX_TOKENS = 160;

const STAGE1_JUDGE_CAP = 96;
const STAGE1_SMOL_CAP = 48;
const RECENT_FLOOR = 24;

const JUDGE_CARD_BATCH = 32;
const JUDGE_PARALLEL = 8;
const CARD_MAX_CHARS = 520;

const STAGE1_CUTOFF = 0.3;
const STAGE1_FLOOR_CUTOFF = 0.15;
const STAGE1_FLOOR_MIN = 5;
const STAGE2_SURVIVORS_JUDGE = 12;
const STAGE2_SURVIVORS_SMOL = 10;

const PASSAGES_PER_SESSION = 3;
const PASSAGE_MAX_CHARS = 1800;
const VERIFY_STATE_BYTES = 20_000;
const VERIFY_BATCH_MAX = 16;
const JSONL_FALLBACK_MAX_BYTES = 256 * 1024;
const RERANK_MAX_TOKENS = 1024;

const CARD_WEIGHT = 0.35;
const PASSAGE_WEIGHT = 0.65;

const QUESTIONS = judgeQuestions(resumeSearchQuestions);

/** Ranked semantic match returned by {@link searchResumeSessions}. */
export interface ResumeSearchHit {
	readonly path: string;
	readonly id: string;
	readonly score: number;
	readonly excerpt?: string;
	readonly reason?: string;
	readonly backend: "judge" | "smol";
}

/** Options for running a hybrid semantic resume search via {@link searchResumeSessions}. */
export interface ResumeSearchOptions {
	readonly query: string;
	readonly sessions: readonly SessionSelectorEntry[];
	readonly cwd?: string;
	readonly settings: Settings;
	readonly registry: ModelRegistry;
	readonly sessionModel?: Model;
	readonly sessionId?: string;
	readonly usageLedger?: Partial<ModelUsageLedger>;
	readonly costGate?: CostGateApi;
	readonly historyMatcher?: SessionHistoryMatcher;
	readonly judge?: Judge;
	readonly completeSmol?: (prompt: string, signal: AbortSignal, maxTokens: number) => Promise<string>;
	readonly limit?: number;
	readonly threshold?: number;
	readonly timeoutMs?: number;
	readonly signal?: AbortSignal;
	readonly onProgress?: (status: string) => void;
}

/** Result envelope returned by {@link searchResumeSessions}. */
export interface ResumeSearchResult {
	readonly hits: readonly ResumeSearchHit[];
	readonly backend: "judge" | "smol" | "unavailable";
	readonly expandedKeywords: readonly string[];
	readonly timedOut: boolean;
	readonly notice?: string;
}

interface CandidateRecord {
	readonly session: SessionSelectorEntry;
	readonly cardId: string;
	readonly recap?: string;
	readonly cardText: string;
	readonly excerpts: string[];
}

interface ScoredCandidate {
	readonly candidate: CandidateRecord;
	readonly cardScore: number;
	readonly reason?: string;
}

type SmolRunner = (promptText: string, signal: AbortSignal, maxTokens: number) => Promise<string>;
type JudgeOutcome = { ok: true; result: JudgmentResult<Record<string, NoulQuestion>> } | { ok: false; error: unknown };

function sanitizeLine(text: string): string {
	return flattenLine(sanitizeText(text)).trim();
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {
		throw signal.reason ?? new DOMException("Aborted", "AbortError");
	}
}

function sessionTitle(session: SessionSelectorEntry): string {
	return sanitizeLine(session.title ?? "") || sanitizeLine(session.firstMessage) || session.id;
}

function fallbackExcerpt(candidate: CandidateRecord): string | undefined {
	return candidate.excerpts[0] ?? (candidate.recap ? truncate(sanitizeLine(candidate.recap), 160) : undefined);
}

function rankAndSliceHits(
	entries: Array<{ hit: ResumeSearchHit; modifiedMs: number }>,
	limit: number,
): ResumeSearchHit[] {
	entries.sort((a, b) => b.hit.score - a.hit.score || b.modifiedMs - a.modifiedMs);
	return entries.slice(0, limit).map(entry => entry.hit);
}
function noulScore(outcome: JudgeOutcome, key: string): number | undefined {
	if (!outcome.ok) return undefined;
	const value = outcome.result.answers[key]?.noul;
	return value !== undefined && Number.isFinite(value) && value >= 0 && value <= 1 ? value : undefined;
}

function stripJsonFence(raw: string): string {
	const trimmed = raw.trim();
	const match = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed);
	return match ? match[1]!.trim() : trimmed;
}
function parseExpandedKeywords(raw: string, originalQuery: string): string[] {
	try {
		const parsed = parseJsonWithRepair<unknown>(stripJsonFence(raw));
		const items = Array.isArray(parsed)
			? parsed
			: isRecord(parsed) && Array.isArray(parsed.keywords)
				? parsed.keywords
				: [];
		const seen = new Set<string>([originalQuery.trim().toLowerCase()]);
		const out: string[] = [];
		for (const item of items) {
			if (typeof item !== "string") continue;
			const cleaned = sanitizeLine(item);
			if (!cleaned) continue;
			const lower = cleaned.toLowerCase();
			if (seen.has(lower)) continue;
			seen.add(lower);
			out.push(cleaned);
			if (out.length >= EXPAND_MAX_KEYWORDS) break;
		}
		return out;
	} catch {
		return [];
	}
}

interface ParsedRerankItem {
	id: string;
	score: number;
	reason?: string;
}

function parseRerankResponse(
	raw: string,
	validIds: Pick<ReadonlyMap<string, unknown>, "has">,
): ParsedRerankItem[] | undefined {
	let parsed: unknown;
	try {
		parsed = parseJsonWithRepair<unknown>(stripJsonFence(raw));
	} catch {
		return undefined;
	}
	const list = Array.isArray(parsed)
		? parsed
		: isRecord(parsed) && Array.isArray(parsed.results)
			? parsed.results
			: undefined;
	if (!list) return undefined;

	const bestById = new Map<string, ParsedRerankItem>();
	for (const entry of list) {
		if (!isRecord(entry)) continue;
		const { id, score, reason } = entry;
		if (typeof id !== "string" || !validIds.has(id)) continue;
		if (typeof score !== "number" || !Number.isFinite(score)) continue;
		const clampedScore = Math.max(0, Math.min(1, score));
		const cleanReason = typeof reason === "string" ? truncate(sanitizeLine(reason), 140) : undefined;
		const prev = bestById.get(id);
		if (!prev || clampedScore > prev.score) {
			bestById.set(id, { id, score: clampedScore, reason: cleanReason || undefined });
		}
	}
	return [...bestById.values()].sort((a, b) => b.score - a.score);
}

async function resolveSmolRunner(options: ResumeSearchOptions, combined: AbortSignal): Promise<SmolRunner | undefined> {
	if (options.completeSmol) return options.completeSmol;
	const { settings, registry, sessionModel, sessionId, usageLedger, costGate } = options;
	const offline = cfgOffline.get(settings);
	const activeProvider = sessionModel?.provider;
	if (offline && !activeProvider) return undefined;
	const available = registry.getAvailable();
	const pool = offline ? available.filter(candidate => candidate.provider === activeProvider) : available;
	const model = resolveRoleSelection(["smol"], settings, pool)?.model;
	if (!model) return undefined;
	let apiKey: string | undefined;
	try {
		apiKey = await untilAborted(combined, () => registry.getApiKey(model, sessionId));
	} catch (error) {
		if (options.signal?.aborted) throw error;
		if (combined.aborted) return undefined;
		throw error;
	}
	throwIfAborted(options.signal);
	if (combined.aborted || !apiKey) return undefined;

	const modelName = `${model.provider}/${model.id}`;
	return async (promptText: string, signal: AbortSignal, maxTokens: number): Promise<string> => {
		const journal = journalCompletion(usageLedger, {
			purpose: "resume-search:smol",
			role: "smol",
			usageOnly: true,
		});
		const response = await retryTransientCompletion(
			async () => {
				costGate?.admit();
				const attempt = await completeSimple(
					model,
					{ messages: [{ role: "user", content: promptText, timestamp: Date.now() }] },
					{
						apiKey: registry.resolver(model, sessionId),
						sessionId,
						maxTokens,
						disableReasoning: true,
						signal,
					},
				);
				costGate?.record(attempt.usage.cost.total);
				journal?.(attempt);
				return attempt;
			},
			{ signal, provider: model.provider },
		);
		if (response.stopReason === "error") {
			throw new Error(response.errorMessage ?? `smol completion failed on ${modelName}`);
		}
		if (response.stopReason === "aborted") {
			throw new DOMException(`smol completion aborted on ${modelName}`, "AbortError");
		}
		return textContent(response.content);
	};
}

async function dispatchJudgeJobs<
	J extends { request: { state: Record<string, JsonValue>; questions: Record<string, NoulQuestion> } },
>(
	judge: Judge,
	jobs: readonly J[],
	combined: AbortSignal,
	callerSignal: AbortSignal | undefined,
	settle: (job: J, outcome: JudgeOutcome) => void,
): Promise<boolean> {
	let next = 0;
	const worker = async () => {
		while (next < jobs.length) {
			if (combined.aborted) return;
			const job = jobs[next++]!;
			try {
				const result = await untilAborted(combined, () => judge.judge(job.request, { signal: combined }));
				settle(job, { ok: true, result });
			} catch (error) {
				if (callerSignal?.aborted) throw error;
				if (combined.aborted) return;
				settle(job, { ok: false, error });
			}
		}
	};
	const workers = Array.from({ length: Math.min(JUDGE_PARALLEL, jobs.length) }, worker);
	await Promise.all(workers);
	throwIfAborted(callerSignal);
	return combined.aborted;
}

function buildSessionCard(
	session: SessionSelectorEntry,
	cwd: string | undefined,
	recap: string | undefined,
	excerpts: readonly string[],
): string {
	const lines: string[] = [];
	const title = sessionTitle(session);
	lines.push(`title: ${truncate(title, 120)}`);
	const ageSeconds = Math.max(1, Math.floor((Date.now() - session.modified.getTime()) / 1000));
	const meta: string[] = [`date: ${session.modified.toISOString().slice(0, 10)} (${formatAge(ageSeconds)})`];
	if (cwd === undefined && session.cwd) {
		meta.push(`folder: ${truncate(sanitizeLine(shortenPath(session.cwd)), 60)}`);
	}
	lines.push(meta.join(" · "));
	const joinedExcerpts = excerpts.slice(0, 2).map(sanitizeLine).filter(Boolean).join(" | ");
	const excerptsLine = joinedExcerpts ? `excerpts: ${truncate(joinedExcerpts, 180)}` : undefined;
	const reservedForExcerpts = excerptsLine ? excerptsLine.length + 1 : 0;

	const appendIfFits = (line: string, reserve = 0): void => {
		const currentLen = lines.join("\n").length;
		const remaining = CARD_MAX_CHARS - currentLen - 1 - reserve;
		if (remaining < 24) return;
		lines.push(line.length <= remaining ? line : truncate(line, remaining));
	};

	if (recap) {
		const recapCap = excerptsLine ? 140 : 200;
		appendIfFits(`recap: ${truncate(sanitizeLine(recap), recapCap)}`, reservedForExcerpts);
	}
	if (excerptsLine) {
		appendIfFits(excerptsLine);
	}
	const first = sanitizeLine(session.firstMessage);
	if (first && first !== title) {
		appendIfFits(`first: ${truncate(first, 160)}`);
	}
	const lastPrompt = sanitizeLine(session.lastPrompt ?? "");
	if (lastPrompt && lastPrompt !== first && lastPrompt !== title) {
		appendIfFits(`last: ${truncate(lastPrompt, 120)}`);
	}
	return truncate(lines.join("\n"), CARD_MAX_CHARS);
}

interface SimpleMessage {
	readonly id?: number;
	readonly at?: number;
	readonly role: TranscriptRole;
	readonly text: string;
}

function centerPassageAroundHit(text: string, hit: { start: number; end: number }, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const half = Math.floor(maxChars / 2);
	const center = Math.floor((hit.start + hit.end) / 2);
	let start = Math.max(0, center - half);
	let end = start + maxChars;
	if (end > text.length) {
		end = text.length;
		start = Math.max(0, end - maxChars);
	}
	const prefix = start > 0 ? "…" : "";
	const suffix = end < text.length ? "…" : "";
	const budget = Math.max(1, maxChars - prefix.length - suffix.length);
	if (end - start > budget) {
		end = start + budget;
	}
	if (start > 0) {
		const code = text.charCodeAt(start);
		if (code >= 0xdc00 && code <= 0xdfff) start++;
	}
	if (end < text.length) {
		const code = text.charCodeAt(end - 1);
		if (code >= 0xd800 && code <= 0xdbff) end--;
	}
	return `${prefix}${text.slice(start, end)}${suffix}`;
}

function firstQueryHit(text: string, wordQueries: readonly WordQuery[]): { start: number; end: number } | undefined {
	for (const wq of wordQueries) {
		const hit = wq.locate(text);
		if (hit) return hit;
	}
	return undefined;
}

async function readFallbackJsonlMessages(filePath: string, combined: AbortSignal): Promise<SimpleMessage[]> {
	const collected: SimpleMessage[] = [];
	try {
		await visitEntriesFromFileStream(
			filePath,
			entry => {
				if (combined.aborted) return false;
				if (entry.type !== "message") return;
				const role = entry.message.role;
				if (role !== "user" && role !== "assistant") return;
				const content = entry.message.content;
				const text =
					typeof content === "string" || Array.isArray(content) ? sanitizeLine(textContent(content, " ")) : "";
				if (!text) return;
				collected.push({ role, text });
			},
			{
				maxBytes: JSONL_FALLBACK_MAX_BYTES,
				shouldContinue: () => !combined.aborted,
			},
		);
	} catch (error) {
		logger.debug("Resume search JSONL fallback read failed", { filePath, error: String(error) });
	}
	return collected;
}

function buildPassagesForSession(
	messages: readonly SimpleMessage[],
	recap: string | undefined,
	wordQueries: readonly WordQuery[],
): string[] {
	if (messages.length === 0) {
		if (!recap) return [];
		return [truncate(`recap: ${sanitizeLine(recap)}`, PASSAGE_MAX_CHARS)];
	}
	// Group consecutive user+assistant messages into turn windows without merging across gaps.
	const windows: { text: string; hitCount: number; index: number }[] = [];
	for (let i = 0; i < messages.length;) {
		const parts: string[] = [];
		let len = 0;
		let prev: SimpleMessage | undefined;
		const startIdx = windows.length;
		while (i < messages.length && len < PASSAGE_MAX_CHARS) {
			const msg = messages[i]!;
			if (prev) {
				const hasIdGap = prev.id !== undefined && msg.id !== undefined && msg.id - prev.id > 1;
				const hasTimeGap = prev.at !== undefined && msg.at !== undefined && msg.at - prev.at > 5 * 60_000;
				if (hasIdGap || hasTimeGap) break;
			}
			const line = `[${msg.role}] ${sanitizeLine(msg.text)}`;
			const addition = parts.length === 0 ? line : `\n${line}`;
			if (parts.length > 0 && len + addition.length > PASSAGE_MAX_CHARS) break;
			parts.push(line);
			len += addition.length;
			prev = msg;
			i++;
			// Keep windows aligned around 1-2 turns so distinct topics separate cleanly.
			if (parts.length >= 2 && msg.role === "assistant") break;
		}
		const rawWindowText = parts.join("\n");
		const hit = rawWindowText.length > PASSAGE_MAX_CHARS ? firstQueryHit(rawWindowText, wordQueries) : undefined;
		const windowText =
			rawWindowText.length > PASSAGE_MAX_CHARS
				? hit
					? centerPassageAroundHit(rawWindowText, hit, PASSAGE_MAX_CHARS)
					: truncate(rawWindowText, PASSAGE_MAX_CHARS)
				: rawWindowText;
		let hitCount = 0;
		for (const wq of wordQueries) {
			if (wq.test(windowText)) hitCount++;
		}
		windows.push({ text: windowText, hitCount, index: startIdx });
	}

	const selectedIndices = new Set<number>();
	const addIndex = (idx: number) => {
		if (idx < 0 || idx >= windows.length || selectedIndices.size >= PASSAGES_PER_SESSION) return;
		selectedIndices.add(idx);
	};

	// Prioritize windows matching query / expanded keywords.
	const rankedHits = windows.filter(w => w.hitCount > 0).sort((a, b) => b.hitCount - a.hitCount || b.index - a.index);
	for (const hit of rankedHits) {
		if (selectedIndices.size >= PASSAGES_PER_SESSION) break;
		addIndex(hit.index);
	}

	// Fill remaining slots with opening, middle, and tail windows.
	for (const idx of [0, Math.floor(windows.length / 2), windows.length - 1]) {
		addIndex(idx);
	}

	return [...selectedIndices]
		.sort((a, b) => a - b)
		.map((idx, pos) => {
			const text = windows[idx]!.text;
			if (pos === 0 && recap) {
				const header = `recap: ${truncate(sanitizeLine(recap), 220)}\n`;
				const remaining = PASSAGE_MAX_CHARS - header.length;
				if (text.length > remaining) {
					const hit = firstQueryHit(text, wordQueries);
					const body = hit ? centerPassageAroundHit(text, hit, remaining) : truncate(text, remaining);
					return `${header}${body}`;
				}
				return `${header}${text}`;
			}
			return text;
		});
}

function extractExcerptFromPassage(text: string, wordQueries: readonly WordQuery[]): string {
	for (const wq of wordQueries) {
		if (wq.locate(text)) {
			return truncate(sanitizeLine(matchingExcerpt(text, wq)), 160);
		}
	}
	const bodyLines = text
		.split("\n")
		.map(line => line.replace(/^\[(?:user|assistant)\]\s*/i, "").trim())
		.filter(line => line.length > 0 && !line.startsWith("recap:"));
	return truncate(sanitizeLine(bodyLines[0] ?? text), 160);
}

interface RecallResult {
	readonly candidates: CandidateRecord[];
	readonly expandedKeywords: readonly string[];
	readonly allWordQueries: readonly WordQuery[];
}

async function recallCandidates(
	query: string,
	today: string,
	useNativeJudge: boolean,
	smolRunner: SmolRunner | undefined,
	options: ResumeSearchOptions,
	combined: AbortSignal,
): Promise<RecallResult> {
	const sessions = options.sessions;
	const syncPromise = (async () => {
		if (isTranscriptIndexFresh(TRANSCRIPT_FRESH_MS)) return;
		try {
			await syncTranscripts(AbortSignal.any([combined, AbortSignal.timeout(TRANSCRIPT_SYNC_WAIT_MS)]));
		} catch (error) {
			if (options.signal?.aborted) throw error;
		}
	})();

	const expandPromise = (async (): Promise<string[]> => {
		if (!smolRunner) return [];
		const expandSignal = AbortSignal.any([combined, AbortSignal.timeout(EXPAND_TIMEOUT_MS)]);
		try {
			const rendered = prompt.render(expandPromptTemplate, { query, today });
			const reply = await smolRunner(rendered, expandSignal, EXPAND_MAX_TOKENS);
			return parseExpandedKeywords(reply, query);
		} catch (error) {
			if (options.signal?.aborted) throw error;
			return [];
		}
	})();

	const [, expandedKeywords] = await Promise.all([syncPromise, expandPromise]);
	throwIfAborted(options.signal);

	const scopeIds = new Set(sessions.map(s => s.id));
	const byId = new Map<string, SessionSelectorEntry[]>();
	for (const s of sessions) {
		let list = byId.get(s.id);
		if (!list) {
			list = [];
			byId.set(s.id, list);
		}
		list.push(s);
	}

	const signalsByPath = new Map<string, { raw: number; expanded: number; excerpts: string[] }>();
	const addSignal = (session: SessionSelectorEntry, isRaw: boolean, excerpt?: string) => {
		let entry = signalsByPath.get(session.path);
		if (!entry) {
			entry = { raw: 0, expanded: 0, excerpts: [] };
			signalsByPath.set(session.path, entry);
		}
		if (isRaw) {
			entry.raw++;
		} else {
			entry.expanded++;
		}
		if (excerpt) {
			const clean = sanitizeLine(excerpt);
			if (clean && entry.excerpts.length < 3 && !entry.excerpts.includes(clean)) {
				entry.excerpts.push(clean);
			}
		}
	};

	const literalSearch = new SessionSearch([...sessions], query);
	if (literalSearch.tokens.length > 0) {
		for (const hit of literalSearch.rank([], [])) {
			addSignal(hit, true);
		}
	}

	if (options.historyMatcher) {
		const historyHits = options.historyMatcher(query, options.cwd !== undefined ? scopeIds : undefined);
		for (const [id, excerpt] of historyHits) {
			for (const session of byId.get(id) ?? []) {
				addSignal(session, true, excerpt);
			}
		}
	}

	// Read unscoped recaps and filter in JS by scopeIds so sibling worktrees are included.
	const scopeCwds = new Set(sessions.map(s => s.cwd).filter(Boolean));
	const recapsByPath = new Map<string, string>();
	const exactCwdMatchedPaths = new Set<string>();
	for (const row of listSessionRecaps({})) {
		if (!scopeIds.has(row.sessionId)) continue;
		for (const session of byId.get(row.sessionId) ?? []) {
			if (session.cwd && row.cwd === session.cwd) {
				if (!exactCwdMatchedPaths.has(session.path)) {
					exactCwdMatchedPaths.add(session.path);
					recapsByPath.set(session.path, row.recap);
				}
			} else if (
				!recapsByPath.has(session.path) &&
				(options.cwd === undefined || !session.cwd || !row.cwd || scopeCwds.has(row.cwd))
			) {
				recapsByPath.set(session.path, row.recap);
			}
		}
	}

	const rawWordQuery = wordQuery(query);
	const expandedWordQueries: WordQuery[] = [];
	for (const kw of expandedKeywords) {
		const wq = wordQuery(kw);
		if (wq) expandedWordQueries.push(wq);
	}
	const allWordQueries: WordQuery[] = [...(rawWordQuery ? [rawWordQuery] : []), ...expandedWordQueries];
	const scopePaths = sessions.map(s => s.path);

	const runWordRecall = async (wq: WordQuery, isRaw: boolean): Promise<void> => {
		throwIfAborted(options.signal);
		if (combined.aborted) return;
		const matchedPaths = transcriptSessionPaths(wq, scopePaths);
		if (matchedPaths.size > 0) {
			const scopedSessions = sessions.filter(s => matchedPaths.has(s.path));
			const matchPaths = scopedSessions.slice(0, STAGE1_JUDGE_CAP).map(s => s.path);
			const matchesByPath = transcriptMatchesByPaths(wq, matchPaths, 2);
			for (const session of scopedSessions) {
				const snippets = matchesByPath.get(session.path);
				if (snippets && snippets.length > 0) {
					for (const snippet of snippets) {
						addSignal(session, isRaw, snippet);
					}
				} else {
					addSignal(session, isRaw);
				}
			}
		}
		for (const session of sessions) {
			const recap = recapsByPath.get(session.path);
			if (session.title && wq.test(session.title)) {
				addSignal(session, isRaw);
			} else if (recap && wq.test(recap)) {
				addSignal(session, isRaw, matchingExcerpt(recap, wq));
			} else if (session.firstMessage && wq.test(session.firstMessage)) {
				addSignal(session, isRaw, matchingExcerpt(session.firstMessage, wq));
			}
		}
		await Bun.sleep(0);
	};

	if (rawWordQuery) await runWordRecall(rawWordQuery, true);
	for (const wq of expandedWordQueries) {
		throwIfAborted(options.signal);
		if (combined.aborted) break;
		await runWordRecall(wq, false);
	}

	// When no expanded keywords were generated and raw query is multi-word with sparse matches,
	// probe individual meaningful tokens so descriptive queries still find FTS5 passages.
	if (expandedWordQueries.length === 0) {
		let rawCount = 0;
		for (const entry of signalsByPath.values()) {
			if (entry.raw > 0) rawCount++;
		}
		if (rawCount < 5) {
			const singleTokens = query.split(/\s+/).filter(t => t.length >= 3);
			if (singleTokens.length > 1) {
				for (const token of singleTokens.slice(0, 6)) {
					throwIfAborted(options.signal);
					if (combined.aborted) break;
					const wq = wordQuery(token);
					if (wq) {
						await runWordRecall(wq, false);
						allWordQueries.push(wq);
					}
				}
			}
		}
	}
	// Build candidate list up to cap, keeping a recency floor.
	const candidateCap = useNativeJudge ? STAGE1_JUDGE_CAP : STAGE1_SMOL_CAP;
	const recentReserve = Math.min(RECENT_FLOOR, Math.floor(candidateCap / 3));
	const chosenPaths = new Set<string>();
	const chosenSessions: SessionSelectorEntry[] = [];
	const pushSession = (session: SessionSelectorEntry) => {
		if (chosenPaths.has(session.path) || chosenSessions.length >= candidateCap) return;
		chosenPaths.add(session.path);
		chosenSessions.push(session);
	};

	for (const session of sessions.slice(0, recentReserve)) {
		pushSession(session);
	}

	const pushRankedBy = (scoreOf: (path: string) => number) => {
		const ranked = sessions
			.filter(s => !chosenPaths.has(s.path) && scoreOf(s.path) > 0)
			.sort((a, b) => scoreOf(b.path) - scoreOf(a.path) || b.modified.getTime() - a.modified.getTime());
		for (const s of ranked) pushSession(s);
	};
	pushRankedBy(p => signalsByPath.get(p)?.raw ?? 0);
	pushRankedBy(p => signalsByPath.get(p)?.expanded ?? 0);

	for (const s of sessions) {
		if (chosenSessions.length >= candidateCap) break;
		pushSession(s);
	}

	const candidates: CandidateRecord[] = chosenSessions.map((session, idx) => {
		const cardId = `s${String(idx).padStart(3, "0")}`;
		const recap = recapsByPath.get(session.path);
		const excerpts = signalsByPath.get(session.path)?.excerpts ?? [];
		return {
			session,
			cardId,
			recap,
			cardText: buildSessionCard(session, options.cwd, recap, excerpts),
			excerpts,
		};
	});

	return { candidates, expandedKeywords, allWordQueries };
}

type Stage1Result =
	| {
			readonly ok: true;
			readonly backend: "judge";
			readonly judge: Judge;
			readonly scored: ScoredCandidate[];
	  }
	| {
			readonly ok: true;
			readonly backend: "smol";
			readonly scored: ScoredCandidate[];
	  }
	| {
			readonly ok: false;
			readonly result: ResumeSearchResult;
	  };

async function scoreStage1Smol(
	candidates: readonly CandidateRecord[],
	query: string,
	today: string,
	smolRunner: SmolRunner,
	expandedKeywords: readonly string[],
	callerSignal: AbortSignal | undefined,
	combined: AbortSignal,
	deadline: AbortSignal,
): Promise<Stage1Result> {
	const cappedCandidates = candidates.slice(0, STAGE1_SMOL_CAP);
	const candById = new Map(cappedCandidates.map(c => [c.cardId, c]));
	const rendered = prompt.render(rerankPromptTemplate, {
		mode: "cards",
		query,
		today,
		maxResults: STAGE2_SURVIVORS_SMOL,
		candidates: cappedCandidates.map(c => ({ id: c.cardId, text: c.cardText })),
	});
	try {
		const reply = await smolRunner(rendered, combined, RERANK_MAX_TOKENS);
		const parsed = parseRerankResponse(reply, candById);
		if (!parsed) {
			return {
				ok: false,
				result: {
					hits: [],
					backend: "unavailable",
					expandedKeywords,
					timedOut: false,
					notice: "Semantic session search received an invalid response from the smol model.",
				},
			};
		}
		const scored: ScoredCandidate[] = [];
		for (const item of parsed) {
			const candidate = candById.get(item.id);
			if (candidate) {
				scored.push({ candidate, cardScore: item.score, reason: item.reason });
			}
		}
		return { ok: true, backend: "smol", scored };
	} catch (error) {
		if (callerSignal?.aborted) throw error;
		if (deadline.aborted) {
			return {
				ok: false,
				result: {
					hits: [],
					backend: "smol",
					expandedKeywords,
					timedOut: true,
					notice: "Semantic session search timed out while scoring session summaries.",
				},
			};
		}
		const detail = truncate(sanitizeLine(error instanceof Error ? error.message : String(error)), 180);
		return {
			ok: false,
			result: {
				hits: [],
				backend: "unavailable",
				expandedKeywords,
				timedOut: false,
				notice: detail ? `Semantic session search failed: ${detail}` : "Semantic session search failed.",
			},
		};
	}
}

async function scoreStage1Cards(
	candidates: readonly CandidateRecord[],
	query: string,
	today: string,
	useNativeJudge: boolean,
	smolRunner: SmolRunner | undefined,
	expandedKeywords: readonly string[],
	options: ResumeSearchOptions,
	combined: AbortSignal,
	deadline: AbortSignal,
): Promise<Stage1Result> {
	if (useNativeJudge) {
		const activeJudge =
			options.judge ??
			resolveJudge({
				settings: options.settings,
				registry: options.registry,
				sessionModel: options.sessionModel,
				sessionId: options.sessionId,
				purpose: "resume-search",
				onUsage: journalJudgmentUsage(options.usageLedger),
				cache: sharedJudgmentCache(),
				costGate: options.costGate,
			});

		const cardJobs: {
			batch: CandidateRecord[];
			request: { state: Record<string, JsonValue>; questions: Record<string, NoulQuestion> };
		}[] = [];
		for (let start = 0; start < candidates.length; start += JUDGE_CARD_BATCH) {
			const batch = candidates.slice(start, start + JUDGE_CARD_BATCH);
			const sessionsRecord: Record<string, string> = {};
			const questionsRecord: Record<string, NoulQuestion> = {};
			for (const cand of batch) {
				sessionsRecord[cand.cardId] = cand.cardText;
				questionsRecord[cand.cardId] = renderQuestion(QUESTIONS.card, { key: cand.cardId });
			}
			cardJobs.push({
				batch,
				request: {
					state: {
						query,
						sessions: sessionsRecord,
						today,
					},
					questions: questionsRecord,
				},
			});
		}

		let succeededBatches = 0;
		let firstStage1Error: string | undefined;
		const scoresByCardId = new Map<string, number>();
		const timedOutStage1 = await dispatchJudgeJobs(
			activeJudge,
			cardJobs,
			combined,
			options.signal,
			(job, outcome) => {
				if (!outcome.ok) {
					firstStage1Error ??= outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
					return;
				}
				succeededBatches++;
				for (const cand of job.batch) {
					const score = noulScore(outcome, cand.cardId);
					if (score !== undefined) scoresByCardId.set(cand.cardId, score);
				}
			},
		);

		if (succeededBatches > 0) {
			const scored: ScoredCandidate[] = [];
			for (const cand of candidates) {
				const score = scoresByCardId.get(cand.cardId);
				if (score !== undefined) {
					scored.push({ candidate: cand, cardScore: score });
				}
			}
			return { ok: true, backend: "judge", judge: activeJudge, scored };
		}
		if (timedOutStage1) {
			return {
				ok: false,
				result: {
					hits: [],
					backend: "judge",
					expandedKeywords,
					timedOut: true,
					notice: "Semantic session search timed out while scoring session summaries.",
				},
			};
		}
		if (!smolRunner) {
			const detail = firstStage1Error ? truncate(sanitizeLine(firstStage1Error), 180) : "";
			return {
				ok: false,
				result: {
					hits: [],
					backend: "unavailable",
					expandedKeywords,
					timedOut: false,
					notice: detail ? `Semantic session search failed: ${detail}` : "Semantic session search failed.",
				},
			};
		}
	}

	return scoreStage1Smol(candidates, query, today, smolRunner!, expandedKeywords, options.signal, combined, deadline);
}

async function loadSurvivorPassages(
	survivors: readonly ScoredCandidate[],
	allWordQueries: readonly WordQuery[],
	callerSignal: AbortSignal | undefined,
	combined: AbortSignal,
): Promise<Map<string, string[]>> {
	const survivorPaths = [...new Set(survivors.map(s => s.candidate.session.path))];
	const indexedMessages = transcriptSessionMessages(survivorPaths, 40);
	const matchedMessages = transcriptMatchedMessages(allWordQueries, survivorPaths, 12);
	throwIfAborted(callerSignal);
	if (combined.aborted) return new Map();
	const passagesByCardId = new Map<string, string[]>();

	await Promise.all(
		survivors.map(async survivor => {
			const filePath = survivor.candidate.session.path;
			const headTail = indexedMessages.get(filePath) ?? [];
			const matched = matchedMessages.get(filePath) ?? [];
			const mergedById = new Map<number, TranscriptMessageRecord>();
			for (const msg of headTail) mergedById.set(msg.id, msg);
			for (const msg of matched) mergedById.set(msg.id, msg);
			const merged = [...mergedById.values()].sort((a, b) => a.at - b.at || a.id - b.id);
			const msgs: readonly SimpleMessage[] =
				merged.length > 0 ? merged : await readFallbackJsonlMessages(filePath, combined);
			passagesByCardId.set(
				survivor.candidate.cardId,
				buildPassagesForSession(msgs, survivor.candidate.recap, allWordQueries),
			);
		}),
	);
	return passagesByCardId;
}

async function verifyStage2Judge(
	activeJudge: Judge,
	survivors: readonly ScoredCandidate[],
	passagesByCardId: ReadonlyMap<string, string[]>,
	allWordQueries: readonly WordQuery[],
	query: string,
	today: string,
	limit: number,
	threshold: number,
	expandedKeywords: readonly string[],
	callerSignal: AbortSignal | undefined,
	combined: AbortSignal,
): Promise<ResumeSearchResult | undefined> {
	interface PassageEntry {
		readonly survivor: ScoredCandidate;
		readonly passage: string;
		readonly key: string;
	}

	// Pack passages across survivors into byte-bounded batches.
	const verifyBatches: PassageEntry[][] = [];
	let currentBatch: PassageEntry[] = [];
	let currentBytes = 0;

	const flushBatch = () => {
		if (currentBatch.length > 0) {
			verifyBatches.push(currentBatch);
			currentBatch = [];
			currentBytes = 0;
		}
	};

	for (const survivor of survivors) {
		const passages = passagesByCardId.get(survivor.candidate.cardId) ?? [];
		for (const passage of passages) {
			const size = Buffer.byteLength(passage, "utf8");
			if (
				currentBatch.length >= VERIFY_BATCH_MAX ||
				(currentBatch.length > 0 && currentBytes + size > VERIFY_STATE_BYTES)
			) {
				flushBatch();
			}
			const key = `p${String(currentBatch.length).padStart(2, "0")}`;
			currentBatch.push({ survivor, passage, key });
			currentBytes += size;
		}
	}
	flushBatch();

	if (verifyBatches.length === 0) return undefined;

	const verifyJobs = verifyBatches.map(batch => {
		const passagesRecord: Record<string, { session: string; title: string; text: string }> = {};
		const questionsRecord: Record<string, NoulQuestion> = {};
		for (const item of batch) {
			const s = item.survivor.candidate.session;
			passagesRecord[item.key] = {
				session: item.survivor.candidate.cardId,
				title: truncate(sessionTitle(s), 100),
				text: item.passage,
			};
			questionsRecord[item.key] = renderQuestion(QUESTIONS.passage, { key: item.key });
		}
		return {
			batch,
			request: {
				state: {
					passages: passagesRecord,
					query,
					today,
				},
				questions: questionsRecord,
			},
		};
	});

	const bestByCardId = new Map<string, { score: number; excerpt: string }>();
	const timedOutVerify = await dispatchJudgeJobs(activeJudge, verifyJobs, combined, callerSignal, (job, outcome) => {
		if (!outcome.ok) return;
		for (const item of job.batch) {
			const pScore = noulScore(outcome, item.key);
			if (pScore === undefined) continue;
			const cardId = item.survivor.candidate.cardId;
			const prev = bestByCardId.get(cardId);
			if (!prev || pScore > prev.score) {
				bestByCardId.set(cardId, {
					score: pScore,
					excerpt: extractExcerptFromPassage(item.passage, allWordQueries),
				});
			}
		}
	});

	const entries: Array<{ hit: ResumeSearchHit; modifiedMs: number }> = [];
	for (const survivor of survivors) {
		const cardId = survivor.candidate.cardId;
		const verified = bestByCardId.get(cardId);
		const finalScore = verified
			? CARD_WEIGHT * survivor.cardScore + PASSAGE_WEIGHT * verified.score
			: survivor.cardScore;
		if (finalScore < threshold) continue;
		entries.push({
			hit: {
				path: survivor.candidate.session.path,
				id: survivor.candidate.session.id,
				score: finalScore,
				excerpt: verified?.excerpt ?? fallbackExcerpt(survivor.candidate),
				reason: survivor.reason,
				backend: "judge",
			},
			modifiedMs: survivor.candidate.session.modified.getTime(),
		});
	}

	return {
		hits: rankAndSliceHits(entries, limit),
		backend: "judge",
		expandedKeywords,
		timedOut: timedOutVerify,
		notice: timedOutVerify
			? "Search timed out during transcript verification; some results show summary scores."
			: undefined,
	};
}

async function verifyStage2Smol(
	smolRunner: SmolRunner,
	survivors: readonly ScoredCandidate[],
	passagesByCardId: ReadonlyMap<string, string[]>,
	allWordQueries: readonly WordQuery[],
	query: string,
	today: string,
	limit: number,
	threshold: number,
	expandedKeywords: readonly string[],
	callerSignal: AbortSignal | undefined,
	combined: AbortSignal,
	deadline: AbortSignal,
	stage1Fallback: (timedOut: boolean, notice?: string) => ResumeSearchResult,
): Promise<ResumeSearchResult> {
	const survivorById = new Map(survivors.map(s => [s.candidate.cardId, s]));
	const rerankCandidates = survivors.map(survivor => {
		const passages = passagesByCardId.get(survivor.candidate.cardId) ?? [];
		const body = [
			`title: ${truncate(sessionTitle(survivor.candidate.session), 100)}`,
			...(survivor.candidate.recap ? [`recap: ${truncate(sanitizeLine(survivor.candidate.recap), 180)}`] : []),
			...passages.map((p, i) => `passage ${i + 1}:\n${p}`),
		].join("\n");
		return { id: survivor.candidate.cardId, text: body };
	});
	const rendered = prompt.render(rerankPromptTemplate, {
		mode: "passages",
		query,
		today,
		maxResults: limit,
		candidates: rerankCandidates,
	});
	try {
		const reply = await smolRunner(rendered, combined, RERANK_MAX_TOKENS);
		const parsed = parseRerankResponse(reply, survivorById);
		if (!parsed) {
			return stage1Fallback(false);
		}
		const stage2ById = new Map(parsed.map(item => [item.id, item]));
		const entries: Array<{ hit: ResumeSearchHit; modifiedMs: number }> = [];
		for (const survivor of survivors) {
			const s2 = stage2ById.get(survivor.candidate.cardId);
			if (!s2) continue;
			const finalScore = CARD_WEIGHT * survivor.cardScore + PASSAGE_WEIGHT * s2.score;
			if (finalScore < threshold) continue;
			const passages = passagesByCardId.get(survivor.candidate.cardId) ?? [];
			const matchingPassage = passages.find(passage => allWordQueries.some(wq => wq.test(passage))) ?? passages[0];
			const excerpt = matchingPassage
				? extractExcerptFromPassage(matchingPassage, allWordQueries)
				: fallbackExcerpt(survivor.candidate);
			entries.push({
				hit: {
					path: survivor.candidate.session.path,
					id: survivor.candidate.session.id,
					score: finalScore,
					excerpt,
					reason: s2.reason ?? survivor.reason,
					backend: "smol",
				},
				modifiedMs: survivor.candidate.session.modified.getTime(),
			});
		}
		return { hits: rankAndSliceHits(entries, limit), backend: "smol", expandedKeywords, timedOut: false };
	} catch (error) {
		if (callerSignal?.aborted) throw error;
		return stage1Fallback(
			deadline.aborted,
			deadline.aborted ? "Search timed out during transcript verification; showing summary matches." : undefined,
		);
	}
}

/** Runs a two-stage hybrid (local recall + judge/smol) semantic search over resume sessions. */
export async function searchResumeSessions(options: ResumeSearchOptions): Promise<ResumeSearchResult> {
	const query = options.query.trim();
	if (!query || options.sessions.length === 0) {
		return { hits: [], backend: "unavailable", expandedKeywords: [], timedOut: false };
	}

	const limit = Math.max(1, options.limit ?? DEFAULT_LIMIT);
	const threshold = options.threshold ?? DEFAULT_THRESHOLD;
	const timeoutMs = Math.max(100, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
	const deadline = AbortSignal.timeout(timeoutMs);
	const combined = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;

	const useNativeJudge =
		options.judge !== undefined || hasNativeJudge(options.settings, options.registry, options.sessionModel);
	const smolRunner = await resolveSmolRunner(options, combined);
	if (!useNativeJudge && !smolRunner) {
		return {
			hits: [],
			backend: "unavailable",
			expandedKeywords: [],
			timedOut: deadline.aborted,
			notice: deadline.aborted
				? "Search timed out while preparing models."
				: "Semantic session search requires a configured judge or smol model with credentials.",
		};
	}

	const today = new Date().toISOString().slice(0, 10);
	options.onProgress?.("Searching session transcripts…");
	const { candidates, expandedKeywords, allWordQueries } = await recallCandidates(
		query,
		today,
		useNativeJudge,
		smolRunner,
		options,
		combined,
	);

	options.onProgress?.(`Scoring ${candidates.length} sessions…`);
	const stage1 = await scoreStage1Cards(
		candidates,
		query,
		today,
		useNativeJudge,
		smolRunner,
		expandedKeywords,
		options,
		combined,
		deadline,
	);
	if (!stage1.ok) return stage1.result;

	stage1.scored.sort(
		(a, b) =>
			b.cardScore - a.cardScore || b.candidate.session.modified.getTime() - a.candidate.session.modified.getTime(),
	);
	const survivorCap = stage1.backend === "judge" ? STAGE2_SURVIVORS_JUDGE : STAGE2_SURVIVORS_SMOL;
	const aboveCutoff = stage1.scored.filter(s => s.cardScore >= STAGE1_CUTOFF);
	const survivors =
		aboveCutoff.length >= STAGE1_FLOOR_MIN
			? aboveCutoff.slice(0, survivorCap)
			: stage1.scored
					.filter(s => s.cardScore >= STAGE1_FLOOR_CUTOFF)
					.slice(0, Math.min(STAGE1_FLOOR_MIN, survivorCap));

	if (survivors.length === 0) {
		return { hits: [], backend: stage1.backend, expandedKeywords, timedOut: false };
	}

	const mapStage1FallbackHits = (timedOut: boolean, notice?: string): ResumeSearchResult => {
		const entries = survivors
			.filter(s => s.cardScore >= threshold)
			.map(s => ({
				hit: {
					path: s.candidate.session.path,
					id: s.candidate.session.id,
					score: s.cardScore,
					excerpt: fallbackExcerpt(s.candidate),
					reason: s.reason,
					backend: stage1.backend,
				},
				modifiedMs: s.candidate.session.modified.getTime(),
			}));
		return { hits: rankAndSliceHits(entries, limit), backend: stage1.backend, expandedKeywords, timedOut, notice };
	};

	if (deadline.aborted) {
		return mapStage1FallbackHits(
			true,
			"Search timed out before deep transcript verification; showing summary matches.",
		);
	}

	options.onProgress?.(`Verifying top ${survivors.length} sessions…`);
	const passagesByCardId = await loadSurvivorPassages(survivors, allWordQueries, options.signal, combined);
	throwIfAborted(options.signal);
	if (deadline.aborted) {
		return mapStage1FallbackHits(
			true,
			"Search timed out before deep transcript verification; showing summary matches.",
		);
	}

	if (stage1.backend === "judge") {
		const verified = await verifyStage2Judge(
			stage1.judge,
			survivors,
			passagesByCardId,
			allWordQueries,
			query,
			today,
			limit,
			threshold,
			expandedKeywords,
			options.signal,
			combined,
		);
		return verified ?? mapStage1FallbackHits(false);
	}

	return verifyStage2Smol(
		smolRunner!,
		survivors,
		passagesByCardId,
		allWordQueries,
		query,
		today,
		limit,
		threshold,
		expandedKeywords,
		options.signal,
		combined,
		deadline,
		mapStage1FallbackHits,
	);
}

/** Options for {@link createResumeSemanticSearcher}, used by the interactive and CLI session pickers. */
export interface ResumeSemanticSearcherOptions extends Omit<
	ResumeSearchOptions,
	"query" | "sessions" | "signal" | "onProgress" | "historyMatcher"
> {
	readonly beforeSearch?: () => Promise<void>;
	readonly getHistoryMatcher?: () => SessionHistoryMatcher | undefined;
	readonly getSessionModel?: () => Model | undefined;
}

/** Adapts {@link searchResumeSessions} into a {@link SessionSemanticSearcher} for picker UIs. */
export function createResumeSemanticSearcher(
	options: ResumeSemanticSearcherOptions | (() => ResumeSemanticSearcherOptions),
): SessionSemanticSearcher {
	return async ({ query, sessions, scope, signal, onProgress }) => {
		const { cwd, beforeSearch, getHistoryMatcher, getSessionModel, ...rest } =
			typeof options === "function" ? options() : options;
		let timeoutMs = Math.max(100, rest.timeoutMs ?? DEFAULT_TIMEOUT_MS);
		if (beforeSearch) {
			const hydrationStart = Date.now();
			const hydrationDeadline = AbortSignal.timeout(timeoutMs);
			const hydrationSignal = AbortSignal.any([signal, hydrationDeadline]);
			try {
				await untilAborted(hydrationSignal, () => beforeSearch());
			} catch (error) {
				if (signal.aborted) throw error;
				if (hydrationDeadline.aborted) {
					return {
						hits: [],
						backend: "unavailable",
						notice: "Search timed out while preparing models.",
					};
				}
				throw error;
			}
			if (hydrationDeadline.aborted && !signal.aborted) {
				return {
					hits: [],
					backend: "unavailable",
					notice: "Search timed out while preparing models.",
				};
			}
			const remainingMs = timeoutMs - (Date.now() - hydrationStart);
			if (remainingMs <= 0) {
				return {
					hits: [],
					backend: "unavailable",
					notice: "Search timed out while preparing models.",
				};
			}
			timeoutMs = remainingMs;
		}
		throwIfAborted(signal);
		let historyMatcher: SessionHistoryMatcher | undefined;
		try {
			historyMatcher = getHistoryMatcher?.();
		} catch {
			historyMatcher = undefined;
		}
		const result = await searchResumeSessions({
			...rest,
			sessionModel: getSessionModel?.() ?? rest.sessionModel,
			timeoutMs,
			query,
			sessions,
			cwd: scope === "folder" ? cwd : undefined,
			historyMatcher,
			signal,
			onProgress,
		});
		return {
			hits: result.hits,
			backend: result.backend,
			notice: result.notice,
		};
	};
}
