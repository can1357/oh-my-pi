/**
 * Subagent worker entry for the isolated-launch tests: the real link wiring of
 * `subagent-worker-entry` with only the identity and agents services, so this
 * worker's agent registry and lifecycle are main's, plus a probe service that
 * hands the test an isolated launch through the isolation runner on this
 * thread, as the task call of a parent homed here makes it.
 */
import { MessagePort, parentPort } from "node:worker_threads";
import { nativeWorkspace, runIsolatedSubprocess } from "../../src/task/isolation-runner";
import type { SingleResult } from "../../src/task/task-details";
import { taskIsolationBaseDir } from "../../src/task/worktree";
import { isThreadId, setCurrentThreadId } from "../../src/thread/identity";
import type { SubagentWorkerInit, SubagentWorkerReady, WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { identityThreadService } from "../../src/thread/services/identity";

/** One isolated launch on this worker. */
export interface IsolatedLaunchArgs {
	agentId: string;
	repoRoot: string;
	artifactsDir: string;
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
	 * Launch `agentId` isolated in `repoRoot` through the isolation runner. The launch stops once its workspace is
	 * open: whether it may open one is settled by then, and a session here would need model stubs of its own.
	 */
	launchIsolated(args: IsolatedLaunchArgs): Promise<IsolatedLaunchOutcome>;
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

const probe: IsolationLaunchProbe = {
	slotOf: async (repoRoot, agentId) => taskIsolationBaseDir(repoRoot, agentId),
	launchIsolated: async ({ agentId, repoRoot, artifactsDir }) => {
		const stop = new AbortController();
		const openWorkspace = nativeWorkspace(undefined);
		let openedWorkspace = false;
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
				enableLsp: false,
				enableMCP: false,
				enableIrc: false,
				keepAlive: false,
				signal: stop.signal,
			},
			context: { repoRoot },
			openWorkspace: async (root, id) => {
				openedWorkspace = true;
				const workspace = await openWorkspace(root, id);
				stop.abort("The worker launch's workspace is open.");
				return workspace;
			},
			agentId,
			mergeMode: "patch",
			artifactsDir,
			buildFailureResult: error => failure(agentId, error),
		});
		return { exitCode: result.exitCode, error: result.error, openedWorkspace };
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
