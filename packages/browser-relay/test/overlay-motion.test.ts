import { expect, it } from "bun:test";
import { minimumJerk, planTrip, tripDuration, tripPointAt } from "../extension/overlay/motion";

const origin = { x: 0, y: 0 };
const horizontal = (x: number) => planTrip(origin, { x, y: 0 });

it.each([
	[0.49, 0],
	[0.5, 140],
	[24, 150],
	[168, 290],
	[5000, 380],
])("times a %dpx move at %dms across the snap, floor, logarithmic and cap ranges", (distance, ms) => {
	expect(tripDuration(distance)).toBe(ms);
});

it("eases symmetrically from rest and clamps outside the trip", () => {
	expect([-1, 0, 0.5, 1, 2].map(minimumJerk)).toEqual([0, 0, 0.5, 1, 1]);
	expect(minimumJerk(0.25) + minimumJerk(0.75)).toBeCloseTo(1, 12);
	expect(minimumJerk(0.05)).toBeLessThan(0.002);
});

it.each<[number, "x" | "y", number, number, number, number]>([
	[100, "x", 1.5, 3, 9, 10],
	[900, "y", 2, 4, 28, 30],
])(
	"bows and overshoots a %dpx reach along %s, settling back on target",
	(distance, axis, slipMin, slipMax, bowMin, bowMax) => {
		const target = axis === "x" ? { x: distance, y: 0 } : { x: 0, y: distance };
		const normal = axis === "x" ? "y" : "x";
		const { points } = planTrip(origin, target);
		const along = points.map(point => point[axis]);
		const peak = along.indexOf(Math.max(...along));
		const overshoot = along[peak] - distance;
		const bow = -Math.min(...points.map(point => point[normal]));
		expect(overshoot).toBeGreaterThan(slipMin);
		expect(overshoot).toBeLessThanOrEqual(slipMax);
		expect(bow).toBeGreaterThan(bowMin);
		expect(bow).toBeLessThanOrEqual(bowMax);
		expect(peak).toBeGreaterThanOrEqual(11);
		for (let i = 1; i <= peak; i++) expect(along[i]).toBeGreaterThanOrEqual(along[i - 1]);
		for (let i = peak + 1; i < along.length; i++) expect(along[i]).toBeLessThanOrEqual(along[i - 1]);
		expect(points.at(-1)).toEqual(target);
	},
);

it("flips which side it bows to at the elbow direction (0.6, 0.8)", () => {
	for (const [y, side] of [
		[79, -1],
		[81, 1],
	]) {
		const middle = planTrip(origin, { x: 60, y }).points[8];
		expect(Math.sign(60 * middle.y - y * middle.x)).toBe(side);
	}
});

it("leans in the direction of fast travel and is upright at either end", () => {
	const right = horizontal(800).leanDeg;
	const peak = Math.max(...right);
	expect([right[0], right.at(-1)]).toEqual([0, 0]);
	expect(peak).toBeGreaterThan(6);
	expect(peak).toBeLessThan(9);
	expect(Math.min(...horizontal(-800).leanDeg)).toBeCloseTo(-peak, 1);
	expect(Math.max(...horizontal(12).leanDeg.map(Math.abs))).toBeLessThan(1);
});

it("samples from start to target and interpolates when a trip is redirected", () => {
	const from = { x: 50, y: 50 };
	const to = { x: 450, y: 250 };
	const trip = planTrip(from, to);
	expect(trip.points).toHaveLength(17);
	expect(trip.leanDeg).toHaveLength(trip.points.length);
	expect(trip.durationMs).toBe(tripDuration(Math.hypot(400, 200)));
	expect([-10, 0, trip.durationMs, trip.durationMs + 500].map(ms => tripPointAt(trip, ms))).toEqual([
		from,
		from,
		to,
		to,
	]);

	const step = trip.durationMs / 16;
	const atSample = tripPointAt(trip, step * 5);
	const between = tripPointAt(trip, step * 5.25);
	for (const axis of ["x", "y"] as const) {
		expect(atSample[axis]).toBeCloseTo(trip.points[5][axis], 9);
		expect(between[axis]).toBeCloseTo(trip.points[5][axis] * 0.75 + trip.points[6][axis] * 0.25, 9);
	}
	expect(planTrip(between, { x: 60, y: 400 }).points[0]).toEqual(between);
});

it("places even the first sample on the target when the move snaps", () => {
	const target = { x: 0.1, y: 0 };
	const trip = planTrip(origin, target);
	expect(trip).toEqual({ durationMs: 0, points: [target], leanDeg: [0] });
	expect(tripPointAt(trip, 0)).toEqual(target);
});
