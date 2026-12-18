/**
 * Usage CLI command handler.
 *
 * Handles `omp usage` — fetches provider usage reports for every
 * authenticated account and prints a detailed per-account breakdown
 * (limits, windows, reset times, plan metadata). Accounts whose
 * credentials produced no usage report are listed too, so the output
 * always covers the full credential pool.
 */
import {
	ANTHROPIC_OAUTH_GRANT_TTL_MS,
	type AuthAccountPolicy,
	type AuthStorage,
	type DisabledCredentialSummary,
	type OAuthAccountIdentity,
	type OAuthAccountSummary,
	type ResetCreditRedeemOutcome,
	isWithinUsageReserve,
	resolveCredentialIdentityKey,
	resolveUsedFraction,
	type UsageHistoryEntry,
	type UsageLimit,
	type UsageReport,
	type UsageUnit,
	usageSubscriptionPlan,
} from "@oh-my-pi/pi-ai";
import { AuthBrokerClient } from "@oh-my-pi/pi-ai/auth-broker";
import { AuthBrokerError } from "@oh-my-pi/pi-ai/error";
import { OAUTH_ORG_POLICY_BLOCK_SCOPE } from "@oh-my-pi/pi-ai/auth-storage";
import type { ClientUsageClientSummary } from "@oh-my-pi/pi-ai/usage";
import { providerDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";
import { peakBuckets, sparkline } from "@oh-my-pi/pi-tui/term/painters/chart";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { errorMessage, formatDuration, formatNumber, getProjectDir, sanitizeText } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { ModelRegistry } from "../config/model-registry";
import { isManagedMCPOAuthCredentialId } from "../mcp/oauth-flow";
import { Settings } from "../config/settings";
import { discoverAuthStorage, loadCliExtensionProviders } from "../sdk";
import { resolveAuthBrokerConfig } from "../session/auth-broker-config";
import { resetAccountLockKey } from "../session/codex-auto-reset";
import {
	checkCodexBalance,
	logResetSpend,
	type ResetMarker,
	resetLockPath,
	withResetFence,
} from "../session/reset-fence";
import {
	collapseSharedUsageReports,
	formatAllowance,
	formatLimitTitle,
	formatModelShares,
	isCriticalAllowance,
	shownWindowLabel,
	summarizeUsageResetCredits,
	usageUnavailable,
} from "../session/usage-display";
import { reportMatchesStatus } from "../session/claude-auto-reset";
import {
	classifyResetExpiry,
	type ResetExpiryWarning,
	type ResetSpendVerdict,
	resetSpendVerdict,
} from "../session/reset-expiry";
import { formatCodexUsageReportLabel, usageReportIdentity } from "../slash-commands/helpers/active-oauth-account";
import {
	describeRedeemOutcome,
	formatResetUsageAccountLine,
	normalizeResetProvider,
	oneLine,
	parseResetUsageTarget,
	resolveResetUsageTarget,
	toResetUsageAccount,
} from "../slash-commands/helpers/reset-usage";
import {
	accountIdentityLabel,
	collectStoredAccounts,
	usageAuthRejectedHint,
	collectUnreportedAccounts,
	selectReportableAccounts,
	type UsageAccountIdentity,
} from "../slash-commands/helpers/usage-accounts";
import { formatRemaining } from "../slash-commands/helpers/usage-amounts";

import { cfgRetryUsageReservePct } from "../session/settings";

const BAR_WIDTH = 28;

export interface UsageCommandArgs {
	action?: string;
	json?: boolean;
	provider?: string;
	/** `<provider>/<credential id>` saved reset to spend (with the `reset` action). */
	target?: string;
	redact?: boolean;
	/** Show recorded usage-limit history instead of a live snapshot. */
	history?: boolean;
	/** History window in days (with `history` or the `clients` action). */
	days?: number;
	/** CLI `-e <path>` extension paths to load before fetching live reports. */
	extensions?: string[];
	/** Skip extension discovery; only load explicit `extensions`. */
	noExtensions?: boolean;
}

export interface UsagePolicyDiagnosticsOptions {
	/** Existing global fallback used when an account has no reserve override. */
	globalReservePct: number;
	/** Delegates selector matching to AuthStorage's authoritative policy matcher. */
	getAccountPolicy: (provider: string, identity: OAuthAccountIdentity) => AuthAccountPolicy | undefined;
}

export interface UsageResetExpiryOptions {
	/** Settings that decide whether an expiring saved reset is spent automatically. */
	settings: Settings;
	/** Stored OAuth accounts, as `/usage reset <provider>/<credential id>` addresses them. */
	accounts: (provider: string) => readonly OAuthAccountSummary[];
}

/**
 * Minimal-reveal masks for identity strings (`--redact`).
 *
 * Every mask shows a two-character anchor. When two identities share the
 * anchor, the mask additionally reveals the shortest "middle-out"
 * differentiator — the shortest substring (closest to the string's middle on
 * ties) that no colliding identity contains — as `an*`, `ca*9*`, `ca*nb*`.
 * Prefix growth is deliberately avoided: it leaks the start of the local
 * part (`can.boluk@*`) when a couple of mid-string characters suffice.
 * Duplicate strings (same account on two providers) share a mask.
 */
export function buildRedactionMap(values: Iterable<string>): Map<string, string> {
	const unique = [...new Set(values)];
	const map = new Map<string, string>();
	const byAnchor = new Map<string, string[]>();
	for (const value of unique) {
		const anchor = value.slice(0, 2);
		const list = byAnchor.get(anchor) ?? [];
		list.push(value);
		byAnchor.set(anchor, list);
	}
	for (const value of unique) {
		const anchor = value.slice(0, 2);
		const peers = (byAnchor.get(anchor) ?? []).filter(other => other !== value);
		if (peers.length === 0) {
			map.set(value, `${anchor}*`);
			continue;
		}
		const infix = findDistinguishingInfix(value, peers);
		map.set(value, infix === undefined ? `${anchor}*` : `${anchor}*${infix}*`);
	}
	// Residual collisions (a value whose every substring also occurs in a
	// peer gets the bare anchor mask) fall back to prefix extension.
	const byMask = new Map<string, string[]>();
	for (const value of unique) {
		const mask = map.get(value)!;
		const list = byMask.get(mask) ?? [];
		list.push(value);
		byMask.set(mask, list);
	}
	for (const collided of byMask.values()) {
		if (collided.length < 2) continue;
		for (const value of collided) {
			let length = Math.min(2, value.length);
			while (
				length < value.length &&
				collided.some(other => other !== value && other.startsWith(value.slice(0, length)))
			) {
				length++;
			}
			map.set(value, `${value.slice(0, length)}*`);
		}
	}
	return map;
}

/**
 * Shortest substring of `value` (past the revealed two-char anchor) that no
 * peer contains. Among equal-length candidates, picks the one centered
 * closest to the middle of the string. Returns undefined when every
 * substring also occurs in a peer (e.g. `value` is contained in a peer —
 * that peer's own differentiator keeps the masks distinct).
 */
function findDistinguishingInfix(value: string, peers: string[]): string | undefined {
	const start = Math.min(2, value.length);
	const center = value.length / 2;
	for (let length = 1; length <= value.length - start; length++) {
		let best: { infix: string; distance: number } | undefined;
		for (let pos = start; pos + length <= value.length; pos++) {
			const candidate = value.slice(pos, pos + length);
			if (peers.some(peer => peer.includes(candidate))) continue;
			const distance = Math.abs(pos + length / 2 - center);
			if (!best || distance < best.distance) best = { infix: candidate, distance };
		}
		if (best) return best.infix;
	}
	return undefined;
}

/** Every identity string the output could surface — input for {@link buildRedactionMap}. */
function collectIdentityStrings(
	reports: UsageReport[],
	accounts: UsageAccountIdentity[],
	disabled: DisabledCredentialSummary[] = [],
): string[] {
	const values: string[] = [];
	const add = (value: unknown): void => {
		if (typeof value === "string" && value) values.push(value);
	};
	for (const report of reports) {
		const meta = report.metadata ?? {};
		add(meta.email);
		add(meta.accountId);
		add(meta.projectId);
		add(meta.orgId);
		add(meta.orgName);
		for (const limit of report.limits) {
			add(limit.scope.accountId);
			add(limit.scope.projectId);
			add(limit.scope.orgId);
		}
	}
	for (const account of accounts) {
		add(account.email);
		add(account.accountId);
		add(account.projectId);
		add(account.orgId);
		add(account.orgName);
		add(account.enterpriseUrl);
	}
	for (const summary of disabled) {
		add(summary.email);
		add(summary.accountId);
		add(summary.orgId);
		add(summary.orgName);
	}
	return values;
}

type LimitStatus = NonNullable<UsageLimit["status"]>;

function resolveStatus(limit: UsageLimit): LimitStatus {
	if (limit.status && limit.status !== "unknown") return limit.status;
	const fraction = resolveUsedFraction(limit);
	if (fraction === undefined) return "unknown";
	if (fraction >= 1) return "exhausted";
	if (fraction >= 0.8) return "warning";
	return "ok";
}

const STATUS_COLOR: Record<LimitStatus, (text: string) => string> = {
	exhausted: chalk.red,
	warning: chalk.yellow,
	ok: chalk.green,
	unknown: chalk.dim,
};

/** Worst-of aggregation: exhausted > warning > ok > unknown. */
function aggregateStatus(limits: UsageLimit[]): LimitStatus {
	const statuses = limits.map(resolveStatus);
	if (statuses.includes("exhausted")) return "exhausted";
	if (statuses.includes("warning")) return "warning";
	if (statuses.includes("ok")) return "ok";
	return "unknown";
}

function formatUnitValue(value: number, unit: UsageUnit): string {
	if (unit === "usd") return `$${value.toFixed(2)}`;
	// Metered balances (e.g. Codex spend-cap credits) arrive as fractional floats.
	return formatNumber(value, 2);
}

const UNIT_SUFFIX: Record<UsageUnit, string> = {
	tokens: " tokens",
	requests: " requests",
	credits: " credits",
	minutes: " min",
	bytes: " bytes",
	percent: "",
	usd: "",
	kwh: " kWh",
	unknown: "",
};

function describeAmount(limit: UsageLimit): string {
	const allowance = formatAllowance(limit);
	if (allowance) return allowance;
	const amount = limit.amount;
	const parts: string[] = [];
	const absoluteUnit = amount.unit !== "percent" && amount.unit !== "unknown";
	const fraction = resolveUsedFraction(limit);
	if (absoluteUnit && amount.used !== undefined && amount.limit !== undefined) {
		parts.push(
			`${formatUnitValue(amount.used, amount.unit)} / ${formatUnitValue(amount.limit, amount.unit)}${UNIT_SUFFIX[amount.unit]}`,
		);
	} else if (amount.unit === "usd" && amount.remaining !== undefined) {
		parts.push(formatRemaining(amount.remaining, amount.unit));
	} else if (absoluteUnit && amount.remaining !== undefined) {
		parts.push(`${formatUnitValue(amount.remaining, amount.unit)}${UNIT_SUFFIX[amount.unit]} left`);
	} else if (
		absoluteUnit &&
		amount.used !== undefined &&
		Number.isFinite(amount.used) &&
		amount.limit === undefined &&
		amount.remaining === undefined &&
		fraction === undefined
	) {
		parts.push(`${formatUnitValue(amount.used, amount.unit)}${UNIT_SUFFIX[amount.unit]} used`);
	}
	if (fraction !== undefined) {
		parts.push(`${(fraction * 100).toFixed(1)}% used`);
	} else if (amount.remainingFraction !== undefined) {
		parts.push(`${(amount.remainingFraction * 100).toFixed(1)}% left`);
	}
	if (parts.length === 0) parts.push("no data");
	return parts.join(" · ");
}

function renderBar(limit: UsageLimit, color: (text: string) => string): string {
	const fraction = resolveUsedFraction(limit);
	if (fraction === undefined) return chalk.dim("·".repeat(BAR_WIDTH));
	const clamped = Math.min(Math.max(fraction, 0), 1);
	const filled = Math.round(clamped * BAR_WIDTH);
	return color("█".repeat(filled)) + chalk.dim("░".repeat(BAR_WIDTH - filled));
}

/** Append the window label when the limit label doesn't already carry it. */
function limitTitle(limit: UsageLimit): string {
	const label = formatLimitTitle(limit);
	const windowLabel = shownWindowLabel(label, limit.window?.label ?? limit.scope.windowId);
	return windowLabel ? `${label} (${windowLabel})` : label;
}

function reportAccountLabel(report: UsageReport, index: number): string {
	const meta = report.metadata ?? {};
	for (const key of ["email", "accountId", "projectId"] as const) {
		const value = meta[key];
		if (typeof value === "string" && value) return value;
	}
	for (const limit of report.limits) {
		const scoped = limit.scope.accountId ?? limit.scope.projectId;
		if (scoped) return scoped;
	}
	return `account ${index + 1}`;
}

/** Bold identity plus the dim same-email qualifier and plan the main view shows. */
function formatQualifiedIdentity(
	report: UsageReport,
	peers: readonly UsageReport[],
	label: string,
	redaction?: Map<string, string>,
): string {
	const identity = sanitizeText((redaction?.get(label) ?? label).replace(/[\r\n\t]+/g, " "));
	const rendered = formatCodexUsageReportLabel(report, peers, label, redaction, true, "inline");
	return `${chalk.bold(identity)}${chalk.dim(rendered.slice(identity.length))}`;
}

/** Account identity as the breakdown shows it: bold label, then the dim organization and plan. */
function formatReportIdentity(
	report: UsageReport,
	peers: readonly UsageReport[],
	index: number,
	redaction?: Map<string, string>,
): string {
	const label = reportAccountLabel(report, index);
	if (report.provider === "openai-codex") return formatQualifiedIdentity(report, peers, label, redaction);
	let identity = chalk.bold(redaction?.get(label) ?? label);
	const metaOrgName = report.metadata?.orgName;
	const metaOrgId = report.metadata?.orgId;
	const org = typeof metaOrgName === "string" && metaOrgName ? metaOrgName : metaOrgId;
	if (typeof org === "string" && org && org !== label) identity += chalk.dim(` · ${redaction?.get(org) ?? org}`);
	const plan = usageSubscriptionPlan(report) ?? report.metadata?.planType;
	if (typeof plan === "string" && plan.trim()) identity += chalk.dim(` · plan: ${plan.trim()}`);
	return identity;
}

function formatAccountHeader(
	report: UsageReport,
	peers: readonly UsageReport[],
	index: number,
	nowMs: number,
	redaction?: Map<string, string>,
): string {
	const color = report.limits.some(isCriticalAllowance) ? chalk.red : STATUS_COLOR[aggregateStatus(report.limits)];
	let header = `${color("●")} ${formatReportIdentity(report, peers, index, redaction)}`;
	if (report.metadata?.daybreak === true) header += chalk.cyan(" · daybreak");
	const resets = summarizeUsageResetCredits(report.resetCredits, nowMs);
	if (resets && resets.bankedCount > 0) {
		header += chalk.cyan(` · ✦ ${resets.bankedCount} saved reset${resets.bankedCount === 1 ? "" : "s"}`);
		if (resets.redeemableCount !== resets.bankedCount) {
			header += chalk.dim(` · ${resets.redeemableCount} usable now`);
		}
		const expiring = classifyResetExpiry(report, nowMs);
		if (expiring) {
			const text = ` · ▲ ${formatExpiringResets(expiring, nowMs)}`;
			header +=
				expiring.tier === "imminent"
					? chalk.red(text)
					: chalk.yellow(`${text} (${new Date(expiring.expiresAtMs).toISOString().slice(0, 10)})`);
		} else if (resets.soonestExpiry) {
			const expiryMs = Date.parse(resets.soonestExpiry);
			if (expiryMs > nowMs) {
				header += chalk.dim(
					` · soonest expires in ${formatDuration(expiryMs - nowMs)} (${resets.soonestExpiry.slice(0, 10)})`,
				);
			} else {
				header += chalk.dim(` · expired (${resets.soonestExpiry.slice(0, 10)})`);
			}
		}
		if (resets.redeemableCount === 0 && resets.unavailableReason) {
			const reason = sanitizeText(resets.unavailableReason.replace(/[\r\n\t]+/g, " "));
			header += chalk.dim(` · unavailable: ${reason}`);
		}
	}
	if (report.fetchedAt && nowMs - report.fetchedAt > 90_000) {
		header += chalk.dim(` · fetched ${formatDuration(nowMs - report.fetchedAt)} ago`);
	}
	return header;
}

function formatLimitLine(limit: UsageLimit, labelWidth: number, nowMs: number): string[] {
	const color = isCriticalAllowance(limit) ? chalk.red : STATUS_COLOR[resolveStatus(limit)];
	const title = limitTitle(limit);
	const padded = title.padEnd(labelWidth);
	const details: string[] = [describeAmount(limit)];
	const resetsAt = limit.window?.resetsAt;
	if (resetsAt !== undefined && resetsAt > nowMs) {
		details.push(`${limit.window?.resetLabel ?? "resets"} in ${formatDuration(resetsAt - nowMs)}`);
	}
	const lines = [`      ${color("●")} ${padded}  ${renderBar(limit, color)}  ${chalk.dim(details.join(" · "))}`];
	for (const line of formatModelShares(limit)) lines.push(`        ${chalk.dim(line)}`);
	if (limit.notes && limit.notes.length > 0) {
		lines.push(`        ${chalk.dim(limit.notes.join(" · "))}`);
	}
	return lines;
}

interface ProviderLimitTemplate {
	key: string;
	title: string;
}

/**
 * One row per meter (label and window), not per limit id: Codex ids name a slot, and an
 * account without a 5-hour window reports its 7-day one as `primary`. Most providers put the
 * subscription plan in the tier (see {@link meterForLimit}), so the tier joins the key only for
 * meters a single report repeats per tier (e.g. per-tier `Usage (<tier>)` rows).
 */
function meterKey(limit: UsageLimit): string {
	return `${limit.label}|${limit.window?.id ?? limit.scope.windowId ?? ""}`;
}

function createLimitRowKey(reports: UsageReport[]): (limit: UsageLimit) => string {
	const tiered = new Set<string>();
	for (const report of reports) {
		const seen = new Set<string>();
		for (const limit of report.limits) {
			const key = meterKey(limit);
			if (seen.has(key)) tiered.add(key);
			seen.add(key);
		}
	}
	return limit => {
		const key = meterKey(limit);
		return tiered.has(key) ? `${key}|${limit.scope.tier ?? ""}` : key;
	};
}

function collectProviderLimitTemplates(
	reports: UsageReport[],
	rowKey: (limit: UsageLimit) => string,
): ProviderLimitTemplate[] {
	const templates: ProviderLimitTemplate[] = [];
	for (const report of reports) {
		// A row first seen in a later report goes right after its predecessor in that report,
		// so each account keeps its own row order.
		let insertAt = 0;
		for (const limit of report.limits) {
			const key = rowKey(limit);
			const existing = templates.findIndex(template => template.key === key);
			if (existing >= 0) {
				insertAt = existing + 1;
				continue;
			}
			templates.splice(insertAt, 0, { key, title: limitTitle(limit) });
			insertAt++;
		}
	}
	return templates;
}

function formatMissingLimitLine(template: ProviderLimitTemplate, labelWidth: number): string {
	const padded = template.title.padEnd(labelWidth);
	return `      ${chalk.dim("○")} ${padded}  ${chalk.dim("·".repeat(BAR_WIDTH))}  ${chalk.dim("not reported")}`;
}

/** Per-window capacity stat: how much account quota is burned and left. */
export interface ProviderWindowStat {
	/** Compact window label, e.g. "5h", "7d". */
	window: string;
	durationMs?: number;
	/** Meter identity when a provider keeps independent meters in one window. */
	meter?: string;
	/** Accounts reporting a limit in this window. */
	accounts: number;
	/** Sum of each account's binding used fraction - accounts' worth of quota burned. */
	usedAccounts: number;
	/** Accounts' worth of quota still available across reporting accounts. */
	remainingAccounts: number;
}

/**
 * Meter identity for a limit that holds its own quota pool inside a window. A model-scoped
 * allowance is a separate pool from the umbrella window it caps - `claude.ts` marks the Fable
 * weekly cap `tier` without `shared` precisely so it cannot gate Opus or Sonnet requests - and
 * reporting it separately keeps a spent scoped cap visible next to the umbrella remainder.
 * Only Anthropic and Codex use `tier` for such a pool; other providers (Copilot, Devin, Muse Code)
 * put the subscription plan there, which must not split one window per plan. Codex meters that
 * carry no tier fall back to the limit-id slug.
 */
function meterForLimit(report: UsageReport, limit: UsageLimit): string | undefined {
	if (report.provider !== "anthropic" && report.provider !== "openai-codex") return undefined;
	const tier = limit.scope.tier?.trim().toLowerCase();
	if (tier) return tier;
	if (report.provider !== "openai-codex") return undefined;
	const slug = limit.id.toLowerCase().split(":")[1];
	return slug && slug !== "primary" && slug !== "secondary" ? slug : "chat";
}

/**
 * Aggregate one provider's reports into per-window quota capacity stats.
 *
 * Limits are bucketed by window duration (5h, 7d, ...). Within a bucket each
 * account contributes its single highest used fraction. Limits that hold their
 * own pool inside a window keep their own bucket: a model-scoped tier cap, or
 * Codex chat versus Spark, which can share a window duration.
 */
export function computeProviderWindowStats(reports: UsageReport[]): ProviderWindowStat[] {
	const buckets = new Map<string, { window: string; durationMs?: number; meter?: string; fractions: number[] }>();
	for (const report of reports) {
		const accountMax = new Map<string, number>();
		for (const limit of report.limits) {
			const fraction = resolveUsedFraction(limit);
			if (fraction === undefined) continue;
			const durationMs = limit.window?.durationMs;
			const windowKey =
				durationMs !== undefined ? `d:${durationMs}` : (limit.scope.windowId ?? limit.window?.label ?? limit.label);
			const meter = meterForLimit(report, limit);
			const key = meter === undefined ? windowKey : `m:${meter}\0${windowKey}`;
			const previous = accountMax.get(key);
			if (previous === undefined || fraction > previous) accountMax.set(key, fraction);
			if (!buckets.has(key)) {
				const window =
					durationMs !== undefined
						? formatDuration(durationMs)
						: (limit.window?.label ?? limit.scope.windowId ?? limit.label);
				buckets.set(key, { window, durationMs, meter, fractions: [] });
			}
		}
		for (const [key, fraction] of accountMax) buckets.get(key)!.fractions.push(fraction);
	}
	return [...buckets.values()]
		.sort((a, b) => {
			const duration = (a.durationMs ?? Number.POSITIVE_INFINITY) - (b.durationMs ?? Number.POSITIVE_INFINITY);
			return duration !== 0 ? duration : (a.meter ?? "").localeCompare(b.meter ?? "");
		})
		.map(bucket => {
			const usedAccounts = bucket.fractions.reduce((sum, fraction) => sum + fraction, 0);
			return {
				window: bucket.window,
				durationMs: bucket.durationMs,
				...(bucket.meter === undefined ? {} : { meter: bucket.meter }),
				accounts: bucket.fractions.length,
				usedAccounts,
				remainingAccounts: Math.max(0, bucket.fractions.length - usedAccounts),
			};
		});
}

/** Re-login warnings render once remaining grant life drops below this. */
const RELOGIN_WARN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Re-login deadline line for providers whose OAuth grants expire a fixed
 * period after the interactive login (today: Anthropic). The grant ends when
 * the server said at login, else ~30 days after it regardless of refresh
 * rotation. The current access token keeps working past the grant's end, so
 * whichever lasts longer sets the deadline — for a long-lived login, the
 * token's own expiry a year out. Silent until the deadline is under a week
 * out — a nudge before the broker auto-disables the row, not a permanent
 * countdown.
 */
function formatReloginDeadline(
	account: UsageAccountIdentity,
	nowMs: number,
	redaction?: Map<string, string>,
): string | undefined {
	if (account.provider !== "anthropic" || account.type !== "oauth") return undefined;
	const stated = account.refreshExpires !== undefined;
	const grantEnd =
		account.refreshExpires ??
		(account.authorizedAt ? account.authorizedAt + ANTHROPIC_OAUTH_GRANT_TTL_MS : undefined);
	if (grantEnd === undefined) return undefined;
	const deadline = Math.max(grantEnd, account.expires ?? 0);
	const tokenBound = deadline > grantEnd;
	const remaining = deadline - nowMs;
	if (remaining > RELOGIN_WARN_WINDOW_MS) return undefined;
	const label = accountIdentityLabel(account, redaction);
	if (remaining <= 0) {
		const reason = tokenBound
			? "access token expired"
			: stated
				? "refresh token expired"
				: "grant is past Anthropic's ~30d lifetime";
		return `  ${chalk.red(`${currentTheme().symbols.symbol("status.warning")} ${label} — ${reason}; re-login now`)}`;
	}
	const reason = tokenBound
		? "access token expires"
		: stated
			? "refresh token expires"
			: "Anthropic expires OAuth grants ~30d after login";
	return `  ${chalk.yellow(`${currentTheme().symbols.symbol("status.warning")} ${label} — re-login within ${formatDuration(remaining)} (${reason})`)}`;
}

/**
 * Tombstones worth a row in `omp usage`: OAuth credentials torn down
 * automatically (refresh failure, upstream invalidation) and not since
 * restored. Rows the user replaced or deleted deliberately are lifecycle
 * noise, not lost capacity.
 *
 * `activeAccounts` MUST be every active stored credential, not only the
 * usage-reportable ones: a re-login restores a tombstone whether or not its
 * provider has a usage endpoint (e.g. `mcp_oauth:*` servers).
 */
export function actionableDisables(
	disabled: DisabledCredentialSummary[],
	activeAccounts: UsageAccountIdentity[],
): DisabledCredentialSummary[] {
	return disabled.filter(summary => isActionableDisable(summary, activeAccounts));
}

/** Canonical identity without requiring token material; empty tokens make the resolver use the stored fields alone. */
function storedUsageIdentityKey(identity: DisabledCredentialSummary | UsageAccountIdentity): string | null {
	return (
		identity.identityKey ??
		resolveCredentialIdentityKey(identity.provider, {
			type: "oauth",
			access: "",
			refresh: "",
			expires: 0,
			email: identity.email,
			accountId: identity.accountId,
			projectId: "projectId" in identity ? identity.projectId : undefined,
			orgId: identity.orgId,
		})
	);
}

function isActionableDisable(summary: DisabledCredentialSummary, activeAccounts: UsageAccountIdentity[]): boolean {
	if (summary.type !== "oauth") return false;
	if (/^(replaced by|deleted by user)/i.test(summary.cause)) return false;

	// Do not display a tombstone when an active account has the same canonical
	// stored identity. In particular, org-scoped identity prefers email + org over
	// legacy account ids, exactly as duplicate pruning does.
	const summaryEmail = summary.email?.toLowerCase();
	const summaryAccountId = summary.accountId?.toLowerCase();
	const summaryOrgId = summary.orgId?.toLowerCase();
	const summaryIdentityKey = storedUsageIdentityKey(summary);
	// A managed MCP OAuth provider id names one server login, so an identity-less
	// tombstone there is restored by any identity-less login of that provider.
	// Elsewhere identity-less logins can coexist (e.g. two Devin browser logins)
	// and a sibling is not a re-login.
	const anonymousRestorable =
		!summaryEmail && !summaryAccountId && !summaryOrgId && isManagedMCPOAuthCredentialId(summary.provider);

	const matchesActive = activeAccounts.some(account => {
		if (account.provider !== summary.provider || account.type !== "oauth") return false;
		const accountIdentityKey = storedUsageIdentityKey(account);
		if (summaryIdentityKey !== null && accountIdentityKey !== null) {
			if (summaryIdentityKey === accountIdentityKey) return true;
			// An older broker omits identityKey, so the summary's key is rebuilt from
			// stored fields alone (without JWT claims). A mismatch against a live
			// token-backed key is not authoritative: fall back to stored identifiers.
			if (summary.identityKey != null) return false;
		}

		const accountEmail = account.email?.toLowerCase();
		const accountAccountId = account.accountId?.toLowerCase();
		const accountOrgId = account.orgId?.toLowerCase();

		if (anonymousRestorable && !accountEmail && !accountAccountId && !accountOrgId) return true;

		// Conflicting stored identifiers are different credentials, not a restored row.
		if (summaryAccountId && accountAccountId && summaryAccountId !== accountAccountId) return false;
		if (summaryOrgId && accountOrgId && summaryOrgId !== accountOrgId) return false;
		if (summaryAccountId && accountAccountId && summaryAccountId === accountAccountId) return true;
		if (summaryEmail && accountEmail) return summaryEmail === accountEmail;

		// Fallback: if orgId matches and neither email nor accountId contradicts
		if (summaryOrgId && accountOrgId && summaryOrgId === accountOrgId) return true;

		return false;
	});

	return !matchesActive;
}

/** Human-sized disable cause: the upstream `error_description` when embedded, else the first clause. */
function shortDisableCause(cause: string): string {
	const description = cause.match(/\\?"error_description\\?"\s*:\s*\\?"([^"\\]+)/)?.[1];
	if (description) return description;
	const stripped = cause.replace(/^oauth refresh failed:\s*/i, "");
	const clause = stripped.split(/[;\n]/, 1)[0] ?? stripped;
	return clause.length > 80 ? `${clause.slice(0, 77)}…` : clause;
}

