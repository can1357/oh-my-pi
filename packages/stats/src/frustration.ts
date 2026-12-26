/**
 * Frustration dashboard: per-model share of user messages that sound annoyed,
 * annoyed at the assistant, and angry at the assistant.
 *
 * Each message is classified by its cached judge verdict when one exists:
 *   annoyed     = P(level 2) + P(level 3) ≥ 0.5 on {@link FRUSTRATION_QUESTIONS}.annoyed
 *   atAssistant = annoyed && target = `assistant`
 *   angry       = atAssistant && P(level 3) ≥ 0.5
 * and otherwise by the regex signals stored at ingest (`user-metrics.ts`):
 *   annoyed     = yelling + profanity + anguish + negation + repetition + blame > 0
 *   atAssistant = negation + repetition + blame > 0
 *   angry       = atAssistant && (profanity > 0 || yelling > 0)
 * The SQL implementing both lives in `db.ts` (`FRUSTRATION_COUNTS_SQL`).
 *
 * Verdicts come from a single process-wide judge run over the unjudged prose,
 * using the judge the omp host registered through `startServer`. Standalone
 * `omp-stats` has none and only shows the regex fallback.
 */
import { type Judge, judgeQuestions, type Model } from "@oh-my-pi/pi-ai";
import { compareRevision, parseRevision } from "@oh-my-pi/pi-catalog/compat/revision";
import {
	billingVariantPlain,
	classifyModel,
	collapseVocabulary,
	frontierMarkerPlain,
} from "@oh-my-pi/pi-catalog/compat/taxonomy";
import type { ModelIdentity } from "@oh-my-pi/pi-catalog/compat/types";
import { getEffectiveTokenCost } from "@oh-my-pi/pi-catalog/models";
import { errorMessage, logger } from "@oh-my-pi/pi-utils";
import { getTimeRangeConfig } from "./aggregator";
import {
	type FrustrationModelRow,
	type FrustrationVerdict,
	getFrustrationByModel,
	getFrustrationOverall,
	getPendingFrustrationProse,
	getPendingFrustrationTotals,
	initDb,
	type PendingProse,
	upsertFrustrationVerdicts,
} from "./db";
import questionFile from "./prompts/judge/frustration.json" with { type: "json" };
import type {
	FrustrationDashboardStats,
	FrustrationEstimate,
	FrustrationJobStatus,
	FrustrationModelStats,
} from "./shared-types";

/** Judge supplied by the omp host process; `primaryModel` prices the pre-run estimate. */
export interface StatsJudge extends Judge {
	primaryModel(): Model | undefined;
}

/** Lazily resolves the host judge on first estimate/run so `omp stats` startup stays fast. */
export type StatsJudgeProvider = () => Promise<StatsJudge>;

/**
 * The two questions asked about every prose text, in ONE judge request:
 * `annoyed` (four levels) and `target` (`assistant`, `other`, or `none`).
 * The cost constants below were measured with exactly these strings; changing
 * them invalidates both the estimate and every cached verdict's meaning.
 */
export const FRUSTRATION_QUESTIONS = judgeQuestions(questionFile);

/** Per-request input-token overhead of {@link FRUSTRATION_QUESTIONS}, measured on jev-1.13. */
const REQUEST_OVERHEAD_TOKENS = 561;
/** Prose characters per input token, measured on jev-1.13. */
const CHARS_PER_TOKEN = 5.9;
/** Output tokens a prompted chat judge bills per request; native judges bill none (zero output price). */
const OUTPUT_TOKENS_PER_REQUEST = 8;
/** Judge requests in flight at the start of a run; {@link AdaptiveLimit} tunes it from there. */
const INITIAL_CONCURRENCY = 32;
const MIN_CONCURRENCY = 4;
const MAX_CONCURRENCY = 256;
/** Wait before the second attempt at a text; doubles for the third. */
const RETRY_DELAY_MS = 250;
/** Failures within this window after a backoff don't halve the limit again. */
const BACKOFF_COOLDOWN_MS = 2_000;
/** Verdicts buffered before a write; a partial batch is written after {@link VERDICT_FLUSH_MS}. */
const VERDICT_BATCH = 64;
const VERDICT_FLUSH_MS = 500;
const ATTEMPTS_PER_TEXT = 3;
/** Stop the run when this many texts failed before any succeeded: the judge is not working. */
const CIRCUIT_BREAKER_FAILURES = 25;

const NO_PROVIDER_REASON =
	"This dashboard was started without a judge (standalone omp-stats). Run `omp stats` to classify.";
