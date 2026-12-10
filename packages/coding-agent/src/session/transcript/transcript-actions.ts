/**
 * A transcript message a turn action names: its role and when it was sent (its `timestamp`, ms), which the
 * host resolves to the session entry on the current branch.
 */
export interface TurnMessage {
	readonly role: "user" | "assistant";
	readonly at: number;
}

/**
 * What a turn's hold menu runs on its message: `edit` rewinds past the prompt and puts it in the editor
 * (Edit & resend), `retry` rewinds past the prompt and sends it again, `rewind` opens the rewind selector on
 * the message, `fork` copies the session up to the message into a new one.
 */
export type TurnAct = "edit" | "retry" | "rewind" | "fork";
