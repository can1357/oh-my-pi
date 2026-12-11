import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { spawnManagedChild } from "@oh-my-pi/pi-coding-agent/daemon/children";
import { MCPTransportError } from "@oh-my-pi/pi-coding-agent/mcp/errors";
import type { McpStdioSpec } from "@oh-my-pi/pi-coding-agent/mcp/host/contract";
import { resolveStdioSpawnCommand, StdioUpstream } from "@oh-my-pi/pi-coding-agent/mcp/host/stdio-upstream";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { rejectionOf, trackUnhandled } from "../helpers/rejection";
import { FIXTURES, isAlive, realDeps, stdioSpec } from "./upstream-support";

type Frame = Record<string, unknown>;

const tempDirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	for (const dir of tempDirs.splice(0)) await removeWithRetries(dir);
});

/** The lines of npm's cmd-shim `.cmd` wrapper that pick the interpreter `prog` and run `target` with it. */
function npmShim(prog: string, target: string): string {
	return `@ECHO off\r\nSET "_prog=%dp0%\\${prog}.exe"\r\nSET "_prog=${prog}"\r\n"%_prog%" "%dp0%\\${target}" %*\r\n`;
}

const CMD = "@echo off\r\n";
const BATCH_ERROR = new Error("Windows batch MCP command and arguments cannot contain NUL, CR, or LF characters");

describe("resolveStdioSpawnCommand", () => {
	/** A project dir and a PATH dir holding `files`; `resolve` runs a Windows lookup with `.cmd` as the only PATHEXT. */
	async function windows(files: Files = {}) {
		const cwd = await tempDir("omp-mcp-stdio-cwd-");
		const bin = await tempDir("omp-mcp-stdio-path-");
		for (const [dir, entries] of [
			[cwd, files.cwd],
			[bin, files.bin],
		] as const) {
			for (const [name, text] of Object.entries(entries ?? {})) await Bun.write(path.join(dir, name), text);
		}
		const resolve = (command: string, args: string[], signal?: AbortSignal) =>
			resolveStdioSpawnCommand(command, args, {
				cwd,
				env: { PATH: bin, PATHEXT: ".cmd" },
				platform: "win32",
				signal,
			});
		return { cwd, bin, resolve };
	}

	type Dirs = { cwd: string; bin: string };
	type Files = Partial<Record<keyof Dirs, Record<string, string>>>;
	it.each<[string, Files, (d: Dirs) => string, (d: Dirs) => string[]]>([
		// CreateProcess only ever appends `.exe`, so a bare `codegraph` would not find `codegraph.cmd`.
		[
			"a bare command through PATH and PATHEXT to the full path of its .cmd shim",
			{ bin: { "codegraph.cmd": CMD } },
			() => "codegraph",
			d => [path.join(d.bin, "codegraph.cmd")],
		],
		[
			"a project-local .cmd shim over a same-named one on PATH",
			{ cwd: { "server.cmd": CMD }, bin: { "server.cmd": CMD } },
			() => "server.cmd",
			d => [path.join(d.cwd, "server.cmd")],
		],
		// npm's layout: a shebang script `codegraph` next to `codegraph.cmd`; only the latter can be launched.
		[
			"an extension-less absolute path to its sibling .cmd shim",
			{ cwd: { codegraph: "#!/bin/sh\n", "codegraph.cmd": CMD } },
			d => path.join(d.cwd, "codegraph"),
			d => [path.join(d.cwd, "codegraph.cmd")],
		],
		// Through the shim, cmd.exe would own the pipes instead of the server process.
		[
			"an npm shim whose interpreter is node to the node invocation it wraps",
			{ cwd: { "codegraph.cmd": npmShim("node", "node_modules\\@colbymchenry\\codegraph\\npm-shim.js") } },
			() => "codegraph.cmd",
			d => ["node", path.join(d.cwd, "node_modules", "@colbymchenry", "codegraph", "npm-shim.js")],
		],
		// npm relies on the shim's environment for `npx`; unwrapping it breaks package resolution.
		[
			"npx.cmd to a batch launch even though its shim wraps node",
			{ bin: { "npx.cmd": npmShim("node", "node_modules\\npm\\bin\\npx-cli.js") } },
			() => "npx",
			d => [path.join(d.bin, "npx.cmd")],
		],
		[
			"a shim whose interpreter is not node to a batch launch",
			{ cwd: { "pyserver.cmd": npmShim("python", "node_modules\\pyserver\\cli.py") } },
			() => "pyserver.cmd",
			d => [path.join(d.cwd, "pyserver.cmd")],
		],
		// The spawn then reports it missing.
		[
			"a missing absolute path as given",
			{},
			d => path.join(d.cwd, "missing-server"),
			d => [path.join(d.cwd, "missing-server")],
		],
		["a missing bare command as given", {}, () => "npx", () => ["npx"]],
	])("resolves %s on Windows", async (_label, files, command, expected) => {
		const lookup = await windows(files);
		expect(await lookup.resolve(command(lookup), ["serve", "--mcp"])).toEqual([
			...expected(lookup),
			"serve",
			"--mcp",
		]);
	});

	it("rejects a Windows batch launch whose command or arguments would truncate the cmd.exe command line", async () => {
		const { resolve } = await windows();
		for (const bad of ["a\0b", "a\rb", "a\nb"]) {
			expect(await rejectionOf(resolve("server.cmd", [bad]))).toEqual(BATCH_ERROR);
		}
		expect(await rejectionOf(resolve("C:\\work\\ser\rver.cmd", ["serve"]))).toEqual(BATCH_ERROR);
	});

	it("stops the Windows lookup with the abort reason when the caller gives up", async () => {
		const { resolve } = await windows({ bin: { "server.cmd": CMD } });
		const reason = new Error("nobody is waiting");

		expect(await rejectionOf(resolve("server", [], AbortSignal.abort(reason)))).toBe(reason);
	});

	it("leaves the command alone on other platforms, where the OS resolves it", async () => {
		const dir = await tempDir("omp-mcp-stdio-posix-");
		await Bun.write(path.join(dir, "codegraph.cmd"), CMD);

		const argv = await resolveStdioSpawnCommand("codegraph", ["serve"], {
			cwd: dir,
			env: { PATH: dir, PATHEXT: ".cmd" },
			platform: "linux",
		});

		expect(argv).toEqual(["codegraph", "serve"]);
	});
});

