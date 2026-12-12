import { expect, it } from "bun:test";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import {
	MODELS_DEV_PROVIDER_DESCRIPTORS,
	mapModelsDevToModels,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { applyGeneratedModelPolicies } from "../scripts/generated-policies";

const base = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High];
const extended = [...base, Effort.XHigh];
const allowed = [
	["grok-4.5", base],
	["grok-4.6", extended],
	["grok-4.20-multi-agent-beta-latest", extended],
] as const;
const excluded = [
	["grok-code-fast-1", true],
	["grok-build-0.1", true],
	["grok-4.20-0309-reasoning", true],
	["grok-2", false],
] as const;
const effortMap = { minimal: "low" };

it("maps paid xAI to Responses and preserves only the wire-supported effort dials through generation", () => {
	const rows = Object.fromEntries([
		...allowed.map(([id]) => [id, { tool_call: true, reasoning: true }]),
		...excluded.map(([id, reasoning]) => [id, { tool_call: true, reasoning }]),
	]);
	const mapped = mapModelsDevToModels({ xai: { models: rows } }, MODELS_DEV_PROVIDER_DESCRIPTORS).filter(
		model => model.provider === "xai",
	);
	const get = (id: string) => {
		const model = mapped.find(candidate => candidate.id === id);
		if (!model) throw new Error(`xAI mapper dropped ${id}`);
		return model;
	};
	for (const [id, reasoning] of excluded) {
		const model = get(id);
		expect(model).toMatchObject({
			api: "openai-responses",
			reasoning,
			compat: { supportsReasoningEffort: false, omitReasoningEffort: true },
		});
		expect(model.compat).not.toHaveProperty("reasoningEffortMap");
	}
	for (const [id] of allowed) {
		expect(get(id)).toMatchObject({
			api: "openai-responses",
			compat: { supportsReasoningEffort: true, omitReasoningEffort: false },
		});
	}

	// The old Completions snapshot had an effort dial even for off-allowlist rows.
	get("grok-code-fast-1").thinking = { mode: "effort", efforts: base };
	applyGeneratedModelPolicies(mapped);
	for (const [id, efforts] of allowed) {
		const model = get(id);
		expect(model.thinking).toEqual({ mode: "effort", efforts, effortMap });
		expect(model.compat).toMatchObject({ supportsReasoningEffort: true, reasoningEffortMap: effortMap });
		if (efforts === extended) expect(model.compat).not.toMatchObject({ reasoningEffortMap: { xhigh: "high" } });
	}
	for (const [id, reasoning] of excluded) {
		const model = get(id);
		expect(model.reasoning).toBe(reasoning);
		expect(model.thinking).toBeUndefined();
	}
});
