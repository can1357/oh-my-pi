import { expect, it } from "bun:test";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import {
	fetchOpenRouterChatModels,
	openrouterModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { type FetchImpl, modelKind } from "@oh-my-pi/pi-catalog/types";
import { fixtureModel, withTempDir } from "./helpers/ucatalog1";

const baseUrl = "https://openrouter.ai/api/v1";
const images = "/images/models";
const decisions = "/models?output_modalities=decisions";
const rerank = "/models?output_modalities=rerank";
const videos = "/videos/models";
const embeddings = "/embeddings/models";
const chat = "/models";
const alias = "~typesafe/jev-latest";
const collision = "google/gemini-3-pro-image";
const imageOnly = "bytedance-seed/seedream-5-0-pro";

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

function host(routes: Record<string, object[] | Error>, apiKey?: string) {
	const requests: string[] = [];
	const fetch: FetchImpl = async input => {
		const url = String(input);
		requests.push(url);
		const rows = url.startsWith(baseUrl) ? routes[url.slice(baseUrl.length)] : undefined;
		if (rows instanceof Error) throw rows;
		return rows ? Response.json({ data: rows }) : new Response(null, { status: 404 });
	};
	return { requests, options: openrouterModelManagerOptions({ apiKey, fetch }) };
}

it("discovers endpoint-specific kinds and lets the image listing win chat id collisions", async () => {
	const judge = "typesafe/jev-1.14";
	const jev116 = "typesafe/jev-1.16";
	const types = {
		[chat]: [
			chatRow("openrouter/auto"),
			chatRow(collision),
			chatRow("fallback/modality", { modality: "text+audio+video->text" }),
			chatRow("listed/modalities", { input_modalities: ["text", "image", "audio", "video"], modality: "text" }),
			{
				...chatRow("embeddings/not-chat"),
				supported_parameters: [],
			},
		],
		[images]: [imageRow(collision), imageRow(imageOnly)],
		[decisions]: [
			metered(alias, "decisions", 32_000, 28_800, "0.000000042"),
			metered(judge, "decisions", 32_000, 28_800, "0"),
			metered(jev116, "decisions", 262_144, 235_929, "0.000000021"),
		],
		[rerank]: [metered("cohere/rerank-v3.5", "rerank", 4096, 3686, "0")],
		[videos]: [
			{
				id: "google/veo-3.1",
				supported_durations: [4, 6, 8],
				supported_resolutions: ["720p", "4K"],
				pricing_skus: { duration_seconds_with_audio: "0.40" },
			},
		],
		[embeddings]: [metered("qwen/qwen3-embedding-8b", "embeddings", 32768, null, "0.00000001")],
	};
	const { options, requests } = host(types);
	const models = await options.fetchDynamicModels?.();
	const get = (id: string) => models?.find(model => model.id === id);
	expect(requests.sort()).toEqual(
		Object.keys(types)
			.map(route => `${baseUrl}${route}`)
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
	expect(get("google/veo-3.1")).toMatchObject({
		api: "openrouter-video",
		kind: "video",
		supportsTools: false,
		input: ["text", "image"],
		contextWindow: null,
		maxTokens: null,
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
	expect(get("fallback/modality")?.input).toEqual(["text", "audio", "video"]);
	expect(get("listed/modalities")?.input).toEqual(["text", "image", "audio", "video"]);
	expect(get("embeddings/not-chat")).toBeUndefined();
	expect(models?.filter(model => model.id === collision)).toEqual([
		expect.objectContaining({
			api: "openrouter-images",
			kind: "image",
			input: ["text", "image"],
			supportsTools: false,
		}),
	]);
	expect(get(imageOnly)).toMatchObject({ api: "openrouter-images", kind: "image" });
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

it("lets a live chat row drop static audio and video inputs it no longer reports", async () => {
	const id = "vendor/omni";
	const staticRow = fixtureModel(id, "openrouter", "openrouter", {
		baseUrl,
		input: ["text", "image", "audio", "video"],
	});
	const roster = host({
		[chat]: [chatRow(id, { input_modalities: ["text", "image"], modality: "text+image->text" })],
	});
	const { models } = await resolveProviderModels(
		{ ...roster.options, staticModels: [staticRow], cacheDbPath: ":memory:" },
		"online",
	);
	expect(models.find(model => model.id === id)?.input).toEqual(["text", "image"]);
});

it("keeps a bundled reference's input when a live chat row reports no modality metadata", async () => {
	const bundled = "google/gemini-2.5-flash-lite";
	const unbundled = "vendor/no-metadata";
	const fetch: FetchImpl = async () => Response.json({ data: [chatRow(bundled, {}), chatRow(unbundled, {})] });
	const models = await fetchOpenRouterChatModels({ fetch });
	expect(models?.find(model => model.id === bundled)?.input).toEqual(["text", "image"]);
	expect(models?.find(model => model.id === unbundled)?.input).toEqual(["text"]);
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
