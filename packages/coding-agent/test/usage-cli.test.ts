import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
	AuthStorage,
	type DisabledCredentialSummary,
	type ResetCreditTarget,
	type UsageLimit,
	type UsageReport,
	type UsageResetCredit,
	type UsageScope,
} from "@oh-my-pi/pi-ai";
import {
	type AuthBrokerAccountPool,
	AuthBrokerClient,
	type AuthBrokerProviderPool,
	RemoteAuthCredentialStore,
	startAuthBroker,
} from "@oh-my-pi/pi-ai/auth-broker";
import { OAUTH_ORG_POLICY_BLOCK_SCOPE } from "@oh-my-pi/pi-ai/auth-storage";
import { AuthBrokerError } from "@oh-my-pi/pi-ai/error";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { __resetDirsFromEnvForTests, logger, setAgentDir, TempDir, withFileLock } from "@oh-my-pi/pi-utils";
import {
	actionableDisables,
	annotateUsagePolicy,
	buildRedactionMap,
	collectHistoryIdentityStrings,
	computeProviderWindowStats,
	formatUsageBreakdown,
	formatUsageHistory,
	runUsageCommand,
	type UsagePolicyDiagnosticsOptions,
} from "@oh-my-pi/pi-coding-agent/cli/usage-cli";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resetAccountLockKey } from "@oh-my-pi/pi-coding-agent/session/codex-auto-reset";
import { claimResetExpiryNotice } from "@oh-my-pi/pi-coding-agent/session/reset-expiry";
import { resetLockPath } from "@oh-my-pi/pi-coding-agent/session/reset-fence";
import { formatUsageResetWindow } from "@oh-my-pi/pi-coding-agent/session/usage-display";
import {
	collectStoredAccounts,
	collectUnreportedAccounts,
	type UsageAccountIdentity,
} from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/usage-accounts";
import type { TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { CONSERVATIVE_EMOJI } from "@oh-my-pi/pi-tui/theme/contract";
import { builtinThemes } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { createTheme, type ResolvedTheme } from "@oh-my-pi/pi-tui/theme/theme";
import {
	type CapturedOutput,
	captureOutput,
	fakeFetch,
	memoryAuthStorage,
	oauthCredential as oauth,
	runUsageJson,
	useUsageEnv,
} from "./helpers/tcodingagen35-usage";
import { attachTerminal, createInteractiveModeContext } from "./helpers/interactive-mode-context";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FIVE_HOURS = 5 * HOUR;
const SEVEN_DAYS = 7 * DAY;
const NOW = Date.parse("2026-01-01T00:00:00.000Z");

type LimitOpts = Partial<UsageScope> &
	Pick<Partial<UsageLimit>, "label" | "notes" | "status"> & {
		/** Shorthand for a 5-hour or 7-day window carrying this id. */
		window?: "5h" | "7d";
		durationMs?: number;
		windowLabel?: string;
	};

/** A percent limit; it gets a window once a duration is known. */
function makeLimit(id: string, usedFraction: number, opts: LimitOpts = {}): UsageLimit {
	const { label = id, window, durationMs: explicitDuration, windowLabel, notes, status, ...scope } = opts;
	const durationMs = explicitDuration ?? (window && (window === "5h" ? FIVE_HOURS : SEVEN_DAYS));
	const windowId = scope.windowId ?? window;
	return {
		id,
		label,
		scope: { provider: "anthropic", ...scope, windowId, ...(scope.sharedGroup ? { shared: true } : {}) },
		window:
			durationMs === undefined
				? undefined
				: { id: windowId ?? id, label: windowLabel ?? windowId ?? id, durationMs },
		amount: { unit: "percent", usedFraction },
		...(notes ? { notes } : {}),
		...(status ? { status } : {}),
	};
}

/** `identity` is the account email, or the full report metadata. */
function makeReport(
	provider: string,
	identity: string | Record<string, unknown>,
	limits: UsageLimit[] = [],
): UsageReport {
	return {
		provider,
		fetchedAt: Date.now(),
		limits,
		metadata: typeof identity === "string" ? { email: identity } : identity,
	};
}

/** Codex's chat (or `tier`) meter: `primary` is the 5-hour window, `secondary` the weekly one. */
function codexLimit(window: "5h" | "7d", usedFraction: number, tier?: string): UsageLimit {
	const id = `openai-codex:${tier ? `${tier}:` : ""}${window === "5h" ? "primary" : "secondary"}`;
	const label = window === "5h" ? "5 hours" : "7 days";
	return makeLimit(id, usedFraction, { label, provider: "openai-codex", tier, window });
}

/** A Codex team workspace with a weekly window `weeklyUsed` spent and one saved reset per expiry. */
function codexResetReport(accountId: string, weeklyUsed: number, expiresInMs: number[], nowMs = NOW): UsageReport {
	return {
		provider: "openai-codex",
		fetchedAt: nowMs,
		limits: [codexLimit("5h", 0.1), codexLimit("7d", weeklyUsed)],
		metadata: { email: "dev@example.com", accountId, orgId: accountId, planType: "team" },
		resetCredits: {
			availableCount: expiresInMs.length,
			credits: expiresInMs.map(ms => ({ expiresAt: new Date(nowMs + ms).toISOString(), status: "available" })),
		},
	};
}

/** A Cedar grant clearing the 5h and weekly windows, spendable now unless overridden. */
function cedarGrant(id: string, expiresInMs: number, overrides: Partial<UsageResetCredit> = {}): UsageResetCredit {
	const clears = ["anthropic:5h", "anthropic:7d"];
	const expiresAt = new Date(NOW + expiresInMs).toISOString();
	const base = { id, program: "cedar_ember", remainingCount: 1, usable: true, requiresLimit: false, clears };
	return { ...base, blocking: [], usedFractions: {}, expiresAt, status: "available", ...overrides };
}

/** Claude usage whose first grant is the server-selected one; every grant's remaining resets count as banked. */
function claudeResetReport(usage: Record<string, number>, grants: UsageResetCredit[]): UsageReport {
	const [selected] = grants;
	return {
		provider: "anthropic",
		fetchedAt: NOW,
		limits: Object.entries(usage).map(([id, used]) =>
			makeLimit(id, used, { window: id === "anthropic:5h" ? "5h" : "7d" }),
		),
		metadata: { email: "claude@example.test", accountId: "claude-account", orgId: "claude-org" },
		resetCredits: {
			availableCount: grants.reduce((sum, grant) => sum + (grant.remainingCount ?? 0), 0),
			redeemableCount: selected?.usable ? (selected.remainingCount ?? 0) : 0,
			nextCreditId: selected?.id,
			eligible: true,
			credits: grants,
		},
	};
}

interface BreakdownOpts {
	now?: number;
	redaction?: Map<string, string>;
	disabled?: DisabledCredentialSummary[];
	policy?: UsagePolicyDiagnosticsOptions;
	/** Turns on the saved-reset expiry section with these settings. */
	resetSettings?: Record<string, unknown>;
}

/** Plain-text usage breakdown. */
function breakdown(reports: UsageReport[], accounts: UsageAccountIdentity[] = [], opts: BreakdownOpts = {}): string {
	const { now = Date.now(), redaction, disabled, policy, resetSettings } = opts;
	const resetOptions = resetSettings && { settings: Settings.isolated(resetSettings), accounts: () => [] };
	return stripVTControlCharacters(
		formatUsageBreakdown(reports, accounts, now, redaction, disabled, policy, resetOptions),
	);
}

/** Saved-reset expiry breakdown at {@link NOW}. */
function resetText(reports: UsageReport[], resetSettings: Record<string, unknown> = {}): string {
	return breakdown(reports, [], { now: NOW, resetSettings });
}

type PolicyFields = { priority?: number; reservePct?: number; reclaimAbovePct?: number };
/** Expected diagnostics prefix for an account on the global reserve, or on its own override. */
const globalReserve = (reservePct: number) => ({ priority: 0, reservePct, reserveSource: "global" });
const overrideReserve = (priority: number, reservePct: number) => ({ priority, reservePct, reserveSource: "override" });

/** Account policy options: `fields` apply to every account, or only to `onlyEmail`. */
function policyOptions(
	globalReservePct: number,
	fields: PolicyFields = {},
	onlyEmail?: string,
): UsagePolicyDiagnosticsOptions {
	return {
		globalReservePct,
		getAccountPolicy: (provider, identity) =>
			onlyEmail === undefined || identity.email === onlyEmail
				? { provider, account: { email: identity.email }, ...fields }
				: undefined,
	};
}

/** Limit rows of a breakdown with bars and padding collapsed; `raw` keeps them as printed. */
function limitRows(text: string, raw = false): string[] {
	const rows = text.split("\n").filter(line => /^\s*[●○] /.test(line) && !line.includes("@"));
	return raw
		? rows
		: rows.map(line =>
				line
					.trim()
					.replace(/\s+[█░·]+\s+/, " ")
					.replace(/\s+/g, " "),
			);
}

describe("buildRedactionMap", () => {
	it("masks everything past a unique two-char anchor and gives duplicates one mask", () => {
		const map = buildRedactionMap(["alpha@example.test", "bravo@example.test", "alpha@example.test"]);
		expect([...map]).toEqual([
			["alpha@example.test", "al*"],
			["bravo@example.test", "br*"],
		]);
	});

	it("reveals a minimal middle-out differentiator instead of growing the prefix", () => {
		const values = ["dum.my@example.org", "dum.my9@example.net", "dummy@example.net"];
		const map = buildRedactionMap(values);
		const masks = values.map(value => map.get(value)!);
		// Masks must be pairwise distinct so accounts stay tellable-apart.
		expect(new Set(masks).size).toBe(masks.length);
		for (const mask of masks) {
			// Never leak the whole local part the way prefix growth would ("dummy@*"); anchor + ≤2-char differentiator.
			expect(mask).not.toContain("dummy");
			expect(mask).toMatch(/^du\*(.{1,2}\*)?$/);
		}
		// The "89" account is distinguished by a digit only it contains.
		expect(map.get("dum.my9@example.net")).toBe("du*9*");
	});
});

describe("computeProviderWindowStats", () => {
	const sharedCopy = (counter: string, used: number) =>
		makeLimit(`google:${counter}:default:5h`, used, {
			provider: "google",
			window: "5h",
			sharedGroup: "third-party:5h",
		});
	const copilot = (tier: string, used: number) =>
		makeReport("github-copilot", `${tier}@example.test`, [
			makeLimit("copilot:premium", used, { provider: "github-copilot", tier, durationMs: 30 * DAY }),
		]);
	const codex = (...limits: UsageLimit[]) => [makeReport("openai-codex", "codex@example.test", limits)];

	it("counts a model's 100% share as part of one partly used monthly allowance", () => {
		const provider = "google-ai-ultra";
		const reports = [
			makeReport(provider, "a@example.test", [
				{
					...makeLimit("monthly", 0.051, { provider, label: "Monthly allowance", windowId: "monthly" }),
					window: { id: "monthly", label: "Monthly" },
					modelUsages: [{ modelId: "gemini-4-neon", usedPercentage: 100 }],
				},
			]),
		];
		const text = breakdown(reports, [
			{ provider, type: "oauth", email: "a@example.test" },
			{ provider, type: "oauth", email: "offline@example.test" },
		]);
		expect(limitRows(text)).toEqual(["● Monthly allowance 5.1% used (94.9% remaining)"]);
		expect(text).toMatch(/Share of usage by model:\s+gemini-4-neon: 100%/);
		expect(text).toContain("Monthly → 0.051/1 account");
		expect(text).toContain("offline@example.test — Usage temporarily unavailable");
	});

	it.each<[string, UsageReport[], unknown[][], string[]?]>([
		[
			"buckets by window duration, binds each account to its worst limit, and reports remaining capacity",
			[
				makeReport("anthropic", "a@example.test", [
					makeLimit("5h", 0.9, { window: "5h" }),
					makeLimit("7d", 0.1, { window: "7d" }),
					// A model-scoped cap holds its own pool: it is not the umbrella window's burn, nor hidden by it.
					makeLimit("7d-opus", 0.4, { window: "7d", tier: "opus" }),
				]),
				makeReport("anthropic", "b@example.test", [
					makeLimit("5h", 0.4, { window: "5h" }),
					makeLimit("7d", 0.2, { window: "7d" }),
				]),
			],
			// Sorted shortest window first, then by meter.
			[
				["5h", undefined, 2, expect.closeTo(1.3), expect.closeTo(0.7)],
				["7d", undefined, 2, expect.closeTo(0.3), expect.closeTo(1.7)],
				["7d", "opus", 1, expect.closeTo(0.4), expect.closeTo(0.6)],
			],
		],
		[
			// The umbrella weekly window is shared, the Fable cap an unshared tier: a spent cap is not a partly-spent week.
			"keeps a spent model-scoped cap visible next to the shared window it caps",
			[
				makeReport("anthropic", "scoped@example.test", [
					makeLimit("anthropic:7d", 0.51, { window: "7d", shared: true }),
					makeLimit("anthropic:7d:fable", 1, { window: "7d", tier: "fable" }),
				]),
			],
			[
				["7d", undefined, 1, 0.51, 0.49],
				["7d", "fable", 1, 1, 0],
			],
			["7d → 0.51/1", "7d (Fable) → 1.00/1"],
		],
		[
			// One third-party pool reported once per model family stays one pool with the worst fraction.
			"does not meter routing copies of one shared upstream pool",
			[makeReport("google", "shared@example.test", [sharedCopy("anthropic", 0.4), sharedCopy("openai", 0.7)])],
			[["5h", undefined, 1, expect.closeTo(0.7), expect.closeTo(0.3)]],
		],
		[
			// Copilot, Devin, and Muse Code carry the plan name in `scope.tier`; plans still burn one window.
			"does not split one window by subscription plan",
			[copilot("individual", 0.3), copilot("business", 0.5)],
			[["30d", undefined, 2, expect.closeTo(0.8), expect.closeTo(1.2)]],
		],
		[
			"reports Spark-only capacity instead of dropping the meter",
			codex(codexLimit("5h", 0.75, "spark"), codexLimit("7d", 0.25, "spark")),
			[
				["5h", "spark", 1, 0.75, 0.25],
				["7d", "spark", 1, 0.25, 0.75],
			],
		],
		[
			"keeps mixed Codex meters separate when they share a window duration",
			codex(
				codexLimit("5h", 0.2),
				codexLimit("7d", 0.4),
				codexLimit("5h", 0.8, "spark"),
				codexLimit("7d", 0.1, "spark"),
			),
			[
				["5h", "chat", 1, 0.2, 0.8],
				["5h", "spark", 1, 0.8, expect.closeTo(0.2)],
				["7d", "chat", 1, 0.4, 0.6],
				["7d", "spark", 1, 0.1, 0.9],
			],
			["5h (Chat) → 0.20/1", "5h (Spark) → 0.80/1"],
		],
		[
			"ignores limits without a resolvable fraction",
			[makeReport("anthropic", "a@example.test", [{ ...makeLimit("mystery", 0), amount: { unit: "unknown" } }])],
			[],
		],
	])("%s", (_name, reports, rows, text = []) => {
		const stats = computeProviderWindowStats(reports);
		const actual: unknown[][] = stats.map(s => [s.window, s.meter, s.accounts, s.usedAccounts, s.remainingAccounts]);
		expect(actual).toEqual(rows);
		const rendered = breakdown(reports);
		for (const line of text) expect(rendered).toContain(line);
	});
});

describe("collectUnreportedAccounts", () => {
	const account = (fields: Partial<UsageAccountIdentity> = {}): UsageAccountIdentity => ({
		provider: "anthropic",
		type: "oauth",
		...fields,
	});
	const seen = account({ email: "seen@example.test" });
	const missing = account({ email: "missing@example.test" });
	const cerebras = account({ provider: "cerebras", type: "api_key" });
	const accounts = [seen, missing, account({ type: "api_key" }), cerebras];
	const team = account({ email: "shared@example.test", orgId: "org-team" });
	const max = account({ email: "shared@example.test", orgId: "org-max" });
	const orgless = account({ email: "shared@example.test" });
	const alice = account({ email: "alice@example.test", accountId: "account-alice", orgId: "org-team" });
	const bob = account({ email: "bob@example.test", accountId: "account-bob", orgId: "org-team" });
	const orgOnly = account({ orgId: "org-team" });
	const legacy = account({ email: "legacy@example.test", accountId: "account-legacy" });
	const fresh = account({ email: "fresh@example.test", accountId: "account-fresh", orgId: "org-fresh" });
	const devin = account({ provider: "devin" });
	const devinReport = makeReport("devin", { email: "d@example.test", accountId: "d", orgId: "devin-team$d" });
	const reportOf = ({ provider, type: _type, ...metadata }: UsageAccountIdentity) => makeReport(provider, metadata);

	it.each<[string, UsageReport[], UsageAccountIdentity[], UsageAccountIdentity[]]>([
		[
			"flags providers without reports and identified accounts missing from them",
			[reportOf(seen)],
			accounts,
			[missing, cerebras],
		],
		// Reports without identity cannot prove an anthropic credential missing.
		["does not claim unattributable credentials are missing", [makeReport("anthropic", {})], accounts, [cerebras]],
		["covers an identity-less OAuth account by an org-attributed report", [devinReport], [devin], []],
		["lists an identity-less OAuth account with no report", [], [devin], [devin]],
		// Only the Team org reported: Max and the org-less legacy row surface despite the shared email.
		[
			"attributes org-decisively when either side carries an org",
			[reportOf(team)],
			[team, max, orgless],
			[max, orgless],
		],
		["falls back to email when both sides are org-less", [reportOf(orgless)], [orgless], []],
		// Team members share the org id but draw on per-user pools; an org-only account stays covered.
		["gates same-org coverage on the member's own identity", [reportOf(alice)], [alice, bob, orgOnly], [bob]],
		// Live incident shape: legacy org-less rows beside fresh org-scoped logins, all fetched.
		[
			"keeps an org-less account covered by its own org-less report",
			[reportOf(legacy), reportOf(fresh)],
			[legacy, fresh],
			[],
		],
		["does not cover an org-less account by an org-attributed sibling", [reportOf(fresh)], [legacy, fresh], [legacy]],
	])("%s", (_name, reports, identities, expected) => {
		expect(collectUnreportedAccounts(reports, identities)).toEqual(expected);
	});

	it("keeps a rejected API key visible beside a sibling's usage report", () => {
		const key: UsageAccountIdentity = { provider: "opencode-go", type: "api_key" };
		const rejected = { ...key, usageAuthRejected: 401 };
		const report = makeReport(key.provider, "sibling");
		expect(collectUnreportedAccounts([report], [key, rejected])).toEqual([rejected]);
		expect(breakdown([report], [key, rejected])).toContain("usage auth rejected (401)");
	});
});

describe("usage policy diagnostics", () => {
	it("annotates eligible, reserved, and unknown accounts with the same values as the text view", () => {
		const codex = (email: string, ...limits: [string, number][]) =>
			makeReport(
				"openai-codex",
				email,
				limits.map(([id, used]) => makeLimit(id, used, { provider: "openai-codex" })),
			);
		// An unconfigured sibling in a policy-enabled provider inherits the global reserve.
		const reports = [
			codex("preferred@example.test", ["5h", 0.2], ["7d", 0.4]),
			codex("inherited@example.test", ["5h", 0.95]),
			makeReport("anthropic", "unrelated@example.test"),
		];
		const unreported: UsageAccountIdentity[] = [
			{ provider: "openai-codex", type: "oauth", email: "offline@example.test" },
			{ provider: "openai-codex", type: "api_key" },
		];
		const options = policyOptions(10, { priority: 20, reservePct: 50 }, "preferred@example.test");
		const json = JSON.parse(JSON.stringify(annotateUsagePolicy(reports, unreported, unreported, options)));

		expect(json.reports.map((report: { policy?: unknown }) => report.policy)).toEqual([
			{ ...overrideReserve(20, 50), state: "eligible", remainingPct: 60 },
			{ ...globalReserve(10), state: "inside-reserve", remainingPct: expect.closeTo(5) },
			undefined,
		]);
		expect(json.accountsWithoutUsage[0].policy).toEqual({ ...globalReserve(10), state: "unknown" });
		expect(json.accountsWithoutUsage[1]).not.toHaveProperty("policy");
		const text = breakdown(reports, unreported, { policy: options });
		expect(text).toContain("policy: priority 20 · reserve 50% (override) · eligible · 60.0% left");
		expect(text).toContain("policy: priority 0 · reserve 10% (global) · inside reserve · 5.0% left");
		expect(text).toContain("offline@example.test — no usage data");
		expect(text).toContain("policy: priority 0 · reserve 10% (global) · reserve unknown");
	});

	const spark = { label: "5 Hour (Spark)", provider: "openai-codex", tier: "spark", modelId: "Spark", shared: true };
	it.each<[string, UsageLimit[], number, PolicyFields, Record<string, unknown>, string | undefined]>([
		[
			"reports a provider-flagged exhausted window as exhausted despite fractional quota, with reclaimAbovePct",
			[makeLimit("5h", 0.995, { status: "exhausted", shared: true })],
			10,
			{ priority: 5, reservePct: 2, reclaimAbovePct: 40 },
			{ ...overrideReserve(5, 2), reclaimAbovePct: 40, state: "exhausted", remainingPct: expect.closeTo(0.5) },
			"policy: priority 5 · reserve 2% (override) · reclaim above 40% · exhausted · 0.5% left",
		],
		[
			"reports an exhausted account as exhausted rather than inside a 0% reserve",
			[makeLimit("5h", 1, { provider: "openai-codex" })],
			10,
			{ priority: 10, reservePct: 0 },
			{ ...overrideReserve(10, 0), state: "exhausted", remainingPct: 0 },
			"policy: priority 10 · reserve 0% (override) · exhausted · 0.0% left",
		],
		[
			"reports an account sitting exactly on its reserve as inside reserve",
			[makeLimit("5h", 0.7, { provider: "openai-codex" })],
			10,
			{ reservePct: 30 },
			{ ...overrideReserve(0, 30), state: "inside-reserve", remainingPct: expect.closeTo(30) },
			"· inside reserve · 30.0% left",
		],
		[
			// (1 - 0.0195) * 100 is 98.0499… in binary: toFixed(1) prints 98.0, while rounding ×1000 gives 98.1.
			"rounds remainingPct the way the text line prints it",
			[makeLimit("7d", 0.0195, { provider: "openai-codex" })],
			10,
			{},
			{ ...globalReserve(10), state: "eligible", remainingPct: 98 },
			"eligible · 98.0% left",
		],
		[
			"keeps the shared pool's state when only a model-scoped weekly row is spent",
			[
				makeLimit("anthropic:5h", 0.3, { windowId: "5h", shared: true }),
				makeLimit("anthropic:7d", 0.98, { windowId: "7d", shared: true }),
				makeLimit("anthropic:7d:fable", 1, { label: "Claude 7 Day (Fable)", tier: "fable" }),
				makeLimit("anthropic:7d:opus", 0.995, { label: "Claude 7 Day (Opus)", tier: "opus" }),
			],
			1,
			{},
			{ ...globalReserve(1), scopedExhausted: ["anthropic:7d:fable"], state: "eligible", remainingPct: 2 },
			"eligible · 2.0% left · Claude 7 Day (Fable) exhausted",
		],
		[
			// A third-party subpool is marked `shared` with a `sharedGroup`; the Gemini counter stays unmarked.
			"keeps every row in the pool when only subpool rows are marked shared",
			[
				makeLimit("gemini", 0.95, { provider: "google" }),
				makeLimit("3p", 0.2, { provider: "google", sharedGroup: "3p" }),
			],
			10,
			{},
			{ ...globalReserve(10), state: "inside-reserve", remainingPct: expect.closeTo(5) },
			undefined,
		],
		[
			// Codex marks its Spark meter `shared` with a `modelId`; routing gates only Spark requests on it.
			"keeps a spent shared per-model meter out of the account-wide state",
			[makeLimit("codex", 0.4, { provider: "openai-codex", shared: true }), makeLimit("codex:spark", 1, spark)],
			10,
			{},
			{
				...globalReserve(10),
				scopedExhausted: ["codex:spark"],
				state: "eligible",
				remainingPct: expect.closeTo(60),
			},
			undefined,
		],
	])("%s", (_name, limits, globalReservePct, fields, policy, line) => {
		const report = makeReport(limits[0].scope.provider, "account@example.test", limits);
		const options = policyOptions(globalReservePct, fields);
		const actual: unknown = annotateUsagePolicy([report], [], [], options).reports[0].policy;
		expect(actual).toEqual(policy);
		if (line) expect(breakdown([report], [], { policy: options })).toContain(line);
	});
});

describe("formatUsageBreakdown", () => {
	// A terminal of unknown emoji support (CI): the one-cell `status.warning` slot draws its `▲` fallback.
	let previousTheme: ResolvedTheme;
	beforeEach(() => {
		previousTheme = currentTheme();
		setCurrentTheme(createTheme(builtinThemes().dark!, { emoji: CONSERVATIVE_EMOJI }));
	});
	afterEach(() => {
		setCurrentTheme(previousTheme);
	});
	const fiveHour = (email: string, used: number) =>
		makeReport("anthropic", email, [makeLimit("Claude 5 Hour", used, { window: "5h" })]);
	const reports = [fiveHour("dummy.primary@example.test", 0.84), fiveHour("dummy.secondary@example.test", 0.5)];
	const accounts: UsageAccountIdentity[] = [
		{ provider: "anthropic", type: "oauth", email: "dummy.primary@example.test" },
		{ provider: "anthropic", type: "oauth", email: "dummy.secondary@example.test" },
		{ provider: "cerebras", type: "api_key" },
	];

	it("renders used-only USD spend without fabricating quota data", () => {
		const spend = {
			...makeLimit("anthropic:extra", 0, { label: "Claude Extra Usage" }),
			amount: { used: 123.45, unit: "usd" as const },
		};
		const text = breakdown([makeReport("anthropic", "spend@example.test", [spend])]);
		expect(text).toContain("$123.45 used");
		for (const absent of ["no data", "%", "resets"]) expect(text).not.toContain(absent);
	});

	it("renders every account: reported ones with limits, credential-only ones as no-data rows", () => {
		const text = breakdown(reports, accounts);
		expect(text).toContain("dummy.primary@example.test");
		expect(text).toContain("84.0% used");
		expect(text).toContain("Cerebras");
		expect(text).toContain("API key — no usage data");
		expect(text).toContain("capacity: 5h → 1.34/2 accounts used (0.66× quota left)");
		expect(text).not.toContain("policy:");
	});

	it("shows the live plan, qualifying only colliding Codex emails and never with the stale org name", () => {
		const codex = (email: string, orgId: string, planType?: string) =>
			makeReport("openai-codex", { email, orgId, orgName: "free", ...(planType ? { planType } : {}) }, [
				makeLimit("7d", 0.2, { provider: "openai-codex", durationMs: SEVEN_DAYS }),
			]);
		const devin = makeReport("devin", { email: "dev@example.test", planType: "team" });
		const single = breakdown([codex("user@example.test", "workspace-id", "prolite"), devin]);
		expect(single).toContain("user@example.test · plan: prolite");
		expect(single).toContain("dev@example.test · plan: team");
		expect(single).not.toContain("workspace-id");
		const colliding = breakdown([
			codex("shared@example.test", "workspace-one", "prolite"),
			codex("shared@example.test", "workspace-two"),
		]);
		expect(colliding).toContain("shared@example.test · workspace-one · plan: prolite");
		expect(colliding).toContain("shared@example.test · workspace-two");
		for (const text of [single, colliding]) expect(text).not.toContain(" · free");
	});

	it("renders marked shared quotas once per account", () => {
		const windows = [["5h", FIVE_HOURS] as const, ["weekly", SEVEN_DAYS] as const];
		const report = makeReport(
			"google",
			"user@example.test",
			windows.flatMap(([windowId, durationMs]) => {
				const google = { provider: "google", durationMs, windowId };
				const shared = { ...google, label: "Claude & GPT (shared)", sharedGroup: `3p-${windowId}` };
				return [
					makeLimit(`google:google:default:gemini-${windowId}`, 0.25, { ...google, label: "Gemini" }),
					...["anthropic", "openai"].map(counter =>
						makeLimit(`google:${counter}:default:3p-${windowId}`, 0.25, shared),
					),
				];
			}),
		);
		const text = breakdown([report]);
		expect(text.match(/Claude & GPT \(shared\)/g)).toHaveLength(2);
		expect(text.match(/Gemini \(/g)).toHaveLength(2);
		expect(text).not.toContain("Usage (Anthropic)");
		expect(text).not.toContain("Usage (OpenAI)");
	});

	it("keeps near-exhausted capacity fractional instead of rounding it to an exact need", () => {
		const text = breakdown([fiveHour("near-a@example.test", 1), fiveHour("near-b@example.test", 0.99)]);
		expect(text).toContain("capacity: 5h → 1.99/2 accounts used (0.01× quota left)");
		expect(text).not.toContain("need:");
	});

	it("marks sibling provider limits that an account did not report", () => {
		const limit = (id: string, durationMs: number) => makeLimit(`Claude ${id}`, 0.6, { durationMs, windowId: id });
		const shared = [limit("5 Hour", FIVE_HOURS), limit("7 Day", SEVEN_DAYS)];
		const fable = limit("7 Day (Fable)", SEVEN_DAYS);
		const text = breakdown([
			makeReport("anthropic", "a@example.test", shared),
			makeReport("anthropic", "b@example.test", [...shared, fable]),
		]);
		const accountB = text.indexOf("b@example.test");
		expect(text.indexOf("a@example.test")).toBeLessThan(accountB);
		expect(text.slice(0, accountB)).toMatch(/Claude 7 Day \(Fable\).*not reported/);
		expect(text.slice(accountB)).toMatch(/Claude 7 Day \(Fable\).*60\.0% used/);
	});

	it("aligns rows by window when accounts report the same window under different limit ids", () => {
		// A Codex account without a 5-hour window reports its 7-day one as `primary`.
		const codex = (key: string, label: "5 hours" | "7 days", used: number) => {
			const durationMs = label === "5 hours" ? FIVE_HOURS : SEVEN_DAYS;
			return makeLimit(`openai-codex:${key}`, used, {
				label,
				provider: "openai-codex",
				windowId: label,
				durationMs,
			});
		};
		const both = [codex("primary", "5 hours", 1), codex("secondary", "7 days", 0.16)];
		const text = breakdown([
			makeReport("openai-codex", "weekly-only@example.test", [codex("primary", "7 days", 0.07)]),
			makeReport("openai-codex", "both@example.test", both),
		]);
		expect(limitRows(text)).toEqual([
			"○ 5 hours not reported",
			"● 7 days 7.0% used",
			"● 5 hours 100.0% used",
			"● 7 days 16.0% used",
		]);
	});

	it("keeps one row per window for accounts on different plans", () => {
		const quota = { label: "Daily Quota", provider: "devin", windowId: "1d", durationMs: DAY };
		const daily = (tier: string, used: number) => makeLimit("devin:quota:daily", used, { ...quota, tier });
		const text = breakdown([
			makeReport("devin", "free@example.test", [daily("Free", 0.1)]),
			makeReport("devin", "pro@example.test", [daily("Pro", 0.2)]),
		]);
		expect(text).toContain("Daily Quota (Free)");
		expect(text).toContain("Daily Quota (Pro)");
		expect(text).not.toContain("not reported");
	});

	it("keeps one row per tier when a report repeats a meter per tier in the same window", () => {
		const meter = { label: "Usage", provider: "google", window: "5h", windowLabel: "5 hours" } as const;
		const usage = (tier: string, used: number) => makeLimit(`google:${tier}`, used, { ...meter, tier });
		const text = breakdown([
			makeReport("google", "both@example.test", [usage("Pro", 0.1), usage("Longer Tier", 0.2)]),
			makeReport("google", "one@example.test", [usage("Longer Tier", 0.3)]),
		]);
		expect(limitRows(text)).toEqual([
			"● Usage (Pro) (5 hours) 10.0% used",
			"● Usage (Longer Tier) (5 hours) 20.0% used",
			"○ Usage (Pro) (5 hours) not reported",
			"● Usage (Longer Tier) (5 hours) 30.0% used",
		]);
		// Bars start in the same column on every row.
		expect(new Set(limitRows(text, true).map(line => line.search(/[█░·]/))).size).toBe(1);
	});

	it("redacts account labels through the provided map without leaking the originals", () => {
		const redaction = buildRedactionMap(["dummy.primary@example.test", "dummy.secondary@example.test"]);
		const text = breakdown(reports, accounts, { redaction });
		expect(text).not.toContain("dummy.primary@example.test");
		expect(text).not.toContain("dummy.secondary@example.test");
		for (const mask of redaction.values()) expect(text).toContain(mask);
	});

	const tombstone = (id: number, cause: string, extra: Partial<DisabledCredentialSummary> = {}) => {
		const summary: DisabledCredentialSummary = { id, provider: "anthropic", type: "oauth", cause };
		return { ...summary, ...extra };
	};

	it("renders auto-disabled tombstones with the upstream error_description and hides lifecycle noise", () => {
		const now = Date.now();
		const upstream = 'body={"error": "invalid_grant", "error_description": "Refresh token expired"}';
		const disabled = [
			tombstone(26, `oauth refresh failed: OAuthError: refresh request failed; ${upstream}`, {
				email: "dead@example.test",
				disabledAtMs: now - 4 * HOUR,
			}),
			tombstone(27, "replaced by newer credential", { email: "rotated@example.test" }),
			tombstone(28, "oauth refresh failed: whatever", { provider: "fireworks", type: "api_key" }),
		];
		const text = breakdown(reports, accounts, { now, disabled: actionableDisables(disabled, accounts) });
		expect(text).toContain("✗ dead@example.test — disabled 4h ago: Refresh token expired (re-login to restore)");
		// User-driven replacement and api_key tombstones are lifecycle noise, not lost capacity.
		expect(text).not.toContain("rotated@example.test");
		expect(text).not.toContain("Fireworks");
	});

	it("suppresses a tombstone once an active login has its identity, or for identity-less MCP OAuth, its server", () => {
		const active: UsageAccountIdentity[] = [{ provider: "anthropic", type: "oauth", email: "active@example.test" }];
		const [revived, dead] = ["active@example.test", "dead@example.test"].map((email, id) =>
			tombstone(id, "oauth refresh failed: Refresh token expired", { email }),
		);
		expect(actionableDisables([revived, dead], active)).toEqual([dead]);
		// Same email in different Anthropic organizations are sibling workspaces, not one restored login.
		const [personalWorkspace, teamWorkspace] = [
			tombstone(3, "oauth refresh failed: Refresh token expired", {
				email: "shared@example.test",
				orgId: "org-personal",
			}),
			tombstone(4, "oauth refresh failed: Refresh token expired", {
				email: "shared@example.test",
				orgId: "org-team",
			}),
		];
		expect(
			actionableDisables(
				[personalWorkspace, teamWorkspace],
				[{ provider: "anthropic", type: "oauth", email: "shared@example.test", orgId: "org-team" }],
			),
		).toEqual([personalWorkspace]);
		const provider = "mcp_oauth:profile:default:https://mcp.cloudflare.com/mcp";
		const disabled = [tombstone(10, "oauth refresh failed: MCP OAuth refresh failed: 400", { provider })];
		// The MCP provider has no usage endpoint, so only the full stored set can restore the tombstone.
		expect(actionableDisables(disabled, [{ provider, type: "oauth" }])).toEqual([]);
		// An API key is not an OAuth re-login; an identified account cannot vouch for an anonymous tombstone.
		expect(actionableDisables(disabled, [{ provider, type: "api_key" }])).toEqual(disabled);
		expect(actionableDisables(disabled, [{ provider, type: "oauth", email: "a@example.test" }])).toEqual(disabled);
		// Outside managed MCP ids, a sibling identity-less Devin login is not a re-login of the failed one.
		const devinDisabled = disabled.map(summary => ({ ...summary, provider: "devin" }));
		expect(actionableDisables(devinDisabled, [{ provider: "devin", type: "oauth" }])).toEqual(devinDisabled);
	});

	it("suppresses legacy duplicate tombstones by canonical org-scoped identity", () => {
		for (const provider of ["anthropic", "openai-codex"]) {
			const duplicate = tombstone(5, "deduplicated duplicate credential", {
				provider,
				email: "shared@example.test",
				accountId: "legacy-account",
				orgId: "org-team",
			});
			const active: UsageAccountIdentity[] = [
				{
					provider,
					type: "oauth",
					email: "shared@example.test",
					accountId: "replacement-account",
					orgId: "org-team",
				},
			];
			expect(actionableDisables([duplicate], active)).toEqual([]);
		}
	});

	it("suppresses a JWT-backed duplicate using the live snapshot identity", async () => {
		const header = Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url");
		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/profile": { email: "jwt@example.test" } }),
		).toString("base64url");
		const access = `${header}.${payload}.sig`;
		const authStorage = memoryAuthStorage();
		try {
			await authStorage.credentials.set("openai-codex", oauth(access, { accountId: "shared-account" }));
			const active = collectStoredAccounts(authStorage);
			const duplicate = tombstone(6, "deduplicated duplicate credential", {
				provider: "openai-codex",
				identityKey: "email:jwt@example.test",
				accountId: "shared-account",
			});
			expect(actionableDisables([duplicate], active)).toEqual([]);
		} finally {
			authStorage.close();
		}
	});

	it("suppresses an older-broker tombstone by stored accountId when JWT-only email keys differ", async () => {
		const header = Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url");
		const payload = Buffer.from(
			JSON.stringify({ "https://api.openai.com/profile": { email: "jwt@example.test" } }),
		).toString("base64url");
		const access = `${header}.${payload}.sig`;
		const authStorage = memoryAuthStorage();
		try {
			await authStorage.credentials.set("openai-codex", oauth(access, { accountId: "shared-account" }));
			const active = collectStoredAccounts(authStorage);
			expect(active[0]?.identityKey).toBe("email:jwt@example.test");
			// Older brokers omit identityKey; without the JWT the tombstone rebuilds as account:shared-account.
			const restored = tombstone(7, "oauth refresh failed: Refresh token expired", {
				provider: "openai-codex",
				accountId: "shared-account",
			});
			const sibling = tombstone(8, "oauth refresh failed: Refresh token expired", {
				provider: "openai-codex",
				accountId: "other-account",
			});
			// An explicit broker identityKey stays authoritative even if stored identifiers overlap.
			const authoritativeMismatch = tombstone(9, "oauth refresh failed: Refresh token expired", {
				provider: "openai-codex",
				identityKey: "email:other@example.test",
				accountId: "shared-account",
			});
			expect(actionableDisables([restored, sibling, authoritativeMismatch], active)).toEqual([
				sibling,
				authoritativeMismatch,
			]);
		} finally {
			authStorage.close();
		}
	});

	it("renders a tombstone-only provider section even when no active credential remains", () => {
		const disabled = [tombstone(50, "oauth refresh failed: token endpoint said no", { email: "last@example.test" })];
		const text = breakdown([], [], { disabled });
		expect(text).toContain("Anthropic");
		expect(text).toContain("✗ last@example.test — disabled: token endpoint said no (re-login to restore)");
	});

	it("warns before an Anthropic login ends by the soonest of stated refresh end, token expiry, or ~30d grant", () => {
		const now = Date.now();
		const login = (email: string, ageDays: number, extra: Partial<UsageAccountIdentity> = {}) => {
			const identity: UsageAccountIdentity = {
				provider: "anthropic",
				type: "oauth",
				email,
				authorizedAt: now - ageDays * DAY,
			};
			return { ...identity, ...extra };
		};
		const logins = [
			login("fresh@example.test", 10),
			login("closing@example.test", 27),
			login("dead@example.test", 31),
			// The ~30d estimate alone would leave 20 days and stay silent.
			login("stated@example.test", 10, { refreshExpires: now + 2 * DAY }),
			// Long-lived logins: past the grant lifetime with months of token left stay silent.
			login("year@example.test", 40, { expires: now + 325 * DAY }),
			login("ending@example.test", 362, { expires: now + 3 * DAY }),
		];
		const text = breakdown([], logins, { now });
		expect(text).not.toContain("fresh@example.test — re-login");
		expect(text).not.toContain("▲ year@example.test");
		expect(text).toContain("▲ closing@example.test — re-login within 3d");
		expect(text).toContain("▲ dead@example.test — grant is past Anthropic's ~30d lifetime; re-login now");
		expect(text).toContain("▲ stated@example.test — re-login within 2d (refresh token expires)");
		expect(text).toContain("▲ ending@example.test — re-login within 3d (access token expires)");
	});

	it("renders provider notes once above the accounts and per-limit notes once per limit", () => {
		const providerNote = "Usage data can be delayed by up to five minutes.";
		const limitNote = "Overage requests: 5";
		const account = (email: string, used: number): UsageReport => ({
			...makeReport("anthropic", email, [makeLimit("5 Hour", used, { window: "5h", notes: [limitNote] })]),
			notes: [providerNote],
		});
		const text = breakdown([account("acct-a@example.test", 0.3), account("acct-b@example.test", 0.6)]);
		expect(text.split(providerNote)).toHaveLength(2);
		expect(text.indexOf(providerNote)).toBeLessThan(text.indexOf("5 Hour"));
		expect(text.split(limitNote)).toHaveLength(3);
	});

	it("renders Cursor request quotas in the usage breakdown", () => {
		const cursor = { label: "gpt-4 requests", provider: "cursor", windowId: "monthly", status: "ok" } as const;
		const limit = makeLimit("cursor:requests:gpt-4", 0.3, cursor);
		const requests: UsageLimit = {
			...limit,
			window: { id: "monthly", label: "Monthly", resetsAt: Date.parse("2026-02-01T00:00:00.000Z") },
			amount: { unit: "requests", used: 150, limit: 500, remaining: 350, usedFraction: 0.3, remainingFraction: 0.7 },
		};
		const text = breakdown([makeReport("cursor", "cursor@example.test", [requests])], [], { now: NOW });
		for (const part of ["Cursor", "gpt-4 requests", "150 / 500 requests", "30.0% used", "resets in 31d"]) {
			expect(text).toContain(part);
		}
	});

	it("renders saved reset expiry state for future and expired credits", () => {
		const banked = (provider: string, email: string, resetCredits: UsageReport["resetCredits"]): UsageReport => ({
			...makeReport(provider, email),
			resetCredits,
		});
		const codex = (email: string, expiresAt: string) =>
			banked("openai-codex", email, { availableCount: 1, credits: [{ expiresAt }] });
		const grant = cedarGrant("cedar", 3 * DAY, { remainingCount: 3, usable: false, requiresLimit: true });
		const text = breakdown(
			[
				codex("future@example.test", "2026-01-03T00:00:00.000Z"),
				codex("expired@example.test", "2025-12-30T00:00:00.000Z"),
				banked("anthropic", "claude@example.test", {
					availableCount: 3,
					redeemableCount: 0,
					reason: "weekly cooldown",
					credits: [grant],
				}),
			],
			[],
			{ now: NOW },
		);
		expect(text).toMatch(/future@example\.test.*soonest expires in 2d \(2026-01-03\)/);
		expect(text).toMatch(/expired@example\.test.*expired \(2025-12-30\)/);
		expect(text).toMatch(/claude@example\.test.*3 saved resets · 0 usable now/);
		expect(text).toContain("unavailable: weekly cooldown");
	});

	it.each<[string, number, number, "soon" | "imminent" | undefined]>([
		["highlights a reset exactly 7 days out", SEVEN_DAYS, 0.5, "soon"],
		["keeps a reset just past 7 days plain", SEVEN_DAYS + 60_000, 0.5, undefined],
		["raises the banner exactly 24 hours out", DAY, 0.5, "imminent"],
		["only highlights a reset just past 24 hours", DAY + 60_000, 0.5, "soon"],
		["escalates an account at 25% used", 6 * HOUR, 0.25, "imminent"],
		["keeps an account below 25% used plain", 6 * HOUR, 0.24, undefined],
	])("%s", (_name, expiresInMs, used, tier) => {
		const text = resetText([codexResetReport("ws-team", used, [expiresInMs])]);
		const due = expiresInMs >= SEVEN_DAYS ? "7d" : expiresInMs >= DAY ? "1d" : "6h";
		const date = new Date(NOW + expiresInMs).toISOString().slice(0, 10);
		if (tier === undefined) {
			expect(text).toContain(`soonest expires in ${due} (${date})`);
			expect(text).not.toContain("▲");
		} else if (tier === "soon") {
			expect(text).toContain(`▲ 1 expires in ${due} (${date})`);
			expect(text).not.toContain("within 24h");
		} else {
			expect(text).toContain(`▲ 1 expires in ${due}`);
			expect(text).not.toContain(`▲ 1 expires in ${due} (`);
			expect(text).toContain("▲ 1 saved reset expires within 24h");
			expect(text).toContain(`7 days (7d) ${Math.round(used * 100)}% used`);
		}
	});

	it("measures a Claude grant only against the windows it clears", () => {
		// The Opus weekly cap is nearly spent, but this grant does not clear it.
		const usage = { "anthropic:5h": 0.1, "anthropic:7d": 0.2, "anthropic:7d:opus": 0.9 };
		const text = resetText([claudeResetReport(usage, [cedarGrant("cedar", 6 * HOUR)])]);
		expect(text).toContain("soonest expires in 6h");
		expect(text).not.toContain("▲");
	});

	it.each([
		["warns about a later Claude grant when the soonest one clears only a quiet window", "anthropic:5h", "6h"],
		["does not count a later Claude grant that clears only a quiet window", "anthropic:7d", "1h"],
	])("%s", (_name, soonestClears, warned) => {
		const clearing = (window: string) => ({
			clears: [window],
			program: window === "anthropic:5h" ? "juniper_tide" : "cedar_ember",
		});
		const laterClears = soonestClears === "anthropic:5h" ? "anthropic:7d" : "anthropic:5h";
		const report = claudeResetReport({ "anthropic:5h": 0.1, "anthropic:7d": 0.8 }, [
			cedarGrant("soonest", HOUR, clearing(soonestClears)),
			cedarGrant("later", 6 * HOUR, clearing(laterClears)),
		]);
		const text = resetText([report]);
		expect(text).toContain("▲ 1 saved reset expires within 24h");
		expect(text).toContain(`1 expires in ${warned}`);
	});

	it.each([
		["the account is not eligible", { eligible: false }],
		["nothing is redeemable", { redeemableCount: 0 }],
		["the server selected another grant", { nextCreditId: "other" }],
	])("offers no spend command when %s", (_name, inventory) => {
		const base = claudeResetReport({ "anthropic:5h": 0.6 }, [cedarGrant("cedar", 6 * HOUR)]);
		const text = resetText([{ ...base, resetCredits: { ...base.resetCredits!, ...inventory } }]);
		expect(text).toContain("▲ 1 saved reset expires within 24h");
		expect(text).not.toContain("/usage reset");
	});

	it("sanitizes and cuts the account in the TUI notice without splitting a character", () => {
		const base = claudeResetReport({ "anthropic:5h": 0.6 }, [cedarGrant("cedar", 6 * HOUR)]);
		const notice = (email: string) => claimResetExpiryNotice([{ ...base, metadata: { email } }], NOW, () => true)!;
		expect(notice("evil\u001b[2J\n\tname@example.test")).toBe(
			"Saved Anthropic reset on evil name@example.test expires in 6h · /usage",
		);
		const long = notice(`${"a".repeat(78)}😀😀@example.test`);
		expect(long.isWellFormed()).toBe(true);
		expect(long).toContain("…");
		expect(long).toEndWith(" expires in 6h · /usage");
	});

	const spendsByLastFive = "→ an open interactive omp session spends it by its last 5 min if eligible then";
	it.each([
		["yes", spendsByLastFive, false],
		["unset", "→ an open interactive omp session asks before spending it", false],
		["no", "→ not spent automatically", true],
	])("says what codexResets.autoRedeemWeekly=%s does with a weekly-governed expiring reset", (mode, verdict, lost) => {
		const text = resetText([codexResetReport("ws-team", 1, [6 * HOUR])], { "codexResets.autoRedeemWeekly": mode });
		expect(text).toContain(`${verdict}  (codexResets.autoRedeemWeekly: ${mode})\n`);
		expect(text.includes("within 24h and will be lost")).toBe(lost);
		expect(text).toContain(lost ? "spend it:  /usage reset" : "or now:  /usage reset");
	});

	it("does not forecast a Codex expiry redemption when salvage is disabled", () => {
		const settings = { "codexResets.expirySalvage": false, "codexResets.autoRedeemWeekly": "yes" };
		const text = resetText([codexResetReport("ws-team", 0.8, [6 * HOUR])], settings);
		expect(text).toContain("not spent automatically  (codexResets.expirySalvage: false)\n");
		expect(text).toContain("spend it:  /usage reset");
	});

	it("decides each provider's expiring reset by its own setting", () => {
		const text = resetText(
			[
				codexResetReport("ws-team", 1, [6 * HOUR]),
				claudeResetReport({ "anthropic:5h": 0.1, "anthropic:7d": 0.6 }, [cedarGrant("cedar", 3 * HOUR)]),
			],
			{ "codexResets.autoRedeemWeekly": "yes", "claudeResets.autoRedeemWeekly": "no" },
		);
		expect(text).toContain("▲ 2 saved resets expire within 24h\n");
		expect(text).toContain("(codexResets.autoRedeemWeekly: yes)");
		expect(text).toContain("→ not spent automatically  (claudeResets.autoRedeemWeekly: no)");
	});

	it("counts only expiring resets that the warned reset's setting decides", () => {
		const usage = { "anthropic:5h": 0.1, "anthropic:7d": 0.8, "anthropic:7d:fable": 0.6 };
		const fable = cedarGrant("fable", 12 * HOUR, { clears: ["anthropic:5h", "anthropic:7d:fable"] });
		const settings = { "claudeResets.autoRedeemWeekly": "no", "claudeResets.autoRedeemFable": "yes" };
		const text = resetText([claudeResetReport(usage, [cedarGrant("cedar", 6 * HOUR), fable])], settings);
		// The Fable reset follows its own key, so the weekly verdict covers the Cedar reset alone.
		expect(text).toContain("▲ 1 saved reset expires within 24h and will be lost\n");
		expect(text).toContain("→ not spent automatically  (claudeResets.autoRedeemWeekly: no)");
	});

	const unavailable = { usable: false, status: "unavailable" } as const;
	it.each<[string, UsageResetCredit[], string, boolean]>([
		[
			"an unavailable grant behind the selected one",
			[cedarGrant("selected", 20 * DAY), cedarGrant("behind", 6 * HOUR, { ...unavailable, remainingCount: 2 })],
			"✦ 3 saved resets · 1 usable now · ▲ 2 expire, soonest in 6h",
			false,
		],
		[
			"a paused grant",
			[cedarGrant("paused", 6 * HOUR, { usable: false, status: "paused" })],
			"✦ 1 saved reset · 0 usable now · ▲ 1 expires in 6h",
			false,
		],
		[
			"the selected grant among several",
			[
				cedarGrant("selected", 6 * HOUR),
				cedarGrant("next", 10 * HOUR, unavailable),
				cedarGrant("later", 30 * DAY, unavailable),
			],
			"✦ 3 saved resets · 1 usable now · ▲ 2 expire, soonest in 6h",
			true,
		],
	])("counts %s among the expiring Claude resets", (_name, grants, header, eligibleNow) => {
		const report = claudeResetReport({ "anthropic:5h": 0.1, "anthropic:7d": 0.5 }, grants);
		const text = resetText([report], { "claudeResets.autoRedeemWeekly": "yes" });
		const expiring = header.includes("▲ 2") ? "2 saved resets expire" : "1 saved reset expires";
		expect(text).toContain(header);
		expect(text).toContain(`▲ ${expiring} within 24h\n`);
		const eligibility = eligibleNow ? "" : " · not eligible now";
		expect(text).toContain(`${spendsByLastFive}  (claudeResets.autoRedeemWeekly: yes)${eligibility}\n`);
		// Only a reset the provider lets omp spend now gets a command that spends it.
		expect(text.includes("/usage reset")).toBe(eligibleNow);
	});

	const sonnetSpent = { "anthropic:5h": 0.5, "anthropic:7d": 0.5, "anthropic:7d:sonnet": 1 };
	it.each<[string, Record<string, number>, Partial<UsageResetCredit>, number, boolean]>([
		[
			"keeps the spend conditional when the exhausted window that makes a grant usable may reset first",
			{ "anthropic:5h": 1, "anthropic:7d": 0.5 },
			{ requiresLimit: true },
			0,
			true,
		],
		[
			"marks a grant not eligible now, not lost, while a window it does not clear is exhausted",
			sonnetSpent,
			{},
			0,
			false,
		],
		["leaves eligibility unmarked on a report too old for the planner", sonnetSpent, {}, 20 * 60_000, true],
	])("%s", (_name, usage, grant, fetchedAgoMs, eligibleNow) => {
		const report = {
			...claudeResetReport(usage, [cedarGrant("cedar", 6 * HOUR, grant)]),
			fetchedAt: NOW - fetchedAgoMs,
		};
		const text = resetText([report], {
			"claudeResets.autoRedeem5h": "yes",
			"claudeResets.autoRedeemWeekly": "yes",
			"claudeResets.salvageHorizonHours": 0,
		});
		const verdict = text.match(
			/→ an open interactive omp session spends it by its last 5 min if eligible then {2}\(claudeResets\.autoRedeem\w+: yes\)(.*)\n/,
		);
		expect(verdict?.[1]).toBe(eligibleNow ? "" : " · not eligible now");
		expect(text).not.toContain("will be lost");
		expect(text).toContain("or now:  /usage reset");
	});
});

describe("formatUsageHistory", () => {
	const NOW_MS = Date.now();
	const SINCE = NOW_MS - SEVEN_DAYS;

	function historyEntry(recordedAt: number, usedFraction: number | undefined, overrides?: Record<string, unknown>) {
		const email = "dummy.primary@example.test";
		const window = { limitId: "anthropic:5h", label: "Session", windowLabel: "5 Hour" };
		return {
			recordedAt,
			provider: "anthropic",
			accountKey: `oauth|email:${email}`,
			email,
			...window,
			usedFraction,
			status: "ok" as const,
			...overrides,
		};
	}
	const shared = { provider: "openai-codex", email: "dummy.shared@example.test", limitId: "openai-codex:primary" };
	const codexHistory = [
		historyEntry(NOW_MS - HOUR, 0.1, { ...shared, accountKey: "codex|team", accountId: "acct-team" }),
		historyEntry(NOW_MS - HOUR, 0.5, { ...shared, accountKey: "codex|pro", accountId: "acct-pro" }),
	];

	it("renders one series per account window with latest and peak percentages", () => {
		const entries = [0.2, 0.95, 0.4].map((used, index) => historyEntry(SINCE + (index + 1) * 50 * HOUR, used));
		const text = stripVTControlCharacters(formatUsageHistory(entries, SINCE, NOW_MS));
		expect(text).toContain("Anthropic");
		expect(text).toContain("dummy.primary@example.test");
		// Window label is appended when the limit label doesn't carry it.
		expect(text).toContain("Session (5 Hour)");
		expect(text).toContain("latest 40.0% · peak 95.0% · 3 snapshots");
	});

	it("qualifies Codex accounts that share an email the way the main view does", () => {
		const history = [
			...codexHistory,
			// Anthropic multi-org logins share email and account uuid; the main view's qualifier is Codex-only.
			historyEntry(NOW_MS - HOUR, 0.3, { accountKey: "anthropic|org-a", accountId: "uuid-user" }),
			historyEntry(NOW_MS - HOUR, 0.4, { accountKey: "anthropic|org-b", accountId: "uuid-user" }),
		];
		const text = stripVTControlCharacters(formatUsageHistory(history, SINCE, NOW_MS));
		const accountLines = text.split("\n").filter(line => line.startsWith("  ") && !line.startsWith("    "));
		expect(accountLines.toSorted()).toEqual([
			"  dummy.primary@example.test",
			"  dummy.primary@example.test",
			"  dummy.shared@example.test · acct-pro",
			"  dummy.shared@example.test · acct-team",
		]);
	});

	it("redacts account labels and the Codex account ids shown as same-email qualifiers", () => {
		const history = [historyEntry(NOW_MS - HOUR, 0.2), ...codexHistory];
		const redaction = buildRedactionMap(collectHistoryIdentityStrings(history));
		const text = stripVTControlCharacters(formatUsageHistory(history, SINCE, NOW_MS, redaction));
		for (const secret of ["dummy.primary@example.test", "dummy.shared@example.test", "acct-team", "acct-pro"]) {
			expect(text).not.toContain(secret);
		}
		for (const id of ["dummy.primary@example.test", "acct-team", "acct-pro"])
			expect(text).toContain(redaction.get(id)!);
	});
});

describe("usage command configuration", () => {
	it("uses PI_CONFIG_FILES account policies during auth discovery", async () => {
		using tempDir = TempDir.createSync("omp-usage-overlay-");
		const overlayPath = tempDir.join("overlay.yml");
		const policy = (email: string, extra: Record<string, unknown>) => ({
			auth: { accountPolicies: [{ provider: "openai-codex", account: { email }, ...extra }] },
		});
		const overlay = { ...policy("overlay@example.test", { priority: 20 }), retry: { usageReservePct: 17 } };
		await Bun.write(
			tempDir.join("config.yml"),
			Bun.YAML.stringify(policy("stale@example.test", { unsupported: true })),
		);
		await Bun.write(overlayPath, Bun.YAML.stringify(overlay));
		const proc = Bun.spawn(
			[process.execPath, path.join(import.meta.dir, "..", "src", "cli.ts"), "usage", "invalidate"],
			{
				stdout: "pipe",
				stderr: "pipe",
				env: { ...process.env, NO_COLOR: "1", PI_CODING_AGENT_DIR: tempDir.path(), PI_CONFIG_FILES: overlayPath },
			},
		);
		const [exitCode, output, error] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		expect(error).toBe("");
		expect(exitCode).toBe(0);
		expect(output).toBe("Invalidated cached usage reports for all providers.\n");
	});
});

describe("omp usage accounts", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("lists the identity keys that restrict a session, and no token material", async () => {
		const authStorage = memoryAuthStorage();
		await authStorage.credentials.set("anthropic", [
			oauth("access-team", { email: "dev@example.com", orgId: "org-team", orgName: "Team" }),
			oauth("access-personal", { email: "dev@example.com", orgId: "org-personal" }),
			{ type: "api_key", key: "sk-stored" },
		]);
		await authStorage.credentials.set("openai-codex", oauth("access-codex", { accountId: "acct-codex" }));
		useUsageEnv(authStorage);
		// The command closes the storage it discovered; keep it open to check the keys after.
		vi.spyOn(authStorage, "close").mockImplementation(() => {});

		try {
			type Listed = {
				provider: string;
				credentialId: number;
				type: "oauth" | "api_key";
				identityKey: string | null;
				email?: string;
				accountId?: string;
				orgId?: string;
				orgName?: string;
			};
			const stored = authStorage.credentials.list();
			const storedId = (provider: string, index: number) => {
				const row = stored.filter(entry => entry.provider === provider)[index];
				if (!row) throw new Error(`Expected stored ${provider} credential #${index}`);
				return row.id;
			};
			const { accounts } = await runUsageJson<{ accounts: Listed[] }>({ action: "accounts" });
			expect(accounts).toEqual([
				{
					provider: "anthropic",
					credentialId: storedId("anthropic", 0),
					type: "oauth",
					identityKey: "email:dev@example.com|org:org-team",
					email: "dev@example.com",
					orgId: "org-team",
					orgName: "Team",
				},
				{
					provider: "anthropic",
					credentialId: storedId("anthropic", 1),
					type: "oauth",
					identityKey: "email:dev@example.com|org:org-personal",
					email: "dev@example.com",
					orgId: "org-personal",
				},
				{
					provider: "anthropic",
					credentialId: storedId("anthropic", 2),
					type: "api_key",
					identityKey: null,
				},
				{
					provider: "openai-codex",
					credentialId: storedId("openai-codex", 0),
					type: "oauth",
					identityKey: "account:acct-codex",
					accountId: "acct-codex",
				},
			]);
			// Each listed key, used as a pool, routes a session to exactly that account.
			for (const [index, account] of accounts.entries()) {
				if (account.identityKey === null) continue;
				authStorage.sessions.restrict(account.provider, `pooled-${index}`, [account.identityKey]);
			}
			expect(await authStorage.keys.get("anthropic", "pooled-0")).toBe("access-team");
			expect(await authStorage.keys.get("anthropic", "pooled-1")).toBe("access-personal");

			let out = captureOutput();
			await runUsageCommand({ action: "accounts" });
			const text = stripVTControlCharacters(out.stdout);
			for (const account of accounts) {
				if (account.type === "oauth" && account.identityKey !== null) expect(text).toContain(account.identityKey);
			}
			expect(text).not.toMatch(/access-|refresh-|sk-stored/);

			out = captureOutput();
			await runUsageCommand({ action: "accounts", json: true });
			expect(out.stdout).not.toMatch(/access-|refresh-|sk-stored/);
		} finally {
			vi.restoreAllMocks();
			authStorage.close();
		}
	});

	it("lists disabled tombstones and active blocks without token material", async () => {
		const authStorage = memoryAuthStorage();
		await authStorage.credentials.set("anthropic", [
			oauth("access-blocked", { email: "blocked@example.com", orgId: "org-blocked" }),
			oauth("access-dead", { email: "dead@example.com", orgId: "org-dead" }),
		]);
		const [blocked, dead] = authStorage.credentials.list("anthropic");
		if (!blocked || !dead) throw new Error("Expected stored OAuth credentials");
		authStorage.blocks.upsert({
			credentialId: blocked.id,
			providerKey: "anthropic:oauth",
			blockScope: OAUTH_ORG_POLICY_BLOCK_SCOPE,
			blockedUntilMs: Date.now() + HOUR,
		});
		const latestUntilMs = Date.now() + 2 * HOUR;
		authStorage.blocks.upsert({
			credentialId: blocked.id,
			providerKey: "anthropic:oauth",
			blockScope: "tier:fable",
			blockedUntilMs: latestUntilMs,
		});
		const leakedRefresh = "refresh-dead-token-123";
		await authStorage.credentials.disable(
			dead.id,
			`oauth refresh failed: upstream echoed {"error":"invalid_grant","refresh":"${leakedRefresh}"}`,
		);
		useUsageEnv(authStorage);
		vi.spyOn(authStorage, "close").mockImplementation(() => {});

		try {
			const out = captureOutput();
			await runUsageCommand({ action: "accounts", json: true });
			const payload = JSON.parse(out.stdout) as {
				accounts: Array<{
					provider: string;
					credentialId: number;
					type: string;
					identityKey: string | null;
					email?: string;
					orgId?: string;
					disabled?: { cause: string; atMs?: number };
					blockedUntilMs?: number;
				}>;
			};
			expect(payload.accounts).toEqual([
				{
					provider: "anthropic",
					credentialId: blocked.id,
					type: "oauth",
					identityKey: "email:blocked@example.com|org:org-blocked",
					email: "blocked@example.com",
					orgId: "org-blocked",
					blockedUntilMs: latestUntilMs,
				},
				{
					provider: "anthropic",
					credentialId: dead.id,
					type: "oauth",
					identityKey: "email:dead@example.com|org:org-dead",
					email: "dead@example.com",
					orgId: "org-dead",
					disabled: { cause: "oauth_refresh_failed", atMs: expect.any(Number) },
				},
			]);
			expect(out.stdout).not.toMatch(/access-|refresh-/);
			expect(out.stdout).not.toContain(leakedRefresh);
			expect(out.stdout).not.toMatch(/invalid_grant|upstream echoed/);
		} finally {
			vi.restoreAllMocks();
			authStorage.close();
		}
	});

	it("lists a disabled workspace beside a live sibling with the same email", async () => {
		const authStorage = memoryAuthStorage();
		await authStorage.credentials.set("anthropic", [
			oauth("access-team", { email: "shared@example.test", orgId: "org-team", orgName: "Team" }),
			oauth("access-personal", { email: "shared@example.test", orgId: "org-personal", orgName: "Personal" }),
		]);
		const [team, personal] = authStorage.credentials.list("anthropic");
		if (!team || !personal) throw new Error("Expected stored OAuth credentials");
		await authStorage.credentials.disable(personal.id, "oauth refresh failed: invalid_grant");
		useUsageEnv(authStorage);
		vi.spyOn(authStorage, "close").mockImplementation(() => {});

		try {
			const { accounts } = await runUsageJson<{ accounts: unknown[] }>({ action: "accounts" });
			expect(accounts).toEqual([
				{
					provider: "anthropic",
					credentialId: team.id,
					type: "oauth",
					identityKey: "email:shared@example.test|org:org-team",
					email: "shared@example.test",
					orgId: "org-team",
					orgName: "Team",
				},
				{
					provider: "anthropic",
					credentialId: personal.id,
					type: "oauth",
					identityKey: "email:shared@example.test|org:org-personal",
					email: "shared@example.test",
					orgId: "org-personal",
					orgName: "Personal",
					disabled: { cause: "oauth_refresh_failed", atMs: expect.any(Number) },
				},
			]);
		} finally {
			vi.restoreAllMocks();
			authStorage.close();
		}
	});

	it("keeps the text listing on the live OAuth snapshot", async () => {
		const authStorage = memoryAuthStorage();
		await authStorage.credentials.set(
			"anthropic",
			oauth("access-live", { email: "live@example.com", orgId: "org-live" }),
		);
		useUsageEnv(authStorage);
		vi.spyOn(authStorage, "close").mockImplementation(() => {});
		const listDisabled = vi.spyOn(authStorage.credentials, "listDisabled");
		const listBlocks = vi.spyOn(authStorage.blocks, "list");

		try {
			const out = captureOutput();
			await runUsageCommand({ action: "accounts" });
			const text = stripVTControlCharacters(out.stdout);
			expect(text).toContain("email:live@example.com|org:org-live");
			expect(listDisabled).not.toHaveBeenCalled();
			expect(listBlocks).not.toHaveBeenCalled();
		} finally {
			vi.restoreAllMocks();
			authStorage.close();
		}
	});

	it("fails JSON inventory when disabled tombstones cannot be read", async () => {
		const authStorage = memoryAuthStorage();
		await authStorage.credentials.set(
			"anthropic",
			oauth("access-live", { email: "live@example.com", orgId: "org-live" }),
		);
		useUsageEnv(authStorage);
		vi.spyOn(authStorage, "close").mockImplementation(() => {});
		vi.spyOn(authStorage.credentials, "listDisabled").mockRejectedValue(
			new AuthBrokerError("Auth broker request failed: 500 Internal Server Error", { status: 500 }),
		);

		try {
			process.exitCode = 0;
			const out = captureOutput();
			await runUsageCommand({ action: "accounts", json: true });
			expect(out.stdout).toBe("");
			expect(stripVTControlCharacters(out.stderr)).toContain(
				"Auth broker request failed: 500 Internal Server Error",
			);
			expect(process.exitCode).toBe(1);
		} finally {
			process.exitCode = 0;
			vi.restoreAllMocks();
			authStorage.close();
		}
	});

	it("filters disabled rows through the broker account pool", async () => {
		const brokerStorage = memoryAuthStorage();
		await brokerStorage.credentials.set("anthropic", [
			oauth("access-team", { email: "shared@example.test", orgId: "org-team" }),
			oauth("access-personal", { email: "shared@example.test", orgId: "org-personal" }),
		]);
		await brokerStorage.credentials.set("fireworks", oauth("access-fw", { email: "fw@example.test" }));
		const [team, personal] = brokerStorage.credentials.list("anthropic");
		const [fireworks] = brokerStorage.credentials.list("fireworks");
		if (!team || !personal || !fireworks) throw new Error("Expected stored OAuth credentials");
		for (const row of [team, personal, fireworks]) {
			await brokerStorage.credentials.disable(row.id, "oauth refresh failed: invalid_grant");
		}
		const handle = startAuthBroker({
			storage: brokerStorage,
			bind: "127.0.0.1:0",
			bearerTokens: ["accounts-bearer"],
			disableRefresher: true,
		});
		const client = new AuthBrokerClient({ url: handle.url, token: "accounts-bearer" });
		const initial = await client.fetchSnapshot();
		if (initial.status !== 200) throw new Error("expected a broker snapshot");
		const accountPool: AuthBrokerAccountPool = new Map<string, ReadonlySet<string> | AuthBrokerProviderPool>([
			["*", { accounts: new Set<string>(), apiKeys: false }],
			["anthropic", new Set(["email:shared@example.test|org:org-team"])],
		]);
		const remote = new RemoteAuthCredentialStore({
			client,
			initialSnapshot: initial.snapshot,
			streamSnapshots: false,
			accountPool,
		});
		const clientStorage = new AuthStorage(remote);
		try {
			await clientStorage.credentials.reload();
			useUsageEnv(clientStorage);
			vi.spyOn(clientStorage, "close").mockImplementation(() => {});
			const out = captureOutput();
			await runUsageCommand({ action: "accounts", json: true });
			const payload = JSON.parse(out.stdout) as { accounts: unknown[] };
			expect(payload.accounts).toEqual([
				{
					provider: "anthropic",
					credentialId: team.id,
					type: "oauth",
					identityKey: "email:shared@example.test|org:org-team",
					email: "shared@example.test",
					orgId: "org-team",
					disabled: { cause: "oauth_refresh_failed", atMs: expect.any(Number) },
				},
			]);
		} finally {
			vi.restoreAllMocks();
			clientStorage.close();
			await handle.close();
			brokerStorage.close();
		}
	});
});

