/**
 * What the next request finds in the prompt cache, for the status line's
 * `cache` marker and its details. Display only: nothing here changes a request.
 */
import { isPromptCachePersistent } from "@oh-my-pi/pi-catalog/compat/prompt-cache-persistent";
import type { PromptCacheColdReason, PromptCacheReport, PromptCacheStatus } from "../modes/view-model/status-line/host";
import type { CacheWarmingStatus, ConfirmedPromptCacheEntry } from "./cache-warmer";

/**
 * A cache entry the session knows of: confirmed by a response this process saw, or inferred from the transcript.
 * A replaced transcript is read off its own branch instead, so no `history` change reaches here.
 */
export interface ObservedPromptCacheEntry extends Omit<ConfirmedPromptCacheEntry, "change"> {
	change?: Exclude<PromptCacheColdReason, { kind: "expired" | "refresh-missed" }>;
	inferred: boolean;
}

export interface PromptCacheStatusInputs {
	nowMs: number;
	/** The warmer's state for a confirmed entry; absent for an inferred one. */
	warming?: CacheWarmingStatus;
	/** Estimated prompt tokens of the next request. */
	nextTokens: number;
	/** The branch's newest reply's report, when that reply came from the entry's model and reported its prompt. */
	lastReply?: PromptCacheReport;
}

/**
 * Status of `entry` at `nowMs`. The entry lapses its lifetime after the last
 * touch, or later while a keepalive renewal holds it. A lapsed lifetime is the
 * reason whenever it holds: it is certain, and a change in the next request
 * only matters while the entry would otherwise still be live. A refresh in
 * flight that the provider sent before the entry lapsed holds expiry off: it
 * moves the touch once it hits. One sent after it cannot revive it.
 */
export function promptCacheStatus(entry: ObservedPromptCacheEntry, inputs: PromptCacheStatusInputs): PromptCacheStatus {
	const persistent = isPromptCachePersistent(entry.model);
	const warming = persistent ? undefined : inputs.warming;
	const expiresAt = persistent ? undefined : Math.max(entry.touchedAt + entry.ttlMs, entry.keptAliveUntil ?? 0);
	let reason: PromptCacheColdReason | undefined;
	if (expiresAt !== undefined) {
		const heldOff = warming?.state === "refreshing" && warming.sentAt !== undefined && warming.sentAt < expiresAt;
		if (inputs.nowMs >= expiresAt && !heldOff) reason = { kind: "expired", at: expiresAt };
	}
	reason ??= entry.change ?? (entry.refreshMissed ? { kind: "refresh-missed" } : undefined);
	return {
		state: reason ? "cold" : "warm",
		reason,
		inferred: entry.inferred,
		tier: entry.tier,
		touchedAt: entry.touchedAt,
		...(persistent ? {} : { ttlMs: entry.ttlMs, expiresAt }),
		cachedTokens: entry.promptTokens,
		nextTokens: inputs.nextTokens,
		...(inputs.lastReply ? { lastReply: inputs.lastReply } : {}),
		warming: warming && {
			state: warming.state,
			nextWarmAt: warming.state === "scheduled" ? warming.nextWarmAt : undefined,
			stopsAt: warming.stopsAt,
			reason: warming.reason,
		},
	};
}
