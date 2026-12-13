import { afterEach, expect, it, mock, vi } from "bun:test";
import { REMOTE_REFRESH_SENTINEL } from "@oh-my-pi/pi-ai/auth-storage";
import { isDefinitiveOAuthFailure, OAuthError } from "@oh-my-pi/pi-ai/error";
import { refreshKiloToken, signOutKilo } from "../src/registry/oauth/kilo";
import type { OAuthAuthInfo, OAuthCredentials } from "../src/registry/oauth/types";
import { encodeTestJwt as jwt } from "./helpers/jwt";
import { captureFetch, loginWith } from "./helpers/uai9";

const ISSUER = "https://uts.kiloapps.io";
const DEVICE_URL = `${ISSUER}/device_authorization`;
const TOKEN_URL = `${ISSUER}/token`;

const SUB = "user-123";
const inferenceAccess = jwt({ sub: SUB, org: "org-9", email: "jwt@example.com", exp: 4_102_444_800 });
const profileAccess = jwt({ sub: SUB, org: "org-9", exp: 4_102_444_800 });

function tokenResponse(overrides: { refreshToken?: string } = {}) {
	return {
		access_token: "top-level-must-be-ignored",
		token_type: "Bearer",
		expires_in: 3600,
		scope: "kilo-gateway:inference kilo-gateway:profile.read",
		refresh_token: overrides.refreshToken ?? "refresh-1",
		refresh_token_expires_in: 86_400,
		issued_tokens: [
			{
				access_token: profileAccess,
				token_type: "Bearer",
				scope: "kilo-gateway:profile.read",
				audience: "kilo-gateway",
				expires_in: 3600,
			},
			{
				access_token: inferenceAccess,
				token_type: "Bearer",
				scope: "kilo-gateway:inference",
				audience: "kilo-gateway",
				expires_in: 3600,
			},
		],
	};
}

const nestedProfile = {
	account: { id: SUB, name: null, email: "profile@example.com" },
	organization: { id: "org-9", name: "Org Nine" },
	balance: { credits: 100, isDepleted: false },
};

function bodyParams(body: unknown): URLSearchParams {
	return new URLSearchParams(typeof body === "string" ? body : String(body ?? ""));
}

/** Route UTS endpoints; `onToken` decides each token poll/exchange (1-based). */
function utsFetch(onToken: (call: number, params: URLSearchParams) => Response, profileJson: unknown = nestedProfile) {
	let tokenCalls = 0;
	return captureFetch(({ url, headers, body }) => {
		if (url === DEVICE_URL) {
			return Response.json({
				device_code: "device-1",
				user_code: "WDJB-MJHT",
				verification_uri: `${ISSUER}/device`,
				verification_uri_complete: `${ISSUER}/device?user_code=WDJB-MJHT`,
				expires_in: 300,
				interval: 1,
			});
		}
		if (url === TOKEN_URL) {
			tokenCalls += 1;
			return onToken(tokenCalls, bodyParams(body));
		}
		if (url === "https://ai-gateway.kilo.ai/api/v1/profile") {
			expect(headers.get("authorization")).toBe(`Bearer ${profileAccess}`);
			expect(headers.get("x-kilocode-organizationid")).toBeNull();
			return Response.json(profileJson);
		}
		throw new Error(`Unexpected UTS request: ${url}`);
	});
}

function asCredentials(value: OAuthCredentials | string): OAuthCredentials {
	if (typeof value === "string") throw new Error("Expected OAuth credentials object");
	return value;
}

/** `loginKilo` selects the device flow in a headless (CI/SSH) environment. */
function loginViaDeviceFlow(callbacks: Parameters<typeof loginWith>[1]) {
	process.env.CI = "true";
	return loginWith("kilo", callbacks);
}

const originalEnv: Record<string, string | undefined> = {
	DISPLAY: process.env.DISPLAY,
	SSH_CONNECTION: process.env.SSH_CONNECTION,
	SSH_TTY: process.env.SSH_TTY,
	CI: process.env.CI,
};

