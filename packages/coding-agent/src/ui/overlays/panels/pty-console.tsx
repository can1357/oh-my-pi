/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The interactive console: a program on a pseudo-terminal the user drives
 * (`bash` with `pty`). The head names the command and its state, the body is
 * the PTY screen replayed on a headless terminal, and the footer names the one
 * key the console keeps (`app.console.kill`); other keys, Escape included, go to
 * the program. Tern floats it as a terminal over the live transcript
 * instead: one title line with the command, Force kill and an x that minimizes,
 * then the screen; there the console keeps no key. Minimized, the program
 * runs on behind a line among the turn's job lines (`src/ui/dock/jobs.tsx`)
 * that shows the console again or asks to force-kill it.
 *
 * Force kill asks first ({@link PtyConsoleModel.askKill}); the question takes
 * the keys until it is answered, and none of them reach the program.
 *
 * {@link PtyConsoleModel} owns the screen: the runner feeds it the program's
 * output and reads `cursorAfterText()` for its input-wait heuristic; keys and
 * pastes leave through `onInput` as the bytes a terminal would send.
 */
import { type JSXNode, type KeyEvent, nativeFeature, nativeRendering, type Signal, signal } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import {
	appConsoleKillKeys,
	matchesAnyKey,
	matchesSelectCancel,
	selectKeyId,
} from "../../../config/keybindings/matchers";
import { APPROVE_ARM_MS } from "../../../modes/view-model/overlays/approval-dialog";
import { actionKeyId, confirmKbd, formatTooltipKey, kbdOf } from "../../keys/hints";
import { ActionButton } from "./common";
import { consoleStateLabel, escapeHint, type PtyConsoleTerm } from "../../styles/panels/pty-console";
import { PtyReplay, styleReplayedRow } from "../../transcript/pty-replay";
import { rowsRole, type SheetAttributes } from "../sheet";

/** The run's state: running, then how it ended. */
export type PtyConsoleState = "running" | "complete" | "timed_out" | "killed";

/** An answer to the force-kill question; Enter picks the highlighted one. */
export type KillAnswer = "keep" | "kill";

/** Callbacks of {@link PtyConsoleModel}. */
export interface PtyConsoleHandlers {
	/** Bytes for the program (keys and pastes, encoded as a terminal sends them). */
	onInput(data: string): void;
	/** The user confirmed Force kill. */
	onKill(): void;
	/** The screen changed size: resize the PTY. */
	onResize(cols: number, rows: number): void;
}

// The output sink owns the final output; this caps only the live display backlog.
const MAX_LIVE_WRITE_QUEUE_CHUNKS = 512;
/** Cells the frame takes around the screen. */
const FRAME_COLS = 2;
/** Cells Tern's card and its margins take beside the screen. */
const SHEET_COLS = 8;
/** The widest screen Tern's card takes, in cells. */
const SHEET_MAX_COLS = 100;
/** The share of the pane's rows Tern's screen may fill. */
const SHEET_ROWS = 0.6;
/** Rows Tern's screen keeps before the program printed that many. */
const SHEET_MIN_ROWS = 8;
/** Rows the head, footer and frame take around the screen. */
const FRAME_ROWS = 4;
/** How long a held key may take to start its auto-repeat (the slowest keyboard settings wait almost 2 s). */
const KEY_REPEAT_DELAY_MS = 2_000;
/** Presses of one key closer together than this are its auto-repeat; tapping it by hand is rarely as fast. */
const KEY_REPEAT_GAP_MS = 120;
/** {@link KEY_REPEAT_GAP_MS} for a key that may end the program (`Ctrl+C`): it also covers the slowest usual repeat and a short stall. */
const UNSAFE_KEY_REPEAT_GAP_MS = 600;
const KILL_ACTION = "kill";
const KILL_CONFIRM_ACTION = "kill-confirm";
const KILL_CANCEL_ACTION = "kill-cancel";
const MINIMIZE_ACTION = "minimize";

