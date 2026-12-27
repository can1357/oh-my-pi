/**
 * Offline planner fixtures for spending saved Codex rate-limit resets (no credit is ever spent).
 * - `blocked-account` (trigger `blocked` only): eligibility from the exact exhausted 5h and/or weekly
 *   windows, whichever limit slot carries them; a banked reset also clears a 5h-only block
 *   (openai/codex#28525). The natural unblock is the LATEST exhausted-window reset. All accounts, active first.
 * - `expiring-credit` (any trigger): salvage of credits expiring inside the horizon, gated by meaningful
 *   usage, never by the reserve. Imminent expiry bypasses the horizon, usage gate, and non-terminal
 *   deferrals, but keeps consent, live credit eligibility, terminal dedupe, and account cooldown.
 */
import { describe, expect, it } from "bun:test";
import { IMMINENT_RESET_EXPIRY_MS, type ResetCreditAccountStatus, type UsageReport } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	ATTEMPT_COOLDOWN_MS,
	blockedAttemptKey,
	type CodexResetPlanInput,
	isTerminalRedeemOutcome,
	overlayLiveResetCredits,
	planCodexResetRedemptions,
	resetWindowMode,
	SALVAGE_MIN_USED_FRACTION,
	salvageAttemptKey,
} from "@oh-my-pi/pi-coding-agent/session/codex-auto-reset";
import { resetWindowModes } from "@oh-my-pi/pi-coding-agent/session/settings";

// Epoch ms divisible by 60_000 so minute-boundary reset/expiry times let the
// debounce-jitter cases reason about bucket crossings precisely.
const NOW = 1_700_000_040_000;
const HOUR = 3_600_000;
const ALL = { "5h": "yes", weekly: "yes" } as const;
const DAY = 24 * HOUR;
const ACCOUNT_ID = "acct-123";
const EMAIL = "user@example.com";
const CREDENTIAL_ID = 1;
const ACCOUNT_KEY = `openai-codex|-|${CREDENTIAL_ID}`;
const CREDENTIAL_ID_BY_ACCOUNT: Record<string, number> = {
	[ACCOUNT_ID]: CREDENTIAL_ID,
	"acct-sib": 2,
	"acct-a": 3,
	"acct-b": 4,
};

/**
 * Per-account knobs; an explicit `undefined` omits the field: weekly limit
 * (`weeklyUsed`), a window's `resetsAt` (`*ResetInMs`, offsets from NOW), or
 * `resetCredits` (`credits`, i.e. older broker / parse failure).
 * `creditExpiries`/`creditStatuses` describe each banked credit.
 */
interface AccountOpts {
	accountId?: string;
	email?: string;
	orgId?: string;
	weeklyUsed?: number;
	weeklyResetInMs?: number;
	primaryUsed?: number;
	primaryResetInMs?: number;
	primaryWindowId?: string;
	primaryWindowDurationMs?: number;
	credits?: number;
	creditExpiries?: (number | undefined)[];
	creditStatuses?: string[];
	credentialId?: number;
	limitReached?: boolean;
	fetchedAgoMs?: number;
}

