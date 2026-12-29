import { expect, it } from "bun:test";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getModelPricingStatus } from "@oh-my-pi/pi-catalog/models";
import { openrouterModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { type FetchImpl, modelKind } from "@oh-my-pi/pi-catalog/types";
import { withTempDir } from "./helpers/ucatalog1";

const baseUrl = "https://openrouter.ai/api/v1";
const images = "/images/models";
const decisions = "/models?output_modalities=decisions";
const rerank = "/models?output_modalities=rerank";
const speech = "/models?output_modalities=speech";
const transcription = "/models?output_modalities=transcription";
const videos = "/videos/models";
const embeddings = "/embeddings/models";
const chat = "/models";
const alias = "~typesafe/jev-latest";
const collision = "google/gemini-3-pro-image";
const imageOnly = "bytedance-seed/seedream-5-0-pro";
const speechModel = "resembleai/chatterbox-multilingual";
const sttModel = "openai/whisper-1";

function chatRow(id: string, architecture: object = { input_modalities: ["text"], modality: "text+image" }) {
	return { id, name: id, supported_parameters: ["tools"], architecture };
}

function imageRow(id: string) {
	return {
		id,
		name: id,
		architecture: { output_modalities: ["image"] },
		supported_parameters: ["aspect_ratio"],
		supports_streaming: false,
	};
}

function metered(
	id: string,
	output: string,
	context_length: number,
	max_completion_tokens: number | null,
	prompt: string,
) {
	return {
		id,
		name: id,
		architecture: { modality: `text->${output}`, input_modalities: ["text"], output_modalities: [output] },
		context_length,
		top_provider: { context_length, max_completion_tokens },
		pricing: { prompt, completion: "0" },
		supported_parameters: [],
	};
}

type HostRoute = object[] | object | Error | string | (() => Promise<Response>);

function host(routes: Record<string, HostRoute>, apiKey?: string) {
	const requests: string[] = [];
	const fetch: FetchImpl = async input => {
		const url = String(input);
		requests.push(url);
		const rows = url.startsWith(baseUrl)
			? routes[url.slice(baseUrl.length)]
			: url.startsWith("https://openrouter.ai/")
				? routes[url.slice("https://openrouter.ai".length)]
				: undefined;
		if (rows instanceof Error) throw rows;
		if (typeof rows === "function") return rows();
		if (!rows) return new Response(null, { status: 404 });
		if (typeof rows === "string") return new Response(rows, { headers: { "Content-Type": "text/markdown" } });
		return Response.json(Array.isArray(rows) ? { data: rows } : rows);
	};
	return { requests, options: openrouterModelManagerOptions({ apiKey, fetch }) };
}

function imageEndpoints(pricing: object[]) {
	return { endpoints: [{ provider_name: "Seed", pricing }] };
}

it("discovers endpoint-specific kinds and lets the image listing win chat id collisions", async () => {
	const judge = "typesafe/jev-1.14";
	const jev116 = "typesafe/jev-1.16";
	const types = {
		[chat]: [
			chatRow("openrouter/auto"),
			chatRow(collision),
			chatRow("fallback/modality", { modality: "text+image" }),
			{
				...chatRow("embeddings/not-chat"),
				supported_parameters: [],
			},
		],
		[images]: [imageRow(collision), imageRow(imageOnly)],
		[`${images}/${collision}/endpoints`]: imageEndpoints([
			{ billable: "output_image", unit: "image", cost_usd: 0.14 },
			{ billable: "output_image", unit: "image", cost_usd: 0.2, variant: "high" },
			{ billable: "input_image", unit: "image", cost_usd: 0.008 },
		]),
		[`${images}/${imageOnly}/endpoints`]: imageEndpoints([
			{ billable: "output_image", unit: "image", cost_usd: 0.02 },
		]),
		[decisions]: [
			metered(alias, "decisions", 32_000, 28_800, "0.000000042"),
			metered(judge, "decisions", 32_000, 28_800, "0"),
			metered(jev116, "decisions", 262_144, 235_929, "0.000000021"),
		],
		[rerank]: [
			metered("cohere/rerank-v3.5", "rerank", 4096, 3686, "0"),
			{
				...metered("amazon/rerank-v1", "rerank", 4096, 3686, "0"),
				pricing: { request: "0.001" },
			},
		],
		[speech]: [
			{
				...metered(speechModel, "speech", 0, null, "0.000001"),
				architecture: { modality: "text->speech", input_modalities: ["text"], output_modalities: ["speech"] },
			},
		],
		[transcription]: [
			{
				...metered(sttModel, "transcription", 0, null, "0.0001"),
				architecture: {
					modality: "audio->transcription",
					input_modalities: ["audio"],
					output_modalities: ["transcription"],
				},
			},
		],
		[`/${speechModel}/llms.txt`]: "## Pricing\n\n- DeepInfra: $1/M characters\n",
		[`/${sttModel}/llms.txt`]: "## Pricing\n\n- OpenAI: $0.0001/second\n",
		[videos]: [
			{
				id: "google/veo-3.1",
				supported_durations: [4, 6, 8],
				supported_resolutions: ["720p", "4K"],
				pricing_skus: { duration_seconds_with_audio: "0.40", duration_seconds_without_audio_720p: "0.08" },
			},
		],
		[embeddings]: [metered("qwen/qwen3-embedding-8b", "embeddings", 32768, null, "0.00000001")],
	};
	const { options, requests } = host(types);
	const models = await options.fetchDynamicModels?.();
	const get = (id: string) => models?.find(model => model.id === id);
	expect(requests.sort()).toEqual(
		Object.keys(types)
			.map(route => (route.endsWith("/llms.txt") ? `https://openrouter.ai${route}` : `${baseUrl}${route}`))
			.sort(),
	);

	expect(get(alias)).toMatchObject({
		api: "openrouter-decisions",
		kind: "judge",
		baseUrl: "https://openrouter.ai/api/alpha",
		supportsTools: false,
		input: ["text"],
		cost: { input: expect.closeTo(0.042, 6), output: 0 },
		contextWindow: 32_000,
		maxTokens: 28_800,
	});
	for (const spec of [get(judge), get(jev116), seedModels("openrouter").find(model => model.id === alias)]) {
		if (!spec) throw new Error("Missing Jev model");
		expect(spec.input).toEqual(["text"]);
		expect(buildModel(spec).input).toEqual(["text", "image"]);
	}
	expect(get("cohere/rerank-v3.5")).toMatchObject({
		api: "openrouter-rerank",
		kind: "rerank",
		supportsTools: false,
		contextWindow: 4096,
		maxTokens: 3686,
	});
	expect(get("amazon/rerank-v1")).toMatchObject({
		api: "openrouter-rerank",
		kind: "rerank",
		cost: { image: { output: 0.001, unit: "request" } },
	});
	expect(getModelPricingStatus(buildModel(get("amazon/rerank-v1")!))).toBe("fixed");
	expect(get("google/veo-3.1")).toMatchObject({
		api: "openrouter-video",
		kind: "video",
		supportsTools: false,
		input: ["text", "image"],
		contextWindow: null,
		maxTokens: null,
		priceCharges: expect.arrayContaining([
			expect.objectContaining({ amount: 0.4, unit: "second" }),
			expect.objectContaining({ amount: 0.08, unit: "second" }),
		]),
	});
	expect(getModelPricingStatus(buildModel(get("google/veo-3.1")!))).toBe("variable");
	expect(get(speechModel)).toMatchObject({
		api: "openai-speech",
		kind: "tts",
		input: ["text"],
		priceCharges: [expect.objectContaining({ amount: 1, unit: "M characters", label: "DeepInfra" })],
	});
	expect(get(sttModel)).toMatchObject({
		api: "openai-transcriptions",
		kind: "stt",
		input: ["audio"],
		priceCharges: [expect.objectContaining({ amount: 0.0001, unit: "second", label: "OpenAI" })],
	});
	expect(get("qwen/qwen3-embedding-8b")).toMatchObject({
		api: "openai-embeddings",
		kind: "embedding",
		supportsTools: false,
		cost: { input: 0.01, output: 0 },
		contextWindow: 32768,
		maxTokens: null,
	});
	expect(get("openrouter/auto")).toMatchObject({ api: "openrouter", input: ["text"] });
	expect(get("fallback/modality")?.input).toEqual(["text", "image"]);
	expect(get("embeddings/not-chat")).toMatchObject({ api: "openrouter", supportsTools: false });
	expect(models?.filter(model => model.id === collision)).toEqual([
		expect.objectContaining({
			api: "openrouter-images",
			kind: "image",
			input: ["text", "image"],
			supportsTools: false,
		}),
	]);
	expect(get(imageOnly)).toMatchObject({
		api: "openrouter-images",
		kind: "image",
		cost: { image: { output: 0.02, unit: "image" } },
	});
	expect(get(collision)).toMatchObject({
		api: "openrouter-images",
		kind: "image",
		cost: { image: { output: 0.14, input: 0.008, unit: "image" } },
	});
});

it("prices image models from the chat roster and from per-endpoint token or megapixel quotes", async () => {
	const fromChat = "img/from-chat";
	const fromChatImageRate = "img/from-chat-image-rate";
	const tokenBilled = "img/token-billed";
	const megapixelBilled = "img/megapixel-billed";
	const variantBilled = "img/variant-billed";
	const referenceBilled = "img/reference-billed";
	const mixedBilled = "img/mixed-billed";
	const { options } = host({
		[chat]: [
			{
				...chatRow(fromChat, { input_modalities: ["text"], output_modalities: ["image"] }),
				supported_parameters: [],
				pricing: { prompt: "0.0000005", completion: "0.000003" },
			},
			{
				...chatRow(fromChatImageRate, { input_modalities: ["text"], output_modalities: ["image"] }),
				supported_parameters: [],
				pricing: { prompt: "0.0000015", completion: "0.0000075", image_output: "0.00003" },
			},
		],
		[images]: [
			imageRow(fromChat),
			imageRow(fromChatImageRate),
			imageRow(tokenBilled),
			imageRow(megapixelBilled),
			imageRow(variantBilled),
			imageRow(referenceBilled),
			imageRow(mixedBilled),
		],
		[`${images}/${tokenBilled}/endpoints`]: imageEndpoints([
			{ billable: "input_image", unit: "token", cost_usd: 0.000008 },
			{ billable: "input_text", unit: "token", cost_usd: 0.000005 },
			{ billable: "output_image", unit: "token", cost_usd: 0.00003 },
		]),
		[`${images}/${megapixelBilled}/endpoints`]: {
			endpoints: [
				{ provider_name: "A", pricing: [{ billable: "output_image", unit: "megapixel", cost_usd: 0.06 }] },
				{ provider_name: "B", pricing: [{ billable: "output_image", unit: "megapixel", cost_usd: 0.1 }] },
			],
		},
		[`${images}/${variantBilled}/endpoints`]: imageEndpoints([
			{ billable: "output_image", unit: "image", cost_usd: 0.05, variant: "1k" },
			{ billable: "output_image", unit: "image", cost_usd: 0.1, variant: "2k" },
		]),
		[`${images}/${referenceBilled}/endpoints`]: imageEndpoints([
			{ billable: "output_image", unit: "image", cost_usd: 0.15 },
			{ billable: "input_reference", unit: "image", cost_usd: 0.2 },
		]),
		[`${images}/${mixedBilled}/endpoints`]: imageEndpoints([
			{ billable: "output_image", unit: "image", cost_usd: 0.03 },
			{ billable: "input_image", unit: "megapixel", cost_usd: 0.008 },
		]),
	});
	const models = await options.fetchDynamicModels?.();
	const get = (id: string) => models?.find(model => model.id === id);
	expect(get(fromChat)?.cost).toMatchObject({ input: 0.5, output: 3 });
	expect(get(fromChatImageRate)?.cost).toMatchObject({ input: 1.5, output: 30 });
	expect(get(tokenBilled)?.cost).toMatchObject({ input: 8, output: 30 });
	expect(get(megapixelBilled)?.cost).toMatchObject({ image: { output: 0.08, unit: "megapixel" } });
	expect(get(variantBilled)?.cost).toMatchObject({ image: { output: 0.05, unit: "image" } });
	expect(get(referenceBilled)?.cost).toMatchObject({ image: { output: 0.15, input: 0.2, unit: "image" } });
	expect(get(mixedBilled)?.cost).toMatchObject({ image: { output: 0.03, unit: "image" } });
	expect(get(mixedBilled)?.priceCharges).toEqual(
		expect.arrayContaining([expect.objectContaining({ unit: "megapixel", amount: 0.008 })]),
	);

	const built = buildModel(get(megapixelBilled)!);
	expect(built.cost.image).toEqual({ output: 0.08, unit: "megapixel" });
	await withTempDir(async dir => {
		const cachedOptions = { ...options, cacheDbPath: path.join(dir, "models.db") };
		const { models: resolved } = await resolveProviderModels(cachedOptions, "online");
		expect(resolved.find(model => model.id === megapixelBilled)?.cost.image).toEqual({
			output: 0.08,
			unit: "megapixel",
		});
		const { models: cached } = await resolveProviderModels(cachedOptions, "offline");
		expect(cached.find(model => model.id === megapixelBilled)?.cost.image).toEqual({
			output: 0.08,
			unit: "megapixel",
		});
	});
});

it("preserves discovered chat rows when the image endpoint fails", async () => {
	const { options } = host({
		[images]: new Error("image endpoint unavailable"),
		[chat]: [chatRow("openrouter/auto")],
	});
	const models = await options.fetchDynamicModels?.();
	expect(models?.map(row => [row.id, row.api])).toEqual([["openrouter/auto", "openrouter"]]);
});

it("keeps zero-limit decision rows with unknown limits through manager resolution", async () => {
	const id = "respan/span-01-lite";
	const { options } = host({
		[decisions]: [metered(id, "decisions", 0, 0, "0")],
		[chat]: [chatRow("openrouter/auto")],
	});
	const { models } = await resolveProviderModels({ ...options, staticModels: [], cacheDbPath: ":memory:" }, "online");
	expect(models.find(model => model.id === id)).toMatchObject({
		api: "openrouter-decisions",
		kind: "judge",
		contextWindow: null,
		maxTokens: null,
	});
});

it("uses the keyed chat roster, but keeps bundled chat rows on chat endpoint failure", async () => {
	const roster = host({ [chat]: [chatRow("openrouter/auto")] }, "sk-or-test");
	const live = await resolveProviderModels({ ...roster.options, cacheDbPath: ":memory:" }, "online");
	expect(live.models.filter(model => modelKind(model) === "chat").map(model => model.id)).toEqual(["openrouter/auto"]);

	const partial = host({ [chat]: new Error("chat endpoint unavailable"), [images]: [imageRow(imageOnly)] });
	const { models } = await resolveProviderModels({ ...partial.options, cacheDbPath: ":memory:" }, "online");
	expect(models.find(model => model.id === "openai/gpt-5.5")?.api).toBe("openrouter");
	expect(models.find(model => model.id === imageOnly)?.api).toBe("openrouter-images");
});

it("clears stale price charges and fallback costs when the live OpenRouter row has no price", async () => {
	const id = "openrouter/auto";
	const existing = buildModel({
		id,
		name: "Stale OpenRouter model",
		api: "openrouter",
		provider: "openrouter",
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 5, output: 10, cacheRead: 0, cacheWrite: 0 },
		priceCharges: [{ key: "stale", amount: 1, unit: "request" }],
		contextWindow: 1000,
		maxTokens: 100,
	});
	const { options } = host({ [chat]: [chatRow(id)] });
	const { models } = await resolveProviderModels(
		{ ...options, staticModels: [existing], cacheDbPath: ":memory:" },
		"online",
	);
	const merged = models.find(model => model.id === id);
	expect(merged?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	expect(merged?.priceCharges).toBeUndefined();
});

it("replaces a fallback image card whose billing unit differs from discovery", async () => {
	const id = "img/unit-mismatch";
	const existing = buildModel({
		id,
		name: id,
		api: "openrouter-images",
		provider: "openrouter",
		baseUrl,
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, image: { input: 0.008, unit: "image" } },
		contextWindow: 1000,
		maxTokens: 100,
	});
	const { options } = host({
		[chat]: [chatRow("openrouter/auto")],
		[images]: [imageRow(id)],
		[`${images}/${id}/endpoints`]: imageEndpoints([{ billable: "output_image", unit: "megapixel", cost_usd: 0.03 }]),
	});
	const { models } = await resolveProviderModels(
		{ ...options, staticModels: [existing], cacheDbPath: ":memory:" },
		"online",
	);
	expect(models.find(model => model.id === id)?.cost.image).toEqual({ output: 0.03, unit: "megapixel" });
});

