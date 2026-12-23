/**
 * Video selectors: bare integers are frame indices, timestamp shapes are seek positions. The read
 * tool, @mentions and composer paste share this contract — a bare `:90` stays a frame, never 90s.
 */
import { describe, expect, it } from "bun:test";
import { parseVideoSelector, parseVideoTimestamp, splitVideoReadTarget } from "@oh-my-pi/pi-coding-agent/utils/video";

describe("video selectors", () => {
	it.each([
		["412", { kind: "frame", frame: 412 }],
		["f7", { kind: "frame", frame: 7 }],
		["frame102", { kind: "frame", frame: 102 }],
		["90s", { kind: "time", seconds: 90, raw: "90s" }],
		["1h5m42s", { kind: "time", seconds: 3942, raw: "1h5m42s" }],
		["5m30s", { kind: "time", seconds: 330, raw: "5m30s" }],
		["01:23", { kind: "time", seconds: 83, raw: "01:23" }],
		["1:02:03", { kind: "time", seconds: 3723, raw: "1:02:03" }],
		// Fractional seconds are a seek position, not a frame.
		["42.5", { kind: "time", seconds: 42.5, raw: "42.5" }],
		["1:02-1:03.5", { kind: "range", start: 62, end: 63.5 }],
		["3s-3s", null],
		["2s-1s", null],
		["1s-2s-3s", null],
		// Line-range shapes stay text selector errors.
		["50-200", null],
		["raw", null],
		["img", null],
		[undefined, null],
	] as const)("parses selector %p", (selector, parsed) => {
		expect(parseVideoSelector(selector)).toEqual(parsed);
	});

	it.each([
		["5m", 300],
		["412", null],
		["abc", null],
	])("parses timestamp %p as %p seconds", (timestamp, seconds) => {
		expect(parseVideoTimestamp(timestamp)).toBe(seconds);
	});

	it.each([
		["clip.mp4:1h5m42s", { path: "clip.mp4", sel: "1h5m42s" }],
		["clip.mp4:412", { path: "clip.mp4", sel: "412" }],
		["clip.mp4:3s-9s", { path: "clip.mp4", sel: "3s-9s" }],
		["notes.txt:12", null],
		["clip.mp4:50-200", null],
		["clip.mp4", null],
	])("splits read target %p", (target, split) => {
		expect(splitVideoReadTarget(target)).toEqual(split);
	});
});
