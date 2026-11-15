import {
	isSpendableResetCredit,
	type OAuthAccountSummary,
	type ResetCreditAccountStatus,
	type ResetCreditTarget,
	resolveUsedFraction,
	type UsageLimit,
	type UsageReport,
	type UsageResetCredit,
	type UsageResetCreditDetail,
} from "@oh-my-pi/pi-ai";
import { claudeRankingStrategy } from "@oh-my-pi/pi-ai/usage/claude";
import {
	ATTEMPT_COOLDOWN_MS,
	DEBOUNCE_BUCKET_MS,
	IMMINENT_RESET_EXPIRY_MS,
	LIVE_HINT_TOLERANCE_MS,
	REPORT_FRESHNESS_MS,
	resetWindowMode,
	resetWindowsEnabled,
	SALVAGE_MIN_USED_FRACTION,
	type CodexResetTrigger,
} from "./codex-auto-reset";
import type { ResetWindow, ResetWindowModes } from "./settings";

const CLAUDE_PROVIDER = "anthropic";
const JUNIPER_PROGRAM = "juniper_tide";
const CEDAR_PROGRAM = "cedar_ember";
const FIVE_HOUR_LIMIT_ID = "anthropic:5h";
const FABLE_LIMIT_ID = "anthropic:7d:fable";
const WEEKLY_LIMIT_ID = "anthropic:7d";
const MAX_PLAUSIBLE_FIVE_HOUR_MS = 6 * 3_600_000;
const MAX_PLAUSIBLE_WEEKLY_MS = 8 * 24 * 3_600_000;

/** Why an account or grant is unsafe or unhelpful for automatic redemption. */
export type ClaudeResetSkipReason =
	| "disabled"
	| "window-disabled"
	| "wrong-provider"
	| "no-identity"
	| "no-report"
	| "stale-report"
	| "credits-unknown"
	| "ineligible"
	| "no-credits"
	| "no-selected-credit"
	| "credit-unusable"
	| "credit-expired"
	| "provider-cooldown"
	| "reserve"
	| "outside-account-pool"
	| "no-blocked-window"
	| "fable-not-blocked"
	| "unsupported-window"
	| "incomplete-coverage"
	| "no-reset-time"
	| "reset-too-soon"
	| "reset-implausible"
	| "no-expiring-credit"
	| "unsupported-program"
	| "window-mostly-free"
	| "already-attempted"
	| "deferred"
	| "cooldown"
	| "broader-than-blocked";

/** Live grant eligibility and usage evidence for one deterministic planning pass. */
export interface ClaudeResetPlanInput {
	nowMs: number;
	trigger: CodexResetTrigger;
	provider: string;
	modelId: string;
	settings: {
		/** Per-window consent; a planned spend whose window is `no` is skipped. */
		modes: ResetWindowModes;
		minBlockedMinutes: number;
		keepCredits: number;
		salvageHorizonMs: number;
	};
	/** Fresh usage for every stored Claude account. */
	reports: UsageReport[] | null;
	/**
	 * Cedar/Juniper eligibility for every stored account: a live listing before
	 * any spend, or the usage reports' inventory to find salvage candidates.
	 */
	statuses: readonly ResetCreditAccountStatus[];
	/** Blocked recovery: whether a stored credential may serve the blocked session; absent allows every account. */
	permitsCredential?: (credentialId: number) => boolean;
	attemptedKeys: ReadonlySet<string>;
	deferredUntilByKey: ReadonlyMap<string, number>;
	lastAttemptAtByAccount: ReadonlyMap<string, number>;
	/** Provider retry hint for the active account, captured at the 429. */
	activeBlockUnblockAtMs?: number;
}

/** One server-selected Claude grant to redeem for an exact stored credential. */
export interface ClaudeResetAction {
	reason: "blocked-account" | "expiring-credit";
	/** Window whose consent governs this spend. */
	window: ResetWindow;
	target: ResetCreditTarget;
	accountKey: string;
	attemptKey: string;
	label: string;
	availableCount: number;
	remainingMs?: number;
	blockedWindows?: string[];
	expiresInMs?: number;
	salvageWindow?: string;
	salvageUsedFraction?: number;
	active: boolean;
	program: string;
	title?: string;
	requiresLimit: boolean;
}