/** Label for a disabled tombstone, masking each identity part under `--redact`. */
function disabledIdentityLabel(summary: DisabledCredentialSummary, redaction?: Map<string, string>): string {
	const base = summary.email ?? summary.accountId ?? "OAuth account";
	const masked = redaction?.get(base) ?? base;
	const org = summary.orgName ?? summary.orgId;
	if (!org || org === base) return masked;
	return `${masked} · ${redaction?.get(org) ?? org}`;
}

function accountOAuthIdentity(account: UsageAccountIdentity): OAuthAccountIdentity {
	return {
		email: account.email,
		accountId: account.accountId,
		projectId: account.projectId,
		orgId: account.orgId,
		orgName: account.orgName,
	};
}

function policyEnabledProviders(
	reports: UsageReport[],
	accounts: UsageAccountIdentity[],
	options: UsagePolicyDiagnosticsOptions | undefined,
): Set<string> {
	const providers = new Set<string>();
	if (!options) return providers;
	for (const account of accounts) {
		if (account.type === "oauth" && options.getAccountPolicy(account.provider, accountOAuthIdentity(account))) {
			providers.add(account.provider);
		}
	}
	for (const report of reports) {
		if (options.getAccountPolicy(report.provider, usageReportIdentity(report))) providers.add(report.provider);
	}
	return providers;
}

