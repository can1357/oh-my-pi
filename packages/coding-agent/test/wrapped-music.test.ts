import { describe, expect, it } from "bun:test";
import { createKeygenSynth, renderKeygenLoop } from "@oh-my-pi/pi-coding-agent/wrapped/music";

const SAMPLE_RATE = 22_050;

describe("keygen music render", () => {
	const render = renderKeygenLoop(SAMPLE_RATE, 2);
	const { samples, loopStarts } = render;

	it("is deterministic", () => {
		expect(renderKeygenLoop(SAMPLE_RATE, 2).samples).toEqual(samples);
	});

	it("loops for 45–70 s and stays within level bounds without DC", () => {
		const loopSeconds = (loopStarts[1] - loopStarts[0]) / SAMPLE_RATE;
		expect(loopSeconds).toBeGreaterThan(45);
		expect(loopSeconds).toBeLessThan(70);
		let peak = 0;
		let sum = 0;
		let squares = 0;
		let nonFinite = 0;
		for (const v of samples) {
			if (!Number.isFinite(v)) nonFinite++;
			peak = Math.max(peak, Math.abs(v));
			sum += v;
			squares += v * v;
		}
		expect(nonFinite).toBe(0);
		expect(peak).toBeLessThanOrEqual(0.9);
		const rms = Math.sqrt(squares / samples.length);
		expect(rms).toBeGreaterThan(0.05);
		expect(rms).toBeLessThan(0.4);
		expect(Math.abs(sum / samples.length)).toBeLessThan(1e-3);
	});

	it("streams identically when chunks split at the loop seam", () => {
		const synth = createKeygenSynth(SAMPLE_RATE);
		const streamed: Float32Array = new Float32Array(samples.length);
		const cuts = [loopStarts[0], loopStarts[1], samples.length];
		let from = 0;
		for (const cut of cuts) {
			const chunk = new Float32Array(cut - from);
			synth.render(chunk);
			streamed.set(chunk, from);
			from = cut;
		}
		expect(streamed).toEqual(samples);
	});

	it("has no click at the loop seams", () => {
		for (const seam of loopStarts.slice(0, 2)) {
			let maxStep = 0;
			for (let i = seam - 16; i < seam + 16; i++) maxStep = Math.max(maxStep, Math.abs(samples[i] - samples[i - 1]));
			expect(maxStep).toBeLessThan(0.25);
		}
	});
});
