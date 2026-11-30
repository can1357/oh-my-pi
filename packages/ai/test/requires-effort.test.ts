import { expect, it } from "bun:test";
import { Effort } from "@oh-my-pi/pi-ai";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import type { ThinkingConfig } from "@oh-my-pi/pi-catalog/types";
import { bodyFetch } from "./helpers/tai12";
import { testModel, userMessage } from "./helpers/uai7";

const id = "test/router-model";
const thinkingId = "test/router-model-thinking";
const ladder = { mode: "effort", efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High] } as const;
function router(thinking: Partial<ThinkingConfig>) {
	return testModel({
		id,
		api: "openai-completions",
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: true,
		thinking: { ...ladder, ...thinking },
	});
}

async function capture(model: Model<"openai-completions">, options: SimpleStreamOptions) {
	const { fetch, bodies } = bodyFetch(() => Response.json({ error: { message: "bad request" } }, { status: 400 }));
	await streamSimple(model, { messages: [userMessage("hello")] }, { apiKey: "test-key", fetch, ...options }).result();
	if (!bodies[0]) throw new Error("OpenRouter did not send a request");
	return bodies[0];
}

it.each([
	["omitted", {}, "minimal"],
	["disabled", { disableReasoning: true }, "minimal"],
	["forced off", { reasoning: Effort.High, forceReasoningOff: true }, "minimal"],
	["explicit high", { reasoning: Effort.High }, "high"],
] as const)("sends legal effort when reasoning is mandatory and input is %s", async (_case, options, effort) => {
	const body = await capture(router({ requiresEffort: true }), options);
	expect(body.reasoning).toEqual({ effort });
});

it("leaves ordinary endpoints free to disable reasoning", async () => {
	const model = router({});
	expect((await capture(model, {})).reasoning).toBeUndefined();
	expect((await capture(model, { disableReasoning: true })).reasoning).toEqual({ enabled: false });
});

it("allows strict off for a local Qwen3.8 chat template", async () => {
	const model = testModel({
		id: "qwen3.8-27b",
		api: "openai-completions",
		provider: "local-qwen",
		baseUrl: "http://127.0.0.1:18085/v1",
		reasoning: true,
		thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.XHigh], requiresEffort: false },
		compat: {
			thinkingFormat: "qwen-chat-template",
			qwenTemplateReasoningEffort: true,
			supportsReasoningEffort: true,
			reasoningContentField: "reasoning_content",
		},
	});
	const body = await capture(model, { disableReasoning: true });
	expect(body.reasoning_effort).toBeUndefined();
	expect(body.chat_template_kwargs).toEqual({ preserve_thinking: true, enable_thinking: false });
});

it.each([
	[false, undefined, id, undefined],
	[false, Effort.High, thinkingId, { effort: "high" }],
	[true, undefined, thinkingId, { effort: "minimal" }],
] as const)(
	"routes required=%s and requested effort=%s to the correct backing SKU",
	async (requiresEffort, reasoning, sku, expected) => {
		const model = router({
			requiresEffort,
			effortRouting: { off: id, [Effort.Minimal]: thinkingId, [Effort.High]: thinkingId },
		});
		const body = await capture(model, { reasoning });
		expect(body.model).toBe(sku);
		expect(body.reasoning).toEqual(expected);
	},
);
