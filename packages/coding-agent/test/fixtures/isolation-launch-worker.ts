/**
 * Subagent worker entry for the isolated-launch tests: the real link wiring of
 * `subagent-worker-entry` with only the identity and agents services, so this
 * worker's agent registry and lifecycle are main's, plus a probe service that
 * hands the test an isolated launch through the isolation runner on this
 * thread, as the task call of a parent homed here makes it.
 */
import { MessagePort, parentPort } from "node:worker_threads";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { nativeWorkspace, runIsolatedSubprocess } from "../../src/task/isolation-runner";
import type { SingleResult } from "../../src/task/task-details";
import { taskIsolationBaseDir } from "../../src/task/worktree";
import { isThreadId, setCurrentThreadId } from "../../src/thread/identity";
import type { SubagentWorkerInit, SubagentWorkerReady, WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { identityThreadService } from "../../src/thread/services/identity";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

/** One isolated launch on this worker. */
export interface IsolatedLaunchArgs {
	agentId: string;
	repoRoot: string;
	artifactsDir: string;
	/**
	 * How the launch goes on once the runner lets it open its workspace. Unset: it opens the workspace and stops
	 * there. `hold`: it waits at that point, before opening anything, until the worker ends (see
	 * {@link IsolationLaunchProbe.whenHeld}). `complete`: it opens the workspace and runs to its end on `model` from
	 * the `models.yml` at `modelsPath`.
	 */
	proceed?: { hold: true } | { complete: { modelsPath: string; model: string } };
}

/** How an isolated launch on this worker ended. */
export interface IsolatedLaunchOutcome {
	exitCode: number;
	error: string | undefined;
	/** Whether the launch went on to open its workspace. */
	openedWorkspace: boolean;
}

/** Operations the test drives on the worker. */
export interface IsolationLaunchProbe {
	/** The workspace slot of `agentId` in `repoRoot`, as this worker computes it. */
	slotOf(repoRoot: string, agentId: string): Promise<string>;
	/**
	 * Launch `agentId` isolated in `repoRoot` through the isolation runner. Unless `proceed` says otherwise, the launch
	 * stops once its workspace is open: whether it may open one is settled by then, and a session here would need a
	 * model of its own.
	 */
	launchIsolated(args: IsolatedLaunchArgs): Promise<IsolatedLaunchOutcome>;
	/** Resolves once a launch with `proceed: { hold: true }` waits where it would open its workspace. */
	whenHeld(): Promise<void>;
}

/** Test-only boot globals of the probe service. */
export interface IsolationLaunchProbeGlobals {
	ready(probe: IsolationLaunchProbe): void;
}

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

function failure(id: string, error: unknown): SingleResult {
	return {
		index: 0,
		id,
		agent: "task",
		agentSource: "bundled",
		task: "The worker launch's task",
		assignment: "The worker launch's assignment",
		exitCode: 1,
		output: "",
		stderr: "",
		truncated: false,
		durationMs: 0,
		tokens: 0,
		requests: 0,
		error: String(error),
	};
}

/** Reached by a held launch where it would open its workspace. */
const held = Promise.withResolvers<void>();

const probe: IsolationLaunchProbe = {
	slotOf: async (repoRoot, agentId) => taskIsolationBaseDir(repoRoot, agentId),
	whenHeld: () => held.promise,
	launchIsolated: async ({ agentId, repoRoot, artifactsDir, proceed }) => {
		const stop = new AbortController();
		const openWorkspace = nativeWorkspace(undefined);
		const complete = proceed && "complete" in proceed ? proceed.complete : undefined;
		const authStorage = complete ? createInMemoryAuthStorage() : undefined;
		let openedWorkspace = false;
		try {
			let modelRegistry: ModelRegistry | undefined;
			if (complete && authStorage) {
				modelRegistry = new ModelRegistry(authStorage, complete.modelsPath);
				await modelRegistry.refresh();
			}
			const result = await runIsolatedSubprocess({
				baseOptions: {
					cwd: repoRoot,
					artifactsDir,
					agent: {
						name: "task",
						description: "Task agent",
						systemPrompt: "test",
						tools: ["read"],
						source: "bundled",
					},
					task: "The worker launch's task",
					assignment: "The worker launch's assignment",
					index: 0,
					id: agentId,
					...(complete
						? {
								modelOverride: complete.model,
								authStorage,
								modelRegistry,
								settings: Settings.isolated({
									"async.enabled": false,
									"compaction.enabled": false,
									"retry.enabled": false,
									"todo.enabled": false,
									"todo.reminders": false,
									"advisor.enabled": false,
									"task.completionProbe": false,
									modelRoles: { default: complete.model },
								}),
							}
						: { signal: stop.signal }),
					enableLsp: false,
					enableMCP: false,
					enableIrc: false,
					keepAlive: false,
				},
				context: { repoRoot },
				openWorkspace: async (root, id) => {
					if (proceed && "hold" in proceed) {
						held.resolve();
						await Promise.withResolvers<never>().promise;
					}
					openedWorkspace = true;
					const workspace = await openWorkspace(root, id);
					if (!complete) stop.abort("The worker launch's workspace is open.");
					return workspace;
				},
				agentId,
				mergeMode: "patch",
				artifactsDir,
				buildFailureResult: error => failure(agentId, error),
			});
			return { exitCode: result.exitCode, error: result.error, openedWorkspace };
		} finally {
			authStorage?.close();
		}
	},
};

function isProbeGlobals(value: unknown): value is IsolationLaunchProbeGlobals {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

const probeService: ThreadService = {
	name: "isolation-launch-probe",
	boot(globals) {
		if (!isProbeGlobals(globals)) throw new Error("probe globals missing");
		globals.ready(probe);
	},
};

const services: readonly ThreadService[] = [identityThreadService, agentsThreadService, probeService];

function isInit(value: unknown): value is SubagentWorkerInit {
	return (
		typeof value === "object" &&
		value !== null &&
		Reflect.get(value, "type") === "subagent-worker-init" &&
		isThreadId(Reflect.get(value, "threadId")) &&
		Reflect.get(value, "replyPort") instanceof MessagePort &&
		Reflect.get(value, "counter") instanceof SharedArrayBuffer
	);
}

function isFrame(value: unknown): value is RpcFrame {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "t") === "string";
}

let frameHandler: ((frame: RpcFrame) => void) | undefined;

port.on("message", (message: unknown) => {
	if (!frameHandler) {
		if (!isInit(message)) return;
		setCurrentThreadId(message.threadId);
		const link: WorkerThreadLink = new RpcLink(
			{
				send: frame => port.postMessage(frame),
				listen: handler => {
					frameHandler = handler;
					return () => {
						frameHandler = undefined;
					};
				},
			},
			{
				name: `${message.threadId}↔main`,
				sync: { port: message.replyPort, counter: new Int32Array(message.counter) },
			},
		);
		for (const service of services) service.installWorker?.(link);
		link.handle("boot", async globals => {
			for (const service of services) await service.boot?.(globals[service.name], link);
		});
		link.handle("ping", nonce => nonce);
		const ready: SubagentWorkerReady = { type: "subagent-worker-ready" };
		port.postMessage(ready);
		return;
	}
	if (isFrame(message)) frameHandler(message);
});
