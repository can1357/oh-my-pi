import { type FormAnswer, type OptionNote } from "../html-form/data";

export const ASK_SUBMISSION = "ask-submission";

/** Submitted labels and notes, independent of the tool result extensions can edit. */
export interface AskSubmission {
	toolCallId: string;
	/** Prior submission entry on a re-answered branch. Empty answers revoke it. */
	replaces?: string;
	answers: FormAnswer[];
	notes?: Pick<OptionNote, "name" | "question" | "option" | "text" | "unchosen">[];
}

/** Answers and their notes (on options and cards) displayed for an ask tool result. */
export interface AskToolDetails {
	/** Each named field's question and answer text, in form order (from `formAnswers`). */
	answers: FormAnswer[];
	/** Notes attached to options (chosen or not) and cards; separate from the answer data. */
	notes?: OptionNote[];
	/** The deadline submitted the form's current values instead of the user. */
	timedOut?: boolean;
}
