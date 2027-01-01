import { afterEach, beforeEach, describe, expect, setSystemTime, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { type OAuthCredential, type UsageProvider, resolvedApiKeyBearer, withAuth } from "@oh-my-pi/pi-ai";
import * as oauth from "@oh-my-pi/pi-ai/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { createApiKeyResolver } from "../src/config/api-key-resolver";

const cred = (access: string): OAuthCredential => ({
	type: "oauth",
	access,
	refresh: `refresh-${access}`,
	expires: Date.now() + 3_600_000,
	accountId: `acct-${access}`,
});
const status = (message: string, code: number) => Object.assign(new Error(message), { status: code });
const usageLimit = () => status("You have hit your ChatGPT usage limit (pro plan). Try again later.", 429);

describe("AuthStorage account rotation", () => {
	let tempDir = "";
	let authStorage: AuthStorage;
	let usageExhausted = false;
	let nextLoginCredential: OAuthCredentials | undefined;

	const source = "auth-storage-rotation-issue-4982";
	const targetProvider = "issue-4982-target";
	const unrelatedProvider = "issue-4982-unrelated";

	const usageProvider: UsageProvider = {
		id: "openai-codex",
		async fetchUsage(params) {
			const accountId = params.credential.accountId ?? "unknown";
			return {
				provider: "openai-codex",
				fetchedAt: Date.now(),
				limits: [
					{
						id: `requests-${accountId}`,
						label: "Requests",
						scope: { provider: "openai-codex", accountId },
						amount: { unit: "requests", used: usageExhausted ? 100 : 10, limit: 100 },
						status: usageExhausted ? "exhausted" : "ok",
					},
				],
			};
		},
	};
	const createRotationStorage = (dbPath: string) =>
		AuthStorage.create(dbPath, {
			usageProviderResolver: provider => (provider === "openai-codex" ? usageProvider : undefined),
		});
	const setCodex = (...access: string[]) => authStorage.credentials.set("openai-codex", access.map(cred));
	const queuedResolver = (resolvedKeys: string[], sessionId?: string) =>
		createApiKeyResolver(
			{
				async getApiKeyWithCredentialForProvider() {
					const apiKey = resolvedKeys.shift();
					return apiKey === undefined ? undefined : { apiKey };
				},
				authStorage,
			},
			"openai-codex",
			sessionId ? { sessionId } : undefined,
		);
	const registryResolver = () =>
		new ModelRegistry(authStorage, undefined, {
			ignoreLocalModelConfig: true,
			settings: Settings.isolated(),
		}).resolver("openai-codex");

	beforeEach(async () => {
		usageExhausted = false;
		nextLoginCredential = undefined;
		for (const provider of [targetProvider, unrelatedProvider]) {
			oauth.registerOAuthProvider({
				id: provider,
				name: provider,
				sourceId: source,
				async login() {
					if (!nextLoginCredential) throw new Error(`missing queued OAuth credential for ${provider}`);
					return nextLoginCredential;
				},
			});
		}
		authStorage = await createRotationStorage(":memory:");
		// Keep refresh off the network; returning the credential unchanged keeps access-token routing deterministic.
		vi.spyOn(oauth, "refreshOAuthToken").mockImplementation(async (_provider, credential) => credential);
		vi.spyOn(oauth, "getOAuthApiKey").mockImplementation(async (_provider, credentials) => {
			const credential = credentials["openai-codex"] as OAuthCredentials | undefined;
			return credential ? { apiKey: credential.access, newCredentials: credential } : null;
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		setSystemTime();
		oauth.unregisterOAuthProviders(source);
		authStorage.close();
		if (tempDir) removeSyncWithRetries(tempDir);
		tempDir = "";
	});

	test("returns a fallback key when every OAuth account is usage-limited", async () => {
		await setCodex("access-1", "access-2");
		const sessionId = "issue-55-session";
		expect(await authStorage.keys.get("openai-codex", sessionId)).toMatch(/^access-/);
		usageExhausted = true;
		expect((await authStorage.limits.markReached("openai-codex", sessionId)).switched).toBe(true);
		expect(await authStorage.keys.get("openai-codex", sessionId)).toMatch(/^access-/);
	});

	test("usage-limit rotation matches the failed bearer without session stickiness", async () => {
		await setCodex("access-1", "access-2");
		const result = await authStorage.limits.markReached("openai-codex", "no-sticky", { apiKey: "access-1" });
		expect(result.switched).toBe(true);
		expect(await authStorage.keys.get("openai-codex", "no-sticky")).toBe("access-2");
	});

	test("usage-limit rotation trusts the failed bearer over stale session stickiness", async () => {
		await setCodex("plus", "k12");
		const sessionId = "stale-sticky-session";
		const stickyKey = await authStorage.keys.get("openai-codex", sessionId);
		const failedKey = stickyKey === "plus" ? "k12" : "plus";
		expect((await authStorage.limits.markReached("openai-codex", sessionId, { apiKey: failedKey })).switched).toBe(
			true,
		);
		expect(await authStorage.keys.get("openai-codex", sessionId)).toBe(stickyKey);
	});

	test("ModelRegistry distinguishes forced renewal from provider 401 recovery", async () => {
		let mints = 0;
		oauth.registerOAuthProvider({
			id: targetProvider,
			name: targetProvider,
			sourceId: source,
			async login() {
				throw new Error("login is not used");
			},
			async refreshToken(credential) {
				mints += 1;
				return { ...credential, access: `mint-${mints}`, expires: Date.now() + 3_600_000 };
			},
			getApiKey: credential => credential.access,
		});
		await authStorage.credentials.set(targetProvider, [cred("initial")]);
		const registry = new ModelRegistry(authStorage, undefined, {
			ignoreLocalModelConfig: true,
			settings: Settings.isolated(),
		});
		const resolver = registry.resolver(targetProvider, { sessionId: "intent" });
		expect(await registry.getApiKeyForProvider(targetProvider, "intent", { forceRefresh: true })).toBe("mint-1");
		expect(await registry.getApiKeyForProvider(targetProvider, "intent", { forceRefresh: true })).toBe("mint-2");
		const recover = async (error: Error) => resolvedApiKeyBearer(await resolver({ lastChance: false, error }));
		expect(await recover(status("unauthorized", 401))).toBe("mint-2");
		expect(await recover(status("server error", 500))).toBe("mint-3");
		expect(mints).toBe(3);
	});

	test("API key resolver re-resolves after a concurrent OAuth refresh makes a 401 bearer stale", async () => {
		const rotationTargets: Array<string | undefined> = [];
		vi.spyOn(authStorage.limits, "rotate").mockImplementation(async (_provider, _sessionId, options) => {
			rotationTargets.push(options?.apiKey);
			return { switched: false };
		});
		const resolver = queuedResolver(["stale-access", "refreshed-access"], "concurrent-oauth-refresh");
		const initial = await resolver({ lastChance: false, error: undefined });
		const refreshed = await resolver({
			lastChance: true,
			error: status("401 authentication_error", 401),
			previousKey: resolvedApiKeyBearer(initial),
		});
		expect(resolvedApiKeyBearer(initial)).toBe("stale-access");
		expect(resolvedApiKeyBearer(refreshed)).toBe("refreshed-access");
		expect(rotationTargets).toEqual(["stale-access"]);
	});

	test("API key resolver stops when a usage-limit rotation has no unblocked sibling", async () => {
		const resolvedKeys = ["quota-blocked-B", "quota-blocked-A"];
		vi.spyOn(authStorage.limits, "rotate").mockResolvedValue({ switched: false });
		const attemptedKeys: string[] = [];
		await expect(
			withAuth(queuedResolver(resolvedKeys), async key => {
				attemptedKeys.push(key);
				throw usageLimit();
			}),
		).rejects.toThrow("usage limit");
		expect(attemptedKeys).toEqual(["quota-blocked-B"]);
		expect(resolvedKeys).toEqual(["quota-blocked-A"]);
	});

	test("API key resolver waits out a sibling's sub-second block instead of surfacing a drained account's quota error", async () => {
		// Only the wait for a sibling moves the clock, so no block can expire before the request needs it.
		const startedAt = Date.now();
		setSystemTime(startedAt);
		vi.spyOn(scheduler, "wait").mockImplementation(async delayMs => {
			setSystemTime(Date.now() + delayMs);
		});
		await setCodex("healthy", "drained");
		// Park the drained account briefly so the request starts on the healthy one.
		await authStorage.limits.markReached("openai-codex", undefined, { apiKey: "drained", retryAfterMs: 50 });
		const googleRpc429 = (message: string, retryDelay: string) =>
			status(
				`Google API error (429): ${JSON.stringify({
					error: {
						code: 429,
						message,
						status: "RESOURCE_EXHAUSTED",
						details: [
							{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXHAUSTED" },
							{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay },
						],
					},
				})}`,
				429,
			);
		const attemptedKeys: string[] = [];
		const attemptedAt: number[] = [];
		const result = await withAuth(registryResolver(), async key => {
			attemptedKeys.push(key);
			attemptedAt.push(Date.now() - startedAt);
			if (key === "drained") throw googleRpc429("Quota exceeded for this account.", "411184.67s");
			if (attemptedKeys.length === 1) throw googleRpc429("Quota exceeded for this model.", "0.3s");
			return "ok";
		});
		// healthy → quota 429 (blocked 0.3 s); drained frees first and fails for days; the request then waits for, and resends, the healthy bearer.
		expect(result).toBe("ok");
		expect(attemptedKeys).toEqual(["healthy", "drained", "healthy"]);
		// Neither account is asked again before its own block has ended.
		expect(attemptedAt[0]).toBe(0);
		expect(attemptedAt[1]).toBeGreaterThanOrEqual(50);
		expect(attemptedAt[2]).toBeGreaterThanOrEqual(300);
	});

	test("API key resolver does not wait on a sibling blocked longer than a few seconds", async () => {
		await setCodex("first", "second");
		await authStorage.limits.markReached("openai-codex", undefined, { apiKey: "second", retryAfterMs: 60_000 });
		const attemptedKeys: string[] = [];
		const startedAt = Date.now();
		await expect(
			withAuth(registryResolver(), async key => {
				attemptedKeys.push(key);
				throw usageLimit();
			}),
		).rejects.toThrow("usage limit");
		expect(attemptedKeys).toEqual(["first"]);
		expect(Date.now() - startedAt).toBeLessThan(1_000);
	});

	test("provider login invalidates only that provider's persisted session stickiness", async () => {
		tempDir = path.join(os.tmpdir(), `pi-test-auth-rotation-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		const dbPath = path.join(tempDir, "testauth.db");
		authStorage.close();
		authStorage = await createRotationStorage(dbPath);
		const initial = [cred("target-a"), cred("target-b")];
		const added = cred("target-c");

		// Find a session whose fresh selection differs once the new account exists.
		const control = await AuthStorage.create(":memory:", { usageProviderResolver: () => undefined });
		await control.credentials.set(targetProvider, [...initial, added]);
		await authStorage.credentials.set(targetProvider, initial);
		let found: { sessionId: string; stickyKey: string; freshKey: string } | undefined;
		for (let attempt = 0; attempt < 128 && !found; attempt += 1) {
			const sessionId = `issue-4982-session-${attempt}`;
			const stickyKey = await authStorage.keys.get(targetProvider, sessionId);
			const freshKey = await control.keys.get(targetProvider, sessionId);
			if (stickyKey && freshKey && stickyKey !== freshKey) found = { sessionId, stickyKey, freshKey };
		}
		control.close();
		if (!found) throw new Error("expected a session whose fresh credential selection changes after login");

		await authStorage.credentials.set(unrelatedProvider, [cred("unrelated-a"), cred("unrelated-b")]);
		const unrelatedStickyKey = await authStorage.keys.get(unrelatedProvider, "unrelated-session");
		expect(unrelatedStickyKey).toMatch(/^unrelated-/);

		const { type: _type, ...loginCredential } = added;
		nextLoginCredential = loginCredential;
		await authStorage.oauth.login(targetProvider, { onAuth: () => {}, onPrompt: async () => "" });

		authStorage.close();
		authStorage = await createRotationStorage(dbPath);
		await authStorage.credentials.reload();
		const reloadedTargetKey = await authStorage.keys.get(targetProvider, found.sessionId);
		expect(reloadedTargetKey).toBe(found.freshKey);
		expect(reloadedTargetKey).not.toBe(found.stickyKey);
		expect(await authStorage.keys.get(unrelatedProvider, "unrelated-session")).toBe(unrelatedStickyKey);
	});
});
