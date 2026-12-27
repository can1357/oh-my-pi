import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { type AuthAccountPolicies, AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import type { UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { parseClaudeUsagePayload } from "@oh-my-pi/pi-ai/usage/claude";
import { logger } from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { oauthCredential } from "./helpers/uai1";

// Running sessions with a warm automatic pin and `reclaimAbovePct` on the
// preferred account. The clock advances in short steps so Anthropic pins stay
// warm (idle < 1 h); without reclaim they would stay on the backup.

const MIN = 60_000;
const HOUR = 60 * MIN;
const WEEK = 7 * 24 * HOUR;

type Provider = "anthropic" | "openai-codex";

function limit(provider: Provider, windowId: "5h" | "7d", used: number, resetsAt: number): UsageLimit {
	return {
		// Codex's strategy finds its windows by the `primary`/`secondary` id suffix.
		id: `${provider}:${provider === "openai-codex" ? (windowId === "5h" ? "primary" : "secondary") : windowId}`,
		label: windowId,
		scope: { provider, windowId, shared: true },
		window: { id: windowId, label: windowId, durationMs: windowId === "5h" ? 5 * HOUR : WEEK, resetsAt },
		amount: {
			unit: "percent",
			used: used * 100,
			limit: 100,
			remaining: 100 - used * 100,
			usedFraction: used,
			remainingFraction: 1 - used,
		},
		status: used >= 1 ? "exhausted" : used >= 0.9 ? "warning" : "ok",
	};
}

let dir: TempDir;
let store: SqliteAuthCredentialStore;
let storage: AuthStorage | undefined;
const usage = new Map<string, UsageReport>();
const base = Date.now();
let clock = 0;

/** Report for `accountId` with its 5h window at `fiveUsed` and weekly window at `weekUsed`. */
function setUsage(provider: Provider, accountId: string, fiveUsed: number, weekUsed: number): void {
	const exhausted = fiveUsed >= 1 || weekUsed >= 1;
	usage.set(accountId, {
		provider,
		fetchedAt: Date.now(),
		limits: [
			limit(provider, "5h", fiveUsed, Date.now() + 3 * HOUR),
			limit(provider, "7d", weekUsed, Date.now() + 5 * 24 * HOUR),
		],
		metadata: {
			accountId,
			...(provider === "openai-codex" ? { allowed: !exhausted, limitReached: exhausted } : {}),
		},
	});
}

async function setup(provider: Provider, policies: AuthAccountPolicies, accounts: string[]): Promise<AuthStorage> {
	const usageProvider: UsageProvider = {
		id: provider,
		async fetchUsage(params) {
			const id = params.credential.accountId;
			return id ? (usage.get(id) ?? null) : null;
		},
	};
	const auth = (storage = new AuthStorage(store, {
		usageProviderResolver: p => (p === provider ? usageProvider : undefined),
		accountPolicies: policies,
	}));
	await auth.credentials.set(
		provider,
		accounts.map(accountId =>
			oauthCredential(accountId, { expires: Date.now() + WEEK, accountId, email: `${accountId}@example.com` }),
		),
	);
	return auth;
}

async function next(auth: AuthStorage, provider: Provider, session: string): Promise<string | undefined> {
	return (await auth.keys.get(provider, session))?.replace(/^api-/, "");
}

async function advance(auth: AuthStorage, provider: Provider, ms: number): Promise<void> {
	clock += ms;
	await auth.usage.invalidate(provider);
}

beforeEach(async () => {
	dir = await TempDir.create();
	store = await SqliteAuthCredentialStore.open(dir.join("agent.db"));
	usage.clear();
	clock = 0;
	vi.spyOn(Date, "now").mockImplementation(() => base + clock);
	vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, all) => {
		const credential = all[provider] as OAuthCredentials | undefined;
		return credential?.accountId ? { apiKey: `api-${credential.accountId}`, newCredentials: credential } : null;
	});
});

afterEach(async () => {
	vi.restoreAllMocks();
	if (storage) storage.close();
	else store?.close();
	storage = undefined;
	await dir?.remove();
});

