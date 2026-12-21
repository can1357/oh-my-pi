import { describe, expect, it } from "bun:test";
import {
	flattenLine,
	formatAge,
	formatBytes,
	formatDuration,
	formatElapsed,
	formatNumber,
	truncate,
} from "@oh-my-pi/pi-utils/format";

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

describe("formatNumber", () => {
	it("moves to the next suffix instead of printing 1000K or 1000M", () => {
		expect(formatNumber(999_499)).toBe("999K");
		expect(formatNumber(999_500)).toBe("1M");
		expect(formatNumber(999_499_999)).toBe("999M");
		expect(formatNumber(999_999_999)).toBe("1B");
	});

	it("keeps the existing ranges", () => {
		expect(formatNumber(999)).toBe("999");
		expect(formatNumber(1_500)).toBe("1.5K");
		expect(formatNumber(25_000)).toBe("25K");
		expect(formatNumber(1_500_000)).toBe("1.5M");
		expect(formatNumber(25_000_000)).toBe("25M");
		expect(formatNumber(1_500_000_000)).toBe("1.5B");
	});
});

describe("formatBytes", () => {
	it("moves to the next unit instead of printing 1024.0KB or 1024.0MB", () => {
		expect(formatBytes(1024 * 1024 - 1)).toBe("1.0MB");
		expect(formatBytes(1024 * 1024 * 1024 - 1)).toBe("1.0GB");
		expect(formatBytes(1024 * 1023)).toBe("1023.0KB");
	});

	it("keeps the existing ranges", () => {
		expect(formatBytes(512)).toBe("512B");
		expect(formatBytes(1536)).toBe("1.5KB");
		expect(formatBytes(2.3 * 1024 * 1024)).toBe("2.3MB");
	});
});

describe("flattenLine", () => {
	it("collapses every whitespace run to one space and trims", () => {
		expect(flattenLine("  a \t b\n\n c  ")).toBe("a b c");
	});
});

describe("truncate", () => {
	it("drops a whole surrogate pair rather than splitting it at the cut", () => {
		expect(truncate("ab😀cd", 4)).toBe("ab…");
		expect(truncate("😀😀😀", 4)).toBe("😀…");
		expect(truncate("x𠮷yz", 3, "")).toBe("x𠮷");
	});
});
