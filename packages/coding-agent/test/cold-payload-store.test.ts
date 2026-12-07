import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	ColdPayloadStore,
	coldStringStamp,
	isColdStringProperty,
	openPayloadBackingCount,
} from "@oh-my-pi/pi-coding-agent/session/cold-payload-store";
import { TempDir } from "@oh-my-pi/pi-utils";

const directories: TempDir[] = [];
function directory(): string {
	const temporary = TempDir.createSync("@pi-cold-payload-");
	directories.push(temporary);
	return temporary.path();
}
afterEach(() => {
	for (const temporary of directories.splice(0)) temporary.removeSync();
});

describe("cold session payload storage", () => {
	it("preserves exact UTF-16 strings and ordinary enumerable JSON shapes", () => {
		const root = directory();
		const store = new ColdPayloadStore(root, { minimumChars: 8, hotBytes: 32 });
		const text = "日本語😀\u0000\ud800\udfff".repeat(100);
		const object = { text, nested: [{ text }], short: "ok" };
		const expected = JSON.stringify(object);
		store.adopt(object);
		expect(isColdStringProperty(object, "text")).toBe(true);
		expect(object.text).toBe(text);
		expect(Object.keys(object)).toEqual(["text", "nested", "short"]);
		expect(JSON.stringify(object)).toBe(expected);
		expect(structuredClone(object)).toEqual(JSON.parse(expected));
		if (process.platform !== "win32") expect(fs.readdirSync(root)).toEqual([]);
	});

	it("keeps caller identities and accepts setters, subtree replacement and later new properties", () => {
		const store = new ColdPayloadStore(directory(), { minimumChars: 8 });
		const leaf = { text: "first".repeat(20) };
		const object = { content: [leaf], optional: undefined as string | undefined };
		store.adopt(object);
		expect(object.content[0]).toBe(leaf);
		leaf.text = "second".repeat(20);
		expect(leaf.text).toBe("second".repeat(20));
		object.optional = "new value".repeat(20);
		store.adopt(object);
		expect(isColdStringProperty(object, "optional")).toBe(true);
		const replacement = [{ text: "replacement".repeat(20) }];
		object.content = replacement;
		store.adopt(object);
		expect(object.content).toBe(replacement);
		expect(isColdStringProperty(replacement[0], "text")).toBe(true);
		object.content.push({ text: "pushed".repeat(20) });
		store.adopt(object);
		expect(isColdStringProperty(object.content[1], "text")).toBe(true);
		Object.defineProperty(leaf, "text", { value: "redefined".repeat(20), writable: true, configurable: true });
		store.adopt(leaf);
		expect(leaf.text).toBe("redefined".repeat(20));
	});

	it("gives released values back as ordinary data, reading each paged one once", () => {
		const store = new ColdPayloadStore(directory(), { minimumChars: 8, hotBytes: 0 });
		const nested = { text: "nested".repeat(20) };
		let foreignReads = 0;
		const foreign = {
			get text() {
				foreignReads++;
				return "getter".repeat(10);
			},
		};
		const object = { text: "top".repeat(20), short: "ok", list: [nested, "plain".repeat(20)], foreign };
		store.adopt(object);
		store.release(object);
		expect(store.stats.reads).toBe(3);
		expect(isColdStringProperty(object, "text")).toBe(false);
		expect(isColdStringProperty(nested, "text")).toBe(false);
		expect(isColdStringProperty(object.list, "1")).toBe(false);
		expect(Object.getOwnPropertyDescriptor(object, "text")).toEqual({
			value: "top".repeat(20),
			writable: true,
			enumerable: true,
			configurable: true,
		});
		expect(Object.getOwnPropertyDescriptor(nested, "text")?.value).toBe("nested".repeat(20));
		expect(Object.getOwnPropertyDescriptor(object.list, "1")?.value).toBe("plain".repeat(20));
		// A foreign accessor keeps its own behavior, and releasing again is a no-op.
		expect(foreignReads).toBe(0);
		store.release(object);
		expect(store.stats.reads).toBe(3);
		expect(foreignReads).toBe(0);
		// Ordinary data now: it reads without the store, and adopting pages it anew.
		store.close();
		expect(object.text).toBe("top".repeat(20));
		expect(JSON.parse(JSON.stringify(object)).list[1]).toBe("plain".repeat(20));
	});

	it("rotates the scratch file once dead bytes outweigh live ones", () => {
		// Stores of earlier tests may still hold a backing, so count what this one adds.
		const before = openPayloadBackingCount();
		const store = new ColdPayloadStore(directory(), { minimumChars: 4, hotBytes: 0, compactMinBytes: 64 });
		const object = { text: "first".repeat(100) };
		store.adopt(object);
		expect(store.stats.bytesWritten).toBe(1000);
		expect(openPayloadBackingCount()).toBe(before + 1);
		for (let round = 0; round < 20; round++) object.text = `${round}`.repeat(500);
		expect(object.text).toBe("19".repeat(500));
		expect(store.stats.compactions).toBeGreaterThanOrEqual(5);
		// Without rotation 21 values of 1000 bytes would have accumulated.
		expect(store.stats.bytesWritten).toBeLessThanOrEqual(3000);
		// Each rotation closes the scratch file it replaced: one backing, not one per rotation.
		expect(openPayloadBackingCount()).toBeLessThanOrEqual(before + 1);
	});

	it("stamps every assignment so an unchanged paged string is told from a replaced one", () => {
		const store = new ColdPayloadStore(directory(), { minimumChars: 8, hotBytes: 0 });
		const object = { text: "first".repeat(20), short: "ok" };
		store.adopt(object);
		expect(isColdStringProperty(object, "text")).toBe(true);
		expect(coldStringStamp(object, "text")).toBeDefined();
		// A short string keeps no cell, and an absent key has no stamp to give.
		expect(coldStringStamp(object, "short")).toBeUndefined();
		expect(coldStringStamp(object, "missing")).toBeUndefined();

		const before = coldStringStamp(object, "text");
		// The stamp answers "same assignment?" without reading the scratch file.
		expect(coldStringStamp(object, "text")).toBe(before);
		expect(store.stats.reads).toBe(0);
		object.text = "second".repeat(20);
		const after = coldStringStamp(object, "text");
		expect(after).toBeDefined();
		expect(after).not.toBe(before);
		expect(coldStringStamp(object, "text")).toBe(after);
		expect(store.stats.reads).toBe(0);
		// Re-assigning the very same string is a new assignment all the same.
		object.text = "second".repeat(20);
		expect(coldStringStamp(object, "text")).not.toBe(after);
	});

	it("bounds the hot cache and avoids repeated disk IO on hot lookups", () => {
		const store = new ColdPayloadStore(directory(), { minimumChars: 4, hotBytes: 32 });
		const values = { a: "a".repeat(8), b: "b".repeat(8), c: "c".repeat(8), oversized: "z".repeat(24) };
		store.adopt(values);
		for (let i = 0; i < 100; i++) expect(values.a).toBe("a".repeat(8));
		expect(store.stats.reads).toBe(1);
		expect(values.b).toBe("b".repeat(8));
		expect(values.c).toBe("c".repeat(8));
		expect(store.stats.cacheBytes).toBe(32);
		expect(values.a).toBe("a".repeat(8));
		expect(store.stats.reads).toBe(4);
		expect(values.oversized).toHaveLength(24);
		expect(values.oversized).toHaveLength(24);
		expect(store.stats.reads).toBe(6);
		expect(store.stats.cacheBytes).toBe(32);
		store.clearCache();
		expect(store.stats.cacheBytes).toBe(0);
		expect(values.a).toBe("a".repeat(8));
	});

	it("adopts metadata without hydrating existing cold values", () => {
		const store = new ColdPayloadStore(directory(), { minimumChars: 4, hotBytes: 0 });
		const object = { content: [{ text: "old".repeat(100) }] };
		store.adopt(object);
		for (let i = 0; i < 20; i++) store.adopt(object);
		expect(store.stats.reads).toBe(0);
		expect(store.stats.writes).toBe(1);
	});

	it("pages ordinary message strings and direct string arrays without instrumenting metadata", () => {
		const store = new ColdPayloadStore(directory());
		const values = Array.from({ length: 3000 }, (_, i) => `${i}:` + "ordinary text ".repeat(160));
		const expected = JSON.stringify(values);
		const object = { role: "user", timestamp: 1, content: values };
		store.adopt(object);
		expect(Object.getOwnPropertyDescriptor(object, "role")?.value).toBe("user");
		expect(Object.getOwnPropertyDescriptor(object, "content")?.value).toBe(values);
		expect(isColdStringProperty(values, "0")).toBe(true);
		expect(JSON.stringify(values)).toBe(expected);
		expect(JSON.stringify(structuredClone(values))).toBe(expected);
		expect(store.stats.cacheBytes).toBeLessThanOrEqual(4 * 1024 * 1024);
		values.splice(1, 1, "replacement".repeat(200));
		store.adopt(values);
		expect(values[1]).toBe("replacement".repeat(200));
		expect(isColdStringProperty(values, "1")).toBe(true);
	});

	it("keeps new values complete when only a prefix reaches backing storage", () => {
		const store = new ColdPayloadStore(directory(), { minimumChars: 4, hotBytes: 0 });
		const object = { old: "old".repeat(100), current: "initial".repeat(100) };
		store.adopt(object);
		const originalWrite = fs.writeSync;
		let calls = 0;
		const write = spyOn(fs, "writeSync").mockImplementation((fd, buffer, offset?, length?, position?) => {
			if (calls++ > 0) return 0;
			if (typeof buffer === "string") {
				return originalWrite(fd, buffer.slice(0, 8), offset, typeof length === "string" ? length : undefined);
			}
			return originalWrite(
				fd,
				buffer,
				offset,
				Math.min(typeof length === "number" ? length : buffer.byteLength, 8),
				typeof position === "number" ? position : undefined,
			);
		});
		try {
			object.current = "replacement".repeat(100);
		} finally {
			write.mockRestore();
		}
		expect(store.stats.failed).toBe(true);
		expect(object.current).toBe("replacement".repeat(100));
		expect(object.old).toBe("old".repeat(100));
	});

	it("leaves frozen objects, foreign getters and custom instances intact", () => {
		const store = new ColdPayloadStore(directory(), { minimumChars: 4 });
		const frozen = Object.freeze({ text: "frozen".repeat(10) });
		let reads = 0;
		const accessor = {
			get text() {
				reads++;
				return "getter".repeat(10);
			},
		};
		class Custom {
			text = "custom".repeat(10);
		}
		const custom = new Custom();
		store.adopt({ frozen, accessor, custom });
		expect(reads).toBe(0);
		expect(Object.getOwnPropertyDescriptor(frozen, "text")?.value).toBe(frozen.text);
		expect(Object.getOwnPropertyDescriptor(custom, "text")?.value).toBe(custom.text);
		expect(store.stats.writes).toBe(0);
	});

	it("retains complete new values after a backing write fails and keeps older slices readable", () => {
		const store = new ColdPayloadStore(directory(), { minimumChars: 4, hotBytes: 0 });
		const object = { old: "old".repeat(100), current: "initial".repeat(100) };
		store.adopt(object);
		const write = spyOn(fs, "writeSync").mockImplementation(() => {
			throw new Error("synthetic ENOSPC");
		});
		try {
			object.current = "replacement".repeat(100);
		} finally {
			write.mockRestore();
		}
		expect(store.stats.failed).toBe(true);
		expect(object.current).toBe("replacement".repeat(100));
		expect(object.old).toBe("old".repeat(100));
		object.current = "later".repeat(100);
		expect(JSON.parse(JSON.stringify(object)).current).toBe("later".repeat(100));
	});

	it("does not drop values when the backing directory is unavailable", () => {
		const blocked = path.join(directory(), "file");
		fs.writeFileSync(blocked, "not a directory");
		const store = new ColdPayloadStore(blocked, { minimumChars: 4 });
		const object = { text: "complete".repeat(100) };
		store.adopt(object);
		expect(store.stats.failed).toBe(true);
		expect(object.text).toBe("complete".repeat(100));
	});

	it("reports backing read failures rather than replacing data with an empty value", () => {
		const store = new ColdPayloadStore(directory(), { minimumChars: 4, hotBytes: 0 });
		const object = { text: "complete".repeat(100) };
		store.adopt(object);
		const read = spyOn(fs, "readSync").mockImplementation(() => 0);
		try {
			expect(() => JSON.stringify(object)).toThrow("Incomplete session payload backing read");
		} finally {
			read.mockRestore();
		}
		expect(object.text).toBe("complete".repeat(100));
	});

	it("releases its descriptor on close and refuses to read its own values afterwards", () => {
		const store = new ColdPayloadStore(directory(), { minimumChars: 4, hotBytes: 0 });
		const object = { text: "paged".repeat(100) };
		store.adopt(object);
		expect(isColdStringProperty(object, "text")).toBe(true);
		const close = spyOn(fs, "closeSync");
		try {
			store.close();
			expect(close).toHaveBeenCalledTimes(1);
			// A second close, or the finalizer once the store is collected, must not close again.
			store.close();
			expect(close).toHaveBeenCalledTimes(1);
		} finally {
			close.mockRestore();
		}
		expect(() => object.text).toThrow("Missing session payload backing");
		// Values stay writable: the setter keeps them complete in memory.
		object.text = "replacement".repeat(100);
		expect(object.text).toBe("replacement".repeat(100));
	});

	it("keeps every backing alive until its values are collected", () => {
		const store = new ColdPayloadStore(directory(), { minimumChars: 4, hotBytes: 0 });
		const first = { text: "first".repeat(100) };
		store.adopt(first);
		const weak = new WeakRef(store);
		// The accessor closures keep the store reachable for as long as a value is.
		expect(first.text).toBe("first".repeat(100));
		expect(weak.deref()).toBe(store);
	});

	it("leaves descriptors open for an exit listener that reads a paged value", async () => {
		if (process.platform === "win32") return;
		const script = `
			import { ColdPayloadStore } from ${JSON.stringify(new URL("../src/session/cold-payload-store.ts", import.meta.url).href)};
			const store = new ColdPayloadStore(${JSON.stringify(directory())}, { minimumChars: 8, hotBytes: 0 });
			const object = { text: "x".repeat(64) };
			store.adopt(object);
			process.on("exit", () => {
				try {
					process.stdout.write("exit read:" + object.text.length + "\\n");
				} catch (error) {
					process.stdout.write("exit read failed:" + (error instanceof Error ? error.message : String(error)) + "\\n");
				}
			});
			process.exit(0);
		`;
		const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
		const output = await new Response(child.stdout).text();
		const errors = await new Response(child.stderr).text();
		expect(await child.exited).toBe(0);
		expect(errors).toBe("");
		expect(output.trim()).toBe("exit read:64");
	});
});
