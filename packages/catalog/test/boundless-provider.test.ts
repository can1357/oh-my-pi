import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { boundlessModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const BASE_URL = "https://api.inference.boundless.network/v1";
const DEEPSEEK = "deepseek/deepseek-v4.1-flash-1017";
const GLM = "z-ai/glm-5.3";
const QWEN = "qwen/qwen4-35b-a3b";

const row = (id: string, values?: string[], always_reasons = false, pricing = { input: 0.5, output: 2 }) => ({
	id,
	object: "model",
	created: 1677610602,
	owned_by: "Test",
	context_length: 1048576,
	pricing,
	...(values && { reasoning: { parameter: "reasoning_effort", values, always_reasons } }),
});
const info = (model_name: string, supports_vision: boolean, supports_function_calling = true) => ({
	model_name,
	model_info: { supports_vision, supports_function_calling, cache_read_input_token_cost: 2.5e-8 },
});

function gatewayFetch(models: unknown[], infos: unknown[] | number, calls?: string[]): FetchImpl {
	return (async (input: string | URL | Request, init?: RequestInit) => {
		calls?.push(`${String(input)} ${new Headers(init?.headers).get("authorization")}`);
		if (String(input).endsWith("/model/info")) {
			return typeof infos === "number" ? new Response("{}", { status: infos }) : Response.json({ data: infos });
		}
		return Response.json({ object: "list", data: models });
	}) as FetchImpl;
}

let tempDir: string | undefined;

afterEach(async () => {
	if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
	tempDir = undefined;
});

async function discover(fetch: FetchImpl, apiKey = "key-a", strategy: "online" | "online-if-uncached" = "online") {
	tempDir ??= await fs.mkdtemp(path.join(os.tmpdir(), "omp-boundless-"));
	const { models } = await resolveProviderModels(
		{ ...boundlessModelManagerOptions({ apiKey, fetch }), cacheDbPath: path.join(tempDir, "models.db") },
		strategy,
	);
	return models;
}

describe("Boundless provider support", () => {
	test("the key's roster replaces the seed, with live prices, vision and cached price", async () => {
		const calls: string[] = [];
		const models = await discover(
			gatewayFetch(
				[row(DEEPSEEK, ["none", "low", "medium", "high", "minimal", "xhigh", "max"]), row("acme/private")],
				[info(DEEPSEEK, true), info("acme/private", true)],
				calls,
			),
		);
		expect(calls.sort()).toEqual([`${BASE_URL}/model/info Bearer key-a`, `${BASE_URL}/models Bearer key-a`]);
		expect(models.map(model => model.id).sort()).toEqual(["acme/private", DEEPSEEK]);
		const deepseek = models.find(model => model.id === DEEPSEEK)!;
		expect(deepseek.name).toBe("DeepSeek V4.1 Flash 1017");
		expect(deepseek.cost).toMatchObject({ input: 0.5, output: 2 });
		expect(deepseek.cost.cacheRead).toBeCloseTo(0.025);
		expect(deepseek.maxTokens).toBe(128_000);
		expect(models.find(model => model.id === "acme/private")?.input).toEqual(["text", "image"]);
	});

	test("efforts and the off switch come from the row", async () => {
		const models = await discover(
			gatewayFetch(
				[
					row(DEEPSEEK, ["none", "low", "medium", "high"]),
					row(GLM, ["low", "medium", "high", "max"], true),
					row("thinkingmachines/inkling-2-mini", ["none", "low", "high"], true),
				],
				404,
			),
		);
		const byId = new Map(models.map(model => [model.id, model]));
		expect(byId.get(DEEPSEEK)?.thinking).toMatchObject({
			efforts: [Effort.Low, Effort.Medium, Effort.High],
			defaultLevel: Effort.High,
			requiresEffort: false,
		});
		expect(byId.get(DEEPSEEK)?.compat?.reasoningDisableMode).toBe("none-effort");
		expect(byId.get(GLM)?.thinking).toMatchObject({
			efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.Max],
			requiresEffort: true,
		});
		const inkling = byId.get("thinkingmachines/inkling-2-mini");
		expect(inkling?.thinking?.requiresEffort).toBe(true);
		expect(inkling?.compat?.reasoningDisableMode).not.toBe("none-effort");
	});

	test("bare duplicates and tool-less rows are dropped, bare private ids stay", async () => {
		const models = await discover(
			gatewayFetch(
				[row("glm-5.3"), row(GLM), row("team-model"), row("convaiinnovations/laya")],
				[info("convaiinnovations/laya", false, false)],
			),
		);
		expect(models.map(model => model.id).sort()).toEqual(["team-model", GLM]);
	});

	test("Qwen takes reasoning_effort instead of enable_thinking", () => {
		const { compat: _compat, ...qwen } = getBundledModels("boundless").find(model => model.id === QWEN)!;
		expect(buildModel(qwen as Parameters<typeof buildModel>[0]).compat).toMatchObject({
			thinkingFormat: "openai",
			reasoningDisableMode: "none-effort",
			supportsStore: false,
			supportsDeveloperRole: false,
		});
	});

	test("a second key never reads the first key's cached roster", async () => {
		await discover(gatewayFetch([row(DEEPSEEK)], 404));
		const models = await discover(gatewayFetch([row(GLM)], 404), "key-b", "online-if-uncached");
		expect(models.map(model => model.id)).toEqual([GLM]);
	});
});
