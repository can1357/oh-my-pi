import { describe, expect, it } from "bun:test";
import type { OpenAICompletionsOptions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context, Model, ModelSpec, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { capturePayload, completionsModel, expectFields, recordingFetch, userContext } from "./helpers/tai8";

const custom = (spec: Partial<ModelSpec<"openai-completions">>) =>
	completionsModel({
		id: "reasoner",
		provider: "custom",
		baseUrl: "https://proxy.example.com/v1",
		reasoning: true,
		...spec,
	});
const bundled = (id: string) => getBundledModel("fireworks", id) as Model<"openai-completions">;
const forcedToolCompat = {
	supportsToolChoice: true,
	supportsForcedToolChoice: true,
	disableReasoningOnForcedToolChoice: true,
};
const withTool = userContext("hello", {
	tools: [{ name: "read", description: "Read", parameters: { type: "object", properties: {} } }],
});
const forced: OpenAICompletionsOptions = { reasoning: "medium", toolChoice: { type: "tool", name: "read" } };
const disabled: OpenAICompletionsOptions = { disableReasoning: true };
const plain = userContext();

const minimalEfforts: Partial<ModelSpec<"openai-completions">> = {
	thinking: { mode: "effort", efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High] },
};
const azureAstra = completionsModel({
	id: "gpt-6-astra",
	provider: "azure",
	baseUrl: "https://resource.openai.azure.com/openai/v1",
	reasoning: true,
});
const zai = custom({ compat: { thinkingFormat: "zai", supportsReasoningParams: true, ...forcedToolCompat } });
const qwen = custom({ compat: { thinkingFormat: "qwen", supportsReasoningParams: true, ...forcedToolCompat } });

describe("OpenAI completions disableReasoning and thinking dialects", () => {
	it.each<[string, Model<"openai-completions">, Context, OpenAICompletionsOptions, Record<string, unknown>]>([
		[
			"generic effort-mode models send the lowest effort",
			custom(minimalEfforts),
			plain,
			disabled,
			{ reasoning_effort: "minimal", reasoning: undefined },
		],
		[
			"Fireworks maps its lowest effort to none",
			custom({
				...minimalEfforts,
				id: "glm-5.1",
				provider: "fireworks",
				baseUrl: "https://api.fireworks.ai/inference/v1",
			}),
			plain,
			disabled,
			{ reasoning_effort: "none", reasoning: undefined },
		],
		[
			"Azure Astra sends none with function tools",
			azureAstra,
			withTool,
			{ reasoning: "high" },
			{ reasoning_effort: "none" },
		],
		[
			"Azure Astra keeps the effort without tools",
			azureAstra,
			plain,
			{ reasoning: "high" },
			{ reasoning_effort: "high", tools: undefined },
		],
		["Azure Astra disables with none", azureAstra, plain, disabled, { reasoning_effort: "none" }],
		[
			"OpenRouter disables thinking",
			completionsModel({
				id: "r",
				provider: "openrouter",
				baseUrl: "https://openrouter.ai/api/v1",
				reasoning: true,
				compat: { thinkingFormat: "openrouter", supportsReasoningParams: true },
			}),
			plain,
			disabled,
			{ reasoning: { enabled: false } },
		],
		["Qwen enables thinking", qwen, plain, { reasoning: "medium" }, { enable_thinking: true }],
		["Qwen disables thinking on forced tool choice", qwen, withTool, forced, { enable_thinking: false }],
		[
			"Qwen chat-template wraps the flag",
			custom({ compat: { thinkingFormat: "qwen-chat-template", supportsReasoningParams: true } }),
			plain,
			{ reasoning: "medium" },
			{ chat_template_kwargs: { enable_thinking: true } },
		],
		// Fireworks' strict schema rejected a top-level `enable_thinking: false` that the
		// `qwen/*` id pattern used to force on effort-less turns.
		[
			"bundled Fireworks Qwen without reasoning",
			bundled("qwen3.7-plus"),
			plain,
			{},
			{ enable_thinking: undefined, chat_template_kwargs: undefined },
		],
		[
			"Cerebras Qwen disables through reasoning_effort",
			completionsModel({
				id: "qwen-3.8-27b",
				provider: "cerebras",
				baseUrl: "https://api.cerebras.ai/v1",
				reasoning: true,
			}),
			plain,
			disabled,
			{ reasoning_effort: "none", enable_thinking: undefined, chat_template_kwargs: undefined },
		],
		["Z.AI enables thinking", zai, plain, { reasoning: "medium" }, { thinking: { type: "enabled" } }],
		["Z.AI disables thinking on forced tool choice", zai, withTool, forced, { thinking: { type: "disabled" } }],
	])("%s", async (_name, model, context, options, expected) => {
		expectFields(await capturePayload(model, context, options), expected);
	});
});