describe("omp usage account policy", () => {
	let tempDir: TempDir;

	beforeEach(() => {
		tempDir = TempDir.createSync("omp-usage-policy-");
		setAgentDir(tempDir.path());
	});

	afterEach(() => {
		vi.restoreAllMocks();
		__resetDirsFromEnvForTests();
		// The command's ModelRegistry opened `<agentDir>/models.db`; Windows cannot delete it while open.
		closeModelCache();
		tempDir.removeSync();
	});

	it.each([false, true])("matches each account's policy before --redact masks it (redact: %p)", async redact => {
		/** Claude 5-hour utilization by bearer; every other request is unknown to the fake API. */
		const fiveHour: Record<string, number> = { "Bearer claude-main": 99, "Bearer claude-spare": 40 };
		const usageFetch = fakeFetch(async (input, init) => {
			const used = fiveHour[new Headers(init?.headers).get("authorization") ?? ""];
			if (!new URL(String(input)).pathname.endsWith("/api/oauth/usage") || used === undefined) {
				return new Response("not found", { status: 404 });
			}
			return Response.json({
				five_hour: { utilization: used, resets_at: new Date(Date.now() + 2 * HOUR).toISOString() },
			});
		});
		const main = { provider: "anthropic", account: { email: "main@example.test" } };
		const authStorage = memoryAuthStorage({
			usageFetch,
			accountPolicies: [{ ...main, priority: 20, reservePct: 2, reclaimAbovePct: 30 }],
		});
		await authStorage.credentials.set("anthropic", [
			oauth("claude-main", { email: "main@example.test" }),
			oauth("claude-spare", { email: "spare@example.test" }),
		]);
		await authStorage.credentials.set("openai-codex", oauth("codex", { email: "codex@example.test" }));
		useUsageEnv(authStorage, Settings.isolated({ "retry.usageReservePct": 10 }));
		const out = captureOutput();

		await runUsageCommand({ json: true, redact, noExtensions: true });

		const payload: {
			reports: Array<{ provider: string; policy?: unknown; limits: Array<{ amount: { usedFraction?: number } }> }>;
			accountsWithoutUsage: Array<{ provider: string; policy?: unknown }>;
		} = JSON.parse(out.stdout);
		const policyFor = (used: number) =>
			payload.reports.find(r => r.provider === "anthropic" && r.limits.some(l => l.amount.usedFraction === used))
				?.policy;
		expect(policyFor(0.99)).toEqual({
			...overrideReserve(20, 2),
			reclaimAbovePct: 30,
			state: "inside-reserve",
			remainingPct: 1,
		});
		expect(policyFor(0.4)).toEqual({ ...globalReserve(10), state: "eligible", remainingPct: 60 });
		// Codex has no account policy, so its unreported account carries none, as in the text view.
		const codex = payload.accountsWithoutUsage.find(account => account.provider === "openai-codex");
		expect(codex?.provider).toBe("openai-codex");
		expect(codex).not.toHaveProperty("policy");
		expect(out.stdout.includes("main@example.test")).toBe(!redact);
	});

	it.each([
		{ json: false, redact: false },
		{ json: false, redact: true },
		{ json: true, redact: false },
		{ json: true, redact: true },
	])("shows active org policy rejections without usage or reserve policy (%p)", async ({ json, redact }) => {
		const notFound = fakeFetch(async () => new Response("not found", { status: 404 }));
		const authStorage = memoryAuthStorage({ usageFetch: notFound });
		const now = Date.now();
		const blockedUntilMs = now + HOUR;
		const email = "shared@example.test";
		const orgName = "Restricted Workspace";
		await authStorage.credentials.set(
			"anthropic",
			["restricted-org", "expired-org", "meter-limited-org"].map(orgId =>
				oauth(`token-for-${orgId}`, { email, orgId, ...(orgId === "restricted-org" ? { orgName } : {}) }),
			),
		);
		for (const { id, credential } of authStorage.credentials.list("anthropic")) {
			if (credential.type !== "oauth") throw new Error("Expected OAuth credential");
			authStorage.blocks.upsert({
				credentialId: id,
				providerKey: "anthropic:oauth",
				blockScope: credential.orgId === "meter-limited-org" ? "tier:fable" : OAUTH_ORG_POLICY_BLOCK_SCOPE,
				blockedUntilMs: credential.orgId === "expired-org" ? now - 1 : blockedUntilMs,
			});
		}
		useUsageEnv(authStorage);
		const out = captureOutput();

		await runUsageCommand({ json, redact, noExtensions: true });

		const { stdout } = out;
		expect(stdout.match(/rejected by org policy/g)).toHaveLength(1);
		expect(stdout.includes(email)).toBe(!redact);
		expect(stdout.includes(orgName)).toBe(!redact);
		expect(stdout).not.toContain("token-for-restricted-org");
		if (json) {
			const payload = JSON.parse(stdout);
			expect(payload.reports).toEqual([]);
			expect(payload.orgPolicyRejectedAccounts).toEqual([
				{
					provider: "anthropic",
					type: "oauth",
					email: redact ? "sh*" : email,
					orgId: redact ? "re*" : "restricted-org",
					orgName: redact ? "Re*" : orgName,
					status: "rejected by org policy",
					eligible: false,
					blockedUntilMs,
				},
			]);
		} else {
			const text = stripVTControlCharacters(stdout);
			expect(text).toContain("no usage data");
			expect(text).toContain(`${redact ? "sh* · Re*" : `${email} · ${orgName}`} — rejected by org policy`);
		}
	});

	it("omits disabled tombstone identity keys from omp usage --json --redact", async () => {
		const notFound = fakeFetch(async () => new Response("not found", { status: 404 }));
		const authStorage = memoryAuthStorage({ usageFetch: notFound });
		await authStorage.credentials.set(
			"anthropic",
			oauth("access-dead", { email: "dead@example.test", orgId: "org-dead", orgName: "Dead Org" }),
		);
		const [dead] = authStorage.credentials.list("anthropic");
		if (!dead) throw new Error("Expected stored OAuth credential");
		await authStorage.credentials.disable(dead.id, "oauth refresh failed: invalid_grant");
		useUsageEnv(authStorage);
		const out = captureOutput();

		await runUsageCommand({ json: true, redact: true, noExtensions: true });

		const payload = JSON.parse(out.stdout) as { disabledCredentials: Array<Record<string, unknown>> };
		expect(payload.disabledCredentials).toHaveLength(1);
		expect(payload.disabledCredentials[0]).not.toHaveProperty("identityKey");
		expect(out.stdout).not.toMatch(/dead@example\.test|org-dead|Dead Org|email:dead/);
	});
});

