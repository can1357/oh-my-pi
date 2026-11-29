import { describe, expect, it } from "bun:test";
import { RawSseDebugBuffer, rawSseRecordLines } from "../../src/debug/raw-sse-buffer";
import { liveAfterGc } from "../helpers/gc";

/** Events the buffer evicts in the test: each has a `raw` line array of its own, which the test tracks. */
const TRACKED = 5;

/**
 * Records events 1..{@link TRACKED}, each with a `raw` line array of its own, and returns a WeakRef on each array.
 * The buffer keeps an event's `raw` by reference, so each array is reached only through the buffer's record.
 */
function recordTrackedEvents(buffer: RawSseDebugBuffer): WeakRef<string[]>[] {
	const refs: WeakRef<string[]>[] = [];
	for (let i = 1; i <= TRACKED; i++) {
		const raw = [`data: ${i}`];
		buffer.recordEvent({ event: null, data: "{}", raw });
		refs.push(new WeakRef(raw));
	}
	return refs;
}

describe("RawSseDebugBuffer", () => {
	// If this regresses, a session's buffer keeps the records it evicted past its bounds of 1,000 events and
	// 512,000 characters, until the evicted prefix is compacted.
	it("frees an evicted record at once", async () => {
		const buffer = new RawSseDebugBuffer();
		const tracked = recordTrackedEvents(buffer);
		// Events 6..1005: five past the 1,000-event bound evict events 1..5. Five evictions are far fewer than
		// the 1,000 that compact the arrays, and the evicted prefix stays shorter than the live window, so only a
		// slot cleared at eviction lets those events go.
		const APPENDS = 1_000 + TRACKED;
		for (let i = TRACKED + 1; i <= APPENDS; i++) {
			buffer.recordEvent({ event: null, data: "{}", raw: [`data: ${i}`] });
		}

		// One survivor is allowed: the conservative stack scan can pin the last object dropped.
		expect(await liveAfterGc(tracked)).toBeLessThanOrEqual(1);

		// Read only after the collection, so the buffer stays live through it. The live window is events
		// 6..1005, oldest first, and events 1..5 count as dropped.
		const snapshot = buffer.snapshot();
		expect(snapshot.droppedRecords).toBe(TRACKED);
		expect(snapshot.totalEvents).toBe(APPENDS);
		expect(snapshot.records).toHaveLength(1_000);
		expect(snapshot.records.every((record, idx) => record.sequence === TRACKED + 1 + idx)).toBe(true);
		expect(rawSseRecordLines(snapshot.records[0])).toEqual([`data: ${TRACKED + 1}`]);
		expect(rawSseRecordLines(snapshot.records[999])).toEqual([`data: ${APPENDS}`]);

		// Each dropped event's "data: N" is 7 chars, 9 with its line and record newlines: 5 of them are 45.
		const text = buffer.toRawText();
		expect(text.startsWith(": omp-debug-dropped records=5 chars=45\n\n")).toBe(true);
		const dataLines = text
			.split("\n")
			.filter(line => line.startsWith("data: "))
			.map(line => Number(line.slice("data: ".length)));
		expect(dataLines).toHaveLength(1_000);
		expect(dataLines.every((n, idx) => n === TRACKED + 1 + idx)).toBe(true);
	});
});
