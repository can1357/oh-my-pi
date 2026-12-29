import {
	resolveUsedFraction,
	type UsageCreditFunding,
	type UsageLimit,
	type UsageModelShare,
	type UsageReport,
	type UsageResetCreditDetail,
	type UsageResetCredits,
} from "@oh-my-pi/pi-ai";
import { sanitizeDisplayLine } from "../extensibility/inventory/display-text";
import { formatKwh, formatRemaining } from "../slash-commands/helpers/usage-amounts";
import { previewLine, TRUNCATE_LENGTHS } from "../utils/render-utils";

const ULTRA = "google-ai-ultra";

/** Show both sides of the allowance; Ultra's pooled one preserves the last 0.1% before exhaustion. */
export function formatAllowance(limit: UsageLimit): string | undefined {
	if (limit.scope.provider === "neuralwatt") {
		const { used, limit: total, remaining, unit } = limit.amount;
		if (remaining === undefined) return undefined;
		const left = formatRemaining(remaining, unit);
		if (used === undefined || total === undefined) return left;
		const spent =
			unit === "usd"
				? `$${used.toFixed(2)} / $${total.toFixed(2)}`
				: `${Number(used.toFixed(4))} / ${formatKwh(total)}`;
		return `${spent} · ${left}`;
	}
	if (limit.scope.provider !== ULTRA) return undefined;
	const fraction = resolveUsedFraction(limit);
	if (fraction === undefined) return undefined;
	const used = Math.round(fraction * 1000);
	return `${used / 10}% used (${(1000 - used) / 10}% remaining)`;
}

/** Color the final 5% red without marking a still-usable account exhausted. */
export function isCriticalAllowance(limit: UsageLimit): boolean {
	return limit.scope.provider === ULTRA && (resolveUsedFraction(limit) ?? 0) >= 0.95;
}

/** A single-line model label for terminal breakdowns and the native usage legend. */
export function formatModelShare(share: UsageModelShare): string {
	const name = previewLine(sanitizeDisplayLine(share.modelId), TRUNCATE_LENGTHS.TITLE);
	return `${name}: ${share.usedPercentage}%`;
}

/** Detail views list shares below the quota, never as independent meters. */
export function formatModelShares(limit: UsageLimit): string[] {
	if (!limit.modelUsages?.length) return [];
	const lines = ["Share of usage by model:"];
	for (const share of limit.modelUsages) lines.push(`  ${formatModelShare(share)}`);
	return lines;
}

/** Explain missing account data without implying the allowance is full or spent. */
export function usageUnavailable(provider: string): string {
	return provider === ULTRA ? "Usage temporarily unavailable" : "no usage data";
}

/** Include the usage tier in a limit title unless its label already names it. */
export function formatLimitTitle(limit: UsageLimit): string {
	const tier = limit.scope.tier;
	if (tier && !limit.label.toLowerCase().includes(tier.toLowerCase())) {
		return `${limit.label} (${tier})`;
	}
	return limit.label;
}

/** Omit redundant window names and generic labels, including `Allowance` in older history rows. */
export function shownWindowLabel(label: string, windowLabel: string | undefined): string | undefined {
	if (!windowLabel) return undefined;
	const window = windowLabel.toLowerCase();
	return window === "quota window" || window === "allowance" || label.toLowerCase().includes(window)
		? undefined
		: windowLabel;
}

function collapseSharedLimits(limits: UsageLimit[]): UsageLimit[] {
	const seenGroups = new Set<string>();
	let collapsed: UsageLimit[] | undefined;

	for (let index = 0; index < limits.length; index++) {
		const limit = limits[index]!;
		const group = limit.scope.sharedGroup;
		if (group !== undefined && seenGroups.has(group)) {
			collapsed ??= limits.slice(0, index);
			continue;
		}
		if (group !== undefined) seenGroups.add(group);
		collapsed?.push(limit);
	}

	return collapsed ?? limits;
}

/** Human-readable quota scope for a normalized saved-reset window ID. */
export function formatUsageResetWindow(windowId: string): string {
	switch (windowId) {
		case "anthropic:5h":
			return "Claude 5h";
		case "anthropic:7d":
			return "Claude weekly";
		case "anthropic:7d:opus":
			return "Claude Opus weekly";
		case "anthropic:7d:sonnet":
			return "Claude Sonnet weekly";
		case "anthropic:7d:fable":
			return "Claude Fable weekly";
		default:
			return windowId;
	}
}

/** Saved inventory and current eligibility shared by every usage display. */
export interface UsageResetSummary {
	bankedCount: number;
	redeemableCount: number;
	soonestExpiry?: string;
	unavailableReason?: string;
}

