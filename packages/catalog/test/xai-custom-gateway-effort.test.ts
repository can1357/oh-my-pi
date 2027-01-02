import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";

const BASE_EFFORTS = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh];
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const XAI = "https://api.x.ai/v1";
const GATEWAY = "https://example.invalid/v1";

function spec(api: "openai-responses" | "openai-completions", baseUrl: string, extra: Partial<ModelSpec<typeof api>> = {}) {
	return {
		id: "grok",
		name: "grok",
		api,
		provider: "my-gw",
		baseUrl,
		reasoning: true,
		input: ["text"],
		cost: ZERO_COST,
		contextWindow: 200000,
		maxTokens: 32000,
		...extra,
	} as ModelSpec<typeof api>;
}

describe("custom grok gateway keeps the effort dial", () => {
	it("restores effort levels on openai-responses for a custom reasoning gateway", () => {
		const model = buildModel(spec("openai-responses", GATEWAY));
		expect(model.compat).toMatchObject({ supportsReasoningEffort: true, omitReasoningEffort: false });
		expect(getSupportedEfforts(model)).toEqual(BASE_EFFORTS);
		expect(model.thinking?.mode).toBe("effort");
	});

	it("restores effort levels on openai-completions for a custom reasoning gateway", () => {
		const model = buildModel(spec("openai-completions", GATEWAY));
		expect(model.compat).toMatchObject({ supportsReasoningEffort: true, omitReasoningEffort: false });
		expect(getSupportedEfforts(model)).toEqual(BASE_EFFORTS);
	});

	it("keeps the lineage omission on the first-party xAI host", () => {
		const model = buildModel(spec("openai-responses", XAI, { provider: "xai" }));
		expect(model.compat).toMatchObject({ supportsReasoningEffort: false, omitReasoningEffort: true });
		expect(model.thinking).toBeUndefined();
	});

	it("keeps an explicit spec compat opt-out authoritative", () => {
		const model = buildModel(spec("openai-responses", GATEWAY, { compat: { supportsReasoningEffort: false } }));
		expect(model.compat).toMatchObject({ supportsReasoningEffort: false, omitReasoningEffort: true });
		expect(model.thinking).toBeUndefined();
	});
});
