import { asRecord } from "@oh-my-pi/pi-utils";
import { extractRetryHint } from "@oh-my-pi/pi-utils/fetch-retry";
import { isConcurrencyAdmissionText, stripConcurrencyAdmissionNotice } from "../utils/concurrency-admission";
import { stripRetryAfterHint } from "../utils/retry-after";
import { isPromptPolicyRefusal } from "./prompt-policy";

/**
 * Rate limit reason classification and backoff calculation utilities.
 */

export type RateLimitReason =
	| "QUOTA_EXHAUSTED"
	| "INSUFFICIENT_G1_CREDITS_BALANCE"
	| "RATE_LIMIT_EXCEEDED"
	| "CONCURRENT_LIMIT"
	| "MODEL_CAPACITY_EXHAUSTED"
	| "SERVER_ERROR"
	| "UNKNOWN";

const QUOTA_EXHAUSTED_BACKOFF_MS = 30 * 60 * 1000; // 30 min
const RATE_LIMIT_EXCEEDED_BACKOFF_MS = 30 * 1000; // 30s
const CONCURRENT_LIMIT_BACKOFF_MS = 5 * 1000; // 5s
const MODEL_CAPACITY_BASE_MS = 45 * 1000; // 45s base
const MODEL_CAPACITY_JITTER_MS = 30 * 1000; // ±15s
const SERVER_ERROR_BACKOFF_MS = 20 * 1000; // 20s

