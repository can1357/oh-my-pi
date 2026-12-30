/**
 * Stencil Cloud (omp pass) usage: `GET /v1/usage` answers the plan and its opaque window gauges
 * (`rolling5h`, `weekly7d`, and `media30d` on plans with a separate media budget) with an `ETag`, so a
 * repeat poll revalidates with `If-None-Match` and a `304` keeps the previous report. Inference
 * responses carry the two shared gauges passively as `Stencil-Limit-{5h,7d}-{Used,Reset}` (used
 * fraction, reset in unix seconds).
 */
import { normalizeStencilCloudOrigin, STENCIL_PROVIDER } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { CLIENT_IDENTITY } from "@oh-my-pi/pi-utils";
import { STENCIL_CLIENT_HEADER } from "@oh-my-pi/pi-wire";
import { ProviderHttpError } from "../error";
import {
	type CredentialRankingStrategy,
	MEDIA_USAGE_TIER,
	type UsageCredential,
	type UsageFetchContext,
	type UsageFetchParams,
	type UsageLimit,
	type UsageProvider,
	type UsageReport,
	type UsageResetCredit,
	type UsageResetCredits,
	type UsageStatus,
} from "../usage";
import { isRecord } from "../utils";
import { DAY_MS, HOUR_MS, parsePositiveTimestamp, throwOnUsageAuthFailure, usageStatus, WEEK_MS } from "./shared";

/** Cloud's `pollAfter` (seconds) when a body omits it: the gauges are cached server-side for as long. */
const DEFAULT_POLL_AFTER_MS = 15_000;

const WINDOWS = {
	"5h": { label: "5 Hour", durationMs: 5 * HOUR_MS, body: "rolling5h", media: false },
	"7d": { label: "Weekly", durationMs: WEEK_MS, body: "weekly7d", media: false },
	"30d": { label: "30 Day", durationMs: 30 * DAY_MS, body: "media30d", media: true },
} as const;

type WindowId = keyof typeof WINDOWS;

function windowLimit(
	id: WindowId,
	usedFraction: number,
	resetsAt: number | undefined,
	state?: UsageStatus,
): UsageLimit {
	const config = WINDOWS[id];
	const used = Math.max(0, usedFraction);
	return {
		id: `${STENCIL_PROVIDER}:${id}`,
		label: config.media ? "omp pass media" : "omp pass",
		scope: {
			provider: STENCIL_PROVIDER,
			windowId: id,
			...(config.media ? { tier: MEDIA_USAGE_TIER } : { shared: true }),
		},
		window: {
			id,
			label: config.label,
			durationMs: config.durationMs,
			...(resetsAt !== undefined && { resetsAt }),
		},
		amount: {
			used: used * 100,
			limit: 100,
			remaining: Math.max(0, 100 - used * 100),
			usedFraction: used,
			remainingFraction: Math.max(0, 1 - used),
			unit: "percent",
		},
		status: state ?? usageStatus(used),
	};
}

/** The `Stencil-Limit-*` gauges of one Cloud response (lowercased header names), if it carries any. */
export function parseStencilRateLimitHeaders(headers: Record<string, string>, now = Date.now()): UsageReport | null {
	const limits: UsageLimit[] = [];
	let id: WindowId;
	for (id in WINDOWS) {
		const raw = headers[`stencil-limit-${id}-used`];
		if (!raw?.trim()) continue;
		const used = Number(raw);
		if (!Number.isFinite(used)) continue;
		limits.push(windowLimit(id, used, parsePositiveTimestamp(headers[`stencil-limit-${id}-reset`])));
	}
	if (limits.length === 0) return null;
	return {
		provider: STENCIL_PROVIDER,
		fetchedAt: now,
		limits,
		metadata: { source: "ratelimit-headers" },
	};
}

/** Cloud's machine reasons for banked resets that cannot be spent now, in user terms. */
const RESET_REASONS: Record<string, string> = {
	nothing_to_reset: "nothing to reset: the 5-hour and weekly windows have no usage",
	plan_inactive: "the omp pass plan is not active",
};

