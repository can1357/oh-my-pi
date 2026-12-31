import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { BiomeClient, type LinterCliLimits, linterTreePids, runLinterCli } from "../src/lsp/clients/biome-client";
import { SwiftLintClient } from "../src/lsp/clients/swiftlint-client";
import { getDiagnosticsForFile } from "../src/lsp/diagnostics";
import type { Diagnostic, ServerConfig } from "../src/lsp/types";
import { writeFakeExecutable } from "./helpers/fake-executable";

const repoRoot = path.resolve(import.meta.dir, "../../..");

function resolveRepoBiome(): string | null {
	const platformPackages: Partial<Record<NodeJS.Platform, Partial<Record<NodeJS.Architecture, string[]>>>> = {
		darwin: { arm64: ["cli-darwin-arm64"], x64: ["cli-darwin-x64"] },
		linux: { arm64: ["cli-linux-arm64", "cli-linux-arm64-musl"], x64: ["cli-linux-x64", "cli-linux-x64-musl"] },
		win32: { arm64: ["cli-win32-arm64"], x64: ["cli-win32-x64"] },
	};
	const executable = process.platform === "win32" ? "biome.exe" : "biome";
	for (const packageName of platformPackages[process.platform]?.[process.arch] ?? []) {
		try {
			return Bun.resolveSync(`@biomejs/${packageName}/${executable}`, repoRoot);
		} catch {}
	}
	return Bun.which("biome");
}

const repoBiome = resolveRepoBiome();
let tmp: TempDir;
let dir: string;

beforeEach(() => {
	tmp = TempDir.createSync("omp-biome-client-test-");
	dir = fs.realpathSync(tmp.path());
	// The test directory is a Biome project, so a client runs Biome there.
	fs.writeFileSync(path.join(dir, "biome.json"), "{}\n");
});
afterEach(() => tmp.remove());

/** A client without root markers, run from the test's directory with the runner's bounds set to `limits`. */
const client = (command: string, limits?: LinterCliLimits) =>
	new BiomeClient({ command: "biome", fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command }, dir, limits);

describe("BiomeClient format", () => {
	test("formats the supplied content instead of stale on-disk content", async () => {
		const target = path.join(dir, "example.ts");
		const unformatted = "export const value:number=1\n";
		const formatted = "export const value: number = 1;\n";
		await Bun.write(target, "export const stale = true;\n");
		const command = writeFakeExecutable(
			dir,
			"biome",
			`import * as fs from "node:fs";
const [command, flag, target] = process.argv.slice(2);
if (command !== "format" || flag !== "--write" || target !== ${JSON.stringify(target)}) process.exit(7);
if (fs.readFileSync(target, "utf8") !== ${JSON.stringify(unformatted)}) process.exit(9);
fs.writeFileSync(target, ${JSON.stringify(formatted)});
`,
		);
		expect(await client(command).format(target, unformatted)).toBe(formatted);
		expect(await Bun.file(target).text()).toBe(formatted);
	});

	test("returns the original content when Biome fails", async () => {
		const command = writeFakeExecutable(dir, "biome-failure", "process.exit(1);\n");
		const content = "export const value = 1;\n";
		expect(await client(command).format(path.join(dir, "example.ts"), content)).toBe(content);
	});

	test.skipIf(repoBiome === null)("honors config includes with a real Biome", async () => {
		await Bun.write(
			path.join(dir, "biome.json"),
			JSON.stringify({ formatter: { enabled: true }, files: { includes: ["src/**/*.ts"] } }),
		);
		const results: string[] = [];
		for (const file of ["src/configured.ts", "excluded/excluded.ts"]) {
			await Bun.write(path.join(dir, file), "export const v:number=1\n");
			results.push(await client(repoBiome!).format(path.join(dir, file), "export const v:number=1\n"));
		}
		expect(results).toEqual(["export const v: number = 1;\n", "export const v:number=1\n"]);
	});
});

describe("BiomeClient lint", () => {
	test("cancels a hung Biome process when diagnostics are aborted", async () => {
		const command = writeFakeExecutable(dir, "biome-hang", "setInterval(() => {}, 60_000);\n");
		await Bun.write(path.join(dir, "example.ts"), "export const value = 1;\n");
		const started = Date.now();
		await expect(client(command).lint(path.join(dir, "example.ts"), AbortSignal.timeout(50))).rejects.toBeDefined();
		expect(Date.now() - started).toBeLessThan(2_000);
	}, 5_000);

	test.skipIf(repoBiome === null)("maps Biome 2.x --reporter=json diagnostics to 0-indexed LSP ranges", async () => {
		await Bun.write(
			path.join(dir, "biome.json"),
			JSON.stringify({ linter: { enabled: true, rules: { recommended: true } } }),
		);
		await Bun.write(path.join(dir, "lint-me.ts"), "const x: number = 1;\nif (x == 2) {\n}\n");
		await Bun.write(path.join(dir, "clean.ts"), "export const value = 1;\n");

		const diagnostics = await client(repoBiome!).lint(path.join(dir, "lint-me.ts"));
		expect(diagnostics?.find(d => d.code === "lint/suspicious/noDoubleEquals")).toMatchObject({
			source: "biome",
			severity: 1,
			message: expect.stringContaining("=="),
			range: { start: { line: 1, character: 6 }, end: { line: 1, character: 8 } },
		});
		expect(await client(repoBiome!).lint(path.join(dir, "clean.ts"))).toEqual([]);
	});
});

// =============================================================================
// Bounds and project roots, against stand-in Biome executables
// =============================================================================

/** Pid files of stand-in processes; whatever a test leaves running is killed after it. */
let pidFiles: string[];

function readPid(file: string): number | undefined {
	try {
		const pid = Number.parseInt(fs.readFileSync(file, "utf8"), 10);
		return pid > 0 ? pid : undefined;
	} catch {
		return undefined;
	}
}

/** Whether `pid` is a live process: it exists and, on Linux, is not a zombie waiting for its reaper. */
function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	if (process.platform !== "linux") return true;
	try {
		const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat[stat.lastIndexOf(")") + 2] !== "Z";
	} catch {
		return false;
	}
}

// These helpers watch real stand-in processes that the code under test spawns and kills. Their lifetimes run on the
// OS clock, so fake timers cannot drive them; each wait polls for its condition and only bounds how long it waits.
async function waitUntil(condition: () => boolean, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (!condition()) {
		if (Date.now() >= deadline) return false;
		await Bun.sleep(25);
	}
	return true;
}

async function waitForPid(file: string, ms = 15_000): Promise<number> {
	await waitUntil(() => readPid(file) !== undefined, ms);
	const pid = readPid(file);
	if (pid === undefined) throw new Error(`no pid in ${file} after ${ms}ms`);
	return pid;
}

type Outcome<T> = { status: "fulfilled"; value: T } | { status: "rejected"; reason: unknown } | { status: "pending" };

