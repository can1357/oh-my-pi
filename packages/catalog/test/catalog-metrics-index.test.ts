import { describe, expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { applyCatalogMetrics, CatalogMetricsIndex } from "@oh-my-pi/pi-catalog/identity/metrics";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { spec } from "./helpers/ucatalog2";

const model = (provider: string, id: string, metrics?: { int?: number; tps?: number }): Model<Api> =>
	buildModel(spec("openai-completions", provider, id, metrics));

const scored = new CatalogMetricsIndex([
	model("anthropic", "claude-fable-5-1", { int: 65.7, tps: 66.2 }),
	model("anthropic", "claude-opus-4-1-20250805", { int: 50.2, tps: 40 }),
	model("anthropic", "claude-opus-4", { int: 44.1, tps: 42 }),
	model("openai", "gpt-5.6-sol", { int: 60.9, tps: 70.4 }),
	model("openai", "gpt-5.6-terra", { int: 56.6, tps: 97.7 }),
	model("openai", "gpt-5.5", { int: 56.3, tps: 79.4 }),
]);

describe("CatalogMetricsIndex", () => {
	test.each([
		["dot-spelled revision", "github-copilot", "claude-fable-5.1", 65.7],
		["bedrock region and vendor prefixes", "amazon-bedrock", "global.anthropic.claude-fable-5-1", 65.7],
		[
			"bedrock version suffix keeps the dated snapshot",
			"amazon-bedrock",
			"us.anthropic.claude-opus-4-1-20250805-v1:0",
			50.2,
		],
		[
			"dated snapshot never strips to a sibling revision",
			"amazon-bedrock",
			"anthropic.claude-opus-4-1-20250805-v1:0",
			50.2,
		],
		["bare id inherits its sole dated snapshot", "anthropic", "claude-opus-4-1", 50.2],
		["no sibling-revision fallback", "anthropic", "claude-opus-4-5", undefined],
		["no crossing product lines sharing a revision", "openai", "gpt-5.6-luna", undefined],
		["no crossing to a pro line", "openai", "gpt-5.5-pro", undefined],
		["mantle vendor prefix with dotted revision", "bedrock-mantle", "openai.gpt-5.5", 56.3],
		["effort lane collapses to its base id", "cursor", "claude-fable-5-1-high", 65.7],
		["namespaced gateway id", "openrouter", "openai/gpt-5.6-terra", 56.6],
	] as const)("resolves %s", (_label, provider, id, int) => {
		expect(scored.resolve(model(provider, id))?.int).toBe(int);
	});

	describe("provider aliases of a scored model", () => {
		const served = new CatalogMetricsIndex([
			model("deepinfra", "deepseek-ai/DeepSeek-V4.1-Flash-1017", { int: 32.4, tps: 159.4 }),
			model("vercel-ai-gateway", "deepseek/deepseek-v4.1-flash-1214", { int: 35 }),
			model("moonshot", "kimi-k3.1-pro", { int: 46.6, tps: 41.2 }),
			// Other hosts' `deepseek-v4-flash` is still V4 Flash and must not shadow DeepSeek's own row.
			model("fireworks", "deepseek-v4-flash", { tps: 159.3 }),
			// DeepSeek's own row carries a baked speed but no Int; its logical id supplies the score.
			model("deepseek", "deepseek-v4-flash", { tps: 159.3 }),
		]);

		test.each([
			["DeepSeek's bare Flash alias", "deepseek", "deepseek-flash", 35],
			["DeepSeek's retired V4 Flash name", "deepseek", "deepseek-v4-flash", 35],
			["DeepSeek's retired V4 Flash vision preview", "deepseek", "deepseek-v4-flash-vision-exp", 35],
			["OpenCode Go's rolling V4.1 Flash", "opencode-go", "deepseek-v4.1-flash", 35],
			["another host's V4 Flash", "opencode-go", "deepseek-v4-flash", undefined],
			["Verda's dash-spelled Flash 1017", "verda", "deepseek-4-1-flash-1017", 32.4],
			["Kimi Code's bare K3.1 Pro id", "kimi-code", "k3.1-pro", 46.6],
			["Kimi Code global's bare K3.1 Pro id", "kimi-code-global", "k3.1-pro", 46.6],
			["OpenRouter's TEE lane", "openrouter", "deepseek/deepseek-v4.1-flash-1017:tee", 32.4],
			["Chutes' TEE lane", "chutes", "deepseek-ai/DeepSeek-V4.1-Flash-1017-TEE", 32.4],
			["a Vertex AI MaaS endpoint", "google-vertex", "deepseek-ai/deepseek-v4.1-flash-1017-maas", 32.4],
			["an unreviewed host's bare Flash alias", "custom", "deepseek-flash", undefined],
		] as const)("%s", (_label, provider, id, int) => {
			expect(served.resolve(model(provider, id))?.int).toBe(int);
		});

		test("rows that share an id but not a model never fill each other, in either order", () => {
			const v41 = model("deepseek", "deepseek-v4-flash", { int: 32.4 });
			const v4 = model("fireworks", "deepseek-v4-flash", { tps: 159.3 });
			for (const rows of [
				[v4, v41],
				[v41, v4],
			]) {
				const index = new CatalogMetricsIndex(rows);
				const resolved = index.resolve(model("openrouter", "deepseek/deepseek-v4-flash"));
				expect([resolved?.int, resolved?.tps]).toEqual([undefined, 159.3]);
			}
		});
	});

	test("an incompatible first canonical key falls through to wire candidates before the logical id", () => {
		const base = model("openai", "gpt-5.5", { int: 10 });
		const logical = "gpt-5.5-logical";
		const id = "gateway/gpt-5.5:cloud";
		const query = { ...base, id, identity: { ...base.identity, logicalId: logical } };
		const index = new CatalogMetricsIndex([
			{ ...base, id: "gpt-5.5-cloud", identity: { ...base.identity, thinkingVariant: true }, int: 20 },
			{ ...base, id: logical, int: 30 },
			base,
		]);
		expect(index.resolve(query)?.int).toBe(10);
		// The same wire id's expanded keys may be reused, not its identity-specific winner.
		expect(index.resolve({ ...query, identity: { ...query.identity, thinkingVariant: true } })?.int).toBe(20);
	});

	test("an unscored class can acquire a canonical match on add; unknown still matches only by exact id", () => {
		const row = model("openai", "gpt-5.5", { int: 10 });
		const query = { ...row, id: " proxy/gpt-5.5 " };
		const index = new CatalogMetricsIndex([{ ...row, id: "opaque", identity: { class: "unknown" } }]);
		expect(index.resolve(query)).toBeUndefined();
		index.add([row]);
		expect(index.resolve(query)?.int).toBe(10);
		expect(index.resolve({ ...row, id: "proxy/opaque", identity: { class: "unknown" } })).toBeUndefined();
		expect(index.resolve({ ...row, id: "opaque", identity: { class: "unknown" } })?.int).toBe(10);
	});

	test("an unknown row sharing a canonical key never absorbs or fills a classified row, in either order", () => {
		const classified = model("openai", "gpt-5.5", { int: 10 });
		const unknown = { ...model("custom", "GPT-5.5", { int: 5, tps: 50 }), identity: { class: "unknown" } };
		for (const rows of [
			[unknown, classified],
			[classified, unknown],
		]) {
			const resolved = new CatalogMetricsIndex(rows).resolve(model("openrouter", "openai/gpt-5.5"));
			expect([resolved?.int, resolved?.tps]).toEqual([10, undefined]);
		}
	});

	test("a dated snapshot fills only fields the bare id lacks, and two snapshots fill nothing", () => {
		const index = new CatalogMetricsIndex([
			model("deepseek", "deepseek-v4.1-flash", { tps: 204.3 }),
			model("deepinfra", "deepseek-ai/DeepSeek-V4.1-Flash-1017", { int: 32.4, tps: 159.4 }),
			model("openai", "gpt-5.5-0423", { int: 50 }),
			model("openai", "gpt-5.5-0813", { int: 56 }),
		]);
		expect(index.resolve(model("custom", "deepseek-v4.1-flash"))).toEqual({ int: 32.4, tps: 204.3 });
		// Go's wire id is undated, but its reviewed deployment is newer than the only scored snapshot.
		expect(index.resolve(model("opencode-go", "deepseek-v4.1-flash"))).toEqual({ tps: 204.3 });
		expect(index.resolve(model("openrouter", "openai/gpt-5.5"))).toBeUndefined();
		// A different revision never borrows the snapshot.
		expect(index.resolve(model("deepinfra", "deepseek-ai/DeepSeek-V4-Flash"))).toBeUndefined();
	});

	test("an explicitly dated id never inherits a different dated snapshot's metrics", () => {
		const index = new CatalogMetricsIndex([
			model("openai", "gpt-5.5-0423", { int: 50, tps: 70 }),
			model("anthropic", "claude-opus-4-1-20250805", { int: 40 }),
		]);
		expect(index.resolve(model("openai", "gpt-5.5-0813"))).toBeUndefined();
		expect(index.resolve(model("amazon-bedrock", "us.anthropic.claude-opus-4-1-20250901-v1:0"))).toBeUndefined();
		expect(index.resolve(model("amazon-bedrock", "us.anthropic.claude-opus-4-1-20250805-v1:0"))?.int).toBe(40);
		const alias = model("openai", "gpt-5.5");
		expect(index.resolve(alias)).toEqual({ int: 50, tps: 70 });
		expect(index.resolve({ ...alias, identity: { ...alias.identity, logicalId: "gpt-5.5-0813" } })).toBeUndefined();
	});

	test("exact id wins over dialect matching and merges partial rows", () => {
		const index = new CatalogMetricsIndex([
			model("a", "gpt-5.5", { int: 10 }),
			model("b", "gpt-5.5", { tps: 20 }),
			model("c", "openai/gpt-5.5", { int: 99, tps: 99 }),
		]);
		expect(index.resolve(model("d", "GPT-5.5"))).toEqual({ int: 10, tps: 20 });
	});
});

describe("applyCatalogMetrics", () => {
	test("fills only unscored models and preserves array identity when nothing changes", () => {
		const already = model("openai", "gpt-5.5", { int: 1, tps: 2 });
		const unknown = model("ollama", "lfm2.5:2.6b");
		const untouched = [already, unknown];
		expect(applyCatalogMetrics(untouched, scored)).toBe(untouched);

		const filled = applyCatalogMetrics([already, model("openai-codex", "gpt-5.6-terra")], scored);
		expect(filled[0]).toBe(already);
		expect(filled[1].int).toBe(56.6);
		expect(filled[1].tps).toBe(97.7);
	});
});
