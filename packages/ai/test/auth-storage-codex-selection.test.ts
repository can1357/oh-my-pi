import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseCodexRateLimitHeaders } from "@oh-my-pi/pi-ai";
import {
	AuthBrokerClient,
	RemoteAuthCredentialStore,
	type SnapshotResponse,
	startAuthBroker,
} from "@oh-my-pi/pi-ai/auth-broker";
import {
	type AuthCredential,
	AuthStorage,
	type AuthStorageOptions,
	SqliteAuthCredentialStore,
} from "@oh-my-pi/pi-ai/auth-storage";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import type {
	ResetWindow,
	UsageFetchParams,
	UsageLimit,
	UsageProvider,
	UsageReport,
	UsageResetCreditDetail,
	UsageResetCredits,
} from "@oh-my-pi/pi-ai/usage";
import { openaiCodexUsageProvider } from "@oh-my-pi/pi-ai/usage/openai-codex";
import { orderUsageRankedCandidates, type RankedOAuthCandidate } from "../src/auth/rank";
import { OAuthRefresher } from "../src/auth/refresh";
import { removeWithRetries } from "../../utils/src/temp";

const MIN = 60_000;
const HOUR_MS = 60 * MIN;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const FIVE_HOUR_MS = 5 * HOUR_MS;
const STALE_BLOCK_GUARD_MS = 5 * MIN + 1;
const CODEX = "openai-codex";
const CODEX_KEY = "openai-codex:oauth";
const SPARK = "gpt-5.3-codex-spark";

/** [usedFraction, resetInMs]; an omitted reset models a clockless window. */
type Window = [usedFraction: number, resetInMs?: number];
type WindowSpec = { id: string; label: string; durationMs: number };
const WINDOW_1H: WindowSpec = { id: "1h", label: "1 Hour", durationMs: HOUR_MS };
const WINDOW_5H: WindowSpec = { id: "5h", label: "5 Hours", durationMs: FIVE_HOUR_MS };
const WINDOW_7D: WindowSpec = { id: "7d", label: "7 Day", durationMs: WEEK_MS };
const HEALTHY_PRO = { allowed: true, limitReached: false, planType: "pro" };

function limit(
	id: string,
	scope: UsageLimit["scope"],
	spec: WindowSpec,
	[usedFraction, resetInMs]: Window,
): UsageLimit {
	const clamped = Math.min(Math.max(usedFraction, 0), 1);
	const used = clamped * 100;
	return {
		id,
		label: spec.label,
		scope,
		window: { ...spec, ...(resetInMs === undefined ? {} : { resetsAt: Date.now() + resetInMs }) },
		amount: {
			unit: "percent",
			used,
			limit: 100,
			remaining: 100 - used,
			usedFraction: clamped,
			remainingFraction: 1 - clamped,
		},
		status: clamped >= 1 ? "exhausted" : clamped >= 0.9 ? "warning" : "ok",
	};
}

type CodexReportOptions = { allowed?: boolean; limitReached?: boolean; planType?: string; primaryWindow?: WindowSpec };
type CodexUsage = [primary: Window, secondary: Window, options?: CodexReportOptions];

function codexReport(
	accountId: string,
	primary: Window,
	secondary: Window,
	{ primaryWindow = WINDOW_1H, ...metadata }: CodexReportOptions = {},
): UsageReport {
	const codexLimit = (key: string, spec: WindowSpec, window: Window) =>
		limit(`openai-codex:${key}`, { provider: CODEX, windowId: spec.id, shared: true }, spec, window);
	return {
		provider: CODEX,
		fetchedAt: Date.now(),
		limits: [codexLimit("primary", primaryWindow, primary), codexLimit("secondary", WINDOW_7D, secondary)],
		metadata: { accountId, email: emailOf(accountId), ...metadata },
	};
}

const SPARK_WINDOWS = {
	primary: { id: "5h", label: "5 Hours (Spark)", durationMs: FIVE_HOUR_MS },
	secondary: { id: "7d", label: "7 Days (Spark)", durationMs: WEEK_MS },
};

/** Adds Spark meter limits (and per-meter states) to a Codex chat report. */
function withSpark(
	report: UsageReport,
	primaryUsed: number,
	secondaryUsed: number,
	meterState = {
		allowed: primaryUsed < 1 && secondaryUsed < 1,
		limitReached: primaryUsed >= 1 || secondaryUsed >= 1,
	},
): UsageReport {
	const sparkLimit = (key: "primary" | "secondary", used: number) => {
		const spec = SPARK_WINDOWS[key];
		const scope = { provider: CODEX, windowId: spec.id, tier: "spark", modelId: SPARK };
		return limit(`openai-codex:spark:${key}`, scope, spec, [used, spec.durationMs]);
	};
	const { allowed, limitReached } = report.metadata ?? {};
	return {
		...report,
		limits: [...report.limits, sparkLimit("primary", primaryUsed), sparkLimit("secondary", secondaryUsed)],
		metadata: { ...report.metadata, meterStates: { chat: { allowed, limitReached }, spark: meterState } },
	};
}

type ClaudeUsage = [primary: Window, secondary?: Window, fable?: Window];

function claudeReport(accountId: string, [primary, secondary, fable]: ClaudeUsage): UsageReport {
	const weekly = (window: Window, tier?: "fable") =>
		limit(
			tier ? "anthropic:7d:fable" : "anthropic:7d",
			{ provider: "anthropic", windowId: "7d", ...(tier ? { tier } : { shared: true }) },
			{ id: "7d", label: tier ? "Claude 7 Day (Fable)" : "Claude 7 Day", durationMs: WEEK_MS },
			window,
		);
	const limits = [
		limit(
			"anthropic:5h",
			{ provider: "anthropic", windowId: "5h", shared: true },
			{ id: "5h", label: "Claude 5 Hour", durationMs: FIVE_HOUR_MS },
			primary,
		),
	];
	if (secondary) limits.push(weekly(secondary));
	if (fable) limits.push(weekly(fable, "fable"));
	return { provider: "anthropic", fetchedAt: Date.now(), limits, metadata: { accountId } };
}

function emailOf(accountId: string): string {
	return `${accountId.replace(/^acct-/, "")}@example.com`;
}

function credential(accountId: string, extra: Partial<OAuthCredentials> = {}): OAuthCredentials {
	return {
		access: `access-${accountId}`,
		refresh: `refresh-${accountId}`,
		expires: Date.now() + WEEK_MS,
		accountId,
		email: emailOf(accountId),
		...extra,
	};
}

function oauth(accountId: string, extra: Partial<OAuthCredentials> = {}): AuthCredential {
	return { type: "oauth", ...credential(accountId, extra) };
}

/** Codex `/wham/usage` headers reporting a spent weekly window in the primary slot. */
const SPENT_WEEKLY_HEADERS = {
	"x-codex-primary-used-percent": "100",
	"x-codex-primary-window-minutes": String(7 * 24 * 60),
	"x-codex-primary-reset-at": "2000500000",
};

const CODEX_CREDIT_BALANCE = { has_credits: true, overage_limit_reached: false, balance: "489.25" };
const CODEX_NO_BALANCE = { has_credits: false, balance: "0" };

/**
 * Report parsed from a real `/wham/usage` payload of an account whose weekly
 * plan window is fully spent. `credits` decides whether the account can still
 * serve the request out of its credit balance (overage) or is truly finished.
 */
async function fetchCodexPlanExhaustedReport(
	accountId: string,
	credits: Record<string, unknown>,
	windows: Record<string, unknown> = {
		primary_window: { used_percent: 100, limit_window_seconds: 604800, reset_at: 2_000_500_000 },
		secondary_window: null,
	},
): Promise<UsageReport> {
	const untouched = (limit_window_seconds: number) => ({
		used_percent: 0,
		limit_window_seconds,
		reset_at: 2_000_500_000,
	});
	const payload = {
		plan_type: "pro",
		rate_limit: { allowed: false, limit_reached: true, ...windows },
		// Untouched side meters, as the live payload carries them: each block
		// scope heals against its own meter, not the spent chat window.
		additional_rate_limits: [
			{
				limit_name: "GPT-5.3-Codex-Spark",
				metered_feature: "codex_bengalfox",
				rate_limit: {
					allowed: true,
					limit_reached: false,
					primary_window: untouched(18000),
					secondary_window: untouched(604800),
				},
			},
			{
				limit_name: "gpt-reserve",
				metered_feature: "base_model_inference",
				rate_limit: {
					allowed: true,
					limit_reached: false,
					primary_window: untouched(604800),
					secondary_window: null,
				},
			},
		],
		credits,
		spend_control: { reached: false },
	};
	const report = await openaiCodexUsageProvider.fetchUsage(
		{ provider: CODEX, credential: { type: "oauth", accessToken: "access-token", accountId } },
		{ fetch: (async () => Response.json(payload)) as unknown as typeof fetch },
	);
	if (!report) throw new Error(`expected a usage report for ${accountId}`);
	return report;
}

function ageCredentialBlockRows(): void {
	db.prepare("UPDATE auth_credential_blocks SET updated_at = ?").run(
		Math.floor((Date.now() - STALE_BLOCK_GUARD_MS) / 1000),
	);
}

function insertLegacyCodexSharedBlock(
	credentialId: number,
	blockedUntilMs: number,
	updatedAtSec = Math.floor(Date.now() / 1000),
): void {
	db.prepare(
		"INSERT INTO auth_credential_blocks (credential_id, provider_key, block_scope, blocked_until_ms, updated_at) VALUES (?, ?, 'shared', ?, ?)",
	).run(credentialId, CODEX_KEY, blockedUntilMs, updatedAtSec);
}

/** Reads a live block row straight from SQLite, bypassing store-level normalization. */
function readCodexBlockRow(credentialId: number, blockScope: string): number | undefined {
	const row = db
		.prepare(
			"SELECT blocked_until_ms FROM auth_credential_blocks WHERE credential_id = ? AND provider_key = ? AND block_scope = ? AND blocked_until_ms > ?",
		)
		.get(credentialId, CODEX_KEY, blockScope, Date.now()) as { blocked_until_ms?: number } | undefined;
	return row?.blocked_until_ms;
}

let db: Database;
let store: SqliteAuthCredentialStore;
let authStorage: AuthStorage;
// Set only by the reopen-persistence test, which needs a real file.
let tempDir = "";
const usageByAccount = new Map<string, UsageReport>();

async function fetchMappedUsage(params: UsageFetchParams): Promise<UsageReport | null> {
	const accountId = params.credential.accountId;
	return accountId ? (usageByAccount.get(accountId) ?? null) : null;
}

const codexUsageProvider: UsageProvider = {
	id: CODEX,
	parseRateLimitHeaders: parseCodexRateLimitHeaders,
	fetchUsage: fetchMappedUsage,
};
const claudeUsageProvider: UsageProvider = { id: "anthropic", fetchUsage: fetchMappedUsage };

function makeStorage(options: AuthStorageOptions = {}): AuthStorage {
	authStorage = new AuthStorage(store, {
		usageProviderResolver: provider =>
			provider === CODEX ? codexUsageProvider : provider === "anthropic" ? claudeUsageProvider : undefined,
		...options,
	});
	return authStorage;
}

/** Stores the accounts and returns their credential ids keyed by accountId. */
async function addAccounts(
	accounts: Array<string | AuthCredential>,
	provider = CODEX,
	storage = authStorage,
): Promise<Record<string, number>> {
	await storage.credentials.set(
		provider,
		accounts.map(entry => (typeof entry === "string" ? oauth(entry) : entry)),
	);
	const ids: Record<string, number> = {};
	for (const row of store.listAuthCredentials(provider)) {
		if (row.credential.type === "oauth" && row.credential.accountId) ids[row.credential.accountId] = row.id;
	}
	return ids;
}

function setCodexUsage(accountId: string, ...usage: CodexUsage): void {
	usageByAccount.set(accountId, codexReport(accountId, ...usage));
}

/** Stores Codex accounts in key order with the given usage (`null` = no report). */
function codexPool(accounts: Record<string, CodexUsage | null>): Promise<Record<string, number>> {
	for (const accountId in accounts) {
		const usage = accounts[accountId];
		if (usage) setCodexUsage(accountId, ...usage);
	}
	return addAccounts(Object.keys(accounts));
}

function claudePool(accounts: Record<string, ClaudeUsage>): Promise<Record<string, number>> {
	for (const accountId in accounts) usageByAccount.set(accountId, claudeReport(accountId, accounts[accountId]));
	return addAccounts(Object.keys(accounts), "anthropic");
}

// Each sampling run uses fresh session ids so earlier runs' sticky pins do not leak in.
let selectionRuns = 0;
type SelectionOptions = { provider?: string; samples?: number; modelId?: string; storage?: AuthStorage };

async function selectionCounts({
	provider = CODEX,
	samples = 150,
	modelId,
	storage = authStorage,
}: SelectionOptions = {}): Promise<Map<string, number>> {
	const counts = new Map<string, number>();
	const run = ++selectionRuns;
	for (let index = 0; index < samples; index += 1) {
		const apiKey = await storage.keys.get(
			provider,
			`rank-${run}-${index}`,
			modelId === undefined ? undefined : { modelId },
		);
		if (apiKey) counts.set(apiKey, (counts.get(apiKey) ?? 0) + 1);
	}
	return counts;
}

/** Asserts new sessions land on `preferred` and never on any `excluded` account. */
async function expectPrefers(preferred: string, excluded: string[], options?: SelectionOptions): Promise<void> {
	const counts = await selectionCounts(options);
	expect(counts.get(`api-${preferred}`) ?? 0).toBeGreaterThan(0);
	for (const accountId of excluded) expect(counts.get(`api-${accountId}`) ?? 0).toBe(0);
}

async function selectedAccount(sessionId: string | undefined, modelId?: string, storage = authStorage) {
	const apiKey = await storage.keys.get(CODEX, sessionId, modelId === undefined ? undefined : { modelId });
	if (!apiKey) throw new Error("expected a Codex credential");
	return apiKey.replace(/^api-/, "");
}

