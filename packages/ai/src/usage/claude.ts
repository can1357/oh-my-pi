import { classifyModel } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import { isAnthropicOAuthToken, toNumber } from "@oh-my-pi/pi-catalog/utils";
import { slugify } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import {
	type CredentialRankingContext,
	type CredentialRankingStrategy,
	type PriorityEntitlement,
	resolveUsedFraction,
	type UsageAmount,
	type UsageCredential,
	type UsageFetchContext,
	type UsageFetchParams,
	type UsageLimit,
	type UsageProvider,
	type UsageReport,
	type UsageWindow,
	usageSubscriptionPlan,
} from "../usage";
import { isRecord } from "../utils";
import { waitForRetry } from "../utils/retry-wait";
import { buildClaudeOAuthHeaders, claudeApiUrl, claudeOAuthBaseUrls } from "./claude-api";
import { listClaudeResetCredits, parseClaudeResetCreditsFromUsagePayload } from "./claude-reset";
import { HOUR_MS, parseIsoTimestamp, percentUsageAmount, usageStatus, WEEK_MS } from "./shared";

const MAX_ATTEMPTS = 3;
const BASE_RETRY_DELAY_MS = 500;
/** `/usage` stays rate-limited for minutes after a 429, so a failed refresh waits instead of re-polling. */
const FAILURE_BACKOFF_MS = 60_000;
/**
 * Shared windows that gate every Claude request, whatever the model, with the
 * legacy bucket field and the `limits[]` kind that report each one.
 */
const CLAUDE_SHARED_GATES = {
	"5h": { field: "five_hour", kind: "session" },
	"7d": { field: "seven_day", kind: "weekly_all" },
} as const;
const CLAUDE_SHARED_GATE_WINDOW_IDS = Object.keys(CLAUDE_SHARED_GATES) as (keyof typeof CLAUDE_SHARED_GATES)[];
/** Report metadata key listing shared gates the live payload declared inactive. */
const INACTIVE_SHARED_GATES_KEY = "inactiveSharedGates";
/** Report metadata key holding Claude's own answer to "may this account use fast mode". */
const FAST_MODE_KEY = "fastMode";
/** Usage-credit ("extra usage") spend row; fast mode bills against nothing else. */
const EXTRA_USAGE_LIMIT_ID = "anthropic:extra";
/**
 * Report metadata key: the profile's rate-limit tier includes no subscription
 * usage (`*_zero`, as usage-billed Enterprise seats report), so Extra Usage is
 * the account's quota rather than an overage wallet.
 */
const SPEND_ONLY_KEY = "spendOnly";

/**
 * Shared gates the payload positively declares inactive: the bucket field is
 * present and `null`, and the authoritative `limits[]` list carries no row of
 * that kind. Anthropic answers `five_hour: null` with no `session` row while an
 * account has no running 5-hour window, so that gate cannot be what blocks it.
 * A missing field or a payload without `limits[]` proves nothing.
 */
function declaredInactiveSharedGates(payload: Record<string, unknown>): string[] {
	const listed = payload.limits;
	if (!Array.isArray(listed)) return [];
	return CLAUDE_SHARED_GATE_WINDOW_IDS.filter(windowId => {
		const { field, kind } = CLAUDE_SHARED_GATES[windowId];
		return (
			Object.hasOwn(payload, field) &&
			payload[field] === null &&
			!listed.some(entry => isRecord(entry) && entry.kind === kind)
		);
	});
}

/**
 * Whether a report accounts for every shared gate: each one either reported a
 * window or was declared inactive by the live payload. Healing and reset
 * clearing judge account-wide blocks only from such complete reports.
 */
export function claudeReportCoversSharedGates(report: UsageReport): boolean {
	const inactive = report.metadata?.[INACTIVE_SHARED_GATES_KEY];
	return CLAUDE_SHARED_GATE_WINDOW_IDS.every(
		windowId =>
			report.limits.some(
				limit =>
					limit.scope.shared === true && (limit.scope.windowId === windowId || limit.window?.id === windowId),
			) ||
			(Array.isArray(inactive) && inactive.includes(windowId)),
	);
}

interface ClaudeUsageBucket {
	utilization?: number;
	resets_at?: string;
}

interface ParsedUsageBucket {
	utilization?: number;
	resetsAt?: number;
}

interface ClaudeExtraUsage {
	is_enabled?: boolean;
	user_disabled?: boolean;
	spend_limit_reached?: boolean;
	monthly_limit?: number | null;
	used_credits?: number;
	decimal_places?: number;
	currency?: string;
}

interface ClaudeMoneyAmount {
	amount_minor?: number;
	currency?: string;
	exponent?: number;
}

interface ClaudeSpend {
	used?: ClaudeMoneyAmount | null;
	limit?: ClaudeMoneyAmount | null;
	enabled?: boolean;
}

interface ParsedClaudeExtraUsage {
	used: number;
	limit?: number;
}
type ClaudeUnifiedWindow = "5h" | "7d" | "7d_oi";
type ClaudeModelKind = "opus" | "sonnet" | "fable" | "mythos";

interface ClaudeUsageResponse {
	five_hour?: ClaudeUsageBucket | null;
	seven_day?: ClaudeUsageBucket | null;
	seven_day_opus?: ClaudeUsageBucket | null;
	seven_day_sonnet?: ClaudeUsageBucket | null;
	limits?: unknown;
	extra_usage?: ClaudeExtraUsage | null;
	spend?: ClaudeSpend | null;
}

interface ClaudeApiLimitModelScope {
	display_name?: string | null;
}

interface ClaudeApiLimitScope {
	model?: ClaudeApiLimitModelScope | null;
}

interface ClaudeApiLimitEntry {
	kind?: string;
	percent?: unknown;
	resets_at?: string | null;
	scope?: ClaudeApiLimitScope | null;
	is_active?: boolean;
}

interface ParsedApiLimitEntry {
	kind: string;
	bucket: ParsedUsageBucket;
	displayName?: string;
}

function parseBucket(bucket: unknown): ParsedUsageBucket | undefined {
	if (!isRecord(bucket)) return undefined;
	const utilization = toNumber(bucket.utilization);
	const resetsAt = parseIsoTimestamp(typeof bucket.resets_at === "string" ? bucket.resets_at : undefined);
	if (utilization === undefined && resetsAt === undefined) {
		return undefined;
	}
	return { utilization, resetsAt };
}

