import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { AuthBrokerRefresher } from "@oh-my-pi/pi-ai/auth-broker";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import { logger, TempDir } from "@oh-my-pi/pi-utils";

const NOW = 1_700_000_000_000;
const SKEW = 5 * 60_000;
const ENV_KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"] as const;
const FRESH = { access: "fresh", refresh: "fresh-refresh", expires: NOW + 2 * 60 * 60_000, accountId: "a" };

describe("AuthBrokerRefresher", () => {
	let temp: TempDir;
	let store: SqliteAuthCredentialStore;
	let storage: AuthStorage | undefined;
	let savedEnv: (string | undefined)[] = [];

	beforeEach(async () => {
		savedEnv = ENV_KEYS.map(key => Bun.env[key]);
		for (const key of ENV_KEYS) delete Bun.env[key];
		temp = await TempDir.create("auth-broker-refresher-");
		store = await SqliteAuthCredentialStore.open(temp.join("agent.db"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		storage?.close();
		storage = undefined;
		store.close();
		await temp.remove();
		for (const [index, key] of ENV_KEYS.entries()) {
			if (savedEnv[index] === undefined) delete Bun.env[key];
			else Bun.env[key] = savedEnv[index];
		}
	});

	/** Stores one anthropic OAuth row expiring at NOW + expiresIn and returns a sweep runner. */
	async function setup(expiresIn: number) {
		await store.saveOAuth("anthropic", { ...FRESH, access: "old", refresh: "old-refresh", expires: NOW + expiresIn });
		storage = new AuthStorage(store);
		const disabled: string[] = [];
		storage.credentials.onDisabled(event => {
			disabled.push(event.disabledCause);
		});
		await storage.credentials.reload();
		const refresher = new AuthBrokerRefresher({
			storage,
			refreshSkewMs: SKEW,
			refreshIntervalMs: 60_000,
			now: () => NOW,
		});
		return { storage, disabled, tick: () => refresher.tick() };
	}

	test.each([
		{ window: "inside", expiresIn: 60_000, refreshes: 1 },
		{ window: "safely outside", expiresIn: 60 * 60_000, refreshes: 0 },
	])("refreshes credentials $window the skew window $refreshes time(s)", async ({ expiresIn, refreshes }) => {
		const refreshSpy = vi.spyOn(oauthUtils, "refreshOAuthToken").mockResolvedValue(FRESH);
		const { tick } = await setup(expiresIn);
		await tick();
		expect(refreshSpy).toHaveBeenCalledTimes(refreshes);
		if (refreshes) expect(store.getOAuth("anthropic")).toMatchObject({ access: "fresh", refresh: "fresh-refresh" });
	});

	test("skips device-bound OAuth credentials while refreshing shareable credentials", async () => {
		for (const provider of ["openai-chatgpt", "google-ai-ultra"]) {
			await store.saveOAuth(provider, { ...FRESH, expires: NOW + 60_000 });
		}
		const refreshSpy = vi.spyOn(oauthUtils, "refreshOAuthToken").mockResolvedValue(FRESH);
		const { tick } = await setup(60_000);
		await tick();
		expect(refreshSpy).toHaveBeenCalledTimes(1);
		expect(store.getOAuth("anthropic")).toMatchObject({ access: "fresh", refresh: "fresh-refresh" });
		for (const provider of ["openai-chatgpt", "google-ai-ultra"]) {
			expect(store.getOAuth(provider)).toMatchObject({ ...FRESH, expires: NOW + 60_000 });
		}
	});

	test.each([
		{ error: "invalid_grant", disables: true },
		{ error: "fetch failed: ECONNREFUSED", disables: false },
	])("refresh failure $error disables the credential: $disables", async ({ error, disables }) => {
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(new Error(error));
		const { storage, disabled, tick } = await setup(60_000);
		await tick();
		expect(disabled).toEqual(disables ? [expect.stringMatching(/invalid_grant/)] : []);
		expect(storage.credentials.snapshot().credentials).toHaveLength(disables ? 0 : 1);
	});

	test.each([
		{
			scenario: "the token lapses before the next sweep",
			expiresIn: 30_000,
			peerExpiresIn: undefined,
			level: "warn",
		},
		{
			scenario: "the token outlives the next sweep",
			expiresIn: 2 * 60_000,
			peerExpiresIn: undefined,
			level: "debug",
		},
		{
			scenario: "a peer stored a fresh token during the refresh",
			expiresIn: 30_000,
			peerExpiresIn: 60 * 60_000,
			level: "debug",
		},
	])("logs a transient failure at $level when $scenario", async ({ expiresIn, peerExpiresIn, level }) => {
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async () => {
			if (peerExpiresIn !== undefined) {
				await store.saveOAuth("anthropic", { ...FRESH, access: "peer", expires: NOW + peerExpiresIn });
			}
			throw new Error("fetch failed: ECONNREFUSED");
		});
		const { tick } = await setup(expiresIn);
		const failures: string[] = [];
		const dispose = logger.registerLogSink(event => {
			if (event.message.startsWith("auth-broker refresh failed")) failures.push(event.level);
		});
		try {
			await tick();
		} finally {
			dispose();
		}
		expect(failures).toEqual([level]);
	});

	test("does not disable a credential a peer rotated during the refresh (CAS)", async () => {
		const { disabled, tick } = await setup(60_000);
		const id = store.listAuthCredentials("anthropic")[0]!.id;
		// Our refresh dies with invalid_grant, but a peer rotated the row first: the CAS
		// disable must see the row no longer holds the attempted token and keep it.
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async () => {
			store.updateAuthCredential(id, { type: "oauth", ...FRESH, refresh: "peer-refresh" });
			throw new Error('HTTP 400 invalid_grant {"error":"invalid_grant"}');
		});
		await tick();
		expect(disabled).toEqual([]);
		expect(store.listAuthCredentials("anthropic").map(row => row.credential)).toEqual([
			expect.objectContaining({ type: "oauth", refresh: "peer-refresh" }),
		]);
	});

	test("a sweep whose credential reload fails resolves and the next sweep retries", async () => {
		const refreshSpy = vi.spyOn(oauthUtils, "refreshOAuthToken").mockResolvedValue(FRESH);
		const { tick } = await setup(60_000);
		// The sweep runs unawaited from a timer; a rejection here is process-fatal.
		vi.spyOn(store, "listAuthCredentials").mockImplementationOnce(() => {
			throw new Error("database disk image is malformed");
		});
		await expect(tick()).resolves.toBeUndefined();
		expect(refreshSpy).not.toHaveBeenCalled();
		await tick();
		expect(refreshSpy).toHaveBeenCalledTimes(1);
		expect(store.getOAuth("anthropic")?.access).toBe("fresh");
	});
});
