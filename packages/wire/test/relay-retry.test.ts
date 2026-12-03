import { expect, it, vi } from "bun:test";
import { RelayRetry } from "../src/relay-retry";

it.each([
	["clips jitter at the ceiling", 8, 8],
	["keeps jitter below the ceiling", 2_000, 1_125],
] as const)("%s", (_label, maxMs, delay) => {
	vi.useFakeTimers();
	const random = vi.spyOn(Math, "random").mockReturnValue(0.75);
	const retry = new RelayRetry();
	let calls = 0;
	try {
		retry.schedule(0, () => calls++, maxMs);
		vi.advanceTimersByTime(delay - 1);
		expect(calls).toBe(0);
		vi.advanceTimersByTime(1);
		expect(calls).toBe(1);
	} finally {
		retry.clear();
		random.mockRestore();
		vi.useRealTimers();
	}
});
