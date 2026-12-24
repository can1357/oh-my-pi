/**
 * The time limit on loading an embedding model counts from the last progress:
 * a slow download that keeps receiving bytes outlives it, a stalled one and a
 * wedged load from disk do not. The clock is fake; nothing waits.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as daemonClientModule from "../../src/daemon/client";
import type { ChildExit, ManagedChild, ModuleContext, ModuleTunnel } from "../../src/daemon/module";
import { INFER_EMBED_INIT_TIMEOUT_MS, inferModule } from "../../src/daemon/modules/infer";
import { type DaemonClient, type DaemonTunnel, GLOBAL_SCOPE, type OpenResult } from "../../src/daemon/protocol";
import { MnemopiEmbedClient } from "../../src/mnemopi/embed-client";

const MODEL = "fast-multilingual-e5-large";
const encode = (message: Record<string, unknown>) => new TextEncoder().encode(`${JSON.stringify(message)}\n`);

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("daemon limit on an embedding model init", () => {
	function openUnit() {
		let fromChild: (chunk: Uint8Array) => void = () => {};
		let fromClient: (chunk: Uint8Array) => void = () => {};
		let closeTunnel = () => {};
		const kill = vi.fn();
		const child: ManagedChild = {
			pid: 1,
			write: () => true,
			drained: async () => {},
			closeInput: () => {},
			onStdout: sink => {
				fromChild = sink;
			},
			onStderr: () => {},
			exited: Promise.withResolvers<ChildExit>().promise,
			kill,
			pauseOutput: async () => {},
			resumeOutput: () => {},
			state: () => ({ pid: 1, startedAt: 0, stdin: 0, stdout: 0, stderr: 0 }),
		};
		const context: ModuleContext = {
			stateDir: "",
			spawn: () => child,
			adoptChild: () => undefined,
			changed: () => {},
			unit: () => undefined,
		};
		const client = { connectionId: "c", pid: 1, build: "test" };
		const unit = inferModule.open(context, {
			unitId: "unit",
			scope: GLOBAL_SCOPE,
			key: "embed:test",
			params: { worker: "embed", label: "embed", application: "x", args: [], cwd: "/", env: {} },
			client,
		});
		const tunnel: ModuleTunnel = {
			client,
			send: () => true,
			drained: async () => {},
			start: (onData, onClose) => {
				fromClient = onData;
				closeTunnel = onClose;
			},
			close: () => {},
		};
		if (unit instanceof Promise) throw new Error("the infer module opens synchronously");
		void unit.attach(tunnel, undefined);
		fromClient(encode({ type: "init", id: "a", model: MODEL }));
		// The first request of a unit reaches the child as id 1.
		const progress = () => fromChild(encode({ type: "progress", id: "1" }));
		return { kill, progress, closeTunnel: () => closeTunnel() };
	}

	it("keeps a slow download alive while bytes arrive and reaps it once they stop", () => {
		const { kill, progress } = openUnit();
		for (let i = 0; i < 4; i++) {
			vi.advanceTimersByTime(INFER_EMBED_INIT_TIMEOUT_MS * 0.8);
			progress();
		}
		expect(kill).not.toHaveBeenCalled();
		vi.advanceTimersByTime(INFER_EMBED_INIT_TIMEOUT_MS + 1);
		expect(kill).toHaveBeenCalledWith("SIGKILL");
	});

	it("does not reap a progressing download whose first client went away", () => {
		const { kill, progress, closeTunnel } = openUnit();
		closeTunnel();
		vi.advanceTimersByTime(INFER_EMBED_INIT_TIMEOUT_MS * 0.8);
		progress();
		vi.advanceTimersByTime(INFER_EMBED_INIT_TIMEOUT_MS * 0.8);
		expect(kill).not.toHaveBeenCalled();
	});

	it("reaps a load that never reports progress at the limit", () => {
		const { kill } = openUnit();
		vi.advanceTimersByTime(INFER_EMBED_INIT_TIMEOUT_MS + 1);
		expect(kill).toHaveBeenCalledTimes(1);
	});
});

describe("client limit on an embedding model download", () => {
	async function startDownload() {
		const sent = Promise.withResolvers<{ id: string }>();
		let reply: (chunk: Uint8Array) => void = () => {};
		const tunnel: Partial<DaemonTunnel> = {
			start: onData => {
				reply = onData;
			},
			send: data => {
				sent.resolve(JSON.parse(String(data)));
				return true;
			},
			unref: () => {},
			close: () => {},
		};
		const daemon: Partial<DaemonClient> = {
			open: async () => ({ unit: { id: "unit" }, lease: "lease" }) as OpenResult,
			attach: async () => tunnel as DaemonTunnel,
			release: async () => {},
			onReconnect: () => () => {},
		};
		spyOn(daemonClientModule, "daemonClient").mockResolvedValue(daemon as DaemonClient);
		const client = new MnemopiEmbedClient();
		const result = client.download(MODEL);
		const { id } = await sent.promise;
		return { result, send: (type: string) => reply(encode({ type, id })) };
	}

	it("finishes a download that takes several times the limit but keeps progressing", async () => {
		const { result, send } = await startDownload();
		for (let i = 0; i < 4; i++) {
			vi.advanceTimersByTime(INFER_EMBED_INIT_TIMEOUT_MS * 0.8);
			send("progress");
		}
		send("ready");
		expect(await result).toEqual({ ok: true });
	});

	it("fails a download that stops progressing", async () => {
		const { result, send } = await startDownload();
		vi.advanceTimersByTime(INFER_EMBED_INIT_TIMEOUT_MS * 0.8);
		send("progress");
		vi.advanceTimersByTime(INFER_EMBED_INIT_TIMEOUT_MS + 1);
		expect(await result).toMatchObject({ ok: false });
	});
});
