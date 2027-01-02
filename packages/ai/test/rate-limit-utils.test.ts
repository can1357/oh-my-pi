import { describe, expect, it } from "bun:test";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { classify, Flag, is, isUsageLimit, retriable } from "@oh-my-pi/pi-ai/error/flags";
import {
	calculateRateLimitBackoffMs,
	is402BillingCapBody,
	isBillingCapUsageLimit,
	isConcurrencyCapExclusion,
	isModelScopedLimitText,
	isOpaqueStatusBody,
	isUsageLimitOutcome,
	isUsageLimitStatus,
	matchesUsageLimitText,
	parseRateLimitReason,
} from "@oh-my-pi/pi-ai/error/rate-limit";
import { streamGoogle } from "@oh-my-pi/pi-ai/providers/google";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { formatConcurrencyAdmissionNotice } from "../src/utils/concurrency-admission";

// MiniMax CN Token Plan exhaustion (2067): phrased 用量上限, not 使用上限 like Zhipu.
const MINIMAX_CN =
	'{"type":"error","error":{"type":"rate_limit_error","message":"当前已达到 Token Plan 用量上限。为避免调用中断，请升级 Token Plan 套餐，或购买积分补充用量并开启积分自动消耗。 (2067)"}}';
// Zhipu Coding Plan 5h window (type=1308).
const ZHIPU =
	"429 已达到 5 小时的使用上限。您的限额将在 2026-08-06 20:06:00 重置。\n已达到 5 小时的使用上限。您的限额将在 2026-08-06 20:06:00 重置。 (type=1308)";
const CN_QUOTA = [
	ZHIPU,
	"已达到 5 小时的使用上限",
	"您的限额将在 2026-08-06 20:06:00 重置",
	"今日使用量已达上限，请明天再试",
	"额度已用完，请充值",
	"配额已用尽",
	"账户余额不足",
];
// 速率/频率/并发 caps without the 使用 token are throttles, not quota.
const CN_THROTTLE = ["429 已达到速率限制", "请求过于频繁，请稍后重试", "API 使用频率已达上限"];
// Bailian TPM throttle: OpenAI billing wording, but the doc's #token-limit anchor marks it transient.
const DASHSCOPE_THROTTLE =
	"429 You exceeded your current quota, please check your plan and billing details. For details, see: https://help.aliyun.com/zh/model-studio/error-code#token-limit\nYou exceeded your current quota, please check your plan and billing details. For details, see: https://help.aliyun.com/zh/model-studio/error-code#token-limit (type=insufficient_quota param=insufficient_quota)";
const OPENAI_QUOTA =
	"429 You exceeded your current quota, please check your plan and billing details. For details, see: https://platform.openai.com/account/usage (type=insufficient_quota)";
const DASHSCOPE_FREE_QUOTA =
	"429 Free allocated quota exceeded. For details, see: https://help.aliyun.com/zh/model-studio/error-code#token-limit (type=insufficient_quota)";
// #13253: a rolling TPM throttle with quota wording must not become a 30-min block.
const TPM_EXHAUSTED =
	"429 tpm exhausted\ntpm exhausted (type=quota_exceeded_error param=8)\ntpm exhausted (type=quota_exceeded_error param=8) (type=quota_exceeded_error)";
const PLAN_QUOTA_TPM = "429 Your plan quota is exhausted; the plan TPM is 1000 (type=quota_exceeded_error)";
const anthropicRateLimit = (message: string) =>
	`429 {"type":"error","error":{"type":"rate_limit_error","message":"${message}"}}`;
const ACCOUNT_RATE_LIMIT = anthropicRateLimit(
	"This request would exceed your account's rate limit. Please try again later.",
);
// #4787: Anthropic monthly spend cap.
const MONTHLY_SPEND = anthropicRateLimit(
	"This request would exceed your account's monthly spend limit. Please try again later.",
);
const CREDITS_REQUIRED =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"Usage credits are required for this model.","details":{"error_code":"credits_required","model":"claude-fable-5"}}}';
const OPENCODE_BALANCE = "401 Insufficient balance. Manage your billing here: https://opencode.ai/workspace/demo";
const OPENCODE_GO_WINDOW =
	"429 5-hour usage limit reached. Resets in 2hr 15min. To continue using this model now, enable usage from your available balance: https://opencode.ai/workspace/wrk_1/go";
const OPENCODE_GO_EMPTY_BALANCE =
	"402 Your OpenCode Go limit is used up. Use balance is on, but the workspace balance is empty. (type=invalid_request_error)";
const OPENCODE_GO_EMPTY_BALANCE_JSON =
	'402 {"error":{"message":"Your OpenCode Go limit is used up. Use balance is on, but the workspace balance is empty.","type":"invalid_request_error"}}';
const XAI_CREDITS =
	"403 You have run out of credits or need a Grok subscription. Add credits at https://grok.com/?_s=usage or upgrade at https://grok.com/supergrok. (type=personal-team-blocked:spending-limit)";
const CLAUDE_EXTRA_USAGE =
	'400 {"type":"error","error":{"type":"invalid_request_error","message":"You\'re out of extra usage. Add more at claude.ai/settings/usage and keep going."}}';
const SUBSCRIPTION_QUOTA_CN = "403 订阅额度不足或未配置订阅: subscription quota insufficient, need=14447";
const CURSOR_PREPAID =
	"Cursor USAGE_PRICING_REQUIRED: Your prepaid balance is used up: Add funds or enable auto top-up in your billing settings to keep going.";
