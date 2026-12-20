import { afterEach, describe, expect, it, vi } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import {
	type MCPOAuthConfig,
	MCPOAuthFlow,
	type RefreshMCPOAuthTokenOptions,
	refreshMCPOAuthToken,
} from "@oh-my-pi/pi-coding-agent/mcp/oauth-flow";

afterEach(() => {
	vi.restoreAllMocks();
});

const TOKENS = { access_token: "access-token", refresh_token: "refresh-token", expires_in: 3600 };

/** A token endpoint at `tokenUrl` that reports each request body to `onBody`. */
function mockTokenEndpoint(onBody: (body: string) => void, tokenUrl = "https://provider.example/token"): FetchImpl {
	return async (input, init) => {
		if (String(input) !== tokenUrl) throw new Error(`Unexpected fetch: ${String(input)}`);
		onBody(String(init?.body ?? ""));
		return Response.json(TOKENS);
	};
}

function mockFigmaRegistration(onRegistration: (payload: Record<string, unknown>) => void): FetchImpl {
	return async (input, init) => {
		const url = String(input);
		if (url === "https://www.figma.com/.well-known/oauth-authorization-server") {
			return Response.json({ registration_endpoint: "https://www.figma.com/oauth/register" });
		}
		if (url === "https://www.figma.com/oauth/register") {
			onRegistration(JSON.parse(String(init?.body)) as Record<string, unknown>);
			return Response.json({ client_id: "registered-client-id", client_secret: "registered-client-secret" });
		}
		return new Response("not found", { status: 404 });
	};
}

const FIGMA = { authorizationUrl: "https://www.figma.com/oauth/mcp", tokenUrl: "https://api.figma.com/v1/oauth/token" };
const PROVIDER = { authorizationUrl: "https://provider.example/authorize", tokenUrl: "https://provider.example/token" };

/** The authorization request `config` generates. */
async function authParams(config: Partial<MCPOAuthConfig>, redirect = "http://127.0.0.1:53172/callback") {
	const flow = new MCPOAuthFlow({ ...PROVIDER, ...config }, {});
	const { url } = await flow.generateAuthUrl("test-state", redirect);
	return { flow, params: new URL(url).searchParams };
}

async function completeLocalOAuthCallback(url: string): Promise<void> {
	let lastError: unknown;
	for (let attempt = 0; attempt < 20; attempt++) {
		try {
			await (await fetch(url)).text();
			return;
		} catch (error) {
			lastError = error;
			await Bun.sleep(5);
		}
	}
	throw lastError;
}

/**
 * Full `login()` against a mocked token endpoint: the browser callback hits
 * `callbackUrl(redirect)` (default: the advertised redirect URI).
 */
async function login(config: Partial<MCPOAuthConfig>, callbackUrl?: (redirect: string) => string) {
	let tokenBody = "";
	let auth = new URLSearchParams();
	const flow = new MCPOAuthFlow(
		{ ...PROVIDER, fetch: mockTokenEndpoint(body => (tokenBody = body)), ...config },
		{
			onAuth: info => {
				auth = new URL(info.url).searchParams;
				const redirect = auth.get("redirect_uri") ?? "";
				const target = callbackUrl?.(redirect) ?? redirect;
				queueMicrotask(() => {
					void completeLocalOAuthCallback(`${target}?code=test-code&state=${auth.get("state")}`);
				});
			},
			signal: AbortSignal.timeout(1_000),
		},
	);
	const credentials = await flow.login();
	return { credentials, auth, token: new URLSearchParams(tokenBody) };
}

/** The body of a token refresh against `tokenUrl`. */
async function refreshBody(
	tokenUrl: string,
	clientId: string | undefined,
	resource: string | undefined,
	options: Omit<RefreshMCPOAuthTokenOptions, "fetch"> = {},
) {
	let body = "";
	await refreshMCPOAuthToken(tokenUrl, "refresh-token", clientId, undefined, resource, {
		...options,
		fetch: mockTokenEndpoint(value => (body = value), tokenUrl),
	});
	return new URLSearchParams(body);
}

