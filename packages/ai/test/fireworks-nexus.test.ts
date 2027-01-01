import { Database } from "bun:sqlite";
import { expect, it, vi } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AuthBrokerClient } from "../src/auth-broker/client";
import { RemoteAuthCredentialStore } from "../src/auth-broker/remote-store";
import { startAuthBroker } from "../src/auth-broker/server";
import {
	type AuthCredentialStore,
	AuthStorage,
	type CredentialDisabledEvent,
	SqliteAuthCredentialStore,
} from "../src/auth-storage";
import { OAuthError, OAuthRefreshUnavailableError } from "../src/error";
import { convertMessages, streamOpenAICompletions } from "../src/providers/openai-completions";
import * as oauthUtils from "../src/registry/oauth";
import { defaultUsageProvider } from "../src/usage/registry";
import { type CapturedRequest, captureFetch as captureSseFetch } from "./helpers/sse-capture";
import { captureFetch, loginWith } from "./helpers/uai9";

const auto = getBundledModel<"openai-completions">("fireworks-nexus", "auto");

function signIn(token: Record<string, unknown>) {
	let state: string | null = "";
	return loginWith("fireworks-nexus", {
		onAuth: ({ url }) => {
			state = new URL(url).searchParams.get("state");
		},
		onManualCodeInput: async () => `code#${state}`,
		fetch: captureFetch(() => Response.json(token)).fetch,
	});
}

it("stores the minted key's expiry, and refuses a key that reports none", async () => {
	const token = { api_key: "fw_minted", parent: "accounts/a/users/u" };
	expect(await signIn({ ...token, expire_time: "2026-12-12T17:36:32Z" })).toMatchObject({
		access: "fw_minted",
		accountId: "accounts/a/users/u",
		expires: Date.parse("2026-12-12T17:31:32Z"),
	});
	await expect(signIn(token)).rejects.toThrow("missing expire_time");
});

it.each([
	["priority", 3, [{ usage: { prompt_tokens: 1_000_000 } }]],
	["default", 2, [{ usage: { prompt_tokens: 1_000_000 } }, { service_tier: "default" }]],
] as const)("records the routed model and bills the served tier: %s", async (tier, cost, frames) => {
	const chunks = [...frames, { choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }] }];
	const result = await streamOpenAICompletions(
		{
			...auto,
			cost: { input: 2, output: 0, cacheRead: 0, cacheWrite: 0 },
			serviceTiers: ["priority"],
			serviceTierCost: { priority: 1.5 },
		},
		{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
		{
			apiKey: "fw",
			serviceTier: "priority",
			fetch: captureSseFetch(
				[],
				chunks.map(chunk => JSON.stringify({ id: "1", model: "glm-5p3", choices: [], ...chunk })),
			),
		},
	).result();
	expect(result).toMatchObject({ upstreamModel: "glm-5.3", serviceTier: tier });
	expect(result.usage.cost.total).toBeCloseTo(cost);
});

it("meters a pasted key by looking up the user it belongs to", async () => {
	const routes: Record<string, () => Response> = {
		"/verifyApiKey": () =>
			new Response(null, { headers: { "x-fireworks-account-id": "a", "x-fireworks-developer-email": "u@x.dev" } }),
		"/v1/accounts/a/users": () => Response.json({ users: [{ name: "accounts/a/users/u" }] }),
		"/v1/accounts/a/users/u/nexusPlanUsage": () =>
			Response.json({ rollingWindow: { usedPercent: 40 }, monthly: { usedPercent: 95 } }),
		"/v1/accounts/a/nexusPlans": () => Response.json({ nexusPlans: [{ state: "ACTIVE", level: "ULTRA" }] }),
	};
	const report = await defaultUsageProvider("fireworks-nexus")!.fetchUsage(
		{ provider: "fireworks-nexus", credential: { type: "api_key", apiKey: "fw" } },
		{ fetch: async input => routes[new URL(String(input)).pathname]?.() ?? new Response(null, { status: 404 }) },
	);
	expect(report?.metadata?.subscriptionPlan).toBe("Ultra");
	expect(report?.limits.map(limit => [limit.window?.id, limit.amount.used, limit.status])).toEqual([
		["5h", 40, "ok"],
		["monthly", 95, "warning"],
	]);
});

