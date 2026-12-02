import { afterEach, describe, expect, test, vi } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { createModelManager } from "@oh-my-pi/pi-catalog/model-manager";
import * as modelsModule from "@oh-my-pi/pi-catalog/models";
import { yoloAutoModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { discoverById, listFetch, spec } from "./helpers/ucatalog2";

const FREE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
// Provider-wide: flat-rate, and the documented surface rejects `store` and the developer role.
const FLAT_RATE_SURFACE = { cost: FREE, compat: { supportsStore: false, supportsDeveloperRole: false } };
const discover = (data: unknown[]) =>
	discoverById(yoloAutoModelManagerOptions({ apiKey: "yolo-test-key", fetch: listFetch(data).fetch }));

afterEach(() => vi.restoreAllMocks());

describe("Yolo-Auto provider discovery", () => {
	test("discovers /v1/models with bundled and foreign references under the flat-rate surface", async () => {
		const { fetch, calls } = listFetch([{ id: "qwen3.8-27b" }, { id: "deepseek-v4-pro" }, { id: "gpt-4o" }]);
		const models = await discoverById(yoloAutoModelManagerOptions({ apiKey: "yolo-test-key", fetch }));

		expect(calls).toMatchObject([{ url: "https://yolo-auto.com/v1/models", authorization: "Bearer yolo-test-key" }]);
		// The documented wire surface flows from the bundled reference: Qwen chat-template thinking and effort steering.
		expect(models.get("qwen3.8-27b")).toMatchObject({
			provider: "yolo-auto",
			api: "openai-completions",
			baseUrl: "https://yolo-auto.com/v1",
			reasoning: true,
			input: ["text", "image"],
			cost: FREE,
			compat: { ...FLAT_RATE_SURFACE.compat, supportsReasoningEffort: true, thinkingFormat: "qwen-chat-template" },
		});
		// Other providers' bundles supply reasoning and context.
		expect(models.get("deepseek-v4-pro")).toMatchObject({
			baseUrl: "https://yolo-auto.com/v1",
			reasoning: true,
			contextWindow: 1048576,
			thinking: { efforts: [Effort.Low, Effort.High, Effort.Max] },
		});
		// gpt-4o's global reference carries OpenAI pricing and a store-capable surface; the provider constraints win.
		expect(models.get("gpt-4o")).toMatchObject(FLAT_RATE_SURFACE);
	});

	test("returns null on a rejected key and serves no dynamic models without one", async () => {
		const fetch = async () => new Response("Unauthorized", { status: 401 });
		expect(await yoloAutoModelManagerOptions({ apiKey: "yolo-bogus", fetch }).fetchDynamicModels?.()).toBeNull();
		expect(yoloAutoModelManagerOptions().fetchDynamicModels).toBeUndefined();
	});

	test("prunes the bundled id when a live catalog omits it, keeping the flat-rate surface on reference-less ids", async () => {
		// A provider-side retirement must not leave the bundled seed selectable; generic compat defaults would
		// otherwise resolve `supportsStore: true`, which the endpoint rejects.
		const manager = createModelManager(
			yoloAutoModelManagerOptions({ apiKey: "k", fetch: listFetch([{ id: "live-only" }]).fetch }),
		);
		const { models } = await manager.refresh("online");
		expect(models).toMatchObject([{ id: "live-only", ...FLAT_RATE_SURFACE }]);
		expect(models).toHaveLength(1);
	});

	test("prefers curated metadata over a stale previous bundle", async () => {
		// A credentialed `gen:models` run bakes discovery into models.json; that row must not shadow later seed
		// corrections. Simulate a stale bundle row (1M context, no template dialect).
		const original = modelsModule.getBundledModels;
		vi.spyOn(modelsModule, "getBundledModels").mockImplementation((provider =>
			provider === "yolo-auto"
				? [
						buildModel(
							spec("openai-completions", "yolo-auto", "qwen3.8-27b", {
								baseUrl: "https://yolo-auto.com/v1",
								reasoning: true,
								contextWindow: 1_000_000,
							}),
						),
					]
				: original(provider)) as typeof modelsModule.getBundledModels);
		const models = await discover([{ id: "qwen3.8-27b" }]);
		expect(models.get("qwen3.8-27b")).toMatchObject({
			contextWindow: 262144,
			compat: { thinkingFormat: "qwen-chat-template" },
		});
	});

	test("discovers qwen3.8-27b and yolo at the documented 256K deployment cap", async () => {
		// Bare ids with no limits would otherwise resolve through the global index's largest (1M) window.
		const models = await discover([{ id: "qwen3.8-27b" }, { id: "yolo" }]);
		for (const id of ["qwen3.8-27b", "yolo"]) {
			const model = buildModel(models.get(id)!);
			expect(model).toMatchObject({
				contextWindow: 262144,
				maxTokens: 131072,
				identity: { class: "qwen", revision: "3.8.0" },
				compat: {
					...FLAT_RATE_SURFACE.compat,
					supportsReasoningEffort: true,
					thinkingFormat: "qwen-chat-template",
				},
			});
			// The opaque `yolo` alias carries the Qwen tokenizer or context accounting falls back to estimates.
			expect(model.tokenizer).toBe("qwen3");
		}
	});

	test("takes each model's effort ladder from the live `thinking` field", async () => {
		const ladder = ["minimal", "low", "medium", "high", "xhigh"];
		const models = await discover([
			{ id: "yolo", context_length: 262144, thinking: ladder },
			{ id: "qwen3.8-27b", context_length: 262144, thinking: [...ladder, "turbo"] },
			{ id: "yolo-small", context_length: 262144 },
		]);
		// Unknown wire values ("turbo") are dropped, not surfaced as levels.
		for (const id of ["yolo", "qwen3.8-27b"]) {
			expect(buildModel(models.get(id)!)).toMatchObject({
				reasoning: true,
				thinking: { efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh] },
			});
		}
		// A row without `thinking` keeps its reference surface: plain `yolo-small` stays non-reasoning.
		const small = buildModel(models.get("yolo-small")!);
		expect(small.reasoning).toBe(false);
		expect(small.thinking).toBeUndefined();
	});
});
