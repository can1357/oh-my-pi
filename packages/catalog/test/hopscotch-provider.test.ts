import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { Context } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { createReferenceResolver } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { hopscotchModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl, Model } from "@oh-my-pi/pi-catalog/types";

const BASE_URL = "https://api.hopscotchlabs.ai/v1";

type Calls = Array<{ url: string; authorization: string | null }>;

function rosterFetch(rows: Array<Record<string, unknown>>, calls?: Calls): FetchImpl {
	return async (input: string | URL | Request, init?: RequestInit) => {
		calls?.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
		return new Response(JSON.stringify({ object: "list", data: rows }), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	};
}

function row(id: string, uniblock?: Record<string, unknown>): Record<string, unknown> {
	return { id, object: "model", owned_by: "hopscotch", ...(uniblock && { uniblock }) };
}

async function discover(rows: Array<Record<string, unknown>>, apiKey = "hopscotch-key", calls?: Calls) {
	tempDir ??= await fs.mkdtemp(path.join(os.tmpdir(), "omp-hopscotch-"));
	const { models } = await resolveProviderModels(
		{
			...hopscotchModelManagerOptions({ apiKey, fetch: rosterFetch(rows, calls) }),
			cacheDbPath: path.join(tempDir, "models.db"),
		},
		"online",
	);
	return models;
}

async function serializedModelId(model: Model<"openai-completions">, reasoning?: Effort): Promise<unknown> {
	const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };
	const { promise, resolve } = Promise.withResolvers<unknown>();
	streamOpenAICompletions(model, context, {
		apiKey: "hopscotch-key",
		reasoning,
		signal: AbortSignal.abort(),
		onPayload: resolve,
	});
	return ((await promise) as { model?: unknown }).model;
}

let tempDir: string | undefined;

afterEach(async () => {
	if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
	tempDir = undefined;
});

