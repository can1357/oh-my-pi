/**
 * The sandbox host protocol against a host started as a plain (unsandboxed) subprocess: what the
 * parent sees through `SandboxHostConnection` / `SandboxedShell` regardless of containment.
 */
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SandboxChild } from "@oh-my-pi/pi-coding-agent/sandbox/types";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import {
	type ShellJobHost,
	type ShellJobLaunch,
	shellJobController,
} from "@oh-my-pi/pi-coding-agent/exec/shell-job-controller";
import { SANDBOX_HOST_PROTOCOL_VERSION } from "@oh-my-pi/pi-coding-agent/sandbox/host-protocol";
import {
	TOUCH_ID_ENV,
	TOUCH_SOCK_ENV,
	TOUCH_SYNC_ENV,
	touchHookEnv,
} from "@oh-my-pi/pi-coding-agent/eval/touch-hook/env";
import { touchHookDir } from "@oh-my-pi/pi-coding-agent/eval/touch-hook/stage";
import {
	SandboxedShell,
	SandboxHostConnection,
	SandboxRunTrace,
	sandboxHostArgv,
} from "@oh-my-pi/pi-coding-agent/sandbox/shell-client";
import {
	type FileChangePrivacy,
	type PtyRunResult,
	ShellAccess,
	type ShellCommandRequest,
	type ShellCommands,
	type ShellFilesystem,
	ShellFsFileType,
	type ShellFsRequest,
	type ShellFsResponse,
	type ShellJobEvent,
	type ShellJobExit,
	type ShellRunResult,
} from "@oh-my-pi/pi-natives";
import { isShellTrace } from "@oh-my-pi/pi-wire";
import { listeningFilesystem, seedTrackedRepo } from "../helpers/sandbox-test-state";

/** Every plain host this file started; reaped after the file so a failed or timed-out test leaks none. */
const plainHosts = new Set<Bun.Subprocess>();

afterAll(() => {
	// SIGKILL: a host a test froze (SIGSTOP) holds any other signal pending and never sees stdin close.
	for (const child of plainHosts) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});

/**
 * A host process that is not contained: the protocol is the same either way. The connection kills
 * it with SIGKILL, as the contained backend kills its process tree; Bun's default SIGTERM would stay
 * pending in a stopped host.
 */