/** Finds a session whose fresh selection lands on `accountId`. */
async function sessionOn(accountId: string, storage = authStorage, modelId?: string): Promise<string> {
	for (let index = 0; index < 100; index += 1) {
		const sessionId = `session-on-${accountId}-${index}`;
		if ((await selectedAccount(sessionId, modelId, storage)) === accountId) return sessionId;
	}
	throw new Error(`expected a session selecting ${accountId}`);
}

function putBlock(credentialId: number, blockScope: string, blockedUntilMs = Date.now() + 6 * DAY_MS): number {
	store.upsertCredentialBlock({ credentialId, providerKey: CODEX_KEY, blockScope, blockedUntilMs });
	return blockedUntilMs;
}

function blockOf(credentialId: number, blockScope: string): number | undefined {
	return store.getCredentialBlock(credentialId, CODEX_KEY, blockScope);
}

/** Ages every block row past the fresh-block guard so usage reconciliation may heal it. */
function staleBlocks(): void {
	ageCredentialBlockRows();
	store.cleanExpiredCredentialBlocks(Date.now() + STALE_BLOCK_GUARD_MS);
}

function mockClock(): { advance(offsetMs: number): void } {
	const base = Date.now();
	let offset = 0;
	vi.spyOn(Date, "now").mockImplementation(() => base + offset);
	return {
		advance(offsetMs) {
			offset = offsetMs;
		},
	};
}

beforeEach(() => {
	db = new Database(":memory:");
	store = new SqliteAuthCredentialStore(db);
	makeStorage();
	usageByAccount.clear();
	vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
		const credential = credentials[provider] as OAuthCredentials | undefined;
		if (!credential?.accountId) return null;
		return { apiKey: `api-${credential.accountId}`, newCredentials: credential };
	});
});

afterEach(async () => {
	vi.restoreAllMocks();
	store.close();
	if (tempDir) {
		await removeWithRetries(tempDir);
		tempDir = "";
	}
});

