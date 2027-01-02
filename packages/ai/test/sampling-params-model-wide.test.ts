import { afterEach, describe, expect, test } from "bun:test";
import { clearCustomApis, registerCustomApi } from "@oh-my-pi/pi-ai/api-registry";
import { stream, streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, Context, Model, OptionsForApi, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { fetchOpenRouterChatModels } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { simplePayload as captureSimple } from "./helpers/uai4";
import { userMessage, testModel } from "./helpers/uai7";
import { capturePayload } from "./helpers/uai8";

// Whether a model accepts `temperature`/`top_p` is a property of the model
// lineage, not of the provider serving it: GPT-5+/GPT-6 and adaptive Claude
// reject them with a 400 on Bedrock, OpenRouter, and every other host. Class
// rules assign `supportsSamplingParams` on every compat record, and the
// stream entry points drop sampling options when it resolves `false`.

const context: Context = { messages: [userMessage("hi")] };

function bundled<TApi extends Api>(provider: GeneratedProvider, id: string): Model<TApi> {
	const model = getBundledModel<TApi>(provider, id);
	if (!model) throw new Error(`missing bundled model ${provider}/${id}`);
	return model;
}

const sampling = { temperature: 0, topP: 0.9, topK: 40, frequencyPenalty: 1 };
const wire = (payload: unknown): Record<string, unknown> => JSON.parse(JSON.stringify(payload));
function simplePayload(model: Model<Api>) {
	return captureSimple(model, context, {
		...sampling,
		maxTokens: 16,
		providerOptions: { bearerToken: "test-token" },
	}).then(wire);
}

function bedrockInference(payload: Record<string, unknown>): Record<string, unknown> {
	const inference = payload.inferenceConfig;
	return typeof inference === "object" && inference !== null ? { ...inference } : {};
}

afterEach(() => {
	clearCustomApis();
});

describe("sampling params are gated by model, on every provider", () => {
	test.each([
		["global.openai.gpt-6-luna"],
		["global.anthropic.claude-opus-5-5"],
		["global.moonshotai.kimi-k3.1"],
		["us.moonshotai.kimi-k3.1"],
	])("Bedrock %s omits temperature and topP", async id => {
		const inference = bedrockInference(await simplePayload(bundled("amazon-bedrock", id)));
		expect(inference).not.toHaveProperty("temperature");
		expect(inference).not.toHaveProperty("topP");
		expect(inference.maxTokens).toBe(16);
	});

	test("Bedrock Kimi K3.2 Flash omits temperature and topP", async () => {
		// Built from a spec: discovery serves this row, the bundled catalog does not.
		const model = buildModel({
			...bundled<"bedrock-converse-stream">("amazon-bedrock", "global.moonshotai.kimi-k3"),
			id: "global.moonshotai.kimi-k3.2-flash",
			compat: undefined,
			thinking: undefined,
		});
		const inference = bedrockInference(await simplePayload(model));
		expect(inference).not.toHaveProperty("temperature");
		expect(inference).not.toHaveProperty("topP");
	});

	test("Bedrock Claude Sonnet 4.5 still sends temperature and topP", async () => {
		const inference = bedrockInference(
			await simplePayload(bundled("amazon-bedrock", "us.anthropic.claude-sonnet-4-5-20250929-v1:0")),
		);
		expect(inference.temperature).toBe(0);
		expect(inference.topP).toBe(0.9);
	});

	test("Copilot mai-code-2-flash side requests omit sampling but keep reasoning effort", async () => {
		const payload = await captureSimple(bundled("github-copilot", "mai-code-2-flash"), context, {
			...sampling,
			disableReasoning: true,
			maxTokens: 1024,
		}).then(wire);
		expect(payload).toMatchObject({ reasoning: { effort: "low" }, max_output_tokens: 1024 });
		expect(payload).not.toHaveProperty("temperature");
		expect(payload).not.toHaveProperty("top_p");
	});

	test("OpenRouter Claude Opus 5.5 omits all sampling overrides", async () => {
		const payload = await simplePayload(bundled("openrouter", "anthropic/claude-opus-5.5"));
		expect(payload).not.toHaveProperty("temperature");
		expect(payload).not.toHaveProperty("top_p");
		expect(payload).not.toHaveProperty("top_k");
	});

	test("OpenRouter Claude Sonnet 4.5 sends the advertised sampling fields", async () => {
		const payload = await simplePayload(bundled("openrouter", "anthropic/claude-sonnet-4.5"));
		expect(payload).toMatchObject({ temperature: 0, top_k: 40 });
	});

	test("OpenRouter discovery restricts the request to reported model parameters", async () => {
		const specs = await fetchOpenRouterChatModels({
			fetch: async () =>
				Response.json({
					data: [{ id: "example/chat", supported_parameters: ["tools", "top_p"], context_length: 4096 }],
				}),
		});
		const spec = specs?.[0];
		if (!spec) throw new Error("OpenRouter returned no usable model");
		const payload = await simplePayload(buildModel(spec));
		expect(payload.top_p).toBe(0.9);
		expect(payload).not.toHaveProperty("temperature");
		expect(payload).not.toHaveProperty("top_k");
	});

	test("native OpenAI chat sends temperature and top_p, but not the non-standard top_k", async () => {
		const model = testModel({
			id: "gpt-4o-mini",
			api: "openai-completions",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
		});
		const payload = await simplePayload(model);
		expect(payload).toMatchObject({ temperature: 0, top_p: 0.9 });
		expect(payload).not.toHaveProperty("top_k");
	});

	test("a custom API adapter receives no sampling options, including frequencyPenalty", () => {
		let received: SimpleStreamOptions | undefined;
		registerCustomApi("sampling-gate-test", (_model, _context, options) => {
			received = options;
			return new AssistantMessageEventStream();
		});
		const model = bundled("amazon-bedrock", "global.openai.gpt-6-luna");
		void streamSimple({ ...model, api: "sampling-gate-test" }, context, {
			...sampling,
			presencePenalty: 1,
		});
		expect(received).toBeDefined();
		expect(received).not.toHaveProperty("temperature");
		expect(received).not.toHaveProperty("topP");
		expect(received).not.toHaveProperty("topK");
		expect(received).not.toHaveProperty("frequencyPenalty");
		expect(received).not.toHaveProperty("presencePenalty");
	});

	test("an explicit compat override re-enables sampling for a custom endpoint", async () => {
		const model = testModel({
			id: "gpt-5",
			api: "openai-completions",
			provider: "custom-proxy",
			baseUrl: "http://127.0.0.1:9/v1",
			reasoning: true,
			maxTokens: 32_000,
			compat: { supportsSamplingParams: true, samplingParameters: ["temperature", "top_k"] },
		});
		const payload = await simplePayload(model);
		expect(payload).toMatchObject({ temperature: 0, top_k: 40 });
		expect(payload).not.toHaveProperty("top_p");
	});

	test("the non-simple stream() entry applies the same gate", async () => {
		const model = bundled<"bedrock-converse-stream">("amazon-bedrock", "global.openai.gpt-6-luna");
		const options: OptionsForApi<"bedrock-converse-stream"> = {
			bearerToken: "test-token",
			maxTokens: 16,
			temperature: 0,
		};
		const payload = await capturePayload(stream<"bedrock-converse-stream">, model, context, options);
		expect(bedrockInference(wire(payload))).not.toHaveProperty("temperature");
	});
});
