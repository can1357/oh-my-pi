/** MCP OAuth credential resolution (#1908): a login that cannot authorize a request surfaces as needs-login, never as a request without (or with a dead) Bearer. */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import { MCPOAuthLoginRequiredError } from "@oh-my-pi/pi-coding-agent/mcp/errors";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { removeManagedMcpOAuthCredential } from "@oh-my-pi/pi-coding-agent/mcp/oauth-credentials";
import { analyzeAuthError } from "@oh-my-pi/pi-coding-agent/mcp/oauth-discovery";
import * as oauthFlow from "@oh-my-pi/pi-coding-agent/mcp/oauth-flow";
import type { MCPServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const ID = "mcp_oauth_test";
const URL_ = "https://logfire.example.com/mcp";
const STALE = { type: "oauth", access: "access-0", refresh: "refresh-0" } as const;
const FRESH = { type: "oauth", access: "access-1", refresh: "refresh-1" } as const;

const serverConfig = (tokenUrl = "https://example.com/oauth/token"): MCPServerConfig => ({
	type: "http",
	url: URL_,
	auth: { type: "oauth", credentialId: ID, tokenUrl },
});

function authorization(config: MCPServerConfig): string | undefined {
	return config.type === "http" || config.type === "sse" ? config.headers?.Authorization : undefined;
}

/** A manager over `auth`, holding an expired credential so `prepareConfig` refreshes it. */
async function managerWithExpired(auth: AuthStorage): Promise<MCPManager> {
	await auth.credentials.set(ID, { ...STALE, expires: Date.now() - 60_000 });
	const manager = new MCPManager(process.cwd());
	manager.setAuthStorage(auth);
	return manager;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("MCPManager OAuth refresh failure", () => {
	async function prepareWith(refresh: () => Promise<OAuthCredentials>) {
		const auth = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		await auth.credentials.reload();
		const spy = vi.spyOn(oauthFlow, "refreshMCPOAuthToken").mockImplementation(refresh);
		try {
			const prepared = (await managerWithExpired(auth)).prepareConfig(serverConfig()).then(
				config => ({ header: authorization(config), error: undefined }),
				(error: unknown) => ({ header: undefined, error }),
			);
			return { ...(await prepared), stored: auth.credentials.get(ID), spy };
		} finally {
			auth.close();
		}
	}

	it.each([
		'MCP OAuth refresh failed: 400 {"error":"invalid_grant","error_description":"Refresh token has been revoked"}',
		"MCP OAuth refresh failed: 401 Unauthorized",
	])("clears the credential and reports needs-login on %s", async message => {
		const { error, stored, spy } = await prepareWith(() => Promise.reject(new Error(message)));
		expect(spy).toHaveBeenCalledWith("https://example.com/oauth/token", STALE.refresh, undefined, undefined, URL_, {
			authorizationUrl: undefined,
			stripSameOriginResource: true,
			signal: expect.any(AbortSignal),
		});
		if (!(error instanceof MCPOAuthLoginRequiredError)) throw error;
		expect(error.reason).toBe("refresh_rejected");
		expect(analyzeAuthError(error, URL_)).toMatchObject({ requiresAuth: true, authType: "oauth" });
		expect(stored).toBeUndefined();
	});

	it("keeps the credential and the existing token on a transient failure", async () => {
		const { header, stored } = await prepareWith(() =>
			Promise.reject(new Error("MCP OAuth refresh failed: fetch failed ECONNREFUSED 127.0.0.1:443")),
		);
		expect(header).toBe(`Bearer ${STALE.access}`);
		expect(stored?.type).toBe("oauth");
	});

	it("persists the rotated credential on success", async () => {
		const { header, stored } = await prepareWith(async () => ({ ...FRESH, expires: Date.now() + 3_600_000 }));
		expect(header).toBe(`Bearer ${FRESH.access}`);
		expect(stored).toMatchObject(FRESH);
	});
});

describe("MCPManager needs-login", () => {
	const REVOKED = 'MCP OAuth refresh failed: 400 {"error":"invalid_grant"}';

	/** The needs-login rejection of `prepared`; any other outcome fails the test. */
	async function loginRequired(prepared: Promise<MCPServerConfig>): Promise<MCPOAuthLoginRequiredError> {
		const error = await prepared.then(
			config => new Error(`connected with Authorization ${authorization(config) ?? "(none)"}`),
			(rejection: unknown) => rejection,
		);
		if (!(error instanceof MCPOAuthLoginRequiredError)) throw error;
		return error;
	}

	async function withMemoryAuth(run: (auth: AuthStorage, manager: MCPManager) => Promise<void>): Promise<void> {
		const auth = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		try {
			await auth.credentials.reload();
			const manager = new MCPManager(process.cwd());
			manager.setAuthStorage(auth);
			await run(auth, manager);
		} finally {
			auth.close();
		}
	}

	it("keeps reporting a refused login on a retry, until a new login or a logout", async () => {
		await withMemoryAuth(async (auth, manager) => {
			await auth.credentials.set(ID, { ...STALE, expires: Date.now() - 60_000 });
			const spy = vi.spyOn(oauthFlow, "refreshMCPOAuthToken").mockRejectedValue(new Error(REVOKED));

			expect((await loginRequired(manager.prepareConfig(serverConfig()))).reason).toBe("refresh_rejected");
			// The retry finds no usable row; the refused login still answers for the server.
			expect((await loginRequired(manager.prepareConfig(serverConfig()))).reason).toBe("refresh_rejected");
			expect(spy).toHaveBeenCalledTimes(1);

			await auth.credentials.set(ID, { ...FRESH, expires: Date.now() + 3_600_000 });
			expect(authorization(await manager.prepareConfig(serverConfig()))).toBe(`Bearer ${FRESH.access}`);
			await auth.credentials.remove(ID);
			expect(authorization(await manager.prepareConfig(serverConfig()))).toBeUndefined();
		});
	});

	it("reports a login another process's refresh had refused while this one waited on it", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mcp-oauth-refused-peer-"));
		const dbPath = path.join(tempDir, "agent.db");
		const session = new AuthStorage(await SqliteAuthCredentialStore.open(dbPath));
		const peer = new AuthStorage(await SqliteAuthCredentialStore.open(dbPath));
		try {
			await session.credentials.reload();
			const sessionManager = await managerWithExpired(session);
			await peer.credentials.reload();
			const peerManager = new MCPManager(process.cwd());
			peerManager.setAuthStorage(peer);
			const spy = vi.spyOn(oauthFlow, "refreshMCPOAuthToken").mockRejectedValue(new Error(REVOKED));

			expect((await loginRequired(peerManager.prepareConfig(serverConfig()))).reason).toBe("refresh_rejected");
			// The session's pool still holds the row the peer tore down.
			expect((await loginRequired(sessionManager.prepareConfig(serverConfig()))).reason).toBe("refresh_rejected");
			expect(spy).toHaveBeenCalledTimes(1);
		} finally {
			session.close();
			peer.close();
			await removeWithRetries(tempDir);
		}
	});

	it("connects without a login in every process once `/mcp unauth` signs out a refused login", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mcp-oauth-refused-logout-"));
		const dbPath = path.join(tempDir, "agent.db");
		const session = new AuthStorage(await SqliteAuthCredentialStore.open(dbPath));
		const peer = new AuthStorage(await SqliteAuthCredentialStore.open(dbPath));
		try {
			await session.credentials.reload();
			const sessionManager = await managerWithExpired(session);
			await peer.credentials.reload();
			const peerManager = new MCPManager(process.cwd());
			peerManager.setAuthStorage(peer);
			vi.spyOn(oauthFlow, "refreshMCPOAuthToken").mockRejectedValue(new Error(REVOKED));
			expect((await loginRequired(sessionManager.prepareConfig(serverConfig()))).reason).toBe("refresh_rejected");
			expect((await loginRequired(peerManager.prepareConfig(serverConfig()))).reason).toBe("refresh_rejected");

			// Only the refused row is left: the logout has no active login to remove.
			expect(await removeManagedMcpOAuthCredential(session, ID)).toBe(true);
			expect(authorization(await sessionManager.prepareConfig(serverConfig()))).toBeUndefined();
			expect(authorization(await peerManager.prepareConfig(serverConfig()))).toBeUndefined();
			expect(await removeManagedMcpOAuthCredential(session, ID)).toBe(false);
		} finally {
			session.close();
			peer.close();
			await removeWithRetries(tempDir);
		}
	});

	it("reports an expired login with no refresh token without calling the token endpoint or naming its URL", async () => {
		await withMemoryAuth(async (auth, manager) => {
			const url = "https://mcp.example.com/mcp?access_token=url-secret";
			const expires = Date.now() - 60_000;
			// A grant issued without `offline_access` carries no refresh token.
			const login: oauthFlow.MCPStoredOAuthCredential = {
				type: "oauth",
				access: "access-0",
				refresh: "",
				expires,
				tokenUrl: "https://example.com/oauth/token",
			};
			await auth.credentials.set(oauthFlow.mcpOAuthCredentialId(url), login);
			const spy = vi.spyOn(oauthFlow, "refreshMCPOAuthToken");

			const error = await loginRequired(manager.prepareConfig({ type: "http", url }));

			expect(error.reason).toBe("expired_without_refresh");
			expect(error.message).toContain(new Date(expires).toISOString());
			expect(error.message).toContain("no refresh token");
			expect(error.message).not.toContain("url-secret");
			expect(analyzeAuthError(error, url)).toMatchObject({ requiresAuth: true, authType: "oauth" });
			expect(spy).not.toHaveBeenCalled();
			expect(auth.credentials.get(oauthFlow.mcpOAuthCredentialId(url))?.type).toBe("oauth");
		});
	});

	it("names the missing token endpoint when the expired login has a refresh token but nowhere to send it", async () => {
		await withMemoryAuth(async (auth, manager) => {
			await auth.credentials.set(ID, { ...STALE, expires: Date.now() - 60_000 });

			const error = await loginRequired(
				manager.prepareConfig({ type: "http", url: URL_, auth: { type: "oauth", credentialId: ID } }),
			);

			expect(error.reason).toBe("expired_without_refresh");
			expect(error.message).toContain("no token endpoint");
			expect(error.message).not.toContain("no refresh token");
		});
	});

	it("keeps sending a token whose lifetime the token endpoint never named", async () => {
		await withMemoryAuth(async (auth, manager) => {
			const login: oauthFlow.MCPStoredOAuthCredential = {
				type: "oauth",
				access: "access-0",
				refresh: "",
				expires: Date.now() - 60_000,
				expiresInferred: true,
			};
			await auth.credentials.set(ID, login);

			expect(authorization(await manager.prepareConfig(serverConfig()))).toBe("Bearer access-0");
		});
	});
});

