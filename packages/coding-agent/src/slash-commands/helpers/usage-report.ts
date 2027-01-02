import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { OAuthAccountIdentity } from "../../session/auth-storage";
import { type AiuTotals, formatAiuCredits } from "../../session/aiu-billing";
import {
	collapseSharedUsageReports,
	formatAllowance,
	formatLimitTitle,
	formatModelShares,
	shownWindowLabel,
	summarizeUsageCredits,
	summarizeUsageResetCredits,
	usageUnavailable,
} from "../../session/usage-display";
import type { SlashCommandRuntime } from "../types";
import { formatCodexUsageReportLabel, reportMatchesActiveAccount } from "./active-oauth-account";
import { formatCoarseDuration, renderAsciiBar } from "../../modes/view-model/chrome/format";
import { oneLine } from "./reset-usage";
import { formatRemainingOnlyTotal } from "./usage-amounts";
import type { Settings } from "../../config/settings";
import { usageRefreshIntervalMs } from "../../config/model-settings";
import type { AuthStorage } from "../../session/auth-storage";

/**
 * Usage reports for a user who asked for them (`/usage`, ACP `_omp/usage`). Cached reports are dropped first
 * when polling is off, or with `fresh` (the dashboard's Refresh), so the read reaches the endpoint.
 */
export async function requestUsageReports(
	session: {
		settings: Settings;
		modelRegistry: { authStorage: AuthStorage };
		fetchUsageReports(): Promise<UsageReport[] | null>;
	},
	options?: { fresh?: boolean },
): Promise<UsageReport[] | null> {
	if (options?.fresh || usageRefreshIntervalMs(session.settings) === null)
		await session.modelRegistry.authStorage.usage.invalidate();
	return session.fetchUsageReports();
}

function formatWindowSuffix(label: string, windowLabel: string | undefined): string {
	const shown = shownWindowLabel(label, windowLabel);
	return shown ? ` — ${shown}` : "";
}

function formatUsageAmount(limit: UsageLimit): string {
	const balance = formatRemainingOnlyTotal([limit]);
	if (balance !== undefined) return balance;
	const amount = limit.amount;
	const used = amount.used ?? (amount.usedFraction !== undefined ? amount.usedFraction * 100 : undefined);
	const remainingFraction =
		amount.remainingFraction ??
		(amount.usedFraction !== undefined ? Math.max(0, 1 - amount.usedFraction) : undefined);
	const unit = amount.unit === "percent" ? "%" : ` ${amount.unit}`;
	const usedText = used === undefined ? "unknown used" : `${used.toFixed(2)}${unit} used`;
	const remainingText = remainingFraction === undefined ? "" : ` (${(remainingFraction * 100).toFixed(1)}% left)`;
	return `${usedText}${remainingText}`;
}

/** A non-empty string metadata field of `report`. */
function metadataString(report: UsageReport, key: string): string | undefined {
	const value = report.metadata?.[key];
	return typeof value === "string" && value ? value : undefined;
}

/** `identity` labelled with the report's organization when that adds information (Codex has its own labels). */
function accountLabel(report: UsageReport, peers: readonly UsageReport[], identity: string, includeOrg = true): string {
	if (report.provider === "openai-codex") return formatCodexUsageReportLabel(report, peers, identity);
	const org = metadataString(report, "orgName") ?? metadataString(report, "orgId");
	return includeOrg && org && org !== identity ? `${identity} (${org})` : identity;
}

function formatUsageReportAccount(
	report: UsageReport,
	peers: readonly UsageReport[],
	limit: UsageLimit,
	reportIndex: number,
): string {
	// Empty metadata must not hide a valid scoped identity.
	const accountId = metadataString(report, "accountId") ?? limit.scope.accountId;
	const identity = metadataString(report, "email") ?? (accountId || undefined);
	if (identity) return accountLabel(report, peers, identity);
	const projectId = metadataString(report, "projectId") ?? limit.scope.projectId;
	return accountLabel(report, peers, projectId || `account ${reportIndex + 1}`, false);
}

function oneLineNote(note: string): string {
	return sanitizeText(note.replace(/[\r\n]+/g, " ").replace(/\t/g, "  "));
}

