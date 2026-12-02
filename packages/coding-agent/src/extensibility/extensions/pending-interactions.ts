/**
 * Tool approvals an extension may answer on the user's behalf while they are open. One instance per
 * extension runner (one session). Each prompt is answered once: the first of the host's dialog and
 * `ctx.resolveToolApproval` to settle it wins, and the other is turned away.
 */
import { acceptedApprovalAnswer } from "../../tools/approval";
import type { ExtensionApprovalAnswer, ToolApprovalRequestedEvent } from "./types";

/** A pending approval as its owner sees it: the extension's answer, if one arrives, and the way to close it. */
export interface PendingApproval {
	/** Settles with the extension's answer; never rejects, and stays pending when the owner closes first. */
	readonly answer: Promise<ExtensionApprovalAnswer>;
	/** The extension's answer once given, synchronously; `undefined` while none. */
	given(): ExtensionApprovalAnswer | undefined;
	/** The approval was answered elsewhere or abandoned: extensions can no longer answer it. Idempotent. */
	close(): void;
}

interface Entry {
	/** The private copy, without `signal`: answers are checked against it and listings clone it. */
	event: Omit<ToolApprovalRequestedEvent, "signal">;
	/** The live signal listings hand back (it cannot be cloned): the emitted event's `signal`, else the one opened with. */
	listedSignal?: AbortSignal;
	settle(answer: ExtensionApprovalAnswer): void;
	given?: ExtensionApprovalAnswer;
}

export class PendingInteractions {
	readonly #approvals = new Map<string, Entry>();

	/**
	 * `event` is the emitted one; a private copy without its `signal` is kept (handlers may edit the emitted
	 * event, and answers are checked against the copy) and listed with a live signal reattached. `signal`
	 * aborting closes the approval, so an extension answering after the call was aborted gets false.
	 */
	openApproval(event: ToolApprovalRequestedEvent, signal?: AbortSignal): PendingApproval {
		const { promise, resolve } = Promise.withResolvers<ExtensionApprovalAnswer>();
		const { signal: eventSignal, ...rest } = event;
		const entry: Entry = { event: structuredClone(rest), listedSignal: eventSignal ?? signal, settle: resolve };
		const close = () => {
			signal?.removeEventListener("abort", close);
			if (this.#approvals.get(event.approvalId) === entry) this.#approvals.delete(event.approvalId);
		};
		if (!signal?.aborted) {
			this.#approvals.set(event.approvalId, entry);
			signal?.addEventListener("abort", close, { once: true });
		}
		return { answer: promise, given: () => entry.given, close };
	}

	resolveApproval(approvalId: string, answer: ExtensionApprovalAnswer): boolean {
		const entry = this.#approvals.get(approvalId);
		if (!entry) return false;
		const accepted = acceptedApprovalAnswer(entry.event.prompt, answer);
		if (accepted === undefined) return false;
		this.#approvals.delete(approvalId);
		entry.given = accepted;
		entry.settle(accepted);
		return true;
	}

	/** Clones of the pending approvals, each with its live `signal` so remote work can still be cancelled. */
	pendingApprovals(): ToolApprovalRequestedEvent[] {
		return [...this.#approvals.values()].map(entry => {
			const listed: ToolApprovalRequestedEvent = structuredClone(entry.event);
			if (entry.listedSignal) listed.signal = entry.listedSignal;
			return listed;
		});
	}
}
