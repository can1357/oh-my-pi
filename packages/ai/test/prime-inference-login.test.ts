import { afterEach, describe, expect, it, vi } from "bun:test";
import { LoginCancelledError, OAuthError, ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";

const TOKENS_URL = "https://app.primeintellect.ai/dashboard/tokens";
const WHOAMI_URL = "https://api.primeintellect.ai/api/v1/user/whoami";
const ORIGINAL_TEAM_ID = Bun.env.PRIME_TEAM_ID;

const primeDef = getProviderDefinition("prime-inference");
if (!primeDef?.login) throw new Error("prime-inference login is not registered");

const loginPrime = primeDef.login;

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status });
}

describe("Prime Inference login and transport", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		if (ORIGINAL_TEAM_ID === undefined) {
			delete Bun.env.PRIME_TEAM_ID;
		} else {
			Bun.env.PRIME_TEAM_ID = ORIGINAL_TEAM_ID;
		}
	});

	it("opens the dashboard tokens page, strips Bearer prefix, and validates inference scope via whoami", async () => {
		const seenAuth: (string | null)[] = [];
		const fetchImpl: FetchImpl = async (input, init) => {
			expect(String(input)).toBe(WHOAMI_URL);
			const auth = new Headers(init?.headers).get("authorization");
			seenAuth.push(auth);
			if (auth === "Bearer pit_valid_key") {
				return json({ data: { scope: { inference: { read: true, write: true } } } });
			}
			return json({ detail: "Invalid API key" }, 401);
		};

		const onAuth = vi.fn();
		const key = await loginPrime({
			onAuth,
			onPrompt: async () => "Bearer pit_valid_key",
			fetch: fetchImpl,
		});

		expect(key).toBe("pit_valid_key");
		expect(onAuth.mock.calls[0]?.[0]).toMatchObject({ url: TOKENS_URL });
		expect(seenAuth).toEqual(["Bearer pit_valid_key"]);

		await expect(
			loginPrime({
				onPrompt: async () => "pit_bad_key",
				fetch: fetchImpl,
			}),
		).rejects.toThrow(ProviderHttpError);
	});

	it("rejects keys without inference write permission and respects cancellation", async () => {
		const limitedFetch: FetchImpl = async () =>
			json({ data: { scope: { inference: { read: true, write: false } } } });
		await expect(
			loginPrime({
				onPrompt: async () => "pit_limited_key",
				fetch: limitedFetch,
			}),
		).rejects.toThrow(OAuthError);

		const abort = new AbortController();
		abort.abort();
		await expect(
			loginPrime({
				signal: abort.signal,
				onPrompt: async () => "pit_valid_key",
				fetch: limitedFetch,
			}),
		).rejects.toThrow(LoginCancelledError);
	});

	it("attaches X-Prime-Team-ID from PRIME_TEAM_ID without overriding explicit headers", () => {
		const prepareRequest = primeDef.prepareRequest;
		if (!prepareRequest) throw new Error("prime-inference transport prepareRequest is not registered");

		const baseModel = {
			id: "PrimeIntellect/INTELLECT-4-free",
			name: "INTELLECT-4 (free, non ZDR)",
			api: "openai-completions",
			provider: "prime-inference",
			baseUrl: "https://api.pinference.ai/api/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_048_576,
			maxTokens: 131_072,
		} as Model<Api>;

		Bun.env.PRIME_TEAM_ID = "team-env";
		const withEnv = prepareRequest(baseModel, { apiKey: "pit_test" });
		expect(withEnv.options.headers).toEqual({ "X-Prime-Team-ID": "team-env" });

		const withExplicit = prepareRequest(baseModel, {
			apiKey: "pit_test",
			headers: { "x-prime-team-id": "team-override" },
		});
		expect(withExplicit.options.headers).toEqual({ "x-prime-team-id": "team-override" });

		const withModelHeader = prepareRequest(
			{ ...baseModel, headers: { "X-Prime-Team-ID": "team-model" } },
			{ apiKey: "pit_test" },
		);
		expect(withModelHeader.options.headers).toBeUndefined();
	});
});
