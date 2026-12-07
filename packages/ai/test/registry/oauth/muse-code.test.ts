import { afterEach, describe, expect, test, vi } from "bun:test";
import { getProviderDefinition } from "../../../src/registry/registry";
import { attachMuseCodeApiKey, parseMuseCodeCredential } from "../../../src/registry/oauth/muse-code";
import type { FetchImpl } from "../../../src/types";

const DEVICE_URL = "https://auth.meta.com/oidc/device/authorization/";
const TOKEN_URL = "https://auth.meta.com/oidc/device/token/";
const KEY_URL = "https://api.meta.ai/muse-code/key";
const CLIENT_ID = "1031625952748946";

const DEVICE_AUTHORIZATION = {
	device_code: "device-code",
	user_code: "ABCD-EFGH",
	verification_uri: "https://auth.meta.com/device",
	verification_uri_complete: "https://auth.meta.com/device?user_code=ABCD-EFGH",
	expires_in: 600,
	interval: 0.001,
};

const ACCOUNT_TOKEN = {
	access_token: "meta-account-access",
	refresh_token: "meta-refresh",
};

const SUBSCRIPTION_KEY = {
	api_key: "LLM|subscription-key",
	user_email: "Muse@Example.com",
	user_id: "meta-account-1",
	is_subs_active: true,
	action_url: null,
	subs_tier_id: null,
	subs_tier_name: null,
};

interface RecordedRequest {
	url: string;
	init: RequestInit | undefined;
}

interface JsonResponse {
	body: unknown;
	status?: number;
}

interface MuseLoginFetchOptions {
	device?: JsonResponse;
	tokens?: readonly JsonResponse[];
	key?: JsonResponse;
}

function createMuseLoginFetch(options: MuseLoginFetchOptions = {}): {
	fetch: FetchImpl;
	requests: RecordedRequest[];
} {
	const requests: RecordedRequest[] = [];
	let tokenIndex = 0;
	const fetchImpl: FetchImpl = async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		requests.push({ url, init });
		let response: JsonResponse;
		switch (url) {
			case DEVICE_URL:
				response = options.device ?? { body: DEVICE_AUTHORIZATION };
				break;
			case TOKEN_URL:
				response = options.tokens?.[tokenIndex++] ?? { body: ACCOUNT_TOKEN };
				break;
			case KEY_URL:
				response = options.key ?? { body: SUBSCRIPTION_KEY };
				break;
			default:
				throw new Error(`unexpected URL: ${url}`);
		}
		return Response.json(response.body, { status: response.status ?? 200 });
	};
	return { fetch: fetchImpl, requests };
}

function formBody(request: RecordedRequest) {
	return Object.fromEntries(new URLSearchParams(String(request.init?.body)));
}

function headers(request: RecordedRequest) {
	return new Headers(request.init?.headers);
}

function exchange(fetch: FetchImpl, access = "meta-account-access", phase: "login" | "refresh" = "login") {
	return attachMuseCodeApiKey(
		{ access, refresh: "meta-refresh", expires: Date.now() + 3_600_000 },
		{
			provider: "muse-code",
			phase,
			raw: {},
			fetch,
		},
	);
}

