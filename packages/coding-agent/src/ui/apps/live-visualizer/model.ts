/**
 * State of the realtime-call panel: the call phase, the microphone level
 * (held at its peak and decaying per animation frame), the animation frame,
 * the user's streaming transcript, and the context field: its draft and a
 * one-line notice under it.
 */
import { type Accessor, batch, signal, type TextEdit } from "@oh-my-pi/pi-tui";
import { flattenLine, stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import type { TspTone } from "@oh-my-pi/pi-wire";
import type { LivePhase } from "../../../modes/view-model/apps/live-visualizer";
import { applyEdit, type LineValue } from "../../overlays/panels/common";

export type { LivePhase };

/** The line under the context field: a quiet confirmation, or why text was not taken. */
export interface LiveNotice {
	readonly text: string;
	readonly warning: boolean;
}

/** Status glyph per phase (the working phase shows a spinner instead). */
export const PHASE_ICONS: Readonly<Record<LivePhase, string>> = {
	connecting: "○",
	listening: "●",
	working: "○",
	speaking: "»",
	muted: "×",
	error: "!",
};

/** Theme color of the status per phase. */
export const PHASE_COLORS: Readonly<Record<LivePhase, string>> = {
	connecting: "dim",
	listening: "success",
	working: "warning",
	speaking: "accent",
	muted: "dim",
	error: "error",
};

/** Card tone per phase. */
export const PHASE_TONES: Readonly<Record<LivePhase, TspTone>> = {
	connecting: "muted",
	listening: "success",
	working: "warning",
	speaking: "accent",
	muted: "muted",
	error: "error",
};

/** Per-frame decay of the held level. */
const LEVEL_DECAY = 0.84;
/** The mic meter snaps to 1/20 steps so decay ticks don't change the tree every frame. */
const METER_STEPS = 20;
/** The longest context draft, in UTF-16 code units; an edit past it is refused. */
export const MAX_REFERENCE_LENGTH = 16 * 1024;

export interface LiveCallModel {
	readonly phase: Accessor<LivePhase>;
	/** The held microphone level (0..1). */
	readonly level: Accessor<number>;
	readonly frame: Accessor<number>;
	/** The transcript as one line. */
	readonly transcript: Accessor<string>;
	setPhase(phase: LivePhase): void;
	/** The microphone volume (0..1; anything else clamps, NaN is silence). */
	setInputLevel(level: number): void;
	/** Advance the animation: the held level decays toward the input level. */
	setFrame(frame: number): void;
	setTranscript(text: string): void;
	clearTranscript(): void;
	/** The context field's text (pasted newlines kept) and caret. */
	readonly draft: Accessor<LineValue>;
	readonly notice: Accessor<LiveNotice | undefined>;
	/**
	 * Apply a field edit to the draft and drop the notice; a stale edit is dropped, one past
	 * {@link MAX_REFERENCE_LENGTH} refused with a warning.
	 */
	editDraft(edit: TextEdit): void;
	/** Empty the draft and drop the notice. */
	clearDraft(): void;
	/** Empty the draft, the call having taken it, and say so. */
	markAdded(): void;
	/** Warn why the draft was not taken; the draft stays. */
	warn(text: string): void;
}

export function createLiveCallModel(): LiveCallModel {
	const phase = signal<LivePhase>("connecting");
	const input = signal(0);
	const level = signal(0);
	const frame = signal(0);
	const transcript = signal("");
	const draft = signal<LineValue>({ text: "", cursor: 0 });
	const notice = signal<LiveNotice | undefined>(undefined);
	const settle = (next: LineValue, note?: LiveNotice) =>
		batch(() => {
			draft.set(next);
			notice.set(note);
		});
	return {
		phase,
		level,
		frame,
		transcript,
		draft,
		notice,
		setPhase: next => phase.set(next),
		setInputLevel(value) {
			const next = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
			batch(() => {
				input.set(next);
				if (next > level.peek()) level.set(next);
			});
		},
		setFrame(next) {
			batch(() => {
				frame.set(next);
				level.set(Math.max(input.peek(), level.peek() * LEVEL_DECAY));
			});
		},
		setTranscript: text => transcript.set(flattenLine(stripControl(text.replace(/\s+/g, " ")))),
		clearTranscript: () => transcript.set(""),
		editDraft(edit) {
			const next = applyEdit(draft.peek(), edit);
			if (!next) return;
			if (next.text.length > MAX_REFERENCE_LENGTH) {
				notice.set({
					text: `Too long to add (over ${MAX_REFERENCE_LENGTH / 1024}K characters): paste it into the composer after the call`,
					warning: true,
				});
				return;
			}
			settle(next);
		},
		clearDraft: () => settle({ text: "", cursor: 0 }),
		markAdded: () => settle({ text: "", cursor: 0 }, { text: "Added to the call", warning: false }),
		warn: text => notice.set({ text: flattenLine(stripControl(text)), warning: true }),
	};
}

/**
 * The draft as its one-line field shows it: each line break or tab one space,
 * so the field's edit offsets index the draft itself.
 */
export function draftLine(text: string): string {
	return text.replace(/[\n\t]/g, " ");
}

/** How loud the spectrum draws (0..1): silent while muted, the held level's {@link voiceEnergy} otherwise. */
export function callEnergy(phase: LivePhase, level: number): number {
	return phase === "muted" ? 0 : voiceEnergy(level);
}

/** A microphone RMS level as a voice wave's swing (0..1): a square-root boost, so speech fills the wave. */
export function voiceEnergy(level: number): number {
	return Math.min(1, Math.sqrt(level * 5));
}

/** The mic meter's value: the energy in 1/20 steps. */
export function meterValue(energy: number): number {
	return Math.round(energy * METER_STEPS) / METER_STEPS;
}
