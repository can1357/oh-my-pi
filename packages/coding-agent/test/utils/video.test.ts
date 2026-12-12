/**
 * Video selectors: bare integers are frame indices, timestamp shapes are seek positions,
 * `start-end` spans are time ranges, and `grid` selects contact sheets.
 */
import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	DEFAULT_INLINE_MEDIA_ENCODED_BUDGET_BYTES,
	mediaCeilingBytesForModel,
	parseVideoSelector,
	parseVideoTimestamp,
	splitVideoReadTarget,
} from "@oh-my-pi/pi-coding-agent/utils/video";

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
		["50-200", { kind: "range", startSec: 50, endSec: 200, raw: "50-200" }],
		["grid", { kind: "grid" }],
		["200-50", null],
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
		["notes.txt:12", null],
		["clip.mp4:50-200", { path: "clip.mp4", sel: "50-200" }],
		["clip.mp4:200-50", null],
		["clip.mp4", null],
	])("splits read target %p", (target, split) => {
		expect(splitVideoReadTarget(target)).toEqual(split);
	});
});

describe("mediaCeilingBytesForModel", () => {
	it("accounts for base64 expansion and tightens to KDL host inline budget", () => {
		const defaultRawCeiling = Math.floor((DEFAULT_INLINE_MEDIA_ENCODED_BUDGET_BYTES * 3) / 4);
		expect(mediaCeilingBytesForModel()).toBe(defaultRawCeiling);
		expect(Math.ceil((mediaCeilingBytesForModel() * 4) / 3)).toBeLessThanOrEqual(
			DEFAULT_INLINE_MEDIA_ENCODED_BUDGET_BYTES,
		);

		const hostedFactoryDroid = buildModel({
			id: "kimi-k3",
			name: "kimi-k3",
			api: "anthropic-messages",
			provider: "factory-droid",
			baseUrl: "https://api.factory.ai",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8_192,
		});
		expect(mediaCeilingBytesForModel(hostedFactoryDroid)).toBe(Math.floor((3_500_000 * 3) / 4));

		const customProxyFactoryDroid = buildModel({
			...hostedFactoryDroid,
			baseUrl: "https://proxy.example.invalid/v1",
		});
		expect(mediaCeilingBytesForModel(customProxyFactoryDroid)).toBe(defaultRawCeiling);
	});
});
