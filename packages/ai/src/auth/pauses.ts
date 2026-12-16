import type { CredentialRankingContext, CredentialRankingStrategy, UsageLimit, UsageReport } from "../usage";
import { isWithinUsageReserve, resolveUsedFraction } from "../usage";
import type { CredentialPool } from "./pool";
import type { AuthCredentialStore } from "./store";
import type { AuthAccountPolicy, PausesApi, StoredCredentialPause } from "./types";
import {
	isCurrentUsageLimit,
	isUsageLimitExhausted,
	isUsageLimitReached,
	remainingUsageFraction,
	reserveUsageLimits,
} from "./usage-report";

/** Reason an account is currently excluded from routing by a pause or hard policy condition. */
export interface AccountPauseVerdict {
	kind: "manual" | "hard-reserve" | "no-extra-usage";
	reason: string;
	/** Epoch ms when the pause lifts or the exhausted window resets, or `null` when unknown / manual-only. */
	untilMs: number | null;
}

/** Whether a persisted pause row is in its active time window (`startsAtMs <= nowMs < untilMs`). */
export function isPauseActive(pause: StoredCredentialPause | undefined, nowMs: number): boolean {
	if (!pause) return false;
	return nowMs >= pause.startsAtMs && (pause.untilMs === null || nowMs < pause.untilMs);
}

/** Whether a persisted pause row unconditionally blocks routing right now (not gated on `%` remaining). */
export function isUnconditionalPauseActive(pause: StoredCredentialPause | undefined, nowMs: number): boolean {
	return isPauseActive(pause, nowMs) && (pause?.belowRemainingPct === undefined || pause.belowRemainingPct === null);
}

/** Whether a persisted pause row actively gates on remaining quota percentage (`--below <pct>`). */
export function hasActiveThresholdPause(pause: StoredCredentialPause | undefined, nowMs: number): boolean {
	return isPauseActive(pause, nowMs) && typeof pause?.belowRemainingPct === "number";
}

/** Whether a persisted pause row is scheduled to start in the future (`nowMs < startsAtMs`). */
export function isPauseScheduled(pause: StoredCredentialPause | undefined, nowMs: number): boolean {
	if (!pause) return false;
	return nowMs < pause.startsAtMs && (pause.untilMs === null || pause.startsAtMs < pause.untilMs);
}

/**
 * Whether a window's included allowance is fully spent, even when paid credits
 * keep the routing status at `warning` instead of `exhausted`.
 */
function isUsageLimitSpent(limit: UsageLimit): boolean {
	if (isUsageLimitExhausted(limit)) return true;
	const usedFraction = resolveUsedFraction(limit);
	if (usedFraction !== undefined && usedFraction >= 1) return true;
	const amount = limit.amount;
	if (amount.remainingFraction !== undefined && amount.remainingFraction <= 0) return true;
	if (amount.remaining !== undefined && amount.remaining <= 0) return true;
	if (amount.used !== undefined && amount.limit !== undefined && amount.used >= amount.limit) return true;
	return false;
}

/** Latest future replenishment reset among currently exhausted or fully-spent allowance windows. */
function spentUsageResetAtMs(limits: readonly UsageLimit[], nowMs: number): number | undefined {
	const candidates: number[] = [];
	for (const limit of limits) {
		if (!isUsageLimitSpent(limit)) continue;
		if (limit.window?.resetLabel === "expires") continue;
		const resetsAt = limit.window?.resetsAt;
		if (typeof resetsAt === "number" && Number.isFinite(resetsAt) && resetsAt > nowMs) {
			candidates.push(resetsAt);
		}
	}
	if (candidates.length === 0) return undefined;
	return Math.max(...candidates);
}

/** Earliest future replenishment reset time across a report's current limits, for `--until reset` and hard-stop messages. */
export function nextUsageResetAtMs(
	limits: readonly UsageLimit[],
	nowMs: number,
	options?: { preferExhausted?: boolean },
): number | undefined {
	if (options?.preferExhausted !== false) {
		const exhaustedReset = spentUsageResetAtMs(limits, nowMs);
		if (exhaustedReset !== undefined) return exhaustedReset;
	}
	const futureResets: number[] = [];
	for (const limit of limits) {
		if (limit.window?.resetLabel === "expires") continue;
		const resetsAt = limit.window?.resetsAt;
		if (typeof resetsAt === "number" && Number.isFinite(resetsAt) && resetsAt > nowMs) {
			futureResets.push(resetsAt);
		}
	}
	if (futureResets.length === 0) return undefined;
	return Math.min(...futureResets);
}

/**
 * Evaluate whether an account must be hard-skipped from routing (both strict and last-resort).
 *
 * Checks:
 * 1. An active imperative pause row in `auth_credential_pauses`.
 * 2. `policy.allowExtraUsage === false` when the account's included quota is exhausted (or it is spend-only).
 * 3. `policy.hardReservePct` when remaining quota is at or below the configured floor.
 *
 * Unknown usage (`usage === null`) never trips a quota condition, matching soft `reservePct`.
 */
