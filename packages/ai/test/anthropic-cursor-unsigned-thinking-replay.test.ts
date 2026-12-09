import { describe, expect, it } from "bun:test";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { AssistantMessage, Message, Model } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, testModel, toolResultMessage, type WireBlock } from "./helpers/uai2";

const CURSOR_THOUGHT_1 = "Inspecting workspace layout from Cursor before running read_file.";
const CURSOR_THOUGHT_2 = "Second Cursor thinking block with empty signature before stopping.";

function buildMidSessionSwitchHistory(sourceModelId = "claude-opus-5-5-1m"): Message[] {
	const priorClaudeTurn = assistantMessage(
		[
			{
				type: "thinking",
				thinking: "Initial signed reasoning from the custom Anthropic provider.",
				thinkingSignature: "sig_prior_claude",
			},
			{ type: "text", text: "Initial inspection complete." },
		],
		{
			api: "anthropic-messages",
			provider: "custom-claude",
			model: "claude-opus-5-5",
			stopReason: "stop",
			timestamp: 10,
		},
	);

	// Cursor turn (`api: "cursor-agent"`) carrying unsigned thinking blocks, tool calls,
	// and stopReason "stop" paired with placeholder tool results (abandoned tool-use shape).
	const cursorTurn: AssistantMessage = assistantMessage(
		[
			{ type: "thinking", thinking: CURSOR_THOUGHT_1 },
			{ type: "thinking", thinking: CURSOR_THOUGHT_2, thinkingSignature: "" },
			{ type: "redactedThinking", data: "cursor-opaque-redacted" },
			{ type: "text", text: "Checked the files." },
			{ type: "toolCall", id: "call_cursor_1", name: "read", arguments: { path: "README.md" } },
		],
		{
			api: "cursor-agent",
			provider: "cursor",
			model: sourceModelId,
			stopReason: "stop",
			timestamp: 20,
		},
	);

	return [
		{ role: "user", content: "Start the audit.", timestamp: 1 },
		priorClaudeTurn,
		{ role: "user", content: "Check README from Cursor.", timestamp: 15 },
		cursorTurn,
		toolResultMessage("call_cursor_1", "[placeholder result]"),
		{ role: "user", content: "ping", timestamp: 30 },
	];
}

function assistantMessagesOnWire(messages: Message[], target: Model<"anthropic-messages">): WireBlock[][] {
	return convertAnthropicMessages(messages, target, false)
		.filter(param => param.role === "assistant")
		.map(param => param.content as WireBlock[]);
}

