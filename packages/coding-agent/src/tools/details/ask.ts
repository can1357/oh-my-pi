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

/** Whether a tool result's `details` has the {@link AskToolDetails} shape: an `answers` array and, if any, a `notes` array. */
export function isAskToolDetails(value: unknown): value is AskToolDetails {
	return isRecord(value) && Array.isArray(value.answers) && (value.notes === undefined || Array.isArray(value.notes));
}