/** Optional per-account JSON field on reports and accountsWithoutUsage; the text view's policy line renders it. */
export type UsagePolicyDiagnostics = {
	priority: number;
	reservePct: number;
	reserveSource: "global" | "override";
	reclaimAbovePct?: number;
	/** Ids of exhausted limits outside the shared pool (a model-scoped weekly row); they gate only their own requests. */
	scopedExhausted?: string[];
} & (
	| { state: "unknown"; remainingPct?: never }
	| { state: "exhausted"; remainingPct?: number }
	| { state: "eligible" | "inside-reserve"; remainingPct: number }
);

function computePolicyDiagnostics(
	provider: string,
	identity: OAuthAccountIdentity,
	limits: UsageLimit[] | undefined,
	options: UsagePolicyDiagnosticsOptions,
): UsagePolicyDiagnostics {
	const policy = options.getAccountPolicy(provider, identity);
	const configuredReservePct = policy?.reservePct;
	const reservePct = Math.max(0, Math.min(100, configuredReservePct ?? options.globalReservePct));
	// `omp usage` has no model/session context, so report the conservative
	// account-wide state from the most-consumed account-wide window. Rows
	// outside those windows (a Claude Fable or Opus weekly counter) gate only
	// their own models in AuthStorage, so they are listed separately instead.
	// A `sharedGroup` row is one subpool's quota and a shared row naming a
	// `modelId` is one model's meter (Codex Spark), not account-wide windows;
	// a provider that marks no account-wide window keeps every row.
	const reported = limits ?? [];
	const accountWide = reported.filter(
		limit =>
			limit.scope.shared === true && limit.scope.sharedGroup === undefined && limit.scope.modelId === undefined,
	);
	const pool = accountWide.length > 0 ? accountWide : reported;
	const scopedExhausted = reported
		.filter(limit => !pool.includes(limit) && resolveStatus(limit) === "exhausted")
		.map(limit => limit.id);
	// Exhaustion follows the same status-first rule as the limit rows and routing's
	// `isUsageLimitReached`: a provider-reported "exhausted" wins over the fraction.
	const exhausted = pool.some(limit => resolveStatus(limit) === "exhausted");
	const usedFractions = pool
		.map(resolveUsedFraction)
		.filter((fraction): fraction is number => fraction !== undefined && Number.isFinite(fraction));
	const base = {
		priority: policy?.priority ?? 0,
		reservePct,
		reserveSource: configuredReservePct === undefined ? "global" : "override",
		...(policy?.reclaimAbovePct === undefined ? {} : { reclaimAbovePct: policy.reclaimAbovePct }),
		...(scopedExhausted.length === 0 ? {} : { scopedExhausted }),
	} as const;
	if (usedFractions.length === 0) return { ...base, state: exhausted ? "exhausted" : "unknown" };
	const remainingFraction = Math.max(0, 1 - Math.max(...usedFractions));
	const state =
		exhausted || remainingFraction <= 0
			? "exhausted"
			: isWithinUsageReserve(remainingFraction, reservePct / 100)
				? "inside-reserve"
				: "eligible";
	// Rounded exactly as the text view prints it (`toFixed(1)`), so JSON carries 9 rather than 8.999999999999996.
	return {
		...base,
		state,
		remainingPct: Number((remainingFraction * 100).toFixed(1)),
	};
}

