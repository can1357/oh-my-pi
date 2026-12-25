/**
 * Look-ahead for usage-aware fallback: once a model's plan quota runs out,
 * would a saved reset bring it back? Answered by running the redemption
 * planners over the usage reports the health check already caches, with a low
 * limit counted as used up. Nothing here lists, spends or asks.
 */
import {
	type AuthStorage,
	isSpendableResetCredit,
	isWithinUsageReserve,
	type Model,
	type ModelUsageAccountHealth,
	type ModelUsageHealth,
	type OAuthAccountSummary,
	type ResetCreditAccountStatus,
	resolveUsedFraction,
	type UsageReport,
} from "@oh-my-pi/pi-ai";
import { matchesUsageAccount, reserveUsageLimits } from "@oh-my-pi/pi-ai/auth/usage-report";
import { claudeRankingStrategy } from "@oh-my-pi/pi-ai/usage/claude";
import { codexRankingStrategy } from "@oh-my-pi/pi-ai/usage/openai-codex";
import { logger, untilAborted } from "@oh-my-pi/pi-utils";
import type { ScopeLike } from "../config/registry";
import { claudeResetStatusesFromReports, planClaudeResetRedemptions } from "./claude-auto-reset";
import {
	type CodexAutoRedeemCoordinator,
	planCodexResetRedemptions,
	resetPlanSettings,
	resetWindowMode,
	resetWindowsEnabled,
} from "./codex-auto-reset";
import {
	cfgClaudeResets,
	cfgCodexResets,
	cfgRetryUsageReservePct,
	type ResetAutoRedeemMode,
	resetWindowModes,
} from "./settings";

/** How long a request waits for a usage refresh before the last reports seen answer instead. */
const REPORT_WAIT_MS = 2_000;

export interface SavedResetOutlookOptions {
	authStorage: Pick<AuthStorage, "oauth" | "sessions" | "usage">;
	settings: ScopeLike;
	model: Model;
	health: ModelUsageHealth;
	coordinator: CodexAutoRedeemCoordinator;
	/** Session whose account pool applies. */
	sessionId: string;
	signal?: AbortSignal;
}

/** A provider's usage reports, read through the cache entries the model's health check uses. */
export function modelUsageReports(
	authStorage: Pick<AuthStorage, "usage">,
	model: Model,
): Promise<UsageReport[] | null> {
	return authStorage.usage.reports({ provider: model.provider, baseUrlResolver: () => model.baseUrl });
}

/** Last reports read per auth store and provider, for a check that cannot wait for a slow refresh. */
const lastReports = new WeakMap<object, Map<string, UsageReport[]>>();

async function promptUsageReports(options: SavedResetOutlookOptions): Promise<readonly UsageReport[]> {
	const { authStorage, model, signal } = options;
	const seen = lastReports.get(authStorage) ?? new Map<string, UsageReport[]>();
	lastReports.set(authStorage, seen);
	const read = modelUsageReports(authStorage, model).then(reports => {
		if (reports) seen.set(model.provider, reports);
		return reports;
	});
	const deadline = AbortSignal.timeout(REPORT_WAIT_MS);
	try {
		const reports = await untilAborted(signal ? AbortSignal.any([signal, deadline]) : deadline, read);
		if (reports) return reports;
	} catch (error) {
		if (signal?.aborted) return [];
		logger.debug("Saved-reset outlook uses the last usage reports", {
			provider: model.provider,
			error: String(error),
		});
	}
	return seen.get(model.provider) ?? [];
}

/** The stored account a report describes, or undefined when it cannot be pinned to one. */
function reportCredentialId(report: UsageReport, accounts: readonly OAuthAccountSummary[]): number | undefined {
	const matches = accounts.filter(account => matchesUsageAccount(report, { ...account, provider: report.provider }));
	if (matches.length === 1) return matches[0]!.credentialId;
	const tagged = report.metadata?.credentialId;
	return accounts.find(account => account.credentialId === tagged)?.credentialId;
}

/**
 * One copy of `report` per low limit that applies to the model, with that limit
 * used up. Which one runs out first is unknown, and each may need another
 * consent or clear too soon to be worth a reset.
 */
function reportsAtLimit(
	report: UsageReport,
	model: Model,
	account: ModelUsageAccountHealth,
	reserveFraction: number,
): UsageReport[] {
	const strategy = model.provider === "anthropic" ? claudeRankingStrategy : codexRankingStrategy;
	const low = Math.max(account.remainingFraction ?? 0, reserveFraction);
	return reserveUsageLimits(strategy, report, { modelId: model.id })
		.filter(limit => {
			const used = resolveUsedFraction(limit);
			return used !== undefined && isWithinUsageReserve(1 - used, low);
		})
		.map(limit => ({
			...report,
			metadata: { ...report.metadata, limitReached: true },
			limits: report.limits.map(other =>
				other.id === limit.id
					? { ...other, status: "exhausted" as const, amount: { ...other.amount, usedFraction: 1 } }
					: other,
			),
		}));
}

/**
 * The offers a Claude account could get once its limit is used up. Until then the
 * provider calls a grant that needs a used-up limit unusable, and may not say
 * which grant it would pick, so each banked one counts as a possible offer.
 */
