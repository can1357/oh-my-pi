import { expect, test } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import type { OAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import { retainModelCacheConnection, writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { kiroModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models";
import { encodeKiroCredential } from "@oh-my-pi/pi-catalog/wire/kiro";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { offlineFetch, providerIds, testModel, useRegistryFixture } from "./helpers/t-model-3";

const LIMITS = { maxInputTokens: 1_000_000, maxOutputTokens: 64_000 };
const ROSTERS: Record<string, unknown[]> = {
	"Bearer token-free": [{ modelId: "auto", tokenLimits: LIMITS }],
	"Bearer token-pro": [
		{ modelId: "auto", tokenLimits: LIMITS },
		{ modelId: "claude-opus-5.5", tokenLimits: LIMITS },
	],
};
const fx = useRegistryFixture("pi-test-kiro-");
const registry = (fetch: FetchImpl) =>
	new ModelRegistry(fx.auth, fx.dir.join("models.json"), { fetch, cacheDbPath: ":memory:" });

test("Kiro discovery lists every login's models and routes each to a login serving it", async () => {
	await fx.auth.credentials.set(
		"kiro",
		["free", "pro"].map((plan): OAuthCredential => ({
			type: "oauth",
			access: `token-${plan}`,
			refresh: `refresh-${plan}`,
			expires: Date.now() + 3_600_000,
			accountId: `login-${plan}`,
			region: "us-east-1",
		})),
	);
	const kiro = registry(async (_input, init) => {
		const models = ROSTERS[new Headers(init?.headers).get("authorization") ?? ""];
		return models ? Response.json({ models }) : new Response("Unauthorized", { status: 401 });
	});
	await kiro.refreshProvider("kiro", "online");

	const opus = kiro.find("kiro", "claude-opus-5.5");
	expect(opus?.accountAccess).toEqual({ "login-pro": {} });
	const free = fx.auth.oauth.accounts("kiro").find(account => account.accountId === "login-free");
	if (!free || !opus) throw new Error("expected the Free login and Claude Opus 5.5");
	expect(fx.auth.sessions.pin("kiro", "kiro-opus-session", free.credentialId)).toBe(true);
	expect(await kiro.getApiKey(opus, "kiro-opus-session")).toContain('"token":"token-pro"');
});

test("an offline ModelRegistry restores only the Kiro cache keyed by the stored login", async () => {
	const cacheDbPath = ":memory:";
	using _cache = retainModelCacheConnection(cacheDbPath);
	const apiKey = (region: string) => encodeKiroCredential({ kind: "api_key", token: "ksk_key", region });
	const discovered = { modelId: "kiro-discovered", supportedInputTypes: ["TEXT"], tokenLimits: LIMITS };
	await resolveProviderModels(
		{
			...kiroModelManagerOptions({
				apiKey: apiKey("eu-central-1"),
				fetch: async () => Response.json({ models: [discovered] }),
			}),
			cacheDbPath,
		},
		"online",
	);
	// A bare legacy row (no credential scope) must never be restored.
	const bare = testModel({
		id: "kiro-bare",
		api: "kiro-api",
		provider: "kiro",
		baseUrl: "https://runtime.us-east-1.kiro.dev/",
	});
	writeModelCache("kiro", Date.now(), [bare], true, "", cacheDbPath);

	const restore = async (key: string) => {
		await fx.auth.credentials.set("kiro", { type: "api_key", key, source: "login" });
		const kiro = registry(offlineFetch);
		await kiro.refreshProvider("kiro", "offline");
		return providerIds(kiro, "kiro");
	};
	expect(await restore(apiKey("eu-central-1"))).toEqual(["kiro-discovered"]);
	expect(await restore(apiKey("us-east-1"))).toEqual([]);
});