function getApiLimitDisplayName(scope: unknown): string | undefined {
	if (!isRecord(scope)) return undefined;
	const model = scope.model;
	if (!isRecord(model)) return undefined;
	const displayName = model.display_name;
	return typeof displayName === "string" && displayName.trim() ? displayName.trim() : undefined;
}

/**
 * Anthropic kept the legacy account-wide buckets populated, but as of
 * 2026-07-02 the legacy per-model weekly buckets (`seven_day_opus` /
 * `seven_day_sonnet`) are permanently null. Model-scoped weekly caps now arrive
 * only through generic `limits[]` entries (`kind: "weekly_scoped"`) with the
 * model family named by `scope.model.display_name`.
 *
 * `is_active` is deliberately ignored: live payloads mark only the currently
 * binding limit active (an account pinned at a 100% Fable cap reports its 77%
 * shared weekly row as `is_active: false`), so it signals severity ranking,
 * not bucket existence. Filtering on it hid real utilization — a scoped row
 * at 5% with a live reset rendered as `not reported` in `omp usage`.
 */
function parseApiLimitEntries(raw: unknown): ParsedApiLimitEntry[] {
	if (!Array.isArray(raw)) return [];
	const entries: ParsedApiLimitEntry[] = [];
	for (const rawEntry of raw) {
		if (!isRecord(rawEntry)) continue;
		const entry = rawEntry as ClaudeApiLimitEntry;
		if (typeof entry.kind !== "string") continue;
		const utilization = toNumber(entry.percent);
		const resetsAt = parseIsoTimestamp(typeof entry.resets_at === "string" ? entry.resets_at : undefined);
		if (utilization === undefined && resetsAt === undefined) continue;
		const displayName = getApiLimitDisplayName(entry.scope);
		entries.push({
			kind: entry.kind,
			bucket: { utilization, resetsAt },
			...(displayName ? { displayName } : {}),
		});
	}
	return entries;
}

function parseUnifiedWindow(
	headers: Record<string, string>,
	window: ClaudeUnifiedWindow,
): ParsedUsageBucket | undefined {
	const prefix = `anthropic-ratelimit-unified-${window}-`;
	const utilizationFraction = toNumber(headers[`${prefix}utilization`]);
	const resetSeconds = toNumber(headers[`${prefix}reset`]);
	const utilization = utilizationFraction === undefined ? undefined : utilizationFraction * 100;
	const resetsAt = resetSeconds !== undefined && resetSeconds > 0 ? resetSeconds * 1000 : undefined;
	if (utilization === undefined && resetsAt === undefined) {
		return undefined;
	}
	return { utilization, resetsAt };
}

function getPayloadString(payload: Record<string, unknown>, key: string): string | undefined {
	const value = payload[key];
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function getNestedPayloadString(payload: Record<string, unknown>, key: string, nestedKey: string): string | undefined {
	const nested = payload[key];
	return isRecord(nested) ? getPayloadString(nested, nestedKey) : undefined;
}

function extractUsageIdentity(payload: ClaudeUsageResponse): { accountId?: string; email?: string } {
	if (!isRecord(payload)) return {};
	const accountId =
		getPayloadString(payload, "account_id") ??
		getPayloadString(payload, "accountId") ??
		getPayloadString(payload, "user_id") ??
		getPayloadString(payload, "userId") ??
		getNestedPayloadString(payload, "account", "uuid") ??
		getNestedPayloadString(payload, "account", "id") ??
		getNestedPayloadString(payload, "user", "uuid") ??
		getNestedPayloadString(payload, "user", "id");
	const email =
		getPayloadString(payload, "email") ??
		getPayloadString(payload, "user_email") ??
		getPayloadString(payload, "userEmail") ??
		getNestedPayloadString(payload, "account", "email") ??
		getNestedPayloadString(payload, "user", "email");
	return { accountId, email };
}

function hasUsageData(payload: ClaudeUsageResponse): boolean {
	return (
		parseBucket(payload.five_hour)?.utilization !== undefined ||
		parseBucket(payload.seven_day)?.utilization !== undefined ||
		parseBucket(payload.seven_day_opus)?.utilization !== undefined ||
		parseBucket(payload.seven_day_sonnet)?.utilization !== undefined ||
		parseApiLimitEntries(payload.limits).some(entry => entry.bucket.utilization !== undefined) ||
		buildClaudeExtraUsageLimit(payload) !== null ||
		parseClaudeResetCreditsFromUsagePayload(payload) !== null
	);
}

function isRetryableStatus(status: number): boolean {
	// Exclude 429: the usage endpoint is informational and rate-limited per
	// source IP, so retrying a rate_limit_error inside a single fetch can't
	// succeed and only deepens the throttle (3 attempts per poll). Fall through
	// to the caller's failure cool-down and retry on the next poll instead.
	return AIError.isTransientStatus(status) && status !== 429;
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted) return true;
	if (!isRecord(error)) return false;
	return error.name === "AbortError" || error.name === "TimeoutError";
}

function retryDelayMs(attempt: number, retryAfter: string | null): number {
	const baseline = BASE_RETRY_DELAY_MS * 2 ** attempt;
	if (!retryAfter?.trim()) return baseline;
	const seconds = Number.parseFloat(retryAfter);
	if (Number.isFinite(seconds)) return Math.max(baseline, Math.max(0, seconds * 1000));
	const dateDelay = Date.parse(retryAfter) - Date.now();
	return Number.isFinite(dateDelay) ? Math.max(baseline, Math.max(0, dateDelay)) : baseline;
}

async function waitBeforeRetry(
	attempt: number,
	retryAfter: string | null,
	signal?: AbortSignal,
	retryWait?: UsageFetchContext["retryWait"],
): Promise<boolean> {
	if (signal?.aborted) return false;
	if (attempt >= MAX_ATTEMPTS - 1) return false;
	try {
		const delayMs = retryDelayMs(attempt, retryAfter);
		await waitForRetry(retryWait, delayMs, signal);
		return !signal?.aborted;
	} catch (error) {
		if (isAbortError(error, signal)) return false;
		throw error;
	}
}

/** Statuses that answer "this host does not implement the endpoint". */
const ENDPOINT_ABSENT_STATUSES = new Set([404, 405, 410, 501]);

interface ClaudeUsagePayloadResult {
	/** Best payload seen; may lack usage data when the retries gave up. */
	payload: ClaudeUsageResponse | null;
	/** The host answered, but does not serve subscription usage at this path. */
	endpointAbsent: boolean;
}

