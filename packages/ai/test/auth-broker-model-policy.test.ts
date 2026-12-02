import { expect, test, vi } from "bun:test";
import { AuthBrokerClient, RemoteAuthCredentialStore, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import * as AIError from "@oh-my-pi/pi-ai/error";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import { TempDir } from "@oh-my-pi/pi-utils";
import { withEnv } from "./helpers";

const MODEL_ID = "claude-mythos-5-2";
const TOKEN = "model-policy-test-broker";
const BROKER_OPTIONS = { bind: "127.0.0.1:0", bearerTokens: [TOKEN], disableRefresher: true };

function credential(suffix: string) {
	return {
		type: "oauth" as const,
		access: `sk-ant-oat-account-${suffix}`,
		refresh: `refresh-${suffix}`,
		expires: Date.now() + 24 * 60 * 60_000,
		accountId: `account-${suffix}`,
		email: `${suffix}@example.com`,
	};
}

test("broker clients rotate an Anthropic model 404 without blocking the account for other models", async () => {
	await withEnv({ ANTHROPIC_API_KEY: undefined, ANTHROPIC_OAUTH_TOKEN: undefined }, async () => {
		await using temp = await TempDir.create("@auth-broker-model-policy-");
		const store = await SqliteAuthCredentialStore.open(temp.join("agent.db"));
		const brokerStorage = new AuthStorage(store, { usageProviderResolver: () => undefined });
		await brokerStorage.credentials.set("anthropic", [credential("a"), credential("b")]);
		const broker = startAuthBroker({ storage: brokerStorage, ...BROKER_OPTIONS });
		const closers: { close(): void }[] = [];
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
			const current = credentials[provider];
			return current ? { apiKey: current.access, newCredentials: current } : null;
		});

		async function connect() {
			const client = new AuthBrokerClient({ url: broker.url, token: TOKEN });
			const initial = await client.fetchSnapshot();
			if (initial.status !== 200) throw new Error("initial broker snapshot unavailable");
			const remote = new RemoteAuthCredentialStore({
				client,
				initialSnapshot: initial.snapshot,
				streamSnapshots: false,
			});
			const storage = new AuthStorage(remote, { usageProviderResolver: () => undefined });
			closers.push(storage, remote);
			await storage.credentials.reload();
			return { client, storage };
		}
		/** Pins `sessionId` to the denied account and returns the key served for `modelId`. */
		async function keyFor(storage: AuthStorage, sessionId: string, modelId: string, deniedId: number) {
			expect(storage.sessions.pin("anthropic", sessionId, deniedId)).toBe(true);
			return storage.keys.get("anthropic", sessionId, { modelId });
		}

		try {
			const denied = store.listAuthCredentials("anthropic")[0]!;
			const { client, storage } = await connect();
			const first = await keyFor(storage, "anthropic-model-denial", MODEL_ID, denied.id);
			expect(first).toBe("sk-ant-oat-account-a");
			const blockWrites = vi.spyOn(client, "upsertCredentialBlock");
			const error = AIError.attach(
				new AIError.ProviderHttpError(
					'404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-mythos-5-2"},"request_id":"req_test"}',
					404,
				),
				AIError.create(AIError.Flag.AccountPolicy),
			);
			const rotation = await storage.limits.rotate("anthropic", "anthropic-model-denial", {
				error,
				modelId: MODEL_ID,
				apiKey: first,
			});
			expect(rotation.switched).toBe(true);
			expect(await storage.keys.get("anthropic", "anthropic-model-denial", { modelId: MODEL_ID })).toBe(
				"sk-ant-oat-account-b",
			);

			// Await the real HTTP writes before inspecting the broker's durable store.
			await Promise.all(blockWrites.mock.results.map(result => result.value));
			const scope = `model-policy:${MODEL_ID}`;
			expect([...store.getCredentialBlockScopes(denied.id, "anthropic:oauth").keys()]).toEqual([scope]);
			expect(store.getCredentialBlock(denied.id, "anthropic:oauth", scope)).toBeGreaterThan(Date.now());

			// A fresh client sees the model-scoped block, but other models still use the account.
			const fresh = (await connect()).storage;
			expect(await keyFor(fresh, "fresh-denied-model", MODEL_ID, denied.id)).toBe("sk-ant-oat-account-b");
			expect(await keyFor(fresh, "fresh-opus-model", "claude-opus-4-6", denied.id)).toBe("sk-ant-oat-account-a");
		} finally {
			vi.restoreAllMocks();
			for (const closer of closers) closer.close();
			await broker.close();
			brokerStorage.close();
			store.close();
		}
	});
});
