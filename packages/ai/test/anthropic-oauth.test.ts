import { afterEach, describe, expect, it, vi } from "bun:test";
import { mergeRefreshedCredential } from "@oh-my-pi/pi-ai/auth/refresh";
import type { OAuthCredential, OAuthRefreshReason } from "@oh-my-pi/pi-ai/auth/types";
import { isDefinitiveOAuthFailure } from "@oh-my-pi/pi-ai/error";
import { claudeCodeAxiosVersion, getClaudeCodeVersion } from "@oh-my-pi/pi-ai/providers/claude-code-fingerprint";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import type { OAuthCredentials, OAuthController } from "@oh-my-pi/pi-ai/registry/oauth/types";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import {
	buildAnthropicAuthConfig,
	buildAnthropicSearchHeaders,
	buildAnthropicUrl,
} from "@oh-my-pi/pi-ai/utils/anthropic-auth";
import { withEnv } from "./helpers";

afterEach(() => {
	vi.restoreAllMocks();
});

async function loginAnthropic(fetchImpl: FetchImpl, manualCode = "code-123") {
	let authUrl = "";
	const callbacks: OAuthController = {
		onAuth: info => {
			authUrl = info.url;
		},
		onManualCodeInput: async () => {
			const state = new URL(authUrl).searchParams.get("state");
			return `${manualCode}#${state}`;
		},
		fetch: fetchImpl,
	};
	const result = await getProviderDefinition("anthropic")?.login?.(callbacks);
	if (!result || typeof result === "string") throw new Error("expected structured credentials");
	return { result, authUrl };
}

/** Route global `fetch` (used by refresh) through `handler`. */
function spyGlobalFetch(handler: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) {
	return vi.spyOn(globalThis, "fetch").mockImplementation(Object.assign(handler, { preconnect: fetch.preconnect }));
}

async function refreshAnthropic(credentials: OAuthCredentials, reason?: OAuthRefreshReason) {
	const refresh = getProviderDefinition("anthropic")?.refreshToken;
	if (!refresh) throw new Error("anthropic refresh is unavailable");
	return refresh(credentials, undefined, reason);
}