describe("MCPManager shared SQLite OAuth refresh", () => {
	/** Two auth storages over one SQLite file, and a token endpoint that answers via `respond` once the request is recorded. */
	async function withSharedAuth(
		respond: (requestNumber: number) => Promise<Response>,
		fn: (ctx: {
			authA: AuthStorage;
			authB: AuthStorage;
			storeB: SqliteAuthCredentialStore;
			tokenUrl: string;
			refreshTokens: string[];
		}) => Promise<void>,
	): Promise<void> {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mcp-oauth-shared-refresh-"));
		const refreshTokens: string[] = [];
		const tokenServer = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				refreshTokens.push(new URLSearchParams(await req.text()).get("refresh_token") ?? "");
				return respond(refreshTokens.length);
			},
		});
		const dbPath = path.join(tempDir, "agent.db");
		const storeB = await SqliteAuthCredentialStore.open(dbPath);
		const authA = new AuthStorage(await SqliteAuthCredentialStore.open(dbPath));
		const authB = new AuthStorage(storeB);
		try {
			await authA.credentials.reload();
			await authB.credentials.reload();
			await fn({ authA, authB, storeB, tokenUrl: `http://127.0.0.1:${tokenServer.port}/token`, refreshTokens });
			await authA.credentials.reload();
			expect(authA.credentials.get(ID)).toMatchObject(FRESH);
			expect(refreshTokens).toEqual([STALE.refresh]);
		} finally {
			tokenServer.stop(true);
			authA.close();
			authB.close();
			await removeWithRetries(tempDir);
		}
	}

	it("shares refresh ownership so peer managers do not replay a rotating refresh token", async () => {
		const started = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		await withSharedAuth(
			async n => {
				if (n > 1) return Response.json({ error: "invalid_grant" }, { status: 400 });
				started.resolve();
				await answer.promise;
				return Response.json({ access_token: FRESH.access, refresh_token: FRESH.refresh, expires_in: 3600 });
			},
			async ({ authA, authB, tokenUrl }) => {
				const managerA = await managerWithExpired(authA);
				await authB.credentials.reload();
				const managerB = new MCPManager(process.cwd());
				managerB.setAuthStorage(authB);

				const preparedA = managerA.prepareConfig(serverConfig(tokenUrl));
				await started.promise;
				const preparedB = managerB.prepareConfig(serverConfig(tokenUrl));
				answer.resolve();
				for (const prepared of await Promise.all([preparedA, preparedB])) {
					expect(authorization(prepared)).toBe(`Bearer ${FRESH.access}`);
				}
			},
		);
	});

	it("keeps the peer-rotated credential when a stale refresh attempt returns invalid_grant", async () => {
		const started = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		await withSharedAuth(
			async () => {
				started.resolve();
				await answer.promise;
				return Response.json({ error: "invalid_grant" }, { status: 400 });
			},
			async ({ authA, storeB, tokenUrl }) => {
				const managerA = await managerWithExpired(authA);
				const [row] = storeB.listAuthCredentials(ID);
				const prepared = managerA.prepareConfig(serverConfig(tokenUrl));
				await started.promise;
				storeB.updateAuthCredential(row!.id, { ...FRESH, expires: Date.now() + 60 * 60_000 });
				answer.resolve();

				expect(authorization(await prepared)).toBe(`Bearer ${FRESH.access}`);
				expect(storeB.listAuthCredentials(ID)).toHaveLength(1);
			},
		);
	});
});
