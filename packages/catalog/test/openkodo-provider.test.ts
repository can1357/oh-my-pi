import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { openkodoModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl, ModelSpec } from "@oh-my-pi/pi-catalog/types";

const BASE_URL = "https://api.openkodo.ai/v1";
const SEED_ID = "deepseek-v4.1-flash-1214";

function spec(id: string, overrides: Partial<ModelSpec<"openai-completions">> = {}): ModelSpec<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "openkodo",
		baseUrl: BASE_URL,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
		...overrides,
	};
}

/** Captured `/v1/models` row shapes: chat rows advertise `tools`, image/video rows do not. */
const CHAT_PARAMETERS = [
	"stream",
	"max_tokens",
	"temperature",
	"top_p",
	"tools",
	"tool_choice",
	"response_format",
	"reasoning",
	"reasoning_effort",
];
const MEDIA_PARAMETERS = ["stream", "max_tokens", "temperature", "top_p"];

const ROSTER_ROWS = [
	{
		id: SEED_ID,
		name: "DeepSeek V4.1 Flash 1214",
		context_length: 1_000_000,
		max_completion_tokens: 65_536,
		architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
		reasoning: { supported: true, efforts: ["none", "low", "high", "max"] },
		reasoning_efforts: ["none", "low", "high", "max"],
		supported_parameters: CHAT_PARAMETERS,
	},
	{
		id: "deepseek-v4-pro-0813",
		name: "DeepSeek V4 Pro 0813",
		context_length: 1_000_000,
		max_completion_tokens: 131_072,
		architecture: { input_modalities: ["text"], output_modalities: ["text"] },
		reasoning: { supported: true, efforts: ["none", "low", "high", "max"] },
		reasoning_efforts: ["none", "low", "high", "max"],
		supported_parameters: CHAT_PARAMETERS,
	},
	{
		id: "glm-5.3",
		name: "GLM-5.3",
		context_length: 1_000_000,
		max_completion_tokens: 131_072,
		architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
		reasoning: { supported: true, efforts: ["low", "medium", "high"] },
		reasoning_efforts: ["low", "medium", "high"],
		supported_parameters: CHAT_PARAMETERS,
	},
	{
		id: "kling-3.0",
		name: "Kling 3.0",
		context_length: 1_000_000,
		architecture: { input_modalities: ["text"], output_modalities: ["text"] },
		supported_parameters: MEDIA_PARAMETERS,
	},
	{
		id: "qwen-image-3.0",
		name: "Qwen Image 3.0",
		context_length: 1_000_000,
		architecture: { input_modalities: ["text"], output_modalities: ["text"] },
		supported_parameters: MEDIA_PARAMETERS,
	},
	{
		id: "wan3.0-video",
		name: "Wan 3.0 Video",
		context_length: 1_000_000,
		architecture: { input_modalities: ["text"], output_modalities: ["text"] },
		supported_parameters: MEDIA_PARAMETERS,
	},
];

function rosterFetch(calls?: Array<{ url: string; authorization: string | null }>): FetchImpl {
	return (async (input: string | URL | Request, init?: RequestInit) => {
		calls?.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
		return Response.json({ object: "list", data: ROSTER_ROWS });
	}) as FetchImpl;
}

let tempDir: string | undefined;

afterEach(async () => {
	if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
	tempDir = undefined;
});

