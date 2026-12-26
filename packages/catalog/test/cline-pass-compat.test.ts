import { describe, expect, it } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { Context } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { toClinePassPublicModelId, toClinePassWireModelId } from "@oh-my-pi/pi-catalog/cline-pass-model-id";
import { isBareIdReferenceProvider } from "@oh-my-pi/pi-catalog/compat/behavior";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModelReferenceIndex, resolveModelReference } from "@oh-my-pi/pi-catalog/identity";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { MODELS_DEV_PROVIDER_DESCRIPTORS, mapModelsDevToModels } from "@oh-my-pi/pi-catalog/provider-models";
import { createReferenceResolver } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { clinePassModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { isRecord } from "@oh-my-pi/pi-utils";

const baseKimi = "cline-pass/kimi-k3";
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const full = [Effort.Low, Effort.High, Effort.Max];

function sourceRow(id: string) {
	return {
		id,
		name: id,
		tool_call: true,
		reasoning: true,
		modalities: { input: ["text", "image"] },
		limit: { context: 1_048_576, output: 131_072 },
		cost: { input: 9, output: 12 },
		reasoning_options: [{ type: "effort", values: ["none", "low", "medium", "high", "xhigh", "max"] }],
	};
}
const sourceModels = mapModelsDevToModels(
	{
		"cline-pass": {
			models: {
				[baseKimi]: sourceRow(baseKimi),
				"cline-pass/qwen3.7-max": sourceRow("cline-pass/qwen3.7-max"),
			},
		},
	},
	MODELS_DEV_PROVIDER_DESCRIPTORS,
).filter(model => model.provider === "cline-pass");

function roster(clinePass: readonly string[] = [baseKimi], free: unknown[] = [], data: object[] = []) {
	const requests: string[] = [];
	const options = clinePassModelManagerOptions({
		fetch: async input => {
			const url = String(input);
			requests.push(url);
			return Response.json(
				url.includes("openrouter") ? { data } : { clinePass: clinePass.map(id => ({ id })), free },
			);
		},
	});
	return { options, requests };
}

function ref(id: string, name: string, context_length: number, max_completion_tokens: number) {
	return {
		id,
		name,
		context_length,
		top_provider: { max_completion_tokens },
		pricing: { prompt: "0.000001", completion: "0.000004" },
		supported_parameters: ["tools", "reasoning"],
		architecture: { modality: "text+image->text" },
	};
}

function sourceModel(id: string): ModelSpec<"openai-completions"> {
	const model = sourceModels.find(candidate => candidate.id === id);
	if (model?.api !== "openai-completions") {
		throw new Error(`Missing ClinePass source fixture model: ${id}`);
	}
	return model as ModelSpec<"openai-completions">;
}
describe("ClinePass catalog", () => {
	it("normalizes source rows and prefers subscription prices and thinking controls", () => {
		expect(sourceModel("kimi-k3")).toMatchObject({
			id: "kimi-k3",
			api: "openai-completions",
			baseUrl: "https://api.cline.bot/api/v1",
			cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
			maxTokens: 1_048_576,
			thinking: { mode: "effort", efforts: full, defaultLevel: Effort.High, requiresEffort: false },
		});
	});

	it("uses the Cline wire namespace without exposing it in model selection", () => {
		expect(toClinePassPublicModelId("cline-pass/kimi-k3")).toBe("kimi-k3");
		expect(toClinePassPublicModelId("kimi-k3")).toBe("kimi-k3");
		expect(toClinePassWireModelId("kimi-k3")).toBe("cline-pass/kimi-k3");
		expect(toClinePassWireModelId("cline-pass/kimi-k3")).toBe("cline-pass/kimi-k3");
	});

	it("excludes ClinePass metadata from generic bare-id references", () => {
		const reference = createReferenceResolver<"openai-completions">(new Map())("kimi-k3");

		expect(isBareIdReferenceProvider("cline-pass")).toBe(false);
		expect(reference?.provider).not.toBe("cline-pass");
	});

	it("applies the verified Cline gateway request and reasoning compatibility", () => {
		const model = sourceModel("kimi-k3");
		const compat = resolveModelPolicy(model).compat;

		expect(compat.wireModelIdMode).toBe("cline-pass");
		expect(compat.maxTokensField).toBe("max_completion_tokens");
		expect(compat.thinkingFormat).toBe("openai");
		expect(compat.reasoningDisableMode).toBe("cline-enabled-false");
		expect(compat.reasoningEffortMap).toEqual({
			minimal: "low",
			medium: "high",
			xhigh: "max",
			max: "max",
		});
		expect(compat.reasoningContentField).toBe("reasoning");
		expect(compat.requiresReasoningContentForToolCalls).toBe(false);
		expect(compat.replayReasoningContent).toBe(true);
		expect(compat.supportsDeveloperRole).toBe(false);
		expect(compat.supportsStore).toBe(true);
		expect(compat.disableReasoningOnForcedToolChoice).toBe(false);
	});

	it("downgrades forced tools for ClinePass Qwen without requiring reasoning replay", () => {
		const compat = resolveModelPolicy(sourceModel("qwen3.7-max")).compat;

		expect(compat.supportsForcedToolChoice).toBe(false);
		expect(compat.reasoningContentField).toBe("reasoning");
		expect(compat.requiresReasoningContentForToolCalls).toBe(false);
	});

	it("discovers the authoritative roster and enriches paid and free rows from matching references", async () => {
		const { options, requests } = roster(
			[baseKimi, " cline-pass/future-model ", "cline-pass/future-model-x"],
			[{ id: "acme/future-free:free" }],
			[
				ref("acme/future-model-x", "Acme: Future Model X", 500_000, 64_000),
				ref("acme/future-free:free", "Acme: Future Free", 300_000, 32_000),
			],
		);
		const models = await options.fetchDynamicModels?.();
		expect(options.dynamicModelsAuthoritative).toBe(true);
		expect(requests).toEqual([
			"https://api.cline.bot/api/v1/ai/cline/recommended-models",
			"https://openrouter.ai/api/v1/models",
		]);
		expect(models?.map(model => model.id)).toEqual([
			"kimi-k3",
			"future-model",
			"future-model-x",
			"acme/future-free:free",
		]);
		// #5598: known subscription models attribute API-equivalent usage instead of appearing free.
		expect(models?.[0]?.cost.input).toBeGreaterThan(0);
		expect(models?.[0]?.cost.output).toBeGreaterThan(0);
		const future = models?.[1];
		if (!future) throw new Error("Missing unpriced future model");
		expect(future).toMatchObject({ cost: zero, contextWindow: 128_000, maxTokens: 8_192, reasoning: true });
		expect(getSupportedEfforts(buildModel(future))).toEqual([]);
		expect(models?.[2]).toMatchObject({
			name: "Future Model X",
			contextWindow: 500_000,
			maxTokens: 64_000,
			cost: { input: 1, output: 4, cacheRead: 0, cacheWrite: 0 },
			reasoning: true,
			input: ["text", "image"],
		});
		expect(models?.[3]).toMatchObject({
			name: "Future Free (free)",
			contextWindow: 300_000,
			maxTokens: 32_000,
			cost: zero,
		});
	});

	it("enriches a TEE route from the base model without borrowing its price", async () => {
		const { options } = roster(["cline-pass/claude-opus-4-5:tee"]);
		const [model] = (await options.fetchDynamicModels?.()) ?? [];
		// Closed weights never gain a bundled TEE row, so only the base model's matches: it lends limits, not its price.
		const base = resolveModelReference("claude-opus-4-5:tee", getBundledModelReferenceIndex());
		expect(base?.cost.input).toBeGreaterThan(0);
		expect(model).toMatchObject({ id: "claude-opus-4-5:tee", contextWindow: base?.contextWindow, cost: zero });
	});

	it.each([{ ids: [] }, { ids: ["cline-pass/", "   ", "other-provider/model"] }])(
		"rejects pass rosters that contain no valid IDs even if the free bucket is valid (%p)",
		async ({ ids }) => {
			const { options } = roster(ids, [{ id: "deepseek/deepseek-v4-flash" }]);
			await expect(options.fetchDynamicModels?.()).rejects.toThrow("contains no valid model IDs");
		},
	);

	it("cleans free rows, enriches known models, and keeps raw wire identities", async () => {
		const deepseek = "deepseek/deepseek-v4-flash";
		const laguna = "poolside/laguna-s-2.1:free";
		const future = "acme/future-model-x:free";
		const native = "cline-free/nemotron-3.5-lightning";
		const { options } = roster(
			[baseKimi],
			[
				{ id: "   " },
				{ id: baseKimi },
				{ id: "kimi-k3" },
				{ name: "no-id" },
				"not-an-object",
				...[deepseek, laguna, future, native].map(id => ({ id })),
			],
		);
		const models = await options.fetchDynamicModels?.();
		expect(models?.map(model => model.id)).toEqual(["kimi-k3", deepseek, laguna, future, native]);
		const enriched = models?.[1];
		if (!enriched) throw new Error("Missing reference-backed free model");
		expect(enriched).toMatchObject({ name: "DeepSeek V4 Flash (free)", cost: zero });
		expect(enriched.contextWindow).toBeGreaterThan(128_000);
		expect(enriched.maxTokens).toBeGreaterThan(8_192);
		expect(resolveModelPolicy(enriched).compat).toMatchObject({
			wireModelIdMode: "raw",
			reasoningContentField: "reasoning",
			requiresReasoningContentForToolCalls: true,
		});
		expect(models?.[2]?.name).toMatch(/^[^:]+(?<!\(free\)) \(free\)$/);
		expect(models?.[3]).toMatchObject({ name: "future-model-x (free)", contextWindow: 128_000, maxTokens: 8_192 });
		const nativeModel = models?.[4];
		expect(nativeModel && resolveModelPolicy(nativeModel).compat.wireModelIdMode).toBe("raw");
	});

	it.each([
		["cline-free/deepseek-v4.1-flash", "DeepSeek V4.1 Flash (free)", full],
		[
			"cline-free/muse-spark-1.3-contributor",
			"Muse Spark 1.3 (C) (free)",
			[Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh],
		],
	])("discovers the effort ladder of %s", async (id, name, efforts) => {
		const { options } = roster([baseKimi], [{ id, name }]);
		const model = (await options.fetchDynamicModels?.())?.find(model => model.id === id);
		if (!model) throw new Error(`Missing ${id}`);
		expect(model).toMatchObject({ name, thinking: { efforts } });
		expect(resolveModelPolicy(model).compat.supportsReasoningEffort).toBe(true);
	});

	it("sends the subscription DeepSeek V4.1 Flash 1017 low/high/max ladder unchanged (issue #16414)", async () => {
		const { options } = roster(["cline-pass/deepseek-v4.1-flash-1017"]);
		const models = await options.fetchDynamicModels?.();
		const spec = models?.find(model => model.id === "deepseek-v4.1-flash-1017");
		if (!spec) throw new Error("ClinePass roster is missing the subscription deepseek-v4.1-flash-1017 model");

		const efforts = [Effort.Low, Effort.High, Effort.Max];
		const bundled = getBundledModel<"openai-completions">("cline-pass", spec.id);
		for (const model of [bundled, buildModel(spec)]) {
			expect(getSupportedEfforts(model)).toEqual(efforts);
			const wire = await Promise.all(
				efforts.map(async effort => (await captureChatBody(model, { reasoning: effort })).reasoning_effort),
			);
			expect(wire).toEqual(efforts);

			const disabled = await captureChatBody(model, { disableReasoning: true });
			expect(disabled.reasoning_effort).toBeUndefined();
			expect(disabled.reasoning).toEqual({ enabled: false });
		}
	});
});

function chatSse(): Response {
	return new Response(
		`data: ${JSON.stringify({
			id: "x",
			object: "chat.completion.chunk",
			created: 0,
			choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }],
		})}\n\ndata: ${JSON.stringify({
			id: "x",
			object: "chat.completion.chunk",
			created: 0,
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		})}\n\ndata: [DONE]\n\n`,
		{ status: 200, headers: { "content-type": "text/event-stream" } },
	);
}

async function captureChatBody(
	model: Model<"openai-completions">,
	options: { reasoning?: Effort; disableReasoning?: boolean },
): Promise<Record<string, unknown>> {
	let captured: unknown;
	const fetchMock: FetchImpl = async (_input, init) => {
		captured = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
		return chatSse();
	};
	const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };
	const result = await streamOpenAICompletions(model, context, {
		apiKey: "cline-test",
		...options,
		fetch: fetchMock,
	}).result();
	expect(result.stopReason).toBe("stop");
	if (!isRecord(captured)) throw new Error("Expected a JSON object chat-completions request body");
	return captured;
}
