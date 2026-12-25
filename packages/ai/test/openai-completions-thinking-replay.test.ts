/**
 * Wire output for prior-turn thinking replayed through the `openai-completions` encoder.
 *
 * Outside tool-call chains only Z.AI-format targets carry unsigned foreign thinking
 * natively. Neither a required tool-call slot nor local cache-prefix replay changes
 * the visible-text fallback on a plain assistant turn.
 *
 * Local chat-template hosts: `replayReasoningContent` (auto-enabled for local providers
 * and loopback/RFC1918 baseUrls) surfaces preserved thinking on every reasoning-engaged
 * turn so the chat template re-renders `<think>…</think>` and the KV-cache prefix stays valid.
 */
import { describe, expect, it } from "bun:test";
import { renderDemotedThinking } from "@oh-my-pi/pi-ai/dialect";
import { convertMessages } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai/types";
import type { ResolvedOpenAICompat } from "@oh-my-pi/pi-catalog/types";
import { assistantMessage, completionsModel, expectFields, gpt4oMini } from "./helpers/tai8";

const SIGNATURE = "Ev0CCkYIBhgCKkArbase64sigfromzai==";
const THOUGHT = "Read README and answer.";

/** Z.AI's Anthropic-format endpoint; its signature is opaque to any other API. */
const foreign = (provider = "zai", model = "glm-5.2") =>
	assistantMessage(
		[
			{ type: "thinking", thinking: THOUGHT, thinkingSignature: SIGNATURE },
			{ type: "text", text: "Done." },
		],
		{ api: "anthropic-messages", provider, model },
	);

/** Encodes `[user, assistant, user]` and returns the wire assistant message. */
function replay(target: Model<"openai-completions">, assistant: AssistantMessage, compat?: ResolvedOpenAICompat) {
	const user = { role: "user", content: "next", timestamp: 0 } as const;
	const wire = convertMessages(target, { messages: [user, assistant, user] }, compat ?? target.compat);
	const found = wire.find(message => message.role === "assistant") as Record<string, unknown> | undefined;
	if (!found) throw new Error("assistant message missing");
	expect(SIGNATURE in found).toBe(false);
	return found;
}

const zai = completionsModel({
	id: "glm-5.2",
	provider: "zhipu-coding-plan",
	baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
	reasoning: true,
	compat: { thinkingFormat: "zai", reasoningContentField: "reasoning_content", supportsDeveloperRole: false },
});
const deepseek = completionsModel({
	id: "deepseek-v4-flash",
	provider: "deepseek",
	baseUrl: "https://api.deepseek.com/v1",
	reasoning: true,
});
// OpenCode Go's Kimi keeps `requiresReasoningContentForToolCalls: false` in base compat
// (#1071); only `whenThinking` reactivates it (#1484).
const kimi = completionsModel({
	id: "kimi-k2.6",
	provider: "opencode-go",
	baseUrl: "https://opencode.ai/zen/go/v1",
	reasoning: true,
});
const demoted = (target: Model<"openai-completions">) => `${renderDemotedThinking(target.id, THOUGHT)}\nDone.`;

describe("cross-API thinking-block replay into chat-completions targets", () => {
	it("carries Z.AI Anthropic thinking as reasoning_content on the Z.AI OpenAI endpoint, signature stripped", () => {
		expectFields(replay(zai, foreign()), { reasoning_content: THOUGHT, content: "Done." });
	});

	it("keeps the OpenCode compat split between thinking on and off", () => {
		expect(kimi.compat.whenThinking?.requiresReasoningContentForToolCalls).toBe(true);
		expect(kimi.compat.requiresReasoningContentForToolCalls).toBe(false);
	});

	it.each<[string, Model<"openai-completions">, ResolvedOpenAICompat | undefined, unknown]>([
		// DeepSeek still needs the schema placeholder.
		["DeepSeek", deepseek, undefined, ""],
		["non-reasoning OpenAI", gpt4oMini, undefined, undefined],
		[
			"Kimi without a tool call",
			completionsModel({
				id: "kimi-k3.1-pro-abliterated",
				provider: "refuseless",
				baseUrl: "https://api.refuseless.com/v1",
				reasoning: true,
			}),
			undefined,
			undefined,
		],
		["OpenCode Kimi with thinking on", kimi, kimi.compat.whenThinking, undefined],
		["OpenCode Kimi with thinking off", kimi, kimi.compat, undefined],
	])("demotes foreign thinking to text on %s", (_name, target, compat, reasoningContent) => {
		expectFields(replay(target, foreign(), compat), {
			reasoning_content: reasoningContent,
			content: demoted(target),
		});
	});

	// Markup-healed streams record unsigned same-model thinking; it is private reasoning
	// no encoder branch consumes, so it must never leak into visible content.
	it("does not promote markup-healed same-model thinking into visible content", () => {
		const sameModel = assistantMessage(
			[
				{ type: "thinking", thinking: "hidden chain-of-thought" },
				{ type: "text", text: "Visible answer." },
			],
			{ provider: kimi.provider, model: kimi.id },
		);
		expectFields(replay(kimi, sameModel), {
			content: "Visible answer.",
			reasoning_content: undefined,
			reasoning: undefined,
			reasoning_text: undefined,
		});
	});
});

describe("reasoning_content replay on local chat-template hosts", () => {
	// Resolves to `thinkingFormat: "qwen"` with `replayReasoningContent: true`.
	const llama = (reasoning = true) =>
		completionsModel({ id: "qwen-3.6-27b", provider: "llama.cpp", baseUrl: "http://localhost:8080/v1", reasoning });
	const local = (content: AssistantMessage["content"]) =>
		assistantMessage(content, { provider: "llama.cpp", model: "qwen-3.6-27b" });
	const withThinking = (signature: string) =>
		local([
			{ type: "thinking", thinking: "trace", thinkingSignature: signature },
			{ type: "text", text: "answer" },
		]);

	it.each<[string, Model<"openai-completions">, AssistantMessage, Record<string, unknown>]>([
		// Recovery paths gated on tool calls must not skip pure-text turns.
		[
			"a plain-text turn",
			llama(),
			withThinking("reasoning_content"),
			{ reasoning_content: "trace", content: "answer" },
		],
		// Discovery builds local specs with `reasoning: false` regardless of behaviour.
		[
			"a discovered model without spec.reasoning",
			llama(false),
			withThinking("reasoning_content"),
			{ reasoning_content: "trace" },
		],
		// Some builds stream under `reasoning`; round-trip into the field the server emitted.
		[
			"a recognized signature field",
			llama(),
			withThinking("reasoning"),
			{ reasoning: "trace", reasoning_content: undefined },
		],
		// An opaque continuation signature is not a field name: use reasoningContentField.
		[
			"an opaque signature",
			llama(),
			withThinking("rs_0123456789abcdef"),
			{ reasoning_content: "trace", rs_0123456789abcdef: undefined },
		],
		[
			"a turn without thinking",
			llama(),
			local([{ type: "text", text: "plain" }]),
			{ content: "plain", reasoning_content: undefined, reasoning: undefined },
		],
	])("replays %s", (_name, target, assistant, expected) => {
		expectFields(replay(target, assistant), expected);
	});

	// `replayReasoningContent` is a same-wire cache concern; foreign Anthropic reasoning still demotes.
	it("demotes cross-API thinking into a discovered local target", () => {
		const target = llama(false);
		expectFields(replay(target, foreign("anthropic", "claude-opus-4-8")), {
			reasoning_content: undefined,
			content: demoted(target),
		});
	});
});
