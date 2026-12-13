import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { prompt } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import heldAnswerGuidance from "../prompts/advisor/held-answer-guidance.md" with { type: "text" };
import type { AgentSessionEvent } from "../session/agent-session-events";
import { isTerminalTextAssistantAnswer } from "../session/queued-messages";
import { isHoldableAnswer, isRewriteRequestCard, startsUserTurn } from "../session/transcript/held-answer";
import type { AdvisorMessageDetails, CustomMessage } from "../session/transcript/messages";
import { sameMessageContent, sessionMessagePersistenceKey } from "../session/turn-persistence";
import { cfgAdvisorHoldFinalAnswer } from "./settings";

/** A held draft is shown after this long even when its review still runs; the review goes on. */
export const HELD_ANSWER_REVEAL_MS = 30_000;

interface AdvisorAnswerHoldHost {
	readonly session: {
		readonly settings: Settings;
		emitAfterTurnEnd(turn: AgentMessage | undefined, event: AgentSessionEvent): void;
	};
	readonly tuiTranscript: boolean;
	hasWaitingReview(): boolean;
	steerPreservesAsCard(): boolean;
}

export interface HeldTurn {
	readonly turn: AssistantMessage;
	readonly signal: AbortSignal | undefined;
	timer?: NodeJS.Timeout;
}

/** One hidden draft. A queued request is not a rewrite until its card reaches the primary. */
export class AdvisorAnswerHold {
	#held = false;
	#open: HeldTurn | undefined;
	#queued: { card: CustomMessage<AdvisorMessageDetails>; batch: string; onDelivery: () => void } | undefined;
	#rewrite: AssistantMessage | undefined;

	constructor(private readonly host: AdvisorAnswerHoldHost) {}

	/** Runs before listeners see the message. Changes to the setting apply only to the next reply. */
	onMessageStart(message: AgentMessage): void {
		if (message.role === "assistant") {
			// A different reply started without the queued card (for example after withdrawal).
			if (this.#queued) this.closeBoundary(this.#open);
			this.#held =
				this.host.tuiTranscript &&
				!this.#rewrite &&
				cfgAdvisorHoldFinalAnswer.get(this.host.session.settings) &&
				!this.host.steerPreservesAsCard() &&
				this.host.hasWaitingReview();
		} else if (this.#open && this.#queued?.card === message && isRewriteRequestCard(message, this.#open.turn)) {
			const { turn } = this.#open;
			const { onDelivery } = this.#queued;
			this.#open = undefined;
			this.#queued = undefined;
			this.#rewrite = turn;
			onDelivery();
			this.#emit(undefined, "revised");
		} else if ((this.#open || this.#rewrite) && startsUserTurn(message)) {
			this.onRunEnd();
		}
	}

	get active(): boolean {
		return this.#held;
	}

	/** A replay can see a snapshot rather than the loop's live turn object. */
	stateOf(message: AgentMessage): "held" | "revised" | undefined {
		const draft = this.#open?.turn ?? this.#rewrite;
		if (!draft || message.role !== "assistant" || draft.timestamp !== message.timestamp) return undefined;
		if (
			draft !== message &&
			(sessionMessagePersistenceKey(draft) !== sessionMessagePersistenceKey(message) ||
				!sameMessageContent(draft, message))
		) {
			return undefined;
		}
		return this.#open ? "held" : "revised";
	}

	/** A pause can resume the same rewrite. A new user request or run end cannot. */
	onRunEnd(): void {
		this.closeBoundary(this.#open);
		if (this.#rewrite) {
			this.#rewrite = undefined;
			this.#emit(undefined, "restored");
		}
	}

	reset(): void {
		clearTimeout(this.#open?.timer);
		this.#open = undefined;
		this.#rewrite = undefined;
		this.#queued = undefined;
		this.#held = false;
	}

	openBoundary(
		turn: AgentMessage | undefined,
		terminal: boolean,
		signal: AbortSignal | undefined,
	): HeldTurn | undefined {
		if (!terminal) {
			if (this.#held && isTerminalTextAssistantAnswer(turn)) this.#emit(turn, "released");
			return undefined;
		}
		if ((!this.#held && !this.#rewrite) || !isHoldableAnswer(turn)) return undefined;
		if (this.#rewrite) {
			this.#rewrite = undefined;
			this.#emit(turn, "completed");
			return undefined;
		}
		this.#open = { turn, signal };
		return this.#open;
	}

	startReview(held: HeldTurn | undefined): void {
		if (!held || this.#open !== held) return;
		held.timer = setTimeout(() => this.closeBoundary(held), HELD_ANSWER_REVEAL_MS);
		this.#emit(held.turn, "reviewing");
	}

	showDraft(): boolean {
		if (!this.#open || this.#queued) return false;
		this.closeBoundary(this.#open);
		return true;
	}

	canSendBack(held: HeldTurn): boolean {
		return this.#open === held && !held.signal?.aborted && !this.host.steerPreservesAsCard();
	}

	/** Only the admitted card can carry replacement instructions. Keep the queued text neutral until delivery. */
	queued(held: HeldTurn, card: CustomMessage<AdvisorMessageDetails>, batch: string, onDelivery: () => void): void {
		clearTimeout(held.timer);
		this.#queued = { card, batch, onDelivery };
	}

	/** Release unless the next steering poll owns the decision. */
	finishReview(held: HeldTurn | undefined): void {
		if (!this.#queued) this.closeBoundary(held);
	}

	prepareDelivery(messages: readonly AgentMessage[]): void {
		if (!this.#queued || !messages.includes(this.#queued.card)) return;
		const { card, batch } = this.#queued;
		const held = this.#open;
		if (!held || !this.canSendBack(held) || messages.some(startsUserTurn)) {
			this.closeBoundary(held);
			return;
		}
		card.content = prompt.render(heldAnswerGuidance, { batch });
		card.details!.revisedHeldAnswer = sessionMessagePersistenceKey(held.turn);
	}

	closeBoundary(held: HeldTurn | undefined): void {
		if (!held || this.#open !== held) return;
		clearTimeout(held.timer);
		if (this.#queued) {
			// An aborted queue claim can be preserved as a visible advisor note.
			this.#queued.card.content = this.#queued.batch;
			delete this.#queued.card.details!.revisedHeldAnswer;
		}
		this.#open = undefined;
		this.#queued = undefined;
		this.#emit(held.turn, "released");
	}

	#emit(
		turn: AssistantMessage | undefined,
		state: Extract<AgentSessionEvent, { type: "advisor_answer_review" }>["state"],
	): void {
		this.host.session.emitAfterTurnEnd(turn, { type: "advisor_answer_review", state });
	}
}
