/**
 * The status row's working row (see `WorkingKind` in ../types): which kind
 * holds it, the turn's live label, its session accent and its right-docked
 * trailer, the idle retry hint, and the idle trailer that keeps the last tok/s
 * reading on screen between turns.
 */
import { adjustHsv } from "@oh-my-pi/pi-utils";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { StatusHudModel, WorkingAccent, WorkingSpec } from "../../ui/dock";
import { sessionAccentHex } from "../../ui/status/accent";
import type { WorkingKind } from "../types";
import type { UserWaits } from "../../session/user-wait-clock";

/** The turn row's label until something more specific is set. */
export const DEFAULT_WORKING_MESSAGE = "Working…";
/** The turn row's label while a question to the user is open. */
const USER_WAIT_MESSAGE = "Waiting for you";

/** How much older than its last prompt a run must be for the row to show its time too. */
const RUN_TIME_GAP_MS = 60_000;
/** A turn row's start moves only past this: a submitted prompt starts its run a moment later. */
const START_SLACK_MS = 1000;

/** What `display.workingTime` counts from. */
export type WorkingTimeOrigin = "prompt" | "run" | "both";

/** When a run started and took its last prompt (epoch ms), and how long it waited for the user since. */
export interface WorkingRun {
	readonly runStartedAt?: number;
	readonly lastPromptAt?: number;
	readonly userWaits?: UserWaits;
}

/** What the working rows read from the app. */
export interface WorkingHost {
	readonly status: StatusHudModel;
	/** The interrupt key id the row's stop control names, undefined when Esc would not cancel. */
	interruptKey(): string | undefined;
	/** The session title seeding the accent, undefined when accents are off or the session is unnamed. */
	accentTitle(): string | undefined;
	/** `display.shimmer` as resolved by the motion preset. */
	shimmer(): WorkingSpec["shimmer"];
	/** The turn's right-docked trailer (tok/s, the band composer's title). */
	trailer(): string | undefined;
	/** The viewed session's run. */
	run(): WorkingRun;
	/** `display.workingTime`. */
	timeOrigin(): WorkingTimeOrigin;
	/** Whether the idle row should offer a retry (the last turn died on a tool call). */
	retryHintWanted(): boolean;
	retryKey(): string;
}

type TurnTimes = Pick<WorkingSpec, "startedAt" | "runStartedAt">;
/** What the turn row counts, and whether that is a wait for the user. */
interface TurnClock {
	readonly times: TurnTimes;
	readonly waiting: boolean;
}

/** Whether a row that counts `shown` has to be drawn again for `clock`. */
function moved(clock: TurnClock, shown: TurnClock | undefined): boolean {
	return (
		shown === undefined ||
		clock.waiting !== shown.waiting ||
		Math.abs(clock.times.startedAt - shown.times.startedAt) >= START_SLACK_MS ||
		clock.times.runStartedAt !== shown.times.runStartedAt
	);
}

/** See the module docs. */
export class WorkingRows {
	readonly #host: WorkingHost;
	#kind: WorkingKind | undefined;
	#message: WorkingSpec["label"] = DEFAULT_WORKING_MESSAGE;
	/** A message set before the turn row exists; applied when it shows. */
	#pending: WorkingSpec["label"] | undefined;
	/** The shown compaction or retry row's spec, and the wait for the user that covers it. */
	#other: { readonly spec: WorkingSpec; readonly wait: TurnClock | undefined } | undefined;
	/** What the turn row last counted. */
	#shown: TurnClock | undefined;

	constructor(host: WorkingHost) {
		this.#host = host;
	}

	/** What holds the working row. */
	get kind(): WorkingKind | undefined {
		return this.#kind;
	}

	/**
	 * Put `spec` in the status row as `kind`. A wait of the run for the user covers a compaction or retry row, which are
	 * steps of the run; maintenance is the user's own.
	 */
	show(kind: WorkingKind, spec: WorkingSpec): void {
		this.#kind = kind;
		const step = kind === "compaction" || kind === "retry";
		const wait = step ? this.#openWait(this.#turnClock()) : undefined;
		this.#other = step ? { spec, wait } : undefined;
		if (wait) this.#draw("turn", { label: USER_WAIT_MESSAGE, ...wait.times, interruptKey: spec.interruptKey });
		else this.#draw(kind, spec);
	}

