import { afterEach, expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { MINI, SONNET, sel, turn, useRetryFallbackHarness } from "./helpers/retry-fallback-harness";

const h = useRetryFallbackHarness();
afterEach(() => vi.restoreAllMocks());

/** Resolves on the first advisor failure notice (the dropped-after-3-strikes signal). */
function advisorGaveUp(session: { subscribe(listener: (event: AgentSessionEvent) => void): void }) {
	const { promise, resolve } = Promise.withResolvers<AgentSessionEvent>();
	session.subscribe(event => {
		if (event.type === "notice" && event.source === "advisor" && event.message.includes("unavailable")) {
			resolve(event);
		}
	});
	return promise;
}

/**
 * Contract: an advisor whose model chains point at each other (`A -> B`,
 * `B -> A`) gives its failing batch up instead of ping-ponging forever. Every
 * fallback switch resets the runtime's consecutive-failure count, and a failed
 * model's short cooldown expires before its turn comes round again, so only a
 * per-batch walk bound ends the cycle.
 */
it("drops a failing advisor batch whose fallback chains point back at each other", async () => {
	let now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now);
	mockSchedulerWaitWithClock();
	const requests: string[] = [];
	const advisorMock = createMockModel();
	const { session } = h.fallback({
		// The advisor's chain and the fallback model's own chain name each other.
		chains: { advisor: [MINI], [MINI]: [SONNET] },
		roles: { advisor: SONNET },
		settings: { "advisor.syncBacklog": "1", "retry.baseDelayMs": 1, "retry.maxRetries": 1 },
		session: {
			advisorStreamFn: (model, context, options) => {
				requests.push(sel(model));
				// Let the failed model's 1ms cooldown expire before the retry.
				now += 1_000;
				advisorMock.push({ throw: "503 Service Unavailable retry-after-ms=1" });
				return advisorMock.stream(model, context, options);
			},
		},
	});
	session.setAdvisorEnabled(true);
	const gaveUp = advisorGaveUp(session);

	await turn(session, "trigger the cyclic advisor chain");
	await withTimeout(gaveUp, 15_000, "advisor never gave up on the cyclic fallback chains");

	expect(requests[0]).toBe(SONNET);
	expect(requests[1]).toBe(MINI);
	expect(requests.length).toBeLessThan(8);
}, 20_000);