const SUBSCRIPTION_CAP =
	"429 You've exceeded your subscription rate limits. Upgrade, or try again later. You can view your usage at https://api.synthetic.new/usage";
const PLAN_PER_MINUTE = "429 Your plan has a rate limit of 60 requests per minute";
const OPENROUTER_INFLIGHT =
	"402 This request would exceed your available credits given your current in-flight requests. Retry after in-flight requests settle, or add credits. retry-after-ms=120000";
// Devin's Connect trailers carry no HTTP status.
const DEVIN_TRAILER =
	"Devin stream error permission_denied: Reached overall message rate limit. Please try again later. Your limit will reset in 13 minutes.";
const DEVIN_WEEKLY =
	"Devin stream error failed_precondition: Your weekly usage quota has been exhausted. Visit https://app.devin.ai/settings/usage to purchase on-demand usage or turn on auto-reload.";
const DEVIN_DAILY = "Devin stream error failed_precondition: Your daily usage quota has been exhausted.";
const DEVIN_LIKE_PER_MINUTE = "Usage quota has been exhausted for this per minute window. Please retry in 30 seconds.";
const MUSE_BILLING =
	"Billing verification failed. Billing Issue. To use this API key, your team needs to resolve a billing issue first. (type=billing_error param=billing_not_configured)";
const KIMI_TERMINATED =
	'{"error":{"message":"You\'ve reached your monthly usage limit for this billing cycle. Your quota will be refreshed in the next cycle. To continue now, purchase extra usage or upgrade your plan: https://www.kimi.com/membership/subscription?tab=quota","type":"access_terminated_error"}}';
const KIMI_TERMINATED_BARE = '{"error":{"type":"access_terminated_error"}}';
// Vertex concurrency cap worded as quota: CONCURRENT_LIMIT takes precedence (no rotation).
const VERTEX_CONCURRENT = "Online prediction concurrent requests quota exceeded";
const CONCURRENT_REACHED = "concurrent requests limit reached";
const SUBSCRIPTION_REQUIRED = "A subscription is required for this endpoint";
const CREDIT_BALANCE_REQUIRED = "A positive credit balance is required";
const OPAQUE_402_BODIES = [
	"usage_limit_reached",
	"resource_exhausted",
	"usage_not_included",
	"limit_reached",
	"personal-team-blocked",
];

const withStatus = (message: string, status: number) => Object.assign(new Error(message), { status });
const http = (message: string, status: number, code?: string) => new ProviderHttpError(message, status, { code });

interface GoogleRpcOptions {
	reason?: string;
	retryDelay?: string;
	message?: string;
	quotaResetDelay?: string;
	violations?: Array<{ quotaId: string; quotaMetric: string; quotaValue?: string }>;
}

/** A Google RESOURCE_EXHAUSTED body with optional ErrorInfo, QuotaFailure and RetryInfo details. */
function googleRpc429({
	reason,
	retryDelay,
	message = "Resource has been exhausted (e.g. check quota).",
	quotaResetDelay,
	violations,
}: GoogleRpcOptions) {
	const details: Array<Record<string, unknown>> = [];
	if (reason) {
		details.push({
			"@type": "type.googleapis.com/google.rpc.ErrorInfo",
			reason,
			domain: "generativelanguage.googleapis.com",
			...(quotaResetDelay === undefined ? {} : { metadata: { quotaResetDelay } }),
		});
	}
	if (violations) details.push({ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations });
	if (retryDelay) details.push({ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay });
	return { error: { code: 429, message, status: "RESOURCE_EXHAUSTED", details } };
}
const googleError = (options: GoogleRpcOptions) => `Google API error (429): ${JSON.stringify(googleRpc429(options))}`;
const perMinute = {
	quotaId: "GenerateContentRequestsPerMinutePerProjectPerModel",
	quotaMetric: "Generate Content API requests",
};
const perDay = { quotaId: "GenerateContentRequestsPerDayPerProject", quotaMetric: "Generate Content API requests" };

const googleModel: Model<"google-generative-ai"> = buildModel({
	id: "gemini-3-flash",
	name: "Gemini 3 Flash",
	api: "google-generative-ai",
	provider: "google",
	baseUrl: "https://generativelanguage.example/v1beta",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 32_000,
});

