import { toolResult, sseResponse, deltaChunk, runStream } from "./helpers/tai8";
import { testModel } from "./helpers/uai2";
import { describe, expect, it } from "bun:test";
import type { Context, Model, ModelSpec, Tool } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { OpenAICompletionsOptions } from "@oh-my-pi/pi-ai/providers/openai-completions";

// Keep Cline free-tier and retired Qwen shapes independent of catalog membership.
function clineModel(id: string, spec: Partial<ModelSpec<"openai-completions">>) {
	return testModel("openai-completions", "cline-pass", id, {
		baseUrl: "https://api.cline.bot/api/v1",
		contextWindow: 1_000_000,
		maxTokens: 131_072,
		...spec,
	});
}

const efforts = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max];
const freeTierDeepseek = clineModel("deepseek/deepseek-v4-flash", {
	maxTokens: 393_216,
	thinking: {
		mode: "effort",
		efforts,
		effortMap: { minimal: "none", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" },
	},
	compat: { wireModelIdMode: "raw" },
});
const qwenMax = clineModel("qwen3.7-max", { thinking: { mode: "effort", efforts: [Effort.High, Effort.XHigh] } });
const qwenPlus = clineModel("qwen3.7-plus", {
	thinking: {
		mode: "budget",
		defaultLevel: Effort.High,
		efforts,
		effortBudgets: { minimal: 13_107, low: 26_214, medium: 65_536, high: 104_857, xhigh: 124_518, max: 131_072 },
	},
});

const markerTool: Tool = {
	name: "get_marker",
	description: "Return a marker",
	parameters: {
		type: "object",
		properties: { value: { type: "number" } },
		required: ["value"],
	} as Tool["parameters"],
};

const context: Context = {
	systemPrompt: ["Use the provided tool."],
	messages: [{ role: "user", content: "Get marker 42", timestamp: 0 }],
	tools: [markerTool],
};

const toolChoice = { type: "tool", name: markerTool.name } as const;
const reasoningText = "Inspect the marker.";
const callId = "call_marker";
const toolResponse = () =>
	sseResponse([
		deltaChunk({
			reasoning: reasoningText,
			tool_calls: [
				{
					index: 0,
					id: callId,
					type: "function",
					function: { name: markerTool.name, arguments: '{"value":42}' },
				},
			],
		}),
		deltaChunk({}, "tool_calls"),
	]);

async function capturePayload({
	modelId = "kimi-k3",
	model,
	context: ctx = context,
	rawUsage,
	...options
}: {
	modelId?: string;
	model?: Model<"openai-completions">;
	context?: Context;
	rawUsage?: Record<string, unknown>;
} & OpenAICompletionsOptions) {
	const target = model ?? getBundledModel<"openai-completions">("cline-pass", modelId);
	const response = sseResponse([deltaChunk({ content: "ok" }), { ...deltaChunk({}, "stop"), usage: rawUsage }]);
	const { result, fetch } = await runStream(target, ctx, [response], { maxTokens: 64, ...options });
	const [payload] = fetch.bodies;
	if (!payload) throw new Error("Expected ClinePass request payload");
	return { payload, headers: Object.fromEntries(fetch.headers[0] ?? []), usage: result.usage };
}

describe("ClinePass OpenAI transport", () => {
	it("sends Cline's wire model ID, token field, max effort, and forced tool choice", async () => {
		const { payload } = await capturePayload({
			reasoning: Effort.Max,
			toolChoice,
		});

		expect(payload.model).toBe("cline-pass/kimi-k3");
		expect(payload.max_completion_tokens).toBe(64);
		expect(payload.max_tokens).toBeUndefined();
		expect(payload.reasoning_effort).toBe("max");
		expect(payload.thinking).toBeUndefined();
		expect(payload.tool_choice).toEqual({ type: "function", function: { name: "get_marker" } });
	});

	it("disables ClinePass reasoning with the gateway's nested switch", async () => {
		const { payload } = await capturePayload({ disableReasoning: true });

		expect(payload.reasoning).toEqual({ enabled: false });
		expect(payload.reasoning_effort).toBeUndefined();
		expect(payload.model).toBe("cline-pass/kimi-k3");
	});

	it("sends unprefixed free-tier IDs with Cline's client-identity headers", async () => {
		const { payload, headers } = await capturePayload({
			model: freeTierDeepseek,
			sessionId: "session-123",
			reasoning: Effort.Low,
		});
		expect(payload).toMatchObject({
			model: "deepseek/deepseek-v4-flash",
			reasoning_effort: "low",
			max_completion_tokens: 64,
		});
		expect(headers).toMatchObject({
			"http-referer": "https://cline.bot",
			"x-title": "Cline",
			"x-is-multiroot": "false",
			"x-client-type": "cline-sdk",
			"x-client-version": "3.0.58",
			"x-platform": process.platform,
			"x-platform-version": "3.0.54",
			"x-core-version": "0.0.79",
			"x-task-id": "session-123",
			"user-agent": "Cline/3.0.58",
		});
		expect(headers.authorization).toBe("Bearer test-key");
	});

	it("downgrades a forced ClinePass Qwen tool choice to auto while preserving reasoning", async () => {
		const { payload } = await capturePayload({
			model: qwenMax,
			reasoning: Effort.High,
			toolChoice,
		});

		expect(payload.model).toBe("cline-pass/qwen3.7-max");
		expect(payload.reasoning_effort).toBe("high");
		expect(payload.tool_choice).toBe("auto");
	});

	it("maps Qwen budget reasoning to Cline's nested max_tokens field", async () => {
		const { payload } = await capturePayload({
			model: qwenPlus,
			reasoning: Effort.High,
		});

		expect(payload.reasoning).toEqual({ max_tokens: 104_857 });
		expect(payload.reasoning_effort).toBeUndefined();
	});

	it("marks Cline Qwen prompt content for gateway caching", async () => {
		const { payload } = await capturePayload({
			modelId: "qwen3.8-max",
			reasoning: Effort.High,
		});
		const user = payload.messages.find(message => message.role === "user");

		expect(user?.content).toEqual([{ type: "text", text: "Get marker 42", cache_control: { type: "ephemeral" } }]);
	});

	it("uses Cline's billed gateway cost instead of catalog pricing", async () => {
		const { usage } = await capturePayload({
			rawUsage: {
				prompt_tokens: 1_000,
				completion_tokens: 100,
				cost: 0.001,
				market_cost: 0.02,
			},
		});

		expect(usage.cost.total).toBe(0.001);
		expect(usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite).toBeCloseTo(0.001);
	});

	it.each([
		[freeTierDeepseek, Effort.Low, reasoningText],
		[qwenMax, Effort.High, undefined],
	] as const)("replays a tool continuation with %j", async (model, reasoning, expected) => {
		const { result: assistant } = await runStream(model, context, [toolResponse], { maxTokens: 64, reasoning });
		expect(assistant.content).toContainEqual({
			type: "thinking",
			thinking: reasoningText,
			thinkingSignature: "reasoning",
			summary: false,
			duration: expect.any(Number),
		});
		const { payload } = await capturePayload({
			model,
			context: {
				...context,
				messages: [
					...context.messages,
					assistant,
					toolResult(callId, "42", { toolName: markerTool.name, timestamp: 1 }),
				],
			},
			reasoning,
		});
		const wireAssistant = payload.messages.find(message => message.role === "assistant");
		expect(wireAssistant?.tool_calls).toBeArray();
		expect(wireAssistant?.reasoning).toBe(expected);
		expect(wireAssistant?.reasoning_content).toBeUndefined();
	});
});