const NO_MODEL_REASON = "No judge model is available. Configure the `judge` model role.";

let judgeProvider: StatsJudgeProvider | undefined;
let judgePromise: Promise<StatsJudge> | undefined;

/** Live status of the latest run; each run owns its own object so a cancelled run's stragglers can't touch a newer one. */
let currentJob: FrustrationJobStatus = {
	state: "idle",
	total: 0,
	done: 0,
	failed: 0,
	cost: 0,
	judge: null,
	error: null,
	startedAt: null,
	finishedAt: null,
	concurrency: 0,
};
let currentController: AbortController | undefined;
/** Set while a start request is resolving the judge / loading the queue, so a concurrent start gets 409. */
let starting = false;

/** Register (or replace) the host judge. Called by `startServer`. */
export function setStatsJudgeProvider(provider: StatsJudgeProvider | undefined): void {
	judgeProvider = provider;
	judgePromise = undefined;
}

/** Resolve the registered judge once; a rejected resolution is forgotten so the next call retries. */
function loadJudge(provider: StatsJudgeProvider): Promise<StatsJudge> {
	if (judgePromise) return judgePromise;
	const promise = provider();
	judgePromise = promise;
	promise.catch(() => {
		if (judgePromise === promise) judgePromise = undefined;
	});
	return promise;
}

/** Snapshot of the current run's progress. */
export function getFrustrationJobStatus(): FrustrationJobStatus {
	return { ...currentJob };
}

/**
 * Merges per-(model, provider) rows into catalog identities (`class/family/revision`)
 * so provider and spelling variants share a row. Classified rows sort by class,
 * then revision ascending, then family; unclassified rows follow by first use.
 *
 * Identity refinements over the raw taxonomy:
 * - GPT tiers (`gpt-5.6-luna`): the taxonomy keeps every tier in family `gpt`,
 *   so stats split the trailing tier token into its own family. Splitting only
 *   here keeps compat policies matching on family `gpt` intact.
 * - DeepSeek releases (`deepseek-v4.1-flash-1214`): one version number ships
 *   several distinct models, so the trailing release date joins the key/label.
 *   Undated ids stay in their own row unless a reviewed override already
 *   names a release (its `logicalId` carries one).
 * - Known classes without a revision (`kimi-k3`, `muse-glimmer`): rows key on
 *   the class plus the normalized bare id (namespace, billing and effort
 *   suffixes stripped), so provider namespaces (`cline-pass/kimi-k3`) and
 *   local-build spellings still merge while distinct models stay apart.
 */
export function mergeFrustrationRows(rows: readonly FrustrationModelRow[]): FrustrationModelStats[] {
	const effortSuffixes = collapseVocabulary().suffixes.filter(rule => rule.effort !== undefined);
	const merged = new Map<string, FrustrationModelStats>();
	for (const row of rows) {
		const identity = classifyModel(row.provider ?? "", row.model, { lenient: true });
		const merge =
			identity.class === "unknown"
				? { key: row.model, label: row.model, family: null as string | null, revision: null as string | null }
				: displayIdentity(row.model, identity, effortSuffixes);
		const existing = merged.get(merge.key);
		if (existing) {
			existing.messages += row.messages;
			existing.judged += row.judged;
			existing.annoyed += row.annoyed;
			existing.atAssistant += row.atAssistant;
			existing.angry += row.angry;
			existing.firstSeen = Math.min(existing.firstSeen, row.firstSeen);
			if (!existing.models.includes(row.model)) existing.models.push(row.model);
			continue;
		}
		merged.set(merge.key, {
			key: merge.key,
			label: merge.label,
			modelClass: identity.class,
			family: merge.family,
			revision: merge.revision,
			models: [row.model],
			firstSeen: row.firstSeen,
			messages: row.messages,
			judged: row.judged,
			annoyed: row.annoyed,
			atAssistant: row.atAssistant,
			angry: row.angry,
		});
	}
	return [...merged.values()].sort(compareModelStats);
}

interface RowIdentity {
	key: string;
	label: string;
	family: string | null;
	revision: string | null;
}

/** Effort-tier token of a GPT id (`gpt-5.6-luna` → `luna`), when one is spelled out. */
const GPT_TIER_PATTERN = /^gpt-\d+(?:[.-]\d+)*-([a-z][a-z-]*)$/;
/** Trailing DeepSeek release date (`…-flash-1214`, `…-flash-1214-fast` → `1214`). */
const DEEPSEEK_RELEASE_PATTERN = /-(\d{4})(?=$|[-:])/;
/** Serving/routing variants the catalog vocabulary does not cover as suffixes. */
const SERVING_SUFFIXES = [":batch", "-1m", "-fast", "-wm"];

