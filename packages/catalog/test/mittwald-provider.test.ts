import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import { providerEntry } from "@oh-my-pi/pi-catalog/compat/providers";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { mittwaldModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const BASE_URL = "https://llm.aihosting.mittwald.de/v1";

interface RosterRow {
	id: string;
	mode?: string;
	max_input_tokens?: number;
	max_output_tokens?: number;
}

function rosterFetch(rows: RosterRow[], calls?: Array<{ url: string; authorization: string | null }>): FetchImpl {
	return (async (input: string | URL | Request, init?: RequestInit) => {
		calls?.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
		return new Response(JSON.stringify({ object: "list", data: rows.map(row => ({ object: "model", ...row })) }), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	}) as FetchImpl;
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
	test("is a catalog provider with an API-key login that validates against /models", () => {
		expect(providerEntry("mittwald")?.defaultModel).toBe("DeepSeek-V4.1-Flash-1214");
		const auth = authPolicyFor("mittwald");
		expect(auth?.name).toBe("mittwald AI Hosting");
		expect(auth?.login?.kind).toBe("api-key");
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

	test("output budget is capped at 131072 even when the endpoint allows more", async () => {
		const models = await discover([
			{ id: "DeepSeek-V4.1-Flash-1214", mode: "chat", max_input_tokens: 1048576, max_output_tokens: 262144 },
		]);
		expect(models[0]?.contextWindow).toBe(1048576);
		expect(models[0]?.maxTokens).toBe(131072);
	});

	test("known ids keep their reviewed output budget when the endpoint reports the whole window", async () => {
		// Live values as served: max_output_tokens equals the context window for these ids.
		const models = await discover([
			{ id: "gpt-oss-120b", mode: "chat", max_input_tokens: 131072, max_output_tokens: 131072 },
			{ id: "Ministral-3-14B-Instruct-2512", mode: "chat", max_input_tokens: 262144, max_output_tokens: 262144 },
			{ id: "Qwen3.8-27B-NVFP4", mode: "chat", max_input_tokens: 256000, max_output_tokens: 256000 },
			{ id: "Qwen4-35B-A3B-NVFP4", mode: "chat", max_input_tokens: 1048576, max_output_tokens: 262144 },
			{ id: "Qwen9-Unseeded", mode: "chat", max_input_tokens: 262144, max_output_tokens: 262144 },
		]);
		const budget = (id: string) => models.find(row => row.id === id)?.maxTokens;
		expect(budget("gpt-oss-120b")).toBe(32768);
		expect(budget("Ministral-3-14B-Instruct-2512")).toBe(32768);
		expect(budget("Qwen3.8-27B-NVFP4")).toBe(32768);
		expect(budget("Qwen4-35B-A3B-NVFP4")).toBe(131072);
		// Unseeded ids: at most 131072 and at most half the window.
		expect(budget("Qwen9-Unseeded")).toBe(131072);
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
});