/** Account-scoped diagnostic explaining why a planning rule did not spend. */
export interface ClaudeResetSkip {
	accountKey: string;
	rule: "blocked-account" | "expiring-credit" | "account";
	reason: ClaudeResetSkipReason;
}

/**
 * A blocked account whose offered grant clears more than the blocking windows
 * while a grant Claude offers later clears only those: not spent automatically,
 * so the session tells the user instead.
 */
export interface ClaudeResetHold {
	accountKey: string;
	attemptKey: string;
	label: string;
	target: ResetCreditTarget;
	/** The grant the server offers next. */
	credit: UsageResetCredit;
	blockedWindows: string[];
	/** Limits the offered grant clears beyond the blocking ones. */
	beyond: string[];
	/** A banked grant on the same account that clears only what blocks it, offered later. */
	narrower: UsageResetCredit;
	remainingMs: number;
}

/** At most one blocked-account restore followed by independent expiry salvages. */
export interface ClaudeResetPlan {
	actions: ClaudeResetAction[];
	skipped: ClaudeResetSkip[];
	/** Blocked accounts left unspent because a later grant clears only what blocks them. */
	held: ClaudeResetHold[];
}

interface ClaudeAccountSnapshot {
	accountKey: string;
	target: ResetCreditTarget;
	label: string;
	active: boolean;
	availableCount: number;
	credit: UsageResetCredit;
	/** Every banked grant on the account, offered next or not. */
	credits: readonly UsageResetCredit[];
	limits: UsageLimit[];
}

function normalized(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined;
}

/** Whether a usage report belongs to a stored account: the organization gates, then account id, else email. */
export function reportMatchesStatus(
	report: UsageReport,
	status: Pick<ResetCreditAccountStatus, "provider" | "orgId" | "accountId" | "email">,
): boolean {
	if (report.provider !== status.provider) return false;
	const reportOrgId = normalized(report.metadata?.orgId);
	const statusOrgId = normalized(status.orgId);
	if (reportOrgId !== statusOrgId) return false;
	const reportAccountId = normalized(report.metadata?.accountId) ?? normalized(report.metadata?.account_id);
	const reportEmail = normalized(report.metadata?.email);
	const accountId = normalized(status.accountId);
	const email = normalized(status.email);
	if (accountId && reportAccountId) return accountId === reportAccountId;
	return !!email && email === reportEmail;
}

/**
 * Each stored account's Cedar/Juniper status from the inventory on its usage
 * report, which the report fetch discovered, so a background sweep finds
 * salvage candidates without listing. The inventory can be carried over a
 * failed probe, so a spend re-plans from a live listing. An account whose
 * report carries no inventory is unknown, never empty.
 */
export function claudeResetStatusesFromReports(
	accounts: readonly OAuthAccountSummary[],
	reports: readonly UsageReport[],
): ResetCreditAccountStatus[] {
	const stored = accounts.map((account): ResetCreditAccountStatus => ({
		...account,
		provider: CLAUDE_PROVIDER,
		availableCount: 0,
		credits: [],
	}));
	return stored.map(base => {
		let status = base;
		let report = reports.find(candidate => reportMatchesStatus(candidate, base));
		if (!report && !base.orgId) {
			// Discovery stamps the organization it resolves for a credential stored
			// without one, as a live listing does on its status. A report another
			// stored credential's identity matches is that credential's.
			const adoptable: ResetCreditAccountStatus[] = [];
			for (const candidate of reports) {
				const orgId = candidate.metadata?.orgId;
				if (typeof orgId !== "string" || stored.some(other => reportMatchesStatus(candidate, other))) continue;
				const adopted = { ...base, orgId, report: candidate };
				if (reportMatchesStatus(candidate, adopted)) adoptable.push(adopted);
			}
			if (adoptable.length === 1) {
				status = adoptable[0]!;
				report = status.report;
			}
		}
		const inventory = report?.resetCredits;
		if (!report || !inventory) return { ...status, error: "Usage report has no saved-reset inventory" };
		const credits = inventory.credits?.filter((credit): credit is UsageResetCredit => typeof credit.id === "string");
		return { ...status, ...inventory, credits: credits ?? [], report };
	});
}

