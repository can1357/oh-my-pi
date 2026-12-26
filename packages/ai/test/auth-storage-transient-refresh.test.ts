/**
 * A transient OAuth refresh failure (network blip, timeout) must not read as
 * "no credential configured" on the request path: `MissingApiKeyError` is
 * non-retryable, so a single blip used to end an unattended session with
 * "No API key for provider" while the stored credential was still valid.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import * as AIError from "@oh-my-pi/pi-ai/error";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth";

const ENV_KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"] as const;

const expiredOAuth = () => ({
	type: "oauth" as const,
	access: "expired-access",
	refresh: "refresh-1",
	expires: Date.now() - 60_000,
});

const unexpiredOAuth = () => ({
	type: "oauth" as const,
	access: "live-access",
	refresh: "refresh-1",
	expires: Date.now() + 4 * 60_000,
});

describe("AuthStorage transient OAuth refresh failure", () => {
	const saved: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
	let storage: AuthStorage | undefined;

	beforeEach(() => {
		for (const key of ENV_KEYS) {
			saved[key] = process.env[key];
			delete process.env[key];
		}
	});

	afterEach(() => {
		vi.restoreAllMocks();
		storage?.close();
		storage = undefined;
		for (const key of ENV_KEYS) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
	});

	const open = async (): Promise<AuthStorage> => {
		storage = new AuthStorage(await SqliteAuthCredentialStore.open(":memory:"));
		return storage;
	};

	it("rejects request resolution with a retryable error and keeps the credential", async () => {
		const auth = await open();
		await auth.credentials.set("anthropic", [expiredOAuth()]);
		const refresh = vi
			.spyOn(oauthUtils, "refreshOAuthToken")
			.mockRejectedValueOnce(new Error("fetch failed: ECONNRESET"))
			.mockResolvedValue({ access: "fresh-access", refresh: "refresh-2", expires: Date.now() + 3_600_000 });

		const error = await auth.keys.getWithCredential("anthropic", "session").catch((err: unknown) => err);
		expect(error).toBeInstanceOf(AIError.OAuthRefreshUnavailableError);
		expect(AIError.retriable(AIError.classify(error))).toBe(true);
		expect(auth.credentials.has("anthropic")).toBe(true);

		expect((await auth.keys.getWithCredential("anthropic", "session"))?.apiKey).toBe("fresh-access");
		expect(refresh).toHaveBeenCalledTimes(2);
	});

	it("keeps serving an unexpired token while its renewal fails transiently", async () => {
		const auth = await open();
		// Inside Anthropic's 5-minute renewal window, outside the 60s default.
		await auth.credentials.set("anthropic", [unexpiredOAuth()]);
		const refresh = vi
			.spyOn(oauthUtils, "refreshOAuthToken")
			.mockRejectedValue(new Error("fetch failed: ECONNRESET"));

		expect((await auth.keys.getWithCredential("anthropic", "session"))?.apiKey).toBe("live-access");
		expect((await auth.keys.getWithCredential("anthropic", "session"))?.apiKey).toBe("live-access");
		// The failed renewal is held back instead of retried on every resolve.
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(auth.credentials.has("anthropic")).toBe(true);
	});

	it("does not keep an unexpired token whose renewal proves the grant dead", async () => {
		const auth = await open();
		await auth.credentials.set("anthropic", [unexpiredOAuth()]);
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(
			new Error('HTTP 400 invalid_grant {"error":"invalid_grant"}'),
		);

		expect(await auth.keys.getWithCredential("anthropic", "session")).toBeUndefined();
		expect(auth.credentials.has("anthropic")).toBe(false);
	});

	it("lets availability probes treat a transient refresh failure as unavailable", async () => {
		const auth = await open();
		await auth.credentials.set("anthropic", [expiredOAuth()]);
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(new Error("fetch failed: ECONNRESET"));

		expect(await auth.keys.get("anthropic", "session")).toBeUndefined();
		expect(auth.credentials.has("anthropic")).toBe(true);
	});

	it("surfaces the refresh failure for a session restricted to its account pool", async () => {
		const auth = await open();
		await auth.credentials.set("anthropic", [{ ...expiredOAuth(), accountId: "acc-a" }]);
		auth.sessions.restrict("anthropic", "child", ["account:acc-a"]);
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(new Error("fetch failed: ECONNRESET"));

		const error = await auth.keys.getWithCredential("anthropic", "child").catch((err: unknown) => err);
		expect(error).toBeInstanceOf(AIError.OAuthRefreshUnavailableError);
	});

	it("still falls back to a stored API key when OAuth refresh fails transiently", async () => {
		const auth = await open();
		await auth.credentials.set("anthropic", [expiredOAuth(), { type: "api_key", key: "sk-fallback" }]);
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(new Error("fetch failed: ECONNRESET"));

		expect((await auth.keys.getWithCredential("anthropic", "session"))?.apiKey).toBe("sk-fallback");
	});

	it("does not block a credential when the caller aborts the refresh", async () => {
		const auth = await open();
		await auth.credentials.set("anthropic", [expiredOAuth()]);
		const controller = new AbortController();
		// The provider may have already accepted the refresh grant when the caller
		// aborts. The exchange must then keep running and save the rotated token:
		// aborting the request itself would strand a spent refresh token, and the
		// next refresh can disable the login with `invalid_grant`.
		const refreshSignals: Array<AbortSignal | undefined> = [];
		const refreshStarted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<OAuthCredentials>();
		const refresh = vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation((_provider, _credential, signal) => {
			refreshSignals.push(signal);
			refreshStarted.resolve();
			return release.promise;
		});

		const pending = auth.keys.get("anthropic", "session", { signal: controller.signal });
		await refreshStarted.promise;
		controller.abort();
		await Promise.resolve();
		// The caller's abort must NOT propagate into the refresh call's signal.
		expect(refreshSignals[0]?.aborted).toBe(false);
		// The aborted resolve must surface as "no key" without writing the
		// transient-failure auth block for the credential.
		expect(await pending).toBeUndefined();
		expect(refresh).toHaveBeenCalledTimes(1);

		// The detached exchange still saves the rotated token it obtains.
		release.resolve({ access: "fresh-access", refresh: "refresh-2", expires: Date.now() + 3_600_000 });
		for (let i = 0; i < 100; i++) {
			if (auth.credentials.getOAuth("anthropic")?.refresh === "refresh-2") break;
			await Bun.sleep(10);
		}
		expect(auth.credentials.getOAuth("anthropic")?.refresh).toBe("refresh-2");
		expect(auth.credentials.has("anthropic")).toBe(true);

		// A follow-up resolve is not parked behind the 5-minute block.
		refresh.mockResolvedValue({
			access: "fresh-access",
			refresh: "refresh-2",
			expires: Date.now() + 3_600_000,
		});
		expect((await auth.keys.getWithCredential("anthropic", "session"))?.apiKey).toBe("fresh-access");
	});

	it("rejects with a retryable error when a lapsed-lease takeover replays a spent refresh token", async () => {
		// The peer spent the refresh token and lost its lease before saving the successor.
		const store = await SqliteAuthCredentialStore.open(":memory:");
		const auth = new AuthStorage(store);
		storage = auth;
		await auth.credentials.set("anthropic", [expiredOAuth()]);
		const [credentialId] = auth.credentials.list("anthropic").map(row => row.id);
		expect(store.tryAcquireCredentialRefreshLease(credentialId!, "stalled-peer", Date.now() - 1000)).toBe(true);
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(
			new Error('HTTP 400 invalid_grant {"error":"invalid_grant"}'),
		);

		const error = await auth.keys.getWithCredential("anthropic", "session-1").catch((err: unknown) => err);
		expect(error).toBeInstanceOf(AIError.OAuthRefreshUnavailableError);
		expect(AIError.retriable(AIError.classify(error))).toBe(true);
		expect(auth.credentials.has("anthropic")).toBe(true);
	});

	it("reports no key after a definitive refresh failure disables the only credential", async () => {
		const auth = await open();
		await auth.credentials.set("anthropic", [expiredOAuth()]);
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(
			new Error('HTTP 400 invalid_grant {"error":"invalid_grant"}'),
		);

		expect(await auth.keys.getWithCredential("anthropic", "session")).toBeUndefined();
		expect(auth.credentials.has("anthropic")).toBe(false);
	});
});
