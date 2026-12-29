/**
 * Shell visualization presentations: the native shell engine's semantic
 * reading of a command (rows of segments, pseudo view by default), shared
 * by Tern's `shell` node and the terminal look.
 *
 * The engine parses and presents; this module asks it for a presentation of
 * a command (untraced, or with the run's trace: what runs now, loop
 * iterations, the values it bound) and threads the run's output in.
 */
import { setImmediate } from "node:timers/promises";
import { RunTrace } from "@oh-my-pi/pi-natives";
import { type Accessor, signal } from "@oh-my-pi/pi-tui";
import { logger } from "@oh-my-pi/pi-utils";
import type { ShellTrace, ShellVizPreferences, ShellVizPresentation } from "@oh-my-pi/pi-wire";
import { Semaphore } from "../../task/parallel";
import {
	attachedShellVisualization,
	decodeShellPresentation,
	readShellPresentation,
	restoreShellVisualization,
	shellPresentationOptions,
} from "../../tools/shell-viz";

/** A frame's semantic data, or null while native work is pending. */
export type ShellFrame = ShellVizPresentation | null | undefined;

const kFrame = Symbol("shellViz.frame");
interface CachedFrame {
	readonly key: string;
	readonly revision: number | undefined;
	/** Snapshot matching `revision` and `frame` exactly; set only on exact live polled renders. */
	readonly trace?: ShellTrace;
	readonly frame?: ShellVizPresentation;
	readonly read: Accessor<ShellFrame>;
}
type FrameOwner = (ShellTrace | RunTrace) & { [kFrame]?: CachedFrame };

/**
 * Whether `next` differs from `prev` solely by appended/coalesced journal `Output` records
 * (and run-clock advancement), with no unit/node state change, no status or root vpid change,
 * and no eviction from the front of the retained journal.
 */
function isOutputOnlyTraceDelta(prev: ShellTrace, next: ShellTrace): boolean {
	if (
		next.seq <= prev.seq ||
		prev.status !== next.status ||
		prev.rootVpid !== next.rootVpid ||
		prev.units !== next.units ||
		prev.script !== next.script ||
		Boolean(prev.historyTruncated) !== Boolean(next.historyTruncated)
	) {
		return false;
	}
	const prevHistory = prev.history;
	const nextHistory = next.history;
	if (!prevHistory || !nextHistory || nextHistory.length < prevHistory.length) return false;
	// A revision can advance without a journal entry. Only reuse a frame when the latest
	// revision itself is accounted for by visible output.
	if (nextHistory.at(-1)?.seq !== next.seq) return false;
	// If the journal was already truncated, verify nothing was evicted from its front.
	if (next.historyTruncated && (prevHistory.length === 0 || nextHistory[0] !== prevHistory[0])) return false;
	let i = nextHistory.length - 1;
	while (i >= 0 && nextHistory[i]!.seq > prev.seq) {
		if (nextHistory[i]!.kind !== "Output") return false;
		i--;
	}
	// Verify the retained prefix meets `prevHistory` at the exact same object; any entries in
	// `prevHistory` after `i` must have been tail `Output` records that coalesced.
	if (i >= 0 && (i >= prevHistory.length || nextHistory[i] !== prevHistory[i])) return false;
	for (let j = i + 1; j < prevHistory.length; j++) {
		if (prevHistory[j]!.kind !== "Output") return false;
	}
	return true;
}

/** Update live timeline metadata (`cursor === undefined`) to match native `Runtime::reduce`. */
function withLiveTimeline(frame: ShellVizPresentation, trace: ShellTrace): ShellVizPresentation {
	const history = trace.history!;
	const length = history.length;
	const clock = Math.max(history[length - 1]!.t_ns, trace.t_ns);
	return {
		...frame,
		timeline: { ...frame.timeline, length, cursor: length, elapsedNs: clock, durationNs: clock },
	};
}

// A history rebuild can request many cards at once. Leave room for other native work.
const frameSlots = new Semaphore(2);

function unavailable(error: unknown): undefined {
	logger.warn("Shell visualization unavailable; showing the plain command", {
		error: error instanceof Error ? error.message : String(error),
	});
	return undefined;
}

