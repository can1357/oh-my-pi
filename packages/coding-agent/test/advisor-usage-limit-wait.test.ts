/**
 * Contract: `planAdvisorUsageLimitWait` decides whether an advisor waits out a usage-limit credential
 * block and retries, or declines so `AdvisorRuntime` enters its quota pause. A regression
 * re-bricks the advisor on a transient 429 (issue #11947) or sleeps on a multi-hour quota window.
 */
import { describe, expect, it } from "bun:test";
import {
	type AdvisorUsageLimitWaitArgs,
	type AdvisorUsageLimitWaitPlan,
	planAdvisorUsageLimitWait,
	planAdvisorUsageLimitWaitOutcome,
} from "@oh-my-pi/pi-coding-agent/session/session-advisors";

const NOW = 1_000_000;
const RETRY = { enabled: true, baseDelayMs: 500, maxDelayMs: 5 * 60 * 1000, maxRetries: 10 };
const THREE_DAYS = 3 * 24 * 60 * 60 * 1000;
type Input = Omit<AdvisorUsageLimitWaitArgs, "retry" | "nowMs" | "attempt"> & {
	retry?: Partial<typeof RETRY>;
	attempt?: number;
};

const plan = ({ retry, attempt = 0, ...input }: Input) =>
	planAdvisorUsageLimitWait({ ...input, retry: { ...RETRY, ...retry }, attempt, nowMs: NOW });

describe("planAdvisorUsageLimitWait", () => {
	it.each<[string, Input, number | undefined]>([
		["waits out a transient block within maxDelayMs", { blockedUntilMs: NOW + 50_000, retryAfterMs: 50_000 }, 50_000],
		[
			"uses a complete usage-report reset over a longer hintless heuristic block",
			{
				blockedUntilMs: NOW + 60_000,
				requestedBlockedUntilMs: NOW + 60_000,
				reportResetAtMs: NOW + 10_000,
				retry: { maxDelayMs: 30_000 },
			},
			10_000,
		],
		[
			"honors a merged block longer than the current hintless mark",
			{
				blockedUntilMs: NOW + 90_000,
				requestedBlockedUntilMs: NOW + 60_000,
				reportResetAtMs: NOW + 10_000,
				retry: { maxDelayMs: 120_000 },
			},
			90_000,
		],
		[
			"preserves a prior provider-timed block over a shorter usage-report reset",
			{
				blockedUntilMs: NOW + 60_000,
				reportResetAtMs: NOW + 10_000,
				priorBlockedUntilMs: NOW + 40_000,
				priorBlockedUntilTimed: true,
				retry: { maxDelayMs: 30_000 },
			},
			undefined,
		],
		[
			"declines when the block outlasts maxDelayMs",
			{ retryAfterMs: 30 * 60 * 1000, blockedUntilMs: NOW + 30 * 60 * 1000 },
			undefined,
		],
		["declines once the retry budget is spent", { blockedUntilMs: NOW + 50_000, attempt: 10 }, undefined],
		["declines when maxRetries is 0", { blockedUntilMs: NOW + 50_000, retry: { maxRetries: 0 } }, undefined],
		["declines when retry is disabled", { blockedUntilMs: NOW + 50_000, retry: { enabled: false } }, undefined],
		[
			"retries as soon as a sibling frees (+1s buffer), before the current credential",
			{ retryAtMs: NOW + 10_000, retryAfterMs: 40_000, blockedUntilMs: NOW + 40_000 },
			11_000,
		],
		[
			"waits out a five-minute sibling block without latching on its selection buffer",
			{ retryAtMs: NOW + RETRY.maxDelayMs, reportResetAtMs: NOW + THREE_DAYS },
			RETRY.maxDelayMs + 1_000,
		],
		[
			"declines a sibling block just past maxDelayMs",
			{ retryAtMs: NOW + RETRY.maxDelayMs + 1, reportResetAtMs: NOW + THREE_DAYS },
			undefined,
		],
		// A permanent 402 with only AuthStorage's 60s default would retry a dead credential every minute.
		["declines a hintless heuristic block with no sibling", { blockedUntilMs: NOW + 60_000 }, undefined],
		[
			"waits for a sibling even when the current block is a bare heuristic",
			{ blockedUntilMs: NOW + 60_000, retryAtMs: NOW + 5_000 },
			6_000,
		],
		["declines when the error carries no authoritative timing", {}, undefined],
	])("%s", (_label, input, expected) => {
		expect(plan(input)).toBe(expected);
	});

	it("floors an expired provider wait with the jittered retry backoff", () => {
		const waitMs = plan({ blockedUntilMs: NOW, retryAfterMs: 0, retry: { baseDelayMs: 1_000 } });
		expect(waitMs).toBeGreaterThanOrEqual(750);
		expect(waitMs).toBeLessThanOrEqual(1_000);
	});
});

const planOutcome = ({ retry, attempt = 0, ...input }: Input) =>
	planAdvisorUsageLimitWaitOutcome({ ...input, retry: { ...RETRY, ...retry }, attempt, nowMs: NOW });

describe("planAdvisorUsageLimitWaitOutcome", () => {
	it.each<[string, Input, AdvisorUsageLimitWaitPlan]>([
		["wait", { blockedUntilMs: NOW + 50_000, retryAfterMs: 50_000 }, { kind: "wait", waitMs: 50_000 }],
		["disabled", { blockedUntilMs: NOW + 50_000, retry: { enabled: false } }, { kind: "disabled" }],
		["budget", { blockedUntilMs: NOW + 50_000, attempt: 10 }, { kind: "budget" }],
		["budget when maxRetries is 0", { blockedUntilMs: NOW + 50_000, retry: { maxRetries: 0 } }, { kind: "budget" }],
		["no-timing", {}, { kind: "no-timing" }],
		["over-cap", { retryAfterMs: 30 * 60 * 1000, blockedUntilMs: NOW + 30 * 60 * 1000 }, { kind: "over-cap" }],
	])("%s", (_label, input, expected) => {
		expect(planOutcome(input)).toEqual(expected);
	});
});
