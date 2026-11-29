import { afterEach, describe, expect, it, vi } from "bun:test";
import { getProviderDefinition } from "../../../src/registry/registry";
import {
	buildXAICliBillingUrl,
	extractXAIAccessTokenSubject,
	fetchXAIOAuthIdentity,
	getXAICliBillingHeaders,
	isXAIAccessTokenExpiring,
	parseXAIAccessTokenPayload,
	validateXAIBillingEndpoint,
	validateXAIEndpoint,
} from "../../../src/registry/oauth/xai-oauth";
import type { OAuthController, OAuthCredentials } from "../../../src/registry/oauth/types";
import type { FetchImpl } from "../../../src/types";

afterEach(() => {
	vi.restoreAllMocks();
});

function jwtWithPayload(payload: Record<string, unknown>): string {
	const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
	const encodedPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
	return `${header}.${encodedPayload}.sig`;
}

const DISCOVERY_URL = "https://auth.x.ai/.well-known/openid-configuration";
const DEVICE_CODE_URL = "https://auth.x.ai/oauth2/device/code";
const TOKEN_ENDPOINT = "https://auth.x.ai/oauth2/token";
const USERINFO_URL = "https://auth.x.ai/oauth2/userinfo";
const CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const SCOPE = "openid profile email offline_access grok-cli:access api:access";

const DEVICE_AUTHORIZATION = {
	device_code: "device-code-123",
	user_code: "ABCD-EFGH",
	verification_uri: "https://auth.x.ai/activate",
	verification_uri_complete: "https://auth.x.ai/activate?user_code=ABCD-EFGH",
	expires_in: 600,
	interval: 1,
};

type RecordedRequest = {
	url: string;
	init: RequestInit | undefined;
};

type TokenResponse = {
	body: unknown;
	status?: number;
};

const token = (access = "access-token") => ({ access_token: access, refresh_token: "refresh-token", expires_in: 3600 });
const json = ({ body, status }: TokenResponse) => Response.json(body, { status });

function createDeviceFlowFetch(tokenResponses: readonly TokenResponse[], userinfo: TokenResponse = { body: {} }) {
	const requests: RecordedRequest[] = [];
	let tokenIndex = 0;
	const fetchMock: FetchImpl = async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		requests.push({ url, init });
		switch (url) {
			case DISCOVERY_URL:
				return Response.json({ token_endpoint: TOKEN_ENDPOINT });
			case DEVICE_CODE_URL:
				return Response.json(DEVICE_AUTHORIZATION);
			case USERINFO_URL:
				return json(userinfo);
			case TOKEN_ENDPOINT: {
				const response = tokenResponses[tokenIndex++];
				if (!response) throw new Error(`Unexpected xAI token poll ${tokenIndex}`);
				return json(response);
			}
			default:
				throw new Error(`Unexpected xAI OAuth request: ${url}`);
		}
	};
	return { fetchMock, requests };
}

function requestForm(request: RecordedRequest | undefined): URLSearchParams {
	const body = request?.init?.body;
	if (body instanceof URLSearchParams) return body;
	if (typeof body === "string") return new URLSearchParams(body);
	throw new Error("Expected an application/x-www-form-urlencoded request body");
}

function xaiProvider() {
	const provider = getProviderDefinition("xai-oauth");
	if (!provider?.login || !provider.refreshToken) throw new Error("expected xai-oauth provider");
	return { login: provider.login, refreshToken: provider.refreshToken };
}

async function loginXAI(ctrl: OAuthController = {}): Promise<OAuthCredentials> {
	if (ctrl.fetch) stubFetch(ctrl.fetch);
	const result = await xaiProvider().login({
		...ctrl,
		onAuth: ctrl.onAuth ?? (() => {}),
		onPrompt: ctrl.onPrompt ?? (async () => ""),
	});
	if (typeof result === "string") throw new Error("expected xAI OAuth credentials");
	return result;
}

function stubFetch(fetch: FetchImpl) {
	vi.spyOn(globalThis, "fetch").mockImplementation(fetch as typeof globalThis.fetch);
}

function refreshXAI(refresh: string, fetch: FetchImpl, signal: AbortSignal): Promise<OAuthCredentials> {
	stubFetch(fetch);
	return xaiProvider().refreshToken({ access: "stored-access", refresh, expires: 0 }, signal);
}

const nowSeconds = Math.floor(Date.now() / 1000);
it.each([
	["", false],
	["not.a.jwt", false],
	[jwtWithPayload({ exp: nowSeconds - 60 }), true],
	[jwtWithPayload({ exp: nowSeconds + 3600 }), false],
] as const)("classifies expiring xAI JWT %j as %s", (access, expiring) => {
	expect(isXAIAccessTokenExpiring(access)).toBe(expiring);
});

