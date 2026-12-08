import { describe, expect, test } from "bun:test";
import { authPolicyFor } from "../src/compat/auth";
import { providerEntries, providerEntry } from "../src/compat/providers";
import { qianwenAiModelManagerOptions } from "../src/provider-models/openai-compat";

describe("qianwenai provider", () => {
	test("compiles one 千问AI平台 entry keyed qianwenai", () => {
		expect(providerEntries()).toHaveProperty("qianwenai");
		// The auth display name is the user-facing label for /login and connected surfaces.
		expect(authPolicyFor("qianwenai")?.name).toBe("千问AI平台");
		expect(providerEntry("qianwenai")?.envVars).toContain("QIANWENAI_API_KEY");
		expect(providerEntry("qianwenai")?.defaultModel).toBe("qwen4-max");
	});

	test("ships the Qwen4 seeds as static models", () => {
		const ids = (qianwenAiModelManagerOptions({ apiKey: "k" }).staticModels ?? []).map(model => model.id);
		expect(ids).toContain("qwen4-max");
		expect(ids).toContain("qwen4-35b-a3b");
	});

	test("discovers only with a configured key", () => {
		expect(qianwenAiModelManagerOptions({ apiKey: "k" }).fetchDynamicModels).toBeDefined();
		expect(qianwenAiModelManagerOptions({}).fetchDynamicModels).toBeUndefined();
	});
});
