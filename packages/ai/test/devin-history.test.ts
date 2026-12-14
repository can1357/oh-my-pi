import { describe, expect, it } from "bun:test";
import { gunzipSync } from "node:zlib";
import { streamDevin } from "@oh-my-pi/pi-ai/providers/devin";
import type { AssistantMessage, Context, StreamOptions, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import {
	ChatToolCallSchema,
	type GetChatMessageRequest,
	GetChatMessageRequestSchema,
	type GetChatMessageResponse,
	GetChatMessageResponseSchema,
	GetUserJwtResponseSchema,
} from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { testModel, userMessage } from "./helpers/uai7";
import { assistantTurn } from "./helpers/uai8";

const model = testModel({
	id: "devin-test",
	api: "devin-agent",
	provider: "devin",
	baseUrl: "https://server.codeium.com",
	reasoning: true,
});
const codex = { api: "openai-responses", provider: "openai-codex", model: "gpt-5.6-sol" } as const;
function assistant(overrides: Partial<AssistantMessage>): AssistantMessage {
	return assistantTurn({ api: model.api, provider: model.provider, model: model.id, content: [], ...overrides });
}
function readResult(id: string, text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 2,
	};
}

async function captureRequest(context: Context, onPayload?: StreamOptions["onPayload"]) {
	const authPayload = toBinary(GetUserJwtResponseSchema, create(GetUserJwtResponseSchema, { userJwt: "jwt" }));
	let requestPayload: Uint8Array | undefined;
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		if (String(input).includes("GetUserJwt")) return new Response(authPayload);
		requestPayload = new Uint8Array(init?.body as ArrayBuffer);
		return new Response(new Uint8Array());
	}) as typeof fetch;

	const result = await streamDevin(model, context, { apiKey: "token", fetch: fetchImpl, onPayload }).result();
	if (!requestPayload) throw new Error(result.errorMessage ?? "Devin chat request was not captured");
	const length = new DataView(requestPayload.buffer, requestPayload.byteOffset, requestPayload.byteLength).getUint32(
		1,
		false,
	);
	const message = requestPayload.subarray(5, 5 + length);
	return fromBinary(GetChatMessageRequestSchema, requestPayload[0] & 0x01 ? gunzipSync(message) : message);
}

/** Stream one Devin reply made of `frames` and return the finished assistant turn. */
async function streamReply(context: Context, frames: Partial<GetChatMessageResponse>[]) {
	const authPayload = toBinary(GetUserJwtResponseSchema, create(GetUserJwtResponseSchema, { userJwt: "jwt" }));
	const body = frames.map(fields => {
		const payload = toBinary(GetChatMessageResponseSchema, create(GetChatMessageResponseSchema, fields));
		const frame = new Uint8Array(5 + payload.length);
		new DataView(frame.buffer).setUint32(1, payload.length, false);
		frame.set(payload, 5);
		return frame;
	});
	const fetchImpl = (async (input: string | URL | Request) =>
		new Response(String(input).includes("GetUserJwt") ? authPayload : new Blob(body))) as typeof fetch;
	return streamDevin(model, context, { apiKey: "token", fetch: fetchImpl }).result();
}

