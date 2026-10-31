/**
 * Cascade search: semantic passage maps before full-source reading.
 *
 * 1. Lexical scan ranks every eligible file by query keywords.
 * 2. Filename ranking judges the top candidates by name and place in the tree,
 *    or Spotlight scores them all in one request (the `spotlight` ranker).
 * 3. Passage scoring reads the strongest files, cuts them into byte-bounded
 *    windows, and judges a budgeted verbatim sketch of each window.
 * 4. Verification judges the complete text of the sketches that survived, through `verifyJudge` when one is given.
 *
 * An explicitly named file skips filename ranking and sketches: a sketch cannot
 * stand for a whole file. Every window goes to verification within the same
 * passage budget, and a file that cannot be judged whole is refused, never
 * reported as a miss.
 *
 * Sketch judgments are only routing signals: a reported heat range always
 * comes from a complete passage. Each judged phase runs its requests through
 * a bounded-parallel dispatcher and drains fully before the next begins.
 */
import * as path from "node:path";
import type { Judge, JudgmentResult, NoulQuestion } from "@oh-my-pi/pi-ai";
import type { FindCoverage, FindHit, FindLexicalMatch, FindStats, FindTimeout } from "../details/find";
import { formatBytes, ptree, untilAborted } from "@oh-my-pi/pi-utils";
import { ToolError } from "../tool-errors";
import type { InternalUrlFilesystem } from "../../internal-urls/url-filesystem";
import { type SpotlightClient, SpotlightError } from "../../spotlight/client";
import type { SpotlightThinking } from "../../spotlight/types";
import type { Semaphore } from "../../task/parallel";
import { throwIfAborted } from "../tool-errors";
import { fileScore, grepIndex, idf } from "./lexical";
import { keywords as deriveKeywords } from "./keywords";
import { type HeatRange, mergeHeat, type Passage, plainContent, selectWindows, sketch, windows } from "./passages";
import {
	entryKey,
	nameBatch,
	passageBatch,
	passageKey,
	type Request,
	SPOTLIGHT_FILES,
	type SketchCard,
	sketchBatch,
	spotlightNameCount,
	spotlightNames,
} from "./questions";
import { lines, readText, ReadTextError, takeChars } from "./text";
import { type FileEntry, INELIGIBLE_DIR_GLOBS, INELIGIBLE_FILE_GLOBS, listFiles, type SearchRoot } from "./tree";

/** Requests in flight per dispatched phase, and per session across its concurrent searches. */
export const PARALLEL = 16;
/** Files per filename-ranking request. */
const NAME_BATCH = 64;
/** Lexically ranked files that receive a filename judgment. */
const JUDGE_CANDIDATES = 128;
/** Files whose content is read and sketched. */
const FILES = 20;
/** Windows kept per read file. */
const WINDOWS = 24;
/** Bytes per window, tags included. */
const WINDOW_BYTES = 8192;
/** Bytes per sketch card. */
const SKETCH_BYTES = 384;
/** Complete passages verified across all files. */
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
/** Wall-clock budget for the native lexical scan. */
const SCAN_TIMEOUT_MS = 30_000;
/** Native walk limits keep the initial scan and its retained results bounded. */
const SCAN_MAX_FILES = 20_000;
const SCAN_MAX_BYTES = 256 * 1024 * 1024;
/** Distinct failure messages retained for the report. */
const FAILURES_KEPT = 5;

/** Ranks eligible filenames in one Spotlight request instead of the judge's name batches. */
export interface CascadeSpotlight {
	client: Pick<SpotlightClient, "rank">;
	thinking: SpotlightThinking;
}

