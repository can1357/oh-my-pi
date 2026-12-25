import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { clearCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { AuthBrokerClient, RemoteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-broker";
import { type AuthGatewayClient, hashAuthGatewayToken, parseAuthGatewayClients } from "@oh-my-pi/pi-ai/auth-gateway";
import { type AuthAccountPolicies, AuthStorage, REMOTE_REFRESH_SENTINEL } from "@oh-my-pi/pi-ai/auth-storage";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { THINKING_BINDING_CONTROLS_BETA } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { streamPiNative } from "@oh-my-pi/pi-ai/providers/pi-native-client";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import type { Api, FetchImpl, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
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

	/** Replace `storage` with broker Claude accounts whose usage only inference headers report. */
	async function headerOnlyClaude(ids: string[], accountPolicies?: AuthAccountPolicies) {
		storage.close();
		const broker = new AuthBrokerClient({ url: "http://127.0.0.1:9", token: "unused" });
		const now = Date.now();
		vi.spyOn(broker, "fetchUsage").mockResolvedValue({ generatedAt: now, reports: [] });
		const credentials = ids.map((id, i) => ({
			id: i + 1,
			provider: "anthropic",
			identityKey: `email:${id}@example.com`,
			credential: {
				type: "oauth" as const,
				email: `${id}@example.com`,
				access: `access-${id}`,
				refresh: REMOTE_REFRESH_SENTINEL,
				expires: now + 3_600_000,
			},
			rotatesInMs: null,
		}));
		const store = new RemoteAuthCredentialStore({
			client: broker,
			streamSnapshots: false,
			initialSnapshot: {
				generation: 1,
				generatedAt: now,
				serverNowMs: now,
				credentials,
				refresher: { enabled: false, intervalMs: 0, skewMs: 0, nextSweepInMs: Number.MAX_SAFE_INTEGER },
			},
		});
		storage = new AuthStorage(store, { accountPolicies });
		await storage.credentials.reload();
		return { now, credentials };
	}

	it.each([
		{ window: "unknown" },
		{ window: "weekly" },
		{ window: "five-hour" },
		{ window: "unknown", priority: 1 },
		{ window: "five-hour", priority: 1 },
	])("routes scoped Claude conversations with no profile access: %j", async ({ window, priority }) => {
		const ids = ["a", "b", "c", "d", "e"];
		const { now, credentials } = await headerOnlyClaude(
			ids,
			priority === undefined
				? undefined
				: ids.map(id => ({ provider: "anthropic", account: { email: `${id}@example.com` }, priority })),
		);
		const frames = anthropicChunks("ok")
			.map(chunk => {
				const event: { type: string } = JSON.parse(chunk);
				return `event: ${event.type}\ndata: ${chunk}\n\n`;
			})
			.join("");
		const { model } = grantedUpstream("anthropic-messages", frames);
		const served: string[] = [];
		const fetch: FetchImpl = async (_input, init) => {
			const request = new Headers(init?.headers);
			const key = request.get("x-api-key") ?? request.get("authorization")?.replace(/^Bearer /, "");
			if (!key) throw new Error("Missing upstream credential");
			served.push(key);
			const hot = key === served[0];
			const headers = new Headers({ "content-type": "text/event-stream" });
			if (window !== "unknown") {
				headers.set("anthropic-ratelimit-unified-5h-utilization", hot && window === "five-hour" ? "0.9" : "0.1");
				headers.set("anthropic-ratelimit-unified-7d-utilization", hot && window === "weekly" ? "1" : "0.37");
				headers.set("anthropic-ratelimit-unified-5h-reset", String(Math.floor(now / 1000) + 3600));
				headers.set("anthropic-ratelimit-unified-7d-reset", String(Math.floor(now / 1000) + 86400));
			}
			return new Response(frames, { headers });
		};
		const pools = { pool: credentials.slice(0, 3), engineer: credentials.slice(3) };
		// Fix the two client namespaces so the conversation hashes are repeatable.
		const uuid = vi
			.spyOn(crypto, "randomUUID")
			.mockReturnValueOnce("00000000-0000-4000-8000-000000000001")
			.mockReturnValueOnce("00000000-0000-4000-8000-000000000002");
		await boot(
			[{ ...model, provider: "anthropic" }],
			Object.entries(pools).map(([name, members]) => ({
				name,
				tokenSha256: hashAuthGatewayToken(name),
				accounts: { anthropic: members.map(row => row.identityKey) },
			})),
			{ fetch },
		);
		uuid.mockRestore();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		for (const [name, members] of Object.entries(pools)) {
			served.length = 0;
			const ask = async (id: number, stream: boolean) => {
				const response = await send(name, "/v1/messages", {
					model: "anthropic/granted",
					max_tokens: 128,
					stream,
					messages: [{ role: "user", content: `conversation ${id}` }],
				});
				expect(await response.text()).toContain("ok");
				return served.at(-1);
			};
			await ask(0, true);
			// Past the broker's 15 s cache and the 60 s header-update interval.
			clock.mockReturnValue(Date.now() + 90_000);
			for (let i = 1; i <= 16; i++) await ask(i, false);
			expect(new Set(served)).toEqual(new Set(members.map(row => row.credential.access)));
			if (window !== "unknown") expect(served.slice(1)).not.toContain(served[0]);
			// The first conversation keeps its warm account unless that account is spent. A
			// priority policy re-ranks warm pins, so it also moves off a five-hour account at 90%.
			const repeat = await ask(0, false);
			if (window === "weekly" || (window === "five-hour" && priority !== undefined)) {
				expect(repeat).not.toBe(served[0]);
			} else {
				expect(repeat).toBe(served[0]);
			}
		}
	});

	it("keeps local restricted Claude sessions on the measured account", async () => {
		const { now, credentials } = await headerOnlyClaude(["a", "b", "c"]);
		const keys = credentials.map(row => row.identityKey);
		storage.sessions.restrict("anthropic", "warm", keys);
		const warm = await storage.keys.get("anthropic", "warm");
		const headers = {
			"anthropic-ratelimit-unified-5h-utilization": "0.1",
			"anthropic-ratelimit-unified-7d-utilization": "0.1",
			"anthropic-ratelimit-unified-5h-reset": String(Math.floor(now / 1000) + 3600),
			"anthropic-ratelimit-unified-7d-reset": String(Math.floor(now / 1000) + 86400),
		};
		expect(storage.usage.ingestHeaders("anthropic", headers, { sessionId: "warm" })).toBe(true);
		// Without the gateway's spread opt-in, no new session samples an unmeasured account.
		for (let i = 0; i < 12; i++) {
			storage.sessions.restrict("anthropic", `local-${i}`, keys);
			expect(await storage.keys.get("anthropic", `local-${i}`)).toBe(warm);
		}
	});

	it("keeps one account pin per client for a multi-account binding outside Claude", async () => {
		await storage.credentials.set("mock", ["a", "b", "c"].map(oauthAccount));
		const granted = createMockModel({
			provider: "mock",
			id: "granted",
			handler: (_context, options) => ({ content: [`served:${options?.apiKey}`] }),
		});
		await boot(
			[granted],
			[{ ...CI_CLIENT, accounts: { mock: ["account:acc-a", "account:acc-b", "account:acc-c"] } }],
		);
		const served = new Set<string | null | undefined>();
		for (let i = 0; i < 8; i++) served.add(await answer(await chat(CI_TOKEN, "mock/granted", `conversation-${i}`)));
		expect(served.size).toBe(1);
	});

	it("tries all three admitted accounts on quota errors even across a reload and overlapping streams", async () => {
		await storage.credentials.set("mock", ["outside", "a", "b", "c"].map(oauthAccount));
		const entered = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const attempts: string[] = [];
		let overlap = false;
		const granted = createMockModel({
			provider: "mock",
			id: "granted",
			handler: async (_context, options) => {
				if (overlap) return { content: ["concurrent"] };
				attempts.push(String(options?.apiKey));
				if (attempts.length === 1) {
					entered.resolve();
					await proceed.promise;
				}
				if (attempts.length < 3)
					throw new ProviderHttpError("Usage limit reached", 429, { code: "insufficient_quota" });
				return { content: ["recovered"] };
			},
		});
		const { handle } = await boot(
			[granted],
			[
				{
					...CI_CLIENT,
					accounts: { mock: ["account:acc-a", "account:acc-b", "account:acc-c"] },
				},
			],
		);
		const first = chat(CI_TOKEN, "mock/granted", "shared", true);
		await entered.promise;
		overlap = true;
		expect(await answer(await chat(CI_TOKEN, "mock/granted", "shared"))).toBe("concurrent");
		overlap = false;
		handle.setClients([{ ...CI_CLIENT, accounts: { mock: ["account:acc-outside"] } }]);
		proceed.resolve();
		expect(await (await first).text()).toContain("recovered");
		expect(attempts.toSorted()).toEqual(["access-a", "access-b", "access-c"]);
	});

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
	])("rejects a whole file with %s", (_label, file, message) => {
		expect(() => parseAuthGatewayClients(typeof file === "string" ? file : JSON.stringify(file))).toThrow(message);
	});
});
