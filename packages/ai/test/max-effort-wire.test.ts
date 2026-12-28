import { expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { transformRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex/request-transformer";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { createCodexModel } from "./helpers";
import { bodyFetch } from "./helpers/tai12";
import { testModel, userMessage } from "./helpers/uai7";
import { capturePayload } from "./helpers/uai8";

const context = { messages: [userMessage("hi")] };
const efforts = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max] as const;
const thinking = { mode: "effort", efforts } as const;
const compat = { supportsReasoningParams: true, supportsReasoningEffort: true };
const options = { apiKey: "k", reasoning: Effort.Max };

it("sends reasoning_effort:max on Chat Completions", async () => {
	const model = testModel({
		id: "max-wire-chat",
		api: "openai-completions",
		provider: "custom",
		baseUrl: "https://chat.example.test/v1",
		reasoning: true,
		thinking,
		compat: { ...compat, thinkingFormat: "openai" },
	});
	const { fetch, bodies } = bodyFetch(() => new Response("{}", { status: 400 }));
	await streamOpenAICompletions(model, context, { ...options, fetch }).result();
	expect(bodies[0]?.reasoning_effort).toBe("max");
});

it("sends reasoning.effort:max on Responses", async () => {
	const model = testModel({
		id: "max-wire-responses",
		api: "openai-responses",
		provider: "custom-responses",
		baseUrl: "https://responses.example.test/v1",
		reasoning: true,
		thinking,
		compat,
	});
	const { fetch, bodies } = bodyFetch(() => new Response("{}", { status: 400 }));
	await streamOpenAIResponses(model, context, { ...options, fetch }).result();
	expect(bodies[0]?.reasoning).toMatchObject({ effort: "max" });
});

it("sends reasoning.effort:max through the Codex request transformer", async () => {
	const model = createCodexModel("codex-max-wire", { thinking });
	const transformed = await transformRequestBody({ model: model.id, input: [] }, model, { reasoningEffort: "max" });
	expect(transformed.reasoning?.effort).toBe("max");
});

it("sends output_config.effort:max on Anthropic adaptive thinking", async () => {
	const model = testModel({
		id: "adaptive-max-wire",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		thinking: { mode: "anthropic-adaptive", efforts },
	});
	const payload: { output_config?: { effort?: string } } = await capturePayload(streamAnthropic, model, context, {
		apiKey: "sk-ant-test",
		thinkingEnabled: true,
		reasoning: Effort.Max,
	});
	expect(payload.output_config).toEqual({ effort: "max" });
});
