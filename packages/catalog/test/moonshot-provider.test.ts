import { afterEach, describe, expect, it } from "bun:test";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { type OpenAICompletionsOptions, streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { Context } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { moonshotModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl, ModelSpec } from "@oh-my-pi/pi-catalog/types";

import { fixtureModel } from "./helpers/ucatalog1";

const baseUrl = "https://api.moonshot.ai/v1";
const apiKey = "test-key";
const k2Efforts = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High];
const k3Efforts = [Effort.Low, Effort.High, Effort.Max];
const k3Cost = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3 };

async function discover(...ids: string[]) {
	const fetch: FetchImpl = async input =>
		String(input) === `${baseUrl}/models`
			? Response.json({ data: ids.map(id => ({ id, object: "model" })) })
			: new Response(null, { status: 404 });
	const specs = await moonshotModelManagerOptions({ apiKey, baseUrl, fetch }).fetchDynamicModels?.();
	return new Map(specs?.map(spec => [spec.id, spec]));
}

async function capture(spec: ModelSpec<"openai-completions">, options: Partial<OpenAICompletionsOptions> = {}) {
	let request: Record<string, unknown> = {};
	const context: Context = {
		messages: [{ role: "user", content: "hi", timestamp: 0 }],
		tools: options.toolChoice
			? [{ name: "plan", description: "plan", parameters: { type: "object", properties: {} } }]
			: undefined,
	};
	const fetch: FetchImpl = async (input, init) => {
		expect(String(input)).toBe(`${baseUrl}/chat/completions`);
		request = JSON.parse(String(init?.body)) as Record<string, unknown>;
		const chunk = { id: "chat", object: "chat.completion.chunk", created: 1 };
		const body = [
			{ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }] },
			{ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
		]
			.map(data => `data: ${JSON.stringify(data)}\n\n`)
			.join("");
		return new Response(`${body}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
	};
	const message = await streamOpenAICompletions(buildModel(spec), context, { ...options, apiKey, fetch }).result();
	expect(message.stopReason).toBe("stop");
	return request;
}

it("reads the bundled K2.6 and K3 capability and price cards", async () => {
	const models = await discover("kimi-k2.6", "kimi-k3", "kimi-k2-thinking");
	expect(models.get("kimi-k2.6")).toMatchObject({
		reasoning: true,
		input: ["text", "image"],
		thinking: { mode: "effort", efforts: k2Efforts },
	});
	expect(models.get("kimi-k3")).toMatchObject({
		cost: k3Cost,
		contextWindow: 1_048_576,
		maxTokens: 131_072,
		input: ["text", "image"],
		reasoning: true,
		thinking: { mode: "effort", efforts: k3Efforts },
	});
	expect(models.get("kimi-k2-thinking")?.reasoning).toBe(true);
});

it("provides a Moonshot-native K2 thinking block, max_tokens, and no OpenAI store field", async () => {
	const spec = fixtureModel("kimi-k2.6", "openai-completions", "moonshot", { baseUrl });
	const disabled = await capture(spec);
	const enabled = await capture(spec, { reasoning: "high" });
	expect(disabled.thinking).toEqual({ type: "disabled" });
	expect(enabled.thinking).toEqual({ type: "enabled", keep: "all" });
	expect(enabled.max_tokens).toEqual(expect.any(Number));
	expect(enabled).not.toHaveProperty("max_completion_tokens");
	expect(enabled).not.toHaveProperty("store");
});

it.each([false, true])("keeps K3 reasoning_effort even on forced tool turns (%p)", async forceTool => {
	const model = (await discover("kimi-k3")).get("kimi-k3");
	if (!model) throw new Error("Missing Moonshot K3 model");
	const body = await capture(model, {
		reasoning: "max",
		toolChoice: forceTool ? { type: "tool", name: "plan" } : undefined,
	});
	expect(body).toMatchObject({ reasoning_effort: "max", max_tokens: 131_072 });
	expect(body).not.toHaveProperty("thinking");
	expect(body).not.toHaveProperty("max_completion_tokens");
	if (forceTool) expect(body.tool_choice).toBe("required");
});

it("prices K3 cache writes at the five-minute rate even when the upstream row omits it", () => {
	const model = buildModel(
		fixtureModel("kimi-k3", "openai-completions", "moonshot", { baseUrl, cost: { ...k3Cost, cacheWrite: 0 } }),
	);
	const cost = calculateCost(model, {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 1_000_000,
		totalTokens: 1_000_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	});
	expect(cost).toMatchObject({ cacheWrite: 3, total: 3 });
});

it("enriches unbundled K2 and K3 aliases only after building their discovery rows", async () => {
	const k3Id = "kimi-k3-turbo";
	const k2Id = "kimi-k2.6-turbo";
	const models = await discover(k2Id, k3Id);
	const k3 = models.get(k3Id);
	expect(k3).toMatchObject({ cost: k3Cost, contextWindow: 1_048_576, maxTokens: 131_072, input: ["text"] });
	for (const [id, efforts] of [
		[k3Id, k3Efforts],
		[k2Id, k2Efforts],
	] as const) {
		const spec = models.get(id);
		if (!spec) throw new Error(`Missing ${id}`);
		expect(spec.reasoning).toBe(true);
		expect(spec.thinking).toBeUndefined();
		const built = buildModel(spec);
		expect(built.input).toEqual(["text", "image"]);
		expect(built.thinking?.efforts).toEqual(efforts);
		if (id === k3Id) expect(built.thinking).toMatchObject({ requiresEffort: true, defaultLevel: Effort.Max });
	}
});

describe("Moonshot China platform", () => {
	const MODELS_DEV_URL = "https://catalog.stencil.so/models.json.zstd";

	const ORIGINAL_ENV: Record<string, string | undefined> = {
		MOONSHOT_BASE_URL: Bun.env.MOONSHOT_BASE_URL,
		MOONSHOT_API_KEY: Bun.env.MOONSHOT_API_KEY,
		KIMI_API_KEY: Bun.env.KIMI_API_KEY,
		KIMI_CODE_GLOBAL_API_KEY: Bun.env.KIMI_CODE_GLOBAL_API_KEY,
	};

	afterEach(() => {
		for (const key in ORIGINAL_ENV) {
			const value = ORIGINAL_ENV[key];
			if (value === undefined) {
				delete Bun.env[key];
			} else {
				Bun.env[key] = value;
			}
		}
	});

	it("Kimi Code resolves region-scoped API keys without crossing regions", () => {
		delete Bun.env.KIMI_API_KEY;
		delete Bun.env.KIMI_CODE_GLOBAL_API_KEY;
		Bun.env.MOONSHOT_API_KEY = "moonshot-only-key";
		expect(getEnvApiKey("kimi-code")).toBeUndefined();
		expect(getEnvApiKey("kimi-code-global")).toBeUndefined();

		Bun.env.KIMI_API_KEY = "kimi-mainland-key";
		expect(getEnvApiKey("kimi-code")).toBe("kimi-mainland-key");
		expect(getEnvApiKey("kimi-code-global")).toBeUndefined();

		Bun.env.KIMI_CODE_GLOBAL_API_KEY = "kimi-global-key";
		expect(getEnvApiKey("kimi-code")).toBe("kimi-mainland-key");
		expect(getEnvApiKey("kimi-code-global")).toBe("kimi-global-key");

		delete Bun.env.KIMI_API_KEY;
		expect(getEnvApiKey("kimi-code")).toBeUndefined();
		expect(getEnvApiKey("kimi-code-global")).toBe("kimi-global-key");
	});

	it("Moonshot resolves only MOONSHOT_API_KEY and does not consume Kimi Code keys", () => {
		delete Bun.env.MOONSHOT_API_KEY;
		delete Bun.env.KIMI_CODE_GLOBAL_API_KEY;
		Bun.env.KIMI_API_KEY = "kimi-mainland-key";
		expect(getEnvApiKey("moonshot")).toBeUndefined();

		Bun.env.MOONSHOT_API_KEY = "moonshot-key";
		expect(getEnvApiKey("moonshot")).toBe("moonshot-key");
	});

	it.each([undefined, "https://proxy.example/v1"])(
		"uses the Moonshot China environment unless overridden (%s)",
		async baseUrl => {
			Bun.env.MOONSHOT_BASE_URL = "https://api.moonshot.cn/v1";
			const calls: string[] = [];
			const fetch: FetchImpl = async input => {
				const url = String(input);
				if (url === MODELS_DEV_URL) return new Response(null, { status: 500 });
				calls.push(url);
				return Response.json({ data: [{ id: "kimi-k2.7-code" }] });
			};
			const options = moonshotModelManagerOptions({ apiKey: "kimi-china-key", baseUrl, fetch });
			const expected = baseUrl ?? Bun.env.MOONSHOT_BASE_URL;
			const models = await options.fetchDynamicModels?.();
			expect(calls).toEqual([`${expected}/models`]);
			expect(models?.[0]).toMatchObject({ provider: "moonshot", baseUrl: expected });
		},
	);
});