	/** Draw `spec`, filling the app's defaults for a `kind` row. */
	#draw(kind: WorkingKind, spec: WorkingSpec): void {
		const accent = spec.accent ?? (() => this.#accent());
		const shimmer = spec.shimmer ?? this.#host.shimmer();
		const trailer = spec.trailer ?? (kind === "turn" ? () => this.#host.trailer() : undefined);
		this.#host.status.row.set({
			kind: "working",
			spec: {
				// The viewed session's own runs stop by click even where Esc does not stop them (a focused
				// subagent's). A maintenance run may be main's or have no way to stop: only its key offers one.
				stoppable: kind !== "maintenance",
				...spec,
				...(accent ? { accent } : {}),
				...(shimmer ? { shimmer } : {}),
				...(trailer ? { trailer } : {}),
			},
		});
	}

	/** Take the row down (only when `kind` holds it, when given); the idle retry hint may take its place. */
	clear(kind?: WorkingKind): boolean {
		if (this.#kind === undefined || (kind !== undefined && this.#kind !== kind)) return false;
		const wasTurn = this.#kind === "turn";
		this.#kind = undefined;
		this.#other = undefined;
		this.#host.status.row.set(undefined);
		if (wasTurn) this.#message = DEFAULT_WORKING_MESSAGE;
		this.syncRetryHint();
		return true;
	}

	/**
	 * The turn's row, unless another row shows; one already up is shown again only when its times moved or a wait began
	 * or ended. A wait that begins or ends under another row covers it or gives it back.
	 */
	ensureTurn(): void {
		const clock = this.#turnClock();
		const wait = this.#openWait(clock);
		const other = this.#other;
		if (this.#kind !== undefined && other && (wait ? moved(wait, other.wait) : other.wait !== undefined))
			this.show(this.#kind, other.spec);
		if (this.#kind === undefined || (this.#kind === "turn" && clock !== undefined && moved(clock, this.#shown))) {
			this.#shown = clock ?? { times: { startedAt: Date.now() }, waiting: false };
			this.show("turn", {
				label: this.#shown.waiting
					? USER_WAIT_MESSAGE
					: () => (typeof this.#message === "function" ? this.#message() : this.#message),
				...this.#shown.times,
				...(this.#host.interruptKey() ? { interruptKey: this.#host.interruptKey() } : {}),
			});
		}
		this.applyPending();
	}

	#openWait(clock: TurnClock | undefined): TurnClock | undefined {
		return clock?.waiting ? clock : undefined;
	}

	/**
	 * The open run's times as `display.workingTime` shows them; undefined before the run starts. The time since the
	 * last prompt leaves out waits for the user, and an open wait shows its own time instead. The run's time keeps
	 * them, so whether it shows depends on when the prompt was taken, never on how long the user took.
	 */
	#turnClock(): TurnClock | undefined {
		const { runStartedAt, lastPromptAt = runStartedAt, userWaits } = this.#host.run();
		if (runStartedAt === undefined || lastPromptAt === undefined) return undefined;
		const origin = this.#host.timeOrigin();
		const since = userWaits?.since;
		const waiting = since !== undefined;
		if (origin === "run" && !waiting) return { times: { startedAt: runStartedAt }, waiting };
		// Beside a wait the run's time is named, so `run` keeps it whatever its age.
		const showRun = origin === "run" || (origin === "both" && lastPromptAt - runStartedAt >= RUN_TIME_GAP_MS);
		const startedAt = since ?? lastPromptAt + (userWaits?.ms ?? 0);
		return { times: { startedAt, ...(showRun ? { runStartedAt } : {}) }, waiting };
	}

	/** The turn row's label (no argument: the default); kept until the row shows when none does. */
	setMessage(message?: WorkingSpec["label"]): void {
		if (message === undefined) {
			this.#pending = undefined;
			this.#message = DEFAULT_WORKING_MESSAGE;
			return;
		}
		if (this.#kind === "turn") this.#message = message;
		else this.#pending = message;
	}

	/** Apply a message set before the turn row showed. */
	applyPending(): void {
		if (this.#pending === undefined || this.#kind !== "turn") return;
		this.#message = this.#pending;
		this.#pending = undefined;
	}

	/** Show the idle "F5 to retry" row when the last turn died on a tool call and no working row holds the row. */
	syncRetryHint(): void {
		if (this.#kind !== undefined) return;
		const status = this.#host.status;
		const showing = status.row.peek()?.kind === "retry";
		const wanted = this.#host.retryHintWanted();
		if (wanted && !showing) status.row.set({ kind: "retry", retryKey: this.#host.retryKey() });
		else if (!wanted && showing) status.row.set(undefined);
	}

	/** The session accent the label shimmers in, when accents are on and the session is named. */
	#accent(): WorkingAccent | undefined {
		const title = this.#host.accentTitle();
		if (!title) return undefined;
		const theme = currentTheme();
		const main = sessionAccentHex(theme, title);
		return main ? { main, dim: adjustHsv(main, { s: 0.55, v: 0.65 }) } : undefined;
	}
}
