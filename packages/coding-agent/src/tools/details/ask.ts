import { type FormAnswer, type OptionNote } from "../html-form/data";

/** Answers and their notes (on chosen options and cards) displayed for an ask tool result. */
export interface AskToolDetails {
	/** Each named field's question and answer text, in form order (from `formAnswers`). */
	answers: FormAnswer[];
	/** Notes attached to chosen options and cards; separate from the answer data. */
	notes?: OptionNote[];
	/** The deadline submitted the form's current values instead of the user. */
	timedOut?: boolean;
	/** Background job id when dispatched with `async: true`. */
	asyncJobId?: string;
	/** True when dismissed by the user without aborting the turn. */
	cancelled?: boolean;
}
