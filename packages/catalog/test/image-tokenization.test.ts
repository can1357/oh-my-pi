import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	deliveredImageSize,
	type ImageTokenization,
	imageTokens,
	resolveImageMaxEdge,
	resolveImageTokenization,
} from "@oh-my-pi/pi-catalog/compat/image-tokenization";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import rules from "../src/compat/rules.json";
import { fixtureModel } from "./helpers/ucatalog1";

const HIRES: ImageTokenization = { regime: "anthropic-patch", verified: true, maxEdge: 2576, maxTokens: 4784 };
/** The Anthropic-wire fallback: the high-res numbers, unmeasured for the readers it prices. */
const HIRES_FALLBACK: ImageTokenization = { regime: "anthropic-patch", maxEdge: 2576, maxTokens: 4784 };
const STANDARD: ImageTokenization = { regime: "anthropic-patch", maxEdge: 1568, maxTokens: 1568 };
/** GPT-5.5's sizing; `auto` sizes like `original`. */
const GPT_PATCH: ImageTokenization = {
	regime: "openai-patch",
	multiplier: 1.2,
	auto: "original",
	low: { maxEdge: 512 },
	high: { maxEdge: 2048, patchBudget: 2500 },
	original: { maxEdge: 6000, patchBudget: 10_000 },
};

/** DeepSeek V4.1 Flash's vision config: 14px patches merged 3×3, 1,024-token cap, 544² floor. */
const DEEPSEEK_PATCH: ImageTokenization = {
	regime: "deepseek-patch",
	verified: true,
	patchSize: 14,
	downsample: 3,
	maxTokens: 1024,
	minPixels: 295_936,
};

function ruleFor(provider: string, id: string): ImageTokenization {
	const rule = resolveImageTokenization({ provider, id });
	if (!rule) throw new Error(`no image rule for ${provider}/${id}`);
	return rule;
}