/**
 * A body with none of the usage keys is a host answering something else at this
 * path (an error document, an index page), not an account whose windows are all
 * empty — the latter still carries the keys.
 */
function looksLikeUsagePayload(payload: ClaudeUsageResponse): boolean {
	return (
		"five_hour" in payload ||
		"seven_day" in payload ||
		"limits" in payload ||
		"extra_usage" in payload ||
		"spend" in payload ||
		"cedar_ember" in payload ||
		"juniper_tide" in payload
	);
}

async function fetchUsagePayload(
	url: string,
	headers: Record<string, string>,
	ctx: UsageFetchContext,
	signal?: AbortSignal,
): Promise<ClaudeUsagePayloadResult> {
	if (signal?.aborted) return { payload: null, endpointAbsent: false };

	let lastPayload: ClaudeUsageResponse | null = null;
	let endpointAbsent = false;
	for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
		try {
			const response = await ctx.fetch(url, { headers, signal });

			if (!response.ok) {
				// Absence outranks the generic transient classification: 501 is a 5xx,
				// but "not implemented" does not become implemented on replay.
				const absent = ENDPOINT_ABSENT_STATUSES.has(response.status);
				const retryable = !absent && isRetryableStatus(response.status);
				ctx.logger?.warn("Claude usage fetch failed", {
					status: response.status,
					statusText: response.statusText,
					attempt,
					willRetry: retryable && attempt < MAX_ATTEMPTS - 1,
				});
				if (response.status === 429) ctx.onRateLimit?.(response.headers.get("retry-after"));
				if (!retryable) return { payload: null, endpointAbsent: absent };
				const retryAfter = response.headers.get("retry-after");
				if (!(await waitBeforeRetry(attempt, retryAfter, signal, ctx.retryWait))) break;
				continue;
			}

			const body = await response.text();
			if (body.trim().length === 0) {
				// An empty 2xx serves nothing here; a gateway answering unknown paths
				// this way has no usage endpoint to poll.
				return { payload: lastPayload, endpointAbsent: true };
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(body) as unknown;
			} catch {
				// A non-JSON 2xx is this host answering something else at this path
				// (an index page, a plain-text notice). A body that claims JSON and
				// fails to parse is truncated or garbled instead, so keep retrying it
				// against this host rather than moving the request.
				const claimsJson = /json/i.test(response.headers.get("content-type") ?? "");
				ctx.logger?.warn("Claude usage response was not JSON", {
					contentType: response.headers.get("content-type") ?? undefined,
					attempt,
					willRetry: claimsJson && attempt < MAX_ATTEMPTS - 1,
				});
				if (!claimsJson) return { payload: lastPayload, endpointAbsent: true };
				if (!(await waitBeforeRetry(attempt, null, signal, ctx.retryWait))) break;
				continue;
			}
			if (isRecord(parsed)) {
				const payload = parsed as ClaudeUsageResponse;
				lastPayload = payload;
				if (hasUsageData(payload)) return { payload, endpointAbsent: false };
				endpointAbsent = !looksLikeUsagePayload(payload);
			} else {
				endpointAbsent = true;
			}

			ctx.logger?.warn("Claude usage response missing usage data", {
				attempt,
				willRetry: attempt < MAX_ATTEMPTS - 1,
			});
			if (!(await waitBeforeRetry(attempt, null, signal, ctx.retryWait))) break;
		} catch (error) {
			if (isAbortError(error, signal)) return { payload: null, endpointAbsent: false };
			ctx.logger?.warn("Claude usage fetch error", {
				error: String(error),
				attempt,
				willRetry: attempt < MAX_ATTEMPTS - 1,
			});
			if (!(await waitBeforeRetry(attempt, null, signal, ctx.retryWait))) break;
		}
	}

	return { payload: lastPayload, endpointAbsent };
}

interface ClaudeProfile {
	uuid?: string;
	email?: string;
	account?: {
		uuid?: string;
		email?: string;
	};
	organization?: {
		organization_type?: string;
		rate_limit_tier?: string;
	};
}

const CLAUDE_ORGANIZATION_PLANS: Readonly<Record<string, string>> = {
	claude_max: "Max",
	claude_pro: "Pro",
	claude_team: "Team",
	claude_enterprise: "Enterprise",
};

/**
 * Subscription plan label for a `/profile` response: the organization type
 * ("Max", "Pro", "Team", "Enterprise") followed by the rate-limit tier's
 * multiplier when it has one ("Max 5x", "Max 20x", and "Team 5x" for a Team
 * premium seat, which shares the Max tier). A multiplier with an unrecognised
 * organization type reads as Max. Undefined when the profile names no
 * recognised plan.
 */
export function claudeProfilePlan(profile: unknown): string | undefined {
	if (!isRecord(profile) || !isRecord(profile.organization)) return undefined;
	const { rate_limit_tier: tier, organization_type: type } = profile.organization;
	const multiplier = typeof tier === "string" ? /max_(\d+x)/i.exec(tier)?.[1]?.toLowerCase() : undefined;
	const key = typeof type === "string" ? type.toLowerCase() : undefined;
	const plan =
		(key && Object.hasOwn(CLAUDE_ORGANIZATION_PLANS, key) ? CLAUDE_ORGANIZATION_PLANS[key] : undefined) ??
		(multiplier ? "Max" : undefined);
	if (!plan) return undefined;
	return multiplier ? `${plan} ${multiplier}` : plan;
}

function extractProfileIdentity(profile: ClaudeProfile | null): { accountId?: string; email?: string } {
	if (!profile || !isRecord(profile)) return {};
	const account = isRecord(profile.account) ? profile.account : undefined;
	return {
		accountId:
			(typeof profile.uuid === "string" && profile.uuid.trim() ? profile.uuid.trim() : undefined) ??
			(typeof account?.uuid === "string" && account.uuid.trim() ? account.uuid.trim() : undefined),
		email:
			(typeof profile.email === "string" && profile.email.trim() ? profile.email.trim() : undefined) ??
			(typeof account?.email === "string" && account.email.trim() ? account.email.trim() : undefined),
	};
}

/**
 * Ask Claude whether this account may use fast mode (`speed: "fast"`). The
 * account API owns the answer, since it folds in everything a request would be
 * refused for: a plan without usage credits turned on, or a Team/Enterprise
 * organization whose owner has not enabled fast mode. Claude Code makes the
 * same check before offering `/fast`. `undefined` when the check does not
 * answer, so the previous answer stands.
 */