function creditExpiryMs(credit: UsageResetCredit): number | undefined {
	if (!credit.expiresAt) return undefined;
	const parsed = Date.parse(credit.expiresAt);
	return Number.isNaN(parsed) ? Number.NaN : parsed;
}

function isExhausted(limit: UsageLimit): boolean {
	if (limit.status === "exhausted") return true;
	const used = resolveUsedFraction(limit);
	return used !== undefined && used >= 0.999;
}

function maxPlausibleRemainingMs(limitId: string, limit: UsageLimit | undefined): number {
	const duration = limit?.window?.durationMs;
	if (duration !== undefined && Number.isFinite(duration) && duration > 0) return duration + 3_600_000;
	return limitId === FIVE_HOUR_LIMIT_ID ? MAX_PLAUSIBLE_FIVE_HOUR_MS : MAX_PLAUSIBLE_WEEKLY_MS;
}

/**
 * The limit a live 429 deadline proves binds beyond `blockers`: the reported
 * limit whose reset it names, else the shared weekly window. Undefined when the
 * deadline falls within rounding slack of the latest blocker reset, or when a
 * blocker has no reset to compare (that path adopts the live deadline as-is).
 */
function liveHintBlocker(
	limits: readonly UsageLimit[],
	blockers: readonly string[],
	liveUnblockAtMs: number | undefined,
): string | undefined {
	if (liveUnblockAtMs === undefined || blockers.length === 0) return undefined;
	let latest = Number.NEGATIVE_INFINITY;
	for (const blocker of blockers) {
		const resetsAt = limits.find(limit => limit.id === blocker)?.window?.resetsAt;
		if (resetsAt === undefined || !Number.isFinite(resetsAt)) return undefined;
		latest = Math.max(latest, resetsAt);
	}
	if (liveUnblockAtMs - latest <= LIVE_HINT_TOLERANCE_MS) return undefined;
	const named = limits.find(limit => {
		const resetsAt = limit.window?.resetsAt;
		return (
			!blockers.includes(limit.id) &&
			resetsAt !== undefined &&
			Math.abs(resetsAt - liveUnblockAtMs) <= LIVE_HINT_TOLERANCE_MS
		);
	});
	return named?.id ?? (blockers.includes(WEEKLY_LIMIT_ID) ? undefined : WEEKLY_LIMIT_ID);
}

/**
 * Limits a grant restores: the ones it clears, only the 5h window for a Juniper
 * grant, and only the Fable weekly cap for a Fable launch grant (its 5h clear is
 * incidental, so ordinary 5h usage never makes it worth spending).
 */
export function claudeCoveredLimits(limits: readonly UsageLimit[], credit: UsageResetCreditDetail): UsageLimit[] {
	const clears = new Set(credit.clears ?? []);
	const only = isFableGrant(credit)
		? FABLE_LIMIT_ID
		: credit.program === JUNIPER_PROGRAM
			? FIVE_HOUR_LIMIT_ID
			: undefined;
	return limits.filter(limit => clears.has(limit.id) && (only === undefined || limit.id === only));
}

/**
 * The fullest covered limit by the report's or the grant's own used fraction: what a
 * salvage spend restores. A tie with the 5h window goes to the other limit, so a
 * spend that restores a weekly limit is governed by the weekly key.
 */
