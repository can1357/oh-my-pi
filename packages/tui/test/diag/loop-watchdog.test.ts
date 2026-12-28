import { samplingProfilerStackTraces } from "bun:jsc";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	createJscLoopSampler,
	type LoopSample,
	type LoopSampleFrame,
	type LoopSampler,
	summarizeBlock,
} from "@oh-my-pi/pi-tui/diag/loop-sampler";
import { LoopWatchdog, type LoopWatchdogOptions } from "@oh-my-pi/pi-tui/diag/loop-watchdog";
import {
	currentLoopPhase,
	logger,
	popLoopPhase,
	pushLoopPhase,
	resetLoopPhaseWindow,
	TempDir,
	takeLoopPhaseAttribution,
} from "@oh-my-pi/pi-utils";

function harness(options: LoopWatchdogOptions = {}) {
	let now = 0;
	let cpu = 0;
	const timers: Array<() => void> = [];
	const handle = { cancel: vi.fn(), unref: vi.fn() };
	const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	const wd = new LoopWatchdog({
		now: () => now,
		cpuNow: () => cpu,
		sampler: null,
		schedule: cb => {
			timers.push(cb);
			return handle;
		},
		...options,
	});
	return {
		wd,
		timers,
		handle,
		warn,
		setNow(value: number, cpuMs = 0) {
			now = value;
			cpu = cpuMs;
		},
		span(phase: string, from: number, to: number) {
			now = from;
			pushLoopPhase(phase);
			now = to;
			popLoopPhase();
		},
		tick(value: number) {
			now = value;
			timers.at(-1)!();
		},
	};
}

function warning(blockedMs: number, phase = "unknown", extra: object = {}): [string, Record<string, unknown>] {
	return ["ui.loop-blocked", { blockedMs, cpuMs: expect.any(Number), phase, ...extra }];
}

function drain(): void {
	resetLoopPhaseWindow();
	while (currentLoopPhase() !== undefined) popLoopPhase();
}
beforeEach(drain);
afterEach(() => {
	vi.restoreAllMocks();
	drain();
});