describe("xAI OAuth helpers", () => {
	it("parses JWT payloads and extracts subjects", () => {
		const token = jwtWithPayload({ sub: " subject-123 ", exp: 1_900_000_000 });

		expect(parseXAIAccessTokenPayload(token)).toEqual({ sub: " subject-123 ", exp: 1_900_000_000 });
		expect(extractXAIAccessTokenSubject(token)).toBe("subject-123");
		expect(parseXAIAccessTokenPayload("not-a-jwt")).toBeNull();
		expect(extractXAIAccessTokenSubject("not-a-jwt")).toBeUndefined();
	});

	it("builds the billing URL and CLI-aligned headers", () => {
		expect(buildXAICliBillingUrl()).toBe("https://cli-chat-proxy.grok.com/v1/billing?format=credits");
		expect(buildXAICliBillingUrl("tokens")).toBe("https://cli-chat-proxy.grok.com/v1/billing?format=tokens");
		expect(buildXAICliBillingUrl("")).toBe("https://cli-chat-proxy.grok.com/v1/billing");
		expect(getXAICliBillingHeaders({ accessToken: "access-token" })).toEqual({
			Authorization: "Bearer access-token",
			Accept: "application/json",
			"X-XAI-Token-Auth": "xai-grok-cli",
		});
	});

	it("pins SuperGrok billing URLs to https grok.com hosts", () => {
		expect(validateXAIBillingEndpoint("https://cli-chat-proxy.grok.com/v1/billing")).toBe(
			"https://cli-chat-proxy.grok.com/v1/billing",
		);
		expect(() => validateXAIBillingEndpoint("https://auth.x.ai/v1/billing")).toThrow(/Invalid xAI billing_url/);
		expect(() => validateXAIBillingEndpoint("http://cli-chat-proxy.grok.com/v1/billing")).toThrow(
			/Invalid xAI billing_url/,
		);
		expect(() => validateXAIBillingEndpoint("https://evil.com/v1/billing")).toThrow(/Invalid xAI billing_url/);
	});

	it("normalizes OIDC userinfo identity", async () => {
		const { fetchMock, requests } = createDeviceFlowFetch([], {
			body: { sub: "profile-sub", email: "User@Example.com", name: "User" },
		});
		await expect(fetchXAIOAuthIdentity("access-token", fetchMock)).resolves.toEqual({
			accountId: "profile-sub",
			email: "user@example.com",
			name: "User",
		});
		expect(requests[0]?.url).toBe(USERINFO_URL);
		expect(new Headers(requests[0]?.init?.headers)).toEqual(
			new Headers({ Authorization: "Bearer access-token", Accept: "application/json" }),
		);
		expect(requests[0]?.init?.redirect).toBe("error");
	});

	it.each(["caller", "timeout"])("cancels userinfo when the %s signal aborts", async origin => {
		const caller = new AbortController();
		const deadline = new AbortController();
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
		const requested = Promise.withResolvers<AbortSignal>();
		const fetch: FetchImpl = (_input, init) => {
			const signal = init?.signal;
			if (!signal) throw new Error("expected userinfo request signal");
			const { promise, reject } = Promise.withResolvers<Response>();
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
			requested.resolve(signal);
			return promise;
		};
		const pending = fetchXAIOAuthIdentity("access-token", fetch, caller.signal);
		const signal = await requested.promise;
		expect(timeout).toHaveBeenCalledWith(15_000);
		expect(signal.aborted).toBe(false);
		const source = origin === "caller" ? caller : deadline;
		source.abort();
		expect(signal.aborted).toBe(true);
		await expect(pending).resolves.toBeNull();
	});
});

it.each(["http://x.ai/token", "https://evil.com/token"])("rejects non-xAI or insecure token endpoint %s", url => {
	expect(() => validateXAIEndpoint(url, "token_endpoint")).toThrow(/Invalid xAI token_endpoint/);
});

it.each(["https://x.ai/token", "https://auth.x.ai/oauth/token"])("allows trusted token endpoint %s", url => {
	expect(validateXAIEndpoint(url, "token_endpoint")).toBe(url);
});

it("refreshes OIDC identity and propagates caller cancellation to the token request", async () => {
	const access = jwtWithPayload({ sub: "jwt-sub" });
	const controller = new AbortController();
	const { fetchMock, requests } = createDeviceFlowFetch([{ body: { access_token: access, expires_in: 3600 } }], {
		body: { sub: "profile-sub", email: "User@Example.com" },
	});
	await expect(refreshXAI("old-refresh-token", fetchMock, controller.signal)).resolves.toMatchObject({
		access,
		refresh: "old-refresh-token",
		accountId: "profile-sub",
		email: "User@Example.com",
	});
	expect(requests.map(request => request.url)).toEqual([DISCOVERY_URL, TOKEN_ENDPOINT, USERINFO_URL]);
	const signal = requests[1].init?.signal;
	expect(signal?.aborted).toBe(false);
	controller.abort(new Error("refresh ownership ended"));
	expect(signal?.aborted).toBe(true);
});