const EMPTY_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const k31Ultrafast = buildModel({
	id: "kimi-k3.1-pro-ultrafast",
	requestModelId: "accounts/fireworks/routers/kimi-k3p1-pro-ultrafast",
	name: "Kimi K3.1 Pro (Ultrafast)",
	api: "openai-completions",
	provider: "fireworks-nexus",
	baseUrl: "https://api.fireworks.ai/inference/v1",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 0 },
	contextWindow: 1_048_576,
	maxTokens: 131_072,
});

it.each([
	["kimi-k3p1-pro", { content: "OK", reasoning_content: "Plan first." }],
	// Different weights: the trace stays visible text, out of the native reasoning slot.
	["kimi-k3", { content: expect.stringContaining("Plan first.") }],
] as const)("carries Auto reasoning into a pinned K3.1 lane only when K3.1 served it: %s", async (served, expected) => {
	const deltas = [{ reasoning_content: "Plan first." }, { content: "OK" }];
	const routed = await streamOpenAICompletions(
		auto,
		{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
		{
			apiKey: "fw",
			fetch: captureSseFetch(
				[],
				deltas.map((delta, i) =>
					JSON.stringify({
						id: "1",
						model: served,
						choices: [{ index: 0, delta, finish_reason: i === deltas.length - 1 ? "stop" : null }],
					}),
				),
			),
		},
	).result();
	const messages = [routed, { role: "user" as const, content: "go on", timestamp: 1 }];
	const replayed = convertMessages(k31Ultrafast, { messages }, k31Ultrafast.compat).find(m => m.role === "assistant");
	expect(replayed).toEqual({ role: "assistant", ...expected });
});

it("replays real reasoning and omits synthetic '.' placeholders on Fireworks Kimi tool turns", () => {
	const messages = [
		{ role: "user" as const, content: "Inspect a.ts and b.ts", timestamp: 1 },
		// Prior turn from a different model with no text and no thinking (e.g. session handoff).
		{
			role: "assistant" as const,
			api: "google-generative-ai" as const,
			provider: "antigravity-cli",
			model: "gemini-helium",
			content: [{ type: "toolCall" as const, id: "c1", name: "read", arguments: { path: "a.ts" } }],
			usage: EMPTY_USAGE,
			stopReason: "toolUse" as const,
			timestamp: 2,
		},
		{
			role: "toolResult" as const,
			toolCallId: "c1",
			toolName: "read",
			content: [{ type: "text" as const, text: "alpha" }],
			isError: false,
			timestamp: 3,
		},
		// Same-model turn with real thinking and empty visible text.
		{
			role: "assistant" as const,
			api: "openai-completions" as const,
			provider: "fireworks-nexus",
			model: "kimi-k3.1-pro-ultrafast",
			content: [
				{ type: "thinking" as const, thinking: "Read b.ts next.", thinkingSignature: "reasoning_content" },
				{ type: "toolCall" as const, id: "c2", name: "read", arguments: { path: "b.ts" } },
			],
			usage: EMPTY_USAGE,
			stopReason: "toolUse" as const,
			timestamp: 4,
		},
		{
			role: "toolResult" as const,
			toolCallId: "c2",
			toolName: "read",
			content: [{ type: "text" as const, text: "beta" }],
			isError: false,
			timestamp: 5,
		},
	];

	const converted = convertMessages(k31Ultrafast, { messages }, k31Ultrafast.compat).filter(
		m => m.role === "assistant",
	);
	expect(converted).toHaveLength(2);
	expect(converted[0]).toMatchObject({ content: "" });
	expect(converted[0]).not.toHaveProperty("reasoning_content");
	expect(converted[1]).toMatchObject({ content: "", reasoning_content: "Read b.ts next." });
});

it.each(["minimax-m4", "qwen4-max", "glm-5.4"] as const)(
	"replays own reasoning_content and sends prompt_cache_key on Fireworks Nexus %s",
	async id => {
		const model = buildModel({
			id,
			requestModelId: `accounts/fireworks/models/${id}`,
			name: id,
			api: "openai-completions",
			provider: "fireworks-nexus",
			baseUrl: "https://api.fireworks.ai/inference/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 0 },
			contextWindow: 1_048_576,
			maxTokens: 131_072,
		});
		const captured: CapturedRequest[] = [];
		const chunks = [{ choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }] }];
		await streamOpenAICompletions(
			model,
			{
				messages: [
					{ role: "user", content: "Read foo.txt", timestamp: 1 },
					{
						role: "assistant",
						api: "openai-completions",
						provider: "fireworks-nexus",
						model: id,
						content: [
							{ type: "thinking", thinking: "Check foo.txt first.", thinkingSignature: "reasoning_content" },
							{ type: "toolCall", id: "c1", name: "read", arguments: { path: "foo.txt" } },
						],
						usage: EMPTY_USAGE,
						stopReason: "toolUse",
						timestamp: 2,
					},
					{
						role: "toolResult",
						toolCallId: "c1",
						toolName: "read",
						content: [{ type: "text", text: "hello" }],
						isError: false,
						timestamp: 3,
					},
				],
			},
			{
				apiKey: "fw",
				sessionId: "sess-fw-cache",
				fetch: captureSseFetch(
					captured,
					chunks.map(chunk => JSON.stringify({ id: "1", model: id, ...chunk })),
				),
			},
		).result();
		expect(captured[0]?.body).toMatchObject({
			prompt_cache_key: "sess-fw-cache",
			messages: expect.arrayContaining([
				expect.objectContaining({
					role: "assistant",
					content: "",
					reasoning_content: "Check foo.txt first.",
				}),
			]),
		});
	},
);