describe("AuthStorage codex oauth ranking", () => {
	test("prefers near-reset weekly account over lower-used far-reset account", async () => {
		await codexPool({
			"acct-near": [
				[0.4, 10 * MIN],
				[0.92, 15 * MIN],
			],
			"acct-far": [
				[0.3, 40 * MIN],
				[0.55, 6 * DAY_MS],
			],
		});
		await expectPrefers("acct-near", ["acct-far"]);
	});

	test("account priority overrides reset-aware ranking and ignores policies for absent accounts", async () => {
		makeStorage({
			accountPolicies: [
				{ provider: CODEX, account: { email: "revoked@example.com" }, priority: 1000 },
				{ provider: CODEX, account: { email: "preferred@example.com" }, priority: 100 },
				{ provider: CODEX, account: { email: "urgent@example.com" }, priority: 10 },
			],
		});
		await codexPool({
			"acct-preferred": [
				[0.2, HOUR_MS],
				[0.8, 6 * DAY_MS],
			],
			"acct-urgent": [
				[0.2, HOUR_MS],
				[0.2, HOUR_MS],
			],
		});
		await expectPrefers("acct-preferred", ["acct-urgent"]);
		expect(authStorage.oauth.policy(CODEX, { email: "revoked@example.com" })?.priority).toBe(1000);
	});

	test("account reserve protects a preferred account while an eligible sibling remains", async () => {
		makeStorage({
			accountPolicies: [
				{ provider: CODEX, account: { email: "protected@example.com" }, priority: 100, reservePct: 50 },
				{ provider: CODEX, account: { email: "drain@example.com" }, priority: 10, reservePct: 10 },
			],
		});
		const usage: CodexUsage = [
			[0.2, HOUR_MS],
			[0.6, 6 * DAY_MS],
		];
		await codexPool({ "acct-protected": usage, "acct-drain": usage });

		await expectPrefers("acct-drain", ["acct-protected"]);
		const health = await authStorage.health.model(CODEX, { reserveFraction: 0.1 });
		expect(health.accounts.map(account => account.state)).toEqual(["reserve", "healthy"]);
		expect(health.state).toBe("healthy");
	});

	test.each([
		{ usedFraction: 0.7, inReserve: true },
		{ usedFraction: 0.69, inReserve: false },
	])(
		"treats $usedFraction used against a 30% reserve as inReserve=$inReserve",
		async ({ usedFraction, inReserve }) => {
			makeStorage({
				accountPolicies: [
					{ provider: CODEX, account: { email: "protected@example.com" }, priority: 100, reservePct: 30 },
					{ provider: CODEX, account: { email: "drain@example.com" }, priority: 10, reservePct: 0 },
				],
			});
			await codexPool({
				"acct-protected": [
					[0.1, HOUR_MS],
					[usedFraction, WEEK_MS],
				],
				"acct-drain": [
					[0.1, HOUR_MS],
					[0.5, WEEK_MS],
				],
			});

			if (inReserve) await expectPrefers("acct-drain", ["acct-protected"]);
			else await expectPrefers("acct-protected", ["acct-drain"]);
			const health = await authStorage.health.model(CODEX, { reserveFraction: 0 });
			expect(health.accounts.map(account => account.state)).toEqual([inReserve ? "reserve" : "healthy", "healthy"]);
		},
	);

	test("applies the global reserve fallback to unconfigured siblings", async () => {
		makeStorage({
			defaultReservePct: 10,
			accountPolicies: [
				{ provider: CODEX, account: { accountId: "acct-protected" }, priority: 100, reservePct: 50 },
			],
		});
		await codexPool({
			"acct-protected": [
				[0.2, HOUR_MS],
				[0.6, WEEK_MS],
			],
			"acct-default": [
				[0.2, HOUR_MS],
				[0.95, WEEK_MS],
			],
		});
		await expectPrefers("acct-protected", ["acct-default"]);
	});

	test("matches account selectors conjunctively and exposes the configured policy", async () => {
		const team = { email: "shared@example.com", accountId: "acct-team", orgId: "org-team" };
		const personal = { email: "shared@example.com", accountId: "acct-personal", orgId: "org-personal" };
		makeStorage({
			accountPolicies: [
				{ provider: CODEX, account: team, priority: 42, reservePct: 25 },
				{ provider: CODEX, account: personal, priority: 7 },
			],
		});
		await addAccounts([oauth("acct-team", team), oauth("acct-personal", personal)]);

		expect(authStorage.oauth.policy(CODEX, team)).toEqual({
			provider: CODEX,
			account: team,
			priority: 42,
			reservePct: 25,
		});
		expect(authStorage.oauth.policy(CODEX, { ...team, orgId: "org-personal" })).toBeUndefined();
	});

	test("accepts selectors for absent accounts and rejects selectors matching multiple accounts", async () => {
		authStorage = new AuthStorage(store, {
			accountPolicies: [{ provider: CODEX, account: { email: "missing@example.com" }, priority: 1 }],
		});
		await addAccounts(["acct-a", "acct-b"]);
		expect(store.listAuthCredentials(CODEX)).toHaveLength(2);

		authStorage = new AuthStorage(store, {
			accountPolicies: [{ provider: CODEX, account: { email: "shared@example.com" }, priority: 1 }],
		});
		await expect(
			addAccounts([
				oauth("acct-team", { email: "shared@example.com", orgId: "org-team" }),
				oauth("acct-personal", { email: "shared@example.com", orgId: "org-personal" }),
			]),
		).rejects.toThrow("matches 2 stored OAuth accounts");
	});

	test.each([
		["prospective pool before login upsert persistence", false],
		["pool returned by a remote upsert before installing it", true],
	])("validates the %s", async (_label, concurrentUpsert) => {
		const provider = concurrentUpsert ? "unit-account-policy-returned-upsert" : "unit-account-policy-upsert";
		const sourceId = `${provider}-test`;
		const shared = (accountId: string) =>
			credential(accountId, { email: "shared@example.com", orgId: accountId.replace("acct-", "org-") });
		authStorage = new AuthStorage(store, {
			accountPolicies: [{ provider, account: { email: "shared@example.com" }, priority: 1 }],
		});
		await authStorage.credentials.set(provider, [{ type: "oauth", ...shared("acct-existing") }]);
		if (concurrentUpsert) {
			const [existing] = store.listAuthCredentials(provider);
			if (!existing) throw new Error("expected existing credential");
			store.upsertAuthCredential = async () => [
				existing,
				{ ...existing, id: existing.id + 1, credential: { type: "oauth", ...shared("acct-concurrent") } },
			];
		}
		oauthUtils.registerOAuthProvider({
			id: provider,
			name: "Account Policy Upsert Test",
			sourceId,
			login: async () => shared(concurrentUpsert ? "acct-existing" : "acct-incoming"),
			refreshToken: async credential => credential,
		});
		try {
			await expect(
				authStorage.oauth.login(provider, { onAuth: () => {}, onPrompt: async () => "" }),
			).rejects.toThrow("matches 2 stored OAuth accounts");
			expect(authStorage.oauth.accounts(provider)).toHaveLength(1);
			if (!concurrentUpsert) expect(store.listAuthCredentials(provider)).toHaveLength(1);
		} finally {
			oauthUtils.unregisterOAuthProviders(sourceId);
		}
	});

	test("removes a selector's sole match and leaves the policy inert", async () => {
		authStorage = new AuthStorage(store, {
			accountPolicies: [{ provider: CODEX, account: { accountId: "acct-required" }, priority: 1 }],
		});
		const ids = await addAccounts(["acct-required", "acct-sibling"]);

		expect(await authStorage.credentials.removeById(CODEX, ids["acct-required"])).toBe(true);
		expect(store.listAuthCredentials(CODEX)).toHaveLength(1);
		expect(await authStorage.keys.get(CODEX, "inert-policy-after-removal")).toBe("api-acct-sibling");
		expect(await authStorage.credentials.removeById(CODEX, ids["acct-sibling"])).toBe(true);
		expect(store.listAuthCredentials(CODEX)).toHaveLength(0);
	});

	test("falls back to a sibling after a definitive failure disables the policy's account", async () => {
		makeStorage({ accountPolicies: [{ provider: CODEX, account: { accountId: "acct-required" }, priority: 100 }] });
		await addAccounts(["acct-required", "acct-sibling"]);
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (_provider, credentials) => {
			const credential = credentials[CODEX] as OAuthCredentials;
			if (credential.accountId === "acct-required") throw new Error("invalid_grant");
			return { apiKey: `api-${credential.accountId}`, newCredentials: credential };
		});

		expect(await authStorage.keys.get(CODEX, "definitive-policy-disable")).toBe("api-acct-sibling");
		expect(await authStorage.keys.get(CODEX, "definitive-policy-disable-retry")).toBe("api-acct-sibling");
		expect(
			store
				.listAuthCredentials(CODEX)
				.map(row => (row.credential.type === "oauth" ? row.credential.accountId : undefined)),
		).toEqual(["acct-sibling"]);
		expect((await authStorage.credentials.listDisabled(CODEX)).map(row => row.accountId)).toContain("acct-required");
	});

	test("accepts reserve policies whose usage provider registers after storage construction", async () => {
		makeStorage({
			usageProviderResolver: () => undefined,
			accountPolicies: [{ provider: CODEX, account: { accountId: "acct-runtime" }, reservePct: 20 }],
		});
		await addAccounts(["acct-runtime"]);

		await expect(authStorage.keys.get(CODEX, "before-runtime-usage")).rejects.toThrow(
			"reservePct requires a usage provider",
		);
		authStorage.usage.setProvider(CODEX, codexUsageProvider);
		await expect(authStorage.keys.get(CODEX, "after-runtime-usage")).resolves.toBe("api-acct-runtime");
	});

	test("requires a base selector identity", () => {
		expect(
			() =>
				new AuthStorage(store, {
					accountPolicies: [{ provider: CODEX, account: { orgId: "org-only" }, priority: 1 }],
				}),
		).toThrow("must include at least one of email, accountId, or projectId");
		expect(
			() =>
				new AuthStorage(store, {
					accountPolicies: [{ provider: ` ${CODEX}`, account: { email: "account@example.com" }, priority: 1 }],
				}),
		).toThrow("without surrounding whitespace");
	});

	test("keeps hot-window safety ahead of configured priority but not a failed usage fetch", async () => {
		makeStorage({
			accountPolicies: [
				{ provider: CODEX, account: { email: "hot@example.com" }, priority: 300 },
				{ provider: CODEX, account: { email: "unknown@example.com" }, priority: 200 },
				{ provider: CODEX, account: { email: "safe@example.com" }, priority: 10 },
			],
		});
		await codexPool({
			"acct-hot": [
				[0.9, HOUR_MS],
				[0.1, WEEK_MS],
			],
			"acct-unknown": null,
			"acct-safe": [
				[0.2, HOUR_MS],
				[0.5, WEEK_MS],
			],
		});
		await expectPrefers("acct-unknown", ["acct-hot", "acct-safe"]);
	});

	test("prefers a measured account over a failed usage fetch at equal configured priority", async () => {
		makeStorage({
			accountPolicies: [
				{ provider: CODEX, account: { email: "unknown@example.com" }, priority: 10 },
				{ provider: CODEX, account: { email: "measured@example.com" }, priority: 10 },
			],
		});
		await codexPool({
			"acct-unknown": null,
			"acct-measured": [
				[0.2, HOUR_MS],
				[0.5, WEEK_MS],
			],
		});
		await expectPrefers("acct-measured", ["acct-unknown"]);
	});

	test("applies deterministic priority without a usage ranking strategy", async () => {
		authStorage = new AuthStorage(store, {
			rankingStrategyResolver: () => undefined,
			accountPolicies: [
				{ provider: CODEX, account: { accountId: "acct-preferred" }, priority: 10 },
				{ provider: CODEX, account: { accountId: "acct-other" }, priority: 1 },
			],
		});
		await addAccounts(["acct-other", "acct-preferred"]);
		await expectPrefers("acct-preferred", ["acct-other"]);
	});

	test("reports reserve health for usage-capable OAuth without a ranking strategy", async () => {
		makeStorage({ rankingStrategyResolver: () => undefined });
		await codexPool({
			"acct-health": [
				[0.2, HOUR_MS],
				[0.95, WEEK_MS],
			],
		});

		const health = await authStorage.health.model(CODEX, { reserveFraction: 0.1 });
		expect(health.state).toBe("reserve");
		expect(health.accounts[0]?.state).toBe("reserve");
		expect(health.accounts[0]?.remainingFraction).toBeCloseTo(0.05);
	});

	test("evicts an automatic warm pin only after confirming sibling reserve health", async () => {
		makeStorage({ accountPolicies: [{ provider: CODEX, account: { accountId: "acct-protected" }, priority: 100 }] });
		await addAccounts(["acct-protected", "acct-sibling"]);
		const clock = mockClock();
		const setUsage = (protectedUsed: number, siblingUsed: number) => {
			setCodexUsage("acct-protected", [protectedUsed, HOUR_MS], [protectedUsed, WEEK_MS]);
			setCodexUsage("acct-sibling", [siblingUsed, HOUR_MS], [siblingUsed, WEEK_MS]);
		};
		setUsage(0.2, 0.2);
		expect(await authStorage.keys.get(CODEX, "automatic-reserve-pin")).toBe("api-acct-protected");

		// Protected enters reserve, but the sibling's health is unknown: keep the pin.
		clock.advance(10 * MIN);
		setUsage(0.95, 0.2);
		usageByAccount.delete("acct-sibling");
		await authStorage.usage.invalidate(CODEX);
		expect(await authStorage.keys.get(CODEX, "automatic-reserve-pin")).toBe("api-acct-protected");

		clock.advance(20 * MIN);
		setUsage(0.95, 0.2);
		await authStorage.usage.invalidate(CODEX);
		expect(await authStorage.keys.get(CODEX, "automatic-reserve-pin")).toBe("api-acct-sibling");
	});

	test("keeps an automatic warm pin when the measured healthy sibling fails refresh preflight", async () => {
		const clock = mockClock();
		makeStorage({ accountPolicies: [{ provider: CODEX, account: { accountId: "acct-protected" }, priority: 100 }] });
		await addAccounts(["acct-protected", oauth("acct-measured", { expires: Date.now() + 5 * MIN }), "acct-unknown"]);
		setCodexUsage("acct-protected", [0.2, HOUR_MS], [0.2, WEEK_MS]);
		setCodexUsage("acct-measured", [0.2, HOUR_MS], [0.2, WEEK_MS]);
		expect(await authStorage.keys.get(CODEX, "preflight-reserve-pin")).toBe("api-acct-protected");

		clock.advance(10 * MIN);
		setCodexUsage("acct-protected", [0.95, HOUR_MS], [0.95, WEEK_MS]);
		await authStorage.usage.invalidate(CODEX);
		const refreshOAuthToken = vi
			.spyOn(oauthUtils, "refreshOAuthToken")
			.mockRejectedValue(new Error("temporary refresh failure"));
		expect(await authStorage.keys.get(CODEX, "preflight-reserve-pin")).toBe("api-acct-protected");

		clock.advance(20 * MIN);
		refreshOAuthToken.mockImplementation(async (_provider, credential) => ({
			...credential,
			access: `refreshed-${credential.accountId}`,
			expires: Date.now() + HOUR_MS,
		}));
		await authStorage.usage.invalidate(CODEX);
		expect(await authStorage.keys.get(CODEX, "preflight-reserve-pin")).toBe("api-acct-measured");
	});

	test("keeps an explicit user pin authoritative over reserve", async () => {
		makeStorage({ accountPolicies: [{ provider: CODEX, account: { accountId: "acct-protected" }, reservePct: 50 }] });
		const ids = await codexPool({
			"acct-protected": [
				[0.7, HOUR_MS],
				[0.7, WEEK_MS],
			],
			"acct-sibling": [
				[0.2, HOUR_MS],
				[0.2, WEEK_MS],
			],
		});
		expect(authStorage.sessions.pin(CODEX, "explicit-reserve-pin", ids["acct-protected"])).toBe(true);
		expect(await authStorage.keys.get(CODEX, "explicit-reserve-pin")).toBe("api-acct-protected");
	});

	test("routes to an explicit pin before an earlier-unblocking sibling once every account is blocked", async () => {
		const ids = await addAccounts(["acct-a", "acct-b"]);
		const sessionId = "blocked-explicit-pin";
		await authStorage.limits.markReached(CODEX, sessionId, {
			credentialId: ids["acct-b"],
			retryAfterMs: 4 * HOUR_MS,
		});
		expect(authStorage.sessions.pin(CODEX, sessionId, ids["acct-b"])).toBe(true);
		// An unblocked sibling still wins over a blocked pin.
		expect(await authStorage.keys.get(CODEX, sessionId)).toBe("api-acct-a");

		await authStorage.limits.markReached(CODEX, sessionId, { credentialId: ids["acct-a"], retryAfterMs: HOUR_MS });
		expect(authStorage.sessions.pin(CODEX, sessionId, ids["acct-b"])).toBe(true);
		expect(await authStorage.keys.get(CODEX, sessionId)).toBe("api-acct-b");
	});

	/** Blocks both accounts (A unblocks first) and pins the session to B. */
	async function pinBlockedB(sessionId: string): Promise<void> {
		const ids = await addAccounts(["acct-a", "acct-b"]);
		await authStorage.limits.markReached(CODEX, sessionId, { credentialId: ids["acct-a"], retryAfterMs: HOUR_MS });
		await authStorage.limits.markReached(CODEX, sessionId, {
			credentialId: ids["acct-b"],
			retryAfterMs: 4 * HOUR_MS,
		});
		expect(authStorage.sessions.pin(CODEX, sessionId, ids["acct-b"])).toBe(true);
	}

	test("retains the pinned row when the first preflight reload reorders later candidates", async () => {
		await pinBlockedB("first-preflight-reorder");
		// The first preflight callback reloads B,A before the next callback
		// reads its original index, but the pinned row remains B.
		const list = store.listAuthCredentials.bind(store);
		vi.spyOn(store, "listAuthCredentials").mockImplementation(provider => list(provider).reverse());
		expect(await authStorage.keys.get(CODEX, "first-preflight-reorder")).toBe("api-acct-b");
	});

	test("keeps an explicit blocked pin when concurrent preflight reorders the pool", async () => {
		const storage = authStorage;
		await pinBlockedB("reordered-explicit-pin");
		for (const row of store.listAuthCredentials(CODEX)) {
			if (row.credential.type === "oauth") {
				store.updateAuthCredential(row.id, { ...row.credential, expires: Date.now() + 30_000 });
			}
		}
		await storage.credentials.reload();

		// Peer order changes while both preflight refreshes are awaiting; each
		// candidate rebinds by stored row id rather than its old pool position.
		const list = store.listAuthCredentials.bind(store);
		let reordered = false;
		vi.spyOn(store, "listAuthCredentials").mockImplementation(provider => {
			const rows = list(provider);
			return reordered ? rows.reverse() : rows;
		});
		const preflight = Promise.withResolvers<void>();
		let refreshes = 0;
		vi.spyOn(OAuthRefresher.prototype, "refresh").mockImplementation(async (_provider, credential) => {
			if (++refreshes === 2) {
				reordered = true;
				await storage.credentials.reload();
				preflight.resolve();
			}
			await preflight.promise;
			return { ...credential, expires: Date.now() + WEEK_MS };
		});

		expect(await storage.keys.get(CODEX, "reordered-explicit-pin")).toBe("api-acct-b");
	});

	test("keeps a lone reserve account usable when usage is unknown", async () => {
		makeStorage({ accountPolicies: [{ provider: CODEX, account: { accountId: "acct-only" }, reservePct: 90 }] });
		await addAccounts(["acct-only"]);
		expect(await authStorage.keys.get(CODEX, "single-unknown-reserve")).toBe("api-acct-only");
	});

	test("keeps a Codex session pinned after >1h idle", async () => {
		await addAccounts(["acct-pinned", "acct-sibling"]);
		const clock = mockClock();
		const setUsage = (pinnedPrimary: number, siblingPrimary: number) => {
			setCodexUsage("acct-pinned", [pinnedPrimary, HOUR_MS], [0.5, 5 * DAY_MS]);
			setCodexUsage("acct-sibling", [siblingPrimary, HOUR_MS], [0.5, 5 * DAY_MS]);
		};
		setUsage(0.2, 0.9);
		expect(await authStorage.keys.get(CODEX, "codex-idle-boundary")).toBe("api-acct-pinned");

		// Codex long retention can preserve a prompt cache for 24h, so the
		// Anthropic-specific 1h gate must not re-rank this still-usable pin.
		setUsage(0.9, 0.2);
		clock.advance(2 * HOUR_MS);
		expect(await authStorage.keys.get(CODEX, "codex-idle-boundary")).toBe("api-acct-pinned");
	});

	test("prefers fresh 5h ticker account at 0% usage", async () => {
		await codexPool({
			"acct-zero": [[0, FIVE_HOUR_MS], [0.8, 2 * HOUR_MS], { primaryWindow: WINDOW_5H }],
			"acct-progress": [[0.05, 4 * HOUR_MS], [0.1, 6 * DAY_MS], { primaryWindow: WINDOW_5H }],
		});
		await expectPrefers("acct-zero", ["acct-progress"]);
	});

	test("preserves the uncapped-Pro priority signal when only the secondary window is reported", async () => {
		await codexPool({
			"acct-uncapped-pro": null,
			"acct-capped": [
				[0, HOUR_MS],
				[0.5, WEEK_MS],
			],
		});
		const uncapped = codexReport("acct-uncapped-pro", [0, FIVE_HOUR_MS], [0.9, WEEK_MS], HEALTHY_PRO);
		uncapped.limits = uncapped.limits.filter(limit => limit.id !== "openai-codex:primary");
		usageByAccount.set("acct-uncapped-pro", uncapped);

		await expectPrefers("acct-uncapped-pro", ["acct-capped"]);
	});

	test.each([
		["prefers the earlier weekly reset despite 85% usage", WINDOW_7D, 20, 57, "acct-near", "acct-far"],
		["demotes a 5-hour window at 85% usage despite its earlier reset", WINDOW_5H, 1, 4, "acct-far", "acct-near"],
	] as const)(
		"%s when Codex reports a single primary-slot meter",
		async (_behavior, primaryWindow, nearResetHours, farResetHours, preferred, fallback) => {
			await addAccounts(["acct-near", "acct-far"]);
			for (const [accountId, usedFraction, resetHours] of [
				["acct-near", 0.85, nearResetHours],
				["acct-far", 0.8, farResetHours],
			] as const) {
				const report = codexReport(accountId, [usedFraction, resetHours * HOUR_MS], [0, WEEK_MS], {
					primaryWindow,
				});
				report.limits = report.limits.filter(limit => limit.id === "openai-codex:primary");
				usageByAccount.set(accountId, report);
			}
			await expectPrefers(preferred, [fallback]);
		},
	);

	test("does not boost incomplete or differently-scoped Codex usage over measured quota", async () => {
		await codexPool({
			"acct-status": null,
			"acct-chat": [
				[0.8, HOUR_MS],
				[0.8, WEEK_MS],
			],
			"acct-chat-only": null,
			"acct-spark": null,
		});
		usageByAccount.set("acct-status", {
			provider: CODEX,
			fetchedAt: Date.now(),
			limits: [],
			metadata: { accountId: "acct-status", allowed: true, limitReached: false },
		});
		const sparkOnly = (accountId: string, used: number) => {
			const report = withSpark(codexReport(accountId, [used, HOUR_MS], [used, WEEK_MS]), used, used);
			report.limits = report.limits.filter(limit => limit.id.includes(":spark:"));
			usageByAccount.set(accountId, report);
		};
		sparkOnly("acct-spark", 0.1);
		sparkOnly("acct-chat-only", 0.9);

		await expectPrefers("acct-chat", ["acct-status", "acct-spark", "acct-chat-only"]);
		await expectPrefers("acct-spark", ["acct-chat-only"], { modelId: SPARK });
	});

	test("does not treat a secondary-only Spark report as an uncapped primary meter", async () => {
		await addAccounts(["acct-incomplete", "acct-measured"]);
		const incomplete = withSpark(codexReport("acct-incomplete", [0.9, HOUR_MS], [0.9, WEEK_MS]), 0.9, 0.9);
		incomplete.limits = incomplete.limits.filter(limit => limit.id === "openai-codex:spark:secondary");
		usageByAccount.set("acct-incomplete", incomplete);
		usageByAccount.set(
			"acct-measured",
			withSpark(codexReport("acct-measured", [0.1, HOUR_MS], [0.1, WEEK_MS]), 0.1, 0.1),
		);

		await expectPrefers("acct-measured", ["acct-incomplete"], { modelId: SPARK });
	});

	test("skips exhausted weekly account even when reset is near", async () => {
		await codexPool({
			"acct-exhausted": [
				[1, 5 * MIN],
				[1, 5 * MIN],
			],
			"acct-healthy": [
				[0.5, 20 * MIN],
				[0.4, 3 * DAY_MS],
			],
		});
		expect(await authStorage.keys.get(CODEX, "session-exhausted")).toBe("api-acct-healthy");
	});

	test("selects an explicitly allowed 100% Team account over a rejected exhausted sibling", async () => {
		await codexPool({
			"acct-exhausted": [
				[1, 3 * DAY_MS],
				[1, 3 * DAY_MS],
				{ allowed: false, limitReached: true, planType: "prolite" },
			],
			"acct-team": null,
		});
		const team = codexReport("acct-team", [0.2, HOUR_MS], [1, 6 * DAY_MS], {
			allowed: true,
			limitReached: false,
			planType: "team",
		});
		const teamWeekly = team.limits.find(limit => limit.id === "openai-codex:secondary");
		if (!teamWeekly) throw new Error("expected Team weekly usage limit");
		teamWeekly.status = "warning";
		usageByAccount.set("acct-team", team);

		expect(await authStorage.keys.get(CODEX, "allowed-team-at-100-percent")).toBe("api-acct-team");
	});

	test("selects an open Pro Max account over a blocked Pro account, including when pinned", async () => {
		const ids = await addAccounts(["acct-pro", "acct-promax"]);
		const blocked = { allowed: false, limitReached: true, planType: "pro" };
		usageByAccount.set(
			"acct-pro",
			withSpark(codexReport("acct-pro", [1, 3 * DAY_MS], [1, 3 * DAY_MS], blocked), 1, 1),
		);
		const open = { allowed: true, limitReached: false, planType: "promax" };
		usageByAccount.set(
			"acct-promax",
			withSpark(codexReport("acct-promax", [0.2, HOUR_MS], [0.2, WEEK_MS], open), 0.2, 0.2),
		);

		expect(await selectedAccount("promax-over-blocked-pro", SPARK)).toBe("acct-promax");
		expect(await selectedAccount("promax-over-blocked-pro-paid", "gpt-6.1-terra")).toBe("acct-promax");
		expect(authStorage.sessions.pin(CODEX, "pinned-promax", ids["acct-promax"])).toBe(true);
		expect(await selectedAccount("pinned-promax", SPARK)).toBe("acct-promax");
	});

	test("temporarily blocks only the exhausted Codex OAuth credential after a quota 429", async () => {
		const usage: CodexUsage = [
			[0.1, HOUR_MS],
			[0.1, WEEK_MS],
		];
		await codexPool({ "acct-A": usage, "acct-B": usage });

		const sessionId = "session-codex-quota-429";
		const exhausted = await selectedAccount(sessionId);
		setCodexUsage(exhausted, [1, 5 * MIN], [1, 5 * MIN]);
		const markReached = vi.spyOn(authStorage.limits, "markReached");
		const result = await authStorage.limits.rotate(CODEX, sessionId, {
			error: Object.assign(new Error("insufficient_quota"), { status: 429 }),
		});

		expect(result.switched).toBe(true);
		expect(markReached).toHaveBeenCalledTimes(1);
		expect(await selectedAccount(sessionId)).toBe(exhausted === "acct-A" ? "acct-B" : "acct-A");
		const activeAccounts = (await authStorage.health.check()).map(result => result.accountId).sort();
		expect(activeAccounts).toEqual(["acct-A", "acct-B"]);
	});

	test("honors a persisted unscoped Codex block for Spark requests", async () => {
		const ids = await addAccounts(["acct-globally-blocked", "acct-sibling"]);
		putBlock(ids["acct-globally-blocked"], "", Date.now() + HOUR_MS);
		await expectPrefers("acct-sibling", ["acct-globally-blocked"], { samples: 20, modelId: SPARK });
	});

	function healthyProPool(...accountIds: string[]): Promise<Record<string, number>> {
		const accounts: Record<string, CodexUsage> = {};
		for (const accountId of accountIds) accounts[accountId] = [[0.2, HOUR_MS], [0.3, WEEK_MS], HEALTHY_PRO];
		return codexPool(accounts);
	}

	async function snapshotOf(
		client: AuthBrokerClient,
		sinceGeneration?: number,
	): Promise<{ snapshot: SnapshotResponse; generation: number }> {
		const result = await client.fetchSnapshot(
			sinceGeneration === undefined ? {} : { ifGenerationGt: sinceGeneration, waitMs: 1000 },
		);
		if (result.status !== 200) throw new Error("expected a broker snapshot");
		return result;
	}

	function snapshotBlocks(snapshot: SnapshotResponse, credentialId: number) {
		return (
			snapshot.credentials
				.find(entry => entry.id === credentialId)
				?.blocks?.filter(block => block.providerKey === CODEX_KEY) ?? []
		);
	}

	type RemoteClient = { remote: RemoteAuthCredentialStore; storage: AuthStorage };

	/** Serves `authStorage` through a local broker; remote stores opened via `remote` close with it. */
	async function withBroker(
		run: (broker: {
			client(): AuthBrokerClient;
			remote(client: AuthBrokerClient, snapshot: SnapshotResponse): Promise<RemoteClient>;
			legacySnapshot(): Promise<SnapshotResponse>;
		}) => Promise<void>,
	): Promise<void> {
		const token = "codex-broker-token";
		const handle = startAuthBroker({
			storage: authStorage,
			bind: "127.0.0.1:0",
			bearerTokens: [token],
			disableRefresher: true,
		});
		const closers: Array<{ close(): void }> = [];
		try {
			await run({
				client: () => new AuthBrokerClient({ url: handle.url, token }),
				async remote(client, initialSnapshot) {
					const remote = new RemoteAuthCredentialStore({ client, initialSnapshot, streamSnapshots: false });
					const storage = new AuthStorage(remote);
					closers.push(remote, storage);
					await storage.credentials.reload();
					return { remote, storage };
				},
				// A pre-meter-scope client: no capabilities header.
				async legacySnapshot() {
					const response = await fetch(`${handle.url}/v1/snapshot`, {
						headers: { Authorization: `Bearer ${token}` },
					});
					expect(response.status).toBe(200);
					return (await response.json()) as SnapshotResponse;
				},
			});
		} finally {
			for (const closer of closers.reverse()) closer.close();
			await handle.close();
		}
	}

	test("a healthy live Codex usage report clears a stale persisted block so the account is selectable again", async () => {
		const ids = await healthyProPool("acct-blocked", "acct-healthy");
		putBlock(ids["acct-blocked"], "shared");
		staleBlocks();
		const generationBeforeFetch = authStorage.credentials.generation;

		await authStorage.usage.reports();

		expect(blockOf(ids["acct-blocked"], "shared")).toBeUndefined();
		expect(authStorage.credentials.generation).toBeGreaterThan(generationBeforeFetch);
		await expectPrefers("acct-blocked", []);
	});

	test("does not heal a Codex block from an old healthy last-good report", async () => {
		const ids = await healthyProPool("acct-stale-report");
		putBlock(ids["acct-stale-report"], "chat");
		staleBlocks();
		usageByAccount.set("acct-stale-report", {
			...codexReport("acct-stale-report", [0.2, HOUR_MS], [0.3, WEEK_MS], HEALTHY_PRO),
			fetchedAt: Date.now() - HOUR_MS,
		});

		await authStorage.usage.reports();
		expect(blockOf(ids["acct-stale-report"], "chat")).toBeDefined();
	});

	test("re-evaluates a stale persisted Codex block during selection when the 5h window recovered", async () => {
		const usage: CodexUsage = [[0.2, 4 * HOUR_MS], [0.3, 6 * DAY_MS], { ...HEALTHY_PRO, primaryWindow: WINDOW_5H }];
		const ids = await codexPool({ "acct-recovered-blocked": usage, "acct-recovered-sibling": usage });
		putBlock(ids["acct-recovered-blocked"], "shared");
		staleBlocks();

		await expectPrefers("acct-recovered-blocked", []);
		expect(blockOf(ids["acct-recovered-blocked"], "shared")).toBeUndefined();
	});

	test("keeps a stale Codex block when the 5h window recovered but the 7d window remains exhausted", async () => {
		const options = { ...HEALTHY_PRO, primaryWindow: WINDOW_5H };
		const ids = await codexPool({
			"acct-secondary-exhausted": [[0.2, 4 * HOUR_MS], [1, 6 * DAY_MS], options],
			"acct-secondary-healthy": [[0.2, 4 * HOUR_MS], [0.3, 6 * DAY_MS], options],
		});
		const blockedId = ids["acct-secondary-exhausted"];
		const blockedUntilMs = putBlock(blockedId, "shared");

		await expectPrefers("acct-secondary-healthy", ["acct-secondary-exhausted"]);
		// The legacy shared block splits into per-meter blocks that stay in force.
		expect(blockOf(blockedId, "shared")).toBeUndefined();
		expect(blockOf(blockedId, "chat")).toBe(blockedUntilMs);
		expect(blockOf(blockedId, "spark")).toBe(blockedUntilMs);
	});

	test("keeps a fresh Codex usage-limit block when selection sees healthy usage", async () => {
		const ids = await healthyProPool("acct-fresh-blocked", "acct-fresh-healthy");
		const sessionId = await sessionOn("acct-fresh-blocked");

		const result = await authStorage.limits.markReached(CODEX, sessionId, { retryAfterMs: 6 * DAY_MS });
		expect(result.switched).toBe(true);
		expect(await selectedAccount(sessionId)).toBe("acct-fresh-healthy");
		expect(blockOf(ids["acct-fresh-blocked"], "chat")).toBeDefined();
	});

	test("protects a fresh Codex block after reopening SQLite storage", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-auth-codex-selection-"));
		const dbPath = path.join(tempDir, "agent.db");
		store.close();
		store = await SqliteAuthCredentialStore.open(dbPath);
		makeStorage();
		const ids = await healthyProPool("acct-reopened-blocked", "acct-reopened-healthy");
		const sessionId = "codex-reopened-fresh-block-initial";
		const blocked = await selectedAccount(sessionId);

		const result = await authStorage.limits.markReached(CODEX, sessionId, { retryAfterMs: 6 * DAY_MS });
		expect(result.switched).toBe(true);
		expect(blockOf(ids[blocked], "chat")).toBeDefined();

		authStorage.close();
		store = await SqliteAuthCredentialStore.open(dbPath);
		makeStorage();
		await authStorage.credentials.reload();
		expect(await selectedAccount("codex-reopened-fresh-block-sibling")).toBe(
			blocked === "acct-reopened-blocked" ? "acct-reopened-healthy" : "acct-reopened-blocked",
		);
		expect(blockOf(ids[blocked], "chat")).toBeDefined();
	});

	test("keeps broker-sourced fresh Codex block when sibling selection sees healthy usage", async () => {
		const ids = await healthyProPool("acct-broker-fresh-blocked", "acct-broker-fresh-healthy");
		const blockedId = ids["acct-broker-fresh-blocked"];
		await withBroker(async ({ client, remote }) => {
			const clientA = client();
			const clientB = client();
			const initial = await snapshotOf(clientB);
			const a = await remote(clientA, initial.snapshot);
			const b = await remote(clientB, initial.snapshot);
			const sessionId = await sessionOn("acct-broker-fresh-blocked", a.storage);

			const result = await a.storage.limits.markReached(CODEX, sessionId, { retryAfterMs: 6 * DAY_MS });
			expect(result.switched).toBe(true);
			await snapshotOf(clientB, initial.generation);
			await b.remote.refreshSnapshot();
			const expectBlocked = () => {
				expect(b.remote.getCredentialBlock(blockedId, CODEX_KEY, "chat")).toBeDefined();
				expect(blockOf(blockedId, "chat")).toBeDefined();
			};
			expectBlocked();
			expect(await selectedAccount("codex-broker-fresh-block-sibling", undefined, b.storage)).toBe(
				"acct-broker-fresh-healthy",
			);
			expectBlocked();
		});
	});

	test("refreshes broker-sourced Codex block protection when the same deadline is re-upserted", async () => {
		const ids = await healthyProPool("acct-broker-same-deadline-blocked", "acct-broker-same-deadline-healthy");
		const blockedId = ids["acct-broker-same-deadline-blocked"];
		await withBroker(async ({ client, remote }) => {
			const clientA = client();
			const clientB = client();
			const initial = await snapshotOf(clientB);
			const blockedUntilMs = Date.now() + 6 * DAY_MS;
			const upsert = () =>
				clientA.upsertCredentialBlock(blockedId, { providerKey: CODEX_KEY, blockScope: "chat", blockedUntilMs });
			const chatBlock = (snapshot: SnapshotResponse) =>
				snapshotBlocks(snapshot, blockedId).find(block => block.blockScope === "chat");
			await upsert();
			const initialUpdatedAtSec = Math.floor(Date.now() / 1000) - 1;
			db.prepare(
				"UPDATE auth_credential_blocks SET updated_at = ? WHERE credential_id = ? AND provider_key = ? AND block_scope = ?",
			).run(initialUpdatedAtSec, blockedId, CODEX_KEY, "chat");

			const withBlock = await snapshotOf(clientB, initial.generation);
			expect(chatBlock(withBlock.snapshot)).toMatchObject({
				blockedUntilMs,
				updatedAtMs: initialUpdatedAtSec * 1000,
			});
			const b = await remote(clientB, withBlock.snapshot);
			const expectBlocked = () => {
				expect(b.remote.getCredentialBlock(blockedId, CODEX_KEY, "chat")).toBe(blockedUntilMs);
				expect(blockOf(blockedId, "chat")).toBe(blockedUntilMs);
			};
			expectBlocked();

			b.remote.cleanExpiredCredentialBlocks(Date.now() + STALE_BLOCK_GUARD_MS);
			await upsert();
			await snapshotOf(clientB, withBlock.generation);
			await b.remote.refreshSnapshot();
			const refreshed = chatBlock(b.remote.snapshot);
			expect(refreshed?.blockedUntilMs).toBe(blockedUntilMs);
			expect(refreshed?.updatedAtMs).toBeGreaterThan(initialUpdatedAtSec * 1000);

			expect(await selectedAccount("codex-broker-same-deadline-sibling", undefined, b.storage)).toBe(
				"acct-broker-same-deadline-healthy",
			);
			expectBlocked();
		});
	});

	test("normalizes a legacy shared block posted by an older broker client", async () => {
		const ids = await addAccounts(["acct-broker-legacy"]);
		const credentialId = ids["acct-broker-legacy"];
		await withBroker(async ({ client, remote, legacySnapshot }) => {
			const brokerClient = client();
			const initial = await snapshotOf(brokerClient);
			const blockedUntilMs = Date.now() + WEEK_MS;
			const chat = codexReport("acct-broker-legacy", [0.06, FIVE_HOUR_MS], [0.09, WEEK_MS], HEALTHY_PRO);
			usageByAccount.set("acct-broker-legacy", withSpark(chat, 1, 1, { allowed: false, limitReached: true }));
			const scopes = (snapshot: SnapshotResponse) =>
				snapshotBlocks(snapshot, credentialId).map(block => [block.blockScope, block.blockedUntilMs]);

			await brokerClient.upsertCredentialBlock(credentialId, {
				providerKey: CODEX_KEY,
				blockScope: "shared",
				blockedUntilMs,
			});
			const result = await snapshotOf(brokerClient, initial.generation);
			expect(scopes(result.snapshot)).toEqual([
				["chat", blockedUntilMs],
				["spark", blockedUntilMs],
			]);
			const legacy = await legacySnapshot();
			expect(scopes(legacy)).toEqual([["shared", blockedUntilMs]]);
			const legacyStore = new RemoteAuthCredentialStore({
				client: brokerClient,
				initialSnapshot: legacy,
				streamSnapshots: false,
			});
			try {
				expect(legacyStore.getCredentialBlock(credentialId, CODEX_KEY, "shared")).toBe(blockedUntilMs);
			} finally {
				legacyStore.close();
			}
			expect(blockOf(credentialId, "shared")).toBeUndefined();
			expect(blockOf(credentialId, "chat")).toBe(blockedUntilMs);
			expect(blockOf(credentialId, "spark")).toBe(blockedUntilMs);

			staleBlocks();
			const { remote: remoteStore, storage } = await remote(brokerClient, result.snapshot);
			remoteStore.cleanExpiredCredentialBlocks(Date.now() + STALE_BLOCK_GUARD_MS);
			await storage.usage.reports();
			await remoteStore.refreshSnapshot();

			const health = await storage.health.model(CODEX, { modelId: "gpt-5.6-sol", reserveFraction: 0.1 });
			expect(health.state).toBe("healthy");
			expect(remoteStore.listCredentialBlocks([credentialId]).map(block => block.blockScope)).toEqual(["spark"]);
			expect(store.listCredentialBlocks([credentialId]).map(block => block.blockScope)).toEqual(["spark"]);
			// Legacy readers keep seeing the account blocked while any meter is.
			expect(scopes(await legacySnapshot())).toEqual([["shared", blockedUntilMs]]);
		});
	});

	test("protects fresh Codex blocks present in the initial broker snapshot from healthy selection reconciliation", async () => {
		const ids = await healthyProPool("acct-broker-initial-snapshot-blocked", "acct-broker-initial-snapshot-healthy");
		await withBroker(async ({ client, remote }) => {
			const clientA = client();
			const clientB = client();
			const initial = await snapshotOf(clientA);
			const a = await remote(clientA, initial.snapshot);
			const sessionId = "codex-broker-initial-snapshot-block";
			const blocked = await selectedAccount(sessionId, undefined, a.storage);
			const healthy =
				blocked === "acct-broker-initial-snapshot-blocked"
					? "acct-broker-initial-snapshot-healthy"
					: "acct-broker-initial-snapshot-blocked";
			const blockedId = ids[blocked];

			const result = await a.storage.limits.markReached(CODEX, sessionId, { retryAfterMs: 6 * DAY_MS });
			expect(result.switched).toBe(true);
			const withBlock = await snapshotOf(clientB, initial.generation);
			expect(snapshotBlocks(withBlock.snapshot, blockedId).some(block => block.blockScope === "chat")).toBe(true);
			expect(blockOf(blockedId, "chat")).toBeDefined();

			const b = await remote(clientB, withBlock.snapshot);
			expect(b.remote.getCredentialBlock(blockedId, CODEX_KEY, "chat")).toBeDefined();
			expect(await selectedAccount("codex-broker-initial-snapshot-sibling", undefined, b.storage)).toBe(healthy);
			expect(b.remote.getCredentialBlock(blockedId, CODEX_KEY, "chat")).toBeDefined();
			expect(blockOf(blockedId, "chat")).toBeDefined();
		});
	});

	test("an older in-flight healthy Codex usage report does not clear a newer usage-limit block", async () => {
		const ids = await healthyProPool("acct-race-blocked", "acct-race-healthy");
		const blockedId = ids["acct-race-blocked"];
		const blockedReport = usageByAccount.get("acct-race-blocked") ?? null;
		const sessionId = await sessionOn("acct-race-blocked");

		const inFlightBaseUrl = "https://codex-inflight-race.example";
		const inFlightStarted = Promise.withResolvers<void>();
		const inFlightUsage = Promise.withResolvers<UsageReport | null>();
		vi.spyOn(codexUsageProvider, "fetchUsage").mockImplementation(async params => {
			if (params.baseUrl === inFlightBaseUrl && params.credential.accountId === "acct-race-blocked") {
				inFlightStarted.resolve();
				return inFlightUsage.promise;
			}
			return fetchMappedUsage(params);
		});
		const inFlightReports = authStorage.usage.reports({
			baseUrlResolver: provider => (provider === CODEX ? inFlightBaseUrl : undefined),
		});
		await inFlightStarted.promise;
		expect(blockOf(blockedId, "chat")).toBeUndefined();

		const result = await authStorage.limits.markReached(CODEX, sessionId, { retryAfterMs: 6 * DAY_MS });
		expect(result.switched).toBe(true);
		expect(blockOf(blockedId, "chat")).toBeDefined();

		inFlightUsage.resolve(blockedReport);
		await inFlightReports;
		expect(blockOf(blockedId, "chat")).toBeDefined();
	});

	test("broker-sourced healthy Codex usage clears remote gateway backoff", async () => {
		const ids = await healthyProPool("acct-broker-blocked", "acct-broker-healthy");
		const blockedId = ids["acct-broker-blocked"];
		putBlock(blockedId, "chat");
		staleBlocks();
		await withBroker(async ({ client, remote }) => {
			const brokerClient = client();
			const { remote: remoteStore, storage } = await remote(brokerClient, (await snapshotOf(brokerClient)).snapshot);
			expect(remoteStore.getCredentialBlock(blockedId, CODEX_KEY, "chat")).toBeDefined();
			expect(blockOf(blockedId, "chat")).toBeDefined();
			remoteStore.cleanExpiredCredentialBlocks(Date.now() + STALE_BLOCK_GUARD_MS);

			await storage.usage.reports();
			// The broker heals its own store synchronously while serving /v1/usage,
			// but the client snapshot converges via the background long-poll. Pull
			// one explicit snapshot so the assertion doesn't race that poll.
			await remoteStore.refreshSnapshot();

			expect(remoteStore.getCredentialBlock(blockedId, CODEX_KEY, "chat")).toBeUndefined();
			expect(blockOf(blockedId, "chat")).toBeUndefined();
			expect(await selectedAccount("broker-codex-reconciled", undefined, storage)).toBe("acct-broker-blocked");
		});
	});

	test("an unhealthy live Codex usage report leaves a stale persisted block in place", async () => {
		const ids = await codexPool({
			"acct-blocked": [[0.2, HOUR_MS], [0.3, WEEK_MS], { ...HEALTHY_PRO, limitReached: true }],
			"acct-healthy": [[0.2, HOUR_MS], [0.3, WEEK_MS], HEALTHY_PRO],
		});
		const blockedId = ids["acct-blocked"];
		const blockedUntilMs = putBlock(blockedId, "shared");

		await authStorage.usage.reports();

		expect(blockOf(blockedId, "shared")).toBeUndefined();
		expect(blockOf(blockedId, "chat")).toBe(blockedUntilMs);
		expect(blockOf(blockedId, "spark")).toBe(blockedUntilMs);
	});

	test("falls back to earliest-unblocking account when all exhausted", async () => {
		await codexPool({
			"acct-soon": [
				[1, 5 * MIN],
				[1, 5 * MIN],
			],
			"acct-later": [
				[1, 30 * MIN],
				[1, 30 * MIN],
			],
		});
		expect(await authStorage.keys.get(CODEX, "session-all-exhausted")).toBe("api-acct-soon");
	});

	test("prefers discovered model accounts over a pinned Codex account, without filtering unmatched catalogs", async () => {
		const ids = await addAccounts(["account-A", "account-B"]);
		const discovered = (accountIds: string[]) => ({ modelId: "gpt-daybreak-blue-latest", accountIds });

		expect(authStorage.sessions.pin(CODEX, "daybreak-account-eligible", ids["account-A"])).toBe(true);
		expect(await authStorage.keys.get(CODEX, "daybreak-account-eligible")).toBe("api-account-A");
		expect(await authStorage.keys.get(CODEX, "daybreak-account-eligible", discovered(["account-B"]))).toBe(
			"api-account-B",
		);
		expect(authStorage.sessions.pin(CODEX, "daybreak-account-unmatched", ids["account-A"])).toBe(true);
		expect(await authStorage.keys.get(CODEX, "daybreak-account-unmatched", discovered(["unknown-account"]))).toBe(
			"api-account-A",
		);
	});

	/** A barely used account on `lowPlan` beside a busy account on `highPlan`. */
	function planPool(low: string, lowPlan: string, high: string, highPlan: string): Promise<Record<string, number>> {
		return codexPool({
			[low]: [[0.01, 30 * MIN], [0.01, 6 * DAY_MS], { planType: lowPlan }],
			[high]: [[0.8, 30 * MIN], [0.8, 6 * DAY_MS], { planType: highPlan }],
		});
	}

	test.each([
		["gpt-5.6-sol", "free", "plus"],
		["gpt-5.6-luna", "go", "business"],
		["gpt-5.6-sol-pro", "free", "team"],
	])("%s routes away from a less-used %s account to an eligible %s account", async (modelId, freePlan, paidPlan) => {
		await planPool("acct-free", freePlan, "acct-paid", paidPlan);
		expect(await selectedAccount(undefined, modelId)).toBe("acct-paid");
	});

	test.each([
		["gpt-5.6-terra", "free", "enterprise"],
		["gpt-5.6-terra-pro", "go", "pro"],
		// No account is confirmed paid, so Sol falls back to ordinary usage ranking.
		["gpt-5.6-sol", "go", "free"],
	])("%s keeps a less-used %s account in ordinary ranking ahead of %s", async (modelId, lowPlan, highPlan) => {
		await planPool("acct-low-usage", lowPlan, "acct-high-usage", highPlan);
		expect(await selectedAccount(undefined, modelId)).toBe("acct-low-usage");
	});

	test("keeps an eligible Codex session credential when usage headroom makes its sibling rank better", async () => {
		const clock = mockClock();
		const usage: CodexUsage = [[0.25, 30 * MIN], [0.25, 6 * DAY_MS], { planType: "business" }];
		await codexPool({ "acct-sticky-usage-a": usage, "acct-sticky-usage-b": usage });
		const sessionId = "codex-sticky-usage-rerank";
		const sticky = await selectedAccount(sessionId, "gpt-5.6-sol");
		const sibling = sticky === "acct-sticky-usage-a" ? "acct-sticky-usage-b" : "acct-sticky-usage-a";

		setCodexUsage(sticky, [0.85, 30 * MIN], [0.85, 6 * DAY_MS], { planType: "business" });
		setCodexUsage(sibling, [0.01, 30 * MIN], [0.01, 6 * DAY_MS], { planType: "business" });
		// Step past the usage-report TTL so the second resolve re-fetches the
		// inverted headroom instead of ranking on the cached first-resolve reports.
		clock.advance(10 * MIN);
		expect(await selectedAccount(sessionId, "gpt-5.6-sol")).toBe(sticky);
	});

	test("reranks a Terra session on a Go account when it switches to Sol", async () => {
		await planPool("acct-go", "go", "acct-business", "business");
		const terraSession = await sessionOn("acct-go", authStorage, "gpt-5.6-terra");
		expect(await selectedAccount(terraSession, "gpt-5.6-sol")).toBe("acct-business");
	});

	test.each([
		// Regression: with every plan-eligible account usage-blocked and an idle
		// free account present, resolution used to return no credential at all
		// because the last-resort fallback only fired when the top-ranked candidate
		// was blocked. The plan-fitting pass must yield the exhausted paid account.
		["an idle free account", [[0.05, 30 * MIN], [0.05, 6 * DAY_MS], { planType: "free" }]],
		// Production shape: every seat is blocked and the free seat resets soonest,
		// so the blocked pass must iterate past the plan-ineligible free seat.
		[
			"a sooner-resetting exhausted free account",
			[[1, 5 * MIN], [1, 5 * MIN], { planType: "free", limitReached: true }],
		],
	] satisfies [string, CodexUsage][])(
		"yields an exhausted paid account over %s for a paid-gated model",
		async (_label, freeUsage) => {
			await codexPool({
				"acct-free": freeUsage,
				"acct-paid": [[1, 2 * HOUR_MS], [1, 6 * DAY_MS], { planType: "plus", limitReached: true }],
			});
			expect(await selectedAccount("session-paid-gated-all-blocked", "gpt-5.6-sol")).toBe("acct-paid");
		},
	);

	test("prefers Pro accounts for codex spark models over Plus accounts", async () => {
		await codexPool({
			"acct-plus": [[0.05, 30 * MIN], [0.05, 6 * DAY_MS], { planType: "plus" }],
			"acct-pro": [[0.2, 30 * MIN], [0.2, 6 * DAY_MS], { planType: "pro" }],
		});
		expect(await selectedAccount("session-spark-prefers-pro", SPARK)).toBe("acct-pro");
	});

	test("ignores plan-ineligible headroom when reporting Spark model health", async () => {
		await addAccounts(["acct-free", "acct-pro"]);
		const free = codexReport("acct-free", [0.05, 30 * MIN], [0.05, 6 * DAY_MS], { planType: "free" });
		usageByAccount.set("acct-free", withSpark(free, 0.05, 0.05));
		const pro = codexReport("acct-pro", [1, 2 * HOUR_MS], [1, 6 * DAY_MS], { planType: "pro", limitReached: true });
		usageByAccount.set("acct-pro", withSpark(pro, 1, 1));

		const health = await authStorage.health.model(CODEX, { modelId: SPARK, reserveFraction: 0.1 });
		expect(health.state).toBe("depleted");
		expect(health.accounts).toHaveLength(1);
		expect(health.accounts[0]?.state).toBe("depleted");
	});

	test("reports an all-plan-ineligible Codex pool as depleted", async () => {
		await codexPool({
			"acct-free": [[0.05, 30 * MIN], [0.05, 6 * DAY_MS], { planType: "free" }],
			"acct-plus": [[0.05, 30 * MIN], [0.05, 6 * DAY_MS], { planType: "plus" }],
		});

		const paidHealth = await authStorage.health.model(CODEX, { modelId: "gpt-5.6-sol", reserveFraction: 0.1 });
		const proHealth = await authStorage.health.model(CODEX, { modelId: SPARK, reserveFraction: 0.1 });
		expect(paidHealth.state).toBe("healthy");
		expect(paidHealth.accounts).toHaveLength(1);
		expect(proHealth).toEqual({ state: "depleted", accounts: [] });
	});

	test.each([[["acct-plus"]], [["acct-plus-a", "acct-plus-b"]]])(
		"routes codex spark to Plus accounts %p when no Pro is connected",
		async accountIds => {
			const accounts: Record<string, CodexUsage> = {};
			for (const accountId of accountIds) {
				accounts[accountId] = [[0.05, 30 * MIN], [0.05, 6 * DAY_MS], { planType: "plus" }];
			}
			await codexPool(accounts);
			expect(accountIds).toContain(await selectedAccount("session-spark-plus", SPARK));
		},
	);

	test("times out slow usage ranking instead of blocking first account selection", async () => {
		const slowUsageProvider: UsageProvider = {
			id: CODEX,
			async fetchUsage(params) {
				const { promise, resolve } = Promise.withResolvers<UsageReport | null>();
				params.signal?.addEventListener("abort", () => resolve(null), { once: true });
				// 2s "would-block" fallback: if the per-request timeout fails to abort
				// the fetch, ranking blocks this long instead of the ~10ms timeout path.
				return Promise.race([promise, Bun.sleep(2_000).then(() => null)]);
			},
		};
		makeStorage({
			usageProviderResolver: provider => (provider === CODEX ? slowUsageProvider : undefined),
			usageRequestTimeoutMs: 10,
		});
		await addAccounts(["acct-first", "acct-second"]);

		const startedAt = Date.now();
		expect(await authStorage.keys.get(CODEX)).toBe("api-acct-first");
		// A 1s bound proves the 10ms timeout fired while absorbing CI jitter.
		expect(Date.now() - startedAt).toBeLessThan(1_000);
	});

	test("weights 3 accounts by weekly drain rate", async () => {
		await codexPool({
			"acct-fast": [
				[0.2, 30 * MIN],
				[0.7, 3 * DAY_MS],
			],
			"acct-medium": [
				[0.2, 30 * MIN],
				[0.3, 5 * DAY_MS],
			],
			"acct-slow": [
				[0.2, 30 * MIN],
				[0.1, 6 * DAY_MS],
			],
		});
		const counts = await selectionCounts();
		expect(counts.get("api-acct-slow") ?? 0).toBeGreaterThan(counts.get("api-acct-medium") ?? 0);
		expect(counts.get("api-acct-slow") ?? 0).toBeGreaterThan(counts.get("api-acct-fast") ?? 0);
	});

	test("handles usage fetch failure gracefully (null report)", async () => {
		await codexPool({
			"acct-null": null,
			"acct-known": [
				[0.2, 30 * MIN],
				[0.3, 5 * DAY_MS],
			],
		});
		await expectPrefers("acct-known", ["acct-null"], { samples: 300 });
	});

	test("exhausted response headers block the sticky account before the next request", async () => {
		const usage: CodexUsage = [
			[0.2, HOUR_MS],
			[0.3, 5 * DAY_MS],
		];
		await codexPool({ "acct-hdr-a": usage, "acct-hdr-b": usage });
		const sessionId = "hdr-sticky-session";
		const sticky = await selectedAccount(sessionId);

		const resetAt = (offsetMs: number) => String(Math.floor((Date.now() + offsetMs) / 1000));
		const healthyHeaders = {
			"x-codex-primary-used-percent": "20",
			"x-codex-primary-window-minutes": "300",
			"x-codex-primary-reset-at": resetAt(HOUR_MS),
			"x-codex-secondary-used-percent": "30",
			"x-codex-secondary-window-minutes": String(7 * 24 * 60),
			"x-codex-secondary-reset-at": resetAt(5 * DAY_MS),
		};
		expect(authStorage.usage.ingestHeaders(CODEX, healthyHeaders, { sessionId })).toBe(true);
		// Within the ingest throttle window a healthy snapshot is dropped...
		expect(authStorage.usage.ingestHeaders(CODEX, healthyHeaders, { sessionId })).toBe(false);
		// ...but an exhausted weekly window bypasses the throttle immediately.
		const exhaustedHeaders = { ...healthyHeaders, "x-codex-secondary-used-percent": "100" };
		expect(authStorage.usage.ingestHeaders(CODEX, exhaustedHeaders, { sessionId, responseStatus: 429 })).toBe(true);

		// The ingested snapshot blocks the sticky account without a wire 429.
		expect(await selectedAccount(sessionId)).toBe(sticky === "acct-hdr-a" ? "acct-hdr-b" : "acct-hdr-a");
	});

	test("refreshes expired oauth candidates in parallel before selection", async () => {
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (_provider, credentials) => {
			const credential = credentials[CODEX] as OAuthCredentials;
			const next =
				Date.now() >= credential.expires ? await oauthUtils.refreshOAuthToken(CODEX, credential) : credential;
			if (next.accountId === "acct-first" || next.accountId === "acct-second") return null;
			return { apiKey: next.access, newCredentials: next };
		});
		const allRefreshesStarted = Promise.withResolvers<void>();
		const releaseRefreshes = Promise.withResolvers<void>();
		let inFlight = 0;
		let maxConcurrent = 0;
		let started = 0;
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async (_provider, credential) => {
			started += 1;
			inFlight += 1;
			maxConcurrent = Math.max(maxConcurrent, inFlight);
			if (inFlight === 3) allRefreshesStarted.resolve();
			await releaseRefreshes.promise;
			inFlight -= 1;
			return { ...credential, access: `refreshed-${credential.accountId}`, expires: Date.now() + HOUR_MS };
		});
		const expires = Date.now() - HOUR_MS;
		await addAccounts(["acct-first", "acct-second", "acct-third"].map(accountId => oauth(accountId, { expires })));

		const apiKey = authStorage.keys.get(CODEX);
		await allRefreshesStarted.promise;
		releaseRefreshes.resolve();

		expect(await apiKey).toBe("refreshed-acct-third");
		expect(started).toBe(3);
		// Serial refreshes never overlap; the concurrency counter proves parallelism.
		expect(maxConcurrent).toBe(3);
	});

	test("skips expired access-token-only sticky credential and selects fresh sibling", async () => {
		const sessionId = "sticky-token-only-session";
		await codexPool({
			"acct-k12": [
				[0.3, 20 * MIN],
				[0.2, 5 * DAY_MS],
			],
		});
		expect(await authStorage.keys.get(CODEX, sessionId)).toBe("api-acct-k12");

		setCodexUsage("acct-k12", [1, FIVE_HOUR_MS], [0.17, WEEK_MS]);
		setCodexUsage("acct-plus", [0.2, FIVE_HOUR_MS], [0.74, WEEK_MS]);
		await addAccounts([oauth("acct-k12", { refresh: "", expires: Date.now() - 1_000 }), "acct-plus"]);
		expect(await authStorage.keys.get(CODEX, sessionId)).toBe("api-acct-plus");
	});

	test("ranks chat and Spark requests by their own usage windows", async () => {
		await addAccounts(["acct-chat-headroom", "acct-spark-headroom"]);
		const report = (accountId: string, chatUsed: number, sparkUsed: number) =>
			usageByAccount.set(
				accountId,
				withSpark(
					codexReport(accountId, [chatUsed, FIVE_HOUR_MS], [chatUsed, WEEK_MS], HEALTHY_PRO),
					sparkUsed,
					sparkUsed,
				),
			);
		report("acct-chat-headroom", 0.1, 0.9);
		report("acct-spark-headroom", 0.8, 0.2);

		expect(await selectedAccount(undefined, "gpt-5.3-codex")).toBe("acct-chat-headroom");
		expect(await selectedAccount(undefined, SPARK)).toBe("acct-spark-headroom");
	});

	test.each([
		["gpt-5.6-sol", [0.06, 0.09, true], [1, 1, false], "spark"],
		[SPARK, [1, 1, false], [0.06, 0.09, true], "chat"],
	] as const)(
		"reports %s healthy after splitting a legacy shared block when only its meter has headroom",
		async (
			modelId,
			[chatPrimary, chatWeekly, chatOpen],
			[sparkPrimary, sparkWeekly, sparkOpen],
			remainingBlockScope,
		) => {
			const ids = await addAccounts(["acct-legacy-meter"]);
			const credentialId = ids["acct-legacy-meter"];
			const blockedUntilMs = Date.now() + WEEK_MS;
			insertLegacyCodexSharedBlock(
				credentialId,
				blockedUntilMs,
				Math.floor((Date.now() - STALE_BLOCK_GUARD_MS) / 1000),
			);
			const chat = codexReport("acct-legacy-meter", [chatPrimary, FIVE_HOUR_MS], [chatWeekly, WEEK_MS], {
				allowed: chatOpen,
				limitReached: !chatOpen,
				planType: "pro",
			});
			usageByAccount.set(
				"acct-legacy-meter",
				withSpark(chat, sparkPrimary, sparkWeekly, { allowed: sparkOpen, limitReached: !sparkOpen }),
			);

			const health = await authStorage.health.model(CODEX, { modelId, reserveFraction: 0.1 });

			expect(health).toMatchObject({
				state: "healthy",
				accounts: [{ credentialId, credentialType: "oauth", state: "healthy" }],
			});
			expect(health.accounts[0]?.remainingFraction).toBeCloseTo(0.91, 10);
			expect(
				store.listCredentialBlocks([credentialId]).map(block => [block.blockScope, block.blockedUntilMs]),
			).toEqual([[remainingBlockScope, blockedUntilMs]]);
			expect(readCodexBlockRow(credentialId, "shared")).toBe(blockedUntilMs);
		},
	);

	test("deletes only the recovered persisted Codex meter block", async () => {
		const ids = await addAccounts(["acct-meter-recovery"]);
		const credentialId = ids["acct-meter-recovery"];
		const blockedUntilMs = putBlock(credentialId, "chat", Date.now() + WEEK_MS);
		putBlock(credentialId, "spark", blockedUntilMs);
		staleBlocks();
		const chat = codexReport("acct-meter-recovery", [0.2, FIVE_HOUR_MS], [0.2, WEEK_MS], HEALTHY_PRO);
		usageByAccount.set("acct-meter-recovery", withSpark(chat, 1, 1));

		await authStorage.usage.reports();
		expect(await selectedAccount("meter-recovery", "gpt-5.3-codex")).toBe("acct-meter-recovery");
		expect(blockOf(credentialId, "chat")).toBeUndefined();
		expect(blockOf(credentialId, "spark")).toBe(blockedUntilMs);
		expect(readCodexBlockRow(credentialId, "shared")).toBe(blockedUntilMs);
	});

	test("keeps a stale Spark block when live usage omits the Spark meter", async () => {
		const ids = await codexPool({ "acct-missing-spark": [[0.2, FIVE_HOUR_MS], [0.2, WEEK_MS], HEALTHY_PRO] });
		const credentialId = ids["acct-missing-spark"];
		const blockedUntilMs = putBlock(credentialId, "spark", Date.now() + WEEK_MS);
		staleBlocks();

		await authStorage.usage.reports();
		expect(blockOf(credentialId, "spark")).toBe(blockedUntilMs);
	});

	test("reconciles each meter against its own provider status", async () => {
		const ids = await addAccounts(["acct-meter-status"]);
		const credentialId = ids["acct-meter-status"];
		const blockedUntilMs = putBlock(credentialId, "chat", Date.now() + WEEK_MS);
		putBlock(credentialId, "spark", blockedUntilMs);
		staleBlocks();
		const chat = codexReport("acct-meter-status", [1, FIVE_HOUR_MS], [1, WEEK_MS], {
			allowed: false,
			limitReached: true,
			planType: "pro",
		});
		usageByAccount.set("acct-meter-status", withSpark(chat, 0.2, 0.2, { allowed: true, limitReached: false }));

		await authStorage.usage.reports();
		expect(blockOf(credentialId, "chat")).toBe(blockedUntilMs);
		expect(blockOf(credentialId, "spark")).toBeUndefined();
	});

	test("does not reselect a pinned Spark credential with a legacy shared block", async () => {
		const ids = await addAccounts(["acct-pinned-a", "acct-pinned-b"]);
		for (const accountId in ids) {
			const chat = codexReport(accountId, [0.2, FIVE_HOUR_MS], [0.2, WEEK_MS], HEALTHY_PRO);
			usageByAccount.set(accountId, withSpark(chat, 0.2, 0.2));
		}
		const sessionId = "spark-legacy-shared-pin";
		const pinned = await selectedAccount(sessionId, SPARK);
		putBlock(ids[pinned], "shared", Date.now() + WEEK_MS);

		expect(await selectedAccount(sessionId, SPARK)).toBe(
			pinned === "acct-pinned-a" ? "acct-pinned-b" : "acct-pinned-a",
		);
	});

	// Regression: a Pro account whose weekly plan window is spent keeps serving
	// requests off its credit balance, but `/wham/usage` reports only the plan
	// verdict (`allowed:false`/`limit_reached:true`/`used_percent:100`). Reading
	// that as exhaustion re-blocked a usable account on every ranking pass and
	// left an existing block unhealable until the weekly reset.
	async function creditPool(): Promise<Record<string, number>> {
		usageByAccount.set("acct-credits", await fetchCodexPlanExhaustedReport("acct-credits", CODEX_CREDIT_BALANCE));
		usageByAccount.set("acct-dry", await fetchCodexPlanExhaustedReport("acct-dry", CODEX_NO_BALANCE));
		return addAccounts(["acct-credits", "acct-dry"]);
	}

	test("keeps serving a credit-funded account whose plan window is spent", async () => {
		const ids = await creditPool();
		await expectPrefers("acct-credits", ["acct-dry"]);
		expect(readCodexBlockRow(ids["acct-credits"], "chat")).toBeUndefined();

		const sessionId = "codex-credit-overage-headers";
		expect(await authStorage.keys.get(CODEX, sessionId)).toBe("api-acct-credits");
		expect(authStorage.usage.ingestHeaders(CODEX, SPENT_WEEKLY_HEADERS, { sessionId, responseStatus: 200 })).toBe(
			true,
		);
		expect(await authStorage.keys.get(CODEX, sessionId)).toBe("api-acct-credits");
		expect(readCodexBlockRow(ids["acct-credits"], "chat")).toBeUndefined();
		// The genuinely drained sibling still gets blocked until its plan resets.
		expect(readCodexBlockRow(ids["acct-dry"], "chat")).toBe(2_000_500_000_000);
	});

	test("heals a stale block on a credit-funded account whose plan window is spent", async () => {
		const ids = await creditPool();
		// Written straight into SQLite: a block persisted by the process that hit
		// the plan limit carries no in-memory probe deadline here, and ageing the
		// row past the usage-report TTL clears the persisted probe guard.
		insertLegacyCodexSharedBlock(ids["acct-credits"], Date.now() + WEEK_MS);
		ageCredentialBlockRows();

		await expectPrefers("acct-credits", ["acct-dry"]);
		expect(readCodexBlockRow(ids["acct-credits"], "chat")).toBeUndefined();
		// The meter→shared delete trigger must take the legacy row with it, or a
		// pre-meter reader would still see the account blocked.
		expect(readCodexBlockRow(ids["acct-credits"], "shared")).toBeUndefined();
	});

	// Regression (#13889): credits are paid and do not renew, so an account
	// funding requests from its balance must yield to any sibling that still
	// has plan allowance — for new sessions and for a pinned session.
	test("prefers a sibling with plan headroom over a credit-funded account", async () => {
		// The 5h window just reset while the week stays spent: an untouched 5h
		// window normally earns a priority boost, which must not outrank a
		// sibling that can still serve from its plan.
		usageByAccount.set(
			"acct-credits",
			await fetchCodexPlanExhaustedReport("acct-credits", CODEX_CREDIT_BALANCE, {
				primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_at: 2_000_500_000 },
				secondary_window: { used_percent: 100, limit_window_seconds: 604800, reset_at: 2_000_500_000 },
			}),
		);
		await codexPool({
			"acct-credits": null,
			"acct-plan": [[0.3, 3 * HOUR_MS], [0.4, 5 * DAY_MS], { allowed: true, limitReached: false }],
		});
		await expectPrefers("acct-plan", ["acct-credits"]);
	});

	test("moves a pinned session off an account that starts spending credits", async () => {
		const open = { allowed: true, limitReached: false };
		await codexPool({
			"acct-credits": [[0.4, 10 * MIN], [0.92, 15 * MIN], open],
			"acct-plan": [[0.3, 40 * MIN], [0.55, 6 * DAY_MS], open],
		});
		const sessionId = "codex-credit-pin";
		expect(await authStorage.keys.get(CODEX, sessionId)).toBe("api-acct-credits");

		// The plan window runs out mid-session; Codex keeps answering 200 off
		// the credit balance and reports the spent window on every response.
		usageByAccount.set("acct-credits", await fetchCodexPlanExhaustedReport("acct-credits", CODEX_CREDIT_BALANCE));
		authStorage.usage.ingestHeaders(CODEX, SPENT_WEEKLY_HEADERS, { sessionId, responseStatus: 200 });
		expect(await authStorage.keys.get(CODEX, sessionId)).toBe("api-acct-plan");
	});
});