describe("anthropic oauth alignment", () => {
	it("generates the expected authorize URL and exchanges through api.anthropic.com", async () => {
		const fetchMock: FetchImpl = vi.fn(async input => {
			expect(String(input)).toBe("https://api.anthropic.com/v1/oauth/token");
			return Response.json({
				access_token: "access-token",
				refresh_token: "refresh-token",
				expires_in: 3600,
				refresh_token_expires_in: 2_592_000,
				account: { uuid: "account-id", email_address: "user@example.com" },
				organization: { uuid: "org-id", name: "Team Workspace" },
			});
		});
		const before = Date.now();
		const { result, authUrl } = await loginAnthropic(fetchMock);
		expect(result.refreshExpires).toBeGreaterThanOrEqual(before + 2_592_000_000);
		const authorize = new URL(authUrl);

		expect(authorize.origin + authorize.pathname).toBe("https://claude.ai/oauth/authorize");
		expect(authorize.searchParams.get("scope")).toBe(
			"org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload",
		);
		expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
		expect(result).toMatchObject({
			access: "access-token",
			refresh: "refresh-token",
			accountId: "account-id",
			email: "user@example.com",
			orgId: "org-id",
			orgName: "Team Workspace",
		});
	});

	it("refreshes like Claude Code, keeps the server's expiry, and omits response organization drift", async () => {
		const fetchSpy = spyGlobalFetch(async (input, init) => {
			expect(String(input)).toBe("https://platform.claude.com/v1/oauth/token");
			const headers = new Headers(init?.headers);
			expect(headers.get("anthropic-beta")).toBeNull();
			expect(headers.get("Accept")).toBe("application/json, text/plain, */*");
			expect(headers.get("User-Agent")).toBe(`axios/${claudeCodeAxiosVersion}`);
			expect(init?.body).toBe(
				JSON.stringify({
					grant_type: "refresh_token",
					refresh_token: "refresh-123",
					client_id: atob("OWQxYzI1MGEtZTYxYi00NGQ5LTg4ZWQtNTk0NGQxOTYyZjVl"),
					scope: "user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload user:plugins",
				}),
			);
			return Response.json({
				access_token: "new-access-token",
				refresh_token: "new-refresh-token",
				expires_in: 7200,
				account: { uuid: "new-account", email_address: "refreshed@example.com" },
				organization: { uuid: "drifted-org", name: "Drifted Org" },
			});
		});
		const before = Date.now();
		const result = await refreshAnthropic({
			access: "old-access",
			refresh: "refresh-123",
			expires: 0,
			orgId: "stored-org",
			orgName: "Stored Org",
		});

		expect(result).toMatchObject({
			access: "new-access-token",
			refresh: "new-refresh-token",
			accountId: "new-account",
			email: "refreshed@example.com",
		});
		// Stored as reported; the 5-minute renewal window applies when it is read.
		expect(result.expires).toBeGreaterThanOrEqual(before + 7_200_000);
		expect(result.orgId ?? result.orgName).toBeUndefined();
		expect(fetchSpy).toHaveBeenCalledTimes(1);
	});

	it("asks for voice-call permission only on a scope-expansion refresh, and records what was granted", async () => {
		const requested: string[] = [];
		spyGlobalFetch(async (_input, init) => {
			requested.push(JSON.parse(String(init?.body)).scope);
			return Response.json({
				access_token: "a2",
				refresh_token: "r2",
				expires_in: 3600,
				scope: "user:inference user:profile user:voice",
			});
		});
		await refreshAnthropic({ access: "a", refresh: "r", expires: 0 });
		const expanded = await refreshAnthropic({ access: "a", refresh: "r", expires: 0 }, "scope-expansion");

		expect(requested[0]?.split(" ")).not.toContain("user:voice");
		expect(requested[1]?.split(" ")).toContain("user:voice");
		expect(expanded.scope).toBe("user:inference user:profile user:voice");
	});

	it("keeps the login-stated grant end unless a refresh reports an earlier one", () => {
		const stored: OAuthCredential = { type: "oauth", access: "a", refresh: "r", expires: 0 };
		const refreshed = (refreshExpires?: number) => ({ access: "a2", refresh: "r2", expires: 1, refreshExpires });
		const merged = (storedEnd: number | undefined, refreshEnd: number | undefined) =>
			mergeRefreshedCredential({ ...stored, refreshExpires: storedEnd }, refreshed(refreshEnd)).refreshExpires;
		// No end stated at login: a refresh's per-rotation lifetime does not become one.
		expect([merged(undefined, 500), merged(1_000, 2_000), merged(1_000, 500), merged(1_000, undefined)]).toEqual([
			undefined,
			1_000,
			500,
			1_000,
		]);
	});

	it("retries a scope-refused refresh without asking for scopes", async () => {
		const bodies: Record<string, unknown>[] = [];
		spyGlobalFetch(async (_input, init) => {
			bodies.push(JSON.parse(String(init?.body)));
			if (bodies.length === 1) return Response.json({ error: "invalid_scope" }, { status: 400 });
			return Response.json({ access_token: "scoped-down-access", refresh_token: "next-refresh", expires_in: 3600 });
		});

		const result = await refreshAnthropic({ access: "old-access", refresh: "old-refresh", expires: 0 });
		expect(result.access).toBe("scoped-down-access");
		expect(bodies).toHaveLength(2);
		expect(bodies[0]).toHaveProperty("scope");
		expect(bodies[1]).not.toHaveProperty("scope");
	});

	it("judges only a refused grant that is not an account hold as dead", async () => {
		const cases = [
			{ status: 400, body: { error: "invalid_grant", error_description: "Refresh token expired" }, dead: true },
			{ status: 400, body: { error: "invalid_grant", error_description: "account_on_hold" }, dead: false },
			// A bare-401 message would read as dead to the text heuristics.
			{ status: 401, body: { error: "invalid_client" }, dead: false },
		];
		for (const { status, body, dead } of cases) {
			spyGlobalFetch(async () => Response.json(body, { status }));
			const error = await refreshAnthropic({ access: "a", refresh: "r", expires: 0 }).catch((err: unknown) => err);
			expect({ status, body, dead: isDefinitiveOAuthFailure(error) }).toEqual({ status, body, dead });
		}
	});

	it("fetches bootstrap identity when the token response omits identity", async () => {
		const fetchMock: FetchImpl = vi.fn(async (input, init) => {
			const url = String(input);
			if (url === "https://api.anthropic.com/v1/oauth/token") {
				return Response.json({ access_token: "access-token", refresh_token: "refresh-token", expires_in: 3600 });
			}
			expect(url).toBe("https://api.anthropic.com/api/claude_cli/bootstrap?entrypoint=cli&model=claude-opus-4-8");
			const headers = new Headers(init?.headers);
			expect(headers.get("Authorization")).toBe("Bearer access-token");
			expect(headers.get("User-Agent")).toBe(`claude-code/${getClaudeCodeVersion()}`);
			return Response.json({
				oauth_account: {
					account_uuid: "bootstrap-account",
					account_email: "bootstrap@example.com",
					organization_uuid: "bootstrap-org",
					organization_name: "Bootstrap Org",
				},
			});
		});

		const { result } = await loginAnthropic(fetchMock);
		expect(result).toMatchObject({
			accountId: "bootstrap-account",
			email: "bootstrap@example.com",
			orgId: "bootstrap-org",
			orgName: "Bootstrap Org",
		});
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});
});

