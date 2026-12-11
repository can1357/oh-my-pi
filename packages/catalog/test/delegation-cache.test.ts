import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as cascade from "@oh-my-pi/pi-catalog/compat/cascade";
import { resolveDelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import { spec } from "./helpers/ucatalog2";

const openAiModel = (id: string) => buildModel(spec("openai-responses", "openai", id, { reasoning: true }));

describe("resolveDelegationBias cache", () => {
	afterEach(() => vi.restoreAllMocks());

	it("resolves the cascade once for repeated calls on an unchanged model", () => {
		const model = openAiModel("gpt-5.6");
		const resolve = spyOn(cascade, "resolveCascade");
		expect(resolveDelegationBias(model)).toBe("gated");
		expect(resolveDelegationBias(model)).toBe("gated");
		expect(resolve).toHaveBeenCalledTimes(1);
	});

	it("invalidates on in-place identity mutation and never shares across model objects", () => {
		const model = openAiModel("gpt-5.6");
		expect(resolveDelegationBias(model)).toBe("gated");
		expect(resolveDelegationBias(openAiModel("gpt-6"))).toBe("restrained");
		model.id = "gpt-6";
		model.identity.revision = "6.0.0";
		expect(resolveDelegationBias(model)).toBe("restrained");
	});
});
