import { providerDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";
import type { AssistantMessage, ModelUsageHealth } from "@oh-my-pi/pi-ai";
import { formatDuration, sanitizeText } from "@oh-my-pi/pi-utils";
import { PREVIEW_LIMITS, previewLine, TRUNCATE_LENGTHS } from "../utils/render-utils";
import type { PreferredModel } from "./retry-fallback-chains";
import type { UsageWait } from "./agent-session-types";
import type { ModelFallbackCause } from "./session-entries";

/** A fallback cause before the switch adds the model it leaves. */
export type RetryFallbackCause = Omit<ModelFallbackCause, "from">;

/** Why a failed turn moves the session off its model: a turn the agent loop stopped itself, or a failed request. */
export function failedTurnFallbackCause(message: AssistantMessage): RetryFallbackCause {
	return { trigger: message.errorFromAgentLoop ? "agent-loop" : "request-error", reason: message.errorMessage };
}

/** The reason `retry_fallback_applied` shows for a cause. */
export function describeFallbackCause(cause: RetryFallbackCause): string | undefined {
	switch (cause.trigger) {
		case "request-error":
			return `Request failed: ${cause.reason ?? "provider returned an error without details"}`;
		case "agent-loop":
			return `Turn stopped: ${cause.reason ?? "the agent loop gave no details"}`;
		default:
			return cause.reason;
	}
}

/**
 * The warning shown for `retry_fallback_applied`, by the host terminal and by collab guests: the switch, then its
 * reason as a sanitized, bounded preview.
 */
export function describeFallbackApplied(event: { from: string; to: string; reason?: string }): string {
	const reason = event.reason
		? `\n${previewLine(sanitizeText(event.reason), TRUNCATE_LENGTHS.LINE * PREVIEW_LIMITS.COLLAPSED_LINES)}`
		: "";
	return `Fallback: ${event.from} -> ${event.to}${reason}`;
}

/** Earliest future reset (epoch ms) any account in `health` reports, or `undefined` when none does. */
export function earliestUsageReset(health: ModelUsageHealth, now: number): number | undefined {
	let earliest: number | undefined;
	for (const account of health.accounts) {
		const reset = account.resetsAt;
		if (
			reset !== undefined &&
			Number.isFinite(reset) &&
			reset > now &&
			(earliest === undefined || reset < earliest)
		) {
			earliest = reset;
		}
	}
	return earliest;
}

/** When the first account in `health` should be out of its reserve (epoch ms), or `undefined` when none reports it. */
export function earliestUsageRecovery(health: ModelUsageHealth, now: number): number | undefined {
	let earliest: number | undefined;
	for (const { recoversAt } of health.accounts) {
		if (recoversAt !== undefined && recoversAt > now && (earliest === undefined || recoversAt < earliest)) {
			earliest = recoversAt;
		}
	}
	return earliest;
}

/** A name from a config or a provider may hold anything. */
function shortName(name: string): string {
	return previewLine(sanitizeText(name), TRUNCATE_LENGTHS.SHORT);
}

/** The quota waited for: `Anthropic quota (5 Hour, 5% left)`. */
export function describeWaitedQuota({
	provider,
	window,
	remainingPercent,
	depleted,
}: Omit<UsageWait, "resetsAt" | "resumesAt">): string {
	const left = remainingPercent === undefined ? undefined : `${Math.round(remainingPercent)}% left`;
	const detail = depleted ? "used up" : [window && shortName(window), left].filter(Boolean).join(", ");
	return `${shortName(providerDisplayName(provider))} quota${detail && ` (${detail})`}`;
}

/** What a request held for its quota waits for: `waiting for Anthropic quota (5 Hour, 5% left)`. */
export function describeUsageWait(wait: Omit<UsageWait, "resetsAt" | "resumesAt">): string {
	return `waiting for ${describeWaitedQuota(wait)}`;
}

/** {@link describeUsageWait} for somebody who can end the wait: names the command while it would help. */
export function usageWaitPrompt(wait: UsageWait): string {
	return `${describeUsageWait(wait)}${wait.depleted ? "" : " or /usage continue"}`;
}

/** What the current model stands in for, as status surfaces show it: "Standing in for … while …". */
export function describePreferredModel(preferred: PreferredModel, now: number): string {
	const subject = `Standing in for ${preferred.selector} while its usage is low`;
	if (!preferred.returns) return `${subject}; pick it to switch back`;
	const reset =
		preferred.resetsAt !== undefined && preferred.resetsAt > now
			? ` (reset in ${formatDuration(preferred.resetsAt - now)})`
			: "";
	return `${subject}; switches back once it recovers${reset}`;
}

/**
 * Describe the health snapshot that actually caused a preflight switch. `returns` says the
 * session goes back to the source model once its usage reads healthy again.
 */
export function describeUsageFallback(health: ModelUsageHealth, reservePercent: number, returns = false): string {
	const condition =
		health.state === "reserve"
			? `available quota is at or below the ${reservePercent}% reserve`
			: health.accounts.length === 0
				? "no account is eligible for this model's plan requirements"
				: "all eligible accounts are quota-exhausted or temporarily blocked";
	const now = Date.now();
	const earliestReset = earliestUsageReset(health, now);
	const reset =
		earliestReset !== undefined ? ` Earliest reported reset in ${formatDuration(earliestReset - now)}.` : "";
	const back = returns ? " The session returns to it once its usage recovers." : "";
	return `Usage preflight: ${condition}.${reset} No request was sent to the source model for this attempt.${back}`;
}
