import { describe, expect, test } from "bun:test";
import { WeakValueMap } from "../src/weak-value-map";

const KEYS = Array.from({ length: 8 }, (_, index) => `key-${index}`);

/** Sets a fresh value under each key; kept out of the test body so no local holds a value. */
function setUnheld(map: WeakValueMap<string, object>): void {
	for (const key of KEYS) map.set(key, { key });
}

/**
 * How many keys still read a value after full collections across a few event-loop turns. A WeakRef target lives
 * until the task that created or dereferenced it ends, so each turn first ends the task with a zero-length sleep
 * (no wall-clock wait; fake timers cannot end a task). Bun's conservative stack scan can pin the most recently
 * dropped object, so callers tolerate one survivor. Returns right after a collection, before the cleanup
 * callbacks it queued run.
 */
async function liveAfterGc(map: WeakValueMap<string, object>): Promise<number> {
	let live = KEYS.length;
	for (let turn = 0; turn < 20 && live > 0; turn++) {
		await Bun.sleep(0);
		Bun.gc(true);
		live = KEYS.filter(key => map.get(key) !== undefined).length;
	}
	return live;
}

describe("WeakValueMap", () => {
	test("returns a value while it is held and forgets it once it is collected", async () => {
		const map = new WeakValueMap<string, object>();
		const held = { key: "held" };
		map.set("held", held);
		setUnheld(map);
		// A map that kept its values would keep every large shared copy alive after its last holder dropped it.
		expect(await liveAfterGc(map)).toBeLessThanOrEqual(1);
		expect(map.get("held")).toBe(held);
	});

	test("a collected value's cleanup leaves a newer value of its key in place", async () => {
		const map = new WeakValueMap<string, object>();
		setUnheld(map);
		expect(await liveAfterGc(map)).toBeLessThanOrEqual(1);
		// That collection queued a cleanup for each dropped value; set newer values before those cleanups run.
		const newer: object[] = [];
		for (const key of KEYS) {
			const value = { key };
			map.set(key, value);
			newer.push(value);
		}
		// End the task, collect, and end the task again so the queued cleanups run.
		await Bun.sleep(0);
		Bun.gc(true);
		await Bun.sleep(0);
		// A cleanup that deleted by key alone would drop the newer values; later holders would build new copies.
		expect(KEYS.filter((key, index) => map.get(key) !== newer[index])).toEqual([]);
	});

	test("delete and clear forget entries whose values are still held", () => {
		const map = new WeakValueMap<string, object>();
		const first = { key: "first" };
		const second = { key: "second" };
		map.set("first", first);
		map.set("second", second);
		// A forgotten entry must stay forgotten, or a holder would get a copy its owner dropped as stale.
		expect(map.delete("first")).toBe(true);
		expect(map.delete("first")).toBe(false);
		expect(map.get("first")).toBeUndefined();
		expect(map.get("second")).toBe(second);
		map.clear();
		expect(map.get("second")).toBeUndefined();
	});
});
