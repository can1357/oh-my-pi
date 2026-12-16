import { formatDuration, formatNumber } from "@oh-my-pi/pi-utils";
import { sanitizeStatusText } from "../chrome/shared";
import type { PromptCacheColdReason, PromptCacheReport, PromptCacheStatus, PromptCacheWarming } from "./host";

/** One `label: value` line of the prompt-cache details. */
export interface PromptCacheDetailRow {
	label: string;
	value: string;
	tone?: "warning";
}

function sameDay(at: number, nowMs: number): boolean {
	return new Date(at).toDateString() === new Date(nowMs).toDateString();
}

/** `4:53 PM` on `nowMs`'s local day; `Oct 17, 5:12 PM` on any other, which a bare clock time would misdate. */
function when(at: number, nowMs: number): string {
	return sameDay(at, nowMs)
		? new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
		: new Date(at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** ` (in 41 min)` / ` (3 h ago)` / ` (12 days ago)`. */
function relative(at: number, nowMs: number): string {
	const minutes = Math.round(Math.abs(at - nowMs) / 60_000);
	if (minutes === 0) return at >= nowMs ? " (in under a minute)" : " (just now)";
	const span =
		minutes < 60
			? `${minutes} min`
			: minutes < 48 * 60
				? `${Math.round(minutes / 60)} h`
				: `${Math.round(minutes / (24 * 60))} days`;
	return at >= nowMs ? ` (in ${span})` : ` (${span} ago)`;
}

/**
 * Why the next message re-sends the prefix, as one phrase. With `nowMs` an expiry says when; the hover card
 * omits it, since the terminal shows the card later without repainting it.
 */
function coldReasonText(reason: PromptCacheColdReason, nowMs?: number): string {
	switch (reason.kind) {
		case "expired":
			if (nowMs === undefined) return "expired";
			return `expired ${sameDay(reason.at, nowMs) ? "at " : ""}${when(reason.at, nowMs)}${relative(reason.at, nowMs)}`;
		case "refresh-missed":
			return "omp's refresh found the entry gone";
		case "model":
			return `model changed: ${sanitizeStatusText(reason.from)} → ${sanitizeStatusText(reason.to)}`;
		case "thinking":
			return `thinking level changed: ${sanitizeStatusText(reason.from)} → ${sanitizeStatusText(reason.to)}`;
		case "tools":
			return "tool set changed";
		case "system-prompt":
			return "system prompt changed";
		case "retention":
			return "cache retention setting changed";
		case "compaction":
			return "context was compacted";
	}
}

function warmingText(warming: PromptCacheWarming, nowMs: number): string {
	switch (warming.state) {
		case "scheduled": {
			const next =
				warming.nextWarmAt === undefined ? "refresh scheduled" : `next refresh ${when(warming.nextWarmAt, nowMs)}`;
			return warming.stopsAt === undefined ? next : `${next}, gives up by ${when(warming.stopsAt, nowMs)}`;
		}
		case "refreshing":
			return "refreshing now";
		case "inactive": {
			const reason = warming.reason === undefined ? "" : sanitizeStatusText(warming.reason);
			return reason ? `off: ${reason}` : "off";
		}
	}
}

/**
 * What the next message re-sends uncached. A lapsed entry, a missed refresh, another
 * model or another tool set (the first cached block) leaves nothing to read. Any
 * other change keeps the cached blocks ahead of it (tools, then the system prompt),
 * whose share omp cannot see, so the whole prompt is only the most it re-sends.
 */
function resendText(status: PromptCacheStatus): string {
	const tokens = `~${formatNumber(status.nextTokens)}`;
	switch (status.reason?.kind) {
		case "expired":
		case "refresh-missed":
		case "model":
		case "tools":
			return `re-sends ${tokens}`;
		default:
			return `re-sends up to ${tokens}`;
	}
}

function cachedReads(status: PromptCacheStatus): number {
	return Math.min(status.cachedTokens, status.nextTokens);
}

/** `read ~300K of ~310K from cache`; a miss reads a plain `0`, which is exact. */
function reportText({ cachedTokens, promptTokens }: PromptCacheReport): string {
	const read = cachedTokens === 0 ? "0" : `~${formatNumber(cachedTokens)}`;
	return `read ${read} of ~${formatNumber(promptTokens)} from cache`;
}

/**
 * How the `cache` marker shows `status`. An entry under a tracked lifetime, or a known invalidation, shows its
 * state. Otherwise omp cannot tell whether the provider still holds the prefix, so it shows what the last reply
 * read: `cached` after a read, `uncached` after none, `unverified` when the reply reported no usage.
 */
export type PromptCacheLook = "cached" | "uncached" | "unverified";

/** Whether `status` is decided by a known invalidation or a tracked lifetime rather than the last reply's report. */
function knownState(status: PromptCacheStatus): boolean {
	return status.reason !== undefined || status.ttlMs !== undefined;
}

export function promptCacheLook(status: PromptCacheStatus): PromptCacheLook {
	if (knownState(status)) return status.state === "warm" ? "cached" : "uncached";
	if (!status.lastReply) return "unverified";
	return status.lastReply.cachedTokens > 0 ? "cached" : "uncached";
}

/** The hover card's cache state and next-message estimate, without relative times that could go stale. */
export function promptCacheBrief(status: PromptCacheStatus, nowMs: number): readonly [string, string] {
	if (status.state === "cold" && knownState(status)) {
		const why = status.reason ? ` — ${coldReasonText(status.reason)}` : "";
		return [`Not cached${why}`, `Next message ${resendText(status)}`];
	}
	// Without a tracked lifetime or a known invalidation only the next reply says what it read.
	if (status.expiresAt === undefined) {
		const head = status.lastReply
			? `Last reply ${reportText(status.lastReply)}`
			: "Cache unverified — no cache count for the last reply";
		return [head, `Next message sends ~${formatNumber(status.nextTokens)}; cache reads unknown until it replies`];
	}
	const cached = status.inferred ? "Likely cached" : "Cached";
	return [
		`${cached} until ${when(status.expiresAt, nowMs)}`,
		`Next message reads ~${formatNumber(cachedReads(status))} from cache`,
	];
}

/** The `/session` rows, in display order; times say how long ago or ahead of `nowMs` they are. */
export function promptCacheDetails(status: PromptCacheStatus, nowMs: number): PromptCacheDetailRow[] {
	const untracked = status.ttlMs === undefined;
	const tier: PromptCacheDetailRow = {
		label: "Tier",
		value: status.ttlMs === undefined ? "untracked" : formatDuration(status.ttlMs),
	};
	const warming: PromptCacheDetailRow[] = status.warming
		? [{ label: "Warming", value: warmingText(status.warming, nowMs) }]
		: [];
	const { lastReply } = status;
	// Without a tracked lifetime the last reply is the only evidence, so it is always listed.
	const lastReplyRows: PromptCacheDetailRow[] = lastReply
		? [
				{
					label: "Last reply",
					value: reportText(lastReply),
					...(untracked && lastReply.cachedTokens === 0 ? { tone: "warning" as const } : {}),
				},
			]
		: untracked
			? [{ label: "Last reply", value: "cache count unavailable" }]
			: [];
	if (status.state === "cold" && knownState(status)) {
		return [
			{ label: "State", value: "Not cached", tone: "warning" },
			...(status.reason
				? [{ label: "Why not cached", value: coldReasonText(status.reason, nowMs), tone: "warning" as const }]
				: []),
			...lastReplyRows,
			tier,
			...warming,
			{ label: "Next message", value: `${resendText(status)} uncached` },
		];
	}
	const { expiresAt } = status;
	if (expiresAt === undefined) {
		const look = promptCacheLook(status);
		return [
			look === "uncached"
				? { label: "State", value: "Not cached on last reply", tone: "warning" }
				: { label: "State", value: look === "cached" ? "Cached on last reply" : "Unverified" },
			...lastReplyRows,
			{ label: "Expires", value: "unknown; only replies show what the provider kept" },
			tier,
			...warming,
			{
				label: "Next message",
				value: `sends ~${formatNumber(status.nextTokens)}; cache reads unknown until it replies`,
			},
		];
	}
	const reads = cachedReads(status);
	return [
		{ label: "State", value: status.inferred ? "Likely cached" : "Cached" },
		...lastReplyRows,
		{ label: "Expires", value: `${when(expiresAt, nowMs)}${relative(expiresAt, nowMs)}` },
		tier,
		...warming,
		{
			label: "Next message",
			value: `reads ~${formatNumber(reads)} from cache, sends ~${formatNumber(status.nextTokens - reads)} new`,
		},
	];
}
