import { afterEach, beforeEach, expect, test } from "bun:test";
import { type AuthCredential, AuthStorage, type AuthStorageOptions, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { AuthBrokerClient, AuthBrokerRefresher, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { registerOAuthProvider, unregisterOAuthProvider } from "@oh-my-pi/pi-ai/registry/oauth";
import type { UsageProvider } from "@oh-my-pi/pi-ai/usage";
import { TempDir } from "@oh-my-pi/pi-utils";

const HOUR_MS = 60 * 60 * 1000;
/** A login that refreshes only behind a request. */
const ON_USE = "acme-on-use";
/** An ordinary login, refreshed whenever it nears expiry. */
const EAGER = "acme-eager";
const TOKEN = "on-use-only-bearer";

const minted: string[] = [];

function registerLogin(id: string, refreshOnUseOnly: boolean): void {
	registerOAuthProvider({
		id,
		name: id,
		refreshOnUseOnly,
		login: async () => {
			throw new Error("no login in tests");
		},
		refreshToken: async credentials => {
			minted.push(`${id}:${credentials.accountId}`);
			return { ...credentials, access: `fresh-${credentials.accountId}`, expires: Date.now() + HOUR_MS };
		},
	});
}

function login(accountId: string, expires: number): AuthCredential {
	return {
		type: "oauth",
		access: `stale-${accountId}`,
		refresh: `refresh-${accountId}`,
		expires,
		accountId,
		email: `${accountId}@example.test`,
	};
}

let dir: TempDir;
let store: SqliteAuthCredentialStore;
let opened: AuthStorage | undefined;

async function openStorage(options?: AuthStorageOptions): Promise<AuthStorage> {
	opened = new AuthStorage(store, options);
	await opened.credentials.reload();
	return opened;
}

beforeEach(async () => {
	minted.length = 0;
	registerLogin(ON_USE, true);
	registerLogin(EAGER, false);
	dir = TempDir.createSync("omp-oauth-on-use-only-");
	store = await SqliteAuthCredentialStore.open(dir.join("agent.db"));
});

afterEach(() => {
	unregisterOAuthProvider(ON_USE);
	unregisterOAuthProvider(EAGER);
	opened?.close();
	opened = undefined;
	store.close();
	dir.removeSync();
});

test("the broker sweep leaves a login that refreshes only on use to its next request", async () => {
	const storage = await openStorage();
	await storage.credentials.set(ON_USE, login("pooled", Date.now() + 60_000));
	await storage.credentials.set(EAGER, login("eager", Date.now() + 60_000));

	await new AuthBrokerRefresher({ storage }).tick();

	expect(minted).toEqual([`${EAGER}:eager`]);
});

test("the broker announces no sweep rotation for a login that refreshes only on use", async () => {
	const storage = await openStorage();
	await storage.credentials.set(ON_USE, login("pooled", Date.now() + 2 * 60_000));
	await storage.credentials.set(EAGER, login("eager", Date.now() + HOUR_MS));
	const handle = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [TOKEN] });
	try {
		const result = await new AuthBrokerClient({ url: handle.url, token: TOKEN }).fetchSnapshot();
		if (result.status !== 200) throw new Error("expected a snapshot");
		const rotatesInMs = Object.fromEntries(
			result.snapshot.credentials.map(entry => [entry.provider, entry.rotatesInMs]),
		);
		expect(rotatesInMs[ON_USE]).toBeNull();
		expect(rotatesInMs[EAGER]).toBeNumber();
	} finally {
		await handle.close();
	}
});

test("selecting a login that refreshes only on use mints only the account it serves with", async () => {
	const storage = await openStorage();
	const expired = Date.now() - HOUR_MS;
	await storage.credentials.set(ON_USE, [login("a", expired), login("b", expired), login("c", expired)]);

	const apiKey = await storage.keys.get(ON_USE, "session-on-use");

	expect(apiKey).toStartWith("fresh-");
	expect(minted).toHaveLength(1);
});

test("a usage probe does not refresh a login that refreshes only on use", async () => {
	const probed: string[] = [];
	const usage: UsageProvider = {
		id: ON_USE,
		async fetchUsage(params) {
			probed.push(params.credential.accessToken ?? "");
			return { provider: ON_USE, fetchedAt: Date.now(), limits: [] };
		},
	};
	const storage = await openStorage({ usageProviderResolver: provider => (provider === ON_USE ? usage : undefined) });
	await storage.credentials.set(ON_USE, login("pooled", Date.now() - HOUR_MS));

	await storage.usage.reports({ provider: ON_USE });

	expect(minted).toEqual([]);
	expect(probed).toEqual(["stale-pooled"]);
});
