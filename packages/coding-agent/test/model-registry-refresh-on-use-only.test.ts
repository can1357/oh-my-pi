import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { AuthStorage, type FetchImpl } from "@oh-my-pi/pi-ai";
import { registerOAuthProvider, unregisterOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import type { OAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import { SessionAccountPoolScope } from "@oh-my-pi/pi-coding-agent/config/account-pools";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAcpSessionFactory } from "@oh-my-pi/pi-coding-agent/main";
import { runModelsCommand, runModelsListing } from "@oh-my-pi/pi-coding-agent/cli/models-cli";
import Token from "@oh-my-pi/pi-coding-agent/commands/token";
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
	expect(await registry.getApiKeyForProvider("acme-on-use")).toBeUndefined();

	// A runtime key replaces the login, so the provider is not idle.
	fx.auth.keys.setRuntime("acme-on-use", "pinned");
	await registry.refreshProvider("acme-on-use", "online");
	expect(keys).toEqual(["token-a", "pinned"]);
});

test("discovery lists the live accounts and keeps the models of an idle one", async () => {
	const asked: (string | undefined)[][] = [];
	const extra = new Map<string, string>([["a", "only-a"]]);
	const config: ProviderConfigInput = {
		oauth,
		discoverModels: async ({ accounts }) => {
			asked.push(accounts.map(account => account.accountId));
			return accounts.map(({ accountId }) => ({
				...row(extra.get(accountId!) ?? `only-${accountId}`),
				api: "anthropic-messages" as const,
				provider: "anthropic",
				baseUrl: "https://api.anthropic.com",
			}));
		},
	};
	await fx.auth.credentials.set("anthropic", [login("a", HOUR_MS), login("b", -HOUR_MS)]);
	const registry = openRegistry("anthropic", config, notFound);
	const listed = () =>
		providerIds(registry, "anthropic")
			.filter(id => /^(only|new)-/.test(id))
			.sort();

	// Nothing cached: the live account is listed, and the result is not taken for the whole roster.
	await registry.refreshProvider("anthropic", "online");
	expect(listed()).toEqual(["only-a"]);

	await fx.auth.credentials.set("anthropic", [login("a", HOUR_MS), login("b", HOUR_MS)]);
	await registry.refreshProvider("anthropic", "online");
	expect(listed()).toEqual(["only-a", "only-b"]);

	await fx.auth.credentials.set("anthropic", [login("a", HOUR_MS), login("b", -HOUR_MS)]);
	extra.set("a", "new-a");
	await registry.refreshProvider("anthropic", "online");
	expect(listed()).toContain("new-a");
	expect(listed()).toContain("only-b");
	expect(asked).toEqual([["a"], ["a", "b"], ["a"]]);
	expect(exchanges).toEqual([]);
});

test("fetchDynamicModels keeps the models of an idle account while another account is live", async () => {
	const keys: (string | undefined)[] = [];
	const fetchDynamicModels = async (key?: string) => {
		keys.push(key);
		return [row(key === "token-a" ? "only-a" : "only-b"), row("shared")];
	};
	await fx.auth.credentials.set("acme-on-use", [login("a", HOUR_MS), login("b", HOUR_MS)]);
	const registry = openRegistry("acme-on-use", { ...STATIC, models: undefined, fetchDynamicModels }, notFound);
	const listed = () => providerIds(registry, "acme-on-use").sort();
	await registry.refreshProvider("acme-on-use", "online");
	expect(listed()).toEqual(["only-a", "shared"]);

	await fx.auth.credentials.set("acme-on-use", [login("a", -HOUR_MS), login("b", HOUR_MS)]);
	await registry.refreshProvider("acme-on-use", "online");
	expect(listed()).toEqual(["only-a", "only-b", "shared"]);

	// With every account live again, the listing is the whole roster.
	await fx.auth.credentials.set("acme-on-use", [login("b", HOUR_MS), login("a", HOUR_MS)]);
	await registry.refreshProvider("acme-on-use", "online");
	expect(listed()).toEqual(["only-b", "shared"]);
	expect(keys).toEqual(["token-a", "token-b", "token-b"]);
	expect(exchanges).toEqual([]);
});

test("a session restricted to an account pool gets only a live token of its own accounts", async () => {
	await fx.auth.credentials.set("acme-on-use", [login("a", HOUR_MS), login("b", HOUR_MS)]);
	const registry = openRegistry("acme-on-use", STATIC, notFound);
	const scope = new SessionAccountPoolScope(fx.auth, { "acme-on-use": ["account:b"] }, "pooled");
	const pooled = scope.registry(registry);
	try {
		expect(await pooled.getApiKeyForProvider("acme-on-use")).toBe("token-b");
		expect(await registry.getApiKeyForProvider("acme-on-use")).toBe("token-a");
		// A restricted session does not use a runtime key either.
		fx.auth.keys.setRuntime("acme-on-use", "runtime");
		expect(await pooled.getApiKeyForProvider("acme-on-use")).toBe("token-b");
		fx.auth.keys.removeRuntime("acme-on-use");

		await fx.auth.credentials.set("acme-on-use", [login("a", HOUR_MS), login("b", -HOUR_MS)]);
		expect(await pooled.getApiKeyForProvider("acme-on-use")).toBeUndefined();
		// Its account is idle, not missing, although another account is live.
		expect(await pooled.hasIdleLogin("acme-on-use")).toBe(true);
		expect(await registry.hasIdleLogin("acme-on-use")).toBe(false);
	} finally {
		scope.release();
	}
	expect(exchanges).toEqual([]);
});

