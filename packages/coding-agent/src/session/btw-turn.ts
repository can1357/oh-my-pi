/**
 * Headless `/btw` turn lifecycle shared by the TUI controller and RPC mode:
 * record bookkeeping for a new topic or follow-up, and the ephemeral model turn.
 */
import type { AssistantMessage, ImageContent, Message, Model } from "@oh-my-pi/pi-ai";
import { prompt, Snowflake } from "@oh-my-pi/pi-utils";
import btwUserPrompt from "../prompts/system/btw-user.md" with { type: "text" };
import btwSteerPrompt from "../prompts/steering/btw-steer.md" with { type: "text" };
import type { AgentSession } from "./agent-session";
import type { EphemeralTurnResult } from "./agent-session-types";
import { type BtwHistoryRecord, type BtwHistoryTurn, getBtwTurns } from "./btw-history";

export interface BtwTurnStart {
	/** The record with the new turn appended, status `running`. */
	record: BtwHistoryRecord;
	/** Earlier turns of a follow-up's topic, replayed as context. */
	history?: readonly BtwHistoryTurn[];
	/** Provider lineage key; successful follow-ups share one, a failed turn starts a fresh one. */
	conversationKey: string;
}

/**
 * What a `/btw` turn may look at on its own: read-only tools, as many rounds as it needs (Esc cancels).
 * Listed, not derived from the `read` approval tier: `todo`, `memory_edit` and others change session state at
 * that tier.
 */
const BTW_READ_TOOLS = ["read", "grep", "glob", "find", "ast_grep", "lsp", "web_search"] as const;

/** The message that steers the main session with a topic's conversation (`formatBtwConversation`'s text). */
export function renderBtwSteerPrompt(conversation: string): string {
	return prompt.render(btwSteerPrompt, { conversation });
}

/** Start a new topic headed by `title` when given, or append a follow-up turn to `previous`. */
export function beginBtwTurn(
	question: string,
	leafId: string | null,
	previous?: BtwHistoryRecord,
	images?: ImageContent[],
	title?: string,
): BtwTurnStart {
	const now = Date.now();
	const turn: BtwHistoryTurn = {
		question,
		...(images?.length ? { images } : {}),
		answer: "",
		status: "running",
		createdAt: now,
		updatedAt: now,
	};
	const record: BtwHistoryRecord = previous
		? { ...previous, followUps: [...(previous.followUps ?? []), turn] }
		: { ...turn, id: Snowflake.next(), leafId, ...(title ? { title } : {}) };
	const history = previous ? getBtwTurns(previous) : undefined;
	// A cancelled/failed transport may still be unwinding. Start a fresh
	// lineage after that boundary, while successful follow-ups share one.
	const transportEpoch = (history?.findLastIndex(item => item.status !== "complete") ?? -1) + 1;
	return { record, history, conversationKey: `btw:${record.id}:${transportEpoch}` };
}

/** Patch the record's latest turn (the last follow-up, else the record itself). */
export function patchLatestBtwTurn(record: BtwHistoryRecord, patch: Partial<BtwHistoryTurn>): BtwHistoryRecord {
	const followUps = record.followUps;
	if (followUps?.length) {
		return { ...record, followUps: [...followUps.slice(0, -1), { ...followUps[followUps.length - 1]!, ...patch }] };
	}
	return { ...record, ...patch };
}

/** How a `/btw` turn's prompt flags render: the same for a question asked now and one replayed. */
interface BtwPromptFlags {
	/** Ask for steering prompts in an `<inject>` block (the `btw.inject` setting). */
	inject?: boolean;
	/**
	 * The topic answers messages sent while the main agent works (`steeringTarget: aside`): each answer first
	 * decides whether the message must reach the agent, in an `<inject>` block that steers it once closed.
	 */
	working?: boolean;
	/** Inside Tern, let the turn open blocks, tabs and files (the `btw.ternActions` setting). */
	ternActions?: boolean;
}

/** A `/btw` question as the side turn's prompt message: what a later turn replays ahead of its answer. */
export function btwPromptMessage(
	question: string,
	images: readonly ImageContent[] | undefined,
	flags: BtwPromptFlags,
	timestamp: number,
): Message {
	return {
		role: "user",
		content: [
			{
				type: "text",
				text: prompt.render(btwUserPrompt, {
					question,
					inject: flags.inject,
					working: flags.working,
					ternActions: flags.ternActions,
				}),
			},
			...(images ?? []),
		],
		attribution: "agent",
		timestamp,
	};
}

/** A topic's saved turns as messages, for turns with no record of how they ran: questions and visible answers only. */
export function btwHistoryMessages(
	model: Pick<Model, "api" | "provider" | "id">,
	turns: readonly BtwHistoryTurn[],
	flags: BtwPromptFlags,
): Message[] {
	const messages: Message[] = [];
	for (const turn of turns) {
		messages.push(btwPromptMessage(turn.question, turn.images, flags, turn.createdAt));
		if (turn.answer) messages.push(btwAnswerMessage(model, turn.answer, turn.updatedAt));
	}
	return messages;
}

/**
 * A saved answer as a context message: its visible text, without provider-native reasoning or replay
 * signatures. Its usage is zero because the session that asked already recorded the request.
 */
export function btwAnswerMessage(
	model: Pick<Model, "api" | "provider" | "id">,
	answer: string,
	timestamp: number,
): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: answer }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp,
	};
}

/**
 * Run one `/btw` question as an ephemeral turn; earlier turns of its topic are replayed as context.
 * Not `async`: returns the session's own promise so callers settle on the same tick as the turn.
 */
export function runBtwTurn(
	session: Pick<AgentSession, "model" | "runEphemeralTurn">,
	args: BtwPromptFlags & {
		question: string;
		/** Images attached to this question; earlier turns replay their own. */
		images?: ImageContent[];
		history?: readonly BtwHistoryTurn[];
		/**
		 * Earlier turns as they ran (prompt, tool rounds, reply; see `btwPromptMessage` and
		 * `EphemeralTurnResult.messages`): replayed instead of `history`'s saved text when given.
		 */
		replay?: readonly Message[];
		conversationKey: string;
		onTextDelta: (delta: string) => void;
		onThinkingDelta?: (delta: string) => void;
		signal: AbortSignal;
	},
): Promise<EphemeralTurnResult> {
	const model = session.model;
	if (!model) throw new Error("No active model available for /btw.");
	const history = args.replay ? [...args.replay] : btwHistoryMessages(model, args.history ?? [], args);
	return session.runEphemeralTurn({
		promptText: prompt.render(btwUserPrompt, {
			question: args.question,
			inject: args.inject,
			working: args.working,
			ternActions: args.ternActions,
		}),
		promptImages: args.images,
		history,
		conversationKey: args.conversationKey,
		// /btw answers are read in full and saved to history: keep the
		// repeated-line collapse, but not the 4 KiB cap meant for one-liners.
		replyMaxBytes: Number.POSITIVE_INFINITY,
		readTools: { names: BTW_READ_TOOLS, tern: args.ternActions ? "actions" : "look" },
		purpose: "btw",
		onTextDelta: args.onTextDelta,
		onThinkingDelta: args.onThinkingDelta,
		signal: args.signal,
	});
}