async function fetchFastModeEnabled(
	baseUrl: string,
	accessToken: string,
	ctx: UsageFetchContext,
	signal?: AbortSignal,
): Promise<boolean | undefined> {
	if (signal?.aborted) return undefined;
	try {
		const response = await ctx.fetch(claudeApiUrl(baseUrl, "/api/claude_code_penguin_mode"), {
			headers: buildClaudeOAuthHeaders(accessToken),
			signal,
		});
		if (!response.ok) return undefined;
		const payload = (await response.json()) as unknown;
		return isRecord(payload) && typeof payload.enabled === "boolean" ? payload.enabled : undefined;
	} catch (error) {
		if (!isAbortError(error, signal)) {
			ctx.logger?.debug("Claude fast mode availability check failed", { error: String(error) });
		}
		return undefined;
	}
}

/**
 * Whether the account behind a report may use fast mode: Claude's own
 * availability answer, withdrawn while the usage-credit cap is spent because
 * fast mode never draws on the plan's included usage. `undefined` until the
 * availability check has answered.
 */
function claudeFastModeGate(report: UsageReport | null): boolean | undefined {
	const enabled = report?.metadata?.[FAST_MODE_KEY];
	if (typeof enabled !== "boolean") return undefined;
	return enabled && !report?.limits.some(limit => limit.id === EXTRA_USAGE_LIMIT_ID && limit.status === "exhausted");
}

async function fetchProfile(
	baseUrl: string,
	headers: Record<string, string>,
	ctx: UsageFetchContext,
	signal?: AbortSignal,
): Promise<ClaudeProfile | null> {
	if (signal?.aborted) return null;
	const url = `${baseUrl}/profile`;
	try {
		const response = await ctx.fetch(url, { headers, signal });
		if (!response.ok) return null;
		const payload = (await response.json()) as unknown;
		return isRecord(payload) ? (payload as ClaudeProfile) : null;
	} catch (error) {
		if (isAbortError(error, signal)) return null;
		ctx.logger?.debug("Claude profile fetch error", { error: String(error) });
		return null;
	}
}

function parseDollarAmount(
	amountMinor: unknown,
	exponent: unknown,
	currency: unknown,
	currencyRequired: boolean,
): number | undefined {
	if (
		typeof amountMinor !== "number" ||
		!Number.isSafeInteger(amountMinor) ||
		amountMinor < 0 ||
		typeof exponent !== "number" ||
		!Number.isSafeInteger(exponent) ||
		exponent < 0
	) {
		return undefined;
	}
	if (currency === undefined) {
		if (currencyRequired) return undefined;
	} else if (typeof currency !== "string" || currency.toUpperCase() !== "USD") {
		return undefined;
	}
	const divisor = 10 ** exponent;
	if (!Number.isFinite(divisor)) return undefined;
	const dollars = amountMinor / divisor;
	return Number.isFinite(dollars) ? dollars : undefined;
}

function parseSpendExtraUsage(value: unknown): ParsedClaudeExtraUsage | null {
	if (!isRecord(value) || value.enabled !== true || !Object.hasOwn(value, "limit") || !isRecord(value.used)) {
		return null;
	}
	const used = parseDollarAmount(value.used.amount_minor, value.used.exponent, value.used.currency, true);
	if (used === undefined) return null;
	if (value.limit === null) return { used };
	if (!isRecord(value.limit)) return null;
	const limit = parseDollarAmount(value.limit.amount_minor, value.limit.exponent, value.limit.currency, true);
	// Reject non-positive caps rather than normalizing them into contradictory zero fractions.
	return limit === undefined || limit <= 0 ? null : { used, limit };
}

function parseLegacyExtraUsage(value: unknown): ParsedClaudeExtraUsage | null {
	if (!isRecord(value) || value.is_enabled !== true || !Object.hasOwn(value, "monthly_limit")) return null;
	const decimalPlaces = value.decimal_places === undefined ? 2 : value.decimal_places;
	const used = parseDollarAmount(value.used_credits, decimalPlaces, value.currency, false);
	if (used === undefined) return null;
	if (value.monthly_limit === null || value.monthly_limit === undefined) return { used };
	const limit = parseDollarAmount(value.monthly_limit, decimalPlaces, value.currency, false);
	return limit === undefined || limit <= 0 ? null : { used, limit };
}

function buildExtraUsageAmount(used: number, limit: number | undefined): UsageAmount | undefined {
	if (limit === undefined) return { used, unit: "usd" };
	const remaining = Math.max(0, limit - used);
	const usedFraction = used / limit;
	const remainingFraction = remaining / limit;
	if (!Number.isFinite(remaining) || !Number.isFinite(usedFraction) || !Number.isFinite(remainingFraction)) {
		return undefined;
	}
	return {
		used,
		unit: "usd",
		limit,
		remaining,
		usedFraction,
		remainingFraction,
	};
}

function buildClaudeExtraUsageLimit(payload: ClaudeUsageResponse): UsageLimit | null {
	const parsed =
		payload.spend === null || payload.spend === undefined
			? parseLegacyExtraUsage(payload.extra_usage)
			: parseSpendExtraUsage(payload.spend);
	if (!parsed) return null;

	const amount = buildExtraUsageAmount(parsed.used, parsed.limit);
	if (!amount) return null;
	// A defined limit makes `buildExtraUsageAmount` set `usedFraction`.
	const status =
		parsed.limit === undefined
			? undefined
			: parsed.used >= parsed.limit
				? "exhausted"
				: usageStatus(amount.usedFraction);
	return {
		id: EXTRA_USAGE_LIMIT_ID,
		label: "Claude Extra Usage",
		scope: {
			provider: "anthropic",
			windowId: "extra",
		},
		amount,
		...(status !== undefined ? { status } : {}),
	};
}

/**
 * Anthropic gates fast mode (`speed: "fast"`) on usage credits: with extra
 * usage switched off the Messages API answers `429 rate_limit_error … Usage
 * credits are required for fast mode`, so the entitlement is knowable before
 * the request. Payloads carrying neither block leave it unknown (`undefined`),
 * which callers MUST read as "attempt priority anyway".
 */
