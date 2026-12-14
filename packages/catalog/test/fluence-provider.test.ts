import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { buildModel } from "../src/build";
import { toPiNativeModelSpec } from "../src/discovery/pi-native";
import { resolveProviderModels } from "../src/model-manager";
import { toModelSpec } from "../src/provider-models/bundled-references";
import { fluenceModelManagerOptions } from "../src/provider-models/openai-compat";

const ROSTER = {
	object: "list",
	data: [
		{
			id: "deepseek/deepseek-v4.1-flash",
			name: "DeepSeek: DeepSeek V4.1 Flash",
			protocols: ["chat/completions", "responses"],
			protocol_limits: { "chat/completions": { context_length: 1048576, max_output_tokens: 384000 } },
			pricing: { input: "0.065", output: "0.018", cache_read: "0.007", cache_write: "0.065" },
			pricing_tiers: [],
			tools: true,
			reasoning: true,
		},
		{
			id: "google/gemini-2.5-pro",
			protocols: ["chat/completions"],
			protocol_limits: { "chat/completions": { context_length: 1048576, max_output_tokens: 65536 } },
			pricing: { input: "1.18", output: "9.45", cache_read: "1.18", cache_write: "1.18" },
			pricing_tiers: [
				{
					above_input_tokens: 200000,
					pricing: { input: "1.389", output: "11.112", cache_read: "1.389", cache_write: "1.389" },
				},
			],
		},
		{ id: "vendor/decision-only", protocols: ["systemone"] },
	],
};

function listFetch(data: object[]) {
	const seen: string[] = [];
	const fetchImpl = Object.assign(
		async (input: string | URL | Request) => {
			seen.push(String(input));
			return Response.json({ object: "list", data });
		},
		{ preconnect: fetch.preconnect },
	);
	return { fetch: fetchImpl, seen };
}

describe("Fluence discovery", () => {
	test("maps live limits, prices and capabilities, and skips non-chat rows", async () => {
		const { fetch, seen } = listFetch(ROSTER.data);

		const models = await fluenceModelManagerOptions({ apiKey: "test-key", fetch }).fetchDynamicModels?.();

		expect(seen).toEqual(["https://api.fluence.cloud/v1/models"]);
		expect(models?.map(model => model.id).sort()).toEqual(["deepseek/deepseek-v4.1-flash", "google/gemini-2.5-pro"]);
		expect(models?.find(model => model.id === "deepseek/deepseek-v4.1-flash")).toMatchObject({
			provider: "fluence",
			api: "openai-completions",
			baseUrl: "https://api.fluence.cloud/v1",
			contextWindow: 1048576,
			maxTokens: 384000,
			reasoning: true,
			supportsTools: true,
			cost: { input: 0.065, output: 0.018, cacheRead: 0.007, cacheWrite: 0.065 },
		});
	});

	test("fills 70% of the reported window, once however often the row is rebuilt", async () => {
		const { fetch } = listFetch([
			{
				id: "vendor/output-as-wide-as-window",
				protocols: ["chat/completions"],
				protocol_limits: { "chat/completions": { context_length: 131072, max_output_tokens: 131072 } },
			},
		]);

		const [spec] = (await fluenceModelManagerOptions({ apiKey: "test-key", fetch }).fetchDynamicModels?.()) ?? [];
		const built = buildModel(spec!);
		const rebuilt = buildModel(toModelSpec(built));

		for (const model of [built, rebuilt]) {
			expect(model).toMatchObject({ contextWindow: 91750, maxTokens: 91750, advertisedContextWindow: 131072 });
		}
		// A gateway client rebuilds from the picked wire fields only.
		expect(buildModel({ ...toPiNativeModelSpec(built), baseUrl: built.baseUrl }).contextWindow).toBe(91750);
	});

	test("keeps the 70% share when a limits patch resets the window on rebuild", async () => {
		const { fetch } = listFetch([
			{
				id: "openai/gpt-5.1-codex",
				protocols: ["chat/completions"],
				protocol_limits: { "chat/completions": { context_length: 400000, max_output_tokens: 128000 } },
			},
		]);

		const [spec] = (await fluenceModelManagerOptions({ apiKey: "test-key", fetch }).fetchDynamicModels?.()) ?? [];
		const built = buildModel(spec!);
		const rebuilt = buildModel(toModelSpec(built));
		const overGateway = buildModel({ ...toPiNativeModelSpec(built), baseUrl: built.baseUrl });

		// The OpenAI class rule caps Codex at 272000; the share applies to that cap.
		for (const model of [built, rebuilt, overGateway]) {
			expect(model).toMatchObject({ contextWindow: 190400, advertisedContextWindow: 272000 });
		}
	});

	test("prices requests above a tier threshold at the tier's rates", async () => {
		const { fetch } = listFetch(ROSTER.data);

		const models = await fluenceModelManagerOptions({ apiKey: "test-key", fetch }).fetchDynamicModels?.();

		expect(models?.find(model => model.id === "google/gemini-2.5-pro")?.cost.longContext).toEqual({
			inputThreshold: 200000,
			input: 1.389,
			output: 11.112,
			cacheRead: 1.389,
			cacheWrite: 1.389,
		});
	});

	test("keeps Qwen reasoning models on the fields Fluence accepts", async () => {
		const { fetch } = listFetch([{ id: "qwen/qwen3.5-flash", protocols: ["chat/completions"], reasoning: true }]);

		const [spec] = (await fluenceModelManagerOptions({ apiKey: "test-key", fetch }).fetchDynamicModels?.()) ?? [];
		const { compat } = buildModel(spec!);

		// The Qwen default sends `enable_thinking`, which Fluence answers with a 400.
		expect(compat).toMatchObject({ thinkingFormat: "openai" });
		expect(compat).not.toMatchObject({ reasoningDisableMode: "qwen-enable-thinking-false" });
	});

	test("refetches a warm cache, and never serves one key's roster to another", async () => {
		using dir = TempDir.createSync("@fluence-cache-");
		const cacheDbPath = path.join(dir.path(), "models.db");
		const resolve = async (apiKey: string, data: object[]) => {
			const { fetch } = listFetch(data);
			const options = { ...fluenceModelManagerOptions({ apiKey, fetch }), cacheDbPath };
			const result = await resolveProviderModels(options, "online-if-uncached");
			return result.models.map(model => model.id).sort();
		};

		expect(await resolve("key-a", ROSTER.data)).toEqual(["deepseek/deepseek-v4.1-flash", "google/gemini-2.5-pro"]);
		// Same key, warm cache: the newer roster wins.
		expect(await resolve("key-a", ROSTER.data.slice(0, 1))).toEqual(["deepseek/deepseek-v4.1-flash"]);
		const offline = async (apiKey: string) => {
			const options = { ...fluenceModelManagerOptions({ apiKey }), cacheDbPath };
			return (await resolveProviderModels(options, "offline")).models.map(model => model.id);
		};
		expect(await offline("key-a")).toEqual(["deepseek/deepseek-v4.1-flash"]);
		expect(await offline("key-b")).toEqual([]);
	});
});