/** Expiry (epoch ms) of a credit that still banks a reset, whether or not it can be spent now. */
export function bankedResetCreditExpiryMs(credit: UsageResetCreditDetail): number | undefined {
	if (!credit.expiresAt || credit.remainingCount === 0 || credit.status === "redeemed") return undefined;
	const expiryMs = Date.parse(credit.expiresAt);
	return Number.isFinite(expiryMs) ? expiryMs : undefined;
}

/**
 * Normalize old count-only and current provider reset metadata for display.
 * `availableCount` is banked inventory; `redeemableCount` is the subset that
 * may be spent now. Older providers used `availableCount` for both.
 */
export function summarizeUsageResetCredits(
	reset: UsageResetCredits | undefined,
	nowMs = Date.now(),
): UsageResetSummary | undefined {
	if (!reset) return undefined;
	const bankedCount = Math.max(0, Math.trunc(reset.availableCount));
	const redeemableCount = Math.max(0, Math.trunc(reset.redeemableCount ?? reset.availableCount));
	let soonestExpiry: string | undefined;
	let soonestExpiryMs = Number.POSITIVE_INFINITY;
	let latestExpired: string | undefined;
	let latestExpiredMs = Number.NEGATIVE_INFINITY;
	for (const credit of reset.credits ?? []) {
		const expiryMs = bankedResetCreditExpiryMs(credit);
		if (expiryMs === undefined) continue;
		if (expiryMs > nowMs && expiryMs < soonestExpiryMs) {
			soonestExpiryMs = expiryMs;
			soonestExpiry = credit.expiresAt;
		} else if (expiryMs <= nowMs && expiryMs > latestExpiredMs) {
			latestExpiredMs = expiryMs;
			latestExpired = credit.expiresAt;
		}
	}
	soonestExpiry ??= latestExpired;
	const selectedCredit = reset.nextCreditId
		? reset.credits?.find(credit => credit.id === reset.nextCreditId)
		: (reset.credits?.find(credit => credit.usable !== false) ?? reset.credits?.[0]);
	const unavailableReason =
		reset.reason ??
		(reset.cooldownUntil ? `cooldown until ${reset.cooldownUntil}` : undefined) ??
		(selectedCredit?.blocking?.length
			? `blocked by ${selectedCredit.blocking.map(formatUsageResetWindow).join(", ")}`
			: undefined) ??
		(selectedCredit?.status && selectedCredit.status !== "available" ? selectedCredit.status : undefined) ??
		(reset.eligible === false ? "not eligible" : undefined) ??
		(bankedCount > 0 && redeemableCount === 0 ? "not usable right now" : undefined);
	return {
		bankedCount,
		redeemableCount,
		soonestExpiry,
		unavailableReason,
	};
}

/** Purchased credits as every usage display words them. */
export interface UsageCreditsSummary {
	/** `1,234.5 credits`, `<0.01 credits`, `unlimited credits`, `credits available`, `no credits` or `credit balance unknown`. */
	balance: string;
	funding: UsageCreditFunding;
	/** Line text: the balance plus what it means for the next request. */
	text: string;
	/** {@link text} for narrow cards: `paying` or `capped` in place of the explanation. */
	short: string;
	/** `warning` while credits pay, `error` when a cap stops them. */
	tone?: "warning" | "error";
}

const CREDIT_FORMAT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

function formatCreditBalance(value: number): string {
	if (value > 0 && value < 0.01) return "<0.01 credits";
	if (value < 0 && value > -0.01) return ">-0.01 credits";
	return `${CREDIT_FORMAT.format(value || 0)} credits`;
}

/**
 * Credits worth showing: any the account holds, or the reason they cannot pay
 * once included usage is spent. An account with none and allowance left shows nothing.
 */
export function summarizeUsageCredits(report: Pick<UsageReport, "credits">): UsageCreditsSummary | undefined {
	const credits = report.credits;
	if (!credits) return undefined;
	const funding = credits.funding;
	const parsed = credits.balance?.trim() ? Number(credits.balance) : Number.NaN;
	const balanceValue = Number.isFinite(parsed) ? parsed : undefined;
	const holds =
		credits.unlimited === true || credits.hasCredits === true || (balanceValue !== undefined && balanceValue > 0);
	if (!holds && funding !== "credits" && funding !== "blocked") return undefined;
	const balance =
		credits.unlimited === true
			? "unlimited credits"
			: balanceValue !== undefined
				? formatCreditBalance(balanceValue)
				: credits.hasCredits === true
					? "credits available"
					: credits.hasCredits === false
						? "no credits"
						: "credit balance unknown";
	const stopped =
		holds && credits.overageLimitReached === true
			? "overage cap reached"
			: holds && credits.spendCapReached === true
				? "spend cap reached"
				: undefined;
	if (funding === "credits") {
		return {
			balance,
			funding,
			text: `${balance} · paying for requests`,
			short: `${balance} · paying`,
			tone: "warning",
		};
	}
	if (!stopped) return { balance, funding, text: balance, short: balance };
	// A cap only stops requests once the included allowance is gone.
	const tone = funding === "blocked" ? "error" : undefined;
	return { balance, funding, text: `${balance} · ${stopped}`, short: `${balance} · capped`, tone };
}

