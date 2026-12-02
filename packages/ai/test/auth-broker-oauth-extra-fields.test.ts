import { expect, test } from "bun:test";
import { AuthStorage, REMOTE_REFRESH_SENTINEL, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { AuthBrokerClient, RemoteAuthCredentialStore, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { TempDir } from "@oh-my-pi/pi-utils";

// MCP OAuth credentials embed refresh material (tokenUrl/clientId/clientSecret/resource) so
// refresh works without an `auth` config block. The broker wire schemas previously dropped these
// (`.strict()`), so a broker-backed reauth reported success but could no longer refresh.
const MCP_PROVIDER = "mcp_oauth:profile:default:https://mcp.example.com/sse?project_ref=abc";
const TOKEN = "extra-fields-bearer";
const BROKER_OPTIONS = { bind: "127.0.0.1:0", bearerTokens: [TOKEN], disableRefresher: true };
const EXTRA_FIELDS = {
	tokenUrl: "https://mcp.example.com/oauth/token",
	clientId: "client-xyz",
	clientSecret: "client-secret-shhh",
	resource: "https://mcp.example.com/resource",
} as const;

test("broker upload, snapshot, and upload response all preserve MCP OAuth extension fields", async () => {
	await using temp = await TempDir.create("@auth-broker-extra-fields-");
	const serverStore = await SqliteAuthCredentialStore.open(temp.join("broker.db"));
	const serverStorage = new AuthStorage(serverStore);
	await serverStorage.credentials.reload();
	const handle = startAuthBroker({ storage: serverStorage, ...BROKER_OPTIONS });
	const remote = new RemoteAuthCredentialStore({
		client: new AuthBrokerClient({ url: handle.url, token: TOKEN }),
		streamSnapshots: false,
	});
	const clientStorage = new AuthStorage(remote);
	try {
		await clientStorage.credentials.reload();
		await clientStorage.credentials.set(MCP_PROVIDER, {
			type: "oauth",
			access: "access-mcp",
			refresh: "refresh-mcp",
			expires: Date.now() + 60_000,
			...EXTRA_FIELDS,
		});

		// Upload: the broker persisted the real refresh token plus every extension field.
		expect(serverStore.getOAuth(MCP_PROVIDER)).toMatchObject({ ...EXTRA_FIELDS, refresh: "refresh-mcp" });

		// Snapshot: a fresh client reads the fields back; only `refresh` is redacted.
		const snapshot = await new AuthBrokerClient({ url: handle.url, token: TOKEN }).fetchSnapshot();
		if (snapshot.status !== 200) throw new Error("expected snapshot");
		const entry = snapshot.snapshot.credentials.find(candidate => candidate.provider === MCP_PROVIDER);
		expect(entry?.credential).toMatchObject({ ...EXTRA_FIELDS, type: "oauth", refresh: REMOTE_REFRESH_SENTINEL });

		// Upload response: the client's local view from `set()` carries the fields too.
		expect(remote.listAuthCredentials(MCP_PROVIDER).map(row => row.credential)).toEqual([
			expect.objectContaining(EXTRA_FIELDS),
		]);
	} finally {
		clientStorage.close();
		await handle.close();
		serverStorage.close();
		serverStore.close();
	}
});