/** An account's label for its account-wide lines (credits, saved resets). */
function reportLabel(report: UsageReport, peers: readonly UsageReport[]): string {
	const identity = metadataString(report, "email") ?? metadataString(report, "accountId") ?? "account";
	const label = accountLabel(report, peers, identity);
	return report.provider === "openai-codex" ? label : oneLine(label);
}

/** The purchased credits an account holds or needs, when worth showing. */
function formatCreditLine(report: UsageReport, peers: readonly UsageReport[]): string[] {
	const credits = summarizeUsageCredits(report);
	return credits ? [`- ${reportLabel(report, peers)}: ${credits.text}`] : [];
}

/** The saved rate-limit resets an account has banked, when it has any. */
function formatResetLines(report: UsageReport, peers: readonly UsageReport[], nowMs: number): string[] {
	const resets = summarizeUsageResetCredits(report.resetCredits, nowMs);
	if (!resets || resets.bankedCount === 0) return [];
	const availability =
		resets.redeemableCount === resets.bankedCount ? "available" : `${resets.redeemableCount} usable now`;
	const lines = [
		`- ${reportLabel(report, peers)}: ${resets.bankedCount} saved rate-limit reset${resets.bankedCount === 1 ? "" : "s"} — ${availability} — /usage reset to spend`,
	];
	if (resets.soonestExpiry) {
		const remaining = Date.parse(resets.soonestExpiry) - nowMs;
		const day = resets.soonestExpiry.slice(0, 10);
		lines.push(
			remaining > 0 ? `  soonest expires in ${formatCoarseDuration(remaining)} (${day})` : `  expired (${day})`,
		);
	}
	if (resets.redeemableCount === 0 && resets.unavailableReason) {
		lines.push(`  unavailable: ${oneLine(resets.unavailableReason)}`);
	}
	return lines;
}

function renderUsageReports(
	reports: UsageReport[],
	nowMs: number,
	providerDisplayName: (id: string) => string,
	resolveActiveAccount?: (provider: string) => OAuthAccountIdentity | undefined,
	usageModelSelectors: readonly string[] = [],
): string {
	const displayReports = collapseSharedUsageReports(reports);
	const latestFetchedAt = Math.max(...displayReports.map(report => report.fetchedAt ?? 0));
	const lines = [`Usage${latestFetchedAt ? ` (${formatCoarseDuration(nowMs - latestFetchedAt)} ago)` : ""}`];
	const grouped = Map.groupBy(displayReports, report => report.provider);
	for (const provider of [...grouped.keys()].sort((left, right) => left.localeCompare(right))) {
		const providerReports = grouped.get(provider)!;
		lines.push("", providerDisplayName(provider));
		const reportingModels = usageModelSelectors.filter(selector => selector.startsWith(`${provider}/`));
		if (reportingModels.length > 0) {
			lines.push("  Models with usage data", ...reportingModels.map(selector => `    ${sanitizeText(selector)}`));
		}
		const activeAccount = resolveActiveAccount?.(provider);
		// Provider-wide disclaimers render once per provider, not per limit.
		for (const note of new Set(providerReports.flatMap(report => report.notes ?? []))) {
			lines.push(`  ${oneLineNote(note)}`);
		}
		for (const [reportIndex, report] of providerReports.entries()) {
			const inUse = reportMatchesActiveAccount(report, activeAccount);
			lines.push(...formatCreditLine(report, providerReports));
			lines.push(...formatResetLines(report, providerReports, nowMs));
			if (report.limits.length === 0) {
				const email = typeof report.metadata?.email === "string" ? report.metadata.email : "account";
				const label =
					report.provider === "openai-codex" ? formatCodexUsageReportLabel(report, providerReports, email) : email;
				lines.push(`- ${label}: no limits reported`);
				continue;
			}
			for (const limit of report.limits) {
				const window = limit.window?.label ?? limit.scope.windowId;
				const allowance = formatAllowance(limit);
				const title = formatLimitTitle(limit);
				lines.push(
					`- ${title}${formatWindowSuffix(title, window)}`,
					`  ${formatUsageReportAccount(report, providerReports, limit, reportIndex)}: ${allowance ?? formatUsageAmount(limit)}${inUse ? "  ← in use by this session" : ""}`,
					`  ${renderAsciiBar(limit.amount.usedFraction, { showPercent: !allowance })}`,
				);
				if (limit.window?.resetsAt && limit.window.resetsAt > nowMs) {
					lines.push(
						`  ${limit.window.resetLabel ?? "resets"} in ${formatCoarseDuration(limit.window.resetsAt - nowMs)}`,
					);
				}
				for (const line of formatModelShares(limit)) lines.push(`  ${line}`);
				if (limit.notes && limit.notes.length > 0) lines.push(`  ${limit.notes.map(oneLineNote).join(" • ")}`);
			}
		}
	}
	return ["```", ...lines, "```"].join("\n");
}

