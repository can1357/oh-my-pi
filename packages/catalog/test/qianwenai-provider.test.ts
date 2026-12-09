import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { authPolicyFor } from "../src/compat/auth";
import { providerEntries, providerEntry } from "../src/compat/providers";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { qianwenAiModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";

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

	test("keeps the Qwen4 seeds when /models omits them", async () => {
		// The platform serves qwen4-35b-a3b while its roster leaves it out, so a
		// successful discovery must not prune the seeded rows.
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qianwenai-models-"));
		try {
			const listed: ModelSpec<"openai-completions"> = {
				id: "qwen3.8-max",
				name: "Qwen3.8 Max",
				api: "openai-completions",
				provider: "qianwenai",
				baseUrl: "https://maas.qianwenaiapi.com/compatible-mode/v1",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1_000_000,
				maxTokens: 262_144,
			};
			const options = {
				...qianwenAiModelManagerOptions({ apiKey: "k" }),
				cacheDbPath: path.join(dir, "models.db"),
				fetchDynamicModels: async () => [listed],
			};
			const { models } = await resolveProviderModels<"openai-completions">(options, "online");
			const ids = models.map(model => model.id);
			expect(ids).toContain("qwen3.8-max");
			expect(ids).toContain("qwen4-max");
			expect(ids).toContain("qwen4-35b-a3b");
			// The seeds declare video input; the persisted row must keep them, or
			// the next launch resolves qianwenai from a cache without Qwen4.
			const cached = await resolveProviderModels<"openai-completions">(options, "online-if-uncached");
			expect(cached.models.map(model => model.id)).toContain("qwen4-35b-a3b");
			expect(cached.models.map(model => model.id)).toContain("qwen4-max");
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});