describe("omp usage reset", () => {
	type ResetRequest = { method: string; path: string; bearer: string | null; body?: Record<string, unknown> };
	type ListedCredit = { id: string; expiresAt?: string; title?: string };
	type ListedAccount = { provider: string; credentialId: number; redeemableCount: number; credits: ListedCredit[] } & {
		orgName?: string;
		nextCreditId?: string;
		soonestExpiry?: string;
	};
	const soon = new Date(Date.now() + 2 * DAY).toISOString();
	const late = new Date(Date.now() + 20 * DAY).toISOString();
	const teamCredits = [
		["credit-late", late],
		["credit-soon", soon],
	];
	const identities = ["dev@example.test", "spare@example.test", "acct-team", "org-claude", "Acme Corp"];

	let requests: ResetRequest[];
	/** Codex consume answer; an Error stands in for a dropped connection, `stall` for one that never answers. */
	let codexConsume: { status: number; body: unknown } | Error | "stall";
	/** Codex listing faults by bearer: `unavailable` fails upstream, `stall` never answers. */
	let codexListFaults: Record<string, "unavailable" | "stall">;
	/** How many of its two credits `codex-team`'s listing shows. */
	let codexTeamCredits: number;
	/** Title Anthropic gives the Claude grant. */
	let claudeGrantLabel: string;
	/** Replaces the default one-grant Claude Cedar status when set. */
	let claudeCedar: Record<string, unknown> | undefined;
	let authStorage: AuthStorage;
	let out: CapturedOutput;
	/** Settles once the command has listed the Codex accounts. */
	let listed: PromiseWithResolvers<void>;
	let tempDir: TempDir;
	const envKeys = ["PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"];
	const originalEnv = envKeys.map(key => process.env[key]);

	/** A response that never arrives; it rejects once the request's signal aborts. */
	const stall = (init?: RequestInit): Promise<Response> => {
		const stalled = Promise.withResolvers<Response>();
		init?.signal?.addEventListener("abort", () => stalled.reject(init.signal?.reason));
		return stalled.promise;
	};

	/** Claude usage at its 5-hour limit with one usable saved reset clearing it. */
	const claudeUsage = () => {
		const at = (ms: number) => new Date(Date.now() + ms).toISOString();
		const grant = {
			id: "saved-reset",
			label: claudeGrantLabel,
			resets_total: 1,
			resets_left: 1,
			clears: ["five_hour"],
		};
		const use = { usable_now: true, use_requires_limit: true, percent_used: { five_hour: 100 }, blocking: [] };
		return {
			five_hour: { utilization: 100, resets_at: at(2 * HOUR) },
			seven_day: { utilization: 40, resets_at: at(72 * HOUR) },
			cedar_ember: claudeCedar ?? {
				eligible: true,
				at_limit: true,
				exhausted: ["five_hour"],
				next_grant_id: "saved-reset",
				grants: [{ ...grant, ...use, starts_at: at(-HOUR), ends_at: soon, paused: false }],
			},
		};
	};

	/** Codex and Claude reset endpoints: `codex-team` banks two credits, `codex-spare` none, Claude one grant. */
	const usageFetch = fakeFetch(async (input, init) => {
		const { pathname } = new URL(String(input));
		const bearer = new Headers(init?.headers).get("authorization");
		const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
		requests.push({ method: init?.method ?? "GET", path: pathname, bearer, ...(body ? { body } : {}) });
		if (pathname.endsWith("/wham/rate-limit-reset-credits/consume")) {
			if (codexConsume instanceof Error) throw codexConsume;
			if (codexConsume === "stall") return stall(init);
			return Response.json(codexConsume.body, { status: codexConsume.status });
		}
		if (pathname.endsWith("/wham/rate-limit-reset-credits")) {
			listed.resolve();
			const fault = codexListFaults[bearer ?? ""];
			if (fault === "unavailable") return new Response("upstream unavailable", { status: 503 });
			if (fault === "stall") return stall(init);
			const banked = bearer === "Bearer codex-team" || bearer === "Bearer broker-codex";
			const credits = banked
				? [
						{ id: "credit-late", status: "available", expires_at: late },
						{
							id: "credit-soon",
							status: "available",
							expires_at: soon,
							description: "Banked for dev@example.test",
						},
					].slice(0, bearer === "Bearer codex-team" ? codexTeamCredits : undefined)
				: [];
			return Response.json({ credits, available_count: credits.length });
		}
		if (pathname.endsWith("/reset_rate_limits")) {
			return Response.json({ result: "reset", resets_left: 0, cleared: ["five_hour"] });
		}
		if (pathname.endsWith("/api/oauth/usage")) return Response.json(claudeUsage());
		return new Response("not found", { status: 404 });
	});

	const consumes = () => requests.filter(request => request.method === "POST");
	const reset = (options: { target?: string; provider?: string; json?: boolean; redact?: boolean } = {}) =>
		runUsageCommand({ action: "reset", noExtensions: true, ...options });
	const listedAccounts = (): ListedAccount[] => {
		const parsed: { accounts: ListedAccount[] } = JSON.parse(out.stdout);
		return parsed.accounts;
	};
	/** Shortens AbortSignal timeouts so stalled requests give up within the test. */
	const shortenTimeouts = () => {
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => timeout(Math.min(ms, 50)));
	};

	beforeEach(async () => {
		requests = [];
		listed = Promise.withResolvers<void>();
		tempDir = TempDir.createSync("omp-usage-reset-");
		setAgentDir(tempDir.path());
		codexConsume = { status: 200, body: { code: "reset" } };
		codexListFaults = {};
		codexTeamCredits = 2;
		claudeGrantLabel = "Reset for dev@example.test (Acme Corp)";
		claudeCedar = undefined;
		authStorage = memoryAuthStorage({ usageFetch });
		await authStorage.credentials.set("openai-codex", [
			oauth("codex-team", { email: "dev@example.test", accountId: "acct-team" }),
			oauth("codex-spare", { email: "spare@example.test", accountId: "acct-spare" }),
		]);
		const claudeIdentity = { email: "dev@example.test", orgId: "org-claude", orgName: "Acme Corp" };
		await authStorage.credentials.set("anthropic", oauth("claude-max", claudeIdentity));
		useUsageEnv(authStorage);
		out = captureOutput();
		process.exitCode = 0;
	});

	afterEach(() => {
		vi.restoreAllMocks();
		process.exitCode = 0;
		envKeys.forEach((key, index) => {
			if (originalEnv[index] === undefined) delete process.env[key];
			else process.env[key] = originalEnv[index];
		});
		__resetDirsFromEnvForTests();
		// The command's ModelRegistry opened `<agentDir>/models.db`; Windows cannot delete it while open.
		closeModelCache();
		tempDir.removeSync();
	});

	function credentialIds() {
		const [team, spare] = authStorage.oauth.accounts("openai-codex").map(account => account.credentialId);
		const [claude] = authStorage.oauth.accounts("anthropic").map(account => account.credentialId);
		return { team, spare, claude };
	}

	it("lists every stored Codex and Claude account by credential id and spends nothing", async () => {
		const { team, spare, claude } = credentialIds();
		await reset();
		const text = stripVTControlCharacters(out.stdout);
		expect(text).toContain(`[OpenAI Codex · openai-codex/${team}]: 2 saved, 2 usable now, expires ${soon}`);
		expect(text).toContain(`spare@example.test [OpenAI Codex · openai-codex/${spare}]: 0 saved, 0 usable now`);
		expect(text).toContain(`dev@example.test · Acme Corp [Anthropic · anthropic/${claude}]: 1 saved, 1 usable now`);
		expect(text).toContain("omp usage reset <provider>/<credential id>");
		expect(consumes()).toEqual([]);
		expect(process.exitCode).toBe(0);
	});

	it("claims no coverage for Codex credits, whose listing does not report what they clear", async () => {
		await reset({ provider: "codex" });
		const creditLines = stripVTControlCharacters(out.stdout)
			.split("\n")
			.filter(line => /^\s+credit-(late|soon) /.test(line));
		expect(creditLines).toHaveLength(2);
		for (const line of creditLines) expect(line).not.toMatch(/clears/);
		expect(consumes()).toEqual([]);
	});

	it("prints credential ids, credit ids and expiries as JSON", async () => {
		const { team, spare, claude } = credentialIds();
		await reset({ json: true });
		const rows = listedAccounts().map(account => [
			account.provider,
			account.credentialId,
			account.redeemableCount,
			account.nextCreditId,
			account.soonestExpiry,
			account.credits.map(credit => [credit.id, credit.expiresAt]),
		]);
		expect(rows).toEqual([
			["openai-codex", team, 2, undefined, soon, teamCredits],
			["openai-codex", spare, 0, undefined, undefined, []],
			["anthropic", claude, 1, "saved-reset", soon, [["saved-reset", soon]]],
		]);
		expect(consumes()).toEqual([]);
	});

	it("lists only the --provider alias's accounts", async () => {
		const { claude } = credentialIds();
		await reset({ provider: "claude", json: true });
		expect(listedAccounts().map(account => [account.provider, account.credentialId])).toEqual([
			["anthropic", claude],
		]);
		expect(requests.some(request => request.path.includes("/wham/"))).toBe(false);
	});

	it.each([
		["text", false],
		["JSON", true],
	])("masks account identities in the --redact %s listing and keeps credential ids", async (_format, json) => {
		const { team } = credentialIds();
		await reset({ json, redact: true });
		for (const identity of identities) expect(out.stdout).not.toContain(identity);
		expect(stripVTControlCharacters(out.stdout)).toContain(json ? `"credentialId": ${team}` : `openai-codex/${team}`);
	});

	/** Organizations named like the `codex` alias (inside `openai-codex`) and like the Claude grant id. */
	async function storeIdentitiesMatchingIds(): Promise<void> {
		const codex = { email: "dev@example.test", accountId: "acct-team", orgName: "codex" };
		await authStorage.credentials.set("openai-codex", [oauth("codex-team", codex)]);
		const claude = { email: "dev@example.test", orgId: "org-overlap", orgName: "saved-reset" };
		await authStorage.credentials.set("anthropic", oauth("claude-max", claude));
	}

	it.each([
		["", false, "Reset applied for de* (OpenAI Codex)"],
		[" when the account's identity matches a provider id", true, "Reset applied for de* · co* (OpenAI Codex)"],
	])("spends on the stored account, not the masked label, under --redact%s", async (_case, matching, message) => {
		if (matching) await storeIdentitiesMatchingIds();
		await reset({ target: `codex/${credentialIds().team}`, redact: true });
		for (const identity of identities) expect(out.stdout).not.toContain(identity);
		expect(stripVTControlCharacters(out.stdout)).toContain(message);
		expect(consumes().map(request => [request.bearer, request.body?.account_id])).toEqual([
			["Bearer codex-team", "acct-team"],
		]);
		expect(process.exitCode).toBe(0);
	});

	it("keeps spend targets canonical in a --redact text listing when identities match them", async () => {
		await storeIdentitiesMatchingIds();
		const { team, claude } = credentialIds();
		await reset({ redact: true });
		const text = stripVTControlCharacters(out.stdout);
		expect(text).toContain(`de* · co* [OpenAI Codex · openai-codex/${team}]`);
		expect(text).toContain(`de* · sa* [Anthropic · anthropic/${claude}]`);
	});

	it("keeps provider, credit and grant ids canonical in a --redact JSON listing when identities match them", async () => {
		await storeIdentitiesMatchingIds();
		const { team, claude } = credentialIds();
		await reset({ json: true, redact: true });
		const rows = listedAccounts().map(account => [
			account.provider,
			account.credentialId,
			account.orgName,
			account.nextCreditId,
			account.credits.map(credit => [credit.id, credit.expiresAt]),
		]);
		expect(rows).toEqual([
			["openai-codex", team, "co*", undefined, teamCredits],
			["anthropic", claude, "sa*", "saved-reset", [["saved-reset", soon]]],
		]);
	});

	it.each([
		[
			"another letter case",
			"Dev@Example.test",
			"acme corp",
			"Reset for dev@example.test (Acme Corp)",
			"Reset for De* (ac*)",
		],
		["non-ASCII letters", "dev@example.test", "İstanbul", "Reset for İstanbul", "Reset for İs*"],
		[
			"the lowercase form of non-ASCII letters",
			"dev@example.test",
			"İstanbul",
			"Reset for i\u0307stanbul",
			"Reset for İs*",
		],
	])(
		"masks an identity written in %s inside provider text under --redact",
		async (_case, email, orgName, label, title) => {
			claudeGrantLabel = label;
			await authStorage.credentials.set("anthropic", oauth("claude-case", { email, orgName, orgId: "org-case" }));
			await reset({ provider: "claude", json: true, redact: true });
			expect(listedAccounts().map(account => account.credits.map(credit => credit.title))).toEqual([[title]]);
		},
	);

	it("masks identities inside a failed spend's reason under --redact", async () => {
		codexConsume = new Error("socket to dev@example.test closed");
		await reset({ target: `codex/${credentialIds().team}`, redact: true });
		for (const identity of identities) expect(out.stderr).not.toContain(identity);
		expect(stripVTControlCharacters(out.stderr)).toContain("couldn't confirm whether the reset applied");
		expect(process.exitCode).toBe(1);
	});

	it("refuses to spend on an account whose login cannot be fenced", async () => {
		await authStorage.credentials.set("anthropic", oauth("claude-anon", { orgId: "org-anon" }));
		await reset({ target: `claude/${credentialIds().claude}` });
		expect(consumes()).toEqual([]);
		expect(stripVTControlCharacters(out.stderr)).toContain("no account id or email to fence the spend");
		expect(process.exitCode).toBe(1);
	});

	it("waits for a session holding the account's reset lock and spends nothing after its reset", async () => {
		const lockKey = resetAccountLockKey({ provider: "openai-codex", accountId: "acct-team" });
		if (!lockKey) throw new Error("expected a reset lock key");
		const lockPath = resetLockPath(lockKey);
		let run: Promise<void> | undefined;
		await withFileLock(lockPath, async () => {
			run = reset({ target: `codex/${credentialIds().team}` });
			await listed.promise;
			await Bun.write(lockPath, `reset:${Date.now()}`);
		});
		await run;
		expect(consumes()).toEqual([]);
		expect(stripVTControlCharacters(out.stderr)).toContain("another omp process spent a saved reset on this account");
		expect(process.exitCode).toBe(1);
	});

	it("records a Codex balance another process spent while it waited as balance_spent, spending nothing", async () => {
		const lockKey = resetAccountLockKey({ provider: "openai-codex", accountId: "acct-team" });
		if (!lockKey) throw new Error("expected a reset lock key");
		const info = vi.spyOn(logger, "info");
		let run: Promise<void> | undefined;
		await withFileLock(resetLockPath(lockKey), async () => {
			run = reset({ target: `codex/${credentialIds().team}` });
			await listed.promise;
			codexTeamCredits = 1;
		});
		await run;
		expect(consumes()).toEqual([]);
		expect(process.exitCode).toBe(1);
		expect(info).toHaveBeenCalledWith(
			"reset spend",
			expect.objectContaining({ trigger: "manual", code: "balance_spent" }),
		);
	});

	it.each([
		[
			"the named Codex account's soonest-expiring credit",
			"codex/team",
			"Reset applied for dev@example.test (OpenAI Codex)",
			["/backend-api/wham/rate-limit-reset-credits/consume", "Bearer codex-team", "credit-soon"],
		],
		[
			"the listed Claude grant through the claude alias",
			"claude/claude",
			"Reset applied for dev@example.test · Acme Corp (Anthropic)",
			["/api/organizations/org-claude/reset_rate_limits", "Bearer claude-max", "saved-reset"],
		],
	])("spends %s", async (_name, target, message, request) => {
		const [alias, account] = target.split("/") as [string, "team" | "claude"];
		await reset({ target: `${alias}/${credentialIds()[account]}` });
		expect(stripVTControlCharacters(out.stdout)).toContain(message);
		const spent = consumes().map(({ path, bearer, body }) => [path, bearer, body?.credit_id ?? body?.grant_id]);
		expect(spent).toEqual([request]);
		expect(process.exitCode).toBe(0);
	});

	describe("with Claude grants that clear different limits", () => {
		const grant = (id: string, label: string, clears: string[], usable: boolean) => ({
			id,
			label,
			resets_total: 1,
			resets_left: 1,
			starts_at: new Date(Date.now() - HOUR).toISOString(),
			ends_at: late,
			clears,
			paused: false,
			usable_now: usable,
			use_requires_limit: true,
			percent_used: { five_hour: 100 },
			blocking: [],
		});
		const full = grant(
			"full-reset-2611",
			"One full limit reset (November 2026)",
			["five_hour", "seven_day", "seven_day_overage_included"],
			true,
		);
		const fable = grant(
			"launch-2610-fable",
			"New model launch: one Fable reset",
			["five_hour", "seven_day_overage_included"],
			false,
		);
		beforeEach(() => {
			claudeCedar = {
				eligible: true,
				at_limit: true,
				exhausted: ["five_hour"],
				next_grant_id: "full-reset-2611",
				grants: [full, fable],
			};
		});

		it("lists each grant's id, title and what it clears", async () => {
			await reset({ provider: "claude" });

			const lines = stripVTControlCharacters(out.stdout).split("\n");
			const full = lines.find(line => line.trimStart().startsWith("full-reset-2611 "));
			const fable = lines.find(line => line.trimStart().startsWith("launch-2610-fable "));
			expect(full).toContain("One full limit reset (November 2026)");
			expect(fable).toContain("New model launch: one Fable reset");
			// The full reset clears the shared weekly window; the Fable grant only the Fable cap.
			const weekly = formatUsageResetWindow("anthropic:7d");
			const fableWeekly = formatUsageResetWindow("anthropic:7d:fable");
			expect(full).toContain(weekly);
			expect(fable).toContain(fableWeekly);
			expect(fable).not.toContain(weekly);
			expect(consumes()).toEqual([]);
		});

		/** Opens the real `/usage reset` selector over the stubbed endpoints, recording every redeem it makes. */
		async function openResetSelector(): Promise<{
			term: TestTerminal;
			redeems: Promise<unknown>[];
			targets: ResetCreditTarget[];
		}> {
			const redeems: Promise<unknown>[] = [];
			const targets: ResetCreditTarget[] = [];
			const ctx = createInteractiveModeContext({
				session: {
					listResetCredits: () => authStorage.resets.list({ provider: "anthropic" }),
					redeemResetCredit: target => {
						targets.push(target);
						const redeem = authStorage.resets.redeem({ target });
						redeems.push(redeem);
						return redeem;
					},
				},
			});
			const term = attachTerminal(ctx, { columns: 400, rows: 40 });
			await new SelectorController(ctx).showResetUsageSelector();
			if (!ctx.shell.overlays.open()) throw new Error("expected the reset selector");
			return { term, redeems, targets };
		}

		it("lists each grant in the /usage reset selector and spends only the one Claude offers next", async () => {
			const { term, redeems, targets } = await openResetSelector();
			try {
				// Move off the offered full reset to the Fable grant and try to confirm it.
				term.press("down");
				term.press("enter");
				term.press("enter");
				await Promise.all(redeems);

				expect(redeems).toHaveLength(0);
				expect(consumes()).toEqual([]);
				const shown = term.screen().join("\n");
				expect(shown).toContain("full-reset-2611");
				expect(shown).toContain("launch-2610-fable");

				// Back on the offered full reset, confirming spends exactly that grant.
				term.press("up");
				term.press("enter");
				term.press("enter");
				await Promise.all(redeems);

				expect(targets.map(target => target.creditId)).toEqual(["full-reset-2611"]);
				expect(consumes().map(request => request.body?.grant_id)).toEqual(["full-reset-2611"]);
			} finally {
				term.dispose();
			}
		});

		it("refuses to pick one when no credit id is given, listing the command for each", async () => {
			const { claude } = credentialIds();
			await reset({ target: `claude/${claude}` });

			const text = stripVTControlCharacters(out.stderr);
			expect(text).toContain(`omp usage reset anthropic/${claude}:full-reset-2611`);
			expect(text).toContain(`omp usage reset anthropic/${claude}:launch-2610-fable`);
			expect(consumes()).toEqual([]);
			expect(process.exitCode).toBe(1);
		});

		it("spends exactly the named grant", async () => {
			const { claude } = credentialIds();
			await reset({ target: `claude/${claude}:full-reset-2611` });
			expect(consumes().map(request => [request.path, request.body?.grant_id])).toEqual([
				["/api/organizations/org-claude/reset_rate_limits", "full-reset-2611"],
			]);
			expect(process.exitCode).toBe(0);
		});

		it("refuses a named grant Claude does not offer next, giving the command for the offered one", async () => {
			const { claude } = credentialIds();
			await reset({ target: `claude/${claude}:launch-2610-fable` });

			const text = stripVTControlCharacters(out.stderr);
			expect(text).toContain(`omp usage reset anthropic/${claude}:full-reset-2611`);
			expect(consumes()).toEqual([]);
			expect(process.exitCode).toBe(1);
		});

		it("spends the offered grant without a credit id when every grant clears the same limits", async () => {
			const { claude } = credentialIds();
			claudeCedar = {
				...claudeCedar,
				grants: [full, { ...fable, id: "full-reset-2612", clears: full.clears }],
			};
			await reset({ target: `claude/${claude}` });
			expect(consumes().map(request => request.body?.grant_id)).toEqual(["full-reset-2611"]);
			expect(process.exitCode).toBe(0);
		});
	});

	it.each([
		["codex/active", "no account is active"],
		["gemini/1", 'Unknown reset provider "gemini"'],
		["codex/999", 'No stored account matches "codex/999"'],
		["codex", "Choose an account with `omp usage reset <provider>/<credential id>`"],
	])("refuses %s without spending", async (target, message) => {
		await reset({ target });
		expect(stripVTControlCharacters(out.stderr)).toContain(message);
		expect(out.stdout).toBe("");
		expect(consumes()).toEqual([]);
		expect(process.exitCode).toBe(1);
	});

	it.each<[string, Record<string, "unavailable" | "stall">, "team" | "spare", string]>([
		["no usable reset", {}, "spare", "spare@example.test [OpenAI Codex]: no saved resets usable right now"],
		[
			"a failed listing",
			{ "Bearer codex-spare": "unavailable" },
			"spare",
			"spare@example.test [OpenAI Codex]: saved resets unavailable (Failed to load saved resets)",
		],
		[
			"a listing that never answers",
			{ "Bearer codex-team": "stall" },
			"team",
			"saved resets unavailable (Failed to load saved resets)",
		],
	])("refuses an account with %s without spending", async (_name, faults, account, message) => {
		codexListFaults = faults;
		shortenTimeouts();
		await reset({ target: `codex/${credentialIds()[account]}` });
		expect(stripVTControlCharacters(out.stderr)).toContain(message);
		expect(consumes()).toEqual([]);
		expect(process.exitCode).toBe(1);
	});

	it.each<[string, typeof codexConsume, string, string]>([
		[
			"the credit was already redeemed",
			{ status: 200, body: { code: "already_redeemed" } },
			"already redeemed",
			"already_redeemed",
		],
		[
			"nothing is constrained",
			{ status: 200, body: { code: "nothing_to_reset" } },
			"nothing to reset right now",
			"nothing_to_reset",
		],
		["the provider errors", { status: 500, body: {} }, "reset was not confirmed (http_500)", "http_500"],
		["the connection drops", new Error("socket hang up"), "couldn't confirm whether the reset applied", "error"],
		["the consume never answers", "stall", "couldn't confirm whether the reset applied", "error"],
	])("exits nonzero when %s", async (_name, answer, message, recorded) => {
		codexConsume = answer;
		shortenTimeouts();
		const info = vi.spyOn(logger, "info");
		await reset({ target: `codex/${credentialIds().team}` });
		expect(stripVTControlCharacters(out.stderr)).toContain(message);
		expect(out.stdout).toBe("");
		expect(consumes()).toHaveLength(1);
		expect(process.exitCode).toBe(1);
		expect(info).toHaveBeenCalledWith("reset spend", expect.objectContaining({ trigger: "manual", code: recorded }));
	});

	it("spends on an auth-broker client with the broker's token from this process", async () => {
		const brokerStorage = memoryAuthStorage();
		const fleet = { email: "fleet@example.test", accountId: "acct-fleet" };
		await brokerStorage.credentials.set("openai-codex", oauth("broker-codex", fleet));
		const bearerTokens = ["reset-bearer"];
		const handle = startAuthBroker({
			storage: brokerStorage,
			bind: "127.0.0.1:0",
			bearerTokens,
			disableRefresher: true,
		});
		const client = new AuthBrokerClient({ url: handle.url, token: "reset-bearer" });
		const initial = await client.fetchSnapshot();
		if (initial.status !== 200) throw new Error("expected a broker snapshot");
		const remote = new RemoteAuthCredentialStore({
			client,
			initialSnapshot: initial.snapshot,
			streamSnapshots: false,
		});
		const clientStorage = new AuthStorage(remote, { usageFetch });
		try {
			await clientStorage.credentials.reload();
			useUsageEnv(clientStorage);
			const [account] = clientStorage.oauth.accounts("openai-codex");
			await reset({ target: `codex/${account?.credentialId}` });
			expect(stripVTControlCharacters(out.stdout)).toContain("Reset applied for fleet@example.test (OpenAI Codex)");
			expect(consumes().map(request => [request.bearer, request.body?.credit_id])).toEqual([
				["Bearer broker-codex", "credit-soon"],
			]);
		} finally {
			clientStorage.close();
			remote.close();
			await handle.close();
			brokerStorage.close();
		}
	});
});

