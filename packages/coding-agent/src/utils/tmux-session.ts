/**
 * Keep the tmux window name in sync with the omp session name so
 * `tmux list-windows -a` identifies live sessions by name on remote machines.
 *
 * OSC 0 titles do not reliably reach tmux window names, so this issues a real
 * `tmux rename-window` against `TMUX_PANE` — the precise, rename-stable target
 * for the window this process lives in.
 */
import * as path from "node:path";

import { hasMultiplexerSession } from "@oh-my-pi/pi-tui/driver/mux/detect";
import { postmortem } from "@oh-my-pi/pi-utils";

import { splitCardTitle } from "./title-card";

const TMUX_NAME_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;
const TMUX_NAME_WHITESPACE = /\s+/g;
const TMUX_NAME_MAX_LENGTH = 64;
/** Window options the session accent overrides; restored in this order. */
const TMUX_STATUS_STYLE_OPTIONS = ["window-status-style", "window-status-current-style"] as const;
type TmuxStatusStyleOption = (typeof TMUX_STATUS_STYLE_OPTIONS)[number];
/** Only a literal CSS hex reaches a tmux option value; anything else is dropped. */
const TMUX_STYLE_HEX = /^#[0-9a-fA-F]{6}$/;

/**
 * The three shapes of tmux invocation this module needs. Injectable so tests
 * never spawn a real tmux (CI has none).
 */
export interface TmuxCommandRunner {
	/** Fire and forget: stdio ignored, missing binary and nonzero exits swallowed. */
	run(args: string[]): Promise<void>;
	/**
	 * Blocking stdout capture; `undefined` when tmux is missing or exits nonzero.
	 *
	 * Blocking on purpose: the original window name must be known the instant the
	 * first rename is issued, so a restore triggered from any exit path — including
	 * a signal handler, which cannot await — always has a target. See
	 * {@link TmuxWindowNamer.restore}.
	 */
	captureSync(args: string[]): string | undefined;
	/**
	 * Blocking variant for the shutdown restore. An awaited spawn loses the race
	 * with process exit, which would strand the window under the omp session name
	 * with `automatic-rename` still off, so restore must finish before we return.
	 */
	runSync(args: string[]): void;
}

