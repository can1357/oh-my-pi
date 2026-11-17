import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { type AuthAccountPolicies, AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import type { UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { parseClaudeUsagePayload } from "@oh-my-pi/pi-ai/usage/claude";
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
/** Account id → error its key resolution throws. */
const keyErrors = new Map<string, string>();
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
	keyErrors.clear();
	clock = 0;
	vi.spyOn(Date, "now").mockImplementation(() => base + clock);
	vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, all) => {
		const credential = all[provider] as OAuthCredentials | undefined;
		const error = credential?.accountId ? keyErrors.get(credential.accountId) : undefined;
		if (error) throw new Error(error);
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

describe("account switch reasons", () => {
	const A = "anthropic" as const;
	const policies: AuthAccountPolicies = [
		{ provider: A, account: { accountId: "a" }, priority: 10, reservePct: 15, reclaimAbovePct: 40 },
		{ provider: A, account: { accountId: "b" }, priority: 5 },
	];
	const reason = (auth: AuthStorage, session: string) => auth.sessions.sticky?.(A, session)?.switchReason;
	const credentialId = (auth: AuthStorage, accountId: string): number => {
		const account = auth.oauth.accounts(A).find(candidate => candidate.accountId === accountId);
		if (!account) throw new Error(`expected account ${accountId}`);
		return account.credentialId;
	};

	test("names the eviction policy that moved a warm session", async () => {
		const auth = await setup(A, policies, ["a", "b"]);
		setUsage(A, "a", 0.3, 0.5);
		setUsage(A, "b", 0.1, 0.1);
		expect(await next(auth, A, "S1")).toBe("a");
		expect(reason(auth, "S1")).toBeUndefined();
		await advance(auth, A, 10 * MIN);
		setUsage(A, "a", 0.9, 0.5);
		expect(await next(auth, A, "S1")).toBe("b");
		expect(reason(auth, "S1")).toBe("reserve");
		// Staying put keeps the reason of the switch that led here.
		await advance(auth, A, 10 * MIN);
		expect(await next(auth, A, "S1")).toBe("b");
		expect(reason(auth, "S1")).toBe("reserve");
		await advance(auth, A, 10 * MIN);
		setUsage(A, "a", 0, 0.45);
		setUsage(A, "b", 0.2, 0.15);
		expect(await next(auth, A, "S1")).toBe("a");
		expect(reason(auth, "S1")).toBe("reclaim");
	});

	test("names a blocked pin and a pin gone cold", async () => {
		const auth = await setup(A, policies, ["a", "b"]);
		setUsage(A, "a", 0.3, 0.3);
		setUsage(A, "b", 0.1, 0.1);
		expect(await next(auth, A, "S1")).toBe("a");
		await auth.limits.markReached(A, "S1", { credentialId: credentialId(auth, "a"), retryAfterMs: HOUR });
		expect(await next(auth, A, "S1")).toBe("b");
		expect(reason(auth, "S1")).toBe("blocked");

		expect(await next(auth, A, "S2")).toBe("b");
		// Past Anthropic's one-hour warm window the pool re-ranks, and A now has more headroom.
		await advance(auth, A, 2 * HOUR);
		setUsage(A, "b", 0.3, 0.8);
		expect(await next(auth, A, "S2")).toBe("a");
		expect(reason(auth, "S2")).toBe("cold");
	});

	test("names a user pin and a usage-aware release", async () => {
		const auth = await setup(A, policies, ["a", "b"]);
		setUsage(A, "a", 0.3, 0.3);
		setUsage(A, "b", 0.1, 0.1);
		expect(await next(auth, A, "S1")).toBe("a");
		expect(auth.sessions.pin(A, "S1", credentialId(auth, "b"))).toBe(true);
		expect(reason(auth, "S1")).toBe("pinned");
		expect(auth.sessions.release(A, "S1")).toBe(true);
		expect(await next(auth, A, "S1")).toBe("a");
		expect(reason(auth, "S1")).toBe("released");
	});

	test("names a pin that cannot serve the request: refresh failure, model on another account", async () => {
		const auth = await setup(A, policies, ["a", "b"]);
		setUsage(A, "a", 0.3, 0.3);
		setUsage(A, "b", 0.1, 0.1);
		expect(await next(auth, A, "S1")).toBe("a");
		expect(await auth.keys.get(A, "S1", { accountIds: ["b"] })).toBe("api-b");
		expect(reason(auth, "S1")).toBe("plan");

		expect(await next(auth, A, "S2")).toBe("a");
		keyErrors.set("a", "fetch failed");
		expect(await next(auth, A, "S2")).toBe("b");
		expect(reason(auth, "S2")).toBe("unavailable");
	});

	test("names the rule that picked the account failover reached, not the one that died", async () => {
		const auth = await setup(
			A,
			[
				{ provider: A, account: { accountId: "b" }, priority: 10, reservePct: 15, reclaimAbovePct: 40 },
				{ provider: A, account: { accountId: "a" }, priority: 5, reservePct: 15 },
				{ provider: A, account: { accountId: "c" }, priority: 0 },
			],
			["a", "b", "c"],
		);
		// S1 starts on A while B, the top priority, is inside its reserve.
		setUsage(A, "a", 0.3, 0.3);
		setUsage(A, "b", 0.9, 0.1);
		setUsage(A, "c", 0.3, 0.3);
		expect(await next(auth, A, "S1")).toBe("a");
		// B recovers past its reclaim line and A falls into its reserve, but B's grant is dead.
		await advance(auth, A, 10 * MIN);
		setUsage(A, "a", 0.9, 0.3);
		setUsage(A, "b", 0, 0.1);
		keyErrors.set("b", "invalid_grant");
		expect(await next(auth, A, "S1")).toBe("c");
		expect(reason(auth, "S1")).toBe("reserve");
	});
});
