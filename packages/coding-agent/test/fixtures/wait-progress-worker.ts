import { type MessagePort, parentPort } from "node:worker_threads";
import { Settings } from "../../src/config/settings";
import type { SubagentMainApi, SubagentWorkerApi, WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { asyncJobsThreadService } from "../../src/thread/services/async-jobs";
import { RemoteAsyncJobManager } from "../../src/thread/services/async-jobs-remote";
import type { ToolSession } from "../../src/tools";
import { WaitTool } from "../../src/tools/wait";

/** Worker-side probe the test calls through the function it registers at boot. */
export type WaitProbe = (op: string, ...args: unknown[]) => unknown;

/** Deadline of this worker's sync calls to main: far below the production 120 s, far above an idle main's answer. */
const SYNC_TIMEOUT_MS = 1_000;

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

const firstUpdate = Promise.withResolvers<void>();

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
			const result = await new WaitTool(session).execute("wait", {}, undefined, () => firstUpdate.resolve());
			return result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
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
	asyncJobsThreadService.installWorker?.(link);
	link.handle("boot", async globals => {
		const register = globals.probe;
		if (!isRegister(register)) throw new Error("boot expects a probe registrar");
		await register(probe);
	});
	link.handle("ping", nonce => nonce);
	port.postMessage({ ready: true });
});