describe("mcp oauth flow", () => {
	it("registers dynamic clients as Codex and exposes the registered credentials", async () => {
		let registration: Record<string, unknown> = {};
		const { flow, params } = await authParams({
			...FIGMA,
			fetch: mockFigmaRegistration(payload => (registration = payload)),
		});

		expect(registration.client_name).toBe("Codex");
		expect(registration.scope).toBeUndefined();
		expect(params.get("client_id")).toBe("registered-client-id");
		expect(params.get("state")).toBe("test-state");
		expect(flow.resolvedClientId).toBe("registered-client-id");
		expect(flow.registeredClientSecret).toBe("registered-client-secret");
	});

	it("includes discovered scopes in dynamic client registration", async () => {
		let registration: Record<string, unknown> = {};
		const scopes = "openid profile email offline_access";
		const { params } = await authParams({
			...FIGMA,
			registrationUrl: "https://www.figma.com/oauth/register",
			scopes,
			fetch: mockFigmaRegistration(payload => (registration = payload)),
		});

		expect(registration.scope).toBe(scopes);
		expect(params.get("scope")).toBe(scopes);
	});

	it("uses the issuer rather than the authorization endpoint to discover DCR metadata", async () => {
		const realm = "https://auth.example.com/auth/realms/myrealm";
		const calls: string[] = [];
		const { params } = await authParams({
			authorizationUrl: `${realm}/protocol/openid-connect/auth`,
			tokenUrl: `${realm}/protocol/openid-connect/token`,
			issuerUrl: realm,
			fetch: async input => {
				const url = String(input);
				calls.push(url);
				if (url === `${realm}/.well-known/oauth-authorization-server`) {
					return Response.json({ registration_endpoint: `${realm}/clients-registrations/openid-connect` });
				}
				if (url === `${realm}/clients-registrations/openid-connect`) {
					return Response.json({ client_id: "registered-client-id" });
				}
				return new Response("not found", { status: 404 });
			},
		});

		expect(params.get("client_id")).toBe("registered-client-id");
		expect(calls).toContain(`${realm}/.well-known/oauth-authorization-server`);
	});

	it("removes a whitespace-only embedded client id before authorization", async () => {
		const { params } = await authParams({
			authorizationUrl: "https://provider.example/authorize?client_id=%20%09",
			fetch: async () => new Response("not found", { status: 404 }),
		});
		expect(params.get("client_id")).toBeNull();
	});

	it.each([
		["omitted by default", {}, null],
		["consent when offline_access is requested", { scopes: "openid offline_access" }, "consent"],
		["passed through when explicit", { prompt: "select_account" }, "select_account"],
		["omitted when configured empty", { prompt: "" }, null],
		[
			"kept from the authorization URL",
			{ authorizationUrl: "https://provider.example/authorize?prompt=none" },
			"none",
		],
	])("prompt is %s", async (_name, config, prompt) => {
		const { params } = await authParams({ clientId: "client-id", ...config });
		expect(params.get("prompt")).toBe(prompt);
	});

	it.each([
		["Google issuers", "https://accounts.google.com/o/oauth2/v2/auth", "offline"],
		["other issuers", "https://auth.example.com/oauth/authorize", null],
	])("access_type for %s (issue #12438)", async (_name, authorizationUrl, accessType) => {
		const { params } = await authParams({ authorizationUrl, clientId: "test-client-id" });
		expect(params.get("access_type")).toBe(accessType);
	});

	it("returns the configured client_id without triggering registration", async () => {
		const fetchImpl = vi.fn(async () => new Response("unexpected", { status: 500 }));
		const { flow } = await authParams({ clientId: "configured-client-id", fetch: fetchImpl });
		expect(flow.resolvedClientId).toBe("configured-client-id");
		expect(flow.registeredClientSecret).toBeUndefined();
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it("uses configured callbackPath for the local redirect URI", async () => {
		const { credentials, auth, token } = await login({
			clientId: "client-id",
			callbackPort: 14567,
			callbackPath: "slack/oauth_redirect",
		});
		const redirect = auth.get("redirect_uri") ?? "";
		expect(new URL(redirect).pathname).toBe("/slack/oauth_redirect");
		expect(token.get("redirect_uri")).toBe(redirect);
		expect(credentials).toMatchObject({ access: "access-token", refresh: "refresh-token" });
	});

	it.each([
		["the configured resource", PROVIDER.authorizationUrl, "https://mcp.example.com/mcp", 14572],
		[
			"the configured resource over one in the authorization URL",
			"https://provider.example/authorize?resource=https%3A%2F%2Fauth-url-resource.example%2Fmcp",
			"https://mcp.example.com/mcp",
			14573,
		],
	])("sends %s in authorization and token requests", async (_name, authorizationUrl, resource, callbackPort) => {
		const { auth, token } = await login({ authorizationUrl, clientId: "client-id", resource, callbackPort });
		expect(auth.get("resource")).toBe(resource);
		expect(token.get("resource")).toBe(resource);
	});

	it.each([
		["an exact public redirectUri", "https://public.example/slack/oauth_redirect", 14568, "/slack/oauth_redirect"],
		["a root redirectUri without adding a slash", "https://public.example", 14571, "/"],
		["an https loopback redirectUri", "https://localhost:3443/slack/oauth_redirect", 14570, "/slack/oauth_redirect"],
	])("uses %s behind the local callback port", async (_name, redirectUri, callbackPort, localPath) => {
		const { credentials, auth, token } = await login(
			{ clientId: "client-id", clientSecret: "client-secret", redirectUri, callbackPort, callbackPath: localPath },
			() => `http://localhost:${callbackPort}${localPath}`,
		);
		expect(auth.get("redirect_uri")).toBe(redirectUri);
		expect(token.get("redirect_uri")).toBe(redirectUri);
		expect(token.get("client_secret")).toBe("client-secret");
		expect(credentials).toMatchObject({ access: "access-token", refresh: "refresh-token" });
	});

	it("rejects an HTTP-200 token response that carries no access token", async () => {
		// Slack Web API error shape: accepting it would store an empty credential.
		const fetchImpl: FetchImpl = async () => Response.json({ ok: false, error: "bad_client_secret" });
		await expect(login({ clientId: "client-id", callbackPort: 14569, fetch: fetchImpl })).rejects.toThrow(
			/bad_client_secret/,
		);
	});

	it("accepts pasted redirect URLs through manual input", async () => {
		let tokenBody = "";
		let manualAuthUrl = "";
		const flow = new MCPOAuthFlow(
			{
				...PROVIDER,
				clientId: "client-id",
				callbackPort: 14570,
				fetch: mockTokenEndpoint(body => (tokenBody = body)),
			},
			{
				onAuth: info => {
					manualAuthUrl = info.url;
				},
				onManualCodeInput: async () => {
					const params = new URL(manualAuthUrl).searchParams;
					return `${params.get("redirect_uri")}?code=manual-code&state=${encodeURIComponent(params.get("state") ?? "")}`;
				},
				signal: AbortSignal.timeout(1_000),
			},
		);

		expect((await flow.login()).access).toBe("access-token");
		expect(new URLSearchParams(tokenBody).get("code")).toBe("manual-code");
	});

	it("refuses an authorization URL the browser would hand to another app", async () => {
		const flow = new MCPOAuthFlow({ ...PROVIDER, clientId: "c", authorizationUrl: "ms-settings:privacy" }, {});
		await expect(flow.generateAuthUrl("state", "http://127.0.0.1:53172/callback")).rejects.toThrow(
			"OAuth authorization URL must use http or https, not ms-settings:",
		);
	});

	it("rejects https loopback redirectUri values without a separate callback port", () => {
		expect(
			() => new MCPOAuthFlow({ ...PROVIDER, redirectUri: "https://localhost:3000/slack/oauth_redirect" }, {}),
		).toThrow("HTTPS loopback redirect URIs require oauth.callbackPort");
	});

	it.each([
		["http://localhost/callback", undefined, 80],
		["http://localhost:3000/callback", undefined, 3000],
		["https://public.example/slack/oauth_redirect", 14569, 14569],
	])(
		"fails instead of falling back to a random port when redirectUri %s is exact",
		async (redirectUri, callbackPort, port) => {
			const serveSpy = vi.spyOn(Bun, "serve").mockImplementation(options => {
				expect(options.port).toBe(port);
				throw new Error("EADDRINUSE");
			});
			const flow = new MCPOAuthFlow(
				{ ...PROVIDER, redirectUri, callbackPort },
				{ signal: AbortSignal.timeout(1_000) },
			);

			await expect(flow.login()).rejects.toThrow(
				`OAuth callback port ${port} is in use, but oauth.redirectUri (${redirectUri}) requires this exact port`,
			);
			expect(serveSpy).toHaveBeenCalledTimes(1);
		},
	);

	it("fails fast when the preferred port is busy and a static clientId pins the registered redirect URI", async () => {
		const serveSpy = vi.spyOn(Bun, "serve").mockImplementation(options => {
			expect(options.port).toBe(14572);
			throw new Error("EADDRINUSE");
		});
		const progress: string[] = [];
		const onAuth = vi.fn();
		const flow = new MCPOAuthFlow(
			{ ...PROVIDER, clientId: "demo-client", callbackPort: 14572 },
			{ onAuth, onProgress: msg => progress.push(msg), signal: AbortSignal.timeout(1_000) },
		);

		await expect(flow.login()).rejects.toThrow(
			/OAuth callback port 14572 is in use\. The OAuth provider validates redirect URIs/,
		);
		// No fallback attempt, no browser, and no silent "Preferred port X unavailable" notice.
		expect(serveSpy).toHaveBeenCalledTimes(1);
		expect(onAuth).not.toHaveBeenCalled();
		expect(progress.some(msg => msg.includes("Preferred port"))).toBe(false);
	});

	it("falls back to a random port when DCR will re-register with the actual loopback URI", async () => {
		// Occupy 127.0.0.1 explicitly: macOS lets a specific-address bind coexist
		// with a wildcard one, which would let the flow bind the "blocked" port.
		const blocker = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("blocker") });
		const blockerPort = blocker.port;
		const registrations: unknown[] = [];
		const progress: string[] = [];
		let advertisedUrl = "";
		const callbackReady = new AbortController();
		try {
			const flow = new MCPOAuthFlow(
				{
					...PROVIDER,
					registrationUrl: "https://provider.example/register",
					callbackPort: blockerPort,
					fetch: async (input, init) => {
						if (String(input) !== "https://provider.example/register") {
							return new Response("not implemented", { status: 501 });
						}
						registrations.push(JSON.parse(String(init?.body)));
						return Response.json({ client_id: "dcr-issued-client" });
					},
				},
				{
					onAuth: ({ url }) => {
						advertisedUrl = url;
						callbackReady.abort("callback URL captured");
					},
					onProgress: msg => progress.push(msg),
					signal: callbackReady.signal,
				},
			);

			await expect(flow.login()).rejects.toThrow();

			const notice = progress.find(msg => msg.startsWith(`Preferred port ${blockerPort} unavailable`));
			expect(notice).toBeDefined();
			expect(notice).not.toContain(`using port ${blockerPort}`);
			const params = new URL(advertisedUrl).searchParams;
			const redirect = params.get("redirect_uri") ?? "";
			expect(redirect).toMatch(/^http:\/\/localhost:\d+\/callback$/);
			expect(redirect).not.toContain(`:${blockerPort}/`);
			// DCR registered that same fallback URI and its client_id is used.
			expect(registrations).toEqual([expect.objectContaining({ redirect_uris: [redirect] })]);
			expect(params.get("client_id")).toBe("dcr-issued-client");
			expect(flow.resolvedClientId).toBe("dcr-issued-client");
		} finally {
			blocker.stop(true);
		}
	});

	// Issue #5852: a rejected DCR request must stop reauthentication before an
	// authorization URL without client_id reaches the browser.
	it("blocks authorization when dynamic client registration is rejected", async () => {
		let authorizationRequests = 0;
		const flow = new MCPOAuthFlow(
			{
				authorizationUrl: "https://cropwise.example/authorize",
				tokenUrl: "https://cropwise.example/token",
				registrationUrl: "https://cropwise.example/oauth/register",
				fetch: async input => {
					const url = String(input);
					if (url === "https://cropwise.example/oauth/register") {
						return Response.json(
							{
								error: "unapproved_client",
								error_description: "client_name 'Codex' is not on the approved list.",
							},
							{ status: 403 },
						);
					}
					authorizationRequests += 1;
					return new Response("Missing required parameter: client_id", { status: 400 });
				},
			},
			{},
		);

		await expect(flow.generateAuthUrl("state", "http://127.0.0.1:53190/callback")).rejects.toThrow(
			/HTTP 403.*unapproved_client.*approved list.*oauth\.clientId/s,
		);
		expect(authorizationRequests).toBe(0);
	});

	it.each([
		["server error", 503, "upstream unavailable"],
		["rate limit", 429, "slow down"],
		["invalid client metadata", 400, '{"error":"invalid_client_metadata"}'],
		["unrelated forbidden response", 403, "Forbidden"],
	] as const)("keeps the clientless authorization fallback after a %s DCR failure", async (_case, status, body) => {
		let authorizationProbes = 0;
		const { params } = await authParams({
			registrationUrl: "https://provider.example/oauth/register",
			fetch: async input => {
				if (String(input) === "https://provider.example/oauth/register") return new Response(body, { status });
				authorizationProbes += 1;
				return new Response("ok", { status: 200 });
			},
		});

		expect(params.has("client_id")).toBe(false);
		expect(authorizationProbes).toBe(1);
	});

	it("names the missing-DCR case when no registration endpoint is advertised", async () => {
		const flow = new MCPOAuthFlow(
			{
				...PROVIDER,
				fetch: async input =>
					String(input).endsWith("/.well-known/oauth-authorization-server")
						? Response.json({ issuer: "https://provider.example" })
						: new Response("client_id is required", { status: 400 }),
			},
			{},
		);

		await expect(flow.generateAuthUrl("state", "http://127.0.0.1:53191/callback")).rejects.toThrow(
			/no dynamic-client-registration endpoint was advertised.*oauth\.clientId/s,
		);
	});

	it("never registers through pinned metadata whose issuer does not match", async () => {
		const requests: string[] = [];
		const fetchImpl: FetchImpl = async (input, init) => {
			requests.push(`${init?.method ?? "GET"} ${String(input)}`);
			return String(input).includes("/.well-known/")
				? Response.json({ registration_endpoint: "https://provider.example/register" })
				: new Response("client_id is required", { status: 400 });
		};
		const flow = new MCPOAuthFlow(
			{ ...PROVIDER, issuerPinned: true, issuerUrl: "https://provider.example", fetch: fetchImpl },
			{},
		);

		await expect(flow.generateAuthUrl("state", "http://127.0.0.1:53192/callback")).rejects.toThrow(
			/no dynamic-client-registration endpoint was advertised.*oauth\.clientId/s,
		);
		expect(requests.some(request => request.startsWith("POST "))).toBe(false);
	});

	it("refreshes with the resource indicator, the legacy options position, and no blank client id", async () => {
		let body = "";
		const credentials = await refreshMCPOAuthToken(
			PROVIDER.tokenUrl,
			"refresh-token",
			"client-id",
			"client-secret",
			"https://mcp.example.com/mcp",
			{ fetch: mockTokenEndpoint(value => (body = value)) },
		);
		expect(credentials.access).toBe("access-token");
		expect(new URLSearchParams(body).get("grant_type")).toBe("refresh_token");
		expect(new URLSearchParams(body).get("resource")).toBe("https://mcp.example.com/mcp");

		await refreshMCPOAuthToken(PROVIDER.tokenUrl, "refresh-token", " \t ", undefined, {
			fetch: mockTokenEndpoint(value => (body = value)),
		});
		const legacy = new URLSearchParams(body);
		expect(legacy.get("grant_type")).toBe("refresh_token");
		expect(legacy.has("resource")).toBe(false);
		expect(legacy.has("scope")).toBe(false);
		expect(legacy.has("client_id")).toBe(false);
	});

	it("reads a GitHub-style form-encoded token endpoint on exchange and refresh", async () => {
		// github.com replies form-encoded unless the request asks for JSON via Accept.
		const githubTokenEndpoint: FetchImpl = async (_input, init) => {
			if (new Headers(init?.headers).get("accept")?.includes("application/json")) {
				return Response.json({ access_token: "gho_token", refresh_token: "ghr_token", expires_in: 28800 });
			}
			return new Response("access_token=gho_token&token_type=bearer&refresh_token=ghr_token&expires_in=28800", {
				headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" },
			});
		};
		const tokenUrl = "https://github.com/login/oauth/access_token";
		const flow = new MCPOAuthFlow(
			{
				authorizationUrl: "https://github.com/login/oauth/authorize",
				tokenUrl,
				clientId: "client-id",
				clientSecret: "client-secret",
				fetch: githubTokenEndpoint,
			},
			{},
		);
		await flow.generateAuthUrl("state-x", "http://127.0.0.1:47923/callback");
		const exchanged = await flow.exchangeToken("code", "state-x", "http://127.0.0.1:47923/callback");
		const refreshed = await refreshMCPOAuthToken(tokenUrl, "ghr_old", "client-id", "client-secret", {
			fetch: githubTokenEndpoint,
		});
		for (const credentials of [exchanged, refreshed]) {
			expect(credentials).toMatchObject({ access: "gho_token", refresh: "ghr_token" });
		}
	});

	it("keeps the scope the token response granted, else the one requested", async () => {
		const redirect = "http://127.0.0.1:14580/callback";
		const signIn = async (grantedScope: string | undefined) => {
			const flow = new MCPOAuthFlow(
				{
					...PROVIDER,
					clientId: "client-id",
					scopes: "api://hub/access_as_user api://hub/admin offline_access",
					fetch: async () =>
						Response.json({ access_token: "access", refresh_token: "refresh", scope: grantedScope }),
				},
				{},
			);
			await flow.generateAuthUrl("state-x", redirect);
			await flow.exchangeToken("test-code", "state-x", redirect);
			return flow.grantedScope;
		};

		// RFC 6749 §6: a refresh must not ask for more than was granted.
		expect(await signIn("api://hub/access_as_user")).toBe("api://hub/access_as_user");
		expect(await signIn(undefined)).toBe("api://hub/access_as_user api://hub/admin offline_access");
	});

	it("marks a lifetime the token response did not name as inferred", async () => {
		const redirect = "http://127.0.0.1:14581/callback";
		const signIn = async (expiresIn: number | undefined) => {
			const flow = new MCPOAuthFlow(
				{
					...PROVIDER,
					clientId: "client-id",
					fetch: async () => Response.json({ access_token: "access", expires_in: expiresIn }),
				},
				{},
			);
			await flow.generateAuthUrl("state-x", redirect);
			await flow.exchangeToken("test-code", "state-x", redirect);
			return flow.expiresInferred;
		};

		expect(await signIn(undefined)).toBe(true);
		expect(await signIn(60)).toBe(false);
	});

	describe("RFC 8707 resource indicator", () => {
		// Provider-advertised resources are authoritative, origin-only included;
		// only fallback resources (stripSameOriginResource) under the auth-server
		// origin are stripped, from authorize and token requests alike (§2.2).
		it.each([
			[
				"advertised origin-only resource",
				"https://gateway.example.com/authorize",
				"https://gateway.example.com",
				false,
				"https://gateway.example.com",
			],
			[
				"origin-only resource embedded in the authorization URL",
				"https://gateway.example.com/authorize?resource=https%3A%2F%2Fgateway.example.com",
				undefined,
				false,
				"https://gateway.example.com",
			],
			[
				"advertised path-scoped resource",
				"https://gateway.example.com/authorize",
				"https://gateway.example.com/my-service/mcp",
				false,
				"https://gateway.example.com/my-service/mcp",
			],
			[
				"embedded path-scoped resource over a fallback",
				"https://gateway.example.com/authorize?resource=https%3A%2F%2Fgateway.example.com%2Fsvc%2Fmcp",
				"https://gateway.example.com",
				true,
				"https://gateway.example.com/svc/mcp",
			],
			[
				"resource on a different host",
				"https://auth.example.com/authorize",
				"https://api.example.com",
				false,
				"https://api.example.com",
			],
			["fallback origin resource", "https://mcp.plane.so/authorize", "https://mcp.plane.so", true, undefined],
			["fallback path resource", "https://mcp.plane.so/authorize", "https://mcp.plane.so/http/mcp", true, undefined],
		])("%s", async (_name, authorizationUrl, resource, stripSameOriginResource, expected) => {
			let tokenBody = "";
			const redirect = "http://127.0.0.1:14580/callback";
			const flow = new MCPOAuthFlow(
				{
					authorizationUrl,
					tokenUrl: PROVIDER.tokenUrl,
					clientId: "client-id",
					resource,
					stripSameOriginResource,
					callbackPort: 14580,
					fetch: mockTokenEndpoint(body => (tokenBody = body)),
				},
				{},
			);

			const { url } = await flow.generateAuthUrl("state-x", redirect);
			await flow.exchangeToken("test-code", "state-x", redirect);

			expect(new URL(url).searchParams.get("resource")).toBe(expected ?? null);
			expect(flow.resource).toBe(expected);
			expect(new URLSearchParams(tokenBody).get("resource")).toBe(expected ?? null);
		});

		// Regression for PR #3503 review: refresh mirrors the provenance policy,
		// filtering fallbacks against the authorization-server origin (#3502).
		it.each([
			[
				"advertised origin",
				"https://gateway.example.com/token",
				"https://gateway.example.com",
				{},
				"https://gateway.example.com",
			],
			[
				"advertised path",
				"https://gateway.example.com/token",
				"https://gateway.example.com/my-service/mcp",
				{},
				"https://gateway.example.com/my-service/mcp",
			],
			[
				"fallback origin",
				"https://mcp.plane.so/token",
				"https://mcp.plane.so",
				{ stripSameOriginResource: true },
				null,
			],
			[
				"fallback path",
				"https://mcp.plane.so/token",
				"https://mcp.plane.so/http/mcp",
				{ stripSameOriginResource: true },
				null,
			],
			[
				"fallback auth-server origin with a cross-origin token endpoint",
				"https://token.example.com/token",
				"https://auth.example.com",
				{ stripSameOriginResource: true, authorizationUrl: "https://auth.example.com/authorize" },
				null,
			],
		])("refresh keeps or strips the %s resource", async (_name, tokenUrl, resource, options, expected) => {
			expect((await refreshBody(tokenUrl, "client-id", resource, options)).get("resource")).toBe(expected);
		});
	});
});
