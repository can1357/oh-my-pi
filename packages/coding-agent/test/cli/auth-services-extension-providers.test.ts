import { afterEach, expect, test } from "bun:test";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { AuthBrokerClient, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { registerOAuthProvider, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createBrokerAuthStorage } from "../../src/cli/auth-broker-cli";

const PROVIDER = "acme-login";
const SOURCE_ID = "ext://acme-login";
const BEARER = "broker-ext-token";

afterEach(() => unregisterOAuthProviders(SOURCE_ID));

test("the broker refreshes an extension provider's login with the refresh reason", async () => {
	using dir = TempDir.createSync("omp-broker-ext-refresh-");
	const refreshes: Array<{ refresh: string; reason: string | undefined }> = [];
	// The login an extension provider registers in the broker process.
	registerOAuthProvider({
		id: PROVIDER,
		name: "Acme",
		sourceId: SOURCE_ID,
		login: async () => {
			throw new Error("no login in tests");
		},
		refreshToken: async (credentials, _signal, reason) => {
			refreshes.push({ refresh: credentials.refresh, reason });
			return { ...credentials, access: "fresh-access", refresh: "rotated-refresh", expires: Date.now() + 3_600_000 };
		},
	});
	const store = await SqliteAuthCredentialStore.open(dir.join("broker.db"));
	const storage = createBrokerAuthStorage(store);
	await storage.credentials.reload();
	await storage.credentials.set(PROVIDER, {
		type: "oauth",
		access: "stale-access",
		refresh: "first-refresh",
		expires: Date.now() - 60_000,
	});
	const id = storage.credentials.list(PROVIDER)[0].id;
	const handle = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [BEARER], disableRefresher: true });
	try {
		await new AuthBrokerClient({ url: handle.url, token: BEARER }).refreshCredential(id, undefined, "usage-probe");
		expect(refreshes).toEqual([{ refresh: "first-refresh", reason: "usage-probe" }]);
		expect(storage.credentials.get(PROVIDER)).toMatchObject({ access: "fresh-access", refresh: "rotated-refresh" });
	} finally {
		await handle.close();
		storage.close();
		store.close();
	}
});
