import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { LRUCache } from "../src/lru";

describe("LRUCache", () => {
	test("matches recency, eviction, deletion, and dispose ordering", () => {
		const disposed: [number, string, string][] = [];
		const cache = new LRUCache<string, number>({
			max: 3,
			dispose: (value, key, reason) => disposed.push([value, key, reason]),
		});
		cache.set("a", 1).set("b", 2).set("c", 3);
		const initial = [...cache.keys()];
		cache.get("a");
		const touched = [...cache.keys()];
		cache.set("a", 4);
		cache.set("d", 5);
		cache.delete("a");
		cache.clear();

		expect({ initial, touched, disposed, size: cache.size }).toEqual({
			initial: ["c", "b", "a"],
			touched: ["a", "c", "b"],
			disposed: [
				[1, "a", "set"],
				[2, "b", "evict"],
				[4, "a", "delete"],
				[3, "c", "delete"],
				[5, "d", "delete"],
			],
			size: 0,
		});
	});

	test("matches calculated-size eviction and oversized-entry rejection", () => {
		const disposed: [number, string, string][] = [];
		const cache = new LRUCache<string, number>({
			max: 5,
			maxSize: 5,
			maxEntrySize: 4,
			sizeCalculation: value => value,
			dispose: (value, key, reason) => disposed.push([value, key, reason]),
		});
		cache.set("a", 2).set("b", 2).set("c", 2);
		const afterEviction = { keys: [...cache.keys()], size: cache.size, calculatedSize: cache.calculatedSize };
		cache.set("b", 9);
		cache.set("x", 9);
		const afterOversized = { keys: [...cache.keys()], size: cache.size, calculatedSize: cache.calculatedSize };
		cache.set("c", 3);

		expect({ afterEviction, afterOversized, disposed, calculatedSize: cache.calculatedSize }).toEqual({
			afterEviction: { keys: ["c", "b"], size: 2, calculatedSize: 4 },
			afterOversized: { keys: ["c"], size: 1, calculatedSize: 2 },
			disposed: [
				[2, "a", "evict"],
				[2, "b", "set"],
				[2, "c", "set"],
			],
			calculatedSize: 3,
		});
	});

	test("rejects entries too large for the entire cache without evicting other keys", () => {
		const disposed: [number, string, string][] = [];
		const cache = new LRUCache<string, number>({
			maxSize: 2,
			maxEntrySize: 3,
			sizeCalculation: value => value,
			dispose: (value, key, reason) => disposed.push([value, key, reason]),
		});
		cache.set("oversized", 3);
		expect(cache.calculatedSize).toBe(0);
		expect(cache.has("oversized")).toBe(false);

		cache.set("a", 1).set("b", 1).set("a", 3);
		expect([...cache.keys()]).toEqual(["b"]);
		expect(cache.calculatedSize).toBe(1);
		expect(disposed).toEqual([[1, "a", "set"]]);

		cache.set("c", 2);
		expect([...cache.keys()]).toEqual(["c"]);
		expect(cache.calculatedSize).toBe(2);
	});

	describe("TTL", () => {
		let now: number;
		beforeEach(() => {
			now = 0;
			vi.spyOn(performance, "now").mockImplementation(() => now);
		});
		afterEach(() => vi.restoreAllMocks());

		test("stale has and peek do not dispose until get", () => {
			const disposed: string[] = [];
			const cache = new LRUCache<string, number>({
				max: 2,
				ttl: 8,
				dispose: (value, key, reason) => disposed.push(`${key}:${value}:${reason}`),
			});
			cache.set("a", 1);
			now = 20;
			expect(cache.has("a")).toBe(false);
			expect(cache.peek("a")).toBeUndefined();
			expect(cache.size).toBe(1);
			expect(cache.get("a")).toBeUndefined();
			expect(disposed).toEqual(["a:1:expire"]);
		});

		test("updateAgeOnGet extends TTL from the last successful read", () => {
			const cache = new LRUCache<string, number>({ max: 2, ttl: 30, updateAgeOnGet: true });
			cache.set("a", 1);
			now = 20;
			expect(cache.get("a")).toBe(1);
			now = 40;
			expect(cache.has("a")).toBe(true);
			now = 60;
			expect(cache.has("a")).toBe(false);
		});
	});
});
