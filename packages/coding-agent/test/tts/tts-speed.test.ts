import { expect, test } from "bun:test";
import { resolveTtsSpeed, TTS_LOCAL_MODELS, ttsDurationDelta } from "../../src/tts/models";

test.each([
	[1.1, 1.1],
	[0.1, 0.8],
	[0, 0.8],
	[-2, 0.8],
	[9, 1.3],
	[undefined, 1],
	[Number.NaN, 1],
	[Number.POSITIVE_INFINITY, 1],
])("resolveTtsSpeed(%p) clamps to the band, defaulting to 1 → %p", (rate, speed) => {
	expect(resolveTtsSpeed(rate)).toBe(speed);
});

test("maps speed onto the duration_delta curve, clamped to its endpoints", () => {
	const spec = TTS_LOCAL_MODELS[0]!;
	expect([0.5, 2, 1].map(speed => ttsDurationDelta(spec, speed))).toEqual([0.5, -0.5, 0]);
	expect(ttsDurationDelta(spec, 1.04)).toBeCloseTo(-0.05, 10);
});