test("a session gets the live token of the account it is pinned to", async () => {
	await fx.auth.credentials.set("acme-on-use", [login("a", HOUR_MS), login("b", HOUR_MS)]);
	const registry = openRegistry("acme-on-use", STATIC, notFound);
	const second = fx.auth.oauth.accounts("acme-on-use")[1]!;
	fx.auth.sessions.pin("acme-on-use", "pinned", second.credentialId);

	expect(await registry.getApiKeyForProvider("acme-on-use", "pinned")).toBe("token-b");
	expect(await registry.getApiKeyForProvider("acme-on-use", "other")).toBe("token-a");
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
	expect(await registry.getApiKeyForProvider("acme-on-use")).toBe("enc:token-a");
});

test("an authoritative roster drops a live account's removed model but not an idle account's", async () => {
	let first = "only-a";
	const config: ProviderConfigInput = {
		oauth,
		discoverModels: async ({ accounts }) =>
			[...accounts.map(({ accountId }) => (accountId === "a" ? first : `only-${accountId}`)), "shared"].map(id => ({
				...row(id),
				api: "openai-codex-responses" as const,
				provider: "openai-codex",
				baseUrl: "https://chatgpt.com/backend-api",
				accountAccess: Object.fromEntries(
					accounts
						.filter(({ accountId }) => id === "shared" || (accountId === "a") === (id === first))
						.map(({ accountId }) => [accountId!, {}]),
				),
			})),
	};
	await fx.auth.credentials.set("openai-codex", [login("a", HOUR_MS), login("b", HOUR_MS)]);
	const registry = openRegistry("openai-codex", config, notFound);
	const listed = () =>
		registry
			.getAll()
			.filter(model => model.provider === "openai-codex")
			.map(model => model.id)
			.sort();
	await registry.refreshProvider("openai-codex", "online");
	expect(listed()).toEqual(["only-a", "only-b", "shared"]);

	await fx.auth.credentials.set("openai-codex", [login("a", HOUR_MS), login("b", -HOUR_MS)]);
	first = "new-a";
	await registry.refreshProvider("openai-codex", "online");

	expect(listed()).toEqual(["new-a", "only-b", "shared"]);
	// Requests for the shared model may still go to the idle account.
	expect(Object.keys(registry.find("openai-codex", "shared")!.accountAccess!).sort()).toEqual(["a", "b"]);
	expect(exchanges).toEqual([]);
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

test("a launch whose model scope needs discovery leaves expired logins that refresh on use alone", async () => {
	await fx.auth.credentials.set("anthropic", login("c", -HOUR_MS));
	const file = fx.dir.join("on-use.ts");
	await Bun.write(
		file,
		`export default pi => pi.registerProvider("anthropic", { oauth: { name: "a", refreshOnUseOnly: true,
	login: async () => { throw new Error("unused"); }, refreshToken: async () => { throw new Error("refreshed"); } } });\n`,
	);
	const config = await writeProviders(fx.dir.join("models.yml"), {
		local: {
			baseUrl: "http://127.0.0.1:9/v1",
			api: "openai-completions",
			auth: "none",
			discovery: { type: "openai-models-list" },
		},
	});
	const fetch: FetchImpl = async () => Response.json({ data: [{ id: "late" }] });
	const registry = new ModelRegistry(fx.auth, config, { fetch });
	opened.push(registry);
	const posts = recordExchanges();
	const selected: (string | undefined)[] = [];
	const factory = createAcpSessionFactory({
		baseOptions: { disableExtensionDiscovery: true, additionalExtensionPaths: [file] },
		settings: Settings.isolated({ enabledModels: ["local/late"] }),
		sessionDir: fx.dir.join("sessions"),
		authStorage: fx.auth,
		modelRegistry: registry,
		parsedArgs: { invalidFlagValues: [] },
		rawArgs: [],
		createSession: async options => {
			selected.push(options.model?.id);
			throw new Error("session not needed");
		},
	});
	try {
		await expect(factory(fx.dir.path())).rejects.toThrow("session not needed");
	} finally {
		registry.clearSourceRegistrations(new Set([file]));
		unregisterOAuthProvider("anthropic");
	}
	expect(selected).toEqual(["late"]);
	expect(posts).toEqual([]);
});
