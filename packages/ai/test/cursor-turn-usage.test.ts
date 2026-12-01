import { describe, expect, it } from "bun:test";
import { type BlockState, handleServerMessage, processInteractionUpdate } from "@oh-my-pi/pi-ai/providers/cursor";
import type { AssistantMessage } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import {
	type AgentServerMessage,
	AgentServerMessageSchema,
	ConversationStateStructureSchema,
	ConversationTokenDetailsSchema,
	type InteractionUpdate,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, fromBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";

/**
 * Live `AgentServerMessage` frame captured from a Cursor turn: `turn_ended`
 * with input 12336, output 36, cache read/write 0, reasoning 31 — while the
 * turn's `tokenDelta` frames summed to 22.
 */
const CAPTURED_TURN_ENDED = Buffer.from("0a0d720b08b060102418002000281f", "hex");

/** One Cursor turn: feeds interaction updates and server messages into a fresh assistant message. */
function cursorTurn(sawTokenDelta = false) {
	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const output: AssistantMessage = {
		role: "assistant",
		content: [],
		api: "cursor-agent",
		provider: "cursor",
		model: "cursor-composer-2.5",
		usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
		stopReason: "stop",
		timestamp: 0,
	};
	const stream = new AssistantMessageEventStream();
	const state: BlockState = {
		currentTextBlock: null,
		currentThinkingBlock: null,
		currentToolCall: null,
		openToolCalls: new Map(),
		resolvedMcpToolCallIds: new Set(),
		firstTokenTime: undefined,
		setTextBlock: b => {
			state.currentTextBlock = b;
		},
		setThinkingBlock: b => {
			state.currentThinkingBlock = b;
		},
		setToolCall: t => {
			state.currentToolCall = t;
		},
		setFirstTokenTime: () => {},
	};
	const usageState = { sawTokenDelta };
	const h2Request = { write: () => {} };
	return {
		output,
		update: (update: InteractionUpdate) => processInteractionUpdate(update, output, stream, state, usageState),
		tokenDelta: (tokens: number) =>
			processInteractionUpdate(
				{ message: { case: "tokenDelta", value: { tokens } } },
				output,
				stream,
				state,
				usageState,
			),
		server: (msg: AgentServerMessage) =>
			handleServerMessage(msg, output, stream, state, new Map(), h2Request, undefined, undefined, usageState, []),
	};
}

function capturedTurnEndedUpdate(): InteractionUpdate {
	const msg = fromBinary(AgentServerMessageSchema, CAPTURED_TURN_ENDED);
	if (msg.message.case !== "interactionUpdate") throw new Error("expected an interaction update");
	return msg.message.value;
}

describe("Cursor turn usage (issue #13082)", () => {
	it("adopts the final per-turn counters over the streamed tokenDelta estimate", () => {
		const turn = cursorTurn();
		turn.tokenDelta(22);
		turn.update(capturedTurnEndedUpdate());
		expect(turn.output.usage).toMatchObject({
			input: 12336,
			output: 36,
			cacheRead: 0,
			cacheWrite: 0,
			reasoningTokens: 31,
			totalTokens: 12372,
		});
	});

	it("excludes cache hits and writes from fresh input", () => {
		// Cursor's `inputTokens` counts the whole prompt, cache hits and writes
		// included; recording it as-is would count every cached token twice.
		const turn = cursorTurn(true);
		turn.update({
			message: {
				case: "turnEnded",
				value: {
					inputTokens: 100n,
					outputTokens: 7n,
					cacheReadTokens: 60n,
					cacheWriteTokens: 15n,
					reasoningTokens: 2n,
				},
			},
		});
		expect(turn.output.usage).toMatchObject({
			input: 25,
			output: 7,
			cacheRead: 60,
			cacheWrite: 15,
			reasoningTokens: 2,
			totalTokens: 107,
		});
	});

	it("keeps the streamed output when the final frame reports no counters", () => {
		// Older Cursor builds end the turn with a bare `TurnEndedUpdate`.
		const turn = cursorTurn();
		turn.tokenDelta(22);
		turn.update({ message: { case: "turnEnded", value: {} } });
		expect(turn.output.usage).toMatchObject({ input: 0, output: 22, totalTokens: 22 });
		expect(turn.output.usage.reasoningTokens).toBeUndefined();
	});

	it("records checkpoint context occupancy after the turn started streaming output", async () => {
		// `tokenDetails.usedTokens` counts the whole conversation, not this turn's output.
		const turn = cursorTurn();
		turn.tokenDelta(24_000);
		await turn.server(
			create(AgentServerMessageSchema, {
				message: {
					case: "conversationCheckpointUpdate",
					value: create(ConversationStateStructureSchema, {
						tokenDetails: create(ConversationTokenDetailsSchema, { usedTokens: 89_000 }),
					}),
				},
			}),
		);
		expect(turn.output.usage.contextTokens).toBe(89_000);
		expect(turn.output.usage.output).toBe(24_000);
	});
});
