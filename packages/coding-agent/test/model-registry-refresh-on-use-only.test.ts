import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { AuthStorage, type FetchImpl } from "@oh-my-pi/pi-ai";
import { registerOAuthProvider, unregisterOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import type { OAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runModelsListing } from "@oh-my-pi/pi-coding-agent/cli/models-cli";
import Token from "@oh-my-pi/pi-coding-agent/commands/token";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { captureStdout } from "./helpers/t-coding-agen-41";
import { providerIds, useRegistryFixture } from "./helpers/t-model-3";

const HOUR_MS = 3_600_000;
const fx = useRegistryFixture("pi-test-on-use-only-");
/** Accounts whose refresh token was exchanged. */
const exchanges: string[] = [];
let opened: ModelRegistry[] = [];

beforeEach(() => {
	exchanges.length = 0;
	const noNetwork = async () => {
		throw new Error("no network in tests");
	};
	vi.spyOn(globalThis, "fetch").mockImplementation(Object.assign(noNetwork, { preconnect() {} }));
});
afterEach(() => {
	for (const registry of opened) registry.clearSourceRegistrations("test");
	opened = [];
	vi.restoreAllMocks();
});

async function noLogin(): Promise<OAuthCredentials> {
	throw new Error("no login in tests");
}

async function refreshToken(credentials: OAuthCredentials): Promise<OAuthCredentials> {
	exchanges.push(String(credentials.accountId));
	return { ...credentials, access: `fresh-${credentials.accountId}`, expires: Date.now() + HOUR_MS };
}

const oauth = { name: "On use", refreshOnUseOnly: true, login: noLogin, refreshToken };

function login(accountId: string, expiresIn: number): OAuthCredential {
	return {
		type: "oauth",
		access: `token-${accountId}`,
		refresh: `refresh-${accountId}`,
		expires: Date.now() + expiresIn,
		accountId,
	};
}

function openRegistry(provider: string, config: ProviderConfigInput, fetch: FetchImpl): ModelRegistry {
	const registry = new ModelRegistry(fx.auth, fx.dir.join("models.json"), { fetch });
	opened.push(registry);
	registry.registerProvider(provider, config, "test");
	return registry;
}

const notFound: FetchImpl = async () => new Response("{}", { status: 404 });

const STATIC: ProviderConfigInput = {
	baseUrl: "http://127.0.0.1:9/v1",
	api: "openai-completions",
	oauth,
	models: [
		{
			id: "chat",
			name: "Chat",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		},
	],
};

test("a catalog refresh leaves the expired accounts of a login that refreshes only on use alone", async () => {
	await fx.auth.credentials.set("acme-on-use", [login("a", -HOUR_MS), login("b", -HOUR_MS)]);
	const probed: string[] = [];
	const registry = openRegistry("acme-on-use", STATIC, async input => {
		const url = String(input instanceof Request ? input.url : input);
		if (url.startsWith("http://127.0.0.1:9/")) probed.push(url);
		return new Response("{}", { status: 404 });
	});

	await registry.refresh("online-if-uncached");

	expect(exchanges).toEqual([]);
	expect(probed).toEqual([]);
	expect(providerIds(registry, "acme-on-use")).toEqual(["chat"]);
});

test("an availability check leaves an expired login that refreshes only on use alone", async () => {
	await fx.auth.credentials.set("acme-on-use", login("a", -HOUR_MS));
	const registry = openRegistry("acme-on-use", STATIC, notFound);

	await registry.getApiKeyForProvider("acme-on-use");

	expect(exchanges).toEqual([]);
});

test("discovery keeps the models listed for an account whose on-use-only token has expired", async () => {
	const urls: string[] = [];
	const fetch: FetchImpl = async input => {
		const url = String(input instanceof Request ? input.url : input);
		urls.push(url);
		if (url.endsWith("/models.json.zstd")) {
			const model = {
				id: "claude-opus-4-5",
				name: "Opus",
				tool_call: true,
				limit: { context: 200_000, output: 64_000 },
			};
			const catalog = JSON.stringify({ anthropic: { id: "anthropic", models: { "claude-opus-4-5": model } } });
			return new Response(Bun.zstdCompressSync(catalog));
		}
		if (url.includes("/v1/models")) {
			return Response.json({
				data: [{ type: "model", id: "claude-account-only", display_name: "X" }],
				has_more: false,
			});
		}
		return new Response("{}", { status: 404 });
	};
	await fx.auth.credentials.set("anthropic", login("a", HOUR_MS));
	const live = openRegistry("anthropic", { oauth }, fetch);
	await live.refreshProvider("anthropic", "online");
	expect(providerIds(live, "anthropic")).toContain("claude-account-only");

	await fx.auth.credentials.set("anthropic", login("a", -HOUR_MS));
	urls.length = 0;
	await live.refreshProvider("anthropic", "online");
	expect(exchanges).toEqual([]);
	// Neither the expired token nor a keyless listing may answer for the account.
	expect(urls.filter(url => url.includes("/v1/models") || url.endsWith("/models.json.zstd"))).toEqual([]);

	const restarted = openRegistry("anthropic", { oauth }, fetch);
	await restarted.refresh("offline");
	expect(providerIds(restarted, "anthropic")).toContain("claude-account-only");
});

const EAGER: ProviderConfigInput = { ...STATIC, oauth: { ...oauth, refreshOnUseOnly: false } };

test("a login without the flag is still refreshed by a catalog refresh and an availability check", async () => {
	await fx.auth.credentials.set("acme-eager", login("a", -HOUR_MS));
	const registry = openRegistry("acme-eager", EAGER, notFound);

	expect(await registry.getApiKeyForProvider("acme-eager")).toBe("fresh-a");
	expect(exchanges).toEqual(["a"]);

	await fx.auth.credentials.set("acme-eager", login("b", -HOUR_MS));
	await registry.refresh("online-if-uncached");
	expect(exchanges).toEqual(["a", "b"]);
});

test("a request refreshes an expired login that refreshes only on use", async () => {
	await fx.auth.credentials.set("acme-on-use", login("a", -HOUR_MS));
	const registry = openRegistry("acme-on-use", STATIC, notFound);

	expect(await registry.getApiKey(registry.find("acme-on-use", "chat")!)).toBe("fresh-a");
	expect(exchanges).toEqual(["a"]);
});

test("`omp token` prints a refreshed token for an expired login that refreshes only on use", async () => {
	const storage = await AuthStorage.create(":memory:");
	await storage.credentials.set("acme-on-use", login("a", -HOUR_MS));
	registerOAuthProvider({ ...oauth, id: "acme-on-use", sourceId: "test" });
	vi.spyOn(sdk, "discoverAuthStorage").mockResolvedValue(storage);
	try {
		const command = new Token(["acme-on-use", "--raw"], { bin: "omp", version: "test", commands: new Map() });
		expect((await captureStdout(() => command.run())).trim()).toBe("fresh-a");
	} finally {
		unregisterOAuthProvider("acme-on-use");
	}
	expect(exchanges).toEqual(["a"]);
});

test.each([
	["that refreshes only on use, without refreshing it", "acme-on-use", STATIC, []],
	["without the flag, refreshing it", "acme-eager", EAGER, ["a"]],
] as const)("model cycling keeps an expired login %s", async (_label, provider, config, exchanged) => {
	await fx.auth.credentials.set(provider, login("a", -HOUR_MS));
	fx.auth.keys.setRuntime("acme-key", "k");
	const modelRegistry = openRegistry(provider, config, notFound);
	modelRegistry.registerProvider("acme-key", { ...STATIC, oauth: undefined, apiKey: "k" }, "test");
	const models = [modelRegistry.find("acme-key", "chat")!, modelRegistry.find(provider, "chat")!];
	const session = new AgentSession({
		agent: new Agent({ initialState: { model: models[0], systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		modelRegistry,
		scopedModels: models.map(model => ({ model })),
	});
	try {
		expect((await session.cycleModel())?.model.provider).toBe(provider);
		expect(exchanges).toEqual([...exchanged]);
	} finally {
		await session.dispose();
	}
});

test("a provider without a login is still discovered without a key", async () => {
	const keys: (string | undefined)[] = [];
	const fetchDynamicModels = async (key?: string) => {
		keys.push(key);
		return STATIC.models!;
	};
	const registry = openRegistry("acme-on-use", { ...STATIC, models: undefined, fetchDynamicModels }, notFound);

	await registry.refreshProvider("acme-on-use", "online");

	expect(keys).toEqual([undefined]);
	expect(providerIds(registry, "acme-on-use")).toEqual(["chat"]);
});

test("`omp models refresh` refreshes one idle account so models that need a key to list return", async () => {
	await fx.auth.credentials.set("acme-listed", [login("a", -HOUR_MS), login("b", -HOUR_MS)]);
	const file = fx.dir.join("listed.ts");
	await Bun.write(
		file,
		`export default pi => pi.registerProvider("acme-listed", {
	baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions",
	oauth: { name: "Listed", refreshOnUseOnly: true, login: async () => { throw new Error("unused"); },
		refreshToken: async c => ({ ...c, access: "fresh-" + c.accountId, expires: Date.now() + 3600000 }) },
	fetchDynamicModels: async key => {
		if (!key) throw new Error("key required");
		return [{ id: "chat-" + key, name: "Chat", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }];
	},
});\n`,
	);
	vi.spyOn(process.stderr, "write").mockReturnValue(true);
	const list = async (action: "ls" | "refresh") => {
		const modelRegistry = new ModelRegistry(fx.auth, fx.dir.join("models.json"), { fetch: notFound });
		opened.push(modelRegistry);
		const options = { modelRegistry, cwd: fx.dir.path(), action, json: true, kind: "chat" as const };
		const out = await captureStdout(() =>
			runModelsListing({ ...options, additionalExtensionPaths: [file], disableExtensionDiscovery: true }),
		);
		const { models } = JSON.parse(out) as { models: { provider: string }[] };
		return models.filter(model => model.provider === "acme-listed").length;
	};
	const live = () =>
		fx.auth.oauth.accessAll("acme-listed", { background: true }).then(all => all.filter(access => access.ok).length);

	expect(await list("ls")).toBe(0);
	expect(await live()).toBe(0);
	expect(await list("refresh")).toBe(1);
	expect(await live()).toBe(1);
	unregisterOAuthProvider("acme-listed");
});
