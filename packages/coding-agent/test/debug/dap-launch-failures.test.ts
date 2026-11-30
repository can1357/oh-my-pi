import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as dapModule from "@oh-my-pi/pi-coding-agent/dap";
import { connectSocket, DapClient, waitForTcpServerListening } from "@oh-my-pi/pi-coding-agent/dap/client";
import { DapSessionManager } from "@oh-my-pi/pi-coding-agent/dap/session";
import type { DapResolvedAdapter } from "@oh-my-pi/pi-coding-agent/dap/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { DebugTool } from "@oh-my-pi/pi-coding-agent/tools/debug";
import { cfgDebugEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { withTimeout } from "@oh-my-pi/pi-utils";
import {
	cleanupTempDirs,
	FakeDapClient,
	type FakeDapOptions,
	fakeDapProc,
	stubDapClients,
	TEST_DAP_ADAPTER as TEST_ADAPTER,
	tempDir,
} from "../helpers/tcodingagen38";

afterEach(async () => {
	vi.restoreAllMocks();
	await cleanupTempDirs();
});

/** Collects unhandled rejections while `run` executes. */
async function unhandledDuring(run: () => Promise<void>): Promise<unknown[]> {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		await run();
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
	return unhandled;
}

/** Starts a session against a scripted adapter and returns the error message it fails with. */
async function startFailure(
	options: FakeDapOptions,
	request: "launch" | "attach",
	adapter: DapResolvedAdapter = TEST_ADAPTER,
): Promise<string> {
	stubDapClients(new FakeDapClient(options));
	const manager = new DapSessionManager();
	const started =
		request === "launch"
			? manager.launch({ adapter, program: "/bin/echo", cwd: process.cwd() })
			: manager.attach({ adapter, cwd: process.cwd(), pid: 123 });
	const error = await started.then(
		() => undefined,
		(reason: unknown) => reason,
	);
	if (!(error instanceof Error)) throw new Error(`expected ${request} to fail`);
	return error.message;
}

/** A Bun script adapter at a temp path. */
async function scriptAdapter(name: string, source: string, connectMode: DapResolvedAdapter["connectMode"]) {
	const cwd = await tempDir("omp-debug-adapter-");
	const adapterPath = path.join(cwd, `${name}.mjs`);
	await fs.writeFile(adapterPath, source);
	const adapter: DapResolvedAdapter = {
		...TEST_ADAPTER,
		name,
		command: process.execPath,
		args: [adapterPath],
		resolvedCommand: process.execPath,
		connectMode,
	};
	return { cwd, adapter };
}

it("rejects pending DAP work and terminates an adapter with invalid framing", async () => {
	const client = await DapClient.spawn({
		adapter: {
			...TEST_ADAPTER,
			command: process.execPath,
			resolvedCommand: process.execPath,
			args: ["run", path.join(import.meta.dir, "../fixtures/malformed-jsonrpc-peer.ts")],
		},
		cwd: process.cwd(),
	});
	try {
		const results = await withTimeout(
			Promise.allSettled([
				client.sendRequest("initialize", {}, undefined, 60_000),
				client.waitForEvent("stopped", undefined, undefined, 60_000),
			]),
			5_000,
			"Invalid framing did not reject pending DAP work",
		);
		for (const result of results) {
			expect(result.status === "rejected" && String(result.reason)).toMatch(/Content-Length.*limit/);
		}
		await expect(client.sendRequest("threads", {})).rejects.toThrow(/not running/);
		await withTimeout(
			client.proc.exited.catch(() => {}),
			5_000,
			"Malformed adapter remained alive",
		);
	} finally {
		await client.dispose();
	}
}, 10_000);

describe("DAP launch failure handling", () => {
	it("preserves adapter launchDefaults args when launch omits args", async () => {
		const adapter: DapResolvedAdapter = {
			...TEST_ADAPTER,
			launchDefaults: { request: "launch", args: ["--configured"], stopOnEntry: true },
		};
		const fake = new FakeDapClient({ stopOnLaunch: true });
		stubDapClients(fake);

		await new DapSessionManager().launch({ adapter, program: "/bin/echo", cwd: process.cwd() }, undefined, 10);

		const launch = fake.requests.find(request => request.command === "launch");
		expect(launch?.args).toMatchObject({ args: ["--configured"], program: "/bin/echo" });
	});

	it("completes configuration without sending attach for preattached adapters", async () => {
		const adapter: DapResolvedAdapter = {
			...TEST_ADAPTER,
			attachDefaults: { request: "attach", skipAttachRequest: true },
		};
		const manager = new DapSessionManager();
		const fake = new FakeDapClient({ supportsConfigurationDone: false, deferInitialized: true });
		stubDapClients(fake);

		const summary = await manager.attach({ adapter, cwd: process.cwd() });

		expect(fake.requests).toEqual([]);
		expect(summary.status).toBe("running");
		expect(summary.needsConfigurationDone).toBe(false);
		fake.emit("initialized", {});
		expect(manager.getActiveSession()?.status).toBe("running");
	});

	it("does not emit an unhandled rejection when launch fails before initial stop watchers settle", async () => {
		const unhandled = await unhandledDuring(async () => {
			expect(
				await startFailure(
					{ launchError: "launch: failed before stop outcome", rejectStopWaiters: true },
					"launch",
				),
			).toContain("launch: failed before stop outcome");
			await Bun.sleep(10);
		});
		expect(unhandled).toEqual([]);
	});

	it("surfaces the adapter name and ENOENT when spawn fails", async () => {
		spyOn(DapClient, "spawn").mockRejectedValue(new Error("ENOENT: no such file or directory, spawn 'lldb-dap'"));
		const launched = new DapSessionManager().launch({ adapter: TEST_ADAPTER, program: "/bin/echo", cwd: "/" });
		await expect(launched).rejects.toThrow(/ENOENT/);
		await expect(launched).rejects.toThrow(TEST_ADAPTER.name);
	});

	it("combines the start failure with a configurationDone failure, waiting for a delayed launch error", async () => {
		const configurationDoneError = "configurationDone: Expected process to be stopped.";
		const attach = await startFailure(
			{ attachError: "attach: target process exited", configurationDoneError },
			"attach",
		);
		expect(attach).toContain("attach: target process exited");
		expect(attach).toContain(configurationDoneError);

		// The launch failure arrives several ticks after configurationDone rejected.
		const launchError = "launch: 'C:\\repo\\program' is not a valid executable";
		const launch = await startFailure({ launchError, launchErrorDelayMs: 10, configurationDoneError }, "launch");
		expect(launch).toContain(launchError);
		expect(launch).toContain(configurationDoneError);
	});

	it("suggests 'pip install debugpy' only for the debugpy adapter", async () => {
		const debugpy: DapResolvedAdapter = { ...TEST_ADAPTER, name: "debugpy" };
		expect(
			await startFailure({ launchError: "ImportError: No module named 'debugpy'" }, "launch", debugpy),
		).toContain("pip install debugpy");
		expect(
			await startFailure({ attachError: 'ModuleNotFoundError: No module named "debugpy"' }, "attach", debugpy),
		).toContain("pip install debugpy");
		const other = await startFailure({ launchError: "incidental log line: No module named debugpy" }, "launch");
		expect(other).not.toContain("pip install debugpy");
		expect(other).toContain("incidental log line");
	});

	it.skipIf(process.platform !== "linux")("waits for delayed Unix socket adapters before connecting", async () => {
		const { cwd, adapter } = await scriptAdapter(
			"dlv",
			`
const socketPath = process.argv.find(arg => arg.startsWith("--listen=unix:")).slice("--listen=unix:".length);
let server;
process.on("SIGTERM", () => { server?.stop(); process.exit(0); });
await Bun.sleep(100);
server = Bun.listen({ unix: socketPath, socket: { open() {}, data() {}, close() {}, error() {} } });
await Bun.sleep(2_000);
server.stop();
`,
			"socket",
		);
		const client = await DapClient.spawn({ adapter, cwd });
		try {
			expect(client.isAlive()).toBe(true);
		} finally {
			await client.dispose();
		}
	});

	it("times out promptly without an unhandled rejection when the stdin flush is wedged (#4233)", async () => {
		const writeSink = { write: () => 0, flush: () => new Promise<number>(() => {}) };
		const client = new DapClient(TEST_ADAPTER, process.cwd(), fakeDapProc(), {
			readable: new ReadableStream<Uint8Array>(),
			writeSink,
		});
		const unhandled = await unhandledDuring(async () => {
			const start = Date.now();
			await expect(client.sendRequest("initialize", {}, undefined, 50)).rejects.toThrow(/timed out/i);
			// Must respect the caller's timeoutMs, not the internal 30 s write cap.
			expect(Date.now() - start).toBeLessThan(500);
			await Bun.sleep(50);
		});
		await client.dispose();
		expect(unhandled).toEqual([]);
	});

	it("rejects the request instead of emitting an unhandled rejection when a pending stdin write fails", async () => {
		// On Windows a pending FileSink write rejects with EPIPE once the adapter's pipe end is gone.
		const writeSink = {
			write: () => Promise.reject(new Error("EPIPE: broken pipe, write")),
			flush: () => undefined,
		};
		const client = new DapClient(TEST_ADAPTER, process.cwd(), fakeDapProc(false), {
			readable: new ReadableStream<Uint8Array>(),
			writeSink,
		});
		const unhandled = await unhandledDuring(async () => {
			const start = Date.now();
			await expect(client.sendRequest("evaluate", {}, undefined, 5_000)).rejects.toThrow();
			expect(Date.now() - start).toBeLessThan(1_000);
			const turn = Promise.withResolvers<void>();
			setImmediate(turn.resolve);
			await turn.promise;
		});
		await client.dispose();
		expect(unhandled).toEqual([]);
	});

	it("disposes the client when the stdin flush throws synchronously", async () => {
		const writeSink = {
			write: () => 0,
			flush: () => {
				throw new Error("EPIPE: broken pipe, write");
			},
		};
		const client = new DapClient(TEST_ADAPTER, process.cwd(), fakeDapProc(false), {
			readable: new ReadableStream<Uint8Array>(),
			writeSink,
		});
		try {
			await expect(client.sendRequest("evaluate", {}, undefined, 5_000)).rejects.toThrow();
			// The broken pipe is terminal: later requests fail fast instead of reusing the dead sink.
			await expect(client.sendRequest("evaluate", {}, undefined, 5_000)).rejects.toThrow(/not running/);
		} finally {
			await client.dispose();
		}
	});

	/** Spawns an adapter that records its pid and never becomes reachable; asserts it is killed. */
	async function expectWedgedAdapterKilled(error: RegExp): Promise<void> {
		const cwd = await tempDir("omp-debug-leak-");
		const pidFile = path.join(cwd, "adapter.pid");
		const { adapter } = await scriptAdapter(
			"wedged-adapter",
			`await Bun.write(${JSON.stringify(pidFile)}, String(process.pid));\nawait Bun.sleep(60_000);\n`,
			"socket",
		);
		await expect(DapClient.spawn({ adapter, cwd, socketReadyTimeoutMs: 300 })).rejects.toThrow(error);
		await Bun.sleep(500);
		const pid = Number(await Bun.file(pidFile).text());
		expect(Number.isFinite(pid)).toBe(true);
		expect(() => process.kill(pid, 0)).toThrow();
	}

	it.skipIf(process.platform !== "linux")(
		"kills the detached adapter process when the Unix socket never appears",
		async () => {
			await expectWedgedAdapterKilled(/Socket not ready/);
		},
	);

	it("kills the detached adapter process when it never dials back on the TCP client-addr path", async () => {
		const originalPlatform = process.platform;
		Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
		try {
			await expectWedgedAdapterKilled(/did not connect within/);
		} finally {
			Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
		}
	});
});

it("connectSocket rejects instead of hanging when the unix socket cannot be connected", async () => {
	const deadSocket = path.join(await tempDir("omp-dap-dead-"), "dead.sock");
	const start = Date.now();
	await expect(connectSocket({ unix: deadSocket }, 5_000)).rejects.toThrow();
	// Must settle on the connect error, not linger until the timeout bound.
	expect(Date.now() - start).toBeLessThan(2_000);
});

describe("DAP TCP transport resilience", () => {
	it("wakes a pending request and an event waiter when the transport closes cleanly without answering", async () => {
		// Binds the reserved port, accepts the first connection, then drops it after 30ms: the WSL2-mirrored ghost socket.
		const { cwd, adapter } = await scriptAdapter(
			"js-debug-adapter",
			`
const port = Number(process.argv[2]);
Bun.listen({ hostname: "127.0.0.1", port, socket: {
	open(s){ setTimeout(() => { try { s.end(); } catch {} }, 30); },
	data(){}, close(){}, error(){},
}});
console.log("Debug server listening at 127.0.0.1:" + port);
await Bun.sleep(60_000);
`,
			"tcp",
		);
		// oxlint-disable-next-line no-template-curly-in-string -- literal DAP `${port}` placeholder substituted by the adapter launcher
		adapter.args = [...adapter.args, "${port}", "127.0.0.1"];
		const client = await DapClient.spawn({ adapter, cwd, socketReadyTimeoutMs: 5_000 });
		try {
			const pending = [
				client.sendRequest("initialize", {}, undefined, 60_000),
				client.waitForEvent("stopped", undefined, undefined, 60_000),
			];
			for (const result of await Promise.allSettled(pending)) {
				expect(result.status === "rejected" && String(result.reason)).toMatch(/DAP connection closed/);
			}
		} finally {
			await client.dispose();
		}
	}, 20_000);

	describe("waitForTcpServerListening", () => {
		function fakeStdout() {
			let controller!: ReadableStreamDefaultController<Uint8Array>;
			const stdout = new ReadableStream<Uint8Array>({
				start(c) {
					controller = c;
				},
			});
			return {
				proc: { stdout, exitCode: null },
				push: (text: string) => controller.enqueue(new TextEncoder().encode(text)),
				end: () => controller.close(),
			};
		}

		it("holds the gate until stdout announces the port, even split across chunks", async () => {
			const { proc, push, end } = fakeStdout();
			let open = false;
			const gate = waitForTcpServerListening(proc, 43210, 60_000).then(() => {
				open = true;
			});
			push("Starting inspector...\n");
			push("Debug server listening at 127.0.0.1:43");
			await Bun.sleep(0);
			expect(open).toBe(false);
			push("210\n");
			await gate;
			end();
		});

		it("opens the gate when stdout ends without a banner so the connect loop surfaces the real failure", async () => {
			const { proc, push, end } = fakeStdout();
			const gate = waitForTcpServerListening(proc, 43210, 60_000);
			push("adapter crashed before binding\n");
			end();
			await gate;
		});
	});
});

describe("DebugTool launch validation", () => {
	const DLV: DapResolvedAdapter = {
		...TEST_ADAPTER,
		name: "dlv",
		command: "dlv",
		resolvedCommand: "dlv",
		launchDefaults: { request: "launch", mode: "debug", stopOnEntry: true },
		acceptsDirectoryProgram: true,
	};

	/** A debug tool in a temp cwd holding `files` (a trailing `/` makes a directory). */
	async function debugTool(
		files: Record<string, string> = {},
		settings = Settings.isolated({ "debug.enabled": true }),
	) {
		const cwd = await tempDir("omp-debug-tool-");
		for (const file in files) {
			if (file.endsWith("/")) await fs.mkdir(path.join(cwd, file), { recursive: true });
			else await Bun.write(path.join(cwd, file), files[file]);
		}
		const session: ToolSession = {
			cwd,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings,
		};
		return { cwd, session, tool: new DebugTool(session) };
	}

	function selectAdapter(selection: dapModule.LaunchAdapterSelection) {
		spyOn(dapModule, "selectLaunchAdapter").mockReturnValue(selection);
	}

	/** Stops `dapSessionManager.launch` and returns the options it was called with. */
	async function capturedLaunch(tool: DebugTool, params: { program: string; adapter?: string }) {
		const launch = spyOn(dapModule.dapSessionManager, "launch").mockRejectedValue(new Error("captured launch"));
		await expect(tool.execute("call", { action: "launch", ...params })).rejects.toThrow(/captured launch/);
		expect(launch).toHaveBeenCalledTimes(1);
		return launch.mock.calls[0]![0];
	}

	it("rejects directory programs on first execution after enabling debug", async () => {
		selectAdapter({ kind: "adapter", adapter: TEST_ADAPTER });
		const settings = Settings.isolated({ "debug.enabled": false });
		const { session } = await debugTool({ "python/": "" }, settings);
		expect(DebugTool.createIf(session)).toBeNull();
		cfgDebugEnabled.override(settings, true);
		const tool = DebugTool.createIf(session);
		if (!tool) throw new Error("debug tool not available after enabling it");

		await expect(tool.execute("call", { action: "launch", program: "python" })).rejects.toThrow(
			/launch program resolves to a directory.*python/,
		);
		cfgDebugEnabled.override(settings, false);
		expect(DebugTool.createIf(session)).toBeNull();
	});

	it("passes dlv debug mode for package directories and exec mode for compiled binaries", async () => {
		selectAdapter({ kind: "adapter", adapter: DLV });
		const { cwd, tool } = await debugTool({ "cmd/": "", hello: "#!/usr/bin/env sh\necho hi\n" });
		const directory = await capturedLaunch(tool, { program: "cmd", adapter: "dlv" });
		expect(directory.extraLaunchArguments).toEqual({ mode: "debug" });
		expect(directory.program).toBe(path.join(cwd, "cmd"));

		vi.restoreAllMocks();
		selectAdapter({ kind: "adapter", adapter: DLV });
		expect((await capturedLaunch(tool, { program: "hello", adapter: "dlv" })).extraLaunchArguments).toEqual({
			mode: "exec",
		});
	});

	it("prefers directory-capable dlv over native adapters for extensionless Go package directories", async () => {
		const { tool } = await debugTool({
			"go.mod": "module hello\n\ngo 1.22\n",
			Makefile: "all:\n\tgo build ./...\n",
			"bin/dlv": "",
			"bin/gdb": "",
			"cmd/hello/": "",
		});
		const opts = await capturedLaunch(tool, { program: "cmd/hello" });
		expect(opts.adapter.name).toBe("dlv");
		expect(opts.extraLaunchArguments).toEqual({ mode: "debug" });
	});

	it.each([
		{
			selection: { kind: "unavailable", adapterName: "debugpy", command: "python" },
			params: { program: "main.py", adapter: "debugpy" },
			error: /debugpy.*python not found in PATH/,
		},
		{
			selection: { kind: "unavailable", adapterName: "dlv", command: "dlv" },
			params: { program: "main.go" },
			error: /go install github\.com\/go-delve\/delve\/cmd\/dlv@latest/,
		},
		{
			selection: { kind: "unavailable", adapterName: "dlv", command: "./bin/missing-dlv" },
			params: { program: "main.go" },
			error: /configured command '\.\/bin\/missing-dlv' did not resolve.*DAP adapter config/,
		},
		{ selection: { kind: "none" }, params: { program: "main.py" }, error: /No debugger adapter available/ },
	] satisfies Array<{
		selection: dapModule.LaunchAdapterSelection;
		params: { program: string; adapter?: string };
		error: RegExp;
	}>)("explains an unavailable launch adapter: $error", async ({ selection, params, error }) => {
		selectAdapter(selection);
		const { tool } = await debugTool({ "main.py": "print('hi')", "main.go": "package main\n\nfunc main() {}\n" });
		await expect(tool.execute("call", { action: "launch", ...params })).rejects.toThrow(error);
	});

	it("validates attach targets: pid/port required, unresolvable debugpy explained", async () => {
		const selectAttach = spyOn(dapModule, "selectAttachAdapter").mockResolvedValue(null);
		const { tool } = await debugTool();

		await expect(tool.execute("call", { action: "attach" })).rejects.toThrow("attach requires pid or port");
		expect(selectAttach).not.toHaveBeenCalled();
		await expect(tool.execute("call", { action: "attach", pid: 1234, adapter: "debugpy" })).rejects.toThrow(
			/debugpy.*python not found in PATH/,
		);
	});

	it("allows explicit adapters with target attach defaults to attach without pid or port", async () => {
		const adapter: DapResolvedAdapter = {
			...TEST_ADAPTER,
			name: "pico-openocd",
			attachDefaults: { target: ":3334" },
		};
		const selectAttach = spyOn(dapModule, "selectAttachAdapter").mockResolvedValue(adapter);
		const attach = spyOn(dapModule.dapSessionManager, "attach").mockRejectedValue(new Error("captured attach"));
		const { cwd, tool } = await debugTool();

		await expect(tool.execute("call", { action: "attach", adapter: "pico-openocd" })).rejects.toThrow(
			/captured attach/,
		);
		expect(selectAttach).toHaveBeenCalledWith(cwd, "pico-openocd", {
			pid: undefined,
			port: undefined,
			host: undefined,
		});
		const [opts] = attach.mock.calls[0]!;
		expect(opts.adapter).toBe(adapter);
		expect(opts.pid).toBeUndefined();
		expect(opts.port).toBeUndefined();
	});
});