const NO_ENV = { CLAUDE_CODE_USE_FOUNDRY: undefined, FOUNDRY_BASE_URL: undefined, ANTHROPIC_BASE_URL: undefined };
const FOUNDRY_ENV = {
	...NO_ENV,
	CLAUDE_CODE_USE_FOUNDRY: "true",
	FOUNDRY_BASE_URL: "https://foundry.example.com/anthropic/",
};

describe("buildAnthropicAuthConfig", () => {
	it("classifies sk-ant-oat tokens as OAuth and sk-ant-api tokens as not", () => {
		expect(buildAnthropicAuthConfig("sk-ant-oat-foobar")).toMatchObject({
			isOAuth: true,
			apiKey: "sk-ant-oat-foobar",
		});
		expect(buildAnthropicAuthConfig("sk-ant-api-foobar").isOAuth).toBe(false);
	});

	it.each([
		[
			"an explicit override wins over Foundry",
			FOUNDRY_ENV,
			"https://override.example.com/",
			"https://override.example.com",
		],
		["FOUNDRY_BASE_URL in Foundry mode", FOUNDRY_ENV, undefined, "https://foundry.example.com/anthropic"],
		[
			"ANTHROPIC_BASE_URL outside Foundry",
			{ ...NO_ENV, ANTHROPIC_BASE_URL: "https://anthropic.example.com/" },
			undefined,
			"https://anthropic.example.com",
		],
		["the default without env or override", NO_ENV, undefined, "https://api.anthropic.com"],
	])("resolves baseUrl from %s", async (_label, env, override, expected) => {
		await withEnv(env, () => {
			const config = buildAnthropicAuthConfig("sk-ant-api-key", override);
			expect(config.baseUrl).toBe(expected);
			if (override) expect(buildAnthropicUrl(config)).toBe(`${expected}/v1/messages?beta=true`);
		});
	});
});

describe("buildAnthropicSearchHeaders", () => {
	it("forwards ANTHROPIC_CUSTOM_HEADERS with Bearer auth on an enterprise gateway", async () => {
		const env = {
			...NO_ENV,
			ANTHROPIC_BASE_URL: "https://gateway.example.com",
			ANTHROPIC_CUSTOM_HEADERS: "X-Gateway-Key: secret, X-Route: search",
		};
		await withEnv(env, () => {
			const headers = buildAnthropicSearchHeaders(buildAnthropicAuthConfig("sk-ant-api-key"));
			expect(headers).toMatchObject({
				"X-Gateway-Key": "secret",
				"X-Route": "search",
				Authorization: "Bearer sk-ant-api-key",
			});
			expect(headers["X-Api-Key"]).toBeUndefined();
		});
	});

	it("omits ANTHROPIC_CUSTOM_HEADERS on api.anthropic.com without Foundry and sends the web-search beta", async () => {
		await withEnv({ ...NO_ENV, ANTHROPIC_CUSTOM_HEADERS: "X-Gateway-Key: secret" }, () => {
			const headers = buildAnthropicSearchHeaders(buildAnthropicAuthConfig("sk-ant-api-key"));
			expect(headers["X-Gateway-Key"]).toBeUndefined();
			expect(headers["X-Api-Key"]).toBe("sk-ant-api-key");
			expect(headers["anthropic-beta"]).toContain("web-search-2025-03-05");
		});
	});

	it("forwards ANTHROPIC_CUSTOM_HEADERS in Foundry mode even on an Anthropic-shaped base URL", async () => {
		await withEnv({ ...NO_ENV, CLAUDE_CODE_USE_FOUNDRY: "true", ANTHROPIC_CUSTOM_HEADERS: "user-id: alice" }, () => {
			const auth = buildAnthropicAuthConfig("sk-ant-api-key", "https://api.anthropic.com");
			expect(buildAnthropicSearchHeaders(auth)["user-id"]).toBe("alice");
		});
	});
});