it("skips price probes when chat discovery fails", async () => {
	const { options, requests } = host({
		[chat]: new Error("chat unavailable"),
		[images]: [imageRow(imageOnly)],
		[`${images}/${imageOnly}/endpoints`]: imageEndpoints([
			{ billable: "output_image", unit: "image", cost_usd: 0.02 },
		]),
	});
	expect(await options.fetchDynamicModels?.()).toBeNull();
	expect(requests.some(url => url.endsWith("/endpoints"))).toBe(false);
});

it("bounds slow best-effort price probes", async () => {
	const { options } = host({
		[chat]: [chatRow("openrouter/auto")],
		[images]: [imageRow(imageOnly)],
		[`${images}/${imageOnly}/endpoints`]: () => Promise.withResolvers<Response>().promise,
	});
	const started = performance.now();
	const models = await options.fetchDynamicModels?.();
	expect(models?.some(model => model.id === imageOnly)).toBe(true);
	expect(performance.now() - started).toBeLessThan(5_000);
});

it("never serves one key's cached roster to another key", async () => {
	await withTempDir(async dir => {
		const cacheDbPath = path.join(dir, "models.db");
		const chatIds = async (key: string | undefined, ids: string[]) => {
			const { options } = host({ [chat]: ids.map(id => chatRow(id)) }, key);
			const { models } = await resolveProviderModels(
				{ ...options, staticModels: [], cacheDbPath },
				"online-if-uncached",
			);
			return models
				.filter(model => modelKind(model) === "chat")
				.map(model => model.id)
				.sort();
		};
		const publicIds = ["a/one", "b/two", "c/three"];
		expect(await chatIds(undefined, publicIds)).toEqual(publicIds);
		expect(await chatIds("sk-or-narrow", ["a/one"])).toEqual(["a/one"]);
		expect(await chatIds("sk-or-wide", ["a/one", "b/two"])).toEqual(["a/one", "b/two"]);
		expect(await chatIds("sk-or-narrow", publicIds)).toEqual(["a/one"]);
	});
});
