import { expect, it } from "bun:test";
import { renderDemotedThinking } from "@oh-my-pi/pi-ai/dialect";
import { streamGoogle } from "@oh-my-pi/pi-ai/providers/google";
import type { Context } from "@oh-my-pi/pi-ai/types";
import { sseResponse } from "./helpers/tai12";
import { testModel, userMessage } from "./helpers/uai7";
import { assistantTurn, capturePayload } from "./helpers/uai8";

const model = testModel({
	id: "gemini-3-pro-preview",
	api: "google-generative-ai",
	provider: "google",
	reasoning: true,
});
const sig = "QUJDRA==";
const apiKey = "test-key";
const answer = { type: "text", text: "answer", textSignature: sig } as const;
type Payload = { config: { systemInstruction?: unknown }; contents: unknown[] };
function capture(context: Context): Promise<Payload> {
	return capturePayload(streamGoogle, model, context, { apiKey });
}

it("sends every system prompt block as systemInstruction text parts", async () => {
	const payload = await capture({ systemPrompt: ["primary", "secondary"], messages: [userMessage("hello")] });
	expect(payload.config.systemInstruction).toEqual({ parts: [{ text: "primary" }, { text: "secondary" }] });
	expect(payload.contents).toEqual([{ role: "user", parts: [{ text: "hello" }] }]);
});

it.each([
	[
		model.id,
		sig,
		{ thought: true, text: "thought", thoughtSignature: sig },
		{ text: "answer", thoughtSignature: sig },
	],
	[model.id, undefined, { thought: true, text: "thought" }, { text: "answer", thoughtSignature: sig }],
	["gemini-2.5-pro", sig, { text: renderDemotedThinking(model.id, "thought") }, { text: "answer" }],
] as const)(
	"replays history from %s with signature %s without adding user turns",
	async (source, signature, thought, text) => {
		const message = assistantTurn({
			api: model.api,
			provider: model.provider,
			model: source,
			content: [{ type: "thinking", thinking: "thought", thinkingSignature: signature }, answer],
		});
		const payload = await capture({ systemPrompt: ["stable", "cacheable"], messages: [message] });
		expect(payload.contents).toEqual([{ role: "model", parts: [thought, text] }]);
	},
);

it("round-trips a signature-only thought between visible text parts", async () => {
	const parts = [{ text: "answer" }, { thought: true, text: "", thoughtSignature: sig }, { text: " more" }];
	const reply = await streamGoogle(
		model,
		{ messages: [userMessage("hi")] },
		{
			apiKey,
			fetch: async () =>
				sseResponse([{ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] }]),
		},
	).result();
	expect(reply.content).toMatchObject([
		{ type: "text", text: "answer" },
		{ type: "thinking", thinking: "", thinkingSignature: sig },
		{ type: "text", text: " more" },
	]);
	expect((await capture({ messages: [reply] })).contents).toEqual([{ role: "model", parts }]);
});
