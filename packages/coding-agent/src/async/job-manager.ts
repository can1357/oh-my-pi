import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { PipeStreams } from "@oh-my-pi/pi-natives";
import { isRecord, logger, truncate } from "@oh-my-pi/pi-utils";
import type { StructuredSubagentOutput } from "../task/task-details";
import type { OutputMeta } from "../tools/output-meta-format";
import type { ShellTrace } from "@oh-my-pi/pi-wire";
import { IrcBus } from "../irc/bus";
import { deriveJobSlug, sanitizeJobSlug } from "./job-id";
import type { JobOutputSet, JobResultTail } from "./job-output";
import type { NotifyBatch } from "./notify";
import { TailCursorStore } from "./wait-output";

import type { HandedOffJob } from "../session/agent-session-types";
import { yieldQueueStaleMessage } from "../session/yield-queue";
import type { JobWidgetInputs, JobWidgetRegistry } from "../job-widgets/types";

const DELIVERY_RETRY_BASE_MS = 500;
const DELIVERY_RETRY_MAX_MS = 30_000;
const DELIVERY_RETRY_JITTER_MS = 200;
/**
 * How the session's async-result sink rejects a queued push that went stale because this manager
 * suppressed its delivery. Matched by message: the sink may sit behind the thread RPC boundary.
 */
const STALE_ASYNC_RESULT_ERROR = yieldQueueStaleMessage("async-result");
/** A passive run closed (or another transcript now owns the id). Never retry or mark consumed. */
export const CLOSED_ASYNC_DELIVERY = "Async job delivery scope has closed";
const DEFAULT_RETENTION_MS = 5 * 60 * 1000;

/** Maximum characters kept in a command-derived async job label. */
export const ASYNC_JOB_LABEL_MAX_CHARS = 120;

/** Collapse a launch command to one display line (inline scripts embed newlines/tabs). */
export function collapseCommand(command: string | undefined): string {
	return command ? command.replaceAll(/\s+/gu, " ").trim() : "";
}

/** Format a command into a single-line bounded label stored on a managed job row. */
export function formatAsyncJobLabel(command: string): string {
	return truncate(collapseCommand(command), ASYNC_JOB_LABEL_MAX_CHARS, "...");
}
/**
 * A settled job row whose result was already consumed — auto-delivered to its
 * sink, or recovered by a foreground `wait` snapshot — has
 * served its inspectability purpose: the model holds the result, and later
 * job snapshots listing it for the full retention window is exactly the
 * "background jobs hang around after they complete" complaint. Evict shortly
 * after consumption instead; the short grace still covers a follow-up
 * `agent://<id>` read of the just-delivered pointer. Unconsumed rows
 * (dead-lettered deliveries, still-retrying sinks, watch-suppressed jobs
 * nobody polled) keep the full {@link DEFAULT_RETENTION_MS} window.
 */
const CONSUMED_RESULT_EVICTION_MS = 30_000;
/**
 * How long a settled `wake: "all"` member's push waits for its siblings (see {@link AsyncJob.deliveryGroup}): a
 * quarter of its own run, between 5s and 60s. Siblings of one fan-out finish within a share of their runtime of each
 * other, so the window scales with it; the floor still catches near-simultaneous finishes, and the cap keeps a result
 * from waiting long on a slow sibling, well inside a 5-minute prompt-cache lifetime.
 */
export function defaultWaveHoldMs(runMs: number): number {
	return Math.min(60_000, Math.max(5_000, Math.round(runMs / 4)));
}
/** Evicted job ids remembered for {@link AsyncJobManager.getEvictedJob}; the oldest go first. */
const EVICTED_JOB_LIMIT = 256;
/**
 * Extra delay after an `async-result` delivery settles (its `ASIDE_MESSAGE_COMMIT`
 * hook fires, resolving `enqueueWithReceipt()`) before retained artifacts are
 * removed. The commit hook fires when the follow-up is inserted into the
 * transcript, not after the model's next provider call has actually read it —
 * this window gives that round trip time to complete before the backing
 * `<id>.md`/`.json` files disappear out from under an advertised `agent://` URL.
 */
const RETAINED_ARTIFACTS_CLEANUP_GRACE_MS = 60_000;
/**
 * Upper bound on how long retained-artifacts cleanup waits for a hung
 * delivery sink before giving up and running cleanup anyway. Without this,
 * a sink that never settles (e.g. a yield-queue receipt whose owning
 * session is gone) would leak the temp directory for the process lifetime
 * (PR #10625 review). Matches {@link DEFAULT_RETENTION_MS}: by the time a
 * job would have been evicted anyway, there is no realistic path left for
 * the model to still read the advertised `agent://` pointer.
 */
const RETAINED_ARTIFACTS_CLEANUP_MAX_WAIT_MS = DEFAULT_RETENTION_MS;
const DEFAULT_MAX_RUNNING_JOBS = 15;
/** Abort reason used only when the owning session shuts down the entire manager. */
export const ASYNC_JOB_MANAGER_SHUTDOWN_REASON = Symbol("AsyncJobManager shutdown");

/** Kind of work a managed job runs; drives job-row badges and delivery labels. */
export type AsyncJobType = "bash" | "task" | "eval" | "extension";

export type AsyncJobOrigin = "command" | "shellChild" | "eval";
export const QUIET_SUCCESS_MS = 1_000;
export const RETIRED_SHELL_PARENT = "Shell job observation has ended";

/** Serializable notification; routing and generation are checked on the manager's thread. */
export interface JobNotify extends NotifyBatch {
	id: string;
	generation: number;
	command?: string;
	pattern: string;
}

/** Settled job-body payload: delivery text plus its parsed structured output. */
export interface AsyncJobRunResult {
	text: string;
	structured?: StructuredSubagentOutput;
	/** See {@link AsyncJob.agentOutputPublished}. */
	agentOutputPublished?: boolean;
}

/**
 * Job-body failure that still carries the run's structured output, so a
 * strict-mode schema violation fails the job without dropping the parsed
 * (invalid) payload.
 */
export class AsyncJobError extends Error {
	constructor(
		message: string,
		readonly structured?: StructuredSubagentOutput,
	) {
		super(message);
		this.name = "AsyncJobError";
	}
}

/** Progress metadata retained for renderers and multimodal completion delivery. */
export interface AsyncJobDetails extends Record<string, unknown> {
	/** Images recovered from command output, independent of text truncation. */
	images?: ImageContent[];
	/** Tool output metadata needed when a completion is delivered or recovered later. */
	meta?: OutputMeta;
}

/**
 * Progress record of one task job's agent. A batch `task` call shares one
 * `progress` array across its jobs, so the entry whose `id` is `agentId` wins;
 * a job reporting only its own spawn falls back to the first entry. Used by job
 * snapshots and eval `wait()` progress rows.
 */
export function agentProgress(
	details: AsyncJobDetails | undefined,
	agentId: string,
): Record<string, unknown> | undefined {
	const progress = details?.progress;
	if (!Array.isArray(progress)) return undefined;
	let first: Record<string, unknown> | undefined;
	for (const record of progress) {
		if (!isRecord(record)) continue;
		if (record.id === agentId) return record;
		first ??= record;
	}
	return first;
}

/**
 * What an evicted job's id still answers once its row is gone, so a reader
 * learns where its result went instead of a bare "not found".
 */
export interface EvictedJob {
	id: string;
	type: AsyncJobType;
	label: string;
	ownerId?: string;
	status: AsyncJob["status"];
	/** When the job's run settled. */
	endTime?: number;
	evictedAt: number;
	/** Whether its result reached the owner (pushed, or read by a snapshot) before the row went. */
	delivered: boolean;
	/** `expired`: retention ran out; `cleared`: its owner's session was reset, replaced, or switched. */
	reason: "expired" | "cleared";
}

export interface AsyncJob {
	readonly generation: number;
	origin?: AsyncJobOrigin;
	holdsRun?: boolean;
	deadlineAt?: number;
	quietEligible?: boolean;
	quiet?: boolean;
	outputs?: JobOutputSet;
	resultTail?: JobResultTail;
	/** Unused long-first-wait credit: this job spent its nonzero foreground window before promotion. */
	foregroundWindowSpent?: boolean;
	id: string;
	type: AsyncJobType;
	status: "running" | "completed" | "failed" | "cancelled";
	startTime: number;
	/** When the job's run settled; `endTime - startTime` is its frozen run duration. */
	endTime?: number;
	label: string;
	/**
	 * What the job is for, in the model's words: the `i` intent on the call
	 * that started it, as one line of plain text. Job views lead with it over
	 * the `label`. Only tools whose call starts a single job set it.
	 */
	intent?: string;
	/**
	 * The tool call whose run this job is (an `eval` cell, a `bash` command). A session tool
	 * called from inside that run (eval's tool bridge, a shell tool command) carries it as
	 * `parentToolCallId`, so it can tell the job it runs in from the jobs it may wait on.
	 */
	toolCallId?: string;
	/**
	 * The user's request a `/tan` job carries out, verbatim. The owner never ran
	 * that work, so its completion reaches the owner as a breadcrumb and a hidden
	 * record linking the output, never as an `async-result` turn, and the job
	 * never holds the owner's run open ({@link holdsOwnerRun}).
	 */
	request?: string;
	abortController: AbortController;
	promise: Promise<void>;
	resultText?: string;
	errorText?: string;
	/**
	 * Parsed structured completion for a job whose work selected an output
	 * schema. Set from the body's {@link AsyncJobRunResult} or from an
	 * {@link AsyncJobError}. The job row is the carrier — every delivery
	 * attempt, redelivery, and `proc://` snapshot reads it from here.
	 */
	structured?: StructuredSubagentOutput;
	/** Latest progress text the running job reported (a bash job's output tail). */
	progressText?: string;
	/** Latest tool-render details reported by the running job. */
	latestDetails?: AsyncJobDetails;
	/**
	 * Registry id of the agent that owns the job (e.g. "Main", "AuthLoader"):
	 * the one that registered it, or the parent a finishing subagent handed it
	 * to ({@link AsyncJobManagerApi.transferJobs}). Used by scoped cancel/list
	 * APIs so a subagent's teardown does not cancel its parent's jobs, and to
	 * route the result. Undefined for callers that don't supply an id (e.g.
	 * legacy tests, SDK consumers without an agent context).
	 */
	ownerId?: string;
	/**
	 * Registry id of the subagent this job runs (task/tan/vibe jobs). Lets
	 * job-view code link a job row to its AgentRegistry ref even when the job
	 * id differs from the agent id (vibe turn jobs, tan clones).
	 */
	agentId?: string;
	/**
	 * Whether this job's turn published the agent's `<agentId>.md` output. A
	 * follow-up turn that neither yielded nor produced a message result writes
	 * none, so `agent://<agentId>` still holds an earlier turn's output; job
	 * bodies that know this report it so deliveries advertise only the handles
	 * that answer for this turn. Undefined where the body does not report it.
	 */
	agentOutputPublished?: boolean;
	/** The process the job runs, when it spawns one. */
	process?: AsyncJobProcess;
	/** What the job's live widget reads; set by bash and task jobs. */
	widgetInputs?: JobWidgetInputs;
	/**
	 * Job is registered but parked behind a caller-managed gate (e.g. a task
	 * batch semaphore). Queued jobs do not count toward the running-job limit
	 * until the caller invokes `markRunning()` from the run context.
	 */
	queued?: boolean;
	/**
	 * Job backs a foreground tool call that may still auto-background. It is
	 * hidden from job listings and its delivery is suppressed until
	 * {@link AsyncJobManager.backgroundJob} promotes it; a call that finishes in
	 * the foreground hands it to {@link AsyncJobManager.releaseForegroundJob}.
	 */
	foreground?: boolean;
	/**
	 * Wave key shared by the jobs one `task` call started with `wake: "all"`.
	 * A member that settles while another of the same owner and key still runs
	 * holds its push for a window ({@link AsyncJobManagerOptions.waveHoldMs});
	 * each later settle restarts the window for every member it holds. The
	 * window's end, or the last member settling or being cancelled (a cancelled
	 * job delivers nothing, so its run need not finish unwinding), releases the
	 * held pushes back to back in registration order, so the owner wakes once
	 * per batch, never blocked for long on one slow member.
	 */
	deliveryGroup?: string;
	/** Epoch ms when this settled wave member's held push is released, while held (see {@link deliveryGroup}). */
	waveHeldUntil?: number;
	/**
	 * Disposal closure for a detached spawn's temporary artifacts directory
	 * that `runStructuredSubagent()` retained past completion (so a
	 * delayed `agent://<id>` handle in an `async-result` delivery still
	 * resolves). The manager invokes and clears this exactly once — on
	 * eviction or manager disposal — so the retained directory does not
	 * outlive the job row it was kept alive for.
	 */
	retainedArtifactsCleanup?: () => Promise<void>;
}

