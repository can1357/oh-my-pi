import { type MessagePort, parentPort } from "node:worker_threads";
import {
	ASYNC_JOB_MANAGER_SHUTDOWN_REASON,
	type AsyncJob,
	type AsyncJobManagerApi,
	type AsyncJobRunResult,
} from "../../src/async/job-manager";
import { LineJournal, runJobOutputs } from "../../src/async/job-output";
import { Settings } from "../../src/config/settings";
import { runEvalCancel, runEvalWait } from "../../src/eval/handle-bridge";
import type { JsStatusEvent } from "../../src/eval/js/shared/types";
import { TextTap } from "../../src/job-widgets/text-tap";
import type { ArtifactManagerApi } from "../../src/session/artifacts";
import { CostCapError, type CostGateApi } from "../../src/session/cost-gate";
import { yieldQueueStaleMessage } from "../../src/session/yield-queue";
import type { SubagentMainApi, SubagentWorkerApi, WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { asyncJobsThreadService } from "../../src/thread/services/async-jobs";
import { RemoteAsyncJob, RemoteAsyncJobManager } from "../../src/thread/services/async-jobs-remote";
import { runtimeThreadService } from "../../src/thread/services/runtime";
import { RemoteArtifactManager, RemoteCostGate, RemoteEventBus } from "../../src/thread/services/runtime-remote";
import { settingsThreadService } from "../../src/thread/services/settings";
import type { ToolSession } from "../../src/tools";
import { EventBus, emitSubagentFrame } from "../../src/utils/event-bus";

/** Worker-side probe the test calls through the function it registers at boot. */
export type RuntimeProbe = (op: string, ...args: unknown[]) => unknown;

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

interface Body {
	finish: PromiseWithResolvers<string | AsyncJobRunResult>;
	signal?: AbortSignal;
	report?: (text: string, assignment?: string) => Promise<void>;
	tap?: TextTap;
}

const bodies = new Map<string, Body>();
const deliveries: unknown[] = [];
const events: unknown[] = [];
const waitStarts = new Map<string, PromiseWithResolvers<void>>();
const heldJobs = new Map<string, AsyncJob>();
const parkedReceipts = new Map<string, PromiseWithResolvers<void>>();
const parkedSignals = new Map<string, PromiseWithResolvers<void>>();

function parkedKey(jobId: string, generation: number | undefined): string {
	return `${jobId}:${generation ?? "none"}`;
}

function parkedSignal(jobId: string, generation: number | undefined): PromiseWithResolvers<void> {
	const key = parkedKey(jobId, generation);
	let signal = parkedSignals.get(key);
	if (!signal) {
		signal = Promise.withResolvers<void>();
		parkedSignals.set(key, signal);
	}
	return signal;
}

function waitStart(id: string): PromiseWithResolvers<void> {
	let started = waitStarts.get(id);
	if (!started) {
		started = Promise.withResolvers<void>();
		waitStarts.set(id, started);
	}
	return started;
}

function manager(value: unknown): AsyncJobManagerApi {
	if (!(value instanceof RemoteAsyncJobManager)) throw new Error("expected a remote job manager");
	return value;
}

function body(id: unknown): Body {
	const found = typeof id === "string" ? bodies.get(id) : undefined;
	if (!found) throw new Error(`no job body ${String(id)}`);
	return found;
}

function bus(value: unknown): EventBus | undefined {
	if (value === undefined || value === null) return undefined;
	if (!(value instanceof EventBus)) throw new Error("expected an event bus");
	return value;
}

function registerBody(jobs: AsyncJobManagerApi, ownerId: string, withInputs: boolean): string {
	const entry: Body = { finish: Promise.withResolvers() };
	const tap = withInputs ? new TextTap("out", "fixture output") : undefined;
	entry.tap = tap;
	const id = jobs.register(
		"bash",
		"fixture job",
		async ({ signal, reportProgress, markRunning }) => {
			entry.signal = signal;
			entry.report = (text, assignment) =>
				reportProgress(text, assignment ? { progress: [{ assignment }] } : undefined);
			markRunning();
			const aborted = Promise.withResolvers<never>();
			signal.addEventListener("abort", () => aborted.reject(new Error("aborted")), { once: true });
			try {
				return await Promise.race([entry.finish.promise, aborted.promise]);
			} finally {
				tap?.close();
			}
		},
		{
			ownerId,
			...(tap
				? {
						process: { command: "fixture --run", cwd: "/fixture", pids: () => [4242] },
						widgetInputs: {
							sources: () => [tap],
							brief: () => ({ kind: "bash" as const, command: "fixture --run" }),
						},
					}
				: {}),
		},
	);
	bodies.set(id, entry);
	return id;
}

const probe: RuntimeProbe = async (op, ...args) => {
	switch (op) {
		case "noop":
			return true;
		case "register":
			return registerBody(manager(args[0]), String(args[1]), args[2] === true);
		case "registerOutput": {
			const jobs = manager(args[0]);
			const journal = new LineJournal();
			journal.push("from worker\n");
			journal.end();
			return jobs.register(
				"bash",
				"child",
				async ({ jobId }) => {
					const row = jobs.getJob(jobId)!;
					row.resultTail = { streamId: 0, uri: `proc://${jobId}/streams/0`, from: 1, lines: ["from worker"] };
					return "exit 0";
				},
				{
					ownerId: "Sub",
					origin: "shellChild",
					holdsRun: false,
					quietEligible: true,
					parentJob: { id: String(args[1]), generation: Number(args[2]) },
					outputs: runJobOutputs(journal, undefined),
				},
			);
		}
		case "firstLine": {
			const job = manager(args[0]).getJob(String(args[1]));
			return (await job?.outputs?.readLines(0, { from: 1, max: 1 }))?.lines;
		}
		case "progress":
			await body(args[0]).report?.(String(args[1]), typeof args[2] === "string" ? args[2] : undefined);
			return true;
		case "finish":
			body(args[0]).finish.resolve(String(args[1]));
			return true;
		case "append":
			body(args[0]).tap?.append(String(args[1]));
			return true;
		case "abortState": {
			const signal = body(args[0]).signal;
			return {
				aborted: signal?.aborted === true,
				shutdown: signal?.reason === ASYNC_JOB_MANAGER_SHUTDOWN_REASON,
			};
		}
		case "awaitJob": {
			const jobs = manager(args[0]);
			const job = jobs.getJob(String(args[1]));
			if (!job) return null;
			const aborted = job.abortController.signal.aborted;
			await job.promise;
			const settled = jobs.getJob(String(args[1]));
			return {
				isRow: job instanceof RemoteAsyncJob,
				abortedBefore: aborted,
				abortedAfter: job.abortController.signal.aborted,
				status: settled?.status,
				resultText: settled?.resultText,
			};
		}
		case "awaitWaitStart": {
			await waitStart(String(args[0])).promise;
			return true;
		}
		case "holdJob": {
			const jobs = manager(args[0]);
			const id = String(args[1]);
			const job = jobs.getJob(id);
			if (!job) return null;
			heldJobs.set(id, job);
			return job.generation;
		}
		case "awaitHeldJob": {
			const id = String(args[0]);
			const job = heldJobs.get(id);
			if (!job) return null;
			heldJobs.delete(id);
			await job.promise;
			return { status: job.status, resultText: job.resultText };
		}
		case "evalCancel": {
			const jobs = manager(args[0]);
			const session: ToolSession = {
				cwd: process.cwd(),
				hasUI: false,
				settings: Settings.isolated(),
				getSessionFile: () => null,
				getSessionSpawns: () => null,
				getAgentId: () => String(args[1]),
				asyncJobManager: jobs,
			};
			const generation = typeof args[3] === "number" ? args[3] : undefined;
			const prevDesc = Object.getOwnPropertyDescriptor(jobs, "cancel");
			const originalCancel = jobs.cancel.bind(jobs);
			const cancelArgs: Array<{ id: string; ownerId: string | undefined; generation: number | undefined }> = [];
			jobs.cancel = (id, filter, expectedGeneration) => {
				cancelArgs.push({ id, ownerId: filter?.ownerId, generation: expectedGeneration });
				return originalCancel(id, filter, expectedGeneration);
			};
			try {
				const result = runEvalCancel(
					{
						item: {
							kind: "agent",
							id: String(args[2]),
							...(generation !== undefined ? { generation } : {}),
						},
					},
					{ session },
				);
				return { ...result, cancelArgs };
			} finally {
				if (prevDesc) Object.defineProperty(jobs, "cancel", prevDesc);
				else Reflect.deleteProperty(jobs, "cancel");
			}
		}
		case "evalWaitTimeout": {
			const jobs = manager(args[0]);
			const session: ToolSession = {
				cwd: process.cwd(),
				hasUI: false,
				settings: Settings.isolated(),
				getSessionFile: () => null,
				getSessionSpawns: () => null,
				getAgentId: () => String(args[1]),
				asyncJobManager: jobs,
			};
			return runEvalWait({ items: [{ kind: "agent", id: String(args[2]) }], timeoutMs: 0 }, { session });
		}
		case "cancelWithGen": {
			const jobs = manager(args[0]);
			const generation = typeof args[3] === "number" ? args[3] : undefined;
			return jobs.cancel(String(args[1]), { ownerId: String(args[2]) }, generation);
		}
		case "evalWaitTimeoutCancelRace": {
			const jobs = manager(args[0]);
			const session: ToolSession = {
				cwd: process.cwd(),
				hasUI: false,
				settings: Settings.isolated(),
				getSessionFile: () => null,
				getSessionSpawns: () => null,
				getAgentId: () => String(args[1]),
				asyncJobManager: jobs,
			};
			const id = String(args[2]);
			const prevDesc = Object.getOwnPropertyDescriptor(jobs, "consumeJobResult");
			const originalConsume = jobs.consumeJobResult.bind(jobs);
			let consumeCalls = 0;
			jobs.consumeJobResult = (jobId, match) => {
				consumeCalls += 1;
				// Simulate settlement landing on main between snapshot and consume RPC.
				jobs.cancel(jobId);
				return originalConsume(jobId, match);
			};
			try {
				const result = await runEvalWait({ items: [{ kind: "agent", id }], timeoutMs: 0 }, { session });
				return { result, consumeCalls };
			} finally {
				if (prevDesc) Object.defineProperty(jobs, "consumeJobResult", prevDesc);
				else Reflect.deleteProperty(jobs, "consumeJobResult");
			}
		}
		case "evalWait":
		case "evalWaitProgress": {
			const jobs = manager(args[0]);
			const session: ToolSession = {
				cwd: process.cwd(),
				hasUI: false,
				settings: Settings.isolated(),
				getSessionFile: () => null,
				getSessionSpawns: () => null,
				getAgentId: () => String(args[1]),
				asyncJobManager: jobs,
			};
			const items = args.slice(2).map(id => ({ kind: "agent", id: String(id) }));
			const statusEvents: JsStatusEvent[] = [];
			const pending = runEvalWait(
				{ items, timeoutMs: 5_000 },
				{ session, emitStatus: op === "evalWaitProgress" ? event => statusEvents.push(event) : undefined },
			);
			for (const item of items) waitStart(item.id).resolve();
			const result = await pending;
			return op === "evalWaitProgress"
				? { result, progress: statusEvents.filter(event => event.op === "agent") }
				: result;
		}
		case "localInputs": {
			const job = manager(args[0]).getJob(String(args[1]));
			return { hasWidgetInputs: job?.widgetInputs !== undefined, pids: job?.process?.pids() ?? null };
		}
		case "cancelAllShutdown":
			manager(args[0]).cancelAll(undefined, ASYNC_JOB_MANAGER_SHUTDOWN_REASON);
			return true;
		case "sink":
			manager(args[0]).registerDeliverySink(String(args[1]), (jobId, text, job) => {
				deliveries.push({ jobId, text, status: job?.status, isRow: job instanceof RemoteAsyncJob });
			});
			return true;
		case "parkedSink": {
			const jobs = manager(args[0]);
			jobs.registerDeliverySink(String(args[1]), async (jobId, text, job) => {
				const generation = job?.generation;
				const key = parkedKey(jobId, generation);
				const receipt = Promise.withResolvers<void>();
				parkedReceipts.set(key, receipt);
				parkedSignal(jobId, generation).resolve();
				await receipt.promise;
				if (jobs.isDeliverySuppressed(jobId, generation)) {
					throw new Error(yieldQueueStaleMessage("async-result"));
				}
				deliveries.push({ jobId, text, status: job?.status, generation });
			});
			return true;
		}
		case "awaitParked": {
			await parkedSignal(String(args[0]), typeof args[1] === "number" ? args[1] : undefined).promise;
			return true;
		}
		case "releaseParked": {
			const key = parkedKey(String(args[0]), typeof args[1] === "number" ? args[1] : undefined);
			parkedReceipts.get(key)?.resolve();
			parkedReceipts.delete(key);
			return true;
		}
		case "deliveries":
			return deliveries.splice(0);
		case "cost": {
			const gate = costGate(args[0]);
			gate.record(Number(args[1]));
			let capError = false;
			try {
				gate.admit();
			} catch (error) {
				capError = error instanceof CostCapError;
			}
			return { spent: gate.spent, capped: gate.capped, capError };
		}
		case "emit":
			emitSubagentFrame(bus(args[0]), bus(args[1]), String(args[2]), args[3]);
			return { same: args[0] === args[1], remote: args[0] instanceof RemoteEventBus };
		case "hasListeners":
			return bus(args[0])?.hasListeners(String(args[1])) ?? false;
		case "listen":
			bus(args[0])?.on(String(args[1]), data => {
				events.push(data);
			});
			return true;
		case "events":
			return events.splice(0);
		case "allocate": {
			const artifacts = artifactManager(args[0]);
			const ids: string[] = [];
			const count = Number(args[1]);
			for (let i = 0; i < count; i++) {
				ids.push((await artifacts.allocatePath()).id);
				// Interleave with the other worker's allocations.
				if (i % 5 === 0) await Bun.sleep(0);
			}
			return ids;
		}
		case "save": {
			const artifacts = artifactManager(args[0]);
			const id = await artifacts.save(String(args[1]));
			return { id, dir: artifacts.dir, sessionDir: artifacts.sessionDir };
		}
		case "storage": {
			const target = args[0];
			if (!(target instanceof Settings)) throw new Error("expected settings");
			const storage = target.getStorage();
			if (!storage) return { isNull: true };
			storage.setCache("fixture:key", "fixture-value", Math.floor(Date.now() / 1000) + 3_600);
			storage.recordModelUsage("fixture/model");
			return { isNull: false, cache: storage.getCache("fixture:key"), usage: storage.getModelUsageOrder()[0] };
		}
		default:
			throw new Error(`unknown probe ${op}`);
	}
};

function costGate(value: unknown): CostGateApi {
	if (!(value instanceof RemoteCostGate)) throw new Error("expected a remote cost gate");
	return value;
}

function artifactManager(value: unknown): ArtifactManagerApi {
	if (!(value instanceof RemoteArtifactManager)) throw new Error("expected a remote artifact manager");
	return value;
}

function isRegister(value: unknown): value is (probe: RuntimeProbe) => Promise<void> {
	return typeof value === "function";
}

port.once("message", (init: { sync: MessagePort; counter: SharedArrayBuffer }) => {
	const link: WorkerThreadLink = new RpcLink<SubagentWorkerApi, SubagentMainApi>(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{ name: "runtime-fixture", sync: { port: init.sync, counter: new Int32Array(init.counter) } },
	);
	settingsThreadService.installWorker?.(link);
	runtimeThreadService.installWorker?.(link);
	asyncJobsThreadService.installWorker?.(link);
	link.handle("boot", async globals => {
		await settingsThreadService.boot?.(globals.settings, link);
		const register = globals.probe;
		if (!isRegister(register)) throw new Error("boot expects a probe registrar");
		await register(probe);
	});
	link.handle("ping", nonce => nonce);
	port.postMessage({ ready: true });
});
