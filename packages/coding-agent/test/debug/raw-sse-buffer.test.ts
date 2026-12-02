import { expect, it } from "bun:test";
import { RawSseDebugBuffer, rawSseRecordLines } from "../../src/debug/raw-sse-buffer";
import { liveAfterGc } from "../helpers/gc";

// Regression: a buffer kept records it evicted past its 1,000-event bound until the evicted prefix was compacted.
it("frees an evicted raw SSE record at once", async () => {
	const TRACKED = 5;
	const APPENDS = 1_000 + TRACKED;
	const buffer = new RawSseDebugBuffer();
	// The buffer keeps an event's `raw` by reference, so each tracked array is reached only through its record.
	const tracked: WeakRef<string[]>[] = [];
	for (let i = 1; i <= TRACKED; i++) {
		const raw = [`data: ${i}`];
		buffer.recordEvent({ event: null, data: "{}", raw });
		tracked.push(new WeakRef(raw));
	}
	// Five evictions are far fewer than the 1,000 that compact the arrays: only a slot cleared at eviction frees them.
	for (let i = TRACKED + 1; i <= APPENDS; i++) buffer.recordEvent({ event: null, data: "{}", raw: [`data: ${i}`] });

	// One survivor is allowed: the conservative stack scan can pin the last object dropped.
	expect(await liveAfterGc(tracked)).toBeLessThanOrEqual(1);

	const snapshot = buffer.snapshot();
	expect(snapshot.droppedRecords).toBe(TRACKED);
	expect(snapshot.totalEvents).toBe(APPENDS);
	expect(snapshot.records.map(record => record.sequence)).toEqual(
		Array.from({ length: 1_000 }, (_, idx) => TRACKED + 1 + idx),
	);
	expect(rawSseRecordLines(snapshot.records[0])).toEqual([`data: ${TRACKED + 1}`]);

	// Each dropped "data: N" is 7 chars, 9 with its line and record newlines: 5 of them are 45.
	const text = buffer.toRawText();
	expect(text.startsWith(": omp-debug-dropped records=5 chars=45\n\n")).toBe(true);
	expect(
		text
			.split("\n")
			.filter(line => line.startsWith("data: "))
			.map(line => Number(line.slice(6))),
	).toEqual(Array.from({ length: 1_000 }, (_, idx) => TRACKED + 1 + idx));
});
