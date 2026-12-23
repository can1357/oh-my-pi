/**
 * Event-loop stack sampling for `ui.loop-blocked` attribution.
 *
 * Phase labels cover only a handful of call sites, so most blocks used to log
 * as "unknown". JavaScriptCore's sampling profiler records the JS thread's
 * stack every ten milliseconds while it runs JS and nothing while the loop idles,
 * so the samples taken during a block name the code that caused it.
 */
import { profile, type SamplingProfileStackTraces, samplingProfilerStackTraces, startSamplingProfiler } from "bun:jsc";
import * as fs from "node:fs";

// Exported by bun:jsc at runtime but not yet declared by bun-types.
declare module "bun:jsc" {
	/** Returns the samples recorded since the previous call and clears the profiler's buffer. */
	function samplingProfilerStackTraces(): SamplingProfileStackTraces;
}

/** One stack frame of a {@link LoopSample}. `url` is "" for native frames. */
export interface LoopSampleFrame {
	name: string;
	url: string;
	line: number;
}

/** One stack sample of the JS thread; `frames` run innermost first. */
export interface LoopSample {
	atMs: number;
	frames: readonly LoopSampleFrame[];
}

/** Source of JS-thread stack samples the watchdog drains every tick. */
export interface LoopSampler {
	/** Starts sampling; idempotent. */
	start(): void;
	/** Stops sampling; idempotent. Samples nobody drained are dropped once no sampler runs. */
	stop(): void;
	/** Returns the samples taken since the previous drain, oldest first, and forgets them. */
	drain(): LoopSample[];
	/** Clears samples without converting their stacks to watchdog frames. */
	discard(): void;
}

/** What dominated a blocked window, from {@link summarizeBlock}. */
export interface LoopBlockSummary {
	/** Most frequent innermost source frame, `name (path:line)`. */
	cause: string;
	/** Fraction of window samples whose stack contains the cause frame. */
	share: number;
	/** Callers present in at least half the window samples, outermost first, `name (path:line) NN%`. */
	top: string[];
}

/** Line JSC reports for frames without a source position (native functions). */
const UNKNOWN_LINE = 4294967295;
/** Most callers `top` lists. */
const TOP_LIMIT = 4;

// One JSC profiler serves the whole VM, and runs while any sampler of this
// module instance does. Each sample it records keeps the functions on its
// stack, and what they close over, alive until drained. This count and `holds`
// exist once per JS realm: a test runner that gives each file a new global on
// the same VM can start a realm while a retired realm's sampler still runs the
// profiler (see resetSamplingProfilerForTest).
let runningSamplers = 0;
// Outstanding holdLoopSampling() calls; while nonzero, samplers leave the
// shared buffer to the profile holder.
let holds = 0;

/**
 * Yields the shared JSC sampling profiler to another consumer (e.g. an
 * inspector CPU profile): until the returned release runs, samplers neither
 * drain nor discard, so the holder keeps every sample. Release restarts
 * sampling at the loop sampler's interval, since the holder's stop halts it.
 */
export function holdLoopSampling(): () => void {
	holds++;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		if (--holds > 0 || runningSamplers === 0) return;
		startSamplingProfiler(undefined, SAMPLE_INTERVAL_US);
		samplingProfilerStackTraces();
	};
}
const SAMPLE_INTERVAL_US = 10_000;

/** Whether sampling is disabled, in the cases {@link createJscLoopSampler} names. */
function samplingDisabled(): boolean {
	const env = Bun.env.PI_LOOP_SAMPLER;
	if (env === "0" || env === "false") return true;
	return process.execArgv.some(arg => arg.startsWith("--cpu-prof"));
}

/**
 * The bun:jsc-backed sampler, or null when sampling is disabled: by env
 * `PI_LOOP_SAMPLER=0|false`, or because the process runs under `--cpu-prof`,
 * whose profiler and this one would steal each other's samples.
 */