const CURSOR_KEYS: Readonly<Record<string, string>> = {
	up: "A",
	down: "B",
	right: "C",
	left: "D",
	home: "H",
	end: "F",
};
const NAMED_KEYS: Readonly<Record<string, string>> = {
	pageup: "\x1b[5~",
	pagedown: "\x1b[6~",
	insert: "\x1b[2~",
	delete: "\x1b[3~",
	"shift+tab": "\x1b[Z",
	enter: "\r",
	tab: "\t",
	space: " ",
	backspace: "\x7f",
	escape: "\x1b",
};
/** A kitty keyboard protocol report (`CSI … u`, or a modified functional key `CSI 1;… X`). */
const KITTY_SEQUENCE = /^\x1b\[[\d;:]*[u~A-Z]$/;

/**
 * The bytes a terminal sends a program for `key`: text as typed, cursor keys in
 * normal or application mode, control and meta letters; releases send nothing.
 */
export function ptyKeyBytes(key: KeyEvent, applicationCursorKeys: boolean): string {
	if (key.kind === "release") return "";
	const id = key.id;
	const cursor = CURSOR_KEYS[id];
	if (cursor) return applicationCursorKeys ? `\x1bO${cursor}` : `\x1b[${cursor}`;
	const named = NAMED_KEYS[id];
	if (named) return named;
	const ctrl = /^ctrl\+([a-z])$/.exec(id);
	if (ctrl) return String.fromCharCode(ctrl[1]!.charCodeAt(0) - 96);
	const alt = /^alt\+(.)$/.exec(id);
	if (alt) return `\x1b${key.text ?? alt[1]!}`;
	if (key.text) return key.text;
	// Anything else a legacy terminal already encoded the way a program reads it.
	return KITTY_SEQUENCE.test(key.raw) ? "" : key.raw;
}

/** The console's screen and state (see the module docs). */
export class PtyConsoleModel {
	readonly command: string;
	readonly state = signal<PtyConsoleState>("running");
	readonly exitCode = signal<number | undefined>(undefined);
	/** The visible screen rows (SGR kept). */
	readonly screen = signal<readonly string[]>([]);
	/** The PTY grid's width in cells. */
	readonly cols: Signal<number>;
	/** The force-kill question's highlighted answer while it is asked. */
	readonly killQuestion = signal<KillAnswer | undefined>(undefined);
	/** Epoch ms until which the question ignores keys: they were typed for the program. */
	#ignoreKeysUntil = 0;
	/** The last key pressed and not reported released, and when (epoch ms). */
	#pressed: string | undefined;
	#pressedAt = 0;
	/** The key that last opened or closed the question, while it may be held: its auto-repeat is for neither the question nor the program. */
	#toggledBy: string | undefined;
	/** Whether {@link #toggledBy} came once more since: by hand, or as the start of its auto-repeat. */
	#toggleCameAgain = false;
	readonly #replay: PtyReplay;
	readonly #handlers: PtyConsoleHandlers;
	#cols = 0;
	#rows = 0;
	#queue: string[] = [];
	#writing = false;
	#flushed: Array<() => void> = [];

	constructor(command: string, size: { cols: number; rows: number }, handlers: PtyConsoleHandlers) {
		this.command = command;
		this.#handlers = handlers;
		this.#cols = size.cols;
		this.#rows = size.rows;
		this.cols = signal(size.cols);
		this.#replay = new PtyReplay({ cols: size.cols, rows: size.rows });
	}

	/** The PTY grid for a terminal of `columns`×`rows` cells. */
	static gridFor(columns: number, rows: number): { cols: number; rows: number } {
		if (nativeRendering()) {
			return {
				cols: Math.max(20, Math.min(SHEET_MAX_COLS, columns - SHEET_COLS)),
				rows: Math.max(5, Math.floor(rows * SHEET_ROWS)),
			};
		}
		return {
			cols: Math.max(20, columns - FRAME_COLS),
			rows: Math.max(1, Math.max(5, Math.floor(rows * 0.8)) - FRAME_ROWS),
		};
	}

	/** Follow a terminal of `columns`×`rows` cells: resize the screen and the PTY. */
	fit(columns: number, rows: number): void {
		const grid = PtyConsoleModel.gridFor(columns, rows);
		if (grid.cols === this.#cols && grid.rows === this.#rows) return;
		this.#cols = grid.cols;
		this.#rows = grid.rows;
		this.cols.set(grid.cols);
		this.#replay.resize(grid.cols, grid.rows);
		this.screen.set(this.#replay.screen());
		try {
			this.#handlers.onResize(grid.cols, grid.rows);
		} catch {
			// The session may have ended.
		}
	}

	/** Queue a raw output chunk for the screen. */
	append(chunk: string): void {
		this.#queue.push(chunk);
		const overflow = this.#queue.length - MAX_LIVE_WRITE_QUEUE_CHUNKS;
		if (overflow > 0) {
			this.#queue.splice(0, overflow);
			// Dropped chunks can split an in-flight DCS/OSC/APC string (a sixel
			// payload) across the gap; a stray string terminator is a no-op in the
			// ground state but resynchronizes the parser if the terminator was dropped.
			this.#queue[0] = `\x1b\\${this.#queue[0]}`;
		}
		void this.#drain();
	}

	async #drain(): Promise<void> {
		if (this.#writing) return;
		this.#writing = true;
		while (this.#queue.length > 0) {
			await this.#replay.write(this.#queue.shift()!);
			this.screen.set(this.#replay.screen());
		}
		this.#writing = false;
		const waiters = this.#flushed;
		this.#flushed = [];
		for (const resolve of waiters) resolve();
	}

	/** Resolves once the screen has applied every queued chunk. */
	flush(): Promise<void> {
		if (!this.#writing && this.#queue.length === 0) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#flushed.push(resolve);
		return promise;
	}

	/** Whether the cursor sits after text on its row, where a line prompt leaves it. */
	cursorAfterText(): boolean {
		return this.#replay.cursorAfterText();
	}

	/** The program ended; keys stop reaching it. */
	complete(result: { exitCode: number | undefined; cancelled: boolean; timedOut: boolean }): void {
		this.killQuestion.set(undefined);
		this.exitCode.set(result.exitCode);
		this.state.set(result.timedOut ? "timed_out" : result.cancelled ? "killed" : "complete");
	}

	key(key: KeyEvent): boolean {
		if (this.state() !== "running") return false;
		const gap = this.#pressGap(key);
		const held = key.kind === "repeat" || gap < KEY_REPEAT_GAP_MS;
		// Tern has the button instead, and keeps F12 for itself.
		const asks = !nativeRendering() && matchesAnyKey(key, appConsoleKillKeys());
		if (this.killQuestion() !== undefined) {
			if (key.kind !== "release") {
				this.#answerKey(key, held, asks && this.#repeatsToggle(key, gap, asks));
				if (this.killQuestion() === undefined) this.#toggled(key);
			}
			return true;
		}
		if (this.#repeatsToggle(key, gap, asks)) return true;
		if (asks) {
			if (!held) {
				this.askKill();
				this.#toggled(key);
			}
			return true;
		}
		const bytes = ptyKeyBytes(key, this.#replay.applicationCursorKeys());
		if (bytes) this.#handlers.onInput(bytes);
		return true;
	}

	paste(text: string): boolean {
		if (this.state() !== "running") return false;
		if (this.killQuestion() !== undefined) this.#holdKeys();
		else this.#handlers.onInput(text);
		return true;
	}

	/** Ask before the program is force-killed; the question opens on Keep running. */
	askKill(): void {
		if (this.state() !== "running" || this.killQuestion() !== undefined) return;
		this.#holdKeys();
		this.killQuestion.set("keep");
	}

	/** Close the question; `kill` ends the program, `keep` returns to it. */
	answerKill(answer: KillAnswer): void {
		if (this.killQuestion() === undefined) return;
		this.killQuestion.set(undefined);
		if (answer === "kill") this.#handlers.onKill();
	}

	/** Milliseconds since `key` was last pressed, unless it was released or another key was pressed since. */
	#pressGap(key: KeyEvent): number {
		const again = key.id === this.#pressed;
		if (key.kind === "release") {
			if (again) this.#pressed = undefined;
			return Number.POSITIVE_INFINITY;
		}
		const now = Date.now();
		const gap = again ? now - this.#pressedAt : Number.POSITIVE_INFINITY;
		this.#pressed = key.id;
		this.#pressedAt = now;
		return gap;
	}

	/** `key` opened or closed the question, and may still be held. */
	#toggled(key: KeyEvent): void {
		this.#toggledBy = key.id;
		this.#toggleCameAgain = false;
	}

	/**
	 * Whether `key` is the auto-repeat of the key that opened or closed the question. Most terminals report
	 * neither repeats nor releases: there the first repeat looks like a second press by hand. Escape and Enter
	 * pass then, since losing one meant for the program is worse than one too many. Any other key may end the
	 * program (`Ctrl+C`), and a Force kill key (`asks`) is never the program's but would answer or reopen the
	 * question, so their first press is dropped. Only presses in quick succession after it are repeats.
	 */
	#repeatsToggle(key: KeyEvent, gap: number, asks: boolean): boolean {
		if (key.id !== this.#toggledBy) {
			// Pressing another key ends the auto-repeat; letting go of one does not.
			if (key.kind !== "release") this.#toggledBy = undefined;
			return false;
		}
		if (key.kind === "repeat") return true;
		const safe = !asks && (key.id === "escape" || key.id === "enter");
		if (key.kind === "press") {
			if (!this.#toggleCameAgain && gap < KEY_REPEAT_DELAY_MS) {
				this.#toggleCameAgain = true;
				return !safe;
			}
			if (this.#toggleCameAgain && gap < (safe ? KEY_REPEAT_GAP_MS : UNSAFE_KEY_REPEAT_GAP_MS)) return true;
		}
		this.#toggledBy = undefined;
		return false;
	}

	#holdKeys(): void {
		this.#ignoreKeysUntil = Date.now() + APPROVE_ARM_MS;
	}

	/**
	 * `held`: the key is an auto-repeat, so it was not pressed for this question.
	 * `opener`: it is the auto-repeat of the Force kill key that opened it, which answers nothing.
	 */
	#answerKey(key: KeyEvent, held: boolean, opener: boolean): void {
		if (!opener && matchesSelectCancel(key)) {
			if (!held) this.answerKill("keep");
			return;
		}
		// Someone still typing for the program answers nothing until they pause.
		if (Date.now() < this.#ignoreKeysUntil) {
			this.#holdKeys();
			return;
		}
		if (opener) return;
		switch (selectKeyId(key)) {
			case "left":
			case "up":
				this.killQuestion.set("keep");
				return;
			case "right":
			case "down":
				this.killQuestion.set("kill");
				return;
			case "enter":
				if (key.kind === "press") this.answerKill(this.killQuestion() ?? "keep");
				return;
		}
	}

	dispose(): void {
		this.#replay.dispose();
	}
}

function stateSpan(state: PtyConsoleState, exitCode: number | undefined): TspSpan {
	const label = consoleStateLabel(state, exitCode);
	return { s: label.tone, t: label.text };
}

/**
 * Tern's sheet: a terminal floating at the pane's top. It stays `modal` so nothing under it can take
 * the keyboard from the program (a password prompt's keys must not reach the composer).
 */
export const CONSOLE_SHEET: SheetAttributes = {
	role: "omp.overlay.console",
	anchor: "top",
	size: "lg",
	aria: "Console",
};

/** The question before the program is force-killed, as `omp ps` asks before a kill. */
function KillConfirm(props: { readonly answer: KillAnswer }): JSXNode {
	const killing = props.answer === "kill";
	const enter = confirmKbd();
	// Tern draws every button in the console alike, so the text says what Enter does.
	const picks = `${formatTooltipKey(actionKeyId("tui.select.confirm", "enter"))} ${killing ? "ends it" : "keeps it running"}`;
	return (
		<row key="question" role="omp.app.confirm" tone="error" gap="sm" align="center" wrap>
			<text
				spans={[
					{ s: "strong error", t: "Force kill this program?" },
					{ s: "muted", t: `  It stops at once, without cleanup. ${picks}.` },
				]}
				wrap="word"
				grow={1}
				shrink={1}
			/>
			<ActionButton
				id={KILL_CANCEL_ACTION}
				label="Keep running"
				tone={killing ? undefined : "accent"}
				keys={killing ? undefined : enter}
			/>
			<ActionButton
				id={KILL_CONFIRM_ACTION}
				label="Force kill"
				tone={killing ? "accent" : "error"}
				keys={killing ? enter : undefined}
			/>
		</row>
	);
}

/** The console view (its host keeps the model {@link PtyConsoleModel.fit fitted} to the terminal). */
export function PtyConsole(props: {
	readonly model: PtyConsoleModel;
	/**
	 * The x in Tern's title line: hide the sheet while the program runs on. Offered while it runs and the
	 * host draws the job lines, which are the only way back to it.
	 */
	readonly onMinimize?: () => void;
}): JSXNode {
	const { model, onMinimize } = props;
	// Tern's card has one title line of its own and fixes the screen to the PTY grid.
	const native = nativeRendering();
	return (
		<col
			role={rowsRole("omp.overlay.console")}
			gap="sm"
			term={(): PtyConsoleTerm => ({
				command: model.command,
				state: model.state(),
				exitCode: model.exitCode(),
				screen: model.screen(),
				killQuestion: model.killQuestion(),
			})}
			onKey={key => model.key(key)}
			onPaste={paste => model.paste(paste.text)}
			onAction={act => {
				if (act === KILL_ACTION) model.askKill();
				else if (act === KILL_CONFIRM_ACTION) model.answerKill("kill");
				else if (act === KILL_CANCEL_ACTION) model.answerKill("keep");
				else if (act === MINIMIZE_ACTION) onMinimize?.();
			}}
		>
			{native ? (
				<row key="head" role="omp.console.head" gap="sm" align="center">
					<icon key="icon" name="terminal" tone="muted" />
					<text
						key="command"
						role="omp.console.command"
						grow={1}
						wrap="none"
						truncate="end"
						text={replaceTabs(model.command)}
					/>
					{() =>
						model.state() === "running" ? (
							<row key="actions" gap="sm" align="center">
								{model.killQuestion() === undefined ? (
									<ActionButton
										id={KILL_ACTION}
										label="Force kill"
										title="Force kill the program (asks first)"
										tone="error"
									/>
								) : null}
								{onMinimize && nativeFeature("jobs") ? (
									<ActionButton
										id={MINIMIZE_ACTION}
										label=""
										icon="x"
										title="Minimize; the program keeps running"
									/>
								) : null}
							</row>
						) : (
							<text key="state" wrap="none" spans={() => [stateSpan(model.state(), model.exitCode())]} />
						)
					}
				</row>
			) : (
				<row key="head" gap="sm" align="baseline" justify="between">
					<text
						lines={1}
						truncate="end"
						spans={[
							{ s: "accent", t: "Console " },
							{ s: "muted", t: model.command.replace(/\t/g, " ") },
						]}
					/>
					<text
						spans={() => [{ s: "dim", t: "[" }, stateSpan(model.state(), model.exitCode()), { s: "dim", t: "]" }]}
					/>
				</row>
			)}
			{() => {
				const answer = native ? model.killQuestion() : undefined;
				return answer === undefined ? null : <KillConfirm answer={answer} />;
			}}
			{native ? (
				<ansi
					key="screen"
					text={() =>
						model
							.screen()
							.map(row => styleReplayedRow(row, ""))
							.join("\n")
					}
					cols={model.cols}
					min={() => ({ w: `${model.cols()}ch`, h: `${SHEET_MIN_ROWS}lines` })}
				/>
			) : (
				<ansi key="screen" text={() => model.screen().join("\n")} />
			)}
			{() => {
				if (native) return null;
				if (model.state() !== "running") return <text key="footer" spans={[{ s: "dim", t: "Session finished" }]} />;
				const answer = model.killQuestion();
				if (answer !== undefined) return <KillConfirm answer={answer} />;
				const escape = escapeHint();
				return (
					<row key="footer" role="omp.actions" align="center" gap="sm">
						{escape === undefined ? null : <text spans={[{ s: "dim", t: escape }]} />}
						<spacer grow={1} />
						<ActionButton
							id={KILL_ACTION}
							label="Force kill"
							tone="error"
							keys={kbdOf(appConsoleKillKeys()[0]!)}
						/>
					</row>
				);
			}}
		</col>
	);
}
