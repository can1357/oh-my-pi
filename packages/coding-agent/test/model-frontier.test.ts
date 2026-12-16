import { describe, expect, test } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	buildBrowserItems,
	type ModelBrowserItem,
	type ModelBrowserRoleInfo,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/model-browser";
import {
	frontierChart,
	frontierModels,
	frontierPoints,
	frontierPointIds,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/model-frontier";

interface Spec {
	name?: string;
	input?: number;
	output?: number;
	int?: number;
	tps?: number;
}

/** A model at `provider/id` (the provider is the text before the first `/`). */
function model(selector: string, spec: Spec = {}): Model {
	const slash = selector.indexOf("/");
	const id = selector.slice(slash + 1);
	const built = buildModel({
		id,
		name: spec.name ?? id,
		api: "ollama-chat",
		provider: selector.slice(0, slash),
		baseUrl: "https://example.com",
		reasoning: false,
		input: ["text"],
		cost: { input: spec.input ?? 0, output: spec.output ?? 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 1024,
	});
	built.int = spec.int ?? null;
	built.tps = spec.tps ?? null;
	return built;
}

function items(...models: Model[]): ModelBrowserItem[] {
	return buildBrowserItems(models);
}

describe("frontierModels", () => {
	test("one model reached through several providers is one point", () => {
		const opus = { input: 5, output: 25, int: 70 };
		const [point, ...rest] = frontierModels(
			items(
				model("openrouter/anthropic/claude-opus-4.5", { ...opus, name: "Anthropic: Claude Opus 4.5", tps: 60 }),
				model("amazon-bedrock/global.anthropic.claude-opus-4-5-20251101-v1:0", {
					...opus,
					name: "claude-opus-4-5",
				}),
				model("anthropic/claude-opus-4-5", { ...opus, name: "Claude Opus 4.5", tps: 50 }),
			),
		);
		expect(rest).toEqual([]);
		expect(point).toMatchObject({
			// Anthropic ranks first in the built-in provider order.
			id: "anthropic/claude-opus-4-5",
			name: "Claude Opus 4.5",
			family: "Claude",
			price: 10,
			int: 70,
			// The preferred route's speed, not the fastest reseller's.
			tps: 50,
		});
		expect(point!.routes).toHaveLength(3);
		expect(point!.providers).toHaveLength(3);
	});

	test("the configured provider order picks the preferred route", () => {
		const [point] = frontierModels(
			items(
				model("anthropic/claude-opus-4-5", { input: 5, output: 25, int: 70 }),
				model("openrouter/anthropic/claude-opus-4.5", { input: 5, output: 25, int: 70 }),
			),
			{ providerOrder: ["openrouter"] },
		);
		expect(point!.id).toBe("openrouter/anthropic/claude-opus-4.5");
	});

	test("the point's Int and t/s are the preferred route's, else the next scored route's", () => {
		const fable = { input: 5, output: 25 };
		const [point] = frontierModels(
			items(
				model("openrouter/anthropic/claude-fable-5.1", { ...fable, int: 65.7, tps: 66 }),
				model("anthropic/claude-fable-5-1", { ...fable, int: 49.3 }),
				model("kilo/anthropic/claude-fable-5.1", { ...fable, int: 49.3, tps: 89 }),
			),
			{ providerOrder: ["anthropic", "kilo"] },
		);
		expect(point).toMatchObject({ id: "anthropic/claude-fable-5-1", int: 49.3, tps: 89 });
	});

	test("distinct models sharing a prefix stay apart", () => {
		const points = frontierModels(
			items(
				model("openai/gpt-5.5", { input: 1.25, output: 10, int: 60 }),
				model("openai/gpt-5.5-pro", { input: 15, output: 120, int: 66 }),
			),
		);
		expect(points.map(point => point.id)).toEqual(["openai/gpt-5.5", "openai/gpt-5.5-pro"]);
		expect(points.map(point => point.name)).toEqual(["GPT-5.5", "GPT-5.5 Pro"]);
	});

	test("effort and thinking variants collapse into their model", () => {
		const points = frontierModels(
			items(
				model("openai/gpt-5.5-xhigh", { input: 1.25, output: 10, int: 68, name: "GPT-5.5 (xhigh)" }),
				model("openai/gpt-5.5-low", { input: 1.25, output: 10, int: 55 }),
				model("openai/gpt-5.5", { input: 1.25, output: 10, int: 60, name: "GPT-5.5" }),
				model("vercel-ai-gateway/glm-4.6-thinking", { input: 0.6, output: 2.2, int: 50 }),
				model("zai/glm-4.6", { input: 0.6, output: 2.2, int: 48 }),
			),
		);
		expect(points.map(point => [point.id, point.int])).toEqual([
			// The plain row is preferred over a variant of the same provider.
			["openai/gpt-5.5", 60],
			["zai/glm-4.6", 48],
		]);
		expect(points[0]!.name).toBe("GPT-5.5");
	});

	test("host dialects of one model fold", () => {
		const price = { input: 1, output: 1, int: 50 };
		const keys = (...selectors: string[]) =>
			frontierModels(items(...selectors.map(selector => model(selector, price)))).map(point => point.key);
		expect(keys("google-vertex/claude-opus-4-8@default", "anthropic/claude-opus-4-8")).toEqual(["claude-opus-4-8"]);
		expect(keys("amazon-bedrock/us.deepseek.r1-v1:0", "deepinfra/deepseek-ai/deepseek-r1")).toEqual(["deepseek-r1"]);
		expect(keys("relay/deepseek-v4-pro-20260423-thinking", "deepseek/deepseek-v4-pro")).toEqual(["deepseek-v4-pro"]);
		expect(keys("openrouter/openai/gpt-5.5:batch", "openai/gpt-5.5")).toEqual(["gpt-5-5"]);
		expect(keys("openrouter/qwen/qwen4-35b-a3b:tee", "openrouter/qwen/qwen4-35b-a3b")).toEqual(["qwen4-35b-a3b"]);
		expect(keys("chutes/Qwen/Qwen3.8-27B-TEE", "openrouter/qwen/qwen3.8-27b")).toEqual(["qwen3-8-27b"]);
		expect(
			keys(
				"google-vertex/deepseek-ai/deepseek-v4.1-flash-1017-maas",
				"deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1017",
			),
		).toEqual(["deepseek-v4-1-flash"]);
		// The taxonomy reads `kimi-k2-thinking` as K2's thinking variant on some hosts only: it folds on every host.
		expect(keys("openrouter/moonshotai/kimi-k2-thinking", "moonshot/kimi-k2-thinking")).toEqual(["kimi-k2"]);
		// Snapshots fold, version-numbered siblings do not.
		expect(keys("x/deepseek-v3", "x/deepseek-v4")).toEqual(["deepseek-v3", "deepseek-v4"]);
		// A reference-only marker outside the frontier-fold set names a distinct model.
		expect(keys("perplexity/sonar-pro-search", "perplexity/sonar-pro")).toEqual(["sonar-pro-search", "sonar-pro"]);
	});

	test("models without a priced route or an Int are left out; a free route borrows the list price", () => {
		const points = frontierModels(
			items(
				model("openai-codex/gpt-5.5", { int: 60 }),
				model("openrouter/openai/gpt-5.5", { input: 1.25, output: 10, int: 60 }),
				model("github-copilot/claude-sonnet-4-5", { int: 62 }),
				model("openai/gpt-4.1", { input: 2, output: 8 }),
			),
		);
		expect(points).toHaveLength(1);
		expect(points[0]).toMatchObject({ id: "openai-codex/gpt-5.5", price: 3.4375 });
	});

	test("the list price is what most routes charge", () => {
		const [point] = frontierModels(
			items(
				model("relay-a/deepseek-ai/deepseek-v4-flash", { input: 0.1, output: 0.4, int: 50 }),
				model("relay-b/deepseek/deepseek-v4-flash", { input: 0.2, output: 0.8, int: 50 }),
				model("relay-c/deepseek-v4-flash-0731", { input: 0.2, output: 0.8, int: 50 }),
			),
		);
		expect(point!.price).toBeCloseTo(0.35);
	});
});

test("the frontier distinguishes its blended list price from plan usage", () => {
	const [point] = frontierPoints(frontierModels(items(model("relay/demo", { input: 2, output: 10, int: 50 }))));
	expect(point!.x).toBe(4);
	expect(point!.title).toContain("$4/M list");
	expect(point!.title).toContain("3:1 input/output");
	expect(point!.title).toContain("not plan usage");
});

test("families past the chart's colors join Other, largest families first", () => {
	// Eleven families: `f0` has three models, `f1` two, the rest one each.
	const specs = [0, 0, 0, 1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
	const models = specs.map((family, index) => ({
		key: `m${index}`,
		id: `p/m${index}`,
		name: `M${index}`,
		family: `f${family}`,
		price: 1,
		int: 50,
		providers: ["p"],
		routes: [`p/m${index}`],
	}));
	const groups = frontierPoints(models).map(point => point.group);
	expect(groups).toEqual(["f0", "f0", "f0", "f1", "f1", "f10", "f2", "f3", "f4", "f5", "f6", "f7", "Other", "Other"]);
	expect(new Set(groups).size).toBe(10);
	// A role holder leads as Assigned and takes a color from the families, so groups still fit the palette.
	const roles = new Map([["p/m5", { assigned: ["default"], auto: [] }]]);
	const withRole = frontierPoints(models, roles).map(point => point.group);
	expect(withRole[0]).toBe("Assigned");
	expect(new Set(withRole).size).toBe(10);
});

test("frontierPointIds maps any route of a model to its point", () => {
	const points = frontierModels(
		items(
			model("anthropic/claude-opus-4-5", { input: 5, output: 25, int: 70 }),
			model("openrouter/anthropic/claude-opus-4.5", { input: 5, output: 25, int: 70 }),
		),
	);
	const ids = frontierPointIds(points);
	expect(ids.get("openrouter/anthropic/claude-opus-4.5")).toBe("anthropic/claude-opus-4-5");
	expect(ids.get("openai/gpt-5.5")).toBeUndefined();
});

test("frontierChart colors a model holding a configured role through any route; auto roles stay in the tooltip", () => {
	const opusDirect = model("anthropic/claude-opus-4-5", { input: 5, output: 25, int: 70 });
	const opusRouter = model("openrouter/anthropic/claude-opus-4.5", { input: 5, output: 25, int: 70 });
	const haiku = model("anthropic/claude-haiku-4-5", { input: 1, output: 5, int: 40 });
	const info = (name: string, hidden = false): ModelBrowserRoleInfo => ({
		name,
		hidden,
		section: "chat",
		accepts: () => true,
	});
	const roleInfo: Record<string, ModelBrowserRoleInfo> = {
		default: info("Default"),
		slow: info("Slow"),
		smol: info("Smol"),
		secret: info("Secret", true),
	};
	const { points } = frontierChart(
		items(opusDirect, opusRouter, haiku),
		{ modelPerf: new Map(), modelProviderOrder: [], getRoleInfo: role => roleInfo[role]! },
		{
			default: { model: opusDirect, thinkingLevel: ThinkingLevel.High, autoSelected: false },
			slow: { model: opusRouter, thinkingLevel: ThinkingLevel.High, autoSelected: false },
			secret: { model: opusDirect, thinkingLevel: ThinkingLevel.High, autoSelected: false },
			smol: { model: haiku, thinkingLevel: ThinkingLevel.Low, autoSelected: true },
		},
	);
	const opus = points.find(point => point.id === "anthropic/claude-opus-4-5")!;
	// A configured role holder leads in the role group (the chart's first color); the tooltip names its roles.
	expect(points[0]).toBe(opus);
	expect(opus.group).toBe("Assigned");
	expect(opus.title).toContain("role default, slow");
	expect(opus.title).not.toContain("secret");
	const cheap = points.find(point => point.id === "anthropic/claude-haiku-4-5")!;
	// Only an auto-selected role: the family keeps the dot, the role shows in the tooltip.
	expect(cheap.group).not.toBe("Assigned");
	expect(cheap.title).toContain("auto smol");
});
