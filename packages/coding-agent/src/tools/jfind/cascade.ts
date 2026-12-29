/**
 * Semantic search over a source tree: Spotlight-native 1-wave / 2-wave search
 * with a Jev 3-wave cascade fallback.
 *
 * When Spotlight is available:
 * - Small scopes (≤ 260 KB and packing into one parallel verification wave)
 *   skip filename ranking and sketches altogether and verify every passage
 *   verbatim in one parallel burst.
 * - Larger scopes list files uncontended, then launch Spotlight filename
 *   ranking concurrently with the native lexical count scan (zero wait for
 *   grep). Huge monorepos (> 240 KB of paths) shard directories across
 *   single-window Spotlight calls followed by a tiny Pass-2 global tournament
 *   so they stay fast and avoid multi-window timeouts.
 * - Candidate files go straight to multi-file packed verification (no Wave 2
 *   sketch round trip), prioritizing lexical hits and whole-file spread.
 *
 * Without Spotlight (or when Spotlight fails), the search falls back to the
 * 3-wave judge cascade: lexical scan → filename batches → sketch routing →
 * passage verification.
 *
 * An explicitly named file skips filename ranking and sketches: every window
 * goes to verification within the same passage budget, and a file that cannot
 * be judged whole is refused, never reported as a miss.
 */
import * as path from "node:path";
import type { Judge, JudgmentResult, NoulQuestion } from "@oh-my-pi/pi-ai";
import type { ShellFilesystem } from "@oh-my-pi/pi-natives";
import type { FindCoverage, FindHit, FindLexicalMatch, FindStats, FindTimeout } from "../details/find";
import { formatBytes, ptree, untilAborted } from "@oh-my-pi/pi-utils";
import { ToolError } from "../tool-errors";
import type { InternalUrlFilesystem } from "../../internal-urls/url-filesystem";
import { type SpotlightClient, SpotlightError } from "../../spotlight/client";
import type { SpotlightThinking } from "../../spotlight/types";
import type { Semaphore } from "../../task/parallel";
import { throwIfAborted } from "../tool-errors";
import { fileScore, type GrepIndex, grepIndex, idf } from "./lexical";
import { keywords as deriveKeywords } from "./keywords";
import {
	type HeatRange,
	mergeHeat,
	orderWindowsForVerify,
	type Passage,
	plainContent,
	selectWindows,
	sketch,
	windows,
} from "./passages";
import {
	entryKey,
	multiPassageBatch,
	nameBatch,
	passageBatch,
	passageKey,
	type Request,
	SPOTLIGHT_FILES,
	type SketchCard,
	sketchBatch,
	spotlightFitsAll,
	spotlightNameCount,
	spotlightNames,
} from "./questions";
import { lines, readText, ReadTextError, takeChars } from "./text";
import { type FileEntry, listFiles, type SearchRoot } from "./tree";

/** Requests in flight per dispatched phase, and per session across its concurrent searches. */
export const PARALLEL = 16;
/** Files per filename-ranking request. */
const NAME_BATCH = 64;
/** Lexically ranked files that receive a filename judgment. */
const JUDGE_CANDIDATES = 128;
/** Files whose content is read and verified. */
const FILES = 20;
/** Windows kept per read file. */
const WINDOWS = 24;
/** Bytes per window, tags included. */
const WINDOW_BYTES = 8192;
/** Bytes per sketch card. */
const SKETCH_BYTES = 384;
/** Complete passages verified across all files in the judge cascade. */
const FULL_LIMIT = 40;
/** Windows judged for one explicitly named file: the whole passage budget of a directory search. */
const FILE_WINDOWS = FULL_LIMIT;
/** Bytes of an explicitly named file its passage budget can judge whole. */
const FILE_BYTES = FILE_WINDOWS * WINDOW_BYTES;
/** Sketch probability below which a passage is not verified. */
const CUTOFF = 0.45;
/** Verified-passage probability at or above which a file is a hit, unless {@link CascadeOptions.threshold} sets one. */
const THRESHOLD = 0.2;
/** Bytes of a directory file read for windowing; a cut file reports partial coverage. */
const READ_LIMIT = 4 * 1024 * 1024;

/** Unranked literal rows listed when every judge request failed. */
const LEXICAL_FALLBACK_ROWS = 20;
/** Longest fallback snippet, in characters. */
const LEXICAL_FALLBACK_SNIPPET = 160;
/** Sketch state budget per request; sized so cards stay well inside the judge's context. */
const SKETCH_STATE_BYTES = 18_000;
/** Hard cap on sketch cards per request. */
const SKETCH_CARDS_MAX = 48;
/** Passage state budget per verification request, tags included. */
const VERIFY_STATE_BYTES = 24 * 1024;
/** Maximum passages packed into one multi-file verification request. */
const VERIFY_MAX_PASSAGES_PER_BATCH = 12;
/** Total source bytes below which a Spotlight search verifies every file directly in one wave. */
const DIRECT_SCOPE_BYTES = 260 * 1024;
/** File count cap for the 1-wave direct-verification shortcut. */
const DIRECT_SCOPE_MAX_FILES = 48;
/** Source bytes verified directly after Spotlight filename ranking (fits in one parallel wave). */
const DIRECT_VERIFY_BYTES = 240 * 1024;
/** Maximum passages verified directly after Spotlight filename ranking. */
const DIRECT_VERIFY_PASSAGES = 48;
/**
 * Path-listing byte size above which Spotlight filename ranking switches from one unsplit
 * request to directory-interleaved single-window shards plus a tiny Pass-2 global tournament.
 */
const SPOTLIGHT_SHARD_THRESHOLD_BYTES = 240_000;
/** Target UTF-8 byte budget per single-window Spotlight filename shard (~27K tokens < 32K window). */
const SPOTLIGHT_SHARD_TARGET_BYTES = 105_000;
/** Upper bound on parallel Spotlight filename shards so mega-repos do not fan out unboundedly. */
const SPOTLIGHT_MAX_SHARDS = 12;
/** Top candidates forwarded per shard into the Pass-2 global tournament. */
const SPOTLIGHT_TOURNAMENT_PER_SHARD = 32;
/** Wall-clock budget for the native lexical scan. */
const SCAN_TIMEOUT_MS = 30_000;
/** Distinct failure messages retained for the report. */
const FAILURES_KEPT = 5;

