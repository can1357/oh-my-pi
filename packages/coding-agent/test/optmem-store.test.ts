import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { OptmemConfig } from "@oh-my-pi/pi-coding-agent/optmem/config";
import {
	appendLog,
	clearStore,
	compress,
	cover,
	forget,
	logLen,
	note,
	noteMany,
	pending,
	pendingCount,
	recall,
	stats,
	storeExists,
	wake,
	zoom,
} from "@oh-my-pi/pi-coding-agent/optmem/store";

let temp: TempDir;
let config: OptmemConfig;

beforeEach(() => {
	temp = TempDir.createSync("optmem-store-");
	config = {
		dir: temp.join("memory"),
		wakeLines: 8,
		entryBytes: 280,
		autoWake: true,
	};
});

afterEach(() => {
	temp.removeSync();
});

function settleAll(): void {
	for (;;) {
		const [block] = pending(config.dir);
		if (!block) return;
		const result = compress(config, `${block.lo}-${block.hi - 1}`, `summary ${block.lo}-${block.hi - 1}`);
		expect(result.ok).toBe(true);
	}
}

describe("cover", () => {
	it("tiles the log with aligned power-of-two blocks", () => {
		for (const budget of [1, 2, 3, 5, 8, 16, 50, 96]) {
			for (let total = 0; total <= 300; total++) {
				const blocks = cover(total, budget);
				let at = 0;
				for (const block of blocks) {
					expect(block.lo).toBe(at);
					const size = block.hi - block.lo;
					expect(size).toBeGreaterThan(0);
					expect(size & (size - 1)).toBe(0);
					expect(block.lo % size).toBe(0);
					at = block.hi;
				}
				expect(at).toBe(total);
				// The budget is soft at non-power-of-two boundaries.
				expect(blocks.length).toBeLessThanOrEqual(Math.max(budget, Math.ceil(Math.log2(total + 1))));
			}
		}
	});

	it("keeps the present verbatim when the log fits", () => {
		expect(cover(4, 8)).toEqual([
			{ lo: 0, hi: 1 },
			{ lo: 1, hi: 2 },
			{ lo: 2, hi: 3 },
			{ lo: 3, hi: 4 },
		]);
		expect(cover(0, 8)).toEqual([]);
	});
});

describe("store", () => {
	it("writes fixed-width records, assigns ids, and reads them back", () => {
		expect(wake(config).text).toContain("No memories yet");
		const first = note(config, "the first memory");
		const second = note(config, "the second memory");
		expect(first.id).toBe(0);
		expect(second.id).toBe(1);
		expect(fs.statSync(path.join(config.dir, "LOG.txt")).size % 320).toBe(0);
		expect(logLen(config.dir)).toBe(2);
		const text = wake(config).text;
		expect(text).toContain("#0");
		expect(text).toContain("the first memory");
		expect(text).toContain("#1");
		expect(text).toContain("You are awake.");
	});

	it("stores a batch only when every item is valid", () => {
		expect(() => noteMany(config, ["good", "x".repeat(config.entryBytes + 1)])).toThrow("Too long");
		expect(storeExists(config)).toBe(false);
		const saved = noteMany(config, ["one", "two"]);
		expect(saved.ids).toEqual([0, 1]);
		expect(recall(config, "one").total).toBe(1);
	});

	it("rejects multi-line, empty, and oversized memories", () => {
		expect(() => note(config, "")).toThrow("Empty");
		expect(() => note(config, "one\ntwo")).toThrow("one line");
		expect(() => note(config, "x".repeat(config.entryBytes + 1))).toThrow("Too long");
	});

	it("needs every summary the cover asks for before waking", () => {
		appendLog(
			config,
			Array.from({ length: 40 }, (_, i) => ({ date: "2026-01-01", text: `memory ${i}` })),
		);
		const blocked = wake(config);
		expect(blocked.awake).toBe(false);
		expect(blocked.text).toContain("Cannot wake");
		expect(blocked.text).toContain("memory_compress");
		settleAll();
		expect(pendingCount(config.dir)).toBe(0);
		const awake = wake(config);
		expect(awake.awake).toBe(true);
		expect(awake.text).toContain("You are awake.");
	});

	it("builds blocks in order and refuses the wrong one", () => {
		appendLog(
			config,
			Array.from({ length: 8 }, (_, i) => ({ date: "2026-01-01", text: `memory ${i}` })),
		);
		const wrong = compress(config, "2-3", "the wrong block");
		expect(wrong.ok).toBe(false);
		expect(wrong.message).toContain("the next is 0-1");
		const first = compress(config, "0-1", "first pair");
		expect(first.ok).toBe(true);
		expect(first.next).toContain("2-3");
		const again = compress(config, "0-1", "first pair again");
		expect(again.ok).toBe(false);
		expect(again.message).toContain("already settled");
	});

	it("opens a node into its two halves and rebuilds after forget", () => {
		appendLog(
			config,
			Array.from({ length: 8 }, (_, i) => ({ date: "2026-01-01", text: `memory ${i}` })),
		);
		settleAll();
		expect(zoom(config, "0-3")).toContain("#0-1 summary 0-1");
		expect(zoom(config, "0-3")).toContain("#2-3 summary 2-3");
		const dropped = forget(config, "0-1");
		expect(dropped.ok).toBe(true);
		expect(dropped.message).toContain("from 0-1 up");
		expect(pendingCount(config.dir)).toBeGreaterThan(0);
		settleAll();
		expect(zoom(config, "0-3")).toContain("#0-1 summary 0-1");
	});

	it("recalls with a regex, falls back to literal, and keeps the newest", () => {
		appendLog(config, [
			{ date: "2026-01-01", text: "the auth token rotates hourly" },
			{ date: "2026-01-02", text: "the auth cache lives in redis" },
			{ date: "2026-01-03", text: "unrelated note" },
		]);
		expect(recall(config, "auth").total).toBe(2);
		expect(recall(config, "AUTH.*redis").total).toBe(1);
		expect(recall(config, "auth (").total).toBe(0);
		expect(recall(config, "does not exist").text).toBe("No match.");
	});

	it("repairs a partial trailing record before appending", () => {
		note(config, "survivor");
		fs.appendFileSync(path.join(config.dir, "LOG.txt"), Buffer.from("#9 2026-01-01 torn"));
		const resumed = note(config, "after crash");
		expect(resumed.id).toBe(1);
		expect(fs.statSync(path.join(config.dir, "LOG.txt")).size % 320).toBe(0);
		expect(recall(config, "survivor").total).toBe(1);
		expect(recall(config, "after crash").total).toBe(1);
	});

	it("reports stats without creating a store and clears data safely", () => {
		const before = stats(config);
		expect(before.count).toBe(0);
		expect(storeExists(config)).toBe(false);
		expect(recall(config, "anything").total).toBe(0);
		note(config, "one");
		clearStore(config);
		expect(storeExists(config)).toBe(false);
		expect(fs.existsSync(config.dir)).toBe(true);
		expect(stats(config).count).toBe(0);
	});
});
