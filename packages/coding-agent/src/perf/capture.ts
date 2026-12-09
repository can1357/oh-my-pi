/**
 * One sampling window of the calling thread: an inspector CPU profile condensed into a
 * {@link PerfWindow} of folded stacks weighted by on-CPU µs, plus every busy stretch long enough
 * to be felt ({@link PerfStall}).
 */
import type { Profiler, Runtime } from "node:inspector";
import { logger, VERSION } from "@oh-my-pi/pi-utils";
import { startInspectorProfile } from "../debug/profiler";
import { frameLabel, IDLE_FRAME, ROOT_FRAME } from "../utils/cpuprofile";
import { OTHER_STACK, type PerfStall, type PerfWindow } from "./protocol";

/** 1 ms, Bun's default JSC rate: cheap enough to run unattended. */
const SAMPLE_INTERVAL_US = 1_000;
/** A gap between samples longer than this is idle; it splits busy stretches. */
const MAX_RUNNING_GAP_US = 4 * SAMPLE_INTERVAL_US;
/** A busy stretch at least this long is a stall: a frame dropped at 20 fps. */
export const STALL_MIN_MS = 50;
/** Innermost frames a folded stack keeps. */
const MAX_STACK_DEPTH = 40;
/** Heaviest stacks a window keeps; the rest go to {@link OTHER_STACK}. */
const MAX_WINDOW_STACKS = 300;
/** Longest frame label a window keeps; longer ones (`eval`'d or generated code) are cut. */
const MAX_LABEL_CHARS = 200;
/** What a RegExp frame is recorded as. */
const REGEXP_FRAME = "(regexp)";

/** The parts of a {@link PerfWindow} computed from its profile. */
export type PerfProfileSummary = Pick<PerfWindow, "busyMs" | "stacks" | "stalls">;

/**
 * Profile this thread for `ms` (less when `signal` aborts first) as `thread`. Undefined, after a
 * debug log, when profiling failed: a sampling window is never worth an error.
 */
export async function captureWindow(thread: string, ms: number, signal: AbortSignal): Promise<PerfWindow | undefined> {
	try {
		const at = Date.now();
		const session = await startInspectorProfile(SAMPLE_INTERVAL_US, MAX_RUNNING_GAP_US);
		await sleep(ms, signal);
		const profile = await session.stop();
		const wallMs = Date.now() - at;
		return { v: 1, pid: process.pid, thread, build: VERSION, at, wallMs, ...summarizeProfile(profile, at) };
	} catch (error) {
		logger.debug("perf: sampling window failed", { thread, error: String(error) });
		return undefined;
	}
}

/** Resolves after `ms` or on abort; never holds the process open. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	if (signal.aborted) return Promise.resolve();
	const timer = setTimeout(resolve, ms);
	timer.unref();
	signal.addEventListener(
		"abort",
		() => {
			clearTimeout(timer);
			resolve();
		},
		{ once: true },
	);
	return promise;
}

interface FoldedStack {
	stack: string;
	cause: string;
}

/**
 * Condense an idle-marked inspector profile that began at epoch ms `at`. Each sample's delta is
 * charged to that sample; `(idle)` samples end busy stretches and count toward nothing.
 */