function formatPolicyLine(policy: UsagePolicyDiagnostics, limits?: UsageLimit[]): string {
	const reclaimLabel = policy.reclaimAbovePct === undefined ? "" : ` · reclaim above ${policy.reclaimAbovePct}%`;
	const prefix = `policy: priority ${policy.priority} · reserve ${policy.reservePct}% (${policy.reserveSource})${reclaimLabel}`;
	const scopedLabel = (limits ?? [])
		.filter(limit => policy.scopedExhausted?.includes(limit.id))
		.map(limit => ` · ${limitTitle(limit)} exhausted`)
		.join("");
	if (policy.remainingPct === undefined) {
		return `${prefix} · ${policy.state === "exhausted" ? "exhausted" : "reserve unknown"}${scopedLabel}`;
	}
	const state = policy.state === "inside-reserve" ? "inside reserve" : policy.state;
	return `${prefix} · ${state} · ${policy.remainingPct.toFixed(1)}% left${scopedLabel}`;
}

/** Add policy only where the text view displays it (providers with a configured account policy). */
export function annotateUsagePolicy(
	reports: UsageReport[],
	unreported: UsageAccountIdentity[],
	accounts: UsageAccountIdentity[],
	options: UsagePolicyDiagnosticsOptions,
): {
	reports: (UsageReport & { policy?: UsagePolicyDiagnostics })[];
	accountsWithoutUsage: (UsageAccountIdentity & {
		policy?: UsagePolicyDiagnostics;
	})[];
} {
	const enabled = policyEnabledProviders(reports, accounts, options);
	return {
		reports: reports.map(report =>
			enabled.has(report.provider)
				? {
						...report,
						policy: computePolicyDiagnostics(
							report.provider,
							usageReportIdentity(report),
							report.limits,
							options,
						),
					}
				: report,
		),
		accountsWithoutUsage: unreported.map(account =>
			enabled.has(account.provider) && account.type === "oauth"
				? {
						...account,
						policy: computePolicyDiagnostics(account.provider, accountOAuthIdentity(account), undefined, options),
					}
				: account,
		),
	};
}

/** `1 expires in 6h`, or `2 expire, soonest in 6h`. */
function formatExpiringResets(warning: ResetExpiryWarning, nowMs: number): string {
	const due = formatDuration(warning.expiresAtMs - nowMs);
	return warning.count === 1 ? `1 expires in ${due}` : `${warning.count} expire, soonest in ${due}`;
}

function formatResetSpendVerdict(verdict: ResetSpendVerdict): string {
	const outcome =
		verdict.kind === "auto"
			? "an open interactive omp session spends it by its last 5 min if eligible then"
			: verdict.kind === "ask"
				? "an open interactive omp session asks before spending it"
				: "not spent automatically";
	return `→ ${outcome}  (${verdict.setting}: ${verdict.mode})${verdict.eligibleNow ? "" : " · not eligible now"}`;
}

/**
 * Saved resets expiring within 24 hours on accounts worth restoring: what the
 * governing window's auto-redeem setting does with each one, whether it is
 * eligible now, and the `/usage reset` target that spends it now when the provider allows.
 */
function formatResetExpiryBanner(
	expiring: readonly { report: UsageReport; warning: ResetExpiryWarning }[],
	reportsByProvider: ReadonlyMap<string, UsageReport[]>,
	nowMs: number,
	redaction: Map<string, string> | undefined,
	options: UsageResetExpiryOptions,
): string[] {
	const verdicts = expiring.map(({ report, warning }) => resetSpendVerdict(report, warning, options.settings, nowMs));
	const count = expiring.reduce((sum, { warning }) => sum + warning.count, 0);
	const lost = verdicts.every(verdict => verdict.kind === "off");
	const lines = [
		chalk.red.bold(
			`▲ ${count} saved reset${count === 1 ? " expires" : "s expire"} within 24h${lost ? " and will be lost" : ""}`,
		),
	];
	expiring.forEach(({ report, warning }, index) => {
		const peers = reportsByProvider.get(report.provider) ?? [report];
		const identity = formatReportIdentity(report, peers, peers.indexOf(report), redaction);
		const expiry = new Date(warning.expiresAtMs);
		const expiresAt = `${expiry.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${expiry.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}`;
		const used = `${limitTitle(warning.limit)} ${Math.round(warning.usedFraction * 100)}% used`;
		lines.push(
			`  ${providerDisplayName(warning.provider)} · ${identity} · ${formatExpiringResets(warning, nowMs)} (${expiresAt}) · ${used}`,
		);
		lines.push(`    ${chalk.dim(formatResetSpendVerdict(verdicts[index]!))}`);
		if (!warning.usableNow) return;
		// Codex usage reports carry no credential id; the stored account with the same identity has it.
		const stored = options
			.accounts(warning.provider)
			.filter(account => reportMatchesStatus(report, { ...account, provider: warning.provider }));
		// Claude accounts can bank resets that clear different limits; name the warned one.
		const credit = warning.provider === "anthropic" && warning.creditId ? `:${warning.creditId}` : "";
		const command =
			stored.length === 1 ? `/usage reset ${warning.provider}/${stored[0]!.credentialId}${credit}` : "/usage reset";
		lines.push(
			`    ${verdicts[index]!.kind === "off" ? "spend it" : "or now"}:  ${chalk.cyan(command)} ${chalk.dim("in omp")}`,
		);
	});
	return lines;
}

/**
 * Render the full text breakdown: per provider, per account, every limit
 * with a bar, amounts, and reset times; unattributed credentials trail
 * each provider section as "no usage data" rows. `disabled` is rendered as
 * given; filter it through {@link actionableDisables} first.
 */