export function fullestClaudeLimit(
	covered: readonly UsageLimit[],
	credit: UsageResetCreditDetail,
): { limit: UsageLimit; used: number } | undefined {
	let fullest: { limit: UsageLimit; used: number } | undefined;
	for (const limit of covered) {
		const resolved = resolveUsedFraction(limit);
		const observed = resolved === undefined || !Number.isFinite(resolved) ? 0 : Math.max(0, resolved);
		const server = credit.usedFractions?.[limit.id];
		const used = Math.max(observed, typeof server === "number" && Number.isFinite(server) ? server : 0);
		if (!fullest || used > fullest.used || (used === fullest.used && fullest.limit.id === FIVE_HOUR_LIMIT_ID)) {
			fullest = { limit, used };
		}
	}
	return fullest;
}

/**
 * Limits `credit` clears beyond `blockers`. The 5h window rides along with every
 * reset, and clearing the shared weekly window covers the model-scoped weekly caps
 * under it, so neither counts. Anything left is a wider reset than the block needs.
 */
export function claudeResetClearsBeyond(credit: UsageResetCreditDetail, blockers: readonly string[]): string[] {
	const blocked = new Set(blockers);
	const weeklyBlocked = blocked.has(WEEKLY_LIMIT_ID);
	return (credit.clears ?? []).filter(
		id => !blocked.has(id) && id !== FIVE_HOUR_LIMIT_ID && !(weeklyBlocked && id.startsWith(`${WEEKLY_LIMIT_ID}:`)),
	);
}

function claudeBlockedAttemptKey(
	accountKey: string,
	creditId: string,
	remainingCount: number,
	blockers: readonly string[],
	unblockAtMs: number,
): string {
	return `block|${accountKey}|${creditId}|${remainingCount}|${[...blockers].sort().join(",")}|${Math.round(unblockAtMs / DEBOUNCE_BUCKET_MS)}`;
}

function claudeSalvageAttemptKey(
	accountKey: string,
	creditId: string,
	remainingCount: number,
	expiresAtMs: number,
): string {
	return `salvage|${accountKey}|${creditId}|${remainingCount}|${Math.round(expiresAtMs / DEBOUNCE_BUCKET_MS)}`;
}

function skipForEpisode(
	input: ClaudeResetPlanInput,
	accountKey: string,
	attemptKey: string,
	{ imminent = false }: { imminent?: boolean } = {},
): "already-attempted" | "deferred" | "cooldown" | undefined {
	if (input.attemptedKeys.has(attemptKey)) return "already-attempted";
	if (!imminent) {
		const blockedPrefix = `block|${accountKey}|`;
		const salvagePrefix = `salvage|${accountKey}|`;
		for (const [key, until] of input.deferredUntilByKey) {
			if (until > input.nowMs && (key.startsWith(blockedPrefix) || key.startsWith(salvagePrefix))) return "deferred";
		}
	}
	const lastAttemptAt = input.lastAttemptAtByAccount.get(accountKey);
	if (lastAttemptAt !== undefined && input.nowMs - lastAttemptAt < ATTEMPT_COOLDOWN_MS) return "cooldown";
	return undefined;
}

/**
 * Pure Claude Cedar/Juniper auto-spend planner. The live listing is the sole
 * authority for eligibility and grant selection: an absent/failed status never
 * falls back to a cached report or guesses a different grant.
 */