const ACCOUNT_RATE_LIMIT_PATTERN =
	/\baccount(?:'s)?\b[^\n]{0,80}\brate.?limit\b|\brate.?limit\b[^\n]{0,80}\baccount\b/i;
const INSUFFICIENT_BALANCE_PATTERN = /insufficient.?balance/i;
// Prepaid-credit exhaustion phrased around the credit balance rather than a
// quota: OpenRouter "This request would exceed your available credits given
// your current in-flight requests" (402), "Insufficient credits", and
// Anthropic "Your credit balance is too low" (400). Account-local, so rotate.
const CREDITS_EXHAUSTED_PATTERN =
	/\b(?:exceed\w*|insufficient|not enough)\b[^\n]{0,40}\bcredits?\b|\bcredits?\b[^\n]{0,40}\b(?:exhausted|depleted)\b|\bcredit balance is too low\b/i;
// Anthropic subscription entitlement wall: "Usage credits are required for this
// model" with `error_code: credits_required`. The account cannot serve the model
// at all, so rotate to a sibling rather than backing off on this one. Bounded to
// the documented sentence and the exact code: bare "usage credits" also appears
// in unrelated diagnostics ("Failed to fetch usage credits from billing
// service"), which must not rotate a healthy credential.
const ANTHROPIC_CREDITS_REQUIRED_PATTERN = /\busage credits are required\b|\bcredits_required\b/i;
// Prepaid-balance exhaustion: Cursor ERROR_USAGE_PRICING_REQUIRED (code 44,
// surfaced as 429) "Your prepaid balance is used up: Add funds or enable auto
// top-up …". Account-local until topped up, so rotate to a sibling. The `\b`
// after the code keeps USAGE_PRICING_REQUIRED_CHANGEABLE out. OpenCode Go's
// HTTP 402 is the same state: "Your OpenCode Go limit is used up. Use balance
// is on, but the workspace balance is empty."
const PREPAID_BALANCE_EXHAUSTED_PATTERN =
	/\busage_pricing_required\b|\bprepaid balance\b[^\n]{0,40}\b(?:used up|exhausted|depleted)\b|\bOpenCode Go limit is used up\b[^\n]*\bbalance is empty\b/i;
// Account billing ceilings: Anthropic "monthly spend limit" (#4787) and Google
// "Your project has exceeded its monthly spending cap" (#13090). The `\b` after
// `cap` keeps "spending capacity" — a throttle, not a billing ceiling — out.
const SPEND_LIMIT_PATTERN = /spend(?:ing)?[\s_-]?(?:limit|cap)\b/i;
// LiteLLM rejects a spent virtual key with HTTP 422 and either "Budget
// Exceeded" or "Budget has been exceeded!", not a quota/usage-limit phrase.
const BUDGET_EXCEEDED_PATTERN = /\bbudget(?:[\s_-]+has[\s_-]+been)?[\s_-]+exceeded\b/i;
const SUBSCRIPTION_CAP_PATTERN =
	/\b(?:subscription|plan|membership)\b[^\n]{0,80}\b(?:rate.?limits?|quota|cap)\b|\b(?:rate.?limits?|quota|cap)\b[^\n]{0,80}\b(?:subscription|plan|membership)\b/i;
const TRANSIENT_INTERVAL_RATE_LIMIT_PATTERN = /\bper\s+(?:second|minute)\b/i;

function matchesSubscriptionCapText(errorMessage: string): boolean {
	return SUBSCRIPTION_CAP_PATTERN.test(errorMessage) && !TRANSIENT_INTERVAL_RATE_LIMIT_PATTERN.test(errorMessage);
}
const OPENROUTER_DAILY_FREE_LIMIT_PATTERN = /\bfree[-_ ]models[-_ ]per[-_ ]day\b/i;
// Daily and monthly caps worded as a rate limit: Gemini's per-user quota
// answers "Rate limit exceeded for model … (tokens per month)", "You've reached
// your monthly Google AI Ultra allowance …" or "You've reached today's … limit".
// The window reopens only at its reset, so it is quota exhaustion, never a
// per-minute throttle.
const QUOTA_CAP_PATTERN =
	/\b(?:tokens|requests|usage|allowance) per (?:day|month)\b|\breached (?:today's|your monthly)\b[^\n]{0,80}\b(?:limit|allowance)\b/i;
// ClinePass subscription-window exhaustion ("clinepass limit …") and free-tier
// model caps ("free limit reached on model … try again in …") are account-local
// quota exhaustion, not per-minute rate limiting.
const CLINE_PASS_QUOTA_PATTERN = /clinepass limit|free limit reached on model/i;
// gRPC/Connect end-streams carry the status as its name (`resource_exhausted`),
// while HTTP bodies use the phrase ("resource exhausted"). Strip either form
// before classifying explicit details; an otherwise opaque status is transient
// model capacity, while quota/rate-limit/server wording remains authoritative.
const RESOURCE_EXHAUSTED_PATTERN = /resource.?exhausted/gi;
const CONCURRENT_LIMIT_PATTERN =
	// Require an actual cap signal near "concurrent". "Too many concurrent
	// requests" is itself a cap signal; bare feature rejections such as
	// "concurrent invocation is not supported" remain excluded.
	/\btoo many\s+concurren\w*\s+(?:requests?|invocations?)\b|\bconcurren\w*\b[^\n]{0,60}\b(?:limit|quota|exceed\w*|reach\w*)\b|\b(?:limit|quota|exceed\w*|reach\w*)\b[^\n]{0,60}\bconcurren\w*\b|\bconcurren[a-z]*[-_](?:[a-z]+[_-])*(?:limit|quota|exceed\w*|reach\w*)/i;
const ACCOUNT_SCOPED_403_PATTERN =
	// The bare "limit will reset" / "will reset in" phrasing also appears on
	// statusless per-minute transients ("Rate limit will reset in 30 seconds"),
	// so gate the reset-window alternative on account-specific wording (Devin's
	// "Your limit will reset in …"); the overall/account qualifiers arm above
	// already covers the rest.
	/\b(?:overall|account|organization|team|workspace)\b[^\n]{0,40}\b(?:message |request )?rate.?limit\b|\byour\b[^\n]{0,30}\b(?:limit )?will reset\b/i;
// Simplified Chinese account-quota exhaustion phrasing. Zhipu Coding Plan
// returns e.g. "429 已达到 5 小时的使用上限。您的限额将在 2026-08-06 20:06:00 重置。"
// (type=1308) when the 5h window is spent; MiniMax CN returns
// "当前已达到 Token Plan 用量上限。…" (2067); other CN providers use 额度已用完 /
// 配额已耗尽 / 余额不足. These are persistent account-local caps that must
// rotate to a sibling credential, not transient rate limits, so they are
// matched before the RATE_LIMIT_EXCEEDED branch. The 上限 arm is anchored on
// the 使用 / 用量 tokens: a rate/concurrency cap phrased as 每分钟请求数已达上限 /
// 并发请求数已达上限 / 速率达到上限 (neither token) must NOT match, or it would
// burn a healthy sibling credential as a false quota. "速率限制" is absent for
// the same reason.
const CN_QUOTA_EXHAUSTED_PATTERN =
	/(?:使用|用量).{0,30}?上限|(?:额度|配额)已?(?:用|耗)(?:完|尽)|限额.{0,30}重置|余额不足/;
// Simplified Chinese rate/concurrency caps can contain both 使用 and 上限, but
// remain transient rather than account quota exhaustion.
const CN_TRANSIENT_CAP_PATTERN =
	/速率.{0,30}上限|频率.{0,30}上限|每分钟.{0,30}上限|并发.{0,30}上限|使用.{0,30}(?:速率|频率|每分钟|并发).{0,30}上限/;
// Common Simplified Chinese throttle phrasing. Consulted by
// isOpaqueStatusBody so CN transients stay in the provider backoff lane instead
// of rotating through the opaque-429 fallback.
const CN_THROTTLE_PATTERN = /速率(?:限制|过快)|频率(?:过高|过快)|过于频繁|稍后[重再]试/;
// DashScope / Bailian (Alibaba Model Studio) reports its per-minute token
// throttle (429 Throttling.AllocationQuota, type `insufficient_quota`) with
// OpenAI-compatible billing wording — "You exceeded your current quota,
// please check your plan and billing details. … (type=insufficient_quota
// param=insufficient_quota)" — and links the error-code doc's `token-limit`
// anchor. Per that doc section the error is a transient TPM/TPS cap that
// clears within the minute window, not an account-local quota exhaustion.
// The same doc anchor also covers permanent errors such as "Free allocated
// quota exceeded", so require both the anchor and the exact throttle wording.
// The identical wording WITHOUT the anchor stays quota-exhausted (OpenAI's
// real account-quota error uses the same sentence).
const DASHSCOPE_TOKEN_LIMIT_DOC_PATTERN = /error-code[^()\s]*#token-limit/i;
const DASHSCOPE_TOKEN_LIMIT_MESSAGE_PATTERN =
	/\byou exceeded your current quota, please check your plan and billing details\b/i;
/** True for DashScope/Bailian's documented OpenAI-compatible TPM/TPS throttle. */
export function isDashScopeTokenLimitText(errorMessage: string): boolean {
	return (
		DASHSCOPE_TOKEN_LIMIT_DOC_PATTERN.test(errorMessage) && DASHSCOPE_TOKEN_LIMIT_MESSAGE_PATTERN.test(errorMessage)
	);
}

// Rolling per-minute token/request throttles (TPM/RPM). Providers report these
// with quota wording — "tpm exhausted (type=quota_exceeded_error)",
// "inference exceeds tpm/rpm limit", "RateLimitExceeded.EndpointTPMExceeded" —
// but the window self-heals within the minute, so they belong in the transient
// backoff lane, not the 30-minute credential-blocking quota lane (#13253).
// Deliberately subordinate to the account-scoped arms of
// {@link parseRateLimitReason}: a message that also carries a plan/spend/
// account-quota signal classifies there first and keeps its quota verdict.
const TPM_RPM_THROTTLE_PATTERN =
	/\b(?:tpm|rpm)\b[^\n]{0,40}\b(?:exhaust\w*|exceed\w*|limit\w*|throttl\w*|reach\w*)\b|\b(?:exhaust\w*|exceed\w*|limit\w*|throttl\w*|reach\w*)\b[^\n]{0,40}\b(?:tpm|rpm)\b|\bRateLimitExceeded\.(?:Endpoint)?(?:TPM|RPM)\w*/i;

// A 429 whose `x-ratelimit-limit-*` header reports 0 (Mistral
// `x-ratelimit-limit-req-minute: 0` for a model the plan does not cover, #19300)
// is an entitlement wall, not a window: no wait or replay can succeed. Headers
// do not survive into persisted turns, so the transport appends
// {@link formatZeroAllowanceNotice} to the message and the text classifiers
// below key on it.
const ZERO_ALLOWANCE_PATTERN = /\bx-ratelimit-limit-[a-z0-9-]+:\s*0(?![\d.])/i;

/**
 * Actionable suffix for a 429 whose `header` (an `x-ratelimit-limit-*` name)
 * reported a zero allowance. Recognized by {@link matchesUsageLimitText},
 * {@link parseRateLimitReason}, and {@link isBillingCapUsageLimit}.
 */
export function formatZeroAllowanceNotice(header: string): string {
	return `(${header}: 0 — this plan grants no allowance for the model; switch models or upgrade the plan)`;
}

const GOOGLE_RPC_ERROR_INFO_TYPE = "type.googleapis.com/google.rpc.ErrorInfo";
const GOOGLE_RPC_QUOTA_FAILURE_TYPE = "type.googleapis.com/google.rpc.QuotaFailure";
const GOOGLE_RPC_RETRY_INFO_TYPE = "type.googleapis.com/google.rpc.RetryInfo";
const LONG_RATE_LIMIT_DELAY_MS = 5 * 60 * 1000;

/** Parse an embedded JSON object from an error message. */
export function parseJsonBody(errorMessage: string): Record<string, unknown> | undefined {
	const start = errorMessage.indexOf("{");
	const end = errorMessage.lastIndexOf("}");
	if (start < 0 || end < start) return undefined;
	try {
		const parsed: unknown = JSON.parse(errorMessage.slice(start, end + 1));
		return asRecord(parsed) ?? undefined;
	} catch {
		return undefined;
	}
}

/**
 * Classify structured Google RESOURCE_EXHAUSTED bodies before consulting text.
 * Some transports prefix the JSON with an HTTP error label, so accept an
 * embedded top-level object as well as a raw JSON body.
 */
function parseGoogleRpcRateLimitReason(errorMessage: string): RateLimitReason | undefined {
	const body = parseJsonBody(errorMessage);
	const error = asRecord(body?.error);
	if (typeof error?.status !== "string" || error.status.trim().toUpperCase() !== "RESOURCE_EXHAUSTED") {
		return undefined;
	}
	if (!Array.isArray(error.details)) return undefined;

	// 1. ErrorInfo details take first precedence for terminal quota/capacity reasons,
	// while a generic RATE_LIMIT_EXCEEDED is held until QuotaFailure is checked so a
	// co-reported daily cap or zero-entitlement violation still rotates credentials.
	let sawGenericRateLimitInfo = false;
	for (const value of error.details) {
		const detail = asRecord(value);
		if (detail?.["@type"] !== GOOGLE_RPC_ERROR_INFO_TYPE || typeof detail.reason !== "string") continue;
		const reason = detail.reason.trim().toUpperCase();
		switch (reason) {
			case "MODEL_CAPACITY_EXHAUSTED":
			case "MODEL_CAPACITY_EXCEEDED":
				return "MODEL_CAPACITY_EXHAUSTED";
			case "QUOTA_EXHAUSTED":
				return "QUOTA_EXHAUSTED";
			case "INSUFFICIENT_G1_CREDITS_BALANCE":
				// Keep Google's specific credit-balance reason available to logs
				// and callers while treating it as credential-rotatable below.
				return "INSUFFICIENT_G1_CREDITS_BALANCE";
			case "RATE_LIMIT_EXCEEDED":
				sawGenericRateLimitInfo = true;
				break;
		}
	}

	// 2. QuotaFailure details take second precedence.
	// Inspect all violations before returning a short-window transient verdict so
	// any daily cap or zero-entitlement quotaValue ("0") dominates.
	let sawShortWindowViolation = false;
	for (const value of error.details) {
		const detail = asRecord(value);
		if (detail?.["@type"] !== GOOGLE_RPC_QUOTA_FAILURE_TYPE || !Array.isArray(detail.violations)) continue;
		for (const v of detail.violations) {
			const violation = asRecord(v);
			const quotaValue = violation?.quotaValue;
			if (
				(typeof quotaValue === "string" || typeof quotaValue === "number") &&
				/^\s*0+(?:\.0+)?\s*$/.test(String(quotaValue))
			) {
				return "QUOTA_EXHAUSTED";
			}
			const quotaId = typeof violation?.quotaId === "string" ? violation.quotaId.toLowerCase() : "";
			const quotaMetric = typeof violation?.quotaMetric === "string" ? violation.quotaMetric.toLowerCase() : "";
			const combined = `${quotaId} ${quotaMetric}`;
			if (combined.includes("perday") || combined.includes("daily") || combined.includes("per_day")) {
				return "QUOTA_EXHAUSTED";
			}
			if (
				combined.includes("perminute") ||
				combined.includes("per_minute") ||
				combined.includes("persecond") ||
				combined.includes("per_second") ||
				combined.includes("per100seconds") ||
				combined.includes("per_100_seconds")
			) {
				sawShortWindowViolation = true;
			}
		}
	}
	if (sawShortWindowViolation || sawGenericRateLimitInfo) {
		const retryDelayMs = extractRetryHint(undefined, errorMessage);
		return retryDelayMs !== undefined && retryDelayMs >= LONG_RATE_LIMIT_DELAY_MS
			? "QUOTA_EXHAUSTED"
			: "RATE_LIMIT_EXCEEDED";
	}

	// 3. Standalone RetryInfo when neither ErrorInfo nor QuotaFailure returned a verdict
	for (const value of error.details) {
		const detail = asRecord(value);
		if (detail?.["@type"] !== GOOGLE_RPC_RETRY_INFO_TYPE) continue;
		const retryDelayMs = extractRetryHint(undefined, errorMessage);
		if (retryDelayMs !== undefined) {
			return retryDelayMs >= LONG_RATE_LIMIT_DELAY_MS ? "QUOTA_EXHAUSTED" : "RATE_LIMIT_EXCEEDED";
		}
	}

	return undefined;
}

function isQuotaExhaustedReason(reason: RateLimitReason): boolean {
	return reason === "QUOTA_EXHAUSTED" || reason === "INSUFFICIENT_G1_CREDITS_BALANCE";
}

/**
 * Classify a rate-limit error message into a reason category.
 * Priority order: explicit details in a resource-exhausted error > QUOTA
 * (zero allowance) > CN quota > DASHSCOPE_TOKEN_LIMIT (TPM/TPS
 * throttle) > CONCURRENT_LIMIT > MODEL_CAPACITY > QUOTA (account) > RATE_LIMIT
 * (including TPM/RPM rolling windows) > QUOTA (generic) > SERVER_ERROR > bare
 * resource-exhausted > UNKNOWN.
 *
 * Bare "resource exhausted" / "resource_exhausted" maps to MODEL_CAPACITY (transient, short wait).
 * Explicit details such as "quota exceeded" retain their normal classification.
 */
export function parseRateLimitReason(errorMessage: string): RateLimitReason {
	const structuredReason = parseGoogleRpcRateLimitReason(errorMessage);
	if (structuredReason !== undefined) return structuredReason;
	const hasConcurrencyAdmission = isConcurrencyAdmissionText(errorMessage);
	const concurrencyMessage = hasConcurrencyAdmission ? stripConcurrencyAdmissionNotice(errorMessage) : errorMessage;
	const lowerWithStatus = errorMessage.toLowerCase();
	const lower = lowerWithStatus.replace(RESOURCE_EXHAUSTED_PATTERN, "");
	const hasResourceExhaustedStatus = lower !== lowerWithStatus;

	// A zero-allowance notice is a quota state, though its "Rate limit exceeded"
	// body would otherwise land in RATE_LIMIT_EXCEEDED below.
	if (ZERO_ALLOWANCE_PATTERN.test(errorMessage)) {
		return "QUOTA_EXHAUSTED";
	}

	// Simplified Chinese quota-exhaustion phrasing (Zhipu Coding Plan and other
	// CN providers). Must precede the MODEL_CAPACITY / RATE_LIMIT branches so an
	// account-local cap rotates instead of backing off as a transient.
	if (CN_QUOTA_EXHAUSTED_PATTERN.test(errorMessage) && !CN_TRANSIENT_CAP_PATTERN.test(errorMessage)) {
		return "QUOTA_EXHAUSTED";
	}

	// DashScope/Bailian TPM/TPS throttle: billing-worded like OpenAI's account
	// quota, but the doc anchor marks it a per-minute token cap that clears on
	// its own — short backoff on the same credential, never rotation/block.
	if (isDashScopeTokenLimitText(errorMessage)) {
		return "RATE_LIMIT_EXCEEDED";
	}

	if (CONCURRENT_LIMIT_PATTERN.test(concurrencyMessage)) {
		return "CONCURRENT_LIMIT";
	}

	if (lower.includes("capacity") || lower.includes("overloaded") || lower.includes("529") || lower.includes("503")) {
		return "MODEL_CAPACITY_EXHAUSTED";
	}

	if (ACCOUNT_RATE_LIMIT_PATTERN.test(errorMessage)) {
		return "QUOTA_EXHAUSTED";
	}

	if (SPEND_LIMIT_PATTERN.test(errorMessage)) {
		return "QUOTA_EXHAUSTED";
	}

	if (BUDGET_EXCEEDED_PATTERN.test(errorMessage)) {
		return "QUOTA_EXHAUSTED";
	}

	if (matchesSubscriptionCapText(errorMessage)) {
		return "QUOTA_EXHAUSTED";
	}

	if (OPENROUTER_DAILY_FREE_LIMIT_PATTERN.test(errorMessage)) {
		return "QUOTA_EXHAUSTED";
	}

	if (QUOTA_CAP_PATTERN.test(errorMessage)) {
		return "QUOTA_EXHAUSTED";
	}

	if (CLINE_PASS_QUOTA_PATTERN.test(errorMessage)) {
		return "QUOTA_EXHAUSTED";
	}

	if (ANTHROPIC_CREDITS_REQUIRED_PATTERN.test(errorMessage)) {
		return "QUOTA_EXHAUSTED";
	}

	if (PREPAID_BALANCE_EXHAUSTED_PATTERN.test(errorMessage)) {
		return "QUOTA_EXHAUSTED";
	}

	if (
		!hasConcurrencyAdmission &&
		(lower.includes("per minute") ||
			lower.includes("rate limit") ||
			lower.includes("too many requests") ||
			lower.includes("presque") ||
			TPM_RPM_THROTTLE_PATTERN.test(errorMessage))
	) {
		return "RATE_LIMIT_EXCEEDED";
	}

	if (
		lower.includes("exhausted") ||
		lower.includes("quota") ||
		lower.includes("usage limit") ||
		// xAI SuperGrok: HTTP 403 "run out of credits" / spending-limit is an
		// account-local cap — rotate, don't treat as auth failure.
		lower.includes("run out of credits") ||
		lower.includes("out of credits") ||
		lower.includes("spending-limit") ||
		lower.includes("spending limit") ||
		lower.includes("access_terminated_error") ||
		INSUFFICIENT_BALANCE_PATTERN.test(errorMessage) ||
		CREDITS_EXHAUSTED_PATTERN.test(errorMessage)
	) {
		return "QUOTA_EXHAUSTED";
	}

	// The admission marker is a transient concurrency gauge, but explicit
	// quota/billing wording (handled above) is authoritative.
	if (hasConcurrencyAdmission) {
		// `usage_limit_reached` and friends are usage-limit signals even when the
		// generic quota arm's space-separated phrases do not match.
		if (USAGE_LIMIT_PATTERN.test(errorMessage)) return "QUOTA_EXHAUSTED";
		return "CONCURRENT_LIMIT";
	}

	if (lower.includes("500") || lower.includes("internal error") || lower.includes("internal server error")) {
		return "SERVER_ERROR";
	}

	if (hasResourceExhaustedStatus) {
		return "MODEL_CAPACITY_EXHAUSTED";
	}

	return "UNKNOWN";
}
/**
 * True for a marker-bearing 429 that is not an explicit account/quota/billing
 * state, a prompt-policy refusal, or a zero-allowance plan wall. Explicit
 * verdicts stay authoritative even when the admission marker is present.
 *
 * Callers check the admission marker before calling this. An opaque 429 whose
 * header carried the marker is no longer opaque after error capture appends the
 * admission notice, so it is bounded like any other marker-bearing 429; an
 * unmarked opaque 429 never reaches this helper.
 *
 * Classification ignores the trailing `retry-after-ms=` hint that
 * {@link appendRetryAfterHint} persists into error text: a hint is timing, not
 * evidence about whether the underlying body is opaque or quota-worded.
 */
function isTransient429Cause(status: number | undefined, cause: string | undefined): boolean {
	if (status !== 429 || cause === undefined || cause.length === 0) return false;
	if (isPromptPolicyRefusal(cause)) return false;
	if (isUsageLimitOutcome(status, cause)) return false;
	if (isBillingCapUsageLimit(status, cause)) return false;
	return true;
}

/**
 * Bound a gateway concurrency-admission 429's provider hint at the 5s
 * concurrency backoff. Only the `max_parallel_requests` marker is bounded:
 * a gateway may report its limiter/accounting window as `Retry-After` even
 * though the slot frees as soon as an in-flight request settles. Other
 * providers' 429 hints, explicit quota/billing/opaque 429s without the marker,
 * and prompt-policy refusals are returned unchanged. A `0` hint is a retry-now
 * signal and stays `0`.
 */
export function capTransient429RetryHint(
	status: number | undefined,
	message: string | undefined,
	hintMs: number | undefined,
): number | undefined {
	if (hintMs === undefined || hintMs <= 0 || message === undefined || status !== 429) return hintMs;
	if (!isConcurrencyAdmissionText(message)) return hintMs;
	const cause = stripRetryAfterHint(message);
	if (!isConcurrencyAdmissionText(cause)) return hintMs;
	if (!isTransient429Cause(status, cause)) return hintMs;
	return Math.min(hintMs, CONCURRENT_LIMIT_BACKOFF_MS);
}

/**
 * Resolve a failed turn's provider retry hint: explicit usage/quota failures
 * (including structurally classified ones with generic text) keep their
 * provider timing, while transient 429s go through the shared marker cap.
 */
export function capRetryHintUnlessUsageLimit(
	status: number | undefined,
	message: string | undefined,
	hintMs: number | undefined,
	usageLimit = false,
): number | undefined {
	return usageLimit ? hintMs : capTransient429RetryHint(status, message, hintMs);
}
/**
 * Calculate backoff delay in ms for a given rate limit reason.
 * MODEL_CAPACITY gets jitter to prevent thundering herd.
 */
export function calculateRateLimitBackoffMs(reason: RateLimitReason): number {
	switch (reason) {
		case "INSUFFICIENT_G1_CREDITS_BALANCE":
		case "QUOTA_EXHAUSTED":
			return QUOTA_EXHAUSTED_BACKOFF_MS;
		case "RATE_LIMIT_EXCEEDED":
			return RATE_LIMIT_EXCEEDED_BACKOFF_MS;
		case "CONCURRENT_LIMIT":
			return CONCURRENT_LIMIT_BACKOFF_MS;
		case "MODEL_CAPACITY_EXHAUSTED":
			return MODEL_CAPACITY_BASE_MS + Math.random() * MODEL_CAPACITY_JITTER_MS;
		case "SERVER_ERROR":
			return SERVER_ERROR_BACKOFF_MS;
		default:
			return QUOTA_EXHAUSTED_BACKOFF_MS; // conservative default
	}
}

/**
 * Detect usage/quota limit errors in error messages (persistent, requires credential switch).
 * `(daily|weekly) usage quota has been exhausted` matches any provider, Devin's account allowance
 * refusal included. Devin's weekly form names no reset time ("Your weekly usage quota has been
 * exhausted. Visit … to purchase on-demand usage"), so this phrase is all that marks it; the window
 * word keeps a per-minute throttle phrased the same way out. With no usage report, the session
 * retry path blocks a spent weekly login only for the default `QUOTA_EXHAUSTED` backoff (30 min),
 * so it costs one refused request per backoff window until the weekly reset.
 */
const USAGE_LIMIT_PATTERN =
	/usage.?limit|usage_limit_reached|usage_not_included|limit_reached|quota.?(?:exceeded|reached|insufficient)|额度不足|额度耗尽|resource.?exhausted|(?:daily|weekly) usage quota has been exhausted|insufficient.?(?:balance|quota)|balance.?exhausted|run out of credits|out of credits|out of (?:extra )?usage|spending[- _]?limit|personal-team-blocked|clinepass limit|free limit reached on model|access_terminated_error/i;

/**
 * HTTP status codes that, absent richer body classification, represent an
 * account-local usage cap rather than a bad credential or a transient blip.
 * HTTP 402 Payment Required represents an account-billing cap (xAI
 * Grok Build "usage balance exhausted", DeepSeek "Insufficient Balance",
 * OpenCode Go "Insufficient account funds", OpenRouter credit exhaustion)
 * when opaque, payment/deactivation/balance/funds/billing-error-worded, or
 * QUOTA_EXHAUSTED/CONCURRENT_LIMIT. Informative non-quota 402s (e.g.
 * endpoint subscription requirements) remain non-usage-limits. Always combine
 * with {@link isUsageLimitOutcome} when a message is available.
 */
export function isUsageLimitStatus(status: number | undefined): boolean {
	return status === 429 || status === 402;
}
// Vercel AI Gateway answers 402 "A positive credit balance is required" with no
// quota marker, so it is a billing cap like the rest.
const STATUS_402_QUOTA_PATTERN =
	/\b(?:payment(?:\s+is)?[-_.\s]*required|deactivated_workspace|insufficient.?(?:balance|credits?|account.?funds)|requires?\s+more\s+credits|billing[-_.\s]*(?:verification|error|issue)|can only afford|positive\s+credit\s+balance\s+(?:is\s+)?required)\b/i;

// Machine fields survive provider parsing even when the human detail is generic.
const BILLING_ERROR_CODE_PATTERN = /^billing_(?:error|not_configured)$/i;
const BILLING_ERROR_FIELD_PATTERN = /\b(?:type|code|param)=billing_(?:error|not_configured)(?=[\s)]|$)/i;

export function is402BillingCapBody(message: string | undefined): boolean {
	if (message === undefined || isOpaqueStatusBody(message)) return true;
	if (BILLING_ERROR_CODE_PATTERN.test(message) || BILLING_ERROR_FIELD_PATTERN.test(message)) return true;
	const body = parseJsonBody(message);
	const error = asRecord(body?.error) ?? body;
	if (
		[error?.type, error?.code, error?.param].some(
			value => typeof value === "string" && BILLING_ERROR_CODE_PATTERN.test(value),
		)
	) {
		return true;
	}
	if (STATUS_402_QUOTA_PATTERN.test(message)) return true;
	const reason = parseRateLimitReason(message);
	return isQuotaExhaustedReason(reason) || reason === "CONCURRENT_LIMIT";
}

// Billing-cap wording: the account is out of money the user must add, as
// opposed to a quota window that reopens on a clock. LithosAI answers
// `402 the organization is out of credit, add more to continue
// (type=insufficient_quota …)`; the rest are the same state on other
// providers (DeepSeek "Insufficient Balance", OpenRouter credits, spend
// ceilings, ChatGPT-style "out of credits").
const OUT_OF_CREDIT_PATTERN = /\bout of credit|\badd (?:more )?credit|\btop ?up\b/i;

// OpenRouter 402 "This request would exceed your available credits given your
// current in-flight requests. Retry after in-flight requests settle, or add
// credits." The balance is reserved by the account's own running requests and
// frees as they finish, so the stated `retry-after-ms` window can clear it.
const IN_FLIGHT_CREDIT_RESERVATION_PATTERN = /\bin-flight requests\b/i;

/**
 * Whether a usage-limit failure is a *billing* cap rather than a window that
 * reopens on a clock: an out-of-credit balance (402), a spent prepaid
 * balance, a credits wall, a spend ceiling, or a plan with a zero
 * `x-ratelimit-limit-*` allowance for the model. Topping up, upgrading, or
 * switching models clears it; waiting never does, so the retry loop must
 * surface the error instead of sleeping the QUOTA_EXHAUSTED heuristic
 * (30 min) — a `retry.maxDelayMs` at or above that heuristic would otherwise
 * hold the session through the whole sleep while the user has no way to retry
 * by hand.
 *
 * A DashScope/Bailian per-minute token throttle, a concurrency cap, and an
 * in-flight credit reservation wear quota wording but are transient slots, so
 * they stay out.
 */
export function isBillingCapUsageLimit(status: number | undefined, message: string | undefined): boolean {
	if (message === undefined) return false;
	const reason = parseRateLimitReason(message);
	if (reason === "CONCURRENT_LIMIT" && status !== 402) return false;
	if (isDashScopeTokenLimitText(message) || IN_FLIGHT_CREDIT_RESERVATION_PATTERN.test(message)) return false;
	if (status === 402) return is402BillingCapBody(message);
	return (
		reason === "INSUFFICIENT_G1_CREDITS_BALANCE" ||
		OUT_OF_CREDIT_PATTERN.test(message) ||
		INSUFFICIENT_BALANCE_PATTERN.test(message) ||
		CREDITS_EXHAUSTED_PATTERN.test(message) ||
		PREPAID_BALANCE_EXHAUSTED_PATTERN.test(message) ||
		SPEND_LIMIT_PATTERN.test(message) ||
		ANTHROPIC_CREDITS_REQUIRED_PATTERN.test(message) ||
		/\binsufficient_quota\b/i.test(message) ||
		ZERO_ALLOWANCE_PATTERN.test(message)
	);
}

/**
 * Returns true for failures that should burn one credential and rotate to a
 * sibling account. Decision tree:
 *
 *  1. Body matches {@link isUsageLimitError} (Codex `usage_limit_reached`,
 *     Anthropic account rate-limit, Google `resource_exhausted`, OpenAI
 *     `insufficient_quota`, …) → rotate.
 *  2. Status is not a usage-limit status (429/402) → backoff (caller's domain).
 *  3. Body is absent or {@link isOpaqueStatusBody opaque} (just the status,
 *     empty JSON, HTTP framing only) → rotate conservatively: the server
 *     gave us nothing else to go on.
 *  4. Body has content → defer to {@link parseRateLimitReason}. `QUOTA_EXHAUSTED`
 *     rotates; for a 402 status a `CONCURRENT_LIMIT` body also rotates (the cap
 *     is concurrent-worded but the status is an exhausted billing cap).
 *     `RATE_LIMIT_EXCEEDED` (`Too many requests`, per-minute caps),
 *     `MODEL_CAPACITY_EXHAUSTED` (`Service overloaded`), `SERVER_ERROR`, and
 *     `UNKNOWN` (e.g. "A subscription is required for this endpoint" or
 *     "Please retry in 5s") stay in the provider's own backoff / failure
 *     layer so transient or non-quota responses don't burn sibling credentials.
 */
export function isUsageLimitOutcome(status: number | undefined, message: string | undefined): boolean {
	const structuredReason = message ? parseGoogleRpcRateLimitReason(message) : undefined;
	if (structuredReason !== undefined) return isQuotaExhaustedReason(structuredReason);
	if (isConcurrencyCapExclusion(status, message)) return false;
	if (message && matchesUsageLimitText(message)) return true;
	// A 403 is normally an auth failure, but several providers deliver an
	// account-scoped cap with it (Devin/Codeium Connect `permission_denied`,
	// GitHub Copilot). Devin's end-of-stream Connect trailer carries no HTTP
	// status at all (it arrives as a `permission_denied` ValidationError), so
	// accept an undefined status too — but only when the body names a cap that
	// resets, never on a bare 403, which stays an auth failure.
	if ((status === 403 || status === undefined) && message && isAccountScopedCapText(message)) return true;
	if (status === 402 && is402BillingCapBody(message)) return true;
	if (!isUsageLimitStatus(status)) return false;
	if (!message || isOpaqueStatusBody(message)) return true;
	const reason = parseRateLimitReason(message);
	return isQuotaExhaustedReason(reason);
}
/**
 * A usage-limit status body is opaque when it carries no signal beyond the
 * status itself — empty, whitespace-only, the status digits with HTTP/JSON
 * framing, or generic punctuation. Anything else (retry hints, capacity
 * wording, error descriptions) is informative enough to defer to the
 * classifier.
 */
export function isOpaqueStatusBody(message: string): boolean {
	const cleaned = message
		// The `<provider> request failed:` prefix finalize() puts on a blank body.
		.replace(/^\S+ request failed:/, "")
		.replace(/\b(?:429|402)\b/g, "")
		.replace(/\b(?:http|https|status|error|code|response|message)\b/gi, "")
		.replace(/\(?\bno body\b\)?/gi, "");
	// A body is informative when the text classifier can act on it. Any Latin
	// word or Simplified Chinese phrasing the classifier recognizes (quota
	// exhaustion or a throttle) defers to parseRateLimitReason; a body that
	// is only status digits / HTTP framing is opaque and rotates conservatively.
	// A Han-only body the classifier cannot interpret (e.g. Japanese Kanji
	// quota text, since Japanese is out of scope) must stay opaque so the
	// opaque-429 fallback still rotates. This keeps the exception scoped to
	// text we actually classify, rather than to any Han ideograph.
	return (
		!/[a-z\d]{3,}/i.test(cleaned) &&
		!CN_QUOTA_EXHAUSTED_PATTERN.test(cleaned) &&
		!CN_TRANSIENT_CAP_PATTERN.test(cleaned) &&
		!CN_THROTTLE_PATTERN.test(cleaned)
	);
}

/**
 * Internal text matcher for usage/quota-limit phrasing. NOT part of the public
 * API — callers classify through {@link import("./flags").isUsageLimit} (the
 * flag accessor). `flags.ts` consumes this to populate `Flag.UsageLimit`, and
 * {@link isUsageLimitOutcome} uses it for the account-rotation decision.
 */
export function matchesUsageLimitText(errorMessage: string): boolean {
	const structuredReason = parseGoogleRpcRateLimitReason(errorMessage);
	if (structuredReason !== undefined) return isQuotaExhaustedReason(structuredReason);
	if (isDashScopeTokenLimitText(errorMessage)) return false;
	// Rolling TPM/RPM windows self-heal, so they never rotate a credential. The
	// reason re-check is the precedence guard: an account-scoped cap that merely
	// quotes a TPM number resolves to QUOTA_EXHAUSTED earlier in that ladder and
	// keeps its usage-limit verdict.
	if (TPM_RPM_THROTTLE_PATTERN.test(errorMessage) && parseRateLimitReason(errorMessage) === "RATE_LIMIT_EXCEEDED") {
		return false;
	}
	return (
		USAGE_LIMIT_PATTERN.test(errorMessage) ||
		ANTHROPIC_CREDITS_REQUIRED_PATTERN.test(errorMessage) ||
		PREPAID_BALANCE_EXHAUSTED_PATTERN.test(errorMessage) ||
		CREDITS_EXHAUSTED_PATTERN.test(errorMessage) ||
		(CN_QUOTA_EXHAUSTED_PATTERN.test(errorMessage) && !CN_TRANSIENT_CAP_PATTERN.test(errorMessage)) ||
		BUDGET_EXCEEDED_PATTERN.test(errorMessage) ||
		SPEND_LIMIT_PATTERN.test(errorMessage) ||
		ACCOUNT_RATE_LIMIT_PATTERN.test(errorMessage) ||
		matchesSubscriptionCapText(errorMessage) ||
		OPENROUTER_DAILY_FREE_LIMIT_PATTERN.test(errorMessage) ||
		QUOTA_CAP_PATTERN.test(errorMessage) ||
		ZERO_ALLOWANCE_PATTERN.test(errorMessage)
	);
}

/**
 * Account-scoped cap phrasing delivered on a 403 (or a statusless Connect
 * trailer): "Reached overall message rate limit", "Your limit will reset in …".
 * Kept separate from {@link matchesUsageLimitText} because the bare wording is
 * ambiguous without the 403 / statusless-account context; consumed by both
 * {@link isUsageLimitOutcome} (rotation decision) and `flags.ts` (Flag.UsageLimit).
 */
export function isAccountScopedCapText(message: string): boolean {
	return ACCOUNT_SCOPED_403_PATTERN.test(message);
}

// A limit the provider states for the requested model alone. Devin answers
// "You have reached the rate limit for this model. Please try again later or
// switch to a different model. Your limit will reset in 20 hours" while the
// account's quota is untouched and its other models still serve. Its "Reached
// free model rate limit. Please switch to a different model." stays
// account-wide: Devin does not say whether that cap is per model or pooled
// across every free model on the login, and model-scoping a pooled cap would
// cost one refused request per free model before rotation settles. Only wording
// that names "this model" is model-scoped.
const MODEL_SCOPED_LIMIT_PATTERN = /\blimit for this model\b/i;

/**
 * Whether a usage-limit refusal's text names only the requested model. For
 * providers that state a per-model cap only in prose (Devin), which then
 * {@link markModelScopedLimit} the error they raise.
 */
export function isModelScopedLimitText(message: string): boolean {
	return MODEL_SCOPED_LIMIT_PATTERN.test(message);
}

/**
 * Marks `error` as a usage limit the provider stated for the requested model
 * alone (a per-model quota pool), so credential bookkeeping blocks only that
 * model and the credential's other models keep serving. Providers mark the
 * error they raise; `finalize` carries the mark to
 * `AssistantMessage.errorModelScoped`.
 */
export function markModelScopedLimit<E extends object>(error: E): E {
	Object.defineProperty(error, "errorModelScoped", { value: true, enumerable: false, configurable: true });
	return error;
}

/**
 * Whether `failure` (a raised error or a failed `AssistantMessage`) is a usage
 * limit scoped to its model; see {@link markModelScopedLimit}.
 */
export function isModelScopedLimit(failure: unknown): boolean {
	return (
		typeof failure === "object" &&
		failure !== null &&
		"errorModelScoped" in failure &&
		failure.errorModelScoped === true
	);
}

/**
 * A concurrency cap on a non-billing status is shed-and-backoff, not
 * credential-rotatable. This mirrors the exclusion in {@link isUsageLimitOutcome}
 * for the 403 auth-retry entry points. A 402 remains an account-billing cap.
 */
export function isConcurrencyCapExclusion(status: number | undefined, message: string | undefined): boolean {
	return message !== undefined && parseRateLimitReason(message) === "CONCURRENT_LIMIT" && status !== 402;
}