export function formatUsageBreakdown(
	reports: UsageReport[],
	accounts: UsageAccountIdentity[],
	nowMs: number,
	redaction?: Map<string, string>,
	disabled: DisabledCredentialSummary[] = [],
	policyOptions?: UsagePolicyDiagnosticsOptions,
	resetOptions?: UsageResetExpiryOptions,
): string {
	const displayReports = collapseSharedUsageReports(reports);
	const reportsByProvider = new Map<string, UsageReport[]>();
	for (const report of displayReports) {
		const list = reportsByProvider.get(report.provider) ?? [];
		list.push(report);
		reportsByProvider.set(report.provider, list);
	}
	const unreported = collectUnreportedAccounts(displayReports, accounts);
	const policyProviders = policyEnabledProviders(displayReports, accounts, policyOptions);
	const unreportedByProvider = new Map<string, UsageAccountIdentity[]>();
	for (const account of unreported) {
		const list = unreportedByProvider.get(account.provider) ?? [];
		list.push(account);
		unreportedByProvider.set(account.provider, list);
	}
	const disabledByProvider = new Map<string, DisabledCredentialSummary[]>();
	for (const summary of disabled) {
		const list = disabledByProvider.get(summary.provider) ?? [];
		list.push(summary);
		disabledByProvider.set(summary.provider, list);
	}

	const providers = [
		...new Set([...reportsByProvider.keys(), ...unreportedByProvider.keys(), ...disabledByProvider.keys()]),
	].sort((a, b) => a.localeCompare(b));

	const lines: string[] = [];
	const latestFetchedAt = Math.max(0, ...displayReports.map(report => report.fetchedAt ?? 0));
	const headerSuffix = latestFetchedAt ? chalk.dim(` · fetched ${formatDuration(nowMs - latestFetchedAt)} ago`) : "";
	lines.push(`${chalk.bold("Usage")}${headerSuffix}`);
	const expiring = displayReports.flatMap(report => {
		const warning = classifyResetExpiry(report, nowMs);
		return warning?.tier === "imminent" ? [{ report, warning }] : [];
	});
	if (resetOptions && expiring.length > 0) {
		lines.push("", ...formatResetExpiryBanner(expiring, reportsByProvider, nowMs, redaction, resetOptions));
	}

	for (const provider of providers) {
		const providerReports = reportsByProvider.get(provider) ?? [];
		const providerUnreported = unreportedByProvider.get(provider) ?? [];
		const accountCount = providerReports.length + providerUnreported.length;
		lines.push("");
		lines.push(
			`${chalk.bold.cyan(providerDisplayName(provider))} ${chalk.dim(`— ${accountCount} ${accountCount === 1 ? "account" : "accounts"}`)}`,
		);
		// Provider-wide disclaimers render once per provider, not per limit.
		const providerNotes = [...new Set(providerReports.flatMap(report => report.notes ?? []))];
		for (const note of providerNotes)
			lines.push(`  ${chalk.dim(sanitizeText(note.replace(/[\r\n]+/g, " ").replace(/\t/g, "  ")))}`);

		const limitRowKey = createLimitRowKey(providerReports);
		const providerLimitTemplates = collectProviderLimitTemplates(providerReports, limitRowKey);
		// Rows sharing a key can carry different titles (plan tiers), so measure every rendered title.
		const labelWidth = Math.max(
			0,
			...providerLimitTemplates.map(template => template.title.length),
			...providerReports.flatMap(report => report.limits.map(limit => limitTitle(limit).length)),
		);

		providerReports.forEach((report, index) => {
			lines.push(`  ${formatAccountHeader(report, providerReports, index, nowMs, redaction)}`);
			if (policyOptions && policyProviders.has(provider)) {
				lines.push(
					`      ${chalk.dim(formatPolicyLine(computePolicyDiagnostics(provider, usageReportIdentity(report), report.limits, policyOptions), report.limits))}`,
				);
			}
			if (report.limits.length === 0) {
				lines.push(`      ${chalk.dim("no limits reported")}`);
				return;
			}
			const limitsByKey = Map.groupBy(report.limits, limitRowKey);
			for (const template of providerLimitTemplates) {
				const limits = limitsByKey.get(template.key);
				if (!limits) {
					lines.push(formatMissingLimitLine(template, labelWidth));
					continue;
				}
				for (const limit of limits) lines.push(...formatLimitLine(limit, labelWidth, nowMs));
			}
		});

		for (const account of providerUnreported) {
			const label = accountIdentityLabel(account, redaction);
			const rejected = usageAuthRejectedHint(account);
			lines.push(
				rejected
					? `  ${chalk.red(`${currentTheme().symbols.symbol("status.warning")} ${label} — ${rejected}`)}`
					: `  ${chalk.dim("○")} ${chalk.dim(`${label} — ${usageUnavailable(provider)}`)}`,
			);
			if (policyOptions && account.type === "oauth" && policyProviders.has(provider)) {
				lines.push(
					`      ${chalk.dim(formatPolicyLine(computePolicyDiagnostics(provider, accountOAuthIdentity(account), undefined, policyOptions)))}`,
				);
			}
		}

		for (const summary of disabledByProvider.get(provider) ?? []) {
			const label = disabledIdentityLabel(summary, redaction);
			const ago = summary.disabledAtMs !== undefined ? ` ${formatDuration(nowMs - summary.disabledAtMs)} ago` : "";
			lines.push(
				`  ${chalk.red(`✗ ${label} — disabled${ago}: ${sanitizeText(shortDisableCause(summary.cause))}`)} ${chalk.dim("(re-login to restore)")}`,
			);
		}

		for (const account of accounts) {
			if (account.provider !== provider) continue;
			const warning = formatReloginDeadline(account, nowMs, redaction);
			if (warning) lines.push(warning);
		}

		const stats = computeProviderWindowStats(providerReports);
		if (stats.length > 0) {
			// A tenth of a percent is still usable allowance, not 0.00 accounts left.
			const precision = provider === "google-ai-ultra" ? 3 : 2;
			const parts = stats.map(stat => {
				const meterLabel = stat.meter ? ` (${stat.meter.charAt(0).toUpperCase()}${stat.meter.slice(1)})` : "";
				return `${stat.window}${meterLabel} → ${stat.usedAccounts.toFixed(precision)}/${stat.accounts} ${stat.accounts === 1 ? "account" : "accounts"} used (${stat.remainingAccounts.toFixed(precision)}× quota left)`;
			});
			lines.push(`  ${chalk.dim(`capacity: ${parts.join(" · ")}`)}`);
		}
	}

	return lines.join("\n");
}

const HISTORY_SPARK_WIDTH = 48;

interface HistorySeries {
	title: string;
	/** Snapshots ascending by recordedAt (listUsageHistory order). */
	entries: UsageHistoryEntry[];
}

interface HistoryAccount {
	label: string;
	provider: string;
	email?: string;
	accountId?: string;
	recordedAt: number;
	series: Map<string, HistorySeries>;
}

/** Mirror of {@link limitTitle} for history rows (no scope/tier available). */
function historySeriesTitle(entry: UsageHistoryEntry): string {
	const windowLabel = shownWindowLabel(entry.label, entry.windowLabel);
	return windowLabel ? `${entry.label} (${windowLabel})` : entry.label;
}

function historyAccount(entry: UsageHistoryEntry): HistoryAccount {
	return {
		label: entry.email ?? entry.accountId ?? entry.accountKey,
		provider: entry.provider,
		email: entry.email,
		accountId: entry.accountId,
		recordedAt: entry.recordedAt,
		series: new Map(),
	};
}

/** Identity stand-in so same-email accounts get the main view's qualifier. */
function historyIdentityReport(account: HistoryAccount): UsageReport {
	return {
		provider: account.provider,
		fetchedAt: account.recordedAt,
		limits: [],
		metadata: { email: account.email, accountId: account.accountId },
	};
}

function historyStatus(fraction: number | undefined, status: UsageHistoryEntry["status"]): LimitStatus {
	if (status && status !== "unknown") return status;
	if (fraction === undefined) return "unknown";
	if (fraction >= 1) return "exhausted";
	if (fraction >= 0.8) return "warning";
	return "ok";
}

/** Peak-per-bucket sparkline over [sinceMs, nowMs]; empty buckets render dim dots. */
function renderHistorySparkline(entries: UsageHistoryEntry[], sinceMs: number, nowMs: number): string {
	const points = entries.flatMap(entry =>
		entry.usedFraction === undefined ? [] : [{ at: entry.recordedAt, value: entry.usedFraction }],
	);
	return sparkline(peakBuckets(points, sinceMs, nowMs, HISTORY_SPARK_WIDTH), {
		min: 0,
		max: 1,
		gap: chalk.dim("·"),
		style: (glyph, _value, fraction) => STATUS_COLOR[historyStatus(fraction, undefined)](glyph),
	});
}

/** Identity strings a history rendering could surface — input for {@link buildRedactionMap}. */
export function collectHistoryIdentityStrings(entries: UsageHistoryEntry[]): string[] {
	const values: string[] = [];
	for (const entry of entries) {
		if (entry.email) values.push(entry.email);
		if (entry.accountId) values.push(entry.accountId);
		values.push(entry.accountKey);
	}
	return values;
}

/**
 * Render recorded usage-limit history: per provider, per account, one
 * peak-per-bucket sparkline per limit window plus latest/peak percentages.
 */
export function formatUsageHistory(
	entries: UsageHistoryEntry[],
	sinceMs: number,
	nowMs: number,
	redaction?: Map<string, string>,
): string {
	const providers = new Map<string, Map<string, HistoryAccount>>();
	for (const entry of entries) {
		let accounts = providers.get(entry.provider);
		if (!accounts) {
			accounts = new Map();
			providers.set(entry.provider, accounts);
		}
		let account = accounts.get(entry.accountKey);
		if (!account) {
			account = historyAccount(entry);
			accounts.set(entry.accountKey, account);
		}
		let series = account.series.get(entry.limitId);
		if (!series) {
			series = { title: historySeriesTitle(entry), entries: [] };
			account.series.set(entry.limitId, series);
		}
		// Labels can change across snapshots (provider renames); latest wins.
		series.title = historySeriesTitle(entry);
		series.entries.push(entry);
	}

	const lines: string[] = [];
	lines.push(
		`${chalk.bold("Usage history")}${chalk.dim(` · last ${formatDuration(nowMs - sinceMs)} · peak per bucket`)}`,
	);

	for (const provider of [...providers.keys()].sort((a, b) => a.localeCompare(b))) {
		const accounts = providers.get(provider) ?? new Map<string, HistoryAccount>();
		lines.push("");
		lines.push(
			`${chalk.bold.cyan(providerDisplayName(provider))} ${chalk.dim(`— ${accounts.size} ${accounts.size === 1 ? "account" : "accounts"}`)}`,
		);
		const sortedAccounts = [...accounts.values()].sort((a, b) => a.label.localeCompare(b.label));
		const reports = provider === "openai-codex" ? sortedAccounts.map(historyIdentityReport) : undefined;
		for (const [index, account] of sortedAccounts.entries()) {
			const identity = reports
				? formatQualifiedIdentity(reports[index], reports, account.label, redaction)
				: chalk.bold(redaction?.get(account.label) ?? account.label);
			lines.push(`  ${identity}`);
			const labelWidth = [...account.series.values()].reduce((max, series) => Math.max(max, series.title.length), 0);
			const sortedSeries = [...account.series.values()].sort((a, b) => a.title.localeCompare(b.title));
			for (const series of sortedSeries) {
				const fractions = series.entries
					.map(entry => entry.usedFraction)
					.filter((fraction): fraction is number => fraction !== undefined);
				const latestEntry = series.entries[series.entries.length - 1];
				const latestFraction = fractions.length > 0 ? fractions[fractions.length - 1] : undefined;
				const peakFraction = fractions.length > 0 ? Math.max(...fractions) : undefined;
				const status = historyStatus(latestFraction, latestEntry?.status);
				const details: string[] = [];
				if (latestFraction !== undefined) details.push(`latest ${(latestFraction * 100).toFixed(1)}%`);
				if (peakFraction !== undefined) details.push(`peak ${(peakFraction * 100).toFixed(1)}%`);
				details.push(`${series.entries.length} snapshot${series.entries.length === 1 ? "" : "s"}`);
				lines.push(
					`      ${STATUS_COLOR[status]("●")} ${series.title.padEnd(labelWidth)}  ${renderHistorySparkline(series.entries, sinceMs, nowMs)}  ${chalk.dim(details.join(" · "))}`,
				);
			}
		}
	}

	return lines.join("\n");
}

/**
 * Load extension usage providers and refresh broker credentials, so usage
 * lookups see every provider and account the live session would.
 */
async function loadUsageSources(
	cmd: UsageCommandArgs,
	settings: Settings,
	authStorage: AuthStorage,
): Promise<ModelRegistry> {
	const modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
	// Extensions contribute usage providers via `registerProvider(name, { usage })`;
	// without loading them their accounts land in `accountsWithoutUsage`.
	await loadCliExtensionProviders(modelRegistry, settings, getProjectDir(), {
		additionalExtensionPaths: cmd.extensions,
		disableExtensionDiscovery: cmd.noExtensions,
		includeAmbientHooks: false,
		discoverModels: false,
	});
	// The broker may serve reports for credentials newer than the local
	// snapshot. Refresh before probing extension providers with local keys
	// and before labeling accounts; offline brokers keep the cached snapshot.
	try {
		await authStorage.credentials.revalidate();
	} catch {
		// Stale identities beat no output.
	}
	return modelRegistry;
}

interface OrgPolicyRejectedAccount extends UsageAccountIdentity {
	status: "rejected by org policy";
	eligible: false;
	blockedUntilMs: number;
}

