/**
 * Tool approvals an extension may answer on the user's behalf while they are open. One instance per
 * extension runner (one session). Each approval is answered once: the first of the host's dialog and
 * `ctx.resolveToolApproval` to settle it wins, and the other is turned away.
 */
import { acceptedApprovalAnswer } from "../../tools/approval";
import type { ExtensionApprovalAnswer, ToolApprovalRequestedEvent } from "./types";

/** An open approval as the wrapper sees it: the extension's answer, if one arrives, and the way to close it. */
export interface PendingToolApproval {
	/** Settles with the extension's answer; never rejects, and stays pending when the wrapper closes first. */
	readonly answer: Promise<ExtensionApprovalAnswer>;
	/** The extension's answer once given, synchronously; `undefined` while none. */
	given(): ExtensionApprovalAnswer | undefined;
	/** Answered elsewhere or abandoned: extensions can no longer answer it. Idempotent. */
	close(): void;
}

interface Entry {
	/** Private copy without `signal`: handlers may edit the emitted event, answers are checked against this. */
	event: Omit<ToolApprovalRequestedEvent, "signal">;
	/** Handed back by listings (a signal cannot be cloned): the emitted event's, else the one `open` got. */
	signal?: AbortSignal;
	settle(answer: ExtensionApprovalAnswer): void;
	given?: ExtensionApprovalAnswer;
}

export class PendingToolApprovals {
	readonly #entries = new Map<string, Entry>();

	/** `signal` aborting closes the approval, so an extension answering after the call was aborted gets false. */
	open(event: ToolApprovalRequestedEvent, signal?: AbortSignal): PendingToolApproval {
		const { promise, resolve } = Promise.withResolvers<ExtensionApprovalAnswer>();
		const { signal: eventSignal, ...rest } = event;
		const entry: Entry = { event: structuredClone(rest), signal: eventSignal ?? signal, settle: resolve };
		const close = () => {
			signal?.removeEventListener("abort", close);
			if (this.#entries.get(event.approvalId) === entry) this.#entries.delete(event.approvalId);
		};
		if (!signal?.aborted) {
			this.#entries.set(event.approvalId, entry);
			signal?.addEventListener("abort", close, { once: true });
		}
		return { answer: promise, given: () => entry.given, close };
	}

	resolve(approvalId: string, answer: ExtensionApprovalAnswer): boolean {
		const entry = this.#entries.get(approvalId);
		const accepted = entry && acceptedApprovalAnswer(entry.event.prompt, answer);
		if (!entry || accepted === undefined) return false;
		this.#entries.delete(approvalId);
		entry.given = accepted;
		entry.settle(accepted);
		return true;
	}

	/** Copies of the open approvals, oldest first, each with its live `signal` so remote work can still be cancelled. */
	list(): ToolApprovalRequestedEvent[] {
		return Array.from(this.#entries.values(), ({ event, signal }) => ({
			...structuredClone(event),
			...(signal ? { signal } : {}),
		}));
	}
}
