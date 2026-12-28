import type { SessionContext } from "../session-context";

/** The already-rendered part of a display projection, independent of its mutable arrays. */
export class TranscriptReplayPrefix {
	readonly #messages: SessionContext["messages"];
	readonly #terminalPinCount: SessionContext["terminalPinCount"];
	readonly #hiddenTranscriptMessages: SessionContext["hiddenTranscriptMessages"];
	readonly #usageBefore: SessionContext["usageBefore"];
	readonly #cacheMissExplainedAt: SessionContext["cacheMissExplainedAt"];

	constructor(context: SessionContext) {
		// Persisted messages are immutable; hosts may still extend or replace slots in these arrays.
		this.#messages = context.messages.slice();
		this.#terminalPinCount = context.terminalPinCount;
		this.#hiddenTranscriptMessages = context.hiddenTranscriptMessages;
		this.#usageBefore = context.usageBefore;
		this.#cacheMissExplainedAt = context.cacheMissExplainedAt?.slice(0, this.#messages.length);
	}

	/** Index of the first new display message, provided the projection still matches. */
	get length(): number {
		return this.#messages.length;
	}

	/** Whether the current projection starts with the same visible messages and cache markers. */
	matches(context: SessionContext): boolean {
		// A steer while parked can turn the same temporary prompt into a permanent row.
		if (context.terminalPinCount !== this.#terminalPinCount) return false;
		if (context.hiddenTranscriptMessages !== this.#hiddenTranscriptMessages) return false;
		if (!Bun.deepEquals(this.#usageBefore, context.usageBefore, true)) return false;
		if (context.messages.length < this.length) return false;
		for (let i = 0; i < this.length; i++) {
			if ((this.#cacheMissExplainedAt?.[i] ?? false) !== (context.cacheMissExplainedAt?.[i] ?? false)) return false;
			const before = this.#messages[i];
			const after = context.messages[i];
			// Custom messages, compaction summaries and assistants with stripped calls can be
			// freshly projected each time. Their entire payload matters, not just their turn ID.
			if (before !== after && !Bun.deepEquals(before, after, true)) return false;
		}
		// nextCacheMissExplained describes the turn *after* this context, never a parked row.
		return true;
	}
}