async function startPlainHost(): Promise<{
	connection: SandboxHostConnection;
	child: Bun.Subprocess<"pipe", "pipe", "pipe">;
}> {
	const child = Bun.spawn({ cmd: sandboxHostArgv(), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
	plainHosts.add(child);
	const contained: SandboxChild = {
		pid: child.pid,
		stdin: child.stdin,
		stdout: child.stdout,
		stderr: child.stderr,
		exited: child.exited,
		get exitCode() {
			return child.exitCode;
		},
		kill: () => child.kill("SIGKILL"),
	};
	return { connection: await SandboxHostConnection.connect(contained), child };
}

/**
 * A scripted stand-in for a host process: tests push its stdout lines and read what it was sent;
 * `respond` may answer each request it was sent with a message of its own. `pid` (default: none)
 * names a childless process of the test's own as the host's, for checks that need a live host pid.
 */
function fakeHost(
	respond?: (request: { id?: number; op: string; shell?: number }) => object | undefined,
	pid = 0,
): {
	child: SandboxChild;
	emit(line: string): void;
	nextWrite(): Promise<string>;
} {
	const stdout = new TransformStream<Uint8Array, Uint8Array>();
	const writer = stdout.writable.getWriter();
	const encoder = new TextEncoder();
	const exited = Promise.withResolvers<number>();
	let exitCode: number | null = null;
	let written = Promise.withResolvers<string>();
	const emit = (line: string) => void writer.write(encoder.encode(`${line}\n`));
	return {
		child: {
			// No process by default: the connection's descendant kill must not touch any real pid.
			pid,
			stdin: {
				write: data => {
					const line = typeof data === "string" ? data : new TextDecoder().decode(data);
					written.resolve(line);
					written = Promise.withResolvers<string>();
					const reply = respond?.(JSON.parse(line));
					if (reply) emit(JSON.stringify(reply));
				},
				flush: () => {},
				end: () => {},
			},
			stdout: stdout.readable,
			stderr: new ReadableStream({ start: controller => controller.close() }),
			exited: exited.promise,
			get exitCode() {
				return exitCode;
			},
			kill: () => {
				exitCode = 137;
				exited.resolve(137);
			},
		},
		emit,
		nextWrite: () => written.promise,
	};
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function newShell(connection: SandboxHostConnection): SandboxedShell {
	return new SandboxedShell(Promise.resolve(connection), { options: {} });
}

/**
 * An external process that sleeps `seconds`: the builtin `sleep` runs in-process and leaves no
 * child. Windows has no `/bin/sleep`; Bun stands in.
 */
function externalSleep(seconds: number): string {
	return process.platform === "win32"
		? `"${process.execPath}" -e "setTimeout(() => {}, ${seconds * 1000})"`
		: `/bin/sleep ${seconds}`;
}

/** The host PTY starts its command through `sh -lc`, which Windows does not provide. */
const ptySupported = process.platform !== "win32";

async function run(
	shell: SandboxedShell,
	command: string,
	extra?: { filesystem?: ShellFilesystem; trace?: SandboxRunTrace; cwd?: string; commands?: ShellCommands },
): Promise<{ output: string; exitCode: number | undefined; cancelled: boolean }> {
	let output = "";
	const result = await shell.run({ command, ...extra }, (error, chunk) => {
		if (!error) output += chunk;
	});
	return { output, exitCode: result.exitCode, cancelled: result.cancelled };
}

/** Starts `command` (which must print before blocking); `started` settles on its first output. */
function startRun(shell: SandboxedShell, command: string): { result: Promise<ShellRunResult>; started: Promise<void> } {
	const started = Promise.withResolvers<void>();
	const result = shell.run({ command }, () => started.resolve());
	return { result, started: started.promise };
}

/** In-memory `mem://box/` filesystem: one binary file to read, one file to write. */
function memoryFilesystem(content: Uint8Array): { filesystem: ShellFilesystem; written: () => Uint8Array } {
	const writes: Uint8Array[] = [];
	const respond = (request: ShellFsRequest): ShellFsResponse => {
		const target = request.path ?? "";
		switch (request.op) {
			case "metadata":
			case "symlinkMetadata":
				if (target.endsWith("out.bin")) return { error: { code: "ENOENT" } };
				return { metadata: { fileType: ShellFsFileType.File, size: content.length, mode: 0o644 } };
			case "fileMetadata":
				return { metadata: { fileType: ShellFsFileType.File, size: content.length, mode: 0o644 } };
			case "open":
				return { handle: target.endsWith("out.bin") ? 2 : 1 };
			case "read": {
				const offset = Number(request.offset ?? 0n);
				return {
					data: request.handle === 1 ? content.subarray(offset, offset + (request.length ?? 0)) : new Uint8Array(),
				};
			}
			case "write":
				writes.push(new Uint8Array(request.data ?? new Uint8Array()));
				return { written: request.data?.length ?? 0 };
			case "close":
			case "flush":
				return {};
			default:
				return { error: { code: "ENOTSUP" } };
		}
	};
	return {
		filesystem: { nativeLocalPaths: true, handler: async (_error, request) => respond(request) },
		written: () => Buffer.concat(writes),
	};
}

const NO_PRIVACY: FileChangePrivacy = { stateRoots: [], workRoots: [], privatePaths: [] };
const python = Bun.which("python3");

describe("sandbox host protocol (plain subprocess)", () => {
	let host: { connection: SandboxHostConnection; child: Bun.Subprocess<"pipe", "pipe", "pipe"> };
	let tmp: string;

	beforeAll(async () => {
		host = await startPlainHost();
		tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-sandbox-host-")));
	});

	afterAll(() => {
		host.connection.kill("test done");
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it("keeps cd and export state across runs of one shell", async () => {
		const shell = newShell(host.connection);
		expect((await run(shell, `cd '${tmp}' && export OMP_HOST_TEST=kept`)).exitCode).toBe(0);
		const second = await run(shell, 'pwd; echo "$OMP_HOST_TEST"');
		expect(second.output).toBe(`${tmp}\nkept\n`);
	});

	it("streams chunks while the run is still in flight", async () => {
		const shell = newShell(host.connection);
		const arrivals: { chunk: string; at: number }[] = [];
		const result = await shell.run({ command: "echo first; sleep 0.6; echo second" }, (error, chunk) => {
			if (!error) arrivals.push({ chunk, at: performance.now() });
		});
		const settledAt = performance.now();
		expect(result.exitCode).toBe(0);
		expect(arrivals.map(a => a.chunk).join("")).toBe("first\nsecond\n");
		expect(settledAt - arrivals[0].at).toBeGreaterThan(300);
	});

	it("relays trace snapshots", async () => {
		const shell = newShell(host.connection);
		const trace = new SandboxRunTrace();
		await run(shell, "echo traced", { trace });
		expect(trace.version()).toBeGreaterThanOrEqual(0);
		const snapshot: unknown = JSON.parse(trace.snapshot());
		expect(isShellTrace(snapshot)).toBe(true);
	});

	it("reports live pids during a run and none after", async () => {
		const shell = newShell(host.connection);
		const running = startRun(shell, `echo go; ${externalSleep(1)}`);
		await running.started;
		// The host pushes pid changes on its own poll cadence; wait for that report, bounded.
		let seen: number[] = [];
		for (let i = 0; i < 40 && seen.length === 0; i++) {
			await Bun.sleep(25);
			seen = shell.pids();
		}
		expect(seen.length).toBeGreaterThan(0);
		await running.result;
		expect(shell.pids()).toEqual([]);
	});

	it("aborts a running command", async () => {
		const shell = newShell(host.connection);
		const started = performance.now();
		const running = startRun(shell, "echo go; sleep 30");
		await running.started;
		await shell.abort();
		const result = await running.result;
		expect(result.cancelled).toBe(true);
		expect(performance.now() - started).toBeLessThan(10_000);
		// The shell stays usable after an abort.
		expect((await run(shell, "echo after")).output).toBe("after\n");
	});

	it("isolates a fork's state from its parent", async () => {
		const shell = newShell(host.connection);
		await run(shell, "export OMP_FORK_TEST=parent");
		const fork = shell.fork();
		expect((await run(fork, 'echo "$OMP_FORK_TEST"; export OMP_FORK_TEST=child')).output).toBe("parent\n");
		expect((await run(shell, 'echo "$OMP_FORK_TEST"')).output).toBe("parent\n");
		expect((await run(fork, 'echo "$OMP_FORK_TEST"')).output).toBe("child\n");
	});

	it("bridges URL paths to the parent's filesystem, binary bytes intact both ways", async () => {
		const shell = newShell(host.connection);
		const memory = memoryFilesystem(Uint8Array.from([0x68, 0x69, 0x00, 0xff, 0x0a]));
		const result = await run(shell, "od -An -tx1 mem://box/in.bin; printf 'x\\0y\\377' > mem://box/out.bin", {
			filesystem: memory.filesystem,
		});
		expect(result.exitCode).toBe(0);
		expect(result.output.trim()).toBe("68 69 00 ff 0a");
		expect([...memory.written()]).toEqual([0x78, 0x00, 0x79, 0xff]);
	});

	it("runs session tool commands in the parent with their argv, cwd, stdin and exit code", async () => {
		const shell = newShell(host.connection);
		const requests: ShellCommandRequest[] = [];
		const commands: ShellCommands = {
			names: ["omp_tool"],
			handler: async request => {
				requests.push(request);
				return { stdout: `got ${request.argv.join(",")} <${request.stdin.trim()}>\n`, stderr: "", exitCode: 3 };
			},
		};
		const result = await run(shell, `cd '${tmp}' && echo piped | omp_tool --x 1 -; echo "rc=$?"`, { commands });
		expect(result.output).toBe("got --x,1,- <piped>\nrc=3\n");
		expect(requests).toEqual([{ name: "omp_tool", argv: ["--x", "1", "-"], cwd: tmp, stdin: "piped\n" }]);
		// A later run without commands does not resolve the name.
		expect((await run(shell, "omp_tool")).exitCode).not.toBe(0);
	});

	it("performs file mutations and reports a failed call's errno, or its message when it has none", async () => {
		const file = path.join(tmp, "mutate", "f.txt");
		await host.connection.request({ op: "file.mutate", mutation: { kind: "mkdir", path: path.dirname(file) } });
		const bytes = Uint8Array.from([0x61, 0x00, 0xff]);
		await host.connection.request({ op: "file.mutate", mutation: { kind: "write", path: file, data: bytes } });
		await host.connection.request({ op: "file.mutate", mutation: { kind: "append", path: file, data: bytes } });
		expect([...fs.readFileSync(file)]).toEqual([0x61, 0x00, 0xff, 0x61, 0x00, 0xff]);
		await host.connection.request({ op: "file.mutate", mutation: { kind: "unlink", path: file } });
		// Settled before `expect`: its `rejects` drains microtasks only, never the host's reply I/O.
		const missing = await host.connection
			.request({ op: "file.mutate", mutation: { kind: "unlink", path: file } })
			.catch((error: unknown) => error);
		expect(missing).toMatchObject({ code: "ENOENT" });
		// An error without an errno (`Unknown sandbox shell`) still carries its message.
		const unknownShell = await host.connection
			.request({ op: "shell.jobs", shell: 424242 })
			.catch((error: unknown) => error);
		expect(unknownShell).toMatchObject({ message: "Unknown sandbox shell 424242" });
		expect(unknownShell).not.toHaveProperty("code");
		// A failed call leaves the connection usable.
		expect(host.connection.closed).toBe(false);
	});

	it("applies an AST rewrite and reports it by per-file counts", async () => {
		const file = path.join(tmp, "rewrite.ts");
		fs.writeFileSync(file, "a(); a();\n");
		const result = await host.connection.request({
			op: "ast.edit",
			options: { rewrites: { "a()": "b()" }, path: file, lang: "typescript", dryRun: false },
			fs: null,
		});
		expect(fs.readFileSync(file, "utf8")).toBe("b(); b();\n");
		expect(result.totalReplacements).toBe(2);
		expect(result.fileChanges.map(change => change.count)).toEqual([2]);
		expect(result.changes).toEqual([]);
	});

	it("writes a SQLite row and surfaces a bad payload as an error", async () => {
		const dbPath = path.join(tmp, "rows.db");
		const db = new Database(dbPath);
		db.run("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)");
		db.close();
		const write = { dbPath, table: "notes", key: undefined };
		expect(
			await host.connection.request({ op: "sqlite.write", write: { ...write, content: "{ body: 'hi' }" } }),
		).toBe("Inserted row into notes");
		const refused = await host.connection
			.request({ op: "sqlite.write", write: { ...write, content: "[1]" } })
			.catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(Error);
		expect((refused as Error).message).toBe("SQLite write content must be a JSON object");
	});

	describe("change tracking", () => {
		let repo: string;

		beforeAll(() => {
			repo = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), ".omp-sandbox-host-changes-")));
			seedTrackedRepo(repo);
		});

		afterAll(() => {
			fs.rmSync(repo, { recursive: true, force: true });
		});

		it("sends a run's changes, before and after, and its access escalations to the run's filesystem", async () => {
			const target = path.join(repo, "tracked.txt");
			const listening = listeningFilesystem(target);
			const result = await run(newShell(host.connection), "echo new > tracked.txt", {
				cwd: repo,
				filesystem: listening.filesystem,
			});
			expect(result.exitCode).toBe(0);
			await listening.changed;
			expect(listening.changes).toEqual([
				{ path: target, before: Buffer.from("old\n"), after: Buffer.from("new\n") },
			]);
			expect(listening.access).toContain(ShellAccess.Write);
		});

		it.skipIf(!python)("tracks what a launched interpreter writes through the host's own touch route", async () => {
			const target = path.join(repo, "py.txt");
			const listening = listeningFilesystem(target);
			const result = await newShell(host.connection).run({
				command: `${python} -c "open('py.txt', 'w').write('p\\n')"`,
				cwd: repo,
				filesystem: listening.filesystem,
				touch: { hook: await touchHookDir() },
			});
			expect(result.exitCode).toBe(0);
			await listening.changed;
			expect(listening.changes).toContainEqual({ path: target, after: Buffer.from("p\n") });
		});

		it("answers a tracked file mutation with what it changed", async () => {
			const target = path.join(repo, "mutated.txt");
			const changes = await host.connection.request({
				op: "file.mutate",
				mutation: { kind: "write", path: target, data: "m\n" },
				track: NO_PRIVACY,
			});
			expect(changes).toEqual([{ path: target, after: Buffer.from("m\n") }]);
		});

		it.skipIf(!python)(
			"collects an eval runtime's writes on a cell route: flushed midway, the rest on close",
			async () => {
				const route = await host.connection.request({ op: "touch.open", step: "cell", privacy: NO_PRIVACY });
				if (!route) throw new Error("the plain host has a touch broker");
				const env = {
					...process.env,
					...touchHookEnv(await touchHookDir(), process.env),
					[TOUCH_SOCK_ENV]: route.sock,
					[TOUCH_ID_ENV]: route.id,
					[TOUCH_SYNC_ENV]: "1",
				};
				const write = (file: string) =>
					Bun.spawn([python!, "-c", `open('${file}', 'w').write('${file}\\n')`], { cwd: repo, env }).exited;
				expect(await write("first.txt")).toBe(0);
				const flushed = await host.connection.request({ op: "touch.flush", route: route.id });
				expect(await write("second.txt")).toBe(0);
				const closed = await host.connection.request({ op: "touch.close", route: route.id });
				expect(flushed).toEqual([{ path: path.join(repo, "first.txt"), after: Buffer.from("first.txt\n") }]);
				expect(closed).toEqual([{ path: path.join(repo, "second.txt"), after: Buffer.from("second.txt\n") }]);
			},
		);
	});

	it.skipIf(!ptySupported)("relays a PTY: output, exit status, and a terminal on stdout", async () => {
		const { connection } = host;
		const data: string[] = [];
		const exit = Promise.withResolvers<PtyRunResult>();
		connection.attachPty(9001, {
			onData: chunk => data.push(chunk),
			onExit: (result, error) => (error ? exit.reject(new Error(error)) : exit.resolve(result)),
			onFail: exit.reject,
		});
		const started = await connection.request({
			op: "pty.start",
			pty: 9001,
			start: {
				application: "/bin/sh",
				args: ["-c", "if [ -t 1 ]; then echo tty; else echo notty; fi; exit 3"],
				cols: 80,
				rows: 24,
			},
		});
		expect(started.pid).toBeGreaterThan(0);
		const result = await exit.promise;
		expect(result.exitCode).toBe(3);
		expect(data.join("")).toContain("tty");
		expect(data.join("")).not.toContain("notty");
	});

	it.skipIf(!ptySupported)("delivers PTY input and reports a killed PTY as cancelled", async () => {
		const { connection } = host;
		const data: string[] = [];
		const firstExit = Promise.withResolvers<PtyRunResult>();
		connection.attachPty(9002, {
			onData: chunk => data.push(chunk),
			onExit: result => firstExit.resolve(result),
			onFail: firstExit.reject,
		});
		await connection.request({
			op: "pty.start",
			pty: 9002,
			start: { application: "/bin/sh", args: ["-c", 'read x; echo "got:$x"'], cols: 80, rows: 24 },
		});
		connection.notify({ op: "pty.write", pty: 9002, data: "hello\n" });
		expect((await firstExit.promise).exitCode).toBe(0);
		expect(data.join("")).toContain("got:hello");

		const killedExit = Promise.withResolvers<PtyRunResult>();
		connection.attachPty(9003, {
			onData: () => {},
			onExit: result => killedExit.resolve(result),
			onFail: killedExit.reject,
		});
		await connection.request({
			op: "pty.start",
			pty: 9003,
			start: { application: "/bin/sh", args: ["-c", "sleep 30"], cols: 80, rows: 24 },
		});
		await connection.request({ op: "pty.kill", pty: 9003 });
		expect((await killedExit.promise).cancelled).toBe(true);
	});

	it("tracks an observed `&` unit: it settles exited and its own output reads back", async () => {
		const shell = newShell(host.connection);
		const settled = Promise.withResolvers<ShellJobExit | undefined>();
		shell.onJobEvent((_error, event) => event.kind === "settled" && settled.resolve(event.exit));
		const { jobs } = await shell.run({
			command: `(echo hi; ${externalSleep(0.3)}) & echo started`,
			observeJobs: true,
			jobLimit: 4,
		});
		expect(jobs).toHaveLength(1);
		expect(await settled.promise).toMatchObject({ kind: "exited", status: 0 });
		const read = await shell.jobStreams(jobs[0].token)?.readLines(0, { from: 1, max: 5 });
		expect(read?.lines).toEqual(["hi"]);
	});

	it("reports an observed unit's external as held under its token, and cancels the unit", async () => {
		const shell = newShell(host.connection);
		const settled = Promise.withResolvers<ShellJobExit | undefined>();
		shell.onJobEvent((_error, event) => event.kind === "settled" && settled.resolve(event.exit));
		const { jobs } = await shell.run({
			command: `${externalSleep(30)} & echo started`,
			observeJobs: true,
			jobLimit: 4,
		});
		const [job] = jobs;
		expect(shell.heldProcesses()).toContainEqual(expect.objectContaining({ pid: job.pid, job: job.token }));
		expect(shell.cancelJob(job.token)).toBe(true);
		expect(await settled.promise).toMatchObject({ kind: "cancelled" });
	});

	it("streams a watched unit's output growth and scans its streams over RPC", async () => {
		const shell = newShell(host.connection);
		const events: ShellJobEvent[] = [];
		const settled = Promise.withResolvers<void>();
		shell.onJobEvent((_error, event) => {
			events.push(event);
			if (event.kind === "settled") settled.resolve();
		});
		// Alive past the host's 250 ms watch poll, which stops once the unit settled.
		const { jobs } = await shell.run({
			command: `(echo a; echo b; ${externalSleep(1)}) & echo started`,
			observeJobs: true,
			jobLimit: 4,
		});
		shell.watchJobOutput(jobs[0].token, true);
		await settled.promise;
		expect(events).toContainEqual(expect.objectContaining({ kind: "output", stream: 0, lines: 2 }));
		const scanned = await shell.jobStreams(jobs[0].token)?.scan();
		expect(scanned?.find(stream => stream.id === 0)?.lines).toBe(2);
	});

	it("pushes a unit's held pid before a tool command of the same run reaches the parent", async () => {
		const shell = newShell(host.connection);
		let seen: { held: unknown[]; pid: number } | undefined;
		const commands: ShellCommands = {
			names: ["omp_tool"],
			handler: async request => {
				seen = { held: [...shell.heldProcesses()], pid: Number(request.argv[0]) };
				return { stdout: "", stderr: "", exitCode: 0 };
			},
		};
		const settled = Promise.withResolvers<void>();
		shell.onJobEvent((_error, event) => event.kind === "settled" && settled.resolve());
		const { jobs } = await shell.run({
			command: `${externalSleep(30)} & omp_tool $!`,
			observeJobs: true,
			jobLimit: 4,
			commands,
		});
		expect(seen?.held).toContainEqual(expect.objectContaining({ pid: seen?.pid, job: jobs[0].token }));
		expect(shell.cancelJob(jobs[0].token)).toBe(true);
		await settled.promise;
	});

	it("refuses to adopt as a service a process the host started, whether or not a shell holds it", async () => {
		const shell = newShell(host.connection);
		const pid = Number((await run(shell, `${externalSleep(30)} & echo $!`)).output.trim());
		const manager = new AsyncJobManager({});
		const controller = shellJobController(manager);
		try {
			// No shell of this controller reports it: only its ancestry names the host.
			expect(() => controller.prepareAdoption(pid, { ownerId: "Main" })).toThrow(/inside the OS sandbox/);
			expect(controller.prepareAdoption(process.pid, { ownerId: "Main" })).toBeUndefined();
		} finally {
			process.kill(pid);
			await manager.dispose();
		}
	});

	it("lets only pids that descend from a shell's own host reach a kill decision", async () => {
		const shell = newShell(host.connection);
		const { jobs } = await shell.run({
			command: `${externalSleep(30)} & echo started`,
			observeJobs: true,
			jobLimit: 4,
		});
		const [job] = jobs;
		const outside = Bun.spawn({ cmd: [process.execPath, "-e", "setTimeout(() => {}, 30000)"] });
		// A live, childless process as the scripted host's pid: the host gate passes, the ancestry walk decides.
		const decoy = Bun.spawn({ cmd: [process.execPath, "-e", "setTimeout(() => {}, 30000)"] });
		const hostile = await fakeShell(undefined, decoy.pid);
		try {
			expect(shell.ownedHeldProcesses()).toContainEqual(expect.objectContaining({ pid: job.pid, job: job.token }));
			// Its own pid, another host's descendant, this process and a process outside every host.
			const held = [decoy.pid, job.pid, process.pid, outside.pid].map(pid => ({ pid, detached: false }));
			hostile.send({ ev: "shell.held", shell: hostile.shellId, held });
			// The next run's reply follows the held push on the line: it has been handled once this settles.
			const next = await hostile.run();
			hostile.send(runReply(next.id, []));
			await next.result;
			expect(hostile.shell.heldProcesses()).toHaveLength(4);
			expect(hostile.shell.ownedHeldProcesses()).toEqual([{ pid: decoy.pid, detached: false, job: undefined }]);
		} finally {
			hostile.connection.kill("test done");
			outside.kill();
			decoy.kill();
			shell.cancelJob(job.token);
		}
	});

	it("keeps its host for a unit whose pipeline stage text is over 4 KiB", async () => {
		const own = await startPlainHost();
		try {
			const shell = newShell(own.connection);
			const stage = `{ : ${"a".repeat(5000)}; echo hi; ${externalSleep(1)}; }`;
			const command = `${stage} | cat & ${externalSleep(0.5)}; echo started`;
			const { jobs } = await shell.run({ command, observeJobs: true, jobLimit: 4 });
			expect(jobs).toHaveLength(1);
			expect(own.connection.closed).toBe(false);
		} finally {
			own.connection.kill("test done");
		}
	});
});

/** A sandboxed shell on a scripted host that answers its creation and its units' stream reads (with none). */
interface FakeShell {
	connection: SandboxHostConnection;
	shell: SandboxedShell;
	shellId: number;
	sent: object[];
	send(message: object): void;
	/** Starts an observed run; resolves with its request id once the host got it. */
	run(jobLimit?: number): Promise<{ id: number; result: Promise<ShellRunResult> }>;
}

/** `answer` gives the result of a request other than a run (default: null); `pid` is {@link fakeHost}'s. */
async function fakeShell(answer?: (request: { op: string }) => unknown, pid?: number): Promise<FakeShell> {
	const sent: { id?: number; op: string; shell?: number }[] = [];
	const created = Promise.withResolvers<number>();
	let runSent: ((id: number) => void) | undefined;
	const fake = fakeHost(request => {
		sent.push(request);
		if (request.op === "shell.create") created.resolve(request.shell!);
		if (request.op === "shell.run") runSent?.(request.id!);
		else if (request.id !== undefined) return { id: request.id, ok: true, result: answer?.(request) ?? null };
	}, pid);
	const connecting = SandboxHostConnection.connect(fake.child);
	fake.emit(JSON.stringify({ ev: "ready", version: SANDBOX_HOST_PROTOCOL_VERSION }));
	const connection = await connecting;
	const shell = newShell(connection);
	return {
		connection,
		shell,
		shellId: await created.promise,
		sent,
		send: message => fake.emit(JSON.stringify(message)),
		run: async (jobLimit = 8) => {
			const id = Promise.withResolvers<number>();
			runSent = id.resolve;
			const result = shell.run({ command: "jobs", observeJobs: true, jobLimit });
			return { id: await id.promise, result };
		},
	};
}

function unit(token: number, extra: object = {}): object {
	return { token, command: `unit ${token}`, detached: false, startedAt: Date.now(), streams: [], ...extra };
}

function settle(shell: number, token: number, status: number, children?: object[]): object {
	return {
		ev: "shell.job",
		shell,
		event: { token, kind: "settled", exit: { kind: "exited", status, endedAt: Date.now() }, children },
	};
}

function runReply(id: number, jobs: readonly object[]): object {
	const result = { exitCode: 0, cancelled: false, timedOut: false, exited: false, outputIncomplete: false };
	return { id, ok: true, result: { ...result, movedCwd: false, errexit: false, jobs } };
}

describe("sandboxed shell jobs (scripted host)", () => {
	let manager: AsyncJobManager;

	beforeEach(() => {
		manager = new AsyncJobManager({});
	});

	afterEach(async () => {
		manager.cancelAll();
		await manager.dispose();
	});

	function launch(lifecycle: ShellJobLaunch["lifecycle"] = "externalHost"): ShellJobLaunch {
		const timeout = { kind: "omitted" } as const;
		const context = { sessionId: "s", toolCallId: "call", cwd: process.cwd(), startedAt: Date.now() };
		return { ...context, manager, ownerId: "Main", timeout, strictScope: false, lifecycle };
	}

	/** Publishes the units of an observed run whose reply reports `jobs`, after the host sent `before`. */
	async function publish(host: FakeShell, jobs: object[], before: object[] = []) {
		const controller = shellJobController(manager);
		const started = launch();
		const admission = controller.admit(host.shell, started);
		const run = await host.run();
		for (const message of [...before, runReply(run.id, jobs)]) host.send(message);
		return controller.publish(host.shell, (await run.result).jobs, started, admission);
	}

	it("publishes a unit that settled before its run's reply as a finished job", async () => {
		const host = await fakeShell();
		const [job] = await publish(host, [unit(1)], [settle(host.shellId, 1, 0)]);
		const row = manager.getJob(job.id);
		await row?.promise;
		expect(row).toMatchObject({ status: "completed", resultText: "exit 0" });
		host.connection.kill("test done");
	});

	it("publishes a child whose settle arrived before the parent's settle that reports it", async () => {
		const host = await fakeShell();
		const [parent] = await publish(host, [unit(1)]);
		host.send(settle(host.shellId, 2, 3));
		host.send(settle(host.shellId, 1, 0, [unit(2, { parent: 1 })]));
		const row = manager.getJob(parent.id);
		await row?.promise;
		const child = manager.getAllJobs().find(job => job.id !== parent.id);
		expect(row?.resultText).toContain(`proc://${child?.id}`);
		await child?.promise;
		expect(child?.errorText).toBe("exit 3");
		host.connection.kill("test done");
	});

	it("drops a settle that arrives after its unit was released", async () => {
		const host = await fakeShell();
		const run = await host.run();
		host.send(runReply(run.id, [unit(1)]));
		await run.result;
		host.shell.releaseJob(1);
		// 63 early settles, the released unit's late one, then one more: parked, the late one would evict token 2's.
		for (let token = 2; token <= 64; token++) host.send(settle(host.shellId, token, 0));
		host.send(settle(host.shellId, 1, 0));
		host.send(settle(host.shellId, 65, 0));
		const next = await host.run();
		host.send(runReply(next.id, [unit(2)]));
		await next.result;
		expect(host.shell.jobExit(1)).toBeNull();
		expect(host.shell.jobExit(2)).toMatchObject({ kind: "exited", status: 0 });
		expect(host.sent).toContainEqual({ op: "shell.jobRelease", shell: host.shellId, token: 1 });
		host.connection.kill("test done");
	});

	it("releases the children a released unit's late settle reports", async () => {
		const host = await fakeShell();
		const run = await host.run();
		host.send(runReply(run.id, [unit(1)]));
		await run.result;
		host.shell.releaseJob(1);
		host.send(settle(host.shellId, 1, 0, [unit(2, { parent: 1 })]));
		const next = await host.run();
		host.send(runReply(next.id, []));
		await next.result;
		expect(host.sent).toContainEqual({ op: "shell.jobRelease", shell: host.shellId, token: 2 });
		host.connection.kill("test done");
	});

	it("fails a job as lost when its host retires while the run reporting it is in flight", async () => {
		const host = await fakeShell();
		const controller = shellJobController(manager);
		const started = launch();
		const admission = controller.admit(host.shell, started);
		const run = await host.run();
		host.connection.retire();
		host.send(runReply(run.id, [unit(1)]));
		const [job] = controller.publish(host.shell, (await run.result).jobs, started, admission);
		const row = manager.getJob(job.id);
		await row?.promise;
		expect(row).toMatchObject({ status: "failed", errorText: "lost: the shell ended" });
	});

	it("publishes a unit that exited before its run's reply as finished when the host retires meanwhile", async () => {
		const host = await fakeShell();
		const controller = shellJobController(manager);
		const started = launch();
		const admission = controller.admit(host.shell, started);
		const run = await host.run();
		host.connection.retire();
		host.send(settle(host.shellId, 1, 0));
		host.send(runReply(run.id, [unit(1)]));
		const [job] = controller.publish(host.shell, (await run.result).jobs, started, admission);
		const row = manager.getJob(job.id);
		await row?.promise;
		expect(row).toMatchObject({ status: "completed", resultText: "exit 0" });
	});

	it("fails a job as lost when its settle reports invalid children", async () => {
		const host = await fakeShell();
		const [job] = await publish(host, [unit(1)]);
		host.send(settle(host.shellId, 1, 0, [unit(1)]));
		const row = manager.getJob(job.id);
		await row?.promise;
		expect(host.connection.closed).toBe(true);
		expect(row).toMatchObject({ status: "failed", errorText: "lost: the shell ended" });
	});

	it("fails a live job as lost when its host dies", async () => {
		const host = await fakeShell();
		const [job] = await publish(host, [unit(1)]);
		host.connection.kill("host gone");
		const row = manager.getJob(job.id);
		await row?.promise;
		expect(row).toMatchObject({ status: "failed", errorText: "lost: the shell ended" });
	});

	it("cuts a unit's long stream text and drops held externals past the bound, keeping the host", async () => {
		const host = await fakeShell();
		const stream = { id: 0, kind: "output", producer: "x".repeat(5000), consumer: "y".repeat(5000), node: "z" };
		const counts = { total: 0, open: true, modified: 0, lines: 0, partial: false, firstKeptLine: 1, binary: false };
		const run = await host.run();
		host.send(runReply(run.id, [unit(1, { streams: [{ ...stream, ...counts }] })]));
		await run.result;
		const held = Array.from({ length: 4097 }, (_, index) => ({ pid: index + 2, detached: false }));
		host.send({ ev: "shell.held", shell: host.shellId, held });
		// The next run's reply follows the held push on the line: it has been handled once this settles.
		const next = await host.run();
		host.send(runReply(next.id, []));
		await next.result;
		const [listed] = host.shell.jobStreams(1)?.list() ?? [];
		expect(listed).toMatchObject({ producer: "x".repeat(4096), consumer: "y".repeat(4096), node: "z" });
		expect(host.shell.heldProcesses()).toHaveLength(4096);
		expect(host.connection.closed).toBe(false);
		host.connection.kill("test done");
	});

	it("kills the connection on a stream read with a line past its cut", async () => {
		let line = "abc";
		const host = await fakeShell(request =>
			request.op === "shell.jobLines"
				? {
						id: 0,
						from: 1,
						lines: [line],
						clipped: [],
						firstKeptLine: 1,
						total: 1,
						partial: false,
						open: true,
						binary: false,
					}
				: null,
		);
		const run = await host.run();
		host.send(runReply(run.id, [unit(1)]));
		await run.result;
		const streams = host.shell.jobStreams(1);
		expect((await streams?.readLines(0, { from: 1, max: 1, maxLineBytes: 3 }))?.lines).toEqual(["abc"]);
		line = "abcd";
		await expect(streams?.readLines(0, { from: 1, max: 1, maxLineBytes: 3 })).rejects.toThrow(/invalid job stream/);
		expect(host.connection.closed).toBe(true);
	});

	it("kills the connection on a job report over its limit or with a duplicate token, and on a bad held pid", async () => {
		for (const [limit, jobs] of [
			[1, [unit(1), unit(2)]],
			[2, [unit(1), unit(1)]],
		] as const) {
			const host = await fakeShell();
			const run = await host.run(limit);
			host.send(runReply(run.id, jobs));
			await expect(run.result).rejects.toThrow(/invalid job|duplicate job token/);
			expect(host.connection.closed).toBe(true);
		}
		const host = await fakeShell();
		host.send({ ev: "shell.held", shell: host.shellId, held: [{ pid: 1.5, detached: false }] });
		await host.connection.exited;
		expect(host.connection.closed).toBe(true);
	});

	it("evicts the oldest early settle past its bound without killing the connection", async () => {
		const host = await fakeShell();
		const run = await host.run();
		for (let token = 1; token <= 65; token++) host.send(settle(host.shellId, token, 0));
		host.send(runReply(run.id, [unit(1), unit(65)]));
		await run.result;
		expect(host.shell.jobExit(1)).toBeNull();
		expect(host.shell.jobExit(65)).toMatchObject({ kind: "exited", status: 0 });
		expect(host.connection.closed).toBe(false);
		host.connection.kill("test done");
	});

	it("refuses to adopt a contained job's pid as a service, in its call and once published", async () => {
		const controller = shellJobController(manager);
		const held = [{ pid: 4242, detached: false, job: 1 }];
		// The other side: an uncontained shell's unit is adoptable in its call.
		const native = { onJobEvent: () => {}, heldProcesses: () => held } as unknown as ShellJobHost;
		const nativeAdmission = controller.admit(native, launch("interactive"));
		expect(controller.prepareAdoption(4242, { ownerId: "Main" })).toBeInstanceOf(Function);
		nativeAdmission.release();
		const host = await fakeShell();
		const started = launch("interactive");
		const admission = controller.admit(host.shell, started);
		const run = await host.run();
		host.send({ ev: "shell.held", shell: host.shellId, held });
		host.send(runReply(run.id, [unit(1, { pid: 4242 })]));
		const { jobs } = await run.result;
		expect(() => controller.prepareAdoption(4242, { ownerId: "Main" })).toThrow(/inside the OS sandbox/);
		controller.publish(host.shell, jobs, started, admission);
		expect(() => controller.prepareAdoption(4242, { ownerId: "Main" })).toThrow(/inside the OS sandbox/);
		host.connection.kill("test done");
	});
});

describe("sandbox host connection", () => {
	it("refuses a host speaking another protocol version", async () => {
		const fake = fakeHost();
		const connecting = SandboxHostConnection.connect(fake.child);
		fake.emit(JSON.stringify({ ev: "ready", version: 999 }));
		await expect(connecting).rejects.toThrow(/speaks protocol 999/);
	});

	it("kills the connection and rejects in-flight calls on an invalid line", async () => {
		for (const garbage of [
			"not json",
			JSON.stringify({ ev: "shell.chunk" }),
			JSON.stringify({ ev: "shell.trace", id: 1, snapshot: 5 }),
			JSON.stringify(null),
		]) {
			const fake = fakeHost();
			const connecting = SandboxHostConnection.connect(fake.child);
			fake.emit(JSON.stringify({ ev: "ready", version: SANDBOX_HOST_PROTOCOL_VERSION }));
			const connection = await connecting;
			const pending = connection.request({ op: "shell.jobs", shell: 1 });
			fake.emit(garbage);
			await expect(pending).rejects.toThrow(/invalid message/);
			expect(connection.closed).toBe(true);
		}
	});

	it("answers a filesystem request of a run without a filesystem with ENOTSUP", async () => {
		const fake = fakeHost();
		const connecting = SandboxHostConnection.connect(fake.child);
		fake.emit(JSON.stringify({ ev: "ready", version: SANDBOX_HOST_PROTOCOL_VERSION }));
		const connection = await connecting;
		const requestSent = fake.nextWrite();
		void connection.request({ op: "shell.jobs", shell: 1 }).catch(() => {});
		await requestSent;
		const replySent = fake.nextWrite();
		fake.emit(JSON.stringify({ ev: "fs.request", id: 1, req: 7, request: { op: "metadata", path: "mem://x" } }));
		const reply = JSON.parse(await replySent);
		expect(reply).toMatchObject({ op: "fs.reply", req: 7, response: { error: { code: "ENOTSUP" } } });
		connection.kill("test done");
	});

	it("routes a shell's late changes to its current run, and drops an earlier run's late access", async () => {
		const fake = fakeHost();
		const connecting = SandboxHostConnection.connect(fake.child);
		fake.emit(JSON.stringify({ ev: "ready", version: SANDBOX_HOST_PROTOCOL_VERSION }));
		const connection = await connecting;
		const runs = ["first", "second"].map(file => listeningFilesystem(file));
		for (const { filesystem } of runs) {
			const run = { command: "true" };
			void connection
				.request({ op: "shell.run", shell: 5, run, trace: false, fs: null, commands: null }, { filesystem })
				.catch(() => {});
		}
		// Requests 1 and 2: the first run's program reports after the second run started.
		fake.emit(JSON.stringify({ ev: "fs.change", shell: 5, id: 1, change: { path: "late" } }));
		fake.emit(JSON.stringify({ ev: "fs.access", shell: 5, id: 1, access: "write" }));
		fake.emit(JSON.stringify({ ev: "fs.access", shell: 5, id: 2, access: "read" }));
		// Request 3's reply follows the events on the line, so they are dispatched once it settles.
		const jobs = connection.request({ op: "shell.jobs", shell: 5 });
		fake.emit(JSON.stringify({ id: 3, ok: true, result: 0 }));
		await jobs;
		expect(runs[0].changes).toEqual([]);
		expect(runs[1].changes).toEqual([{ path: "late" }]);
		expect(runs[0].access).toEqual([]);
		expect(runs[1].access).toEqual([ShellAccess.Read]);
		connection.kill("test done");
	});

	it("never runs a command cancelled while its host was starting", async () => {
		const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-sandbox-host-cancel-")));
		const marker = path.join(tmp, "ran");
		const starting = Promise.withResolvers<SandboxHostConnection>();
		const shell = new SandboxedShell(starting.promise, { options: {} });
		const running = shell.run({ command: `touch ${marker}` });
		const aborting = shell.abort();
		const { connection } = await startPlainHost();
		starting.resolve(connection);
		await aborting;
		expect((await running).cancelled).toBe(true);
		// One more round trip: had the run been sent, it would have finished before this one.
		expect(await new SandboxedShell(starting.promise, { options: {} }).run({ command: "true" })).toMatchObject({
			exitCode: 0,
		});
		expect(fs.existsSync(marker)).toBe(false);
		connection.kill("test done");
		fs.rmSync(tmp, { recursive: true, force: true });
	});
});

describe("sandbox host lifecycle", () => {
	it("ends its background jobs' processes when its parent goes away (stdin closes)", async () => {
		const { connection, child } = await startPlainHost();
		const pid = Number((await run(newShell(connection), `${externalSleep(300)} & echo $!`)).output.trim());
		expect(isAlive(pid)).toBe(true);
		// Not `retire()`: that kills the descendants from the parent side. Only the host's own shutdown runs here.
		child.stdin.end();
		expect(await child.exited).toBe(0);
		for (let i = 0; i < 40 && isAlive(pid); i++) await Bun.sleep(25);
		expect(isAlive(pid)).toBe(false);
	});

	for (const end of ["kill", "retire"] as const) {
		it(`ends a background job's process when the host is ${end === "kill" ? "killed" : "retired"}`, async () => {
			const { connection, child } = await startPlainHost();
			const shell = newShell(connection);
			const pid = Number((await run(shell, `${externalSleep(300)} & echo $!`)).output.trim());
			expect(isAlive(pid)).toBe(true);
			expect(await shell.liveBackgroundJobCount()).toBe(1);
			if (end === "kill") connection.kill("test done");
			else connection.retire();
			const exitCode = await child.exited;
			// A retired host exits on its own once stdin closes.
			if (end === "retire") {
				expect(exitCode).toBe(0);
				expect(connection.closed).toBe(true);
			}
			// The tree kill signals synchronously; reaping by init may lag a moment.
			for (let i = 0; i < 40 && isAlive(pid); i++) await Bun.sleep(25);
			expect(isAlive(pid)).toBe(false);
		});
	}

	it("rejects an in-flight run when the host is killed", async () => {
		const { connection, child } = await startPlainHost();
		const shell = newShell(connection);
		const running = startRun(shell, "echo go; sleep 30");
		await running.started;
		child.kill("SIGKILL");
		await expect(running.result).rejects.toThrow(/Sandbox host exited unexpectedly/);
		// Later calls on the dead host fail the same way instead of hanging.
		await expect(run(shell, "echo late")).rejects.toThrow(/Sandbox host exited unexpectedly/);
	});

	// Windows has no SIGSTOP to freeze the host with.
	it.skipIf(process.platform === "win32")(
		"kills a host that does not stop an aborted command",
		async () => {
			const { connection, child } = await startPlainHost();
			const shell = newShell(connection);
			const running = startRun(shell, "echo go; sleep 30");
			await running.started;
			// A stopped host cannot answer: the abort's settle grace (real time, in the client) runs out.
			child.kill("SIGSTOP");
			await shell.abort();
			await expect(running.result).rejects.toThrow(/did not stop the aborted command/);
			expect(connection.closed).toBe(true);
			// The kill ends the frozen host itself: a signal it could hold pending would leave it running
			// after its parent is gone, its stdin never read.
			await child.exited;
			expect(child.signalCode).toBe("SIGKILL");
		},
		{ timeout: 20_000 },
	);
});