/** Ranks eligible filenames with Spotlight instead of the judge's name batches. */
export interface CascadeSpotlight {
	client: Pick<SpotlightClient, "rank">;
	thinking: SpotlightThinking;
}

/** How the candidate files were selected, for the experiment journal. */
export interface CascadeRanking {
	/**
	 * The strategy that chose the read set: `direct` verified the whole scope in one wave,
	 * `spotlight` ranked filenames with Spotlight, and `judge` ranked with the judge (also on Spotlight failure).
	 */
	ranker: "direct" | "judge" | "spotlight";
	/** Candidates considered by the ranker that chose the read set. */
	candidates: number;
	/** Root-relative paths whose content was read, in selection order. */
	read: string[];
	/** The Spotlight request summary, when Spotlight was invoked. */
	spotlight?: { ms: number; inputTokens: number; costUsd: number; error?: string };
	/** Judge requests avoided compared to the judge-only cascade (filename batches and skipped sketch batches). */
	judgeRequestsSaved: number;
}

export interface CascadeOptions {
	root: SearchRoot;
	/** Filesystem the root is listed, scanned, and read through: host paths and internal URLs alike. */
	filesystem: InternalUrlFilesystem;
	query: string;
	/** Caller-supplied lexical keywords, added to those derived from the query. */
	extraKeywords: readonly string[];
	judge: Judge;
	/** Answers verification (wave 3); `judge` when absent. Requests, failures, and spend fold into the same stats. */
	verifyJudge?: Judge;
	/** Rank filenames with Spotlight; the judge ranks them when absent or when Spotlight fails. */
	spotlight?: CascadeSpotlight;
	/**
	 * Judge request slots shared with the session's other concurrent searches, so parallel `find`
	 * calls cannot multiply the load on the judge (and its rate limit). Waiting for one spends the wave's time.
	 */
	slots?: Semaphore;
	includeHidden: boolean;
	signal?: AbortSignal;
	/**
	 * The call's wall-clock budget. Firing after the lexical scan ends the
	 * search with {@link CascadeResult.timeout} and the hits verified so far,
	 * or the literal keyword matches of the files read when there are none.
	 * Firing during the lexical scan, or a `signal` abort, rejects.
	 */
	deadline?: AbortSignal;
	/** `performance.now()` at the deadline, when known; reserve time for the remaining phases. */
	deadlineAt?: number;
	/** Verified-passage probability at or above which a file is a hit and a range is listed; defaults to 0.2. */
	threshold?: number;
	onProgress?: (message: string) => void;
}

export interface CascadeResult {
	/** Files whose verified passages cleared the threshold, strongest first. */
	hits: FindHit[];
	/** Literal keyword lines from the already-read files; non-empty only when `coverage` is `unavailable` or the deadline fired before any hit was verified. */
	lexicalFallback: FindLexicalMatch[];
	/** Whether the judge answered; an empty `hits` proves nothing when `unavailable`. */
	coverage: FindCoverage;
	threshold: number;
	keywords: string[];
	stats: FindStats;
	ranking: CascadeRanking;
	/** Set when the deadline cut judging short; `passages` is 0 when it fired before verification. */
	timeout?: FindTimeout;
}

interface FilePlan {
	node: number;
	total: number;
	truncated: boolean;
	passages: Passage[];
}

interface VerifyItem {
	f: number;
	rel: string;
	passage: Passage;
	bytes: number;
}

interface VerifyJob {
	items: VerifyItem[];
	request: Request;
}

interface VerifiedFile {
	score: number;
	heat: HeatRange[];
	lines: number;
	bytes: number;
}

/**
 * Partition path-ordered entry indices into balanced shards while keeping every
 * directory's files together (preserving sibling locality and balancing `src/`/`test/` across shards).
 */
function dirInterleavedShards(
	indices: readonly number[],
	entries: readonly FileEntry[],
	shardCount: number,
): number[][] {
	const dirs: number[][] = [];
	let currentDir: string | undefined;
	let group: number[] = [];
	for (const idx of indices) {
		const rel = entries[idx]!.rel;
		const slash = rel.lastIndexOf("/");
		const dir = slash === -1 ? "" : rel.slice(0, slash);
		if (dir !== currentDir && group.length > 0) {
			dirs.push(group);
			group = [];
		}
		currentDir = dir;
		group.push(idx);
	}
	if (group.length > 0) dirs.push(group);

	const shards = Array.from({ length: shardCount }, () => ({ indices: [] as number[], bytes: 0 }));
	for (const dirGroup of dirs) {
		let target = 0;
		for (let s = 1; s < shardCount; s++) {
			if (shards[s]!.bytes < shards[target]!.bytes) target = s;
		}
		const bucket = shards[target]!;
		for (const idx of dirGroup) {
			bucket.indices.push(idx);
			bucket.bytes += Buffer.byteLength(entries[idx]!.rel) + 1;
		}
	}
	return shards.map(shard => shard.indices).filter(shard => shard.length > 0);
}

/** Pack passage verification items into byte-bounded multi-file requests, preserving item order. */
function packVerifyBatches(query: string, items: readonly VerifyItem[]): VerifyJob[] {
	const batches: VerifyItem[][] = [];
	let current: VerifyItem[] = [];
	let currentBytes = 0;
	for (const item of items) {
		if (
			current.length > 0 &&
			(currentBytes + item.bytes > VERIFY_STATE_BYTES || current.length >= VERIFY_MAX_PASSAGES_PER_BATCH)
		) {
			batches.push(current);
			current = [];
			currentBytes = 0;
		}
		current.push(item);
		currentBytes += item.bytes;
	}
	if (current.length > 0) batches.push(current);
	return batches.map(batch => ({ items: batch, request: multiPassageBatch(query, batch) }));
}

type Answers = JudgmentResult<Record<string, NoulQuestion>>;
type Outcome = { ok: true; result: Answers } | { ok: false; error: unknown };