function buildClaudePriorityEntitlement(payload: ClaudeUsageResponse): PriorityEntitlement | undefined {
	const enabled = payload.spend?.enabled ?? payload.extra_usage?.is_enabled;
	if (typeof enabled !== "boolean") return undefined;
	if (enabled) return { available: true };
	return {
		available: false,
		reason:
			payload.extra_usage?.spend_limit_reached === true
				? "usage credit spend limit reached"
				: "usage credits are disabled",
	};
}

function buildUsageLimit(args: {
	id: string;
	label: string;
	windowId: string;
	windowLabel: string;
	durationMs: number;
	bucket: ParsedUsageBucket | undefined;
	provider: "anthropic";
	tier?: string;
	shared?: boolean;
}): UsageLimit | null {
	if (args.bucket?.utilization === undefined) return null;
	const amount = percentUsageAmount(args.bucket.utilization);
	const window: UsageWindow = {
		id: args.windowId,
		label: args.windowLabel,
		durationMs: args.durationMs,
		...(args.bucket.resetsAt !== undefined ? { resetsAt: args.bucket.resetsAt } : {}),
	};
	return {
		id: args.id,
		label: args.label,
		scope: {
			provider: args.provider,
			windowId: args.windowId,
			...(args.tier !== undefined ? { tier: args.tier } : {}),
			...(args.shared !== undefined ? { shared: args.shared } : {}),
		},
		window,
		amount,
		status: amount.usedFraction === undefined ? undefined : usageStatus(amount.usedFraction),
	};
}

/** The account-wide Claude 5-hour and 7-day windows; the usage endpoint and the rate-limit headers report the same pair. */
function buildSharedClaudeLimits(
	fiveHour: ParsedUsageBucket | undefined,
	sevenDay: ParsedUsageBucket | undefined,
): (UsageLimit | null)[] {
	return [
		buildUsageLimit({
			id: "anthropic:5h",
			label: "Claude 5 Hour",
			windowId: "5h",
			windowLabel: "5 Hour",
			durationMs: 5 * HOUR_MS,
			bucket: fiveHour,
			provider: "anthropic",
			shared: true,
		}),
		buildUsageLimit({
			id: "anthropic:7d",
			label: "Claude 7 Day",
			windowId: "7d",
			windowLabel: "7 Day",
			durationMs: WEEK_MS,
			bucket: sevenDay,
			provider: "anthropic",
			shared: true,
		}),
	];
}

/** A model-scoped Claude 7-day window (`anthropic:7d:<tier>`), left unshared so it only gates its own tier. */
function buildClaudeWeeklyTierLimit(
	tier: string,
	displayName: string,
	bucket: ParsedUsageBucket | undefined,
): UsageLimit | null {
	return buildUsageLimit({
		id: `anthropic:7d:${tier}`,
		label: `Claude 7 Day (${displayName})`,
		windowId: "7d",
		windowLabel: "7 Day",
		durationMs: WEEK_MS,
		bucket,
		provider: "anthropic",
		tier,
	});
}

/**
 * Scoped weekly rows are not account-wide windows. They deliberately leave
 * `scope.shared` unset so credential-wide exhaustion gating only considers the
 * shared umbrella windows; a scoped cap must not block Opus or Sonnet requests
 * on the same credential. Fable and Mythos are the exception: one such row
 * meters both families (see `isScopedWeeklyRow`), so their requests judge
 * themselves by it.
 */
function buildScopedWeeklyUsageLimits(entries: readonly ParsedApiLimitEntry[]): UsageLimit[] {
	const seenSlugs = new Set<string>();
	const limits: UsageLimit[] = [];
	for (const entry of entries) {
		if (entry.kind !== "weekly_scoped" || !entry.displayName) continue;
		const slug = slugify(entry.displayName);
		if (!slug || seenSlugs.has(slug)) continue;
		seenSlugs.add(slug);
		const limit = buildClaudeWeeklyTierLimit(slug, entry.displayName, entry.bucket);
		if (limit) limits.push(limit);
	}
	return limits;
}

export function parseClaudeRateLimitHeaders(headers: Record<string, string>, now = Date.now()): UsageReport | null {
	const fiveHour = parseUnifiedWindow(headers, "5h");
	const sevenDay = parseUnifiedWindow(headers, "7d");
	const modelScopedSevenDay = parseUnifiedWindow(headers, "7d_oi");
	const limits = [
		...buildSharedClaudeLimits(fiveHour, sevenDay),
		buildClaudeWeeklyTierLimit("fable", "Fable", modelScopedSevenDay),
	].filter((limit): limit is UsageLimit => limit !== null);

	if (limits.length === 0) return null;
	return {
		provider: "anthropic",
		fetchedAt: now,
		limits,
		metadata: { source: "ratelimit-headers" },
	};
}

function claudeUsageToken(credential: UsageCredential): string | undefined {
	if (credential.type === "oauth") return credential.accessToken;
	const apiKey = credential.apiKey;
	return apiKey && isAnthropicOAuthToken(apiKey) ? apiKey : undefined;
}

