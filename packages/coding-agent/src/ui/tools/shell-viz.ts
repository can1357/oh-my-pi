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
	readonly read: Accessor<ShellFrame>;
}
type FrameOwner = (ShellTrace | RunTrace) & { [kFrame]?: CachedFrame };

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

	// An actively polled RunTrace shares its lock with snapshot(). Do not leave
	// work holding that lock across ticks; a finished or restored run can render off-thread.
	let read: Accessor<ShellFrame>;
	if (live && polled) {
		let frame: ShellFrame;
		try {
			frame = decodeShellPresentation(live.present(options));
		} catch (error) {
			frame = unavailable(error);
		}
		read = () => frame;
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
		read = frame;
	}

	const next = { key, revision, read };
	if (cached) owner[kFrame] = next;
	else Object.defineProperty(owner, kFrame, { value: next, writable: true });
	return read();
}