/** A finite probability, or `undefined` when the judge produced nothing usable for the key. */
function noul(outcome: Outcome, key: string): number | undefined {
	if (!outcome.ok) return undefined;
	const p = outcome.result.answers[key]?.noul;
	return p !== undefined && Number.isFinite(p) && p >= 0 && p <= 1 ? p : undefined;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
	const out: T[][] = [];
	for (let start = 0; start < items.length; start += size) out.push(items.slice(start, start + size));
	return out;
}

function compareRel(a: FileEntry, b: FileEntry): number {
	return a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0;
}

/**
 * Literal keyword lines from the already-read windows, in selection order.
 * Only windows that matched lexically (`score > 0`) contribute; each matching
 * line becomes one `rel:line` row. Rows are dealt round-robin across files,
 * capped at {@link LEXICAL_FALLBACK_ROWS}, so one keyword-dense file cannot
 * crowd out every other file that was read.
 */
function fallbackMatches(
	files: readonly FilePlan[],
	entries: readonly FileEntry[],
	keywords: readonly string[],
): FindLexicalMatch[] {
	if (keywords.length === 0) return [];
	const perFile: FindLexicalMatch[][] = [];
	for (const plan of files) {
		const rows: FindLexicalMatch[] = [];
		for (const passage of plan.passages) {
			if (passage.score <= 0 || rows.length >= LEXICAL_FALLBACK_ROWS) continue;
			const stripped = lines(plainContent(passage));
			for (let i = 0; i < stripped.length && rows.length < LEXICAL_FALLBACK_ROWS; i++) {
				const snippet = stripped[i]!;
				const lower = snippet.toLowerCase();
				if (!keywords.some(keyword => lower.includes(keyword))) continue;
				rows.push({
					rel: entries[plan.node]!.rel,
					line: passage.start + i,
					snippet: takeChars(snippet, LEXICAL_FALLBACK_SNIPPET),
				});
			}
		}
		if (rows.length > 0) perFile.push(rows);
	}
	const out: FindLexicalMatch[] = [];
	for (let i = 0; ; i++) {
		let added = false;
		for (const rows of perFile) {
			if (i >= rows.length || out.length >= LEXICAL_FALLBACK_ROWS) continue;
			out.push(rows[i]!);
			added = true;
		}
		if (!added || out.length >= LEXICAL_FALLBACK_ROWS) return out;
	}
}

class Cascade {
	readonly #options: CascadeOptions;
	/** Caller cancellation and the deadline: every request and scan stops on either. */
	readonly #signal: AbortSignal | undefined;
	readonly stats: FindStats = {
		listed: 0,
		requests: 0,
		failed: 0,
		expired: 0,
		unanswered: 0,
		judged: 0,
		filesRead: 0,
		filesVerified: 0,
		fileBytes: 0,
		inputTokens: 0,
		outputTokens: 0,
		cost: 0,
		apiMs: 0,
		windowsJudged: 0,
		windowsPruned: 0,
		mapCards: 0,
		failures: [],
	};

	constructor(options: CascadeOptions) {
		this.#options = options;
		const { signal, deadline } = options;
		this.#signal = signal && deadline ? AbortSignal.any([signal, deadline]) : (signal ?? deadline);
	}

