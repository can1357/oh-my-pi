import type { Model } from "@oh-my-pi/pi-ai";
import { isPromptCachePersistent } from "@oh-my-pi/pi-catalog/compat/prompt-cache-persistent";
import { promptCacheRefresh } from "@oh-my-pi/pi-catalog/compat/prompt-cache-refresh";
import { endpointTypes, providerEntry } from "@oh-my-pi/pi-catalog/compat/providers";
import { hasLocalLoopbackBaseUrl, resolveAzureOpenAIBaseUrl } from "@oh-my-pi/pi-catalog/hosts";
import { matchModelSelectorKey } from "../../config/model-selector";
import type { PromptCacheStatus } from "../../modes/view-model/status-line/host";
import { getCacheWarmingDelayMs, type PromptCacheEntry, promptCacheTtlMs } from "../cache-warmer";
import type { CompactionSettings } from "../context-settings";
import { resolveIdleCompactionPlan } from "./registry";
import type { CompactionMethod } from "./types";

/** Shortest configured idle interval, independent of cache expiry. */
export const IDLE_COMPACTION_MIN_SECONDS = 60;
/** Longest configured idle interval. */
export const IDLE_COMPACTION_MAX_SECONDS = 3600;
/** Start warm-prefix compaction this far ahead of the refresh or, without one, expiry. */
export const IDLE_COMPACTION_CACHE_LEAD_MS = 5_000;

/** Session facts needed to schedule a timer or check a returning user turn. */
export type IdleCompactionGateInput = {
	model: Model | undefined;
	settings: CompactionSettings;
	contextTokens: number;
	nowMs?: number;
	spotlightAvailable?: () => boolean;
} & (
	| { mode: "idle-timer"; promptCacheEntry?: PromptCacheEntry }
	| {
			mode: "cold-resume";
			isUserTurn: boolean;
			/** One-shot identity change since the last user submission; independent of observed cache entries. */
			modelSwitched?: boolean;
			/**
			 * The model's own compaction trigger, set when its threshold pass would compact this context.
			 * A switched submission runs from it even below the idle threshold: the threshold pass compacts
			 * anyway, and the prefix-free methods suit a cold target better than its warm-prefix ones.
			 */
			compactionTriggerTokens?: number;
			promptCacheStatus?: PromptCacheStatus;
			lastAssistantTimestamp?: number;
			/**
			 * Whether `shake`/`spotlight` would free enough of the context to be worth the lost history. Planning a
			 * trim reads the whole branch, so this is asked last, once every cheaper condition holds.
			 */
			trimPaysOff?: (contextTokens: number) => boolean;
	  }
);

/** First unmet condition preventing this idle compaction path from running. */
export type IdleCompactionGateSkipReason =
	| "disabled"
	| "invalid-threshold"
	| "persistent-cache"
	| "local-endpoint"
	| "below-threshold"
	| "no-eligible-methods"
	| "not-user-turn"
	| "cache-warm"
	| "below-timeout"
	| "low-savings";

type ColdReason = "expired" | "refresh-missed" | "idle-timeout" | "model-switch";

/** The ordered methods to try at this trigger point, or why it was skipped. */
export type IdleCompactionGateDecision =
	| { shouldRun: false; reason: IdleCompactionGateSkipReason }
	| ({ shouldRun: true; methods: CompactionMethod[]; contextTokens: number; thresholdTokens: number } & (
			| { mode: "idle-timer"; delayMs: number }
			| { mode: "cold-resume"; coldReason: ColdReason }
	  ));

function idleTimeoutMs(seconds: number, model: Model | undefined): number {
	if (seconds === 0) return promptCacheTtlMs(model, "short");
	return Math.max(IDLE_COMPACTION_MIN_SECONDS, Math.min(IDLE_COMPACTION_MAX_SECONDS, seconds)) * 1000;
}

/** Automatic follows either live tier's last touch. A manual delay overrides short-tier timing only. */
export function computeIdleCompactionDelayMs(
	promptCacheEntry: PromptCacheEntry | undefined,
	timeoutSeconds: number,
	nowMs = Date.now(),
	model?: Model,
): number {
	if (
		promptCacheEntry &&
		(timeoutSeconds === 0 || promptCacheEntry.tier === "long") &&
		promptCacheEntry.touchedAt + promptCacheEntry.ttlMs > nowMs
	) {
		const { touchedAt, ttlMs } = promptCacheEntry;
		const refreshMs = model && promptCacheRefresh(model) ? getCacheWarmingDelayMs(ttlMs) : undefined;
		return Math.max(0, touchedAt + (refreshMs ?? ttlMs) - IDLE_COMPACTION_CACHE_LEAD_MS - nowMs);
	}
	return idleTimeoutMs(timeoutSeconds, model);
}