/**
 * The process a job runs, for job inspectors (the jobs sheet): set by bodies
 * that spawn one (bash), absent for in-process work (eval, task).
 */
export interface AsyncJobProcess {
	/** Stable PID of a lone external eligible for service adoption, never a pipeline stage. */
	readonly adoptablePid?: number;
	/** Full command line; the job label is cut to 120 characters. */
	readonly command: string;
	/** Directory the command started in. */
	readonly cwd: string;
	/** Live pids the command spawned, in spawn order; empty before it starts and after it ends. */
	pids(): readonly number[];
	/**
	 * The command's output that never reaches its own: copies of the bytes crossing its pipes and the files it
	 * redirects into, kept with the job row (`proc://<id>/streams`).
	 */
	readonly streams?: PipeStreams;
	/** Milliseconds since the UNIX epoch the command last wrote its own output; undefined before it wrote. */
	outputModified?(): number | undefined;
	/**
	 * The run's shell trace: the live one while it runs, the final one once it ended. Undefined before the first
	 * poll, and always with the shell visualization off.
	 */
	trace?(): ShellTrace | undefined;
}

/** Delivery callback for a settled job's result text. */
export type AsyncJobDeliverySink = (jobId: string, text: string, job?: AsyncJob) => void | Promise<void>;

export interface AsyncJobManagerOptions {
	backgroundLifecycle?: "interactive" | "externalHost";
	/**
	 * Delivery sink for UNOWNED completions (jobs registered without an
	 * `ownerId`). Owned deliveries route exclusively through
	 * {@link AsyncJobManager.registerDeliverySink}; when the owner has no live
	 * sink they are dead-lettered (dropped with a warning; the job row keeps
	 * the result text until retention eviction) — never routed here, which
	 * would leak one agent's result into another session.
	 */
	onJobComplete?: AsyncJobDeliverySink;
	/** Running-job cap; a function is re-read on every capacity check so a live setting resizes the cap. */
	maxRunningJobs?: number | (() => number);
	retentionMs?: number;
	/**
	 * Delay after a job's `async-result` delivery settles before its retained
	 * artifacts are removed (see {@link RETAINED_ARTIFACTS_CLEANUP_GRACE_MS}).
	 * Defaults to that constant; tests override to `0` to assert cleanup
	 * without a real-time wait.
	 */
	retainedArtifactsCleanupGraceMs?: number;
	/**
	 * Upper bound on how long retained-artifacts cleanup waits for a job's
	 * delivery to settle before giving up and running cleanup anyway (see
	 * {@link RETAINED_ARTIFACTS_CLEANUP_MAX_WAIT_MS}). Defaults to that
	 * constant; tests override to a small value to assert the bound without
	 * a real-time wait.
	 */
	retainedArtifactsCleanupMaxWaitMs?: number;
	/**
	 * Delay before a settled job row is evicted once its result has been
	 * consumed (delivered to a sink or recovered by a foreground snapshot).
	 * Defaults to {@link CONSUMED_RESULT_EVICTION_MS}; tests override to a
	 * small value to assert eviction without real-time waits.
	 */
	consumedResultEvictionMs?: number;
	/**
	 * Hold window of a settled `wake: "all"` member, from its run's length (see {@link AsyncJob.deliveryGroup}).
	 * Defaults to {@link defaultWaveHoldMs}.
	 */
	waveHoldMs?: (runMs: number) => number;
}

interface AsyncJobDelivery {
	jobId: string;
	text: string;
	attempt: number;
	nextAttemptAt: number;
	lastError?: string;
	ownerId?: string;
	promise?: Promise<void>;
	/**
	 * Job-body metadata a sink needs to render the delivered result,
	 * snapshotted at enqueue time. `#deliverDelivery` falls back to
	 * reconstructing an `AsyncJob`-shaped record from this when the live job
	 * row has already been evicted (retention elapsed while delivery kept
	 * retrying) — without it, a recovered delivery would silently drop
	 * `structured` even though `text` survives on the delivery itself.
	 */
	jobSnapshot?: Pick<
		AsyncJob,
		| "generation"
		| "origin"
		| "holdsRun"
		| "deadlineAt"
		| "resultTail"
		| "type"
		| "status"
		| "startTime"
		| "endTime"
		| "label"
		| "intent"
		| "structured"
		| "agentId"
		| "agentOutputPublished"
		| "latestDetails"
		| "request"
	>;
}

/**
 * Whether `job`'s owner keeps its run open for the job's result. An observed job
 * (`holdsRun: false`) is only noted, and a `/tan` ({@link AsyncJob.request}) was the
 * user's work: neither completion starts a turn in the owner.
 */
export function holdsOwnerRun(job: Pick<AsyncJob, "holdsRun" | "request">): boolean {
	return job.holdsRun !== false && job.request === undefined;
}

export interface AsyncJobDeliveryState {
	queued: number;
	delivering: boolean;
	nextRetryAt?: number;
	pendingJobIds: string[];
}

export interface AsyncJobReapResult {
	settled: boolean;
	pendingJobIds: string[];
	completion: Promise<void>;
}

export interface AsyncJobRegisterOptions {
	/** Inherit the executing launcher's live owner on the registry thread, including a concurrent handoff. */
	parentJob?: Pick<AsyncJob, "id" | "generation">;
	origin?: AsyncJobOrigin;
	holdsRun?: boolean;
	deadlineAt?: number;
	quietEligible?: boolean;
	outputs?: JobOutputSet;
	startTime?: number;
	admitted?: boolean;
	/** Releases the row's output/native observation, never signals its process. */
	onRetire?: () => void | Promise<void>;
	id?: string;
	/** Preferred auto-generated base slug when `id` is omitted; disambiguated across the session. */
	slug?: string;
	/** Registry id of the agent that owns this job; used to scope cancelAll. */
	ownerId?: string;
	/** Registry id of the subagent this job runs; see {@link AsyncJob.agentId}. */
	agentId?: string;
	onProgress?: (text: string, details?: AsyncJobDetails) => void | Promise<void>;
	/** Register the job in queued state; see {@link AsyncJob.queued}. */
	queued?: boolean;
	/** Register the job as backing a foreground call; see {@link AsyncJob.foreground}. */
	foreground?: boolean;
	/** The process the job runs; see {@link AsyncJob.process}. */
	process?: AsyncJobProcess;
	/** See {@link AsyncJob.intent}. */
	intent?: string;
	/** See {@link AsyncJob.toolCallId}. */
	toolCallId?: string;
	/** See {@link AsyncJob.request}. */
	request?: string;
	/** See {@link AsyncJob.widgetInputs}. */
	widgetInputs?: JobWidgetInputs;
	/** See {@link AsyncJob.deliveryGroup}. */
	deliveryGroup?: string;
}

/**
 * Filter applied to job query/cancel/delivery APIs. Matches jobs registered by
 * exactly `ownerId` (registry id from `AgentRegistry`, e.g. "Main",
 * "AuthLoader"); `ownerId: undefined` matches only unowned jobs. Omit the
 * filter entirely for a manager-wide view.
 */
export interface AsyncJobFilter {
	ownerId: string | undefined;
}

/** Specific job run identity used when an operation must not touch a reused id. */
export interface AsyncJobMatch {
	ownerId: string | undefined;
	generation: number;
}

/** What a job body receives from {@link AsyncJobManagerApi.register}. */
export interface AsyncJobRunContext {
	jobId: string;
	signal: AbortSignal;
	reportProgress: (text: string, details?: AsyncJobDetails) => Promise<void>;
	/** Clear the queued flag once the job actually starts executing. */
	markRunning: () => void;
}

/** A job body: the work {@link AsyncJobManagerApi.register} runs and tracks. */
export type AsyncJobRun = (ctx: AsyncJobRunContext) => Promise<string | AsyncJobRunResult>;

/**
 * The job surface sessions, tools and subagents use on their root's manager.
 * {@link AsyncJobManager} implements it on the root's thread; a subagent worker
 * holds a remote implementation (`thread/services/async-jobs-remote.ts`) whose
 * job ids, rows and deliveries stay on the root's manager.
 */
export interface AsyncJobManagerApi {
	/** Refuse if this owner's jobs (or their retained cleanups) can still write; otherwise fence new jobs. */
	freezeProjectJobs(ownerId?: string): void;
	thawProjectJobs(ownerId?: string): void;
	readonly tailCursors: TailCursorStore;
	/** Live widgets of this root's jobs, when the root session provides them. */
	readonly widgets: JobWidgetRegistry | undefined;
	/** True when the running-job count has reached the configured cap. */
	readonly atCapacity: boolean;
	readonly availableSlots: number;
	/** Current generation watermark for a session's passive-delivery cutoff. */
	readonly latestGeneration: number;
	retireShellJob(id: string, generation: number): boolean;
	notifyJob(batch: JobNotify): void;
	/** Calls `listener` whenever a job settles; returns the unsubscribe. */
	onJobSettled(listener: () => void): () => void;
	/**
	 * Calls `listener` whenever a completion may have stopped being pending for its
	 * owner with no job settling at that moment: a delivery attempt ended (delivered,
	 * dropped, or queued for a retry), or deliveries were acknowledged (consuming a
	 * result, retiring a shell job and evicting a settled job acknowledge too). An
	 * owner re-checks what it still waits on. Returns the unsubscribe.
	 */
	onDeliverySettled(listener: () => void): () => void;
	/**
	 * Calls `listener` whenever what a job view shows may have moved: a job was
	 * registered, started, reported progress, settled, was promoted to the
	 * background, had its result consumed, or was evicted. Pass ids to watch only those jobs.
	 */
	onJobsChanged(listener: () => void, ids?: readonly string[]): () => void;
	/** Start tracking `run` as a job; returns its id. */
	register(type: AsyncJobType, label: string, run: AsyncJobRun, options?: AsyncJobRegisterOptions): string;
	/** Deliver an already-completed result without consuming a running-job slot. */
	publishCompleted(
		type: AsyncJobType,
		label: string,
		result: AsyncJobRunResult,
		options: { id?: string; ownerId?: string; agentId?: string },
	): string;
	/** Deliver an already-failed result without consuming a running-job slot. */
	publishFailed(
		type: AsyncJobType,
		label: string,
		errorText: string,
		options: { id?: string; ownerId?: string; agentId?: string },
	): string;
	/** Cancel one running job; a filter whose owner or `generation` does not match reads as not-found. */
	cancel(id: string, filter?: AsyncJobFilter, generation?: number): boolean;
	getJob(id: string): AsyncJob | undefined;
	/** Running background jobs; foreground-backed jobs stay hidden until promoted. */
	getRunningJobs(filter?: AsyncJobFilter): AsyncJob[];
	/** Settled background jobs, newest first. */
	getRecentJobs(limit?: number, filter?: AsyncJobFilter): AsyncJob[];
	/** Every background job row. */
	getAllJobs(filter?: AsyncJobFilter): AsyncJob[];
	/** Promote a foreground-backed job to a background job; false for unknown ids. */
	backgroundJob(jobId: string, options?: Pick<AsyncJob, "foregroundWindowSpent">): boolean;
	/** Drop a foreground-backed job whose result the foreground call already returned. */
	releaseForegroundJob(jobId: string): void;
	/**
	 * Queued and in-flight deliveries; `holdingOnly` counts only those of jobs that
	 * hold their owner's run ({@link holdsOwnerRun}).
	 */
	getDeliveryState(filter?: AsyncJobFilter, holdingOnly?: boolean): AsyncJobDeliveryState;
	hasPendingDeliveries(filter?: AsyncJobFilter): boolean;
	watchJobs(jobIds: string[]): number;
	/** Stop watching jobs, re-enqueueing skipped deliveries. */
	unwatchJobs(jobIds: string[]): number;
	acknowledgeDeliveries(jobIds: string[]): number;
	/** Mark settled job results as recovered by a foreground snapshot. */
	consumeJobResults(jobIds: string[]): number;
	/** Mark one specific job run (live row or pending delivery) as recovered by a foreground snapshot. */
	consumeJobResult(id: string, match: AsyncJobMatch): boolean;
	/** True once a result was auto-delivered or recovered by a foreground snapshot. */
	isJobResultConsumed(jobId: string): boolean;
	/** Cancel running jobs (scoped by `filter`), aborting each with `reason`. */
	cancelAll(filter?: AsyncJobFilter, reason?: unknown): void;
	closeOwnerJobs(ownerId: string, lifecycle: "interactive" | "externalHost", reason?: unknown): void;
	/**
	 * Hand all of a finishing subagent's running bash jobs to its parent, atomically
	 * with respect to registration. Returns the rows the parent must hear about.
	 */
	transferJobs(fromOwnerId: string, ownerId: string): HandedOffJob[];
	/** Evict settled jobs matching the filter now; returns how many. */
	evictCompletedJobs(filter?: AsyncJobFilter): number;
	/** The record an evicted job left behind; undefined for live or unknown ids, or a filter whose owner does not match. */
	getEvictedJob(id: string, filter?: AsyncJobFilter): EvictedJob | undefined;
	/** Records of evicted jobs matching the filter, most recently evicted first. */
	getEvictedJobs(filter?: AsyncJobFilter): EvictedJob[];
	waitForAll(): Promise<void>;
	/** Route completions of jobs owned by `ownerId` to `sink`; returns the unregister. */
	registerDeliverySink(ownerId: string, sink: AsyncJobDeliverySink, notify?: (batch: JobNotify) => void): () => void;
	/** Wait until every job owned by `ownerId` settled; false when `timeoutMs` elapses first. */
	waitForOwnerJobs(ownerId: string, options?: { timeoutMs?: number; excludeSuppressed?: boolean }): Promise<boolean>;
	/** Cancel every job owned by `ownerId`, then wait until `deadlineAt`. */
	cancelAndReapOwnerJobs(ownerId: string, deadlineAt: number): Promise<AsyncJobReapResult>;
	drainDeliveries(options?: { timeoutMs?: number; filter?: AsyncJobFilter }): Promise<boolean>;
	isDeliverySuppressed(jobId: string, generation?: number): boolean;
	/** True while a settled job's completion is queued or in flight — its push is on the way. */
	isDeliveryPending(jobId: string): boolean;
	/** True when a foreground snapshot consumed this job's result while its push was still queued. */
	isDeliverySuperseded(jobId: string): boolean;
}

