import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { initBeam } from "@oh-my-pi/pi-mnemopi/core/beam";
import { DeltaSync, EventType, MemoryEvent, MemoryStream } from "@oh-my-pi/pi-mnemopi/core/streaming";
import { TempDir } from "@oh-my-pi/pi-utils";
import { closing } from "./helpers/Umnemopi2";

const added = (id: string) => new MemoryEvent({ event_type: EventType.MEMORY_ADDED, memory_id: id });

it("round-trips Python-shaped event wire JSON", () => {
	const event = added("mem_123");
	const wire = JSON.parse(event.toJSON());
	expect(wire).toMatchObject({ event_type: "MEMORY_ADDED", memory_id: "mem_123" });
	expect(MemoryEvent.fromDict(wire)).toMatchObject({ eventType: EventType.MEMORY_ADDED, memoryId: "mem_123" });
});

describe("MemoryStream", () => {
	it("isolates callback errors and delivers only subscribed event types", async () => {
		const stream = new MemoryStream(10);
		const calls: string[] = [];
		stream.on(EventType.MEMORY_ADDED, () => {
			throw new Error("boom");
		});
		stream.on(EventType.MEMORY_ADDED, event => calls.push(event.memoryId));
		stream.onAny(event => calls.push(`any:${event.memoryId}`));
		const iterator = stream.listen([EventType.MEMORY_RECALLED]);
		const next = iterator.next();
		stream.emit(added("a"));
		stream.emit(new MemoryEvent({ event_type: EventType.MEMORY_RECALLED, memory_id: "b" }));
		expect(calls).toEqual(["a", "any:a", "any:b"]);
		await expect(next).resolves.toMatchObject({ value: { memoryId: "b" }, done: false });
		await iterator.return();
	});

	it("keeps a bounded filterable buffer", () => {
		const stream = new MemoryStream(3);
		stream.emit(added("old"));
		const since = new Date().toISOString();
		stream.emit(new MemoryEvent({ event_type: EventType.MEMORY_RECALLED, memory_id: "b" }));
		stream.emit(added("c"));
		stream.emit(added("d"));
		expect(stream.getBuffer().map(event => event.memoryId)).toEqual(["b", "c", "d"]);
		expect(stream.getBuffer([EventType.MEMORY_ADDED], since).map(event => event.memoryId)).toEqual(["c", "d"]);
		stream.clearBuffer();
		expect(stream.getBuffer()).toHaveLength(0);
	});
});

describe("DeltaSync", () => {
	it("computes, applies, and persists checkpoints for allowed tables", () => {
		using root = TempDir.createSync();
		using db = closing(new Database(":memory:"));
		initBeam(db);
		db.run(
			"INSERT INTO working_memory (id, content, source, timestamp, session_id, importance) VALUES ('wm1', 'Memory 1', 'test', '2026-01-01T00:00:00', 's', 0.5)",
		);
		const sync = new DeltaSync({ db }, root.path());
		expect(sync.computeDelta("peer", "working_memory")).toEqual([
			expect.objectContaining({ id: "wm1", content: "Memory 1" }),
		]);
		const stats = sync.applyDelta(
			"peer",
			[{ id: "wm2", content: "Imported", source: "remote", importance: 0.9 }],
			"working_memory",
		);
		expect(stats.inserted).toBe(1);
		expect(db.query("SELECT content FROM working_memory WHERE id = 'wm2'").get()).toEqual({ content: "Imported" });
		expect(new DeltaSync({ db }, root.path()).getCheckpoint("peer")?.peerId).toBe("peer");
	});
});
