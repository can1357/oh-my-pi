import { describe, expect, it } from "bun:test";
import { capTransient429RetryHint, isBillingCapUsageLimit } from "@oh-my-pi/pi-ai/error/rate-limit";
import { formatConcurrencyAdmissionNotice } from "../src/utils/concurrency-admission";

const LONG_HINT = 18_000_000;
const GENERIC_429 = "429 Rate limit reached for this model";
const RATE_LIMIT_429 = "429 Rate limit exceeded, too many requests";
const CONCURRENCY_429 = "429 Rate limit exceeded. Limit type: max_parallel_requests. Current limit: 4, Remaining: 0.";
const CAPACITY_429 = "429 Service overloaded (529)";
const QUOTA_429 = "429 You exceeded your current quota, please check your plan and billing details.";
const BILLING_429 = "429 Usage credits are required for this model.";
const OPAQUE_429 = "429 status code (no body)";
const PROMPT_POLICY_429 = "429 Your prompt was flagged as potentially violating our usage policy";
const ZERO_ALLOWANCE_429 =
	"429 Rate limit exceeded (x-ratelimit-limit-req-minute: 0 — this plan grants no allowance for the model; switch models or upgrade the plan)";
const MARKER = "rate_limit_type: max_parallel_requests";
const MARKER_NOTICE = formatConcurrencyAdmissionNotice();
const MARKER_QUOTA_429 = `429 Rate limit exceeded. ${MARKER}. quota exceeded for this account`;
const MARKER_USAGE_LIMIT_429 = `429 ${MARKER} usage_limit_reached`;
const MARKER_BILLING_429 = `429 ${MARKER} usage credits are required for this model`;
const MARKER_ZERO_ALLOWANCE_429 = `429 ${MARKER} ${ZERO_ALLOWANCE_429}`;

describe("transient 429 policy", () => {
	it("caps transient 429 hints to the existing reason-class bounds", () => {
		expect(capTransient429RetryHint(429, GENERIC_429, LONG_HINT)).toBe(30_000);
		expect(capTransient429RetryHint(429, RATE_LIMIT_429, LONG_HINT)).toBe(30_000);
		expect(capTransient429RetryHint(429, CONCURRENCY_429, LONG_HINT)).toBe(5_000);
		// Capacity uses the deterministic ceiling of its jittered 45-75s window.
		expect(capTransient429RetryHint(429, CAPACITY_429, LONG_HINT)).toBe(75_000);
	});

	it("leaves explicit quota, billing, opaque, zero-allowance, and prompt-policy 429s unchanged", () => {
		for (const message of [QUOTA_429, BILLING_429, OPAQUE_429, ZERO_ALLOWANCE_429, PROMPT_POLICY_429]) {
			expect(capTransient429RetryHint(429, message, LONG_HINT)).toBe(LONG_HINT);
		}
		expect(capTransient429RetryHint(503, "Service overloaded", LONG_HINT)).toBe(LONG_HINT);
	});

	it("ignores the persisted retry hint when classifying an opaque or quota 429", () => {
		expect(capTransient429RetryHint(429, `${OPAQUE_429} retry-after-ms=18000000`, LONG_HINT)).toBe(LONG_HINT);
		expect(capTransient429RetryHint(429, `${QUOTA_429} retry-after-ms=18000000`, LONG_HINT)).toBe(LONG_HINT);
	});

	it("keeps explicit quota and billing wording authoritative when the concurrency marker is present", () => {
		for (const message of [MARKER_QUOTA_429, MARKER_USAGE_LIMIT_429, MARKER_BILLING_429, MARKER_ZERO_ALLOWANCE_429]) {
			expect(capTransient429RetryHint(429, message, LONG_HINT)).toBe(LONG_HINT);
		}
	});

	it("keeps marker-only and marker + generic rate-limit wording in the 5s concurrency class", () => {
		expect(capTransient429RetryHint(429, `429 ${MARKER}`, LONG_HINT)).toBe(5_000);
		expect(capTransient429RetryHint(429, CONCURRENCY_429, LONG_HINT)).toBe(5_000);
		expect(capTransient429RetryHint(429, `429 Rate limit exceeded. ${MARKER}`, LONG_HINT)).toBe(5_000);
	});

	it("does not let the transport-appended marker notice mask the underlying response", () => {
		const rateLimitWithNotice = `429 Rate limit exceeded ${MARKER_NOTICE}`;
		expect(capTransient429RetryHint(429, rateLimitWithNotice, LONG_HINT)).toBe(5_000);
		const quotaWithNotice = `429 quota exceeded for this account ${MARKER_NOTICE}`;
		expect(capTransient429RetryHint(429, quotaWithNotice, LONG_HINT)).toBe(LONG_HINT);
	});

	it("keeps billing and zero-allowance verdicts when the admission notice is appended", () => {
		const billingWithNotice = `${BILLING_429} ${MARKER_NOTICE}`;
		const zeroAllowanceWithNotice = `${ZERO_ALLOWANCE_429} ${MARKER_NOTICE}`;
		expect(isBillingCapUsageLimit(429, billingWithNotice)).toBe(true);
		expect(isBillingCapUsageLimit(429, zeroAllowanceWithNotice)).toBe(true);
		expect(capTransient429RetryHint(429, billingWithNotice, LONG_HINT)).toBe(LONG_HINT);
		expect(capTransient429RetryHint(429, zeroAllowanceWithNotice, LONG_HINT)).toBe(LONG_HINT);
	});

	it("leaves short hints and retry-now signals unchanged", () => {
		expect(capTransient429RetryHint(429, GENERIC_429, 1_000)).toBe(1_000);
		expect(capTransient429RetryHint(429, GENERIC_429, 0)).toBe(0);
		expect(capTransient429RetryHint(429, GENERIC_429, undefined)).toBeUndefined();
	});
});
