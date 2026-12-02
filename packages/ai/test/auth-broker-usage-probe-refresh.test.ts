import { expect, test } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { AuthBrokerClient, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { TempDir } from "@oh-my-pi/pi-utils";

test("keeps the broker row when a client usage probe's refresh gets invalid_grant", async () => {
	await using temp = await TempDir.create("@auth-broker-usage-probe-");
	const store = await SqliteAuthCredentialStore.open(temp.join("agent.db"));
	await store.saveOAuth("anthropic", {
		access: "oat-broker",
		refresh: "refresh-broker",
		expires: Date.now() + 30_000,
		accountId: "account-broker",
	});
	const credentialId = store.listAuthCredentials("anthropic")[0]!.id;
	const storage = new AuthStorage(store, {
		refreshOAuthCredential: async () => {
			throw new Error(
				'anthropic token refresh failed: 400 {"error":"invalid_grant","error_description":"Refresh token not found or invalid"}',
			);
		},
	});
	await storage.credentials.reload();
	const handle = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: ["t"], disableRefresher: true });
	try {
		const client = new AuthBrokerClient({ url: handle.url, token: "t" });
		await expect(client.refreshCredential(credentialId, undefined, "usage-probe")).rejects.toThrow("500");
		expect(store.listAuthCredentials("anthropic").map(row => row.id)).toEqual([credentialId]);
	} finally {
		await handle.close();
		storage.close();
		store.close();
	}
});