/** Trimmed, non-empty job ids from caller input, each once in first-seen order. */
function distinctJobIds(jobIds: string[]): string[] {
	return Array.from(new Set(jobIds.map(id => id.trim()).filter(id => id.length > 0)));
}

/** Holders a job-limit refusal names before counting the rest as "N more". */
const MAX_LISTED_JOB_HOLDERS = 8;

/**
 * `"Main" 20, "Scout" 12, 3 more; 2 without an owner`: running jobs per owner, most first, then by id. Ownerless jobs
 * get their own clause so no owner id can pass for them.
 */
function formatJobHolders(jobs: Iterable<AsyncJob>): string {
	const holders = new Map<string, number>();
	let ownerless = 0;
	for (const job of jobs) {
		if (job.status !== "running" || job.queued) continue;
		if (job.ownerId === undefined) ownerless++;
		else holders.set(job.ownerId, (holders.get(job.ownerId) ?? 0) + 1);
	}
	const sorted = [...holders].sort(([a, m], [b, n]) => n - m || a.localeCompare(b));
	const parts = sorted.slice(0, MAX_LISTED_JOB_HOLDERS).map(([holder, count]) => `${JSON.stringify(holder)} ${count}`);
	if (sorted.length > parts.length) parts.push(`${sorted.length - parts.length} more`);
	const listed = parts.join(", ");
	if (ownerless === 0) return listed;
	return listed ? `${listed}; ${ownerless} without an owner` : `${ownerless} without an owner`;
}

export class AsyncJobManager implements AsyncJobManagerApi {
	readonly tailCursors = new TailCursorStore(this);
	static #instance: AsyncJobManager | undefined;

	/** Legacy pointer to the first live root; child routing uses the parent's scoped manager instead. */
	static instance(): AsyncJobManager | undefined {
		return AsyncJobManager.#instance;
	}

	/** Install or clear the process-global instance. */
	static setInstance(value: AsyncJobManager | undefined): void {
		AsyncJobManager.#instance = value;
	}

	/** Reset the process-global instance. Test-only. */
	static resetForTests(): void {
		AsyncJobManager.#instance = undefined;
	}

	readonly #jobs = new Map<string, AsyncJob>();
	readonly #projectHolds = new Map<string | undefined, number>();
	readonly #artifactCleanups = new Set<AsyncJob>();
	#nextGeneration = 1;
	readonly #interactive: boolean;
	readonly #retire = new Map<string, NonNullable<AsyncJobRegisterOptions["onRetire"]>>();
	readonly #notifySinks = new Map<string, (batch: JobNotify) => void>();
	readonly #deliveries: AsyncJobDelivery[] = [];
	readonly #inFlightDeliveries: AsyncJobDelivery[] = [];
	readonly #suppressedDeliveries = new Set<string>();
	/** Per-generation suppression for in-flight deliveries whose id was reused or evicted. */
	readonly #suppressedDeliveryGenerations = new Map<string, Set<number>>();
	/**
	 * Settled jobs whose completion push a foreground snapshot superseded: the
	 * snapshot consumed the result, so the push it raced will not reach the owner
	 * even though it was queued or in flight when the snapshot read it. Kept apart
	 * from {@link #deliveries} so the delivery line can say "superseded" instead of
	 * promising a follow-up that cannot arrive (#16135 review).
	 */
	readonly #supersededDeliveries = new Set<string>();
	readonly #watchedJobs = new Map<string, number>();
	readonly #consumedJobResults = new Set<string>();
	readonly #evictionTimers = new Map<string, NodeJS.Timeout>();
	readonly #evicted = new Map<string, EvictedJob>();
	readonly #releasedForegroundJobs = new Set<string>();
	/** Session-wide ids already exposed on background/settled jobs; auto slugs never recycle these. */
	readonly #usedAutoIds = new Set<string>();
	readonly #deliverySinks = new Map<string, AsyncJobDeliverySink>();
	readonly #onJobComplete: AsyncJobManagerOptions["onJobComplete"];
	readonly #maxRunningJobsOption: AsyncJobManagerOptions["maxRunningJobs"];
	readonly #retentionMs: number;
	readonly #retainedArtifactsCleanupGraceMs: number;
	readonly #retainedArtifactsCleanupMaxWaitMs: number;
	readonly #consumedResultEvictionMs: number;
	readonly #waveHoldMs: (runMs: number) => number;
	/** Release timer of each wave holding pushes, keyed by owner and wave key. */
	readonly #waveTimers = new Map<string, NodeJS.Timeout>();
	#deliveryLoop: Promise<void> | undefined;
	#deliveryQueueChanged = Promise.withResolvers<void>();
	#disposed = false;
	/** Live widgets of this root's jobs; set by the root session when widgets are available. */
	widgets: JobWidgetRegistry | undefined;
	readonly #settleListeners = new Set<() => void>();
	readonly #deliverySettleListeners = new Set<() => void>();
	readonly #changeListeners = new Set<(id: string) => void>();

	/**
	 * Calls `listener` whenever a job settles (completed, failed or cancelled), so
	 * views counting running jobs repaint even when no result delivery follows.
	 * Returns the unsubscribe.
	 */
	onJobSettled(listener: () => void): () => void {
		this.#settleListeners.add(listener);
		return () => {
			this.#settleListeners.delete(listener);
		};
	}

	onDeliverySettled(listener: () => void): () => void {
		this.#deliverySettleListeners.add(listener);
		return () => {
			this.#deliverySettleListeners.delete(listener);
		};
	}

	#notifyDeliverySettled(): void {
		for (const listener of this.#deliverySettleListeners) {
			try {
				listener();
			} catch (error) {
				logger.warn("Async job delivery settle listener failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	onJobsChanged(listener: () => void, ids?: readonly string[]): () => void {
		const notify = ids
			? (id: string) => {
					if (ids.includes(id)) listener();
				}
			: listener;
		this.#changeListeners.add(notify);
		return () => {
			this.#changeListeners.delete(notify);
		};
	}

	#notifyJobsChanged(jobId: string): void {
		for (const listener of this.#changeListeners) {
			try {
				listener(jobId);
			} catch (error) {
				logger.warn("Async job change listener failed", {
					jobId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	#filterJobs(jobs: Iterable<AsyncJob>, filter?: AsyncJobFilter): AsyncJob[] {
		if (!filter) return Array.from(jobs);
		const out: AsyncJob[] = [];
		for (const job of jobs) {
			if (job.ownerId === filter.ownerId) out.push(job);
		}
		return out;
	}

	#visibleJobs(filter?: AsyncJobFilter): AsyncJob[] {
		return this.#filterJobs(this.#jobs.values(), filter).filter(job => !job.foreground);
	}

	constructor(options: AsyncJobManagerOptions) {
		this.#onJobComplete = options.onJobComplete;
		this.#interactive = options.backgroundLifecycle === "interactive";
		this.#maxRunningJobsOption = options.maxRunningJobs;
		this.#retentionMs = Math.max(0, Math.floor(options.retentionMs ?? DEFAULT_RETENTION_MS));
		this.#retainedArtifactsCleanupGraceMs = Math.max(
			0,
			Math.floor(options.retainedArtifactsCleanupGraceMs ?? RETAINED_ARTIFACTS_CLEANUP_GRACE_MS),
		);
		this.#retainedArtifactsCleanupMaxWaitMs = Math.max(
			0,
			Math.floor(options.retainedArtifactsCleanupMaxWaitMs ?? RETAINED_ARTIFACTS_CLEANUP_MAX_WAIT_MS),
		);
		this.#consumedResultEvictionMs = Math.max(
			0,
			Math.floor(options.consumedResultEvictionMs ?? CONSUMED_RESULT_EVICTION_MS),
		);
		this.#waveHoldMs = options.waveHoldMs ?? defaultWaveHoldMs;
	}

	/** Effective running-job cap (at least 1), resolved at check time. */
	get #maxRunningJobs(): number {
		const option = this.#maxRunningJobsOption;
		const value = typeof option === "function" ? option() : option;
		return Math.max(1, Math.floor(value ?? DEFAULT_MAX_RUNNING_JOBS));
	}

	/** True when the running-job count has reached the configured cap. */
	get atCapacity(): boolean {
		return this.availableSlots === 0;
	}

	get latestGeneration(): number {
		return this.#nextGeneration - 1;
	}