describe("AuthStorage codex saved reset", () => {
	test("routes to the reset account when its post-reset usage refresh fails", async () => {
		const consumeReset = async () => Response.json({ code: "reset" });
		const storage = makeStorage({ usageFetch: consumeReset as unknown as typeof fetch });
		const exhausted: CodexUsage = [
			[1, 2 * HOUR_MS],
			[0.4, 3 * DAY_MS],
		];
		const ids = await codexPool({ "acct-drained": exhausted, "acct-reset": exhausted });
		await storage.usage.reports();
		const outcome = await storage.resets.redeem({
			target: { provider: CODEX, credentialId: ids["acct-reset"], creditId: "credit-1" },
		});
		expect(outcome.ok).toBe(true);

		// The refresh that should observe the reset fails; only the pre-reset report remains.
		usageByAccount.delete("acct-reset");
		expect(await storage.keys.get(CODEX, "after-reset")).toBe("api-acct-reset");
	});
});

describe("AuthStorage claude oauth ranking", () => {
	test("prefers the account whose expiring weekly headroom drains fastest", async () => {
		await claudePool({
			"acct-near": [
				[0.4, 2 * HOUR_MS],
				[0.92, 15 * MIN],
			],
			"acct-far": [
				[0.3, 4 * HOUR_MS],
				[0.55, 6 * DAY_MS],
			],
		});
		await expectPrefers("acct-near", ["acct-far"], { provider: "anthropic" });
	});

	test("assumes the full duration remains when ranking clockless windows", async () => {
		await claudePool({
			"acct-clockless": [[0], [0]],
			"acct-clocked": [
				[0, 4 * HOUR_MS],
				[0.05, 22 * HOUR_MS],
			],
		});
		expect(await authStorage.keys.get("anthropic", "session-claude-clockless")).toBe("api-acct-clocked");
	});

	test("does not rank a missing weekly window as the account's 5h window", async () => {
		await claudePool({ "acct-missing-weekly": [[0.8, 3 * HOUR_MS]], "acct-complete": [[0], [0]] });
		expect(
			await authStorage.keys.get("anthropic", "session-claude-missing-weekly", { modelId: "claude-opus-4-8" }),
		).toBe("api-acct-complete");
	});

	test("resolves equal-priority accounts to one deterministic pick", async () => {
		const usage: ClaudeUsage = [
			[0.25, 4 * HOUR_MS],
			[0.25, 4 * DAY_MS],
		];
		await claudePool({ "acct-a": usage, "acct-b": usage });
		const counts = await selectionCounts({ provider: "anthropic", samples: 200 });
		expect(Math.max(counts.get("api-acct-a") ?? 0, counts.get("api-acct-b") ?? 0)).toBe(200);
	});

	test("routes every session to the top-ranked account without weighted spread", async () => {
		const base: ClaudeUsage = [
			[0.7, 2 * HOUR_MS],
			[0.7, 2 * DAY_MS],
		];
		await claudePool({
			"acct-best": [
				[0.05, 4 * HOUR_MS],
				[0.05, DAY_MS],
			],
			"acct-base-a": base,
			"acct-base-b": base,
		});
		await expectPrefers("acct-best", ["acct-base-a", "acct-base-b"], { provider: "anthropic", samples: 300 });
	});

	test("demotes an account whose 5h window is nearly exhausted despite higher weekly drain", async () => {
		// Urgent-hot's weekly quota expires in 30min with headroom left, but its 5h
		// window sits at 90% — an imminent mid-session block, so the cool sibling wins.
		await claudePool({
			"acct-urgent-hot": [
				[0.9, 3 * HOUR_MS],
				[0.9, 30 * MIN],
			],
			"acct-cool": [
				[0.2, 4 * HOUR_MS],
				[0.5, 6 * DAY_MS],
			],
		});
		await expectPrefers("acct-cool", ["acct-urgent-hot"], { provider: "anthropic", samples: 100 });
	});

	test("skips exhausted account and picks healthy", async () => {
		await claudePool({
			"acct-exhausted": [
				[1, 5 * MIN],
				[1, 5 * MIN],
			],
			"acct-healthy": [
				[0.5, 3 * HOUR_MS],
				[0.4, 3 * DAY_MS],
			],
		});
		expect(await authStorage.keys.get("anthropic", "session-claude-exhausted")).toBe("api-acct-healthy");
	});

	test("falls back to earliest-unblocking when all exhausted", async () => {
		await claudePool({
			"acct-soon": [
				[1, 5 * MIN],
				[1, 5 * MIN],
			],
			"acct-later": [
				[1, 30 * MIN],
				[1, 30 * MIN],
			],
		});
		expect(await authStorage.keys.get("anthropic", "session-claude-all-exhausted")).toBe("api-acct-soon");
	});

	test("weights 3 accounts by secondary drain rate", async () => {
		await claudePool({
			"acct-fast": [
				[0.2, 4 * HOUR_MS],
				[0.7, 3 * DAY_MS],
			],
			"acct-medium": [
				[0.2, 4 * HOUR_MS],
				[0.3, 5 * DAY_MS],
			],
			"acct-slow": [
				[0.2, 4 * HOUR_MS],
				[0.1, 6 * DAY_MS],
			],
		});
		const counts = await selectionCounts({ provider: "anthropic" });
		expect(counts.get("api-acct-slow") ?? 0).toBeGreaterThan(counts.get("api-acct-medium") ?? 0);
		expect(counts.get("api-acct-slow") ?? 0).toBeGreaterThan(counts.get("api-acct-fast") ?? 0);
	});

	test("selects the account with lower Fable weekly usage for Claude Fable requests", async () => {
		await claudePool({
			"acct-a": [
				[0.2, 4 * HOUR_MS],
				[0.1, 6 * DAY_MS],
				[0.85, 6 * DAY_MS],
			],
			"acct-b": [
				[0.2, 4 * HOUR_MS],
				[0.7, 6 * DAY_MS],
				[0.2, 6 * DAY_MS],
			],
		});
		expect(await authStorage.keys.get("anthropic", undefined, { modelId: "claude-fable-5" })).toBe("api-acct-b");
	});

	function setClaudePrimaries(pinnedPrimary: number, freshPrimary: number): void {
		usageByAccount.set(
			"acct-pinned",
			claudeReport("acct-pinned", [
				[pinnedPrimary, 4 * HOUR_MS],
				[0.5, 5 * DAY_MS],
			]),
		);
		usageByAccount.set(
			"acct-fresh",
			claudeReport("acct-fresh", [
				[freshPrimary, 4 * HOUR_MS],
				[0.5, 5 * DAY_MS],
			]),
		);
	}

	test("re-ranks a session pinned to a now-worse account after >1h of Anthropic idle", async () => {
		await addAccounts(["acct-pinned", "acct-fresh"], "anthropic");
		const clock = mockClock();
		// acct-fresh's 5h window is hot (>=85%), so ranking pins the session to acct-pinned.
		setClaudePrimaries(0.2, 0.9);
		expect(await authStorage.keys.get("anthropic", "claude-idle-gating")).toBe("api-acct-pinned");

		// The tables turn, but within 1h the conversation prefix is plausibly warm,
		// so the pin must hold even though it is now the worse account.
		setClaudePrimaries(0.9, 0.2);
		clock.advance(30 * MIN);
		expect(await authStorage.keys.get("anthropic", "claude-idle-gating")).toBe("api-acct-pinned");

		// After >1h of inactivity the prompt cache is no longer guaranteed warm.
		clock.advance(30 * MIN + 2 * HOUR_MS);
		expect(await authStorage.keys.get("anthropic", "claude-idle-gating")).toBe("api-acct-fresh");
	});

	test("re-ranks a stale resumed Anthropic pin without account policies", async () => {
		const ids = await addAccounts(["acct-pinned", "acct-fresh"], "anthropic");
		setClaudePrimaries(0.9, 0.2);
		// Session resume restores the recorded account with its last-use time; a
		// resume past the warm window must fall through to usage ranking.
		expect(
			authStorage.sessions.pin("anthropic", "claude-stale-resume", ids["acct-pinned"], {
				restoredAtMs: Date.now() - 2 * HOUR_MS,
			}),
		).toBe(true);
		expect(await authStorage.keys.get("anthropic", "claude-stale-resume")).toBe("api-acct-fresh");
	});

	test("keeps the pinned account after idle when siblings rank equal (tie-break)", async () => {
		const usage: ClaudeUsage = [
			[0.25, 4 * HOUR_MS],
			[0.25, 4 * DAY_MS],
		];
		await claudePool({ "acct-a": usage, "acct-b": usage });
		const clock = mockClock();
		const first = await authStorage.keys.get("anthropic", "claude-idle-tie");
		expect(first).toMatch(/^api-acct-[ab]$/);

		// Past the warm window ranking runs again, but both accounts score equal,
		// so the pin must win the tie rather than churn to the sibling.
		clock.advance(HOUR_MS + 1);
		expect(await authStorage.keys.get("anthropic", "claude-idle-tie")).toBe(first);
	});
});

