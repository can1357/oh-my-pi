import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { providerEntry } from "@oh-my-pi/pi-catalog/compat/providers";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { subqModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch, withTempDir } from "./helpers/ucatalog2";

const SAVANT_LADDER = [Effort.Low, Effort.High, Effort.Max];
const SAVANT = {
	contextWindow: 4_000_000,
	maxTokens: 128_000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	input: ["text", "image"],
	reasoning: true,
	thinking: {
		mode: "effort" as const,
		efforts: SAVANT_LADDER,
		defaultLevel: Effort.High,
		requiresEffort: true,
	},
	compat: {
		maxTokensField: "max_tokens",
		reasoningContentField: "reasoning",
		supportsReasoningEffort: true,
		supportsSamplingParams: false,
	},
};

describe("SubQ provider support", () => {
	test("bundles Savant chat and Snap judge rows with SubQ wire constraints", () => {
		const bundled = getBundledModels("subq");
		const byId = new Map(bundled.map(model => [model.id, model]));

		for (const id of ["subq-savant-1.4", "subq-savant-latest"]) {
			expect(byId.get(id)).toMatchObject(SAVANT);
		}

		for (const id of ["subq-snap-1.3", "subq-snap-latest"]) {
			const snap = byId.get(id);
			expect(snap).toMatchObject({
				api: "typesafe",
				baseUrl: "https://api.subq.ai",
				kind: "judge",
				reasoning: false,
				input: ["text", "image"],
				cost: { input: 0.04, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 384_000,
				supportsTools: false,
			});
		}

		expect(providerEntry("subq")?.skipCrossProviderReferenceFills).toBe(true);
		expect(providerEntry("subq")?.defaultModel).toBe("subq-savant-1.4");
	});

	test("discovery keeps Savant chat ids, drops Snap, and merges seed limits", async () => {
		const { fetch, calls } = listFetch([
			{ id: "subq-savant-1.4" },
			{ id: "subq-savant-latest" },
			{ id: "subq-snap-1.3" },
			{ id: "subq-snap-latest" },
		]);
		const models = await discoverById(subqModelManagerOptions({ apiKey: "subq-key", fetch }));

		expect(calls).toMatchObject([{ url: "https://api.subq.ai/v1/models", authorization: "Bearer subq-key" }]);
		expect([...models.keys()].sort()).toEqual(["subq-savant-1.4", "subq-savant-latest"]);
		expect(models.get("subq-savant-1.4")).toMatchObject({
			...SAVANT,
			api: "openai-completions",
			baseUrl: "https://api.subq.ai/v1",
		});
	});

	test("authoritative discovery prunes a retired Savant id from the manager roster", async () => {
		const bundled = getBundledModels("subq");
		const chat = bundled.filter(model => model.api === "openai-completions");
		const { fetch } = listFetch(chat.filter(model => model.id !== "subq-savant-1.4").map(model => ({ id: model.id })));
		await withTempDir(async dir => {
			const options = {
				...subqModelManagerOptions({ apiKey: "subq-key", fetch }),
				staticModels: chat,
				cacheDbPath: path.join(dir, "models.db"),
			};
			expect(options.dynamicModelsAuthoritative).toBe(true);
			const result = await resolveProviderModels(options, "online");
			const ids = result.models.map(model => model.id);
			expect(ids).not.toContain("subq-savant-1.4");
			expect(ids).toContain("subq-savant-latest");
			expect(result.stale).toBe(false);
		});
	});
});