// Fireworks rejects `minimal` for MiniMax M2 / GPT-OSS, so the catalog declares only
// low/medium/high for them; disabling reasoning must clamp to `low`, not minimal→none.
describe("Fireworks MiniMax M2 / GPT-OSS reasoning_effort tiers", () => {
	const minimax = bundled("minimax-m2.7");
	const rebuilt = (spec: Partial<ModelSpec<"openai-completions">> = {}) =>
		completionsModel({
			id: minimax.id,
			provider: "fireworks",
			baseUrl: minimax.baseUrl,
			reasoning: true,
			contextWindow: minimax.contextWindow,
			maxTokens: minimax.maxTokens,
			...spec,
		});

	it.each([
		["minimax-m2.7", minimax],
		["gpt-oss-120b", bundled("gpt-oss-120b")],
		// Thinking metadata resolves through the catalog engine for a rebuilt row too.
		["rebuilt minimax-m2.7", rebuilt()],
	])("declares only low/medium/high for %s and disables reasoning with low", async (_name, model) => {
		expect(getSupportedEfforts(model)).toEqual([Effort.Low, Effort.Medium, Effort.High]);
		expect((await capturePayload(model, userContext(), disabled)).reasoning_effort).toBe("low");
	});

	it("preserves a custom compat.whenThinking reasoningEffortMap override at request time", async () => {
		const model = rebuilt({
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] },
			compat: { whenThinking: { reasoningEffortMap: { high: "max" } } },
		});
		expect((await capturePayload(model, userContext(), { reasoning: Effort.High })).reasoning_effort).toBe("max");
	});

	it.each([Effort.Low, Effort.Medium, Effort.High])("passes %s through on minimax-m2.7", async effort => {
		expect((await capturePayload(minimax, userContext(), { reasoning: effort })).reasoning_effort).toBe(effort);
	});

	it("keeps the Fireworks-wide minimal→none mapping for glm-5.1", async () => {
		expect((await capturePayload(bundled("glm-5.1"), userContext(), disabled)).reasoning_effort).toBe("none");
	});
});

// llama-server only reads `chat_template_kwargs` to switch Qwen4 thinking off (#23180).
describe("llama.cpp Qwen4 thinking switch", () => {
	// `streamSimple`, not `capturePayload`: the mandatory-effort clamp that turned
	// `off` into `low` runs above the provider.
	const send = async (options: SimpleStreamOptions, compat?: ModelSpec<"openai-completions">["compat"]) => {
		const fetch = recordingFetch([
			{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
			"[DONE]",
		]);
		const model = completionsModel({
			id: "qwen4-35b-a3b",
			provider: "llama.cpp",
			baseUrl: "http://llama.invalid/v1",
			reasoning: true,
			compat,
		});
		await streamSimple(model, userContext(), { apiKey: "test-key", fetch, ...options }).result();
		return fetch.bodies[0];
	};

	it("disables through the chat template when thinking is off", async () => {
		const body = await send({ disableReasoning: true });
		expect(body.chat_template_kwargs).toEqual({ preserve_thinking: true, enable_thinking: false });
		expect(body.reasoning_effort).toBeUndefined();
	});

	it("switches the template on with the effort when thinking is on", async () => {
		expectFields(await send({ reasoning: Effort.High }), {
			enable_thinking: undefined,
			reasoning_effort: undefined,
			chat_template_kwargs: { preserve_thinking: true, enable_thinking: true, reasoning_effort: "high" },
		});
	});

	it("keeps a nested whenThinking pin on the top-level switch when thinking is on", async () => {
		expectFields(
			await send(
				{ reasoning: Effort.High },
				{ whenThinking: { reasoningDisableMode: "qwen-enable-thinking-false" } },
			),
			{ enable_thinking: true, chat_template_kwargs: { preserve_thinking: true, reasoning_effort: "high" } },
		);
	});

	it("keeps an explicit chat-template format deciding the switch when thinking is on", async () => {
		const body = await send({ reasoning: Effort.High }, { thinkingFormat: "chat-template" });
		expect(body.chat_template_kwargs).toEqual({
			preserve_thinking: true,
			thinking: true,
			enable_thinking: true,
			reasoning_effort: "high",
		});
		expect(body.enable_thinking).toBeUndefined();
	});

	it("leaves a user-pinned template switch on the template when thinking is on", async () => {
		const body = await send({ reasoning: Effort.High }, { reasoningDisableMode: "qwen-template-false" });
		expect(body.chat_template_kwargs).toEqual({
			preserve_thinking: true,
			enable_thinking: true,
			reasoning_effort: "high",
		});
		expect(body.enable_thinking).toBeUndefined();
	});
});