function runGoogle(response: () => Response) {
	const fetch: FetchImpl = Object.assign(async () => response(), { preconnect: globalThis.fetch.preconnect });
	return streamGoogle(
		googleModel,
		{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
		{ apiKey: "test-key", fetch },
	).result();
}

describe("parseRateLimitReason", () => {
	it.each([
		["Google API error (429): Quota exceeded for aiplatform.googleapis.com", "QUOTA_EXHAUSTED"],
		// ClinePass windows and Cline free-tier caps are account-local quota.
		["clinepass limit reached for this window. please try again later.", "QUOTA_EXHAUSTED"],
		["free limit reached on model deepseek/deepseek-v4-flash. try again in 42 minutes", "QUOTA_EXHAUSTED"],
		// "check quota" is a daily limit; only the literal gRPC phrase is capacity.
		["Google API error (429): Resource has been exhausted (e.g. check quota).", "QUOTA_EXHAUSTED"],
		["resource exhausted", "MODEL_CAPACITY_EXHAUSTED"],
		// #7032: the Connect status name classifies like the space phrase, even when repeated.
		["Connect error resource_exhausted: Error", "MODEL_CAPACITY_EXHAUSTED"],
		["Connect error resource_exhausted: resource exhausted", "MODEL_CAPACITY_EXHAUSTED"],
		["Connect error resource_exhausted: Quota exceeded for this account", "QUOTA_EXHAUSTED"],
		["Requests per minute limit reached", "RATE_LIMIT_EXCEEDED"],
		["Rate limit reached for gpt-4o", "RATE_LIMIT_EXCEEDED"],
		["Your quota will reset at 07-28", "QUOTA_EXHAUSTED"],
		["Number of concurrent requests exceeded", "CONCURRENT_LIMIT"],
		["Maximum concurrent invocation limit reached", "CONCURRENT_LIMIT"],
		["concurrent_limit_exceeded", "CONCURRENT_LIMIT"],
		["concurrent_requests_limit_reached", "CONCURRENT_LIMIT"],
		["concurrency_quota_exceeded", "CONCURRENT_LIMIT"],
		["Too many concurrent requests", "CONCURRENT_LIMIT"],
		["Too many concurrent invocations", "CONCURRENT_LIMIT"],
		[VERTEX_CONCURRENT, "CONCURRENT_LIMIT"],
		[CONCURRENT_REACHED, "CONCURRENT_LIMIT"],
		[
			"429 Rate limit exceeded. Limit type: max_parallel_requests. Current limit: 4, Remaining: 0.",
			"CONCURRENT_LIMIT",
		],
		["429 Max parallel request limit reached (rate_limit_type: max_parallel_requests)", "CONCURRENT_LIMIT"],
		[
			"429 Rate limit exceeded. Limit type: max_parallel_requests. quota exceeded for this account",
			"QUOTA_EXHAUSTED",
		],
		["429 rate_limit_type: max_parallel_requests usage_limit_reached", "QUOTA_EXHAUSTED"],
		[`429 ${VERTEX_CONCURRENT} (rate_limit_type: max_parallel_requests)`, "CONCURRENT_LIMIT"],
		[`429 ${VERTEX_CONCURRENT} ${formatConcurrencyAdmissionNotice()}`, "CONCURRENT_LIMIT"],
		[
			`429 Rate limit exceeded. Limit type: max_parallel_requests. quota exceeded for this account ${formatConcurrencyAdmissionNotice()}`,
			"QUOTA_EXHAUSTED",
		],
		[
			`429 rate_limit_type: max_parallel_requests usage_limit_reached ${formatConcurrencyAdmissionNotice()}`,
			"QUOTA_EXHAUSTED",
		],
		[`429 Rate limit exceeded ${formatConcurrencyAdmissionNotice()}`, "CONCURRENT_LIMIT"],
		[`429 quota exceeded for this account ${formatConcurrencyAdmissionNotice()}`, "QUOTA_EXHAUSTED"],
		["Service overloaded 529", "MODEL_CAPACITY_EXHAUSTED"],
		["429 model spending capacity reached, slow down", "MODEL_CAPACITY_EXHAUSTED"],
		["Internal Server Error (500)", "SERVER_ERROR"],
		["Something completely unexpected happened", "UNKNOWN"],
		...CN_QUOTA.map(message => [message, "QUOTA_EXHAUSTED"]),
		["额度已耗尽", "QUOTA_EXHAUSTED"],
		["配额用完", "QUOTA_EXHAUSTED"],
		...[
			...CN_THROTTLE,
			"并发请求达到上限",
			"速率达到上限，请稍后重试",
			"每分钟请求数已达上限，请稍后重试",
			"并发请求数已达上限，请稍后重试",
		].map(message => [message, "UNKNOWN"]),
		[DASHSCOPE_THROTTLE, "RATE_LIMIT_EXCEEDED"],
		[OPENAI_QUOTA, "QUOTA_EXHAUSTED"],
		// The doc anchor alone must not turn permanent free-quota exhaustion into a retry loop.
		[DASHSCOPE_FREE_QUOTA, "QUOTA_EXHAUSTED"],
		[TPM_EXHAUSTED, "RATE_LIMIT_EXCEEDED"],
		["429 inference exceeds tpm/rpm limit", "RATE_LIMIT_EXCEEDED"],
		["429 RPM limit reached for this endpoint", "RATE_LIMIT_EXCEEDED"],
		["429 (code=RateLimitExceeded.EndpointTPMExceeded)", "RATE_LIMIT_EXCEEDED"],
		// An account cap that merely quotes a TPM number keeps its quota verdict.
		[PLAN_QUOTA_TPM, "QUOTA_EXHAUSTED"],
		["Codex error event: The usage limit has been reached (code=usage_limit_reached)", "QUOTA_EXHAUSTED"],
		[ACCOUNT_RATE_LIMIT, "QUOTA_EXHAUSTED"],
		[MONTHLY_SPEND, "QUOTA_EXHAUSTED"],
		[CREDITS_REQUIRED, "QUOTA_EXHAUSTED"],
		[OPENCODE_BALANCE, "QUOTA_EXHAUSTED"],
		[OPENCODE_GO_WINDOW, "QUOTA_EXHAUSTED"],
		[OPENCODE_GO_EMPTY_BALANCE, "QUOTA_EXHAUSTED"],
		[OPENCODE_GO_EMPTY_BALANCE_JSON, "QUOTA_EXHAUSTED"],
		["Your workspace balance is empty.", "UNKNOWN"],
		[XAI_CREDITS, "QUOTA_EXHAUSTED"],
		[CURSOR_PREPAID, "QUOTA_EXHAUSTED"],
		[SUBSCRIPTION_CAP, "QUOTA_EXHAUSTED"],
		["429 Rate limit exceeded, too many requests", "RATE_LIMIT_EXCEEDED"],
		[PLAN_PER_MINUTE, "RATE_LIMIT_EXCEEDED"],
		[OPENROUTER_INFLIGHT, "QUOTA_EXHAUSTED"],
		["Rate limit will reset in 30 seconds", "RATE_LIMIT_EXCEEDED"],
		[KIMI_TERMINATED, "QUOTA_EXHAUSTED"],
		[KIMI_TERMINATED_BARE, "QUOTA_EXHAUSTED"],
		["429 Usage credits are limited per minute for this workspace", "RATE_LIMIT_EXCEEDED"],
		["Google API error (429): Too many requests", "RATE_LIMIT_EXCEEDED"],
	])("%s → %s", (message, reason) => {
		expect<string>(parseRateLimitReason(message)).toBe(reason);
	});

	it("keeps explicit quota wording authoritative over the concurrency marker", () => {
		const marker = "rate_limit_type: max_parallel_requests";
		const quota = `429 Rate limit exceeded. ${marker}. quota exceeded for this account`;
		const usage = `429 ${marker} usage_limit_reached`;
		expect(isConcurrencyCapExclusion(429, quota)).toBe(false);
		expect(isUsageLimitOutcome(429, quota)).toBe(true);
		expect(isUsageLimitOutcome(429, usage)).toBe(true);
		expect(isConcurrencyCapExclusion(429, `429 ${marker}`)).toBe(true);
		expect(isUsageLimitOutcome(429, `429 ${marker}`)).toBe(false);
		expect(parseRateLimitReason(`429 ${VERTEX_CONCURRENT} rate_limit_type: max_parallel_requests`)).toBe(
			"CONCURRENT_LIMIT",
		);
		expect(parseRateLimitReason(`429 ${VERTEX_CONCURRENT} ${formatConcurrencyAdmissionNotice()}`)).toBe(
			"CONCURRENT_LIMIT",
		);
		expect(isUsageLimitOutcome(429, `429 ${VERTEX_CONCURRENT} rate_limit_type: max_parallel_requests`)).toBe(false);
		expect(isUsageLimitOutcome(429, `429 ${VERTEX_CONCURRENT} ${formatConcurrencyAdmissionNotice()}`)).toBe(false);
		expect(isUsageLimitOutcome(429, `${quota} ${formatConcurrencyAdmissionNotice()}`)).toBe(true);
		expect(isUsageLimitOutcome(429, `${usage} ${formatConcurrencyAdmissionNotice()}`)).toBe(true);
	});

	it("does not classify bare concurrency feature rejections or usage-credit diagnostics as caps", () => {
		// A deterministic rejection must surface as a hard error, not be retried as a concurrency cap.
		expect(parseRateLimitReason("Concurrent invocation is not supported")).not.toBe("CONCURRENT_LIMIT");
		expect(parseRateLimitReason("Only one concurrent request is supported")).not.toBe("CONCURRENT_LIMIT");
		expect(is(classify("Concurrent invocation is not supported"), Flag.Transient)).toBe(false);
		expect(parseRateLimitReason("500 Failed to fetch usage credits from billing service")).not.toBe(
			"QUOTA_EXHAUSTED",
		);
	});

	const tooMany = "Too many requests";
	const freeTierDaily = {
		quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier",
		quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests",
	};
	// Usage-limit (rotatable) exactly when the reason is an account quota or credit exhaustion.
	it.each([
		// Structured QUOTA_EXHAUSTED beats capacity wording.
		[
			{ reason: "QUOTA_EXHAUSTED", retryDelay: "21600s", message: "The model has no capacity available" },
			"QUOTA_EXHAUSTED",
		],
		// RATE_LIMIT_EXCEEDED is transient below the 5-minute threshold, quota at or above it.
		[{ reason: "RATE_LIMIT_EXCEEDED", retryDelay: "30s", message: tooMany }, "RATE_LIMIT_EXCEEDED"],
		[{ reason: "RATE_LIMIT_EXCEEDED", message: tooMany }, "RATE_LIMIT_EXCEEDED"],
		[{ reason: "RATE_LIMIT_EXCEEDED", retryDelay: "21600s", message: tooMany }, "QUOTA_EXHAUSTED"],
		[{ reason: "RATE_LIMIT_EXCEEDED", retryDelay: "300s", message: tooMany }, "QUOTA_EXHAUSTED"],
		[{ reason: "RATE_LIMIT_EXCEEDED", message: "Resets in 2s.", quotaResetDelay: "30m" }, "QUOTA_EXHAUSTED"],
		[
			{ reason: "INSUFFICIENT_G1_CREDITS_BALANCE", message: "Credit balance is unavailable" },
			"INSUFFICIENT_G1_CREDITS_BALANCE",
		],
		[{ reason: "MODEL_CAPACITY_EXHAUSTED", retryDelay: "10s" }, "MODEL_CAPACITY_EXHAUSTED"],
		// QuotaFailure: per-minute is transient; any per-day violation or a zero quotaValue is quota.
		[
			{ violations: [perMinute], retryDelay: "20s", message: "Quota exceeded for quota metric" },
			"RATE_LIMIT_EXCEEDED",
		],
		[{ violations: [perMinute, perDay], retryDelay: "20s" }, "QUOTA_EXHAUSTED"],
		[{ reason: "RATE_LIMIT_EXCEEDED", violations: [freeTierDaily], retryDelay: "20s" }, "QUOTA_EXHAUSTED"],
		[{ violations: [{ ...perMinute, quotaValue: "0" }], retryDelay: "15s" }, "QUOTA_EXHAUSTED"],
		// Standalone RetryInfo follows the same delay threshold.
		[{ retryDelay: "25s" }, "RATE_LIMIT_EXCEEDED"],
		[{ retryDelay: "3600s" }, "QUOTA_EXHAUSTED"],
	] satisfies Array<[GoogleRpcOptions, string]>)("classifies Google %j as %s", (options, reason) => {
		const body = googleError(options);
		const usageLimit = reason === "QUOTA_EXHAUSTED" || reason === "INSUFFICIENT_G1_CREDITS_BALANCE";
		expect<string>(parseRateLimitReason(body)).toBe(reason);
		expect(isUsageLimitOutcome(429, body)).toBe(usageLimit);
		expect(isUsageLimit(withStatus(body, 429))).toBe(usageLimit);
	});

	it("separates rotatable Google 30m resets from billing caps", () => {
		expect(isBillingCapUsageLimit(429, googleError({ reason: "RATE_LIMIT_EXCEEDED", quotaResetDelay: "30m" }))).toBe(
			false,
		);
		expect(isBillingCapUsageLimit(429, googleError({ reason: "INSUFFICIENT_G1_CREDITS_BALANCE" }))).toBe(true);
	});

	it("preserves structured Google 429 details through streamGoogle error extraction", async () => {
		const json429 = (options: GoogleRpcOptions) => () =>
			new Response(JSON.stringify(googleRpc429(options)), {
				status: 429,
				headers: { "content-type": "application/json" },
			});
		const capacity = await runGoogle(json429({ reason: "MODEL_CAPACITY_EXHAUSTED", retryDelay: "10s" }));
		const zeroEntitlement = await runGoogle(
			json429({
				reason: "RATE_LIMIT_EXCEEDED",
				violations: [{ ...perMinute, quotaValue: "0" }],
				message: "Quota exceeded",
			}),
		);
		for (const [result, usageLimit] of [
			[capacity, false],
			[zeroEntitlement, true],
		] as const) {
			expect(result.stopReason).toBe("error");
			expect(result.errorStatus).toBe(429);
			expect(is(result.errorId ?? 0, Flag.UsageLimit)).toBe(usageLimit);
			expect(isUsageLimitOutcome(result.errorStatus, result.errorMessage)).toBe(usageLimit);
		}
	});

	it("preserves in-band SSE error chunk details on streamGoogle", async () => {
		const result = await runGoogle(
			() =>
				new Response(`data: ${JSON.stringify(googleRpc429({ reason: "MODEL_CAPACITY_EXHAUSTED" }))}\n\n`, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
		);
		expect(result.stopReason).toBe("error");
		expect(parseRateLimitReason(result.errorMessage ?? "")).toBe("MODEL_CAPACITY_EXHAUSTED");
		expect(isUsageLimitOutcome(result.errorStatus, result.errorMessage)).toBe(false);
	});
});

describe("isUsageLimit", () => {
	it.each([
		["DashScope TPM throttle", DASHSCOPE_THROTTLE, false],
		["DashScope TPM throttle on a 429", withStatus(DASHSCOPE_THROTTLE, 429), false],
		["DashScope TPM throttle with insufficient_quota", http(DASHSCOPE_THROTTLE, 429, "insufficient_quota"), false],
		["DashScope free quota", http(DASHSCOPE_FREE_QUOTA, 429, "insufficient_quota"), true],
		["TPM exhausted with quota_exceeded_error", http(TPM_EXHAUSTED, 429, "quota_exceeded_error"), false],
		["account rate limit", ACCOUNT_RATE_LIMIT, true],
		["OpenCode Go balance", OPENCODE_BALANCE, true],
		["OpenCode Go window", OPENCODE_GO_WINDOW, true],
		["OpenCode Go empty balance", http(OPENCODE_GO_EMPTY_BALANCE, 402, "invalid_request_error"), true],
		["OpenCode Go empty balance JSON", OPENCODE_GO_EMPTY_BALANCE_JSON, true],
		["Anthropic monthly spend (#4787)", MONTHLY_SPEND, true],
		// #13090: Google's "spending cap" wording.
		["monthly spending cap", "Google API error (429): Your project has exceeded its monthly spending cap.", true],
		["quota reached", "quota reached", true],
		["quota_reached", "quota_reached", true],
		["subscription quota insufficient", SUBSCRIPTION_QUOTA_CN, true],
		["quota insufficient", "quota insufficient", true],
		["额度耗尽", "额度耗尽", true],
		...CN_QUOTA.map(message => [message, message, true] as const),
		["MiniMax CN Token Plan", new Error(MINIMAX_CN), true],
		...CN_THROTTLE.map(message => [message, message, false] as const),
		["xAI credits", XAI_CREDITS, true],
		["xAI credits on a 403", withStatus(XAI_CREDITS, 403), true],
		["Claude extra usage on a 400", withStatus(CLAUDE_EXTRA_USAGE, 400), true],
		["insufficient_quota", "insufficient_quota", true],
		["usage_limit_exceeded", "usage_limit_exceeded", true],
		["usage_limit_reached", "usage_limit_reached", true],
		["structured insufficient_quota code", http("Generic provider failure", 429, "insufficient_quota"), true],
		["structured rate_limit_error code", http("Generic provider failure", 429, "rate_limit_error"), false],
		[
			"insufficient account funds on server_error",
			http("Upstream request failed: Insufficient account funds", 402, "server_error"),
			true,
		],
		["insufficient_account_funds body", http('{"error":{"code":"insufficient_account_funds"}}', 402), true],
		["insufficient-account-funds code", http("Upstream request failed", 402, "insufficient-account-funds"), true],
		["Payment Required 402", withStatus("Payment Required", 402), true],
		["Payment is required 402", withStatus("Payment is required", 402), true],
		["deactivated_workspace 402", withStatus('{"detail":{"code":"deactivated_workspace"}}', 402), true],
		["bare 402 status", { status: 402 }, true],
		...[
			"",
			"HTTP 402",
			"402 status code (no body)",
			"Payment Required",
			"Payment is required",
			...OPAQUE_402_BODIES,
		].map(body => [`402 ${body || "(empty)"}`, http(body, 402), true] as const),
		["subscription-required 402", http(SUBSCRIPTION_REQUIRED, 402), false],
		[
			"subscription-required 402 with unchanged credits",
			http(`${SUBSCRIPTION_REQUIRED}; your credits are unchanged`, 402),
			false,
		],
		["credit balance required 402", http(CREDIT_BALANCE_REQUIRED, 402), true],
		["Cursor prepaid balance", http(CURSOR_PREPAID, 429), true],
		["subscription cap", withStatus(SUBSCRIPTION_CAP, 429), true],
		["generic rate limit", withStatus("429 Rate limit exceeded, too many requests", 429), false],
		["plan per-minute limit", withStatus(PLAN_PER_MINUTE, 429), false],
		["OpenRouter in-flight credits", OPENROUTER_INFLIGHT, true],
		["Devin trailer", DEVIN_TRAILER, true],
		["Devin weekly", DEVIN_WEEKLY, true],
		["Devin daily", DEVIN_DAILY, true],
		["Devin-like per-minute throttle", DEVIN_LIKE_PER_MINUTE, false],
		["statusless reset-window transient", "Rate limit will reset in 30 seconds", false],
		["Grok Build balance", "402 Grok Build usage balance exhausted", true],
		["muse billing 402", http(MUSE_BILLING, 402), true],
		["muse billing 400", http(MUSE_BILLING, 400), false],
		...["billing_error", "billing_not_configured"].flatMap(code => [
			[`${code} 402`, http("Request rejected", 402, code), true] as const,
			[`${code} 400`, http("Request rejected", 400, code), false] as const,
		]),
		["Kimi access_terminated_error", http(KIMI_TERMINATED, 403), true],
		["bare Kimi access_terminated_error", http(KIMI_TERMINATED_BARE, 403), true],
		["Vertex concurrency cap", VERTEX_CONCURRENT, false],
		// 402 billing cap beats the concurrency exclusion; 429 does not.
		["concurrency-worded 402", withStatus(CONCURRENT_REACHED, 402), true],
		["concurrency-worded 429", withStatus(CONCURRENT_REACHED, 429), false],
	] as const)("%s → %p", (_case, input, expected) => {
		expect(isUsageLimit(input)).toBe(expected);
	});
});

describe("isUsageLimitOutcome", () => {
	it.each([
		// Opaque 429 bodies rotate on status alone.
		...[undefined, "", "429", "HTTP 429", "Error 429", "429 status code (no body)", "{}"].map(
			body => [429, body, true] as const,
		),
		...["insufficient_quota", "usage_limit_exceeded", "usage_limit_reached"].map(body => [429, body, true] as const),
		[429, "clinepass limit reached for this window. please try again later.", true],
		[undefined, "clinepass limit reached for this window. please try again later.", true],
		[undefined, "free limit reached on model x/y. try again in 5 minutes", true],
		[429, CURSOR_PREPAID, true],
		[429, "Cursor USAGE_PRICING_REQUIRED: Usage-based pricing required", true],
		// Informative transient 429s stay in the backoff lane.
		[429, "Google API error (429): Too many requests", false],
		[429, "Requests per minute limit reached", false],
		[429, "Service overloaded 529", false],
		[429, "Please retry in 5s", false],
		[429, DASHSCOPE_THROTTLE, false],
		[429, OPENAI_QUOTA, true],
		[429, DASHSCOPE_FREE_QUOTA, true],
		[429, TPM_EXHAUSTED, false],
		[429, PLAN_QUOTA_TPM, true],
		[429, OPENCODE_GO_WINDOW, true],
		[402, OPENCODE_GO_EMPTY_BALANCE, true],
		[402, OPENCODE_GO_EMPTY_BALANCE_JSON, true],
		[429, SUBSCRIPTION_CAP, true],
		[429, "429 Rate limit exceeded, too many requests", false],
		[429, PLAN_PER_MINUTE, false],
		[429, ACCOUNT_RATE_LIMIT.slice(4), true],
		[undefined, "usage_limit_reached", true],
		[500, "insufficient_quota", true],
		[403, SUBSCRIPTION_QUOTA_CN, true],
		...[...CN_QUOTA, MINIMAX_CN].map(body => [429, body, true] as const),
		...[
			"已达到速率限制",
			"请求过于频繁，请稍后重试",
			"并发请求达到上限",
			"每分钟使用次数已达上限",
			"API 使用频率已达上限",
			"用量速率已达上限，请稍后重试",
			"用量并发已达上限",
		].map(body => [429, body, false] as const),
		// #7032's capacity reclassification keeps stream/session rotation for resource_exhausted.
		[undefined, "Connect error resource_exhausted: Error", true],
		[undefined, "Connect error resource exhausted: Error", true],
		...[403, undefined, 429].map(status => [status, XAI_CREDITS, true] as const),
		[402, OPENROUTER_INFLIGHT, true],
		[402, "Insufficient credits. Add more using https://openrouter.ai/settings/credits", true],
		[403, DEVIN_TRAILER, true],
		[undefined, DEVIN_TRAILER, true],
		[403, "Forbidden", false],
		[undefined, DEVIN_WEEKLY, true],
		[undefined, DEVIN_DAILY, true],
		[429, DEVIN_LIKE_PER_MINUTE, false],
		[undefined, "Rate limit will reset in 30 seconds", false],
		[402, "402 Grok Build usage balance exhausted", true],
		[undefined, "402 Grok Build usage balance exhausted", true],
		// 402 is a billing cap unless the body says otherwise; the wording alone does not rotate other statuses.
		...[
			undefined,
			"HTTP 402",
			"402 status code (no body)",
			"Payment Required",
			"Payment is required",
			'{"detail":{"code":"deactivated_workspace"}}',
			...OPAQUE_402_BODIES,
		].map(body => [402, body, true] as const),
		[402, SUBSCRIPTION_REQUIRED, false],
		[402, `${SUBSCRIPTION_REQUIRED}; your credits are unchanged`, false],
		...[500, 403, 400].map(status => [status, "Payment Required", false] as const),
		[402, `402 ${MUSE_BILLING}`, true],
		[400, `400 ${MUSE_BILLING}`, false],
		[402, CREDIT_BALANCE_REQUIRED, true],
		[400, CREDIT_BALANCE_REQUIRED, false],
		[401, "Invalid API key", false],
		[400, "invalid_request_error: model unsupported", false],
		[403, KIMI_TERMINATED, true],
		[403, KIMI_TERMINATED_BARE, true],
		[429, VERTEX_CONCURRENT, false],
		[429, `429 ${VERTEX_CONCURRENT} rate_limit_type: max_parallel_requests`, false],
		[429, `429 ${VERTEX_CONCURRENT} ${formatConcurrencyAdmissionNotice()}`, false],
		[429, "429 Rate limit exceeded. Limit type: max_parallel_requests. quota exceeded for this account", true],
		[
			429,
			`429 Rate limit exceeded. Limit type: max_parallel_requests. quota exceeded for this account ${formatConcurrencyAdmissionNotice()}`,
			true,
		],
		[429, "429 rate_limit_type: max_parallel_requests usage_limit_reached", true],
		[402, CONCURRENT_REACHED, true],
		[429, CONCURRENT_REACHED, false],
		[429, CREDITS_REQUIRED, true],
		[500, "500 Failed to fetch usage credits from billing service", false],
		[429, "429 Usage credits are limited per minute for this workspace", false],
		...[
			"402 Request rejected (type=billing_error param=billing_not_configured)",
			"402 Request rejected (code=billing_not_configured)",
			'{"error":{"message":"Request rejected","type":"billing_error"}}',
			'{"error":{"message":"Request rejected","code":"billing_not_configured"}}',
		].map(body => [402, body, true] as const),
	] as const)("status %p with %p → %p", (status, body, expected) => {
		expect(isUsageLimitOutcome(status, body)).toBe(expected);
	});

	it("keeps rolling throttles, the changeable pricing gate and billing diagnostics out of usage-limit text", () => {
		expect(matchesUsageLimitText(TPM_EXHAUSTED)).toBe(false);
		expect(matchesUsageLimitText("Cursor USAGE_PRICING_REQUIRED_CHANGEABLE: Switch to a different model")).toBe(
			false,
		);
		expect(matchesUsageLimitText("500 Failed to fetch usage credits from billing service")).toBe(false);
		expect(calculateRateLimitBackoffMs(parseRateLimitReason(TPM_EXHAUSTED))).toBeLessThanOrEqual(60_000);
	});

	it("model-scopes only Devin's per-model rate limit, not its free-model limit of unstated breadth", () => {
		const perModel =
			"Devin stream error resource_exhausted: You have reached the rate limit for this model. Please try again later or switch to a different model. Your limit will reset in 20 hours 2 minutes (at Nov 30 18:01 UTC).";
		const freeModel =
			"Devin stream error resource_exhausted: Reached free model rate limit. Please switch to a different model. Your limit will reset in 3 minutes (at 16:56 UTC).";
		for (const message of [perModel, freeModel]) {
			// Still a statusless cap that rotates and blocks; only the block's breadth differs.
			expect(isUsageLimitOutcome(undefined, message)).toBe(true);
		}
		expect(isModelScopedLimitText(perModel)).toBe(true);
		for (const accountCap of [freeModel, DEVIN_TRAILER, DEVIN_WEEKLY, DEVIN_DAILY, ACCOUNT_RATE_LIMIT]) {
			expect(isModelScopedLimitText(accountCap)).toBe(false);
		}
	});

	it("treats usage-limit statuses 429 and 402 as rotatable but not 400", () => {
		expect([429, 402, 400].map(isUsageLimitStatus)).toEqual([true, true, false]);
	});

	it("treats Simplified Chinese bodies the classifier can read as informative, other Han text as opaque", () => {
		for (const body of ["已达到速率限制", "请求过于频繁，请稍后重试", "429 已达到 5 小时的使用上限"]) {
			expect(isOpaqueStatusBody(body)).toBe(false);
		}
		// Japanese quota text is out of scope and stays opaque so the 429 fallback still rotates.
		for (const body of ["429", "", "429 利用上限に達しました"]) expect(isOpaqueStatusBody(body)).toBe(true);
	});

	it("excludes non-billing concurrency caps from rotation and keeps them transient", () => {
		expect(isConcurrencyCapExclusion(403, CONCURRENT_REACHED)).toBe(true);
		expect(isConcurrencyCapExclusion(undefined, CONCURRENT_REACHED)).toBe(true);
		expect(isConcurrencyCapExclusion(402, CONCURRENT_REACHED)).toBe(false);
		expect(isConcurrencyCapExclusion(403, "Forbidden")).toBe(false);
		const classified = classify(http(CONCURRENT_REACHED, 403));
		expect(is(classified, Flag.AuthFailed)).toBe(false);
		expect(is(classified, Flag.Transient)).toBe(true);
		// Statusless (Vertex/Bedrock paths) must stay shed-and-backoff, not terminal.
		const statusless = classify(VERTEX_CONCURRENT);
		expect(is(statusless, Flag.Transient)).toBe(true);
		expect(retriable(statusless)).toBe(true);
	});
});

describe("isBillingCapUsageLimit", () => {
	const lithos =
		"402 the organization is out of credit, add more to continue (type=insufficient_quota param=insufficient_quota)";
	it.each([
		[402, lithos, true],
		[undefined, lithos, true],
		[429, "Insufficient balance in account", true],
		[429, "OpenRouter: Insufficient credits", true],
		[403, "Your monthly spend limit has been reached", true],
		[402, OPENCODE_GO_EMPTY_BALANCE, true],
		[402, OPENCODE_GO_EMPTY_BALANCE_JSON, true],
		[undefined, OPENCODE_GO_EMPTY_BALANCE, true],
		[429, "Your OpenCode Go limit is used up. Resets in 2hr.", false],
		[
			402,
			"Your OpenCode Go limit is used up. Resets in 2hr. Use balance is on, but the workspace balance is empty.",
			true,
		],
		[429, DASHSCOPE_THROTTLE, false],
		[429, "Rate limit exceeded, too many requests", false],
		[402, SUBSCRIPTION_REQUIRED, false],
		[undefined, "503 service unavailable", false],
	] as const)("status %p with %s → %p", (status, body, expected) => {
		expect(isBillingCapUsageLimit(status, body)).toBe(expected);
	});
});

describe("is402BillingCapBody", () => {
	it.each([
		[undefined, true],
		["", true],
		["HTTP 402", true],
		["402 status code (no body)", true],
		["Payment Required", true],
		['{"detail":{"code":"deactivated_workspace"}}', true],
		["Insufficient balance in account", true],
		[OPENCODE_GO_EMPTY_BALANCE, true],
		[OPENCODE_GO_EMPTY_BALANCE_JSON, true],
		[CREDIT_BALANCE_REQUIRED, true],
		["quota exceeded", true],
		["insufficient_quota", true],
		[CONCURRENT_REACHED, true],
		[OPENROUTER_INFLIGHT, true],
		["402 Request rejected (type=billing_error param=billing_not_configured)", true],
		["402 Request rejected (code=billing_not_configured)", true],
		['{"error":{"message":"Request rejected","type":"billing_error"}}', true],
		['{"error":{"message":"Request rejected","code":"billing_not_configured"}}', true],
		[SUBSCRIPTION_REQUIRED, false],
		["Rate limit exceeded, too many requests", false],
		["A subscription is required; see the billing page", false],
		["Request rejected (type=billing_error_other)", false],
	] as const)("%p → %p", (body, expected) => {
		expect(is402BillingCapBody(body)).toBe(expected);
	});
});

describe("calculateRateLimitBackoffMs", () => {
	it("returns a jittered 45–75s for MODEL_CAPACITY_EXHAUSTED and 5s for CONCURRENT_LIMIT", () => {
		for (let i = 0; i < 20; i++) {
			const ms = calculateRateLimitBackoffMs("MODEL_CAPACITY_EXHAUSTED");
			expect(ms).toBeGreaterThanOrEqual(45_000);
			expect(ms).toBeLessThanOrEqual(75_000);
		}
		expect(calculateRateLimitBackoffMs("CONCURRENT_LIMIT")).toBe(5_000);
	});
});
