import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { perKeyRosterModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl, ModelSpec } from "@oh-my-pi/pi-catalog/types";

const BASE_URL = "https://api.paramhub.com/v1";
const ROSTER = ["GLM-5.2", "candid", "GLM-5.3", "kimi-k3.1-pro"];

function spec(id: string, overrides: Partial<ModelSpec<"openai-completions">> = {}): ModelSpec<"openai-completions"> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider: "paramhub",
		baseUrl: BASE_URL,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
		...overrides,
	};
}

/** The live `/v1/models` shape: bare ids, no prices or limits. */
function rosterFetch(ids: string[], calls?: Array<{ url: string; authorization: string | null }>): FetchImpl {
	return (async (input: string | URL | Request, init?: RequestInit) => {
		calls?.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
		return new Response(
			JSON.stringify({
				object: "list",
				success: true,
				data: ids.map(id => ({ id, object: "model", created: 1626777600, owned_by: "paramhub" })),
			}),
			{ status: 200, headers: { "Content-Type": "application/json" } },
		);
	}) as FetchImpl;
}

let tempDir: string | undefined;

afterEach(async () => {
	if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
	tempDir = undefined;
});

describe("ParamHub provider support", () => {
	test("the bundled rows are the four published models with their prices and limits", () => {
		const rows = Object.fromEntries(
			getBundledModels("paramhub").map(model => [
				model.id,
				[model.name, model.reasoning, model.cost, model.contextWindow, model.maxTokens],
			]),
		);
		expect(rows).toEqual({
			"kimi-k3.1-pro": [
				"Kimi K3.1 Pro",
				true,
				{ input: 1.7, output: 8.5, cacheRead: 0.17, cacheWrite: 0 },
				1048576,
				131072,
			],
			"GLM-5.3": ["GLM-5.3", true, { input: 0.91, output: 2.86, cacheRead: 0.17, cacheWrite: 0 }, 1048576, 131072],
			"GLM-5.2": ["GLM-5.2", true, { input: 0.84, output: 2.64, cacheRead: 0.16, cacheWrite: 0 }, 1048576, 131072],
			candid: ["Candid", false, { input: 0.15, output: 0.6, cacheRead: 0.03, cacheWrite: 0 }, 1048576, 131072],
		});
	});

	test("Kimi K3.1 Pro resolves as K3 revision 3.1 with the low/high/max ladder", () => {
		const model = buildModel(spec("kimi-k3.1-pro", { reasoning: true }));
		expect(model.identity).toMatchObject({ class: "kimi", family: "k3", revision: "3.1.0" });
		expect(model.thinking?.mode).toBe("effort");
		expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(model.compat?.reasoningContentField).toBe("reasoning_content");
		expect(model.compat?.requiresReasoningContentForToolCalls).toBe(true);
	});

	test("the capitalized GLM ids resolve to their revisions", () => {
		const glm53 = buildModel(spec("GLM-5.3", { reasoning: true }));
		expect(glm53.identity).toMatchObject({ class: "glm", revision: "5.3.0" });
		expect(glm53.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		const glm52 = buildModel(spec("GLM-5.2", { reasoning: true }));
		expect(glm52.identity).toMatchObject({ class: "glm", revision: "5.2.0" });
		expect(glm52.thinking?.mode).toBe("effort");
	});

	test("Candid has no thinking controls", () => {
		const model = buildModel(spec("candid"));
		expect(model.reasoning).toBe(false);
		expect(model.thinking).toBeUndefined();
	});

	test("live discovery is the key's roster and merges the published rows", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-paramhub-"));
		const calls: Array<{ url: string; authorization: string | null }> = [];
		const { models } = await resolveProviderModels(
			{
				...perKeyRosterModelManagerOptions("paramhub", { apiKey: "sk-key", fetch: rosterFetch(ROSTER, calls) }),
				cacheDbPath: path.join(tempDir, "models.db"),
			},
			"online",
		);

		expect(calls).toEqual([{ url: `${BASE_URL}/models`, authorization: "Bearer sk-key" }]);
		expect(models.map(model => model.id).sort()).toEqual([...ROSTER].sort());
		for (const bundled of getBundledModels("paramhub")) {
			const live = models.find(model => model.id === bundled.id);
			expect(live?.name).toBe(bundled.name);
			expect(live?.cost).toEqual(bundled.cost);
			expect(live?.contextWindow).toBe(bundled.contextWindow);
			expect(live?.maxTokens).toBe(bundled.maxTokens);
			expect(live?.reasoning).toBe(bundled.reasoning);
		}
	});

	test("a key limited to one model lists only that model", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-paramhub-"));
		const { models } = await resolveProviderModels(
			{
				...perKeyRosterModelManagerOptions("paramhub", { apiKey: "sk-limited", fetch: rosterFetch(["GLM-5.3"]) }),
				cacheDbPath: path.join(tempDir, "models.db"),
			},
			"online",
		);
		expect(models.map(model => model.id)).toEqual(["GLM-5.3"]);
	});

	test("a second key never reads the first key's cached roster", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-paramhub-"));
		const cacheDbPath = path.join(tempDir, "shared.db");
		const first = await resolveProviderModels(
			{
				...perKeyRosterModelManagerOptions("paramhub", { apiKey: "sk-a", fetch: rosterFetch(["GLM-5.3"]) }),
				cacheDbPath,
			},
			"online",
		);
		expect(first.models.map(model => model.id)).toEqual(["GLM-5.3"]);

		const calls: Array<{ url: string; authorization: string | null }> = [];
		const second = await resolveProviderModels(
			{
				...perKeyRosterModelManagerOptions("paramhub", {
					apiKey: "sk-b",
					fetch: rosterFetch(["kimi-k3.1-pro"], calls),
				}),
				cacheDbPath,
			},
			"online-if-uncached",
		);
		expect(calls).toEqual([{ url: `${BASE_URL}/models`, authorization: "Bearer sk-b" }]);
		expect(second.models.map(model => model.id)).toEqual(["kimi-k3.1-pro"]);
	});
});