/** How `promise` stands `ms` after this call: settled, or still pending. */
function settleWithin<T>(promise: Promise<T>, ms: number): Promise<Outcome<T>> {
	return Promise.race([
		promise.then(
			(value): Outcome<T> => ({ status: "fulfilled", value }),
			(reason): Outcome<T> => ({ status: "rejected", reason }),
		),
		Bun.sleep(ms).then((): Outcome<T> => ({ status: "pending" })),
	]);
}

const MiB = 1024 * 1024;

/** Child source: print one complete Biome report naming the linted file (the last argument). */
const PRINT_REPORT = `process.stdout.write(JSON.stringify({ diagnostics: [{
	category: "lint/suspicious/noDoubleEquals",
	severity: "error",
	message: "stand-in diagnostic",
	location: { path: process.argv[process.argv.length - 1], start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
}] }));
`;
/** Child source: survive SIGTERM, as a process that traps it or is stuck in the kernel does. */
const IGNORE_TERM = `process.on("SIGTERM", () => {});\n`;
/** Child source: never exit. */
const HANG = "setInterval(() => {}, 60_000);\n";
/** Child source: grow resident memory by 8 MiB every 20 ms up to 768 MiB, then print a report and idle. */
const ALLOCATE_THEN_REPORT = `const held = [];
const grow = setInterval(() => {
	if (held.length < 96) return held.push(Buffer.alloc(8 * 1024 * 1024, 1));
	clearInterval(grow);
	${PRINT_REPORT.trim()}
}, 20);
setInterval(() => {}, 60_000);
`;

/**
 * A stand-in for npm's `biome` wrapper (`@biomejs/biome/bin/biome`): it starts `childSource` as a child with
 * inherited stdio and waits for it, as the wrapper's `spawnSync` runs the native binary. With `orphan`, the wrapper
 * exits once the child has started instead, and the kernel moves the child out of its tree. Each process writes its
 * pid to `<name>.wrapper.pid` / `<name>.child.pid`.
 */
function writeWrappedBiome(name: string, childSource: string, { orphan = false } = {}) {
	const childScript = path.join(dir, `${name}.child.js`);
	const childPidFile = path.join(dir, `${name}.child.pid`);
	const wrapperPidFile = path.join(dir, `${name}.wrapper.pid`);
	pidFiles.push(childPidFile, wrapperPidFile);
	fs.writeFileSync(
		childScript,
		`require("node:fs").writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));\n${childSource}`,
	);
	const argv = `[${JSON.stringify(childScript)}, ...process.argv.slice(2)]`;
	const start = orphan
		? `require("node:child_process").spawn(process.execPath, ${argv}, { stdio: "inherit" }).unref();\n`
		: `const result = require("node:child_process").spawnSync(process.execPath, ${argv}, { stdio: "inherit" });
process.exitCode = result.status ?? 1;
`;
	const command = writeFakeExecutable(
		dir,
		name,
		`require("node:fs").writeFileSync(${JSON.stringify(wrapperPidFile)}, String(process.pid));\n${start}`,
	);
	return { command, childPidFile, wrapperPidFile };
}

/** A stand-in CLI that writes its pid to `<name>.pid` and then runs `source`. */
function writeRecordedFake(name: string, source: string): { command: string; pidFile: string } {
	const pidFile = path.join(dir, `${name}.pid`);
	pidFiles.push(pidFile);
	const command = writeFakeExecutable(
		dir,
		name,
		`require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n${source}`,
	);
	return { command, pidFile };
}

async function writeTarget(name = "example.ts"): Promise<string> {
	const target = path.join(dir, name);
	await Bun.write(target, "export const value = 1;\n");
	return target;
}