describe("resolveImageTokenization", () => {
	it.each([
		["claude-opus-4-6", STANDARD],
		["claude-3-5-sonnet-20241022", STANDARD],
		["claude-opus-45", STANDARD],
		["claude-opus-47", HIRES],
		["claude-sonnet-46", { ...STANDARD, verified: true }],
		["claude-opus-4-7", HIRES],
		["claude-opus-latest", HIRES],
		["claude-sonnet-latest", HIRES],
		["claude-fable-latest", HIRES],
		["claude-mythos-preview", HIRES],
	])("selects the image tier for %s", (id, rule) => {
		expect(resolveImageTokenization({ provider: "anthropic", id })).toEqual(rule);
	});

	it("resolves Claude lineage before the gateway or cloud wire fallback", () => {
		for (const [provider, id, api, expected] of [
			["openrouter", "anthropic/claude-opus-4.6", "openai-completions", STANDARD],
			["openrouter", "anthropic/claude-sonnet-4.6", "openai-completions", { ...STANDARD, verified: true }],
			["amazon-bedrock", "us.anthropic.claude-opus-4-7-v1:0", "bedrock-converse-stream", HIRES],
			["google-vertex", "claude-fable-5@20250929", "google-vertex", HIRES],
		] as const)
			expect(resolveImageTokenization({ provider, api, id })).toEqual(expected);
		for (const [provider, id] of [
			["openrouter", "~anthropic/claude-opus-latest"],
			["kilo", "~anthropic/claude-sonnet-latest"],
			["nanogpt", "anthropic/claude-opus-latest"],
		] as const)
			expect(resolveImageTokenization(getBundledModel(provider, id))).toEqual(HIRES);
	});

	it.each([
		["gpt-6-astra", true],
		["gpt-6.1-sol", true],
		["gpt-5.6-luna", true],
		["gpt-5.5", true],
		["gpt-daybreak-blue-latest", true],
		["gpt-5.3-codex", undefined],
		["gpt-6.2-sol", true],
		["gpt-6.2-astra", true],
		["gpt-6.3-astra", true],
		["gpt-6.3-sol", undefined],
		["gpt-7-luna", undefined],
	])("prices Codex %s with 32px patches without claiming unmeasured models are verified", (id, verified) => {
		const rule = ruleFor("openai-codex", id);
		expect(rule).toMatchObject({ regime: "openai-patch", multiplier: 1.2 });
		expect(rule.verified).toBe(verified);
		expect(imageTokens(rule, { width: 1568, height: 1562 }, "original")).toBe(2882);
	});

	it("distinguishes the measured Devin Gemini and xAI Grok rates from the default rules", () => {
		expect(ruleFor("google", "gemini-3.8-flash")).toEqual({ regime: "fixed", tokens: 1120 });
		for (const id of [
			"gemini-3-5-flash",
			"gemini-3-8-flash",
			"gemini-4-carbon",
			"gemini-4-neon-xhigh",
			"gemini-4-argon-low",
		]) {
			expect(ruleFor("devin", id)).toEqual({ regime: "fixed", verified: true, tokens: 1089 });
		}
		expect(ruleFor("devin", "gemini-3-6-flash")).toEqual({ regime: "fixed", tokens: 1120 });
		for (const [provider, id] of [
			["xai-oauth", "grok-4.6"],
			["xai", "grok-4.20-0309-reasoning"],
		] as const) {
			const rule = ruleFor(provider, id);
			expect(rule.verified).toBe(true);
			expect(imageTokens(rule, { width: 1568, height: 1562 }, "original")).toBe(2442);
			expect(imageTokens(rule, { width: 2048, height: 2048 }, "original")).toBe(2442);
		}
		expect(resolveImageTokenization(getBundledModel("xai-oauth", "grok-4.5"))).toEqual(GPT_PATCH);
	});

	it("verifies the Google AI Ultra Interactions rate only for bundled models on google-interactions", () => {
		for (const id of ["gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon", "gemini-3.5-flash-lite"]) {
			expect(resolveImageTokenization(getBundledModel("google-ai-ultra", id))).toEqual({
				regime: "fixed",
				verified: true,
				tokens: 1089,
			});
		}
		expect(
			resolveImageTokenization({ provider: "google-ai-ultra", api: "google-generative-ai", id: "gemini-4-neon" }),
		).toEqual({ regime: "fixed", tokens: 1120 });
		expect(
			resolveImageTokenization({ provider: "google-ai-ultra", api: "google-interactions", id: "gemini-4-argon" }),
		).toEqual({ regime: "fixed", tokens: 1120 });
	});

	it.each([
		["gpt-6-astra", 4096, 512, "high", 2458],
		["gpt-6-astra", 4096, 4096, "original", 19_661],
		["gpt-5.5", 4096, 4096, "original", 12_000],
		["gpt-5.6-sol", 4096, 512, "high", 615],
		["gpt-5.4-mini", 1932, 1920, "auto", 2940],
		["gpt-5.4-mini", 1932, 1920, "original", 4392],
	] as const)("sizes %s (%dx%d) at %s", (id, width, height, detail, tokens) => {
		expect(imageTokens(ruleFor("openai", id), { width, height }, detail)).toBe(tokens);
	});

	it("falls back to the wire for unruled models, not when lineage already supplies a rule", () => {
		for (const api of [
			"openai-completions",
			"openai-responses",
			"openai-codex-responses",
			"azure-openai-responses",
		]) {
			expect(resolveImageTokenization({ api, provider: "openrouter", id: "moonshotai/kimi-k2.6" })).toEqual(
				GPT_PATCH,
			);
		}
		for (const api of ["google-generative-ai", "google-vertex"]) {
			expect(resolveImageTokenization({ api, id: "gemini-2.5-pro" })).toEqual({ regime: "fixed", tokens: 1120 });
		}
		for (const api of ["anthropic-messages", "bedrock-converse-stream", "openrouter", "ollama-chat"]) {
			expect(resolveImageTokenization({ api, id: "qwen/qwen3-vl" })).toEqual(HIRES_FALLBACK);
		}
		expect(resolveImageTokenization({ api: "anthropic-messages", id: "gemini-3.5-flash" })).toEqual({
			regime: "fixed",
			tokens: 1120,
		});
		expect(resolveImageTokenization({ api: "some-future-api", id: "qwen/qwen3-vl" })).toBeUndefined();
		expect(resolveImageTokenization({ provider: "google", id: "gemini-2.5-pro" })).toBeUndefined();
		expect(resolveImageTokenization({ provider: "openai", id: "gpt-5.1-codex-max" })).toBeUndefined();
	});

	it("uses built identity and recognizes separator-collapsed pre-GPT-5.6 revisions", () => {
		const model = buildModel(fixtureModel("claude-opus-4-6", "anthropic-messages", "anthropic"));
		expect(resolveImageTokenization(model)).toEqual(STANDARD);
		expect(resolveImageTokenization({ ...model, identity: { ...model.identity, revision: "4.7.0" } })).toEqual(HIRES);
		// `openai-gpt-55` drops the dot: it reads as GPT-5.5, not revision 55.
		expect(resolveImageTokenization(getBundledModel("venice", "openai-gpt-55"))).toEqual(
			resolveImageTokenization(getBundledModel("openai", "gpt-5.5")),
		);
		expect(getBundledModel("venice", "openai-gpt-55").identity?.revision).toBe("5.5.0");
		expect(getBundledModel("venice", "claude-opus-45").identity?.revision).toBe("4.5.0");
	});

	it("uses the DeepSeek V4.1 Flash vision config, but not on unmeasured later or retired foreign rows", () => {
		for (const [provider, id] of [
			["openrouter", "deepseek/deepseek-v4.1-flash-1017"],
			["deepseek", "deepseek-flash"],
			["deepseek", "deepseek-v4-flash-vision-exp"],
			["fireworks", "deepseek-v4.1-flash"],
			["together", "deepseek-ai/DeepSeek-V4.1-Flash"],
		] as const)
			expect(resolveImageTokenization(getBundledModel(provider, id))).toEqual(DEEPSEEK_PATCH);
		expect(resolveImageTokenization(getBundledModel("openrouter", "deepseek/deepseek-v4-flash-vision-exp"))).toEqual(
			HIRES_FALLBACK,
		);
		expect(
			resolveImageTokenization({ provider: "fireworks", api: "openai-completions", id: "deepseek-v4.2-flash" }),
		).toEqual(GPT_PATCH);
	});
});

