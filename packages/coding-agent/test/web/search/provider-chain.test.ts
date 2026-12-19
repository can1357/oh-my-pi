import { afterEach, describe, expect, it } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveModelRoleValue, resolveRoleChain } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { roleCandidatePool } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { getSearchProvider } from "@oh-my-pi/pi-coding-agent/web/search/provider";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const savedEnv = {
	PERPLEXITY_API_KEY: process.env.PERPLEXITY_API_KEY,
	PERPLEXITY_COOKIES: process.env.PERPLEXITY_COOKIES,
};
const storages = new Set<AuthStorage>();

/** A web role candidate pool over isolated settings; `keys` are stored runtime credentials. */
function createRuntime(overrides: Parameters<typeof Settings.isolated>[0] = {}, keys: Record<string, string> = {}) {
	const authStorage = createInMemoryAuthStorage();
	storages.add(authStorage);
	for (const provider in keys) authStorage.keys.setRuntime(provider, keys[provider]!);
	const settings = Settings.isolated(overrides);
	const modelRegistry = new ModelRegistry(authStorage, undefined, { settings, cacheDbPath: ":memory:" });
	return { authStorage, settings, pool: roleCandidatePool("web", settings, modelRegistry) };
}

afterEach(() => {
	for (const authStorage of storages) authStorage.close();
	storages.clear();
	for (const key in savedEnv) {
		const value = savedEnv[key as keyof typeof savedEnv];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

describe("web model role resolution", () => {
	it.each<{ selector: string; keys: Record<string, string>; model: object }>([
		{ selector: "web/duckduckgo", keys: {}, model: { provider: "web", id: "duckduckgo", kind: "search" } },
		{
			selector: "openrouter/google/gemini-3.5-flash",
			keys: { openrouter: "test-openrouter-key" },
			model: { provider: "openrouter", id: "google/gemini-3.5-flash", webSearch: "openrouter" },
		},
	])("resolves $selector from the catalog pool", ({ selector, keys, model }) => {
		const { pool, settings } = createRuntime({}, keys);
		expect(resolveModelRoleValue(selector, pool, { settings }).model).toMatchObject(model);
	});

	it("admits supported direct OpenAI web models but excludes realtime from candidates", () => {
		const openAi = createRuntime({}, { openai: "test-openai-key" }).pool.filter(model => model.provider === "openai");
		expect(openAi.some(model => model.id === "gpt-6-luna")).toBe(true);
		expect(openAi.some(model => model.id === "gpt-realtime-2.1")).toBe(false);
	});

	it("marks configured primaries and configured fallbacks explicit", () => {
		const { pool, settings } = createRuntime({
			modelRoles: { web: "web/perplexity" },
			"retry.fallbackChains": { web: ["web/duckduckgo"] },
		});
		expect(
			resolveRoleChain("web", settings, pool).map(candidate => [candidate.model.id, candidate.explicit]),
		).toEqual([
			["perplexity", true],
			["duckduckgo", true],
		]);
	});
});

describe("web model candidate availability", () => {
	it("skips anonymous explicit-only engines in the default chain but admits a configured one explicitly", async () => {
		delete process.env.PERPLEXITY_API_KEY;
		delete process.env.PERPLEXITY_COOKIES;
		const { authStorage, pool } = createRuntime();
		const model = pool.find(candidate => candidate.provider === "web" && candidate.id === "perplexity")!;
		const provider = await getSearchProvider(model.id);
		expect(await provider.isAvailable(authStorage, model)).toBe(false);
		expect(await provider.isExplicitlyAvailable(authStorage, model)).toBe(true);

		const configured = createRuntime({ modelRoles: { web: "web/perplexity" } });
		const [candidate] = resolveRoleChain("web", configured.settings, configured.pool);
		expect(candidate?.explicit).toBe(true);
		expect(await provider.isExplicitlyAvailable(configured.authStorage, candidate!.model)).toBe(true);
	});
});