describe("LoopWatchdog", () => {
	test("logs the post-deadline portion of a completed phase on the rising edge only", () => {
		const h = harness();
		h.wd.start();
		h.tick(250);
		h.span("render", 470, 810);
		h.tick(810);
		h.span("deduped", 1060, 1370);
		h.tick(1370);
		h.span("recovery", 1620, 1670);
		h.tick(1670);
		h.tick(2230);
		expect(h.warn.mock.calls).toEqual([warning(310, "render", { phaseMs: 310 }), warning(310)]);
	});

	test.each([
		[0, 240, "unknown", {}],
		[250, 600, "render", { phaseMs: 350 }],
		[599, 600, "unknown", {}],
	] as const)("attributes only a dominant post-deadline phase after restart (%s–%s)", (from, to, phase, extra) => {
		const h = harness();
		h.wd.start();
		h.wd.stop();
		h.span("stopped", 0, 0);
		expect(takeLoopPhaseAttribution()).toBeUndefined();
		h.wd.start();
		h.span("render", from, to);
		h.tick(600);
		expect(h.warn.mock.calls).toEqual([warning(350, phase, extra)]);
	});

	test("stopping an idle watchdog does not disarm an active one's attribution", () => {
		const idle = harness().wd;
		const h = harness();
		h.wd.start();
		idle.stop();
		h.span("render", 250, 600);
		h.tick(600);
		expect(h.warn.mock.calls).toEqual([warning(350, "render", { phaseMs: 350 })]);
	});

	test("unrefs every arm, cancels on stop, and ignores a stale callback even after restart", () => {
		const h = harness();
		h.wd.start();
		h.tick(250);
		expect(h.handle.unref).toHaveBeenCalledTimes(2);
		const stale = h.timers[1]!;
		h.wd.stop();
		expect(h.handle.cancel).toHaveBeenCalledTimes(1);
		h.setNow(600);
		stale();
		h.wd.start();
		h.setNow(1160);
		stale();
		expect(h.timers).toHaveLength(3);
		expect(h.warn).not.toHaveBeenCalled();
	});

	test("isStalled covers an overdue tick and the grace window following it", () => {
		const h = harness();
		h.wd.start();
		for (const [time, stalled] of [
			[400, false],
			[560, true],
		] as const) {
			h.setNow(time);
			expect(h.wd.isStalled()).toBe(stalled);
		}
		h.tick(560);
		for (const [time, stalled] of [
			[800, true],
			[811, false],
		] as const) {
			h.setNow(time);
			expect(h.wd.isStalled()).toBe(stalled);
		}
		h.wd.stop();
		h.setNow(5000);
		expect(h.wd.isStalled()).toBe(false);
	});

	// #5372: duration alone cannot distinguish CPU work, even throttled, from suspension.
	test.each([82000, 8200, 3])("classifies an 82-second gap consuming %s CPU ms", cpuMs => {
		const h = harness();
		h.wd.start();
		h.setNow(82_641, cpuMs);
		const stalled = cpuMs > 3;
		expect(h.wd.isStalled()).toBe(stalled);
		h.tick(82_641);
		expect(h.wd.isStalled()).toBe(stalled);
		expect(h.warn.mock.calls).toEqual(stalled ? [warning(82_391, "unknown", { cpuMs })] : []);
	});

	test("bounds healthy CPU reads per second and excludes prior windows from stall accounting", () => {
		let cpu = 0;
		const cpuNow = vi.fn(() => cpu);
		const h = harness({ intervalMs: 100, thresholdMs: 100, sleepMs: 10_000, cpuNow });
		h.wd.start();
		const seconds = 3;
		for (let time = 100; time <= seconds * 1000; time += 100) {
			cpu += 50;
			h.tick(time);
		}
		expect(cpuNow.mock.calls.length).toBeLessThanOrEqual(1 + seconds);
		cpuNow.mockClear();
		cpu += 300;
		h.setNow(3500);
		expect(h.wd.isStalled()).toBe(true);
		expect(cpuNow).not.toHaveBeenCalled();
		h.tick(3500);
		expect(h.warn.mock.calls).toEqual([warning(400, "unknown", { cpuMs: 300 })]);
		h.setNow(20_000);
		expect(h.wd.isStalled()).toBe(false);
	});
});

const UNKNOWN_LINE = 4294967295;

function frame(name: string, url: string, line: number): LoopSampleFrame {
	return { name, url, line };
}

/** `count` consecutive one-millisecond samples starting at `fromMs`; `stackAt(i)` is innermost first. */
function samplesFrom(fromMs: number, count: number, stackAt: (i: number) => LoopSampleFrame[]): LoopSample[] {
	return Array.from({ length: count }, (_, i) => ({ atMs: fromMs + i, frames: stackAt(i) }));
}

function sampled() {
	const pending: LoopSample[] = [];
	const drain = () => pending.splice(0);
	const sampler: LoopSampler = { start() {}, stop() {}, discard: drain, drain };
	return { ...harness({ sampler, sleepMs: 5_000 }), enqueue: (...samples: LoopSample[]) => pending.push(...samples) };
}

const MAIN = frame("main", "/work/pi/packages/coding-agent/src/main.ts", 5);
const RENDER = frame("render", "/work/pi/packages/tui/src/tui.ts", 20);

test("attributes a late tick only to samples in the blocked window", () => {
	const h = sampled();
	h.wd.start();
	h.enqueue(
		...samplesFrom(0, 5, () => [MAIN]),
		...samplesFrom(400, 4, i => [i === 3 ? MAIN : frame("hot", "/work/pi/packages/tui/src/new.ts", 42), RENDER]),
	);
	h.tick(560);
	expect(h.warn.mock.calls).toEqual([
		warning(310, "unknown", {
			cause: "hot (tui/src/new.ts:42)",
			causeShare: 0.75,
			top: ["render (tui/src/tui.ts:20) 100%"],
		}),
	]);
});

