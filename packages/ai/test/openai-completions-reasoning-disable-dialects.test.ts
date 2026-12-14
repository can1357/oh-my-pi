import { describe, expect, it } from "bun:test";
import { type OpenAICompletionsOptions, streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { Model, OpenAICompat } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { capturePayload, completionsModel, expectFields, fromGpt4oMini, userContext } from "./helpers/tai8";

// Each reasoning dialect carries "thinking is on" on a different wire field. The
// `disableReasoningOn(Forced)ToolChoice` policies must turn thinking OFF on the
// matching field, not just delete `reasoning_effort`, or the request re-trips the
// very 400 the policy exists to dodge.

const context = userContext("Summarize", {
	tools: [{ name: "read", description: "Read", parameters: { type: "object", properties: {} } }],
});
const forced: OpenAICompletionsOptions = { reasoning: "high", toolChoice: { type: "tool", name: "read" } };

function dialect(
	thinkingFormat: NonNullable<OpenAICompat["thinkingFormat"]>,
	overrides: Partial<OpenAICompat> = {},
): Model<"openai-completions"> {
	return completionsModel({
		id: "test-reasoning-model",
		provider: "custom-openai-compatible",
		baseUrl: "https://example.test/v1",
		reasoning: true,
		compat: {
			thinkingFormat,
			supportsReasoningParams: true,
			supportsReasoningEffort: true,
			supportsToolChoice: true,
			supportsForcedToolChoice: true,
			disableReasoningOnForcedToolChoice: true,
			...overrides,
		},
	});
}

describe("Chat Completions reasoning-disable conflict policy (per dialect)", () => {
	it.each<[string, Model<"openai-completions">, OpenAICompletionsOptions, Record<string, unknown>]>([
		[
			"Go LongCat disables without a nonexistent effort",
			getBundledModel<"openai-completions">("opencode-go", "longcat-2.5-preview-free"),
			{ disableReasoning: true },
			{ reasoning: { enabled: false }, reasoning_effort: undefined },
		],
		["Z.AI", dialect("zai"), forced, { thinking: { type: "disabled" }, reasoning_effort: undefined }],
		["Qwen", dialect("qwen"), forced, { enable_thinking: false, reasoning_effort: undefined }],
		[
			"Qwen chat-template",
			dialect("qwen-chat-template"),
			forced,
			{ chat_template_kwargs: { enable_thinking: false }, reasoning_effort: undefined },
		],
		// OpenRouter re-enables thinking when `reasoning` is absent: disable, never delete.
		["OpenRouter", dialect("openrouter"), forced, { reasoning: { enabled: false }, reasoning_effort: undefined }],
		["OpenAI-style effort", dialect("openai"), forced, { reasoning_effort: undefined, reasoning: undefined }],
		[
			"non-reasoning model",
			{ ...dialect("openai"), reasoning: false, thinking: undefined },
			{ disableReasoning: true, toolChoice: { type: "tool", name: "read" } },
			{ reasoning_effort: undefined, reasoning: undefined },
		],
		// The non-forced branch shares the dialect helper. A semantic "none" exercises it;
		// a bare "auto" is dropped as redundant so reasoning survives (#1207).
		[
			"OpenRouter on the non-forced disableReasoningOnToolChoice path",
			dialect("openrouter", { disableReasoningOnForcedToolChoice: false, disableReasoningOnToolChoice: true }),
			{ reasoning: "high", toolChoice: "none" },
			{ tool_choice: "none", reasoning: { enabled: false } },
		],
	])("%s turns thinking off on its own field", async (_name, model, options, expected) => {
		expectFields(await capturePayload(model, context, options), expected);
	});

	it("returns a terminal error when reasoning policy resolution fails", async () => {
		const model: Model<"openai-completions"> = { ...dialect("openai"), thinking: { mode: "effort", efforts: [] } };
		const result = await streamOpenAICompletions(model, context, {
			apiKey: "test-key",
			disableReasoning: true,
			toolChoice: { type: "tool", name: "read" },
		}).result();

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("has no supported reasoning efforts");
	});
});

// Kimi rejects `tool_choice 'specified' is incompatible with thinking enabled`, and
// Anthropic rejects reasoning beside a forced tool choice; the forced turn drops
// reasoning instead of dropping `tool_choice`.
describe("forced tool_choice reasoning suppression by model family", () => {
	const named = { type: "function", function: { name: "read" } };
	const kimiGo = fromGpt4oMini({
		provider: "opencode-go",
		baseUrl: "https://opencode.ai/zen/v1",
		id: "kimi-k2.6",
		reasoning: true,
	});

	it.each<[string, Model<"openai-completions">, OpenAICompletionsOptions, Record<string, unknown>]>([
		[
			"direct Kimi, forced",
			kimiGo,
			{ reasoning: "high", toolChoice: "any" },
			{ tool_choice: "required", reasoning_effort: undefined },
		],
		[
			"direct Kimi, auto keeps reasoning",
			kimiGo,
			{ reasoning: "high", toolChoice: "auto" },
			{ tool_choice: "auto", reasoning_effort: "high" },
		],
		[
			"Kimi via OpenRouter",
			fromGpt4oMini({
				provider: "openrouter",
				baseUrl: "https://openrouter.ai/api/v1",
				id: "moonshotai/kimi-k2",
				reasoning: true,
			}),
			forced,
			{ tool_choice: named, reasoning: undefined, reasoning_effort: undefined },
		],
		[
			"Moonshot Kimi K2.6 sends explicit thinking disabled",
			fromGpt4oMini({
				provider: "moonshot",
				baseUrl: "https://api.moonshot.ai/v1",
				id: "kimi-k2.6",
				reasoning: false,
			}),
			{ toolChoice: { type: "tool", name: "read" } },
			{ tool_choice: named, thinking: { type: "disabled" }, reasoning: undefined, reasoning_effort: undefined },
		],
		// The Anthropic constraint follows Claude through chat-completions proxies.
		[
			"Claude via LiteLLM",
			fromGpt4oMini({
				provider: "litellm",
				baseUrl: "http://localhost:4000/v1",
				id: "claude-sonnet-4-6",
				reasoning: true,
			}),
			{ reasoning: "high", toolChoice: "any" },
			{ tool_choice: "required", reasoning_effort: undefined },
		],
		// OpenAI itself accepts forced tool_choice with reasoning.
		[
			"non-Kimi OpenAI keeps reasoning",
			fromGpt4oMini({ id: "gpt-5-mini", reasoning: true }),
			{ reasoning: "high", toolChoice: "any" },
			{ tool_choice: "required", reasoning_effort: "high" },
		],
	])("%s", async (_name, model, options, expected) => {
		expectFields(await capturePayload(model, context, options), expected);
	});
});