	get availableSlots(): number {
		if (this.#disposed) return 0;
		let available = this.#maxRunningJobs;
		for (const job of this.#jobs.values()) {
			if (job.status === "running" && !job.queued) available--;
		}
		return Math.max(0, available);
	}

	freezeProjectJobs(ownerId?: string): void {
		for (const job of this.#jobs.values()) {
			if (ownerId !== undefined && job.ownerId !== ownerId) continue;
			if (
				job.status === "running" ||
				(job.status === "cancelled" && job.endTime === undefined) ||
				job.retainedArtifactsCleanup
			) {
				throw new Error(`Cannot freeze project with active job ${job.id}`);
			}
		}
		for (const job of this.#artifactCleanups) {
			if (ownerId === undefined || job.ownerId === ownerId)
				throw new Error(`Job ${job.id} still owns retained artifacts`);
		}
		this.#projectHolds.set(ownerId, (this.#projectHolds.get(ownerId) ?? 0) + 1);
	}

	thawProjectJobs(ownerId?: string): void {
		const count = this.#projectHolds.get(ownerId);
		if (count && count > 1) this.#projectHolds.set(ownerId, count - 1);
		else this.#projectHolds.delete(ownerId);
	}

	register(type: AsyncJobType, label: string, run: AsyncJobRun, options?: AsyncJobRegisterOptions): string {
		if (this.#disposed) {
			throw new Error(options?.parentJob ? RETIRED_SHELL_PARENT : "Async job manager is disposed");
		}
		// Queued jobs hold no execution slot yet — only count jobs that are
		// actually running so a large parked batch cannot starve registration.
		if (!options?.admitted && this.atCapacity) {
			const maxRunningJobs = this.#maxRunningJobs;
			// Subagents' jobs share this cap but are not listed to their parent: name who holds the slots.
			throw new Error(
				`Background job limit reached (${maxRunningJobs}). Running: ${formatJobHolders(this.#jobs.values())}. Wait for running jobs to finish or cancel one.`,
			);
		}

		const parent = options?.parentJob && this.#jobs.get(options.parentJob.id);
		if (options?.parentJob && parent?.generation !== options.parentJob.generation) {
			throw new Error(RETIRED_SHELL_PARENT);
		}
		const ownerId = parent ? parent.ownerId : options?.ownerId;
		if (this.#projectHolds.has(undefined) || this.#projectHolds.has(ownerId)) {
			throw new Error("Cannot start a background job while its owner's project is frozen");
		}
		const id = this.#claimJobId({
			preferredId: options?.id,
			slug: options?.slug,
			type,
			label,
			command: options?.process?.command,
			foreground: options?.foreground,
		});
		if (options?.foreground) this.#suppressedDeliveries.add(id);
		const abortController = new AbortController();
		const startTime = options?.startTime ?? Date.now();

		const job: AsyncJob = {
			id,
			type,
			generation: this.#nextGeneration++,
			status: "running",
			startTime,
			origin: options?.origin ?? (type === "bash" ? "command" : type === "eval" ? "eval" : undefined),
			holdsRun: options?.holdsRun,
			deadlineAt: options?.deadlineAt,
			quietEligible: options?.quietEligible && (!parent || parent.ownerId === options.ownerId),
			outputs: options?.outputs,
			label,
			...(options?.intent ? { intent: options.intent } : {}),
			...(options?.toolCallId ? { toolCallId: options.toolCallId } : {}),
			...(options?.request ? { request: options.request } : {}),
			abortController,
			promise: Promise.resolve(),
			ownerId,
			agentId: options?.agentId,
			process: options?.process,
			widgetInputs: options?.widgetInputs,
			queued: options?.queued === true,
			...(options?.foreground ? { foreground: true } : {}),
			...(options?.deliveryGroup ? { deliveryGroup: options.deliveryGroup } : {}),
		};