	#fail(phase: string, error: unknown): void {
		const message = `${phase}: ${error instanceof Error ? error.message : String(error)}`;
		const { failures } = this.stats;
		if (failures.length < FAILURES_KEPT && !failures.includes(message)) failures.push(message);
	}

	/** Share unused time across the remaining waves. Only verification can spend it all. */
	#budgetMs(phases: number): number | undefined {
		const { deadlineAt } = this.#options;
		return deadlineAt === undefined ? undefined : Math.max(1, Math.floor((deadlineAt - performance.now()) / phases));
	}

	async #ask(judge: Judge, request: Request, signal: AbortSignal | undefined): Promise<Outcome> {
		const { slots } = this.#options;
		if (slots) {
			try {
				await slots.acquire(signal);
			} catch {
				throwIfAborted(this.#signal);
				// The wave's time ran out before a slot freed: never sent, so not counted as a request.
				return { ok: false, error: "ranking budget expired" };
			}
		}
		const started = performance.now();
		try {
			// A judge that settles after the abort is not waited for, so nothing reaches the stats once the call ended.
			const result = await untilAborted(signal, () => judge.judge(request, { signal }));
			this.stats.requests++;
			this.stats.apiMs += performance.now() - started;
			this.stats.inputTokens += result.usage.input;
			this.stats.outputTokens += result.usage.output;
			this.stats.cost += result.usage.cost.total;
			return { ok: true, result };
		} catch (error) {
			throwIfAborted(this.#signal);
			this.stats.requests++;
			this.stats.apiMs += performance.now() - started;
			// A wave's time share running out says the judge is slow, not that it failed.
			if (signal?.aborted) {
				this.stats.expired++;
				return { ok: false, error: "ranking budget expired" };
			}
			this.stats.failed++;
			return { ok: false, error };
		} finally {
			slots?.release();
		}
	}

	/**
	 * Run every job through `judge`, with at most {@link PARALLEL} requests in flight, handing each
	 * outcome to `settle` in completion order. Resolves once the queue drains;
	 * on an abort, rejects once every worker has stopped.
	 */
	async #dispatch<J extends { request: Request }>(
		judge: Judge,
		jobs: readonly J[],
		signal: AbortSignal | undefined,
		settle: (job: J, outcome: Outcome) => void,
	) {
		let next = 0;
		const worker = async () => {
			while (next < jobs.length) {
				throwIfAborted(this.#signal);
				const job = jobs[next++]!;
				// A spent wave budget settles the rest unsent, so the stats count only requests made.
				if (signal?.aborted) settle(job, { ok: false, error: "ranking budget expired" });
				else settle(job, await this.#ask(judge, job.request, signal));
			}
		};
		const settled = await Promise.allSettled(Array.from({ length: Math.min(PARALLEL, jobs.length) }, worker));
		const stopped = settled.find(result => result.status === "rejected");
		if (stopped) throw stopped.reason;
	}

	async run(): Promise<CascadeResult> {
		const { root, filesystem, query, includeHidden, onProgress, spotlight } = this.#options;
		const signal = this.#signal;
		const keywords = deriveKeywords(query, this.#options.extraKeywords);
		const singleFile = root.type === "file";
		const native = filesystem.shellFilesystem();

		if (!singleFile) onProgress?.("lexical scan");
		if (singleFile) {
			const entries = await listFiles(root, { includeHidden, filesystem: native, signal });
			this.stats.listed = entries.length;
			return this.#runSingleFile(entries, keywords);
		}

		if (spotlight) {
			// List uncontended first (~1-85ms), then either verify tiny scopes in one wave
			// or launch Spotlight filename ranking concurrently with the lexical scan.
			const entries = await listFiles(root, { includeHidden, filesystem: native, signal });
			this.stats.listed = entries.length;
			if (entries.length === 0) {
				const ranking: CascadeRanking = { ranker: "direct", candidates: 0, read: [], judgeRequestsSaved: 0 };
				return this.#buildResult([], entries, [], keywords, ranking, false, 0, undefined);
			}
			const direct = await this.#tryDirectScope(entries, keywords);
			if (direct) return direct;
			return this.#runSpotlightSearch(entries, keywords, spotlight, native);
		}

		const scanMs = this.#budgetMs(4);
		const [entries, index] = await Promise.all([
			listFiles(root, { includeHidden, filesystem: native, signal }),
			grepIndex(root.path, keywords, {
				includeHidden,
				filesystem: native,
				signal,
				timeoutMs: scanMs === undefined ? SCAN_TIMEOUT_MS : undefined,
				budgetMs: scanMs === undefined ? undefined : Math.min(scanMs, SCAN_TIMEOUT_MS),
			}),
		]);
		this.stats.listed = entries.length;
		return this.#runJudgeCascade(entries, index, keywords, [], {
			ranker: "judge",
			candidates: Math.min(entries.length, JUDGE_CANDIDATES),
			read: [],
			judgeRequestsSaved: 0,
		});
	}

	/** Explicit single file: verify every window whole or refuse. */
	async #runSingleFile(entries: readonly FileEntry[], keywords: string[]): Promise<CascadeResult> {
		const { query, onProgress } = this.#options;
		const weights = keywords.map(() => 1);
		const ranking: CascadeRanking = {
			ranker: "judge",
			candidates: entries.length,
			read: entries.map(entry => entry.rel),
			judgeRequestsSaved: 0,
		};
		if (entries.length === 0) {
			return this.#buildResult([], entries, [], keywords, ranking, false, 0, undefined);
		}
		onProgress?.(`reading ${entries.length} files`);
		const files = await this.#readFiles(
			entries.map((_, node) => node),
			entries,
			keywords,
			weights,
			true,
		);
		const verifyJobs = this.#singleFileVerifyJobs(query, files, entries);
		const totalPassages = files.reduce((sum, plan) => sum + plan.passages.length, 0);
		onProgress?.(`verifying ${totalPassages} passages in ${files.length} files`);
		const { results, timeout } = await this.#verifyBatches(verifyJobs, totalPassages, false);
		return this.#buildResult(files, entries, [], keywords, ranking, false, 0, timeout, results);
	}

	/**
	 * 1-wave direct verification when a Spotlight-enabled directory search is small enough
	 * that every file's passages fit in one parallel verification wave (≤ {@link PARALLEL}
	 * multi-file 24 KB batches). Returns `undefined` when the scope needs Wave 1 ranking.
	 */
	async #tryDirectScope(entries: readonly FileEntry[], keywords: string[]): Promise<CascadeResult | undefined> {
		if (entries.length > DIRECT_SCOPE_MAX_FILES) return undefined;
		let totalBytes = 0;
		for (const entry of entries) {
			totalBytes += entry.size;
			if (totalBytes > DIRECT_SCOPE_BYTES) return undefined;
		}
		const { query, onProgress } = this.#options;
		const weights = keywords.map(() => 1);
		onProgress?.(`reading ${entries.length} files`);
		const files = await this.#readFiles(
			entries.map((_, node) => node),
			entries,
			keywords,
			weights,
			false,
		);
		const items: VerifyItem[] = [];
		files.forEach((plan, f) => {
			const rel = entries[plan.node]!.rel;
			for (const passage of plan.passages) {
				items.push({ f, rel, passage, bytes: Buffer.byteLength(plainContent(passage)) });
			}
		});
		const verifyJobs = packVerifyBatches(query, items);
		if (verifyJobs.length > PARALLEL) return undefined;
		const sketchCardsPerBatch = Math.min(
			SKETCH_CARDS_MAX,
			Math.max(1, Math.floor(SKETCH_STATE_BYTES / SKETCH_BYTES)),
		);
		const ranking: CascadeRanking = {
			ranker: "direct",
			candidates: entries.length,
			read: entries.map(entry => entry.rel),
			judgeRequestsSaved:
				Math.ceil(Math.min(entries.length, JUDGE_CANDIDATES) / NAME_BATCH) +
				Math.ceil(items.length / sketchCardsPerBatch),
		};
		if (items.length === 0) {
			return this.#buildResult(files, entries, [], keywords, ranking, false, 0, undefined);
		}
		onProgress?.(`verifying ${items.length} passages in ${files.length} files`);
		const { results, timeout } = await this.#verifyBatches(verifyJobs, items.length, false);
		return this.#buildResult(files, entries, [], keywords, ranking, false, 0, timeout, results);
	}

	/**
	 * Spotlight 2-wave search: concurrent filename ranking + lexical count scan, then
	 * direct multi-file packed verification without a sketch wave. Falls back to the
	 * judge cascade on Spotlight failure.
	 */
	async #runSpotlightSearch(
		entries: readonly FileEntry[],
		keywords: string[],
		spotlight: CascadeSpotlight,
		native: ShellFilesystem,
	): Promise<CascadeResult> {
		const { root, query, includeHidden, onProgress } = this.#options;
		const scanMs = this.#budgetMs(4);
		const grepPromise = grepIndex(root.path, keywords, {
			includeHidden,
			filesystem: native,
			signal: this.#options.signal,
			budgetSignal: this.#options.deadline,
			timeoutMs: scanMs === undefined ? SCAN_TIMEOUT_MS : undefined,
			budgetMs: scanMs === undefined ? undefined : Math.min(scanMs, SCAN_TIMEOUT_MS),
		});

		const nameScore: (number | undefined)[] = [];
		const ranking: CascadeRanking = {
			ranker: "judge",
			candidates: Math.min(entries.length, JUDGE_CANDIDATES),
			read: [],
			judgeRequestsSaved: 0,
		};

		const probeRequest = spotlightNames(query, [], spotlight.thinking);
		let index: GrepIndex;
		let deadlineHit: boolean;
		if (spotlightFitsAll(probeRequest, entries)) {
			// All filenames fit inside Spotlight's 1M context: launch Wave 1 immediately without waiting on grep.
			const [hit, grepResult] = await Promise.all([
				this.#untilDeadline(this.#spotlightNames(spotlight, undefined, entries, nameScore, ranking)),
				grepPromise,
			]);
			deadlineHit = hit;
			index = grepResult;
		} else {
			// Mega-repo (> 1M filename tokens): wait for lexical scores to choose the strongest prefix.
			index = await grepPromise;
			const weights = idf(index);
			const ranked = this.#rankLexical(entries, index, weights, keywords);
			deadlineHit = await this.#untilDeadline(this.#spotlightNames(spotlight, ranked, entries, nameScore, ranking));
		}

		if (ranking.ranker !== "spotlight") {
			// Spotlight failed or timed out before answering: hand off cleanly to the judge cascade.
			return this.#runJudgeCascade(entries, index, keywords, nameScore, ranking, deadlineHit);
		}

		if (index.partial) {
			index.filesScanned = entries.length;
			this.#fail("lexical scan", "scan budget expired; using partial keyword counts");
		}
		const weights = idf(index);
		const ranked = this.#rankLexical(entries, index, weights, keywords);
		const selected = this.#selectFiles(ranked, nameScore);
		ranking.read = selected.map(node => entries[node]!.rel);
		onProgress?.(`reading ${selected.length} files`);
		const files = await this.#readFiles(selected, entries, keywords, weights, false);

		// Direct multi-file packed verification: skip Wave 2 sketches completely.
		const totalWindows = files.reduce((sum, plan) => sum + plan.passages.length, 0);
		const sketchCardsPerBatch = Math.min(
			SKETCH_CARDS_MAX,
			Math.max(1, Math.floor(SKETCH_STATE_BYTES / SKETCH_BYTES)),
		);
		ranking.judgeRequestsSaved += Math.ceil(totalWindows / sketchCardsPerBatch);
		const verifyItems = deadlineHit ? [] : this.#selectDirectPassages(files, entries);
		if (!deadlineHit) this.stats.windowsPruned += totalWindows - verifyItems.length;
		const verifyJobs = packVerifyBatches(query, verifyItems);
		const filesTouched = new Set(verifyItems.map(item => item.f)).size;
		if (!deadlineHit) onProgress?.(`verifying ${verifyItems.length} passages in ${filesTouched} files`);
		const { results, timeout } = await this.#verifyBatches(verifyJobs, verifyItems.length, deadlineHit);
		return this.#buildResult(
			files,
			entries,
			nameScore,
			keywords,
			ranking,
			Boolean(index.partial),
			0,
			timeout,
			results,
		);
	}

	/** Judge-only 3-wave cascade: filename batches → sketch routing → per-file passage verification. */
	async #runJudgeCascade(
		entries: readonly FileEntry[],
		index: GrepIndex | undefined,
		keywords: string[],
		nameScore: (number | undefined)[],
		ranking: CascadeRanking,
		initialDeadlineHit = false,
	): Promise<CascadeResult> {
		const { root, query, onProgress } = this.#options;
		const signal = this.#signal;
		if (index?.partial) {
			// The interrupted native scan has no final file count. Use the independent listing for IDF.
			index.filesScanned = entries.length;
			this.#fail("lexical scan", "scan budget expired; using partial keyword counts");
		}
		const weights = index ? idf(index) : keywords.map(() => 1);
		const ranked = this.#rankLexical(entries, index, weights, keywords);
		// If even 20 names couldn't fit, fill the read budget from the lexical leaders as usual.
		ranked.length = Math.max(ranking.candidates, Math.min(FILES, ranked.length));

		let deadlineHit = initialDeadlineHit;
		let namesStalled = false;
		if (!deadlineHit && ranked.length > 0) {
			const project = path.basename(root.path);
			const nameJobs = chunks(ranked, NAME_BATCH).map(batch => ({
				batch,
				request: nameBatch(
					project,
					query,
					batch.map(({ node }) => entries[node]!),
				),
			}));
			let named = 0;
			let answered = 0;
			onProgress?.(`filename ranking 0/${ranked.length}`);
			const nameSignal = ptree.combineSignals(signal, this.#budgetMs(3));
			const naming = this.#dispatch(this.#options.judge, nameJobs, nameSignal, (job, outcome) => {
				named += job.batch.length;
				if (outcome.ok) answered++;
				else this.#fail("filenames", outcome.error);
				job.batch.forEach(({ node }, k) => {
					const p = noul(outcome, entryKey(k));
					nameScore[node] = p;
					if (p === undefined) {
						if (outcome.ok) this.stats.unanswered++;
					} else {
						this.stats.judged++;
					}
				});
				onProgress?.(`filename ranking ${named}/${ranked.length}`);
			});
			deadlineHit = await this.#untilDeadline(naming);
			// A judge that answered no filename batch within its share would spend the sketch share
			// the same way: route on lexical rank alone and hand verification the rest of the budget.
			namesStalled = !deadlineHit && nameSignal?.aborted === true && answered === 0;
		}

		const selected = this.#selectFiles(ranked, nameScore);
		ranking.read = selected.map(node => entries[node]!.rel);
		onProgress?.(`reading ${selected.length} files`);
		const files = await this.#readFiles(selected, entries, keywords, weights, false);

		// Wave 2: sketch routing over mixed-file cards.
		const cards: { f: number; p: number }[] = [];
		files.forEach((plan, f) => plan.passages.forEach((_, p) => cards.push({ f, p })));
		let sketchSentBytes = 0;
		const candidates: { f: number; p: number; score: number }[] = [];
		if (!deadlineHit) {
			if (namesStalled) {
				// Unrouted passages qualify at the cutoff and order by lexical passage score below.
				cards.forEach(card => candidates.push({ ...card, score: CUTOFF }));
				this.#fail("sketches", "skipped: the judge answered no filename batch in time");
			} else {
				const sketchJobs = chunks(
					cards,
					Math.min(SKETCH_CARDS_MAX, Math.max(1, Math.floor(SKETCH_STATE_BYTES / SKETCH_BYTES))),
				).map(batch => {
					const sketches: SketchCard[] = batch.map(({ f, p }) => {
						const text = sketch(files[f]!.passages[p]!, keywords, weights, SKETCH_BYTES);
						sketchSentBytes += Buffer.byteLength(text);
						return { fileKey: `f${f}`, rel: entries[files[f]!.node]!.rel, sketch: text };
					});
					return { batch, request: sketchBatch(query, sketches) };
				});
				this.stats.mapCards += cards.length;
				onProgress?.(`scoring ${cards.length} passage sketches across ${files.length} files`);
				const sketchSignal = ptree.combineSignals(signal, this.#budgetMs(2));
				const scoring = this.#dispatch(this.#options.judge, sketchJobs, sketchSignal, (job, outcome) => {
					if (!outcome.ok) this.#fail("sketches", outcome.error);
					job.batch.forEach(({ f, p }, k) => {
						const score = noul(outcome, passageKey(k));
						if (score === undefined && outcome.ok) this.stats.unanswered++;
						// Unknowns still qualify, but must not crowd stronger answers out of verification.
						candidates.push({ f, p, score: score ?? CUTOFF });
					});
				});
				deadlineHit = await this.#untilDeadline(scoring);
			}
		}
		candidates.sort(
			(a, b) =>
				b.score - a.score ||
				files[b.f]!.passages[b.p]!.score - files[a.f]!.passages[a.p]!.score ||
				compareRel(entries[files[a.f]!.node]!, entries[files[b.f]!.node]!) ||
				files[a.f]!.passages[a.p]!.start - files[b.f]!.passages[b.p]!.start,
		);
		const survivors = deadlineHit
			? []
			: candidates.filter(candidate => candidate.score >= CUTOFF).slice(0, FULL_LIMIT);
		if (!deadlineHit) this.stats.windowsPruned += cards.length - survivors.length;

		// Wave 3: queue each per-file batch at its strongest survivor's rank, then fill it in place.
		const batchSize = Math.max(1, Math.floor(VERIFY_STATE_BYTES / WINDOW_BYTES));
		const lastBatch = new Map<number, Passage[]>();
		const batches: { f: number; passages: Passage[] }[] = [];
		for (const { f, p } of survivors) {
			let passages = lastBatch.get(f);
			if (!passages || passages.length === batchSize) {
				passages = [];
				lastBatch.set(f, passages);
				batches.push({ f, passages });
			}
			passages.push(files[f]!.passages[p]!);
		}
		const verifyJobs: VerifyJob[] = batches.map(({ f, passages }) => {
			const rel = entries[files[f]!.node]!.rel;
			passages.sort((a, b) => a.start - b.start);
			return {
				items: passages.map(passage => ({ f, rel, passage, bytes: Buffer.byteLength(plainContent(passage)) })),
				request: passageBatch(query, rel, passages),
			};
		});
		if (!deadlineHit) onProgress?.(`verifying ${survivors.length} passages in ${lastBatch.size} files`);
		const { results, timeout } = await this.#verifyBatches(verifyJobs, survivors.length, deadlineHit);
		return this.#buildResult(
			files,
			entries,
			nameScore,
			keywords,
			ranking,
			Boolean(index?.partial),
			sketchSentBytes,
			timeout,
			results,
		);
	}

	#rankLexical(
		entries: readonly FileEntry[],
		index: GrepIndex | undefined,
		weights: readonly number[],
		keywords: readonly string[],
	): { node: number; lex: number }[] {
		const noCounts = Array.from({ length: keywords.length }, () => 0);
		return entries
			.map((entry, node) => ({
				node,
				lex: index ? fileScore(index.perFileKw.get(entry.rel) ?? noCounts, weights, entry.rel, keywords) : 0,
			}))
			.sort((a, b) => b.lex - a.lex || a.node - b.node);
	}

	/**
	 * The two strongest lexical candidates are read regardless of the name judgment;
	 * the rest of the read budget follows name score, then lexical rank.
	 */
	#selectFiles(ranked: { node: number; lex: number }[], nameScore: readonly (number | undefined)[]): number[] {
		const selected = ranked.slice(0, Math.min(FILES, 2)).map(candidate => candidate.node);
		const byName = [...ranked].sort((a, b) => (nameScore[b.node] ?? 0) - (nameScore[a.node] ?? 0) || b.lex - a.lex);
		for (const candidate of byName) {
			if (selected.length >= FILES) break;
			if (!selected.includes(candidate.node)) selected.push(candidate.node);
		}
		return selected;
	}

	async #readFiles(
		selected: readonly number[],
		entries: readonly FileEntry[],
		keywords: readonly string[],
		weights: readonly number[],
		singleFile: boolean,
	): Promise<FilePlan[]> {
		const { filesystem } = this.#options;
		const plans = await Promise.all(
			selected.map(async (node): Promise<FilePlan | undefined> => {
				const entry = entries[node]!;
				try {
					const read = await readText(filesystem, entry.path, singleFile ? FILE_BYTES : READ_LIMIT);
					if (singleFile && read.truncated) {
						throw new ToolError(
							`find cannot judge the whole explicit file: exceeds the ${formatBytes(FILE_BYTES)} read limit`,
						);
					}
					const all = windows(read.text, WINDOW_BYTES, keywords, weights);
					if (singleFile && all.some(passage => passage.truncated)) {
						throw new ToolError(
							`find cannot judge the whole explicit file: a line exceeds the ${formatBytes(WINDOW_BYTES)} passage limit`,
						);
					}
					if (singleFile && all.length > FILE_WINDOWS) {
						throw new ToolError(
							`find cannot judge the whole explicit file: ${all.length} passages exceed the ${FILE_WINDOWS}-passage budget`,
						);
					}
					const passages = singleFile ? all : selectWindows(all, WINDOWS);
					if (passages.length === 0) return undefined;
					return { node, total: lines(read.text).length, truncated: read.truncated, passages };
				} catch (error) {
					if (error instanceof ToolError) throw error;
					// Binary and blank files are expected misses, not failures worth reporting.
					if (!(error instanceof ReadTextError) || error.kind === "io") {
						if (singleFile) {
							throw new ToolError(
								`find cannot judge the whole explicit file: ${error instanceof Error ? error.message : String(error)}`,
							);
						}
						this.#fail(`read ${entry.rel}`, error);
					}
					return undefined;
				}
			}),
		);
		return plans.filter((plan): plan is FilePlan => plan !== undefined);
	}

	/**
	 * Deal windows round-robin across read files in priority order (lexically matched
	 * windows first, then whole-file spread) up to the direct-verification byte and
	 * passage caps, then regroup by file priority and line order for tight packing.
	 */
	#selectDirectPassages(files: readonly FilePlan[], entries: readonly FileEntry[]): VerifyItem[] {
		const orderedPerFile = files.map((plan, f) => ({
			f,
			rel: entries[plan.node]!.rel,
			passages: orderWindowsForVerify(plan.passages),
		}));
		const picked: VerifyItem[] = [];
		let usedBytes = 0;
		for (let round = 0; picked.length < DIRECT_VERIFY_PASSAGES && usedBytes < DIRECT_VERIFY_BYTES; round++) {
			let added = false;
			for (const file of orderedPerFile) {
				if (round >= file.passages.length || picked.length >= DIRECT_VERIFY_PASSAGES) continue;
				const passage = file.passages[round]!;
				const bytes = Buffer.byteLength(plainContent(passage));
				if (picked.length > 0 && usedBytes + bytes > DIRECT_VERIFY_BYTES) continue;
				picked.push({ f: file.f, rel: file.rel, passage, bytes });
				usedBytes += bytes;
				added = true;
			}
			if (!added) break;
		}
		picked.sort((a, b) => a.f - b.f || a.passage.start - b.passage.start);
		return picked;
	}

	#singleFileVerifyJobs(query: string, files: readonly FilePlan[], entries: readonly FileEntry[]): VerifyJob[] {
		const batchSize = Math.max(1, Math.floor(VERIFY_STATE_BYTES / WINDOW_BYTES));
		const jobs: VerifyJob[] = [];
		files.forEach((plan, f) => {
			const rel = entries[plan.node]!.rel;
			for (const batch of chunks(plan.passages, batchSize)) {
				jobs.push({
					items: batch.map(passage => ({ f, rel, passage, bytes: Buffer.byteLength(plainContent(passage)) })),
					request: passageBatch(query, rel, batch),
				});
			}
		});
		return jobs;
	}

	async #verifyBatches(
		verifyJobs: readonly VerifyJob[],
		totalPassages: number,
		deadlineHit: boolean,
	): Promise<{ results: Map<number, VerifiedFile>; timeout: FindTimeout | undefined }> {
		const results = new Map<number, VerifiedFile>();
		let timeout: FindTimeout | undefined = deadlineHit ? { verified: 0, passages: 0 } : undefined;
		if (deadlineHit || verifyJobs.length === 0) return { results, timeout };
		const verifier = this.#options.verifyJudge ?? this.#options.judge;
		const verification = this.#dispatch(verifier, verifyJobs, this.#signal, (job, outcome) => {
			if (!outcome.ok) {
				this.#fail("verification", outcome.error);
				return;
			}
			job.items.forEach(({ f, passage }, k) => {
				const score = noul(outcome, passageKey(k));
				if (score === undefined) {
					this.stats.unanswered++;
					return;
				}
				let entry = results.get(f);
				if (!entry) {
					entry = { score: 0, heat: [], lines: 0, bytes: 0 };
					results.set(f, entry);
				}
				const text = plainContent(passage);
				entry.score = Math.max(entry.score, score);
				entry.heat.push({
					start: passage.start,
					end: passage.end,
					p: score,
					snippet: takeChars(lines(text).find(line => line.trim().length > 0) ?? "", 100),
				});
				entry.lines += passage.end - passage.start + 1;
				entry.bytes += Buffer.byteLength(text);
				this.stats.windowsJudged++;
			});
		});
		if (await this.#untilDeadline(verification)) {
			timeout = { verified: this.stats.windowsJudged, passages: totalPassages };
		}
		return { results, timeout };
	}

	#buildResult(
		files: readonly FilePlan[],
		entries: readonly FileEntry[],
		nameScore: readonly (number | undefined)[],
		keywords: string[],
		ranking: CascadeRanking,
		indexPartial: boolean,
		sketchSentBytes: number,
		timeout: FindTimeout | undefined,
		results: ReadonlyMap<number, VerifiedFile> = new Map(),
	): CascadeResult {
		const threshold = this.#options.threshold ?? THRESHOLD;
		const hits: FindHit[] = [];
		this.stats.filesRead = files.length;
		for (const [f, entry] of results) {
			const plan = files[f]!;
			if (entry.heat.length > 0) this.stats.filesVerified++;
			this.stats.fileBytes += entry.bytes;
			if (entry.score < threshold) continue;
			hits.push({
				rel: entries[plan.node]!.rel,
				nameScore: nameScore[plan.node],
				contentScore: entry.score,
				ranges: mergeHeat(entry.heat, threshold),
				linesSeen: entry.lines,
				truncated: plan.truncated || entry.lines < plan.total,
			});
		}
		this.stats.fileBytes += sketchSentBytes;
		hits.sort((a, b) => b.contentScore - a.contentScore);
		const { requests, failed, expired } = this.stats;
		const partial = failed > 0 || expired > 0 || timeout || indexPartial;
		const coverage: FindCoverage =
			failed > 0 && failed + expired === requests ? "unavailable" : partial ? "partial" : "complete";
		// Every judge request failed, or the deadline fired before any hit was
		// verified, but the search already read the strongest files and cut
		// keyword windows: surface those literal matches so the caller need not
		// re-run the search with grep.
		const lexicalFallback =
			coverage === "unavailable" || (timeout !== undefined && hits.length === 0)
				? fallbackMatches(files, entries, keywords)
				: [];
		return { hits, coverage, threshold, keywords, stats: this.stats, ranking, timeout, lexicalFallback };
	}

	/** Await a judge wave; resolves true when the deadline (not the caller) cut it short, rethrows anything else. */
	async #untilDeadline(wave: Promise<void>): Promise<boolean> {
		try {
			await wave;
			return false;
		} catch (error) {
			if (!this.#options.deadline?.aborted || this.#options.signal?.aborted) throw error;
			return true;
		}
	}

	/**
	 * Score filenames with Spotlight. Normal repositories go in one path-ordered request;
	 * huge repositories (> {@link SPOTLIGHT_SHARD_THRESHOLD_BYTES} of path text) shard whole
	 * directories into parallel single-window calls followed by one tiny Pass-2 global tournament
	 * so Spotlight stays fast and avoids multi-window timeouts.
	 */
	async #spotlightNames(
		spotlight: CascadeSpotlight,
		ranked: readonly { node: number }[] | undefined,
		entries: readonly FileEntry[],
		nameScore: (number | undefined)[],
		ranking: CascadeRanking,
	): Promise<void> {
		const { query, onProgress, deadlineAt } = this.#options;
		let indices: number[];
		let capped = false;
		if (ranked === undefined) {
			indices = entries.map((_, node) => node);
		} else {
			const probe = spotlightNames(query, [], spotlight.thinking);
			const count = spotlightNameCount(probe, ranked, entries);
			if (!count) return;
			capped = count < entries.length;
			indices = capped
				? ranked
						.slice(0, count)
						.map(candidate => candidate.node)
						.sort((a, b) => a - b)
				: entries.map((_, node) => node);
		}
		if (indices.length === 0) return;

		// In addition to the client's configured timeout, leave at least half the
		// remaining find budget for verification (and fallback if Spotlight fails).
		const ms = deadlineAt === undefined ? undefined : Math.floor((deadlineAt - performance.now()) / 2);
		if (ms !== undefined && ms <= 0) return;
		const timeout = ms === undefined ? undefined : AbortSignal.timeout(ms);
		const signal = timeout && this.#signal ? AbortSignal.any([timeout, this.#signal]) : (timeout ?? this.#signal);
		onProgress?.(`spotlight ranking ${indices.length} files`);
		const started = performance.now();
		let pathBytes = 0;
		for (const node of indices) pathBytes += Buffer.byteLength(entries[node]!.rel) + 1;

		try {
			let inputTokens = 0;
			let costUsd = 0;
			let apiMs = 0;
			let spotlightMs = 0;
			if (!capped && pathBytes > SPOTLIGHT_SHARD_THRESHOLD_BYTES) {
				const shardCount = Math.min(
					SPOTLIGHT_MAX_SHARDS,
					Math.max(2, Math.ceil(pathBytes / SPOTLIGHT_SHARD_TARGET_BYTES)),
				);
				const shards = dirInterleavedShards(indices, entries, shardCount);
				const replies = await untilAborted(signal, () =>
					Promise.all(
						shards.map(shard =>
							spotlight.client.rank(
								spotlightNames(
									query,
									shard.map(node => entries[node]!.rel),
									spotlight.thinking,
								),
								signal,
							),
						),
					),
				);
				const finalists: number[] = [];
				let maxShardMs = 0;
				replies.forEach((reply, s) => {
					inputTokens += reply.inputTokens;
					costUsd += reply.costUsd;
					apiMs += reply.ms;
					maxShardMs = Math.max(maxShardMs, reply.ms);
					const shard = shards[s]!;
					const scores = reply.scores[SPOTLIGHT_FILES]!;
					const top = shard
						.map((node, i) => ({ node, score: scores[i]! }))
						.sort((a, b) => b.score - a.score)
						.slice(0, SPOTLIGHT_TOURNAMENT_PER_SHARD);
					for (const item of top) finalists.push(item.node);
				});
				finalists.sort((a, b) => a - b);
				const tournament = await untilAborted(signal, () =>
					spotlight.client.rank(
						spotlightNames(
							query,
							finalists.map(node => entries[node]!.rel),
							spotlight.thinking,
						),
						signal,
					),
				);
				inputTokens += tournament.inputTokens;
				costUsd += tournament.costUsd;
				apiMs += tournament.ms;
				spotlightMs = maxShardMs + tournament.ms;
				for (const node of indices) nameScore[node] = 0;
				const globalScores = tournament.scores[SPOTLIGHT_FILES]!;
				for (let i = 0; i < finalists.length; i++) nameScore[finalists[i]!] = globalScores[i];
			} else {
				const items = indices.map(node => entries[node]!.rel);
				const reply = await untilAborted(signal, () =>
					spotlight.client.rank(spotlightNames(query, items, spotlight.thinking), signal),
				);
				inputTokens = reply.inputTokens;
				costUsd = reply.costUsd;
				apiMs = reply.ms;
				spotlightMs = reply.ms;
				const scores = reply.scores[SPOTLIGHT_FILES]!;
				for (let i = 0; i < indices.length; i++) nameScore[indices[i]!] = scores[i];
			}
			this.stats.judged += indices.length;
			// Spend shows in the report's totals; `requests` stays the judge's, since it decides coverage.
			this.stats.inputTokens += inputTokens;
			this.stats.cost += costUsd;
			this.stats.apiMs += apiMs;
			ranking.ranker = "spotlight";
			ranking.judgeRequestsSaved = Math.ceil(Math.min(entries.length, JUDGE_CANDIDATES) / NAME_BATCH);
			ranking.candidates = indices.length;
			ranking.spotlight = { ms: spotlightMs, inputTokens, costUsd };
		} catch (error) {
			throwIfAborted(this.#options.signal);
			const message = this.#options.deadline?.aborted
				? "find deadline reached during Spotlight ranking"
				: timeout?.aborted
					? `spotlight: no answer within ${ms} ms`
					: error instanceof SpotlightError
						? error.message
						: undefined;
			if (message === undefined) throw error;
			this.#fail("filenames", message);
			ranking.spotlight = {
				ms: Math.round(performance.now() - started),
				inputTokens: 0,
				costUsd: 0,
				error: message,
			};
			throwIfAborted(this.#signal);
		}
	}
}

/** Run one cascade search over `options.root`. Judge failures degrade coverage and are reported in `stats.failures`, never thrown. */
export function runCascade(options: CascadeOptions): Promise<CascadeResult> {
	return new Cascade(options).run();
}
