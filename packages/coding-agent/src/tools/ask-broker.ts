import { logger } from "@oh-my-pi/pi-utils";
import type {
	AskRequestedEvent,
	AskResolvedEvent,
	ExtensionAskAnswer,
	ExtensionFormDialogResult,
} from "../extensibility/extensions/types";
import { submittedForm } from "./html-form/data";

type AskRequest = Omit<AskRequestedEvent, "type" | "askId" | "deadline">;

interface PendingAsk {
	request: AskRequest;
	deadline?: () => number | undefined;
	finish(result: ExtensionFormDialogResult | undefined, by: AskResolvedEvent["by"]): boolean;
}

/** Owns the settlement of a session's interactive ask forms. A tool call id is metadata, not a key. */
export class AskBroker {
	#pending = new Map<string, PendingAsk>();

	constructor(
		private readonly emit: (event: AskRequestedEvent | AskResolvedEvent) => Promise<void>,
		private readonly hasHandlers: (type: "ask_requested" | "ask_resolved") => boolean,
	) {}

	open(request: AskRequest, onFinish: (result: ExtensionFormDialogResult | undefined) => void): PendingAsk {
		const askId = crypto.randomUUID();
		const identity = { askId, sessionId: request.sessionId, toolCallId: request.toolCallId };
		// The dialog mounts before handlers run. Neither delivery waits on the tool or holds up its answer.
		const requested = this.hasHandlers("ask_requested")
			? Promise.resolve().then(() => this.#emit(this.#snapshot(askId, pending)))
			: undefined;
		const pending: PendingAsk = {
			request,
			finish: (result, by) => {
				if (!this.#pending.delete(askId)) return false;
				if (this.hasHandlers("ask_resolved")) {
					void (requested ?? Promise.resolve()).then(() =>
						this.#emit({
							type: "ask_resolved",
							...identity,
							status: result ? "answered" : "cancelled",
							by,
							...(result?.timedOut ? { timedOut: true } : {}),
						}),
					);
				}
				onFinish(result);
				return true;
			},
		};
		this.#pending.set(askId, pending);
		return pending;
	}

	list(sessionId: string): AskRequestedEvent[] {
		const asks: AskRequestedEvent[] = [];
		for (const [askId, pending] of this.#pending) {
			if (pending.request.sessionId === sessionId) asks.push(this.#snapshot(askId, pending));
		}
		return asks;
	}

	resolve(sessionId: string, askId: string, answer: ExtensionAskAnswer): boolean {
		const pending = this.#pending.get(askId);
		if (pending?.request.sessionId !== sessionId) return false;
		const deadline = pending.deadline?.();
		if (deadline !== undefined && Date.now() >= deadline) return false;
		if (answer === "cancel") return pending.finish(undefined, "extension");
		if (!answer || typeof answer !== "object") return false;
		const result = submittedForm(pending.request.form, answer.data, answer.notes);
		return result !== undefined && pending.finish(result, "extension");
	}

	#snapshot(askId: string, pending: PendingAsk): AskRequestedEvent {
		return {
			type: "ask_requested",
			askId,
			...pending.request,
			form: structuredClone(pending.request.form),
			deadline: pending.deadline?.(),
		};
	}

	async #emit(event: AskRequestedEvent | AskResolvedEvent): Promise<void> {
		try {
			await this.emit(event);
		} catch (error) {
			logger.warn("Failed to emit ask event", { event: event.type, error });
		}
	}
}