/**
 * Build the `/usage` ACP-mode text. Prefers provider-reported limits when the
 * session exposes `fetchUsageReports`; otherwise falls back to the local
 * session-manager tallies.
 */
export async function buildUsageReportText(runtime: SlashCommandRuntime): Promise<string> {
	const sessionAiuLines = formatSessionAiuLines(runtime.session.getSessionStats().aiu);
	// This session's registry supplies the labels; nothing global is read across the awaits below.
	const displayName = runtime.session.modelRegistry.providerDisplayName;
	const provider = runtime.session as SlashCommandRuntime["session"] & {
		fetchUsageReports?: () => Promise<UsageReport[] | null>;
		getUsageReportingModelSelectors?: (reports: readonly UsageReport[]) => string[];
	};
	if (provider.fetchUsageReports) {
		const reports = await requestUsageReports({
			settings: runtime.session.settings,
			modelRegistry: runtime.session.modelRegistry,
			fetchUsageReports: provider.fetchUsageReports.bind(provider),
		});
		const currentProvider = runtime.session.model?.provider;
		const unavailable =
			currentProvider === "google-ai-ultra" && !reports?.some(report => report.provider === currentProvider)
				? `${displayName(currentProvider)}: ${usageUnavailable(currentProvider)}`
				: undefined;
		if (reports && reports.length > 0) {
			const activeAccount = currentProvider
				? runtime.session.modelRegistry.authStorage.oauth.identity(currentProvider, runtime.session.sessionId)
				: undefined;
			const usageModelSelectors = provider.getUsageReportingModelSelectors?.(reports) ?? [];
			const report = renderUsageReports(
				reports,
				Date.now(),
				displayName,
				providerId => (providerId === currentProvider ? activeAccount : undefined),
				usageModelSelectors,
			);
			const text = unavailable ? `${report}\n\n${unavailable}` : report;
			return sessionAiuLines.length > 0 ? `${text}\n\nSession spend\n${sessionAiuLines.join("\n")}` : text;
		}
		if (unavailable) return unavailable;
	}

	const stats = runtime.session.sessionManager.getUsageStatistics();
	const orchestrationTokens = stats.orchestrationInput + stats.orchestrationOutput + stats.orchestrationCacheRead;
	return [
		"Usage",
		`Input tokens: ${stats.input}`,
		`Output tokens: ${stats.output}`,
		`Cache read tokens: ${stats.cacheRead}`,
		`Cache write tokens: ${stats.cacheWrite}`,
		`Total tokens: ${stats.totalTokens}`,
		...(orchestrationTokens > 0 ? [`Orchestration tokens: ${orchestrationTokens}`] : []),
		`Premium requests: ${stats.premiumRequests}`,
		...sessionAiuLines,
		`Cost: $${stats.cost.toFixed(6)}`,
	].join("\n");
}

/** The session's AI credits (own calls plus subagent tree), when any call reported or missed a charge. */
function formatSessionAiuLines(aiu: AiuTotals | undefined): string[] {
	if (!aiu) return [];
	return [
		`AI credits (reported): ${formatAiuCredits(aiu, 4)}`,
		...(aiu.unknownCalls > 0 ? [`Calls without billing frame: ${aiu.unknownCalls.toLocaleString()}`] : []),
	];
}
