import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { type OAuthCredential, registerCustomApi, resolvedApiKeyBearer, unregisterCustomApis } from "@oh-my-pi/pi-ai";
import * as oauth from "@oh-my-pi/pi-ai/oauth";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { Snowflake } from "@oh-my-pi/pi-utils";

const SOURCE_ID = "auth-retry-route-move-test";
const API = "auth-retry-route-move-test" as Api;
const ROUTE_A = "https://route-a.example/v1";
const ROUTE_B = "https://route-b.example/v1";
const context: Context = { systemPrompt: [], messages: [{ role: "user", content: "hello", timestamp: 1 }] };
const unauthorized = () => Object.assign(new Error("401 authentication_error"), { status: 401 });

function reply(stopReason: AssistantMessage["stopReason"]): AssistantMessage {
	return {
		role: "assistant",
		content: stopReason === "stop" ? [{ type: "text", text: "ok" }] : [],
		api: API,
		provider: "openai",
		model: "gpt-4o",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: 1,
	} as AssistantMessage;
}

function oauthCredential(access: string): OAuthCredential {
	return { type: "oauth", access, refresh: `refresh-${access}`, expires: Date.now() + 3_600_000, accountId: access };
}

describe("an authentication retry after the provider moves", () => {
	let auth: AuthStorage;
	let savedKey: string | undefined;
	beforeEach(async () => {
		savedKey = Bun.env.OPENAI_API_KEY;
		delete Bun.env.OPENAI_API_KEY;
		auth = await AuthStorage.create(":memory:");
	});
	afterEach(() => {
		unregisterCustomApis(SOURCE_ID);
		oauth.unregisterOAuthProviders(SOURCE_ID);
		auth.close();
		if (savedKey === undefined) delete Bun.env.OPENAI_API_KEY;
		else Bun.env.OPENAI_API_KEY = savedKey;
	});

	function newRegistry(): ModelRegistry {
		return new ModelRegistry(auth, path.join(os.tmpdir(), `auth-retry-route-${Snowflake.next()}.yml`));
	}

	/** The request chose route A: the model it streams carries A's address. */
	function routeAModel(): Model<Api> {
		const bundled = getBundledModel("openai", "gpt-4o");
		if (!bundled) throw new Error("Expected bundled openai/gpt-4o");
		return { ...bundled, api: API, baseUrl: ROUTE_A } as Model<Api>;
	}

	/**
	 * Streams one request on route A whose first attempt gets a 401 while `onFirstAttempt` changes the
	 * provider's configuration, and returns what each attempt sent and the error the request ended with.
	 */
	async function streamThroughConfigChange(registry: ModelRegistry, onFirstAttempt: () => void) {
		const chosen = routeAModel();
		const sent: Array<{ baseUrl: string | undefined; apiKey: unknown }> = [];
		registerCustomApi(
			API,
			(model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
				sent.push({ baseUrl: model.baseUrl, apiKey: options?.apiKey });
				const first = sent.length === 1;
				if (first) onFirstAttempt();
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					if (first) {
						stream.fail(unauthorized());
						return;
					}
					const message = reply("stop");
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason: "stop", message });
				});
				return stream;
			},
			SOURCE_ID,
		);
		// The request ends either by throwing or with an `error` event; both carry the error text.
		let failure: string | undefined;
		try {
			for await (const event of streamSimple(chosen, context, { apiKey: registry.resolver(chosen) })) {
				if (event.type === "error") failure = event.error.errorMessage ?? "error";
			}
		} catch (error) {
			failure = error instanceof Error ? error.message : String(error);
		}
		return { sent, failure };
	}

	it("sends no retry with the key of the route the provider moved to", async () => {
		const registry = newRegistry();
		registry.registerProvider("openai", { baseUrl: ROUTE_A, apiKey: "key-a" });
		const { sent, failure } = await streamThroughConfigChange(registry, () =>
			registry.registerProvider("openai", { baseUrl: ROUTE_B, apiKey: "key-b" }),
		);
		// Route A's address must never receive route B's key: the original 401 ends the request instead.
		expect(sent).toEqual([{ baseUrl: ROUTE_A, apiKey: "key-a" }]);
		expect(failure).toContain("401");
	});

	it("retries with the renewed key of the route the request chose", async () => {
		const registry = newRegistry();
		registry.registerProvider("openai", { baseUrl: ROUTE_A, apiKey: "key-a" });
		const { sent, failure } = await streamThroughConfigChange(registry, () =>
			registry.registerProvider("openai", { baseUrl: ROUTE_A, apiKey: "key-a2" }),
		);
		expect(failure).toBeUndefined();
		expect(sent).toEqual([
			{ baseUrl: ROUTE_A, apiKey: "key-a" },
			{ baseUrl: ROUTE_A, apiKey: "key-a2" },
		]);
	});

	it("refreshes the route's OAuth login while the route stays, and not after it moves", async () => {
		let mints = 0;
		oauth.registerOAuthProvider({
			id: "openai",
			name: "openai",
			sourceId: SOURCE_ID,
			async login() {
				throw new Error("login is not used");
			},
			async refreshToken(credential) {
				mints += 1;
				return { ...credential, access: `mint-${mints}`, expires: Date.now() + 3_600_000 };
			},
			getApiKey: credential => credential.access,
		});
		await auth.credentials.set("openai", [oauthCredential("login-a")]);
		const registry = newRegistry();
		registry.registerProvider("openai", { baseUrl: ROUTE_A });
		const resolver = registry.resolver(routeAModel());
		const initial = resolvedApiKeyBearer(await resolver({ lastChance: false, error: undefined }));
		expect(initial).toBe("login-a");
		const refreshed = resolvedApiKeyBearer(
			await resolver({ lastChance: false, error: unauthorized(), previousKey: initial }),
		);
		expect(refreshed).toMatch(/^mint-/);
		const mintsBeforeMove = mints;

		registry.registerProvider("openai", { baseUrl: ROUTE_B });
		expect(await resolver({ lastChance: false, error: unauthorized(), previousKey: refreshed })).toBeUndefined();
		expect(mints).toBe(mintsBeforeMove);
	});

	it("rotates to the route's other account while the route stays, and not after it moves", async () => {
		await auth.credentials.set("openai", [
			{ type: "api_key", key: "account-1" },
			{ type: "api_key", key: "account-2" },
		]);
		const registry = newRegistry();
		registry.registerProvider("openai", { baseUrl: ROUTE_A });
		const rotate = spyOn(auth.limits, "rotate");
		const resolver = registry.resolver(routeAModel());
		const initial = resolvedApiKeyBearer(await resolver({ lastChance: false, error: undefined }));
		expect(initial).toMatch(/^account-[12]$/);
		const rotated = resolvedApiKeyBearer(
			await resolver({ lastChance: true, error: unauthorized(), previousKey: initial }),
		);
		expect(rotated).toBe(initial === "account-1" ? "account-2" : "account-1");
		const rotationsBeforeMove = rotate.mock.calls.length;

		registry.registerProvider("openai", { baseUrl: ROUTE_B });
		expect(await resolver({ lastChance: true, error: unauthorized(), previousKey: rotated })).toBeUndefined();
		expect(rotate.mock.calls.length).toBe(rotationsBeforeMove);
		rotate.mockRestore();
	});

	it("returns no refreshed key when the provider moves while the refresh runs", async () => {
		const registry = newRegistry();
		let refreshes = 0;
		oauth.registerOAuthProvider({
			id: "openai",
			name: "openai",
			sourceId: SOURCE_ID,
			async login() {
				throw new Error("login is not used");
			},
			async refreshToken(credential) {
				refreshes += 1;
				registry.registerProvider("openai", { baseUrl: ROUTE_B });
				return { ...credential, access: "mint-after-move", expires: Date.now() + 3_600_000 };
			},
			getApiKey: credential => credential.access,
		});
		await auth.credentials.set("openai", [oauthCredential("login-a")]);
		registry.registerProvider("openai", { baseUrl: ROUTE_A });
		const resolver = registry.resolver(routeAModel());
		const initial = resolvedApiKeyBearer(await resolver({ lastChance: false, error: undefined }));
		expect(initial).toBe("login-a");
		expect(await resolver({ lastChance: false, error: unauthorized(), previousKey: initial })).toBeUndefined();
		expect(refreshes).toBe(1);
	});

	it("returns no rotated key when the provider moves while the rotation runs", async () => {
		await auth.credentials.set("openai", [
			{ type: "api_key", key: "account-1" },
			{ type: "api_key", key: "account-2" },
		]);
		const registry = newRegistry();
		registry.registerProvider("openai", { baseUrl: ROUTE_A });
		const rotateThrough = auth.limits.rotate.bind(auth.limits);
		const rotate = spyOn(auth.limits, "rotate").mockImplementation(async (...args) => {
			registry.registerProvider("openai", { baseUrl: ROUTE_B });
			return rotateThrough(...args);
		});
		const resolver = registry.resolver(routeAModel());
		const initial = resolvedApiKeyBearer(await resolver({ lastChance: false, error: undefined }));
		expect(await resolver({ lastChance: true, error: unauthorized(), previousKey: initial })).toBeUndefined();
		expect(rotate).toHaveBeenCalledTimes(1);
		rotate.mockRestore();
	});

	it("returns no key when the provider moves away and back while the retry looks its key up", async () => {
		const registry = newRegistry();
		registry.registerProvider("openai", { baseUrl: ROUTE_A, apiKey: "key-a" });
		const resolver = registry.resolver(routeAModel());
		const initial = resolvedApiKeyBearer(await resolver({ lastChance: false, error: undefined }));
		expect(initial).toBe("key-a");
		// The rotation moves the provider to B; the key lookup starts there, and the provider is back on A
		// before the lookup ends.
		const rotate = spyOn(auth.limits, "rotate").mockImplementation(async () => {
			registry.registerProvider("openai", { baseUrl: ROUTE_B, apiKey: "key-b" });
			return { switched: false };
		});
		const lookUp = registry.getApiKeyWithCredentialForProvider.bind(registry);
		const lookup = spyOn(registry, "getApiKeyWithCredentialForProvider").mockImplementation((...args) => {
			const pending = lookUp(...args);
			registry.registerProvider("openai", { baseUrl: ROUTE_A, apiKey: "key-a" });
			return pending;
		});
		expect(await resolver({ lastChance: true, error: unauthorized(), previousKey: initial })).toBeUndefined();
		expect(rotate).toHaveBeenCalledTimes(1);
		expect(lookup).not.toHaveBeenCalled();
		lookup.mockRestore();
		rotate.mockRestore();
	});

	it("creates a resolver without reading the catalog", async () => {
		const registry = newRegistry();
		const find = spyOn(registry, "find");
		const providerBaseUrl = spyOn(registry, "getProviderBaseUrl");
		registry.resolver(routeAModel());
		const providerWide = registry.resolver("openrouter");
		expect(find).not.toHaveBeenCalled();
		// A provider-wide resolver binds the provider's override alone, even when it is first used.
		await providerWide({ lastChance: false, error: undefined });
		expect(providerBaseUrl).not.toHaveBeenCalled();
		find.mockRestore();
		providerBaseUrl.mockRestore();
	});

	it("keeps retrying a model whose address stays when another model of the provider moves", async () => {
		const registry = newRegistry();
		const model = (id: string, baseUrl: string) => ({
			id,
			name: id,
			baseUrl,
			reasoning: false,
			input: ["text"] as ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 16_384,
			maxTokens: 4_096,
		});
		// The moving model is listed first, so it is the provider's first chat model.
		const register = (movingBaseUrl: string) =>
			registry.registerProvider("route-move-models", {
				api: "openai-completions",
				apiKey: "key-a",
				baseUrl: ROUTE_A,
				models: [model("moves", movingBaseUrl), model("stays", ROUTE_A)],
			});
		register(ROUTE_A);
		const stays = registry.resolver({ provider: "route-move-models", id: "stays", baseUrl: ROUTE_A });
		const moves = registry.resolver({ provider: "route-move-models", id: "moves", baseUrl: ROUTE_A });
		const initial = resolvedApiKeyBearer(await stays({ lastChance: false, error: undefined }));
		expect(initial).toBe("key-a");
		expect(resolvedApiKeyBearer(await moves({ lastChance: false, error: undefined }))).toBe("key-a");

		register(ROUTE_B);
		const refreshed = await stays({ lastChance: false, error: unauthorized(), previousKey: initial });
		expect(resolvedApiKeyBearer(refreshed)).toBe("key-a");
		expect(await moves({ lastChance: false, error: unauthorized(), previousKey: initial })).toBeUndefined();
	});
});