/** Match persisted blocks by credential row, not email or usage report identity. */
function collectOrgPolicyRejectedAccounts(
	authStorage: AuthStorage,
	provider: string | undefined,
): OrgPolicyRejectedAccount[] {
	const oauthRows = authStorage.credentials
		.list()
		.filter(
			row => row.credential.type === "oauth" && (provider === undefined || row.provider.toLowerCase() === provider),
		);
	const blocks = new Map(
		authStorage.blocks
			.list(oauthRows.map(row => row.id))
			.filter(block => block.blockScope === OAUTH_ORG_POLICY_BLOCK_SCOPE)
			.map(block => [block.credentialId, block]),
	);
	const rejected: OrgPolicyRejectedAccount[] = [];
	for (const { id, provider: rowProvider, credential } of oauthRows) {
		const block = blocks.get(id);
		if (credential.type !== "oauth" || block?.providerKey !== `${rowProvider}:oauth`) continue;
		const { email, accountId, projectId, enterpriseUrl, orgId, orgName } = credential;
		rejected.push({
			provider: rowProvider,
			type: "oauth",
			email,
			accountId,
			projectId,
			enterpriseUrl,
			orgId,
			orgName,
			status: "rejected by org policy",
			eligible: false,
			blockedUntilMs: block.blockedUntilMs,
		});
	}
	return rejected;
}

function formatOrgPolicyRejections(
	rejected: OrgPolicyRejectedAccount[],
	nowMs: number,
	redaction?: Map<string, string>,
): string {
	return [
		chalk.bold("OAuth eligibility"),
		...rejected.map(account => {
			const label = accountIdentityLabel(account, redaction);
			const wait = formatDuration(account.blockedUntilMs - nowMs);
			return `  ${providerDisplayName(account.provider)} · ${label} — ${chalk.red(account.status)} ${chalk.dim(`(retry in ${wait})`)}`;
		}),
	].join("\n");
}

/** Name the providers that do hold credentials so a mistyped `--provider` id is easy to correct. */
function formatNoProviderCredentials(provider: string, storedAccounts: UsageAccountIdentity[]): string {
	const stored = [...new Set(storedAccounts.map(account => account.provider))].sort();
	const hint =
		stored.length > 0
			? `Providers with stored credentials: ${stored.join(", ")}.`
			: "Run `omp` and use /login to add accounts.";
	return `No credentials stored for provider "${provider}". ${hint}\n`;
}

/** Apply a redaction mask to an optional identity field. */
function maskIdentity(redaction: Map<string, string>, value: string | undefined): string | undefined {
	return value === undefined ? undefined : (redaction.get(value) ?? value);
}

function usageAccountForJson<T extends UsageAccountIdentity>(
	account: T,
	redaction?: Map<string, string>,
): Omit<T, "identityKey"> {
	const { identityKey: _identityKey, ...rest } = account;
	if (!redaction) return rest;
	return {
		...rest,
		email: maskIdentity(redaction, account.email),
		accountId: maskIdentity(redaction, account.accountId),
		projectId: maskIdentity(redaction, account.projectId),
		enterpriseUrl: maskIdentity(redaction, account.enterpriseUrl),
		orgId: maskIdentity(redaction, account.orgId),
		orgName: maskIdentity(redaction, account.orgName),
	};
}

const IDENTITY_METADATA_KEYS = ["email", "accountId", "projectId", "orgId", "orgName"] as const;

/** Mask identity fields in a raw-stripped report for `--redact --json`. */
function redactReportForJson(
	report: Omit<UsageReport, "raw">,
	redaction: Map<string, string>,
): Omit<UsageReport, "raw"> {
	let metadata = report.metadata;
	if (metadata) {
		metadata = { ...metadata };
		for (const key of IDENTITY_METADATA_KEYS) {
			const value = metadata[key];
			if (typeof value === "string") metadata[key] = redaction.get(value) ?? value;
		}
	}
	const limits = report.limits.map(limit => ({
		...limit,
		scope: {
			...limit.scope,
			accountId: maskIdentity(redaction, limit.scope.accountId),
			projectId: maskIdentity(redaction, limit.scope.projectId),
			orgId: maskIdentity(redaction, limit.scope.orgId),
		},
	}));
	return { ...report, metadata, limits };
}

/** Compact token count for burn tables: 1234 → "1.2k", 4_500_000_000 → "4.50B". */
function formatTokenCount(value: number): string {
	if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
	if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
	if (value >= 1e3) return `${(value / 1e3).toFixed(1)}k`;
	return String(Math.round(value));
}

/**
 * Render per-client token burn: one section per install (hostname, short
 * install id, last-seen), one row per (app, provider) aggregate, plus a
 * per-client total. Data comes from broker `/v1/usage/clients` or the local
 * agent DB when this machine hosts the broker.
 */
export function formatClientUsage(clients: ClientUsageClientSummary[], sinceMs: number, nowMs: number): string {
	const lines: string[] = [];
	lines.push(chalk.bold(`Per-client token burn since ${new Date(sinceMs).toISOString().slice(0, 10)}`));
	const headers = ["app", "provider", "requests", "input", "output", "cache r", "cache w", "total", "est cost"];
	for (const client of clients) {
		const label = client.hostname ?? client.installId;
		const idNote = client.hostname ? ` · ${client.installId.slice(0, 8)}` : "";
		const lastSeen = `last seen ${formatDuration(Math.max(0, nowMs - client.lastSeen))} ago`;
		lines.push("");
		lines.push(`${chalk.cyan(label)}${chalk.dim(idNote)} ${chalk.dim(`· ${lastSeen}`)}`);
		if (client.providers.length === 0) {
			lines.push(chalk.dim("  no usage in this window"));
			continue;
		}
		const rows: string[][] = client.providers.map(usage => [
			usage.app ?? "—",
			usage.provider,
			formatNumber(usage.requests),
			formatTokenCount(usage.inputTokens),
			formatTokenCount(usage.outputTokens),
			formatTokenCount(usage.cacheReadTokens),
			formatTokenCount(usage.cacheWriteTokens),
			formatTokenCount(usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens),
			`$${usage.costUsd.toFixed(2)}`,
		]);
		const total = client.providers.reduce(
			(acc, usage) => {
				acc.requests += usage.requests;
				acc.tokens += usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
				acc.costUsd += usage.costUsd;
				return acc;
			},
			{ requests: 0, tokens: 0, costUsd: 0 },
		);
		rows.push([
			"",
			"total",
			formatNumber(total.requests),
			"",
			"",
			"",
			"",
			formatTokenCount(total.tokens),
			`$${total.costUsd.toFixed(2)}`,
		]);
		const widths = headers.map((header, column) => Math.max(header.length, ...rows.map(row => row[column].length)));
		const renderRow = (cells: string[]): string =>
			`  ${cells.map((cell, column) => (column < 2 ? cell.padEnd(widths[column]) : cell.padStart(widths[column]))).join("  ")}`;
		lines.push(chalk.dim(renderRow(headers)));
		for (const [index, row] of rows.entries()) {
			const rendered = renderRow(row);
			lines.push(index === rows.length - 1 ? chalk.bold(rendered) : rendered);
		}
	}
	return lines.join("\n");
}

/** The configured auth broker's client, or undefined when this machine reads its own store. */
async function resolveBrokerClient(): Promise<AuthBrokerClient | undefined> {
	const config = await resolveAuthBrokerConfig();
	return config ? new AuthBrokerClient({ url: config.url, token: config.token }) : undefined;
}

/** One stored credential as `omp usage accounts` lists it. Identity and state only; tokens never leave the store. */
interface UsageAccountRow {
	provider: string;
	/** Stored credential row id (the id `/logout` and `usage reset` take). */
	credentialId: number;
	type: "oauth" | "api_key";
	/** `null` when the credential carries no account identity (an API key or an identity-less OAuth login). */
	identityKey: string | null;
	email?: string;
	accountId?: string;
	projectId?: string;
	enterpriseUrl?: string;
	orgId?: string;
	orgName?: string;
	/** Present on a disabled tombstone: a controlled reason code (never raw provider diagnostics) and when the row was disabled. */
	disabled?: { cause: DisabledCauseCode; atMs?: number };
	/** Epoch ms the latest active block lifts, while the credential is blocked. */
	blockedUntilMs?: number;
}

type DisabledCauseCode = "oauth_refresh_failed" | "oauth_token_invalidated" | "duplicate_credential" | "disabled";

/** Controlled reason code for a disabled tombstone; raw provider diagnostics may echo credential material. */
function disabledCauseCode(cause: string): DisabledCauseCode {
	const normalized = cause.trim().toLowerCase();
	if (normalized.startsWith("oauth refresh failed")) return "oauth_refresh_failed";
	if (normalized.startsWith("upstream reported invalidated oauth token")) return "oauth_token_invalidated";
	if (normalized.startsWith("deduplicated duplicate credential")) return "duplicate_credential";
	return "disabled";
}

/** Active stored credentials this process sees, with their token-free identity fields. */
function collectLiveUsageAccounts(authStorage: AuthStorage, provider: string | undefined): UsageAccountRow[] {
	const rows: UsageAccountRow[] = [];
	for (const { id, provider: rowProvider, credential } of authStorage.credentials.list(provider)) {
		const row: UsageAccountRow = {
			provider: rowProvider,
			credentialId: id,
			type: credential.type,
			identityKey: resolveCredentialIdentityKey(rowProvider, credential),
		};
		if (credential.type === "oauth") {
			if (credential.email) row.email = credential.email;
			if (credential.accountId) row.accountId = credential.accountId;
			if (credential.projectId) row.projectId = credential.projectId;
			if (credential.enterpriseUrl) row.enterpriseUrl = credential.enterpriseUrl;
			if (credential.orgId) row.orgId = credential.orgId;
			if (credential.orgName) row.orgName = credential.orgName;
		}
		rows.push(row);
	}
	return rows;
}

/** Add the latest active block lift per live account; only the JSON inventory reports blocks. */
function annotateBlockedUntil(authStorage: AuthStorage, rows: UsageAccountRow[]): void {
	const blockedUntil = new Map<number, number>();
	for (const block of authStorage.blocks.list(rows.map(row => row.credentialId))) {
		const current = blockedUntil.get(block.credentialId);
		if (current === undefined || block.blockedUntilMs > current) {
			blockedUntil.set(block.credentialId, block.blockedUntilMs);
		}
	}
	for (const row of rows) {
		const until = blockedUntil.get(row.credentialId);
		if (until !== undefined) row.blockedUntilMs = until;
	}
}