export function evaluateAccountPause(args: {
	pause?: StoredCredentialPause;
	policy?: AuthAccountPolicy;
	usage: UsageReport | null;
	strategy?: CredentialRankingStrategy;
	rankingContext: CredentialRankingContext;
	nowMs: number;
}): AccountPauseVerdict | undefined {
	const { pause, policy, usage, strategy, rankingContext, nowMs } = args;
	if (pause && isUnconditionalPauseActive(pause, nowMs)) {
		return {
			kind: "manual",
			reason: pause.reason,
			untilMs: pause.untilMs,
		};
	}
	if (!usage) return undefined;

	const currentLimits = reserveUsageLimits(strategy, usage, rankingContext).filter(limit =>
		isCurrentUsageLimit(usage, limit, nowMs),
	);
	const remainingFraction = remainingUsageFraction(strategy, usage, rankingContext, nowMs);

	if (pause && hasActiveThresholdPause(pause, nowMs) && remainingFraction !== undefined) {
		const thresholdPct = Math.max(0, Math.min(100, pause.belowRemainingPct!));
		if (isWithinUsageReserve(remainingFraction, thresholdPct / 100)) {
			return {
				kind: "hard-reserve",
				reason: `${pause.reason} (remaining ${(remainingFraction * 100).toFixed(1)}% <= ${thresholdPct}%)`,
				untilMs: pause.untilMs ?? nextUsageResetAtMs(currentLimits, nowMs) ?? null,
			};
		}
	}

	if (!policy) return undefined;

	if (policy.allowExtraUsage === false) {
		const spendOnly = usage.metadata?.spendOnly === true;
		const includedExhausted =
			spendOnly ||
			(remainingFraction !== undefined && remainingFraction <= 0) ||
			(currentLimits.length > 0 && isUsageLimitReached(currentLimits));
		if (includedExhausted) {
			return {
				kind: "no-extra-usage",
				reason: spendOnly
					? "allowExtraUsage is false on a spend-only account"
					: "included quota exhausted (allowExtraUsage is false)",
				untilMs: spentUsageResetAtMs(currentLimits, nowMs) ?? null,
			};
		}
	}

	if (policy.hardReservePct !== undefined && remainingFraction !== undefined) {
		const reserveFraction = Math.max(0, Math.min(1, policy.hardReservePct / 100));
		if (isWithinUsageReserve(remainingFraction, reserveFraction)) {
			return {
				kind: "hard-reserve",
				reason: `remaining quota ${(remainingFraction * 100).toFixed(1)}% is within hardReservePct (${policy.hardReservePct}%)`,
				untilMs: nextUsageResetAtMs(currentLimits, nowMs) ?? null,
			};
		}
	}

	return undefined;
}

/** Whether a policy declares any hard routing condition that requires reading usage even on a lone account. */
export function hasHardPausePolicy(policy: AuthAccountPolicy | undefined): boolean {
	return policy !== undefined && (policy.hardReservePct !== undefined || policy.allowExtraUsage === false);
}

/** Dependencies for persisted credential pauses. */
export interface CredentialPausesDeps {
	store: AuthCredentialStore;
	pool: CredentialPool;
}

/** Persisted routing pause operations over an {@link AuthCredentialStore}. */
export class CredentialPauses implements PausesApi {
	#deps: CredentialPausesDeps;

	constructor(deps: CredentialPausesDeps) {
		this.#deps = deps;
	}

	get(credentialId: number): StoredCredentialPause | undefined {
		return this.#deps.store.getCredentialPause?.(credentialId);
	}

	list(credentialIds?: readonly number[]): StoredCredentialPause[] {
		return this.#deps.store.listCredentialPauses?.(credentialIds) ?? [];
	}

	set(pause: Omit<StoredCredentialPause, "updatedAtMs">): StoredCredentialPause {
		const upsert = this.#deps.store.upsertCredentialPause?.bind(this.#deps.store);
		if (!upsert) {
			throw new Error("The active credential store does not support pausing accounts");
		}
		const saved = upsert(pause);
		this.#deps.store.acknowledgeLocalChanges?.();
		this.#deps.pool.bump("pause-updated");
		return saved;
	}

	clear(credentialId: number): boolean {
		const remove = this.#deps.store.deleteCredentialPause?.bind(this.#deps.store);
		if (!remove) return false;
		const removed = remove(credentialId);
		if (removed) {
			this.#deps.store.acknowledgeLocalChanges?.();
			this.#deps.pool.bump("pause-cleared");
		}
		return removed;
	}

	cleanExpired(nowMs = Date.now()): number {
		const clean = this.#deps.store.cleanExpiredCredentialPauses?.bind(this.#deps.store);
		if (!clean) return 0;
		const removed = clean(nowMs);
		if (removed > 0) {
			this.#deps.store.acknowledgeLocalChanges?.();
		}
		return removed;
	}
}