/** Build a synthetic openai-codex `UsageReport` for one account (weekly exhausted, 5h half used). */
function report(opts: AccountOpts = {}): UsageReport {
	const o: AccountOpts = {
		accountId: ACCOUNT_ID,
		email: EMAIL,
		weeklyUsed: 1,
		weeklyResetInMs: 3 * DAY,
		primaryResetInMs: 2 * HOUR,
		credits: 1,
		...opts,
	};
	const resetsAt = (offset: number | undefined) => (offset === undefined ? {} : { resetsAt: NOW + offset });
	const windowId = o.primaryWindowId ?? "5h";
	const label = windowId === "7d" ? "7 Days" : "5 Hour";
	const limits: UsageReport["limits"] = [
		{
			id: "openai-codex:primary",
			label,
			scope: { provider: "openai-codex", accountId: o.accountId, windowId },
			window: { id: windowId, label, durationMs: o.primaryWindowDurationMs, ...resetsAt(o.primaryResetInMs) },
			amount: { usedFraction: o.primaryUsed ?? 0.5, unit: "percent" },
		},
	];
	if (o.weeklyUsed !== undefined) {
		limits.push({
			id: "openai-codex:secondary",
			label: "Weekly",
			scope: { provider: "openai-codex", accountId: o.accountId },
			window: { id: "7d", label: "Weekly", ...resetsAt(o.weeklyResetInMs) },
			amount: { usedFraction: o.weeklyUsed, unit: "percent" },
		});
	}
	const credits = o.creditExpiries?.map((offset, index) => ({
		status: o.creditStatuses?.[index] ?? "available",
		expiresAt: offset === undefined ? undefined : new Date(NOW + offset).toISOString(),
	}));
	return {
		provider: "openai-codex",
		fetchedAt: NOW - (o.fetchedAgoMs ?? 0),
		limits,
		resetCredits: o.credits === undefined ? undefined : { availableCount: o.credits, credits },
		metadata: {
			accountId: o.accountId,
			email: o.email,
			orgId: o.orgId,
			resetCreditCredentialId: o.credentialId ?? CREDENTIAL_ID_BY_ACCOUNT[o.accountId ?? ""] ?? 100,
			limitReached: o.limitReached ?? true,
		},
	};
}

type In = Partial<CodexResetPlanInput>;
type Case = [name: string, reports: UsageReport[] | null, overrides: In];

/** Default planner settings with overrides. */
function cfg(overrides: Partial<CodexResetPlanInput["settings"]> = {}): CodexResetPlanInput["settings"] {
	return {
		modes: ALL,
		minBlockedMinutes: 60,
		keepCredits: 0,
		salvageHorizonMs: 12 * HOUR,
		expirySalvage: true,
		...overrides,
	};
}

function plan(reports: UsageReport[] | null, overrides: In = {}) {
	return planCodexResetRedemptions({
		nowMs: NOW,
		trigger: "blocked",
		provider: "openai-codex",
		modelId: "gpt-5.3-codex",
		settings: cfg(),
		identity: { accountId: ACCOUNT_ID, email: EMAIL },
		reports,
		attemptedKeys: new Set<string>(),
		deferredUntilByKey: new Map<string, number>(),
		lastAttemptAtByAccount: new Map<string, number>(),
		...overrides,
	});
}

/** Assert nothing was planned and the given skip was recorded. */
function expectSkip(
	result: { actions: unknown[]; skipped: unknown[] },
	rule: string,
	reason: string,
	accountKey = ACCOUNT_KEY,
) {
	expect(result.actions).toEqual([]);
	expect(result.skipped).toContainEqual({ accountKey, rule, reason });
}

const sweep = (overrides: In = {}): In => ({ trigger: "sweep", ...overrides });
const SIB = { accountId: "acct-sib", email: "sib@example.com" };
const A = { accountId: "acct-a", email: "a@example.com" };
const B = { accountId: "acct-b", email: "b@example.com" };
const BLOCKED_KEY = blockedAttemptKey(ACCOUNT_KEY, NOW + 3 * DAY);
const SALVAGE_KEY = salvageAttemptKey(ACCOUNT_KEY, NOW + 2 * HOUR);
const IMMINENT_KEY = salvageAttemptKey(ACCOUNT_KEY, NOW + IMMINENT_RESET_EXPIRY_MS);
const TARGET = { provider: "openai-codex", credentialId: CREDENTIAL_ID, accountId: ACCOUNT_ID, email: EMAIL };
const SIB_KEY = "openai-codex|-|2";
const KEY_A = "openai-codex|-|3";
const KEY_B = "openai-codex|-|4";
const fiveHour = (opts: AccountOpts = {}) => report({ primaryUsed: 1, weeklyUsed: 0.8, ...opts });
const healthy = (opts: AccountOpts = {}) => report({ weeklyUsed: 0.5, primaryUsed: 0.6, limitReached: false, ...opts });
const salvageable = (opts: AccountOpts = {}) => report({ weeklyUsed: 0.8, creditExpiries: [2 * HOUR], ...opts });
const imminent = (opts: AccountOpts = {}) => report({ creditExpiries: [IMMINENT_RESET_EXPIRY_MS], ...opts });
const live = (ms: number, overrides: Partial<CodexResetPlanInput> = {}) => ({
	activeBlockUnblockAtMs: NOW + ms,
	...overrides,
});
const deferred = (key: string, untilMs: number) => ({ deferredUntilByKey: new Map([[key, NOW + untilMs]]) });

