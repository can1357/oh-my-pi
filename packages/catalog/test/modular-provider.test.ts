import { describe, expect, test } from "bun:test";
import {
	applyChatCompletionsCompatPolicy,
	applyOpenAIExtraBody,
	type OpenAICompletionsParams,
	resolveOpenAICompatPolicy,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { filterModelsDevCatalogRows } from "@oh-my-pi/pi-catalog/provider-models/models-dev-policies";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { defaultSupportedEffort } from "@oh-my-pi/pi-catalog/model-thinking";
import { spec } from "./helpers/ucatalog2";

const buildModular = (id: string) =>
	buildModel(
		spec("openai-completions", "modular", id, {
			baseUrl: "https://api.modular.com/v1",
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 1048576,
		}),
	);

/** The Chat Completions body omp sends for `id` with thinking at `effort`, or off. */
function requestBody(id: string, effort: Effort | "off"): Record<string, unknown> {
	const model = buildModular(id);
	const params: OpenAICompletionsParams = { model: id, messages: [], stream: true };
	const policy = resolveOpenAICompatPolicy(
		model,
		effort === "off"
			? { endpoint: "chat-completions", disableReasoning: true }
			: { endpoint: "chat-completions", reasoning: effort },
	);
	applyChatCompletionsCompatPolicy(params, policy);
	applyOpenAIExtraBody(params, policy.compat.extraBody);
	const { model: _model, messages: _messages, stream: _stream, ...reasoningFields } = params;
	return reasoningFields;
}

// Expected bodies are the ones measured against https://api.modular.com/v1.
describe("Modular reasoning request bodies", () => {
	test("MiniMax M3.1 Flash sends a nested effort and cannot turn reasoning off", () => {
		const id = "MiniMaxAI/MiniMax-M3.1-Flash";
		const model = buildModular(id);
		expect(requestBody(id, Effort.High)).toEqual({ reasoning: { effort: "high" } });
		// Off is clamped before encoding (stream.ts normalizeMandatoryReasoningOptions)
		// to the lowest supported effort, so the wire carries `effort: "low"`.
		expect(model.thinking?.requiresEffort).toBe(true);
		const floor = defaultSupportedEffort(model);
		expect(floor).toBe(Effort.Low);
		expect(requestBody(id, floor!)).toEqual({ reasoning: { effort: "low" } });
	});

	test("Gemma 4 toggles reasoning.enabled with no leftover effort", () => {
		const id = "google/gemma-4-31b-it";
		expect(requestBody(id, Effort.High)).toEqual({ reasoning: { enabled: true } });
		expect(requestBody(id, "off")).toEqual({ reasoning: { enabled: false } });
	});

	test("a model without its own rule, such as DeepSeek V4.1 Flash 1017, uses the provider's reasoning object", () => {
		const id = "deepseek/deepseek-v4.1-flash-1017";
		expect(requestBody(id, Effort.High)).toEqual({ reasoning: { effort: "high" } });
		expect(requestBody(id, "off")).toEqual({ reasoning: { enabled: false } });
	});
});

describe("Modular retired models", () => {
	const retired = ["deepseek/deepseek-v4.1-flash", "minimax/minimax-m3"];

	test("are filtered out of models.dev rows", () => {
		const rows = [...retired, "deepseek/deepseek-v4.1-flash-1017"].map(id =>
			spec("openai-completions", "modular", id, { baseUrl: "https://api.modular.com/v1" }),
		);
		expect(filterModelsDevCatalogRows(rows).map(model => model.id)).toEqual(["deepseek/deepseek-v4.1-flash-1017"]);
	});

	test("are not in the bundled catalog", () => {
		const ids = getBundledModels("modular").map(model => model.id);
		for (const id of retired) expect(ids).not.toContain(id);
		expect(ids).toContain("deepseek/deepseek-v4.1-flash-1017");
	});
});
