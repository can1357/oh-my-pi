import { describe, expect, it } from "bun:test";
import { BeamMemory } from "@oh-my-pi/pi-mnemopi/core/beam";
import { parseQueryTime, temporalBoost } from "@oh-my-pi/pi-mnemopi/core/beam/recall";
import { owned } from "./helpers/Umnemopi1";

const QUERY_TIME = "2026-05-30T12:00:00.000Z";
const makeBeam = () => owned(new BeamMemory({ sessionId: "temporal", dbPath: ":memory:" }));

describe("temporal recall scoring", () => {
	it.each([
		["2026-04-28T12:00:00.000Z", 24, 0.368],
		["2026-04-26T12:00:00.000Z", 24, 0.05],
		["not-a-date", 24, 0],
		["2026-04-29T15:00:00.000Z", 24, 1],
		["2026-04-29T09:00:00+00:00", 3, 0.368],
	] as const)("scores timestamp %s at a %i hour halflife", (timestamp, halflife, score) => {
		expect(temporalBoost(timestamp, new Date("2026-04-29T12:00:00.000Z"), halflife)).toBeCloseTo(score, 3);
	});

	it.each([
		["2026-04-29", "2026-04-29T00:00:00.000Z"],
		["2026-04-29T12:00:00", "2026-04-29T12:00:00.000Z"],
		["2026-04-29T15:00:00+03:00", "2026-04-29T12:00:00.000Z"],
		[new Date("2026-04-29T12:00:00.000Z"), "2026-04-29T12:00:00.000Z"],
	] as const)("parses %s as a UTC instant", (input, expected) => {
		expect(parseQueryTime(input).toISOString()).toBe(expected);
	});

	it("rejects malformed query times", () => {
		for (const input of ["not-a-date", 12345 as never]) expect(() => parseQueryTime(input)).toThrow();
	});

	it("applies temporal weight and per-call halflife to working memory ranking", async () => {
		using beam = makeBeam();
		const older = beam.remember("Meeting about project alpha");
		const newer = beam.remember("Meeting about project beta");
		// Compare old event timestamps without also expiring the fixtures.
		beam.db.run("UPDATE working_memory SET timestamp = CASE WHEN id = ? THEN ? ELSE ? END", [
			older,
			"2026-05-25T12:00:00.000Z",
			"2026-05-30T10:00:00.000Z",
		]);
		const queryTime = QUERY_TIME;
		const unweighted = await beam.recall("meeting", 2, { queryTime });
		const disabled = await beam.recall("meeting", 2, { queryTime, temporalWeight: 0 });
		expect(disabled.map(row => [row.id, row.score])).toEqual(unweighted.map(row => [row.id, row.score]));

		const options = { queryTime, temporalWeight: 0.5 };
		const short = await beam.recall("meeting", 2, { ...options, temporalHalflife: 6 });
		const long = await beam.recall("meeting", 2, { ...options, temporalHalflife: 168 });
		expect(short.map(row => row.id)).toEqual([newer, older]);
		expect(short[0]?.score ?? 0).toBeGreaterThan(short[1]?.score ?? 1);
		expect(short[0]?.temporal_score ?? 0).toBeGreaterThan(short[1]?.temporal_score ?? 1);
		expect(long[1]?.score ?? 0).toBeGreaterThan(short[1]?.score ?? 1);
	});

	it.each([
		["incident alpha on 2026-05-29", undefined, undefined],
		["incident alpha", "2026-05-29T12:00:00.000Z", 1],
	] as const)("ranks episodic results by the temporal target for %s", async (query, queryTime, temporalWeight) => {
		using beam = makeBeam();
		for (const date of ["2026-05-10", "2026-05-29"]) {
			beam.db.run(
				`INSERT INTO episodic_memory (id, content, source, timestamp, session_id, scope, event_date)
				VALUES (?, 'incident alpha resolved by rotating credentials', 'test', ?, ?, 'global', ?)`,
				[date, `${date}T09:00:00.000Z`, beam.sessionId, date],
			);
		}
		const hits = await beam.recall(query, 2, {
			includeWorking: false,
			temporalHalflife: 12,
			queryTime,
			temporalWeight,
		});
		expect(hits.map(row => row.id)).toEqual(["2026-05-29", "2026-05-10"]);
		expect(hits[0]?.temporal_score ?? 0).toBeGreaterThan(hits[1]?.temporal_score ?? 1);
	});
});