describe("planCodexResetRedemptions", () => {
	it("emits the full action shape for a weekly block and an expiring-credit salvage", () => {
		const common = {
			window: "weekly" as const,
			target: TARGET,
			accountKey: ACCOUNT_KEY,
			label: EMAIL,
			availableCount: 1,
		};
		expect(plan([report()]).actions).toEqual([
			{
				...common,
				reason: "blocked-account",
				attemptKey: BLOCKED_KEY,
				weeklyUsedFraction: 1.0,
				remainingMs: 3 * DAY,
				expiresInMs: undefined,
				blockedWindows: ["weekly"],
				active: true,
			},
		]);
		expect(plan([salvageable({ limitReached: false })], sweep()).actions).toEqual([
			{
				...common,
				reason: "expiring-credit",
				attemptKey: SALVAGE_KEY,
				weeklyUsedFraction: 0.8,
				salvageWindow: "weekly",
				salvageUsedFraction: 0.8,
				expiresInMs: 2 * HOUR,
				active: true,
			},
		]);
	});

	const BLOCKED = { reason: "blocked-account" };
	const SALVAGE = { reason: "expiring-credit" };
	const zeroHorizon = sweep({ settings: cfg({ keepCredits: 5, salvageHorizonMs: 0 }) });
	const noSalvage = cfg({ expirySalvage: false });
	const light = (ms: number) => report({ weeklyUsed: 0.1, primaryUsed: 0.1, creditExpiries: [ms] });
	const weeklyInPrimarySlot = report({
		primaryUsed: 1,
		primaryResetInMs: 42 * HOUR,
		primaryWindowId: "7d",
		primaryWindowDurationMs: 7 * DAY,
		weeklyUsed: undefined,
	});
	it.each<[...Case, Record<string, unknown>[]]>([
		// blocked-account
		[
			"weekly block in the primary limit slot",
			[weeklyInPrimarySlot],
			{},
			[{ remainingMs: 42 * HOUR, blockedWindows: ["weekly"], weeklyUsedFraction: 1 }],
		],
		[
			"5h-only block: a banked reset clears it too (openai/codex#28525)",
			[fiveHour()],
			{},
			[
				{
					...BLOCKED,
					attemptKey: blockedAttemptKey(ACCOUNT_KEY, NOW + 2 * HOUR),
					remainingMs: 2 * HOUR,
					blockedWindows: ["5h"],
				},
			],
		],
		[
			"LATEST reset",
			[fiveHour({ weeklyUsed: 1 })],
			{},
			[{ attemptKey: BLOCKED_KEY, blockedWindows: ["5h", "weekly"] }],
		],
		["exactly the 0.999 exhaustion threshold", [report({ weeklyUsed: 0.999 })], {}, [BLOCKED]],
		["above the reserve", [report({ credits: 2 })], { settings: cfg({ keepCredits: 1 }) }, [{ availableCount: 2 }]],
		["deferred episode after its retry time", [report()], deferred(BLOCKED_KEY, -1), [BLOCKED]],
		// Live 429 evidence: the report layer can serve a pre-block snapshot, so the
		// parsed unblock timestamp from the live error is authoritative for the active account.
		[
			"live 429 evidence over a healthy report",
			[healthy()],
			live(3 * DAY),
			[{ ...BLOCKED, attemptKey: BLOCKED_KEY, blockedWindows: ["weekly"], active: true }],
		],
		["short live block (either window)", [healthy()], live(2 * HOUR), [{ blockedWindows: [], window: undefined }]],
		[
			"report windows over a live hint",
			[report()],
			live(2 * HOUR),
			[{ remainingMs: 3 * DAY, blockedWindows: ["weekly"] }],
		],
		["no target invented from missing usage", null, live(3 * DAY), []],
		["sweep trigger never restores", [report()], sweep(), []],
		["non-Codex reports", [{ ...report(), provider: "anthropic" } as UsageReport], {}, []],
		["inactive without an identity", [report()], { identity: undefined }, [{ ...BLOCKED, active: false }]],
		[
			"exhausted sibling when the active account has no credits",
			[report({ credits: 0 }), report({ ...SIB, credits: 2 })],
			{},
			[{ ...BLOCKED, accountKey: SIB_KEY, label: SIB.email, active: false }],
		],
		["active over a better sibling", [report(), report({ ...SIB, credits: 3 })], {}, [{ accountKey: ACCOUNT_KEY }]],
		[
			"prompt-free sibling before an active account needing a prompt",
			[report(), fiveHour({ ...SIB, weeklyUsed: 0.5 })],
			{ settings: cfg({ modes: { "5h": "yes", weekly: "unset" } }) },
			[{ window: "5h", active: false }],
		],
		[
			// Team seats report the workspace account id; only the email tells them apart.
			"Team seat sharing the workspace account id is not the active account",
			[
				report({ creditExpiries: [5 * DAY] }),
				report({ email: "teammate@example.com", credentialId: 2, creditExpiries: [2 * DAY] }),
			],
			{},
			[{ accountKey: ACCOUNT_KEY, active: true }],
		],
		[
			"one restore, sibling ties broken by soonest credit expiry",
			[report({ ...A, creditExpiries: [5 * DAY] }), report({ ...B, creditExpiries: [2 * DAY] })],
			{ identity: undefined },
			[{ ...BLOCKED, accountKey: KEY_B }],
		],
		["block, expiry salvage off", [report({ creditExpiries: [2 * HOUR] })], { settings: noSalvage }, [BLOCKED]],
		// expiring-credit
		["salvage at exactly the horizon boundary", [salvageable({ creditExpiries: [12 * HOUR] })], sweep(), [SALVAGE]],
		[
			"5h-exhausted account with a light week (openai/codex#28525 shape)",
			[salvageable({ weeklyUsed: 0.2, primaryUsed: 1 })],
			sweep(),
			[{ ...SALVAGE, salvageWindow: "5h", salvageUsedFraction: 1 }],
		],
		[
			"salvage at exactly the minimum used fraction",
			[salvageable({ weeklyUsed: SALVAGE_MIN_USED_FRACTION, primaryUsed: 0 })],
			sweep(),
			[{ salvageWindow: "weekly", salvageUsedFraction: SALVAGE_MIN_USED_FRACTION }],
		],
		[
			"5h value, no weekly",
			[salvageable({ weeklyUsed: undefined, primaryUsed: 0.9 })],
			sweep(),
			[{ salvageWindow: "5h" }],
		],
		["salvage bypasses the reserve", [salvageable()], sweep({ settings: cfg({ keepCredits: 5 }) }), [SALVAGE]],
		["deferred salvage after its retry time", [salvageable()], sweep(deferred(SALVAGE_KEY, -1)), [SALVAGE]],
		[
			"expired, exactly-expiring, and non-available imminent credits",
			[
				salvageable({
					creditExpiries: [-1, 0, IMMINENT_RESET_EXPIRY_MS],
					creditStatuses: ["available", "available", "redeemed"],
				}),
			],
			sweep(),
			[],
		],
		["zero horizon disables broader salvage", [salvageable()], sweep({ settings: cfg({ salvageHorizonMs: 0 }) }), []],
		["zero horizon still salvages 1 ms before expiry", [light(1)], zeroHorizon, [{ ...SALVAGE, expiresInMs: 1 }]],
		[
			"zero horizon at exactly five minutes",
			[light(5 * 60_000)],
			zeroHorizon,
			[{ ...SALVAGE, expiresInMs: 5 * 60_000 }],
		],
		["zero horizon skips just past five minutes", [light(5 * 60_000 + 1)], zeroHorizon, []],
		[
			"zero or unknown usage salvages every eligible account, soonest first",
			[
				report({ accountId: "acct-a", primaryUsed: 0, weeklyUsed: 0, creditExpiries: [IMMINENT_RESET_EXPIRY_MS] }),
				{ ...report({ accountId: "acct-b", creditExpiries: [60_000] }), limits: [] },
			],
			zeroHorizon,
			[
				{ ...SALVAGE, accountKey: KEY_B, salvageWindow: undefined, salvageUsedFraction: undefined },
				{ ...SALVAGE, accountKey: KEY_A, salvageWindow: "weekly", salvageUsedFraction: 0 },
			],
		],
		[
			"several accounts per sweep, soonest expiry first",
			[
				report({ ...A, weeklyUsed: 0.9, creditExpiries: [5 * HOUR] }),
				report({ ...B, weeklyUsed: 0.7, creditExpiries: [2 * HOUR] }),
			],
			sweep({ identity: undefined }),
			[{ accountKey: KEY_B }, { accountKey: KEY_A }],
		],
		[
			"no double-spend on an account the blocked rule restores",
			[
				report({ creditExpiries: [2 * HOUR] }),
				salvageable({ ...SIB, limitReached: false, creditExpiries: [3 * HOUR] }),
			],
			{},
			[
				{ ...BLOCKED, accountKey: ACCOUNT_KEY },
				{ ...SALVAGE, accountKey: SIB_KEY },
			],
		],
	])("plans %s", (_name, reports, overrides, expected) => {
		expect(plan(reports, overrides).actions).toMatchObject(expected);
	});

	const stale = report({ fetchedAgoMs: 11 * 60_000 });
	const skips: Record<string, [...Case, reason: string, accountKey?: string][]> = {
		"blocked-account": [
			["no chat window exhausted", [report({ weeklyUsed: 0.4, primaryUsed: 0.9 })], {}, "no-exhausted-window"],
			["nearly-but-not-fully exhausted weekly", [report({ weeklyUsed: 0.995 })], {}, "no-exhausted-window"],
			["weekly limit omitted, 5h has headroom", [report({ weeklyUsed: undefined })], {}, "no-exhausted-window"],
			["wire flag does not confirm the block", [report({ limitReached: false })], {}, "not-limit-reached"],
			["natural unblock minutes away", [report({ weeklyResetInMs: 2 * 60_000 })], {}, "reset-too-soon"],
			["5h-only block under minBlockedMinutes", [fiveHour({ primaryResetInMs: 30 * 60_000 })], {}, "reset-too-soon"],
			["live evidence under minBlockedMinutes", [healthy()], live(30 * 60_000), "reset-too-soon"],
			["weekly reset beyond one window length", [report({ weeklyResetInMs: 8 * DAY })], {}, "reset-implausible"],
			["5h reset beyond the 5h window length", [fiveHour({ primaryResetInMs: 8 * HOUR })], {}, "reset-implausible"],
			["implausible live evidence", [healthy()], live(9 * DAY), "reset-implausible"],
			[
				"exhausted window, no reset time",
				[fiveHour({ weeklyUsed: 1, weeklyResetInMs: undefined })],
				{},
				"no-reset-time",
			],
			["reserve holds back 1 credit", [report()], { settings: cfg({ keepCredits: 1 }) }, "reserve"],
			["already-attempted episode", [report()], { attemptedKeys: new Set([BLOCKED_KEY]) }, "already-attempted"],
			[
				"+20s resetsAt jitter is the same block bucket",
				[report({ weeklyResetInMs: 3 * DAY + 20_000 })],
				{ attemptedKeys: new Set([BLOCKED_KEY]) },
				"already-attempted",
			],
			[
				"jitter across the minute boundary falls back to the account cooldown",
				[report({ weeklyResetInMs: 3 * DAY + 40_000 })],
				{ attemptedKeys: new Set([BLOCKED_KEY]), lastAttemptAtByAccount: new Map([[ACCOUNT_KEY, NOW - 10_000]]) },
				"cooldown",
			],
			["deferred episode before its retry time", [report()], deferred(BLOCKED_KEY, 60_000), "deferred"],
			["live evidence never applies to a sibling", [healthy(SIB)], live(3 * DAY), "not-limit-reached", SIB_KEY],
			["Spark model", [report()], { modelId: "gpt-5.3-codex-spark" }, "spark-model", "*"],
			["non-Codex active model", [report()], { provider: "anthropic" }, "wrong-provider", "*"],
			[
				"sibling outside the session's account pool",
				[report({ credits: 0 }), report({ ...SIB, credits: 2 })],
				{ permitsCredential: credentialId => credentialId === CREDENTIAL_ID },
				"outside-account-pool",
				SIB_KEY,
			],
		],
		account: [
			["zero credits", [report({ credits: 0 })], {}, "no-credits"],
			["unknown credits", [report({ credits: undefined })], {}, "credits-unknown"],
			["stale usage report", [stale], {}, "stale-report"],
			["stale usage report despite live evidence", [stale], live(3 * DAY), "stale-report"],
			["unknown credits at imminent expiry", [imminent({ credits: undefined })], sweep(), "credits-unknown"],
			["zero credits at imminent expiry", [imminent({ credits: 0 })], sweep(), "no-credits"],
		],
		"expiring-credit": [
			[
				"weekly consent governs equally full windows",
				[salvageable({ primaryUsed: 1, weeklyUsed: 1, limitReached: false })],
				sweep({ settings: cfg({ modes: { "5h": "yes", weekly: "no" } }) }),
				"window-disabled",
			],
			["credit outside the horizon", [salvageable({ creditExpiries: [13 * HOUR] })], sweep(), "no-expiring-credit"],
			["both windows mostly free", [light(2 * HOUR)], sweep(), "window-mostly-free"],
			[
				"no weekly limit, 5h free",
				[salvageable({ weeklyUsed: undefined, primaryUsed: 0 })],
				sweep(),
				"window-mostly-free",
			],
			["usage gate just past five minutes", [light(IMMINENT_RESET_EXPIRY_MS + 1)], sweep(), "window-mostly-free"],
			["terminal dedupe", [salvageable()], sweep({ attemptedKeys: new Set([SALVAGE_KEY]) }), "already-attempted"],
			[
				"terminal dedupe at imminent expiry",
				[salvageable({ creditExpiries: [IMMINENT_RESET_EXPIRY_MS] })],
				sweep({ attemptedKeys: new Set([IMMINENT_KEY]) }),
				"already-attempted",
			],
			["deferred salvage before its retry time", [salvageable()], sweep(deferred(SALVAGE_KEY, 60_000)), "deferred"],
			...[IMMINENT_RESET_EXPIRY_MS, 2 * HOUR].map((ms): [...Case, string, string] => [
				`expiry salvage off, credit ${ms} ms from expiry`,
				[report({ weeklyUsed: 0.7, creditExpiries: [ms] })],
				sweep({ settings: noSalvage }),
				"disabled",
				"*",
			]),
		],
	};
	for (const [rule, rows] of Object.entries(skips)) {
		// Rest params keep Bun from treating a missing optional key as a `done` callback.
		it.each(rows)(`skips ${rule}: %s`, (...[, reports, overrides, reason, accountKey]) => {
			expectSkip(plan(reports, overrides), rule, reason, accountKey);
		});
	}

	it.each<Case>([
		["returns nothing when the policy is disabled", [report()], { settings: cfg({ modes: {} }) }],
		["never salvages imminent credits without consent", [imminent()], sweep({ settings: cfg({ modes: {} }) })],
	])("%s", (_name, reports, overrides) => {
		expect(plan(reports, overrides)).toEqual({
			actions: [],
			skipped: [{ accountKey: "*", rule: "account", reason: "disabled" }],
		});
	});

	it("governs a restore by its blocked window's consent", () => {
		const settings = cfg({ modes: { "5h": "yes", weekly: "no" }, salvageHorizonMs: 0 });
		expectSkip(plan([report()], { settings }), "blocked-account", "window-disabled");
		// A live wait running past every reported reset proves weekly, even when the
		// pre-block report shows only 5h exhausted (its 5h window resets in 2h).
		const stale = report({ primaryUsed: 1, weeklyUsed: 0.5 });
		const consent = (liveMs?: number) =>
			plan([stale], { settings, activeBlockUnblockAtMs: liveMs && NOW + liveMs }).actions;
		expect(consent(3 * DAY)).toEqual([]);
		expect(consent(3 * HOUR)).toEqual([]);
		// A hint that only echoes the reported 5h reset stays a 5h block.
		expect(consent(2 * HOUR)).toMatchObject([{ window: "5h" }]);
		expect(consent()).toMatchObject([{ window: "5h" }]);
	});

	it.each([undefined, "not-a-date"])("ignores missing or invalid credit expiry %s", expiresAt => {
		const candidate = salvageable({ creditExpiries: [undefined] });
		candidate.resetCredits!.credits![0]!.expiresAt = expiresAt;
		expectSkip(plan([candidate], sweep()), "expiring-credit", "no-expiring-credit");
	});

	it("requires a live credential target even for imminent salvage", () => {
		const candidate = imminent();
		delete candidate.metadata!.resetCreditCredentialId;
		expectSkip(plan([candidate], sweep()), "account", "credits-unknown", "*");
	});

	it("ignores long deferrals at imminent expiry but retains the full account cooldown", () => {
		const reports = [imminent({ weeklyUsed: 0, primaryUsed: 0 })];
		const at = (lastAttemptMs: number) =>
			plan(reports, {
				...sweep(deferred(IMMINENT_KEY, HOUR)),
				lastAttemptAtByAccount: new Map([[ACCOUNT_KEY, NOW - lastAttemptMs]]),
			});
		expectSkip(at(ATTEMPT_COOLDOWN_MS - 1), "expiring-credit", "cooldown");
		expect(at(ATTEMPT_COOLDOWN_MS).actions).toMatchObject([{ reason: "expiring-credit", attemptKey: IMMINENT_KEY }]);
	});
});