/** A local address may be a proxy. Only infer the backend from its URL for an unknown provider. */
function isLocalInference(model: Model): boolean {
	const kind = endpointTypes()[model.providerType ?? model.provider];
	if (kind !== undefined) return kind === "engine";
	if (providerEntry(model.provider)) return false;
	const baseUrl = model.api === "azure-openai-responses" ? resolveAzureOpenAIBaseUrl(model.baseUrl) : model.baseUrl;
	return hasLocalLoopbackBaseUrl(baseUrl);
}

/** Determine whether idle compaction should be armed now or run on this returning user turn. */
export function evaluateIdleCompactionGate(input: IdleCompactionGateInput): IdleCompactionGateDecision {
	const { model, settings, contextTokens, spotlightAvailable } = input;
	const thresholdTokens = settings.idleThresholdTokens;
	if (!settings.idleEnabled) return { shouldRun: false, reason: "disabled" };
	if (thresholdTokens <= 0) return { shouldRun: false, reason: "invalid-threshold" };
	const switched = input.mode === "cold-resume" && input.isUserTurn && input.modelSwitched === true;
	const trigger = switched && input.mode === "cold-resume" ? input.compactionTriggerTokens : undefined;
	if (model) {
		const overrides = settings.idleModelOverrides;
		const key = matchModelSelectorKey(overrides, model);
		const override = key === undefined ? undefined : overrides[key];
		if (override === false) return { shouldRun: false, reason: "disabled" };
		// An entry for the old model does not warm the destination. Only a confirmed hit there vetoes a switch.
		if (!switched && override !== true) {
			if (isPromptCachePersistent(model)) return { shouldRun: false, reason: "persistent-cache" };
			if (isLocalInference(model)) return { shouldRun: false, reason: "local-endpoint" };
		}
	}
	const runAtTokens = trigger === undefined ? thresholdTokens : Math.min(thresholdTokens, trigger);
	if (contextTokens < runAtTokens) return { shouldRun: false, reason: "below-threshold" };

	const plan = resolveIdleCompactionPlan(model, settings, { spotlightAvailable: spotlightAvailable?.() });
	if (input.mode === "idle-timer") {
		if (!plan.armsIdleTimer || plan.warmPrefixMethods.length === 0)
			return { shouldRun: false, reason: "no-eligible-methods" };
		return {
			shouldRun: true,
			mode: input.mode,
			methods: plan.warmPrefixMethods,
			delayMs: computeIdleCompactionDelayMs(input.promptCacheEntry, settings.idleTimeoutSeconds, input.nowMs, model),
			contextTokens,
			thresholdTokens: runAtTokens,
		};
	}

	if (!input.isUserTurn) return { shouldRun: false, reason: "not-user-turn" };
	if (plan.coldResumeMethods.length === 0) return { shouldRun: false, reason: "no-eligible-methods" };
	const cache = input.promptCacheStatus;
	// Transcript inference knows the reply's provider/model, not its routed upstream. Only a
	// confirmed destination entry can veto a one-shot switch; ordinary resumes trust either.
	// That entry ends where the target last ran: turns other models added since are uncached, and
	// enough of them to compact on their own make the switch cold.
	if (cache?.state === "warm" && (!switched || (!cache.inferred && contextTokens - cache.cachedTokens < runAtTokens)))
		return { shouldRun: false, reason: "cache-warm" };
	const kind = cache?.reason?.kind;
	let coldReason: ColdReason;
	if (switched) {
		coldReason = "model-switch";
	} else if (kind === "expired" || kind === "refresh-missed") {
		coldReason = kind;
	} else if (
		input.lastAssistantTimestamp !== undefined &&
		(input.nowMs ?? Date.now()) - input.lastAssistantTimestamp >= idleTimeoutMs(settings.idleTimeoutSeconds, model)
	) {
		coldReason = "idle-timeout";
	} else {
		return { shouldRun: false, reason: "below-timeout" };
	}
	let methods = plan.coldResumeMethods;
	const untrimmed = methods.filter(method => method !== "shake" && method !== "spotlight");
	if (untrimmed.length < methods.length && input.trimPaysOff?.(contextTokens) === false) methods = untrimmed;
	if (methods.length === 0) return { shouldRun: false, reason: "low-savings" };
	return {
		shouldRun: true,
		mode: input.mode,
		methods,
		coldReason,
		contextTokens,
		thresholdTokens: runAtTokens,
	};
}