describe("accountPolicies reclaimAbovePct", () => {
	const A = "anthropic" as const;
	const policies = (reclaim: { reclaimAbovePct?: number } = { reclaimAbovePct: 40 }): AuthAccountPolicies => [
		{ provider: A, account: { accountId: "a" }, priority: 10, reservePct: 15, ...reclaim },
		{ provider: A, account: { accountId: "b" }, priority: 5 },
	];

	/** Session S1 starts on A, is pushed onto B by A's reserve, then A's 5h window resets to `aWeekUsed` weekly. */
	async function pushOntoBackupThenRecover(auth: AuthStorage, aWeekUsed: number): Promise<void> {
		setUsage(A, "a", 0.3, 0.5);
		setUsage(A, "b", 0.1, 0.1);
		expect(await next(auth, A, "S1")).toBe("a");
		await advance(auth, A, 10 * MIN);
		setUsage(A, "a", 0.9, 0.5);
		expect(await next(auth, A, "S1")).toBe("b");
		await advance(auth, A, 10 * MIN);
		setUsage(A, "a", 0, aWeekUsed);
		setUsage(A, "b", 0.2, 0.15);
	}

	test.each([
		{ label: "above the threshold", weeklyUsed: 0.45, configured: true, selected: "a" },
		{ label: "at the threshold", weeklyUsed: 0.6, configured: true, selected: "a" },
		{ label: "one point below the threshold", weeklyUsed: 0.61, configured: true, selected: "b" },
		{ label: "without a reclaim policy", weeklyUsed: 0.45, configured: false, selected: "b" },
		{ label: "without usage evidence", weeklyUsed: null, configured: true, selected: "b" },
	])("keeps or reclaims a warm pin $label", async ({ weeklyUsed, configured, selected }) => {
		const auth = await setup(A, configured ? policies() : policies({}), ["a", "b"]);
		await pushOntoBackupThenRecover(auth, weeklyUsed ?? 0.2);
		if (weeklyUsed === null) usage.delete("a");
		expect(await next(auth, A, "S1")).toBe(selected);
	});

	test("moves once each way per recovery: no oscillation inside the band", async () => {
		const auth = await setup(A, policies(), ["a", "b"]);
		await pushOntoBackupThenRecover(auth, 0.55);
		expect(await next(auth, A, "S1")).toBe("a");
		// A drains back into its reserve: leave once.
		await advance(auth, A, 10 * MIN);
		setUsage(A, "a", 0.9, 0.55);
		expect(await next(auth, A, "S1")).toBe("b");
		// A's 5h window resets but its weekly window leaves only 20%: above reserve, below reclaim.
		await advance(auth, A, 10 * MIN);
		setUsage(A, "a", 0, 0.8);
		for (let step = 0; step < 3; step += 1) {
			expect(await next(auth, A, "S1")).toBe("b");
			await advance(auth, A, 10 * MIN);
		}
	});

	test("never moves an explicit pin", async () => {
		const auth = await setup(A, policies(), ["a", "b"]);
		setUsage(A, "a", 0, 0.1);
		setUsage(A, "b", 0.1, 0.1);
		const backup = auth.oauth.accounts(A).find(account => account.accountId === "b");
		if (!backup) throw new Error("expected backup account");
		expect(auth.sessions.pin(A, "S1", backup.credentialId)).toBe(true);
		expect(await next(auth, A, "S1")).toBe("b");
		await advance(auth, A, 10 * MIN);
		expect(await next(auth, A, "S1")).toBe("b");
	});

	test("does not reclaim for an equal-priority account", async () => {
		const auth = await setup(
			A,
			[
				{ provider: A, account: { accountId: "a" }, priority: 10, reservePct: 15, reclaimAbovePct: 40 },
				{ provider: A, account: { accountId: "b" }, priority: 10 },
			],
			["a", "b"],
		);
		// S1 starts on B because A is inside its reserve, then A fully recovers.
		setUsage(A, "a", 0.9, 0.1);
		setUsage(A, "b", 0.1, 0.1);
		expect(await next(auth, A, "S1")).toBe("b");
		await advance(auth, A, 10 * MIN);
		setUsage(A, "a", 0, 0.1);
		expect(await next(auth, A, "S1")).toBe("b");
	});

	test("requires a usage provider", async () => {
		const auth = (storage = new AuthStorage(store, {
			usageProviderResolver: () => undefined,
			accountPolicies: [{ provider: A, account: { accountId: "a" }, reclaimAbovePct: 40 }],
		}));
		await auth.credentials.set(A, [
			{ type: "oauth", access: "x", refresh: "y", expires: Date.now() + WEEK, accountId: "a" },
		]);
		await expect(auth.keys.get(A, "S1")).rejects.toThrow(
			"auth.accountPolicies[0].reclaimAbovePct requires a usage provider for anthropic",
		);
	});
	test("reclaims a Codex session whose pins never go cold", async () => {
		const C = "openai-codex" as const;
		const auth = await setup(
			C,
			[
				{ provider: C, account: { accountId: "pro" }, priority: 10, reservePct: 20, reclaimAbovePct: 50 },
				{ provider: C, account: { accountId: "team" }, priority: 5 },
			],
			["pro", "team"],
		);
		setUsage(C, "pro", 0.3, 0.5);
		setUsage(C, "team", 0.1, 0.1);
		expect(await next(auth, C, "S1")).toBe("pro");
		await advance(auth, C, 10 * MIN);
		setUsage(C, "pro", 0.3, 0.85);
		expect(await next(auth, C, "S1")).toBe("team");
		// A day later Pro's windows have reset.
		await advance(auth, C, 24 * HOUR);
		setUsage(C, "pro", 0, 0.05);
		setUsage(C, "team", 0.2, 0.3);
		expect(await next(auth, C, "S1")).toBe("pro");
	});

	test("rejects reclaimAbovePct at or below the effective reserve", async () => {
		const build = (policy: AuthAccountPolicies[number], defaultReservePct?: number) =>
			new AuthStorage(store, { accountPolicies: [policy], defaultReservePct });
		expect(() => build({ provider: A, account: { accountId: "a" }, reservePct: 30, reclaimAbovePct: 30 })).toThrow(
			"auth.accountPolicies[0].reclaimAbovePct must be a finite number above the account's reserve (30%) and at most 100",
		);
		expect(() => build({ provider: A, account: { accountId: "a" }, reclaimAbovePct: 20 }, 25)).toThrow(
			"above the account's reserve (25%)",
		);
		expect(() => build({ provider: A, account: { accountId: "a" }, reclaimAbovePct: 101 })).toThrow("at most 100");
	});

	test("keeps the warm pin when ranking would hand the session to a sibling other than the reclaiming account", async () => {
		const auth = await setup(
			A,
			[
				{ provider: A, account: { accountId: "a" }, priority: 10, reservePct: 5, reclaimAbovePct: 10 },
				{ provider: A, account: { accountId: "b" }, priority: 5 },
				{ provider: A, account: { accountId: "c" }, priority: 0 },
			],
			["a", "b", "c"],
		);
		// S1 starts on B: A is inside its reserve and C's 5h window is hot.
		setUsage(A, "a", 0.97, 0.1);
		setUsage(A, "b", 0.3, 0.1);
		setUsage(A, "c", 0.95, 0.1);
		expect(await next(auth, A, "S1")).toBe("b");
		// A recovers past its reclaim line, but the hot-window guard ranks C first.
		await advance(auth, A, 10 * MIN);
		setUsage(A, "a", 0.88, 0.1);
		setUsage(A, "b", 0.86, 0.1);
		setUsage(A, "c", 0, 0.1);
		expect(await next(auth, A, "S1")).toBe("b");
	});
});