export function planClaudeResetRedemptions(input: ClaudeResetPlanInput): ClaudeResetPlan {
	const skipped: ClaudeResetSkip[] = [];
	if (!resetWindowsEnabled(input.settings.modes)) {
		return { actions: [], skipped: [{ accountKey: "*", rule: "account", reason: "disabled" }], held: [] };
	}
	if (input.trigger === "blocked" && input.provider !== CLAUDE_PROVIDER) {
		return {
			actions: [],
			skipped: [{ accountKey: "*", rule: "blocked-account", reason: "wrong-provider" }],
			held: [],
		};
	}

	const snapshots: ClaudeAccountSnapshot[] = [];
	for (const status of input.statuses) {
		if (status.provider !== CLAUDE_PROVIDER) continue;
		const accountKey = Number.isInteger(status.credentialId)
			? `${CLAUDE_PROVIDER}|${normalized(status.orgId) ?? "-"}|${status.credentialId}`
			: undefined;
		if (!accountKey) {
			skipped.push({ accountKey: "*", rule: "account", reason: "no-identity" });
			continue;
		}
		const skip = (reason: ClaudeResetSkipReason) => skipped.push({ accountKey, rule: "account", reason });
		if (status.error) {
			skip("credits-unknown");
			continue;
		}
		if (status.eligible !== true) {
			skip("ineligible");
			continue;
		}
		if (status.cooldownUntil) {
			const cooldownUntil = Date.parse(status.cooldownUntil);
			if (!Number.isNaN(cooldownUntil) && cooldownUntil > input.nowMs) {
				skip("provider-cooldown");
				continue;
			}
		}
		if (status.availableCount < 1 || (status.redeemableCount !== undefined && status.redeemableCount < 1)) {
			skip("no-credits");
			continue;
		}
		const selectedId = status.nextCreditId;
		const credit = selectedId ? status.credits.find(candidate => candidate.id === selectedId) : undefined;
		if (!selectedId || !credit) {
			skip("no-selected-credit");
			continue;
		}
		if (
			credit.usable !== true ||
			(credit.status !== undefined && credit.status !== "available") ||
			credit.remainingCount === undefined ||
			credit.remainingCount < 1
		) {
			skip("credit-unusable");
			continue;
		}
		if (credit.program !== CEDAR_PROGRAM && credit.program !== JUNIPER_PROGRAM) {
			skip("unsupported-program");
			continue;
		}
		const expiresAtMs = creditExpiryMs(credit);
		if (expiresAtMs !== undefined && (!Number.isFinite(expiresAtMs) || expiresAtMs <= input.nowMs)) {
			skip("credit-expired");
			continue;
		}
		const imminent = expiresAtMs !== undefined && expiresAtMs - input.nowMs <= IMMINENT_RESET_EXPIRY_MS;
		if (!imminent && status.availableCount - Math.max(0, Math.trunc(input.settings.keepCredits)) < 1) {
			skip("reserve");
			continue;
		}
		const report =
			status.report && reportMatchesStatus(status.report, status)
				? status.report
				: input.reports?.find(candidate => reportMatchesStatus(candidate, status));
		if (!report) {
			skip("no-report");
			continue;
		}
		if (input.nowMs - report.fetchedAt > REPORT_FRESHNESS_MS) {
			skip("stale-report");
			continue;
		}
		// A blocked retry has an exact request-model scope. A background salvage
		// has no such request context, so consider every reported scope rather
		// than accidentally treating an unrelated current model as authoritative.
		const limits =
			input.trigger === "blocked"
				? (claudeRankingStrategy.scopeLimitsForReserve?.(report, { modelId: input.modelId }) ?? report.limits)
				: report.limits;
		const baseLabel = status.email ?? status.accountId ?? status.orgId ?? accountKey;
		const organizationLabel = status.orgName ?? status.orgId;
		const label =
			organizationLabel && organizationLabel !== baseLabel ? `${baseLabel} (${organizationLabel})` : baseLabel;
		snapshots.push({
			accountKey,
			target: {
				provider: CLAUDE_PROVIDER,
				creditId: selectedId,
				credentialId: status.credentialId,
				accountId: status.accountId,
				email: status.email,
				orgId: status.orgId,
			},
			label,
			active: status.active,
			availableCount: status.availableCount,
			credit,
			credits: status.credits,
			limits,
		});
	}

	let restore: ClaudeResetAction | undefined;
	const held: ClaudeResetHold[] = [];
	if (input.trigger === "blocked") {
		interface RestoreCandidate {
			snapshot: ClaudeAccountSnapshot;
			blockers: string[];
			remainingMs: number;
			unblockAtMs: number;
			window: ResetWindow;
			/** Spends without a prompt, so it outranks a candidate that needs one. */
			approved: boolean;
			/** Clears more than the block needs, so a candidate that clears only that outranks it. */
			wider: boolean;
		}
		const candidates: RestoreCandidate[] = [];
		for (const snapshot of snapshots) {
			const skip = (reason: ClaudeResetSkipReason) =>
				skipped.push({ accountKey: snapshot.accountKey, rule: "blocked-account", reason });
			// Restoring an account the session may not use cannot unblock it.
			if (input.permitsCredential && !input.permitsCredential(snapshot.target.credentialId)) {
				skip("outside-account-pool");
				continue;
			}
			if (snapshot.availableCount - Math.max(0, Math.trunc(input.settings.keepCredits)) < 1) {
				skip("reserve");
				continue;
			}
			const clears = new Set(snapshot.credit.clears ?? []);
			const reportedBlockers = snapshot.limits
				.filter(limit => isExhausted(limit) || (snapshot.credit.usedFractions?.[limit.id] ?? 0) >= 0.999)
				.map(limit => limit.id);
			const serverBlockers = snapshot.credit.blocking ?? [];
			const blockers = [...new Set([...reportedBlockers, ...serverBlockers])];
			// The active account's 429 names when it actually unblocks. A deadline past
			// every reported blocker's reset proves a window the pre-block evidence
			// missed binds too, so a reset that leaves it in place cannot serve the retry.
			const liveBlocker = snapshot.active
				? liveHintBlocker(snapshot.limits, blockers, input.activeBlockUnblockAtMs)
				: undefined;
			if (liveBlocker) blockers.push(liveBlocker);
			if (blockers.length === 0) {
				skip("no-blocked-window");
				continue;
			}
			if (blockers.some(id => !snapshot.limits.some(limit => limit.id === id))) {
				skip("unsupported-window");
				continue;
			}
			if (blockers.some(id => !clears.has(id))) {
				skip("incomplete-coverage");
				continue;
			}
			if (
				snapshot.credit.program === JUNIPER_PROGRAM &&
				(blockers.length !== 1 || blockers[0] !== FIVE_HOUR_LIMIT_ID)
			) {
				skip("incomplete-coverage");
				continue;
			}
			const window = claudeResetWindow(snapshot.credit, blockers);
			const mode = resetWindowMode(input.settings.modes, window);
			if (mode === "no") {
				skip("window-disabled");
				continue;
			}
			if (window === "fable" && !blockers.includes(FABLE_LIMIT_ID)) {
				skip("fable-not-blocked");
				continue;
			}
			let unblockAtMs = Number.NEGATIVE_INFINITY;
			let invalid: ClaudeResetSkipReason | undefined;
			for (const blocker of blockers) {
				const limit = snapshot.limits.find(candidate => candidate.id === blocker);
				const resetsAt = limit?.window?.resetsAt;
				if (resetsAt === undefined || !Number.isFinite(resetsAt)) {
					invalid = "no-reset-time";
					break;
				}
				if (resetsAt - input.nowMs > maxPlausibleRemainingMs(blocker, limit)) {
					invalid = "reset-implausible";
					break;
				}
				if (resetsAt > unblockAtMs) unblockAtMs = resetsAt;
			}
			if (invalid === "no-reset-time" && snapshot.active && input.activeBlockUnblockAtMs !== undefined) {
				unblockAtMs = input.activeBlockUnblockAtMs;
				invalid = undefined;
				const onlyFiveHour = blockers.every(id => id === FIVE_HOUR_LIMIT_ID);
				const plausible = onlyFiveHour ? MAX_PLAUSIBLE_FIVE_HOUR_MS : MAX_PLAUSIBLE_WEEKLY_MS;
				if (unblockAtMs - input.nowMs > plausible) invalid = "reset-implausible";
			}
			if (invalid) {
				skip(invalid);
				continue;
			}
			const remainingMs = unblockAtMs - input.nowMs;
			if (remainingMs < input.settings.minBlockedMinutes * 60_000) {
				skip("reset-too-soon");
				continue;
			}
			const attemptKey = claudeBlockedAttemptKey(
				snapshot.accountKey,
				snapshot.credit.id,
				snapshot.credit.remainingCount ?? 0,
				blockers,
				unblockAtMs,
			);
			// Never spend a wider reset than the block needs while the account banks
			// one that clears only that, e.g. a full reset ahead of a Fable-only one
			// on a Fable-only block. The user decides; the session tells them.
			const beyond = claudeResetClearsBeyond(snapshot.credit, blockers);
			const narrower =
				beyond.length > 0
					? snapshot.credits.find(
							credit =>
								credit.id !== snapshot.credit.id &&
								isSpendableResetCredit(credit, input.nowMs) &&
								blockers.every(id => credit.clears?.includes(id)) &&
								claudeResetClearsBeyond(credit, blockers).length === 0,
						)
					: undefined;
			if (narrower) {
				held.push({
					accountKey: snapshot.accountKey,
					attemptKey,
					label: snapshot.label,
					target: snapshot.target,
					credit: snapshot.credit,
					blockedWindows: blockers,
					beyond,
					narrower,
					remainingMs,
				});
				skip("broader-than-blocked");
				continue;
			}
			const episodeSkip = skipForEpisode(input, snapshot.accountKey, attemptKey);
			if (episodeSkip) {
				skip(episodeSkip);
				continue;
			}
			candidates.push({
				snapshot,
				blockers,
				remainingMs,
				unblockAtMs,
				window,
				approved: mode === "yes",
				wider: beyond.length > 0,
			});
		}
		candidates.sort((left, right) => {
			if (left.approved !== right.approved) return left.approved ? -1 : 1;
			if (left.wider !== right.wider) return left.wider ? 1 : -1;
			if (left.snapshot.active !== right.snapshot.active) return left.snapshot.active ? -1 : 1;
			const leftExpiry = creditExpiryMs(left.snapshot.credit) ?? Number.POSITIVE_INFINITY;
			const rightExpiry = creditExpiryMs(right.snapshot.credit) ?? Number.POSITIVE_INFINITY;
			if (leftExpiry !== rightExpiry) return leftExpiry - rightExpiry;
			return right.remainingMs - left.remainingMs;
		});
		const best = candidates[0];
		if (best) {
			const expiresAtMs = creditExpiryMs(best.snapshot.credit);
			restore = {
				reason: "blocked-account",
				window: best.window,
				target: best.snapshot.target,
				accountKey: best.snapshot.accountKey,
				attemptKey: claudeBlockedAttemptKey(
					best.snapshot.accountKey,
					best.snapshot.credit.id,
					best.snapshot.credit.remainingCount ?? 0,
					best.blockers,
					best.unblockAtMs,
				),
				label: best.snapshot.label,
				availableCount: best.snapshot.availableCount,
				remainingMs: best.remainingMs,
				blockedWindows: best.blockers,
				expiresInMs: expiresAtMs === undefined ? undefined : expiresAtMs - input.nowMs,
				active: best.snapshot.active,
				program: best.snapshot.credit.program ?? "",
				title: best.snapshot.credit.title,
				requiresLimit: best.snapshot.credit.requiresLimit === true,
			};
		}
	}

	const salvages: ClaudeResetAction[] = [];
	for (const snapshot of snapshots) {
		if (snapshot.accountKey === restore?.accountKey) continue;
		const skip = (reason: ClaudeResetSkipReason) =>
			skipped.push({ accountKey: snapshot.accountKey, rule: "expiring-credit", reason });
		const expiresAtMs = creditExpiryMs(snapshot.credit);
		const imminent =
			expiresAtMs !== undefined &&
			Number.isFinite(expiresAtMs) &&
			expiresAtMs > input.nowMs &&
			expiresAtMs - input.nowMs <= IMMINENT_RESET_EXPIRY_MS;
		// The last-chance window is independent of the configured savings horizon.
		if (!imminent && input.settings.salvageHorizonMs <= 0) continue;
		if (!imminent && snapshot.credit.program !== CEDAR_PROGRAM) {
			skip("unsupported-program");
			continue;
		}
		if (
			expiresAtMs === undefined ||
			!Number.isFinite(expiresAtMs) ||
			expiresAtMs <= input.nowMs ||
			(!imminent && expiresAtMs - input.nowMs > input.settings.salvageHorizonMs)
		) {
			skip("no-expiring-credit");
			continue;
		}
		const clears = new Set(snapshot.credit.clears ?? []);
		const serverBlockers = snapshot.credit.blocking ?? [];
		if (serverBlockers.some(id => !snapshot.limits.some(limit => limit.id === id))) {
			skip("unsupported-window");
			continue;
		}
		const exhausted = [
			...new Set([...snapshot.limits.filter(isExhausted).map(limit => limit.id), ...serverBlockers]),
		];
		if (
			exhausted.some(id => !clears.has(id)) ||
			(snapshot.credit.program === JUNIPER_PROGRAM && exhausted.some(id => id !== FIVE_HOUR_LIMIT_ID))
		) {
			skip("incomplete-coverage");
			continue;
		}
		const covered = claudeCoveredLimits(snapshot.limits, snapshot.credit);
		if (covered.length === 0) {
			skip("unsupported-window");
			continue;
		}
		const fullest = fullestClaudeLimit(covered, snapshot.credit);
		// A Fable grant restores only Fable usage, so even a last-chance spend needs some.
		if (
			!fullest ||
			(!imminent && fullest.used < SALVAGE_MIN_USED_FRACTION) ||
			(isFableGrant(snapshot.credit) && fullest.used <= 0)
		) {
			skip("window-mostly-free");
			continue;
		}
		const window = claudeResetWindow(snapshot.credit, [fullest.limit.id]);
		if (resetWindowMode(input.settings.modes, window) === "no") {
			skip("window-disabled");
			continue;
		}
		if (snapshot.credit.requiresLimit === true && serverBlockers.length === 0 && !covered.some(isExhausted)) {
			skip("no-blocked-window");
			continue;
		}
		const attemptKey = claudeSalvageAttemptKey(
			snapshot.accountKey,
			snapshot.credit.id,
			snapshot.credit.remainingCount ?? 0,
			expiresAtMs,
		);
		const episodeSkip = skipForEpisode(input, snapshot.accountKey, attemptKey, { imminent });
		if (episodeSkip) {
			skip(episodeSkip);
			continue;
		}
		salvages.push({
			reason: "expiring-credit",
			window,
			target: snapshot.target,
			accountKey: snapshot.accountKey,
			attemptKey,
			label: snapshot.label,
			availableCount: snapshot.availableCount,
			expiresInMs: expiresAtMs - input.nowMs,
			salvageWindow: fullest.limit.id,
			salvageUsedFraction: fullest.used,
			active: snapshot.active,
			program: snapshot.credit.program ?? "",
			title: snapshot.credit.title,
			requiresLimit: snapshot.credit.requiresLimit === true,
		});
	}
	salvages.sort((left, right) => (left.expiresInMs ?? 0) - (right.expiresInMs ?? 0));

	return {
		actions: restore ? [restore, ...salvages] : salvages,
		skipped,
		held,
	};
}

/**
 * The window whose consent governs spending `credit` on `limitIds`: a Fable
 * launch grant is governed by the Fable key alone; otherwise any weekly or
 * model-scoped limit makes it weekly, and only a 5h-only spend is 5h.
 */
export function claudeResetWindow(credit: UsageResetCreditDetail, limitIds: readonly string[]): ResetWindow {
	if (isFableGrant(credit)) return "fable";
	return limitIds.some(id => id !== FIVE_HOUR_LIMIT_ID) ? "weekly" : "5h";
}

/**
 * A Fable launch grant: clears the Fable weekly cap but not the shared weekly
 * window. A full reset clears both and is governed like any weekly reset.
 */
function isFableGrant(credit: UsageResetCreditDetail): boolean {
	const clears = credit.clears ?? [];
	return clears.includes(FABLE_LIMIT_ID) && !clears.includes(WEEKLY_LIMIT_ID);
}
