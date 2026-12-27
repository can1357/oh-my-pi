/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The working row: what the agent is doing while a turn runs, in the dock's
 * `status` slot.
 *
 * - Natively (role `omp.working`): a `starburst` spinner (a countdown ring
 *   while a retry waits), the elapsed time (then `· run` and the whole run's
 *   time when that is given), a `·`, the label shimmering, a spacer, an
 *   indeterminate bar while compacting, and the stop control (Stop/Cancel,
 *   after its `kbd` when a key interrupts too) whose click sends `interrupt`.
 * - In a text terminal (`src/ui/styles/dock/working.ts`): a blank row, then
 *   the interrupt key where a spinner would stand (the status line already
 *   spins) and the label shimmering; maintenance runs (compaction, a retry
 *   countdown) show a spinner and a muted line ending in `(⎋ to cancel)`. A
 *   right-docked trailer (tok/s, a title) follows when there is room.
 *
 * A function label is live: it is re-read on every terminal frame and once a
 * second natively, and kept to its first line. A label that draws icons also
 * brings its words, for the native tooltip, screen readers and anything that
 * reads the row as plain text. Tern draws the pills' icons in it
 * (`./working-label.css`), or the theme's symbols when it takes no stylesheets.
 */
import {
	type Accessor,
	computed,
	type JSXNode,
	nativeFeature,
	nativeSupports,
	nativeTspConnection,
	onCleanup,
	type Reactive,
	read,
	signal,
	untrack,
} from "@oh-my-pi/pi-tui";
import { formatDuration } from "@oh-my-pi/pi-utils";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { WorkPart, WorkText } from "../../modes/view-model/overlays/running-subagent-badge";
import { installNativeStylesheet } from "@oh-my-pi/pi-tui/native/stylesheets";
import "../styles/dock";
import type { WorkingTerm } from "../styles/dock/working";
import { kbdKeys } from "@oh-my-pi/pi-tui/theme/keys";
import { formatTooltipKey } from "../keys/hints";
import css from "./working-label.css" with { type: "text" };

installNativeStylesheet("omp-working-label", css);

/** A maintenance run in the working row's place: a retry waiting out its delay, or context compaction. */
export type WorkingVariant =
	| {
			readonly kind: "retry";
			readonly attempt: number;
			readonly max: number;
			/** The wait before the attempt, in ms, counted from the row's `startedAt`. */
			readonly delayMs: number;
			/** Why the last attempt failed (one line), if known. */
			readonly reason?: string;
			/** Epoch ms the account's usage limit resets: the reason ends with a live `resets in …`. */
			readonly resetAt?: number;
	  }
	| { readonly kind: "compaction" };

/** The session accent the label shimmers in (hex colors). */
export interface WorkingAccent {
	readonly main: string;
	readonly dim: string;
}

/** The label's look: animated sweep, scanner, or none (`display.shimmer`). */
export type WorkingShimmer = "classic" | "kitt" | "disabled";

/** What the working row shows. */
export interface WorkingSpec {
	/** The intent (`Working…`), or a live label re-read per frame; compaction's label (`Compacting context…`). Ignored for a retry, which names its attempt. */
	readonly label: string | (() => string | WorkText);
	/** Epoch ms the work started: the elapsed origin and the retry countdown's start. */
	readonly startedAt: number;
	/** Epoch ms the whole run started, shown as a second time when set. */
	readonly runStartedAt?: number;
	readonly variant?: WorkingVariant;
	/** Key that interrupts (`escape`); undefined hides the key and the cancel hint, and the stop control unless {@link stoppable}. */
	readonly interruptKey?: string;
	/** Offer the stop control to the pointer even with no {@link interruptKey}. */
	readonly stoppable?: boolean;
	/** The session accent; an accessor follows a rename or an accent toggle mid-run. */
	readonly accent?: Reactive<WorkingAccent | undefined>;
	/** Default `classic`. */
	readonly shimmer?: WorkingShimmer;
	/** Right-docked trailer, already styled: the tok/s reading, a title. */
	readonly trailer?: () => string | undefined;
}

export interface WorkingRowProps {
	readonly spec: WorkingSpec;
	/** A click on the stop control (natively) — the interrupt key's handler. */
	readonly onInterrupt?: () => void;
	/** Wall clock (ms); the native elapsed age and countdown read it. */
	readonly now?: () => number;
	readonly nodeKey?: string;
	/** Key of the time's node: a new one restarts Tern's count and leaves the rest of the row alone. */
	readonly timeKey?: string;
}

