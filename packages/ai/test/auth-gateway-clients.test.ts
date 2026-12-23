import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { clearCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { type AuthGatewayClient, hashAuthGatewayToken, parseAuthGatewayClients } from "@oh-my-pi/pi-ai/auth-gateway";
import { type AuthAccountPolicies, AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { isUsageLimit, ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { THINKING_BINDING_CONTROLS_BETA } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { streamPiNative } from "@oh-my-pi/pi-ai/providers/pi-native-client";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import type { Api, FetchImpl, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import type { UsageProvider } from "@oh-my-pi/pi-ai/usage";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { anthropicChunks, completionsChunks } from "./helpers/sse-capture";
import { type Gateway, startGateway } from "./helpers/tai7";

const GATEWAY_TOKEN = "gateway-token";
const CI_TOKEN = "ci-token";
const CI_CLIENT: AuthGatewayClient = {
	name: "ci",
	tokenSha256: hashAuthGatewayToken(CI_TOKEN),
	models: ["mock/granted"],
	accounts: { mock: ["account:acc-b"] },
};

const oauthAccount = (suffix: string) => ({
	type: "oauth" as const,
	access: `access-${suffix}`,
	refresh: `refresh-${suffix}`,
	expires: Date.now() + 60 * 60_000,
	accountId: `acc-${suffix}`,
	email: `${suffix}@example.com`,
});

/** A `granted` model on `api` whose upstream answers `body` and records each request's headers. */
function grantedUpstream(api: "openai-completions" | "anthropic-messages", body: string) {
	const received: Headers[] = [];
	const fetchImpl: FetchImpl = async (_input, init) => {
		received.push(new Headers(init?.headers));
		return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
	};
	const model = buildModel({
		id: "granted",
		name: "granted",
		provider: "mock",
		api,
		baseUrl: "https://upstream.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 128,
	});
	return { received, fetchImpl, model };
}

describe("auth-gateway scoped clients", () => {
	let storage: AuthStorage;
	let gateway: Gateway | undefined;

	beforeEach(async () => {
		registerMockApi();
		storage = await AuthStorage.create(":memory:");
		await storage.credentials.set("mock", [
			oauthAccount("a"),
			oauthAccount("b"),
			{ type: "api_key", key: "stored-key" },
		]);
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
			const credential = credentials[provider];
			return credential ? { newCredentials: credential, apiKey: credential.access } : null;
		});
	});

	afterEach(async () => {
		if (gateway) await gateway.close();
		else storage.close();
		gateway = undefined;
		vi.restoreAllMocks();
		clearCustomApis();
	});

	/**
	 * Serve `models` the way `serve` resolves its catalog: a `provider/id` names one model,
	 * a bare id the first listed model of that id the caller accepts.
	 */
	async function boot(
		models: Model<Api>[],
		clients: readonly AuthGatewayClient[] | undefined,
		{ bearerTokens = [GATEWAY_TOKEN], fetch }: { bearerTokens?: string[]; fetch?: FetchImpl } = {},
	): Promise<Gateway> {
		const byKey = new Map<string, Model<Api>>(models.map(model => [`${model.provider}/${model.id}`, model]));
		gateway = await startGateway({
			bearerTokens,
			storage,
			resolveModel: (id, options) => {
				const accepts = options?.accepts ?? (() => true);
				const qualified = byKey.get(id);
				if (qualified) return accepts(qualified) ? qualified : undefined;
				return models.find(model => model.id === id && accepts(model));
			},
			listModels: () => byKey.values(),
			clients,
			fetch,
		});
		return gateway;
	}

	const send = (token: string, route: string, body: object, headers: Record<string, string> = {}) =>
		fetch(`${gateway!.url}${route}`, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...headers },
			body: JSON.stringify(body),
		});
	const chat = (token: string, model: string, promptCacheKey?: string, stream = false) =>
		send(token, "/v1/chat/completions", {
			model,
			messages: [{ role: "user", content: "hi" }],
			stream,
			prompt_cache_key: promptCacheKey,
		});
	const get = (token: string, route: string) =>
		fetch(`${gateway!.url}${route}`, { headers: { Authorization: `Bearer ${token}` } });
	async function answer(response: Response): Promise<string | null | undefined> {
		const body = (await response.json()) as { choices?: Array<{ message?: { content?: string | null } }> };
		return body.choices?.[0]?.message?.content;
	}
	const listed = async (token: string) =>
		((await (await get(token, "/v1/models")).json()) as { data: Array<{ id: string }> }).data.map(row => row.id);

	it.each(["/v1/pi/stream", "/v1/chat/completions", "/v1/messages", "/v1/responses"])(
		"drops scoped caller headers on %s without dropping the bound credential or unscoped headers",
		async route => {
			const chunks = [...completionsChunks("ok", "granted"), "[DONE]"];
			const { received, fetchImpl, model } = grantedUpstream(
				"openai-completions",
				chunks.map(chunk => `data: ${chunk}\n\n`).join(""),
			);
			await boot([model], [CI_CLIENT], { fetch: fetchImpl });
			const callerHeaders = {
				Host: "caller.invalid",
				Authorization: "Bearer caller-key",
				"OpenAI-Organization": "caller-org",
				"x-proof-neutral": "caller-marker",
			};
			const outer = {
				"openai-project": "outer-project",
				"chatgpt-account-id": "outer-account",
				"x-stainless-proof": "outer-marker",
				"anthropic-beta": THINKING_BINDING_CONTROLS_BETA,
			};
			for (const stream of [false, true]) {
				for (const token of [CI_TOKEN, GATEWAY_TOKEN]) {
					const body =
						route === "/v1/pi/stream"
							? {
									modelId: "mock/granted",
									context: { messages: [{ role: "user", content: "hi", timestamp: 1 }] },
									options: { headers: callerHeaders },
									stream,
								}
							: {
									model: "mock/granted",
									messages: [{ role: "user", content: "hi" }],
									input: "hi",
									max_tokens: 128,
									stream,
								};
					const response = await send(token, route, body, outer);
					expect(response.status).toBe(200);
					expect(await response.text()).toContain("ok");
					expect(received).toHaveLength(1);
					const headers = received.pop()!;
					const scoped = token === CI_TOKEN;
					if (scoped) {
						expect(headers.get("authorization")).toBe("Bearer access-b");
						expect(headers.get("host")).not.toBe("caller.invalid");
					}
					if (scoped || route === "/v1/pi/stream") {
						expect(headers.get("openai-organization")).toBe(scoped ? null : "caller-org");
						expect(headers.get("x-proof-neutral")).toBe(scoped ? null : "caller-marker");
					}
					for (const name in outer) {
						expect(headers.get(name)).toBe(scoped ? null : outer[name as keyof typeof outer]);
					}
				}
			}
		},
	);

	it("drops a scoped caller's anthropic-user-profile-id on /v1/messages but encodes its stream like the gateway token's", async () => {
		const frames = anthropicChunks("ok").map(
			chunk => `event: ${(JSON.parse(chunk) as { type: string }).type}\ndata: ${chunk}\n\n`,
		);
		const { received, fetchImpl, model } = grantedUpstream("anthropic-messages", frames.join(""));
		await boot([model], [CI_CLIENT], { fetch: fetchImpl });
		const seen: Array<{ profile: string | null; frames: unknown[] }> = [];
		for (const token of [CI_TOKEN, GATEWAY_TOKEN]) {
			const response = await send(
				token,
				"/v1/messages",
				{ model: "mock/granted", max_tokens: 128, stream: true, messages: [{ role: "user", content: "hi" }] },
				{ "anthropic-user-profile-id": "caller-profile", "anthropic-beta": THINKING_BINDING_CONTROLS_BETA },
			);
			expect(response.status).toBe(200);
			const wire = (await response.text())
				.split("\n")
				.filter(line => line.startsWith("data: "))
				.map(line => JSON.parse(line.slice(6)) as { type: string; message?: { id?: string } })
				.filter(frame => frame.type !== "ping");
			// Each response mints its own message id.
			for (const frame of wire) if (frame.message) frame.message.id = "msg";
			expect(received).toHaveLength(1);
			seen.push({ profile: received.pop()!.get("anthropic-user-profile-id"), frames: wire });
		}
		const [scoped, unscoped] = seen;
		expect([scoped.profile, unscoped.profile]).toEqual([null, "caller-profile"]);
		// The caller's binding-controls beta still shapes its response.
		expect(scoped.frames[0]).toMatchObject({ type: "message_start", message: { input_transformations: [] } });
		expect(scoped.frames).toEqual(unscoped.frames);
	});

	it.each([
		{ caller: "scoped", token: CI_TOKEN, textVerbosity: "low" },
		{ caller: "ordinary", token: GATEWAY_TOKEN, textVerbosity: "high" },
	] as const)("forwards pi-native textVerbosity for a $caller caller", async ({ token, textVerbosity }) => {
		const granted = createMockModel({ provider: "mock", id: "granted", handler: { content: ["ok"] } });
		const { url } = await boot([granted], [CI_CLIENT]);
		const result = await streamPiNative(
			{ ...granted, baseUrl: url },
			{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
			{ apiKey: token, textVerbosity },
		).result();
		expect(result.stopReason).toBe("stop");
		expect(granted.calls[0]?.options?.textVerbosity).toBe(textVerbosity);
	});

	it("keeps a scoped caller's model options on /v1/pi/stream and drops its attribution and billing options", async () => {
		const granted = createMockModel({ provider: "mock", id: "granted", handler: { content: ["ok"] } });
		await boot([granted], [CI_CLIENT]);
		const callerOptions = {
			userProfileId: "caller-profile",
			initiatorOverride: "agent",
			serviceTier: "priority",
			temperature: 0.5,
		} satisfies SimpleStreamOptions;
		for (const token of [CI_TOKEN, GATEWAY_TOKEN]) {
			const response = await send(token, "/v1/pi/stream", {
				modelId: "mock/granted",
				context: { messages: [{ role: "user", content: "hi", timestamp: 1 }] },
				options: callerOptions,
				stream: false,
			});
			expect(response.status).toBe(200);
		}
		expect(
			granted.calls.map(({ options }) => ({
				userProfileId: options?.userProfileId,
				initiatorOverride: options?.initiatorOverride,
				serviceTier: options?.serviceTier,
				temperature: options?.temperature,
			})),
		).toEqual([
			{ userProfileId: undefined, initiatorOverride: undefined, serviceTier: undefined, temperature: 0.5 },
			callerOptions,
		]);
	});

	it.each(["/v1/pi/stream", "/v1/chat/completions"])(
		"does not let a scoped caller's service tier choose a credential on %s",
		async route => {
			const callerToken = "unbound-token";
			const granted = Object.assign(
				createMockModel({
					provider: "mock",
					id: "granted",
					handler: (_context, options) => ({ content: [`served:${options?.apiKey}`] }),
				}),
				{
					accountAccess: {
						"acc-a": { serviceTiers: [] },
						"acc-b": { serviceTiers: [] },
					},
				},
			);
			await boot(
				[granted],
				[{ name: "unbound", tokenSha256: hashAuthGatewayToken(callerToken), models: ["mock/granted"] }],
			);
			const body = (token: string) =>
				route === "/v1/pi/stream"
					? {
							modelId: "mock/granted",
							context: { messages: [{ role: "user", content: "hi", timestamp: 1 }] },
							options: { serviceTier: "priority", sessionId: token },
							stream: false,
						}
					: {
							model: "mock/granted",
							messages: [{ role: "user", content: "hi" }],
							service_tier: "priority",
							prompt_cache_key: token,
							stream: false,
						};

			const scoped = await send(callerToken, route, body(callerToken));
			expect(scoped.status).toBe(200);
			expect(granted.calls.at(-1)?.options?.apiKey).toMatch(/^access-/);

			const unscoped = await send(GATEWAY_TOKEN, route, body(GATEWAY_TOKEN));
			expect(unscoped.status).toBe(200);
			expect(granted.calls.at(-1)?.options?.apiKey).toBe("stored-key");
		},
	);

	it("serves a client only from its bound account, never a sibling account or API key", async () => {
		let accountBExhausted = false;
		const granted = createMockModel({
			provider: "mock",
			id: "granted",
			handler: (_context, options) => {
				if (accountBExhausted && options?.apiKey === "access-b") {
					throw new ProviderHttpError("Usage limit reached", 429, { code: "insufficient_quota" });
				}
				return { content: [`served:${options?.apiKey}`] };
			},
		});
		await boot([granted], [CI_CLIENT]);
		expect(await answer(await chat(CI_TOKEN, "mock/granted", "conversation-1"))).toBe("served:access-b");

		accountBExhausted = true;
		granted.reset();
		expect((await chat(CI_TOKEN, "mock/granted", "conversation-2")).status).toBe(429);
		expect(granted.calls.map(call => call.options?.apiKey)).toEqual(["access-b"]);

		// The gateway token keeps today's behavior: recovery moves to another credential.
		const unscoped = await chat(GATEWAY_TOKEN, "mock/granted", "conversation-3");
		expect(unscoped.status).toBe(200);
		expect(await answer(unscoped)).not.toBe("served:access-b");
	});

	it("refuses models outside a client's grants before any credential lookup", async () => {
		// Listed first, so a bare `shared` resolves here for unscoped callers.
		const decoy = createMockModel({ provider: "alpha", id: "shared" });
		const granted = createMockModel({ provider: "mock", id: "granted", handler: { content: ["ok"] } });
		const shared = createMockModel({
			provider: "mock",
			id: "shared",
			handler: (_context, options) => ({ content: [`shared:${options?.apiKey}`] }),
		});
		const other = createMockModel({ provider: "mock", id: "other", handler: { content: ["refused"] } });
		// An aggregator-style id that spells another provider's qualified id.
		const lookalike = createMockModel({ provider: "mock", id: "alpha/shared", handler: { content: ["lookalike"] } });
		const grants = ["mock/granted", "mock/shared", "mock/alpha/shared"];
		await boot([decoy, granted, shared, other, lookalike], [{ ...CI_CLIENT, models: grants }]);
		const lookups = vi.spyOn(storage.keys, "getWithCredential");

		expect((await chat(CI_TOKEN, "mock/other")).status).toBe(404);
		expect(other.calls).toHaveLength(0);
		expect(lookups).not.toHaveBeenCalled();
		// A refused provider-qualified id is never reread as another provider's bare id.
		expect((await chat(CI_TOKEN, "alpha/shared")).status).toBe(404);
		expect(lookalike.calls).toHaveLength(0);

		expect(await answer(await chat(CI_TOKEN, "shared"))).toBe("shared:access-b");
		expect(decoy.calls).toHaveLength(0);
		expect(await listed(CI_TOKEN)).toEqual(grants);
		expect((await get(CI_TOKEN, "/v1/usage")).status).toBe(403);
		expect((await get(CI_TOKEN, "/v1/credentials/check")).status).toBe(403);
	});

	it("refuses every provider its accounts omit, even without a models list", async () => {
		const unbound = createMockModel({ provider: "alpha", id: "free", handler: { content: ["unbound"] } });
		const bound = createMockModel({
			provider: "mock",
			id: "granted",
			handler: (_context, options) => ({ content: [`served:${options?.apiKey}`] }),
		});
		await storage.credentials.set("alpha", [{ type: "api_key", key: "alpha-key" }]);
		await boot([unbound, bound], [{ name: "ci", tokenSha256: CI_CLIENT.tokenSha256, accounts: CI_CLIENT.accounts }]);

		expect((await chat(CI_TOKEN, "alpha/free")).status).toBe(404);
		expect(unbound.calls).toHaveLength(0);
		expect(await answer(await chat(CI_TOKEN, "mock/granted"))).toBe("served:access-b");
		expect(await listed(CI_TOKEN)).toEqual(["mock/granted"]);
		// The gateway token still reaches the unbound provider.
		expect(await answer(await chat(GATEWAY_TOKEN, "alpha/free"))).toBe("unbound");
	});

	it("keeps bearer auth on for an empty table and refuses a removed client's token", async () => {
		const granted = createMockModel({ provider: "mock", id: "granted", handler: { content: ["ok"] } });
		const { url, handle } = await boot([granted], [], { bearerTokens: [] });
		expect((await fetch(`${url}/v1/models`)).status).toBe(401);

		handle.setClients([CI_CLIENT]);
		expect((await chat(CI_TOKEN, "mock/granted")).status).toBe(200);
		// A client's token anywhere but Authorization is refused, like the gateway token.
		expect((await get(CI_TOKEN, `/v1/models?key=${CI_TOKEN}`)).status).toBe(400);

		handle.setClients([]);
		expect((await chat(CI_TOKEN, "mock/granted")).status).toBe(401);
		expect(() =>
			handle.setClients([
				{ name: "impostor", tokenSha256: hashAuthGatewayToken(CI_TOKEN).toUpperCase() },
				CI_CLIENT,
			]),
		).toThrow("same tokenSha256");
	});

	it("refuses a client that claims the gateway token", async () => {
		await expect(boot([], [{ name: "impostor", tokenSha256: hashAuthGatewayToken(GATEWAY_TOKEN) }])).rejects.toThrow(
			"gateway token's digest",
		);
	});

	it.each([false, true])(
		"keeps a request admitted before a token rotation on its own account for a late retry (stream: %p)",
		async stream => {
			const entered = Promise.withResolvers<void>();
			const proceed = Promise.withResolvers<void>();
			const granted = createMockModel({
				provider: "mock",
				id: "granted",
				handler: async (_context, options) => {
					if (options?.apiKey === "access-a") {
						entered.resolve();
						await proceed.promise;
						throw new ProviderHttpError("Usage limit reached", 429, { code: "insufficient_quota" });
					}
					return { content: [`served:${options?.apiKey}`] };
				},
			});
			const { handle } = await boot([granted], [{ ...CI_CLIENT, accounts: { mock: ["account:acc-a"] } }]);

			const inFlight = chat(CI_TOKEN, "mock/granted", undefined, stream);
			await entered.promise;
			// The name moves to a new token bound to account b while the old token's request waits to retry.
			handle.setClients([{ ...CI_CLIENT, tokenSha256: hashAuthGatewayToken("ci-token-2") }]);
			proceed.resolve();

			const old = await inFlight;
			if (stream) expect(await old.text()).toContain("Usage limit reached");
			else expect(old.status).toBe(429);
			expect(granted.calls.map(call => call.options?.apiKey)).toEqual(["access-a"]);
			expect((await chat(CI_TOKEN, "mock/granted")).status).toBe(401);
			expect(await answer(await chat("ci-token-2", "mock/granted"))).toBe("served:access-b");
		},
	);

	it("lifts a retired client's restriction after its last request, and every restriction on close", async () => {
		const restrict = vi.spyOn(storage.sessions, "restrict");
		const entered = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const granted = createMockModel({
			provider: "mock",
			id: "granted",
			handler: async () => {
				entered.resolve();
				await proceed.promise;
				return { content: ["ok"] };
			},
		});
		const { handle } = await boot([granted], [CI_CLIENT]);
		const accountA = storage.credentials
			.list("mock")
			.find(row => row.credential.type === "oauth" && row.credential.accountId === "acc-a");
		if (!accountA) throw new Error("account a is not stored");
		// CI_CLIENT is bound to account b, so account a is refused while its restriction holds.
		const restricted = (call: number): boolean =>
			!storage.sessions.permits("mock", restrict.mock.calls[call]?.[1] ?? "", accountA.id);
		expect(restricted(0)).toBe(true);

		const inFlight = chat(CI_TOKEN, "mock/granted");
		await entered.promise;
		handle.setClients([]);
		expect(restricted(0)).toBe(true);
		proceed.resolve();
		expect((await inFlight).status).toBe(200);
		expect(restricted(0)).toBe(false);

		handle.setClients([CI_CLIENT]);
		expect(restricted(1)).toBe(true);
		await handle.close();
		expect(restricted(1)).toBe(false);
	});

	it("never shares retained provider state between clients", async () => {
		const states: unknown[] = [];
		const granted = createMockModel({
			provider: "mock",
			id: "granted",
			handler: (_context, options) => {
				states.push(options?.providerSessionState);
				return { content: ["ok"] };
			},
		});
		await boot([granted], [CI_CLIENT, { name: "ops", tokenSha256: hashAuthGatewayToken("ops-token") }]);
		for (const token of [CI_TOKEN, "ops-token", GATEWAY_TOKEN, CI_TOKEN]) {
			expect((await chat(token, "mock/granted", "same-key")).status).toBe(200);
		}
		expect(new Set(states).size).toBe(3);
		expect(states[3]).toBe(states[0]);
	});

	describe("reservePct", () => {
		const HOUR = 60 * 60_000;
		const NOW = Date.now();
		/** Used fraction and reset delay of each account's usage windows; an absent account reports nothing. */
		const windows = new Map<string, Array<{ used: number; resetInMs: number }>>();
		const usageProvider: UsageProvider = {
			id: "mock",
			async fetchUsage({ credential }) {
				const limits = credential.accountId ? windows.get(credential.accountId) : undefined;
				if (!limits) return null;
				return {
					provider: "mock",
					fetchedAt: NOW,
					limits: limits.map(({ used, resetInMs }, i) => ({
						id: `mock:${i}`,
						label: `window ${i}`,
						scope: { provider: "mock", windowId: `${i}` },
						window: { id: `${i}`, label: `window ${i}`, durationMs: 168 * HOUR, resetsAt: NOW + resetInMs },
						amount: { unit: "percent", usedFraction: used },
					})),
					metadata: { accountId: credential.accountId },
				};
			},
		};
		const BOTH: AuthGatewayClient = {
			...CI_CLIENT,
			accounts: { mock: ["account:acc-a", "account:acc-b"] },
			reservePct: 30,
		};
		const servedBy = createMockModel({
			provider: "mock",
			id: "granted",
			handler: (_context, options) => ({ content: [`served:${options?.apiKey}`] }),
		});

		/** Replace the suite's storage with one whose `mock` accounts report usage. */
		async function reportingStorage(accountPolicies?: AuthAccountPolicies): Promise<void> {
			storage.close();
			storage = await AuthStorage.create(":memory:", {
				accountPolicies,
				usageProviderResolver: provider => (provider === "mock" ? usageProvider : undefined),
			});
			await storage.credentials.set("mock", [oauthAccount("a"), oauthAccount("b")]);
		}

		beforeEach(() => {
			windows.clear();
			servedBy.reset();
			vi.spyOn(Date, "now").mockReturnValue(NOW);
		});

		it("serves a client from an account outside its reserve and refuses it with a Retry-After once none is", async () => {
			await reportingStorage();
			windows.set("acc-a", [{ used: 0.5, resetInMs: 2 * HOUR }]);
			windows.set("acc-b", [{ used: 0.75, resetInMs: 3 * HOUR }]);
			await boot([servedBy], [BOTH]);
			expect(await answer(await chat(CI_TOKEN, "mock/granted"))).toBe("served:access-a");

			// The pinned account drops into reserve while the other leaves it.
			windows.set("acc-a", [
				{ used: 0.8, resetInMs: 2 * HOUR },
				{ used: 0.75, resetInMs: HOUR },
			]);
			windows.set("acc-b", [{ used: 0.1, resetInMs: 3 * HOUR }]);
			await storage.usage.invalidate("mock");
			expect(await answer(await chat(CI_TOKEN, "mock/granted"))).toBe("served:access-b");

			windows.set("acc-b", [{ used: 0.9, resetInMs: 3 * HOUR }]);
			await storage.usage.invalidate("mock");
			servedBy.reset();
			const refused = await chat(CI_TOKEN, "mock/granted");
			expect(refused.status).toBe(429);
			// The earliest reset of a window holding either account: a's second window.
			expect(refused.headers.get("retry-after")).toBe(String(HOUR / 1000));
			const { error } = (await refused.json()) as { error: { type: string; message: string } };
			expect(error.type).toBe("rate_limit_error");
			expect(error.message).toContain("auth-gateway client ci");
			expect(error.message).toContain("30%");
			// The client's own omp has only this text to see a usage limit by (`retry.fallbackOn: usage-limit`).
			expect(isUsageLimit(new ProviderHttpError(error.message, refused.status))).toBe(true);
			expect(servedBy.calls).toHaveLength(0);

			// The gateway token is not held by a client's reserve.
			expect((await chat(GATEWAY_TOKEN, "mock/granted")).status).toBe(200);
		});

		it("holds an account inside its own larger reserve and one whose usage cannot be measured", async () => {
			await reportingStorage([{ provider: "mock", account: { accountId: "acc-a" }, reservePct: 60 }]);
			await boot([servedBy], [BOTH]);
			// Neither reports: refused, but not as spent quota.
			const unmeasured = await chat(CI_TOKEN, "mock/granted");
			expect(unmeasured.status).toBe(429);
			const { error } = (await unmeasured.json()) as { error: { message: string } };
			expect(isUsageLimit(new ProviderHttpError(error.message, unmeasured.status))).toBe(false);

			// a has 50% left, above the client's 30% but inside its own 60%; b reports nothing.
			windows.set("acc-a", [{ used: 0.5, resetInMs: 2 * HOUR }]);
			await storage.usage.invalidate("mock");
			expect((await chat(CI_TOKEN, "mock/granted")).status).toBe(429);
			expect(servedBy.calls).toHaveLength(0);
		});

		it("refuses until a blocked account's block lifts when it is the only one outside the reserve", async () => {
			await reportingStorage([{ provider: "mock", account: { accountId: "acc-a" }, reservePct: 60 }]);
			windows.set("acc-a", [{ used: 0.5, resetInMs: 2 * HOUR }]);
			windows.set("acc-b", [{ used: 0.1, resetInMs: 3 * HOUR }]);
			const b = storage.credentials
				.list("mock")
				.find(row => row.credential.type === "oauth" && row.credential.accountId === "acc-b");
			storage.blocks.upsert({
				credentialId: b!.id,
				providerKey: "mock:oauth",
				blockScope: "",
				blockedUntilMs: NOW + HOUR / 6,
			});
			const { handle } = await boot([servedBy], [BOTH]);
			const refused = await chat(CI_TOKEN, "mock/granted");
			expect(refused.status).toBe(429);
			// b is never measured while blocked; its block lifts before a's window resets.
			expect(refused.headers.get("retry-after")).toBe(String(HOUR / 6 / 1000));
			expect(servedBy.calls).toHaveLength(0);

			// No reset or lifted block brings an account above a 100% reserve.
			handle.setClients([{ ...BOTH, reservePct: 100 }]);
			const closed = await chat(CI_TOKEN, "mock/granted");
			expect(closed.status).toBe(429);
			expect(closed.headers.get("retry-after")).toBeNull();
		});

		it("waits for an expired report to refresh instead of serving from it", async () => {
			await reportingStorage();
			windows.set("acc-b", [{ used: 0.1, resetInMs: 2 * HOUR }]);
			await boot([servedBy], [{ ...BOTH, accounts: { mock: ["account:acc-b"] } }]);
			expect((await chat(CI_TOKEN, "mock/granted")).status).toBe(200);
			servedBy.reset();

			windows.set("acc-b", [{ used: 0.96, resetInMs: 2 * HOUR }]);
			vi.spyOn(Date, "now").mockReturnValue(NOW + HOUR / 5);
			const fetchUsage = usageProvider.fetchUsage;
			vi.spyOn(usageProvider, "fetchUsage").mockImplementation(async (...args) => {
				// Answer on a later event-loop turn, as a network fetch does.
				for (let turn = 0; turn < 3; turn++) {
					const { promise, resolve } = Promise.withResolvers<void>();
					setImmediate(resolve);
					await promise;
				}
				return fetchUsage(...args);
			});
			expect((await chat(CI_TOKEN, "mock/granted")).status).toBe(429);
			expect(servedBy.calls).toHaveLength(0);
		});

		it("does not serve an account that replaced the measured one while the request was prepared", async () => {
			storage.close();
			const store = await SqliteAuthCredentialStore.open(":memory:");
			storage = new AuthStorage(
				Object.assign(store, {
					prepareForRequest: async (id: number) => {
						store.updateAuthCredential(id, oauthAccount("b"));
						return true;
					},
				}),
				{ usageProviderResolver: provider => (provider === "mock" ? usageProvider : undefined) },
			);
			await storage.credentials.set("mock", [oauthAccount("a")]);
			windows.set("acc-a", [{ used: 0.1, resetInMs: 2 * HOUR }]);
			windows.set("acc-b", [{ used: 0.95, resetInMs: 3 * HOUR }]);
			await boot([servedBy], [BOTH]);
			expect((await chat(CI_TOKEN, "mock/granted")).ok).toBe(false);
			expect(servedBy.calls).toHaveLength(0);
		});

		it("refuses a reserve on a provider that reports no usage when the table loads", async () => {
			const error = await boot([], [{ ...CI_CLIENT, reservePct: 10 }]).then(
				() => undefined,
				(rejection: unknown) => rejection,
			);
			expect(String(error)).toContain('provider "mock" reports no usage');
		});
	});
});

describe("parseAuthGatewayClients", () => {
	const digest = hashAuthGatewayToken(CI_TOKEN);

	it.each([
		["text that is not JSON", "{", "not valid JSON"],
		["a misspelled field", { ci: { tokenSha256: digest, model: ["mock/granted"] } }, 'unknown field "model"'],
		["a truncated digest", { ci: { tokenSha256: digest.slice(1) } }, "64 hex digits"],
		["a glob inside a model id", { ci: { tokenSha256: digest, models: ["mock/gran*"] } }, '"provider/*"'],
		["whitespace inside a grant", { ci: { tokenSha256: digest, models: ["mock /granted"] } }, '"provider/*"'],
		[
			"an account provider id with surrounding whitespace, which would leave mock unbound",
			{ ci: { tokenSha256: digest, accounts: { "mock ": ["account:acc-b"] } } },
			"provider id",
		],
		[
			"identity keys that are not a list",
			{ ci: { tokenSha256: digest, accounts: { mock: "account:acc-b" } } },
			"list",
		],
		[
			"a model grant for a provider its accounts do not bind",
			{ ci: { tokenSha256: digest, models: ["mock/granted", "alpha/*"], accounts: { mock: ["account:acc-b"] } } },
			'grants provider "alpha"',
		],
		[
			"two clients with one token",
			{ ci: { tokenSha256: digest }, ops: { tokenSha256: digest.toUpperCase() } },
			"same",
		],
		["a reserve without accounts to hold it on", { ci: { tokenSha256: digest, reservePct: 20 } }, 'needs "accounts"'],
		[
			"a reserve whose accounts list no identity",
			{ ci: { tokenSha256: digest, accounts: { mock: [] }, reservePct: 20 } },
			'needs "accounts"',
		],
		[
			"a reserve outside 0-100",
			{ ci: { tokenSha256: digest, accounts: { mock: ["account:acc-b"] }, reservePct: 120 } },
			"0 to 100",
		],
	])("rejects a whole file with %s", (_label, file, message) => {
		expect(() => parseAuthGatewayClients(typeof file === "string" ? file : JSON.stringify(file))).toThrow(message);
	});
});
