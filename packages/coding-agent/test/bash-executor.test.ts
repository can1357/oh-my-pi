import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runEvalShell } from "@oh-my-pi/pi-coding-agent/eval/shell-bridge";
import {
	applyDirenvPreflight,
	type BashExecutorOptions,
	buildMinimizerOptions,
	drainAbortedShells,
	executeBash,
	isPersistentShellCdCommand,
	releaseShellSessions,
} from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import * as direnvModule from "@oh-my-pi/pi-coding-agent/exec/direnv";
import { cfgBashDirenvLoadTimeoutMs, cfgShellPath } from "@oh-my-pi/pi-coding-agent/exec/settings";
import {
	cfgToolsArtifactHeadBytes,
	cfgToolsArtifactSpillThreshold,
	cfgToolsArtifactTailBytes,
	cfgToolsArtifactTailLines,
} from "@oh-my-pi/pi-coding-agent/tools/settings";
import { evaluateLoopCondition } from "@oh-my-pi/pi-coding-agent/modes/loop-condition";
import {
	attachedShellVisualization,
	defaultShellVizPreferences,
	persistedShellTrace,
	readShellPresentation,
} from "@oh-my-pi/pi-coding-agent/tools/shell-viz";
import { DEFAULT_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { saveImagesToTemp } from "@oh-my-pi/pi-coding-agent/utils/image-temp";
import * as shellSnapshot from "@oh-my-pi/pi-coding-agent/utils/shell-snapshot";
import { encodeTerminalImage } from "@oh-my-pi/pi-coding-agent/utils/terminal-graphics";
import type { Shell, ShellRunResult } from "@oh-my-pi/pi-natives";
import * as piNatives from "@oh-my-pi/pi-natives";
import { $which, removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { __resetShellConfigCacheForTests } from "@oh-my-pi/pi-utils/procmgr";
import { isShellTrace, type ShellTrace } from "@oh-my-pi/pi-wire";
import { fileToolSession } from "./helpers/Ucodingagen24";

// Schema default for `tools.artifactHeadBytes` (2.5 KB) used by the output sink.
const ARTIFACT_HEAD_BYTES_DEFAULT = 2.5 * 1024;
const PNG = (data: string): ImageContent => ({ type: "image", mimeType: "image/png", data });
const IMAGE = PNG("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC");
const unix = process.platform !== "win32";
const itUnix = it.skipIf(!unix);
const pty = unix && Bun.env.PI_NO_PTY !== "1";
const findShell = (name: string) =>
	["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"].map(dir => path.join(dir, name)).find(fs.existsSync);
const zshPath = findShell("zsh");
const fishPath = findShell("fish");
const snapshotBash = Bun.env.SHELL?.includes("bash") ? Bun.env.SHELL : "/bin/bash";
const sleepBin = $which("sleep") ?? "sleep";

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

async function pollUntil(predicate: () => boolean, deadlineMs = Date.now() + 4000): Promise<void> {
	while (!predicate() && Date.now() < deadlineMs) await Bun.sleep(2);
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function killPid(pid: number | undefined): void {
	if (pid === undefined) return;
	try {
		process.kill(pid, "SIGKILL");
	} catch {}
}

async function waitForPid(file: string): Promise<number> {
	let pid = Number.NaN;
	await pollUntil(() => {
		if (fs.existsSync(file)) pid = Number.parseInt(fs.readFileSync(file, "utf8").trim(), 10);
		return Number.isInteger(pid);
	});
	if (!Number.isInteger(pid)) throw new Error(`Timed out waiting for a PID in ${file}`);
	return pid;
}

function mockShellConfig(shell: string, env: Record<string, string>, args = ["-l", "-c"]): void {
	vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
		shell,
		args,
		env: { PATH: Bun.env.PATH ?? "", ...env },
		prefix: undefined,
	});
}

function pinShell(shell: string, env: Record<string, string>, args?: string[]): void {
	cfgShellPath.set(Settings.instance, shell);
	mockShellConfig(shell, env, args);
}

/** Writes a POSIX shell named `name` that records its argv to `marker`, then runs the `-c` script via /bin/sh. */
function writeFakeShell(dir: string, name: string): { shell: string; marker: string } {
	fs.mkdirSync(dir, { recursive: true });
	const shell = path.join(dir, name);
	const marker = path.join(dir, `${name}-ran`);
	fs.writeFileSync(
		shell,
		`#!/bin/sh\nprintf '%s\\n' "$*" > ${shellQuote(marker)}\nwhile [ "$#" -gt 0 ]; do\n\tif [ "$1" = "-c" ]; then shift; exec /bin/sh -c "$1"; fi\n\tshift\ndone\nexit 64\n`,
	);
	fs.chmodSync(shell, 0o755);
	return { shell, marker };
}

/** Shrinks long timers (JS fallback deadlines) so they fire without real waits; optionally advances `performance.now()` with them. */
function shrinkTimers(map = (ms: number) => (ms >= 1000 ? 5 : ms), advanceClock = false): typeof setTimeout {
	const real = globalThis.setTimeout;
	vi.spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, ms?: number, ...rest: unknown[]) =>
		real(handler, typeof ms === "number" ? map(ms) : ms, ...rest)) as typeof globalThis.setTimeout);
	if (advanceClock) {
		let clock = 0;
		vi.spyOn(performance, "now").mockImplementation(() => (clock += 10_000));
	}
	return real;
}

const nativeResult = (over: Partial<ShellRunResult> = {}): ShellRunResult => ({
	exitCode: undefined,
	cancelled: true,
	timedOut: false,
	movedCwd: false,
	errexit: false,
	exited: false,
	outputIncomplete: false,
	jobs: [],
	...over,
});

/** Shell script that waits for the test to create the `release` file. */
const awaitRelease = (release: string, started?: string) =>
	`${started ? `touch ${shellQuote(started)}; ` : ""}while [ ! -f ${shellQuote(release)} ]; do sleep 0.01; done`;

/** Resolves once nothing holds the FIFO that `fd` reads (opened non-blocking) open for writing. */
async function writersGone(fd: number): Promise<void> {
	const byte = Buffer.alloc(1);
	for (;;) {
		try {
			if (fs.readSync(fd, byte) === 0) return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
		}
		await Bun.sleep(2);
	}
}

function savedImagePaths(output: string): string[] {
	return output
		.split("\n")
		.filter(line => line.startsWith("Image saved: "))
		.map(line => line.slice("Image saved: ".length));
}