/** Native label palette: the default sweep, or the session accent's. */
const DEFAULT_PALETTE = { low: "dim", mid: "muted", high: "accent" } as const;
const ACCENT_PALETTE = { low: "dim", mid: "accent", high: "accent" } as const;
/** Native repaint cadence of a retry ring and of a live label. */
const NATIVE_TICK_MS = 500;
const LIVE_LABEL_MS = 1000;

/** The first line of a label, icons drawn. */
function oneRow(label: string | WorkText): string {
	const text = typeof label === "string" ? label : label.shown;
	const end = text.indexOf("\n");
	return end < 0 ? text : text.slice(0, end);
}

/** A retry's reason at wall time `now`, its usage-limit reset counted down. */
function retryReason(variant: Extract<WorkingVariant, { kind: "retry" }>, now: number): string | undefined {
	if (variant.resetAt === undefined) return variant.reason;
	const reset = `resets in ${formatDuration(Math.max(0, variant.resetAt - now))}`;
	return variant.reason ? `${variant.reason}; ${reset}` : reset;
}

/** The intent the native row shows at wall time `now`. */
export function workingLabel(spec: WorkingSpec, now: number): string {
	const variant = spec.variant;
	if (variant?.kind === "retry") {
		const attempt = `Retrying · attempt ${variant.attempt} of ${variant.max}`;
		const reason = retryReason(variant, now);
		return reason ? `${attempt} · ${reason}` : attempt;
	}
	return oneRow(typeof spec.label === "function" ? spec.label() : spec.label);
}

/** The line a text terminal shows at wall time `now`. */
export function workingMessage(spec: WorkingSpec, now: number, keyLabel: (key: string) => string): string {
	const variant = spec.variant;
	// Only a maintenance line names the cancel key; the working look draws the key as its glyph.
	const cancel =
		variant === undefined || spec.interruptKey === undefined ? "" : ` (${keyLabel(spec.interruptKey)} to cancel)`;
	if (variant?.kind === "retry") {
		const remaining = Math.max(0, variant.delayMs - (now - spec.startedAt));
		const wait = `Retrying (${variant.attempt}/${variant.max}) in ${formatDuration(remaining)}`;
		const reason = retryReason(variant, now);
		return `${reason ? `${wait} · ${reason}` : `${wait}…`}${cancel}`;
	}
	const label = oneRow(typeof spec.label === "function" ? spec.label() : spec.label);
	return variant?.kind === "compaction" ? `${label}${cancel}` : label;
}

/** One piece of a drawn label. */
function labelPart(part: WorkPart, index: number): JSXNode {
	return typeof part === "string" ? (
		<el key={`text${index}`} tag="span" text={part} />
	) : (
		<icon key={part.icon} name={part.icon} />
	);
}

