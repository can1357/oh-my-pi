import { afterEach, expect, setSystemTime, test } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "../src/config/model-registry";
import {
	isFreeModel,
	nextPriceChange,
	pickerPrice,
	previewPrice,
} from "../src/modes/view-model/overlays/model-browser";

const NOW = Date.UTC(2027, 0, 1);
const CHANGE = Date.UTC(2027, 0, 15);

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
				cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
				planRate: { rate: 2, changes: [{ effectiveFrom: CHANGE, rate: 1 }] },
			},
			{
				...base,
				id: "plan-only",
				name: "Plan only",
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				planRate: { rate: 0.5 },
			},
		],
	});
	const find = (id: string) => registry.getAll().find(model => model.provider === "acme-plan" && model.id === id)!;
	return { storage, priced: find("priced"), planOnly: find("plan-only") };
}

test("the model picker shows an extension model's plan rate and its next dated change", async () => {
	setSystemTime(NOW);
	const { storage, priced, planOnly } = await registeredModels();
	try {
		expect(pickerPrice(priced)).toBe("$3·15 2×");
		expect(previewPrice(priced)).toBe("$3 in · $15 out 2× (1× from 2027-01-15) per M");
		expect(nextPriceChange(priced)).toBe(CHANGE);
		// No dollar price, but the plan still meters it: not free.
		expect(pickerPrice(planOnly)).toBe("0.5×");
		expect(isFreeModel(planOnly)).toBe(false);

		setSystemTime(CHANGE);
		expect(pickerPrice(priced)).toBe("$3·15 1×");
	} finally {
		storage.close();
	}
});
