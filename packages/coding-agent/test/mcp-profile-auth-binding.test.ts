import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { removeManagedMcpOAuthCredential } from "@oh-my-pi/pi-coding-agent/mcp/oauth-credentials";
import * as oauthFlow from "@oh-my-pi/pi-coding-agent/mcp/oauth-flow";
import { mcpOAuthCredentialId } from "@oh-my-pi/pi-coding-agent/mcp/oauth-flow";
import type { MCPHttpServerConfig, MCPServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { getActiveProfile, setProfile } from "@oh-my-pi/pi-utils/dirs";

const SERVER_URL = "https://mcp.example.com/mcp";
const URL_KEY_ID = mcpOAuthCredentialId(SERVER_URL);

function authorizationHeader(config: MCPServerConfig): string | undefined {
	if (config.type !== "http" && config.type !== "sse") return undefined;
	return config.headers?.Authorization;
}

describe("per-profile MCP OAuth binding", () => {
	let manager: MCPManager;
	let authStorage: AuthStorage;
	let originalProfile: string | undefined;

	beforeEach(async () => {
		originalProfile = getActiveProfile();
		const store = new SqliteAuthCredentialStore(new Database(":memory:"));
		authStorage = new AuthStorage(store);
		await authStorage.credentials.reload();
		manager = new MCPManager(process.cwd());
		manager.setAuthStorage(authStorage);
	});

	afterEach(() => {
		authStorage.close();
		setProfile(originalProfile);
		vi.restoreAllMocks();
	});

	const legacy = "mcp_oauth_1234_other_profile";
	const put = (key: string, access: string, extra: Partial<oauthFlow.MCPStoredOAuthCredential> = {}) =>
		authStorage.credentials.set(key, {
			type: "oauth",
			access,
			refresh: "r",
			expires: Date.now() + 3_600_000,
			...extra,
		} as oauthFlow.MCPStoredOAuthCredential);
	const prepare = (config: Partial<MCPHttpServerConfig> = {}, oauth = true) =>
		manager.prepareConfig({ type: "http", url: SERVER_URL, ...config }, { oauth });

	// A shared mcp.json can reference a row in another profile; never use that row.
	test("selects each active profile's URL binding even with a foreign explicit id", async () => {
		const work = mcpOAuthCredentialId(SERVER_URL, "work");
		const personal = mcpOAuthCredentialId(SERVER_URL, "personal");
		await put(work, "work-token");
		const auth = { type: "oauth", credentialId: work } as const;
		setProfile("personal");
		expect(authorizationHeader(await prepare({ auth }))).toBeUndefined();
		await put(personal, "personal-token");
		expect(authorizationHeader(await prepare({ auth }))).toBe("Bearer personal-token");
		expect(authorizationHeader(await prepare())).toBe("Bearer personal-token");
		setProfile("work");
		expect(authorizationHeader(await prepare())).toBe("Bearer work-token");
	});

	test.each([
		{ name: "definition only", config: {}, expected: "Bearer bound" },
		{ name: "stale legacy id", config: { auth: { type: "oauth", credentialId: legacy } }, expected: "Bearer bound" },
		{ name: "reauth probe", config: {}, oauth: false },
		{ name: "API key", config: { auth: { type: "apikey" } } },
		{
			name: "pinned credential",
			config: { auth: { type: "oauth", credentialId: "mcp_oauth_1234_pinned" } },
			expected: "Bearer pinned",
		},
	] satisfies Array<{ name: string; config: Partial<MCPHttpServerConfig>; oauth?: boolean; expected?: string }>)(
		"resolves the OAuth header for $name",
		async (row: { config: Partial<MCPHttpServerConfig>; oauth?: boolean; expected?: string }) => {
			await put(URL_KEY_ID, "bound");
			await put("mcp_oauth_1234_pinned", "pinned");
			expect(authorizationHeader(await prepare(row.config, row.oauth))).toBe(row.expected);
		},
	);

	test.each([
		{ header: "authorization", auth: undefined },
		{ header: "Authorization", auth: { type: "oauth", credentialId: legacy } },
	] as const)("never overrides a pinned $header header", async ({ header, auth }) => {
		await put(URL_KEY_ID, "bound");
		const config = await prepare({ headers: { [header]: "Bearer user-pinned" }, auth });
		if (config.type !== "http") throw new Error("Expected HTTP config");
		expect(config.headers).toEqual({ [header]: "Bearer user-pinned" });
	});

	test.each([false, true])("refreshes with the embedded client and preserves it (foreign auth=%s)", async foreign => {
		const tokenUrl = "https://mcp.example.com/token";
		const clientId = "embedded-client";
		const clientSecret = foreign ? undefined : "embedded-secret";
		await put(URL_KEY_ID, "expired", {
			refresh: "old-refresh",
			expires: Date.now() - 60_000,
			tokenUrl,
			clientId,
			clientSecret,
		});
		const refresh = vi.spyOn(oauthFlow, "refreshMCPOAuthToken").mockResolvedValue({
			access: "fresh-token",
			refresh: "fresh-refresh",
			expires: Date.now() + 3_600_000,
		});
		const auth = foreign
			? ({
					type: "oauth",
					credentialId: legacy,
					tokenUrl,
					clientId: "foreign",
					clientSecret: "foreign-secret",
				} as const)
			: undefined;
		expect(authorizationHeader(await prepare({ auth }))).toBe("Bearer fresh-token");
		expect(refresh).toHaveBeenCalledWith(tokenUrl, "old-refresh", clientId, clientSecret, SERVER_URL, {
			authorizationUrl: undefined,
			stripSameOriginResource: true,
			signal: expect.any(AbortSignal),
		});
		const stored = authStorage.credentials.get(URL_KEY_ID);
		expect(stored).toMatchObject({
			type: "oauth",
			access: "fresh-token",
			refresh: "fresh-refresh",
			tokenUrl,
			clientId,
		});
		expect(stored).not.toHaveProperty("resource");
	});

	test("removes active-profile or legacy rows, but never a foreign profile's row", async () => {
		const work = mcpOAuthCredentialId(SERVER_URL, "work");
		const personal = mcpOAuthCredentialId(SERVER_URL, "personal");
		const unscoped = `mcp_oauth:${SERVER_URL}`;
		for (const key of [work, personal, unscoped]) await put(key, "token");
		setProfile("work");
		expect(await removeManagedMcpOAuthCredential(authStorage, personal)).toBe(false);
		for (const key of [work, unscoped]) {
			expect(await removeManagedMcpOAuthCredential(authStorage, key)).toBe(true);
			expect(authStorage.credentials.get(key)).toBeUndefined();
		}
		expect(authStorage.credentials.get(personal)?.type).toBe("oauth");
	});
});
