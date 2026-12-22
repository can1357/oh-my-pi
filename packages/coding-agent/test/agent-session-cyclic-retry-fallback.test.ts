import { afterEach, expect, it, vi } from "bun:test";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { MINI, SONNET, lastAssistant, sel, turn, useRetryFallbackHarness } from "./helpers/retry-fallback-harness";

const h = useRetryFallbackHarness();
afterEach(() => vi.restoreAllMocks());

/**
 * Contract: two fallback chains that name each other's models (A -> B, B -> A)
 * end the retry saga after each model has been tried once. Every model switch
 * resets the retry budget, and a failed model's suppression cooldown expires
 * before the other one fails, so nothing but the per-saga walk bound can end
 * the cycle.
 */
it("ends the retry saga after one pass over mutually recursive fallback chains", async () => {
	let now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now);
	mockSchedulerWaitWithClock();
	const requested: string[] = [];
	const { session, events } = h.fallback({
		// Tail of either chain is absent from the other key, so resolution falls
		// back through each model's own chain and points the walk back at the
		// model that just failed.
		chains: { [SONNET]: [MINI], [MINI]: [SONNET] },
		settings: { "retry.maxRetries": 1, "retry.baseDelayMs": 1 },
		respond: model => {
			if (requested.length >= 6) throw new Error(`Cyclic retry fallback: ${requested.join(" -> ")}`);
			requested.push(sel(model));
			// Let the failed model's 1ms cooldown expire before the next request.
			now += 1_000;
			return { throw: "503 Service Unavailable retry-after-ms=1" };
		},
	});

	await turn(session, "trigger the cyclic chain");

	expect(requested).toEqual([SONNET, MINI]);
	const ends = events("auto_retry_end");
	expect(ends).toHaveLength(1);
	expect(ends[0]?.success).toBe(false);
	expect(ends[0]?.finalError).toContain("503 Service Unavailable");
	expect(lastAssistant(session).errorMessage).toContain("Retry budget exhausted after 1 retry");
}, 15_000);

/**
 * Contract: the same cycle ends in a session using automatic thinking. The
 * session records the level it would look a fallback up at, not the concrete
 * effort auto happened to resolve for the outgoing turn: otherwise `A:high`
 * never matches the `A:auto` lookup and the walk never terminates.
 */
it("ends an automatic-thinking cycle after one pass over both models", async () => {
	let now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now);
	mockSchedulerWaitWithClock();
	const requested: string[] = [];
	const { session, events } = h.fallback({
		chains: { [SONNET]: [MINI], [MINI]: [SONNET] },
		settings: { "retry.maxRetries": 1, "retry.baseDelayMs": 1 },
		respond: model => {
			if (requested.length >= 6) throw new Error(`Cyclic retry fallback: ${requested.join(" -> ")}`);
			requested.push(sel(model));
			// Switch to automatic thinking while the first request is in flight, so
			// the retry path sees `auto` as the configured level while the running
			// turn already resolved to a concrete effort.
			if (requested.length === 1) session.setThinkingLevel("auto");
			now += 1_000;
			return { throw: "503 Service Unavailable retry-after-ms=1" };
		},
	});

	await turn(session, "trigger the automatic-thinking cycle");

	expect(session.configuredThinkingLevel()).toBe("auto");
	expect(requested).toEqual([SONNET, MINI]);
	const ends = events("auto_retry_end");
	expect(ends).toHaveLength(1);
	expect(ends[0]?.success).toBe(false);
	expect(lastAssistant(session).errorMessage).toContain("Retry budget exhausted after 1 retry");
}, 15_000);
