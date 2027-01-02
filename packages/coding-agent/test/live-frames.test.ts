import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { LiveFrames } from "@oh-my-pi/pi-coding-agent/exec/live-frames";

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

it("sends the first update at once, merges a burst after it, and sends none once stopped", () => {
	let sent = 0;
	const frames = new LiveFrames(() => sent++, 250);
	frames.request();
	expect(sent).toBe(1);
	for (let i = 0; i < 50; i++) frames.request();
	expect(sent).toBe(1);
	vi.advanceTimersByTime(250);
	expect(sent).toBe(2);
	// An update still due when the run ends must not follow its result.
	frames.request();
	frames.stop();
	frames.request();
	vi.advanceTimersByTime(5_000);
	expect(sent).toBe(2);
});
