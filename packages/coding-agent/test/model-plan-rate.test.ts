import { afterEach, expect, setSystemTime, test } from "bun:test";
import { AuthStorage, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "../src/config/model-registry";
import {
	formatCostDetail,
	isFreeModel,
	nextPriceChange,
	pickerPrice,
	previewPrice,
} from "../src/modes/view-model/overlays/model-browser";
import { plainText } from "../src/ui/styles/panels/common";

const NOW = Date.UTC(2027, 0, 1);
const CHANGE = Date.UTC(2027, 0, 15);
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const PRICED = { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 };

afterEach(() => setSystemTime());

/** An extension provider's models: one priced and drawing twice the plan rate, one billed only by the plan. */
async function registeredModels() {
	const storage = await AuthStorage.create(":memory:");
	const registry = new ModelRegistry(storage);
	const base = {
		input: ["text" as const],
		contextWindow: 128_000,
		maxTokens: 4096,
	};
	registry.registerProvider("acme-plan", {
		baseUrl: "http://127.0.0.1:9/v1",
		apiKey: "sk-acme",
		api: "openai-completions",
		models: [
			{
				...base,
				id: "priced",
				name: "Priced",
				cost: PRICED,
				planRate: { rate: 2, changes: [{ effectiveFrom: CHANGE, rate: 1 }] },
			},
			{
				...base,
				id: "plan-only",
				name: "Plan only",
				cost: ZERO_COST,
				planRate: { rate: 0.5 },
			},
		],
	});
	const find = (id: string) => registry.getAll().find(model => model.provider === "acme-plan" && model.id === id)!;
	return { storage, priced: find("priced"), planOnly: find("plan-only") };
}

/** A model of a plan-metered provider, free unless `spec` prices it. */
function planModel(id: string, spec: Partial<ModelSpec>): Model {
	return buildModel({
		id,
		name: id,
		api: "openai-completions",
		provider: "acme-plan",
		baseUrl: "http://127.0.0.1:9/v1",
		reasoning: false,
		input: ["text"],
		cost: ZERO_COST,
		contextWindow: 128_000,
		maxTokens: 4096,
		...spec,
	});
}

test("the model picker shows an extension model's plan rate and its next dated change", async () => {
	setSystemTime(NOW);
	const { storage, priced, planOnly } = await registeredModels();
	try {
		expect(plainText(pickerPrice(priced))).toBe("$3·15 2×");
		expect(plainText(previewPrice(priced))).toBe("$3 in · $15 out per M 2× (1× from 2027-01-15)");
		expect(nextPriceChange(priced)).toBe(CHANGE);
		// No dollar price, but the plan still meters it: not free, and the multiplier carries no token unit.
		expect(plainText(pickerPrice(planOnly))).toBe("0.5×");
		expect(plainText(formatCostDetail(planOnly))).toBe("0.5×");
		expect(plainText(previewPrice(planOnly))).toBe("0.5×");
		expect(isFreeModel(planOnly)).toBe(false);

		setSystemTime(CHANGE);
		expect(plainText(pickerPrice(priced))).toBe("$3·15 1×");
	} finally {
		storage.close();
	}
});

test("a registered row replacing a bundled model keeps its plan rate", async () => {
	const bundled = getBundledModel("openai", "gpt-5.5");
	const storage = await AuthStorage.create(":memory:");
	try {
		const registry = new ModelRegistry(storage);
		registry.registerProvider("openai", {
			baseUrl: "http://127.0.0.1:9/v1",
			apiKey: "sk-acme",
			api: "openai-responses",
			models: [
				{
					id: bundled.id,
					name: bundled.name,
					input: ["text"],
					cost: PRICED,
					contextWindow: 128_000,
					maxTokens: 4096,
					planRate: { rate: 2 },
				},
			],
		});
		const row = registry.getAll().find(model => model.provider === "openai" && model.id === bundled.id)!;
		expect(plainText(pickerPrice(row))).toBe("$3·15 2×");
	} finally {
		storage.close();
	}
});

test("a declared pricing state shows the plan rate beside it and is not free while the plan meters it", () => {
	const included = planModel("included", { pricingStatus: "included", planRate: { rate: 2 } });
	expect(plainText(pickerPrice(included))).toBe("included 2×");
	expect(plainText(formatCostDetail(included))).toBe("included 2×");
	const listed = planModel("listed", { cost: PRICED, pricingStatus: "included", planRate: { rate: 2 } });
	expect(pickerPrice(listed)).toEqual([{ s: "strike", t: "$3·15" }, { t: " 2×" }]);
	const declaredFree = planModel("declared-free", { pricingStatus: "free", planRate: { rate: 2 } });
	expect(plainText(pickerPrice(declaredFree))).toBe("2×");
	expect(isFreeModel(declaredFree)).toBe(false);
});

test("the preview names a plan draw that starts on a model free until then", () => {
	setSystemTime(NOW);
	const later = planModel("metered-later", { planRate: { rate: 0, changes: [{ effectiveFrom: CHANGE, rate: 2 }] } });
	expect(plainText(pickerPrice(later))).toBe("free");
	expect(plainText(previewPrice(later))).toBe("free (2× from 2027-01-15)");
});

test("a plan-rate change dated past the Date range is neither shown nor awaited", () => {
	setSystemTime(NOW);
	const far = planModel("far", { cost: PRICED, planRate: { rate: 1, changes: [{ effectiveFrom: 9e15, rate: 3 }] } });
	expect(plainText(previewPrice(far))).toBe("$3 in · $15 out per M 1×");
	expect(nextPriceChange(far)).toBe(Number.POSITIVE_INFINITY);
});