const pollForm = {
	grant_type: "urn:ietf:params:oauth:grant-type:device_code",
	client_id: CLIENT_ID,
	device_code: DEVICE_AUTHORIZATION.device_code,
};

describe("xAI OAuth login", () => {
	it("performs the RFC 8628 device flow and returns the issued credentials", async () => {
		const now = 1_800_000_000_000;
		vi.spyOn(Date, "now").mockReturnValue(now);
		const { fetchMock, requests } = createDeviceFlowFetch([{ body: token() }]);
		const onAuth = vi.fn();
		const onProgress = vi.fn();
		const onManualCodeInput = vi.fn(async () => {
			throw new Error("device authorization must not request a pasted code");
		});
		const credentials = await loginXAI({
			fetch: fetchMock,
			onAuth,
			onProgress,
			onManualCodeInput,
		});

		expect(requests.map(request => request.url)).toEqual([
			DEVICE_CODE_URL,
			DISCOVERY_URL,
			TOKEN_ENDPOINT,
			USERINFO_URL,
		]);

		const discoveryRequest = requests[1];
		expect(discoveryRequest?.init?.method).toBe("GET");
		expect(new Headers(discoveryRequest?.init?.headers).get("Accept")).toBe("application/json");

		for (const request of [requests[0], requests[2]]) {
			const headers = new Headers(request.init?.headers);
			expect(request.init?.method).toBe("POST");
			expect(headers.get("content-type")).toBe("application/x-www-form-urlencoded");
			expect(headers.get("accept")).toBe("application/json");
		}
		expect(Object.fromEntries(requestForm(requests[0]))).toEqual({ client_id: CLIENT_ID, scope: SCOPE });
		expect(Object.fromEntries(requestForm(requests[2]))).toEqual(pollForm);
		expect(onAuth.mock.calls).toEqual([
			[
				{
					url: DEVICE_AUTHORIZATION.verification_uri_complete,
					instructions: `Enter code: ${DEVICE_AUTHORIZATION.user_code}`,
				},
			],
		]);
		expect(onManualCodeInput).not.toHaveBeenCalled();
		expect(onProgress.mock.calls).toEqual([
			["Requesting device authorization..."],
			["Waiting for device authorization..."],
		]);
		expect(credentials).toEqual({
			access: "access-token",
			refresh: "refresh-token",
			expires: now + 3_300_000,
		});
	});

	it("continues through authorization_pending and slow_down responses", async () => {
		const sleepSpy = vi.spyOn(Bun, "sleep").mockResolvedValue(undefined);
		const { fetchMock, requests } = createDeviceFlowFetch([
			{ status: 400, body: { error: "authorization_pending" } },
			{ status: 400, body: { error: "slow_down" } },
			{ body: token("eventual-access-token") },
		]);

		const credentials = await loginXAI({ fetch: fetchMock });

		const tokenRequests = requests.filter(request => request.url === TOKEN_ENDPOINT);
		expect(tokenRequests).toHaveLength(3);
		expect(tokenRequests.every(request => request.init?.redirect === undefined)).toBe(true);
		for (const request of tokenRequests) expect(Object.fromEntries(requestForm(request))).toEqual(pollForm);
		expect(sleepSpy.mock.calls).toEqual([[1000], [6000]]);
		expect(credentials.access).toBe("eventual-access-token");
		expect(credentials.refresh).toBe("refresh-token");
	});

	it.each([
		[{ body: { error: "userinfo unavailable" }, status: 503 }, undefined],
		[{ body: { email: "User@Example.com" } }, "User@Example.com"],
	] as const)("retains the JWT subject when userinfo has none (%j)", async (userinfo, email) => {
		const access = jwtWithPayload({ sub: "jwt-sub" });
		const signal = new AbortController().signal;
		const { fetchMock, requests } = createDeviceFlowFetch([{ body: token(access) }], userinfo);
		const credentials = await loginXAI({ fetch: fetchMock, signal });
		expect(credentials).toMatchObject({ access, refresh: "refresh-token", accountId: "jwt-sub" });
		expect(credentials.email).toBe(email);
		expect(requests.at(-1)).toMatchObject({ url: USERINFO_URL, init: { signal } });
	});

	it("rejects a token response that omits access_token", async () => {
		const { fetchMock, requests } = createDeviceFlowFetch([
			{ body: { refresh_token: "refresh-token", expires_in: 3600 } },
		]);

		await expect(loginXAI({ fetch: fetchMock })).rejects.toThrow(/xai-oauth token response missing access token/);
		expect(requests.filter(request => request.url === TOKEN_ENDPOINT)).toHaveLength(1);
	});
});
