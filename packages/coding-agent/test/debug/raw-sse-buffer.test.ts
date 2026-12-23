import { heapStats } from "bun:jsc";
import { expect, it } from "bun:test";
import {
	RawSseDebugBuffer,
	type RawSseDebugRecord,
	RawSseMirror,
	rawSseRecordLines,
} from "../../src/debug/raw-sse-buffer";
import { liveAfterGc } from "../helpers/gc";

/** An event record with `sequence` and a `data:` line of its own. */
function eventRecord(sequence: number): RawSseDebugRecord {
	return {
		kind: "event",
		sequence,
		timestamp: sequence,
		event: null,
		raw: [`data: ${sequence}`],
		truncated: false,
		originalChars: 0,
	};
}

/** Let the mirror's pending start/stop continuations run (no wall-clock wait). */
async function settle(): Promise<void> {
	for (let i = 0; i < 3; i++) await Promise.resolve();
}

// Regression: a buffer kept records it evicted past its 1,000-event bound until the evicted prefix was compacted.
it("frees an evicted raw SSE record at once", async () => {
	const TRACKED = 5;
	const APPENDS = 1_000 + TRACKED;
	const buffer = new RawSseDebugBuffer();
	const tracked: WeakRef<string[]>[] = [];
	for (let i = 1; i <= TRACKED; i++) {
		buffer.recordEvent({ event: null, data: "{}", raw: [`data: ${i}`] });
		const record = buffer.snapshot().records.at(-1);
		if (record?.kind !== "event") throw new Error("Expected a retained event");
		tracked.push(new WeakRef(record.raw));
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

it("does not retain large backing strings through short raw SSE lines", async () => {
	const count = 48;
	const eventLength = 32;
	const lineLength = 256;
	const chunkLength = 2 * 1024 * 1024;
	const buffer = new RawSseDebugBuffer();
	Bun.gc(true);
	const before = heapStats().heapSize;
	for (let i = 0; i < count; i++) {
		const chunk = Buffer.alloc(chunkLength, 65 + (i % 26)).toString("latin1");
		const eventName = chunk.slice(0, eventLength);
		const line = chunk.slice(eventLength, eventLength + lineLength);
		buffer.recordEvent({ event: eventName, data: "{}", raw: [line] });
	}
	await Bun.sleep(0);
	Bun.gc(true);
	// Allow for allocator noise and conservative retention of the last chunk.
	expect(heapStats().heapSize - before).toBeLessThan(16 * 1024 * 1024);
	const snapshot = buffer.snapshot();
	expect(snapshot.droppedRecords).toBe(0);
	expect(snapshot.records.map(record => (record.kind === "event" ? record.event : null))).toEqual(
		Array.from({ length: count }, (_, i) => String.fromCharCode(65 + (i % 26)).repeat(eventLength)),
	);
	expect(snapshot.records.flatMap(rawSseRecordLines)).toEqual(
		Array.from({ length: count }, (_, i) => String.fromCharCode(65 + (i % 26)).repeat(lineLength)),
	);
});

// A mirror of a remote capture must show what the home shows: the same records, dropped markers and counters.
it("round-trips a capture through since/apply, counters included", () => {
	const home = new RawSseDebugBuffer();
	home.recordEvent({ event: "message_start", data: "{}", raw: ["event: message_start", "data: {}"] });
	home.recordResponse({ status: 200, headers: {}, requestId: "req_1" });
	home.recordEvent({ event: null, data: "{}", raw: ['data: {"a":1}'] });

	const mirror = new RawSseDebugBuffer();
	mirror.apply(home.since(0));
	expect(mirror.toRawText()).toBe(home.toRawText());
	expect(mirror.snapshot()).toEqual(home.snapshot());

	// Only records appended after the handed-out sequence travel next.
	home.recordEvent({ event: "message_stop", data: "{}", raw: ["event: message_stop"] });
	const delta = home.since(3);
	expect(delta.records.map(record => record.sequence)).toEqual([4]);
	mirror.apply(delta);
	expect(mirror.toRawText()).toBe(home.toRawText());
});

// The viewer's source for a worker-homed session: it must watch the home only while something subscribes.
it("watches a remote capture only while subscribed, applying what the home sends", async () => {
	let watches = 0;
	let stops = 0;
	const mirror = new RawSseMirror(async sink => {
		watches += 1;
		sink({
			records: [eventRecord(watches)],
			droppedRecords: 0,
			droppedChars: 0,
			totalEvents: watches,
			lastUpdatedAt: watches,
		});
		return () => {
			stops += 1;
		};
	});
	expect(mirror.snapshot().records).toEqual([]);

	const first = mirror.subscribe(() => {});
	await settle();
	expect(watches).toBe(1);
	expect(mirror.snapshot().records.map(record => record.sequence)).toEqual([1]);

	// A second subscriber rides the running watch; only the first one starts it.
	const second = mirror.subscribe(() => {});
	await settle();
	expect(watches).toBe(1);
	first();
	expect(stops).toBe(0);
	second();
	await settle();
	expect(stops).toBe(1);

	// Refocusing the viewer starts the watch again.
	const third = mirror.subscribe(() => {});
	await settle();
	expect(watches).toBe(2);
	third();
});
