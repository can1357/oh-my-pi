import "../../src/thread/worker-log-install";
import { type MessagePort, parentPort } from "node:worker_threads";
import { setCurrentThreadId } from "../../src/thread/identity";
import type { WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import { THREAD_SERVICES } from "../../src/thread/services/index";
import { type CloudBrowserSession, openCloudBrowserSession } from "../../src/tools/browser/cloud/index";
import { ToolAbortError, ToolError } from "../../src/tools/tool-errors";

/** Worker-side operations the test drives; each crosses to main as an async function. */
export interface CloudSessionProbe {
	/** Opens a Steel session as a worker-hosted subagent does; answers its id and live view, or how the open failed. */
	open(baseUrl: string): Promise<{ id: string; liveView?: string } | { toolError: boolean; message: string }>;
	/** Releases the session opened last. */
	release(): Promise<void>;
	/** Opens a session with the Steel profile `work` and gives up at `abandon()`; answers whether the open aborted. */
	openThenAbandon(baseUrl: string): Promise<boolean>;
	abandon(): Promise<void>;
}

function isTestGlobals(value: unknown): value is { ready(probe: CloudSessionProbe): void } {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

let session: CloudBrowserSession | undefined;
const caller = new AbortController();
const probe: CloudSessionProbe = {
	async open(baseUrl) {
		try {
			session = await openCloudBrowserSession("steel", undefined, {
				credential: { provider: "steel", apiKey: "sk-worker", baseUrl, scope: "test" },
			});
			return { id: session.id, liveView: await session.liveView(undefined) };
		} catch (error) {
			return { toolError: error instanceof ToolError, message: String(error) };
		}
	},
	async release() {
		await session?.release();
	},
	async openThenAbandon(baseUrl) {
		const failure = await openCloudBrowserSession("steel", "work", {
			credential: { provider: "steel", apiKey: "sk-worker", baseUrl, scope: "test" },
			signal: caller.signal,
		}).catch((error: unknown) => error);
		return failure instanceof ToolAbortError;
	},
	async abandon() {
		caller.abort();
	},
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
		{ name: "cloud-session-fixture", sync: { port: init.sync, counter: new Int32Array(init.counter) } },
	);
	for (const service of THREAD_SERVICES) service.installWorker?.(link);
	link.handle("ping", nonce => nonce);
	link.handle("boot", async globals => {
		for (const service of THREAD_SERVICES) await service.boot?.(globals[service.name], link);
		const test = globals.test;
		if (!isTestGlobals(test)) throw new Error("cloud session fixture: missing test globals");
		await test.ready(probe);
	});
	port.postMessage({ ready: true });
});