describe("BiomeClient against stand-in executables", () => {
	beforeEach(() => {
		pidFiles = [];
	});
	afterEach(() => {
		for (const file of pidFiles) {
			const pid = readPid(file);
			if (pid !== undefined && isRunning(pid)) process.kill(pid, "SIGKILL");
		}
	});

	describe.skipIf(process.platform === "win32")("bounds on the Biome process tree", () => {
		test("an aborted lint ends every process Biome started, a child that ignores SIGTERM included", async () => {
			const { command, childPidFile, wrapperPidFile } = writeWrappedBiome("biome-wrapped-hang", IGNORE_TERM + HANG);
			const controller = new AbortController();
			const linting = client(command).lint(await writeTarget(), controller.signal);
			const child = await waitForPid(childPidFile);
			const wrapper = await waitForPid(wrapperPidFile);

			controller.abort(new Error("the caller ended"));
			const outcome = await settleWithin(linting, 10_000);

			expect(await waitUntil(() => !isRunning(child) && !isRunning(wrapper), 5_000)).toBe(true);
			expect(outcome.status).toBe("rejected");
		}, 40_000);

		/** Run `body` with every native process handle failing, as on a kernel without pidfd. */
		async function withoutProcessHandles(body: () => Promise<void>): Promise<void> {
			const fromPid = spyOn(Process, "fromPid").mockImplementation(() => {
				throw new Error("pidfd_open: ENOSYS");
			});
			try {
				await body();
			} finally {
				fromPid.mockRestore();
			}
		}

		test.skipIf(process.platform !== "linux")(
			"without process handles, an aborted lint still ends a child that ignores SIGTERM",
			() =>
				withoutProcessHandles(async () => {
					const { command, childPidFile } = writeWrappedBiome("biome-no-handle-hang", IGNORE_TERM + HANG);
					const controller = new AbortController();
					const linting = client(command).lint(await writeTarget(), controller.signal);
					const child = await waitForPid(childPidFile);

					controller.abort(new Error("the caller ended"));
					const outcome = await settleWithin(linting, 10_000);

					expect(outcome.status).toBe("rejected");
					expect(await waitUntil(() => !isRunning(child), 5_000)).toBe(true);
				}),
			40_000,
		);

		test.skipIf(process.platform !== "linux")(
			"without process handles, the memory cap still ends the tree",
			() =>
				withoutProcessHandles(async () => {
					const { command, childPidFile } = writeWrappedBiome("biome-no-handle-allocate", ALLOCATE_THEN_REPORT);

					const outcome = await settleWithin(
						client(command, { maxRssBytes: 128 * MiB, timeoutMs: 10_000 }).lint(await writeTarget()),
						15_000,
					);
					const child = await waitForPid(childPidFile, 0);

					expect(outcome).toMatchObject({
						status: "rejected",
						reason: { message: expect.stringContaining("memory cap") },
					});
					expect(await waitUntil(() => !isRunning(child), 5_000)).toBe(true);
				}),
			40_000,
		);

		/**
		 * A stand-in wrapper that starts a child in a new session (it leaves the wrapper's process group), which ignores
		 * SIGTERM, and waits for it.
		 */
		function writeNewSessionBiome(name: string): { command: string; childPidFile: string } {
			const childScript = path.join(dir, `${name}.child.js`);
			const childPidFile = path.join(dir, `${name}.child.pid`);
			pidFiles.push(childPidFile);
			fs.writeFileSync(
				childScript,
				`require("node:fs").writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));\n${IGNORE_TERM}${HANG}`,
			);
			const command = writeFakeExecutable(
				dir,
				name,
				`const child = require("node:child_process").spawn(process.execPath, [${JSON.stringify(childScript)}], { stdio: "inherit", detached: true });
child.on("exit", code => process.exit(code ?? 1));
`,
			);
			return { command, childPidFile };
		}

		test.skipIf(process.platform !== "linux")(
			"without process handles, an aborted lint ends a child that started a new session and ignores SIGTERM",
			() =>
				withoutProcessHandles(async () => {
					const { command, childPidFile } = writeNewSessionBiome("biome-no-handle-session-abort");
					const controller = new AbortController();
					const linting = client(command).lint(await writeTarget(), controller.signal);
					const child = await waitForPid(childPidFile);

					controller.abort(new Error("the caller ended"));
					const outcome = await settleWithin(linting, 10_000);

					expect(outcome.status).toBe("rejected");
					expect(await waitUntil(() => !isRunning(child), 5_000)).toBe(true);
				}),
			40_000,
		);

		test.skipIf(process.platform !== "linux")(
			"without process handles, the time limit ends a child that started a new session and ignores SIGTERM",
			() =>
				withoutProcessHandles(async () => {
					const { command, childPidFile } = writeNewSessionBiome("biome-no-handle-session-timeout");
					const linting = client(command, { timeoutMs: 2_000 }).lint(await writeTarget());
					const child = await waitForPid(childPidFile);

					const outcome = await settleWithin(linting, 10_000);

					expect(outcome).toMatchObject({
						status: "rejected",
						reason: { message: expect.stringContaining("time limit") },
					});
					expect(await waitUntil(() => !isRunning(child), 5_000)).toBe(true);
				}),
			40_000,
		);

		/** Block this thread until `ready` holds, for up to `ms`; a /proc spy cannot await. */
		function blockUntil(ready: () => boolean, ms: number): boolean {
			const pause = new Int32Array(new SharedArrayBuffer(4));
			const deadline = Date.now() + ms;
			while (!ready()) {
				if (Date.now() >= deadline) return false;
				Atomics.wait(pause, 0, 0, 2);
			}
			return true;
		}

		test.skipIf(process.platform !== "linux")(
			"without process handles, an abort ends a child its parent hands to the subreaper while the kill walks the tree",
			() =>
				withoutProcessHandles(async () => {
					const childScript = path.join(dir, "handed-on.child.js");
					const childPidFile = path.join(dir, "handed-on.child.pid");
					const wrapperPidFile = path.join(dir, "handed-on.wrapper.pid");
					const exitNow = path.join(dir, "handed-on.exit");
					pidFiles.push(childPidFile, wrapperPidFile);
					fs.writeFileSync(
						childScript,
						`require("node:fs").writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));\n${IGNORE_TERM}${HANG}`,
					);
					// Starts a child in a new session, then exits on request without waiting for it.
					const command = writeFakeExecutable(
						dir,
						"biome-hands-on",
						`const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(wrapperPidFile)}, String(process.pid));
require("node:child_process").spawn(process.execPath, [${JSON.stringify(childScript)}], { stdio: "inherit", detached: true });
setInterval(() => { if (fs.existsSync(${JSON.stringify(exitNow)})) process.exit(0); }, 2);
`,
					);
					const controller = new AbortController();
					const linting = client(command).lint(await writeTarget(), controller.signal);
					const child = await waitForPid(childPidFile);
					const wrapper = await waitForPid(wrapperPidFile);
					const parentOf = (pid: number) => {
						try {
							const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
							return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
						} catch {
							return undefined;
						}
					};
					const subreaper = parentOf(wrapper);
					// The kill reads the wrapper's tasks after it read the subreaper's children: the wrapper exits right
					// then, and its child moves to the subreaper behind the walk.
					const readdir = fs.readdirSync;
					let handedOn = false;
					const spy = spyOn(fs, "readdirSync").mockImplementation(((target: fs.PathLike, options?: unknown) => {
						if (!handedOn && target === `/proc/${wrapper}/task`) {
							handedOn = true;
							fs.writeFileSync(exitNow, "");
							blockUntil(() => parentOf(child) === subreaper, 3_000);
						}
						return readdir(target, options as undefined);
					}) as typeof fs.readdirSync);
					try {
						controller.abort(new Error("the caller ended"));
					} finally {
						spy.mockRestore();
					}
					const outcome = await settleWithin(linting, 10_000);

					expect(handedOn).toBe(true);
					expect(outcome.status).toBe("rejected");
					expect(await waitUntil(() => !isRunning(child), 5_000)).toBe(true);
				}),
			40_000,
		);

		test("a linter run whose caller aborted before it started starts no process", async () => {
			const command = writeFakeExecutable(dir, "biome-never", HANG);
			const reason = new Error("the caller ended");
			const spawnSpy = spyOn(Bun, "spawn");
			try {
				const outcome = await settleWithin(runLinterCli(command, [], dir, AbortSignal.abort(reason)), 5_000);

				expect(outcome).toEqual({ status: "rejected", reason });
				expect(spawnSpy).not.toHaveBeenCalled();
			} finally {
				spawnSpy.mockRestore();
			}
		});

		const PYTHON = Bun.which("python3");

		/** Whether a thread of `pid` still runs; a leader that exited shows as a zombie while its other threads run. */
		function threadsRun(pid: number): boolean {
			let tasks: string[];
			try {
				tasks = fs.readdirSync(`/proc/${pid}/task`);
			} catch {
				return false;
			}
			return tasks.some(tid => {
				try {
					const stat = fs.readFileSync(`/proc/${pid}/task/${tid}/stat`, "utf8");
					return !"ZX".includes(stat[stat.lastIndexOf(")") + 2]);
				} catch {
					return false;
				}
			});
		}

		/**
		 * A Python stand-in that leaves the run's process group for a session of its own, writes its pid, and writes to
		 * `beat` every 20 ms. With `leader: "exits"` the beat runs on a second thread, which waits until the main thread
		 * has exited (pthread_exit): the process then shows as a zombie while that thread runs. `holdBytes` is held on
		 * that thread, from then on.
		 */
		function writePythonStandIn(
			name: string,
			options: { leader: "runs" | "exits"; holdBytes?: number },
		): { command: string; pidFile: string; beat: string } {
			const pidFile = path.join(dir, `${name}.pid`);
			const beat = path.join(dir, `${name}.beat`);
			const command = path.join(dir, name);
			fs.writeFileSync(
				command,
				`#!${PYTHON}
import ctypes, os, threading, time
try:
    os.setsid()
except PermissionError:
    if os.fork():
        os._exit(0)
    os.setsid()
def leader_exited():
    with open(f"/proc/{os.getpid()}/stat") as stat:
        fields = stat.read()
    return fields[fields.rindex(")") + 2] == "Z"
def work():
    # With the main thread exiting, start once it has: what this thread does then is all the process does.
    while ${options.leader === "exits" ? "True" : "False"} and not leader_exited():
        time.sleep(0.005)
    held = b"\\x01" * ${options.holdBytes ?? 0}
    with open(${JSON.stringify(beat)}, "a") as out:
        while True:
            out.write(".")
            out.flush()
            time.sleep(0.02)
open(${JSON.stringify(pidFile)}, "w").write(str(os.getpid()))
${options.leader === "exits" ? "threading.Thread(target=work).start()\nctypes.CDLL(None).pthread_exit(None)" : "work()"}
`,
				{ mode: 0o755 },
			);
			return { command, pidFile, beat };
		}

		test.skipIf(process.platform !== "linux" || !PYTHON)(
			"without process handles, an abort ends a CLI whose main thread exited while another thread runs",
			() =>
				withoutProcessHandles(async () => {
					const { command, pidFile } = writePythonStandIn("biome-leader-exits", { leader: "exits" });
					const controller = new AbortController();
					const linting = client(command).lint(await writeTarget(), controller.signal);
					const pid = await waitForPid(pidFile);
					try {
						expect(await waitUntil(() => !isRunning(pid) && threadsRun(pid), 5_000)).toBe(true);

						controller.abort(new Error("the caller ended"));
						const outcome = await settleWithin(linting, 10_000);

						expect(outcome.status).toBe("rejected");
						expect(await waitUntil(() => !threadsRun(pid), 5_000)).toBe(true);
					} finally {
						try {
							process.kill(pid, "SIGKILL");
						} catch {}
					}
				}),
			40_000,
		);

		test.skipIf(process.platform !== "linux" || !PYTHON)(
			"the memory cap counts the memory of a CLI whose main thread exited while another thread holds it",
			async () => {
				const { command, pidFile } = writePythonStandIn("biome-leader-exits-holds", {
					leader: "exits",
					holdBytes: 256 * MiB,
				});
				const linting = client(command, { maxRssBytes: 128 * MiB, timeoutMs: 15_000 }).lint(await writeTarget());
				const pid = await waitForPid(pidFile);
				try {
					const outcome = await settleWithin(linting, 20_000);

					expect(outcome.status).toBe("rejected");
					expect(outcome.status === "rejected" && outcome.reason).toMatchObject({
						name: "LinterBoundError",
						exceeded: "memory",
					});
					expect(await waitUntil(() => !threadsRun(pid), 5_000)).toBe(true);
				} finally {
					try {
						process.kill(pid, "SIGKILL");
					} catch {}
				}
			},
			40_000,
		);

		test.skipIf(process.platform !== "linux" || !PYTHON)(
			"without process handles, an abort while the run starts leaves no CLI running after the lint has settled",
			() =>
				withoutProcessHandles(async () => {
					const { command, pidFile } = writePythonStandIn("biome-late-start", { leader: "runs" });
					pidFiles.push(pidFile);
					const gate = path.join(dir, "late-start.gate");
					const spawn = Bun.spawn.bind(Bun);
					let subreaper: number | undefined;
					// Holds the subreaper before it starts the CLI, until the gate file exists.
					const spawnSpy = spyOn(Bun, "spawn").mockImplementation(((
						argv: string[],
						options?: { env?: Record<string, string> },
					) => {
						if (Array.isArray(argv) && options?.env?.OMP_PTREE_SUBREAPER_COMMAND) {
							const gated = `while (!(await Bun.file(${JSON.stringify(gate)}).exists())) await Bun.sleep(2);\n${argv[2]}`;
							const held = spawn([argv[0], argv[1], gated, ...argv.slice(3)], options as never);
							subreaper = held.pid;
							return held;
						}
						return spawn(argv as never, options as never);
					}) as typeof Bun.spawn);
					// The group signal that ends the run's process group lets the subreaper go first: the CLI starts a
					// session of its own before that signal lands.
					const kill = process.kill.bind(process);
					const killSpy = spyOn(process, "kill").mockImplementation(((
						pid: number,
						signal?: NodeJS.Signals | number,
					) => {
						if (subreaper !== undefined && pid === -subreaper && !fs.existsSync(gate)) {
							fs.writeFileSync(gate, "");
							blockUntil(() => readPid(pidFile) !== undefined, 1_500);
						}
						return kill(pid, signal);
					}) as typeof process.kill);
					let outcome: Outcome<unknown>;
					try {
						const controller = new AbortController();
						const linting = client(command).lint(await writeTarget(), controller.signal);
						expect(await waitUntil(() => subreaper !== undefined, 5_000)).toBe(true);
						controller.abort(new Error("the caller ended"));
						outcome = await settleWithin(linting, 10_000);
					} finally {
						killSpy.mockRestore();
						spawnSpy.mockRestore();
					}
					fs.writeFileSync(gate, "");
					await Bun.sleep(500);
					const cli = readPid(pidFile);

					expect(outcome.status).toBe("rejected");
					expect(cli !== undefined && isRunning(cli)).toBe(false);
				}),
			40_000,
		);

		test.skipIf(process.platform !== "linux")(
			"the walk of a process tree finds the same processes with and without the kernel's child lists",
			async () => {
				const { command, childPidFile, wrapperPidFile } = writeWrappedBiome("biome-walked", HANG);
				const run = Bun.spawn([command], { stdout: "ignore", stderr: "ignore" });
				try {
					const child = await waitForPid(childPidFile);
					const wrapper = await waitForPid(wrapperPidFile);

					const listed = linterTreePids(run.pid, true);
					const scanned = linterTreePids(run.pid, false);

					expect(listed).toEqual(expect.arrayContaining([run.pid, wrapper, child]));
					expect(new Set(scanned)).toEqual(new Set(listed));
				} finally {
					run.kill("SIGKILL");
				}
			},
			40_000,
		);

		test("an aborted lint ends a process Biome started whose parent already exited", async () => {
			const { command, childPidFile, wrapperPidFile } = writeWrappedBiome(
				"biome-orphaning-hang",
				IGNORE_TERM + HANG,
				{
					orphan: true,
				},
			);
			const controller = new AbortController();
			const linting = client(command).lint(await writeTarget(), controller.signal);
			const child = await waitForPid(childPidFile);
			const wrapper = await waitForPid(wrapperPidFile);
			expect(await waitUntil(() => !isRunning(wrapper), 10_000)).toBe(true);

			controller.abort(new Error("the caller ended"));
			const outcome = await settleWithin(linting, 10_000);

			expect(await waitUntil(() => !isRunning(child), 5_000)).toBe(true);
			expect(outcome.status).toBe("rejected");
		}, 40_000);

		test("the time limit ends a lint whose caller never aborts: the lint fails and no process of the tree survives", async () => {
			const { command, childPidFile, wrapperPidFile } = writeWrappedBiome(
				"biome-wrapped-timeout",
				IGNORE_TERM + PRINT_REPORT + HANG,
			);
			const linting = client(command, { timeoutMs: 3_000 }).lint(await writeTarget());
			const child = await waitForPid(childPidFile);
			const wrapper = await waitForPid(wrapperPidFile);

			const outcome = await settleWithin(linting, 15_000);

			expect(outcome).toMatchObject({
				status: "rejected",
				reason: expect.objectContaining({ message: expect.stringContaining("time limit") }),
			});
			expect(await waitUntil(() => !isRunning(child) && !isRunning(wrapper), 5_000)).toBe(true);
		}, 40_000);

		test("a lint whose caller grants a longer budget than the runner's own runs to that budget", async () => {
			const { command } = writeRecordedFake("biome-slow", `setTimeout(() => {\n${PRINT_REPORT}}, 2_500);\n`);
			const linting = client(command, { timeoutMs: 1_000 }).lint(await writeTarget(), undefined, 8_000);

			const outcome = await settleWithin(linting, 15_000);

			expect(outcome).toMatchObject({ status: "fulfilled", value: [{ message: "stand-in diagnostic" }] });
		}, 40_000);

		test("a lint whose CLI exits while a process it started lives on fails at the time limit, leaving no process behind", async () => {
			const childScript = path.join(dir, "straggler.child.js");
			const childPidFile = path.join(dir, "straggler.child.pid");
			pidFiles.push(childPidFile);
			fs.writeFileSync(childScript, IGNORE_TERM + HANG);
			// The CLI records its child's pid itself: a kill can come before the child runs any code of its own.
			const { command } = writeRecordedFake(
				"biome-straggler",
				`const child = require("node:child_process").spawn(process.execPath, [${JSON.stringify(childScript)}], { stdio: "ignore" });
require("node:fs").writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
child.unref();
${PRINT_REPORT}`,
			);

			const outcome = await settleWithin(client(command, { timeoutMs: 3_000 }).lint(await writeTarget()), 15_000);
			const child = await waitForPid(childPidFile, 0);

			// The run is not over while a process of its tree lives: its output may be incomplete.
			expect(outcome).toMatchObject({
				status: "rejected",
				reason: expect.objectContaining({ message: expect.stringContaining("time limit") }),
			});
			expect(await waitUntil(() => !isRunning(child), 1_000)).toBe(true);
		}, 40_000);

		test("the time limit ends a format whose Biome never exits, keeping the content", async () => {
			const { command, childPidFile, wrapperPidFile } = writeWrappedBiome(
				"biome-wrapped-format",
				IGNORE_TERM + HANG,
			);
			const content = "export const value = 1;\n";
			const formatting = client(command, { timeoutMs: 3_000 }).format(path.join(dir, "example.ts"), content);
			const child = await waitForPid(childPidFile);
			const wrapper = await waitForPid(wrapperPidFile);

			const outcome = await settleWithin(formatting, 15_000);

			expect(outcome).toEqual({ status: "fulfilled", value: content });
			expect(await waitUntil(() => !isRunning(child) && !isRunning(wrapper), 5_000)).toBe(true);
		}, 40_000);

		test("an aborted format ends every process Biome started, and the format rejects", async () => {
			const { command, childPidFile, wrapperPidFile } = writeWrappedBiome(
				"biome-wrapped-format-abort",
				IGNORE_TERM + HANG,
			);
			const controller = new AbortController();
			const formatting = client(command, { timeoutMs: 30_000 }).format(
				path.join(dir, "example.ts"),
				"export const value = 1;\n",
				controller.signal,
			);
			const child = await waitForPid(childPidFile);
			const wrapper = await waitForPid(wrapperPidFile);

			controller.abort(new Error("the caller ended"));
			const outcome = await settleWithin(formatting, 10_000);

			expect(outcome.status).toBe("rejected");
			expect(await waitUntil(() => !isRunning(child) && !isRunning(wrapper), 5_000)).toBe(true);
		}, 40_000);

		test("the exit of the process that runs the lint ends Biome's tree", async () => {
			const { command, childPidFile, wrapperPidFile } = writeWrappedBiome("biome-wrapped-exit", IGNORE_TERM + HANG);
			const host = path.join(dir, "exit-mid-lint.ts");
			fs.writeFileSync(
				host,
				`import * as fs from "node:fs";
import { BiomeClient } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/lsp/clients/biome-client"))};
const [command, target, cwd, childPidFile] = process.argv.slice(2);
void new BiomeClient({ command: "biome", fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command }, cwd).lint(target);
while (!/^[0-9]+$/.test(fs.existsSync(childPidFile) ? fs.readFileSync(childPidFile, "utf8") : "")) await Bun.sleep(25);
process.exit(0);
`,
			);
			const run = Bun.spawn([process.execPath, host, command, await writeTarget(), dir, childPidFile], {
				stdout: "ignore",
				stderr: "pipe",
			});
			const exit = await settleWithin(run.exited, 20_000);
			if (exit.status === "pending") run.kill("SIGKILL");
			const stderr = await new Response(run.stderr).text();
			const child = await waitForPid(childPidFile, 0);
			const wrapper = await waitForPid(wrapperPidFile, 0);

			expect(exit, stderr).toEqual({ status: "fulfilled", value: 0 });
			expect(await waitUntil(() => !isRunning(child) && !isRunning(wrapper), 5_000)).toBe(true);
		}, 40_000);

		test.skipIf(process.platform !== "linux")(
			"a Biome tree that outgrows the memory cap is ended whole, and the lint fails with one warning",
			async () => {
				const warn = spyOn(logger, "warn").mockImplementation(() => {});
				try {
					const { command, childPidFile, wrapperPidFile } = writeWrappedBiome(
						"biome-wrapped-allocate",
						IGNORE_TERM + ALLOCATE_THEN_REPORT,
					);
					const linting = client(command, { maxRssBytes: 256 * MiB }).lint(await writeTarget());
					const child = await waitForPid(childPidFile);
					const wrapper = await waitForPid(wrapperPidFile);

					const outcome = await settleWithin(linting, 20_000);

					expect(outcome).toMatchObject({
						status: "rejected",
						reason: expect.objectContaining({ message: expect.stringContaining("memory cap") }),
					});
					expect(await waitUntil(() => !isRunning(child) && !isRunning(wrapper), 5_000)).toBe(true);
					const biomeWarnings = warn.mock.calls
						.map(([message]) => String(message))
						.filter(m => m.startsWith("Biome"));
					expect(biomeWarnings).toEqual([expect.stringContaining("memory cap")]);
				} finally {
					warn.mockRestore();
				}
			},
			40_000,
		);

		test.skipIf(process.platform !== "linux")(
			"a process the CLI orphans before the memory watch first looks still counts toward the cap",
			async () => {
				const childScript = path.join(dir, "orphan.child.js");
				const childPidFile = path.join(dir, "orphan.child.pid");
				pidFiles.push(childPidFile);
				fs.writeFileSync(
					childScript,
					`${IGNORE_TERM}const held = Buffer.alloc(140 * 1024 * 1024, 1);\nsetInterval(() => held[0]++, 60_000);\n`,
				);
				// A shell backgrounds the child, records its pid and exits at once: the child is orphaned within a
				// millisecond or so.
				const command = path.join(dir, "biome-orphaning.sh");
				fs.writeFileSync(
					command,
					`#!/bin/sh\n'${process.execPath}' '${childScript}' &\necho $! > '${childPidFile}'\nexit 0\n`,
				);
				fs.chmodSync(command, 0o755);

				const outcome = await settleWithin(
					client(command, { maxRssBytes: 128 * MiB, timeoutMs: 10_000 }).lint(await writeTarget()),
					15_000,
				);
				const child = await waitForPid(childPidFile, 0);

				expect(outcome).toMatchObject({
					status: "rejected",
					reason: expect.objectContaining({ message: expect.stringContaining("memory cap") }),
				});
				expect(await waitUntil(() => !isRunning(child), 1_000)).toBe(true);
			},
			40_000,
		);

		/** A Biome server whose stand-in grows past a 128 MiB cap, then reports one diagnostic and exits. */
		function cappedBiomeServer(): ServerConfig {
			return {
				command: "biome",
				fileTypes: [".ts"],
				rootMarkers: [],
				resolvedCommand: writeFakeExecutable(
					dir,
					"biome-allocate",
					ALLOCATE_THEN_REPORT.replace("setInterval(() => {}, 60_000);", ""),
				),
				createClient: (serverConfig, cwd) => new BiomeClient(serverConfig, cwd, { maxRssBytes: 128 * MiB }),
			};
		}

		test.skipIf(process.platform !== "linux")(
			"post-write diagnostics name a Biome lint its memory cap ended as unverified, not clean",
			async () => {
				const target = await writeTarget();

				const result = await getDiagnosticsForFile(target, dir, [["biome", cappedBiomeServer()]], {
					pipelineBudgetMs: 20_000,
				});

				expect(result).toMatchObject({ unreported: ["biome"], summary: expect.stringContaining("biome") });
				expect(result?.summary).not.toBe("OK");
				expect(result?.messages).toEqual([]);
			},
			40_000,
		);

		test.skipIf(process.platform !== "linux")(
			"post-write diagnostics keep a memory-capped Biome unverified when another server reports the file clean",
			async () => {
				const target = await writeTarget();
				const clean: ServerConfig = {
					command: "clean-linter",
					fileTypes: [".ts"],
					rootMarkers: [],
					createClient: () => ({ format: async (_file, content) => content, lint: async () => [] }),
				};

				const result = await getDiagnosticsForFile(
					target,
					dir,
					[
						["biome", cappedBiomeServer()],
						["clean", clean],
					],
					{ pipelineBudgetMs: 20_000 },
				);

				expect(result).toMatchObject({ unreported: ["biome"] });
				expect(result?.summary).not.toBe("OK");
			},
			40_000,
		);

		test("post-write diagnostics name a Biome lint their budget cut off as unverified when another server reports the file clean", async () => {
			const target = await writeTarget();
			const { command, pidFile } = writeRecordedFake("biome-hang-past-budget", HANG);
			const biome: ServerConfig = {
				command: "biome",
				fileTypes: [".ts"],
				rootMarkers: [],
				resolvedCommand: command,
				createClient: (serverConfig, cwd) => new BiomeClient(serverConfig, cwd),
			};
			const clean: ServerConfig = {
				command: "clean-linter",
				fileTypes: [".ts"],
				rootMarkers: [],
				createClient: () => ({ format: async (_file, content) => content, lint: async () => [] }),
			};

			const result = await getDiagnosticsForFile(
				target,
				dir,
				[
					["biome", biome],
					["clean", clean],
				],
				{ pipelineBudgetMs: 1_500 },
			);
			const stub = await waitForPid(pidFile, 0);

			expect(result).toMatchObject({ unreported: ["biome"] });
			expect(result?.summary).not.toBe("OK");
			expect(await waitUntil(() => !isRunning(stub), 5_000)).toBe(true);
		}, 40_000);

		test("post-write diagnostics name a Biome lint an outer deadline cut off as unverified when another server reports the file clean", async () => {
			const target = await writeTarget();
			const { command, pidFile } = writeRecordedFake("biome-hang-past-deadline", HANG);
			const biome: ServerConfig = {
				command: "biome",
				fileTypes: [".ts"],
				rootMarkers: [],
				resolvedCommand: command,
				createClient: (serverConfig, cwd) => new BiomeClient(serverConfig, cwd),
			};
			const clean: ServerConfig = {
				command: "clean-linter",
				fileTypes: [".ts"],
				rootMarkers: [],
				createClient: () => ({ format: async (_file, content) => content, lint: async () => [] }),
			};

			// A deferred fetch hands its own deadline in as the caller's signal.
			const result = await getDiagnosticsForFile(
				target,
				dir,
				[
					["biome", biome],
					["clean", clean],
				],
				{ signal: AbortSignal.timeout(1_500), pipelineBudgetMs: 20_000 },
			);
			const stub = await waitForPid(pidFile, 0);

			expect(result).toMatchObject({ unreported: ["biome"] });
			expect(result?.summary).not.toBe("OK");
			expect(await waitUntil(() => !isRunning(stub), 5_000)).toBe(true);
		}, 40_000);

		test("post-write diagnostics give a Biome lint the pipeline budget when it is longer than the runner's own", async () => {
			const target = await writeTarget();
			const { command } = writeRecordedFake(
				"biome-slow-pipeline",
				`setTimeout(() => {\n${PRINT_REPORT}}, 2_500);\n`,
			);
			const config: ServerConfig = {
				command: "biome",
				fileTypes: [".ts"],
				rootMarkers: [],
				resolvedCommand: command,
				createClient: (serverConfig, cwd) => new BiomeClient(serverConfig, cwd, { timeoutMs: 1_000 }),
			};

			const result = await getDiagnosticsForFile(target, dir, [["biome", config]], { pipelineBudgetMs: 8_000 });

			expect(result?.messages.join("\n")).toContain("stand-in diagnostic");
		}, 40_000);

		test("a format the time limit ends puts the supplied content back on disk", async () => {
			const target = path.join(dir, "example.json");
			const content = '{"original":true}\n';
			const { command } = writeRecordedFake(
				"biome-format-then-hang",
				`${IGNORE_TERM}require("node:fs").writeFileSync(process.argv[process.argv.length - 1], '{"formatter":true}\\n');\n${HANG}`,
			);

			const outcome = await settleWithin(client(command, { timeoutMs: 3_000 }).format(target, content), 15_000);

			expect(outcome).toEqual({ status: "fulfilled", value: content });
			expect(fs.readFileSync(target, "utf8")).toBe(content);
		}, 40_000);

		test("a format whose Biome fails after rewriting the file does not overwrite a write made after its caller aborted", async () => {
			const target = path.join(dir, "example.json");
			const { command, pidFile } = writeRecordedFake(
				"biome-rewrite-then-fail",
				`require("node:fs").writeFileSync(process.argv[process.argv.length - 1], '{"formatter":true}\\n');\nprocess.exit(3);\n`,
			);
			// Hold any asynchronous write to the target after the first, as a slow disk would.
			const held = Promise.withResolvers<void>();
			const write = Bun.write;
			let targetWrites = 0;
			const spy = spyOn(Bun, "write").mockImplementation((async (destination: unknown, data: unknown) => {
				if (String(destination) === target && ++targetWrites > 1) await held.promise;
				return write(destination as string, data as string);
			}) as typeof Bun.write);
			try {
				const controller = new AbortController();
				let returned = false;
				const formatting = client(command)
					.format(target, '{"first":true}\n', controller.signal)
					.finally(() => {
						returned = true;
					});
				formatting.catch(() => {});
				await waitForPid(pidFile);
				// Abort once the write that puts the content back has begun, or once the call has returned.
				expect(await waitUntil(() => targetWrites > 1 || returned, 10_000)).toBe(true);

				controller.abort(new Error("the caller ended"));
				fs.writeFileSync(target, '{"second":true}\n');
				held.resolve();
				await settleWithin(formatting, 10_000);
				await Bun.sleep(200);

				expect(fs.readFileSync(target, "utf8")).toBe('{"second":true}\n');
			} finally {
				held.resolve();
				spy.mockRestore();
			}
		}, 40_000);

		test("a format whose caller already aborted writes nothing and rejects", async () => {
			const target = path.join(dir, "never-written.ts");
			const { command, pidFile } = writeRecordedFake("biome-format-aborted", "");

			const outcome = await settleWithin(
				client(command).format(
					target,
					"export const value = 1;\n",
					AbortSignal.abort(new Error("the caller ended")),
				),
				10_000,
			);

			expect(outcome.status).toBe("rejected");
			expect(fs.existsSync(target)).toBe(false);
			expect(fs.existsSync(pidFile)).toBe(false);
		}, 40_000);

		test("a relative path is formatted under the session cwd, not the process's", async () => {
			const name = `relative-${path.basename(dir)}.ts`;
			const stray = path.resolve(name);
			const command = writeFakeExecutable(
				dir,
				"biome-relative",
				`const fs = require("node:fs");\nconst file = process.argv[process.argv.length - 1];\nfs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(":number=", ": number = "));\n`,
			);
			try {
				const result = await client(command).format(name, "export const v:number=1\n");

				expect(result).toBe("export const v: number = 1\n");
				expect(fs.readFileSync(path.join(dir, name), "utf8")).toBe("export const v: number = 1\n");
				expect(fs.existsSync(stray)).toBe(false);
			} finally {
				fs.rmSync(stray, { force: true });
			}
		});

		test.skipIf(process.platform !== "linux")(
			"the exit of the process that runs the lint ends Biome's tree, a child in a new session included",
			async () => {
				const childScript = path.join(dir, "new-session.child.js");
				const childPidFile = path.join(dir, "new-session.child.pid");
				pidFiles.push(childPidFile);
				fs.writeFileSync(
					childScript,
					`require("node:fs").writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));\n${IGNORE_TERM}${HANG}`,
				);
				// `detached` makes the child a session leader: it leaves the process group of the wrapper.
				const command = writeFakeExecutable(
					dir,
					"biome-new-session",
					`const child = require("node:child_process").spawn(process.execPath, [${JSON.stringify(childScript)}], { stdio: "inherit", detached: true });
child.on("exit", code => process.exit(code ?? 1));
`,
				);
				const host = path.join(dir, "exit-mid-lint-session.ts");
				fs.writeFileSync(
					host,
					`import * as fs from "node:fs";
import { BiomeClient } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/lsp/clients/biome-client"))};
const [command, target, cwd, childPidFile] = process.argv.slice(2);
void new BiomeClient({ command: "biome", fileTypes: [".ts"], rootMarkers: [], resolvedCommand: command }, cwd).lint(target);
while (!/^[0-9]+$/.test(fs.existsSync(childPidFile) ? fs.readFileSync(childPidFile, "utf8") : "")) await Bun.sleep(25);
process.exit(0);
`,
				);
				const run = Bun.spawn([process.execPath, host, command, await writeTarget(), dir, childPidFile], {
					stdout: "ignore",
					stderr: "pipe",
				});
				const exit = await settleWithin(run.exited, 20_000);
				if (exit.status === "pending") run.kill("SIGKILL");
				const stderr = await new Response(run.stderr).text();
				const child = await waitForPid(childPidFile, 0);

				expect(exit, stderr).toEqual({ status: "fulfilled", value: 0 });
				expect(await waitUntil(() => !isRunning(child), 5_000)).toBe(true);
			},
			40_000,
		);

		test("a SwiftLint run the time limit ends fails instead of reporting the file clean", async () => {
			const { command } = writeRecordedFake("swiftlint-hang", HANG);
			const linting = new SwiftLintClient(
				{ command: "swiftlint", fileTypes: [".swift"], rootMarkers: [], resolvedCommand: command },
				dir,
				{ timeoutMs: 1_000 },
			).lint(await writeTarget("example.swift"));

			const outcome = await settleWithin(linting, 15_000);

			expect(outcome).toMatchObject({
				status: "rejected",
				reason: expect.objectContaining({ message: expect.stringContaining("time limit") }),
			});
		}, 40_000);
	});

	describe("project root", () => {
		/** A client with Biome's own root markers (`defaults.json`), run from `cwd`. */
		const markedClient = (command: string, cwd = dir) =>
			new BiomeClient(
				{
					command: "biome",
					fileTypes: [".ts", ".json"],
					rootMarkers: ["biome.json", "biome.jsonc"],
					resolvedCommand: command,
				},
				cwd,
			);

		/**
		 * A stand-in Biome that reports paths as the real one does, relative to its own cwd. Each run appends its
		 * subcommand and its cwd to `biome-runs`, and reports one diagnostic on the file it got (its last argument).
		 */
		function writeRootReportingBiome(): { command: string; runs: string } {
			const runs = path.join(dir, "biome-runs");
			const command = writeFakeExecutable(
				dir,
				"biome-root-reporting",
				`const fs = require("node:fs");
const path = require("node:path");
const file = process.argv[process.argv.length - 1];
fs.appendFileSync(${JSON.stringify(runs)}, process.argv[2] + " " + process.cwd() + "\\n");
process.stdout.write(JSON.stringify({ diagnostics: [{
	category: "lint/suspicious/noDoubleEquals",
	severity: "error",
	message: "stand-in diagnostic",
	location: { path: path.relative(process.cwd(), file), start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
}] }));
`,
			);
			return { command, runs };
		}

		const expected: Diagnostic[] = [
			{
				range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
				severity: 1,
				message: "stand-in diagnostic",
				source: "biome",
				code: "lint/suspicious/noDoubleEquals",
			},
		];

		test("a file with no Biome marker in its directory or above, or a link to one, starts no Biome process", async () => {
			await Bun.write(path.join(dir, "biome.json"), "{}\n");
			const outside = TempDir.createSync("omp-biome-client-outside-");
			try {
				const outsideFile = path.join(fs.realpathSync(outside.path()), "acp-check.json");
				const content = '{"known":true}\n';
				await Bun.write(outsideFile, content);
				const linkOut = path.join(dir, "link-out.json");
				fs.symlinkSync(outsideFile, linkOut);
				const { command, runs } = writeRootReportingBiome();

				expect(await markedClient(command).lint(outsideFile)).toBeNull();
				expect(await markedClient(command).lint(linkOut)).toBeNull();
				expect(await markedClient(command).format(outsideFile, content)).toBe(content);
				expect(await markedClient(command).format(linkOut, content)).toBe(content);
				expect(fs.existsSync(runs)).toBe(false);
			} finally {
				outside.removeSync();
			}
		});

		test("a directory named like a Biome configuration file makes no project root", async () => {
			const outside = TempDir.createSync("@omp-biome-client-marker-dir-");
			try {
				const root = fs.realpathSync(outside.path());
				fs.mkdirSync(path.join(root, "biome.jsonc"));
				const target = path.join(root, "inside.ts");
				const content = "export const value = 1;\n";
				await Bun.write(target, content);
				const { command, runs } = writeRootReportingBiome();

				expect(await markedClient(command).lint(target)).toBeNull();
				expect(await markedClient(command).format(target, content)).toBe(content);
				expect(fs.existsSync(runs)).toBe(false);
			} finally {
				outside.removeSync();
			}
		});

		test("post-write diagnostics give no Biome result, clean or pending, for a file outside every Biome project", async () => {
			const outside = TempDir.createSync("@omp-biome-client-unclaimed-");
			try {
				const target = path.join(fs.realpathSync(outside.path()), "acp-check.json");
				await Bun.write(target, '{"known":true}\n');
				const { command, runs } = writeRootReportingBiome();
				const biome: ServerConfig = {
					command: "biome",
					fileTypes: [".json"],
					rootMarkers: ["biome.json", "biome.jsonc"],
					resolvedCommand: command,
					createClient: (serverConfig, cwd) => new BiomeClient(serverConfig, cwd),
				};
				const clean: ServerConfig = {
					command: "clean-linter",
					fileTypes: [".json"],
					rootMarkers: [],
					createClient: () => ({ format: async (_file, content) => content, lint: async () => [] }),
				};

				const alone = await getDiagnosticsForFile(target, dir, [["biome", biome]]);
				const withClean = await getDiagnosticsForFile(target, dir, [
					["biome", biome],
					["clean", clean],
				]);

				expect(alone).toBeUndefined();
				expect(withClean).toMatchObject({ server: "clean", summary: "OK" });
				expect(withClean?.unreported).toBeUndefined();
				expect(fs.existsSync(runs)).toBe(false);
			} finally {
				outside.removeSync();
			}
		});

		test("a server's root markers that are no Biome configuration file start no Biome", async () => {
			const outside = TempDir.createSync("@omp-biome-client-other-markers-");
			try {
				const root = fs.realpathSync(outside.path());
				fs.writeFileSync(path.join(root, "package.json"), "{}\n");
				const target = path.join(root, "inside.json");
				const content = '{"known":true}\n';
				await Bun.write(target, content);
				const { command, runs } = writeRootReportingBiome();
				const withMarkers = (rootMarkers: string[]) =>
					new BiomeClient({ command: "biome", fileTypes: [".json"], rootMarkers, resolvedCommand: command }, root);

				expect(await withMarkers(["pack*.json"]).lint(target)).toBeNull();
				expect(await withMarkers(["package.json"]).format(target, content)).toBe(content);
				expect(await withMarkers([]).lint(target)).toBeNull();
				expect(fs.existsSync(runs)).toBe(false);
			} finally {
				outside.removeSync();
			}
		});

		test("a file of a project nested below the session cwd is linted and formatted from that project's root", async () => {
			await Bun.write(path.join(dir, "biome.json"), "{}\n");
			const project = path.join(dir, "worktrees", "checkout");
			await Bun.write(path.join(project, "biome.json"), "{}\n");
			const target = path.join(project, "src", "inside.ts");
			const content = "export const value = 1;\n";
			await Bun.write(target, content);
			const { command, runs } = writeRootReportingBiome();

			expect(await markedClient(command).lint(target)).toEqual(expected);
			expect(await markedClient(command).format(target, content)).toBe(content);
			expect(fs.readFileSync(runs, "utf8")).toBe(`lint ${project}\nformat ${project}\n`);
		});

		test("a file above the session cwd and below the project's biome.json is linted from the project's root", async () => {
			await Bun.write(path.join(dir, "biome.json"), "{}\n");
			const sub = path.join(dir, "sub");
			fs.mkdirSync(sub);
			const target = path.join(dir, "bad.json");
			await Bun.write(target, '{"a":1,"a":2}\n');
			const { command, runs } = writeRootReportingBiome();

			expect(await markedClient(command, sub).lint(target)).toEqual(expected);
			expect(fs.readFileSync(runs, "utf8")).toBe(`lint ${dir}\n`);
		});

		test("a file below a Biome marker reports Biome's diagnostics through a linked project root", async () => {
			await Bun.write(path.join(dir, "biome.json"), "{}\n");
			await writeTarget("inside.ts");
			const { command } = writeRootReportingBiome();
			const elsewhere = TempDir.createSync("omp-biome-client-link-");
			try {
				const linkedRoot = path.join(elsewhere.path(), "project");
				fs.symlinkSync(dir, linkedRoot);

				expect(await markedClient(command, linkedRoot).lint(path.join(linkedRoot, "inside.ts"))).toEqual(expected);
			} finally {
				elsewhere.removeSync();
			}
		});
	});
});