export function summarizeProfile(profile: Profiler.Profile, at: number): PerfProfileSummary {
	const byId = new Map<number, Profiler.ProfileNode>();
	const parent = new Map<number, number>();
	for (const node of profile.nodes) {
		byId.set(node.id, node);
		for (const child of node.children ?? []) parent.set(child, node.id);
	}
	const folded = new Map<number, FoldedStack | null>();
	const causes = new Map<string, string>();
	/** Folded stack of node `id`; null for the root and idle nodes. */
	const foldedStack = (id: number): FoldedStack | null => {
		const known = folded.get(id);
		if (known !== undefined) return known;
		const frames: string[] = [];
		let cause: string | undefined;
		let depth = 0;
		for (let current: number | undefined = id; current !== undefined; current = parent.get(current)) {
			const frame = byId.get(current)?.callFrame;
			if (!frame || frame.functionName === ROOT_FRAME) break;
			if (frame.functionName === IDLE_FRAME) {
				frames.length = 0;
				break;
			}
			depth++;
			if (frames.length === MAX_STACK_DEPTH) continue;
			const label = perfFrameLabel(frame);
			frames.push(label);
			if (cause === undefined && frame.url) cause = label;
		}
		let entry: FoldedStack | null = null;
		if (frames.length > 0) {
			if (depth > frames.length) frames.push("…");
			const stack = frames.reverse().join(";");
			entry = { stack, cause: cause ?? frames[frames.length - 1]! };
			causes.set(stack, entry.cause);
		}
		folded.set(id, entry);
		return entry;
	};

	const stacks = new Map<string, number>();
	const stalls: PerfStall[] = [];
	let busyUs = 0;
	let elapsedUs = 0;
	let stretch: { startUs: number; us: number; stacks: Map<string, number> } | undefined;
	const endStretch = (): void => {
		if (stretch && stretch.us >= STALL_MIN_MS * 1000) {
			const stack = heaviest(stretch.stacks);
			stalls.push({
				at: Math.round(at + stretch.startUs / 1000),
				ms: Math.round(stretch.us / 100) / 10,
				cause: causes.get(stack)!,
				stack,
			});
		}
		stretch = undefined;
	};
	const samples = profile.samples ?? [];
	const deltas = profile.timeDeltas ?? [];
	for (let i = 0; i < samples.length; i++) {
		// V8 occasionally emits negative deltas around timer adjustments.
		const delta = Math.max(deltas[i] ?? 0, 0);
		elapsedUs += delta;
		const entry = foldedStack(samples[i]!);
		if (!entry) {
			endStretch();
			continue;
		}
		busyUs += delta;
		stacks.set(entry.stack, (stacks.get(entry.stack) ?? 0) + delta);
		stretch ??= { startUs: elapsedUs - delta, us: 0, stacks: new Map() };
		stretch.us += delta;
		stretch.stacks.set(entry.stack, (stretch.stacks.get(entry.stack) ?? 0) + delta);
	}
	endStretch();
	return { busyMs: Math.round(busyUs / 100) / 10, stacks: capStacks(stacks), stalls };
}

/**
 * A frame's label as a window records it. JSC names a RegExp frame by its source, and patterns
 * can embed secrets (the redaction pattern holds every known secret), so a native frame named
 * like a regex literal becomes {@link REGEXP_FRAME}; its caller frame still says which one ran.
 */
function perfFrameLabel(frame: Runtime.CallFrame): string {
	if (!frame.url && frame.functionName.startsWith("/")) return REGEXP_FRAME;
	// `;` separates folded frames.
	const label = frameLabel(frame).replaceAll(";", ",");
	return label.length > MAX_LABEL_CHARS ? `${label.slice(0, MAX_LABEL_CHARS - 1)}…` : label;
}

function heaviest(stacks: Map<string, number>): string {
	let best = "";
	let bestUs = -1;
	for (const [stack, us] of stacks) {
		if (us > bestUs) {
			best = stack;
			bestUs = us;
		}
	}
	return best;
}

/** The {@link MAX_WINDOW_STACKS} heaviest stacks in whole µs, the rest summed under {@link OTHER_STACK}. */
function capStacks(stacks: Map<string, number>): Record<string, number> {
	const sorted = [...stacks].sort((a, b) => b[1] - a[1]);
	const result: Record<string, number> = {};
	let otherUs = 0;
	for (let i = 0; i < sorted.length; i++) {
		const [stack, us] = sorted[i]!;
		if (i < MAX_WINDOW_STACKS) result[stack] = Math.round(us);
		else otherUs += us;
	}
	if (otherUs > 0) result[OTHER_STACK] = Math.round(otherUs);
	return result;
}
