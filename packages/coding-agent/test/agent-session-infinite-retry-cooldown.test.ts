import { afterEach, expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { useSessionHarness } from "./helpers/agent-session-9";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

const COOLDOWN_MS = 5 * 60 * 1000; // matches UNKNOWN reason cooldown in noteRetryFallbackCooldown
const h = useSessionHarness({ anthropic: "k", openai: "k", google: "k" });
afterEach(() => vi.restoreAllMocks());

/**
 * Zombie retry loop repro: when every model in a fallback chain hits a persistent
 * transport error, `maybeRestoreRetryFallbackPrimary` used to revert to the primary
 * as soon as its cooldown expired mid-saga, repeating forever.
 */
it("does not revert to the primary model while an automatic retry saga is in flight", async () => {
	const fallbacks = [getBundledModel("openai", "gpt-4o-mini")!, getBundledModel("google", "gemini-2.0-flash")!];
	const requestedModels: string[] = [];
	const mock = createMockModel();
	// Instant backoff sleeps that still advance the monotonic clock, plus a wall clock pushed past
	// the primary's cooldown on every request so each hop sees the primary un-suppressed again.
	const realDateNow = Date.now.bind(Date);
	let wallClockOffset = 0;
	vi.spyOn(Date, "now").mockImplementation(() => realDateNow() + wallClockOffset);
	mockSchedulerWaitWithClock();
	const { session } = h.create({
		streamFn: (model, context, options) => {
			requestedModels.push(`${model.provider}/${model.id}`);
			if (requestedModels.length > 40) throw new Error(`Infinite retry loop: ${requestedModels.join(" -> ")}`);
			wallClockOffset += COOLDOWN_MS + 1;
			mock.push({ throw: "Unable to connect. Is the computer able to access the url?" });
			return mock.stream(model, context, options);
		},
		settings: {
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxRetries": 3,
			"retry.fallbackChains": { default: fallbacks.map(model => `${model.provider}/${model.id}`) },
		},
		defaultRole: true,
	});
	const retryEnds: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
	session.subscribe(event => {
		if (event.type === "auto_retry_end") retryEnds.push(event);
	});

	const promptPromise = session.prompt("trigger the bug");
	await session.waitForIdle();
	await promptPromise;

	expect(requestedModels.filter(m => m === "anthropic/claude-sonnet-4-5")).toHaveLength(1);
	expect(retryEnds.find(e => e.success === false)?.finalError).toContain("Unable to connect");
});