export function createJscLoopSampler(): LoopSampler | null {
	if (samplingDisabled()) return null;
	let running = false;
	return {
		start(): void {
			if (running) return;
			running = true;
			if (runningSamplers++ === 0) startSamplingProfiler(undefined, SAMPLE_INTERVAL_US);
		},
		stop(): void {
			if (!running) return;
			running = false;
			// bun:jsc has no stop call; profile() pauses the shared profiler and
			// clears its buffer once its callback returns. Keep its sampling interval:
			// returning to Bun's 1 ms default here costs idle CPU on Windows.
			if (--runningSamplers === 0) profile(() => {}, SAMPLE_INTERVAL_US);
		},
		discard(): void {
			if (holds === 0) samplingProfilerStackTraces();
		},
		drain(): LoopSample[] {
			if (holds > 0) return [];
			const { traces } = samplingProfilerStackTraces();
			return traces.map((trace): LoopSample => ({
				atMs: trace.timestamp * 1000,
				frames: trace.frames.map((frame): LoopSampleFrame => ({
					name: frame.name,
					url: frame.sourceURL ?? "",
					line: frame.line,
				})),
			}));
		},
	};
}

/**
 * Whether any spelling of the option asks JSC for its whole-run sampling
 * profile. Bun hands each `BUN_JSC_<option>` variable to JSC, which matches the
 * option name in any case and reads a boolean value as on for `1`, `true` or
 * `yes` in any case and off for `0`, `false` or `no`; Bun refuses to start on
 * any other value.
 */
function wholeRunProfileRequested(): boolean {
	for (const [name, value] of Object.entries(Bun.env)) {
		if (!name.startsWith("BUN_JSC_") || name.slice(8).toLowerCase() !== "usesamplingprofiler") continue;
		if (/^(1|true|yes)$/i.test(value ?? "")) return true;
	}
	return false;
}

/**
 * Whether this process may have asked Bun for a CPU profile, which Bun 1.5.0
 * starts on this VM's sampling profiler before the first test file loads.
 * `process.execArgv`, which {@link samplingDisabled} reads, stops at the first
 * positional, so it misses a flag after `test` and anything `BUN_OPTIONS` adds
 * once that holds a command. Rather than re-parse Bun's command grammar, any
 * non-empty `BUN_OPTIONS` counts, and so does any token of the command line in
 * `commandLinePath` (Linux's `/proc/self/cmdline`) that contains `--cpu-prof`,
 * wherever it is, as a flag, a flag's value or a positional. Where the command
 * line cannot be read (macOS, Windows, a Linux without `/proc`), a profile may
 * have been asked for too. A false yes only skips the reset for that run.
 */
function cpuProfileMayBeRequested(commandLinePath: string): boolean {
	if (Bun.env.BUN_OPTIONS) return true;
	let cmdline: string;
	try {
		cmdline = fs.readFileSync(commandLinePath, "utf8");
	} catch {
		return true;
	}
	return cmdline.split("\0").some(token => token.includes("--cpu-prof"));
}

/**
 * Pauses and empties the VM's sampling profiler, if one exists. It exists for
 * test runners that give each test file a new global on one VM (`bun test
 * --isolate`): a file that ends with a watchdog started never ticks again, so
 * nothing drains or pauses the profiler, and its samples keep every later
 * file's global alive. Call it from the test preload, before a file's code
 * runs. Product code never calls it: a process has one realm per VM. Does
 * nothing, and reads nothing from the profiler, when sampling is disabled
 * (`--cpu-prof` in `process.execArgv` included), when
 * {@link cpuProfileMayBeRequested}, or when `BUN_JSC_useSamplingProfiler`
 * (the option name in any case) turns on JSC's whole-run profile: even a drain
 * would take samples from those profiles. So it acts only where it can read
 * the command line (Linux), and elsewhere leaves the profiler as it is. A test
 * passes `commandLinePath` to read another file in place of
 * `/proc/self/cmdline`.
 */
export function resetSamplingProfilerForTest(commandLinePath = "/proc/self/cmdline"): void {
	if (samplingDisabled() || cpuProfileMayBeRequested(commandLinePath) || wholeRunProfileRequested()) return;
	try {
		// Throws when the VM has no profiler, without creating one and its thread as profile() would.
		samplingProfilerStackTraces();
	} catch {
		return;
	}
	profile(() => {}, SAMPLE_INTERVAL_US);
}

interface FrameStat {
	frame: LoopSampleFrame;
	/** Window samples whose stack contains this frame. */
	presence: number;
	/** Window samples whose cause frame this is. */
	innermost: number;
	/** Sum over containing samples of the frame's distance from the outermost frame. */
	depthSum: number;
	/** Sample count per sampled line, to report the hottest one. */
	lines: Map<number, number>;
}