describe("Cursor → Claude unsigned thinking replay (#21933)", () => {
	it.each([
		[
			"custom anthropic-messages Claude provider (default compat)",
			"claude-opus-5-5-1m",
			testModel("anthropic-messages", "custom-claude", "claude-opus-5-5", {
				baseUrl: "https://claude-gateway.example.com/v1",
				compat: { supportsThinkingBindingControls: true },
			}),
			true,
		],
		[
			"official Anthropic Claude target",
			"claude-opus-5-5-1m",
			testModel("anthropic-messages", "anthropic", "claude-opus-5-5", {
				baseUrl: "https://api.anthropic.com",
			}),
			false,
		],
		[
			"unclassified Cursor selector (`cursor/default`) on Claude target",
			"default",
			testModel("anthropic-messages", "custom-claude", "claude-opus-5-5", {
				baseUrl: "https://claude-gateway.example.com/v1",
			}),
			true,
		],
	] as const)(
		"drops unsigned %s thinking without emitting thinking or text",
		(_, sourceModelId, target, samePriorProvider) => {
			const history = buildMidSessionSwitchHistory(sourceModelId);
			const [priorWire, cursorWire] = assistantMessagesOnWire(history, target);

			expect(priorWire).toBeDefined();
			if (samePriorProvider) {
				expect(priorWire!.filter(b => b.type === "thinking")).toEqual([
					{
						type: "thinking",
						thinking: "Initial signed reasoning from the custom Anthropic provider.",
						signature: "sig_prior_claude",
					},
				]);
			}

			expect(cursorWire).toBeDefined();
			expect(cursorWire!.filter(b => b.type === "thinking")).toEqual([]);
			expect(cursorWire!.filter(b => b.type === "redacted_thinking")).toEqual([]);
			const serializedCursorTurn = JSON.stringify(cursorWire);
			expect(serializedCursorTurn).not.toContain(CURSOR_THOUGHT_1);
			expect(serializedCursorTurn).not.toContain(CURSOR_THOUGHT_2);
			expect(cursorWire!).toEqual([
				{ type: "text", text: "Checked the files." },
				{ type: "tool_use", id: "call_cursor_1", name: "read", input: { path: "README.md" } },
			]);
		},
	);

	it("does not emit unsigned thinking blocks when compat.signingEndpoint=true is configured on a custom proxy", () => {
		const signingProxy = testModel("anthropic-messages", "custom-signing-proxy", "reasoning-model-v2", {
			baseUrl: "https://signing-proxy.example.com/v1",
			compat: { signingEndpoint: true },
		});
		const messages: Message[] = [
			{ role: "user", content: "Plan", timestamp: 1 },
			assistantMessage(
				[
					{ type: "thinking", thinking: "Non-Claude foreign reasoning." },
					{ type: "text", text: "Ready." },
				],
				{
					api: "openai-responses",
					provider: "openai",
					model: "o1-preview",
					stopReason: "stop",
					timestamp: 2,
				},
			),
			{ role: "user", content: "Continue", timestamp: 3 },
		];

		const [wire] = assistantMessagesOnWire(messages, signingProxy);
		expect(wire).toBeDefined();
		expect(wire!.filter(b => b.type === "thinking")).toEqual([]);
		expect(JSON.stringify(wire)).toContain("Non-Claude foreign reasoning.");
	});

	it("preserves unclassified direct-API structured reasoning in tool_result on official Claude targets", () => {
		const claudeTarget = testModel("anthropic-messages", "anthropic", "claude-opus-5-5", {
			baseUrl: "https://api.anthropic.com",
		});
		const note = "- `src/finetune.py:12`: `batch_size = 32`";
		const messages: Message[] = [
			{ role: "user", content: "Summarize", timestamp: 1 },
			assistantMessage(
				[
					{ type: "thinking", thinking: note },
					{ type: "text", text: "Checking config." },
					{ type: "toolCall", id: "call_local_1", name: "read", arguments: { path: "finetune.py" } },
				],
				{
					api: "openai-completions",
					provider: "local-vllm",
					model: "my-custom-finetune-7b",
					stopReason: "toolUse",
					timestamp: 2,
				},
			),
			toolResultMessage("call_local_1", "batch_size = 32"),
			{ role: "user", content: "Next", timestamp: 3 },
		];

		const wireMessages = convertAnthropicMessages(messages, claudeTarget, false, { relocateDemotedReasoning: true });
		const [assistantWire] = wireMessages
			.filter(param => param.role === "assistant")
			.map(param => param.content as WireBlock[]);
		expect(assistantWire).toBeDefined();
		expect(assistantWire!.filter(b => b.type === "thinking")).toEqual([]);
		expect(assistantWire!.filter(b => b.type === "text")).toEqual([{ type: "text", text: "Checking config." }]);
		const toolResultUser = wireMessages.find(
			param =>
				param.role === "user" &&
				Array.isArray(param.content) &&
				(param.content as Array<{ type?: string }>).some(b => b.type === "tool_result"),
		);
		expect(JSON.stringify(toolResultUser)).toContain(note);
	});

	it("converts narration thinking blocks to plain text when filtering cross-wire Claude thinking", () => {
		const claudeTarget = testModel("anthropic-messages", "anthropic", "claude-opus-5-5", {
			baseUrl: "https://api.anthropic.com",
		});
		const messages: Message[] = [
			{ role: "user", content: "Inspect", timestamp: 1 },
			assistantMessage(
				[
					{
						type: "thinking",
						thinking: "Internal Bedrock Claude reasoning.",
						thinkingSignature: "sig_bedrock_cot",
					},
					{
						type: "thinking",
						thinking: "I'll inspect the configuration next.",
						thinkingSignature: "sig_bedrock_narration",
						narration: true,
					},
					{ type: "text", text: "Configuration looks valid." },
				],
				{
					api: "bedrock-converse-stream",
					provider: "amazon-bedrock",
					model: "us.anthropic.claude-opus-4-6-v1",
					stopReason: "stop",
					timestamp: 2,
				},
			),
			{ role: "user", content: "Continue", timestamp: 3 },
		];

		const [wire] = assistantMessagesOnWire(messages, claudeTarget);
		expect(wire).toBeDefined();
		expect(wire!.filter(b => b.type === "thinking")).toEqual([]);
		expect(JSON.stringify(wire)).not.toContain("Internal Bedrock Claude reasoning.");
		expect(wire!).toEqual([
			{ type: "text", text: "I'll inspect the configuration next." },
			{ type: "text", text: "Configuration looks valid." },
		]);
	});
});