		const reportProgress = async (text: string, details?: AsyncJobDetails): Promise<void> => {
			job.progressText = text;
			if (details) job.latestDetails = details;
			this.#notifyJobsChanged(id);
			if (!options?.onProgress) return;
			try {
				await options.onProgress(text, details);
			} catch (error) {
				logger.warn("Async job progress callback failed", {
					jobId: id,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		};
		this.#jobs.set(id, job);
		this.#evicted.delete(id);
		if (options?.onRetire) this.#retire.set(id, options.onRetire);
		job.promise = (async () => {
			try {
				const outcome = await run({
					jobId: id,
					signal: abortController.signal,
					reportProgress,
					markRunning: () => {
						if (!job.queued) return;
						job.queued = false;
						this.#notifyJobsChanged(id);
					},
				});
				if (this.#jobs.get(id) !== job) return;
				job.endTime ??= Date.now();
				const text = typeof outcome === "string" ? outcome : outcome.text;
				const structured = typeof outcome === "string" ? undefined : outcome.structured;
				if (structured) job.structured = structured;
				if (typeof outcome !== "string" && outcome.agentOutputPublished !== undefined) {
					job.agentOutputPublished = outcome.agentOutputPublished;
				}
				if (job.status === "cancelled") {
					job.resultText = text;
				} else {
					job.status = "completed";
					job.resultText = text;
					this.#recordAgentReply(job);
					if (job.quietEligible && job.endTime - startTime <= QUIET_SUCCESS_MS) job.quiet = true;
					else if (!job.deliveryGroup) this.#enqueueDelivery(id, text);
				}
			} catch (error) {
				if (this.#jobs.get(id) !== job) return;
				job.endTime ??= Date.now();
				if (error instanceof AsyncJobError && error.structured) job.structured = error.structured;
				const errorText = error instanceof Error ? error.message : String(error);
				job.errorText = errorText;
				if (job.status !== "cancelled") {
					job.status = "failed";
					this.#recordAgentReply(job);
					if (!job.deliveryGroup) this.#enqueueDelivery(id, errorText);
				}
			}
			// A cancelled job released its wave when it was cancelled.
			if (job.deliveryGroup && job.status !== "cancelled") this.#holdWaveMember(job);
			if (job.origin === "shellChild" && job.status === "cancelled") {
				this.#enqueueDelivery(id, job.errorText ?? job.resultText ?? "cancelled");
			}
			if (this.#releasedForegroundJobs.has(id)) this.#discardForegroundJob(id);
			else this.#scheduleEviction(id);
			for (const listener of this.#settleListeners) {
				try {
					listener();
				} catch (error) {
					logger.warn("Async job settle listener failed", {
						jobId: id,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
			this.#notifyJobsChanged(id);
		})();

		this.#notifyJobsChanged(id);
		return id;
	}

	/**
	 * Deliver an already-completed result through the normal owner-scoped job
	 * queue without consuming a running-job slot.
	 */
	publishCompleted(
		type: AsyncJobType,
		label: string,
		result: AsyncJobRunResult,
		options: { id?: string; ownerId?: string; agentId?: string },
	): string {
		if (this.#disposed) throw new Error("Async job manager is disposed");
		return this.#publishSettled(
			type,
			label,
			options,
			{
				status: "completed",
				resultText: result.text,
				structured: result.structured,
				agentOutputPublished: result.agentOutputPublished,
			},
			result.text,
		);
	}

	/**
	 * Deliver an already-failed result through the normal owner-scoped job
	 * queue without consuming a running-job slot.
	 */
	publishFailed(
		type: AsyncJobType,
		label: string,
		errorText: string,
		options: { id?: string; ownerId?: string; agentId?: string },
	): string {
		return this.#publishSettled(type, label, options, { status: "failed", errorText }, errorText);
	}

	/** Record an already-settled job outside the running slots, then queue its delivery and eviction. */
	#publishSettled(
		type: AsyncJobType,
		label: string,
		options: { id?: string; ownerId?: string; agentId?: string },
		settled: Pick<AsyncJob, "status" | "resultText" | "errorText" | "structured" | "agentOutputPublished">,
		deliveryText: string,
	): string {
		if (this.#disposed) throw new Error("Async job manager is disposed");
		const now = Date.now();
		const job: AsyncJob = {
			id: this.#claimJobId({ preferredId: options.id, type, label }),
			generation: this.#nextGeneration++,
			type,
			origin: type === "bash" ? "command" : type === "eval" ? "eval" : undefined,
			startTime: now,
			endTime: now,
			label,
			abortController: new AbortController(),
			promise: Promise.resolve(),
			ownerId: options.ownerId,
			agentId: options.agentId,
			...settled,
		};
		this.#jobs.set(job.id, job);
		this.#evicted.delete(job.id);
		this.#recordAgentReply(job);
		this.#enqueueDelivery(job.id, deliveryText);
		this.#scheduleEviction(job.id);
		this.#notifyJobsChanged(job.id);
		return job.id;
	}

	/**
	 * A settled job that runs a subagent carries that agent's outcome to the
	 * job's owner, which answers whatever the owner asked the agent before now:
	 * a reply `wait` must not keep reporting as owed.
	 */
	#recordAgentReply(job: AsyncJob): void {
		if (job.agentId !== undefined && job.ownerId !== undefined) IrcBus.recordReply(job.agentId, job.ownerId);
	}

	/**
	 * Cancel a single job by id. When a filter is given and its owner does not
	 * match the job's owner, the call is treated as not-found (returns false)
	 * so cross-agent cancellation is rejected at the manager level.
	 */
	cancel(id: string, filter?: AsyncJobFilter, generation?: number): boolean {
		const job = this.#jobs.get(id);
		if (!job) return false;
		if (filter && job.ownerId !== filter.ownerId) return false;
		if (generation !== undefined && job.generation !== generation) return false;
		if (job.status !== "running") return false;
		job.status = "cancelled";
		job.abortController.abort();
		this.#notifyJobsChanged(id);
		if (job.deliveryGroup && !this.#waveOpen(job)) this.#releaseWave(job);
		return true;
	}

	getJob(id: string): AsyncJob | undefined {
		return this.#jobs.get(id);
	}

	/** Running background jobs; foreground-backed jobs stay hidden until promoted. */
	getRunningJobs(filter?: AsyncJobFilter): AsyncJob[] {
		return this.#visibleJobs(filter).filter(job => job.status === "running");
	}

	/** Settled background jobs, newest first; foreground-backed jobs stay hidden. */
	getRecentJobs(limit = 10, filter?: AsyncJobFilter): AsyncJob[] {
		return this.#visibleJobs(filter)
			.filter(job => job.status !== "running")
			.sort((a, b) => b.startTime - a.startTime)
			.slice(0, limit);
	}

	/** Every background job row; foreground-backed jobs stay hidden until promoted. */
	getAllJobs(filter?: AsyncJobFilter): AsyncJob[] {
		return this.#visibleJobs(filter);
	}

	/**
	 * Promote a foreground-backed job to a real background job: it becomes
	 * visible to listings and its completion is delivered (re-enqueued when it
	 * already settled during the foreground wait). Returns false for unknown ids.
	 */
	backgroundJob(jobId: string, options?: Pick<AsyncJob, "foregroundWindowSpent">): boolean {
		const job = this.#jobs.get(jobId);
		if (!job) return false;
		if (!job.foreground) return true;
		if (options?.foregroundWindowSpent) job.foregroundWindowSpent = true;
		job.foreground = undefined;
		this.#usedAutoIds.add(jobId);
		this.#suppressedDeliveries.delete(jobId);
		if (job.status === "completed" || job.status === "failed") {
			this.#enqueueDelivery(jobId, job.status === "completed" ? (job.resultText ?? "") : (job.errorText ?? ""));
		}
		this.#notifyJobsChanged(jobId);
		return true;
	}

	/**
	 * Drop a foreground-backed job whose result the foreground call already
	 * returned (or whose call aborted). The row is discarded as soon as its run
	 * settles and never surfaces as a background job.
	 */
	releaseForegroundJob(jobId: string): void {
		const job = this.#jobs.get(jobId);
		if (!job?.foreground) return;
		if (job.endTime !== undefined) this.#discardForegroundJob(jobId);
		else this.#releasedForegroundJobs.add(jobId);
	}

	getDeliveryState(filter?: AsyncJobFilter, holdingOnly = false): AsyncJobDeliveryState {
		const deliveries = this.#filterDeliveries(filter, holdingOnly);
		const inFlightDeliveries = this.#filterInFlightDeliveries(filter, holdingOnly);
		const nextRetryAt = deliveries.reduce<number | undefined>((next, delivery) => {
			if (next === undefined) return delivery.nextAttemptAt;
			return Math.min(next, delivery.nextAttemptAt);
		}, undefined);

		return {
			queued: deliveries.length + inFlightDeliveries.length,
			delivering: inFlightDeliveries.length > 0 || (this.#deliveryLoop !== undefined && deliveries.length > 0),
			nextRetryAt,
			pendingJobIds: deliveries.concat(inFlightDeliveries).map(delivery => delivery.jobId),
		};
	}

	hasPendingDeliveries(filter?: AsyncJobFilter): boolean {
		return this.getDeliveryState(filter).queued > 0;
	}

	watchJobs(jobIds: string[]): number {
		const uniqueJobIds = distinctJobIds(jobIds);
		for (const jobId of uniqueJobIds) {
			this.#watchedJobs.set(jobId, (this.#watchedJobs.get(jobId) ?? 0) + 1);
			const job = this.#jobs.get(jobId);
			if (job?.quietEligible) job.quietEligible = false;
		}
		this.#notifyDeliveryQueueChanged();
		return uniqueJobIds.length;
	}

	/**
	 * Stop watching jobs. Settled jobs whose delivery was skipped while watched
	 * and not consumed are re-enqueued.
	 */
	unwatchJobs(jobIds: string[]): number {
		const uniqueJobIds = distinctJobIds(jobIds);
		let removed = 0;
		for (const jobId of uniqueJobIds) {
			const watchers = this.#watchedJobs.get(jobId);
			if (!watchers) continue;
			if (watchers > 1) {
				this.#watchedJobs.set(jobId, watchers - 1);
				continue;
			}
			this.#watchedJobs.delete(jobId);
			removed += 1;
			const job = this.#jobs.get(jobId);
			if (
				!job ||
				job.quiet ||
				job.endTime === undefined ||
				(job.status === "cancelled" && job.origin !== "shellChild")
			)
				continue;
			if (this.isDeliverySuppressed(jobId) || this.#consumedJobResults.has(jobId)) continue;
			const queued =
				this.#deliveries.some(delivery => delivery.jobId === jobId) ||
				this.#inFlightDeliveries.some(delivery => delivery.jobId === jobId);
			if (!queued) {
				this.#enqueueDelivery(jobId, job.errorText ?? job.resultText ?? "");
			}
		}
		// Wave rows stayed for this watch (see #waveRowOwed); arm the eviction of those nothing else takes now.
		for (const jobId of uniqueJobIds) this.#armWaveEviction(jobId);
		return removed;
	}

	acknowledgeDeliveries(jobIds: string[]): number {
		const uniqueJobIds = distinctJobIds(jobIds);
		if (uniqueJobIds.length === 0) return 0;

		for (const jobId of uniqueJobIds) {
			this.#suppressedDeliveries.add(jobId);
		}

		const before = this.#deliveries.length;
		this.#deliveries.splice(
			0,
			this.#deliveries.length,
			...this.#deliveries.filter(delivery => !this.isDeliverySuppressed(delivery.jobId)),
		);
		this.#notifyDeliveryQueueChanged();
		this.#notifyDeliverySettled();
		return before - this.#deliveries.length;
	}

	/**
	 * Mark settled job results as recovered by a foreground snapshot.
	 *
	 * Suppresses queued delivery and marks retained bodies as consumed so later
	 * snapshots report execution state without replaying the same result.
	 */
	consumeJobResults(jobIds: string[]): number {
		const uniqueJobIds = distinctJobIds(jobIds);
		// Record the superseded push BEFORE acknowledging: acknowledgement drops
		// the queued entry, so `isDeliveryPending` is false by the time the
		// per-job consume below runs, and the delivery line could no longer tell a
		// push this snapshot superseded from one that was never queued (#16135
		// review).
		for (const jobId of uniqueJobIds) {
			if (this.isDeliveryPending(jobId)) this.#supersededDeliveries.add(jobId);
		}
		this.acknowledgeDeliveries(uniqueJobIds);
		let consumed = 0;
		for (const jobId of uniqueJobIds) {
			if (this.#consumeJobResult(jobId)) consumed += 1;
		}
		return consumed;
	}

	/**
	 * Mark one specific job run as recovered by a foreground snapshot.
	 *
	 * Guards live rows and pending deliveries by `(ownerId, generation)` so a
	 * follow-up job reusing the same id is never consumed or dismissed.
	 */
	consumeJobResult(id: string, match: AsyncJobMatch): boolean {
		const jobId = id.trim();
		if (jobId.length === 0) return false;
		const matchesRun = (entry: AsyncJobDelivery) =>
			entry.jobId === jobId && entry.ownerId === match.ownerId && entry.jobSnapshot?.generation === match.generation;
		const current = this.#jobs.get(jobId);
		if (current) {
			if (current.generation !== match.generation || current.ownerId !== match.ownerId) {
				// A live follow-up now owns this id, so #staleJobDelivery rejects the
				// old parked receipt while it lives; also suppress its generation so
				// it cannot replay if the follow-up later expires before draining.
				if (
					this.#inFlightDeliveries.some(matchesRun) &&
					this.#suppressDeliveryGeneration(jobId, match.generation)
				) {
					this.#notifyDeliveryQueueChanged();
					this.#notifyDeliverySettled();
					return true;
				}
				return false;
			}
			if (current.status === "running") return false;
			return this.consumeJobResults([jobId]) > 0;
		}
		const matchesCurrentRun = (entry: AsyncJobDelivery) => matchesRun(entry) && this.#currentDelivery(entry);
		const otherPending = (entry: AsyncJobDelivery) =>
			entry.jobId === jobId &&
			this.#currentDelivery(entry) &&
			(entry.ownerId !== match.ownerId || entry.jobSnapshot?.generation !== match.generation);
		const hasQueuedMatch = this.#deliveries.some(matchesCurrentRun);
		const hasInFlightMatch = this.#inFlightDeliveries.some(matchesCurrentRun);
		if (!hasQueuedMatch && !hasInFlightMatch) return false;
		if (this.#deliveries.some(otherPending) || this.#inFlightDeliveries.some(otherPending)) {
			// Another run of this id also has a pending delivery: drop queued
			// entries and suppress only the matched generation in flight without
			// suppressing the other run.
			let changed = false;
			if (hasQueuedMatch) {
				this.#deliveries.splice(
					0,
					this.#deliveries.length,
					...this.#deliveries.filter(entry => !matchesCurrentRun(entry)),
				);
				changed = true;
			}
			if (hasInFlightMatch && this.#suppressDeliveryGeneration(jobId, match.generation)) {
				changed = true;
			}
			if (changed) {
				this.#notifyDeliveryQueueChanged();
				this.#notifyDeliverySettled();
			}
			return changed;
		}
		if (hasInFlightMatch) this.#suppressDeliveryGeneration(jobId, match.generation);
		this.#supersededDeliveries.add(jobId);
		this.acknowledgeDeliveries([jobId]);
		return true;
	}

	/** True once a result was auto-delivered or recovered by a foreground snapshot. */
	isJobResultConsumed(jobId: string): boolean {
		return this.#consumedJobResults.has(jobId);
	}

	/**
	 * Cancel running jobs. With a filter, cancels only jobs the matching owner
	 * registered; with no filter, cancels every running job
	 * (used by `dispose()` to nuke the manager's state).
	 *
	 * `reason` is forwarded to each job's `AbortController.abort`, so a session
	 * teardown can tag its owned jobs with {@link ASYNC_JOB_MANAGER_SHUTDOWN_REASON}
	 * before `dispose()` runs — the task executor reads it to park (not
	 * tombstone) a subagent interrupted purely by process shutdown.
	 */
	cancelAll(filter?: AsyncJobFilter, reason?: unknown): void {
		this.#cancelJobs(filter, reason);
	}

	transferJobs(fromOwnerId: string, ownerId: string): HandedOffJob[] {
		if (this.#projectHolds.has(undefined) || this.#projectHolds.has(ownerId)) {
			throw new Error("Cannot hand a background job to a frozen session");
		}
		const moved: HandedOffJob[] = [];
		// Select AND move on the registry thread. A nested launch either enters this
		// batch or registers afterwards under the transferred launcher's new owner.
		for (const job of this.#jobs.values()) {
			if (job.ownerId !== fromOwnerId || job.type !== "bash" || job.foreground || job.status !== "running") continue;
			job.ownerId = ownerId;
			job.quietEligible = false;
			this.#watchedJobs.delete(job.id);
			moved.push({ id: job.id, label: job.label, deadlineAt: job.deadlineAt, observeOnly: job.holdsRun === false });
		}
		for (const job of moved) this.#notifyJobsChanged(job.id);
		return moved;
	}

	retireShellJob(id: string, generation: number): boolean {
		const job = this.#jobs.get(id);
		if (job?.origin !== "shellChild" || job.generation !== generation) return false;
		this.acknowledgeDeliveries([id]);
		return this.#evictJob(id);
	}

	closeOwnerJobs(ownerId: string, lifecycle: "interactive" | "externalHost", reason?: unknown): void {
		this.#closeJobs({ ownerId }, lifecycle === "interactive", reason);
	}

	#closeJobs(filter: AsyncJobFilter | undefined, interactive: boolean, reason?: unknown): void {
		for (const job of this.#jobs.values()) {
			if (job.origin !== "shellChild" || (filter && job.ownerId !== filter.ownerId)) continue;
			if (interactive) this.#suppressedDeliveries.add(job.id);
			else this.retireShellJob(job.id, job.generation);
		}
		this.#cancelJobs(filter, reason);
	}

	notifyJob(batch: JobNotify): void {
		const job = this.#jobs.get(batch.id);
		if (job?.generation === batch.generation && job.ownerId) this.#notifySinks.get(job.ownerId)?.(batch);
	}

	#cancelJobs(filter?: AsyncJobFilter, reason?: unknown): void {
		for (const job of this.#filterJobs(this.#jobs.values(), filter)) {
			if (job.status !== "running") continue;
			job.status = "cancelled";
			job.abortController.abort(reason);
			this.#notifyJobsChanged(job.id);
			if (job.deliveryGroup && !this.#waveOpen(job)) this.#releaseWave(job);
		}
	}

	/**
	 * Immediately evict completed and failed jobs matching the filter instead of
	 * waiting for retention expiry, dropping every queued delivery so a prior
	 * session's result can never be injected into a later transcript. Returns the
	 * number of jobs evicted.
	 *
	 * A delivery whose sink call is already in flight (or drained onto a caller's
	 * yield queue) is guarded by the owner's delivery generation, not the per-id
	 * suppression marker — that marker is cleared when the id is reused.
	 */
	evictCompletedJobs(filter?: AsyncJobFilter): number {
		let evicted = 0;
		for (const job of this.#filterJobs(this.#jobs.values(), filter)) {
			if (job.status !== "completed" && job.status !== "failed") continue;
			this.acknowledgeDeliveries([job.id]);
			if (this.#evictJob(job.id, "cleared")) evicted += 1;
		}
		return evicted;
	}

	getEvictedJob(id: string, filter?: AsyncJobFilter): EvictedJob | undefined {
		const record = this.#evicted.get(id);
		if (!record || (filter && record.ownerId !== filter.ownerId)) return undefined;
		return record;
	}

	getEvictedJobs(filter?: AsyncJobFilter): EvictedJob[] {
		const records = [...this.#evicted.values()].reverse();
		return filter ? records.filter(record => record.ownerId === filter.ownerId) : records;
	}

	async waitForAll(): Promise<void> {
		await Promise.all(Array.from(this.#jobs.values()).map(job => job.promise));
	}

	/**
	 * Route completions for jobs owned by `ownerId` to `sink`. Sessions register
	 * their own sink at construction and unregister on dispose. Owned deliveries
	 * with no live sink are dead-lettered — `onJobComplete` serves only unowned
	 * deliveries.
	 *
	 * Last registration wins for an owner id; the returned unregister clears the
	 * mapping only while it still points at `sink`, so a revived session's fresh
	 * registration survives its parked predecessor's late cleanup.
	 */
	registerDeliverySink(ownerId: string, sink: AsyncJobDeliverySink, notify?: (batch: JobNotify) => void): () => void {
		this.#deliverySinks.set(ownerId, sink);
		if (notify) this.#notifySinks.set(ownerId, notify);
		else this.#notifySinks.delete(ownerId);
		return () => {
			if (this.#deliverySinks.get(ownerId) !== sink) return;
			this.#deliverySinks.delete(ownerId);
			this.#notifySinks.delete(ownerId);
		};
	}

	/**
	 * Wait until every job owned by `ownerId` has settled — its run promise
	 * resolved, which for cancelled jobs means the underlying process actually
	 * exited. Jobs registered while waiting (e.g. by a follow-up turn) are
	 * awaited too. Returns false when `timeoutMs` elapses first.
	 *
	 * `excludeSuppressed` skips jobs whose delivery is suppressed (acknowledged
	 * or `wait`-watched) and jobs that do not hold their owner's run
	 * ({@link holdsOwnerRun}): those can never re-wake a run, so quiescence barriers
	 * pass it to share one contract with the pending-async-wake predicate.
	 * Teardown reaps omit it — worktree safety concerns every owner process.
	 */
	async waitForOwnerJobs(
		ownerId: string,
		options?: { timeoutMs?: number; excludeSuppressed?: boolean },
	): Promise<boolean> {
		const deadline =
			options?.timeoutMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + Math.max(0, options.timeoutMs);
		const awaited = new Set<number>();
		for (;;) {
			const pending = this.#filterJobs(this.#jobs.values(), { ownerId }).filter(
				job =>
					!awaited.has(job.generation) &&
					(!options?.excludeSuppressed || (holdsOwnerRun(job) && !this.isDeliverySuppressed(job.id))),
			);
			if (pending.length === 0) return true;
			for (const job of pending) awaited.add(job.generation);
			const settled = await this.#waitForDeliveryPromise(
				Promise.all(pending.map(job => job.promise)).then(() => {}),
				deadline,
			);
			if (!settled) return false;
		}
	}

	/**
	 * Cancel every job owned by `ownerId`, then wait only until `deadlineAt`.
	 * The returned completion keeps waiting for actual process settlement when
	 * the deadline expires, so callers can move that cleanup out of the
	 * user-visible Task wait without losing ownership of the live work.
	 */
	async cancelAndReapOwnerJobs(ownerId: string, deadlineAt: number): Promise<AsyncJobReapResult> {
		this.#closeJobs({ ownerId }, this.#interactive);
		const timeoutMs = Math.max(0, deadlineAt - Date.now());
		const settled = await this.waitForOwnerJobs(ownerId, { timeoutMs });
		if (settled) {
			return { settled: true, pendingJobIds: [], completion: Promise.resolve() };
		}
		const pendingJobIds = this.#filterJobs(this.#jobs.values(), { ownerId })
			.filter(job => job.status === "running" || job.status === "cancelled")
			.map(job => job.id);
		const completion = this.waitForOwnerJobs(ownerId).then(() => {});
		return { settled: false, pendingJobIds, completion };
	}

	async #waitForAllUntil(deadline: number): Promise<boolean> {
		const promises = Array.from(this.#jobs.values()).map(job => job.promise);
		if (promises.length === 0) return true;
		if (deadline === Number.POSITIVE_INFINITY) {
			await Promise.all(promises);
			return true;
		}
		const remainingMs = deadline - Date.now();
		if (remainingMs <= 0) return false;

		const timeout = Promise.withResolvers<"timeout">();
		const timer = setTimeout(() => timeout.resolve("timeout"), remainingMs);
		timer.unref();
		try {
			const result = await Promise.race([Promise.all(promises).then(() => "settled" as const), timeout.promise]);
			return result === "settled";
		} finally {
			clearTimeout(timer);
		}
	}

	async drainDeliveries(options?: { timeoutMs?: number; filter?: AsyncJobFilter }): Promise<boolean> {
		const timeoutMs = options?.timeoutMs;
		const filter = options?.filter;
		const hasDeadline = timeoutMs !== undefined;
		const deadline = hasDeadline ? Date.now() + Math.max(timeoutMs, 0) : Number.POSITIVE_INFINITY;

		while (this.hasPendingDeliveries(filter)) {
			if (filter) {
				const delivered = await this.#deliverNextFiltered(filter, deadline);
				if (delivered) continue;
				return false;
			}
			const inFlightDeliveries = this.#filterInFlightDeliveries();
			if (inFlightDeliveries.length > 0 && this.#filterDeliveries().length === 0) {
				const delivered = await this.#waitForDeliveryPromise(inFlightDeliveries[0]?.promise, deadline);
				if (delivered) continue;
				return false;
			}

			this.#ensureDeliveryLoop();
			const loop = this.#deliveryLoop;
			if (!loop) {
				continue;
			}

			if (!hasDeadline) {
				await loop;
				continue;
			}

			const remainingMs = deadline - Date.now();
			if (remainingMs <= 0) {
				return false;
			}

			await Promise.race([loop, Bun.sleep(remainingMs)]);
			if (Date.now() >= deadline && this.hasPendingDeliveries(filter)) {
				return false;
			}
		}

		return true;
	}

	async dispose(options?: { timeoutMs?: number }): Promise<boolean> {
		this.#disposed = true;
		this.#clearEvictionTimers();
		this.#closeJobs(undefined, this.#interactive, ASYNC_JOB_MANAGER_SHUTDOWN_REASON);
		const timeoutMs = Math.max(options?.timeoutMs ?? 3_000, 0);
		const deadline = Date.now() + timeoutMs;
		const jobsSettled = await this.#waitForAllUntil(deadline);
		const drained = await this.drainDeliveries({ timeoutMs: Math.max(deadline - Date.now(), 0) });
		this.#clearEvictionTimers();
		// Bypass the grace-period sleep: dispose has already drained/cancelled
		// deliveries above, so there is nothing left for the model to read via
		// `agent://<id>` — sleeping the retention window here would only leak
		// temp dirs for up to `retainedArtifactsCleanupGraceMs` (or past
		// process exit, since dispose does not await these cleanups).
		for (const job of this.#jobs.values()) this.#runRetainedArtifactsCleanup(job, { bypassGrace: true });
		for (const id of this.#jobs.keys()) this.#evictJob(id);
		this.#deliveries.length = 0;
		this.#notifyDeliveryQueueChanged();
		this.#inFlightDeliveries.length = 0;
		this.#suppressedDeliveries.clear();
		this.#suppressedDeliveryGenerations.clear();
		this.#supersededDeliveries.clear();
		this.#watchedJobs.clear();
		this.#consumedJobResults.clear();
		this.#releasedForegroundJobs.clear();
		this.#usedAutoIds.clear();
		this.#deliverySinks.clear();
		this.#notifySinks.clear();
		this.widgets?.dispose();
		this.widgets = undefined;
		return jobsSettled && drained;
	}

	/** Whether a consumed result's row can take the short grace: no tail, or a tail spilled out of `proc://`. */
	#consumedResultMayShorten(job: AsyncJob): boolean {
		if (job.origin !== "shellChild" || !job.resultTail) return true;
		return job.resultTail.spilled === true;
	}

	#consumeJobResult(jobId: string): boolean {
		const job = this.#jobs.get(jobId);
		if (!job || job.status === "running" || this.#consumedJobResults.has(jobId)) return false;
		if (job.resultText === undefined && job.errorText === undefined) return false;
		this.#consumedJobResults.add(jobId);
		this.#notifyJobsChanged(jobId);
		// A shell child's unspilled `proc://` tail is only readable while the
		// row (and its native stream buffer) survives; the short grace would
		// free it before the model's next turn can follow the advertised
		// handle. Keep such rows on the full retention window instead.
		if (!this.#consumedResultMayShorten(job)) return true;
		// The result reached its consumer (sink delivery or foreground snapshot):
		// the row no longer needs to outlive the full retention window. Re-arm the
		// eviction timer with the short consumed grace — but only when no delivery
		// for this job is still queued or in flight. An in-flight delivery is an
		// async-result entry parked on the owner's yield queue, and the foreground
		// snapshot that consumed this result suppressed exactly that entry via
		// #suppressedDeliveries; evicting now would clear that marker (#evictJob)
		// before the queue's isStale check drains it, letting the already-consumed
		// result inject a duplicate async-result follow-up. A parked entry keeps
		// the row until its delivery settles (see #scheduleEviction), which then
		// arms the consumed grace. Clamping inside #scheduleEviction keeps a
		// shorter configured retention the effective cap.
		const deliveryPending =
			this.#deliveries.some(delivery => delivery.jobId === jobId) ||
			this.#inFlightDeliveries.some(delivery => delivery.jobId === jobId);
		if (!deliveryPending) {
			this.#scheduleEviction(jobId, this.#consumedResultEvictionMs);
		}
		return true;
	}

	/**
	 * Evict a released foreground job. Foreground-backed jobs stay out of
	 * `#usedAutoIds` until promoted, so discarding one frees its slug cleanly
	 * regardless of completion order.
	 */
	#discardForegroundJob(jobId: string): void {
		this.#releasedForegroundJobs.delete(jobId);
		this.#evictJob(jobId);
	}

	#claimJobId(request: {
		preferredId?: string;
		slug?: string;
		type: AsyncJobType;
		label: string;
		command?: string;
		foreground?: boolean;
	}): string {
		const id = this.#resolveJobId(request);
		if (!request.foreground) this.#usedAutoIds.add(id);
		this.#suppressedDeliveries.delete(id);
		this.#supersededDeliveries.delete(id);
		this.#consumedJobResults.delete(id);
		this.#releasedForegroundJobs.delete(id);
		return id;
	}

	#resolveJobId(request: {
		preferredId?: string;
		slug?: string;
		type: AsyncJobType;
		label: string;
		command?: string;
	}): string {
		const preferredId = request.preferredId?.trim();
		if (preferredId) {
			if (!this.#jobs.has(preferredId)) return preferredId;
			let suffix = 2;
			let candidate = `${preferredId}-${suffix}`;
			while (this.#jobs.has(candidate)) {
				suffix += 1;
				candidate = `${preferredId}-${suffix}`;
			}
			return candidate;
		}

		const base = sanitizeJobSlug(request.slug) ?? deriveJobSlug(request.type, request.label, request.command);
		// A one-word id (`test`, `sleep`) reads as a prose word wherever a reply mentions it, so it is
		// always numbered (`test-1`); a two-word id (`bun-test`) is distinct as is.
		const oneWord = !base.includes("-");
		if (!oneWord && !this.#jobs.has(base) && !this.#usedAutoIds.has(base)) return base;

		let suffix = oneWord ? 1 : 2;
		let candidate = `${base}-${suffix}`;
		while (this.#jobs.has(candidate) || this.#usedAutoIds.has(candidate)) {
			suffix += 1;
			candidate = `${base}-${suffix}`;
		}
		return candidate;
	}

	/**
	 * Fire a retained temporary artifacts cleanup exactly once, deferred
	 * until this job's `async-result` delivery has settled (delivered,
	 * dead-lettered, or given up retrying) plus a grace period. Job-row
	 * eviction happens on its own timer independent of delivery — a still-
	 * streaming owner session can leave a delivery in flight (its sink
	 * awaits `yieldQueue.enqueueWithReceipt()`) well past the retention
	 * window, and deleting the retained directory before that receipt
	 * settles would advertise an `agent://` URL whose backing files are
	 * already gone.
	 * The receipt itself resolves at `ASIDE_MESSAGE_COMMIT` — when the
	 * follow-up is inserted into the transcript, but *before* the next
	 * provider call that actually shows it to the model (agent-loop fires
	 * the commit hook, then starts the call). Running cleanup immediately
	 * on settlement would delete the artifacts before the model's very next
	 * turn has any chance to read the pointer via a tool call, so a grace
	 * period covers that round trip.
	 * Errors are logged, not thrown — a failed disposal must not block job
	 * eviction or manager teardown.
	 */
	#runRetainedArtifactsCleanup(job: AsyncJob, options?: { bypassGrace?: boolean }): void {
		const cleanup = job.retainedArtifactsCleanup;
		if (!cleanup) return;
		job.retainedArtifactsCleanup = undefined;
		const jobId = job.id;
		this.#artifactCleanups.add(job);
		const bypassGrace = options?.bypassGrace === true;
		void this.#waitForJobDeliverySettledBounded(jobId)
			.then(() =>
				!bypassGrace && this.#retainedArtifactsCleanupGraceMs > 0
					? Bun.sleep(this.#retainedArtifactsCleanupGraceMs)
					: undefined,
			)
			.then(cleanup)
			.catch(error => {
				logger.warn("Async job retained artifacts cleanup failed", {
					jobId,
					error: error instanceof Error ? error.message : String(error),
				});
			})
			.finally(() => this.#artifactCleanups.delete(job));
	}

	/**
	 * Bounded variant of {@link #waitForJobDeliverySettled}: gives up and
	 * resolves after {@link #retainedArtifactsCleanupMaxWaitMs} even if the
	 * delivery sink never settles (e.g. a yield-queue receipt whose owning
	 * session is gone) so a hung sink cannot leak the retained temp
	 * directory for the process lifetime (PR #10625 review). The unbounded
	 * wait keeps running in the background after the bound trips; it is
	 * harmless once orphaned since cleanup no longer depends on it.
	 */
	async #waitForJobDeliverySettledBounded(jobId: string): Promise<void> {
		const timedOut = Promise.withResolvers<true>();
		const timer = setTimeout(() => timedOut.resolve(true), this.#retainedArtifactsCleanupMaxWaitMs);
		timer.unref();
		try {
			const timedOutFirst = await Promise.race([
				this.#waitForJobDeliverySettled(jobId).then(() => false as const),
				timedOut.promise,
			]);
			if (timedOutFirst) {
				logger.warn(
					"Async job delivery did not settle before the retained artifacts cleanup bound; running cleanup anyway",
					{
						jobId,
						maxWaitMs: this.#retainedArtifactsCleanupMaxWaitMs,
					},
				);
			}
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * Resolve once no delivery for `jobId` is queued or in flight. Loops
	 * because a failed in-flight attempt may requeue itself for retry;
	 * terminates once the delivery succeeds, is dead-lettered (no live
	 * sink), or stops retrying (job already evicted from `#jobs`).
	 */
	async #waitForJobDeliverySettled(jobId: string): Promise<void> {
		for (;;) {
			const inFlight = this.#inFlightDeliveries.find(delivery => delivery.jobId === jobId);
			if (inFlight) {
				await inFlight.promise?.catch(() => {});
				continue;
			}
			const queued = this.#deliveries.find(delivery => delivery.jobId === jobId);
			if (!queued) return;
			this.#ensureDeliveryLoop();
			await this.#waitForDeliveryQueueChange(Math.max(50, queued.nextAttemptAt - Date.now()));
		}
	}

	/** Drop a job row; `reason` leaves an {@link EvictedJob} record for a background job's id. */
	#evictJob(jobId: string, reason?: EvictedJob["reason"]): boolean {
		clearTimeout(this.#evictionTimers.get(jobId));
		this.#evictionTimers.delete(jobId);
		this.#suppressedDeliveries.delete(jobId);
		this.#supersededDeliveries.delete(jobId);
		this.#watchedJobs.delete(jobId);
		const delivered = this.#consumedJobResults.delete(jobId);
		const job = this.#jobs.get(jobId);
		if (job) {
			this.tailCursors.forgetJob(jobId, job.generation);
			this.#runRetainedArtifactsCleanup(job);
		}
		if (job && reason && !job.foreground) {
			this.#evicted.delete(jobId);
			this.#evicted.set(jobId, {
				id: jobId,
				type: job.type,
				label: job.label,
				ownerId: job.ownerId,
				status: job.status,
				endTime: job.endTime,
				evictedAt: Date.now(),
				delivered,
				reason,
			});
			if (this.#evicted.size > EVICTED_JOB_LIMIT) {
				const oldest = this.#evicted.keys().next().value;
				if (oldest !== undefined) this.#evicted.delete(oldest);
			}
		}
		this.widgets?.forget(jobId);
		const removed = this.#jobs.delete(jobId);
		if (removed) {
			const retire = this.#retire.get(jobId);
			if (retire) {
				this.#retire.delete(jobId);
				try {
					void Promise.resolve(retire()).catch(error =>
						logger.warn("Async job release failed", { jobId, error: String(error) }),
					);
				} catch (error) {
					logger.warn("Async job release failed", { jobId, error: String(error) });
				}
			}
			this.#notifyJobsChanged(jobId);
		}
		return removed;
	}

	/**
	 * Arm (or re-arm) this job's eviction timer. The default delay is the full
	 * retention window; a consumed result passes the shorter
	 * {@link #consumedResultEvictionMs}. The delay is clamped to the configured
	 * retention so an explicit short retention always stays the effective cap.
	 * A timer that fires while a suppressed job's delivery is in flight (its
	 * async-result entry parked on a busy owner's yield queue) evicts only once
	 * that attempt settles: the parked entry's isStale check resolves through
	 * the suppression marker #evictJob clears, so evicting mid-park would
	 * re-inject a result a foreground snapshot already consumed. Unsuppressed
	 * in-flight deliveries keep the bounded lifecycle, so a receipt that never
	 * settles cannot pin the row and its retained artifacts.
	 */
	#scheduleEviction(jobId: string, delayMs: number = this.#retentionMs): void {
		if (this.#disposed) return;
		const row = this.#jobs.get(jobId);
		if (row && this.#waveRowOwed(row)) return;
		if (this.#retentionMs <= 0) {
			this.#evictJob(jobId, "expired");
			return;
		}
		const delay = Math.max(0, Math.min(this.#retentionMs, delayMs));
		clearTimeout(this.#evictionTimers.get(jobId));
		const timer = setTimeout(() => {
			const current = this.#jobs.get(jobId);
			if (current && this.#waveRowOwed(current)) {
				// Owed again since this timer was armed: whoever takes the result arms it anew.
				this.#evictionTimers.delete(jobId);
				return;
			}
			const inFlight = this.#inFlightDeliveries.find(delivery => delivery.jobId === jobId)?.promise;
			if (!inFlight || !this.isDeliverySuppressed(jobId)) {
				this.#evictJob(jobId, "expired");
				return;
			}
			// The settled attempt may re-arm this job's timer (consumed grace);
			// only evict when nothing replaced this one in the meantime.
			void inFlight.then(() => {
				if (this.#evictionTimers.get(jobId) === timer) this.#evictJob(jobId, "expired");
			});
		}, delay);
		timer.unref();
		this.#evictionTimers.set(jobId, timer);
	}

	#clearEvictionTimers(): void {
		for (const timer of this.#evictionTimers.values()) {
			clearTimeout(timer);
		}
		this.#evictionTimers.clear();
		for (const timer of this.#waveTimers.values()) clearTimeout(timer);
		this.#waveTimers.clear();
	}

	#currentDelivery(delivery: AsyncJobDelivery): boolean {
		const current = this.#jobs.get(delivery.jobId);
		return !current || current.generation === delivery.jobSnapshot?.generation;
	}

	#filterDeliveries(filter?: AsyncJobFilter, holdingOnly = false): AsyncJobDelivery[] {
		return this.#deliveries.filter(
			delivery =>
				(!filter || delivery.ownerId === filter.ownerId) &&
				(!holdingOnly || !delivery.jobSnapshot || holdsOwnerRun(delivery.jobSnapshot)) &&
				this.#currentDelivery(delivery) &&
				!this.isDeliverySuppressed(delivery.jobId, delivery.jobSnapshot?.generation),
		);
	}

	#filterInFlightDeliveries(filter?: AsyncJobFilter, holdingOnly = false): AsyncJobDelivery[] {
		return this.#inFlightDeliveries.filter(
			delivery =>
				(!filter || delivery.ownerId === filter.ownerId) &&
				(!holdingOnly || !delivery.jobSnapshot || holdsOwnerRun(delivery.jobSnapshot)) &&
				this.#currentDelivery(delivery) &&
				!this.isDeliverySuppressed(delivery.jobId, delivery.jobSnapshot?.generation),
		);
	}

	async #deliverNextFiltered(filter: AsyncJobFilter, deadline: number): Promise<boolean> {
		while (true) {
			let selected: AsyncJobDelivery | undefined;
			for (const delivery of this.#deliveries) {
				if (delivery.ownerId !== filter.ownerId) continue;
				if (this.isDeliverySuppressed(delivery.jobId, delivery.jobSnapshot?.generation)) continue;
				if (!selected || delivery.nextAttemptAt < selected.nextAttemptAt) {
					selected = delivery;
				}
			}

			if (!selected) {
				const inFlight = this.#filterInFlightDeliveries(filter);
				if (inFlight.length === 0) return true;
				return this.#waitForDeliveryPromise(inFlight[0]?.promise, deadline);
			}

			const now = Date.now();
			if (selected.nextAttemptAt > now) {
				if (selected.nextAttemptAt > deadline) return false;
				await this.#waitForDeliveryQueueChange(selected.nextAttemptAt - now);
				continue;
			}

			const index = this.#deliveries.indexOf(selected);
			if (index === -1) continue;
			this.#deliveries.splice(index, 1);
			this.#notifyDeliveryQueueChanged();
			if (this.isDeliverySuppressed(selected.jobId, selected.jobSnapshot?.generation)) continue;

			return this.#waitForDeliveryPromise(this.#deliverDelivery(selected), deadline);
		}
	}

	#suppressDeliveryGeneration(jobId: string, generation: number): boolean {
		let generations = this.#suppressedDeliveryGenerations.get(jobId);
		if (!generations) {
			generations = new Set();
			this.#suppressedDeliveryGenerations.set(jobId, generations);
		}
		if (generations.has(generation)) return false;
		generations.add(generation);
		return true;
	}

	#clearSuppressedDeliveryGeneration(jobId: string, generation: number): void {
		const generations = this.#suppressedDeliveryGenerations.get(jobId);
		if (!generations) return;
		generations.delete(generation);
		if (generations.size === 0) this.#suppressedDeliveryGenerations.delete(jobId);
	}

	isDeliverySuppressed(jobId: string, generation?: number): boolean {
		return (
			this.#suppressedDeliveries.has(jobId) ||
			this.#watchedJobs.has(jobId) ||
			(generation !== undefined && (this.#suppressedDeliveryGenerations.get(jobId)?.has(generation) ?? false))
		);
	}

	/**
	 * True while a settled job's completion is queued or in flight — its push
	 * is on the way rather than lost. A `wait` that returns such a result
	 * handed it over first; the delivery it raced is not a missed push
	 * (#16052). Watch suppression is not consulted: `watchJobs` blocks new
	 * enqueue attempts, but a push already queued or in flight when the watch
	 * began is still on the way, and treating it as lost mislabels the result
	 * this snapshot hands over (#18635).
	 */
	isDeliveryPending(jobId: string): boolean {
		const matches = (entry: AsyncJobDelivery) => entry.jobId === jobId && this.#currentDelivery(entry);
		return this.#deliveries.some(matches) || this.#inFlightDeliveries.some(matches);
	}

	/**
	 * True when a foreground snapshot recovered this job's result while its
	 * completion push was still queued or in flight. That push is superseded —
	 * the snapshot consumed the result, so the entry it suppressed cannot reach
	 * the owner. Lets the delivery line report a superseded push rather than
	 * "still on the way", which would make the model expect a duplicate (#16135
	 * review).
	 */
	isDeliverySuperseded(jobId: string): boolean {
		return this.#supersededDeliveries.has(jobId);
	}

	/** Whether a job of `job`'s wave and owner is still running, holding the wave's completion pushes. */
	#waveOpen(job: AsyncJob): boolean {
		if (job.deliveryGroup === undefined) return false;
		for (const member of this.#jobs.values()) {
			if (member.status !== "running" || member.ownerId !== job.ownerId) continue;
			if (member.deliveryGroup === job.deliveryGroup) return true;
		}
		return false;
	}

	/**
	 * Hold `settled`'s push with the rest its wave holds, restarting the window for all of them, or release them at
	 * once when no member of the wave still runs.
	 */
	#holdWaveMember(settled: AsyncJob): void {
		const until = Date.now() + this.#waveHoldMs(Math.max(0, (settled.endTime ?? Date.now()) - settled.startTime));
		settled.waveHeldUntil = until;
		if (!this.#waveOpen(settled)) {
			this.#releaseWave(settled);
			return;
		}
		for (const member of this.#waveMembers(settled)) {
			if (member.waveHeldUntil !== undefined && member !== settled) {
				member.waveHeldUntil = until;
				this.#notifyJobsChanged(member.id);
			}
		}
		const key = `${settled.ownerId ?? ""}\0${settled.deliveryGroup}`;
		clearTimeout(this.#waveTimers.get(key));
		const timer = setTimeout(() => {
			if (this.#waveTimers.get(key) === timer) this.#releaseWave(settled, false);
		}, until - Date.now());
		timer.unref();
		this.#waveTimers.set(key, timer);
	}

	/** Jobs sharing `job`'s owner and wave key, in registration order. */
	*#waveMembers(job: AsyncJob): Generator<AsyncJob> {
		for (const member of this.#jobs.values()) {
			if (member.deliveryGroup === job.deliveryGroup && member.ownerId === job.ownerId) yield member;
		}
	}

	/**
	 * Queue every push `settled`'s wave holds back to back and re-arm their eviction. `settledRunning` is true when
	 * `settled`'s own settle path is still on the stack and arms its eviction itself.
	 */
	#releaseWave(settled: AsyncJob, settledRunning = true): void {
		const key = `${settled.ownerId ?? ""}\0${settled.deliveryGroup}`;
		clearTimeout(this.#waveTimers.get(key));
		this.#waveTimers.delete(key);
		for (const member of this.#waveMembers(settled)) {
			if (member.waveHeldUntil === undefined) continue;
			member.waveHeldUntil = undefined;
			this.#notifyJobsChanged(member.id);
			const consumed = this.#consumedJobResults.has(member.id);
			const deliverable = (member.status === "completed" || member.status === "failed") && !consumed;
			if (deliverable && !this.isDeliveryPending(member.id)) {
				this.#enqueueDelivery(
					member.id,
					member.status === "completed" ? (member.resultText ?? "") : (member.errorText ?? ""),
				);
			}
			// A job whose settle path is still running arms its own eviction.
			if ((settledRunning && member === settled) || member.endTime === undefined) continue;
			// An unspilled shell-child tail keeps full retention once consumed.
			const memberJob = this.#jobs.get(member.id);
			this.#scheduleEviction(
				member.id,
				consumed && (memberJob === undefined || this.#consumedResultMayShorten(memberJob))
					? this.#consumedResultEvictionMs
					: undefined,
			);
		}
	}

	#enqueueDelivery(jobId: string, text: string): void {
		// Skip delivery if already acknowledged
		if (this.isDeliverySuppressed(jobId)) {
			return;
		}
		const job = this.#jobs.get(jobId);
		// A held wave push goes out with the rest of its batch (see #releaseWave).
		if (job?.waveHeldUntil !== undefined) return;
		this.#queueDelivery({
			jobId,
			text,
			attempt: 0,
			nextAttemptAt: Date.now(),
			ownerId: job?.ownerId,
			jobSnapshot: job
				? {
						generation: job.generation,
						origin: job.origin,
						holdsRun: job.holdsRun,
						deadlineAt: job.deadlineAt,
						resultTail: job.resultTail,
						type: job.type,
						status: job.status,
						startTime: job.startTime,
						endTime: job.endTime,
						label: job.label,
						intent: job.intent,
						structured: job.structured,
						agentId: job.agentId,
						agentOutputPublished: job.agentOutputPublished,
						latestDetails: job.latestDetails,
						request: job.request,
					}
				: undefined,
		});
		this.#ensureDeliveryLoop();
	}

	#ensureDeliveryLoop(): void {
		if (this.#deliveryLoop) {
			return;
		}

		this.#deliveryLoop = this.#runDeliveryLoop()
			.catch(error => {
				logger.error("Async job delivery loop crashed", { error: String(error) });
			})
			.finally(() => {
				this.#deliveryLoop = undefined;
				if (this.#deliveries.length > 0) {
					this.#ensureDeliveryLoop();
				}
			});
	}

	async #runDeliveryLoop(): Promise<void> {
		while (this.#deliveries.length > 0) {
			const delivery = this.#deliveries[0];
			if (this.isDeliverySuppressed(delivery.jobId, delivery.jobSnapshot?.generation)) {
				this.#deliveries.shift();
				continue;
			}
			const waitMs = delivery.nextAttemptAt - Date.now();
			if (waitMs > 0) {
				await this.#waitForDeliveryQueueChange(waitMs);
				continue;
			}
			if (this.#deliveries[0] !== delivery) {
				continue;
			}
			if (this.isDeliverySuppressed(delivery.jobId, delivery.jobSnapshot?.generation)) {
				this.#deliveries.shift();
				continue;
			}

			this.#deliveries.shift();
			void this.#deliverDelivery(delivery);
		}
	}

	/**
	 * Resolve the sink for one delivery attempt: owned deliveries route ONLY to
	 * their owner's registered sink (a missing sink dead-letters — never the
	 * default, which would misroute a dead owner's result into another
	 * session); unowned deliveries use the constructor default. Resolved per
	 * attempt so a sink registered between retries (e.g. a revived session)
	 * picks up the retry.
	 */
	#resolveDeliverySink(ownerId: string | undefined): AsyncJobDeliverySink | undefined {
		if (ownerId !== undefined) return this.#deliverySinks.get(ownerId);
		return this.#onJobComplete;
	}

	#deliverDelivery(delivery: AsyncJobDelivery): Promise<void> {
		if (!this.#currentDelivery(delivery)) return Promise.resolve();
		const sink = this.#resolveDeliverySink(delivery.ownerId);
		if (!sink) {
			// Dead-letter: owned delivery with no live sink (session disposed or
			// parked), or unowned delivery with no default sink. Drop it — the
			// job row keeps its result/error text until retention eviction, so
			// the outcome stays inspectable via job queries and agent:// reads.
			logger.warn("Async job delivery dead-lettered: no delivery sink", {
				jobId: delivery.jobId,
				ownerId: delivery.ownerId,
			});
			delivery.promise = Promise.resolve();
			this.#armWaveEviction(delivery.jobId);
			return delivery.promise;
		}
		const promise = (async () => {
			this.#inFlightDeliveries.push(delivery);
			let delivered = false;
			try {
				const receipt = sink(
					delivery.jobId,
					delivery.text,
					this.#jobs.get(delivery.jobId) ?? this.#reconstructEvictedJob(delivery),
				);
				// The sink took this push, so a wave row is no longer owed for it: retention bounds the receipt.
				this.#armWaveEviction(delivery.jobId);
				await receipt;
				delivered = true;
				// A foreground snapshot may have consumed this result while the
				// sink receipt was parked. The receipt has now settled, so the
				// suppression tombstone no longer needs the full retention window.
				// An unspilled shell-child tail keeps full retention instead (see
				// #consumeJobResult); a spilled or tailless one takes the short grace.
				const consumedJob = this.#jobs.get(delivery.jobId);
				if (
					this.#consumedJobResults.has(delivery.jobId) &&
					consumedJob &&
					this.#consumedResultMayShorten(consumedJob)
				) {
					this.#scheduleEviction(delivery.jobId, this.#consumedResultEvictionMs);
				}
			} catch (error) {
				delivery.attempt += 1;
				delivery.lastError = error instanceof Error ? error.message : String(error);
				delivery.nextAttemptAt = Date.now() + this.#getRetryDelay(delivery.attempt);
				const suppressed = this.isDeliverySuppressed(delivery.jobId, delivery.jobSnapshot?.generation);
				const retrying =
					!suppressed &&
					delivery.lastError !== CLOSED_ASYNC_DELIVERY &&
					this.#jobs.get(delivery.jobId)?.generation === delivery.jobSnapshot?.generation;
				if (retrying) this.#queueDelivery(delivery);
				if (
					delivery.lastError === CLOSED_ASYNC_DELIVERY ||
					(suppressed && delivery.lastError === STALE_ASYNC_RESULT_ERROR)
				) {
					logger.debug("Async job completion delivery superseded", {
						jobId: delivery.jobId,
						error: delivery.lastError,
					});
				} else {
					logger.warn("Async job completion delivery failed", {
						jobId: delivery.jobId,
						attempt: delivery.attempt,
						nextRetryAt: retrying ? delivery.nextAttemptAt : undefined,
						error: delivery.lastError,
					});
				}
			} finally {
				const index = this.#inFlightDeliveries.indexOf(delivery);
				if (index !== -1) this.#inFlightDeliveries.splice(index, 1);
				const generation = delivery.jobSnapshot?.generation;
				if (
					generation !== undefined &&
					!this.#inFlightDeliveries.some(
						entry => entry.jobId === delivery.jobId && entry.jobSnapshot?.generation === generation,
					) &&
					!this.#deliveries.some(
						entry => entry.jobId === delivery.jobId && entry.jobSnapshot?.generation === generation,
					)
				) {
					this.#clearSuppressedDeliveryGeneration(delivery.jobId, generation);
				}
				if (this.#deliveries.length > 0) this.#ensureDeliveryLoop();
			}
			// A normally delivered result is consumed only after the attempt left
			// #inFlightDeliveries, so it can arm the short eviction grace.
			if (
				delivered &&
				this.#jobs.get(delivery.jobId)?.generation === delivery.jobSnapshot?.generation &&
				!this.#consumedJobResults.has(delivery.jobId)
			) {
				this.#consumeJobResult(delivery.jobId);
			}
			this.#armWaveEviction(delivery.jobId);
			// The owner's last look saw this attempt in flight: tell it once the attempt is gone.
			this.#notifyDeliverySettled();
		})();
		delivery.promise = promise;
		return promise;
	}

	/**
	 * Whether a wave member's row must stay: the owner's session batches a released wave from these rows when the
	 * first of its pushes reaches the sink, and a watching `wait` reports from them. A row outlives its hold, then
	 * its result until something takes it: its first delivery attempt starts (retention then bounds the receipt, as
	 * for any job), a snapshot consumes it, or the `wait` watching it ends.
	 */
	#waveRowOwed(row: AsyncJob): boolean {
		if (row.deliveryGroup === undefined) return false;
		if (row.waveHeldUntil !== undefined) return true;
		if (this.#consumedJobResults.has(row.id)) return false;
		return (
			this.#deliveries.some(delivery => delivery.jobId === row.id && delivery.attempt === 0) ||
			this.#watchedJobs.has(row.id)
		);
	}

	/**
	 * Arm the eviction {@link #scheduleEviction} put off while a wave member's row was owed. A row whose run has
	 * not settled (a cancelled job still unwinding) is skipped: its settle path arms its own eviction.
	 */
	#armWaveEviction(jobId: string): void {
		const row = this.#jobs.get(jobId);
		if (row?.deliveryGroup === undefined || row.endTime === undefined || this.#evictionTimers.has(jobId)) return;
		this.#scheduleEviction(
			jobId,
			this.#consumedJobResults.has(jobId) && this.#consumedResultMayShorten(row)
				? this.#consumedResultEvictionMs
				: undefined,
		);
	}