describe("imageTokens", () => {
	it.each([
		[1568, 1562, "original", 2882],
		[1932, 1920, "original", 4392],
		[1932, 1920, "auto", 4392],
		[1932, 1920, "high", 2940],
		[1932, 1920, "low", 308],
		[1024, 1024, "high", 1229],
		[2048, 2048, "high", 3000],
		[4096, 512, "original", 2458],
	] as const)("prices GPT %dx%d at %s", (width, height, detail, tokens) => {
		expect(imageTokens(GPT_PATCH, { width, height }, detail)).toBe(tokens);
	});

	it.each([
		[HIRES, 200, 100, 8 * 4],
		[HIRES, 4000, 4000, 69 * 69],
		[HIRES, 1932, 1920, 4761],
		[STANDARD, 1932, 1920, 40 * 39],
		[STANDARD, 1568, 1568, 39 * 39],
		[STANDARD, 1075, 1520, 33 * 47],
		[STANDARD, 1920, 1080, 52 * 30],
		[STANDARD, 3000, 2999, 39 * 39],
		[STANDARD, 2999, 3000, 39 * 39],
	] as const)("prices Anthropic %p for %dx%d", (rule, width, height, tokens) => {
		expect(imageTokens(rule, { width, height })).toBe(tokens);
	});

	// Live OpenRouter billing deltas and reference processor values for extreme aspect ratios.
	it.each([
		[256, 256, 184],
		[784, 784, 382],
		[1280, 1280, 994],
		[4000, 4000, 994],
		[1568, 784, 743],
		[784, 1568, 762],
		[2576, 1716, 977],
		[3000, 1000, 992],
		[1, 8192, 1024],
		[8192, 1, 1024],
		[64, 8192, 590],
		[8192, 64, 396],
	])("prices DeepSeek Flash %dx%d", (width, height, tokens) => {
		expect(imageTokens(DEEPSEEK_PATCH, { width, height })).toBe(tokens);
	});
});

