import { describe, expect, it } from "bun:test";
import { formatAge, formatDuration, formatElapsed } from "@oh-my-pi/pi-utils/format";

describe("formatDuration", () => {
	// Codex's wham/usage endpoint returns the prior window's reset_at until the
	// next request opens a fresh window, so the `resetsAt - now` delta can land
	// in the recent past. The util must defend against that — older builds
	// rendered "-612090ms", which leaked straight into the /usage TUI.
	it("clamps non-positive, NaN, and Infinity inputs to 0ms", () => {
		expect(formatDuration(-612_090)).toBe("0ms");
		expect(formatDuration(-1)).toBe("0ms");
		expect(formatDuration(0)).toBe("0ms");
		expect(formatDuration(Number.NaN)).toBe("0ms");
		expect(formatDuration(Number.POSITIVE_INFINITY)).toBe("0ms");
		expect(formatDuration(Number.NEGATIVE_INFINITY)).toBe("0ms");
	});

	it("formats sub-second, sub-minute, sub-hour, sub-day, and multi-day ranges", () => {
		expect(formatDuration(500)).toBe("500ms");
		expect(formatDuration(289.99999999999994)).toBe("289ms");
		expect(formatDuration(1_500)).toBe("1.5s");
		expect(formatDuration(90_000)).toBe("1m30s");
		expect(formatDuration(3_600_000)).toBe("1h");
		expect(formatDuration(3_660_000)).toBe("1h1m");
		expect(formatDuration(2 * 86_400_000 + 3_600_000)).toBe("2d1h");
	});

	it("never prints a 60-second remainder at the minute boundary", () => {
		expect(formatDuration(59_940)).toBe("59.9s");
		expect(formatDuration(59_960)).toBe("1m");
		expect(formatDuration(119_600)).toBe("1m59s");
	});
});

describe("formatElapsed", () => {
	it("reads like Tern's elapsed timer: tenths under a minute, padded seconds under an hour, padded minutes past it", () => {
		expect(formatElapsed(950)).toBe("0.9s");
		expect(formatElapsed(59_990)).toBe("59.9s");
		expect(formatElapsed(60_000)).toBe("1m 00s");
		expect(formatElapsed(65_000)).toBe("1m 05s");
		expect(formatElapsed(1_853_000)).toBe("30m 53s");
		expect(formatElapsed(3_725_000)).toBe("1h 02m");
	});

	it("clamps non-positive and non-finite inputs to 0.0s", () => {
		expect(formatElapsed(-5)).toBe("0.0s");
		expect(formatElapsed(Number.NaN)).toBe("0.0s");
	});
});

describe("formatAge", () => {
	const day = 86_400;
	// Ages past a year once read as hundreds of months ("282mo ago").
	it("switches from months to years at 365 days", () => {
		expect(formatAge(364 * day)).toBe("12mo ago");
		expect(formatAge(365 * day)).toBe("1y ago");
		expect(formatAge(8_600 * day)).toBe("23y ago");
	});
});