/**
 * Lowercased bare id for row keying: provider namespace, billing variants,
 * frontier markers, effort suffixes and serving/routing variants stripped,
 * applied repeatedly so stacked suffixes collapse.
 */
function normalizeBareId(
	wireModel: string,
	logicalId: string | undefined,
	effortSuffixes: readonly { suffix: string }[],
): string {
	let id = logicalId ?? wireModel;
	const billing = billingVariantPlain(id);
	if (billing) id = billing;
	id = id.toLowerCase();
	const slash = id.lastIndexOf("/");
	if (slash >= 0) id = id.slice(slash + 1);
	let previous = "";
	while (id !== previous) {
		previous = id;
		const frontier = frontierMarkerPlain(id);
		if (frontier) id = frontier;
		for (const rule of effortSuffixes) {
			if (id.length > rule.suffix.length && id.endsWith(rule.suffix)) {
				id = id.slice(0, id.length - rule.suffix.length);
				break;
			}
		}
		for (const suffix of SERVING_SUFFIXES) {
			if (id.endsWith(suffix)) id = id.slice(0, id.length - suffix.length);
		}
	}
	return id;
}

function displayIdentity(
	wireModel: string,
	identity: ModelIdentity,
	effortSuffixes: readonly { suffix: string }[],
): RowIdentity {
	const family = identity.family ?? null;
	const normalized = normalizeBareId(wireModel, identity.logicalId, effortSuffixes);
	if (identity.revision === undefined) {
		// Revision-less rows key on the class plus the normalized bare id so
		// provider namespaces and spellings merge (`cline-pass/kimi-k3` beside
		// `kimi-k3`) without collapsing distinct models (`llama-3.1-8b` and
		// `llama-4-maverick` stay apart).
		return { key: `${identity.class}/${normalized}`, label: normalized, family, revision: null };
	}
	// `4.5.0` → `4.5`, `5.0.0` → `5`.
	const shortRevision = identity.revision.replace(/(?:\.0)+$/, "");
	// GPT tiers split only in stats: compat policies match on family `gpt`.
	const tier = identity.class === "openai" && family === "gpt" ? GPT_TIER_PATTERN.exec(normalized)?.[1] : undefined;
	// DeepSeek releases are distinct models under one version number.
	const release = identity.class === "deepseek" ? DEEPSEEK_RELEASE_PATTERN.exec(normalized)?.[1] : undefined;
	const displayFamily = tier ?? family;
	if (release) {
		return {
			key: `${identity.class}/${displayFamily ?? ""}/${identity.revision}/${release}`,
			label: `${displayFamily ?? ""} ${shortRevision}-${release}`.trim(),
			family: displayFamily,
			revision: identity.revision,
		};
	}
	return {
		key: `${identity.class}/${displayFamily ?? ""}/${identity.revision}`,
		label: `${displayFamily ?? ""} ${shortRevision}`.trim(),
		family: displayFamily,
		revision: identity.revision,
	};
}

function compareModelStats(a: FrustrationModelStats, b: FrustrationModelStats): number {
	const aRevision = a.revision ? parseRevision(a.revision) : undefined;
	const bRevision = b.revision ? parseRevision(b.revision) : undefined;
	if (!aRevision || !bRevision) {
		if (aRevision) return -1;
		if (bRevision) return 1;
		return a.firstSeen - b.firstSeen;
	}
	if (a.modelClass !== b.modelClass) return a.modelClass < b.modelClass ? -1 : 1;
	const byRevision = compareRevision(aRevision, bRevision);
	if (byRevision !== 0) return byRevision;
	const aFamily = a.family ?? "";
	const bFamily = b.family ?? "";
	return aFamily < bFamily ? -1 : aFamily > bFamily ? 1 : 0;
}

/** Payload of `GET /api/stats/frustration`. */
export async function getFrustrationDashboardStats(range?: string | null): Promise<FrustrationDashboardStats> {
	await initDb();
	const { cutoff } = getTimeRangeConfig(range);
	return {
		overall: getFrustrationOverall(cutoff),
		byModel: mergeFrustrationRows(getFrustrationByModel(cutoff)),
		judgeAvailable: judgeProvider !== undefined,
		job: getFrustrationJobStatus(),
	};
}

