/**
 * The root `AsyncJobManager` across subagent worker links (kind
 * `"async-job-manager"`, protocol in `./async-jobs-protocol`).
 *
 * Main side: every manager crossing to a worker is served by reference. Job ids,
 * rows, the running-job cap, delivery queues and sinks stay on the root's
 * manager; a worker-registered job's body runs in the worker (its `run`
 * function crosses), and main's cancellation aborts it through the run
 * context's signal. Delivery sinks, settle listeners and widget subscriptions a
 * worker registered are dropped when it exits, so owned deliveries dead-letter
 * exactly as for a disposed in-process session.
 *
 * A worker job's `process` and `widgetInputs` arrive as a {@link WireJobFeed};
 * {@link JobFeedMirror} keeps the latest pids, brief and source text main
 * pulled (each synchronous read starts one background pull) or the body pushed
 * as it settled, so the widget registry's final read sees the job's last output.
 *
 * Worker side: see `./async-jobs-remote`.
 */
import {
	type AsyncJob,
	AsyncJobError,
	AsyncJobManager,
	type AsyncJobProcess,
	type AsyncJobRegisterOptions,
	type AsyncJobWatchOptions,
	distinctJobIds,
} from "../../async/job-manager";
import { TextTap } from "../../job-widgets/text-tap";
import type { JobTextSource, JobWidgetBrief, JobWidgetInputs } from "../../job-widgets/types";
import { computeOwnerWake } from "../../session/owner-wake";
import { registerRpcError, type RpcServe } from "../rpc";
import type { ThreadService, WorkerPeer } from "../services";
import {
	ASYNC_JOB_MANAGER_KIND,
	type AsyncJobManagerProtocol,
	type AsyncJobWire,
	fromWireReason,
	type JobFeedDelta,
	toWireSignal,
	type WireJobFeed,
	type WireRegisterOptions,
	type WireRunContext,
} from "./async-jobs-protocol";
import { RemoteAsyncJobManager } from "./async-jobs-remote";
import { ignoreSettle, PeerCleanups } from "./support";

registerRpcError("AsyncJobError", message => new AsyncJobError(message));

// ─────────────────────────────────────────────────────────────────────────────
// Main side
// ─────────────────────────────────────────────────────────────────────────────

/** Main-side mirror of a worker job's process. */
class MirroredProcess implements AsyncJobProcess {
	constructor(
		readonly command: string,
		readonly cwd: string,
		readonly mirror: JobFeedMirror,
		readonly adoptablePid?: number,
	) {}

	pids(): readonly number[] {
		this.mirror.refresh();
		return this.mirror.pids;
	}
}

/** Main-side mirror of one worker widget source: the text received so far. */
class MirroredSource extends TextTap {}

/** Latest data of a worker job's {@link WireJobFeed}; implements its widget inputs over it. */
class JobFeedMirror implements JobWidgetInputs {
	readonly process: MirroredProcess | undefined;
	readonly widgetInputs: JobWidgetInputs | undefined;
	pids: readonly number[] = [];
	#brief: JobWidgetBrief | undefined;
	readonly #sources = new Map<string, MirroredSource>();
	readonly #pull: WireJobFeed["pull"];
	#pulling = false;
	#done = false;

	constructor(feed: WireJobFeed) {
		this.#pull = feed.pull;
		this.#brief = feed.brief;
		this.process = feed.process
			? new MirroredProcess(feed.process.command, feed.process.cwd, this, feed.process.adoptablePid)
			: undefined;
		this.widgetInputs = feed.brief ? this : undefined;
	}