describe("AuthStorage ranking with saved resets", () => {
	const ANTHROPIC = { provider: "anthropic", samples: 20 };
	const FULL = ["anthropic:5h", "anthropic:7d"];
	const FABLE = ["anthropic:5h", "anthropic:7d:fable"];
	const UNREPORTED = "anthropic:reset:seven_day_cowork";

	function grant(expiresInMs: number | undefined, credit: Partial<UsageResetCreditDetail> = {}): UsageResetCredits {
		return {
			availableCount: 1,
			redeemableCount: 1,
			eligible: true,
			nextCreditId: "grant",
			credits: [
				{
					id: "grant",
					program: "cedar_ember",
					remainingCount: 1,
					usable: true,
					requiresLimit: false,
					clears: FULL,
					status: "available",
					...(expiresInMs === undefined ? {} : { expiresAt: new Date(Date.now() + expiresInMs).toISOString() }),
					...credit,
				},
			],
		};
	}

	function bank(accountId: string, resetCredits: UsageResetCredits): void {
		usageByAccount.set(accountId, { ...usageByAccount.get(accountId)!, resetCredits });
	}

	/** Without saved resets `acct-plain` drains fastest: its weekly window ends in 3 days, not 6. */
	async function claudePair(resetCredits: UsageResetCredits, savedPrimary = 0.2, savedFable?: Window): Promise<void> {
		await claudePool({
			"acct-plain": [
				[0.2, 4 * HOUR_MS],
				[0.5, 3 * DAY_MS],
			],
			"acct-saved": [[savedPrimary, 4 * HOUR_MS], [0.2, 6 * DAY_MS], savedFable],
		});
		bank("acct-saved", resetCredits);
	}

	test("uses a Claude account first when its saved reset expires before its weekly window ends", async () => {
		await claudePair(grant(DAY_MS));
		authStorage.setAutoSpentResetWindows({ anthropic: ["weekly"] });
		await expectPrefers("acct-saved", ["acct-plain"], ANTHROPIC);
	});

	test("ignores a saved reset until its window may be spent without asking", async () => {
		await claudePair(grant(DAY_MS));
		await expectPrefers("acct-plain", ["acct-saved"], ANTHROPIC);
		authStorage.setAutoSpentResetWindows({ anthropic: ["5h", "fable"], [CODEX]: ["5h", "weekly"] });
		await expectPrefers("acct-plain", ["acct-saved"], ANTHROPIC);
		authStorage.setAutoSpentResetWindows({ anthropic: ["weekly"] });
		await expectPrefers("acct-saved", ["acct-plain"], ANTHROPIC);
		authStorage.setAutoSpentResetWindows({ anthropic: [] });
		await expectPrefers("acct-plain", ["acct-saved"], ANTHROPIC);
	});

	test.each<[string, () => UsageResetCredits]>([
		["has no expiry", () => grant(undefined)],
		["has expired", () => grant(-MIN)],
		["is used up", () => grant(DAY_MS, { remainingCount: 0, status: "redeemed" })],
		["is not offered now", () => grant(DAY_MS, { usable: false, status: "unavailable" })],
		["is not the one offered next", () => ({ ...grant(DAY_MS), nextCreditId: "other" })],
		["belongs to an ineligible account", () => ({ ...grant(DAY_MS), eligible: false })],
		["clears only the Fable window", () => grant(DAY_MS, { clears: FABLE })],
		["clears only the 5h window", () => grant(DAY_MS, { program: "juniper_tide", clears: ["anthropic:5h"] })],
		[
			"is blocked by a limit the usage report lacks",
			() => grant(DAY_MS, { clears: [...FULL, UNREPORTED], blocking: [UNREPORTED] }),
		],
		["requires an exhausted limit and none is", () => grant(DAY_MS, { requiresLimit: true })],
	])("keeps the ranking when the saved reset %s", async (_case, credits) => {
		await claudePair(credits());
		authStorage.setAutoSpentResetWindows({ anthropic: ["5h", "weekly", "fable"] });
		await expectPrefers("acct-plain", ["acct-saved"], ANTHROPIC);
	});

	// The reset expires in 2 days; only a Fable cap still exhausted then can stop or allow spending it.
	const LEAVES_FABLE = { blocking: ["anthropic:7d:fable"] };
	const REQUIRES_LIMIT = { requiresLimit: true, clears: [...FULL, "anthropic:7d:fable"] };
	test.each<[string, Partial<UsageResetCreditDetail>, number, string, string]>([
		["counts a reset once the cap it leaves has reset", LEAVES_FABLE, DAY_MS, "acct-saved", "acct-plain"],
		["ignores a reset while the cap it leaves outlasts it", LEAVES_FABLE, 5 * DAY_MS, "acct-plain", "acct-saved"],
		[
			"ignores a reset while the cap it leaves runs into its last minutes",
			LEAVES_FABLE,
			2 * DAY_MS - 2 * MIN,
			"acct-plain",
			"acct-saved",
		],
		["ignores a limit-gated reset whose cap resets first", REQUIRES_LIMIT, DAY_MS, "acct-plain", "acct-saved"],
		["counts a limit-gated reset whose cap outlasts it", REQUIRES_LIMIT, 5 * DAY_MS, "acct-saved", "acct-plain"],
	])("%s", async (_case, credit, fableResetsIn, preferred, other) => {
		await claudePair(grant(2 * DAY_MS, credit), 0.2, [1, fableResetsIn]);
		authStorage.setAutoSpentResetWindows({ anthropic: ["weekly"] });
		await expectPrefers(preferred, [other], ANTHROPIC);
	});

	test("keeps a window's own reset as the deadline when the saved reset expires later", async () => {
		await claudePool({
			"acct-plain": [
				[0.2, 4 * HOUR_MS],
				[0.5, 3 * DAY_MS],
			],
			"acct-saved": [
				[0.2, 4 * HOUR_MS],
				[0.5, 2 * DAY_MS],
				// Outlasts the reset, so the reset still gets spent.
				[0.1, 6 * DAY_MS],
			],
		});
		bank("acct-saved", grant(5 * DAY_MS, { clears: [...FULL, "anthropic:7d:fable"] }));
		authStorage.setAutoSpentResetWindows({ anthropic: ["weekly"] });
		await expectPrefers("acct-saved", ["acct-plain"], ANTHROPIC);
	});

	test("counts a Fable reset for Fable requests under the Fable consent only", async () => {
		await claudePool({
			"acct-plain": [
				[0.2, 4 * HOUR_MS],
				[0.1, 6 * DAY_MS],
				[0.5, 3 * DAY_MS],
			],
			"acct-saved": [
				[0.2, 4 * HOUR_MS],
				[0.1, 6 * DAY_MS],
				[0.5, 6 * DAY_MS],
			],
		});
		bank("acct-saved", grant(DAY_MS, { clears: FABLE }));
		const fable = { ...ANTHROPIC, modelId: "claude-fable-5" };
		authStorage.setAutoSpentResetWindows({ anthropic: ["5h", "weekly"] });
		await expectPrefers("acct-plain", ["acct-saved"], fable);
		authStorage.setAutoSpentResetWindows({ anthropic: ["fable"] });
		await expectPrefers("acct-saved", ["acct-plain"], fable);
	});

	test("keeps the hot short window and the configured priority ahead of a saved reset", async () => {
		await claudePair(grant(DAY_MS), 0.9);
		authStorage.setAutoSpentResetWindows({ anthropic: ["5h", "weekly"] });
		await expectPrefers("acct-plain", ["acct-saved"], ANTHROPIC);

		makeStorage({
			accountPolicies: [{ provider: "anthropic", account: { accountId: "acct-plain" }, priority: 1 }],
		});
		await claudePair(grant(DAY_MS));
		authStorage.setAutoSpentResetWindows({ anthropic: ["weekly"] });
		await expectPrefers("acct-plain", ["acct-saved"], ANTHROPIC);
	});

	// Offsets from a full clock minute: neither the half minute nor the next minute may split a pair.
	test.each([
		["at the same moment", 0, 0],
		["on either side of a half minute", 20_000, 40_000],
		["on either side of a full minute", -500, 500],
	])("uses up one of several accounts whose resets expire %s before the next", async (_case, more, less) => {
		await claudePool({
			"acct-plain": [
				[0.2, 4 * HOUR_MS],
				// Drains faster than the more used account alone, slower than the less used one.
				[0.5, DAY_MS],
			],
			"acct-less-used": [
				[0.2, 4 * HOUR_MS],
				[0.3, 6 * DAY_MS],
			],
			"acct-more-used": [
				[0.2, 4 * HOUR_MS],
				[0.6, 6 * DAY_MS],
			],
		});
		const minute = Math.ceil((Date.now() + DAY_MS) / MIN) * MIN;
		const expiringAt = (offsetMs: number) => grant(DAY_MS, { expiresAt: new Date(minute + offsetMs).toISOString() });
		bank("acct-less-used", expiringAt(less));
		bank("acct-more-used", expiringAt(more));
		authStorage.setAutoSpentResetWindows({ anthropic: ["weekly"] });
		await expectPrefers("acct-more-used", ["acct-less-used", "acct-plain"], ANTHROPIC);
	});

	test("ranks resets that expire more than a minute apart on their own", async () => {
		await claudePool({
			"acct-less-used": [
				[0.2, 4 * HOUR_MS],
				[0.3, 6 * DAY_MS],
			],
			"acct-more-used": [
				[0.2, 4 * HOUR_MS],
				[0.6, 6 * DAY_MS],
			],
		});
		bank("acct-more-used", grant(DAY_MS));
		bank("acct-less-used", grant(DAY_MS + 2 * MIN));
		authStorage.setAutoSpentResetWindows({ anthropic: ["weekly"] });
		await expectPrefers("acct-less-used", ["acct-more-used"], ANTHROPIC);
	});

	test("counts the minute from the earliest expiry instead of chaining accounts", async () => {
		const weekly = { "acct-first": 0.3, "acct-second": 0.4, "acct-third": 0.6 };
		await claudePool(
			Object.fromEntries(
				Object.entries(weekly).map(([id, used]): [string, ClaudeUsage] => [
					id,
					[
						[0.2, 4 * HOUR_MS],
						[used, 6 * DAY_MS],
					],
				]),
			),
		);
		bank("acct-first", grant(DAY_MS));
		bank("acct-second", grant(DAY_MS + 40_000));
		bank("acct-third", grant(DAY_MS + 80_000));
		authStorage.setAutoSpentResetWindows({ anthropic: ["weekly"] });
		await expectPrefers("acct-second", ["acct-first", "acct-third"], ANTHROPIC);
	});

	test("does not let a higher priority account lift a lower one whose reset expires with it", () => {
		const candidate = (
			index: number,
			accountPriority: number,
			secondaryUsed: number,
			secondaryRequiredDrain: number,
			secondaryResetDeadline?: number,
		): RankedOAuthCandidate => ({
			selection: { credential: { type: "oauth", ...credential(`acct-${index}`) }, index },
			usage: null,
			usageChecked: true,
			blocked: false,
			inReserve: false,
			accountPriority,
			hasPriorityBoost: false,
			allowanceSpent: false,
			usageMeasured: true,
			planPriority: 0,
			secondaryUsed,
			secondaryRequiredDrain,
			secondaryResetDeadline,
			primaryUsed: 0.2,
			primaryRequiredDrain: 0.2,
			orderPos: index,
		});
		const expiry = Date.now() + DAY_MS;
		const ordered = orderUsageRankedCandidates(
			[candidate(0, 0, 0.6, 1, expiry), candidate(1, 0, 0.5, 2), candidate(2, 1, 0.3, 3, expiry)],
			false,
		);
		expect(ordered.map(({ selection }) => selection.index)).toEqual([2, 1, 0]);
	});

	// The 5h window is the fuller one. If it ends during the last five minutes, either key can govern the spend.
	test.each<[ResetWindow[], number, string, string]>([
		[["weekly"], MIN, "acct-plain", "acct-saved"],
		[["5h"], MIN, "acct-plain", "acct-saved"],
		[["5h", "weekly"], MIN, "acct-saved", "acct-plain"],
		[["weekly"], 10 * MIN, "acct-saved", "acct-plain"],
	])(
		"with consent for %p and a reset %d ms after the 5h window, uses %s",
		async (consent, afterMs, preferred, other) => {
			await claudePair(grant(4 * HOUR_MS + afterMs), 0.6);
			authStorage.setAutoSpentResetWindows({ anthropic: consent });
			await expectPrefers(preferred, [other], ANTHROPIC);
		},
	);

	// A used-up cap, then the 5h window, end one after the other within the last five minutes. The weekly key governs
	// before and after, but between the two ends the 5h window is the fullest.
	test.each<[ResetWindow[], string, string]>([
		[["weekly"], "acct-plain", "acct-saved"],
		[["5h", "weekly"], "acct-saved", "acct-plain"],
	])(
		"checks every window that ends in the last five minutes: with consent for %p uses %s",
		async (consent, preferred, other) => {
			const credits = grant(4 * HOUR_MS + MIN, { clears: [...FULL, "anthropic:7d:fable"] });
			await claudePair(credits, 0.6, [1, 4 * HOUR_MS - MIN]);
			authStorage.setAutoSpentResetWindows({ anthropic: consent });
			await expectPrefers(preferred, [other], ANTHROPIC);
		},
	);

	// The reset expires within the current 5h window; a restored cap decides whether that can overtake.
	test.each([
		["needs only the weekly key once a restored weekly cap is used up", 1, "acct-saved", "acct-plain"],
		["needs the 5h key too while the restored cap has room", 0.99, "acct-plain", "acct-saved"],
	])("%s", async (_case, capUsed, preferred, other) => {
		const credits = grant(3 * HOUR_MS, { clears: [...FULL, "anthropic:7d:fable"] });
		await claudePair(credits, 0.2, [capUsed, 5 * DAY_MS]);
		authStorage.setAutoSpentResetWindows({ anthropic: ["weekly"] });
		await expectPrefers(preferred, [other], ANTHROPIC);
	});

	test("moves a running session to the expiring reset only once its pin is cold", async () => {
		await claudePair(grant(DAY_MS));
		const clock = mockClock();
		expect(await authStorage.keys.get("anthropic", "saved-reset-pin")).toBe("api-acct-plain");
		authStorage.setAutoSpentResetWindows({ anthropic: ["weekly"] });

		clock.advance(30 * MIN);
		expect(await authStorage.keys.get("anthropic", "saved-reset-pin")).toBe("api-acct-plain");
		expect(await authStorage.keys.get("anthropic", "saved-reset-new")).toBe("api-acct-saved");

		clock.advance(2 * HOUR_MS);
		expect(await authStorage.keys.get("anthropic", "saved-reset-pin")).toBe("api-acct-saved");
	});

	describe("codex", () => {
		const codexGrant = (expiresInMs: number, status = "available"): UsageResetCredits => ({
			availableCount: status === "available" ? 1 : 0,
			credits: [{ status, expiresAt: new Date(Date.now() + expiresInMs).toISOString() }],
		});

		async function codexPair(resetCredits: UsageResetCredits): Promise<void> {
			await codexPool({
				"acct-plain": [
					[0.2, 40 * MIN],
					[0.5, 3 * DAY_MS],
				],
				"acct-saved": [
					[0.2, 40 * MIN],
					[0.2, 6 * DAY_MS],
				],
			});
			bank("acct-saved", resetCredits);
		}

		test("keeps a window's own reset as the deadline when the saved reset expires later", async () => {
			await codexPool({
				"acct-plain": [
					[0.2, 40 * MIN],
					[0.5, 3 * DAY_MS],
				],
				"acct-saved": [
					[0.2, 40 * MIN],
					[0.5, 2 * DAY_MS],
				],
			});
			bank("acct-saved", codexGrant(5 * DAY_MS));
			authStorage.setAutoSpentResetWindows({ [CODEX]: ["weekly"] });
			await expectPrefers("acct-saved", ["acct-plain"], { samples: 20 });
		});

		test("uses the account whose saved reset expires first, only with weekly consent", async () => {
			await codexPair(codexGrant(DAY_MS));
			await expectPrefers("acct-plain", ["acct-saved"], { samples: 20 });
			authStorage.setAutoSpentResetWindows({ [CODEX]: ["5h"] });
			await expectPrefers("acct-plain", ["acct-saved"], { samples: 20 });
			authStorage.setAutoSpentResetWindows({ [CODEX]: ["weekly"] });
			await expectPrefers("acct-saved", ["acct-plain"], { samples: 20 });
		});

		test.each<[string, () => UsageResetCredits]>([
			["has expired", () => codexGrant(-MIN)],
			["is used up", () => codexGrant(DAY_MS, "redeemed")],
		])("keeps the ranking when the saved reset %s", async (_case, credits) => {
			await codexPair(credits());
			authStorage.setAutoSpentResetWindows({ [CODEX]: ["5h", "weekly"] });
			await expectPrefers("acct-plain", ["acct-saved"], { samples: 20 });
		});
	});
});