/** Pre-run cost quote for judging every unjudged prose text in range. */
export async function estimateFrustrationRun(range?: string | null): Promise<FrustrationEstimate> {
	if (!judgeProvider) return { available: false, reason: NO_PROVIDER_REASON };
	let judge: StatsJudge;
	try {
		judge = await loadJudge(judgeProvider);
	} catch (error) {
		return { available: false, reason: `The judge could not be loaded: ${errorMessage(error)}` };
	}
	const model = judge.primaryModel();
	if (!model) return { available: false, reason: NO_MODEL_REASON };
	await initDb();
	const { cutoff } = getTimeRangeConfig(range);
	const { messages, chars } = getPendingFrustrationTotals(cutoff);
	const inputTokens = messages * REQUEST_OVERHEAD_TOKENS + Math.ceil(chars / CHARS_PER_TOKEN);
	const rates = getEffectiveTokenCost(model.cost);
	const cost = (inputTokens * rates.input) / 1e6 + (messages * OUTPUT_TOKENS_PER_REQUEST * rates.output) / 1e6;
	return { available: true, messages, chars, inputTokens, cost, judge: `${model.provider}/${model.id}` };
}

/** Outcome of {@link startFrustrationRun}: the new job, or the HTTP status and reason it was refused. */
export type StartFrustrationRunResult =
	| {
			started: true;
			job: FrustrationJobStatus;
			/** Settles once every worker has stopped (done, cancelled, or failed); never rejects. */
			finished: Promise<void>;
	  }
	| { started: false; status: 409 | 503; error: string };

/**
 * Start the process-wide judge run over the unique unjudged prose in range.
 * Returns immediately after queueing; progress is read via {@link getFrustrationJobStatus}.
 */
export async function startFrustrationRun(range?: string | null): Promise<StartFrustrationRunResult> {
	if (starting || currentJob.state === "running") {
		return { started: false, status: 409, error: "A frustration judge run is already in progress." };
	}
	const provider = judgeProvider;
	if (!provider) return { started: false, status: 503, error: NO_PROVIDER_REASON };
	starting = true;
	try {
		let judge: StatsJudge;
		try {
			judge = await loadJudge(provider);
		} catch (error) {
			return { started: false, status: 503, error: `The judge could not be loaded: ${errorMessage(error)}` };
		}
		const model = judge.primaryModel();
		if (!model) return { started: false, status: 503, error: NO_MODEL_REASON };
		await initDb();
		const { cutoff } = getTimeRangeConfig(range);
		const pending = shuffle(getPendingFrustrationProse(cutoff));
		const now = Date.now();
		const job: FrustrationJobStatus = {
			state: pending.length > 0 ? "running" : "done",
			total: pending.length,
			done: 0,
			failed: 0,
			cost: 0,
			judge: `${model.provider}/${model.id}`,
			error: null,
			startedAt: now,
			finishedAt: pending.length > 0 ? null : now,
			concurrency: 0,
		};
		currentJob = job;
		if (pending.length === 0) return { started: true, job: { ...job }, finished: Promise.resolve() };
		const controller = new AbortController();
		currentController = controller;
		const finished = runJob(job, judge, pending, controller);
		return { started: true, job: { ...job }, finished };
	} finally {
		starting = false;
	}
}

/** Abort the active run; in-flight judge requests are cancelled and no new text is taken. */
export function cancelFrustrationRun(): FrustrationJobStatus {
	if (currentJob.state === "running") {
		currentController?.abort(new Error("frustration run cancelled"));
		currentJob.state = "cancelled";
		currentJob.finishedAt = Date.now();
	}
	return getFrustrationJobStatus();
}

/** Fisher–Yates: a random order makes every model's rates converge evenly while verdicts stream in. */
function shuffle<T>(items: T[]): T[] {
	for (let i = items.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		[items[i], items[j]] = [items[j], items[i]];
	}
	return items;
}

/**
 * In-flight limit for judge requests, adapted like TCP congestion control:
 * it grows by one per success until the first failure (slow start), then by
 * about four per window of successes, and halves on failure — at most once
 * per {@link BACKOFF_COOLDOWN_MS}, so one burst of rate-limit errors from the
 * same window counts once. Judges are latency-bound (a call takes ~1s whatever
 * the model speed), so throughput scales with how many calls are in flight.
 */
class AdaptiveLimit {
	#limit = INITIAL_CONCURRENCY;
	#slowStart = true;
	#lastBackoff = 0;

