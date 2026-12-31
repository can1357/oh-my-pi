import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	type AuthCredential,
	AuthStorage,
	type AuthStorageOptions,
	type CompletionProbe,
	SqliteAuthCredentialStore,
} from "@oh-my-pi/pi-ai";
import { AuthBrokerClient, AuthBrokerRefresher, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { registerOAuthProvider, unregisterOAuthProvider } from "@oh-my-pi/pi-ai/registry/oauth";
import type { UsageProvider } from "@oh-my-pi/pi-ai/usage";
import { TempDir } from "@oh-my-pi/pi-utils";

const HOUR_MS = 60 * 60 * 1000;
/** A login that refreshes only behind a request. */
const ON_USE = "acme-on-use";
/** An ordinary login, refreshed whenever it nears expiry. */
const EAGER = "acme-eager";
const TOKEN = "on-use-only-bearer";

/** Refresh exchanges attempted, as `provider:accountId`. */
const exchanges: string[] = [];
/** When set, every refresh exchange fails with it. */
let refreshFailure: Error | undefined;

function registerLogin(id: string, refreshOnUseOnly: boolean): void {
	registerOAuthProvider({
		id,
		name: id,
		refreshOnUseOnly,
		login: async () => {
			throw new Error("no login in tests");
		},
		refreshToken: async credentials => {
			exchanges.push(`${id}:${credentials.accountId}`);
			if (refreshFailure) throw refreshFailure;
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
	exchanges.length = 0;
	refreshFailure = undefined;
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

	expect(exchanges).toEqual([`${EAGER}:eager`]);
});

test("an explicit refresh rotates a login that refreshes only on use, which the sweep left alone", async () => {
	const storage = await openStorage();
	await storage.credentials.set(ON_USE, login("pooled", Date.now() + 60_000));
	const stored = () => storage.credentials.list(ON_USE).map(({ credential }) => credential);
	const before = stored();

	await new AuthBrokerRefresher({ storage }).tick();
	expect(stored()).toEqual(before);

	await storage.oauth.refresh(storage.credentials.list(ON_USE)[0]!.id);
	expect(exchanges).toEqual([`${ON_USE}:pooled`]);
	expect(stored()).toMatchObject([{ access: "fresh-pooled" }]);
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
	expect(exchanges).toHaveLength(1);
});

test("a transient refresh failure of a login that refreshes only on use makes one exchange", async () => {
	const storage = await openStorage();
	await storage.credentials.set(ON_USE, login("pooled", Date.now() - HOUR_MS));
	refreshFailure = new Error("fetch failed: ECONNRESET");

	const error = await storage.keys.getWithCredential(ON_USE, "session-on-use").catch((err: unknown) => err);

	expect(error).toBeInstanceOf(AIError.OAuthRefreshUnavailableError);
	expect(exchanges).toEqual([`${ON_USE}:pooled`]);
});

test("a usage probe of a login that refreshes only on use reports with its unexpired token", async () => {
	const probed: string[] = [];
	const usage: UsageProvider = {
		id: ON_USE,
		async fetchUsage(params) {
			probed.push(params.credential.accessToken ?? "");
			return { provider: ON_USE, fetchedAt: Date.now(), limits: [] };
		},
	};
	const storage = await openStorage({ usageProviderResolver: provider => (provider === ON_USE ? usage : undefined) });
	await storage.credentials.set(ON_USE, login("pooled", Date.now() + 30_000));

	await storage.usage.reports({ provider: ON_USE });

	expect(exchanges).toEqual([]);
	expect(probed).toEqual(["stale-pooled"]);
});

test("a usage probe does not report an expired login that refreshes only on use as rejected", async () => {
	const probed: string[] = [];
	const usage: UsageProvider = {
		id: ON_USE,
		async fetchUsage(params) {
			probed.push(params.credential.accessToken ?? "");
			throw new AIError.ProviderHttpError("unauthorized", 401);
		},
	};
	const storage = await openStorage({ usageProviderResolver: provider => (provider === ON_USE ? usage : undefined) });
	await storage.credentials.set(ON_USE, login("pooled", Date.now() - HOUR_MS));
	const [row] = storage.credentials.list(ON_USE);

	await storage.usage.reports({ provider: ON_USE });

	expect(storage.usage.authRejection(ON_USE, row.id)).toBeUndefined();
	expect(probed).toEqual([]);
	expect(exchanges).toEqual([]);
});

test("a health check without a completion probe does not refresh a login that refreshes only on use", async () => {
	const storage = await openStorage();
	const expired = Date.now() - HOUR_MS;
	await storage.credentials.set(ON_USE, login("pooled", expired));
	await storage.credentials.set(EAGER, login("eager", expired));

	const results = await storage.health.check();

	expect(exchanges).toEqual([`${EAGER}:eager`]);
	expect(results.find(result => result.provider === ON_USE)).toMatchObject({
		ok: null,
		reason: expect.stringContaining("expired"),
	});
});

test("a health check refreshes a login that refreshes only on use only for a completion probe that can probe it", async () => {
	const storage = await openStorage();
	await storage.credentials.set(ON_USE, login("pooled", Date.now() - HOUR_MS));
	const probed: string[] = [];
	const completionProbe: CompletionProbe = async input => {
		probed.push(input.credential.type === "oauth" ? input.credential.accessToken : input.credential.apiKey);
		return { ok: true };
	};

	const [unprobeable] = await storage.health.check({ completionProbe, canProbe: () => false });

	expect(exchanges).toEqual([]);
	expect(probed).toEqual([]);
	expect(unprobeable).toMatchObject({ ok: null, reason: expect.stringContaining("expired") });

	const [probeable] = await storage.health.check({ completionProbe, canProbe: async () => true });

	expect(exchanges).toEqual([`${ON_USE}:pooled`]);
	expect(probed).toEqual(["fresh-pooled"]);
	expect(probeable?.completion).toEqual({ ok: true });
});

test("an account lookup with no request behind it leaves an expired on-use-only account alone", async () => {
	const storage = await openStorage();
	for (const provider of [ON_USE, EAGER]) {
		await storage.credentials.set(provider, [
			login("live", Date.now() + HOUR_MS),
			login("idle", Date.now() - HOUR_MS),
		]);
	}
	const tokens = async (provider: string, background: boolean) =>
		(await storage.oauth.accessAll(provider, { background })).map(access => access.ok && access.accessToken);

	expect(await tokens(ON_USE, true)).toEqual(["stale-live", false]);
	expect(exchanges).toEqual([]);
	expect(await tokens(EAGER, true)).toEqual(["stale-live", "fresh-idle"]);
	expect(await tokens(ON_USE, false)).toEqual(["stale-live", "fresh-idle"]);
	expect(exchanges).toEqual([`${EAGER}:idle`, `${ON_USE}:idle`]);
});
