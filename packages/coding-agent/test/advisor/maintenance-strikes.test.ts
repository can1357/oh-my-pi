import { describe, expect, it } from "bun:test";
import { advisorHarness } from "../helpers/tcodingagen25";

describe("AdvisorRuntime strikes across context maintenance", () => {
	it("drops a batch that fails three times even when maintenance re-primes before every attempt", async () => {
		const notified = Promise.withResolvers<void>();
		const h = advisorHarness({
			retryDelayMs: 0,
			prompt: () => {
				throw new Error("429 Rate limit exceeded: max_parallel_requests retry-after-ms=60000");
			},
			host: {
				// No compaction candidate: maintenance falls back to a re-prime every time.
				maintainContext: async () => true,
				// The provider-wait budget is spent, so recovery declines and the runtime's own strikes decide.
				onTurnError: async () => false,
				notifyFailure: () => notified.resolve(),
			},
		});
		h.turn();
		await notified.promise;
		expect(h.inputs).toHaveLength(3);
		expect(h.runtime.backlog).toBe(0);
		h.runtime.dispose();
	}, 2_000);
});