describe("accountPolicies on Anthropic Extra Usage", () => {
	const A = "anthropic" as const;

	/** Legacy `extra_usage` field in cents, as the usage endpoint sends it. */
	const extraUsage = (usedUsd: number, limitUsd: number) => ({
		is_enabled: true,
		monthly_limit: Math.round(limitUsd * 100),
		used_credits: Math.round(usedUsd * 100),
	});

	/** Store the report the usage endpoint would build from `payload` and the profile's zero-tier flag. */
	function setPayload(accountId: string, payload: Record<string, unknown>, spendOnly: boolean): void {
		const report = parseClaudeUsagePayload(payload, { accountId });
		if (!report) throw new Error("expected a usage report");
		report.metadata = { ...report.metadata, spendOnly };
		usage.set(accountId, report);
	}

	/** A usage-billed seat (zero rate-limit tier): no windows, Extra Usage is its only quota. */
	function setExtraOnly(accountId: string, usedUsd: number, limitUsd = 150): void {
		setPayload(
			accountId,
			{ five_hour: null, seven_day: null, limits: [], extra_usage: extraUsage(usedUsd, limitUsd) },
			true,
		);
	}

	function blocks(auth: AuthStorage, accountId: string) {
		const account = auth.oauth.accounts(A).find(entry => entry.accountId === accountId);
		if (!account) throw new Error(`expected account ${accountId}`);
		return auth.blocks.list([account.credentialId]);
	}

	const policies = (reservePct?: number): AuthAccountPolicies => [
		{
			provider: A,
			account: { accountId: "seat" },
			priority: 100,
			...(reservePct === undefined ? {} : { reservePct }),
		},
		{ provider: A, account: { accountId: "max" }, priority: 0 },
	];

	const maxFirst: AuthAccountPolicies = [
		{ provider: A, account: { accountId: "max" }, priority: 100, reservePct: 20 },
		{ provider: A, account: { accountId: "other" }, priority: 0 },
	];

	test("moves a warm pin off a usage-billed seat once its Extra Usage enters the reserve", async () => {
		const auth = await setup(A, policies(86.95), ["seat", "max"]);
		setExtraOnly("seat", 4.9);
		setUsage(A, "max", 0.1, 0.1);
		expect(await next(auth, A, "S1")).toBe("seat");
		await advance(auth, A, 10 * MIN);
		setExtraOnly("seat", 25);
		expect(await next(auth, A, "S1")).toBe("max");
		expect(await next(auth, A, "S2")).toBe("max");
	});

	test("keeps a usage-billed seat outside its reserve", async () => {
		const auth = await setup(A, policies(86.95), ["seat", "max"]);
		setExtraOnly("seat", 15);
		setUsage(A, "max", 0.1, 0.1);
		expect(await next(auth, A, "S1")).toBe("seat");
	});

	test.each([
		{
			label: "with measured shared windows",
			payload: {
				five_hour: { utilization: 10, resets_at: new Date(Date.now() + 3 * HOUR).toISOString() },
				seven_day: { utilization: 10, resets_at: new Date(Date.now() + 5 * 24 * HOUR).toISOString() },
				extra_usage: extraUsage(95, 100),
			},
		},
		{
			// Buckets without utilization parse to no row; that is not a seat without windows.
			label: "whose shared windows report no utilization",
			payload: {
				five_hour: { resets_at: new Date(Date.now() + 3 * HOUR).toISOString() },
				seven_day: { resets_at: new Date(Date.now() + 5 * 24 * HOUR).toISOString() },
				extra_usage: extraUsage(100, 100),
			},
		},
		{
			// A subscription with no running window declares both inactive, as a seat does.
			label: "whose shared windows are dormant",
			payload: { five_hour: null, seven_day: null, limits: [], extra_usage: extraUsage(100, 100) },
		},
	])("ignores the Extra Usage wallet of a subscription $label", async ({ payload }) => {
		const auth = await setup(A, maxFirst, ["max", "other"]);
		setPayload("max", payload, false);
		setUsage(A, "other", 0.1, 0.1);
		expect(await next(auth, A, "S1")).toBe("max");
		expect(blocks(auth, "max")).toEqual([]);
	});

	test("blocks a usage-billed seat whose Extra Usage is exhausted without waiting for a 429", async () => {
		const auth = await setup(A, policies(), ["seat", "max"]);
		setExtraOnly("seat", 150.09);
		setUsage(A, "max", 0.1, 0.1);
		expect(await next(auth, A, "S1")).toBe("max");
		expect(blocks(auth, "seat")).toEqual([expect.objectContaining({ blockedUntilMs: expect.any(Number) })]);
	});
});

