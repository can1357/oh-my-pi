import { isRecord } from "@oh-my-pi/pi-utils";
import { type FormAnswer, type OptionNote } from "../html-form/data";

/** Answers and their notes (on options and cards) displayed for an ask tool result. */
export interface AskToolDetails {
	/** Each named field's question and answer text, in form order (from `formAnswers`). */
	answers: FormAnswer[];
	/** Notes attached to options (chosen or not) and cards; separate from the answer data. */
	notes?: OptionNote[];
	/** The deadline submitted the form's current values instead of the user. */
	timedOut?: boolean;
}

/** Custom session entry the built-in `ask` tool appends when the user submits its form; extensions cannot write it. */
export const ASK_CONSENT_ENTRY = "ask-consent";

/** The user's own submission of a built-in `ask` form, recorded by the tool itself, never read back from its result. */
export interface AskConsent {
	toolCallId: string;
	answers: FormAnswer[];
	notes?: OptionNote[];
}

/** `consent` with `mask` applied to every text in it; pasted images stay as they are. */
export function maskAskConsent(consent: AskConsent, mask: (text: string) => string): AskConsent {
	return {
		toolCallId: consent.toolCallId,
		answers: consent.answers.map(({ name, question, answer }) => ({
			name: mask(name),
			question: mask(question),
			answer: mask(answer),
		})),
		...(consent.notes
			? {
					notes: consent.notes.map(note => ({
						...note,
						name: mask(note.name),
						question: mask(note.question),
						option: mask(note.option),
						text: mask(note.text),
						...(typeof note.value === "string" ? { value: mask(note.value) } : {}),
					})),
				}
			: {}),
	};
}

/** Whether a custom entry's `data` has the {@link AskConsent} shape. */
export function isAskConsent(value: unknown): value is AskConsent {
	return (
		isRecord(value) &&
		typeof value.toolCallId === "string" &&
		Array.isArray(value.answers) &&
		(value.notes === undefined || Array.isArray(value.notes))
	);
}
