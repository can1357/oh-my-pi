import { describe, expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamDevin } from "@oh-my-pi/pi-ai/providers/devin";
import type { Context, Message } from "@oh-my-pi/pi-ai/types";
import { GetChatMessageResponseSchema, GetUserJwtResponseSchema } from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { assistantMessage, testModel, toolResultMessage } from "./helpers/uai2";

const devinModel = testModel("devin-agent", "devin", "devin-test", {
	baseUrl: "https://server.codeium.com",
	reasoning: false,
	contextWindow: 1_000_000,
	maxTokens: 64_000,
});
const HUGE = 520 * 1024;
const OPAQUE = "an internal error occurred (trace ID: large-request)";

const user = (content: string, role: "user" | "developer" = "user"): Message => ({ role, content, timestamp: 1 });
const ctx = (...messages: Message[]): Context => ({ messages });
const largeReads = ctx(
	...Array.from({ length: 4 }, (_, i) => toolResultMessage(`read-${i}`, String(i).repeat(160 * 1024))),
);

function connectFrame(payload: Uint8Array, flag = 0): Uint8Array {
	const frame = Buffer.alloc(5 + payload.length);
	frame[0] = flag;
	frame.writeUInt32BE(payload.length, 1);
	frame.set(payload, 5);
	return frame;
}

/** Streams `context` against a Devin stub that ends the response with an `invalid_argument` trailer. */
async function runTrailerError(context: Context, message = OPAQUE, leadingFrames: Uint8Array[] = []) {
	const authPayload = toBinary(GetUserJwtResponseSchema, create(GetUserJwtResponseSchema, { userJwt: "jwt" }));
	const trailer = connectFrame(Buffer.from(JSON.stringify({ error: { code: "invalid_argument", message } })), 0x02);
	const fetch = (async (input: string | URL | Request) => {
		if (String(input).includes("GetUserJwt")) return new Response(authPayload);
		return new Response(new Blob([...leadingFrames, trailer]));
	}) as typeof globalThis.fetch;
	const result = await streamDevin(devinModel, context, { apiKey: "token", fetch }).result();
	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toContain(message);
	return result;
}

describe("streamDevin large request recovery", () => {
	// Opaque invalid_argument trailers count as context overflow only when compactable prior history is large;
	// otherwise they stay transient.
	it.each<[string, Context, boolean]>([
		["cumulative large read output", largeReads, true],
		["a small request", ctx(user("hi")), false],
		[
			"a large system prompt and tool schema with small history",
			{
				systemPrompt: ["s".repeat(320 * 1024)],
				messages: [user("small history")],
				tools: [
					{
						name: "large_tool",
						description: "d".repeat(320 * 1024),
						parameters: { type: "object", properties: {} },
					},
				],
			},
			false,
		],
		["a huge active user message with no prior history", ctx(user("u".repeat(HUGE))), false],
		[
			"huge prior tool history before the active user message",
			ctx(toolResultMessage("read-prior", "p".repeat(HUGE)), user("small user prompt")),
			true,
		],
		[
			"a request following a large tool execution",
			ctx(
				user("small user prompt"),
				assistantMessage(
					[
						{ type: "text", text: "running a tool" },
						{ type: "toolCall", id: "call-1", name: "large_tool", arguments: {} },
					],
					{ api: "devin-agent", provider: "devin", model: "devin-test" },
				),
				toolResultMessage("call-1", "t".repeat(HUGE), { toolName: "large_tool" }),
			),
			true,
		],
		[
			"prior user-role execution history before the active prompt",
			ctx(user(`execution output: ${"x".repeat(HUGE)}`), user("small active prompt")),
			true,
		],
		[
			"a large current prompt split across trailing user/developer messages",
			ctx(user("u".repeat(HUGE)), user("small notice/companion", "developer")),
			false,
		],
	])("opaque trailer on %s: overflow=%p", async (_label, context, overflow) => {
		const result = await runTrailerError(context);
		expect(AIError.is(result.errorId, AIError.Flag.ContextOverflow)).toBe(overflow);
		if (!overflow) expect(AIError.is(result.errorId, AIError.Flag.Transient)).toBe(true);
	});

	it("does not compact a large history after partial output", async () => {
		const partial = toBinary(
			GetChatMessageResponseSchema,
			create(GetChatMessageResponseSchema, { deltaText: "partial" }),
		);
		const result = await runTrailerError(largeReads, OPAQUE, [connectFrame(partial)]);
		expect(result.content).toContainEqual({ type: "text", text: "partial" });
		expect(AIError.is(result.errorId, AIError.Flag.ContextOverflow)).toBe(false);
		expect(AIError.is(result.errorId, AIError.Flag.Transient)).toBe(true);
	});

	it("does not reinterpret a specific invalid argument on a large request", async () => {
		const result = await runTrailerError(largeReads, "unknown chat model uid");
		expect(AIError.is(result.errorId, AIError.Flag.ContextOverflow)).toBe(false);
	});
});
