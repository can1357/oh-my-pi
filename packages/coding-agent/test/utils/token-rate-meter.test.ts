/**
 * Contracts: working-row live tok/s meter.
 *
 * 1. Inertia: a short burst (a write's args at 3× the settled rate) nudges the
 *    reading in proportion to its token mass instead of replacing it, while a
 *    sustained change converges within the longest half-life.
 * 2. Only stream time counts: tool execution between messages neither decays
 *    nor dilutes the reading, and it holds across it.
 * 3. Billed-but-unstreamed tokens are additive: a fixed per-message overhead
 *    learned from small tool calls never amplifies a later fast visible burst,
 *    and hidden pre-delta reasoning is charged against its silent span.
 *    Hidden reasoning learned from thinking turns is credited only while a
 *    message is thinking, never to a fully streamed write.
 * 4. Too few tokens is no reading, not a spurious one; reset blanks it.
 * 5. A mirror fed a snapshot whenever the meter's revision moves, and the
 *    streamed text otherwise, reads exactly what the meter reads.
 */
import { describe, expect, it } from "bun:test";
import { type TokenRateDelta, TokenRateMeter, TokenRateMirror } from "../../src/utils/token-rate";

const words = (text: string) => text.split(/\s+/).filter(Boolean).length;

/** Stream `perDelta` words of `kind` every 100ms from `from` to `to`. */
function stream(
	meter: TokenRateMeter,
	from: number,
	to: number,
	perDelta: number,
	kind: TokenRateDelta = "text_delta",
) {
	const delta = `${"w ".repeat(perDelta)}`;
	for (let t = from; t < to; t += 100) meter.push(delta, kind, t);
}

/** `count` messages of 600 tokens over 10s at 60 tok/s, 5s tool gaps, billed as counted. Returns the clock. */
function settle(meter: TokenRateMeter, count: number, billed = 600): number {
	let clock = 0;
	for (let i = 0; i < count; i++) {
		meter.begin(clock);
		stream(meter, clock, clock + 10_000, 6);
		clock += 10_000;
		meter.end(billed, clock);
		clock += 5_000;
	}
	return clock;
}