// Untraced presentations by options and script: a card refreshes far more often than its streamed command grows.
const SCRIPT_FRAMES = 32;
const scriptFrames = new Map<string, ShellVizPresentation | undefined>();

/** Present the command before its run has produced a trace. */
export function presentShellScript(
	script: string,
	preferences: ShellVizPreferences,
	streaming: boolean,
): ShellVizPresentation | undefined {
	const key = `${JSON.stringify(shellPresentationOptions(preferences, undefined, false, streaming))}\u0000${script}`;
	if (scriptFrames.has(key)) {
		const frame = scriptFrames.get(key);
		// Most recently used last.
		scriptFrames.delete(key);
		scriptFrames.set(key, frame);
		return frame;
	}
	let frame: ShellVizPresentation | undefined;
	try {
		frame = readShellPresentation(new RunTrace(script), preferences, undefined, undefined, streaming);
	} catch (error) {
		frame = unavailable(error);
	}
	if (scriptFrames.size >= SCRIPT_FRAMES) scriptFrames.delete(scriptFrames.keys().next().value!);
	scriptFrames.set(key, frame);
	return frame;
}

/**
 * Present a live run or a stored trace. Output is attached by the caller so an
 * output-only result need not reduce the journal or re-render its source.
 * `live` is the run the caller holds for `trace`: the trace's own binding is
 * weak, so a caller that must keep presenting the run keeps it. `polled`: its
 * executor may still poll the run (a streaming result, a running job's frame).
 */
export function presentShellTrace(
	trace: ShellTrace,
	preferences: ShellVizPreferences,
	polled: boolean,
	live: RunTrace | undefined = attachedShellVisualization(trace),
): ShellFrame {
	const owner: FrameOwner = live ?? trace;
	const revision = live?.version();
	const options = shellPresentationOptions(preferences, trace, true);
	const key = JSON.stringify(options);
	const cached = owner[kFrame];
	if (cached?.key === key && cached.revision === revision) return cached.read();

	// In live view (`omitOutput: true`, no replay cursor), a snapshot whose only changes since
	// the last exact live render are journal `Output` records cannot change rows, watches,
	// active leaves, or state — only the timeline length/clock.
	if (
		live &&
		polled &&
		preferences.cursor === undefined &&
		cached?.key === key &&
		cached.frame !== undefined &&
		cached.trace !== undefined &&
		cached.revision === cached.trace.seq &&
		revision === trace.seq &&
		isOutputOnlyTraceDelta(cached.trace, trace)
	) {
		const frame = withLiveTimeline(cached.frame, trace);
		owner[kFrame] = { key, revision, trace, frame, read: () => frame };
		return frame;
	}

	// An actively polled RunTrace shares its lock with snapshot(). Do not leave
	// work holding that lock across ticks; a finished or restored run can render off-thread.
	let next: CachedFrame;
	if (live && polled) {
		let frame: ShellFrame;
		let exact = false;
		try {
			frame = decodeShellPresentation(live.present(options));
			// Confirm the live run did not advance during present(): then `frame` is the
			// exact presentation of `trace` and can serve subsequent output-only deltas.
			exact = preferences.cursor === undefined && revision === trace.seq && live.version() === revision;
		} catch (error) {
			frame = unavailable(error);
		}
		const settled = frame;
		next =
			exact && settled
				? { key, revision, trace, frame: settled, read: () => settled }
				: { key, revision, read: () => settled };
	} else {
		const frame = signal<ShellFrame>(null);
		const render = async (): Promise<ShellVizPresentation | undefined> => {
			await frameSlots.acquire();
			try {
				// Neither archive serialization nor native rendering is on the paint stack.
				await setImmediate();
				const source = live ?? (await restoreShellVisualization(trace));
				return source && decodeShellPresentation(await source.presentAsync(options));
			} catch (error) {
				return unavailable(error);
			} finally {
				frameSlots.release();
			}
		};
		void render().then(frame.set);
		next = { key, revision, read: frame };
	}

	if (cached) owner[kFrame] = next;
	else Object.defineProperty(owner, kFrame, { value: next, writable: true });
	return next.read();
}