/** Every stored credential this process sees: live rows with block state plus actionable disabled tombstones. */
async function collectUsageInventory(
	authStorage: AuthStorage,
	provider: string | undefined,
): Promise<UsageAccountRow[]> {
	const rows = collectLiveUsageAccounts(authStorage, provider);
	annotateBlockedUntil(authStorage, rows);
	// An old broker maps its 404 to []; unexpected read failures must fail the
	// inventory instead of silently presenting it as complete.
	const disabled = await authStorage.credentials.listDisabled(provider);
	for (const summary of actionableDisables(disabled, rows)) {
		const row: UsageAccountRow = {
			provider: summary.provider,
			credentialId: summary.id,
			type: summary.type,
			identityKey: summary.identityKey ?? null,
			disabled: {
				cause: disabledCauseCode(summary.cause),
				...(summary.disabledAtMs !== undefined ? { atMs: summary.disabledAtMs } : {}),
			},
		};
		if (summary.email) row.email = summary.email;
		if (summary.accountId) row.accountId = summary.accountId;
		if (summary.orgId) row.orgId = summary.orgId;
		if (summary.orgName) row.orgName = summary.orgName;
		rows.push(row);
	}
	return rows;
}

/** Render {@link collectLiveUsageAccounts} OAuth rows grouped under their provider, one key per line. */
function formatOAuthIdentityKeys(rows: readonly UsageAccountRow[]): string {
	const width = Math.max(...rows.map(row => row.identityKey?.length ?? 0));
	const lines: string[] = [];
	let provider: string | undefined;
	for (const row of rows) {
		if (row.provider !== provider) {
			provider = row.provider;
			lines.push(chalk.bold(provider));
		}
		if (row.identityKey === null) {
			lines.push(chalk.dim("  (no identity key: no pool can name this account)"));
			continue;
		}
		const orgName = row.orgName ? sanitizeText(row.orgName.replace(/[\r\n\t]+/g, " ")) : undefined;
		lines.push(orgName ? `  ${row.identityKey.padEnd(width)}  ${chalk.dim(orgName)}` : `  ${row.identityKey}`);
	}
	return lines.join("\n");
}

const RESET_COMMAND = "omp usage reset";

function failUsageReset(message: string): void {
	process.stderr.write(chalk.red(`${message}\n`));
	process.exitCode = 1;
}

/**
 * Mask each identity wherever it appears inside free text (`--redact`):
 * its stored spelling or its lowercase form, case-insensitively, in one pass so
 * a mask is never matched again; the longest identity wins an overlap.
 */
function identityTextMasker(redaction: Map<string, string>): (text: string) => string {
	if (redaction.size === 0) return text => text;
	const byLowerCase = new Map([...redaction].map(([value, mask]) => [value.toLowerCase(), mask]));
	const pattern = new RegExp(
		[...new Set([...redaction.keys(), ...byLowerCase.keys()])]
			.sort((a, b) => b.length - a.length)
			.map(value => RegExp.escape(value))
			.join("|"),
		"gi",
	);
	return text => text.replace(pattern, value => redaction.get(value) ?? byLowerCase.get(value.toLowerCase()) ?? value);
}

/**
 * `omp usage reset [<provider>/<credential id>]`: list every stored Codex and
 * Claude account's saved resets, or spend one on the named account. Both run in
 * this process with the store's tokens, so a broker client works like the host.
 */
async function runUsageResetCommand(
	cmd: UsageCommandArgs,
	settings: Settings,
	authStorage: AuthStorage,
): Promise<void> {
	let providers = ["openai-codex", "anthropic", "stencil"];
	if (cmd.target) {
		const target = parseResetUsageTarget(cmd.target, RESET_COMMAND);
		if ("error" in target) {
			failUsageReset(target.error);
			return;
		}
		if (target.account === "active") {
			failUsageReset(
				`\`${RESET_COMMAND}\` runs outside a session, so no account is active. Name one by the credential id \`${RESET_COMMAND}\` lists.`,
			);
			return;
		}
		providers = [target.provider];
	} else if (cmd.provider) {
		const provider = normalizeResetProvider(cmd.provider);
		if (!provider) {
			failUsageReset(
				"Saved resets exist only for Codex, Claude and omp pass accounts. Use --provider openai-codex, anthropic or stencil.",
			);
			return;
		}
		providers = [provider];
	}
	const modelRegistry = await loadUsageSources(cmd, settings, authStorage);
	const baseUrlResolver = (provider: string) => modelRegistry.getProviderBaseUrl(provider);
	// Codex's listing requests carry no timeout of their own (Claude's discovery
	// bounds each request), so a stalled endpoint cannot hang a script.
	const statuses = (
		await Promise.all(
			providers.map(provider =>
				authStorage.resets.list({
					provider,
					baseUrlResolver,
					signal: provider === "anthropic" ? undefined : AbortSignal.timeout(10_000),
				}),
			),
		)
	).flat();
	const redaction = cmd.redact
		? buildRedactionMap(
				statuses.flatMap(status =>
					[status.email, status.accountId, status.orgId, status.orgName].filter(
						(value): value is string => !!value,
					),
				),
			)
		: new Map<string, string>();
	const maskText = identityTextMasker(redaction);
	const maskOptionalText = (text: string | undefined) => (text === undefined ? undefined : maskText(text));
	// Rows are built and judged from the stored statuses; `--redact` then masks only
	// what is printed (identities and provider free text such as credit titles,
	// reasons and errors), so provider, credential and credit ids stay canonical.
	const accounts = statuses.map(status => {
		const account = toResetUsageAccount(status);
		return {
			...account,
			label: maskText(account.label),
			error: maskOptionalText(account.error),
			unavailableReason: maskOptionalText(account.unavailableReason),
			credits: account.credits?.map(credit => ({ ...credit, title: maskOptionalText(credit.title) })),
		};
	});

	if (!cmd.target) {
		if (cmd.json) {
			const rows = statuses.map((status, index) => {
				const account = accounts[index];
				return {
					provider: status.provider,
					credentialId: status.credentialId,
					email: maskIdentity(redaction, status.email),
					accountId: maskIdentity(redaction, status.accountId),
					orgId: maskIdentity(redaction, status.orgId),
					orgName: maskIdentity(redaction, status.orgName),
					availableCount: account.availableCount,
					redeemableCount: account.redeemableCount,
					nextCreditId: status.nextCreditId,
					soonestExpiry: account.expiresAt,
					unavailableReason: account.unavailableReason,
					error: account.error,
					// Typed credit fields only, so untyped provider text never reaches the output.
					credits: status.credits.map(credit => ({
						id: credit.id,
						title: maskOptionalText(credit.title),
						program: credit.program,
						status: credit.status,
						remainingCount: credit.remainingCount,
						usable: credit.usable,
						requiresLimit: credit.requiresLimit,
						clears: credit.clears,
						blocking: credit.blocking,
						usedFractions: credit.usedFractions,
						grantedAt: credit.grantedAt,
						expiresAt: credit.expiresAt,
					})),
				};
			});
			process.stdout.write(`${JSON.stringify({ generatedAt: Date.now(), accounts: rows }, null, 2)}\n`);
			return;
		}
		if (accounts.length === 0) {
			const names = providers.map(providerDisplayName).join(" or ");
			process.stderr.write(chalk.yellow(`No ${names} accounts found. Run \`omp\` and use /login to add one.\n`));
			process.exitCode = 1;
			return;
		}
		const lines = ["Saved rate-limit resets:", ...accounts.map(formatResetUsageAccountLine)];
		lines.push(
			"",
			`Spend one with \`${RESET_COMMAND} <provider>/<credential id>\`, or name the reset with \`${RESET_COMMAND} <provider>/<credential id>:<credit id>\`.`,
		);
		process.stdout.write(`${lines.join("\n")}\n`);
		return;
	}

	const resolved = resolveResetUsageTarget(accounts, cmd.target, RESET_COMMAND);
	if ("error" in resolved) {
		failUsageReset(resolved.error);
		return;
	}
	const { label, provider, availableCount, target } = resolved.account;
	const who = `${oneLine(label)} (${providerDisplayName(provider)})`;
	const lockKey = resetAccountLockKey(target);
	if (!lockKey) {
		failUsageReset(
			`${who}: this login stores no account id or email to fence the spend against other omp processes, so nothing was spent. Run \`omp\` and use /login to sign in to it again.`,
		);
		return;
	}
	// The record's code where it differs from the outcome the command reports.
	let recorded: { code: "balance_spent" } | { code: "error"; error: string } | undefined;
	// The fence a session's automatic spend takes: neither spends while the
	// other's attempt is in flight or within a minute of it.
	const result = await withResetFence<ResetCreditRedeemOutcome | ResetMarker>(
		resetLockPath(lockKey),
		async marker => marker,
		async markedRedeem => {
			if (provider === "openai-codex") {
				const live = await authStorage.resets.list({
					provider,
					baseUrlResolver,
					signal: AbortSignal.timeout(10_000),
				});
				const balance = checkCodexBalance(live, target.credentialId, availableCount);
				if (balance === "spent") {
					recorded = { code: "balance_spent" };
					return { ok: false, code: "offer_changed", provider };
				}
				if (balance) return { ok: false, code: balance, provider };
			}
			const { outcome } = await markedRedeem(async () => {
				try {
					// Bounded like the session executor's redeem: the fence is held until it settles.
					return await authStorage.resets.redeem({
						target,
						baseUrlResolver,
						signal: AbortSignal.timeout(15_000),
					});
				} catch (error) {
					// A transport failure can land after the provider applied the reset.
					recorded = { code: "error", error: String(error) };
					return {
						ok: false,
						code: "network_error",
						provider,
						reason: errorMessage(error),
					};
				}
			});
			return outcome;
		},
	).catch(error => {
		// The marker write after a spend can fail too; the attempt still gets its record.
		logResetSpend({
			trigger: "manual",
			target,
			code: "error",
			error: String(error),
		});
		throw error;
	});
	if ("state" in result) {
		logResetSpend({
			trigger: "manual",
			target,
			code: "fenced",
			marker: result.state,
		});
		const ago = formatDuration(Date.now() - result.atMs);
		failUsageReset(
			result.state === "reset"
				? `${who}: another omp process spent a saved reset on this account ${ago} ago, so this one was not spent. Check \`omp usage\` before spending another.`
				: `${who}: another omp process started spending a saved reset on this account ${ago} ago, so nothing was spent. Try again in a minute.`,
		);
		return;
	}
	logResetSpend({
		trigger: "manual",
		target,
		code: result.code,
		creditId: result.creditId,
		cleared: result.cleared,
		...recorded,
	});
	const message = oneLine(describeRedeemOutcome({ ...result, reason: maskOptionalText(result.reason) }, label));
	if (result.ok) {
		process.stdout.write(`${message}\n`);
	} else {
		failUsageReset(message);
	}
}