async function fetchClaudeUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
	if (params.provider !== "anthropic") return null;
	const credential = params.credential;
	const accessToken = claudeUsageToken(params.credential);
	if (!accessToken) return null;

	// Claude Code 2.1.336 sends `/api/oauth/usage` only the OAuth beta.
	const headers = buildClaudeOAuthHeaders(accessToken);

	let baseUrl: string | undefined;
	let payload: ClaudeUsageResponse | null = null;
	for (const candidate of claudeOAuthBaseUrls(params.baseUrl)) {
		const result = await fetchUsagePayload(`${candidate}/usage`, headers, ctx, params.signal);
		if (result.payload && hasUsageData(result.payload)) {
			baseUrl = candidate;
			payload = result.payload;
			break;
		}
		// Usage-shaped body without numbers: retries already gave up on fresher
		// numbers here, so hold it while the remaining candidate is probed.
		if (result.payload && !payload) {
			baseUrl = candidate;
			payload = result.payload;
		}
		if (params.signal?.aborted) break;
		// Only a host that answered "no usage endpoint here" justifies moving the
		// request off the configured one. A refused credential (401/403) or a
		// transient failure is that host's answer about this account, so it stands
		// and the next poll retries it.
		if (!result.endpointAbsent) break;
	}
	if (!payload || baseUrl === undefined) return null;
	const report = parseClaudeUsagePayload(payload, credential, `${baseUrl}/usage`);
	const resetCreditList =
		parseClaudeResetCreditsFromUsagePayload(payload, credential.orgId, baseUrl) ??
		(await listClaudeResetCredits({
			accessToken,
			accountId: credential.accountId,
			email: credential.email,
			orgId: credential.orgId,
			baseUrl: params.baseUrl,
			fetch: ctx.fetch,
			signal: params.signal,
		}));
	const hasResetInventory =
		resetCreditList !== null &&
		(resetCreditList.availableCount > 0 ||
			resetCreditList.nextCreditId !== undefined ||
			resetCreditList.credits.length > 0);
	if (!report && !hasResetInventory) return null;
	const result: UsageReport = report ?? {
		provider: "anthropic",
		fetchedAt: Date.now(),
		limits: [],
		metadata: { endpoint: `${baseUrl}/usage`, ...extractUsageIdentity(payload) },
		raw: payload,
	};
	let accountId = result.metadata?.accountId ?? credential.accountId;
	let email = result.metadata?.email ?? credential.email;
	// Fetched every time: the plan can change under a long-lived credential
	// (upgrade, downgrade), and `/usage` never reports it. A failed probe keeps
	// the plan the previous report carried.
	const [profile, fastModeEnabled] = await Promise.all([
		fetchProfile(baseUrl, headers, ctx, params.signal),
		fetchFastModeEnabled(baseUrl, accessToken, ctx, params.signal),
	]);
	const plan = claudeProfilePlan(profile) ?? usageSubscriptionPlan(ctx.previousReport);
	const rateLimitTier =
		isRecord(profile) && isRecord(profile.organization) ? profile.organization.rate_limit_tier : undefined;
	const spendOnly =
		typeof rateLimitTier === "string"
			? /_zero$/i.test(rateLimitTier)
			: ctx.previousReport?.metadata?.[SPEND_ONLY_KEY];
	const fastMode = fastModeEnabled ?? ctx.previousReport?.metadata?.[FAST_MODE_KEY];
	if (!accountId || !email) {
		const profileIdentity = extractProfileIdentity(profile);
		accountId ??= profileIdentity.accountId;
		email ??= profileIdentity.email;
	}
	if (resetCreditList) {
		const { orgId, baseUrl: _baseUrl, report: _report, ...resetCredits } = resetCreditList;
		result.resetCredits = resetCredits;
		if (orgId) result.metadata = { ...result.metadata, orgId };
	} else if (ctx.previousReport?.resetCredits) {
		// `null` means the reset probe failed (timeout, 429, malformed body), not
		// that the account has no saved resets. Keep the block this credential
		// last reported instead of dropping banked resets from the report.
		result.resetCredits = ctx.previousReport.resetCredits;
	}
	result.metadata = {
		...result.metadata,
		...(accountId ? { accountId } : {}),
		...(email ? { email } : {}),
		...(credential.orgId ? { orgId: credential.orgId } : {}),
		...(plan ? { subscriptionPlan: plan } : {}),
		...(typeof fastMode === "boolean" ? { [FAST_MODE_KEY]: fastMode } : {}),
		...(typeof spendOnly === "boolean" ? { [SPEND_ONLY_KEY]: spendOnly } : {}),
	};
	return result;
}

/** Parse the quota evidence in one live usage response, without any additional requests. */
export function parseClaudeUsagePayload(
	raw: unknown,
	identity: { accountId?: string; email?: string; orgId?: string } = {},
	endpoint?: string,
	fetchedAt = Date.now(),
): UsageReport | null {
	if (!isRecord(raw)) return null;
	const payload: ClaudeUsageResponse = raw;
	const apiLimitEntries = parseApiLimitEntries(payload.limits);
	const fiveHour = parseBucket(payload.five_hour) ?? apiLimitEntries.find(entry => entry.kind === "session")?.bucket;
	const sevenDay =
		parseBucket(payload.seven_day) ?? apiLimitEntries.find(entry => entry.kind === "weekly_all")?.bucket;
	const sevenDayOpus = parseBucket(payload.seven_day_opus);
	const sevenDaySonnet = parseBucket(payload.seven_day_sonnet);

	const limits = [
		...buildSharedClaudeLimits(fiveHour, sevenDay),
		buildClaudeWeeklyTierLimit("opus", "Opus", sevenDayOpus),
		buildClaudeWeeklyTierLimit("sonnet", "Sonnet", sevenDaySonnet),
		...buildScopedWeeklyUsageLimits(apiLimitEntries),
		buildClaudeExtraUsageLimit(payload),
	].filter((limit): limit is UsageLimit => limit !== null);

	const priorityEntitlement = buildClaudePriorityEntitlement(payload);
	if (limits.length === 0 && !priorityEntitlement) return null;
	// The response speaks for the token that fetched it; stored metadata may be stale.
	const payloadIdentity = extractUsageIdentity(payload);
	const accountId = payloadIdentity.accountId ?? identity.accountId;
	const email = payloadIdentity.email ?? identity.email;
	const inactiveSharedGates = declaredInactiveSharedGates(raw);
	return {
		provider: "anthropic",
		fetchedAt,
		limits,
		...(priorityEntitlement ? { priorityEntitlement } : {}),
		metadata: {
			...(endpoint ? { endpoint } : {}),
			...(accountId ? { accountId } : {}),
			...(email ? { email } : {}),
			...(identity.orgId ? { orgId: identity.orgId } : {}),
			...(inactiveSharedGates.length > 0 ? { [INACTIVE_SHARED_GATES_KEY]: inactiveSharedGates } : {}),
		},
		raw: payload,
	};
}

export const claudeUsageProvider: UsageProvider = {
	id: "anthropic",
	// v2: cache identity gained an `org:` component so two subscriptions on one
	// account email stop sharing a slot. v3 retires parsed reports created before
	// Anthropic extra-usage rows existed; header ingestion can otherwise keep
	// renewing those incomplete reports throughout the 24h last-good retention.
	// v4 retires reports lacking priority entitlement evidence.
	cacheVersion: 4,
	failureBackoffMs: FAILURE_BACKOFF_MS,
	fetchUsage: fetchClaudeUsage,
	parseRateLimitHeaders: parseClaudeRateLimitHeaders,
	supports: params => params.provider === "anthropic" && !!claudeUsageToken(params.credential),
};

function getClaudeModelKind(context: CredentialRankingContext | undefined): ClaudeModelKind | undefined {
	const modelId = context?.modelId;
	if (!modelId) return undefined;
	const family = classifyModel("anthropic", modelId).family;
	return family === "opus" || family === "sonnet" || family === "fable" || family === "mythos" ? family : undefined;
}