describe("deliveredImageSize", () => {
	it.each([
		[STANDARD, 1075, 1520, undefined, 924, 1307],
		[STANDARD, 1920, 1080, undefined, 1456, 819],
		[HIRES, 1920, 1080, undefined, 1920, 1080],
		[GPT_PATCH, 2048, 2048, "high", 1600, 1600],
		[GPT_PATCH, 2048, 2048, "low", 512, 512],
		[GPT_PATCH, 2048, 2048, "auto", 2048, 2048],
		[DEEPSEEK_PATCH, 256, 256, undefined, 544, 544],
		[DEEPSEEK_PATCH, 4000, 4000, undefined, 1302, 1302],
	] as const)("delivers %p for %dx%d at %s and does not resize or rebill it", (rule, width, height, detail, w, h) => {
		const size = { width, height };
		const delivered = { width: w, height: h };
		expect(deliveredImageSize(rule, size, detail)).toEqual(delivered);
		expect(deliveredImageSize(rule, delivered, detail)).toEqual(delivered);
		expect(imageTokens(rule, delivered, detail)).toBe(imageTokens(rule, size, detail));
	});

	it("bills fixed tokens without delivering a resized pixel grid", () => {
		const rule: ImageTokenization = { regime: "fixed", tokens: 1120 };
		const size = { width: 2048, height: 2048 };
		expect(deliveredImageSize(rule, size)).toBeUndefined();
		expect(imageTokens(rule, size)).toBe(1120);
	});
});

function isPositiveNumber(value: unknown): boolean {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** Why a compiled `image-tokenization` payload cannot be priced, or [] when it can. */
function payloadProblems(payload: unknown): string[] {
	if (!isRecord(payload)) return ["not an object"];
	const problems: string[] = [];
	const requirePositive = (record: Record<string, unknown>, field: string, path: string) => {
		if (!isPositiveNumber(record[field])) problems.push(`${path}${field} is not a positive number`);
	};
	switch (payload.regime) {
		case "fixed":
			requirePositive(payload, "tokens", "");
			break;
		case "anthropic-patch":
			requirePositive(payload, "maxEdge", "");
			requirePositive(payload, "maxTokens", "");
			break;
		case "deepseek-patch":
			for (const field of ["patchSize", "downsample", "maxTokens", "minPixels"]) requirePositive(payload, field, "");
			break;
		case "openai-patch":
			requirePositive(payload, "multiplier", "");
			if (payload.auto !== "high" && payload.auto !== "original") problems.push("auto is not high or original");
			for (const level of ["low", "high", "original"]) {
				const sizing = payload[level];
				if (!isRecord(sizing)) {
					problems.push(`${level} is not an object`);
					continue;
				}
				requirePositive(sizing, "maxEdge", `${level}.`);
				if (sizing.patchBudget !== undefined) requirePositive(sizing, "patchBudget", `${level}.`);
			}
			break;
		default:
			problems.push(`unknown regime ${String(payload.regime)}`);
	}
	return problems;
}

describe("compiled image-tokenization payloads", () => {
	it("carry every field their regime prices with", () => {
		const offenders: string[] = [];
		let checked = 0;
		for (const rule of rules.cascade.rules) {
			const catalog: Record<string, unknown> | undefined = rule.catalog;
			if (catalog?.imageTokenization === undefined) continue;
			checked++;
			for (const problem of payloadProblems(catalog.imageTokenization)) offenders.push(`${rule.source}: ${problem}`);
		}
		expect(checked).toBeGreaterThan(0);
		expect(offenders).toEqual([]);
	});
});

it.each([
	["cursor", "claude-opus-5-high", 1024],
	["cursor", "gpt-5.4-nano", 1024],
	["cursor", "default", 1024],
	["cursor", "gemini-3.7-flash", undefined],
	["cursor", "composer-2.5", undefined],
	["anthropic", "claude-opus-5-5", undefined],
	["openai-codex", "gpt-6.1-sol", undefined],
] as const)("reports the edge limit on %s/%s", (provider, id, limit) => {
	expect(resolveImageMaxEdge(getBundledModel(provider, id))).toBe(limit);
	if (provider === "cursor" && id !== "default") {
		expect(resolveImageMaxEdge({ provider, id })).toBe(limit);
		expect(resolveImageMaxEdge({ api: "cursor-agent", id })).toBe(limit);
	}
});
