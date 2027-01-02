import { expect, it } from "bun:test";
import { Trail } from "../extension/overlay/drag";
import fixture from "./fixtures/cursor-trail.generated.json" with { type: "json" };

it("lays the native comet's marks for the same drag, point for point", () => {
	const [[t0, x0, y0], ...moves] = fixture.moves as [number, number, number][];
	for (const query of fixture.queries) {
		const trail = new Trail({ x: x0!, y: y0! }, t0!, fixture.palette);
		let head = { x: x0!, y: y0! };
		for (const [t, x, y] of moves) {
			if (t > query.t) break;
			trail.travel(head, { x, y }, t);
			head = { x, y };
		}
		trail.mark(head, query.t);
		const marks = trail.lit
			.slice(0, trail.count)
			.map(m => [
				m.x - Math.round(head.x),
				m.y - Math.round(head.y),
				Number.parseInt(m.css.slice(1), 16),
				Math.round(Math.min(1, Math.max(0, m.alpha)) * 255),
			]);
		expect({ t: query.t, marks }).toEqual(query);
	}
});