	get value(): number {
		return Math.floor(this.#limit);
	}

	succeeded(): void {
		this.#limit = Math.min(MAX_CONCURRENCY, this.#limit + (this.#slowStart ? 1 : 4 / this.#limit));
	}

	failed(): void {
		this.#slowStart = false;
		const now = Date.now();
		if (now - this.#lastBackoff < BACKOFF_COOLDOWN_MS) return;
		this.#lastBackoff = now;
		this.#limit = Math.max(MIN_CONCURRENCY, this.#limit / 2);
	}
}

async function runJob(
	job: FrustrationJobStatus,
	judge: StatsJudge,
	queue: readonly PendingProse[],
	controller: AbortController,
): Promise<void> {
	const { signal } = controller;
	const limit = new AdaptiveLimit();
	let next = 0;
	let inFlight = 0;
	let labelFromResult = false;
	let lastError: string | null = null;
	let tripped = false;

	// Verdicts are written in batches: one transaction per flush instead of one per text.
	let buffered: FrustrationVerdict[] = [];
	let flushTimer: NodeJS.Timeout | undefined;
	const flush = () => {
		clearTimeout(flushTimer);
		flushTimer = undefined;
		const batch = buffered;
		buffered = [];
		upsertFrustrationVerdicts(batch);
	};
	const crash = (error: unknown) => {
		if (tripped) return;
		// Only non-judge failures (e.g. a SQLite write) reach here.
		tripped = true;
		lastError = errorMessage(error);
		logger.error("frustration judge run crashed", { error: lastError });
		controller.abort(error);
	};
	const record = (verdict: FrustrationVerdict) => {
		buffered.push(verdict);
		if (buffered.length >= VERDICT_BATCH) {
			flush();
		} else {
			flushTimer ??= setTimeout(() => {
				try {
					flush();
				} catch (error) {
					crash(error);
				}
			}, VERDICT_FLUSH_MS);
		}
	};

	const judgeText = async (item: PendingProse): Promise<void> => {
		for (let attempt = 1; attempt <= ATTEMPTS_PER_TEXT; attempt++) {
			if (signal.aborted) return;
			// Failures are mostly rate limits: give the judge a moment before retrying.
			if (attempt > 1) await Bun.sleep(RETRY_DELAY_MS * (attempt - 1));
			if (signal.aborted) return;
			try {
				const result = await judge.judge({ state: item.prose, questions: FRUSTRATION_QUESTIONS }, { signal });
				limit.succeeded();
				const levels = result.answers.annoyed.probabilities;
				const pAngry = levels["3"] ?? 0;
				const label = `${result.provider}/${result.model}`;
				record({
					proseHash: item.hash,
					pAnnoyed: (levels["2"] ?? 0) + pAngry,
					pAngry,
					target: result.answers.target.choice,
					judge: label,
					judgedAt: Date.now(),
				});
				job.done++;
				job.cost += result.usage.cost.total;
				if (!labelFromResult) {
					labelFromResult = true;
					job.judge = label;
				}
				return;
			} catch (error) {
				if (signal.aborted) return;
				limit.failed();
				lastError = errorMessage(error);
				logger.warn("frustration judge attempt failed", { hash: item.hash, attempt, error: lastError });
			}
		}
		job.failed++;
		if (job.failed >= CIRCUIT_BREAKER_FAILURES && job.done === 0 && !tripped) {
			tripped = true;
			logger.error("frustration judge run stopped: no text succeeded", { failed: job.failed, error: lastError });
			controller.abort(new Error("frustration judge circuit breaker tripped"));
		}
	};

	// Keep `limit.value` requests in flight; every completion refills the pool.
	const { promise: drained, resolve } = Promise.withResolvers<void>();
	const pump = () => {
		while (!signal.aborted && inFlight < limit.value && next < queue.length) {
			const item = queue[next++];
			inFlight++;
			judgeText(item)
				.catch(crash)
				.finally(() => {
					inFlight--;
					pump();
				});
		}
		job.concurrency = limit.value;
		if (inFlight === 0 && (signal.aborted || next >= queue.length)) resolve();
	};
	pump();
	await drained;

	// Verdicts already paid for are kept, even when the run was cancelled.
	try {
		flush();
	} catch (error) {
		crash(error);
	}
	if (tripped) {
		job.state = "failed";
		job.error = lastError;
	} else if (job.state === "running") {
		job.state = "done";
	}
	job.finishedAt ??= Date.now();
	if (currentController === controller) currentController = undefined;
}