const defaultRunner: TmuxCommandRunner = {
	async run(args) {
		try {
			const proc = Bun.spawn(["tmux", ...args], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
			await proc.exited;
		} catch {
			// tmux missing or unspawnable: the window name is cosmetic, stay silent.
		}
	},
	captureSync(args) {
		try {
			const proc = Bun.spawnSync(["tmux", ...args], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
			return proc.exitCode === 0 ? proc.stdout.toString() : undefined;
		} catch {
			return undefined;
		}
	},
	runSync(args) {
		try {
			Bun.spawnSync(["tmux", ...args], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		} catch {
			// Same policy as `run`: a cosmetic window name never breaks shutdown.
		}
	},
};

interface WindowOverride {
	last?: string;
	restore: string[][];
	cancelCleanup: () => void;
	pendingRestore?: Promise<void>;
}

/**
 * Strip anything that would corrupt a window name: control characters (terminal
 * escape injection) and runs of whitespace. `.` and `:` survive — they are tmux
 * *target* separators, and nothing here ever passes the display name as a `-t`
 * target, so mangling `feat: parser` into `feat parser` would break the session
 * name sync for no gain.
 */
export function sanitizeTmuxWindowName(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const sanitized = value
		.replace(TMUX_NAME_CONTROL_CHARS, "")
		.replace(TMUX_NAME_WHITESPACE, " ")
		.trim()
		.slice(0, TMUX_NAME_MAX_LENGTH)
		.trim();
	return sanitized || undefined;
}

/** Mirror of `getFallbackTerminalTitle`: an unnamed session shows its project directory. */
function getFallbackTmuxWindowName(cwd: string | undefined): string | undefined {
	if (!cwd) return undefined;
	const resolvedCwd = path.resolve(cwd);
	const baseName = path.basename(resolvedCwd);
	if (!baseName || baseName === path.parse(resolvedCwd).root) return undefined;
	return sanitizeTmuxWindowName(baseName);
}

/**
 * Append the session accent to the window's existing status style.
 *
 * tmux applies a style list left to right, so a trailing `fg=` overrides the
 * inherited foreground while a `bg=` or attribute the user configured survives.
 * `default` carries no foreground worth keeping, so it is dropped.
 */
function composeAccentStyle(base: string, hex: string): string {
	const trimmed = base.trim();
	return !trimmed || trimmed === "default" ? `fg=${hex}` : `${trimmed},fg=${hex}`;
}

/**
 * Owns the tmux window name for exactly one session.
 *
 * Instance-scoped rather than module-global: embedding hosts and test harnesses
 * run several `InteractiveMode`s in one process, and a shared runtime would let
 * one session's restore clear the other's captured window name (or rename the
 * other's window). Each mode constructs one namer and {@link restore}s it.
 */
export class TmuxWindowNamer {
	readonly #runner: TmuxCommandRunner;
	#enabled = false;
	readonly #overrides: {
		name?: WindowOverride;
		styles?: WindowOverride & { base: Record<TmuxStatusStyleOption, string> };
	} = {};
	/** Serialize writes and live restores in the order requested. */
	#queue: Promise<void> = Promise.resolve();
	#restored = false;

	/** `runner` is the test seam; production always uses the real `tmux` binary. */
	constructor(runner: TmuxCommandRunner = defaultRunner) {
		this.#runner = runner;
	}

	/** Enable/disable window renaming (driven by the `tui.tmuxWindowName` setting). */
	setEnabled(enabled: boolean): void {
		this.#enabled = enabled;
		if (!enabled) this.#queueRestore("name");
	}

	/** Await every tmux call queued so far. Test-only; production paths never block. */
	drain(): Promise<void> {
		return this.#queue;
	}

	/**
	 * Rename the enclosing tmux window to the session name, and point its status
	 * styles at `accentHex`. The two halves are independent: either setting works
	 * alone, and each owns its own capture, postmortem hook, and restore.
	 *
	 * The tmux writes are fire and forget, so the caller is never blocked and
	 * never sees a tmux failure; only the one-time captures are blocking.
	 *
	 * An explicit `rename-window` also clears the window's `automatic-rename`, so
	 * the name sticks until {@link restore} puts the original back.
	 */
	sync(sessionName: string | undefined, cwd?: string, accentHex?: string): void {
		if (this.#restored || !hasMultiplexerSession("tmux", Bun.env)) return;
		const pane = Bun.env.TMUX_PANE;
		if (!pane) return;
		// Before the name gate and the name dedupe: a `/theme` switch or a
		// `statusLine.sessionAccent` toggle changes the accent while the session
		// name stays identical, and renaming may be off entirely.
		this.#syncAccent(pane, accentHex);
		if (!this.#enabled) return;
		// The title card (`<icon> <CODE>: `) is for Tern's parked panes; tmux windows show the plain title.
		const title = sessionName && (splitCardTitle(sessionName)?.title ?? sessionName);
		const next = sanitizeTmuxWindowName(title) ?? getFallbackTmuxWindowName(cwd);
		if (!next || next === this.#overrides.name?.last) return;
		if (!this.#overrides.name) this.#captureOriginal(pane);
		if (!this.#overrides.name) return;
		this.#overrides.name.last = next;
		// `--` stops tmux's option scan, which otherwise continues past `-t` and
		// rejects a session name like `-debug` as an unknown flag.
		this.#enqueue(["rename-window", "-t", pane, "--", next]);
	}

	/**
	 * Point the window's status styles at the session accent, or put them back
	 * when the accent goes away.
	 *
	 * Styling the option rather than embedding `#[fg=...]` in the name keeps the
	 * name clean: tmux format-expands window names when it draws the status bar,
	 * so inline markup would both leak into `list-windows` / `choose-tree` and
	 * risk being truncated mid-escape by the name length cap.
	 */
	#syncAccent(pane: string, accentHex: string | undefined): void {
		const hex = accentHex && TMUX_STYLE_HEX.test(accentHex) ? accentHex.toLowerCase() : undefined;
		if (hex === this.#overrides.styles?.last) return;
		if (!hex) {
			this.#queueRestore("styles");
			return;
		}
		if (!this.#overrides.styles) this.#captureStyles(pane);
		const styles = this.#overrides.styles;
		if (!styles) return;
		styles.last = hex;
		for (const option of TMUX_STATUS_STYLE_OPTIONS) {
			this.#enqueue(["set-window-option", "-t", pane, option, composeAccentStyle(styles.base[option], hex)]);
		}
	}

	/**
	 * Put the pre-omp window name, `automatic-rename`, and status styles back.
	 *
	 * Synchronous on purpose: every caller exits the process immediately
	 * afterwards, and an enqueued async spawn never runs, which would leave the
	 * window stuck on the omp session name with `automatic-rename` disabled, or
	 * on omp's accent with no omp left to clear it.
	 * Idempotent, because the owning mode's `shutdown()` and the postmortem
	 * cleanups registered on first use can both reach it.
	 */
	restore(): void {
		if (this.#restored) return;
		this.#restored = true;
		for (const state of [this.#overrides.name, this.#overrides.styles]) {
			if (!state) continue;
			state.cancelCleanup();
			for (const args of state.restore) this.#runner.runSync(args);
		}
		this.#overrides.name = undefined;
		this.#overrides.styles = undefined;
	}

	/** Keep the capture available for shutdown or re-enable until the last restore finishes. */
	#queueRestore(key: "name" | "styles"): void {
		const state = this.#overrides[key];
		if (!state?.last || this.#restored) return;
		state.last = undefined;
		for (const args of state.restore) this.#enqueue(args);
		const pending = this.#queue;
		state.pendingRestore = pending;
		this.#queue = pending.then(() => {
			if (this.#restored || state.last || state.pendingRestore !== pending) return;
			state.cancelCleanup();
			delete this.#overrides[key];
		});
	}

	/** Capture synchronously so even a signal before the first queued write can restore the window. */
	#captureOriginal(pane: string): void {
		const output = this.#runner.captureSync([
			"display-message",
			"-p",
			"-t",
			pane,
			"#{window_name}\t#{automatic-rename}",
		]);
		// Preserve whitespace in the original name. Only the final tab separates the flag.
		const match = output?.match(/^(.+)\t([01])\n?$/s);
		if (!match?.[1]) return;
		this.#overrides.name = {
			restore: [
				["rename-window", "-t", pane, "--", match[1]],
				// rename-window forces automatic-rename off, so reinstate it afterwards.
				["set-window-option", "-t", pane, "automatic-rename", match[2] === "1" ? "on" : "off"],
			],
			cancelCleanup: postmortem.register("tmux-window-name", () => this.restore()),
		};
	}

	/**
	 * Capture, once, both style values the accent needs: the *effective* style
	 * the accent appends to, and the *local* style restore has to put back.
	 * `show-window-options -v` prints an empty value for an option the window
	 * inherits, which is the signal to unset rather than re-set it.
	 *
	 * Blocking, and paired with its own postmortem hook, for the same reason the
	 * name capture is: a signal that kills the process must still find a restore
	 * target.
	 */
	#captureStyles(pane: string): void {
		const effective = this.#runner.captureSync([
			"display-message",
			"-p",
			"-t",
			pane,
			"#{window-status-style}\t#{window-status-current-style}",
		]);
		const [statusStyle, currentStyle] = effective?.trimEnd().split("\t") ?? [];
		if (statusStyle === undefined || currentStyle === undefined) return;
		const restore: string[][] = [];
		for (const option of TMUX_STATUS_STYLE_OPTIONS) {
			const prior = this.#runner.captureSync(["show-window-options", "-v", "-t", pane, option])?.trim();
			if (prior === undefined) return;
			restore.push(
				prior ? ["set-window-option", "-t", pane, option, prior] : ["set-window-option", "-u", "-t", pane, option],
			);
		}
		this.#overrides.styles = {
			base: { "window-status-style": statusStyle, "window-status-current-style": currentStyle },
			restore,
			cancelCleanup: postmortem.register("tmux-window-style", () => this.restore()),
		};
	}

	/** Chain onto the tmux queue; a rejection never escapes into the caller's turn. */
	#enqueue(args: string[]): void {
		this.#queue = this.#queue
			.then(async () => {
				// A restore may have landed while this rename sat in the queue; running
				// it now would re-apply the omp name over the window we just restored.
				if (this.#restored) return;
				await this.#runner.run(args);
			})
			.catch(() => {});
	}
}