describe("account switch log", () => {
	const A = "anthropic" as const;
	const model = "claude-sonnet-4-5";

	// "priority" takes the path that records the pin only after an API key could have served the tier.
	test.each([
		{
			cause: "falling into its reserve",
			reason: "reserve",
			serviceTier: undefined,
			leaveA: async (auth: AuthStorage) => {
				await advance(auth, A, 10 * MIN);
				setUsage(A, "a", 0.9, 0.5);
			},
		},
		{
			cause: "a usage limit",
			reason: "blocked",
			serviceTier: "priority" as const,
			leaveA: async (auth: AuthStorage) => {
				await auth.limits.markReached(A, "S1", { retryAfterMs: HOUR });
			},
		},
		{
			// An explicit pin goes first without a usage check, so the refusal comes from trying it.
			cause: "spending a pinned account's quota",
			reason: "blocked",
			serviceTier: undefined,
			leaveA: async (auth: AuthStorage) => {
				const a = auth.oauth.accounts(A).find(account => account.accountId === "a");
				if (!a) throw new Error("expected account a");
				auth.sessions.pin(A, "S1", a.credentialId);
				await advance(auth, A, 10 * MIN);
				setUsage(A, "a", 1, 0.5);
			},
		},
		{
			cause: "two idle hours",
			reason: "idle",
			serviceTier: undefined,
			leaveA: async (auth: AuthStorage) => {
				await advance(auth, A, 2 * HOUR);
				setUsage(A, "a", 0.3, 0.9);
			},
		},
		{
			// The rejected token drops the pin, so selection never sees the account it left.
			cause: "a rejected token",
			reason: "auth-error",
			serviceTier: undefined,
			leaveA: async (auth: AuthStorage) => {
				await auth.limits.rotate(A, "S1", {
					error: Object.assign(new Error("invalid bearer token"), { status: 401 }),
				});
			},
		},
		{
			// The refresh before selection finds the dead grant and disables the login.
			cause: "a revoked grant",
			reason: "accounts-changed",
			serviceTier: undefined,
			leaveA: async (auth: AuthStorage) => {
				vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async (_provider, credentials) => {
					if (credentials.accountId === "a") throw new Error("invalid_grant");
					return { ...credentials, expires: Date.now() + WEEK };
				});
				await advance(auth, A, WEEK);
			},
		},
	])("names $reason once when a session moves after $cause", async ({ reason, serviceTier, leaveA }) => {
		const auth = await setup(
			A,
			[
				{ provider: A, account: { accountId: "a" }, priority: 10, reservePct: 15 },
				{ provider: A, account: { accountId: "b" }, priority: 5 },
			],
			["b", "a"],
		);
		const info = vi.spyOn(logger, "info").mockImplementation(() => {});
		const switches = () => info.mock.calls.map(([, context]) => context).filter(context => context?.fromCredentialId);
		const ids = new Map(auth.oauth.accounts(A).map(account => [account.accountId, account.credentialId]));
		const serve = () => auth.keys.get(A, "S1", { modelId: model, serviceTier });
		setUsage(A, "a", 0.3, 0.3);
		setUsage(A, "b", 0.1, 0.1);
		expect(await serve()).toBe("api-a");
		await advance(auth, A, 10 * MIN);
		expect(await serve()).toBe("api-a");
		expect(switches()).toEqual([]);

		await leaveA(auth);
		expect(await serve()).toBe("api-b");
		expect(await serve()).toBe("api-b");
		expect(switches()).toEqual([
			{
				sessionId: "S1",
				provider: A,
				model,
				reason,
				fromCredentialId: ids.get("a"),
				toCredentialId: ids.get("b"),
			},
		]);
	});
});