	/**
	 * Rebuild a minimal {@link AsyncJob} from a delivery's enqueue-time
	 * snapshot when the live job row was already evicted by the time this
	 * delivery attempt runs (retention elapsed while delivery kept retrying).
	 * Lets the sink still render `type`/`label`/`structured` instead of
	 * silently losing them, matching what `job.resultText` would have carried
	 * had the row survived.
	 */
	#reconstructEvictedJob(delivery: AsyncJobDelivery): AsyncJob | undefined {
		const snapshot = delivery.jobSnapshot;
		if (!snapshot) return undefined;
		return {
			id: delivery.jobId,
			...snapshot,
			ownerId: delivery.ownerId,
			abortController: new AbortController(),
			promise: Promise.resolve(),
			resultText: delivery.text,
		};
	}

	#queueDelivery(delivery: AsyncJobDelivery): void {
		const index = this.#deliveries.findIndex(candidate => candidate.nextAttemptAt > delivery.nextAttemptAt);
		if (index === -1) this.#deliveries.push(delivery);
		else this.#deliveries.splice(index, 0, delivery);
		this.#notifyDeliveryQueueChanged();
	}

	async #waitForDeliveryQueueChange(delayMs: number): Promise<void> {
		const timerElapsed = Promise.withResolvers<void>();
		const timer = setTimeout(timerElapsed.resolve, delayMs);
		timer.unref();
		try {
			await Promise.race([timerElapsed.promise, this.#deliveryQueueChanged.promise]);
		} finally {
			clearTimeout(timer);
		}
	}

	#notifyDeliveryQueueChanged(): void {
		this.#deliveryQueueChanged.resolve();
		this.#deliveryQueueChanged = Promise.withResolvers<void>();
	}

	async #waitForDeliveryPromise(promise: Promise<void> | undefined, deadline: number): Promise<boolean> {
		if (!promise) return true;
		if (deadline === Number.POSITIVE_INFINITY) {
			await promise;
			return true;
		}
		const remainingMs = deadline - Date.now();
		if (remainingMs <= 0) return false;
		let timedOut = false;
		await Promise.race([
			promise,
			Bun.sleep(remainingMs).then(() => {
				timedOut = true;
			}),
		]);
		return !timedOut;
	}

	#getRetryDelay(attempt: number): number {
		const exp = Math.min(Math.max(attempt - 1, 0), 8);
		const backoffMs = DELIVERY_RETRY_BASE_MS * 2 ** exp;
		const jitterMs = Math.floor(Math.random() * DELIVERY_RETRY_JITTER_MS);
		return Math.min(DELIVERY_RETRY_MAX_MS, backoffMs + jitterMs);
	}
}