describe("overlayLiveResetCredits", () => {
	const TEAM = "acct-team";
	const ORG = "org-team";
	const status = (credentialId: number, email: string, active: boolean): ResetCreditAccountStatus => ({
		provider: "openai-codex",
		credentialId,
		accountId: TEAM,
		email,
		active,
		availableCount: 1,
		credits: [{ id: `credit-${credentialId}`, status: "available" }],
	});
	const teamStatuses = [status(1, "a@team.com", false), status(2, "b@team.com", true)].map(row => ({
		...row,
		orgId: ORG,
	}));

	it("pins each Team member's report to its own credential, so a weekly block spends only that member's reset (#20619)", () => {
		// Same workspace accountId, different members: A is 5h-only blocked, B is weekly blocked.
		const reports = [
			report({ accountId: TEAM, orgId: ORG, email: "a@team.com", primaryUsed: 1, weeklyUsed: 0.3 }),
			report({ accountId: TEAM, orgId: ORG, email: "B@team.com", weeklyUsed: 1 }),
		];
		const merged = overlayLiveResetCredits(reports, teamStatuses, { synthesizeActive: true, nowMs: NOW })!;
		expect(merged.map(r => r.metadata?.resetCreditCredentialId)).toEqual([1, 2]);
		const planned = plan(merged, {
			identity: { accountId: TEAM, orgId: ORG, email: "b@team.com" },
			settings: cfg({ modes: { "5h": "no", weekly: "yes" }, expirySalvage: false }),
		});
		expect(planned.actions).toMatchObject([
			{ reason: "blocked-account", window: "weekly", target: { credentialId: 2 } },
		]);
	});

	it("keeps one login's workspaces apart when they share the email", () => {
		const statuses = [
			{ ...status(1, EMAIL, false), accountId: "acct-a" },
			{ ...status(2, EMAIL, true), accountId: "acct-b" },
		];
		const reports = ["acct-b", "acct-a"].map(accountId => {
			const usage = report({ accountId });
			return { ...usage, metadata: { ...usage.metadata, accountId: undefined } };
		});
		const merged = overlayLiveResetCredits(reports, statuses)!;
		expect(merged.map(r => r.metadata?.resetCreditCredentialId)).toEqual([2, 1]);
	});

	it("does not spend a reset based on a whole report with conflicting workspace scopes", () => {
		const usage = report({ accountId: "acct-a" });
		const mixed = {
			...usage,
			metadata: { ...usage.metadata, accountId: undefined },
			limits: usage.limits.map(limit =>
				limit.id === "openai-codex:secondary"
					? { ...limit, scope: { ...limit.scope, accountId: "acct-b" } }
					: limit,
			),
		};
		const merged = overlayLiveResetCredits([mixed], [{ ...status(1, EMAIL, false), accountId: "acct-a" }]);
		expect(plan(merged).actions).toEqual([]);
	});

	it("strips credits from a report several credentials could own", () => {
		const merged = overlayLiveResetCredits(
			[report({ accountId: TEAM, orgId: ORG, email: undefined, credentialId: 9 })],
			teamStatuses,
		)!;
		expect(merged[0]?.resetCredits).toBeUndefined();
		expect(plan(merged).actions).toEqual([]);
	});
});

