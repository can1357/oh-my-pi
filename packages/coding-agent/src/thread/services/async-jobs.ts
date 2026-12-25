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

const MAX_SETTLED_WIRES = 256;
const SETTLED_WIRE_TTL_MS = 60_000;

interface SettledWireEntry {
	wire: AsyncJobWire;
	timer: NodeJS.Timeout;
}

const trackedJobs = new WeakSet<AsyncJob>();
const pendingJobs = new WeakMap<AsyncJobManager, Map<number, AsyncJob>>();
const settledWires = new WeakMap<AsyncJobManager, Map<number, SettledWireEntry>>();

function recordSettledWire(manager: AsyncJobManager, wire: AsyncJobWire): void {
	let entries = settledWires.get(manager);
	if (!entries) {
		entries = new Map();
		settledWires.set(manager, entries);
	}
	const existing = entries.get(wire.generation);
	if (existing) clearTimeout(existing.timer);
	entries.delete(wire.generation);
	while (entries.size >= MAX_SETTLED_WIRES) {
		const oldest = entries.keys().next().value;
		if (oldest === undefined) break;
		const oldEntry = entries.get(oldest);
		if (oldEntry) clearTimeout(oldEntry.timer);
		entries.delete(oldest);
	}
	const timer = setTimeout(() => {
		const current = settledWires.get(manager);
		if (current?.get(wire.generation)?.timer === timer) current.delete(wire.generation);
	}, SETTLED_WIRE_TTL_MS);
	timer.unref?.();
	entries.set(wire.generation, { wire, timer });
}

function trackRunningJob(manager: AsyncJobManager, job: AsyncJob): void {
	if (
		trackedJobs.has(job) ||
		(job.status !== "running" && !(job.status === "cancelled" && job.endTime === undefined))
	) {
		return;
	}
	trackedJobs.add(job);
	let pending = pendingJobs.get(manager);
	if (!pending) {
		pending = new Map();
		pendingJobs.set(manager, pending);
	}
	pending.set(job.generation, job);
	void job.promise.finally(() => {
		pendingJobs.get(manager)?.delete(job.generation);
		recordSettledWire(manager, toJobWire(job));
	});
}

function toTrackedJobWire(manager: AsyncJobManager, job: AsyncJob): AsyncJobWire {
	trackRunningJob(manager, job);
	return toJobWire(job);
}

/** Everything workers registered on main managers (sinks, listeners, subscriptions). */
let cleanups: PeerCleanups | undefined;

function serveManager(
	peer: WorkerPeer,
	subscriptions: PeerCleanups,
): RpcServe<AsyncJobManager, AsyncJobManagerProtocol> {
	const { threadId } = peer;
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
				const job = manager.getJob(id)!;
				trackRunningJob(manager, job);
				return { id, generation: job.generation };
			} catch (error) {
				stop?.();
				throw error;
			}
		},
		publishCompleted: (manager, type, label, result, options) =>
			manager.publishCompleted(type, label, result, options),
		publishFailed: (manager, type, label, errorText, options) =>
			manager.publishFailed(type, label, errorText, options),
		cancel: (manager, id, filter, generation) => manager.cancel(id, filter, generation),
		getJob: (manager, id) => {
			const job = manager.getJob(id);
			return job ? toTrackedJobWire(manager, job) : undefined;
		},
		getRunningJobs: (manager, filter) => manager.getRunningJobs(filter).map(job => toTrackedJobWire(manager, job)),
		getRecentJobs: (manager, limit, filter) => toJobWires(manager.getRecentJobs(limit, filter)),
		getAllJobs: (manager, filter) => manager.getAllJobs(filter).map(job => toTrackedJobWire(manager, job)),
		backgroundJob: (manager, jobId, options) => manager.backgroundJob(jobId, options),
		releaseForegroundJob: (manager, jobId) => manager.releaseForegroundJob(jobId),
		setForegroundWindowSpent: (manager, jobId, generation, spent) => {
			const job = manager.getJob(jobId);
			if (job?.generation === generation) job.foregroundWindowSpent = spent;
		},
		getDeliveryState: (manager, filter, holdingOnly) => manager.getDeliveryState(filter, holdingOnly),
		hasPendingDeliveries: (manager, filter) => manager.hasPendingDeliveries(filter),
		watchJobs: (manager, jobIds) => manager.watchJobs(jobIds),
		unwatchJobs: (manager, jobIds) => manager.unwatchJobs(jobIds),
		acknowledgeDeliveries: (manager, jobIds) => manager.acknowledgeDeliveries(jobIds),
		consumeJobResults: (manager, jobIds) => manager.consumeJobResults(jobIds),
		consumeJobResult: (manager, id, match) => manager.consumeJobResult(id, match),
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
		isDeliverySuppressed: (manager, jobId, generation) => manager.isDeliverySuppressed(jobId, generation),
		isDeliveryPending: (manager, jobId) => manager.isDeliveryPending(jobId),
		isDeliverySuperseded: (manager, jobId) => manager.isDeliverySuperseded(jobId),
		whenSettled: async (manager, jobId, generation) => {
			const job = manager.getJob(jobId);
			if (job?.generation === generation) {
				await job.promise;
				return toJobWire(job);
			}
			const pending = pendingJobs.get(manager)?.get(generation);
			if (pending?.id === jobId) {
				await pending.promise;
				return toJobWire(pending);
			}
			const settled = settledWires.get(manager)?.get(generation)?.wire;
			return settled?.id === jobId ? settled : undefined;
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