export async function runUsageCommand(cmd: UsageCommandArgs): Promise<void> {
	const settings = await Settings.loadReadOnly();
	const authStorage = await discoverAuthStorage(undefined, { settings });
	try {
		if (cmd.action === "invalidate") {
			const provider = cmd.provider?.toLowerCase();
			if (provider) {
				// Usage providers registered by extensions and broker credentials newer than
				// the cached snapshot count too, so load both before rejecting the id.
				await loadUsageSources(cmd, settings, authStorage);
				const storedAccounts = collectStoredAccounts(authStorage);
				const known =
					authStorage.usage.providerFor(provider) !== undefined ||
					storedAccounts.some(account => account.provider.toLowerCase() === provider);
				if (!known) {
					process.stderr.write(chalk.yellow(formatNoProviderCredentials(provider, storedAccounts)));
					process.exitCode = 1;
					return;
				}
			}
			await authStorage.usage.invalidate(provider);
			if (provider) {
				process.stdout.write(`Invalidated cached usage reports for provider "${provider}".\n`);
			} else {
				process.stdout.write("Invalidated cached usage reports for all providers.\n");
			}
			return;
		}
		if (cmd.action === "accounts") {
			if (cmd.redact) {
				process.stderr.write(
					chalk.red(
						"`omp usage accounts` prints identity keys verbatim for configuration; --redact does not apply.\n",
					),
				);
				process.exitCode = 1;
				return;
			}
			// The listed keys get pasted into task.agentAccountPools, so read the
			// broker's current accounts, not a cached snapshot; offline brokers
			// keep the snapshot.
			try {
				await authStorage.credentials.revalidate();
			} catch {
				// Stale identities beat no output.
			}
			if (cmd.json) {
				const rows = await collectUsageInventory(authStorage, cmd.provider?.toLowerCase());
				process.stdout.write(`${JSON.stringify({ accounts: rows }, null, 2)}\n`);
				return;
			}
			// Text lists only live OAuth keys, so it never waits on tombstone or block reads.
			const rows = collectLiveUsageAccounts(authStorage, cmd.provider?.toLowerCase());
			const oauthRows = rows.filter(row => row.type === "oauth");
			if (oauthRows.length === 0) {
				const scope = cmd.provider ? ` for provider "${cmd.provider}"` : "";
				process.stderr.write(
					chalk.yellow(`No OAuth accounts found${scope}. Run \`omp\` and use /login to add accounts.\n`),
				);
				process.exitCode = 1;
				return;
			}
			process.stdout.write(`${formatOAuthIdentityKeys(oauthRows)}\n`);
			return;
		}
		if (cmd.action === "reset") {
			await runUsageResetCommand(cmd, settings, authStorage);
			return;
		}
		if (cmd.action === "clients") {
			const days = cmd.days !== undefined && Number.isFinite(cmd.days) && cmd.days > 0 ? cmd.days : 7;
			const nowMs = Date.now();
			const sinceMs = nowMs - days * 86_400_000;
			// Prefer the broker's fleet-wide record; fall back to the local agent
			// DB, which has rows only when this machine hosts the broker.
			const broker = await resolveBrokerClient();
			const clients = broker
				? (await broker.fetchClientUsageSummary({ sinceMs })).clients
				: authStorage.usage.clientSummary(sinceMs).clients;
			if (cmd.json) {
				process.stdout.write(`${JSON.stringify({ generatedAt: nowMs, sinceMs, clients }, null, 2)}\n`);
				return;
			}
			if (clients.length === 0) {
				process.stderr.write(
					chalk.yellow(
						"No per-client usage recorded yet. Broker-connected clients and the auth-gateway report token burn automatically; set OMP_AUTH_BROKER_URL (or run this on the broker host).\n",
					),
				);
				process.exitCode = 1;
				return;
			}
			process.stdout.write(`${formatClientUsage(clients, sinceMs, nowMs)}\n`);
			return;
		}
		if (cmd.history) {
			const days = cmd.days !== undefined && Number.isFinite(cmd.days) && cmd.days > 0 ? cmd.days : 7;
			const nowMs = Date.now();
			const sinceMs = nowMs - days * 86_400_000;
			const provider = cmd.provider?.toLowerCase();
			// The broker host records every upstream usage fetch; a broker client's own store holds none.
			const broker = await resolveBrokerClient();
			const entries = broker
				? (await broker.fetchUsageHistory({ sinceMs, provider })).entries
				: authStorage.usage.history({ sinceMs, provider });
			const redaction = cmd.redact ? buildRedactionMap(collectHistoryIdentityStrings(entries)) : undefined;
			if (cmd.json) {
				const masked = redaction
					? entries.map(entry => ({
							...entry,
							accountKey: redaction.get(entry.accountKey) ?? entry.accountKey,
							email: maskIdentity(redaction, entry.email),
							accountId: maskIdentity(redaction, entry.accountId),
						}))
					: entries;
				process.stdout.write(`${JSON.stringify({ generatedAt: nowMs, sinceMs, entries: masked }, null, 2)}\n`);
				return;
			}
			if (entries.length === 0) {
				const scope = cmd.provider ? ` for provider "${cmd.provider}"` : "";
				process.stderr.write(
					chalk.yellow(
						`No usage history recorded${scope} yet. Snapshots accumulate whenever usage is fetched (TUI footer, /usage, omp usage).\n`,
					),
				);
				process.exitCode = 1;
				return;
			}
			process.stdout.write(`${formatUsageHistory(entries, sinceMs, nowMs, redaction)}\n`);
			return;
		}
		const policyOptions: UsagePolicyDiagnosticsOptions = {
			globalReservePct: cfgRetryUsageReservePct.get(settings),
			getAccountPolicy: (provider, identity) => authStorage.oauth.policy(provider, identity),
		};
		const modelRegistry = await loadUsageSources(cmd, settings, authStorage);
		let brokerFailed = false;
		const reports =
			(await authStorage.usage.reports({
				baseUrlResolver: provider => modelRegistry.getProviderBaseUrl(provider),
				onStoreFetchFailed: () => {
					brokerFailed = true;
				},
			})) ?? [];
		if (brokerFailed) {
			// The store's aggregate fetch (the auth broker) failed. A report without
			// its accounts would say they have no usage; a poller keeps its last good
			// report on a failure instead.
			process.stderr.write(`${chalk.red("Error: usage fetch failed: the auth broker did not answer.")}\n`);
			process.exitCode = 1;
			return;
		}
		const storedAccounts = collectStoredAccounts(authStorage);
		let accounts = selectReportableAccounts(
			storedAccounts,
			provider => authStorage.usage.providerFor(provider) !== undefined,
			cmd.provider,
		);
		// Tombstones ride alongside the live pool so an auto-disabled account
		// (e.g. an expired Anthropic grant) is loudly visible instead of just
		// missing. Best-effort: a broker predating the endpoint yields [].
		let disabled: DisabledCredentialSummary[] = [];
		try {
			disabled = actionableDisables(await authStorage.credentials.listDisabled(), storedAccounts);
		} catch {
			// Usage output must not fail because tombstone listing did.
		}
		let filteredReports = reports;
		if (cmd.provider) {
			const wanted = cmd.provider.toLowerCase();
			filteredReports = reports.filter(report => report.provider.toLowerCase() === wanted);
			accounts = accounts.filter(account => account.provider.toLowerCase() === wanted);
			disabled = disabled.filter(summary => summary.provider.toLowerCase() === wanted);
		}
		const nowMs = Date.now();
		const orgPolicyRejectedAccounts = collectOrgPolicyRejectedAccounts(authStorage, cmd.provider?.toLowerCase());

		const redaction = cmd.redact
			? buildRedactionMap(
					collectIdentityStrings(filteredReports, [...accounts, ...orgPolicyRejectedAccounts], disabled),
				)
			: undefined;

		if (cmd.json) {
			// Compute policy against original identities before masking, then drop
			// the heavy provider-specific `raw` payload.
			const annotated = annotateUsagePolicy(
				filteredReports,
				collectUnreportedAccounts(filteredReports, accounts),
				accounts,
				policyOptions,
			);
			let trimmed = annotated.reports.map(({ raw: _raw, ...rest }) => rest);
			const unreportedAccounts = annotated.accountsWithoutUsage.map(account =>
				usageAccountForJson(account, redaction),
			);
			if (redaction) {
				trimmed = trimmed.map(report => redactReportForJson(report, redaction));
			}
			const capacity: Record<string, ProviderWindowStat[]> = {};
			for (const report of filteredReports) {
				if (capacity[report.provider]) continue;
				const stats = computeProviderWindowStats(filteredReports.filter(peer => peer.provider === report.provider));
				if (stats.length > 0) capacity[report.provider] = stats;
			}
			let disabledForJson = disabled;
			if (redaction) {
				disabledForJson = disabledForJson.map(summary => {
					// The identity key embeds the masked identity fields, so omit it from the redacted view.
					const { identityKey: _identityKey, ...rest } = summary;
					return {
						...rest,
						email: maskIdentity(redaction, summary.email),
						accountId: maskIdentity(redaction, summary.accountId),
						orgId: maskIdentity(redaction, summary.orgId),
						orgName: maskIdentity(redaction, summary.orgName),
					};
				});
			}
			const payload = {
				generatedAt: nowMs,
				reports: trimmed,
				accountsWithoutUsage: unreportedAccounts,
				disabledCredentials: disabledForJson,
				capacity,
				orgPolicyRejectedAccounts:
					orgPolicyRejectedAccounts.length === 0
						? undefined
						: orgPolicyRejectedAccounts.map(account => usageAccountForJson(account, redaction)),
			};
			process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
			return;
		}

		if (filteredReports.length === 0 && accounts.length === 0 && orgPolicyRejectedAccounts.length === 0) {
			// An explicit --provider keeps every stored account of that provider, so
			// reaching here with one means none is stored for it. Without one,
			// credentials may exist only for providers without a usage endpoint.
			let message: string;
			if (cmd.provider) {
				message = formatNoProviderCredentials(cmd.provider, storedAccounts);
			} else if (storedAccounts.length > 0) {
				message = "No usage data. Stored credentials are for providers without a usage endpoint.\n";
			} else {
				message = "No credentials found. Run `omp` and use /login to add accounts.\n";
			}
			process.stderr.write(chalk.yellow(message));
			process.exitCode = 1;
			return;
		}

		const resetOptions: UsageResetExpiryOptions = {
			settings,
			accounts: provider => authStorage.oauth.accounts(provider),
		};
		const sections = [
			formatUsageBreakdown(filteredReports, accounts, nowMs, redaction, disabled, policyOptions, resetOptions),
		];
		if (orgPolicyRejectedAccounts.length > 0) {
			sections.push(formatOrgPolicyRejections(orgPolicyRejectedAccounts, nowMs, redaction));
		}
		process.stdout.write(`${sections.join("\n\n")}\n`);
	} catch (error) {
		// Broker-backed reads (`clients`, `--history`) fail on an unreachable or
		// pre-endpoint broker; report one line instead of a stack dump.
		if (!(error instanceof AuthBrokerError)) throw error;
		process.stderr.write(`${chalk.red(`Error: auth broker request failed: ${error.message}`)}\n`);
		process.exitCode = 1;
	} finally {
		authStorage.close();
	}
}
