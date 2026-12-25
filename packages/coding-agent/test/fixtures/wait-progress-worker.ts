import { type MessagePort, parentPort } from "node:worker_threads";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "../../src/config/settings";
import { parseInternalUrl } from "../../src/internal-urls/parse";
import { ProcProtocolHandler } from "../../src/internal-urls/proc-protocol";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { setCurrentThreadId } from "../../src/thread/identity";
import type { SubagentMainApi, SubagentWorkerApi, WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { agentsThreadService } from "../../src/thread/services/agents";
import { asyncJobsThreadService } from "../../src/thread/services/async-jobs";
import { RemoteAsyncJobManager } from "../../src/thread/services/async-jobs-remote";
import { identityThreadService } from "../../src/thread/services/identity";
import type { ToolSession } from "../../src/tools";
import type { CoordinationDetails } from "../../src/tools/details/wait";
import { WaitTool } from "../../src/tools/wait";

/** Worker-side probe the test calls through the function it registers at boot. */
export type WaitProbe = (op: string, ...args: unknown[]) => unknown;

/** Deadline of this worker's sync calls to main: far below the production 120 s, far above an idle main's answer. */
const SYNC_TIMEOUT_MS = 1_000;

/** Thread id of this worker; the test's main side names its peer the same (`spawnLinkedWorker` passes none). */
const THREAD_ID = "w1";

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

const firstUpdate = Promise.withResolvers<void>();

/** Text of a wait's result. */
function resultText(result: AgentToolResult<CoordinationDetails>): string {
	return result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
}

const probe: WaitProbe = async (op, ...args) => {
	switch (op) {
		case "wait": {
			const manager = args[0];
			if (!(manager instanceof RemoteAsyncJobManager)) throw new Error("expected a remote job manager");
			const session = {
				cwd: process.cwd(),
				settings: Settings.isolated({ "launch.enabled": false, "wait.idleTimeout": "none" }),
				asyncJobManager: manager,
				getAgentId: () => "Worker",
			} as unknown as ToolSession;
			return resultText(await new WaitTool(session).execute("wait", {}, undefined, () => firstUpdate.resolve()));
		}
		case "proc":
		case "replyWait": {
			// A reply wait of `Worker` on the agents it asked, reading the registry and bus on main.
			const session = {
				cwd: process.cwd(),
				settings: Settings.isolated({ "launch.enabled": false }),
				agentRegistry: AgentRegistry.global(),
				getAgentId: () => "Worker",
			} as unknown as ToolSession;
			if (op === "proc")
				return (await new ProcProtocolHandler().resolve(parseInternalUrl("proc://"), { session })).content;
			return resultText(await new WaitTool(session).execute("reply-wait", {}));
		}
		case "awaitFirstUpdate":
			await firstUpdate.promise;
			return true;
		default:
			throw new Error(`unknown probe ${op}`);
	}
};

function isRegister(value: unknown): value is (probe: WaitProbe) => Promise<void> {
	return typeof value === "function";
}

port.once("message", (init: { sync: MessagePort; counter: SharedArrayBuffer }) => {
	setCurrentThreadId(THREAD_ID);
	const link: WorkerThreadLink = new RpcLink<SubagentWorkerApi, SubagentMainApi>(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{
			name: "wait-fixture",
			sync: { port: init.sync, counter: new Int32Array(init.counter) },
			syncTimeoutMs: SYNC_TIMEOUT_MS,
		},
	);
	identityThreadService.installWorker?.(link);
	agentsThreadService.installWorker?.(link);
	asyncJobsThreadService.installWorker?.(link);
	link.handle("boot", async globals => {
		if (globals.agents !== undefined) await agentsThreadService.boot?.(globals.agents, link);
		const register = globals.probe;
		if (!isRegister(register)) throw new Error("boot expects a probe registrar");
		await register(probe);
	});
	link.handle("ping", nonce => nonce);
	port.postMessage({ ready: true });
});