/** See the module docs. */
export function WorkingRow(props: WorkingRowProps): JSXNode {
	const spec = props.spec;
	const now = props.now ?? Date.now;
	const variant = spec.variant;
	const shimmer = spec.shimmer ?? "classic";
	// Natively the terminal clocks spinner, elapsed and shimmer; omp only moves a retry ring and a live label.
	const tick = signal(0);
	const live = typeof spec.label === "function";
	if (live || variant?.kind === "retry") {
		const timer = setInterval(() => tick.set(tick.peek() + 1), live ? LIVE_LABEL_MS : NATIVE_TICK_MS);
		timer.unref?.();
		onCleanup(() => clearInterval(timer));
	}
	// The same text again changes no node: a live label is read every second, and its sweep runs on.
	// The words count too: a theme may draw agents and jobs alike.
	const own = computed(
		() => {
			tick();
			return typeof spec.label === "function" ? spec.label() : spec.label;
		},
		{
			equals: (a, b) =>
				a === b || (typeof a === "object" && typeof b === "object" && a.shown === b.shown && a.words === b.words),
		},
	);
	const label = computed(() => {
		const text = own();
		tick();
		return workingLabel({ ...spec, label: typeof text === "string" ? text : text.shown }, untrack(now));
	});
	const words = computed(() => {
		const text = own();
		return typeof text === "string" ? undefined : text.words;
	});
	const drawn = computed(() => {
		const text = own();
		return typeof text !== "string" && nativeSupports("el") && nativeFeature("styles") ? text.drawn : undefined;
	});
	const draws = computed(() => drawn() !== undefined);
	const drawnClass = (): string => {
		const still = shimmer === "disabled" || nativeTspConnection()?.reduceMotion() === true;
		return `omp-working-label${accent() ? " accent" : ""}${still ? "" : ` sweep ${shimmer}`}`;
	};
	const age = Math.max(0, untrack(now) - spec.startedAt);
	const runAge = spec.runStartedAt === undefined ? undefined : Math.max(0, untrack(now) - spec.runStartedAt);
	// A row of its own: Tern draws an `omp.working.sep` as a line without its text, and on a phone shows only the first time.
	const run = runAge !== undefined && (
		<row key="times" gap="sm" align="baseline">
			<text key="sep" text="·" role="omp.working.sep" />
			<text key="word" spans={[{ t: "run", s: "muted" }]} wrap="none" />
			<elapsed key="run-elapsed" age={runAge} format="short" />
		</row>
	);
	const countdown: Accessor<number> = computed(() => {
		tick();
		if (variant?.kind !== "retry" || variant.delayMs <= 0) return 0;
		const remaining = Math.max(0, variant.delayMs - (untrack(now) - spec.startedAt));
		return Math.round((remaining / variant.delayMs) * 100) / 100;
	});
	const accent = computed(() => read(spec.accent));
	const palette = computed(() => (accent() ? ACCENT_PALETTE : DEFAULT_PALETTE));
	const spans = (): TspSpan[] => (label() === "" ? [] : [{ t: label(), s: palette().mid }]);
	const verb = variant?.kind === "retry" ? "Cancel" : "Stop";
	const term = (): WorkingTerm => ({
		look: variant ? "maintenance" : "working",
		key: spec.interruptKey,
		tone: variant?.kind === "retry" ? "warning" : "accent",
		message: (time, keyLabel) => workingMessage(spec, time, keyLabel),
		live,
		...(variant?.kind === "retry" ? { countdown: true } : {}),
		...(variant || shimmer === "disabled" ? {} : { shimmer }),
		...(accent() ? { accent: accent() } : {}),
		...(spec.trailer ? { trailer: spec.trailer } : {}),
	});
	return (
		<row
			key={props.nodeKey}
			role="omp.working"
			// On the row: a shimmer names itself after its spans, icon glyphs included.
			aria={words}
			align="center"
			gap="sm"
			term={term}
			onAction={act => {
				if (act === "interrupt") props.onInterrupt?.();
			}}
		>
			{variant?.kind === "retry" ? (
				<meter key="countdown" value={countdown} style="ring" size="sm" />
			) : (
				<spinner key="spinner" style="starburst" tone="accent" />
			)}
			<elapsed key={props.timeKey ?? "elapsed"} age={age} format="short" />
			{run &&
				(() =>
					nativeSupports("el") && nativeFeature("styles") ? (
						<el key="run" tag="span" class="omp-working-run">
							{run}
						</el>
					) : (
						run
					))}
			<text key="sep" text="·" role="omp.working.sep" />
			{() =>
				draws() ? (
					[
						// What reads the row as plain text takes the first label: the words.
						<text key="label" text={words} hidden role="omp.working.label" />,
						<el
							key="drawn"
							tag="span"
							class={drawnClass}
							attrs={{ "aria-hidden": "true" }}
							title={words}
							role="omp.working.label"
						>
							<el key="line" tag="span" class="line">
								{() => (drawn() ?? []).map(labelPart)}
							</el>
						</el>,
					]
				) : shimmer === "disabled" ? (
					<text key="label" text={words} spans={spans} title={words} role="omp.working.label" />
				) : (
					<shimmer
						key="label"
						text={words}
						spans={spans}
						title={words}
						mode={shimmer}
						palette={palette}
						role="omp.working.label"
					/>
				)
			}
			<row key="fill" grow={1} />
			{variant?.kind === "compaction" && <progress key="progress" value={null} />}
			{(spec.interruptKey !== undefined || spec.stoppable) && (
				<row
					key="stop"
					role="omp.working.stop"
					gap="xs"
					align="center"
					title={spec.interruptKey === undefined ? verb : `${verb}  ${formatTooltipKey(spec.interruptKey)}`}
					actions={{ click: "interrupt" }}
				>
					{spec.interruptKey !== undefined && <kbd keys={kbdKeys(spec.interruptKey)} />}
					<text text={verb} />
				</row>
			)}
		</row>
	);
}

/** The idle row offering to retry a turn that died on a tool call (`F5 to retry`). */
export function RetryHint(props: { readonly retryKey: string; readonly nodeKey?: string }): JSXNode {
	return (
		<row key={props.nodeKey} role="omp.hint.retry" gap="sm" align="center" term={{ key: props.retryKey }}>
			<icon name="loop" tone="muted" />
			<kbd key="key" keys={kbdKeys(props.retryKey)} />
			<text spans={[{ t: "to retry", s: "muted" }]} />
		</row>
	);
}
