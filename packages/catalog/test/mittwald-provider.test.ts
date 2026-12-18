import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { mittwaldModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const BASE_URL = "https://llm.aihosting.mittwald.de/v1";

interface RosterRow {
	id: string;
	mode?: string | number | null;
	max_input_tokens?: number;
	max_output_tokens?: number;
}

function rosterFetch(rows: RosterRow[], calls?: Array<{ url: string; authorization: string | null }>): FetchImpl {
	return async (input, init) => {
		calls?.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
		return new Response(JSON.stringify({ object: "list", data: rows.map(row => ({ object: "model", ...row })) }), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	};
}

let tempDir: string | undefined;

async function discover(rows: RosterRow[], calls?: Array<{ url: string; authorization: string | null }>) {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mittwald-"));
	const { models } = await resolveProviderModels(
		{
			...mittwaldModelManagerOptions({ apiKey: "mw-key", fetch: rosterFetch(rows, calls) }),
			cacheDbPath: path.join(tempDir, "models.db"),
		},
		"online",
	);
	return models;
}

afterEach(async () => {
	if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
	tempDir = undefined;
});

describe("mittwald AI Hosting provider", () => {
	test("resolving without a key makes no transport call and falls back to the bundled seed", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mittwald-"));
		const calls: Array<{ url: string; authorization: string | null }> = [];
		const options = mittwaldModelManagerOptions({ fetch: rosterFetch([], calls) });
		expect(options.fetchDynamicModels).toBeUndefined();
		const { models } = await resolveProviderModels(
			{ ...options, cacheDbPath: path.join(tempDir, "models.db") },
			"online",
		);
		expect(calls).toEqual([]);
		expect(models.map(model => model.id)).toContain("DeepSeek-V4.1-Flash-1214");
	});

	test("discovery keeps only chat rows, drops GLM-OCR, and sends the bearer key", async () => {
		const calls: Array<{ url: string; authorization: string | null }> = [];
		const models = await discover(
			[
				{ id: "DeepSeek-V4.1-Flash-1214", mode: "chat", max_input_tokens: 1048576, max_output_tokens: 262144 },
				{ id: "Qwen3-Embedding-8B", mode: "embedding", max_input_tokens: 32768, max_output_tokens: 32768 },
				{ id: "GLM-OCR", mode: "chat", max_input_tokens: 32768, max_output_tokens: 8192 },
				{ id: "some-reranker", mode: "rerank" },
				{ id: "some-decider", mode: "decisions" },
				{ id: "whisper-like", mode: "audio_transcription" },
				{ id: "no-mode-row", max_input_tokens: 8192, max_output_tokens: 8192 },
				{ id: "null-mode-row", mode: null },
				{ id: "numeric-mode-row", mode: 1 },
			],
			calls,
		);
		expect(calls).toEqual([{ url: `${BASE_URL}/models`, authorization: "Bearer mw-key" }]);
		expect(models.map(model => model.id)).toEqual(["DeepSeek-V4.1-Flash-1214"]);
	});

	test("a model new to mittwald needs no code change: live limits, reasoning and tools default on", async () => {
		const models = await discover([
			{ id: "Brand-New-Model-1", mode: "chat", max_input_tokens: 100000, max_output_tokens: 120000 },
		]);
		const model = models.find(row => row.id === "Brand-New-Model-1");
		expect(model).toBeDefined();
		expect(model?.provider).toBe("mittwald");
		expect(model?.api).toBe("openai-completions");
		expect(model?.baseUrl).toBe(BASE_URL);
		expect(model?.contextWindow).toBe(100000);
		// Unknown ids get at most half the window, so the default budget leaves room for input.
		expect(model?.maxTokens).toBe(50000);
		expect(model?.reasoning).toBe(true);
		expect(model?.input).toEqual(["text"]);
		expect(model?.supportsTools).not.toBe(false);
	});

	test("the 131072 output ceiling comes from the rules and applies to the resolved model", async () => {
		const models = await discover([
			{ id: "DeepSeek-V4.1-Flash-1214", mode: "chat", max_input_tokens: 1048576, max_output_tokens: 262144 },
			{ id: "Unseeded-Big", mode: "chat", max_input_tokens: 1048576, max_output_tokens: 262144 },
		]);
		expect(models.find(row => row.id === "DeepSeek-V4.1-Flash-1214")?.maxTokens).toBe(131072);
		expect(models.find(row => row.id === "Unseeded-Big")?.maxTokens).toBe(131072);
	});

	test("a missing max_output_tokens still keeps the budget inside the reported window", async () => {
		const models = await discover([
			{ id: "gpt-oss-120b", mode: "chat", max_input_tokens: 16384 },
			{ id: "Unseeded-Small", mode: "chat", max_input_tokens: 16384 },
		]);
		// The seed budget (32768) would exceed this window; it is bounded to half of it.
		expect(models.find(row => row.id === "gpt-oss-120b")?.maxTokens).toBe(8192);
		expect(models.find(row => row.id === "Unseeded-Small")?.maxTokens).toBeNull();
	});

	test("known ids keep the reviewed capabilities from the seed", async () => {
		const models = await discover([
			{ id: "DeepSeek-V4.1-Flash-1214", mode: "chat", max_input_tokens: 1048576, max_output_tokens: 262144 },
			{ id: "Ministral-3-14B-Instruct-2512", mode: "chat", max_input_tokens: 262144, max_output_tokens: 32768 },
		]);
		const deepseek = models.find(row => row.id === "DeepSeek-V4.1-Flash-1214");
		expect(deepseek?.input).toEqual(["text", "image"]);
		expect(deepseek?.reasoning).toBe(true);
		const ministral = models.find(row => row.id === "Ministral-3-14B-Instruct-2512");
		expect(ministral?.reasoning).toBe(false);
	});

	test("the bundled seed is the offline fallback and excludes retired or non-chat ids", () => {
		const ids = getBundledModels("mittwald").map(model => model.id);
		expect(ids).toContain("DeepSeek-V4.1-Flash-1214");
		expect(ids).not.toContain("GLM-OCR");
		expect(ids.some(id => /embedding/i.test(id))).toBe(false);
	});

	test("a roster discovered against one endpoint or key is never served for another", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mittwald-"));
		const cacheDbPath = path.join(tempDir, "shared.db");
		const row = (id: string): RosterRow => ({ id, mode: "chat", max_input_tokens: 100000, max_output_tokens: 8000 });
		const first = await resolveProviderModels(
			{ ...mittwaldModelManagerOptions({ apiKey: "key-a", fetch: rosterFetch([row("Model-A")]) }), cacheDbPath },
			"online",
		);
		expect(first.models.map(model => model.id)).toEqual(["Model-A"]);

		const otherKeyCalls: Array<{ url: string; authorization: string | null }> = [];
		const otherKey = await resolveProviderModels(
			{
				...mittwaldModelManagerOptions({ apiKey: "key-b", fetch: rosterFetch([row("Model-B")], otherKeyCalls) }),
				cacheDbPath,
			},
			"online-if-uncached",
		);
		expect(otherKeyCalls).toHaveLength(1);
		expect(otherKey.models.map(model => model.id)).toEqual(["Model-B"]);

		const otherEndpointCalls: Array<{ url: string; authorization: string | null }> = [];
		const otherEndpoint = await resolveProviderModels(
			{
				...mittwaldModelManagerOptions({
					apiKey: "key-a",
					baseUrl: "https://gateway.example.test/v1",
					fetch: rosterFetch([row("Model-C")], otherEndpointCalls),
				}),
				cacheDbPath,
			},
			"online-if-uncached",
		);
		expect(otherEndpointCalls).toEqual([
			{ url: "https://gateway.example.test/v1/models", authorization: "Bearer key-a" },
		]);
		expect(otherEndpoint.models.map(model => model.id)).toEqual(["Model-C"]);
	});
});
