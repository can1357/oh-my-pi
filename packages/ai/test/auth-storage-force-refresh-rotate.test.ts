import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { resolvedApiKeyBearer, withAuth } from "@oh-my-pi/pi-ai";
import { AuthStorage, type OAuthCredential, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import { registerOAuthProvider, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import type { CredentialRankingStrategy, UsageProvider } from "@oh-my-pi/pi-ai/usage";
import { removeWithRetries } from "../../utils/src/temp";
import { OAuthRefresher } from "../src/auth/refresh";

const PROVIDER = "unit-rotate-oauth";
const SOURCE = "auth-storage-force-refresh-rotate-test";
const DAYBREAK_MODEL = "gpt-daybreak-blue-latest";
const ORG_DENIAL_BODY =
	'403 {"type":"error","error":{"type":"permission_error","message":"OAuth authentication is currently not allowed for this organization.","details":{"error_code":"oauth_not_allowed_for_organization"}}}';
const CYBER_POLICY_MESSAGE =
	"Codex error event: This content was flagged for possible cybersecurity risk. Join Trusted Access for Cyber. (code=cyber_policy)";
const XAI_CREDITS_MESSAGE =
	"403 You have run out of credits or need a Grok subscription. Add credits at https://grok.com/?_s=usage or upgrade at https://grok.com/supergrok. (type=personal-team-blocked:spending-limit)";
const CURSOR_PLAN_DENIAL_MESSAGE =
	'Connect error resource_exhausted: Error [details: {"error":"ERROR_RATE_LIMITED_CHANGEABLE","details":{"title":"Named models unavailable","detail":"Free plans can only use Auto."}}]';
const CODEX_MODEL_DENIAL = new ProviderHttpError(
	"The 'gpt-daybreak-blue-latest' model is not supported when using Codex with a ChatGPT account. (code=invalid_request_error)",
	400,
	{ code: "invalid_request_error" },
);

type OAuthRow = { id: number; credential: OAuthCredential };

function farExpiry(): number {
	return Date.now() + 60 * 60_000;
}

function statusError(message: string, status: number): Error & { status: number } {
	return Object.assign(new Error(message), { status });
}

function authError(): Error & { status: number } {
	return statusError("401 authentication_error", 401);
}

function usageLimitError(): Error & { status: number } {
	return statusError("You have hit your ChatGPT usage limit (pro plan). Try again in ~158 min.", 429);
}

function oauth(access: string, extra: Partial<OAuthCredentials> = {}): OAuthCredential {
	return { type: "oauth", access, refresh: `ref-${access}`, expires: farExpiry(), ...extra };
}

function anthropicModel404(modelId: string): ProviderHttpError {
	const body = { type: "error", error: { type: "not_found_error", message: `model: ${modelId}` } };
	return new ProviderHttpError(`404 ${JSON.stringify(body)}`, 404, { code: "not_found_error" });
}

describe("AuthStorage forceRefresh + rotateSessionCredential", () => {
	let tempDir: string;
	let store: SqliteAuthCredentialStore;
	let auth: AuthStorage;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-rotate-"));
		store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		auth = new AuthStorage(store, { usageProviderResolver: () => undefined });
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		unregisterOAuthProviders(SOURCE);
		store.close();
		await removeWithRetries(tempDir);
	});

	function registerProvider(nextAccess = () => "minted-access"): void {
		registerOAuthProvider({
			id: PROVIDER,
			name: "Rotate Unit",
			sourceId: SOURCE,
			async login() {
				return { access: "login", refresh: "login", expires: farExpiry() };
			},
			async refreshToken(credentials) {
				return { ...credentials, access: nextAccess(), refresh: "minted-refresh", expires: farExpiry() };
			},
			getApiKey(credentials) {
				return credentials.access;
			},
		});
	}

	function seed(accesses: string[], provider = PROVIDER, extra?: (access: string) => Partial<OAuthCredentials>) {
		const credentials = accesses.map(access => oauth(access, extra?.(access)));
		return auth.credentials.set(provider, credentials);
	}

	function seedApiKeys(keys: string[]) {
		const credentials = keys.map(key => ({ type: "api_key" as const, key }));
		return auth.credentials.set(PROVIDER, credentials);
	}

	function oauthRow(access: string, provider = PROVIDER): OAuthRow {
		const row = store
			.listAuthCredentials(provider)
			.find(entry => entry.credential.type === "oauth" && entry.credential.access === access);
		if (row?.credential.type !== "oauth") throw new Error(`missing OAuth row ${access}`);
		return { id: row.id, credential: row.credential };
	}

	/** Seeds two OAuth accounts and resolves `sessionId` onto one of them. */
	async function pinnedPair(sessionId: string): Promise<{ previousKey: string; target: OAuthRow; sibling: OAuthRow }> {
		await seed(["acc-A", "acc-B"]);
		const previousKey = await auth.keys.get(PROVIDER, sessionId);
		if (!previousKey) throw new Error("expected initial OAuth bearer");
		return {
			previousKey,
			target: oauthRow(previousKey),
			sibling: oauthRow(previousKey === "acc-A" ? "acc-B" : "acc-A"),
		};
	}

	/** Simulates a peer process refreshing `row`'s bearer behind this storage's back. */
	async function peerRefresh(row: OAuthRow): Promise<string> {
		const access = `${row.credential.access}-refreshed`;
		store.updateAuthCredential(row.id, { ...row.credential, access });
		await auth.credentials.reload();
		return access;
	}

	async function sessionlessSelections(): Promise<Set<string | undefined>> {
		const selections = new Set<string | undefined>();
		for (let index = 0; index < 6; index += 1) selections.add(await auth.keys.get(PROVIDER));
		return selections;
	}

	test("forceRefresh re-mints a not-yet-expired token under a stable credentialId; plain resolves use the cache", async () => {
		let refreshCalls = 0;
		registerProvider(() => {
			refreshCalls += 1;
			return "minted-access";
		});
		await seed(["cached-access"]);

		expect(await auth.keys.get(PROVIDER, "s-control")).toBe("cached-access");
		const cached = await auth.oauth.access(PROVIDER, "oauth-identity");
		expect(cached?.accessToken).toBe("cached-access");
		expect(refreshCalls).toBe(0);
		const credentialId = cached?.credentialId;
		expect(typeof credentialId).toBe("number");

		expect(await auth.keys.get(PROVIDER, "s-force", { forceRefresh: true })).toBe("minted-access");
		expect(refreshCalls).toBe(1);
		// The re-minted credential is persisted, so the next plain resolve sees it.
		expect(await auth.keys.get(PROVIDER, "s-after")).toBe("minted-access");
		const forced = await auth.oauth.access(PROVIDER, "oauth-identity", { forceRefresh: true });
		expect(forced).toMatchObject({ accessToken: "minted-access", credentialId });
		expect(await auth.oauth.access(PROVIDER, "oauth-identity")).toMatchObject({ credentialId });
	});

	test("cached refresh rebinds a pinned account by id after preceding row removal", async () => {
		registerProvider();
		await seed(["cached-A", "cached-B", "cached-C"], PROVIDER, access => ({ accountId: access }));
		const [preceding, target] = store.listAuthCredentials(PROVIDER);
		if (!preceding || target?.credential.type !== "oauth") throw new Error("expected accounts A and B");
		auth.sessions.pin(PROVIDER, "selector-cached-refresh", target.id);
		const cachedCredential = target.credential;
		vi.spyOn(OAuthRefresher.prototype, "refresh").mockImplementationOnce(async () => {
			await store.deleteAuthCredential(preceding.id, "concurrent removal");
			await auth.credentials.reload();
			return cachedCredential;
		});
		// B moves from index 1 to 0 while the cached refresh is awaited; reusing index 1 would send C's bearer.
		expect(await auth.keys.get(PROVIDER, "selector-cached-refresh", { forceRefresh: true })).toBe("cached-B");
	});

	test("forced refresh does not suppress a token entering its normal refresh-skew window", async () => {
		let issued = 0;
		registerProvider(() => `minted-access-${++issued}`);
		await seed(["cached-access"]);
		const { id } = oauthRow("cached-access");

		await auth.oauth.refresh(id);
		store.updateAuthCredential(id, { ...oauthRow("minted-access-1").credential, expires: Date.now() + 30_000 });
		await auth.reload();

		expect((await auth.oauth.refresh(id)).credential).toMatchObject({ type: "oauth", access: "minted-access-2" });
		expect(issued).toBe(2);
	});

	test("a routine refresh does not disable sibling failover on a later 401", async () => {
		registerProvider();
		await seed(["routine-A", "routine-B"]);
		const target = oauthRow("routine-A");
		const sessionId = "routine-refresh-then-401";
		auth.sessions.pin(PROVIDER, sessionId, target.id);

		const refreshed = await auth.oauth.refresh(target.id);
		expect(refreshed.credential).toMatchObject({ type: "oauth", access: "minted-access" });
		const rotated = await auth.limits.rotate(PROVIDER, sessionId, {
			credentialId: target.id,
			apiKey: "minted-access",
			error: authError(),
		});
		expect(rotated).toEqual({ switched: true });
		expect(await auth.keys.get(PROVIDER, sessionId)).toBe("routine-B");
	});

	test("resolver binds stored API keys to their credential rows", async () => {
		await seedApiKeys(["stored-key"]);
		const [row] = store.listAuthCredentials(PROVIDER);
		const resolved = await auth.keys.resolver(PROVIDER)({ lastChance: false, error: undefined });
		expect(resolved).toEqual({ apiKey: "stored-key", credentialId: row?.id });
	});

	test("resolver rotates the credential matching previousKey instead of a stale sticky", async () => {
		await seedApiKeys(["sticky-key", "failed-key", "survivor-key"]);
		const sessionId = "resolver-previous-key";
		const sticky = await auth.keys.get(PROVIDER, sessionId);
		const failed = sticky === "failed-key" ? "sticky-key" : "failed-key";

		const resolver = auth.keys.resolver(PROVIDER, { sessionId });
		const retry = await resolver({ lastChance: true, error: authError(), previousKey: failed });

		expect(resolvedApiKeyBearer(retry)).toBe(sticky);
		const later = await sessionlessSelections();
		expect(later.has(failed)).toBe(false);
		expect(later.has(sticky)).toBe(true);
	});

	// A peer refreshed the failed account's bearer: a quota failure still rotates away from that
	// account, while a stale 401 re-resolves the account's fresh bearer.
	test.each([
		{ name: "usage limit", error: usageLimitError, rotatesAway: true },
		{ name: "401", error: authError, rotatesAway: false },
	])("resolver handles a stale OAuth bearer after a $name", async ({ error, rotatesAway }) => {
		registerProvider();
		const sessionId = "resolver-stale-bearer";
		const { previousKey, target, sibling } = await pinnedPair(sessionId);
		const refreshedKey = await peerRefresh(target);

		const retry = await auth.keys.resolver(PROVIDER, { sessionId })({
			lastChance: true,
			error: error(),
			previousKey,
		});

		const expected = rotatesAway ? sibling : { id: target.id, credential: { access: refreshedKey } };
		expect(retry).toMatchObject({ apiKey: expected.credential.access, credentialId: expected.id });
		expect(await auth.keys.get(PROVIDER, sessionId)).toBe(expected.credential.access);
		expect(oauthRow(refreshedKey).id).toBe(target.id);
	});

	test("resolver stops when a usage-limit rotation has no unblocked sibling", async () => {
		const getApiKey = vi
			.spyOn(auth.keys, "getWithCredential")
			.mockResolvedValueOnce({ apiKey: "quota-blocked-B", credentialId: 1 })
			.mockResolvedValueOnce({ apiKey: "quota-blocked-A", credentialId: 2 });
		const rotate = vi.spyOn(auth.limits, "rotate").mockResolvedValue({ switched: false });
		const attemptedKeys: string[] = [];

		await expect(
			withAuth(auth.keys.resolver(PROVIDER, { sessionId: "all-quota-blocked" }), async key => {
				attemptedKeys.push(key);
				throw usageLimitError();
			}),
		).rejects.toThrow("usage limit");

		expect(attemptedKeys).toEqual(["quota-blocked-B"]);
		expect(getApiKey).toHaveBeenCalledTimes(1);
		expect(rotate).toHaveBeenCalledTimes(1);
	});

	test("usage marking keeps a stale OAuth bearer bound to its original row", async () => {
		registerProvider();
		const sessionId = "usage-concurrent-refresh";
		const { previousKey, target, sibling } = await pinnedPair(sessionId);
		await peerRefresh(target);

		expect((await auth.limits.markReached(PROVIDER, sessionId, { credentialId: target.id })).switched).toBe(true);
		expect(await auth.keys.get(PROVIDER, sessionId)).toBe(sibling.credential.access);
		expect((await auth.limits.markReached(PROVIDER, sessionId, { apiKey: previousKey })).switched).toBe(true);
		expect(await auth.keys.get(PROVIDER, sessionId)).toBe(sibling.credential.access);
	});

	test("OAuth bearer identity history evicts old entries but retains recent delayed requests", async () => {
		let refreshCount = 0;
		registerProvider(() => `bounded-${++refreshCount}`);
		const sessionId = "bounded-bearer-history";
		const { previousKey, sibling } = await pinnedPair(sessionId);

		const resolvedKeys = [previousKey];
		const start = Date.now();
		const clock = vi.spyOn(Date, "now");
		for (let index = 0; index < 9; index += 1) {
			clock.mockReturnValue(start + index * 300_000);
			resolvedKeys.push((await auth.keys.get(PROVIDER, sessionId, { forceRefresh: true })) ?? "");
		}
		expect(new Set(resolvedKeys).size).toBe(10);

		expect((await auth.limits.markReached(PROVIDER, sessionId, { apiKey: resolvedKeys[0] })).switched).toBe(false);
		expect((await auth.limits.markReached(PROVIDER, sessionId, { apiKey: resolvedKeys.at(-6) })).switched).toBe(true);
		expect(await auth.keys.get(PROVIDER, sessionId)).toBe(sibling.credential.access);
	});

	test("usage marking does not block a sibling when its target disappears during usage lookup", async () => {
		let targetId: number | undefined;
		const usageProvider: UsageProvider = {
			id: PROVIDER,
			async fetchUsage() {
				if (targetId !== undefined) {
					await store.deleteAuthCredential(targetId, "concurrent test removal");
					await auth.credentials.reload();
					targetId = undefined;
				}
				return { provider: PROVIDER, fetchedAt: Date.now(), limits: [] };
			},
		};
		const rankingStrategy: CredentialRankingStrategy = {
			findWindowLimits: () => ({}),
			windowDefaults: { primaryMs: 60_000, secondaryMs: 60_000 },
		};
		auth.close();
		store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		auth = new AuthStorage(store, {
			usageProviderResolver: provider => (provider === PROVIDER ? usageProvider : undefined),
			rankingStrategyResolver: provider => (provider === PROVIDER ? rankingStrategy : undefined),
		});
		registerProvider();
		await seed(["removed-A", "survivor-B", "survivor-C"]);
		const [target, ...siblings] = store.listAuthCredentials(PROVIDER);
		targetId = target?.id;

		expect((await auth.limits.markReached(PROVIDER, undefined, { credentialId: targetId })).switched).toBe(true);
		for (const sibling of siblings) {
			expect(store.getCredentialBlock(sibling.id, `${PROVIDER}:oauth`, "")).toBeUndefined();
		}
	});

	test("rotation targets resolve by bearer or credentialId, never by a stale sticky", async () => {
		await seedApiKeys(["acc-A", "acc-B", "acc-C"]);
		const sessionId = "explicit-target";
		const sticky = await auth.keys.get(PROVIDER, sessionId);
		const missingCredentialId = Math.max(...store.listAuthCredentials(PROVIDER).map(row => row.id)) + 1000;

		// Missing targets do not fall back to the sticky credential.
		for (const target of [{ apiKey: "missing-or-changed-failed-bearer" }, { credentialId: missingCredentialId }]) {
			const rotated = await auth.limits.rotate(PROVIDER, sessionId, { error: authError(), ...target });
			expect(rotated.switched).toBe(false);
			expect(await auth.keys.get(PROVIDER, sessionId)).toBe(sticky);
			expect((await auth.limits.markReached(PROVIDER, sessionId, target)).switched).toBe(false);
			expect(await auth.keys.get(PROVIDER, sessionId)).toBe(sticky);
		}

		// credentialId blocks the failed row even after its bearer changed, and leaves the sticky alone.
		const target = store
			.listAuthCredentials(PROVIDER)
			.find(row => row.credential.type === "api_key" && row.credential.key !== sticky);
		if (target?.credential.type !== "api_key") throw new Error("expected non-sticky target row");
		const oldKey = target.credential.key;
		const changedKey = `${oldKey}-rotated`;
		store.updateAuthCredential(target.id, { type: "api_key", key: changedKey });
		await auth.credentials.reload();
		const rotated = await auth.limits.rotate(PROVIDER, sessionId, {
			error: authError(),
			apiKey: oldKey,
			credentialId: target.id,
		});
		expect(rotated.switched).toBe(true);
		expect(await auth.keys.get(PROVIDER, sessionId)).toBe(sticky);
		const later = await sessionlessSelections();
		expect(later.has(changedKey)).toBe(false);
		expect(later.has(sticky)).toBe(true);
	});

	// "block": a credential-level failure soft-blocks the account and switches without the usage path.
	// "usage": usage / account-rate-limit errors route to markReached, which owns the block duration;
	// the resolver never parses retry-after itself.
	// "ignore": transient 429s (too many requests, retry hints, overload) and invalid requests belong
	// to the provider's own retry layer and must not burn a sibling via the usage-limit block window.
	test.each<[string, "block" | "usage" | "ignore", Error]>([
		["401", "block", authError()],
		["cyber policy", "block", new Error(CYBER_POLICY_MESSAGE)],
		["usage limit", "usage", usageLimitError()],
		["structured quota code", "usage", new ProviderHttpError("Generic failure", 401, { code: "insufficient_quota" })],
		["xAI credits 403", "usage", statusError(XAI_CREDITS_MESSAGE, 403)],
		["bare 429", "usage", statusError("429", 429)],
		["insufficient_quota payload", "usage", new Error("insufficient_quota")],
		["usage_limit_exceeded payload", "usage", new Error("usage_limit_exceeded")],
		["usage_limit_reached payload", "usage", new Error("usage_limit_reached")],
		["invalid request", "ignore", statusError("400 invalid_request_error: model unsupported", 400)],
		["too many requests 429", "ignore", statusError("Google API error (429): Too many requests", 429)],
		["retry-hint 429", "ignore", statusError("Please retry in 5s", 429)],
		["overload 429", "ignore", statusError("Service overloaded 529", 429)],
	])("rotateSessionCredential(%s) takes the %s path", async (_name, outcome, error) => {
		registerProvider();
		await seed(["acc-A", "acc-B"]);
		const first = await auth.keys.get(PROVIDER, "sess");
		const markReached = vi.spyOn(auth.limits, "markReached");

		const rotated = await auth.limits.rotate(PROVIDER, "sess", { error });

		const expectedCalls = outcome === "usage" ? [[PROVIDER, "sess"]] : [];
		expect(markReached.mock.calls.map(call => call.slice(0, 2))).toEqual(expectedCalls);
		if (outcome !== "ignore") {
			expect(rotated.switched).toBe(true);
			expect(await auth.keys.get(PROVIDER, "sess")).not.toBe(first);
		}
	});

	test.each(
		[false, true].flatMap(usageLimit => [undefined, false].map(waitForSibling => ({ usageLimit, waitForSibling }))),
	)(
		"records blocks with usageLimit=$usageLimit and waitForSibling=$waitForSibling",
		async ({ usageLimit, waitForSibling }) => {
			registerProvider();
			const now = Date.now();
			vi.spyOn(Date, "now").mockReturnValue(now);
			const waitSpy = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
			await seed(["blocked-A", "denied-B"]);
			const [blocked, denied] = auth.credentials.list(PROVIDER).map(row => row.id);
			auth.blocks.upsert({
				credentialId: blocked!,
				providerKey: `${PROVIDER}:oauth`,
				blockScope: "account-policy",
				blockedUntilMs: now + 2_000,
			});
			const sessionId = "optional-sibling-wait";
			expect(await auth.keys.get(PROVIDER, sessionId)).toBe("denied-B");

			const rotation = await auth.limits.rotate(PROVIDER, sessionId, {
				error: usageLimit ? usageLimitError() : "flagged for possible cybersecurity risk. (code=cyber_policy)",
				waitForSibling,
			});

			if (waitForSibling === false) {
				expect(waitSpy).not.toHaveBeenCalled();
				expect(rotation).toEqual({ switched: false });
			} else {
				expect(waitSpy).toHaveBeenCalledTimes(1);
				expect(rotation).toEqual({ switched: true, afterSiblingWait: true });
			}
			expect(auth.blocks.list([denied!])).toContainEqual(
				expect.objectContaining({
					credentialId: denied,
					blockScope: usageLimit ? "" : "account-policy",
					blockedUntilMs: expect.any(Number),
				}),
			);
		},
	);

	test.each<[string, string, string, Error]>([
		["openai-codex", DAYBREAK_MODEL, "gpt-5.3-codex", CODEX_MODEL_DENIAL],
		["cursor", "cursor-grok-4.6", "composer-2.5", new Error(CURSOR_PLAN_DENIAL_MESSAGE)],
		["anthropic", "claude-mythos-5-2", "claude-opus-5-5", anthropicModel404("claude-mythos-5-2")],
		["anthropic", "CLAUDE-MYTHOS-5-2", "claude-mythos-5-2", anthropicModel404("CLAUDE-MYTHOS-5-2")],
	])(
		"%s denial of %s blocks only that exact model and rotates to a sibling",
		async (provider, modelId, otherModelId, error) => {
			const savedEnv = {
				ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
				ANTHROPIC_OAUTH_TOKEN: process.env.ANTHROPIC_OAUTH_TOKEN,
			};
			delete process.env.ANTHROPIC_API_KEY;
			delete process.env.ANTHROPIC_OAUTH_TOKEN;
			// Codex and Cursor need real account tokens to resolve keys; Anthropic resolves stored tokens offline.
			if (provider !== "anthropic") {
				vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (id, credentials) => {
					const credential = credentials[id];
					return credential ? { apiKey: credential.access, newCredentials: credential } : null;
				});
			}
			const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network for a model denial"));
			try {
				const sessionId = "model-policy";
				const stickyKey = `session:sticky:${provider}:${sessionId}`;
				await seed(["sk-ant-oat01-denied", "sk-ant-oat01-sibling"], provider, access => ({ accountId: access }));
				const first = await auth.keys.get(provider, sessionId, { modelId });
				expect(first).toBe("sk-ant-oat01-denied");
				const rowIds = store.listAuthCredentials(provider).map(row => row.id);
				// Cursor's plan denial names no model, so it is only model-scoped when the model is passed.
				if (provider !== "cursor") {
					// Without the denied model, or for another model, nothing is blocked or unpinned.
					const sticky = store.getCache(stickyKey);
					for (const rotateModelId of [undefined, otherModelId]) {
						const rotated = await auth.limits.rotate(provider, sessionId, {
							error,
							modelId: rotateModelId,
							apiKey: first,
						});
						expect(rotated).toEqual({ switched: false });
					}
					expect(store.listCredentialBlocks(rowIds)).toEqual([]);
					expect(store.getCache(stickyKey)).toBe(sticky);
					expect(await auth.keys.get(provider, sessionId, { modelId })).toBe(first);
				}

				const usageLimitSpy = vi.spyOn(auth.limits, "markReached");
				const rotated = await auth.limits.rotate(provider, sessionId, { error, modelId, apiKey: first });
				expect(rotated.switched).toBe(true);
				expect(usageLimitSpy).not.toHaveBeenCalled();
				expect(await auth.keys.get(provider, sessionId, { modelId })).toBe("sk-ant-oat01-sibling");
				const blocks = store.listCredentialBlocks(rowIds);
				expect(
					blocks.map(({ credentialId, providerKey, blockScope }) => ({ credentialId, providerKey, blockScope })),
				).toEqual([
					{ credentialId: rowIds[0], providerKey: `${provider}:oauth`, blockScope: `model-policy:${modelId}` },
				]);

				const otherModelStorage = new AuthStorage(store, { usageProviderResolver: () => undefined });
				await otherModelStorage.credentials.reload();
				expect(await otherModelStorage.keys.get(provider, "other-model", { modelId: otherModelId })).toBe(first);
				expect(await auth.credentials.listDisabled(provider)).toEqual([]);
				expect(fetchSpy).not.toHaveBeenCalled();
			} finally {
				for (const name in savedEnv) {
					const value = savedEnv[name as keyof typeof savedEnv];
					if (value === undefined) delete process.env[name];
					else process.env[name] = value;
				}
			}
		},
	);

	test("a sibling refused the requested model does not pace a usage-limit retry", async () => {
		const provider = "openai-codex";
		const accounts = ["spent", "refused-short", "refused-quota", "quota-only"];
		await seed(accounts, provider, access => ({ accountId: access }));
		const modelPolicy = `model-policy:${DAYBREAK_MODEL}`;
		const now = Date.now();
		const quotaOnlyUntil = now + 2 * 60 * 60_000;
		// A model refusal outlives any block expiry, including a shorter quota
		// block the same account also holds; only the quota-only sibling recovers.
		for (const [access, blockScope, blockedUntilMs] of [
			["refused-short", modelPolicy, now + 60_000],
			["refused-quota", modelPolicy, now + 60_000],
			["refused-quota", "chat", now + 30 * 60_000],
			["quota-only", "chat", quotaOnlyUntil],
		] as const) {
			const credentialId = oauthRow(access, provider).id;
			auth.blocks.upsert({ credentialId, providerKey: `${provider}:oauth`, blockScope, blockedUntilMs });
		}

		const mark = await auth.limits.markReached(provider, "spent-account", {
			credentialId: oauthRow("spent", provider).id,
			modelId: DAYBREAK_MODEL,
			retryAfterMs: 3 * 24 * 60 * 60_000,
		});

		expect(mark).toMatchObject({ switched: false, retryAtMs: quotaOnlyUntil });
	});

	test("markUsageLimitReached reports the earliest sibling unblock time when every sibling is blocked", async () => {
		registerProvider();
		await seed(["acc-A", "acc-B"]);

		// Session A parks its credential briefly; a sibling is still free, so this switches.
		await auth.keys.get(PROVIDER, "sess-a");
		const blockedBefore = Date.now();
		expect((await auth.limits.markReached(PROVIDER, "sess-a", { retryAfterMs: 30_000 })).switched).toBe(true);
		const blockedAfter = Date.now();

		// Session B hits a multi-hour limit on the remaining credential. The result must carry
		// session A's short unblock time, not the 1h window, so the retry layer waits seconds.
		await auth.keys.get(PROVIDER, "sess-b");
		const second = await auth.limits.markReached(PROVIDER, "sess-b", { retryAfterMs: 3_600_000 });
		expect(second.switched).toBe(false);
		expect(second.retryAtMs).toBeGreaterThanOrEqual(blockedBefore + 30_000);
		expect(second.retryAtMs).toBeLessThanOrEqual(blockedAfter + 30_000);
	});

	test("a single credential has no sibling: rotation fails and marks report the merged block deadline", async () => {
		registerProvider();
		await seed(["only-access"]);
		// Never resolved a key for this session → nothing to rotate away from.
		expect((await auth.limits.rotate(PROVIDER, "untouched", { error: authError() })).switched).toBe(false);
		await auth.keys.get(PROVIDER, "sess-a");
		await auth.keys.get(PROVIDER, "sess-b");

		const blockedBefore = Date.now();
		const long = await auth.limits.markReached(PROVIDER, "sess-a", { retryAfterMs: 3_600_000 });
		const blockedAfter = Date.now();
		expect(long.switched).toBe(false);
		expect(long.retryAtMs).toBeUndefined();
		for (const deadline of [long.requestedBlockedUntilMs, long.blockedUntilMs]) {
			expect(deadline).toBeGreaterThanOrEqual(blockedBefore + 3_600_000);
			expect(deadline).toBeLessThanOrEqual(blockedAfter + 3_600_000);
		}

		// A shorter hint arriving later must report the longer stored block, or the retry would
		// fire before the credential is usable.
		const short = await auth.limits.markReached(PROVIDER, "sess-b", { retryAfterMs: 60_000 });
		expect(short.switched).toBe(false);
		expect(short.blockedUntilMs).toBeGreaterThanOrEqual(blockedBefore + 3_600_000);
		expect((await auth.limits.rotate(PROVIDER, "sess-a", { error: authError() })).switched).toBe(false);
	});

	test("organization denial soft-blocks a peer-refreshed account after quota exhaustion", async () => {
		const provider = "anthropic";
		await seed(["quota-access", "denied-access", "healthy-access"], provider, access => ({ orgId: `${access}-org` }));
		const sessionId = "anthropic-org-denial";
		const quotaKey = await auth.keys.get(provider, sessionId);
		expect(quotaKey).toBe("quota-access");
		await auth.limits.rotate(provider, sessionId, { error: usageLimitError(), apiKey: quotaKey });
		const deniedKey = await auth.keys.get(provider, sessionId);
		expect(deniedKey).toBe("denied-access");
		await peerRefresh(oauthRow("denied-access", provider));
		const error = new ProviderHttpError(ORG_DENIAL_BODY, 403, { code: "oauth_not_allowed_for_organization" });

		expect((await auth.limits.rotate(provider, sessionId, { error, apiKey: deniedKey })).switched).toBe(true);
		const healthyKey = await auth.keys.get(provider, sessionId);
		expect(healthyKey).toBe("healthy-access");
		// Soft block: the denied login stays stored, and with every sibling blocked nothing is left.
		expect(store.listAuthCredentials(provider)).toHaveLength(3);
		expect((await auth.limits.rotate(provider, sessionId, { error, apiKey: healthyKey })).switched).toBe(false);
	});

	test("a new restricted session does not reuse a login rejected by its organization", async () => {
		const provider = "anthropic";
		const now = Date.now();
		const dayMs = 24 * 60 * 60_000;
		const clock = vi.spyOn(Date, "now").mockReturnValue(now);
		await seed(["denied", "spent", "outside"], provider, account => ({
			access: `${account}-access`,
			expires: now + 8 * dayMs,
			email: `${account}@example.test`,
			orgId: `${account}-org`,
		}));
		const allowed = ["email:denied@example.test|org:denied-org", "email:spent@example.test|org:spent-org"];
		const spentUntil = now + 30 * 60_000;
		auth.blocks.upsert({
			credentialId: oauthRow("spent-access", provider).id,
			providerKey: `${provider}:oauth`,
			blockScope: "",
			blockedUntilMs: spentUntil,
		});
		auth.sessions.restrict(provider, "first-child", allowed);
		const key = await auth.keys.get(provider, "first-child");
		expect(key).toBe("denied-access");
		const denied = await auth.limits.rotate(provider, "first-child", {
			apiKey: key,
			error: ORG_DENIAL_BODY,
			waitForSibling: false,
		});
		expect(denied.switched).toBe(false);
		const reason = denied.poolUnavailableReason;
		expect(reason).toContain(`${allowed[0]} rejected by org policy`);
		expect(reason).toContain(`${allowed[1]} usage-limited until ${new Date(spentUntil).toISOString()}`);
		// The request-layer rotation may already have cleared the pin when the turn handles the same error.
		expect(await auth.limits.rotate(provider, "first-child", { error: ORG_DENIAL_BODY })).toEqual(denied);

		clock.mockReturnValue(now + 2 * 60_000);
		const fresh = new AuthStorage(store, { usageProviderResolver: () => undefined });
		await fresh.credentials.reload();
		fresh.sessions.restrict(provider, "next-child", allowed);
		await expect(fresh.keys.get(provider, "next-child")).rejects.toThrow(reason);
		expect(await fresh.keys.get(provider, "parent")).toBe("outside-access");

		clock.mockReturnValue(now + 2 * dayMs);
		expect(await fresh.keys.get(provider, "next-child")).toBe("spent-access");
		fresh.sessions.restrict(provider, "denied-only-child", allowed.slice(0, 1));
		await expect(fresh.keys.get(provider, "denied-only-child")).rejects.toThrow(
			/denied@example\.test.*rejected by org/,
		);

		clock.mockReturnValue(now + 7 * dayMs + 1);
		expect(await fresh.keys.get(provider, "denied-only-child")).toBe("denied-access");
	});

	test("re-login lifts an org-policy block on the same account but keeps its quota block", async () => {
		registerOAuthProvider({
			id: PROVIDER,
			name: "Rotate Unit",
			sourceId: SOURCE,
			async login() {
				return { access: "relogin-access", refresh: "relogin", expires: farExpiry(), email: "user@example.test" };
			},
			async refreshToken(credentials) {
				return credentials;
			},
			getApiKey(credentials) {
				return credentials.access;
			},
		});
		await seed(["denied-access"], PROVIDER, () => ({ email: "user@example.test" }));
		const { id } = oauthRow("denied-access");
		const providerKey = `${PROVIDER}:oauth`;
		const quotaUntil = Date.now() + 30 * 60_000;
		auth.blocks.upsert({ credentialId: id, providerKey, blockScope: "", blockedUntilMs: quotaUntil });
		auth.blocks.upsert({
			credentialId: id,
			providerKey,
			blockScope: "oauth-org-policy",
			blockedUntilMs: Date.now() + 7 * 24 * 60 * 60_000,
		});
		expect(await auth.keys.get(PROVIDER, "before-login")).toBeUndefined();

		await auth.oauth.login(PROVIDER, { onAuth() {}, onPrompt: async () => "" });

		const fresh = new AuthStorage(store, { usageProviderResolver: () => undefined });
		await fresh.credentials.reload();
		expect(oauthRow("relogin-access").id).toBe(id);
		expect(fresh.blocks.list([id]).map(block => [block.blockScope, block.blockedUntilMs])).toEqual([
			["", quotaUntil],
		]);
		expect(await fresh.keys.get(PROVIDER, "after-login")).toBe("relogin-access");
	});

	test("explicit pin to an org-policy-blocked account refuses blocked-sibling fallback and preserves the pin", async () => {
		const provider = "anthropic";
		const now = Date.now();
		const dayMs = 24 * 60 * 60_000;
		vi.spyOn(Date, "now").mockReturnValue(now);
		await seed(["pinned", "spent", "healthy"], provider, account => ({
			access: `${account}-access`,
			expires: now + 8 * dayMs,
			email: `${account}@example.test`,
			orgId: `${account}-org`,
		}));
		const pinnedRow = oauthRow("pinned-access", provider);
		const spentRow = oauthRow("spent-access", provider);
		const healthyRow = oauthRow("healthy-access", provider);
		const orgUntil = now + 7 * dayMs;
		const spentUntil = now + 2 * 60 * 60_000;
		auth.blocks.upsert({
			credentialId: pinnedRow.id,
			providerKey: `${provider}:oauth`,
			blockScope: "oauth-org-policy",
			blockedUntilMs: orgUntil,
		});
		auth.blocks.upsert({
			credentialId: spentRow.id,
			providerKey: `${provider}:oauth`,
			blockScope: "",
			blockedUntilMs: spentUntil,
		});

		// While an unblocked sibling exists, strict selection can still route around the blocked pin.
		expect(auth.sessions.pin(provider, "pinned-org-policy", pinnedRow.id)).toBe(true);
		expect(await auth.keys.get(provider, "pinned-org-policy")).toBe("healthy-access");

		// Once every sibling is also blocked, an explicit pin to an org-policy-blocked account
		// must fail with the org-policy reason instead of routing to the spent sibling and overwriting the pin.
		auth.blocks.upsert({
			credentialId: healthyRow.id,
			providerKey: `${provider}:oauth`,
			blockScope: "",
			blockedUntilMs: spentUntil + 60_000,
		});
		expect(auth.sessions.pin(provider, "pinned-org-policy", pinnedRow.id)).toBe(true);
		await expect(auth.keys.get(provider, "pinned-org-policy")).rejects.toThrow(
			new RegExp(
				`Pinned OAuth account email:pinned@example\\.test\\|org:pinned-org for ${provider} is rejected by org policy until ${new Date(orgUntil).toISOString().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*email:spent@example\\.test\\|org:spent-org usage-limited.*Re-run /login`,
			),
		);
		expect(auth.sessions.sticky?.(provider, "pinned-org-policy")).toMatchObject({
			credentialId: pinnedRow.id,
			explicit: true,
		});
	});

	test("preserves an org-policy explicit pin when pool compaction shifts indices during strict selection", async () => {
		const provider = "anthropic";
		const now = Date.now();
		const dayMs = 24 * 60 * 60_000;
		vi.spyOn(Date, "now").mockReturnValue(now);
		await seed(["healthy", "pinned", "spent"], provider, account => ({
			access: `${account}-access`,
			expires: now + 8 * dayMs,
			email: `${account}@example.test`,
			orgId: `${account}-org`,
		}));
		const healthyRow = oauthRow("healthy-access", provider);
		const pinnedRow = oauthRow("pinned-access", provider);
		const spentRow = oauthRow("spent-access", provider);
		const orgUntil = now + 7 * dayMs;
		const spentUntil = now + 60 * 60_000;
		auth.blocks.upsert({
			credentialId: pinnedRow.id,
			providerKey: `${provider}:oauth`,
			blockScope: "oauth-org-policy",
			blockedUntilMs: orgUntil,
		});
		auth.blocks.upsert({
			credentialId: spentRow.id,
			providerKey: `${provider}:oauth`,
			blockScope: "",
			blockedUntilMs: spentUntil,
		});

		// While trying the unblocked sibling in the strict pass, a peer deletes it and shifts
		// `spent` into the pinned row's former positional index. The org-policy guard must still
		// resolve the explicit pin by durable row id instead of routing to `spent`.
		const preparedIds: number[] = [];
		Object.defineProperty(store, "prepareForRequest", {
			configurable: true,
			value: async (credentialId: number): Promise<boolean> => {
				preparedIds.push(credentialId);
				if (credentialId === healthyRow.id) {
					await store.deleteAuthCredential(healthyRow.id, "peer-removed");
				}
				return false;
			},
		});
		// The lent-source store wrapper binds optional store hooks at construction, so the
		// injected prepareForRequest needs a storage built after it.
		const fresh = new AuthStorage(store, { usageProviderResolver: () => undefined });
		await fresh.credentials.reload();
		expect(fresh.sessions.pin(provider, "pinned-compacted", pinnedRow.id)).toBe(true);
		await expect(fresh.keys.get(provider, "pinned-compacted")).rejects.toThrow(
			new RegExp(
				`Pinned OAuth account email:pinned@example\\.test\\|org:pinned-org for ${provider} is rejected by org policy until ${new Date(orgUntil).toISOString().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*email:spent@example\\.test\\|org:spent-org usage-limited`,
			),
		);
		expect(preparedIds).toEqual([healthyRow.id]);
		expect(fresh.sessions.sticky?.(provider, "pinned-compacted")).toMatchObject({
			credentialId: pinnedRow.id,
			explicit: true,
		});
	});

	test("falls through to non-OAuth keys when an explicit OAuth pin is org-policy blocked in an unrestricted session", async () => {
		const provider = "anthropic";
		const now = Date.now();
		const dayMs = 24 * 60 * 60_000;
		vi.spyOn(Date, "now").mockReturnValue(now);
		await seed(["pinned", "spent"], provider, account => ({
			access: `${account}-access`,
			expires: now + 8 * dayMs,
			email: `${account}@example.test`,
			orgId: `${account}-org`,
		}));
		const pinnedRow = oauthRow("pinned-access", provider);
		const spentRow = oauthRow("spent-access", provider);
		const orgUntil = now + 7 * dayMs;
		auth.blocks.upsert({
			credentialId: pinnedRow.id,
			providerKey: `${provider}:oauth`,
			blockScope: "oauth-org-policy",
			blockedUntilMs: orgUntil,
		});
		auth.blocks.upsert({
			credentialId: spentRow.id,
			providerKey: `${provider}:oauth`,
			blockScope: "",
			blockedUntilMs: now + 60 * 60_000,
		});

		const previousEnvKey = process.env.ANTHROPIC_API_KEY;
		process.env.ANTHROPIC_API_KEY = "sk-ant-env-fallback";
		try {
			expect(auth.sessions.pin(provider, "pinned-env-fallback", pinnedRow.id)).toBe(true);
			expect(await auth.keys.get(provider, "pinned-env-fallback")).toBe("sk-ant-env-fallback");

			// Restricted sessions never fall through to non-OAuth keys.
			const restrictedSession = "pinned-restricted-no-env";
			const lease = auth.sessions.restrict(provider, restrictedSession, [
				"email:pinned@example.test|org:pinned-org",
			]);
			try {
				expect(auth.sessions.pin(provider, restrictedSession, pinnedRow.id)).toBe(true);
				await expect(auth.keys.get(provider, restrictedSession)).rejects.toThrow(/rejected by org policy/);
			} finally {
				auth.sessions.unrestrict(provider, restrictedSession, lease);
			}
		} finally {
			if (previousEnvKey === undefined) delete process.env.ANTHROPIC_API_KEY;
			else process.env.ANTHROPIC_API_KEY = previousEnvKey;
		}

		// A stored /login API key is also reachable when the explicit OAuth pin is org-policy blocked.
		await auth.credentials.set(provider, [
			pinnedRow.credential,
			spentRow.credential,
			{ type: "api_key", key: "sk-ant-login-fallback", source: "login" },
		]);
		const updatedPinnedRow = oauthRow("pinned-access", provider);
		const updatedSpentRow = oauthRow("spent-access", provider);
		auth.blocks.upsert({
			credentialId: updatedPinnedRow.id,
			providerKey: `${provider}:oauth`,
			blockScope: "oauth-org-policy",
			blockedUntilMs: orgUntil,
		});
		auth.blocks.upsert({
			credentialId: updatedSpentRow.id,
			providerKey: `${provider}:oauth`,
			blockScope: "",
			blockedUntilMs: now + 60 * 60_000,
		});
		expect(auth.sessions.pin(provider, "pinned-login-fallback", updatedPinnedRow.id)).toBe(true);
		expect(await auth.keys.get(provider, "pinned-login-fallback")).toBe("sk-ant-login-fallback");
	});

	test("unrestricted usage-limit and org-policy exhaustion report org-policy-blocked siblings", async () => {
		const provider = "anthropic";
		const now = Date.now();
		const dayMs = 24 * 60 * 60_000;
		vi.spyOn(Date, "now").mockReturnValue(now);
		await seed(["denied", "spent"], provider, account => ({
			access: `${account}-access`,
			expires: now + 8 * dayMs,
			email: `${account}@example.test`,
			orgId: `${account}-org`,
		}));
		const deniedRow = oauthRow("denied-access", provider);
		const spentRow = oauthRow("spent-access", provider);
		const orgUntil = now + 7 * dayMs;
		auth.blocks.upsert({
			credentialId: deniedRow.id,
			providerKey: `${provider}:oauth`,
			blockScope: "oauth-org-policy",
			blockedUntilMs: orgUntil,
		});

		const sessionId = "unrestricted-mixed-pool";
		const key = await auth.keys.get(provider, sessionId);
		expect(key).toBe("spent-access");

		// When the remaining sibling hits a 429, markReached explains the org-policy-excluded sibling.
		const mark = await auth.limits.markReached(provider, sessionId, {
			credentialId: spentRow.id,
			retryAfterMs: 30 * 60_000,
			providerTimed: true,
		});
		expect(mark.switched).toBe(false);
		expect(mark.poolUnavailableReason).toContain("All stored OAuth accounts for anthropic are unusable");
		expect(mark.poolUnavailableReason).toContain(
			`email:denied@example.test|org:denied-org rejected by org policy until ${new Date(orgUntil).toISOString()}`,
		);
		expect(mark.poolUnavailableReason).toContain("Re-run /login");

		// rotate() on a terminal 429 preserves poolUnavailableReason through awaitSiblingUnblock().
		const rotatedOn429 = await auth.limits.rotate(provider, sessionId, {
			apiKey: "spent-access",
			error: usageLimitError(),
			waitForSibling: false,
		});
		expect(rotatedOn429.switched).toBe(false);
		expect(rotatedOn429.poolUnavailableReason).toContain("All stored OAuth accounts for anthropic are unusable");
		expect(rotatedOn429.poolUnavailableReason).toContain(
			`email:denied@example.test|org:denied-org rejected by org policy until ${new Date(orgUntil).toISOString()}`,
		);
		expect(rotatedOn429.poolUnavailableReason).toContain("Re-run /login");

		// rotate() after an org-policy denial on an unrestricted pool surfaces the same explanation.
		const rotated = await auth.limits.rotate(provider, sessionId, {
			apiKey: "denied-access",
			error: ORG_DENIAL_BODY,
			waitForSibling: false,
		});
		expect(rotated.switched).toBe(false);
		expect(rotated.poolUnavailableReason).toContain("All stored OAuth accounts for anthropic are unusable");
		expect(rotated.poolUnavailableReason).toContain(
			"email:denied@example.test|org:denied-org rejected by org policy",
		);
	});

	test("a generic Anthropic permission error does not quarantine the login", async () => {
		await seed(["token"], "anthropic", () => ({ orgId: "org" }));
		const key = await auth.keys.get("anthropic", "generic-permission");
		await auth.limits.rotate("anthropic", "generic-permission", {
			apiKey: key,
			error: new ProviderHttpError("Permission denied for this request.", 403, { code: "permission_error" }),
		});
		expect(await auth.keys.get("anthropic", "next-request")).toBe("token");
	});
});
