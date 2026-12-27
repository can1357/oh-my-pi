import { afterEach, expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { FLASH, MINI, SONNET, sel, turn, useRetryFallbackHarness } from "./helpers/retry-fallback-harness";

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

	// The batch is tried once on the primary, then spends the fallback's
	// normal budget: one provider wait and three strikes before it drops.
	// The primary is never re-entered.
	expect(requests).toEqual([SONNET, MINI, MINI, MINI, MINI]);
}, 20_000);

/**
 * Contract: a fallback hop that recovers by credential rotation keeps the
 * rest of its chain reachable. When the primary's cooldown expires mid-batch
 * the drain-time restore must not put the already-tried primary back, and the
 * runtime's error recovery must still run so the chain can advance to the
 * entry after the fallback instead of dropping the batch.
 */
it("still reaches later chain entries after a credential switch on the fallback", async () => {
	let now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now);
	mockSchedulerWaitWithClock();
	const requests: string[] = [];
	const advisorMock = createMockModel();
	const hAuth = h.authStorage;
	await hAuth.credentials.set("anthropic", [
		{ type: "api_key", key: "anthropic-key-1" },
		{ type: "api_key", key: "anthropic-key-2" },
	]);
	const { session } = h.fallback({
		// Advisor chain: primary -> MINI -> FLASH. MINI's own chain names the
		// primary back, but the chain walk must still reach FLASH.
		chains: { advisor: [MINI, FLASH], [MINI]: [SONNET] },
		roles: { advisor: SONNET },
		settings: {
			"advisor.syncBacklog": "1",
			"retry.baseDelayMs": 1,
			"retry.maxRetries": 1,
			// The primary reverts only after its cooldown expires mid-batch.
			"retry.fallbackRevertPolicy": "cooldown-expiry",
		},
		session: {
			advisorStreamFn: (model, context, options) => {
				requests.push(sel(model));
				// Let the failed model's 1ms cooldown expire before the retry.
				now += 1_000;
				if (sel(model) === FLASH) {
					advisorMock.push({ content: ["advisor ok"] });
				} else {
					advisorMock.push({
						throw: "429 account rate limit exceeded retry-after-ms=1",
					});
				}
				return advisorMock.stream(model, context, options);
			},
		},
	});
	// The fallback's usage-limit mark reports a free sibling account, so
	// recovery rotates credentials instead of waiting out the block.
	// `retryAtMs` makes the sibling switch observable: without it the
	// rotation falls through to the chain walk, not a credential retry.
	vi.spyOn(hAuth.limits, "markReached").mockImplementation(async () => ({
		switched: true,
		blockedUntilMs: now + 1_000,
		requestedBlockedUntilMs: now + 1_000,
		retryAtMs: now + 1_000,
	}));
	session.setAdvisorEnabled(true);
	const fellBack = new Promise<void>(resolve => {
		session.subscribe(event => {
			if (event.type === "retry_fallback_succeeded") resolve();
		});
	});
	const turnPromise = turn(session, "trigger the fallback then credential switch");
	await withTimeout(fellBack, 15_000, "advisor never fell back to the remaining chain entry");
	await turnPromise;
	// The credential switch retries the primary once before the chain advances
	// to MINI and then FLASH; the primary is never restored mid-batch.
	expect(requests).toEqual([SONNET, SONNET, MINI, FLASH]);
}, 20_000);