describe("executeBash", () => {
	let tempDir: string;
	const run = (command: string, options: Partial<BashExecutorOptions> = {}) =>
		executeBash(command, { cwd: tempDir, timeout: 5000, ...options });

	beforeEach(async () => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-bash-exec-"));
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: tempDir });
	});

	afterEach(() => {
		resetSettingsForTest();
		vi.restoreAllMocks();
		if (fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	describe.skipIf(!unix)("shell prefix variables", () => {
		const names = ["PI_SHELL_PREFIX", "CLAUDE_CODE_SHELL_PREFIX"] as const;
		const saved = names.map(name => Bun.env[name]);
		let wrapper: string;
		let log: string;

		beforeEach(() => {
			for (const name of names) delete Bun.env[name];
			__resetShellConfigCacheForTests();
			log = path.join(tempDir, "wrapper.log");
			wrapper = path.join(tempDir, "wrapper.sh");
		});

		afterEach(() => {
			names.forEach((name, index) => {
				const value = saved[index];
				if (value === undefined) delete Bun.env[name];
				else Bun.env[name] = value;
			});
			__resetShellConfigCacheForTests();
		});

		function writeWrapper(exec: string): void {
			fs.writeFileSync(wrapper, `#!/bin/sh\nprintf '%s:%s' "$#" "$1" > ${shellQuote(log)}\nexec ${exec}\n`, {
				mode: 0o755,
			});
		}

		it.each([
			["a compound command", `printf "%s|" alpha beta gamma; echo done`, "alpha|beta|gamma|done"],
			["quotes, backslashes and newlines", `printf '%s\\n' 'it'\\''s' "a\\\\b"\necho "$((1 + 1))"`, "it's\na\\b\n2"],
		])("CLAUDE_CODE_SHELL_PREFIX passes %s as one argument", async (_label, command, output) => {
			writeWrapper(`/bin/sh -c "$1"`);
			Bun.env.CLAUDE_CODE_SHELL_PREFIX = wrapper;
			const result = await run(command);
			expect(result.output.trim()).toBe(output);
			expect(fs.readFileSync(log, "utf8")).toBe(`1:${command}`);
		});

		it("PI_SHELL_PREFIX wins and passes the command's words", async () => {
			writeWrapper(`"$@"`);
			Bun.env.PI_SHELL_PREFIX = wrapper;
			Bun.env.CLAUDE_CODE_SHELL_PREFIX = "/nonexistent/claude-wrapper";
			const result = await run(`printf "%s|" alpha beta`);
			expect(result.output.trim()).toBe("alpha|beta|");
			expect(fs.readFileSync(log, "utf8")).toBe("4:printf");
		});
	});

	it("does not resend a snapshot newer than the polled revision", async () => {
		const release = path.join(tempDir, "release");
		const nativeVersion = piNatives.RunTrace.prototype.version;
		let probed = -1;
		let landed = false;
		vi.spyOn(piNatives.RunTrace.prototype, "version").mockImplementation(function (this: piNatives.RunTrace) {
			const seq = nativeVersion.call(this);
			if (landed) {
				queueMicrotask(() => fs.writeFileSync(release, ""));
				return seq;
			}
			// Simulate a native event landing right after a probe. Revisions never go back, so it must be a new one.
			landed = seq - 1 > probed;
			probed = landed ? seq - 1 : seq;
			return probed;
		});
		const frames: ShellTrace[] = [];
		const result = await run(`/bin/sh -c ${shellQuote(awaitRelease(release))}`, {
			onTrace: trace => frames.push(trace),
		});
		expect(result.exitCode).toBe(0);
		expect(frames.some(frame => frame.status === undefined)).toBe(true);
		expect(new Set(frames.map(frame => frame.seq)).size).toBe(frames.length);
		expect(frames.at(-1)).toBe(result.trace);
		expect(result.trace?.status).toBe(0);
	});

	it("drops a live update that lands after the run settled", async () => {
		const release = path.join(tempDir, "release");
		const nativeSnapshotSince = piNatives.RunTrace.prototype.snapshotSince;
		const settled = Promise.withResolvers<void>();
		const poll = vi.spyOn(piNatives.RunTrace.prototype, "snapshotSince").mockImplementation(async function (
			this: piNatives.RunTrace,
			since,
		) {
			const update = await nativeSnapshotSince.call(this, since);
			// The run ends only once this update is in flight.
			fs.writeFileSync(release, "");
			await settled.promise;
			return update;
		});
		const frames: ShellTrace[] = [];
		const result = await run(`/bin/sh -c ${shellQuote(awaitRelease(release))}`, {
			onTrace: trace => frames.push(trace),
		});
		settled.resolve();
		expect(poll).toHaveBeenCalledTimes(1);
		// The executor awaited this promise first, so it has handled the update once this resumes.
		await poll.mock.results[0]!.value;
		expect(result.trace?.status).toBe(0);
		expect(frames).toEqual([result.trace!]);
	});

	it("keeps live replay frames exact and independent across coalesced output and journal eviction", async () => {
		const releases = ["one", "two", "three"].map(name => path.join(tempDir, name));
		const first = `printf first; ${awaitRelease(releases[0]!)}; printf second; ${awaitRelease(releases[1]!)}`;
		const next = `printf third; ${awaitRelease(releases[2]!)}`;
		const frames: { trace: ShellTrace; full: string | undefined }[] = [];
		const result = await run(
			`for i in $(seq 1 3400); do echo "$i"; done; /bin/sh -c ${shellQuote(first)}; /bin/sh -c ${shellQuote(next)}`,
			{
				minimize: false,
				onTrace: trace => {
					const tail = trace.history?.at(-1);
					if (tail?.kind !== "Output" || tail.text !== ["first", "firstsecond", "third"][frames.length]) return;
					// The shell is blocked on this release, so the full model is at the same revision.
					const full = attachedShellVisualization(trace)?.snapshot();
					fs.writeFileSync(releases[frames.length]!, "");
					frames.push({ trace, full });
				},
			},
		);
		expect(result.exitCode).toBe(0);
		expect(result.trace?.historyTruncated).toBe(true);
		expect(frames).toHaveLength(3);
		for (const { trace, full } of frames) {
			expect(JSON.parse(JSON.stringify(trace))).toEqual(JSON.parse(full!));
		}
	});

	it("keeps tracing and restores a run whose values are not UTF-8", async () => {
		const result = await run("v=$(printf '\\377'); : \"$v\"; echo done", { onTrace: () => {} });
		expect(result.output.trim()).toBe("done");
		expect(result.trace?.status).toBe(0);
		const history = result.trace?.history ?? [];
		expect(history.find(event => event.kind === "Assign" && event.name === "v")?.value).toEqual([255]);
		expect(history.find(event => event.kind === "CmdExpanded" && event.argv?.[0] === ":")?.argv).toEqual([
			":",
			[255],
		]);
		// A persisted copy restores through the native owner and shows the variable.
		const restored: unknown = JSON.parse(JSON.stringify(result.trace));
		if (!isShellTrace(restored)) throw new Error("Expected the persisted trace to validate");
		const source = new piNatives.ShellVisualization(JSON.stringify(restored));
		const presentation = readShellPresentation(source, defaultShellVizPreferences(), restored);
		expect(presentation.watches?.some(watch => watch.name === "v")).toBe(true);
	});

	it.each([
		["argv", 'v=$(cat token.txt); printf %s "$v" | wc -c'],
		["a here-string redirect target", 'v=$(cat token.txt); wc -c <<< "$v"'],
		[
			"an external command's argv",
			`v=$(cat token.txt); ${shellQuote(process.execPath)} -e 'process.stdout.write(process.argv.at(-1))' "$v" | wc -c`,
		],
	])("persists a trace without the values the run expanded into %s, still restorable", async (_, command) => {
		const token = "sk-test-0123456789abcdef";
		fs.writeFileSync(path.join(tempDir, "token.txt"), token);
		const result = await run(command, { onTrace: () => {} });
		expect(Number(result.output.trim())).toBeGreaterThanOrEqual(token.length);
		expect(JSON.stringify(result.trace)).toContain(token);
		const persisted = result.trace && persistedShellTrace(result.trace);
		const json = JSON.stringify(persisted);
		expect(json).not.toContain(token);
		const restored: unknown = JSON.parse(json);
		if (!isShellTrace(restored)) throw new Error("Expected the persisted trace to validate");
		const source = new piNatives.ShellVisualization(json);
		const presentation = readShellPresentation(source, defaultShellVizPreferences(), restored);
		expect(presentation.executing).toBe(false);
		expect(presentation.rows.some(row => row.state === "ok")).toBe(true);
		expect(JSON.stringify(presentation)).not.toContain(token);
	});

	it("does not persist a trace that ran script text read at run time", async () => {
		const token = "sk-test-0123456789abcdef";
		fs.writeFileSync(path.join(tempDir, "token.txt"), token);
		const result = await run('v=$(cat token.txt); eval "printf %s $v" | wc -c', { onTrace: () => {} });
		expect(result.output.trim()).toBe(String(token.length));
		expect(result.trace && persistedShellTrace(result.trace)).toBeUndefined();
	});

	it("bounds the replay history a persisted trace keeps", async () => {
		const result = await run("for i in $(seq 1 3000); do true; done; echo done", { onTrace: () => {} });
		expect(result.output.trim()).toBe("done");
		const trace = result.trace;
		if (!trace) throw new Error("Expected a trace");
		const persisted = persistedShellTrace(trace);
		if (!persisted?.history) throw new Error("Expected a persisted history");
		// Each record's JSON counts against the budget; the array adds only its brackets and commas.
		expect(Buffer.byteLength(JSON.stringify(persisted.history))).toBeLessThanOrEqual(
			256 * 1024 + persisted.history.length + 1,
		);
		expect(persisted.historyTruncated).toBe(true);
		// The newest records survive, so the run's end replays.
		expect(persisted.history.at(-1)?.seq).toBe(trace.history?.at(-1)?.seq);
		const json = JSON.stringify(persisted);
		const source = new piNatives.ShellVisualization(json);
		const presentation = readShellPresentation(source, defaultShellVizPreferences(), JSON.parse(json));
		expect(presentation.timeline.trimmed).toBe(true);
		expect(presentation.executing).toBe(false);
	});

	it("marks a run whose output stream stopped early incomplete, keeping its exit status", async () => {
		vi.spyOn(piNatives.Shell.prototype, "run").mockImplementation(async (_options, onChunk) => {
			onChunk?.(null, "first\n");
			return nativeResult({ exitCode: 0, cancelled: false, outputIncomplete: true });
		});
		const result = await run("printf 'first\\n'; sleep 1; printf 'last\\n'");
		expect(result.exitCode).toBe(0);
		expect(result.outputIncomplete).toBe(true);
		expect(result.output).toStartWith("[output incomplete:");
		expect(result.output).toContain("first");

		const session = { ...fileToolSession(tempDir, Settings.isolated({})), getSessionId: () => tempDir };
		try {
			const cell = await runEvalShell({ command: "printf 'first\\n'; sleep 1; printf 'last\\n'" }, { session });
			expect(cell.exitCode).toBe(0);
			expect(cell.output).toBe(result.output);
		} finally {
			releaseShellSessions(tempDir);
		}
	});

	it("omits minimizer options when the feature is disabled", () => {
		expect(
			buildMinimizerOptions({
				enabled: false,
				settingsPath: undefined,
				only: [],
				except: [],
				maxCaptureBytes: 4096,
				sourceOutlineLevel: "default",
				legacyFilters: undefined,
			}),
		).toBeUndefined();
	});

	it.each([
		["cd", true],
		[" cd child ", true],
		["cd\tchild", true],
		["cd -", true],
		["cd --", true],
		["cd -- -P", true],
		['cd "#note"', true],
		['cd "two words"', true],
		["cd '~/literal'", true],
		["cd +1", false],
		['cd "+1"', false],
		["cd -- -1", false],
		["cd -- '+2'", false],
		["cd\npwd", false],
		["cd\rpwd", false],
		["cd -P", false],
		["cd -L /tmp", false],
		["cd #note", false],
		["cd child && pwd", false],
		["cd two words", false],
		['cd ""', false],
		["cd ~other", false],
		["echo cd child", false],
	] as const)("classifies persistent-shell cd routing for %j", (command, expected) => {
		expect(isPersistentShellCdCommand(command)).toBe(expected);
	});

	it("honors cwd, env defaults, and non-zero exit codes without cancellation", async () => {
		const result = await run('pwd; echo "$AGENT:$GIT_TERMINAL_PROMPT:$PI_TEST_ENV"; exit 7', {
			env: { PI_TEST_ENV: "hello" },
		});
		expect(result).toMatchObject({ exitCode: 7, cancelled: false, output: `${tempDir}\n1:0:hello\n` });
	});

	it("extracts terminal graphics before sanitization on failed and truncated output", async () => {
		const frame = await encodeTerminalImage(IMAGE);
		const result = await run(`printf '%s' ${shellQuote(frame)}; printf '%060000d\n' 0; printf tail; exit 7`);
		expect(result.exitCode).toBe(7);
		expect(result.images).toHaveLength(1);
		expect(result.images?.[0]).toMatchObject({ type: "image", mimeType: "image/png" });
		expect(result.output).toContain("tail");
		expect(result.output).not.toContain("\x1b_G");
		expect(result.output).not.toContain(IMAGE.data);
	});

	it("extracts Sixel emitted by an arbitrary subprocess", async () => {
		const sixel = '\x1bP1;1q"1;1;3;6#1;2;100;0;0#1!3~\x1b\\';
		const result = await run(`printf '%s' ${shellQuote(`before${sixel}after`)}`);
		expect(result.output.split("\n")[0]).toBe("beforeafter");
		expect(result.images?.map(image => image.mimeType)).toEqual(["image/png"]);
		const saved = savedImagePaths(result.output);
		expect(saved).toHaveLength(1);
		expect(fs.existsSync(saved[0])).toBe(true);
		removeSyncWithRetries(saved[0]);
		expect(result.output).not.toContain("\x1bP");
	});

	it("keeps binary output that contains graphics introducers as text, without phantom images", async () => {
		// A binary dump (e.g. a PNG written to stdout) contains `ESC P … q` and `ESC _ G`
		// with non-ASCII bytes before the next ST; the Sixel decoder turned such bodies into images.
		const binPath = path.join(tempDir, "dump.bin");
		const ascii = (text: string) => [...text].map(char => char.charCodeAt(0));
		await Bun.write(
			binPath,
			new Uint8Array([
				...ascii("before\x1bP1q"),
				0xff,
				0xfe,
				...ascii("~~~~~~\x1b\\middle\x1b_Ga=T,f=100;"),
				0x80,
				...ascii("AAAA\x1b\\after"),
			]),
		);
		const result = await run(`cat ${shellQuote(binPath)}`);
		expect(result.images).toBeUndefined();
		expect(savedImagePaths(result.output)).toEqual([]);
		expect(result.output).toContain("before");
		expect(result.output).toContain("middle");
		expect(result.output).toContain("after");
	});

	it("keeps images emitted before a timeout", async () => {
		const frame = await encodeTerminalImage(IMAGE);
		// The deadline must land after the image is out, even when a loaded runner is slow to start the shell.
		const result = await run(`printf '%s' ${shellQuote(frame)}; sleep 30`, { timeout: 1_000 });
		expect(result.timedOut).toBe(true);
		expect(result.images).toHaveLength(1);
		expect(result.output).not.toContain("\x1b_G");
	});

	it("saves decoded command images to temp files and links them in the text", async () => {
		const framePath = path.join(tempDir, "frame.bin");
		await Bun.write(framePath, await encodeTerminalImage(IMAGE));
		const result = await run(`cat ${shellQuote(framePath)}`);
		expect(result.images).toHaveLength(1);
		expect(result.output).not.toContain("\x1b_G");
		const saved = savedImagePaths(result.output);
		expect(saved).toHaveLength(1);
		expect([...fs.readFileSync(saved[0]).subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		removeSyncWithRetries(saved[0]);
	});

	it("writes images to content-addressed temp paths", async () => {
		const [first] = await saveImagesToTemp([IMAGE]);
		const [again] = await saveImagesToTemp([IMAGE]);
		const [different] = await saveImagesToTemp([
			PNG("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="),
		]);
		expect(again).toBe(first);
		expect(different).not.toBe(first);
		removeSyncWithRetries(first);
		removeSyncWithRetries(different);
	});

	// A disabled deadline (0) must not collapse the direnv window to 0 ms (AbortSignal.timeout(0)
	// would drop the repo's env); a positive timeout below the budget clamps it.
	it.each([
		[0, "budget"],
		[5, 5],
	] as const)("passes the direnv-load budget for command timeout %p", async (timeout, expected) => {
		const budget = cfgBashDirenvLoadTimeoutMs.get(await Settings.init());
		expect(budget).toBeGreaterThan(5);
		const spy = vi.spyOn(direnvModule, "loadDirenvEnv").mockResolvedValue(null);
		await run("true", { timeout });
		expect(spy).toHaveBeenCalledTimes(1);
		expect(spy.mock.calls[0][1]?.timeoutMs).toBe(expected === "budget" ? budget : expected);
	});

	// The clamp lives inside the helper, so every backend (executeBash, ACP terminal, PTY) inherits it.
	it.each([
		[5, 5],
		[0, 30_000],
		[undefined, 30_000],
	])("applyDirenvPreflight clamps the load for callerTimeoutMs %p", async (callerTimeoutMs, expected) => {
		const spy = vi.spyOn(direnvModule, "loadDirenvEnv").mockResolvedValue(null);
		await applyDirenvPreflight("true", tempDir, { direnvSetting: "auto", timeoutMs: 30_000, callerTimeoutMs });
		expect(spy).toHaveBeenCalledTimes(1);
		expect(spy.mock.calls[0][1]?.timeoutMs).toBe(expected);
	});

	it.skipIf(!unix || !fs.existsSync("/bin/bash"))("honors symlinked cwd requests in persistent shells", async () => {
		pinShell("/bin/bash", { HOME: tempDir, SHELL: "/bin/bash" }, ["-c"]);
		const realDir = path.join(tempDir, "real");
		const linkDir = path.join(tempDir, "link");
		fs.mkdirSync(realDir);
		fs.symlinkSync(realDir, linkDir, "dir");
		const sessionKey = crypto.randomUUID();
		await run("pwd", { sessionKey, cwd: realDir, useUserShell: true });
		const result = await run("pwd", { sessionKey, cwd: linkDir, useUserShell: true });
		expect(result.output.trim()).toBe(linkDir);
		expect(result.workingDir).toBe(linkDir);
	});

	it.skipIf(!unix || !$which("git"))(
		"bypasses a configured git sequence.editor during interactive rebase",
		async () => {
			const repoDir = path.join(tempDir, "repo");
			const globalConfig = path.join(tempDir, "gitconfig");
			const marker = path.join(tempDir, "sequence-editor-ran");
			const editor = path.join(tempDir, "sequence-editor.sh");
			fs.mkdirSync(repoDir);
			fs.writeFileSync(globalConfig, "");
			fs.writeFileSync(editor, `#!/bin/sh\ntouch ${shellQuote(marker)}\nexit 1\n`);
			fs.chmodSync(editor, 0o755);
			const git = (command: string) =>
				run(command, {
					cwd: repoDir,
					timeout: 10_000,
					sessionKey: crypto.randomUUID(),
					env: { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" },
				});
			const setup = await git(
				[
					"git init -q -b main",
					"git config user.email t@example.com",
					"git config user.name t",
					"echo first > first.txt && git add -A && git commit -qm first",
					"echo second > second.txt && git add -A && git commit -qm second",
					`git config sequence.editor ${shellQuote(editor)}`,
				].join(" && "),
			);
			expect(setup.exitCode).toBe(0);
			expect((await git("git rebase -i HEAD~1")).exitCode).toBe(0);
			expect(fs.existsSync(marker)).toBe(false);
		},
	);

	itUnix(
		"runs non-bash shellPath commands through the configured shell, keeping cd shortcuts in-process",
		async () => {
			const { shell, marker } = writeFakeShell(path.join(tempDir, "bin"), "fake-shell");
			pinShell(shell, { HOME: tempDir });
			const childDir = path.join(tempDir, "child");
			fs.mkdirSync(childDir);
			const sessionKey = crypto.randomUUID();
			for (const [command, from, to] of [
				["cd child", tempDir, childDir],
				["cd", childDir, tempDir],
				["cd -", tempDir, childDir],
			]) {
				const moved = await run(command, { cwd: from, sessionKey, useUserShell: true });
				expect(moved).toMatchObject({ exitCode: 0, workingDir: to });
				expect(fs.existsSync(marker)).toBe(false);
			}
			const result = await run("printf 'shell-ok\\n'; pwd", { cwd: childDir, sessionKey, useUserShell: true });
			expect(result).toMatchObject({ cancelled: false, exitCode: 0, output: `shell-ok\n${childDir}\n` });
			expect(fs.readFileSync(marker, "utf8")).toContain("-l -c");
		},
	);

	itUnix("uses executable SHELL for user-shell shortcut commands, starting fish with -i instead of -l", async () => {
		const originalShell = Bun.env.SHELL;
		const { shell, marker } = writeFakeShell(path.join(tempDir, "bin"), "fish");
		Bun.env.SHELL = shell;
		mockShellConfig("/bin/bash", { HOME: tempDir, SHELL: "/bin/bash" });
		try {
			const result = await run("printf 'env-shell-ok\\n'", { sessionKey: "env-user-shell", useUserShell: true });
			expect(result).toMatchObject({ cancelled: false, exitCode: 0, output: "env-shell-ok\n" });
			// `-i` loads config.fish without firing `status is-login` blocks on `!` commands.
			const argv = fs.readFileSync(marker, "utf8");
			expect(argv).toContain("-i -c");
			expect(argv).not.toContain("-l");
		} finally {
			if (originalShell === undefined) delete Bun.env.SHELL;
			else Bun.env.SHELL = originalShell;
		}
	});

	// zsh reads rc files from $ZDOTDIR (terminal integrations export their own); macOS
	// /etc/zshrc_Apple_Terminal appends "Saving session..." unless SHELL_SESSIONS_DISABLE=1.
	const zshEnv = (dir: string) => ({ HOME: dir, ZDOTDIR: dir, SHELL_SESSIONS_DISABLE: "1" });

	it.skipIf(!unix || !zshPath)("loads zshrc aliases for user-shell shortcut commands", async () => {
		fs.writeFileSync(path.join(tempDir, ".zshrc"), "alias pi_shell_alias='printf zsh-alias-ok\\\\n'\n");
		pinShell(zshPath!, zshEnv(tempDir));
		const result = await run("pi_shell_alias", { sessionKey: "zsh-shell-path", useUserShell: true });
		expect(result).toMatchObject({ cancelled: false, exitCode: 0 });
		expect(result.output.trim()).toBe("zsh-alias-ok");
	});

	it.skipIf(!unix || !fishPath)("runs fish user-shell commands without login-shell side effects", async () => {
		const confD = path.join(tempDir, ".config", "fish", "conf.d");
		fs.mkdirSync(confD, { recursive: true });
		fs.writeFileSync(path.join(confD, "..", "config.fish"), "function pi_fish_fn; echo fish-fn-ok; end\n");
		fs.writeFileSync(path.join(confD, "pi-login.fish"), "if status is-login; echo fish-login-side-effect; end\n");
		pinShell(fishPath!, { HOME: tempDir });
		const result = await run("pi_fish_fn", { sessionKey: "fish-shell-path", useUserShell: true });
		expect(result).toMatchObject({ cancelled: false, exitCode: 0 });
		expect(result.output).toContain("fish-fn-ok"); // config.fish still loads (#1816)
		expect(result.output).not.toContain("fish-login-side-effect");
	});

	it.skipIf(!pty || !zshPath)("runs zsh shortcut commands on a headless PTY with a color-capable TTY", async () => {
		fs.writeFileSync(path.join(tempDir, ".zshrc"), "alias pi_pty_alias='printf pty-alias-ok'\n");
		pinShell(zshPath!, zshEnv(tempDir));
		const rawChunks: string[] = [];
		const result = await run("pi_pty_alias; [ -t 1 ] && printf ' is-tty'; printf ' \\033[31mred\\033[0m'", {
			timeout: 15000,
			sessionKey: "zsh-pty",
			useUserShell: true,
			pty: { cols: 80, rows: 24, onChunk: chunk => rawChunks.push(chunk) },
		});
		expect(result).toMatchObject({ cancelled: false, exitCode: 0 });
		expect(result.output).toContain("pty-alias-ok");
		expect(result.output).toContain("is-tty");
		// Captured output stays sanitized; raw ANSI reaches the renderer callback.
		expect(result.output).not.toContain("\u001b[31m");
		expect(rawChunks.join("")).toContain("\u001b[31mred\u001b[0m");
	});

	it.skipIf(!pty || !zshPath)(
		"lets the user answer a prompt in a zsh shortcut command through the PTY stdin writer (#17210)",
		async () => {
			// Without any startup file zsh-newuser-install (Debian/Ubuntu) blocks on a menu first.
			fs.writeFileSync(path.join(tempDir, ".zshrc"), "");
			pinShell(zshPath!, zshEnv(tempDir));
			// Answer once the prompt is on screen and stdin is writable, in either callback order.
			let screen = "";
			let write: ((data: string) => void) | undefined;
			let answered = false;
			const answer = () => {
				if (answered || !write || !screen.includes("Choose [Y/n]:")) return;
				answered = true;
				write("y");
			};
			const result = await run("printf 'Choose [Y/n]: '; read -k 1 answer; printf '\\nANSWER=%s\\n' \"$answer\"", {
				timeout: 15000,
				useUserShell: true,
				pty: {
					cols: 80,
					rows: 24,
					onStdin: writer => {
						write = writer;
						answer();
					},
					onChunk: chunk => {
						screen += chunk;
						answer();
					},
				},
			});
			expect(result.timedOut).toBeUndefined();
			expect(result.exitCode).toBe(0);
			expect(result.output).toContain("ANSWER=y");
		},
	);

	it.skipIf(!pty || !zshPath)(
		"answers a terminal cursor query from a zsh shortcut command so the probe gets its reply (#10214)",
		async () => {
			fs.writeFileSync(path.join(tempDir, ".zshrc"), "");
			pinShell(zshPath!, zshEnv(tempDir));
			// The probe writes a cursor-position query and waits 3 s for the reply, as gh's terminal probe does.
			const result = await run(
				"printf '\\033[6n'; if read -t 3 -s -d R pos; then echo cursor-reply-ok; else echo no-cursor-reply; fi",
				{
					timeout: 15000,
					sessionKey: "zsh-query",
					useUserShell: true,
					pty: { cols: 80, rows: 24, onChunk: () => {} },
				},
			);
			expect(result.cancelled).toBe(false);
			expect(result.output).toContain("cursor-reply-ok");
		},
	);

	itUnix("returns a real PID for background external commands", async () => {
		// Redirected so the job does not hold the output pipe open.
		const result = await run(`${shellQuote(sleepBin)} 30 >/dev/null 2>&1 & echo $!`);
		const pid = Number.parseInt(result.output.trim(), 10);
		expect(pid).toBeGreaterThan(0);
		expect(isAlive(pid)).toBe(true);
		killPid(pid);
	});

	itUnix("does not arm a deadline when timeout is zero", async () => {
		// An accidentally armed deadline would be compressed below the command's runtime.
		shrinkTimers();
		const result = await run("sleep 0.03; echo done", { timeout: 0 });
		expect(result.cancelled).toBe(false);
		expect(result.output.trim()).toBe("done");
	});

	itUnix("returns promptly and runs follow-ups on a fork while native abort cleanup stalls", async () => {
		const originalRun = piNatives.Shell.prototype.run;
		let runCalls = 0;
		const dispatched = Promise.withResolvers<void>();
		vi.spyOn(piNatives.Shell.prototype, "run").mockImplementation(function (this: Shell, options, onChunk) {
			if (++runCalls > 1) return originalRun.call(this, options, onChunk);
			onChunk?.(null, "started\n");
			dispatched.resolve();
			return new Promise(() => {});
		});
		const abortSpy = vi.spyOn(piNatives.Shell.prototype, "abort").mockResolvedValue();
		const controller = new AbortController();
		const promise = run("sleep 10", { signal: controller.signal, sessionKey: "hung-native-abort" });
		await dispatched.promise;
		controller.abort();
		const raced = await Promise.race([promise, Bun.sleep(750).then(() => "timeout" as const)]);
		expect(raced).toMatchObject({ cancelled: true, output: expect.stringContaining("[cancelled]") });
		expect(abortSpy).toHaveBeenCalled();
		expect((await run("echo next", { sessionKey: "hung-native-abort" })).output.trim()).toBe("next");
		expect(runCalls).toBe(2);
	});

	itUnix("restores persistent sessions after native abort cleanup settles", async () => {
		const settled = Promise.withResolvers<ShellRunResult>();
		const dispatched = Promise.withResolvers<void>();
		vi.spyOn(piNatives.Shell.prototype, "run").mockImplementation((_options, onChunk) => {
			onChunk?.(null, "started\n");
			dispatched.resolve();
			return settled.promise;
		});
		vi.spyOn(piNatives.Shell.prototype, "abort").mockResolvedValue();
		const sessionKey = "settled-native-abort";
		const controller = new AbortController();
		const promise = run("sleep 10", { signal: controller.signal, sessionKey });
		await dispatched.promise;
		controller.abort();
		await promise;
		settled.resolve(nativeResult());
		await Bun.sleep(0);
		vi.restoreAllMocks();
		await run("export PI_AFTER_ABORT=still_persistent", { sessionKey });
		expect((await run("printf '%s\n' \"$PI_AFTER_ABORT\"", { sessionKey })).output.trim()).toBe("still_persistent");
	});

	itUnix("drains a session's namespaced cancelled commands, leaving other sessions' alone", async () => {
		// eval `sh()` runs under `eval:<id>`; disposing session `<id>` must wait out its KILL grace.
		const id = crypto.randomUUID();
		const other = crypto.randomUUID();
		const runs: PromiseWithResolvers<ShellRunResult>[] = [];
		let dispatched = Promise.withResolvers<void>();
		vi.spyOn(piNatives.Shell.prototype, "run").mockImplementation(() => {
			const settled = Promise.withResolvers<ShellRunResult>();
			runs.push(settled);
			dispatched.resolve();
			return settled.promise;
		});
		vi.spyOn(piNatives.Shell.prototype, "abort").mockResolvedValue();
		const realSleep = Bun.sleep.bind(Bun);
		const grace = Promise.withResolvers<void>();
		const graceStarted = Promise.withResolvers<void>();
		vi.spyOn(Bun, "sleep").mockImplementation((duration?: number | Date) => {
			if (duration !== 1_250) return realSleep(duration ?? 0);
			graceStarted.resolve();
			return grace.promise;
		});
		const cancel = async (sessionKey: string) => {
			dispatched = Promise.withResolvers<void>();
			const controller = new AbortController();
			const promise = run("sleep 30", { signal: controller.signal, sessionKey });
			await dispatched.promise;
			controller.abort();
			expect((await promise).cancelled).toBe(true);
		};
		try {
			await cancel(`eval:${id}`);
			await cancel(`eval:${other}`);
			let drained = false;
			const drain = drainAbortedShells(id).then(() => {
				drained = true;
			});
			runs[0].resolve(nativeResult());
			await graceStarted.promise;
			await realSleep(0);
			expect(drained).toBe(false);
			// `eval:<other>` stays held; only `eval:<id>`'s grace gates this drain.
			grace.resolve();
			await realSleep(0);
			expect(drained).toBe(true);
			await drain;
		} finally {
			grace.resolve();
			for (const settled of runs) settled.resolve(nativeResult());
			await drainAbortedShells(other);
			releaseShellSessions(id);
			releaseShellSessions(other);
		}
	});

	it("releases a session's own and namespaced shells, leaving other sessions alone", async () => {
		// Shells live under the session key or `<label>:<session id>` (a /loop condition uses
		// `loop-condition:<id>`). Release collects both; other sessions' shells are kept.
		const id = crypto.randomUUID();
		const other = crypto.randomUUID();
		const colonId = `/work/repo:${crypto.randomUUID()}`; // session ids may contain a colon
		const pathLike = `/work/repo:${id}`; // a path prefix is no namespace of `id`
		const cont = { kind: "continue" } as const;
		const runIn = (sessionKey: string, command: string) => run(command, { sessionKey });
		const loop = (sessionId: string, command: string) =>
			evaluateLoopCondition({ command, until: false }, { cwd: tempDir, timeoutMs: 5000, sessionId });
		try {
			for (const [key, name] of [
				[id, "PI_PLAIN"],
				[other, "PI_OTHER"],
				[pathLike, "PI_PATH_KEY"],
				[colonId, "PI_COLON"],
			]) {
				await runIn(key, `${name}=kept`);
				if (key !== pathLike) expect(await loop(key, `${name}_LOOP=kept`)).toEqual(cont);
			}
			releaseShellSessions(id);
			releaseShellSessions(colonId);
			for (const [key, name] of [
				[id, "PI_PLAIN"],
				[colonId, "PI_COLON"],
			]) {
				expect((await runIn(key, `printf "[%s]" "$${name}"`)).output).toBe("[]");
				expect(await loop(key, `test -z "$${name}_LOOP"`)).toEqual(cont);
			}
			expect((await runIn(pathLike, 'printf "[%s]" "$PI_PATH_KEY"')).output).toBe("[kept]");
			expect((await runIn(other, 'printf "[%s]" "$PI_OTHER"')).output).toBe("[kept]");
			expect(await loop(other, 'test "$PI_OTHER_LOOP" = kept')).toEqual(cont);
		} finally {
			for (const key of [id, other, colonId, pathLike]) releaseShellSessions(key);
		}
	});

	itUnix("retains live background jobs when an in-use namespaced shell is released before settling", async () => {
		const id = crypto.randomUUID();
		const pidFile = path.join(tempDir, "pid");
		const gateFile = path.join(tempDir, "gate");
		const liveJobsSpy = vi.spyOn(piNatives.Shell.prototype, "liveBackgroundJobCount");
		const loop = (command: string) =>
			evaluateLoopCondition({ command, until: false }, { cwd: tempDir, timeoutMs: 5000, sessionId: id });
		let pid: number | undefined;
		try {
			const pending = loop(
				`PI_IN_USE_LOOP=kept; ${shellQuote(sleepBin)} 30 >/dev/null 2>&1 & echo $! > ${shellQuote(pidFile)}; while [ ! -f ${shellQuote(gateFile)} ]; do sleep 0.02; done`,
			);
			pid = await waitForPid(pidFile);
			// The cached key goes now; the shell cannot be retained while still in use.
			releaseShellSessions(id);
			expect(liveJobsSpy).not.toHaveBeenCalled();
			fs.writeFileSync(gateFile, "ok");
			expect(await pending).toEqual({ kind: "continue" });
			expect(liveJobsSpy).toHaveBeenCalledTimes(1);
			// Drop the spy's `mock.contexts` so it does not keep the released Shell alive across gc.
			liveJobsSpy.mockRestore();
			// A follow-up starts a fresh shell; the released one stays retained while its child runs.
			expect(await loop('test -z "$PI_IN_USE_LOOP"')).toEqual({ kind: "continue" });
			Bun.gc(true);
			await Bun.sleep(50);
			expect(isAlive(pid)).toBe(true);
		} finally {
			killPid(pid);
			releaseShellSessions(id);
		}
	});

	it("aborts the shell without aborting its native signal when the JavaScript timeout fallback wins", async () => {
		shrinkTimers(undefined, true);
		let nativeSignal: AbortSignal | undefined;
		vi.spyOn(piNatives.Shell.prototype, "run").mockImplementation((options, onChunk) => {
			if (options.signal instanceof AbortSignal) nativeSignal = options.signal;
			onChunk?.(null, "streamed-before-timeout\n");
			return Promise.withResolvers<never>().promise;
		});
		const abortSpy = vi.spyOn(piNatives.Shell.prototype, "abort").mockResolvedValue();
		const result = await run("sleep 10", { timeout: 1000, sessionKey: "explicit-timeout-keeps-native-signal" });
		expect(result.cancelled).toBe(true);
		expect(result.output).toContain("streamed-before-timeout");
		// Native never returned: distinguishable from a confirmed empty run (#10308).
		expect(result.output).toContain("[timed out after 1s; shell unresponsive, output may be incomplete]");
		expect(nativeSignal?.aborted).toBe(false);
		expect(abortSpy).toHaveBeenCalledTimes(1);
	});

	it("explicitly aborts an overlapping one-shot shell when timeout cleanup stalls", async () => {
		shrinkTimers(undefined, true);
		const owner = Promise.withResolvers<ShellRunResult>();
		const isolated = Promise.withResolvers<ShellRunResult>();
		const ownerDispatched = Promise.withResolvers<void>();
		const isolatedDispatched = Promise.withResolvers<void>();
		vi.spyOn(piNatives.Shell.prototype, "run").mockImplementation(options => {
			if (options.command === "owner") {
				ownerDispatched.resolve();
				return owner.promise;
			}
			isolatedDispatched.resolve();
			return isolated.promise;
		});
		const abortSpy = vi.spyOn(piNatives.Shell.prototype, "abort").mockResolvedValue();
		const sessionKey = "stalled-one-shot-timeout";
		const ownerRun = run("owner", { timeout: 0, sessionKey });
		await ownerDispatched.promise;
		const overlapping = run("isolated", { timeout: 1000, sessionKey });
		await isolatedDispatched.promise;
		expect((await overlapping).cancelled).toBe(true);
		expect(abortSpy).toHaveBeenCalledTimes(1);
		isolated.resolve(nativeResult({ timedOut: true }));
		owner.resolve(nativeResult({ exitCode: 0, cancelled: false }));
		await ownerRun;
	});

	it("waits for native timeout teardown to flush piped output", async () => {
		const realSetTimeout = shrinkTimers(ms => (ms === 1000 ? 5 : ms > 1000 ? 50 : ms));
		let nativeSignal: AbortSignal | undefined;
		vi.spyOn(piNatives.Shell.prototype, "run").mockImplementation((options, onChunk) => {
			if (options.signal instanceof AbortSignal) nativeSignal = options.signal;
			const done = Promise.withResolvers<ShellRunResult>();
			realSetTimeout(() => {
				onChunk?.(null, "flushed-during-timeout\n");
				done.resolve(nativeResult({ cancelled: false, timedOut: true }));
			}, 20);
			return done.promise;
		});
		const abortSpy = vi.spyOn(piNatives.Shell.prototype, "abort").mockResolvedValue();
		const result = await run("producer | tail -5", { timeout: 1000, sessionKey: "native-timeout-flushes-pipeline" });
		expect(result.cancelled).toBe(true);
		expect(result.output).toContain("flushed-during-timeout");
		expect(result.output).toContain("[timed out after 1s]");
		expect(result.output).not.toContain("shell unresponsive"); // native-confirmed timeout
		expect(nativeSignal?.aborted).toBe(false);
		expect(abortSpy).not.toHaveBeenCalled();
	});

	itUnix(
		"runs overlapping same-session calls concurrently and keeps the owner usable when one times out",
		async () => {
			const sessionKey = crypto.randomUUID();
			const started = path.join(tempDir, "owner.started");
			const release = path.join(tempDir, "owner.release");
			let ownerSettled = false;
			const owner = run(`${awaitRelease(release, started)}; echo owner-done`, {
				timeout: 10_000,
				sessionKey,
			}).finally(() => {
				ownerSettled = true;
			});
			try {
				await pollUntil(() => fs.existsSync(started));
				expect(fs.existsSync(started)).toBe(true);
				// A serialized call could not finish until the owner is released.
				expect(await run("echo B-done", { sessionKey })).toMatchObject({
					exitCode: 0,
					output: expect.stringContaining("B-done"),
				});
				expect(ownerSettled).toBe(false);
				// The overlap degrades to an isolated shell whose timeout must not touch the owner's session.
				expect((await run("sleep 5", { timeout: 100, sessionKey })).cancelled).toBe(true);
			} finally {
				fs.writeFileSync(release, "");
			}
			expect(await owner).toMatchObject({ exitCode: 0, output: expect.stringContaining("owner-done") });
			expect((await run('echo "still-ok"', { sessionKey })).output).toContain("still-ok");
		},
	);

	itUnix(
		"streams large output in coalesced chunks with bounded memory",
		async () => {
			// Past the truncation cap the streaming + middle-elision path is volume-independent.
			const lineCount = 100_000;
			const chunks: string[] = [];
			const result = await run(`seq 1 ${lineCount}`, { timeout: 10_000, onChunk: chunk => chunks.push(chunk) });
			expect(result).toMatchObject({ exitCode: 0, cancelled: false });
			expect(chunks.join("")).toContain("1\n2\n3\n");
			expect(result.totalLines).toBeGreaterThanOrEqual(lineCount);
			expect(result.outputBytes).toBeLessThanOrEqual(DEFAULT_MAX_BYTES + ARTIFACT_HEAD_BYTES_DEFAULT + 1024);
			// BSD `seq` prints large numbers in scientific notation, so compare numerically.
			const tail = result.output
				.split("\n")
				.slice(-1000)
				.map(line => Number(line.trim()))
				.filter(Number.isFinite);
			expect(tail.some(value => value >= lineCount - 500 && value <= lineCount)).toBe(true);
			// Coalesced by the read buffer: neither line-by-line nor buffered whole.
			expect(chunks.length).toBeLessThan(lineCount / 100);
		},
		15_000,
	);

	itUnix("bounds spilled output to the configured inline windows (#23172)", async () => {
		cfgToolsArtifactSpillThreshold.set(Settings.instance, 12);
		cfgToolsArtifactHeadBytes.set(Settings.instance, 4);
		cfgToolsArtifactTailBytes.set(Settings.instance, 6);
		cfgToolsArtifactTailLines.set(Settings.instance, 50);
		const result = await run(`seq 1 3000 | awk '{print "line " $1 " xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}'`, {
			timeout: 10_000,
		});
		// The 4 KiB head and 6 KiB tail are each held to 50 lines, around the elision marker.
		const lines = result.output.trimEnd().split("\n");
		expect(lines).toHaveLength(101);
		expect(lines[0]).toStartWith("line 1 ");
		expect(lines[49]).toStartWith("line 50 ");
		expect(lines[50]).toContain("elided");
		expect(lines[51]).toStartWith("line 2951 ");
		expect(lines[100]).toStartWith("line 3000 ");
	});

	it.skipIf(!unix || !fs.existsSync(snapshotBash))(
		"sources snapshot env vars and compound aliases across session commands (#3234)",
		async () => {
			// Alias bodies are re-read as shell input, so a Fedora-style compound `which` alias runs whole.
			const snapshotPath = path.join(tempDir, "snapshot.sh");
			fs.writeFileSync(
				snapshotPath,
				[
					"unalias -a 2>/dev/null || true",
					"shopt -s expand_aliases",
					"export PI_SNAPSHOT_TEST=from_snapshot",
					"alias -- shout='(echo one; echo two) | tr a-z A-Z && echo done'",
					"",
				].join("\n"),
			);
			mockShellConfig(snapshotBash, { HOME: Bun.env.HOME ?? tempDir });
			vi.spyOn(shellSnapshot, "getOrCreateSnapshot").mockResolvedValue(snapshotPath);
			await run("true", { sessionKey: "snapshot-test" });
			const result = await run("shout\necho $PI_SNAPSHOT_TEST", { sessionKey: "snapshot-test" });
			expect(result).toMatchObject({ cancelled: false, exitCode: 0 });
			expect(result.output.trim().split("\n")).toEqual(["ONE", "TWO", "done", "from_snapshot"]);
		},
	);

	it.skipIf(!unix || !fs.existsSync(snapshotBash))(
		"sources large bash functions without base64 eval wrappers",
		async () => {
			const bashPath = path.join(tempDir, "test-bash");
			fs.symlinkSync(snapshotBash, bashPath);
			const body = Array.from({ length: 200 }, (_, index) => `    echo "snapshot ${index}"`).join("\n");
			fs.writeFileSync(path.join(tempDir, ".bashrc"), `pi_snapshot_large_function ()\n{\n${body}\n}\n`);
			vi.spyOn(os, "homedir").mockReturnValue(tempDir);
			mockShellConfig(bashPath, { HOME: tempDir });
			const snapshotPath = await shellSnapshot.getOrCreateSnapshot(bashPath, {
				PATH: Bun.env.PATH ?? "",
				HOME: tempDir,
			});
			const snapshot = fs.readFileSync(snapshotPath!, "utf8");
			expect(snapshot).toContain("pi_snapshot_large_function");
			expect(snapshot).not.toContain("base64 -d");
			const result = await run("printf 'snapshot_ok\\n'", { sessionKey: "large-function-snapshot" });
			expect(result).toMatchObject({ cancelled: false, output: "snapshot_ok\n" });
		},
	);

	it("does not allow exec to replace the host", async () => {
		const result = await run("exec echo hi");
		expect(result.cancelled).toBe(false);
		expect(result.exitCode).not.toBeUndefined();
		if (!result.output.includes("hi")) expect(result.output.toLowerCase()).toContain("exec");
	});

	itUnix("completes even when background job keeps stdout pipe open", async () => {
		const raced = await Promise.race([
			run("{ sleep 2; echo late; } & echo immediate"),
			Bun.sleep(750).then(() => "timeout" as const),
		]);
		expect(raced).toMatchObject({ cancelled: false, exitCode: 0, output: expect.stringContaining("immediate") });
	});

	const endings = [
		["timeout", "foreground"],
		["timeout", "background"],
		["abort", "foreground"],
		["abort", "background"],
	] as const;
	// Only an orphan needs the longer timeout: giving up on its cleanup takes 5s, and the marker is checked after that.
	itUnix.each(endings)(
		"kills (not orphans) the %s-ended %s process before follow-up output",
		async (ending, where) => {
			const marker = path.join(tempDir, "marker.txt");
			const release = path.join(tempDir, "marker.release");
			const started = path.join(tempDir, "marker.started");
			// The writer holds this FIFO open for as long as it lives, so its end of file proves the writer gone.
			const lifeline = path.join(tempDir, "marker.lifeline");
			expect(Bun.spawnSync(["mkfifo", lifeline]).exitCode).toBe(0);
			const lifelineFd = fs.openSync(lifeline, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
			const writer = `{ ${awaitRelease(release, started)}; echo done > ${shellQuote(marker)}; } 9> ${shellQuote(lifeline)}`;
			// Backgrounded writers survive the foreground `sleep` unless the whole group is killed.
			const command = where === "background" ? `${writer} & sleep 10; echo follow-up` : `${writer}; echo follow-up`;
			const controller = new AbortController();
			const sessionKey = crypto.randomUUID();
			const timeout = ending === "timeout" ? 50 : 10_000;
			// The clock starts once the writer runs; otherwise a slow start would time out with nothing to orphan.
			const deadline = new piNatives.ShellDeadline(timeout);
			deadline.pause();
			try {
				const promise = run(command, { timeout, deadline, signal: controller.signal, sessionKey });
				while (!fs.existsSync(started)) await Bun.sleep(2);
				if (ending === "abort") controller.abort();
				else deadline.resume();
				const result = await promise;
				expect(result.cancelled).toBe(true);
				expect(result.output).toContain(ending === "timeout" ? "timed out" : "[cancelled]");
				expect(result.output).not.toContain("follow-up");
				const gone = writersGone(lifelineFd);
				// An aborted run returns before its kill has landed. An orphan outlives that cleanup, then writes the marker.
				await Promise.race([gone, drainAbortedShells(sessionKey)]);
				fs.writeFileSync(release, "");
				await gone;
				expect(fs.existsSync(marker)).toBe(false);
			} finally {
				fs.closeSync(lifelineFd);
				releaseShellSessions(sessionKey);
			}
		},
		15_000,
	);

	it.skipIf(!unix).each(["timeout", "abort"] as const)(
		"keeps the session's variables and background jobs when a later command ends by %s, as Ctrl+C does",
		async ending => {
			const sessionKey = crypto.randomUUID();
			const started = await run(`${shellQuote(sleepBin)} 30 >/dev/null 2>&1 & bg=$!; echo $bg`, { sessionKey });
			const pid = Number.parseInt(started.output.trim(), 10);
			expect(pid).toBeGreaterThan(0);
			try {
				const controller = new AbortController();
				const laterStarted = path.join(tempDir, "later.started");
				const later = run(`touch ${shellQuote(laterStarted)}; sleep 10`, {
					timeout: ending === "timeout" ? 200 : 10_000,
					signal: controller.signal,
					sessionKey,
				});
				if (ending === "abort") {
					await pollUntil(() => fs.existsSync(laterStarted));
					controller.abort();
				}
				expect((await later).cancelled).toBe(true);
				expect((await run('echo "$bg"', { sessionKey })).output.trim()).toBe(String(pid));
				expect(isAlive(pid)).toBe(true);
			} finally {
				killPid(pid);
				releaseShellSessions(sessionKey);
			}
		},
	);

	it("starts a per-job :async: shell as a copy of the seed session's shell", async () => {
		await executeBash("export SEEDED=yes; seeded_fn() { echo fn-ok; }", { sessionKey: "seed-probe", cwd: tempDir });
		const job = await executeBash('echo "$SEEDED"; seeded_fn; export SEEDED=changed', {
			sessionKey: "seed-probe:async:job1",
			seedSessionKey: "seed-probe",
			cwd: tempDir,
		});
		expect(job.output).toBe("yes\nfn-ok\n");
		expect((await executeBash('echo "$SEEDED"', { sessionKey: "seed-probe", cwd: tempDir })).output).toBe("yes\n");
	});

	// A per-job `:async:` shell leaves the reuse map at teardown (kill-on-drop). A plain `&` child
	// keeps it retained via `liveBackgroundJobCount`; pi's `nohup` detaches the operand's tree, which
	// writes its own pid before `exec`ing the long sleep (`$!` would name the job, not the survivor).
	it.skipIf(!unix).each([
		[
			"plain-`&`",
			(pidFile: string) => `${shellQuote(sleepBin)} 30 >/dev/null 2>&1 & echo $! > ${shellQuote(pidFile)}`,
		],
		[
			"nohup-detached",
			(pidFile: string) =>
				`nohup sh -c ${shellQuote(`echo $$ > ${shellQuote(pidFile)}; exec ${shellQuote(sleepBin)} 30`)} >/dev/null 2>&1 &`,
		],
	] as const)("keeps a per-job :async: shell's %s background process alive across turns", async (label, command) => {
		const pidFile = path.join(tempDir, "pid");
		const prefix = `${label}-${crypto.randomUUID()}:async:`;
		let pid: number | undefined;
		try {
			const res = await executeBash(command(pidFile), { sessionKey: `${prefix}job1`, cwd: tempDir });
			expect(res.cancelled).toBe(false);
			pid = await waitForPid(pidFile);
			// A later turn on a different per-job shell must not have killed it.
			await executeBash("true", { sessionKey: `${prefix}job2`, cwd: tempDir });
			expect(isAlive(pid)).toBe(true);
		} finally {
			killPid(pid);
		}
	});
});