describe("TokenRateMeter", () => {
	it("reports null until enough tokens and stream time have accumulated", () => {
		const meter = new TokenRateMeter(words);
		expect(meter.rate(0)).toBeNull();
		meter.begin(0);
		// A provider's first buffered chunk: 300 tokens in one delta is not a rate yet.
		meter.push("w ".repeat(300), "text_delta", 500);
		expect(meter.rate(600)).toBeNull();
		stream(meter, 600, 10_000, 6);
		expect(meter.rate(10_000)).toBeGreaterThan(80);
		expect(meter.rate(10_000)).toBeLessThan(100);
	});

	it("holds across tool execution and is only nudged by a short burst", () => {
		const meter = new TokenRateMeter(words);
		const clock = settle(meter, 6);
		expect(meter.rate(clock)).toBeCloseTo(60, 0);
		expect(meter.rate(clock + 60_000)).toBeCloseTo(60, 0);
		// 2s write-args burst at 200 tok/s.
		meter.begin(clock);
		stream(meter, clock, clock + 2000, 20);
		const peak = meter.rate(clock + 2000) ?? 0;
		expect(peak).toBeGreaterThan(60);
		expect(peak).toBeLessThan(80);
	});

	it("converges to a sustained new rate within the longest half-life", () => {
		const meter = new TokenRateMeter(words);
		const clock = settle(meter, 6);
		meter.begin(clock);
		stream(meter, clock, clock + 80_000, 20);
		const after = meter.rate(clock + 80_000) ?? 0;
		expect(after).toBeGreaterThan(150);
		expect(after).toBeLessThan(200);
	});

	it("charges hidden pre-delta reasoning against its silent span", () => {
		const meter = new TokenRateMeter(words);
		// 20s of silence, then a 2-token tool call; the provider bills 1500.
		meter.begin(0);
		meter.push("x y", "toolcall_delta", 20_000);
		meter.end(1500, 20_100);
		expect(meter.rate(20_100)).toBeCloseTo(1500 / 20.1, 0);
	});

	it("never amplifies a visible burst by overhead learned from small tool calls", () => {
		const meter = new TokenRateMeter(words);
		// Ten 25-token tool calls over 2s each, billed 80 (a ~55-token envelope) → ~40 tok/s.
		let clock = 0;
		for (let i = 0; i < 10; i++) {
			meter.begin(clock);
			meter.push("w ".repeat(25), "toolcall_delta", clock + 1500);
			clock += 2000;
			meter.end(80, clock);
			clock += 3000;
		}
		expect(meter.rate(clock)).toBeCloseTo(40, -1);
		// A write streams 2000 visible tokens over 20s at a true 100 tok/s. A
		// multiplicative fit (80/25 ≈ 3×) would read ~300; additive stays honest.
		meter.begin(clock);
		let peak = 0;
		for (let t = 0; t < 20_000; t += 100) {
			meter.push("w ".repeat(10), "toolcall_delta", clock + t);
			peak = Math.max(peak, meter.rate(clock + t) ?? 0);
		}
		expect(peak).toBeLessThan(115);
		meter.end(2055, clock + 20_000);
		expect(meter.rate(clock + 20_000)).toBeGreaterThan(80);
		expect(meter.rate(clock + 20_000)).toBeLessThan(105);
	});

	describe("after summarized-thinking turns", () => {
		/**
		 * Three turns of 60s thinking streaming 20 tok/s of summary while the
		 * provider bills 140 tok/s, each closed by a 2s, 100-token tool call.
		 * Returns the clock.
		 */
		function thinkingTurns(meter: TokenRateMeter): number {
			let clock = 0;
			for (let i = 0; i < 3; i++) {
				meter.begin(clock);
				stream(meter, clock, clock + 60_000, 2, "thinking_delta");
				stream(meter, clock + 60_000, clock + 62_000, 5, "toolcall_delta");
				clock += 62_000;
				meter.end(60 * 140 + 100, clock);
				clock += 3_000;
			}
			return clock;
		}

		it("credits the learned hidden rate while the next message thinks", () => {
			const meter = new TokenRateMeter(words);
			const clock = thinkingTurns(meter);
			meter.begin(clock);
			stream(meter, clock, clock + 30_000, 2, "thinking_delta");
			// Visible summary alone is 20 tok/s; the provider is generating ~140.
			expect(meter.rate(clock + 30_000)).toBeGreaterThan(110);
		});

		it("reads a fully streamed write at its own rate", () => {
			const meter = new TokenRateMeter(words);
			const clock = thinkingTurns(meter);
			// A 5-minute write streaming 140 tok/s of tool-call args, nothing hidden.
			meter.begin(clock);
			let peak = 0;
			for (let t = 0; t < 300_000; t += 100) {
				meter.push("w ".repeat(14), "toolcall_delta", clock + t);
				if (t >= 30_000) peak = Math.max(peak, meter.rate(clock + t) ?? 0);
			}
			expect(peak).toBeLessThan(150);
			meter.end(42_000, clock + 300_000);
			expect(meter.rate(clock + 300_000)).toBeCloseTo(140, -1);
		});
	});

	it("blanks on reset", () => {
		const meter = new TokenRateMeter(words);
		const clock = settle(meter, 2);
		meter.reset();
		expect(meter.rate(clock)).toBeNull();
	});

	it("seed shows a completed turn's rate immediately and it holds like a settled turn", () => {
		const meter = new TokenRateMeter(words);
		// 600 tokens over 10s (60 tok/s).
		meter.seed(600, 10_000);
		expect(meter.rate(1_000)).toBeCloseTo(60, 0);
		expect(meter.rate(61_000)).toBeCloseTo(60, 0);
	});

	it("seed scales small turns past the evidence gate without changing the rate", () => {
		const meter = new TokenRateMeter(words);
		// 120 tokens over 2s (60 tok/s) is below the gate unscaled.
		meter.seed(120, 2_000);
		expect(meter.rate(0)).toBeCloseTo(60, 0);
		// Invalid seeds blank the meter instead of throwing or showing garbage.
		meter.seed(0, 2_000);
		expect(meter.rate(0)).toBeNull();
	});

	it("a new turn blends with the seeded baseline instead of replacing it", () => {
		const meter = new TokenRateMeter(words);
		meter.seed(600, 10_000);
		meter.begin(5_000);
		// 10s at 30 tok/s against a 60 tok/s baseline: the reading sits between.
		stream(meter, 5_000, 15_000, 3);
		const blended = meter.rate(15_000) ?? 0;
		expect(blended).toBeGreaterThan(30);
		expect(blended).toBeLessThan(60);
	});

	it("a mirror following its revision reads exactly what the meter reads", () => {
		const meter = new TokenRateMeter(words);
		const mirror = new TokenRateMirror(words);
		let revision = -1;
		const sync = (delta?: string) => {
			if (meter.revision !== revision) {
				revision = meter.revision;
				mirror.apply(meter.snapshot());
			} else if (delta) mirror.append(delta);
		};
		const readings: Array<[number | null, number | null]> = [];
		const read = (t: number) => readings.push([meter.rate(t), mirror.rate(t)]);
		let clock = 0;
		for (let i = 0; i < 3; i++) {
			meter.begin(clock);
			sync();
			for (let t = clock; t < clock + 8_000; t += 70) {
				// Words split across deltas exercise the carried bucket tail.
				const delta = t % 490 === 0 ? "wo" : "rd w w w w w ";
				meter.push(delta, t < clock + 2_000 ? "thinking_delta" : "text_delta", t);
				sync(delta);
				if (t % 350 === 0) read(t + 20);
			}
			clock += 8_000;
			meter.end(900, clock);
			sync();
			read(clock + 3_000);
			clock += 3_000;
		}
		expect(readings.filter(([rate]) => rate !== null).length).toBeGreaterThan(readings.length / 2);
		for (const [rate, mirrored] of readings) expect(mirrored).toBe(rate);
	});
});