describe("OpenKodo provider support", () => {
	test("deepseek-v4.1-flash-1214 resolves Flash 4.1 with the low/high/max ladder, high default, none off switch, and images", () => {
		const model = buildModel(spec(SEED_ID, { reasoning: true, input: ["text", "image"] }));
		expect(model.identity).toMatchObject({ class: "deepseek", family: "flash", revision: "4.1.0" });
		expect(model.reasoning).toBe(true);
		expect(model.thinking?.mode).toBe("effort");
		expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(model.thinking?.defaultLevel).toBe(Effort.High);
		expect(model.thinking?.requiresEffort).not.toBe(true);
		expect(model.compat?.reasoningDisableMode).toBe("none-effort");
		expect(model.compat?.stripImageInput).not.toBe(true);
		expect(model.input).toContain("image");
	});

	test("the bundled seed row carries the default's metadata, price, ladder, and off switch", () => {
		const seeded = getBundledModels("openkodo").find(model => model.id === SEED_ID);
		expect(seeded).toMatchObject({
			name: "DeepSeek V4.1 Flash 1214",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 65_536,
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.High, Effort.Max], defaultLevel: Effort.High },
			compat: { reasoningDisableMode: "none-effort" },
		});
	});

	test("live discovery keeps chat rows, drops image/video SKUs, maps row metadata, and preserves the seed price", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-openkodo-"));
		const calls: Array<{ url: string; authorization: string | null }> = [];
		const { models } = await resolveProviderModels(
			{
				...openkodoModelManagerOptions({ apiKey: "ok_live_test", fetch: rosterFetch(calls) }),
				cacheDbPath: path.join(tempDir, "models.db"),
			},
			"online",
		);

		expect(calls).toEqual([{ url: `${BASE_URL}/models`, authorization: "Bearer ok_live_test" }]);
		expect(models.map(model => model.id)).toEqual(["deepseek-v4.1-flash-1214", "deepseek-v4-pro-0813", "glm-5.3"]);

		const bundled = getBundledModels("openkodo").find(model => model.id === SEED_ID);
		const deepseek = models.find(model => model.id === SEED_ID);
		expect(bundled).toBeDefined();
		expect(deepseek?.name).toBe(bundled?.name);
		expect(deepseek?.cost).toEqual(bundled?.cost);
		expect(deepseek?.contextWindow).toBe(1_000_000);
		expect(deepseek?.maxTokens).toBe(65_536);
		expect(deepseek?.input).toEqual(["text", "image"]);
		expect(deepseek?.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(deepseek?.thinking?.defaultLevel).toBe(Effort.High);
		expect(deepseek?.thinking?.requiresEffort).toBe(false);
		expect(deepseek?.compat?.reasoningDisableMode).toBe("none-effort");
		expect(deepseek?.compat?.supportsReasoningEffort).toBe(true);

		// No bundled reference: row metadata still maps verbatim, while the wire
		// keeps `requiresEffort` because `none` is absent from the advertised ladder.
		const glm = models.find(model => model.id === "glm-5.3");
		expect(glm).toMatchObject({
			name: "GLM-5.3",
			contextWindow: 1_000_000,
			maxTokens: 131_072,
			input: ["text", "image"],
			thinking: {
				mode: "effort",
				efforts: [Effort.Low, Effort.Medium, Effort.High],
				defaultLevel: Effort.Low,
				requiresEffort: true,
			},
			compat: { supportsReasoningEffort: true },
		});
		expect(glm?.compat?.reasoningDisableMode).not.toBe("none-effort");
		expect(glm?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

		// The endpoint's modality list is authoritative, so the text-only Pro row
		// stays text-only while its DeepSeek family ladder and `none` switch apply.
		const pro = models.find(model => model.id === "deepseek-v4-pro-0813");
		expect(pro).toMatchObject({
			reasoning: true,
			input: ["text"],
			thinking: {
				mode: "effort",
				efforts: [Effort.Low, Effort.High, Effort.Max],
				defaultLevel: Effort.Low,
				requiresEffort: false,
			},
			compat: { reasoningDisableMode: "none-effort", supportsReasoningEffort: true },
		});
	});

	test("a row advertising off without none still requires effort and keeps no none off switch", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-openkodo-"));
		const fetch: FetchImpl = async () =>
			Response.json({
				object: "list",
				data: [
					{
						id: "off-only-chat",
						name: "Off Only Chat",
						context_length: 1_000_000,
						max_completion_tokens: 65_536,
						architecture: { input_modalities: ["text"], output_modalities: ["text"] },
						reasoning: { supported: true, efforts: ["off", "low", "high"] },
						reasoning_efforts: ["off", "low", "high"],
						supported_parameters: CHAT_PARAMETERS,
					},
				],
			});
		const { models } = await resolveProviderModels(
			{
				...openkodoModelManagerOptions({ apiKey: "ok_live_test", fetch }),
				cacheDbPath: path.join(tempDir, "models.db"),
			},
			"online",
		);
		expect(models[0]).toMatchObject({
			reasoning: true,
			input: ["text"],
			thinking: {
				mode: "effort",
				efforts: [Effort.Low, Effort.High],
				requiresEffort: true,
			},
			compat: { supportsReasoningEffort: true },
		});
		expect(models[0]?.compat?.reasoningDisableMode).not.toBe("none-effort");
	});

	test("a second OpenKodo key never reads the first key's cached roster", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-openkodo-"));
		const cacheDbPath = path.join(tempDir, "shared.db");
		const keyA = await resolveProviderModels(
			{ ...openkodoModelManagerOptions({ apiKey: "key-a", fetch: rosterFetch() }), cacheDbPath },
			"online",
		);
		expect(keyA.models.map(model => model.id)).toEqual([
			"deepseek-v4.1-flash-1214",
			"deepseek-v4-pro-0813",
			"glm-5.3",
		]);

		const calls: Array<{ url: string; authorization: string | null }> = [];
		const keyB = await resolveProviderModels(
			{
				...openkodoModelManagerOptions({
					apiKey: "key-b",
					fetch: (async (input: string | URL | Request, init?: RequestInit) => {
						calls?.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
						return Response.json({
							object: "list",
							data: [
								{
									id: "muse-ember-1.1",
									name: "Muse Ember 1.1",
									context_length: 1_048_576,
									max_completion_tokens: 524_288,
									architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
									reasoning: {
										supported: true,
										efforts: ["minimal", "low", "medium", "high", "xhigh", "max"],
									},
									reasoning_efforts: ["minimal", "low", "medium", "high", "xhigh", "max"],
									supported_parameters: CHAT_PARAMETERS,
								},
							],
						});
					}) as FetchImpl,
				}),
				cacheDbPath,
			},
			"online-if-uncached",
		);
		expect(calls).toEqual([{ url: `${BASE_URL}/models`, authorization: "Bearer key-b" }]);
		expect(keyB.models.map(model => model.id)).toEqual(["muse-ember-1.1"]);
	});
});
