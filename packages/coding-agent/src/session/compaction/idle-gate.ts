import type { Model } from "@oh-my-pi/pi-ai";
import { isPromptCachePersistent } from "@oh-my-pi/pi-catalog/compat/prompt-cache-persistent";
import type { PromptCacheStatus } from "../../modes/view-model/status-line/host";
import { getCacheWarmingDelayMs, type PromptCacheEntry } from "../cache-warmer";
import type { CompactionSettings } from "../context-settings";
import { resolveIdleCompactionPlan } from "./registry";
import type { CompactionMethod } from "./types";

/** Round up so a fractional token below the configured percentage never passes. */
export function minimumIdleSavings(settings: CompactionSettings, tokensBefore: number): number {
	return Math.max(settings.idleMinSavingsTokens, Math.ceil((tokensBefore * settings.idleMinSavingsPercent) / 100));
}

export function hasIdleSavingsFloor(settings: CompactionSettings): boolean {
	return settings.idleMinSavingsTokens > 0 || settings.idleMinSavingsPercent > 0;
}

/** Shortest configured idle interval, independent of cache expiry. */
export const IDLE_COMPACTION_MIN_SECONDS = 60;
/** Longest configured idle interval. */
export const IDLE_COMPACTION_MAX_SECONDS = 3600;
/** Start warm-prefix compaction this far ahead of the scheduled cache refresh. */
export const IDLE_COMPACTION_CACHE_LEAD_MS = 5_000;

/** Session facts needed to schedule a timer or check a request boundary. */
export type IdleCompactionGateInput = {
	model: Model | undefined;
	settings: CompactionSettings;
	contextTokens: number;
	nowMs?: number;
	spotlightAvailable?: boolean;
} & (
	| { mode: "idle-timer"; promptCacheEntry?: PromptCacheEntry }
	| {
			mode: "cold-resume";
			isUserTurn: boolean;
			/** A non-user request boundary, e.g. continuing after a tool result. */
			beforeRequest?: boolean;
			/** The selected account differs from the account that sent the previous request. */
			accountChanged?: boolean;
			/** One-shot identity change since the last user submission; independent of observed cache entries. */
			modelSwitched?: boolean;
			/**
			 * The model's own compaction trigger, set when its threshold pass would compact this context.
			 * A switched submission runs from it even below the idle threshold: the threshold pass compacts
			 * anyway, and the prefix-free methods suit a cold target better than its warm-prefix ones.
			 */
			compactionTriggerTokens?: number;
			/** Only the destination model's cache entry and transcript activity count. */
			promptCacheStatus?: PromptCacheStatus;
			lastAssistantTimestamp?: number;
	  }
);

/** First unmet condition preventing this idle compaction path from running. */
export type IdleCompactionGateSkipReason =
	| "disabled"
	| "invalid-threshold"
	| "persistent-cache"
	| "below-threshold"
	| "no-eligible-methods"
	| "not-user-turn"
	| "cache-warm"
	| "below-timeout";

type ColdReason = "expired" | "refresh-missed" | "idle-timeout" | "model-switch" | "account-switch";

/** The ordered methods to try at this trigger point, or why it was skipped. */
export type IdleCompactionGateDecision =
	| { shouldRun: false; reason: IdleCompactionGateSkipReason }
	| ({ shouldRun: true; methods: CompactionMethod[]; contextTokens: number; thresholdTokens: number } & (
			| { mode: "idle-timer"; delayMs: number }
			| { mode: "cold-resume"; coldReason: ColdReason }
	  ));

function idleTimeoutMs(seconds: number): number {
	return Math.max(IDLE_COMPACTION_MIN_SECONDS, Math.min(IDLE_COMPACTION_MAX_SECONDS, seconds)) * 1000;
}

/** Aim ahead of a live long-tier entry's next refresh; short or expired entries use the configured idle delay. */
export function computeIdleCompactionDelayMs(
	promptCacheEntry: PromptCacheEntry | undefined,
	timeoutSeconds: number,
	nowMs = Date.now(),
): number {
	if (promptCacheEntry?.tier === "long" && promptCacheEntry.touchedAt + promptCacheEntry.ttlMs > nowMs) {
		const refreshDelayMs = getCacheWarmingDelayMs(promptCacheEntry.ttlMs);
		if (refreshDelayMs !== undefined) {
			return Math.max(0, promptCacheEntry.touchedAt + refreshDelayMs - IDLE_COMPACTION_CACHE_LEAD_MS - nowMs);
		}
	}
	return idleTimeoutMs(timeoutSeconds);
}