/**
 * Whether a row is the model-scoped weekly counter that meters Fable and
 * Mythos. Anthropic reports it as one `weekly_scoped` row
 * (`anthropic:7d:<slug>`), labelled with whichever of those families the plan
 * meters: live payloads say `Fable`, months of samples carry no
 * `anthropic:7d:mythos` row, and every recorded Mythos 429 returns that row's
 * reset as its `retry-after` (to the second, on both accounts of a
 * two-account pool). Opus and Sonnet rows are separate counters and stay out.
 */
function isScopedWeeklyRow(limit: UsageLimit): boolean {
	if (limit.scope.shared === true || !isScopedWeeklyKind(limit.scope.tier)) return false;
	const windowId = limit.scope.windowId ?? limit.window?.id;
	return windowId === undefined || windowId === "7d";
}

/** Claude families metered by the shared model-scoped weekly counter. */
const SCOPED_WEEKLY_TIER_KINDS = ["fable", "mythos"] as const;

/** Whether a model kind is metered by the shared model-scoped weekly counter. */
function isScopedWeeklyKind(kind: string | undefined): kind is (typeof SCOPED_WEEKLY_TIER_KINDS)[number] {
	return kind !== undefined && (SCOPED_WEEKLY_TIER_KINDS as readonly string[]).includes(kind);
}

/**
 * The model-scoped weekly rows that gate a request for this model kind. A row
 * labelled with the request's own family gates it; when the payload carries no
 * such row, every scoped weekly row does, because the label belongs to the
 * plan's metering rather than to the model that will be requested.
 */
function scopedWeeklyGates(report: UsageReport, kind: ClaudeModelKind | undefined): UsageLimit[] {
	const scoped = report.limits.filter(isScopedWeeklyRow);
	if (scoped.length === 0 || !isScopedWeeklyKind(kind)) return [];
	const labelled = scoped.filter(limit => limit.scope.tier === kind);
	return labelled.length > 0 ? labelled : scoped;
}

/**
 * Claude model-scoped rows gate the families their counter meters. Fable and
 * Mythos requests read the shared scoped weekly counter (see
 * {@link scopedWeeklyGates}), which is why a Fable-labelled row caps Mythos
 * turns too. Opus and Sonnet keep exact match, so their own caps stay
 * independent. Credential-wide exhaustion checks stay on shared umbrella
 * windows unless the request model parses to a concrete Anthropic kind,
 * preventing a scoped cap from suppressing unrelated traffic. Feeds ranking
 * pressure and the opt-in reserve-health scope (`scopeLimitsForReserve`);
 * credential-wide hard blocks use {@link scopeClaudeLimitsForModelHardBlock}.
 * `trustGate`, when given, keeps only the scoped weekly gates it accepts.
 */
function scopeClaudeLimitsForModel(
	report: UsageReport,
	context: CredentialRankingContext | undefined,
	trustGate?: (limit: UsageLimit) => boolean,
): UsageLimit[] {
	const kind = getClaudeModelKind(context);
	let gates: Set<UsageLimit> | undefined;
	if (isScopedWeeklyKind(kind)) {
		const gateRows = scopedWeeklyGates(report, kind);
		gates = new Set(trustGate ? gateRows.filter(trustGate) : gateRows);
	}
	// Usage-billed seats have a zero rate-limit tier: no included usage, so
	// Extra Usage is the account's wall. Elsewhere it is an overage wallet
	// behind the 5h/7d windows, even while those are dormant, and stays out.
	const spendIsQuota =
		report.metadata?.[SPEND_ONLY_KEY] === true && !report.limits.some(limit => limit.scope.shared === true);
	return report.limits.filter(
		limit =>
			limit.scope.shared === true ||
			(gates ? gates.has(limit) : kind !== undefined && limit.scope.tier === kind) ||
			(spendIsQuota && limit.id === EXTRA_USAGE_LIMIT_ID),
	);
}

/**
 * A Fable/Mythos weekly row is trusted for gating only at full exhaustion
 * (server `exhausted` status or used fraction >= 1) with a live reset
 * timestamp. Anything below that stays untrusted: the counters are
 * notoriously unreliable short of the cap (they report high utilization
 * while the account can still serve requests).
 */
function isConfirmedExhaustedTierRow(limit: UsageLimit, nowMs: number): boolean {
	const resetsAt = limit.window?.resetsAt;
	if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || resetsAt <= nowMs) return false;
	if (limit.status === "exhausted") return true;
	const fraction = resolveUsedFraction(limit);
	return typeof fraction === "number" && fraction >= 1;
}

/**
 * Scope limits for proactive hard-blocking (gating). Fable and Mythos scoped
 * weekly caps participate only when {@link isConfirmedExhaustedTierRow}
 * confirms them, so a confirmed-dead account is skipped up front and a
 * reactive 429 block extends to the tier reset in markUsageLimitReached,
 * while unconfirmed rows remain ranking pressure and opt-in reserve health via
 * scopeClaudeLimitsForModel. Both families are metered by the shared scoped
 * counter, so an account at 100% of it is skipped for a Mythos turn instead of
 * eating a 429 first.
 */
function scopeClaudeLimitsForModelHardBlock(
	report: UsageReport,
	context: CredentialRankingContext | undefined,
): UsageLimit[] {
	const nowMs = Date.now();
	return scopeClaudeLimitsForModel(report, context, limit => isConfirmedExhaustedTierRow(limit, nowMs));
}

function rankingUsedFraction(limit: UsageLimit): number {
	const fraction = resolveUsedFraction(limit);
	if (typeof fraction !== "number" || !Number.isFinite(fraction)) return 0.5;
	return Math.min(Math.max(fraction, 0), 1);
}

function rankingDrainRate(limit: UsageLimit, nowMs: number): number {
	const usedFraction = rankingUsedFraction(limit);
	const durationMs = limit.window?.durationMs ?? WEEK_MS;
	if (!Number.isFinite(durationMs) || durationMs <= 0) return usedFraction;
	const resetAt = limit.window?.resetsAt;
	if (typeof resetAt !== "number" || !Number.isFinite(resetAt)) return usedFraction;
	const remainingWindowMs = resetAt - nowMs;
	const clampedRemainingWindowMs = Math.min(Math.max(remainingWindowMs, 0), durationMs);
	const elapsedMs = durationMs - clampedRemainingWindowMs;
	if (elapsedMs <= 0) return usedFraction;
	const elapsedHours = elapsedMs / (60 * 60 * 1000);
	if (!Number.isFinite(elapsedHours) || elapsedHours <= 0) return usedFraction;
	return usedFraction / elapsedHours;
}

