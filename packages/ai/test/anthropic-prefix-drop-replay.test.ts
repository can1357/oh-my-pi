import { afterEach, describe, expect, it, vi } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { AnthropicApiRequest, AnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic-client";
import type { Context, ProviderSessionState } from "@oh-my-pi/pi-ai/types";
import { logger } from "@oh-my-pi/pi-utils";
import { messageEnd, messageStart, textBlock } from "./helpers/tai10-anthropic";
import { testModel, userMessage } from "./helpers/uai7";
import { assistantTurn } from "./helpers/uai8";

/**
 * A `drop_block` request whose replayed thinking the API reports as dropped
 * (`prefix_binding_mismatch`) must not change what later requests replay: the
 * API keeps dropping the same blocks, while omitting them client-side rewrites
 * the bytes the dropped request just cached.
 */

const model = testModel({
	id: "claude-fable-5-1",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
});

const context: Context = {
	messages: [
		userMessage("Inspect the repository."),
		assistantTurn({
			content: [
				{ type: "thinking", thinking: "Look at the tree first.", thinkingSignature: "sig_bound" },
				{ type: "redactedThinking", data: "redacted_bound" },
				{ type: "text", text: "I inspected it." },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: model.id,
		}),
		userMessage("Continue."),
	],
};

const droppedTransformations = [
	{ type: "thinking_dropped", path: "messages.1.content.0", reason: "prefix_binding_mismatch" },
	{ type: "thinking_dropped", path: "messages.1.content.1", reason: "prefix_binding_mismatch" },
];

type ReportedAt = "message_start" | "message_delta";

function droppedResponse(reportedAt: ReportedAt) {
	const start = messageStart("msg_dropped");
	const [delta, stop] = messageEnd();
	if (reportedAt === "message_start") {
		start.message = { ...(start.message as object), input_transformations: droppedTransformations };
	} else {
		delta.input_transformations = droppedTransformations;
	}
	const body = [start, ...textBlock(0, "Done."), delta, stop]
		.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
		.join("");
	return new AnthropicApiRequest(async () => new Response(body, { headers: { "content-type": "text/event-stream" } }));
}

interface WireBlock {
	type: string;
}
interface WirePayload {
	messages: Array<{ role: string; content: string | WireBlock[] }>;
	thinking?: { block_binding?: { prefix_mismatch_behavior?: string } };
}

function isWirePayload(value: unknown): value is WirePayload {
	return typeof value === "object" && value !== null && "messages" in value && Array.isArray(value.messages);
}

/** The replayed assistant turn's thinking and redacted_thinking blocks, serialized. */
function replayedReasoning(payload: WirePayload): string[] {
	const assistant = payload.messages.find(message => message.role === "assistant");
	if (!assistant || typeof assistant.content === "string") return [];
	return assistant.content
		.filter(block => block.type === "thinking" || block.type === "redacted_thinking")
		.map(block => JSON.stringify(block));
}

describe("anthropic drop_block replay after reported thinking drops", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const reportPoints: ReportedAt[] = ["message_start", "message_delta"];
	for (const reportedAt of reportPoints) {
		it(`keeps replaying dropped thinking verbatim when drops arrive on ${reportedAt}`, async () => {
			const providerSessionState = new Map<string, ProviderSessionState>();
			const payloads: WirePayload[] = [];
			vi.spyOn(AnthropicMessages.prototype, "create").mockImplementation((params: unknown) => {
				if (!isWirePayload(params)) throw new Error("unexpected request params");
				payloads.push(structuredClone(params));
				return droppedResponse(reportedAt);
			});
			const warn = vi.spyOn(logger, "warn");
			const debug = vi.spyOn(logger, "debug");
			const dropWarning = "anthropic: dropped thinking block after conversation prefix changed";
			const dropWarnings = () => warn.mock.calls.filter(([message]) => message === dropWarning);

			const run = () => streamAnthropic(model, context, { apiKey: "sk-ant-test", providerSessionState }).result();

			const first = await run();
			expect(first.stopReason).toBe("stop");
			expect(first.inputTransformations).toEqual(droppedTransformations);
			// Both blocks dropped in one request warn once, with the count and the first path.
			expect(dropWarnings()).toHaveLength(1);
			expect(dropWarnings()[0]?.[1]).toMatchObject({ count: 2, path: "messages.1.content.0" });
			expect(debug).toHaveBeenCalledWith("anthropic: dropped thinking block paths", {
				model: model.id,
				paths: ["messages.1.content.0", "messages.1.content.1"],
			});

			const second = await run();
			expect(second.stopReason).toBe("stop");
			expect(payloads).toHaveLength(2);
			expect(second.inputTransformations).toEqual(droppedTransformations);
			// The API reports the same drops on every replay; they were already warned about.
			expect(dropWarnings()).toHaveLength(1);

			const [firstPayload, secondPayload] = payloads;
			expect(replayedReasoning(firstPayload)).toHaveLength(2);
			expect(replayedReasoning(secondPayload)).toEqual(replayedReasoning(firstPayload));
			expect(secondPayload.messages).toEqual(firstPayload.messages);
			expect(secondPayload.thinking?.block_binding?.prefix_mismatch_behavior).toBe("drop_block");
		});
	}
});