/** Provider-specific cold-resume lifetime, independent of cache warming and idle timers. */
export function getIdleCacheTtlSeconds(model: Model | undefined, settings: CompactionSettings): number | undefined {
	const overrides = settings.idleCacheTtlSeconds;
	return model && Object.hasOwn(overrides, model.provider) ? overrides[model.provider] : undefined;
}

/** Determine whether idle compaction should be armed now or run before this request. */
export function evaluateIdleCompactionGate(input: IdleCompactionGateInput): IdleCompactionGateDecision {
	const { model, settings, contextTokens, spotlightAvailable } = input;
	const thresholdTokens = settings.idleThresholdTokens;
	if (!settings.idleEnabled) return { shouldRun: false, reason: "disabled" };
	if (thresholdTokens <= 0) return { shouldRun: false, reason: "invalid-threshold" };
	const resume = input.mode === "cold-resume" ? input : undefined;
	const beforeRequest = resume?.beforeRequest === true;
	if (resume && (beforeRequest ? !settings.idleBeforeRequest : !resume.isUserTurn))
		return { shouldRun: false, reason: "not-user-turn" };
	const accountSwitched = settings.idleOnAccountChange && resume?.accountChanged === true;
	const modelSwitched = !beforeRequest && resume?.modelSwitched === true;
	// Overrides only affect cold resumption: never schedule a timer for a persistent entry.
	const ttlSeconds = resume && !accountSwitched ? getIdleCacheTtlSeconds(model, settings) : undefined;
	if (!accountSwitched && !modelSwitched && ttlSeconds === undefined && model && isPromptCachePersistent(model))
		return { shouldRun: false, reason: "persistent-cache" };
	const trigger = modelSwitched ? resume.compactionTriggerTokens : undefined;
	const runAtTokens = trigger === undefined ? thresholdTokens : Math.min(thresholdTokens, trigger);
	if (contextTokens < runAtTokens) return { shouldRun: false, reason: "below-threshold" };

	if (input.mode === "idle-timer") {
		const plan = resolveIdleCompactionPlan(model, settings, { spotlightAvailable });
		if (!plan.armsIdleTimer || plan.warmPrefixMethods.length === 0)
			return { shouldRun: false, reason: "no-eligible-methods" };
		return {
			shouldRun: true,
			mode: input.mode,
			methods: plan.warmPrefixMethods,
			delayMs: computeIdleCompactionDelayMs(input.promptCacheEntry, settings.idleTimeoutSeconds, input.nowMs),
			contextTokens,
			thresholdTokens: runAtTokens,
		};
	}

	const status = input.promptCacheStatus;
	const kind = status?.reason?.kind;
	const touchedAt = status?.touchedAt ?? input.lastAssistantTimestamp;
	// The status line's expiry is an estimate, not a provider observation. An override
	// replaces that estimate in either direction without changing the warmer's schedule.
	const expired =
		ttlSeconds === undefined
			? kind === "expired"
			: touchedAt !== undefined && (input.nowMs ?? Date.now()) - touchedAt >= ttlSeconds * 1000;
	let coldReason: ColdReason;
	if (accountSwitched) {
		coldReason = "account-switch";
	} else if (
		status &&
		(status.state === "warm" || kind === "expired") &&
		!expired &&
		(!modelSwitched || !status.inferred)
	) {
		// A model switch trusts a confirmed destination entry, not a transcript inference.
		return { shouldRun: false, reason: "cache-warm" };
	} else if (modelSwitched) {
		coldReason = "model-switch";
	} else if (kind === "refresh-missed") {
		coldReason = kind;
	} else if (expired) {
		coldReason = "expired";
	} else if (
		!beforeRequest &&
		ttlSeconds === undefined &&
		input.lastAssistantTimestamp !== undefined &&
		(input.nowMs ?? Date.now()) - input.lastAssistantTimestamp >= idleTimeoutMs(settings.idleTimeoutSeconds)
	) {
		coldReason = "idle-timeout";
	} else {
		return { shouldRun: false, reason: "below-timeout" };
	}

	// Most request boundaries are warm; resolve method eligibility only when a pass is due.
	const order = accountSwitched ? settings.idleAccountMethodOrder : settings.idleMethodOrder;
	const plan = resolveIdleCompactionPlan(model, settings, { spotlightAvailable }, order);
	if (plan.coldResumeMethods.length === 0) return { shouldRun: false, reason: "no-eligible-methods" };
	return {
		shouldRun: true,
		mode: input.mode,
		methods: plan.coldResumeMethods,
		coldReason,
		contextTokens,
		thresholdTokens: runAtTokens,
	};
}