describe("accountPolicies maxUsedPct configuration", () => {
	const A = "anthropic" as const;

	test("rejects invalid maxUsedPct caps on construction and live updates, keeping the active policy", async () => {
		const build = (maxUsedPct: Record<string, number>) =>
			new AuthStorage(store, {
				accountPolicies: [{ provider: A, account: { accountId: "a" }, maxUsedPct }],
			});
		expect(() => build({ "": 50 })).toThrow("maxUsedPct keys must be non-empty usage window ids");
		expect(() => build({ "7d": -5 })).toThrow("maxUsedPct.7d must be a finite number above 0 and at most 100");
		expect(() => build({ "7d": 0 })).toThrow("maxUsedPct.7d must be a finite number above 0 and at most 100");
		expect(() => build({ "7d": 101 })).toThrow("maxUsedPct.7d must be a finite number above 0 and at most 100");
		expect(() => build({ "7d": Number.POSITIVE_INFINITY })).toThrow("maxUsedPct.7d must be a finite number");

		const auth = new AuthStorage(store, {
			accountPolicies: [{ provider: A, account: { accountId: "a" }, maxUsedPct: { "7d": 60 } }],
		});
		expect(() =>
			auth.setAccountPolicies({
				accountPolicies: [{ provider: A, account: { accountId: "a" }, maxUsedPct: { "7d": -5 } }],
				defaultReservePct: 10,
			}),
		).toThrow("maxUsedPct.7d must be a finite number above 0 and at most 100");
		expect(auth.oauth.policy(A, { accountId: "a" })?.maxUsedPct).toEqual({ "7d": 60 });
	});

	test("a cap-only policy does not stop credential selection when the provider has no usage source", async () => {
		const auth = new AuthStorage(store, {
			usageProviderResolver: () => undefined,
			accountPolicies: [
				{ provider: A, account: { accountId: "a" }, maxUsedPct: { "7d": 60 } },
				{ provider: A, account: { accountId: "unmatched" }, maxUsedPct: {} },
			],
		});
		await auth.credentials.set(A, [
			{ type: "oauth", access: "x", refresh: "y", expires: Date.now() + WEEK, accountId: "a" },
		]);
		expect(await auth.keys.get(A, "S1")).toBe("api-a");

		// The check still guards the fields that do need a usage report.
		auth.setAccountPolicies({
			accountPolicies: [{ provider: A, account: { accountId: "a" }, reservePct: 20, maxUsedPct: { "7d": 60 } }],
			defaultReservePct: 10,
		});
		await expect(auth.keys.get(A, "S2")).rejects.toThrow(
			"auth.accountPolicies[0].reservePct requires a usage provider for anthropic",
		);
	});
});
