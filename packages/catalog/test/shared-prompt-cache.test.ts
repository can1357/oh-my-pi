import { describe, expect, test } from "bun:test";
import { compileCascade } from "../scripts/compat-compiler/compile-cascade";
import { buildModel } from "../src/build";
import { resolveCatalogPolicy } from "../src/compat/catalog-policy";
import { resolveCascadeRules } from "../src/compat/cascade";
import { getBundledModel, getBundledModels } from "../src/models";
import { museCodeModelManagerOptions } from "../src/provider-models/openai-compat";
import type { Model } from "../src/types";
import { listFetch } from "./helpers/ucatalog2";

const shared = (model: Model) => resolveCatalogPolicy(model).sharedPromptCache === true;
const label = (model: Model) => `${model.provider}/${model.id}/${model.api}`;
/** Asserts `shared` for every model, labelled so a failure names the route. */
const expectShared = (models: Model[], expected: boolean) => {
	for (const model of models) expect(shared(model), label(model)).toBe(expected);
};
const go = (id: string) => getBundledModel("opencode-go", id);
const muse = getBundledModel("muse-code", "muse-spark-1.3-contributor");

describe("task sibling prompt-cache opt-in", () => {
	test("enables the six exact Spark and Wonder models only on the Muse Code Responses route", async () => {
		const ids = ["muse-spark-1.3", "muse-wonder-1.0", "muse-wonder-full-1.0"].flatMap(id => [
			id,
			`${id}-contributor`,
		]);
		const options = museCodeModelManagerOptions({
			apiKey: "test-key",
			fetch: listFetch(ids.map(id => ({ id }))).fetch,
		});
		const models = ((await options.fetchDynamicModels?.()) ?? []).map(spec => buildModel(spec));
		expect(models.map(model => model.id).sort()).toEqual([...ids].sort());
		expectShared(models, true);
		expectShared(
			[
				{ ...muse, id: "muse-spark-1.2-contributor" },
				{ ...muse, id: "muse-spark-1.4-contributor" },
				{ ...muse, id: "muse-wonder-1.1" },
				{ ...muse, id: "muse-wonder-full-1.1-contributor" },
				{ ...muse, id: "muse-wonder-1.0", provider: "meta", providerType: undefined },
				{ ...muse, id: "muse-wonder-full-1.0-contributor", api: "openai-completions" },
				{ ...muse, provider: "meta", providerType: undefined },
				{ ...muse, provider: "custom-host", providerType: undefined },
				{ ...muse, api: "openai-completions" },
				getBundledModel("openai-codex", "gpt-6-luna"),
			],
			false,
		);
	});

	test("enables the probe-verified Go Responses and Completions lanes and no other Go or Zen route", () => {
		const responses = [
			"gpt-5.6-luna",
			"gpt-6-luna",
			"grok-4.6",
			"muse-spark-1.3-contributor",
			"muse-spark-1.2-contributor",
		];
		const completions = ["deepseek-v4-pro", "omen-alpha"];
		// Live Go discovery serves `omen-alpha` without a bundled row; the verified sibling on the same
		// Completions lane supplies the wire facts.
		const laneModel = (id: string): Model => (id === "omen-alpha" ? { ...go("deepseek-v4-pro"), id } : go(id));
		const optedIn = [...responses, ...completions].map(laneModel);
		expectShared(optedIn, true);
		// The opt-in matches the lane each id was measured on; the same id on any other wire stays off.
		expectShared(
			[
				...responses.map(id => ({ ...laneModel(id), api: "openai-completions" as const })),
				...completions.map(id => ({ ...laneModel(id), api: "openai-responses" as const })),
			],
			false,
		);
		expectShared(
			[
				// Gateway-only standard ids: only Contributor 1.3 and 1.2 were exactly lane-verified.
				{ ...go("muse-spark-1.3-contributor"), id: "muse-spark-1.3" },
				{ ...go("muse-spark-1.2-contributor"), id: "muse-spark-1.2" },
				// Zen shares the gateway family but is not opted in.
				...["claude-haiku-5-5", "kimi-k2.7-code", "muse-spark-1.3-contributor-free"].map(id =>
					getBundledModel("opencode-zen", id),
				),
				// Native Muse keeps only its six opted-in Spark and Wonder lanes.
				{ ...muse, id: "muse-spark-1.2-contributor" },
			],
			false,
		);
		// Complement sweep over every bundled Go route: the key-independent, inconsistently warmed, unproven, and
		// rejected lanes all stay off; nothing outside the opted-in set may resolve the flag.
		const optedIds = new Set(optedIn.map(model => model.id));
		for (const model of getBundledModels("opencode-go"))
			expect(shared(model), label(model)).toBe(optedIds.has(model.id));
	});

	test("honors an explicitly declared backend for custom provider names", () => {
		expect(shared({ ...muse, provider: "custom-muse", providerType: "muse-code" })).toBe(true);
		expect(shared({ ...muse, providerType: "meta" })).toBe(false);
	});

	test("allows a narrower false rule to disable sharing and rejects string booleans", () => {
		const kdl = (text: string) => compileCascade([{ file: "providers/test.kdl", text }]);
		const cascade = kdl(
			'provider "test" { shared-prompt-cache #true; models "disabled" { shared-prompt-cache #false } }',
		);
		const route = {
			provider: "test",
			api: "openai-responses",
			class: "unknown",
			model: "disabled",
			reasoning: false,
		};
		expect(resolveCascadeRules(cascade, route).catalog.sharedPromptCache).toBe(false);
		expect(() => kdl('provider "test" { shared-prompt-cache "false" }')).toThrow(
			/shared-prompt-cache.*rejects value/,
		);
	});
});

describe("catalog policy memo key", () => {
	/** Custom Go Task alias shape: unknown logical id resolved under its wire id. */
	const alias = (id: string, requestModelId: string | undefined): Model => ({
		...go("gpt-6-luna"),
		id,
		requestModelId,
	});

	test("re-resolves an alias whose projection changes requestModelId, in either prime order", () => {
		// Wire-id prime: gpt-6-luna is a verified Go Responses lane member. A compaction-style projection that
		// drops the wire id classifies as unknown, and grok-4.5 was never verified on the Responses lane.
		const wireFirst = "review-memo-alias-wire-first";
		expect(
			[alias(wireFirst, "gpt-6-luna"), alias(wireFirst, undefined), alias(wireFirst, "grok-4.5")].map(shared),
		).toEqual([true, false, false]);
		// A bare prime must not pin the answer for the later wire-id resolution.
		const bareFirst = "review-memo-alias-bare-first";
		expect([alias(bareFirst, undefined), alias(bareFirst, "gpt-6-luna")].map(shared)).toEqual([false, true]);
	});

	test("keeps native lane policy independent of requestModelId in either prime order", () => {
		// Opted member: same verdict with and without a self-naming wire id. Non-opted member: its own known
		// id wins over a wire id pointing at an opted sibling.
		expect(shared({ ...go("gpt-6-luna"), requestModelId: "gpt-6-luna" })).toBe(true);
		expect(shared(go("gpt-6-luna"))).toBe(true);
		expect(shared(go("minimax-m2.7"))).toBe(false);
		expect(shared({ ...go("minimax-m2.7"), requestModelId: "gpt-6-luna" })).toBe(false);
	});
});