describe("Hopscotch provider support", () => {
	test("live discovery is authoritative and keeps the serving-provider prefix", async () => {
		const calls: Calls = [];
		const models = await discover([row("google-aistudio/gemini-4-neon")], "hopscotch-key", calls);

		expect(calls).toEqual([{ url: `${BASE_URL}/models`, authorization: "Bearer hopscotch-key" }]);
		expect(models.map(model => model.id)).toEqual(["google-aistudio/gemini-4-neon"]);
		expect(models[0]?.provider).toBe("hopscotch");
		expect(models[0]?.baseUrl).toBe(BASE_URL);
	});

	test("a prefixed id borrows the bundled row of its model part", async () => {
		const bundled = getBundledModels("anthropic").find(model => (model.contextWindow ?? 0) > 0);
		expect(bundled).toBeDefined();
		const id = `anthropic-direct/${bundled!.id}`;
		const models = await discover([row(id)]);

		const model = models.find(candidate => candidate.id === id);
		expect(model?.provider).toBe("hopscotch");
		expect(model?.contextWindow).toBe(bundled!.contextWindow);
		expect(model?.reasoning).toBe(bundled!.reasoning);
	});

	test("only Chat Completions offerings are listed", async () => {
		const models = await discover([
			row("z-ai/glm-5.3", { endpoint_families: ["chat_completions"] }),
			row("anthropic-direct/claude-sonnet-4-5-20250929", { endpoint_families: ["chat_completions", "messages"] }),
			row("openai/gpt-image-2", { endpoint_families: ["image_generations"] }),
			row("google-aistudio/veo-4", { endpoint_families: ["video_generations"] }),
			row("openai/whisper-2", { endpoint_families: ["audio_transcriptions"] }),
			row("openai/text-embedding-4", { endpoint_families: ["embeddings"] }),
			row("openai/gpt-6-pro", { endpoint_families: ["responses"] }),
			row("legacy/no-metadata"),
		]);

		expect(models.map(model => model.id).sort()).toEqual([
			"anthropic-direct/claude-sonnet-4-5-20250929",
			"legacy/no-metadata",
			"z-ai/glm-5.3",
		]);
	});

	test("Hopscotch's published limits, rates and capabilities win over the bundled match", async () => {
		const reference = createReferenceResolver<"openai-completions">(new Map())("glm-5.3");
		expect(reference).toBeDefined();
		expect(reference!.contextWindow).not.toBe(200_000);
		expect(reference!.cost.input).not.toBe(2);

		const models = await discover([
			row("z-ai/glm-5.3", {
				display_name: "GLM-5.3 (Z.ai)",
				endpoint_families: ["chat_completions"],
				context_window_tokens: 200_000,
				max_output_tokens: 32_000,
				input_rate_thousandths: 2000,
				output_rate_thousandths: 8500,
				cache_read_rate_thousandths: 125,
				cache_write_rate_thousandths: null,
				modalities_in: ["text", "image"],
				capabilities: { tools: "no", vision: "yes" },
			}),
		]);

		const model = models.find(candidate => candidate.id === "z-ai/glm-5.3");
		expect(model?.name).toBe("GLM-5.3 (Z.ai)");
		expect(model?.contextWindow).toBe(200_000);
		expect(model?.maxTokens).toBe(32_000);
		expect(model?.cost).toEqual({ input: 2, output: 8.5, cacheRead: 0.125, cacheWrite: 0 });
		expect(model?.input).toEqual(["text", "image"]);
		expect(model?.supportsTools).toBe(false);
	});

	test("a row without published metadata keeps the bundled match", async () => {
		const reference = createReferenceResolver<"openai-completions">(new Map())("glm-5.3");
		const models = await discover([row("z-ai/glm-5.3", { endpoint_families: ["chat_completions"] })]);

		const model = models.find(candidate => candidate.id === "z-ai/glm-5.3");
		expect(model?.contextWindow).toBe(reference!.contextWindow);
		expect(model?.maxTokens).toBe(reference!.maxTokens);
		expect(model?.cost).toEqual(reference!.cost);
	});

	test("the request sends the discovered id, not the reference's routing", async () => {
		const bare = "claude-sonnet-4-5-20250929";
		const reference = createReferenceResolver<"openai-completions">(new Map())(bare);
		// The reference routes thinking efforts to another host's `-thinking` id.
		expect(reference?.thinking?.effortRouting?.high).toBe(`${bare}-thinking`);

		const id = `anthropic-direct/${bare}`;
		const models = await discover([row(id, { endpoint_families: ["chat_completions"] })]);
		const model = models.find(candidate => candidate.id === id) as Model<"openai-completions"> | undefined;
		expect(model).toBeDefined();
		expect(model!.requestModelId).toBeUndefined();
		expect(model!.thinking?.effortRouting).toBeUndefined();

		expect(await serializedModelId(model!)).toBe(id);
		expect(await serializedModelId(model!, Effort.High)).toBe(id);
	});

	test("a row drops the reference host's hosted tools and output-cap suppression", async () => {
		const chat = { endpoint_families: ["chat_completions"] };
		const models = await discover([row("google-aistudio/gemini-4-neon", chat), row("openai/gpt-6-luna", chat)]);

		expect(models.map(model => model.id).sort()).toEqual(["google-aistudio/gemini-4-neon", "openai/gpt-6-luna"]);
		for (const model of models) {
			expect(model.omitMaxOutputTokens).toBeUndefined();
			expect(model.webSearch).toBeUndefined();
			expect(model.webSearchModel).toBeUndefined();
			expect(model.hostedImage).toBeUndefined();
			expect(model.imageModel).toBeUndefined();
		}
	});

	test("a row drops the reference host's context-promotion and compaction targets", async () => {
		const models = await discover([row("openai/gpt-5.3-codex-spark", { endpoint_families: ["chat_completions"] })]);

		expect(models.map(model => model.id)).toEqual(["openai/gpt-5.3-codex-spark"]);
		expect(models[0]!.contextPromotionTarget).toBeUndefined();
		expect(models[0]!.compactionModel).toBeUndefined();
	});

	test("switching keys against one cache DB never reads the previous key's roster", async () => {
		const first = await discover([row("z-ai/glm-5.3")], "key-a");
		expect(first.map(model => model.id)).toEqual(["z-ai/glm-5.3"]);

		const calls: Calls = [];
		const { models: second } = await resolveProviderModels(
			{
				...hopscotchModelManagerOptions({
					apiKey: "key-b",
					fetch: rosterFetch([row("google-aistudio/gemini-4-neon")], calls),
				}),
				cacheDbPath: path.join(tempDir!, "models.db"),
			},
			"online-if-uncached",
		);
		expect(calls).toEqual([{ url: `${BASE_URL}/models`, authorization: "Bearer key-b" }]);
		expect(second.map(model => model.id)).toEqual(["google-aistudio/gemini-4-neon"]);

		const scope = (apiKey: string, baseUrl?: string) => resolveModelCacheProviderId("hopscotch", { apiKey, baseUrl });
		expect(hopscotchModelManagerOptions({ apiKey: "key-a" }).cacheProviderId).toBe(scope("key-a", BASE_URL));
		expect(scope("key-a", BASE_URL)).not.toBe(scope("key-b", BASE_URL));
		expect(scope("key-a", BASE_URL)).not.toBe(scope("key-a", "https://hopscotch-proxy.example/v1"));
		expect(scope("key-a", BASE_URL)).not.toContain("key-a");
	});
});