/** How the filename shortlist was ranked, for the experiment journal. */
export interface CascadeRanking {
	/** The ranker whose scores chose the read set: `judge` also when Spotlight failed and the judge took over. */
	ranker: "judge" | "spotlight";
	/** Candidates considered by the ranker that chose the read set. */
	candidates: number;
	/** Root-relative paths whose content was read, in selection order. */
	read: string[];
	/** The Spotlight request, when one was sent. */
	spotlight?: { ms: number; inputTokens: number; costUsd: number; error?: string };
	/** Filename batches the judge did not have to answer. */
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
		const { root, filesystem, query, includeHidden, onProgress } = this.#options;
		const signal = this.#signal;
		const keywords = deriveKeywords(query, this.#options.extraKeywords);
		const singleFile = root.type === "file";

		if (!singleFile) onProgress?.("lexical scan");
		const native = filesystem.shellFilesystem();
		const scanMs = singleFile ? undefined : this.#budgetMs(4);
		const scanController = new AbortController();
		const scanSignal = ptree.combineSignals(signal, scanController.signal) ?? scanController.signal;
		const abortSibling = (error: unknown): never => {
			if (!scanController.signal.aborted) scanController.abort(error);
			throw error;
		};
		let listingPartial = false;
		const [entries, index] = await Promise.all([
			listFiles(root, {
				includeHidden,
				filesystem: native,
				maxScanEntries: SCAN_MAX_FILES,
				maxScanBytes: SCAN_MAX_BYTES,
				onScanLimit: () => {
					listingPartial = true;
				},
				signal: scanSignal,
				timeoutMs: SCAN_TIMEOUT_MS,
			}).catch(abortSibling),
			// A named file's lexical rank cannot reject it; scoring needs no index either.
			singleFile
				? Promise.resolve(undefined)
				: grepIndex(root.path, keywords, {
						includeHidden,
						filesystem: native,
						maxScanFiles: SCAN_MAX_FILES,
						maxScanBytes: SCAN_MAX_BYTES,
						exclude: INELIGIBLE_DIR_GLOBS,
						excludeFiles: INELIGIBLE_FILE_GLOBS,
						signal: scanSignal,
						timeoutMs: scanMs === undefined ? SCAN_TIMEOUT_MS : undefined,
						budgetMs: scanMs === undefined ? undefined : Math.min(scanMs, SCAN_TIMEOUT_MS),
					}).catch(abortSibling),
		]);
		this.stats.listed = entries.length;
		if (listingPartial || index?.partial) {
			if (index?.partial) {
				// The interrupted or capped native scan may not have searched every listed file; use the listing for IDF.
				index.filesScanned = Math.max(index.filesScanned, entries.length);
			}
			const reasons: string[] = [];
			if (listingPartial) reasons.push("file listing hit scan limit");
			if (index?.partial) reasons.push("keyword scan stopped early");
			this.#fail("lexical scan", `${reasons.join("; ")}; using partial coverage`);
		}
		const weights = index ? idf(index) : keywords.map(() => 1);
		const noCounts = Array.from({ length: keywords.length }, () => 0);
		const ranked = entries
			.map((entry, node) => ({
				node,
				lex: index ? fileScore(index.perFileKw.get(entry.rel) ?? noCounts, weights, entry.rel, keywords) : 0,
			}))
			.sort((a, b) => b.lex - a.lex || a.node - b.node);
		const nameScore: (number | undefined)[] = [];
		const ranking: CascadeRanking = {
			ranker: "judge",
			candidates: Math.min(ranked.length, JUDGE_CANDIDATES),
			read: [],
			judgeRequestsSaved: 0,
		};
		// Wave 1: Spotlight considers the whole listing when it fits. The judge
		// only ever ranks its lexical shortlist, including on Spotlight failure.
		let deadlineHit = false;
		if (!singleFile && this.#options.spotlight && ranked.length > 0) {
			deadlineHit = await this.#untilDeadline(
				this.#spotlightNames(this.#options.spotlight, ranked, entries, nameScore, ranking),
			);
		}
		// If even 20 names couldn't fit, fill the read budget from the lexical leaders as usual.
		ranked.length = Math.max(ranking.candidates, Math.min(FILES, ranked.length));
		let namesStalled = false;
		if (!deadlineHit && !singleFile && ranking.ranker === "judge") {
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

		// The two strongest lexical candidates are read regardless of the name
		// judgment; the rest of the budget follows name score, then lexical rank.
		const selected = singleFile
			? ranked.map(candidate => candidate.node)
			: ranked.slice(0, Math.min(FILES, 2)).map(candidate => candidate.node);
		if (!singleFile) {
			ranked.sort((a, b) => (nameScore[b.node] ?? 0) - (nameScore[a.node] ?? 0) || b.lex - a.lex);
			for (const candidate of ranked) {
				if (selected.length >= FILES) break;
				if (!selected.includes(candidate.node)) selected.push(candidate.node);
			}
		}
		ranking.read = selected.map(node => entries[node]!.rel);
		onProgress?.(`reading ${selected.length} files`);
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
					if (!(error instanceof ReadTextError) || error.kind === "io") this.#fail(`read ${entry.rel}`, error);
					return undefined;
				}
			}),
		);
		const files = plans.filter((plan): plan is FilePlan => plan !== undefined);

		// Wave 2: sketch routing over mixed-file cards; a named file verifies every window.
		const cards: { f: number; p: number }[] = [];
		files.forEach((plan, f) => plan.passages.forEach((_, p) => cards.push({ f, p })));
		let sketchSentBytes = 0;
		const candidates: { f: number; p: number; score: number }[] = [];
		if (!deadlineHit) {
			if (singleFile) {
				cards.forEach(card => candidates.push({ ...card, score: 1 }));
			} else if (namesStalled) {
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
			: candidates.filter(candidate => singleFile || candidate.score >= CUTOFF).slice(0, FULL_LIMIT);
		if (!deadlineHit) this.stats.windowsPruned += cards.length - survivors.length;

		// Wave 3: queue each batch at its strongest survivor's rank, then fill it in place.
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
		const verifyJobs = batches.map(({ f, passages }) => {
			const rel = entries[files[f]!.node]!.rel;
			passages.sort((a, b) => a.start - b.start);
			return { f, passages, request: passageBatch(query, rel, passages) };
		});
		if (!deadlineHit) onProgress?.(`verifying ${survivors.length} passages in ${lastBatch.size} files`);
		const results = new Map<number, { score: number; heat: HeatRange[]; lines: number; bytes: number }>();
		let timeout: FindTimeout | undefined = deadlineHit ? { verified: 0, passages: 0 } : undefined;
		const verifier = this.#options.verifyJudge ?? this.#options.judge;
		const verification = this.#dispatch(verifier, verifyJobs, signal, (job, outcome) => {
			if (!outcome.ok) {
				this.#fail("verification", outcome.error);
				return;
			}
			let entry = results.get(job.f);
			if (!entry) {
				entry = { score: 0, heat: [], lines: 0, bytes: 0 };
				results.set(job.f, entry);
			}
			job.passages.forEach((passage, k) => {
				const score = noul(outcome, passageKey(k));
				if (score === undefined) {
					this.stats.unanswered++;
					return;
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
			timeout = { verified: this.stats.windowsJudged, passages: survivors.length };
		}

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
		const partial = failed > 0 || expired > 0 || timeout || index?.partial;
		const coverage: FindCoverage =
			failed > 0 && failed + expired === requests ? "unavailable" : partial ? "partial" : "complete";
		// Every judge request failed, or the deadline fired before any hit was
		// verified, but the lexical pass already read the strongest files and
		// cut keyword windows: surface those literal matches so the caller need
		// not re-run the search with grep.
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
	 * Fit one listing in lexical-priority order, but send it in path order.
	 */
	async #spotlightNames(
		spotlight: CascadeSpotlight,
		ranked: readonly { node: number }[],
		entries: readonly FileEntry[],
		nameScore: (number | undefined)[],
		ranking: CascadeRanking,
	): Promise<void> {
		const { query, onProgress, deadlineAt } = this.#options;
		const items: string[] = [];
		const request = spotlightNames(query, items, spotlight.thinking);
		const count = spotlightNameCount(request, ranked, entries);
		if (!count) return;
		// listFiles already returns path order; only a bounded subset needs reordering.
		const subset = count < entries.length ? ranked.slice(0, count).sort((a, b) => a.node - b.node) : undefined;
		for (let i = 0; i < count; i++) items.push(entries[subset?.[i]?.node ?? i]!.rel);

		// In addition to the client's configured timeout, leave at least half the
		// remaining find budget for the fallback judge, sketches, and verification.
		const ms = deadlineAt === undefined ? undefined : Math.floor((deadlineAt - performance.now()) / 2);
		if (ms !== undefined && ms <= 0) return;
		const timeout = ms === undefined ? undefined : AbortSignal.timeout(ms);
		const signal = timeout && this.#signal ? AbortSignal.any([timeout, this.#signal]) : (timeout ?? this.#signal);
		onProgress?.(`spotlight ranking ${count} files`);
		const started = performance.now();
		try {
			const reply = await untilAborted(signal, () => spotlight.client.rank(request, signal));
			const scores = reply.scores[SPOTLIGHT_FILES]!;
			for (let i = 0; i < count; i++) nameScore[subset?.[i]?.node ?? i] = scores[i];
			this.stats.judged += count;
			// Spend shows in the report's totals; `requests` stays the judge's, since it decides coverage.
			this.stats.inputTokens += reply.inputTokens;
			this.stats.cost += reply.costUsd;
			this.stats.apiMs += reply.ms;
			ranking.ranker = "spotlight";
			ranking.judgeRequestsSaved = Math.ceil(Math.min(entries.length, JUDGE_CANDIDATES) / NAME_BATCH);
			ranking.candidates = count;
			ranking.spotlight = { ms: reply.ms, inputTokens: reply.inputTokens, costUsd: reply.costUsd };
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