describe("omp usage saved-reset expiry banner", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** Two Codex workspaces under one email, each with a reset expiring within 24 hours. */
	async function runWithTwoWorkspaces(redact: boolean): Promise<{ lines: string[]; ids: Record<string, number> }> {
		const authStorage = memoryAuthStorage();
		const workspace = (accountId: string) =>
			oauth(`access-${accountId}`, { email: "dev@example.com", accountId, orgId: accountId });
		await authStorage.credentials.set("openai-codex", [workspace("ws-pro"), workspace("ws-team")]);
		const ids: Record<string, number> = {};
		for (const account of authStorage.oauth.accounts("openai-codex")) ids[account.accountId!] = account.credentialId;
		const now = Date.now();
		// Reports arrive in the opposite order to the stored accounts, so a positional match would swap them.
		const reports = [
			codexResetReport("ws-team", 1, [6 * HOUR], now),
			codexResetReport("ws-pro", 0.5, [3 * HOUR], now),
		];
		vi.spyOn(authStorage.usage, "reports").mockResolvedValue(reports);
		useUsageEnv(authStorage);
		const out = captureOutput();
		await runUsageCommand({ noExtensions: true, redact });
		return { lines: stripVTControlCharacters(out.stdout).split("\n"), ids };
	}

	it("names the stored credential of each same-email Codex workspace", async () => {
		const { lines, ids } = await runWithTwoWorkspaces(false);
		expect(ids["ws-pro"]).not.toBe(ids["ws-team"]);
		expect(lines).toContain("▲ 2 saved resets expire within 24h");
		for (const workspace of ["ws-team", "ws-pro"]) {
			const entry = lines.findIndex(line => line.includes(`· ${workspace} ·`) && line.includes("expires in"));
			expect(entry).toBeGreaterThan(-1);
			expect(lines[entry + 2]).toContain(`/usage reset openai-codex/${ids[workspace]} `);
		}
	});

	it("masks the banner's account identities under --redact", async () => {
		const { lines } = await runWithTwoWorkspaces(true);
		const text = lines.join("\n");
		expect(text).toContain("▲ 2 saved resets expire within 24h");
		expect(text).not.toMatch(/dev@example\.com|ws-pro|ws-team/);
	});
});