describe("StdioUpstream", () => {
	const upstreams: StdioUpstream[] = [];

	afterEach(async () => {
		for (const upstream of upstreams.splice(0)) await upstream.close();
	});

	function upstreamOf(spec: McpStdioSpec): StdioUpstream {
		const upstream = new StdioUpstream(spec);
		upstreams.push(upstream);
		return upstream;
	}

	/** A connected server that is `code` run by bun. */
	async function inline(code: string, deps = realDeps()): Promise<StdioUpstream> {
		const upstream = upstreamOf(stdioSpec("-e", [code]));
		await upstream.connect(deps.spawn);
		return upstream;
	}

	/** Runs `reaction` once the first request line arrived, with the parsed request as `request`. */
	function onFirstRequest(reaction: string): string {
		return `process.stdin.once('data', data => { const request = JSON.parse(String(data).split('\\n')[0]); ${reaction} }); process.stdin.resume();`;
	}

	/** Watches for unhandled rejections while `run` executes, then expects none. */
	async function noUnhandled(run: () => Promise<void>): Promise<void> {
		const tracker = trackUnhandled();
		try {
			await run();
			// One macrotask for a rejection nobody observed to be reported.
			await Bun.sleep(0);
			expect(tracker.capture()).toEqual([]);
		} finally {
			tracker.release();
		}
	}

	it("continues the id sequence of an adopted child, so request ids and progress tokens stay unique", async () => {
		// Answers every request with the id and progress token it carried.
		const spec = stdioSpec("-e", [
			"require('node:readline').createInterface({ input: process.stdin }).on('line', line => { const request = JSON.parse(line); console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { id: request.id, token: request.params._meta?.progressToken ?? null } })); }).on('close', () => process.exit(0));",
		]);
		const upstream = upstreamOf(spec);
		const child = spawnManagedChild({
			application: spec.command,
			args: spec.args,
			env: spec.spawnEnv,
			cwd: spec.cwd,
		});

		upstream.adopt(child, { remainder: "", lastId: 41 });

		expect(await upstream.request<unknown>("tools/call", { name: "any" }, { onProgress: () => {} })).toEqual({
			id: 42,
			token: 42,
		});
		expect(await upstream.request<unknown>("tools/call", { name: "any" })).toEqual({ id: 43, token: null });
		expect(upstream.snapshot()?.state.lastId).toBe(43);
	});

	it("refuses to send before a child exists and after it was closed, as nothing was written", async () => {
		const upstream = upstreamOf(
			stdioSpec("-e", ["process.stdin.on('end', () => process.exit(0)); process.stdin.resume();"]),
		);
		const unsent = { transport: "stdio", failure: "closed", retryable: true, message: "Transport not connected" };
		const expectRefused = async () => {
			expect(await rejectionOf(upstream.notify("noop"))).toMatchObject(unsent);
			expect(await rejectionOf(upstream.request("tools/list"))).toMatchObject(unsent);
		};

		await expectRefused();
		await upstream.connect(realDeps().spawn);
		await upstream.close();
		await expectRefused();
	});

	it("survives a child that exits while a notification is being written", async () => {
		// A broken pipe once escaped as an unhandled rejection and took the whole process down.
		await noUnhandled(async () => {
			const closed = Promise.withResolvers<void>();
			const upstream = upstreamOf(stdioSpec("-e", ["process.exit(0)"]));
			upstream.onClose = closed.resolve;
			await upstream.connect(realDeps().spawn);
			await upstream.notify("notifications/initialized").catch(() => {});
			await closed.promise;
			expect(upstream.connected).toBe(false);
		});
	});

	const SIGKILL = os.constants.signals.SIGKILL;
	it.each([
		["exit code", "process.exit(23);", 23, "MCP subprocess exited with code 23 before responding"],
		// Windows has no signal to report.
		...(process.platform === "win32"
			? []
			: [
					[
						"signal",
						"process.kill(process.pid, 'SIGKILL');",
						SIGKILL,
						`MCP subprocess was killed by signal ${SIGKILL} before responding`,
					] as const,
				]),
	])("names the %s in the failure of a request the subprocess died on", async (_label, reaction, code, message) => {
		const upstream = await inline(onFirstRequest(reaction));

		const error = await rejectionOf(upstream.request("tools/list"));

		expect(error).toBeInstanceOf(MCPTransportError);
		expect(error).toMatchObject({
			transport: "stdio",
			stage: "receive",
			failure: "eof",
			retryable: false,
			code,
			message,
		});
	});

	it("skips stdout lines that are not JSON and still delivers the response behind them", async () => {
		// Servers print banners and stray logs on stdout; they are not messages.
		const upstream = await inline(
			onFirstRequest(
				"console.log('Server ready {not-json'); console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { tools: [] } }));",
			),
		);

		expect(await upstream.request<unknown>("tools/list")).toEqual({ tools: [] });
	});

	it("rejects a response whose error member is not a JSON-RPC error as malformed", async () => {
		const upstream = await inline(
			onFirstRequest("console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: 'boom' }));"),
		);

		expect(await rejectionOf(upstream.request("tools/list"))).toMatchObject({
			transport: "stdio",
			stage: "decode",
			failure: "malformed_response",
			retryable: false,
		});
	});

	it("fires onClose once when the child exits by itself, and not again when closed afterwards", async () => {
		const upstream = upstreamOf(stdioSpec("-e", ["process.exit(0)"]));
		const closed = Promise.withResolvers<void>();
		let closes = 0;
		upstream.onClose = () => {
			closes++;
			closed.resolve();
		};

		await upstream.connect(realDeps().spawn);
		await closed.promise;
		expect(upstream.connected).toBe(false);
		await upstream.close();
		await upstream.close();

		expect(closes).toBe(1);
		expect(await upstream.exited).toEqual({ code: 0, signal: undefined, stderr: "" });
	});

	it("shuts a server down by closing its stdin, and repeated close() calls fire onClose once", async () => {
		const deps = realDeps();
		const upstream = await inline("process.stdin.on('end', () => process.exit(7)); process.stdin.resume();", deps);
		let closes = 0;
		upstream.onClose = () => closes++;

		await Promise.all([upstream.close(), upstream.close()]);
		await upstream.close();

		// The server's own exit code: no signal was needed.
		expect(await upstream.exited).toEqual({ code: 7, signal: undefined, stderr: "" });
		expect(closes).toBe(1);
		expect(upstream.connected).toBe(false);
		expect(isAlive(deps.pids[0])).toBe(false);
	});

	// POSIX only: Windows terminates on the first signal whatever the handler says.
	it.skipIf(process.platform === "win32")(
		"escalates to SIGKILL when the child ignores both end-of-input and SIGTERM",
		async () => {
			const ready = path.join(await tempDir("omp-mcp-stdio-escalate-"), "ready");
			const deps = realDeps();
			const upstream = await inline(
				`process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(ready)}, '1'); setInterval(() => {}, 60_000);`,
				deps,
			);
			// Closing before the handler is registered would let the default action end the child.
			while (!(await Bun.file(ready).exists())) await Bun.sleep(10);

			await upstream.close();

			expect(await upstream.exited).toMatchObject({ signal: SIGKILL });
			expect(isAlive(deps.pids[0])).toBe(false);
		},
		8_000,
	);

	describe("cancellation", () => {
		const CANCELLABLE = path.join(FIXTURES, "cancellable-mcp.ts");
		const CANCELLED = "Request cancelled by the client";
		let logPath: string;

		beforeEach(async () => {
			logPath = path.join(await tempDir("omp-mcp-stdio-cancel-"), "frames.jsonl");
			await Bun.write(logPath, "");
		});

		/** The fixture, which logs every frame it reads and never answers a `hang` call. */
		async function start(mode = "normal", overrides: Partial<McpStdioSpec> = {}): Promise<StdioUpstream> {
			const upstream = upstreamOf({ ...stdioSpec(CANCELLABLE, [logPath, mode]), ...overrides });
			await upstream.connect(realDeps().spawn);
			return upstream;
		}

		/** Every complete frame the server has read so far. */
		async function frames(): Promise<Frame[]> {
			const text = await Bun.file(logPath).text();
			return text
				.slice(0, text.lastIndexOf("\n") + 1)
				.split("\n")
				.filter(line => line.length > 0)
				.map((line): Frame => JSON.parse(line));
		}

		const cancellations = async () => (await frames()).filter(frame => frame.method === "notifications/cancelled");
		const hangCalls = async () =>
			(await frames()).filter(
				frame => frame.method === "tools/call" && JSON.stringify(frame.params).includes('"hang"'),
			);

		/** Answered only after the server read everything written before it, so the frame log is complete up to it. */
		async function barrier(upstream: StdioUpstream): Promise<void> {
			expect(
				await upstream.request<unknown>("tools/call", { name: "echo", arguments: { text: "serving" } }),
			).toEqual({
				content: [{ type: "text", text: "serving" }],
			});
		}

		/** Starts a `method` call on `upstream` the server never answers, behind a barrier. */
		async function hang(upstream: StdioUpstream, method = "tools/call") {
			const caller = new AbortController();
			const outcome = rejectionOf(upstream.request(method, { name: "hang" }, { signal: caller.signal }));
			await barrier(upstream);
			return { caller, outcome };
		}

		it("does not spawn a child when the caller aborts while the command is being resolved", async () => {
			const deps = realDeps();
			const upstream = upstreamOf(stdioSpec(CANCELLABLE, [logPath]));
			const caller = new AbortController();
			const reason = new Error("cancelled");

			const connecting = upstream.connect(deps.spawn, caller.signal);
			caller.abort(reason);

			expect(await rejectionOf(connecting)).toBe(reason);
			expect(deps.pids).toEqual([]);
			expect(upstream.connected).toBe(false);
		});

		it.each([
			["numeric", {}, new Error("private caller details must not reach the server"), "number" as const],
			// A non-Error abort reason is reported as Aborted.
			["string", { requestIdFormat: "string" as const }, "private non-Error reason", "string" as const],
		])(
			"rejects with the abort reason and tells the server once, by the request's %s id",
			async (_l, spec, reason, idType) => {
				const upstream = await start("normal", spec);
				const { caller, outcome } = await hang(upstream);

				caller.abort(reason);

				expect(await outcome).toEqual(reason instanceof Error ? reason : new Error("Aborted"));
				await barrier(upstream);
				const [sent] = await hangCalls();
				expect(typeof sent?.id).toBe(idType);
				expect(await cancellations()).toEqual([
					{
						jsonrpc: "2.0",
						method: "notifications/cancelled",
						params: { requestId: sent?.id, reason: CANCELLED },
					},
				]);
				expect(upstream.connected).toBe(true);
			},
		);

		it("writes neither the request nor a cancellation when the signal is already aborted", async () => {
			const upstream = await start();
			const reason = new Error("already cancelled");

			const refused = upstream.request("tools/call", { name: "hang" }, { signal: AbortSignal.abort(reason) });

			expect(await rejectionOf(refused)).toBe(reason);
			await barrier(upstream);
			expect(await hangCalls()).toEqual([]);
			expect(await cancellations()).toEqual([]);
		});

		it("does not cancel a request the server already answered or rejected", async () => {
			const upstream = await start();
			const caller = new AbortController();
			const signal = caller.signal;
			await upstream.request("tools/call", { name: "echo", arguments: { text: "answered" } }, { signal });
			expect(await rejectionOf(upstream.request("unknown/method", undefined, { signal }))).toMatchObject({
				failure: "json_rpc",
				code: -32601,
			});

			caller.abort(new Error("after both settled"));

			await barrier(upstream);
			expect(await cancellations()).toEqual([]);
		});

		it("fails a pending request as closed and not replayable; aborting it afterwards is harmless", async () => {
			const upstream = await start();
			const { caller, outcome } = await hang(upstream);

			await upstream.close();
			const error = await outcome;
			// A listener still attached here would write to a child that is gone.
			caller.abort(new Error("after close"));

			expect(error).toMatchObject({ transport: "stdio", failure: "closed", retryable: false });
			expect(upstream.connected).toBe(false);
		});

		it("never sends a cancellation for initialize, which the handshake era forbids cancelling", async () => {
			const upstream = await start("hang-initialize");
			const { caller, outcome } = await hang(upstream, "initialize");
			const reason = new Error("cancel initialization locally");

			caller.abort(reason);

			expect(await outcome).toBe(reason);
			await barrier(upstream);
			expect(await cancellations()).toEqual([]);
		});

		it("rejects an aborted request at once while the server is not reading, without tearing the upstream down", async () => {
			const upstream = await start("no-read");
			while (!(await Bun.file(`${logPath}.ready`).exists())) await Bun.sleep(5);
			let closes = 0;
			upstream.onClose = () => closes++;
			await noUnhandled(async () => {
				const caller = new AbortController();
				const reason = new Error("abort a parked write");
				// Far more than a pipe holds: most of the request is still queued when the abort lands.
				const parked = upstream.request(
					"tools/call",
					{ name: "hang", arguments: { text: "x".repeat(2 * 1024 * 1024) } },
					{ signal: caller.signal },
				);

				caller.abort(reason);

				expect(await rejectionOf(parked)).toBe(reason);
				expect(closes).toBe(0);
				expect(upstream.connected).toBe(true);
				await upstream.close();
			});
		});
	});
});