async function loginMuse(fetchImpl: FetchImpl, onAuth: (url: string, instructions: string) => void = () => {}) {
	const provider = getProviderDefinition("muse-code");
	if (!provider?.login) throw new Error("Muse Code login is not registered");
	const credentials = await provider.login({
		fetch: fetchImpl,
		onAuth: info => onAuth(info.url, info.instructions ?? ""),
	});
	if (typeof credentials === "string") throw new Error("expected OAuth credentials");
	return credentials;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("Muse Code OAuth", () => {
	test("treats Meta's expiry-less device token as a durable minted subscription key", async () => {
		const { fetch: fetchImpl, requests } = createMuseLoginFetch();
		const authEvents: Array<{ url: string; instructions: string }> = [];
		const credentials = await loginMuse(fetchImpl, (url, instructions) => authEvents.push({ url, instructions }));

		expect(authEvents).toEqual([
			{
				url: "https://auth.meta.com/device?user_code=ABCD-EFGH",
				instructions: "Enter code: ABCD-EFGH",
			},
		]);
		expect(requests.map(request => request.url)).toEqual([DEVICE_URL, TOKEN_URL, KEY_URL]);
		for (const request of requests.slice(0, 2)) {
			expect(request.init?.method).toBe("POST");
			expect(headers(request).get("x-api-version")).toBe("1.0.0");
			expect(headers(request).has("user-agent")).toBe(false);
		}
		const [device, poll, mint] = requests;
		expect(formBody(device).client_id).toBe(CLIENT_ID);
		expect(formBody(poll)).toMatchObject({
			grant_type: "urn:ietf:params:oauth:grant-type:device_code",
			client_id: CLIENT_ID,
			device_code: "device-code",
		});
		expect(headers(mint).get("authorization")).toBe("Bearer meta-account-access");
		expect(headers(mint).get("x-api-version")).toBe("1.0.0");
		expect(JSON.parse(String(mint.init?.body))).toEqual({ onboard: true });
		expect(credentials).toMatchObject({
			refresh: "meta-refresh",
			accountId: "meta-account-1",
			email: "muse@example.com",
		});
		expect(credentials.expires).toBe(8.64e15);
		expect(parseMuseCodeCredential(credentials.access)).toEqual({
			oauthAccessToken: "meta-account-access",
			apiKey: "LLM|subscription-key",
		});
	});

	test("does not register Meta's unsupported refresh-token grant", () => {
		expect(getProviderDefinition("muse-code")?.refreshToken).toBeUndefined();
	});

	test("falls back to verification_uri when verification_uri_complete is absent", async () => {
		const { fetch: fetchImpl } = createMuseLoginFetch({
			device: { body: { ...DEVICE_AUTHORIZATION, verification_uri_complete: undefined } },
		});
		let authUrl = "";
		await loginMuse(fetchImpl, url => {
			authUrl = url;
		});
		expect(authUrl).toBe("https://auth.meta.com/device");
	});

	test("continues through pending and slow-down responses", async () => {
		vi.spyOn(Bun, "sleep").mockResolvedValue(undefined);
		const { fetch: fetchImpl, requests } = createMuseLoginFetch({
			tokens: [
				{ body: { error: "authorization_pending" }, status: 400 },
				{ body: { error: "slow_down" }, status: 400 },
				{ body: ACCOUNT_TOKEN },
			],
		});
		const credentials = await loginMuse(fetchImpl);
		expect(requests.filter(request => request.url === TOKEN_URL)).toHaveLength(3);
		expect(parseMuseCodeCredential(credentials.access).apiKey).toBe("LLM|subscription-key");
	});

	test.each([
		["denied", "access_denied", "muse-code device authorization was denied"],
		["expired", "expired_token", "muse-code device code expired; restart the login"],
	])("surfaces a terminal %s device response", async (_case, error, message) => {
		const { fetch: fetchImpl, requests } = createMuseLoginFetch({
			tokens: [{ body: { error }, status: 400 }],
		});
		await expect(loginMuse(fetchImpl)).rejects.toThrow(message);
		expect(requests.map(request => request.url)).toEqual([DEVICE_URL, TOKEN_URL]);
	});

	test.each([
		[
			"payment required",
			() => Response.json({ require_payment: true, require_payment_action_url: "https://www.meta.ai/subscribe" }),
			{ kind: "entitlement", message: expect.stringContaining("https://www.meta.ai/subscribe") },
		],
		["inactive subscription", () => Response.json({ is_subs_active: false }), { status: 403 }],
		[
			"non-JSON upstream failure",
			() => new Response("<html><title>502 Bad Gateway</title>", { status: 502 }),
			{
				kind: "token-exchange",
				status: 502,
				message: expect.stringContaining("502 <html><title>502 Bad Gateway</title>"),
			},
		],
		[
			"invalid success JSON",
			() => new Response("not-json", { headers: { "Content-Type": "application/json" } }),
			{ kind: "validation", status: 200, message: expect.stringContaining("invalid JSON") },
		],
	] as const)("reports a typed key exchange error for %s", async (_, response, expected) => {
		await expect(exchange(async () => response())).rejects.toMatchObject({ provider: "muse-code", ...expected });
	});

	test("reuses a minted subscription key on refresh without another key call", async () => {
		const minted = JSON.stringify({ oauthAccessToken: "meta-account-access", apiKey: "LLM|subscription-key" });
		const fetch = vi.fn(async () => {
			throw new Error("unexpected key exchange");
		});
		const result = await exchange(fetch, minted, "refresh");
		expect(fetch).not.toHaveBeenCalled();
		expect(result.access).toBe(minted);
	});
});
