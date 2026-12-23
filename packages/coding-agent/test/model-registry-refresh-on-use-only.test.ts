import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { AuthStorage, type FetchImpl, resolveApiKeyOnce } from "@oh-my-pi/pi-ai";
import { unregisterOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import type { OAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import { SessionAccountPoolScope } from "@oh-my-pi/pi-coding-agent/config/account-pools";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runModelsCommand, runModelsListing } from "@oh-my-pi/pi-coding-agent/cli/models-cli";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { captureStdout } from "./helpers/t-coding-agen-41";
import * as authBrokerConfig from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
import { providerIds, useRegistryFixture, writeProviders } from "./helpers/t-model-3";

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

test("a check for a key leaves an expired login that refreshes only on use alone, and asking for the key uses it", async () => {
	await fx.auth.credentials.set("acme-on-use", login("a", -HOUR_MS));
	const registry = openRegistry("acme-on-use", STATIC, notFound);

	expect(await registry.hasApiKeyForProvider("acme-on-use")).toBe(true);
	expect(exchanges).toEqual([]);
	expect(await registry.getApiKeyForProvider("acme-on-use")).toBe("fresh-a");
	expect(exchanges).toEqual(["a"]);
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

test.each([
	["that refreshes only on use, without refreshing it", "acme-on-use", STATIC, []],
	["without the flag, refreshing it", "acme-eager", EAGER, ["a"]],
] as const)("unscoped model cycling reaches an expired login %s", async (_label, provider, config, exchanged) => {
	await fx.auth.credentials.set(provider, login("a", -HOUR_MS));
	fx.auth.keys.setRuntime("acme-key", "k");
	const modelRegistry = openRegistry(provider, config, notFound);
	modelRegistry.registerProvider("acme-key", { ...STATIC, oauth: undefined, apiKey: "k" }, "test");
	const models = [modelRegistry.find("acme-key", "chat")!, modelRegistry.find(provider, "chat")!];
	vi.spyOn(modelRegistry, "getAvailable").mockReturnValue(models);
	const session = new AgentSession({
		agent: new Agent({ initialState: { model: models[0], systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		modelRegistry,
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

test("`omp models refresh` refreshes every idle account, also when one of them fails", async () => {
	await fx.auth.credentials.set("acme-listed", [login("a", -HOUR_MS), login("bad", -HOUR_MS), login("c", -HOUR_MS)]);
	const file = fx.dir.join("listed.ts");
	await Bun.write(
		file,
		`export default pi => pi.registerProvider("acme-listed", {
	baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions",
	oauth: { name: "Listed", refreshOnUseOnly: true, login: async () => { throw new Error("unused"); },
		refreshToken: async c => {
			if (c.accountId === "bad") throw new Error("fetch failed: ECONNRESET");
			return { ...c, access: "fresh-" + c.accountId, expires: Date.now() + 3600000 };
		} },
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
	const live = async () =>
		(await fx.auth.oauth.accessAll("acme-listed", { background: true }))
			.filter(access => access.ok)
			.map(access => access.accountId);

	try {
		expect(await list("ls")).toBe(0);
		expect(await live()).toEqual([]);
		expect(await list("refresh")).toBe(1);
		expect(await live()).toEqual(["a", "c"]);
	} finally {
		unregisterOAuthProvider("acme-listed");
	}
});

const row = (id: string) => ({ ...STATIC.models![0]!, id, name: id });
const urlOf = (input: string | URL | Request) => String(input instanceof Request ? input.url : input);

test("configured discovery lists with the live account and leaves an expired sibling alone", async () => {
	await fx.auth.credentials.set("acme-listed", [login("a", -HOUR_MS), login("b", HOUR_MS)]);
	const config = await writeProviders(fx.dir.join("models.yml"), {
		"acme-listed": {
			baseUrl: "http://127.0.0.1:9/v1",
			api: "openai-completions",
			auth: "oauth",
			discovery: { type: "openai-models-list" },
		},
	});
	const bearers: (string | null)[] = [];
	let status = 200;
	const fetch: FetchImpl = async (input, init) => {
		if (!urlOf(input).endsWith("/v1/models")) return new Response("{}", { status: 404 });
		bearers.push(new Headers(init?.headers).get("authorization"));
		return Response.json({ data: [{ id: "listed" }] }, { status });
	};
	const registry = new ModelRegistry(fx.auth, config, { fetch });
	opened.push(registry);
	registry.registerProvider("acme-listed", { oauth }, "test");

	await registry.refreshProvider("acme-listed", "online");
	expect(providerIds(registry, "acme-listed")).toEqual(["listed"]);
	status = 401;
	await registry.refreshProvider("acme-listed", "online");

	expect(new Set(bearers)).toEqual(new Set(["Bearer token-b"]));
	expect(exchanges).toEqual([]);
});

test("`omp models ls` leaves expired built-in logins alone when an extension makes them refresh on use", async () => {
	const storage = await AuthStorage.create(":memory:");
	await storage.credentials.set("anthropic", login("c", -HOUR_MS));
	await storage.credentials.set("openai-codex", [login("d", -HOUR_MS), login("e", -HOUR_MS)]);
	vi.spyOn(authBrokerConfig, "discoverSessionAuthStorage").mockResolvedValue(storage);
	vi.spyOn(Settings, "init").mockResolvedValue(Settings.isolated());
	const refresh = vi.spyOn(storage.oauth, "refresh");
	const posts: string[] = [];
	const unavailable = async (input: string | URL | Request, init?: RequestInit) => {
		if (init?.method === "POST") posts.push(urlOf(input));
		return new Response("{}", { status: 503 });
	};
	vi.spyOn(globalThis, "fetch").mockImplementation(Object.assign(unavailable, { preconnect() {} }));
	vi.spyOn(process.stderr, "write").mockReturnValue(true);
	const file = fx.dir.join("on-use.ts");
	await Bun.write(
		file,
		`export default pi => { for (const id of ["anthropic", "openai-codex"]) pi.registerProvider(id, {
	oauth: { name: id, refreshOnUseOnly: true, login: async () => { throw new Error("unused"); },
		refreshToken: async () => { throw new Error("refreshed " + id); } },
}); };\n`,
	);
	try {
		await captureStdout(() =>
			runModelsCommand({ action: "ls", flags: { json: true, extensions: [file], noExtensions: true } }),
		);
	} finally {
		unregisterOAuthProvider("anthropic");
		unregisterOAuthProvider("openai-codex");
	}
	expect(refresh).not.toHaveBeenCalled();
	expect(posts).toEqual([]);
});

test("the last listed models stay for an expired login that also has a fallback key", async () => {
	const keys: (string | undefined)[] = [];
	const fetchDynamicModels = async (key?: string) => {
		keys.push(key);
		return key === "token-a" ? [row("account-only"), row("public")] : [row("public")];
	};
	const config = { ...STATIC, models: undefined, apiKey: "ACME_UNSET_KEY", fetchDynamicModels };
	await fx.auth.credentials.set("acme-on-use", login("a", HOUR_MS));
	const registry = openRegistry("acme-on-use", config, notFound);
	await registry.refreshProvider("acme-on-use", "online");

	await fx.auth.credentials.set("acme-on-use", login("a", -HOUR_MS));
	await registry.refreshProvider("acme-on-use", "online");

	expect(keys).toEqual(["token-a"]);
	expect(providerIds(registry, "acme-on-use")).toEqual(["account-only", "public"]);

	// A runtime key replaces the login, so the provider is not idle.
	fx.auth.keys.setRuntime("acme-on-use", "pinned");
	await registry.refreshProvider("acme-on-use", "online");
	expect(keys).toEqual(["token-a", "pinned"]);
});

test("discovery lists the live accounts only, and an idle one again once it is live", async () => {
	const asked: (string | undefined)[][] = [];
	const config: ProviderConfigInput = {
		oauth,
		discoverModels: async ({ accounts }) => {
			asked.push(accounts.map(account => account.accountId));
			return accounts.map(({ accountId }) => ({
				...row(`only-${accountId}`),
				api: "openai-codex-responses" as const,
				provider: "openai-codex",
				baseUrl: "https://chatgpt.com/backend-api",
			}));
		},
	};
	const registry = openRegistry("openai-codex", config, notFound);
	const listed = async (idle: number) => {
		await fx.auth.credentials.set("openai-codex", [login("a", HOUR_MS), login("b", idle)]);
		await registry.refreshProvider("openai-codex", "online");
		return providerIds(registry, "openai-codex")
			.filter(id => id.startsWith("only-"))
			.sort();
	};

	expect(await listed(HOUR_MS)).toEqual(["only-a", "only-b"]);
	expect(await listed(-HOUR_MS)).toEqual(["only-a"]);
	expect(await listed(HOUR_MS)).toEqual(["only-a", "only-b"]);
	expect(asked).toEqual([["a", "b"], ["a"], ["a", "b"]]);
	expect(exchanges).toEqual([]);
});

test("a session restricted to an account pool never gets another account's token", async () => {
	await fx.auth.credentials.set("acme-on-use", [login("a", HOUR_MS), login("b", -HOUR_MS)]);
	const registry = openRegistry("acme-on-use", STATIC, notFound);
	const model = registry.find("acme-on-use", "chat")!;
	const pool = (account: string) =>
		new SessionAccountPoolScope(fx.auth, { "acme-on-use": [`account:${account}`] }, `pool-${account}`);
	const [own, none] = [pool("b"), pool("missing")];
	try {
		// Its own account is idle while another one is live.
		const pooled = own.registry(registry);
		expect(await pooled.hasApiKeyForProvider("acme-on-use")).toBe(true);
		expect(exchanges).toEqual([]);
		expect(await pooled.getApiKeyForProvider("acme-on-use")).toBe("fresh-b");
		expect(await pooled.getApiKey(model)).toBe("fresh-b");
		expect((await pooled.getApiKeyWithCredentialForProvider("acme-on-use"))?.apiKey).toBe("fresh-b");
		expect(await resolveApiKeyOnce(pooled.resolver(model))).toBe("fresh-b");

		const empty = none.registry(registry);
		await expect(empty.hasApiKeyForProvider("acme-on-use")).rejects.toThrow("restricted");
		await expect(empty.getApiKeyForProvider("acme-on-use")).rejects.toThrow("restricted");
		expect(exchanges).toEqual(["b"]);
	} finally {
		own.release();
		none.release();
	}
});

test("an endpoint probe sends the key the login's getApiKey builds", async () => {
	await fx.auth.credentials.set("acme-on-use", login("a", HOUR_MS));
	const bearers: (string | null)[] = [];
	const config = { ...STATIC, oauth: { ...oauth, getApiKey: (c: OAuthCredentials) => `enc:${c.access}` } };
	const registry = openRegistry("acme-on-use", config, async (input, init) => {
		if (urlOf(input).startsWith("http://127.0.0.1:9/")) bearers.push(new Headers(init?.headers).get("authorization"));
		return new Response("{}", { status: 404 });
	});

	await registry.refresh("online");

	expect(new Set(bearers)).toEqual(new Set(["Bearer enc:token-a"]));
});

/** Fails every request; records the bodies' endpoints of refresh-token exchanges. */
function recordExchanges(): string[] {
	const posts: string[] = [];
	const unavailable = async (input: string | URL | Request, init?: RequestInit) => {
		if (String(init?.body ?? "").includes("refresh")) posts.push(urlOf(input));
		return new Response("{}", { status: 503 });
	};
	vi.spyOn(globalThis, "fetch").mockImplementation(Object.assign(unavailable, { preconnect() {} }));
	return posts;
}

test("a session that builds its own registry leaves expired logins that refresh on use alone", async () => {
	await fx.auth.credentials.set("anthropic", login("c", -HOUR_MS));
	const posts = recordExchanges();
	const { session } = await sdk.createAgentSession({
		cwd: fx.dir.path(),
		agentDir: fx.dir.path(),
		authStorage: fx.auth,
		settings: Settings.isolated(),
		sessionManager: SessionManager.inMemory(fx.dir.path()),
		disableExtensionDiscovery: true,
		enableMCP: false,
		enableLsp: false,
		extensions: [pi => pi.registerProvider("anthropic", { oauth })],
	});
	try {
		await session.modelRegistry.awaitBackgroundRefresh();
	} finally {
		await session.dispose();
		unregisterOAuthProvider("anthropic");
	}
	expect(posts).toEqual([]);
	expect(exchanges).toEqual([]);
});

/** Codex discovery that lists `rosters[accountId]` for each account it is given, tagged with that account. */
function openTaggedCodex(rosters: Record<string, string[]>): ModelRegistry {
	const discoverModels: ProviderConfigInput["discoverModels"] = async ({ accounts }) => {
		const access = new Map<string, Record<string, object>>();
		for (const { accountId } of accounts) {
			for (const id of rosters[accountId!] ?? []) access.set(id, { ...access.get(id), [accountId!]: {} });
		}
		return Array.from(access, ([id, accountAccess]) => ({
			...row(id),
			api: "openai-codex-responses" as const,
			provider: "openai-codex",
			baseUrl: "https://chatgpt.com/backend-api",
			accountAccess,
		}));
	};
	return openRegistry("openai-codex", { oauth, discoverModels }, notFound);
}

function pinCodex(accountId: string, sessionId: string): void {
	const account = fx.auth.oauth.accounts("openai-codex").find(candidate => candidate.accountId === accountId);
	expect(fx.auth.sessions.pin("openai-codex", sessionId, account!.credentialId)).toBe(true);
}

test("a session pinned to an idle account that discovery left out is served by it", async () => {
	await fx.auth.credentials.set("openai-codex", [login("a", HOUR_MS), login("b", -HOUR_MS)]);
	const registry = openTaggedCodex({ a: ["shared"], b: ["shared"] });
	await registry.refreshProvider("openai-codex", "online");
	expect(exchanges).toEqual([]);

	pinCodex("b", "pinned");
	const model = registry.find("openai-codex", "shared")!;
	expect(await registry.getApiKey(model, "pinned")).toBe("fresh-b");
	const active = fx.auth.oauth.accounts("openai-codex", "pinned").find(account => account.active);
	expect(active?.accountId).toBe("b");
	expect(exchanges).toEqual(["b"]);
});

test("an idle account is not used for a model its own list left out", async () => {
	const rosters = { a: ["shared", "only-a"], b: ["shared"] };
	await fx.auth.credentials.set("openai-codex", [login("a", HOUR_MS), login("b", HOUR_MS)]);
	const registry = openTaggedCodex(rosters);
	await registry.refreshProvider("openai-codex", "online");
	await fx.auth.credentials.set("openai-codex", [login("a", HOUR_MS), login("b", -HOUR_MS)]);
	await registry.refreshProvider("openai-codex", "online");

	pinCodex("b", "pinned");
	expect(await registry.getApiKey(registry.find("openai-codex", "only-a")!, "pinned")).toBe("token-a");
	expect(exchanges).toEqual([]);
	pinCodex("b", "pinned-shared");
	expect(await registry.getApiKey(registry.find("openai-codex", "shared")!, "pinned-shared")).toBe("fresh-b");
});

test("an account that was idle is listed once a request has refreshed it", async () => {
	await fx.auth.credentials.set("openai-codex", [login("a", HOUR_MS), login("b", -HOUR_MS)]);
	const registry = openTaggedCodex({ a: ["shared"], b: ["shared", "only-b"] });
	await registry.refreshProvider("openai-codex", "online");
	expect(registry.find("openai-codex", "only-b")).toBeUndefined();

	const listed = Promise.withResolvers<void>();
	const stop = registry.onCatalogLanded(() => {
		if (registry.find("openai-codex", "only-b")) listed.resolve();
	});
	pinCodex("b", "pinned");
	await registry.getApiKey(registry.find("openai-codex", "shared")!, "pinned");
	await listed.promise;
	stop();
	expect(registry.find("openai-codex", "shared")?.accountAccess).toEqual({ a: {}, b: {} });
});
