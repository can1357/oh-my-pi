import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { configureCredentialRedaction, transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, testModel, toolResultMessage } from "./helpers/uai2";

const model = testModel("openai-responses", "openai", "gpt-test", {
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
});
const openaiTurn = (content: AssistantMessage["content"]) =>
	assistantMessage(content, { api: "openai-responses", provider: "openai", model: "gpt-test" });
const user = (content: string): Message => ({ role: "user", content, timestamp: 0 });

beforeAll(() => configureCredentialRedaction(true));
afterAll(() => configureCredentialRedaction(false));

describe("transformMessages credential redaction", () => {
	it("passes real tokens through untouched when redaction is off", () => {
		configureCredentialRedaction(false);
		try {
			const content = "Token: ghp_AbCd1234EfGh5678IjKl9012MnOp3456QrSt";
			expect(transformMessages([user(content)], model)[0]).toMatchObject({ content });
		} finally {
			configureCredentialRedaction(true);
		}
	});

	it("redacts tokens in user text, assistant text, tool-call arguments and tool results", () => {
		const transformed = transformMessages(
			[
				user("Token: gho_************************************"),
				openaiTurn([
					{ type: "text", text: "I found this key: sk-proj-************************************" },
					{
						type: "toolCall",
						id: "call_x",
						name: "bash",
						arguments: { command: "echo gho_************************************" },
					},
				]),
				toolResultMessage("call_x", "Token is ghp_************************************ inside output", {
					toolName: "bash",
				}),
			],
			model,
		);

		expect(transformed).toMatchObject([
			{ role: "user", content: "Token: [github_token_redacted]" },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "I found this key: [openai_token_redacted]" },
					{ type: "toolCall", arguments: { command: "echo [github_token_redacted]" } },
				],
			},
			{ role: "toolResult", content: [{ type: "text", text: "Token is [github_token_redacted] inside output" }] },
		]);
	});

	it("redacts changed text when a caller reuses the same content block", () => {
		const block = { type: "text" as const, text: "clean" };
		const messages: Message[] = [{ role: "user", content: [block], timestamp: 0 }];
		expect(transformMessages(messages, model)[0]).toMatchObject({ content: [{ text: "clean" }] });

		block.text = `Token: ghp_${"a1".repeat(18)}`;
		expect(transformMessages(messages, model)[0]).toMatchObject({
			content: [{ text: "Token: [github_token_redacted]" }],
		});
	});

	it("drops an Anthropic thinking signature when redacting its signed content", () => {
		const claude = testModel("anthropic-messages", "anthropic", "claude-test", {
			baseUrl: "https://api.anthropic.com",
		});
		const transformed = transformMessages(
			[
				assistantMessage(
					[
						{
							type: "thinking",
							thinking: "Use sk-ABCdef1234567890ABCdef1234567890ABCdef1234567890ABCdef123456.",
							thinkingSignature: "signed-thinking-bytes",
						},
					],
					{ model: "claude-test", stopReason: "stop" },
				),
			],
			claude,
		);
		expect(transformed[0]).toMatchObject({ role: "assistant", content: [] });
	});

	it("drops a tool thought signature after redacting its arguments", () => {
		const transformed = transformMessages(
			[
				openaiTurn([
					{
						type: "toolCall",
						id: "call_signed",
						name: "run",
						arguments: { token: "sk-ABCdef1234567890ABCdef1234567890ABCdef1234567890ABCdef123456" },
						thoughtSignature: "signed-tool-arguments",
					},
				]),
			],
			model,
		);
		const block = (transformed[0] as AssistantMessage).content[0];
		expect(block).toMatchObject({ type: "toolCall", arguments: { token: "[openai_token_redacted]" } });
		expect(block.type === "toolCall" && block.thoughtSignature).toBeFalsy();
	});

	it("preserves credential-shaped prose that is not a plausible live token", () => {
		const content = "The example key is sk-abcdefghijklmnopqrstuvwxyz.";
		expect(transformMessages([user(content)], model)[0]).toMatchObject({ content });
	});
});
