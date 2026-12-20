import { expect, test } from "bun:test";
import { transformRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex/request-transformer";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { Model, OpenAICompat } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createCodexModel } from "./helpers";
import { modelFixture, userContext } from "./helpers/uai9";

const GPT_56_MODEL_IDS = [
	"daybreak-blue-latest",
	"daybreak-red-latest",
	"gpt-5.6",
	"gpt-5.6-cyber",
	"gpt-5.6-luna",
	"gpt-5.6-luna-pro",
	"gpt-5.6-sol",
	"gpt-5.6-sol-pro",
	"gpt-5.6-terra",
	"gpt-5.6-terra-pro",
];
const GPT_56_EFFORTS = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max] as const;

const context = userContext("hello");

function reasoning(model: Model<"openai-responses">, effort?: Effort) {
	const options = effort === undefined ? { disableReasoning: true } : { reasoning: effort };
	return buildParams(model, context, options, undefined).params.reasoning;
}

test.each(GPT_56_MODEL_IDS)("%s serializes Off and every supported GPT-5.6 effort", id => {
	const model = getBundledModel<"openai-responses">("openai", id);
	const mode = model.reasoningMode ? { mode: model.reasoningMode } : {};
	expect(reasoning(model)).toEqual({ effort: "none", ...mode });
	for (const effort of GPT_56_EFFORTS) {
		expect(reasoning(model, effort)).toEqual({ effort, summary: "auto", ...mode });
	}
});

test("a Pro alias that does not reason sends no reasoning field on either OpenAI wire", async () => {
	const responses = getBundledModel<"openai-responses">("openai", "gpt-5.6-sol-pro");
	// The Codex catalog lists no Pro alias today; this one carries the fields an alias would.
	const codex = createCodexModel("gpt-5.6-sol-pro", { requestModelId: "gpt-5.6-sol", reasoningMode: "pro" });
	// Control: an alias that reasons is the Pro path on both wires.
	expect(buildParams(responses, context, undefined, undefined).params.reasoning?.mode).toBe("pro");
	expect((await transformRequestBody({ model: codex.id }, codex, {})).reasoning?.mode).toBe("pro");
	expect(
		buildParams({ ...responses, reasoning: false }, context, undefined, undefined).params.reasoning,
	).toBeUndefined();
	expect(
		(await transformRequestBody({ model: codex.id }, { ...codex, reasoning: false }, {})).reasoning,
	).toBeUndefined();
});

test("uses a custom Responses model's configured xhigh mapping", () => {
	const effortMap = { minimal: "low", xhigh: "max" };
	const compat: OpenAICompat = { supportsReasoningEffort: true, reasoningEffortMap: effortMap };
	const model = modelFixture({
		id: "deepseek-v4-flash:cloud",
		api: "openai-responses",
		provider: "custom",
		baseUrl: "http://127.0.0.1:11434/v1",
		reasoning: true,
		thinking: { mode: "effort", efforts: [Effort.Minimal, ...GPT_56_EFFORTS.slice(0, -1)], effortMap },
		compat,
	});
	expect(reasoning(model, Effort.XHigh)).toEqual({ effort: "max", summary: "auto" });
});

test.each([
	["gpt-6.1-terra", "none"],
	["gpt-6.1-sol", "low"],
] as const)("%s sends %s when reasoning is Off", (id, off) => {
	const discovered = modelFixture({
		id,
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
	});
	// Independently exercise rule resolution and the generated bundle.
	for (const model of [discovered, getBundledModel<"openai-responses">("openai", id)]) {
		expect(reasoning(model)?.effort).toBe(off);
		for (const effort of GPT_56_EFFORTS) expect(reasoning(model, effort)?.effort).toBe(effort);
	}
});
