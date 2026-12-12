import { type MessagePort, parentPort } from "node:worker_threads";
import { BiomeClient } from "../../src/lsp/clients/biome-client";
import type { Diagnostic } from "../../src/lsp/types";
import { setCurrentThreadId } from "../../src/thread/identity";
import type { WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { biomeThreadService } from "../../src/thread/services/biome";

/** Worker-side operations the test drives; each crosses to main as an async function. */
export interface BiomeWorkerProbe {
	/** Lint `filePath` with a worker-side `BiomeClient` that runs `command` in `cwd`. */
	lint(command: string, cwd: string, filePath: string): Promise<Diagnostic[]>;
}

function isTestGlobals(value: unknown): value is { ready(probe: BiomeWorkerProbe): void } {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

const probe: BiomeWorkerProbe = {
	lint: (command, cwd, filePath) => new BiomeClient({ command }, cwd).lint(filePath),
};

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

port.once("message", (init: { sync: MessagePort; counter: SharedArrayBuffer }) => {
	setCurrentThreadId("w1");
	const link: WorkerThreadLink = new RpcLink(
		{
			send: frame => port.postMessage(frame),
			listen: handler => {
				const listener = (frame: RpcFrame): void => handler(frame);
				port.on("message", listener);
				return () => port.off("message", listener);
			},
		},
		{ name: "biome-fixture", sync: { port: init.sync, counter: new Int32Array(init.counter) } },
	);
	link.handle("ping", nonce => nonce);
	link.handle("boot", async globals => {
		await biomeThreadService.boot?.(globals[biomeThreadService.name], link);
		const test = globals.test;
		if (!isTestGlobals(test)) throw new Error("biome fixture: missing test globals");
		await test.ready(probe);
	});
	port.postMessage({ ready: true });
});