function openNexusAuth(withLeases: boolean) {
	const sqlite = new SqliteAuthCredentialStore(new Database(":memory:"));
	const store: AuthCredentialStore = withLeases
		? sqlite
		: new Proxy(sqlite, {
				get(target, property) {
					if (property === "tryAcquireCredentialRefreshLease") return undefined;
					const value: unknown = Reflect.get(target, property);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
	const auth = new AuthStorage(store, { usageProviderResolver: () => undefined });
	const disabled: CredentialDisabledEvent[] = [];
	auth.credentials.onDisabled(event => {
		disabled.push(event);
	});
	return { auth, disabled, [Symbol.dispose]: () => auth.close() };
}

it.each([true, false])(
	"disables expired non-refreshing OAuth credentials and keeps unexpired ones active (leases=%s)",
	async withLeases => {
		const refreshSpy = vi.spyOn(oauthUtils, "refreshOAuthToken");
		try {
			using expired = openNexusAuth(withLeases);
			await expired.auth.credentials.set("fireworks-nexus", [
				{
					type: "oauth",
					access: "test-token",
					refresh: "",
					expires: Date.now() - 60_000,
					accountId: "accounts/a/users/u",
				},
			]);
			expect(await expired.auth.keys.getWithCredential("fireworks-nexus", "session-1")).toBeUndefined();
			expect(expired.auth.credentials.has("fireworks-nexus")).toBe(false);
			expect(expired.auth.keys.source("fireworks-nexus", { env: "none" })).toBeUndefined();
			expect(expired.disabled).toEqual([expect.objectContaining({ provider: "fireworks-nexus" })]);

			// Inside the default 60s refresh skew window, a non-refreshing key stays usable without refresh.
			refreshSpy.mockClear();
			using nearExpiry = openNexusAuth(withLeases);
			await nearExpiry.auth.credentials.set("fireworks-nexus", [
				{
					type: "oauth",
					access: "test-token",
					refresh: "",
					expires: Date.now() + 45_000,
					accountId: "accounts/a/users/u",
				},
			]);
			expect(await nearExpiry.auth.keys.getWithCredential("fireworks-nexus", "session-2")).toMatchObject({
				apiKey: "test-token",
			});
			expect(refreshSpy).not.toHaveBeenCalled();

			// Forced refresh (e.g. 401 recovery or oauth.refresh) must preserve real expiry instead of disabling.
			expect(
				await nearExpiry.auth.keys.getWithCredential("fireworks-nexus", "session-2", {
					forceRefresh: true,
					refreshReason: "auth-recovery",
					rejectedAccessToken: "test-token",
				}),
			).toMatchObject({ apiKey: "test-token" });
			const id = nearExpiry.auth.credentials.snapshot().credentials[0]!.id;
			expect((await nearExpiry.auth.oauth.refresh(id)).credential).toMatchObject({
				type: "oauth",
				access: "test-token",
			});
			expect(nearExpiry.auth.credentials.has("fireworks-nexus")).toBe(true);
			expect(nearExpiry.disabled).toEqual([]);
		} finally {
			refreshSpy.mockRestore();
		}
	},
);

it("serves a missing key on the first lookup of an expired login that a live broker disables", async () => {
	const brokerStore = new SqliteAuthCredentialStore(new Database(":memory:"));
	const brokerAuth = new AuthStorage(brokerStore, { usageProviderResolver: () => undefined });
	await brokerAuth.credentials.set("fireworks-nexus", [
		{
			type: "oauth",
			access: "test-token",
			refresh: "",
			expires: Date.now() - 60_000,
			accountId: "accounts/a/users/u",
		},
	]);
	await brokerAuth.credentials.reload();
	const handle = startAuthBroker({
		storage: brokerAuth,
		bind: "127.0.0.1:0",
		bearerTokens: ["t"],
		disableRefresher: true,
	});
	let remote: RemoteAuthCredentialStore | undefined;
	let clientAuth: AuthStorage | undefined;
	try {
		const client = new AuthBrokerClient({ url: handle.url, token: "t" });
		const initial = await client.fetchSnapshot();
		if (initial.status !== 200) throw new Error("expected broker snapshot");
		remote = new RemoteAuthCredentialStore({
			client,
			initialSnapshot: initial.snapshot,
			streamSnapshots: false,
		});
		clientAuth = new AuthStorage(remote, { usageProviderResolver: () => undefined });
		await clientAuth.credentials.reload();
		const disabled: CredentialDisabledEvent[] = [];
		clientAuth.credentials.onDisabled(event => {
			disabled.push(event);
		});

		expect(brokerStore.listAuthCredentials("fireworks-nexus")).toHaveLength(1);
		expect(await clientAuth.keys.getWithCredential("fireworks-nexus", "session-1")).toBeUndefined();
		expect(brokerStore.listAuthCredentials("fireworks-nexus")).toHaveLength(0);
		expect(clientAuth.credentials.has("fireworks-nexus")).toBe(false);
		expect(disabled).toEqual([expect.objectContaining({ provider: "fireworks-nexus" })]);
	} finally {
		clientAuth?.close();
		remote?.close();
		await handle.close();
		brokerAuth.close();
		brokerStore.close();
	}
});

it("keeps an expired broker login active and retryable when broker refresh fails transiently", async () => {
	const brokerStore = new SqliteAuthCredentialStore(new Database(":memory:"));
	const brokerAuth = new AuthStorage(brokerStore, {
		usageProviderResolver: () => undefined,
		refreshOAuthCredential: async () => {
			throw new OAuthError("token endpoint unavailable", {
				kind: "timeout",
				provider: "fireworks-nexus",
			});
		},
	});
	await brokerAuth.credentials.set("fireworks-nexus", [
		{
			type: "oauth",
			access: "test-token",
			refresh: "test-refresh",
			expires: Date.now() - 60_000,
			accountId: "accounts/a/users/u",
		},
	]);
	await brokerAuth.credentials.reload();
	const handle = startAuthBroker({
		storage: brokerAuth,
		bind: "127.0.0.1:0",
		bearerTokens: ["t"],
		disableRefresher: true,
	});
	let remote: RemoteAuthCredentialStore | undefined;
	let clientAuth: AuthStorage | undefined;
	try {
		const client = new AuthBrokerClient({ url: handle.url, token: "t" });
		const initial = await client.fetchSnapshot();
		if (initial.status !== 200) throw new Error("expected broker snapshot");
		remote = new RemoteAuthCredentialStore({
			client,
			initialSnapshot: initial.snapshot,
			streamSnapshots: false,
		});
		clientAuth = new AuthStorage(remote, { usageProviderResolver: () => undefined });
		await clientAuth.credentials.reload();

		await expect(clientAuth.keys.getWithCredential("fireworks-nexus", "session-1")).rejects.toBeInstanceOf(
			OAuthRefreshUnavailableError,
		);
		expect(brokerStore.listAuthCredentials("fireworks-nexus")).toHaveLength(1);
		expect(clientAuth.credentials.has("fireworks-nexus")).toBe(true);
	} finally {
		clientAuth?.close();
		remote?.close();
		await handle.close();
		brokerAuth.close();
		brokerStore.close();
	}
});

it.each([
	["extension", true],
	["extension", false],
	["override", true],
	["override", false],
] as const)(
	"renews a near-expiry login when the %s refresher owns a non-refreshing provider (leases=%s)",
	async (kind, withLeases) => {
		const sqlite = new SqliteAuthCredentialStore(new Database(":memory:"));
		const store: AuthCredentialStore = withLeases
			? sqlite
			: new Proxy(sqlite, {
					get(target, property) {
						if (property === "tryAcquireCredentialRefreshLease") return undefined;
						const value: unknown = Reflect.get(target, property);
						return typeof value === "function" ? value.bind(target) : value;
					},
				});
		const sourceId = "fireworks-nexus-override-test";
		const refreshToken = vi.fn(async (credentials: { access: string; refresh: string; expires: number }) => ({
			...credentials,
			access: "extension-token",
			refresh: "extension-refresh",
			expires: Date.now() + 3_600_000,
		}));
		const override = vi.fn(async (_provider: string, _id: number, credential: { access: string }) => ({
			...credential,
			access: "override-token",
			refresh: "override-refresh",
			expires: Date.now() + 3_600_000,
		}));
		if (kind === "extension") {
			oauthUtils.registerOAuthProvider({
				id: "fireworks-nexus",
				name: "Extension Nexus",
				sourceId,
				login: async () => ({ access: "login-token", refresh: "login-refresh", expires: Date.now() + 3_600_000 }),
				refreshToken,
				getApiKey: credentials => credentials.access,
			});
		}
		const auth = new AuthStorage(store, {
			usageProviderResolver: () => undefined,
			...(kind === "override" ? { refreshOAuthCredential: override } : {}),
		});
		try {
			await auth.credentials.set("fireworks-nexus", [
				{
					type: "oauth",
					access: "test-token",
					refresh: "test-refresh",
					expires: Date.now() + 45_000,
					accountId: "accounts/a/users/u",
				},
			]);
			expect(await auth.keys.get("fireworks-nexus", "session-1")).toBe(
				kind === "extension" ? "extension-token" : "override-token",
			);
			expect(kind === "extension" ? refreshToken.mock.calls.length : override.mock.calls.length).toBe(1);
			expect(auth.credentials.has("fireworks-nexus")).toBe(true);
		} finally {
			auth.close();
			if (kind === "extension") oauthUtils.unregisterOAuthProviders(sourceId);
		}
	},
);