describe("streamDevin history handoff", () => {
	it("removes foreign provider metadata and empty aborted turns", async () => {
		const context: Context = {
			messages: [
				userMessage("start", 1),
				assistant({
					...codex,
					responseId: "resp_foreign",
					content: [
						{ type: "thinking", thinking: "foreign reasoning", thinkingSignature: '{"type":"reasoning"}' },
						{ type: "text", text: "foreign answer" },
					],
				}),
				userMessage("continue", 2),
				assistant({
					responseId: "bot-12345678-1234-4234-8234-123456789abc",
					content: [{ type: "thinking", thinking: "native reasoning", thinkingSignature: "native-signature" }],
				}),
				userMessage("interrupt", 3),
				assistant({
					...codex,
					stopReason: "aborted",
				}),
				userMessage("resume", 4),
			],
		};

		const request = await captureRequest(context);
		const foreign = request.chatMessagePrompts[1];
		const native = request.chatMessagePrompts[3];

		expect(request.chatMessagePrompts).toHaveLength(6);
		expect(foreign?.messageId).not.toBe("resp_foreign");
		// Replayed assistant rows use bare UUIDs, as the native CLI sends them.
		expect(foreign?.messageId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
		expect(foreign?.prompt).toContain("foreign reasoning");
		expect(foreign?.prompt).toContain("foreign answer");
		expect(foreign).toMatchObject({ thinking: "", signature: "" });
		expect(native).toMatchObject({
			messageId: "bot-12345678-1234-4234-8234-123456789abc",
			thinking: "native reasoning",
			signature: "native-signature",
		});
	});

	it.each([`call_${"a".repeat(32)}`, `call_${"a".repeat(80)}`])(
		"replays foreign Responses composite tool-call ids as capped call ids paired with their results: %s",
		async callId => {
			const compositeId = `${callId}|fc_${"b".repeat(50)}`;
			const request = await captureRequest({
				messages: [
					userMessage("start", 1),
					assistant({
						...codex,
						api: "openai-codex-responses",
						stopReason: "toolUse",
						content: [{ type: "toolCall", id: compositeId, name: "read", arguments: { path: "a.ts" } }],
					}),
					readResult(compositeId, "contents"),
					userMessage("continue", 3),
				],
			});

			const [, call, result] = request.chatMessagePrompts;
			expect(call?.toolCalls.map(toolCall => toolCall.id)).toEqual([callId.slice(0, 40)]);
			expect(result?.toolCallId).toBe(callId.slice(0, 40));
		},
	);

	it("keeps distinct opaque pipe-bearing ids from non-Responses sources paired with their own results", async () => {
		const request = await captureRequest({
			messages: [
				userMessage("start", 1),
				assistant({
					api: "openai-completions",
					provider: "openrouter",
					model: "some-model",
					stopReason: "toolUse",
					content: [
						{ type: "toolCall", id: "call_A|first", name: "read", arguments: { path: "a.ts" } },
						{ type: "toolCall", id: "call_A|second", name: "read", arguments: { path: "b.ts" } },
					],
				}),
				readResult("call_A|second", "second contents"),
				userMessage("continue", 3),
			],
		});

		const call = request.chatMessagePrompts[1];
		const results = request.chatMessagePrompts.filter(prompt => prompt.toolCallId);
		const [firstId, secondId] = call?.toolCalls.map(toolCall => toolCall.id) ?? [];
		expect(firstId).not.toBe(secondId);
		expect(results.find(result => result.toolCallId === secondId)?.prompt).toBe("second contents");
		expect(results.find(result => result.toolCallId === firstId)?.prompt).not.toBe("second contents");
	});

	it("accepts a bare-string system prompt", async () => {
		const request = await captureRequest({
			systemPrompt: "You are a test." as unknown as string[],
			messages: [userMessage("hi")],
		});

		expect(request.prompt).toBe("You are a test.");
	});

	it("preserves JSON-serialized prompt signatures returned by onPayload", async () => {
		const request = await captureRequest(
			{ messages: [userMessage("hi"), assistant({ content: [{ type: "text", text: "ok" }] }), userMessage("next")] },
			payload => {
				const original = payload as GetChatMessageRequest;
				return {
					...original,
					chatMessagePrompts: original.chatMessagePrompts.map((prompt, index) => ({
						...prompt,
						geminiThoughtSignature: JSON.parse(
							JSON.stringify(index === 0 ? prompt.geminiThoughtSignature : new Uint8Array([0, 255, 3])),
						),
					})),
				};
			},
		);
		expect(request.chatMessagePrompts[0].geminiThoughtSignature).toEqual(new Uint8Array());
		expect(request.chatMessagePrompts.at(-1)?.geminiThoughtSignature).toEqual(new Uint8Array([0, 255, 3]));
	});

	it("rejects a sparse signature instead of silently encoding a zero byte", async () => {
		const pending = captureRequest({ messages: [userMessage("hi")] }, payload => {
			const original = payload as GetChatMessageRequest;
			return {
				...original,
				chatMessagePrompts: original.chatMessagePrompts.map(prompt => ({
					...prompt,
					geminiThoughtSignature: { 1: 255 },
				})),
			};
		});
		await expect(pending).rejects.toThrow("Expected Uint8Array");
	});

	it("passes the chat request through onPayload and sends its replacement", async () => {
		let seenPrompt: string | undefined;
		const request = await captureRequest({ messages: [userMessage("hi")] }, payload => {
			const original = payload as GetChatMessageRequest;
			seenPrompt = original.chatMessagePrompts.at(-1)?.prompt;
			return create(GetChatMessageRequestSchema, { ...original, prompt: "replaced" });
		});

		expect(seenPrompt).toBe("hi");
		expect(request.prompt).toBe("replaced");
	});

	it.each<{ name: string; frames: Partial<GetChatMessageResponse>[]; thinking: string }>([
		{
			name: "a tool call signed by signature-only frames",
			frames: [
				{ deltaToolCalls: [create(ChatToolCallSchema, { id: "call_1", name: "read", argumentsJson: "{}" })] },
				{ deltaSignature: "SIG-A" },
				{ deltaSignature: "SIG-B", deltaSignatureType: "gemini" },
			],
			thinking: "",
		},
		{
			name: "thinking whose signature continues past it",
			frames: [
				{ deltaThinking: "plan", deltaSignature: "SIG-A" },
				{ deltaText: "done", deltaSignature: "SIG-B", deltaSignatureType: "gemini" },
			],
			thinking: "plan",
		},
	])("replays the signature of $name with its type and model", async ({ frames, thinking }) => {
		const start = { role: "user" as const, content: "start", timestamp: 1 };
		const reply = await streamReply({ messages: [start] }, frames);
		const request = await captureRequest({
			messages: [start, reply, { role: "user", content: "continue", timestamp: 2 }],
		});

		const replayed = request.chatMessagePrompts[1];
		expect(replayed?.thinking).toBe(thinking);
		expect(replayed?.signature).toBe("SIG-ASIG-B");
		expect(replayed?.signatureType).toBe("gemini");
		expect(replayed?.signatureModelUid).toBe(request.chatModelUid);
	});
});