function unixSecondsToIso(value: unknown): string | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? new Date(value * 1000).toISOString()
		: undefined;
}

function countField(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

/** The `resets` block of a `GET /v1/usage` body: banked omp pass resets (absent on unmetered plans). */
export function parseStencilResetCredits(
	payload: unknown,
): (UsageResetCredits & { credits: UsageResetCredit[] }) | undefined {
	if (!isRecord(payload) || !isRecord(payload.resets)) return undefined;
	const resets = payload.resets;
	const availableCount = countField(resets.available);
	const redeemableCount = Math.min(availableCount, countField(resets.redeemable));
	const credits: UsageResetCredit[] = [];
	if (Array.isArray(resets.credits)) {
		for (const entry of resets.credits) {
			if (!isRecord(entry) || typeof entry.id !== "string" || !entry.id) continue;
			const grantedAt = unixSecondsToIso(entry.grantedAt);
			const expiresAt = unixSecondsToIso(entry.expiresAt);
			const clears = Array.isArray(entry.clears)
				? entry.clears
						.filter((id): id is string => id === "5h" || id === "7d")
						.map(id => `${STENCIL_PROVIDER}:${id}`)
				: [];
			credits.push({
				id: entry.id,
				status: "available",
				usable: redeemableCount > 0,
				clears: clears.length > 0 ? clears : [`${STENCIL_PROVIDER}:5h`, `${STENCIL_PROVIDER}:7d`],
				...(grantedAt && { grantedAt }),
				...(expiresAt && { expiresAt }),
			});
		}
	}
	const nextCreditId =
		typeof resets.nextCreditId === "string" && resets.nextCreditId ? resets.nextCreditId : undefined;
	const reason =
		typeof resets.reason === "string" && resets.reason && redeemableCount === 0
			? (RESET_REASONS[resets.reason] ?? resets.reason)
			: undefined;
	return {
		availableCount,
		redeemableCount,
		...(nextCreditId && { nextCreditId }),
		...(reason && { reason }),
		credits,
	};
}

/** One `GET /v1/usage` body as a usage report. */
export function parseStencilUsageBody(
	payload: unknown,
	endpoint: string,
	etag: string | null,
	now: number,
): UsageReport | null {
	if (!isRecord(payload)) return null;
	const limits: UsageLimit[] = [];
	if (isRecord(payload.windows)) {
		let id: WindowId;
		for (id in WINDOWS) {
			const window = payload.windows[WINDOWS[id].body];
			if (!isRecord(window) || typeof window.usedFraction !== "number" || !Number.isFinite(window.usedFraction)) {
				continue;
			}
			// Cloud chooses the warning threshold for polled windows.
			const state = window.state;
			const status = state === "ok" || state === "warning" || state === "exhausted" ? state : undefined;
			limits.push(windowLimit(id, window.usedFraction, parsePositiveTimestamp(window.resetsAt), status));
		}
	}
	const plan = isRecord(payload.plan) ? payload.plan : {};
	const pollAfterMs = typeof payload.pollAfter === "number" ? payload.pollAfter * 1000 : 0;
	const resetCredits = parseStencilResetCredits(payload);
	return {
		provider: STENCIL_PROVIDER,
		fetchedAt: now,
		limits,
		...(resetCredits && { resetCredits }),
		...(plan.exempt === true && {
			notes: ["Usage on this account is not metered."],
		}),
		metadata: {
			endpoint,
			...(etag && { etag }),
			pollAfterMs: pollAfterMs > 0 && Number.isFinite(pollAfterMs) ? pollAfterMs : DEFAULT_POLL_AFTER_MS,
			...(typeof payload.workspaceId === "string" && { workspaceId: payload.workspaceId }),
			...(typeof plan.name === "string" && plan.status !== "none" && { subscriptionPlan: plan.name }),
			...(typeof plan.status === "string" && { planStatus: plan.status }),
		},
		raw: payload,
	};
}

/**
 * Attribute a polled report to the login that fetched it. Active-account matching compares the
 * credential's OIDC `sub` and email; the Cloud workspace stands in only for logins without a `sub`
 * (API keys).
 */
function withCredentialIdentity(report: UsageReport, credential: UsageCredential): UsageReport {
	const workspaceId = report.metadata?.workspaceId;
	const accountId = credential.accountId ?? (typeof workspaceId === "string" ? workspaceId : undefined);
	return {
		...report,
		metadata: {
			...report.metadata,
			...(accountId && { accountId }),
			...(credential.email && { email: credential.email }),
		},
	};
}

async function fetchStencilUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
	if (params.provider !== STENCIL_PROVIDER) return null;
	const { credential } = params;
	const token = credential.type === "oauth" ? credential.accessToken : credential.apiKey;
	if (!token) return null;

	const endpoint = `${normalizeStencilCloudOrigin(params.baseUrl)}/v1/usage`;
	const previous = ctx.previousReport;
	const etag = typeof previous?.metadata?.etag === "string" ? previous.metadata.etag : undefined;
	try {
		const response = await ctx.fetch(endpoint, {
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${token}`,
				[STENCIL_CLIENT_HEADER]: CLIENT_IDENTITY,
				...(etag && { "If-None-Match": etag }),
			},
			signal: params.signal,
		});
		if (response.status === 304 && previous && etag) {
			return withCredentialIdentity({ ...previous, fetchedAt: Date.now() }, credential);
		}
		if (!response.ok) {
			throwOnUsageAuthFailure(response, "Stencil Cloud");
			if (response.status === 429) ctx.onRateLimit?.(response.headers.get("retry-after"));
			ctx.logger?.warn("Stencil Cloud usage fetch failed", {
				status: response.status,
			});
			return null;
		}
		const report = parseStencilUsageBody(await response.json(), endpoint, response.headers.get("etag"), Date.now());
		return report && withCredentialIdentity(report, credential);
	} catch (error) {
		if (error instanceof ProviderHttpError) throw error;
		ctx.logger?.warn("Stencil Cloud usage fetch error", {
			error: String(error),
		});
		return null;
	}
}

export const stencilUsageProvider: UsageProvider = {
	id: STENCIL_PROVIDER,
	// Cloud caches the gauges for `pollAfter` seconds; polling faster only revalidates the same answer.
	minRefreshIntervalMs: DEFAULT_POLL_AFTER_MS,
	fetchUsage: fetchStencilUsage,
	parseRateLimitHeaders: parseStencilRateLimitHeaders,
	supports: params =>
		params.provider === STENCIL_PROVIDER &&
		Boolean(params.credential.type === "oauth" ? params.credential.accessToken : params.credential.apiKey),
	validatesCredentials: true,
};

/**
 * Ranks omp pass logins by the 5-hour and weekly windows every plan-metered request shares, and lets a
 * live report lift the account-wide block a `plan_limit` refusal left. The media budget is metered
 * apart: spent, it neither blocks a login nor keeps its block.
 */
export const stencilRankingStrategy: CredentialRankingStrategy = {
	healsGlobalBlocks: true,
	findWindowLimits(report) {
		return {
			primary: report.limits.find(limit => limit.scope.windowId === "5h"),
			secondary: report.limits.find(limit => limit.scope.windowId === "7d"),
		};
	},
	scopeLimits(report) {
		return report.limits.filter(limit => limit.scope.shared === true);
	},
	healableBlockScopes(report) {
		// Either window can be behind the block, so a report without both proves nothing.
		const { primary, secondary } = this.findWindowLimits(report);
		return primary && secondary ? [{ blockScope: "", limits: [primary, secondary] }] : [];
	},
	windowDefaults: {
		primaryMs: WINDOWS["5h"].durationMs,
		secondaryMs: WINDOWS["7d"].durationMs,
	},
};