function claudeOffersAtLimit(status: ResetCreditAccountStatus, nowMs: number): ResetCreditAccountStatus[] {
	const waiting = status.credits.filter(
		credit =>
			(status.nextCreditId === undefined || credit.id === status.nextCreditId) &&
			credit.requiresLimit === true &&
			credit.status === "unavailable" &&
			isSpendableResetCredit(credit, nowMs),
	);
	if (waiting.length === 0) return [status];
	return waiting.map(offer => ({
		...status,
		nextCreditId: offer.id,
		redeemableCount: offer.remainingCount,
		credits: status.credits.map(credit =>
			credit === offer ? { ...credit, usable: true, status: "available" } : credit,
		),
	}));
}

/** A Codex report as the planner reads it, naming its credential and counting only resets still spendable. */
function codexPlanReport(report: UsageReport, credentialId: number, nowMs: number): UsageReport {
	const resets = report.resetCredits;
	const spendable = resets?.credits?.filter(
		credit => (credit.status ?? "available") === "available" && isSpendableResetCredit(credit, nowMs),
	).length;
	return {
		...report,
		metadata: { ...report.metadata, resetCreditCredentialId: credentialId },
		resetCredits: resets && {
			...resets,
			availableCount: spendable === undefined ? resets.availableCount : Math.min(resets.availableCount, spendable),
		},
	};
}

/**
 * How a saved reset would restore `model` once its quota is used up: `yes`
 * without asking, `unset` after asking, `no` not at all. One restorable account
 * is enough, but its reset must cover whichever low limit runs out first. Accounts
 * already used up are judged as they stand. Missing or stale evidence answers `no`,
 * and so does a reserve no window's reset may be spent for without asking.
 */
export async function savedResetOutlook(options: SavedResetOutlookOptions): Promise<ResetAutoRedeemMode> {
	const { authStorage, settings, model, health, coordinator, sessionId } = options;
	const provider = model.provider;
	if (provider !== "anthropic" && provider !== "openai-codex") return "no";
	const modes = resetWindowModes(provider, settings);
	if (!resetWindowsEnabled(modes)) return "no";
	if (health.state === "reserve" && !Object.values(modes).includes("yes")) return "no";
	// An account past its quota yet still serving runs on paid credits. Nothing spends its reset
	// while they last, so the reserve has to protect them, whichever account gets the request.
	const onPaidCredits = health.accounts.some(
		account =>
			account.state === "reserve" &&
			account.remainingFraction !== undefined &&
			account.remainingFraction <= 0 &&
			authStorage.sessions.permits(provider, sessionId, account.credentialId),
	);
	if (onPaidCredits) return "no";

	const reports = await promptUsageReports(options);
	const nowMs = Date.now();
	const reserveFraction = cfgRetryUsageReservePct.get(settings) / 100;
	const accounts = authStorage.oauth.accounts(provider, sessionId);
	const shared = {
		nowMs,
		trigger: "blocked" as const,
		provider,
		modelId: model.id,
		permitsCredential: (credentialId: number) => authStorage.sessions.permits(provider, sessionId, credentialId),
		attemptedKeys: coordinator.attemptedKeys,
		deferredUntilByKey: coordinator.deferredUntilByKey,
		lastAttemptAtByAccount: coordinator.lastAttemptAtByAccount,
	};

	/** The consent under which the planners would restore the reported account, atop its possible offers. */
	const judge = (report: UsageReport, account: OAuthAccountSummary, projected: boolean): ResetAutoRedeemMode => {
		const plans =
			provider === "anthropic"
				? claudeResetStatusesFromReports([account], [report])
						.flatMap(status => (projected ? claudeOffersAtLimit(status, nowMs) : [status]))
						.map(status =>
							planClaudeResetRedemptions({
								...shared,
								settings: resetPlanSettings(modes, cfgClaudeResets.get(settings)),
								reports: null,
								statuses: [status],
							}),
						)
				: [
						planCodexResetRedemptions({
							...shared,
							settings: resetPlanSettings(modes, cfgCodexResets.get(settings)),
							identity: undefined,
							reports: [codexPlanReport(report, account.credentialId, nowMs)],
						}),
					];
		// The provider may offer a wider reset that the planner holds back for the user to decide.
		if (plans.some(plan => "held" in plan && plan.held.length > 0)) return "no";
		return strongest(
			plans.map(plan => {
				const restore = plan.actions.find(action => action.reason === "blocked-account");
				return restore ? resetWindowMode(modes, restore.window) : "no";
			}),
		);
	};

	return strongest(
		reports.map(report => {
			if (report.provider !== provider) return "no";
			const credentialId = reportCredentialId(report, accounts);
			const account = accounts.find(candidate => candidate.credentialId === credentialId);
			const accountHealth = health.accounts.find(candidate => candidate.credentialId === credentialId);
			if (!account || !accountHealth) return "no";
			if (accountHealth.state === "depleted") return judge(report, account, false);
			if (accountHealth.state !== "reserve") return "no";
			return weakest(
				reportsAtLimit(report, model, accountHealth, reserveFraction).map(atLimit => judge(atLimit, account, true)),
			);
		}),
	);
}

const strongest = (modes: readonly ResetAutoRedeemMode[]): ResetAutoRedeemMode =>
	modes.includes("yes") ? "yes" : modes.includes("unset") ? "unset" : "no";

const weakest = (modes: readonly ResetAutoRedeemMode[]): ResetAutoRedeemMode =>
	modes.length === 0 || modes.includes("no") ? "no" : modes.includes("unset") ? "unset" : "yes";