function isExhaustedLimit(limit: UsageLimit): boolean {
	return limit.status === "exhausted" || (resolveUsedFraction(limit) ?? 0) >= 1;
}

/** Whether `blocker`'s quota gates `limit`: it covers every model, tier and pool `limit` does. */
function coversScope(blocker: UsageLimit, limit: UsageLimit): boolean {
	const { modelId, tier, pool } = blocker.scope;
	return (
		(modelId === undefined || modelId === limit.scope.modelId) &&
		(tier === undefined || tier === limit.scope.tier) &&
		(pool === undefined || pool === limit.scope.pool)
	);
}

/**
 * Whether exhausted `blocker` strands what `limit` has left: `limit`'s window
 * `blocker` spans a longer window and `limit`'s rolls over before `blocker`
 * frees up, so its remaining quota cannot be spent. Falls back to window
 * length alone when either reset is unknown.
 */
function strandsRemainder(blocker: UsageLimit, limit: UsageLimit): boolean {
	const blocking = blocker.window;
	const window = limit.window;
	if (!blocking || !window) return false;
	const blockingSpan = blocking.durationMs;
	const span = window.durationMs;
	const spansKnown = blockingSpan !== undefined && span !== undefined;
	// Buckets on the same window are parallel quotas (e.g. per-model), not a hierarchy.
	if (spansKnown ? blockingSpan <= span : blocking.id === window.id) return false;
	if (blocking.resetsAt !== undefined && window.resetsAt !== undefined) return blocking.resetsAt >= window.resetsAt;
	return spansKnown;
}

/** The exhausted limit of the same account that leaves `limit`'s remaining quota unusable, if any. */
function findBindingLimit(limit: UsageLimit, limits: readonly UsageLimit[]): UsageLimit | undefined {
	if (isExhaustedLimit(limit)) return undefined;
	let binding: UsageLimit | undefined;
	for (const candidate of limits) {
		if (candidate === limit || !isExhaustedLimit(candidate)) continue;
		if (!coversScope(candidate, limit) || !strandsRemainder(candidate, limit)) continue;
		// The latest-freeing blocker decides when the account is usable again.
		if (!binding || (candidate.window?.resetsAt ?? 0) > (binding.window?.resetsAt ?? 0)) binding = candidate;
	}
	return binding;
}

/**
 * Project each account's exhausted windows onto the windows they gate, for
 * views that aggregate quota across accounts. A weekly allowance is worthless
 * while the monthly one is spent, so it reads exhausted (no headroom) and its
 * reset becomes the binding window's — otherwise an account with a spent
 * monthly limit inflates the pooled weekly headroom (issue #20085).
 */
export function bindExhaustedUsageWindows(reports: UsageReport[]): UsageReport[] {
	let bound: UsageReport[] | undefined;
	for (let index = 0; index < reports.length; index++) {
		const report = reports[index]!;
		let limits: UsageLimit[] | undefined;
		for (let limitIndex = 0; limitIndex < report.limits.length; limitIndex++) {
			const limit = report.limits[limitIndex]!;
			const binding = findBindingLimit(limit, report.limits);
			if (binding) {
				limits ??= report.limits.slice(0, limitIndex);
				const resetsAt = binding.window?.resetsAt;
				limits.push({
					...limit,
					status: "exhausted",
					amount: {
						...limit.amount,
						...(limit.amount.limit === undefined ? {} : { used: limit.amount.limit }),
						...(limit.amount.remaining === undefined ? {} : { remaining: 0 }),
						usedFraction: 1,
						remainingFraction: 0,
					},
					window: limit.window && {
						...limit.window,
						resetsAt: resetsAt ?? limit.window.resetsAt,
						resetLabel: resetsAt === undefined ? limit.window.resetLabel : undefined,
					},
					notes: [...(limit.notes ?? []), `Blocked until ${binding.label} resets`],
				});
				continue;
			}
			limits?.push(limit);
		}
		if (limits) bound ??= reports.slice(0, index);
		bound?.push(limits ? { ...report, limits } : report);
	}
	return bound ?? reports;
}

/** Collapse routing-specific copies of a shared quota for user-facing usage views. */
export function collapseSharedUsageReports(reports: UsageReport[]): UsageReport[] {
	let collapsed: UsageReport[] | undefined;

	for (let index = 0; index < reports.length; index++) {
		const report = reports[index]!;
		const limits = collapseSharedLimits(report.limits);
		const displayReport = limits === report.limits ? report : { ...report, limits };
		if (displayReport !== report) {
			collapsed ??= reports.slice(0, index);
		}
		collapsed?.push(displayReport);
	}

	return collapsed ?? reports;
}