afterEach(() => {
	for (const [key, value] of Object.entries(originalEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

it("runs the device flow: fixed device page, first-poll delay, issued_tokens selection, profile labels", async () => {
	const onAuth = mock((info: OAuthAuthInfo) => {
		expect(info.url).toBe(`${ISSUER}/device`);
		expect(info.instructions).toBe("Enter code: WDJB-MJHT");
	});
	const startedAt = Date.now();
	const { fetch, requests } = utsFetch(call => {
		if (call === 1) return Response.json({ error: "authorization_pending" }, { status: 400 });
		return Response.json(tokenResponse());
	});
	const credential = asCredentials(await loginViaDeviceFlow({ onAuth, fetch }));
	// First poll waits one interval (1s), pending waits another.
	expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_900);
	expect(credential).toMatchObject({
		access: inferenceAccess,
		refresh: "refresh-1",
		accountId: SUB,
		orgId: "org-9",
		email: "profile@example.com",
		orgName: "Org Nine",
		scope: "kilo-gateway:inference kilo-gateway:profile.read",
	});
	// UTS enforces a sliding idle expiry server-side, so the client must not
	// record the login-time deadline as `refreshExpires` (a later rotation
	// would be clamped to it by `mergeRefreshedCredential`).
	expect(credential.refreshExpires).toBeUndefined();
	const tokenPosts = requests.filter(request => request.url === TOKEN_URL);
	expect(tokenPosts).toHaveLength(2);
	for (const request of requests.filter(r => r.url !== "https://ai-gateway.kilo.ai/api/v1/profile")) {
		expect(request.headers.get("authorization")).toBeNull();
		expect(request.headers.get("dpop")).toBeNull();
		const params = bodyParams(request.body);
		expect(params.get("client_secret")).toBeNull();
		expect(params.get("client_id")).toBe("https://uts.kiloapps.io/oauth/clients/omp");
	}
	const devicePost = requests.find(request => request.url === DEVICE_URL);
	expect(bodyParams(devicePost?.body).get("scope")).toBe("kilo-gateway:inference kilo-gateway:profile.read");
});

it("terminates the device flow on denial without re-polling", async () => {
	const { fetch, requests } = utsFetch(() => Response.json({ error: "access_denied" }, { status: 400 }));
	await expect(loginViaDeviceFlow({ fetch })).rejects.toThrow("Authorization was denied");
	expect(requests.filter(request => request.url === TOKEN_URL)).toHaveLength(1);
});

it("keeps polling on HTTP 500 device polls until the device-code deadline", async () => {
	let polls = 0;
	const fetchImpl = (async (input: string | URL | Request, _init?: RequestInit) => {
		const url = String(input);
		if (url === DEVICE_URL) {
			return Response.json({
				device_code: "device-1",
				user_code: "WDJB-MJHT",
				verification_uri: `${ISSUER}/device`,
				expires_in: 4,
				interval: 1,
			});
		}
		if (url === TOKEN_URL) {
			polls += 1;
			return Response.json({ error: "authorization_pending" }, { status: 500 });
		}
		throw new Error(`Unexpected UTS request: ${url}`);
	}) as unknown as typeof fetch;
	await expect(loginViaDeviceFlow({ fetch: fetchImpl })).rejects.toThrow("Device flow timed out");
	expect(polls).toBeGreaterThanOrEqual(2);
}, 15_000);

it("ignores profile labels when the nested profile organization does not match the token", async () => {
	const { fetch } = utsFetch(() => Response.json(tokenResponse()), {
		account: { id: SUB, name: null, email: "profile@example.com" },
		organization: { id: "org-other", name: "Org Other" },
		balance: { credits: 100, isDepleted: false },
	});
	const credential = asCredentials(await loginViaDeviceFlow({ fetch }));
	expect(credential.email).toBe("jwt@example.com");
	expect(credential.orgName).toBeUndefined();
	expect(credential.orgId).toBe("org-9");
});

it("rejects a token response whose refresh_token_expires_in is not positive", async () => {
	const { fetch } = utsFetch(() => Response.json({ ...tokenResponse(), refresh_token_expires_in: 0 }));
	await expect(loginViaDeviceFlow({ fetch })).rejects.toThrow("failed validation");
});

it("selects no top-level fallback when the inference token is missing", async () => {
	const { fetch } = utsFetch(() =>
		Response.json({
			access_token: "top-level-only",
			issued_tokens: [
				{
					access_token: profileAccess,
					token_type: "Bearer",
					scope: "kilo-gateway:profile.read",
					audience: "kilo-gateway",
					expires_in: 3600,
				},
			],
		}),
	);
	await expect(loginViaDeviceFlow({ fetch })).rejects.toThrow("no unique kilo-gateway:inference");
});

it("runs the loopback flow and ignores callbacks with a wrong issuer", async () => {
	process.env.DISPLAY = ":0";
	delete process.env.SSH_CONNECTION;
	delete process.env.SSH_TTY;
	delete process.env.CI;
	const advertised = Promise.withResolvers<OAuthAuthInfo>();
	const authInfo = mock((info: OAuthAuthInfo) => advertised.resolve(info));
	const { fetch, requests } = utsFetch(call => {
		expect(call).toBe(1);
		return Response.json(tokenResponse({ refreshToken: "rt-loopback" }));
	});
	const login = loginWith("kilo", { onAuth: authInfo, fetch });
	const info = await advertised.promise;
	const authorize = new URL(info.url);
	expect(`${authorize.origin}${authorize.pathname}`).toBe(`${ISSUER}/authorize`);
	expect(authorize.searchParams.get("client_id")).toBe("https://uts.kiloapps.io/oauth/clients/omp");
	expect(authorize.searchParams.get("response_type")).toBe("code");
	expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
	const redirectUri = authorize.searchParams.get("redirect_uri") ?? "";
	expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
	const state = authorize.searchParams.get("state") ?? "";

	// A callback with the wrong issuer must not settle the flow. Use the real
	// fetch for the loopback callback; `fetch` here is the UTS capture stub.
	// Strict-issuer loopback flows never serve the unauthenticated /launch
	// redirect, which would leak state and the PKCE challenge to any local process.
	const launch = await globalThis.fetch(`${new URL(redirectUri).origin}/launch`);
	expect(launch.status).toBe(404);
	expect(info.launchUrl).toBeUndefined();

	const bad = await globalThis.fetch(`${redirectUri}?iss=https://evil.example&state=${state}&code=nope`);
	expect(bad.status).toBe(400);
	// A callback missing iss must not settle either.
	const missing = await globalThis.fetch(`${redirectUri}?state=${state}&code=nope`);
	expect(missing.status).toBe(400);

	const good = await globalThis.fetch(`${redirectUri}?iss=${ISSUER}&state=${state}&code=code-1`);
	expect(good.status).toBe(200);
	const credential = asCredentials(await login);
	expect(credential).toMatchObject({
		access: inferenceAccess,
		refresh: "rt-loopback",
		accountId: SUB,
		orgId: "org-9",
	});
	const tokenPost = requests.find(request => request.url === TOKEN_URL);
	const params = bodyParams(tokenPost?.body);
	expect(params.get("grant_type")).toBe("authorization_code");
	expect(params.get("code")).toBe("code-1");
	expect(params.get("redirect_uri")).toBe(redirectUri);
	expect(params.get("code_verifier")).toBeTruthy();
	expect(tokenPost?.headers.get("authorization")).toBeNull();
});

it("refresh classifies 429 temporarily_unavailable as a transient OAuthError and never posts legacy logins", async () => {
	const originalFetch = globalThis.fetch;
	let calls = 0;
	globalThis.fetch = (async (_input: string | URL | Request, _init?: RequestInit) => {
		calls += 1;
		return new Response(JSON.stringify({ error: "temporarily_unavailable" }), {
			status: 429,
			headers: { "Retry-After": "7", "content-type": "application/json" },
		});
	}) as unknown as typeof fetch;
	try {
		const stored: OAuthCredentials = { refresh: "rt-1", access: "old", expires: 0, accountId: SUB, orgId: "org-9" };
		const error = await refreshKiloToken(stored).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(OAuthError);
		expect(isDefinitiveOAuthFailure(error)).toBe(false);
		if (error instanceof OAuthError) {
			expect(error.status).toBe(429);
			expect(error.code).toBe("temporarily_unavailable");
			expect(error.message).toContain("retry after 7s");
		}
		calls = 0;
		await expect(refreshKiloToken({ ...stored, refresh: "" })).rejects.toThrow("omp login kilo");
		expect(calls).toBe(0);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

it("refresh treats HTTP 503 as a transient OAuthError", async () => {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async () =>
		new Response(JSON.stringify({ error: "server_error" }), {
			status: 503,
			headers: { "content-type": "application/json" },
		})) as unknown as typeof fetch;
	try {
		const stored: OAuthCredentials = { refresh: "rt-1", access: "old", expires: 0, accountId: SUB, orgId: "org-9" };
		const error = await refreshKiloToken(stored).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(OAuthError);
		expect(isDefinitiveOAuthFailure(error)).toBe(false);
		if (error instanceof OAuthError) {
			expect(error.status).toBe(503);
		}
	} finally {
		globalThis.fetch = originalFetch;
	}
});

it("refresh treats a transport failure reading the token response body as transient", async () => {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async () =>
		({
			ok: true,
			status: 200,
			headers: new Headers(),
			json: async () => {
				throw new TypeError("fetch failed: connection reset");
			},
		}) as unknown as Response) as unknown as typeof fetch;
	try {
		const stored: OAuthCredentials = { refresh: "rt-1", access: "old", expires: 0, accountId: SUB, orgId: "org-9" };
		const error = await refreshKiloToken(stored).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(OAuthError);
		expect(isDefinitiveOAuthFailure(error)).toBe(false);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

it("refresh refuses a rotated token bound to a different org", async () => {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async () =>
		Response.json({
			refresh_token: "rt-2",
			refresh_token_expires_in: 86_400,
			issued_tokens: [
				{
					access_token: jwt({ sub: SUB, org: "org-other", exp: 4_102_444_800 }),
					token_type: "Bearer",
					scope: "kilo-gateway:inference",
					audience: "kilo-gateway",
					expires_in: 3600,
				},
			],
		})) as unknown as typeof fetch;
	try {
		await expect(
			refreshKiloToken({ refresh: "rt-1", access: "old", expires: 0, accountId: SUB, orgId: "org-9" }),
		).rejects.toThrow("different organization");
	} finally {
		globalThis.fetch = originalFetch;
	}
});

it("sign-out revokes with the stored refresh token only, and legacy rows revoke nothing", async () => {
	const originalFetch = globalThis.fetch;
	const calls: Array<{ url: string; body: string; auth: string | null }> = [];
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		calls.push({
			url: String(input),
			body: String(init?.body ?? ""),
			auth: new Headers(init?.headers).get("authorization"),
		});
		return new Response(null, { status: 200 });
	}) as unknown as typeof fetch;
	try {
		const stored: OAuthCredentials = {
			refresh: "rt-secret",
			access: "access-secret",
			expires: Date.now() + 1000,
			accountId: SUB,
		};
		await signOutKilo(stored);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe(`${ISSUER}/revoke`);
		expect(calls[0]?.auth).toBeNull();
		const params = new URLSearchParams(calls[0]?.body ?? "");
		expect(params.get("token")).toBe("rt-secret");
		expect(params.get("token_type_hint")).toBe("refresh_token");
		expect(params.get("client_id")).toBe("https://uts.kiloapps.io/oauth/clients/omp");
		expect(calls[0]?.body).not.toContain("access-secret");

		await signOutKilo({ ...stored, refresh: "" });
		expect(calls).toHaveLength(1);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

it("sign-out refuses broker-redacted sentinel rows without posting a revoke", async () => {
	const originalFetch = globalThis.fetch;
	let posts = 0;
	globalThis.fetch = (async () => {
		posts += 1;
		return new Response(null, { status: 200 });
	}) as unknown as typeof fetch;
	try {
		const stored: OAuthCredentials = {
			refresh: REMOTE_REFRESH_SENTINEL,
			access: "access-secret",
			expires: Date.now() + 1000,
			accountId: SUB,
		};
		await expect(signOutKilo(stored)).rejects.toThrow(
			"Kilo grant is stored on the auth broker, so this client cannot revoke it remotely. Revoke access at https://uts.kiloapps.io/signin/apps.",
		);
		expect(posts).toBe(0);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

it("sign-out failure warns toward the UTS apps page", async () => {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async () => new Response(null, { status: 503 })) as unknown as typeof fetch;
	try {
		await expect(signOutKilo({ refresh: "rt-1", access: "a", expires: 1 })).rejects.toThrow(
			"https://uts.kiloapps.io/signin/apps",
		);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

it("refresh caps expiry at the JWT exp when expires_in runs longer", async () => {
	const originalFetch = globalThis.fetch;
	const exp = Math.floor(Date.now() / 1000) + 60;
	globalThis.fetch = (async () =>
		Response.json({
			refresh_token: "rt-2",
			refresh_token_expires_in: 86_400,
			issued_tokens: [
				{
					access_token: jwt({ sub: SUB, org: "org-9", exp }),
					token_type: "Bearer",
					scope: "kilo-gateway:inference",
					audience: "kilo-gateway",
					expires_in: 3600,
				},
			],
		})) as unknown as typeof fetch;
	try {
		const refreshed = await refreshKiloToken({
			refresh: "rt-1",
			access: "old",
			expires: 0,
			accountId: SUB,
			orgId: "org-9",
		});
		expect(refreshed.expires).toBe(exp * 1000);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

it("refresh rejects a response repeating the posted refresh token", async () => {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = (async () => Response.json(tokenResponse({ refreshToken: "rt-1" }))) as unknown as typeof fetch;
	try {
		await expect(
			refreshKiloToken({ refresh: "rt-1", access: "old", expires: 0, accountId: SUB, orgId: "org-9" }),
		).rejects.toThrow("same refresh token");
	} finally {
		globalThis.fetch = originalFetch;
	}
});

it("a slow profile cannot extend the recorded bearer lifetime", async () => {
	// Controlled clock: the profile handler jumps it forward 60s, so any
	// expiry computed after enrichment would overshoot by that jump.
	let now = Date.now();
	let receivedAt = 0;
	const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
	try {
		const { fetch } = utsFetch(call => {
			if (call === 1) return Response.json(tokenResponse());
			return Response.json(tokenResponse());
		});
		// Wrap the fixture fetch so the profile leg advances the clock.
		const clockedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			if (url === TOKEN_URL) receivedAt = now;
			if (url === "https://ai-gateway.kilo.ai/api/v1/profile") now += 60_000;
			return fetch(input, init);
		}) as typeof fetch;
		const credential = asCredentials(await loginViaDeviceFlow({ fetch: clockedFetch }));
		expect(receivedAt).toBeGreaterThan(0);
		expect(credential.expires).toBe(receivedAt + 3600_000);
	} finally {
		nowSpy.mockRestore();
	}
});

it("propagates caller cancellation during profile enrichment instead of persisting labels", async () => {
	const controller = new AbortController();
	const fetchImpl = (async (input: string | URL | Request, _init?: RequestInit) => {
		const url = String(input);
		if (url === DEVICE_URL) {
			return Response.json({
				device_code: "device-1",
				user_code: "WDJB-MJHT",
				verification_uri: `${ISSUER}/device`,
				expires_in: 300,
				interval: 1,
			});
		}
		if (url === TOKEN_URL) return Response.json(tokenResponse());
		if (url === "https://ai-gateway.kilo.ai/api/v1/profile") {
			controller.abort();
			const abortError = new Error("The operation was aborted");
			abortError.name = "AbortError";
			throw abortError;
		}
		throw new Error(`Unexpected UTS request: ${url}`);
	}) as unknown as typeof fetch;
	await expect(loginViaDeviceFlow({ fetch: fetchImpl, signal: controller.signal })).rejects.toThrow("Login cancelled");
});

it("keeps device tokens when profile enrichment finishes after the device-code deadline", async () => {
	// Real-clock integration: the 1s minimum poll interval and the 2s code
	// lifetime are platform timers fake time cannot drive (the device poll
	// sleeps on real timers), so the profile leg uses a genuine delay that
	// crosses the deadline by a wide margin. The token exchange succeeds at
	// ~1s; profile returns at ~2.5s, past the 2s expiry. Enrichment must run
	// under the caller's signal only — the expiry signal would abort it and
	// discard the valid tokens as a timeout (the caller-abort case above
	// still rejects).
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		if (url === DEVICE_URL) {
			return Response.json({
				device_code: "device-1",
				user_code: "WDJB-MJHT",
				verification_uri: `${ISSUER}/device`,
				expires_in: 2,
				interval: 1,
			});
		}
		if (url === TOKEN_URL) return Response.json(tokenResponse());
		if (url === "https://ai-gateway.kilo.ai/api/v1/profile") {
			await Bun.sleep(1_500);
			if (init?.signal?.aborted) {
				const abortError = new Error("The operation was aborted");
				abortError.name = "AbortError";
				throw abortError;
			}
			return Response.json(nestedProfile);
		}
		throw new Error(`Unexpected UTS request: ${url}`);
	}) as unknown as typeof fetch;
	const credential = asCredentials(await loginViaDeviceFlow({ fetch: fetchImpl }));
	expect(credential.access).toBe(inferenceAccess);
	expect(credential.refresh).toBe("refresh-1");
	expect(credential.email).toBe("profile@example.com");
}, 15_000);