test.each([
	["healthy", [250], 810, 310],
	["suspended", [10_250], 10_810, 310],
	["deduped then recovered", [600, 1200, 1450], 2010, 310],
] as const)("drains samples on %s ticks without logging another warning", (kind, ticks, next, blocked) => {
	const h = sampled();
	h.wd.start();
	for (const time of ticks) {
		h.enqueue({ atMs: time, frames: [RENDER, MAIN] });
		h.tick(time);
	}
	const before = kind === "deduped then recovered" ? 1 : 0;
	expect(h.warn).toHaveBeenCalledTimes(before);
	h.tick(next);
	expect(h.warn.mock.calls.slice(before)).toEqual([warning(blocked)]);
});

test("PI_LOOP_SAMPLER=0 disables the JSC sampler", () => {
	const previous = Bun.env.PI_LOOP_SAMPLER;
	Bun.env.PI_LOOP_SAMPLER = "0";
	try {
		expect(createJscLoopSampler()).toBeNull();
	} finally {
		if (previous === undefined) delete Bun.env.PI_LOOP_SAMPLER;
		else Bun.env.PI_LOOP_SAMPLER = previous;
	}
});

/** Burns the JS thread for `ms`; its name is what the real sampler must report. */
function blockLoopInSamplerProbe(ms: number): number {
	const end = performance.now() + ms;
	let acc = 0;
	while (performance.now() < end) {
		for (let i = 0; i < 1_000; i++) acc += Math.sqrt(i + (acc % 7));
	}
	return acc;
}

/** Whether the profiler records a sample while the loop blocks; bounded, so a profiler that never records fails the test instead of hanging the child. */
function recordsWhileBlocking(): boolean {
	for (let i = 0; i < 100; i++) {
		blockLoopInSamplerProbe(10);
		if (samplingProfilerStackTraces().traces.length > 0) return true;
	}
	return false;
}

/**
 * This process's environment without its `BUN_JSC_*` variables and `BUN_OPTIONS`, for a child `bun`: the reset
 * rightly leaves alone a profile those may ask for, so this run's must not reach the child.
 */
function envWithoutProfileOptions(): Record<string, string | undefined> {
	return Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !name.startsWith("BUN_JSC_") && name !== "BUN_OPTIONS"),
	);
}

/** Where the process's command line cannot be read, the reset leaves every profile alone and never resets. */
const commandLineReadable = fs.existsSync("/proc/self/cmdline");

