/**
 * End-to-end regression for broker-backed MCP OAuth refresh (issue #8933): client
 * (RemoteAuthCredentialStore) → broker (SqliteAuthCredentialStore + refreshBrokerOAuthCredential)
 * → MCP token endpoint. The client used to throw on the `__remote__` refresh sentinel, and the broker
 * had no `mcp_oauth:*` refresh path ("Unknown OAuth provider").
 */
import { afterEach, describe, expect, test, vi } from "bun:test";
import { AuthStorage, type OAuthCredential, REMOTE_REFRESH_SENTINEL, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import {
	AuthBrokerClient,
	AuthBrokerRefresher,
	DEFAULT_REFRESH_SKEW_MS,
	RemoteAuthCredentialStore,
	startAuthBroker,
} from "@oh-my-pi/pi-ai/auth-broker";
import { createBrokerAuthStorage, refreshBrokerOAuthCredential } from "@oh-my-pi/pi-coding-agent/cli/auth-broker-cli";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { mcpOAuthCredentialId, type MCPStoredOAuthCredential } from "@oh-my-pi/pi-coding-agent/mcp/oauth-flow";
import { logger, TempDir } from "@oh-my-pi/pi-utils";

const SERVER_URL = "https://mcp.granola.ai/mcp";
const MCP_PROVIDER = mcpOAuthCredentialId(SERVER_URL, "default");
const BEARER = "e2e-broker-mcp-token";

test("remote MCP token refreshes repeatedly through the broker", async () => {
	using tempDir = TempDir.createSync("omp-broker-mcp-refresh-");
	const tokenRequests: URLSearchParams[] = [];
	using tokenServer = Bun.serve({
		port: 0,
		async fetch(req) {
			tokenRequests.push(new URLSearchParams(await req.text()));
			const n = tokenRequests.length;
			return Response.json({
				access_token: `fresh-access-${n}`,
				refresh_token: `rotated-refresh-${n}`,
				expires_in: 3600,
			});
		},
	});
	const serverStore = await SqliteAuthCredentialStore.open(tempDir.join("broker.db"));
	const serverStorage = createBrokerAuthStorage(serverStore);
	await serverStorage.credentials.reload();
	// Expired MCP OAuth credential with embedded refresh material, as the vault holds it.
	const credential = {
		type: "oauth",
		access: "stale-access",
		refresh: "real-refresh-token",
		expires: Date.now() - 60_000,
		tokenUrl: `http://127.0.0.1:${tokenServer.port}/token`,
		clientId: "client-xyz",
	} as OAuthCredential;
	await serverStorage.credentials.set(MCP_PROVIDER, credential);
	const brokerCredentialId = serverStorage.credentials.list(MCP_PROVIDER)[0].id;
	const handle = startAuthBroker({
		storage: serverStorage,
		bind: "127.0.0.1:0",
		bearerTokens: [BEARER],
		disableRefresher: true,
	});
	const brokerClient = new AuthBrokerClient({ url: handle.url, token: BEARER });
	const clientStorage = new AuthStorage(
		new RemoteAuthCredentialStore({ client: brokerClient, streamSnapshots: false }),
	);
	try {
		await clientStorage.credentials.revalidate();
		const manager = new MCPManager(process.cwd());
		manager.setAuthStorage(clientStorage);
		// The client only ever sees the redacted refresh token.
		const stored = clientStorage.credentials.get(MCP_PROVIDER);
		expect(stored?.type === "oauth" ? stored.refresh : undefined).toBe(REMOTE_REFRESH_SENTINEL);

		const prepared = await manager.prepareConfig({
			type: "http",
			url: SERVER_URL,
			auth: { type: "oauth", credentialId: MCP_PROVIDER },
		});
		expect(prepared.type === "http" ? prepared.headers?.Authorization : undefined).toBe("Bearer fresh-access-1");
		// The grant ran on the broker with the real refresh token.
		expect(tokenRequests.map(params => [params.get("grant_type"), params.get("refresh_token")])).toEqual([
			["refresh_token", "real-refresh-token"],
		]);

		await brokerClient.refreshCredential(brokerCredentialId);
		expect(tokenRequests.map(params => params.get("refresh_token"))).toEqual([
			"real-refresh-token",
			"rotated-refresh-1",
		]);
	} finally {
		clientStorage.close();
		await handle.close();
		serverStorage.close();
		serverStore.close();
	}
});

test("broker sweeps leave an access-only MCP login usable past its inferred expiry", async () => {
	using tempDir = TempDir.createSync("omp-broker-mcp-access-only-");
	const store = await SqliteAuthCredentialStore.open(tempDir.join("broker.db"));
	const storage = createBrokerAuthStorage(store);
	const failures: string[] = [];
	const dispose = logger.registerLogSink(event => {
		if (event.message.startsWith("auth-broker refresh failed")) failures.push(event.message);
	});
	try {
		let now = Date.now();
		const credential: MCPStoredOAuthCredential = {
			type: "oauth",
			access: "still-valid-access",
			refresh: "",
			expires: now + DEFAULT_REFRESH_SKEW_MS,
			expiresInferred: true,
			tokenUrl: `${SERVER_URL}/token`,
			clientId: "client-xyz",
		};
		await storage.credentials.set(MCP_PROVIDER, credential);
		const refresher = new AuthBrokerRefresher({ storage, now: () => now });

		await refresher.tick();
		now = credential.expires + 60_000;
		await refresher.tick();

		expect(failures).toEqual([]);
		expect(store.getOAuth(MCP_PROVIDER)?.access).toBe("still-valid-access");
	} finally {
		dispose();
		storage.close();
		store.close();
	}
});

describe("broker provider refresh", () => {
	afterEach(() => vi.restoreAllMocks());

	test("hands the refresh signal to the provider's token request", async () => {
		let tokenSignal: AbortSignal | undefined;
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (_input: string | URL | Request, init?: RequestInit | BunFetchRequestInit) => {
					tokenSignal = init?.signal ?? undefined;
					return new Response("unavailable", { status: 503 });
				},
				{ preconnect: globalThis.fetch.preconnect },
			),
		);
		const controller = new AbortController();
		await refreshBrokerOAuthCredential(
			"cursor",
			{ type: "oauth", access: "a", refresh: "r", expires: 0, email: "dev@example.test" },
			controller.signal,
		).catch(() => {});
		expect(tokenSignal).toBe(controller.signal);
	});
});