describe("codexResets policy plumbing", () => {
	it("classifies consume outcomes: spent/settled stay buried, refusals defer", () => {
		// Terminal: the credit is gone or provably unusable. Non-terminal: still banked,
		// so the executor must release the attempt key and defer.
		for (const code of ["reset", "already_redeemed", "no_credit"]) expect(isTerminalRedeemOutcome(code)).toBe(true);
		for (const code of ["nothing_to_reset", "http_500", "credit_list_failed"])
			expect(isTerminalRedeemOutcome(code)).toBe(false);
	});

	it("governs an unknown chat window by the less permissive of 5h and weekly", () => {
		expect(resetWindowMode({ "5h": "yes", weekly: "unset" }, undefined)).toBe("unset");
		expect(resetWindowMode({ "5h": "yes", weekly: "no" }, undefined)).toBe("no");
		expect(resetWindowMode({ "5h": "yes", weekly: "no" }, "5h")).toBe("yes");
	});

	it("migrates a legacy autoRedeem into the 5h and weekly keys, leaving Fable unset", () => {
		const settings = Settings.isolated({ "codexResets.autoRedeem": true, claudeResets: { autoRedeem: false } });
		expect(resetWindowModes("openai-codex", settings)).toEqual({ "5h": "yes", weekly: "yes" });
		expect(resetWindowModes("anthropic", settings)).toEqual({ "5h": "no", weekly: "no", fable: "unset" });
	});
});