function isNativeFrame(frame: LoopSampleFrame): boolean {
	return frame.url === "" || frame.line === UNKNOWN_LINE;
}

/** Shortens a source url to the part that identifies it in this repo or its dependencies. */
function shortenPath(url: string): string {
	const path = url.replaceAll("\\", "/");
	const packages = path.indexOf("/packages/");
	if (packages !== -1) return path.slice(packages + "/packages/".length);
	const modules = path.lastIndexOf("node_modules/");
	if (modules !== -1) return `nm/${path.slice(modules + "node_modules/".length)}`;
	return path.slice(path.lastIndexOf("/") + 1);
}

function hottestLine(stat: FrameStat): number {
	let line = stat.frame.line;
	let best = 0;
	for (const [candidate, count] of stat.lines) {
		if (count > best) {
			best = count;
			line = candidate;
		}
	}
	return line;
}

function formatFrame(stat: FrameStat): string {
	const name = stat.frame.name || "(anonymous)";
	if (stat.frame.url === "") return name;
	const line = hottestLine(stat);
	const path = shortenPath(stat.frame.url);
	return line === UNKNOWN_LINE || line <= 0 ? `${name} (${path})` : `${name} (${path}:${line})`;
}

/**
 * Names the code that dominated the last `blockedMs` of `samples` (oldest
 * first): the window ends at the newest sample. Frames are identified by
 * function name and source url, so samples on different lines of one function
 * count together. Returns undefined when the window holds no frame to name.
 */
export function summarizeBlock(samples: readonly LoopSample[], blockedMs: number): LoopBlockSummary | undefined {
	if (samples.length === 0) return undefined;
	const windowStart = samples[samples.length - 1]!.atMs - blockedMs;
	const stats = new Map<string, Map<string, FrameStat>>();
	const seen = new Set<FrameStat>();
	let windowSize = 0;
	for (let i = samples.length - 1; i >= 0; i--) {
		const sample = samples[i]!;
		if (sample.atMs < windowStart) break;
		windowSize++;
		seen.clear();
		const frames = sample.frames;
		let cause: FrameStat | undefined;
		let fallback: FrameStat | undefined;
		for (let j = 0; j < frames.length; j++) {
			const frame = frames[j]!;
			let byName = stats.get(frame.url);
			if (!byName) {
				byName = new Map();
				stats.set(frame.url, byName);
			}
			let stat = byName.get(frame.name);
			if (!stat) {
				stat = { frame, presence: 0, innermost: 0, depthSum: 0, lines: new Map() };
				byName.set(frame.name, stat);
			}
			if (!cause && !isNativeFrame(frame)) cause = stat;
			if (!fallback && frame.name !== "") fallback = stat;
			// Recursion: a function counts once per sample, at its innermost occurrence.
			if (seen.has(stat)) continue;
			seen.add(stat);
			stat.presence++;
			stat.depthSum += frames.length - 1 - j;
			stat.lines.set(frame.line, (stat.lines.get(frame.line) ?? 0) + 1);
		}
		const chosen = cause ?? fallback;
		if (chosen) chosen.innermost++;
	}

	let cause: FrameStat | undefined;
	for (const byName of stats.values()) {
		for (const stat of byName.values()) {
			if (stat.innermost > (cause?.innermost ?? 0)) cause = stat;
		}
	}
	if (!cause) return undefined;

	const callers: FrameStat[] = [];
	for (const byName of stats.values()) {
		for (const stat of byName.values()) {
			if (stat !== cause && !isNativeFrame(stat.frame) && stat.presence * 2 >= windowSize) callers.push(stat);
		}
	}
	callers.sort((a, b) => a.depthSum / a.presence - b.depthSum / b.presence);
	// Keep the entry point plus the callers nearest the cause: the entry says
	// which subsystem ran, the inner callers say what it was doing.
	const kept =
		callers.length > TOP_LIMIT ? [callers[0]!, ...callers.slice(callers.length - (TOP_LIMIT - 1))] : callers;
	const top = kept.map(stat => `${formatFrame(stat)} ${Math.round((stat.presence / windowSize) * 100)}%`);
	return { cause: formatFrame(cause), share: cause.presence / windowSize, top };
}
