/** MCP OAuth refresh failure handling (#1908): definitive failures drop the credential instead of re-sending a dead Bearer. */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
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
			const prepared = await (await managerWithExpired(auth)).prepareConfig(serverConfig());
			return { header: authorization(prepared), stored: auth.credentials.get(ID), spy };
		} finally {
			auth.close();
		}
	}

	it.each([
		'MCP OAuth refresh failed: 400 {"error":"invalid_grant","error_description":"Refresh token has been revoked"}',
		"MCP OAuth refresh failed: 401 Unauthorized",
	])("clears the credential and skips Bearer injection on %s", async message => {
		const { header, stored, spy } = await prepareWith(() => Promise.reject(new Error(message)));
		expect(spy).toHaveBeenCalledWith("https://example.com/oauth/token", STALE.refresh, undefined, undefined, URL_, {
			authorizationUrl: undefined,
			stripSameOriginResource: true,
			signal: expect.any(AbortSignal),
		});
		expect(header).toBeUndefined();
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

describe("MCPManager credential pool freshness", () => {
	const urlOnly = (url: string): MCPServerConfig => ({ type: "http", url });

	/** A manager over a session's SQLite store, and a second process's view of the same file. */
	async function withPeerProcess(run: (manager: MCPManager, session: AuthStorage, peer: AuthStorage) => Promise<void>) {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mcp-oauth-external-login-"));
		const dbPath = path.join(tempDir, "agent.db");
		const session = new AuthStorage(await SqliteAuthCredentialStore.open(dbPath));
		const peer = new AuthStorage(await SqliteAuthCredentialStore.open(dbPath));
		try {
			await session.credentials.reload();
			const manager = new MCPManager(process.cwd());
			manager.setAuthStorage(session);
			await peer.credentials.reload();
			await run(manager, session, peer);
		} finally {
			session.close();
			peer.close();
			await removeWithRetries(tempDir);
		}
	}

	it("sends a login another process bound to the server URL, as `/mcp reauth` does for a definition-only server", async () => {
		await withPeerProcess(async (manager, _session, peer) => {
			await peer.credentials.set(oauthFlow.mcpOAuthCredentialId(URL_), { ...FRESH, expires: Date.now() + 3_600_000 });

			expect(authorization(await manager.prepareConfig(urlOnly(URL_)))).toBe(`Bearer ${FRESH.access}`);
		});
	});

	it("sends it from every resolution running alongside the one that reloads the pool", async () => {
		await withPeerProcess(async (manager, session, peer) => {
			await session.credentials.set("example-provider", [
				{ type: "api_key", key: "key-1" },
				{ type: "api_key", key: "key-2" },
			]);
			await peer.credentials.set(oauthFlow.mcpOAuthCredentialId(URL_), { ...FRESH, expires: Date.now() + 3_600_000 });
			// A provider with two accounts is where a reload yields; hold it there until the other resolution had
			// every chance to finish.
			const gate = Promise.withResolvers<void>();
			const prune = session.credentials.pruneDuplicates.bind(session.credentials);
			vi.spyOn(session.credentials, "pruneDuplicates").mockImplementation(async (provider, entries) => {
				await gate.promise;
				return prune(provider, entries);
			});

			const resolutions = Promise.all([
				manager.prepareConfig(urlOnly("https://unrelated.example.com/mcp")),
				manager.prepareConfig(urlOnly(URL_)),
			]);
			// setImmediate runs once every queued microtask ran: a resolution that does not wait has settled by then.
			const drained = Promise.withResolvers<void>();
			setImmediate(drained.resolve);
			await drained.promise;
			gate.resolve();
			const [, target] = await resolutions;

			expect(authorization(target)).toBe(`Bearer ${FRESH.access}`);
		});
	});
});
