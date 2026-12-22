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
import { RunTrace, type ShellVisualization } from "@oh-my-pi/pi-natives";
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

interface CachedFrame {
	readonly key: string;
	readonly revision: number | undefined;
	readonly read: Accessor<ShellFrame>;
}

/**
 * Shared presentation state for a live run or saved trace. Each mounted card must
 * hold a strong reference, pass it with the matching `ShellTrace` to `presentShellTrace()`,
 * and drop its reference on disposal.
 */
export interface ShellFrameOwner {
	readonly live: RunTrace | undefined;
	restored?: Promise<ShellVisualization | undefined>;
	frame?: CachedFrame;
}

// Cards showing the same run share its frame. A snapshot in the session ledger must not
// keep either the frame or the native archive alive after the last card goes away.
const owners = new WeakMap<RunTrace | ShellTrace, WeakRef<ShellFrameOwner>>();

/**
 * Get the owner for `trace`. The lookup is weak, so keep the returned owner strongly
 * reachable while the card is mounted. Pass it with `trace` to `presentShellTrace()`
 * and release it when the card is disposed.
 */
export function shellFrameOwner(trace: ShellTrace): ShellFrameOwner {
	const live = attachedShellVisualization(trace);
	const key = live ?? trace;
	const held = owners.get(key)?.deref();
	if (held) return held;
	const owner = { live };
	owners.set(key, new WeakRef(owner));
	return owner;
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
 * `polled`: the executor may still poll the run (a streaming result, a running job's frame).
 */
export function presentShellTrace(
	trace: ShellTrace,
	preferences: ShellVizPreferences,
	polled: boolean,
	owner: ShellFrameOwner,
): ShellFrame {
	const { live } = owner;
	const revision = live?.version();
	const options = shellPresentationOptions(preferences, trace, true);
	const key = JSON.stringify(options);
	const cached = owner.frame;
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
				const source = live ?? (await (owner.restored ??= restoreShellVisualization(trace)));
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

	owner.frame = { key, revision, read };
	return read();
}
