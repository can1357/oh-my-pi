import { expect, it } from "bun:test";
import {
	THINKING_SPEED_MAX,
	ThinkingRateMeter,
	ThinkingSpeedTracker,
} from "@oh-my-pi/pi-coding-agent/session/transcript/thinking-speed";

it("derives the windowed token speed from usage deltas, clamped, and zero once readings age out", () => {
	const meter = new ThinkingRateMeter(new ThinkingSpeedTracker());
	// The first update seeds the baseline: no rate yet.
	expect(meter.sample(10, 1000)).toBe(0);
	expect(meter.sample(57, 2000)).toBeCloseTo(47, 5);
	// Streaming lull.
	expect(meter.sample(57, 30_000)).toBe(0);
	const fast = new ThinkingRateMeter(new ThinkingSpeedTracker());
	fast.sample(10, 1000);
	expect(fast.sample(987, 1100)).toBe(THINKING_SPEED_MAX);
});

it("never lends a previous block's rate to a fresh token-less block", () => {
	const tracker = new ThinkingSpeedTracker();
	const a = new ThinkingRateMeter(tracker);
	a.sample(10, 1000);
	expect(a.sample(57, 2000)).toBeGreaterThan(0);
	// Block B starts with provider tokens but no delta of its own; its first delta resets the gauge.
	const b = new ThinkingRateMeter(tracker);
	expect(b.sample(99, 2500)).toBe(0);
	expect(b.sample(109, 3500)).toBeCloseTo(10, 5);
});

it("starts over after thinking stops", () => {
	const meter = new ThinkingRateMeter(new ThinkingSpeedTracker());
	meter.sample(10, 1000);
	meter.sample(57, 2000);
	meter.stop();
	// A jump across the stop (end-of-stream usage) is a new baseline, not a reading.
	expect(meter.sample(500, 2100)).toBe(0);
});
