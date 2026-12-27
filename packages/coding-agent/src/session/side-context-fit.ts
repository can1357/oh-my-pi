/**
 * Keeps a side request (`/btw`, asides, recaps) inside the model's window.
 *
 * Main's own history is bounded by compaction. What a side topic adds after it (earlier questions,
 * their lookups and answers) is not: one topic lives as long as main's run, so it outgrows the window
 * on its own. Everything after main's last message is also written to the prompt cache again whenever
 * main moved on, so side history is held to the compaction threshold, not just to the window.
 */
import { countPromptTokens, MESSAGE_FRAMING_TOKENS, type Tokenizer, withEstimateMargin } from "@oh-my-pi/pi-agent-core";
import { CONTEXT_WINDOW_TRUNCATED_OUTPUT_MESSAGE } from "@oh-my-pi/pi-agent-core/compaction";
import type { Context, Message, TextContent } from "@oh-my-pi/pi-ai";
import { PROVIDER_IMAGE_OMISSION_TEXT } from "@oh-my-pi/pi-ai/images/shared";
import { isSideRequestStart } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { steppedExcess } from "./provider-image-budget";

/** Newest side turns that keep their text past the threshold; only the window itself can drop them. */
const KEPT_SIDE_TURNS = 4;

/** Cut sizes as a share of the limit they serve, so the same prefix stays dropped across requests. */
const HISTORY_STEP_PERCENT = 50;
const WINDOW_STEP_PERCENT = 5;

const NOTE: TextContent = { type: "text", text: CONTEXT_WINDOW_TRUNCATED_OUTPUT_MESSAGE.trim() };
const IMAGE_NOTE: TextContent = { type: "text", text: PROVIDER_IMAGE_OMISSION_TEXT };

export interface SideContextBudget {
	/** Most prompt tokens the request may hold; main's history is cut too when side history is not enough. */
	limit: number;
	/** Compaction threshold: past it side history shrinks, down to a quarter of this. */
	threshold: number;
}

export interface FittedSideContext {
	/** The given context itself when nothing had to go. */
	context: Context;
	/** Estimated prompt tokens of `context`. */
	tokens: number;
}

/** `message` without its tool output or images; `rewrittenAt` voids the later reasoning bound to them. */
function withoutBulk(message: Message, rewrittenAt: number): Message {
	if (message.role === "toolResult") {
		return { ...message, content: [NOTE], providerMetadata: undefined, prunedAt: rewrittenAt };
	}
	if (message.role !== "user" || typeof message.content === "string") return message;
	if (!message.content.some(block => block.type === "image")) return message;
	return {
		...message,
		content: message.content.map(block => (block.type === "image" ? IMAGE_NOTE : block)),
		historyRewriteAt: rewrittenAt,
	};
}

/**
 * Fits `context` into `budget`, oldest first: side history (tool output and images, then whole turns),
 * then this question's earlier lookups, then main's history after its compaction summary in the same
 * order. The newest side turns go only to meet the limit. The question always stays.
 */
export function fitSideContext(context: Context, budget: SideContextBudget, tokenizer: Tokenizer): FittedSideContext {
	const { messages } = context;
	const size = (message: Message) => withEstimateMargin(tokenizer.countMessage(message)) + MESSAGE_FRAMING_TOKENS;
	const sum = (from: number, to: number) => {
		let total = 0;
		for (let index = from; index < to; index++) total += size(messages[index]!);
		return total;
	};

	// Only this question's own lookups follow it, and those are never user messages.
	const question = messages.findLastIndex(message => message.role === "user");
	const marker = messages.findIndex(isSideRequestStart);
	const mainEnd = marker < 0 ? question : marker;
	const sideStart = marker < 0 ? question : marker + 1;
	const main = countPromptTokens({ ...context, messages: messages.slice(0, mainEnd) }, tokenizer);
	const history = sum(sideStart, question);
	let tokens = main + sum(mainEnd, sideStart) + history + sum(question, messages.length);

	const kept: Array<Message | undefined> = messages.slice();
	const askedAt = messages[question]?.timestamp ?? 0;
	let over = 0;
	const replace = (index: number, next: Message | undefined) => {
		const previous = kept[index];
		const saved = (previous ? size(previous) : 0) - (next ? size(next) : 0);
		kept[index] = next;
		over -= saved;
		tokens -= saved;
	};
	const strip = (from: number, to: number, rewrittenAt = askedAt) => {
		for (let index = from; index < to && over > 0; index++) {
			const message = kept[index];
			if (!message) continue;
			const bare = withoutBulk(message, rewrittenAt);
			if (bare !== message && size(bare) < size(message)) replace(index, bare);
		}
	};
	const drop = (from: number, to: number, startsTurn: (message: Message) => boolean) => {
		let index = from;
		while (index < to && over > 0) {
			do replace(index++, undefined);
			while (index < to && !startsTurn(messages[index]!));
		}
		if (index === from) return;
		replace(from, {
			role: "user",
			content: [NOTE],
			attribution: "agent",
			timestamp: messages[from]!.timestamp,
			historyRewriteAt: askedAt,
		});
	};

	let newestTurns = question;
	for (let turns = 0, index = question - 1; index >= sideStart && turns < KEPT_SIDE_TURNS; index--) {
		if (messages[index]!.role !== "user") continue;
		newestTurns = index;
		turns++;
	}
	const cutSideHistory = () => {
		strip(sideStart, newestTurns);
		drop(sideStart, newestTurns, message => message.role === "user");
		strip(newestTurns, question);
	};

	if (tokens > budget.threshold) {
		const floor = Math.floor(budget.threshold / 4);
		const excess = history - Math.max(floor, budget.threshold - (tokens - history));
		if (excess > 0) {
			over = steppedExcess(excess, floor, HISTORY_STEP_PERCENT);
			cutSideHistory();
		}
	}
	if (tokens > budget.limit) {
		over = steppedExcess(tokens - budget.limit, budget.limit, WINDOW_STEP_PERCENT);
		cutSideHistory();
		drop(sideStart, question, message => message.role === "user");
		const now = messages.at(-1)!.timestamp;
		const lastRound = Math.max(
			question + 1,
			messages.findLastIndex(message => message.role === "assistant"),
		);
		strip(question + 1, lastRound, now);
		const summaryEnd =
			messages.findLastIndex(
				(message, index) => index < mainEnd && message.role === "user" && message.historyRewriteAt !== undefined,
			) + 1;
		strip(summaryEnd, mainEnd);
		drop(summaryEnd, mainEnd, message => message.role !== "toolResult");
		strip(lastRound, messages.length, now);
	}

	const fitted = kept.filter(message => message !== undefined);
	const unchanged = fitted.length === messages.length && fitted.every((message, index) => message === messages[index]);
	return { context: unchanged ? context : { ...context, messages: fitted }, tokens };
}
