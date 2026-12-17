/**
 * Stencil Cloud (omp pass) usage: `GET /v1/usage` answers the plan and its two opaque window gauges
 * (`rolling5h`, `weekly7d`) with an `ETag`, so a repeat poll revalidates with `If-None-Match` and a
 * `304` keeps the previous report. Inference responses carry the same gauges passively as
 * `Stencil-Limit-{5h,7d}-{Used,Reset}` (used fraction, reset in unix seconds).
 */
import { normalizeStencilCloudOrigin, STENCIL_PROVIDER } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { CLIENT_IDENTITY } from "@oh-my-pi/pi-utils";
import { STENCIL_CLIENT_HEADER } from "@oh-my-pi/pi-wire";
import { ProviderHttpError } from "../error";
import type {
	UsageFetchContext,
	UsageFetchParams,
	UsageLimit,
	UsageProvider,
	UsageReport,
	UsageStatus,
} from "../usage";
import { isRecord } from "../utils";
import { HOUR_MS, parsePositiveTimestamp, throwOnUsageAuthFailure, usageStatus, WEEK_MS } from "./shared";

/** Cloud's `pollAfter` (seconds) when a body omits it: the gauges are cached server-side for as long. */
const DEFAULT_POLL_AFTER_MS = 15_000;

const WINDOWS = {
	"5h": { label: "5 Hour", durationMs: 5 * HOUR_MS, body: "rolling5h" },
	"7d": { label: "Weekly", durationMs: WEEK_MS, body: "weekly7d" },
} as const;

type WindowId = keyof typeof WINDOWS;

/** Cloud's own `state` per window; it judges the warning threshold. */
const STATES: Readonly<Record<string, UsageStatus>> = { ok: "ok", warning: "warning", exhausted: "exhausted" };

function windowLimit(id: WindowId, usedFraction: number, resetsAt: number | undefined, state?: unknown): UsageLimit {
	const config = WINDOWS[id];
	const used = Math.max(0, usedFraction);
	return {
		id: `${STENCIL_PROVIDER}:${id}`,
		label: "omp pass",
		scope: { provider: STENCIL_PROVIDER, windowId: id, shared: true },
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
		status: (typeof state === "string" ? STATES[state] : undefined) ?? usageStatus(used),
	};
}

/** The `Stencil-Limit-*` gauges of one Cloud response (lowercased header names), if it carries any. */
export function parseStencilRateLimitHeaders(headers: Record<string, string>, now = Date.now()): UsageReport | null {
	const limits: UsageLimit[] = [];
	let id: WindowId;
	for (id in WINDOWS) {
		const raw = headers[`stencil-limit-${id}-used`];
		const used = Number(raw);
		if (raw === undefined || !Number.isFinite(used)) continue;
		limits.push(windowLimit(id, used, parsePositiveTimestamp(headers[`stencil-limit-${id}-reset`])));
	}
	if (limits.length === 0) return null;
	return { provider: STENCIL_PROVIDER, fetchedAt: now, limits, metadata: { source: "ratelimit-headers" } };
}

function parseUsageBody(payload: unknown, endpoint: string, etag: string | null, now: number): UsageReport | null {
	if (!isRecord(payload)) return null;
	const limits: UsageLimit[] = [];
	if (isRecord(payload.windows)) {
		let id: WindowId;
		for (id in WINDOWS) {
			const window = payload.windows[WINDOWS[id].body];
			if (!isRecord(window) || typeof window.usedFraction !== "number" || !Number.isFinite(window.usedFraction)) {
				continue;
			}
			limits.push(windowLimit(id, window.usedFraction, parsePositiveTimestamp(window.resetsAt), window.state));
		}
	}
	const plan = isRecord(payload.plan) ? payload.plan : {};
	const pollAfter =
		typeof payload.pollAfter === "number" && payload.pollAfter > 0 ? payload.pollAfter * 1000 : undefined;
	return {
		provider: STENCIL_PROVIDER,
		fetchedAt: now,
		limits,
		...(plan.exempt === true && { notes: ["Usage on this account is not metered."] }),
		metadata: {
			endpoint,
			...(etag && { etag }),
			pollAfterMs: pollAfter ?? DEFAULT_POLL_AFTER_MS,
			...(typeof payload.workspaceId === "string" && { accountId: payload.workspaceId }),
			...(typeof plan.name === "string" && plan.status !== "none" && { subscriptionPlan: plan.name }),
			...(typeof plan.status === "string" && { planStatus: plan.status }),
		},
		raw: payload,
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
		if (response.status === 304 && previous) return { ...previous, fetchedAt: Date.now() };
		if (!response.ok) {
			throwOnUsageAuthFailure(response, "Stencil Cloud");
			if (response.status === 429) ctx.onRateLimit?.(response.headers.get("retry-after"));
			ctx.logger?.warn("Stencil Cloud usage fetch failed", { status: response.status });
			return null;
		}
		return parseUsageBody(await response.json(), endpoint, response.headers.get("etag"), Date.now());
	} catch (error) {
		if (error instanceof ProviderHttpError) throw error;
		ctx.logger?.warn("Stencil Cloud usage fetch error", { error: String(error) });
		return null;
	}
}

export const stencilUsageProvider: UsageProvider = {
	id: STENCIL_PROVIDER,
	// Cloud caches the gauges for `pollAfter` seconds; polling faster only revalidates the same answer.
	minRefreshIntervalMs: DEFAULT_POLL_AFTER_MS,
	fetchUsage: fetchStencilUsage,
	parseRateLimitHeaders: headers => parseStencilRateLimitHeaders(headers),
	supports: params =>
		params.provider === STENCIL_PROVIDER &&
		Boolean(params.credential.type === "oauth" ? params.credential.accessToken : params.credential.apiKey),
	validatesCredentials: true,
};