describe("LoopWatchdog with the JSC sampler", () => {
	test("keeps the sampling interval when the last watchdog pauses the profiler", async () => {
		const samplerModule = Bun.resolveSync("@oh-my-pi/pi-tui/diag/loop-sampler", import.meta.dir);
		const script = [
			'import { spyOn } from "bun:test";',
			'import * as jsc from "bun:jsc";',
			`import { createJscLoopSampler } from ${JSON.stringify(samplerModule)};`,
			'const start = spyOn(jsc, "startSamplingProfiler");',
			'const pause = spyOn(jsc, "profile");',
			"const first = createJscLoopSampler();",
			"const second = createJscLoopSampler();",
			"first.start(); second.start(); first.stop(); second.stop();",
			"console.log(JSON.stringify([start.mock.calls, pause.mock.calls.map(call => call[1])]));",
		].join("\n");
		const proc = Bun.spawnSync([process.execPath, "--no-env-file", "--no-install", "--eval", script], {
			env: { ...process.env, PI_LOOP_SAMPLER: "1" },
		});
		expect(proc.exitCode, proc.stderr.toString()).toBe(0);
		const [starts, pauses] = JSON.parse(proc.stdout.toString());
		expect(starts).toHaveLength(1);
		expect(pauses).toEqual([starts[0][1]]);
	});

	test.skipIf(createJscLoopSampler() === null)("names the function that blocked the loop", () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		let scheduled: (() => void) | undefined;
		const wd = new LoopWatchdog({
			intervalMs: 50,
			thresholdMs: 50,
			schedule: cb => {
				scheduled = cb;
				return {};
			},
		});
		try {
			wd.start();
			blockLoopInSamplerProbe(400);
			scheduled?.();
		} finally {
			wd.stop();
		}

		expect(warnSpy).toHaveBeenCalledTimes(1);
		const ctx = warnSpy.mock.calls[0]![1] as { cause?: string; top?: string[] };
		const named = [ctx.cause ?? "", ...(ctx.top ?? [])].join("\n");
		expect(named).toContain("blockLoopInSamplerProbe");
	});

	test.skipIf(createJscLoopSampler() === null)(
		"pauses the profiler once the last running watchdog stops",
		async () => {
			// The VM has one profiler, and in a run without --isolate a watchdog another test file left
			// running shares this file's count of running samplers and keeps it sampling: run in a fresh process.
			const watchdogModule = Bun.resolveSync("@oh-my-pi/pi-tui/diag/loop-watchdog", import.meta.dir);
			const script = [
				'import { samplingProfilerStackTraces } from "bun:jsc";',
				`import { LoopWatchdog } from ${JSON.stringify(watchdogModule)};`,
				blockLoopInSamplerProbe.toString(),
				recordsWhileBlocking.toString(),
				"const schedule = () => ({});",
				"const first = new LoopWatchdog({ schedule });",
				"const second = new LoopWatchdog({ schedule });",
				"first.start();",
				"second.start();",
				"first.stop();",
				"const recordsWhileSecondRuns = recordsWhileBlocking();",
				"second.stop();",
				// A sample left in the buffer keeps the functions on its stack from being collected.
				"blockLoopInSamplerProbe(50);",
				"const samplesAfterLastStop = samplingProfilerStackTraces().traces.length;",
				"first.start();",
				"const recordsAfterRestart = recordsWhileBlocking();",
				"first.stop();",
				"process.stdout.write(JSON.stringify({ recordsWhileSecondRuns, samplesAfterLastStop, recordsAfterRestart }));",
			].join("\n");
			const proc = Bun.spawn([process.execPath, "--no-env-file", "--no-install", "--eval", script], {
				stdout: "pipe",
				stderr: "pipe",
				timeout: 4_000,
				killSignal: "SIGKILL",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);

			expect(exitCode, stderr).toBe(0);
			expect(JSON.parse(stdout)).toEqual({
				recordsWhileSecondRuns: true,
				samplesAfterLastStop: 0,
				recordsAfterRestart: true,
			});
		},
	);

	test.skipIf(createJscLoopSampler() === null)(
		"leaves a running profile alone where it cannot read the command line",
		async () => {
			using dir = TempDir.createSync("@pi-tui-no-cmdline-");
			const samplerModule = Bun.resolveSync("@oh-my-pi/pi-tui/diag/loop-sampler", import.meta.dir);
			const script = [
				'import { samplingProfilerStackTraces, startSamplingProfiler } from "bun:jsc";',
				`import { resetSamplingProfilerForTest } from ${JSON.stringify(samplerModule)};`,
				blockLoopInSamplerProbe.toString(),
				recordsWhileBlocking.toString(),
				// Stands for a profile asked for with `bun test --cpu-prof` on a platform with no command line to read.
				"startSamplingProfiler(undefined, 10_000);",
				"blockLoopInSamplerProbe(100);",
				`resetSamplingProfilerForTest(${JSON.stringify(path.join(dir.path(), "cmdline"))});`,
				'const kept = samplingProfilerStackTraces().traces.some(trace => trace.frames.some(frame => frame.name === "blockLoopInSamplerProbe"));',
				"process.stdout.write(JSON.stringify({ kept, records: recordsWhileBlocking() }));",
			].join("\n");
			const proc = Bun.spawn([process.execPath, "--no-env-file", "--no-install", "--eval", script], {
				env: envWithoutProfileOptions(),
				stdout: "pipe",
				stderr: "pipe",
				timeout: 10_000,
				killSignal: "SIGKILL",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);

			expect(exitCode, stderr).toBe(0);
			expect(JSON.parse(stdout)).toEqual({ kept: true, records: true });
		},
		20_000,
	);

	// Without a command line to read, the reset leaves the profile alone before it looks at the variable.
	test.skipIf(createJscLoopSampler() === null || !commandLineReadable)(
		"leaves a whole-run JSC profile running at a test file's start",
		async () => {
			using dir = TempDir.createSync("@pi-tui-whole-run-profile-");
			const file = path.join(dir.path(), "records.test.ts");
			await Bun.write(
				file,
				[
					'import { samplingProfilerStackTraces } from "bun:jsc";',
					'import { expect, test } from "bun:test";',
					blockLoopInSamplerProbe.toString(),
					recordsWhileBlocking.toString(),
					'test("the whole-run profile still records", () => {',
					"	expect(recordsWhileBlocking()).toBe(true);",
					"});",
				].join("\n"),
			);
			// From the package directory, so its test preload runs after JSC started the whole-run profile. Bun reads
			// the option name after `BUN_JSC_` in any case, so this spelling turns the profile on too.
			const proc = Bun.spawn([process.execPath, "test", file], {
				cwd: path.join(import.meta.dir, "../.."),
				env: { ...envWithoutProfileOptions(), BUN_JSC_usesamplingprofiler: "1" },
				stdout: "pipe",
				stderr: "pipe",
				timeout: 20_000,
				killSignal: "SIGKILL",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);

			expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
		},
		30_000,
	);

	/** Ways to ask Bun for a CPU profile of `files` written to `dir` that `process.execArgv` does not show. */
	const cpuProfileLaunches: [
		form: string,
		launch: (dir: string, files: string[]) => { args: string[]; env?: object },
	][] = [
		[
			"`bun test --cpu-prof`",
			(dir, files) => ({ args: ["test", "--isolate", "--cpu-prof", "--cpu-prof-dir", dir, ...files] }),
		],
		// `-t` takes `--` as its value, so Bun still reads the flags after it.
		[
			"`bun test -t -- --cpu-prof`",
			(dir, files) => ({ args: ["test", "--isolate", "-t", "--", "--cpu-prof", "--cpu-prof-dir", dir, ...files] }),
		],
		// Bun puts these tokens after argv[0], so the command line holds neither `test` nor the flag.
		[
			"`BUN_OPTIONS='test --cpu-prof' bun`",
			(dir, files) => ({ args: files, env: { BUN_OPTIONS: `test --isolate --cpu-prof --cpu-prof-dir=${dir}` } }),
		],
	];
	for (const [form, launch] of cpuProfileLaunches) {
		// Before Bun 1.5.0, `bun test --cpu-prof` runs no CPU profile at all, so there is nothing to keep; without a
		// command line to read, the reset leaves every profile alone, so no request is looked for.
		test.skipIf(
			createJscLoopSampler() === null || Bun.semver.order(Bun.version, "1.5.0") < 0 || !commandLineReadable,
		)(
			`keeps a CPU profile asked for with ${form} running through each test file's start`,
			async () => {
				using dir = TempDir.createSync("@pi-tui-cpu-prof-");
				// The test's name holds `--`, which `-t --` selects.
				const blockingFile = (fn: string) =>
					[
						'import { test } from "bun:test";',
						blockLoopInSamplerProbe.toString().replace("blockLoopInSamplerProbe", fn),
						`test("blocks the loop -- in ${fn}", () => {`,
						`	${fn}(200);`,
						"});",
					].join("\n");
				const first = path.join(dir.path(), "a-first.test.ts");
				const second = path.join(dir.path(), "b-second.test.ts");
				const profiles = path.join(dir.path(), "profiles");
				await Bun.write(first, blockingFile("blockInFirstFile"));
				await Bun.write(second, blockingFile("blockInSecondFile"));
				const { args, env } = launch(profiles, [first, second]);
				// From the package directory, so the package's test preload runs before each file.
				const proc = Bun.spawn([process.execPath, ...args], {
					cwd: path.join(import.meta.dir, "../.."),
					env: { ...envWithoutProfileOptions(), ...env },
					stdout: "pipe",
					stderr: "pipe",
					timeout: 20_000,
					killSignal: "SIGKILL",
				});
				const [stdout, stderr, exitCode] = await Promise.all([
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
					proc.exited,
				]);
				expect(exitCode, `${stdout}\n${stderr}`).toBe(0);

				const [profile] = await Array.fromAsync(new Bun.Glob("*.cpuprofile").scan(profiles));
				const { nodes } = (await Bun.file(path.join(profiles, profile!)).json()) as {
					nodes: { callFrame: { functionName: string } }[];
				};
				const sampled = new Set(nodes.map(node => node.callFrame.functionName));
				expect({ first: sampled.has("blockInFirstFile"), second: sampled.has("blockInSecondFile") }).toEqual({
					first: true,
					second: true,
				});
			},
			30_000,
		);
	}

	// Without a command line to read (macOS, Windows), the reset never acts, so a leftover profile stays running.
	test.skipIf(createJscLoopSampler() === null || !commandLineReadable)(
		"starts each test file with the profiler paused when an earlier file left a watchdog running",
		async () => {
			// `bun test --isolate` gives each file a new global on the same VM. A file that ends with its
			// watchdog started (a timed-out test skips its teardown) never ticks again to drain or pause the
			// profiler, whose samples keep each later file's global alive: the package's test preload pauses it.
			using dir = TempDir.createSync("@pi-tui-retired-watchdog-");
			const watchdogModule = Bun.resolveSync("@oh-my-pi/pi-tui/diag/loop-watchdog", import.meta.dir);
			const leaves = path.join(dir.path(), "a-leaves-watchdog.test.ts");
			const next = path.join(dir.path(), "b-next-file.test.ts");
			await Bun.write(
				leaves,
				[
					'import { test } from "bun:test";',
					`import { LoopWatchdog } from ${JSON.stringify(watchdogModule)};`,
					blockLoopInSamplerProbe.toString(),
					'test("leaves its watchdog running", () => {',
					"	new LoopWatchdog({ schedule: () => ({}) }).start();",
					"	blockLoopInSamplerProbe(100);",
					"});",
				].join("\n"),
			);
			await Bun.write(
				next,
				[
					'import { samplingProfilerStackTraces } from "bun:jsc";',
					'import { expect, test } from "bun:test";',
					blockLoopInSamplerProbe.toString(),
					recordsWhileBlocking.toString(),
					'test("finds the profiler paused and empty", () => {',
					"	const heldSamples = samplingProfilerStackTraces().traces.length;",
					"	expect({ heldSamples, records: recordsWhileBlocking() }).toEqual({ heldSamples: 0, records: false });",
					"});",
				].join("\n"),
			);
			// From the package directory, so the child reads the package's bunfig.toml and its test preload.
			const proc = Bun.spawn([process.execPath, "test", "--isolate", leaves, next], {
				cwd: path.join(import.meta.dir, "../.."),
				env: envWithoutProfileOptions(),
				stdout: "pipe",
				stderr: "pipe",
				timeout: 20_000,
				killSignal: "SIGKILL",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);

			expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
		},
		30_000,
	);

	test.skipIf(createJscLoopSampler() === null)(
		"pauses the profiler when startHost throws after starting its watchdog",
		async () => {
			const resolve = (id: string) => JSON.stringify(Bun.resolveSync(id, import.meta.dir));
			const script = [
				'import { samplingProfilerStackTraces } from "bun:jsc";',
				`import { createSurface, startHost } from ${resolve("@oh-my-pi/pi-tui")};`,
				`import { memoryTerminal } from ${resolve("@oh-my-pi/pi-tui/testing/memory-terminal")};`,
				`import { loadThemeSync } from ${resolve("@oh-my-pi/pi-tui/theme/loader")};`,
				blockLoopInSamplerProbe.toString(),
				recordsWhileBlocking.toString(),
				"const terminal = memoryTerminal({ columns: 40, rows: 10 });",
				"const failure = await startHost({",
				"	surface: createSurface(() => ({})),",
				'	theme: () => loadThemeSync("dark"),',
				"	native: false,",
				"	driver: terminal.options,",
				'	beforeTerminalRenderer: () => { throw new Error("painters failed to load"); },',
				'}).then(() => "started", error => error.message);',
				"process.stdout.write(JSON.stringify({ failure, records: recordsWhileBlocking() }));",
			].join("\n");
			const proc = Bun.spawn([process.execPath, "--no-env-file", "--no-install", "--eval", script], {
				stdout: "pipe",
				stderr: "pipe",
				timeout: 10_000,
				killSignal: "SIGKILL",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);

			expect(exitCode, stderr).toBe(0);
			expect(JSON.parse(stdout)).toEqual({ failure: "painters failed to load", records: false });
		},
		20_000,
	);
});

describe("summarizeBlock", () => {
	test("returns undefined without samples", () => {
		expect(summarizeBlock([], 300)).toBeUndefined();
	});

	test("skips native frames for the cause, falling back to the innermost named frame", () => {
		const native = frame("now", "", UNKNOWN_LINE);
		const spin = frame("spin", "/work/pi/packages/tui/src/spin.ts", 12);
		expect(
			summarizeBlock(
				samplesFrom(0, 10, () => [native, spin]),
				100,
			),
		).toEqual({
			cause: "spin (tui/src/spin.ts:12)",
			share: 1,
			top: [],
		});

		const allNative = samplesFrom(0, 10, () => [frame("", "", UNKNOWN_LINE), frame("sort", "", UNKNOWN_LINE)]);
		expect(summarizeBlock(allNative, 100)?.cause).toBe("sort");
	});

	test("shortens packages, node_modules and other paths", () => {
		const cause = (url: string) =>
			summarizeBlock(
				samplesFrom(0, 1, () => [frame("fn", url, 3)]),
				10,
			)?.cause;
		expect(cause("/work/pi/packages/coding-agent/src/session/agent-session.ts")).toBe(
			"fn (coding-agent/src/session/agent-session.ts:3)",
		);
		expect(cause("/home/u/proj/node_modules/marked/lib/marked.esm.js")).toBe("fn (nm/marked/lib/marked.esm.js:3)");
		expect(cause("/tmp/scratch/run.ts")).toBe("fn (run.ts:3)");
	});

	test("lists callers present in at least half the window, outermost first, at the hottest line", () => {
		const url = "/work/pi/packages/tui/src/x.ts";
		const lines = [10, 10, 11, 10];
		const samples = samplesFrom(0, 4, i => [
			frame("hot", url, lines[i]!),
			...(i < 2 ? [frame("mid", url, 30)] : i === 2 ? [frame("other", url, 40)] : []),
			frame("entry", url, 50),
		]);

		expect(summarizeBlock(samples, 100)).toEqual({
			cause: "hot (tui/src/x.ts:10)",
			share: 1,
			top: ["entry (tui/src/x.ts:50) 100%", "mid (tui/src/x.ts:30) 50%"],
		});
	});

	test("keeps the entry point and the callers nearest the cause when more than four qualify", () => {
		const url = "/work/pi/packages/tui/src/x.ts";
		const names = ["hot", "c1", "c2", "c3", "c4", "c5", "entry"];
		const samples = samplesFrom(0, 2, () => names.map((name, line) => frame(name, url, line + 1)));

		expect(summarizeBlock(samples, 100)?.top).toEqual([
			"entry (tui/src/x.ts:7) 100%",
			"c3 (tui/src/x.ts:4) 100%",
			"c2 (tui/src/x.ts:3) 100%",
			"c1 (tui/src/x.ts:2) 100%",
		]);
	});
});
