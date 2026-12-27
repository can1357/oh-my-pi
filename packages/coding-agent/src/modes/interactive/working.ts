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

/** The turn row's label until something more specific is set. */
export const DEFAULT_WORKING_MESSAGE = "Working…";

/** How much older than its last prompt a run must be for the row to show its time too. */
const RUN_TIME_GAP_MS = 60_000;
/** A turn row's start moves only past this: a submitted prompt starts its run a moment later. */
const START_SLACK_MS = 1000;

/** What `display.workingTime` counts from. */
export type WorkingTimeOrigin = "prompt" | "run" | "both";

/** When a run started and took its last prompt (epoch ms). */
export interface WorkingRun {
	readonly runStartedAt?: number;
	readonly lastPromptAt?: number;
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

/** See the module docs. */
export class WorkingRows {
	readonly #host: WorkingHost;
	#kind: WorkingKind | undefined;
	#message: WorkingSpec["label"] = DEFAULT_WORKING_MESSAGE;
	/** A message set before the turn row exists; applied when it shows. */
	#pending: WorkingSpec["label"] | undefined;
	/** The times the turn row last showed. */
	#times: TurnTimes | undefined;

	constructor(host: WorkingHost) {
		this.#host = host;
	}

	/** What holds the working row. */
	get kind(): WorkingKind | undefined {
		return this.#kind;
	}

	/** Put `spec` in the status row as `kind`, filling the app's defaults. */
	show(kind: WorkingKind, spec: WorkingSpec): void {
		this.#kind = kind;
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
		this.#host.status.row.set(undefined);
		if (wasTurn) this.#message = DEFAULT_WORKING_MESSAGE;
		this.syncRetryHint();
		return true;
	}

	/** The turn's row, unless another row shows; one already up is shown again only when its times moved. */
	ensureTurn(): void {
		const times = this.#turnTimes();
		const shown = this.#times;
		const moved =
			times !== undefined &&
			(shown === undefined ||
				Math.abs(times.startedAt - shown.startedAt) >= START_SLACK_MS ||
				times.runStartedAt !== shown.runStartedAt);
		if (this.#kind === undefined || (this.#kind === "turn" && moved)) {
			this.#times = times ?? { startedAt: Date.now() };
			this.show("turn", {
				label: () => (typeof this.#message === "function" ? this.#message() : this.#message),
				...this.#times,
				...(this.#host.interruptKey() ? { interruptKey: this.#host.interruptKey() } : {}),
			});
		}
		this.applyPending();
	}

	/** The open run's times as `display.workingTime` shows them; undefined before the run starts. */
	#turnTimes(): TurnTimes | undefined {
		const { runStartedAt, lastPromptAt } = this.#host.run();
		if (runStartedAt === undefined) return undefined;
		const origin = this.#host.timeOrigin();
		if (origin === "run" || lastPromptAt === undefined) return { startedAt: runStartedAt };
		const showRun = origin === "both" && lastPromptAt - runStartedAt >= RUN_TIME_GAP_MS;
		return { startedAt: lastPromptAt, ...(showRun ? { runStartedAt } : {}) };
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