	/** Start one background pull unless one is in flight or the job settled. */
	refresh(): void {
		if (this.#pulling || this.#done) return;
		this.#pulling = true;
		Promise.resolve(this.#pull()).then(
			delta => {
				this.#pulling = false;
				if (!this.#done) this.apply(delta);
			},
			() => {
				// Closed link or dead worker: keep the last data, stop pulling.
				this.#done = true;
			},
		);
	}

	/** Adopt a delta; `final` is the settled body's last one, after which no pulls run. */
	apply(delta: JobFeedDelta, final = false): void {
		if (delta.pids) this.pids = delta.pids;
		if (delta.brief) this.#brief = delta.brief;
		for (const source of delta.sources ?? []) {
			let mirror = this.#sources.get(source.id);
			if (!mirror || source.reset) {
				mirror = new MirroredSource(source.id, source.label);
				this.#sources.set(source.id, mirror);
			}
			mirror.append(source.text);
			if (!source.open) mirror.close();
		}
		if (final) {
			this.#done = true;
			this.pids = [];
			for (const mirror of this.#sources.values()) mirror.close();
		}
	}

	sources(): readonly JobTextSource[] {
		this.refresh();
		return Array.from(this.#sources.values());
	}

	brief(): JobWidgetBrief {
		this.refresh();
		if (!this.#brief) throw new Error("Job has no widget brief");
		return this.#brief;
	}
}

/** Cloneable projection of a main job row. */
export function toJobWire(job: AsyncJob): AsyncJobWire {
	const process = job.process;
	return {
		generation: job.generation,
		origin: job.origin,
		holdsRun: job.holdsRun,
		deadlineAt: job.deadlineAt,
		quietEligible: job.quietEligible,
		quiet: job.quiet,
		resultTail: job.resultTail,
		hasOutputs: job.outputs !== undefined,
		id: job.id,
		type: job.type,
		status: job.status,
		startTime: job.startTime,
		endTime: job.endTime,
		label: job.label,
		intent: job.intent,
		toolCallId: job.toolCallId,
		resultText: job.resultText,
		errorText: job.errorText,
		structured: job.structured,
		progressText: job.progressText,
		latestDetails: job.latestDetails,
		ownerId: job.ownerId,
		agentId: job.agentId,
		agentOutputPublished: job.agentOutputPublished,
		queued: job.queued,
		foreground: job.foreground,
		deliveryGroup: job.deliveryGroup,
		waveHeldUntil: job.waveHeldUntil,
		foregroundWindowSpent: job.foregroundWindowSpent,
		process: process
			? {
					command: process.command,
					cwd: process.cwd,
					adoptablePid: process.adoptablePid,
					// A mirror's cached pids: projecting must not pull from the worker that runs the job.
					pids:
						job.status !== "running"
							? []
							: process instanceof MirroredProcess
								? process.mirror.pids
								: [...process.pids()],
				}
			: undefined,
		hasWidgetInputs: job.widgetInputs !== undefined,
	};
}

function toJobWires(jobs: readonly AsyncJob[]): AsyncJobWire[] {
	return jobs.map(toJobWire);
}

/** Main-side registration options for a worker job. */
function mainRegisterOptions(options: WireRegisterOptions | undefined, feed: JobFeedMirror | undefined) {
	const result: AsyncJobRegisterOptions = {
		parentJob: options?.parentJob,
		origin: options?.origin,
		holdsRun: options?.holdsRun,
		deadlineAt: options?.deadlineAt,
		quietEligible: options?.quietEligible,
		startTime: options?.startTime,
		admitted: options?.admitted,
		outputs: options?.outputs,
		onRetire: options?.onRetire,
		id: options?.id,
		slug: options?.slug,
		ownerId: options?.ownerId,
		agentId: options?.agentId,
		onProgress: options?.onProgress,
		queued: options?.queued,
		foreground: options?.foreground,
		deliveryGroup: options?.deliveryGroup,
		intent: options?.intent,
		toolCallId: options?.toolCallId,
		process: feed?.process,
		widgetInputs: feed?.widgetInputs,
	};
	return result;
}

/** One job watch a worker opened on a main manager, keyed by the row generation it saw. */
interface OutstandingJobWatch {
	manager: AsyncJobManager;
	jobId: string;
	generation: number | undefined;
	holdEviction: boolean;
	stop?: () => void;
}

/**
 * Outstanding `watchJobs` calls of one worker. A normal unwatch disarms its cleanup; a worker
 * exit runs what remains so an interrupted wait cannot pin a settled row forever. Eviction
 * already drops the manager's own watch counts, so the exit path acts only while the row is
 * still the watched generation: otherwise the id may have been reused by someone else's job.
 */
class PeerJobWatches {
	readonly #threadId: WorkerPeer["threadId"];
	readonly #subscriptions: PeerCleanups;
	readonly #watches = new Map<AsyncJobManager, Map<string, OutstandingJobWatch[]>>();

	constructor(threadId: WorkerPeer["threadId"], subscriptions: PeerCleanups) {
		this.#threadId = threadId;
		this.#subscriptions = subscriptions;
	}

	add(manager: AsyncJobManager, jobIds: string[], options?: AsyncJobWatchOptions): void {
		const holdEviction = options?.holdEviction ?? true;
		for (const jobId of distinctJobIds(jobIds)) {
			const generation = this.#pruneReplaced(manager, jobId);
			const watch: OutstandingJobWatch = {
				manager,
				jobId,
				generation,
				holdEviction,
			};
			watch.stop = this.#subscriptions.track(this.#threadId, () => this.#releaseOnExit(watch));
			this.#records(manager, jobId).push(watch);
		}
	}

	release(manager: AsyncJobManager, jobIds: string[], options?: AsyncJobWatchOptions): void {
		const holdEviction = options?.holdEviction ?? true;
		for (const jobId of distinctJobIds(jobIds)) {
			const generation = this.#pruneReplaced(manager, jobId);
			const records = this.#watches.get(manager)?.get(jobId);
			if (!records?.length) continue;
			const current = records.findIndex(
				watch => watch.generation === generation && watch.holdEviction === holdEviction,
			);
			if (current < 0) continue;
			const watch = records[current]!;
			this.#forget(watch);
			watch.stop?.();
		}
	}

	/** Forget watches eviction already erased: their row went or the id now belongs to another generation. */
	#pruneReplaced(manager: AsyncJobManager, jobId: string): number | undefined {
		const generation = manager.getJob(jobId)?.generation;
		const records = this.#watches.get(manager)?.get(jobId);
		if (records) {
			for (let index = records.length - 1; index >= 0; index--) {
				const watch = records[index]!;
				if (watch.generation === undefined || watch.generation === generation) continue;
				this.#forget(watch);
				watch.stop?.();
			}
		}
		return generation;
	}

	#records(manager: AsyncJobManager, jobId: string): OutstandingJobWatch[] {
		let byJob = this.#watches.get(manager);
		if (!byJob) {
			byJob = new Map();
			this.#watches.set(manager, byJob);
		}
		let records = byJob.get(jobId);
		if (!records) {
			records = [];
			byJob.set(jobId, records);
		}
		return records;
	}

	#releaseOnExit(watch: OutstandingJobWatch): void {
		if (!this.#forget(watch)) return;
		if (watch.manager.getJob(watch.jobId)?.generation !== watch.generation) return;
		watch.manager.unwatchJobs([watch.jobId], { holdEviction: watch.holdEviction });
	}

	#forget(watch: OutstandingJobWatch): boolean {
		const byJob = this.#watches.get(watch.manager);
		const records = byJob?.get(watch.jobId);
		const index = records?.indexOf(watch) ?? -1;
		if (!byJob || !records || index < 0) return false;
		records.splice(index, 1);
		if (records.length === 0) byJob.delete(watch.jobId);
		if (byJob.size === 0) this.#watches.delete(watch.manager);
		return true;
	}
}

/** Everything workers registered on main managers (sinks, listeners, subscriptions). */
let cleanups: PeerCleanups | undefined;

function serveManager(
	peer: WorkerPeer,
	subscriptions: PeerCleanups,
): RpcServe<AsyncJobManager, AsyncJobManagerProtocol> {
	const { threadId } = peer;
	const watches = new PeerJobWatches(threadId, subscriptions);
	return {
		hasWidgets: manager => manager.widgets !== undefined,
		atCapacity: manager => manager.atCapacity,
		freezeProjectJobs: (manager, ownerId) => manager.freezeProjectJobs(ownerId),
		thawProjectJobs: (manager, ownerId) => manager.thawProjectJobs(ownerId),
		availableSlots: manager => manager.availableSlots,
		latestGeneration: manager => manager.latestGeneration,
		retireShellJob: (manager, id, generation) => manager.retireShellJob(id, generation),
		closeOwnerJobs: (manager, ownerId, lifecycle, reason) =>
			manager.closeOwnerJobs(ownerId, lifecycle, fromWireReason(reason)),
		notifyJob: (manager, batch) => manager.notifyJob(batch),
		listOutputs: (manager, id, generation) => {
			const job = manager.getJob(id);
			if (job?.generation === generation) return job.outputs?.list();
		},
		readOutputLines: (manager, id, stream, request, generation) => {
			const job = manager.getJob(id);
			if (job?.generation === generation) return job.outputs?.readLines(stream, request);
		},
		setEndTime: (manager, id, generation, time) => {
			const job = manager.getJob(id);
			if (job?.generation === generation) job.endTime = time;
		},
		setResultTail: (manager, id, generation, tail) => {
			const job = manager.getJob(id);
			if (job?.generation === generation) job.resultTail = tail;
		},
		ownerWake: (manager, registry, agentId) => computeOwnerWake(manager, registry, agentId),
		onJobSettled: (manager, listener) =>
			subscriptions.track(
				threadId,
				manager.onJobSettled(() => ignoreSettle(listener())),
			),
		onDeliverySettled: (manager, listener) =>
			subscriptions.track(
				threadId,
				manager.onDeliverySettled(() => ignoreSettle(listener())),
			),
		onJobsChanged: (manager, listener, ids) =>
			subscriptions.track(
				threadId,
				manager.onJobsChanged(() => ignoreSettle(listener()), ids),
			),
		register: (manager, type, label, run, options) => {
			const feed = options?.feed ? new JobFeedMirror(options.feed) : undefined;
			const opts = mainRegisterOptions(options, feed);
			const release = options?.outputs && peer.retain?.();
			const stop = release && subscriptions.track(threadId, release);
			if (stop) {
				opts.onRetire = async () => {
					try {
						await options?.onRetire?.();
					} finally {
						stop();
					}
				};
			}
			try {
				const id = manager.register(
					type,
					label,
					ctx => {
						const wire: WireRunContext = {
							jobId: ctx.jobId,
							signal: toWireSignal(ctx.signal),
							reportProgress: ctx.reportProgress,
							markRunning: ctx.markRunning,
							pushFeed: feed ? delta => feed.apply(delta, true) : undefined,
						};
						return run(wire);
					},
					opts,
				);
				return { id, generation: manager.getJob(id)!.generation };
			} catch (error) {
				stop?.();
				throw error;
			}
		},
		publishCompleted: (manager, type, label, result, options) =>
			manager.publishCompleted(type, label, result, options),
		publishFailed: (manager, type, label, errorText, options) =>
			manager.publishFailed(type, label, errorText, options),
		cancel: (manager, id, filter) => manager.cancel(id, filter),
		getJob: (manager, id) => {
			const job = manager.getJob(id);
			return job ? toJobWire(job) : undefined;
		},
		getRunningJobs: (manager, filter) => toJobWires(manager.getRunningJobs(filter)),
		getRecentJobs: (manager, limit, filter) => toJobWires(manager.getRecentJobs(limit, filter)),
		getAllJobs: (manager, filter) => toJobWires(manager.getAllJobs(filter)),
		backgroundJob: (manager, jobId, options) => manager.backgroundJob(jobId, options),
		releaseForegroundJob: (manager, jobId) => manager.releaseForegroundJob(jobId),
		setForegroundWindowSpent: (manager, jobId, generation, spent) => {
			const job = manager.getJob(jobId);
			if (job?.generation === generation) job.foregroundWindowSpent = spent;
		},
		getDeliveryState: (manager, filter, holdingOnly) => manager.getDeliveryState(filter, holdingOnly),
		hasPendingDeliveries: (manager, filter) => manager.hasPendingDeliveries(filter),
		watchJobs: (manager, jobIds, options) => {
			const watched = manager.watchJobs(jobIds, options);
			watches.add(manager, jobIds, options);
			return watched;
		},
		unwatchJobs: (manager, jobIds, options) => {
			watches.release(manager, jobIds, options);
			return manager.unwatchJobs(jobIds, options);
		},
		acknowledgeDeliveries: (manager, jobIds) => manager.acknowledgeDeliveries(jobIds),
		consumeJobResults: (manager, jobIds) => manager.consumeJobResults(jobIds),
		isJobResultConsumed: (manager, jobId) => manager.isJobResultConsumed(jobId),
		cancelAll: (manager, filter, reason) => manager.cancelAll(filter, fromWireReason(reason)),
		transferJobs: (manager, fromOwnerId, ownerId) => manager.transferJobs(fromOwnerId, ownerId),
		evictCompletedJobs: (manager, filter) => manager.evictCompletedJobs(filter),
		getEvictedJob: (manager, id, filter) => manager.getEvictedJob(id, filter),
		getEvictedJobs: (manager, filter) => manager.getEvictedJobs(filter),
		waitForAll: manager => manager.waitForAll(),
		registerDeliverySink: (manager, ownerId, sink, notify) =>
			subscriptions.track(
				threadId,
				manager.registerDeliverySink(
					ownerId,
					(jobId, text, job) => sink(jobId, text, job ? toJobWire(job) : undefined),
					notify ? batch => ignoreSettle(notify(batch)) : undefined,
				),
			),
		waitForOwnerJobs: (manager, ownerId, options) => manager.waitForOwnerJobs(ownerId, options),
		cancelAndReapOwnerJobs: (manager, ownerId, deadlineAt) => manager.cancelAndReapOwnerJobs(ownerId, deadlineAt),
		drainDeliveries: (manager, options) => manager.drainDeliveries(options),
		isDeliverySuppressed: (manager, jobId) => manager.isDeliverySuppressed(jobId),
		isDeliveryPending: (manager, jobId) => manager.isDeliveryPending(jobId),
		isDeliverySuperseded: (manager, jobId) => manager.isDeliverySuperseded(jobId),
		whenSettled: async (manager, jobId, generation) => {
			const job = manager.getJob(jobId);
			if (job?.generation === generation) await job.promise;
		},
		signal: (manager, jobId, generation) => {
			const job = manager.getJob(jobId);
			return job?.generation === generation ? toWireSignal(job.abortController.signal) : undefined;
		},
		setRetainedArtifactsCleanup: (manager, jobId, cleanup) => {
			const job = manager.getJob(jobId);
			if (job) job.retainedArtifactsCleanup = cleanup;
		},
		widgetView: (manager, jobId) => {
			const job = manager.getJob(jobId);
			return job ? manager.widgets?.view(job) : undefined;
		},
		widgetCaption: (manager, jobId) => {
			const job = manager.getJob(jobId);
			return job ? manager.widgets?.caption(job) : undefined;
		},
		widgetRequestCaption: (manager, jobId) => {
			const job = manager.getJob(jobId);
			if (job) manager.widgets?.requestCaption(job);
		},
		widgetSubscribe: (manager, listener) => {
			const widgets = manager.widgets;
			if (!widgets) return () => {};
			return subscriptions.track(
				threadId,
				widgets.subscribe(() => ignoreSettle(listener())),
			);
		},
		widgetForget: (manager, jobId) => manager.widgets?.forget(jobId),
	};
}

function installMain(peer: WorkerPeer): void {
	peer.link.exportClass<AsyncJobManager, AsyncJobManagerProtocol>(
		ASYNC_JOB_MANAGER_KIND,
		(value): value is AsyncJobManager => value instanceof AsyncJobManager,
		serveManager(peer, (cleanups ??= new PeerCleanups(ASYNC_JOB_MANAGER_KIND))),
	);
}

/**
 * Root `AsyncJobManager`s for subagent workers: main serves them by reference, workers use
 * {@link RemoteAsyncJobManager}. See the module doc.
 */
export const asyncJobsThreadService: ThreadService = {
	name: ASYNC_JOB_MANAGER_KIND,
	installMain,
	onWorkerExit: peer => cleanups?.release(peer.threadId),
	installWorker(link) {
		link.importClass<RemoteAsyncJobManager, AsyncJobManagerProtocol>(
			ASYNC_JOB_MANAGER_KIND,
			remote => new RemoteAsyncJobManager(remote),
		);
	},
};