function morePressuredLimit(
	left: UsageLimit | undefined,
	right: UsageLimit | undefined,
	nowMs: number,
): UsageLimit | undefined {
	if (!left) return right;
	if (!right) return left;
	const leftDrainRate = rankingDrainRate(left, nowMs);
	const rightDrainRate = rankingDrainRate(right, nowMs);
	if (rightDrainRate !== leftDrainRate) return rightDrainRate > leftDrainRate ? right : left;
	return rankingUsedFraction(right) > rankingUsedFraction(left) ? right : left;
}

function findClaudeSecondaryLimit(
	report: UsageReport,
	context: CredentialRankingContext | undefined,
): UsageLimit | undefined {
	const nowMs = Date.now();
	return scopeClaudeLimitsForModel(report, context)
		.filter(limit => limit.scope.windowId === "7d" || limit.window?.id === "7d")
		.reduce<UsageLimit | undefined>((selected, limit) => morePressuredLimit(selected, limit, nowMs), undefined);
}

export const claudeRankingStrategy: CredentialRankingStrategy = {
	healsGlobalBlocks: true,
	/**
	 * Anthropic-only idle window after which a session's pinned credential no
	 * longer suppresses usage-based re-ranking. Anthropic caps OAuth prompt-cache
	 * retention at `ttl: "1h"` (ephemeral ~5min otherwise), so after this long
	 * without an Anthropic resolve the conversation-prefix cache is no longer
	 * guaranteed warm. Other providers retain indefinite stickiness until their
	 * own cache lifetimes are verified.
	 */
	stickyWarmMs: 60 * 60_000,
	// Anthropic realizes `priority` as fast mode, which is an account entitlement.
	tierGate(context) {
		return context.serviceTier === "priority" ? claudeFastModeGate : undefined;
	},
	findWindowLimits(report, context) {
		const primary = report.limits.find(limit => limit.id === "anthropic:5h");
		const secondary = findClaudeSecondaryLimit(report, context);
		return { primary, secondary };
	},
	scopeLimits: scopeClaudeLimitsForModelHardBlock,
	// Reserve health is a non-destructive fallback, not a credential hard
	// block, so it trusts the mapped tier row before confirmed exhaustion: a
	// Fable/Mythos weekly cap inside the reserve margin should move the turn to
	// a healthy candidate rather than serve until 100%.
	scopeLimitsForReserve: scopeClaudeLimitsForModel,
	/**
	 * Fable/Mythos usage-limit errors map to a per-family tier scope.
	 * The two scopes address one metered counter, which is why healing judges
	 * both by the same scoped weekly row.
	 */
	blockScope(context) {
		const kind = getClaudeModelKind(context);
		return isScopedWeeklyKind(kind) ? `tier:${kind}` : undefined;
	},
	/**
	 * A reactive Fable/Mythos block carries the reset the 429 reported, but
	 * Anthropic can restore the tier earlier (plan change, corrected counter),
	 * and the block then idles a usable account for days. Judge each tier scope
	 * against the limits that actually gate a request of that kind — its own
	 * weekly row plus the shared umbrella windows — so a healthy report lifts
	 * the block while a spent shared 5-hour wall keeps it.
	 *
	 * Both blocking families are metered by that same scoped counter, which the
	 * payload labels with whichever family the plan meters: a Mythos block is
	 * judged by a row headed Fable, and a block whose counter the report omits
	 * stays put rather than being lifted on partial evidence.
	 *
	 * Legacy and shared quota errors also leave account-wide blocks. A
	 * complete report with every reported quota healthy can heal that scope; a
	 * report with a single shared window can heal it, and a tier block a spent
	 * shared wall caused, only when that window's reset matches the stored
	 * block deadline.
	 */
	healableBlockScopes(report) {
		const sharedLimits = report.limits.filter(limit => limit.scope.shared === true);
		// Model-family rows still gate the account-wide scope alongside shared windows.
		const globalScope = {
			blockScope: "",
			limits: report.limits.filter(limit => limit.scope.shared === true || limit.scope.tier !== undefined),
			healthy: report.metadata?.source === "ratelimit-headers" ? false : undefined,
		};
		// A tier block is judged by the scoped weekly rows that gate its family
		// (see `scopedWeeklyGates`), plus the shared walls. A payload with no
		// scoped row leaves nothing this report can judge, so no tier scope is
		// offered and the block stands until its own clock expires.
		const scopedWeeklyLimits = report.limits.filter(isScopedWeeklyRow);
		const tierScopes: { blockScope: string; limits: UsageLimit[] }[] = [];
		for (const tier of SCOPED_WEEKLY_TIER_KINDS) {
			const labelled = scopedWeeklyLimits.filter(limit => limit.scope.tier === tier);
			const gates = labelled.length > 0 ? labelled : scopedWeeklyLimits;
			if (gates.length === 0) continue;
			tierScopes.push({ blockScope: `tier:${tier}`, limits: [...sharedLimits, ...gates] });
		}
		// The endpoint returns a report as soon as one window parses, and a tier
		// 429 can be caused by a shared wall. A payload missing a shared gate
		// leaves the block's cause unknown. One exception: a report exposing a
		// single shared window may heal a block only when that window's reset is
		// the exact deadline that created the block; without that match, the
		// missing window could still be the cap behind the 429. A tier 429 behind
		// that shared wall stores the same deadline, so its tier scope heals by
		// the same match once its own weekly row has room. If both windows were
		// spent, the stored deadline is the later reset, so an early recovery of
		// that window can still lift a block the other window holds; the next
		// 429 restores it.
		if (!claudeReportCoversSharedGates(report)) {
			if (sharedLimits.length !== 1) return [];
			// Only shared windows are matched against the block deadline.
			return [globalScope, ...tierScopes].map(scope => ({
				...scope,
				healthy: globalScope.healthy,
				resetMatchRequired: true,
			}));
		}
		return [globalScope, ...tierScopes];
	},
	windowDefaults: { primaryMs: 5 * 60 * 60 * 1000, secondaryMs: 7 * 24 * 60 * 60 * 1000 },
};
