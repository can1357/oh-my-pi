import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { listSessionsForPicker } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { createFakeRedis, type FakeRedis } from "../helpers/session-dirs-2";

const fileKey = (path: string) => `omp:sessions:file:${path}`;

/** A titled session transcript with one prompt, created at `created`. */
function legacyTranscript(id: string, created: string): string {
	const header = { type: "session", version: 3, id, title: `legacy ${id}`, timestamp: created, cwd: "/legacy" };
	const prompt = {
		type: "message",
		id: "u1",
		parentId: null,
		timestamp: created,
		message: { role: "user", content: `prompt ${id}`, timestamp: 1 },
	};
	return `${JSON.stringify(header)}\n${JSON.stringify(prompt)}\n`;
}

describe("RedisSessionStorage", () => {
	let redis: FakeRedis;
	let storage: RedisSessionStorage;

	beforeEach(async () => {
		redis = createFakeRedis();
		storage = await RedisSessionStorage.create({ client: redis });
	});

	it("indexes writeText metadata with strictly monotonic mtimes and reads content back", async () => {
		await storage.writeText("/s/a", "line1\nline2\n");
		await storage.writeText("/s/b", "2");
		await storage.writeText("/s/c", "3");

		expect(storage.statSync("/s/a").size).toBe(12);
		expect(await storage.readText("/s/a")).toBe("line1\nline2\n");
		expect(redis.strings.get(fileKey("/s/a"))).toBe("line1\nline2\n");
		const [a, b, c] = ["/s/a", "/s/b", "/s/c"].map(p => storage.statSync(p).mtimeMs);
		expect(b).toBeGreaterThan(a);
		expect(c).toBeGreaterThan(b);
	});

	it("a failed write script leaves content and metadata untouched; drain() surfaces writer failures", async () => {
		const sessionPath = "/sessions/p/atomic.jsonl";
		await storage.writeText(sessionPath, "old\n");
		const oldMtime = redis.hashes.get("omp:sessions:meta")?.get(sessionPath);
		redis.failNext("send", new Error("EVAL transport failed"));

		await expect(storage.writeTextAtomic(sessionPath, "new\n")).rejects.toThrow("EVAL transport failed");
		expect(redis.strings.get(fileKey(sessionPath))).toBe("old\n");
		expect(redis.hashes.get("omp:sessions:meta")?.get(sessionPath)).toBe(oldMtime);
		expect(storage.statSync(sessionPath).size).toBe(4);

		const writer = storage.openWriter("/sessions/p/fail.jsonl");
		redis.failNext("send", new Error("redis exploded"));
		void writer.append("doomed\n").catch(() => {});
		await expect(storage.drain()).rejects.toThrow("redis exploded");
		expect(writer.getError()?.message).toBe("redis exploded");
	});

	it("create() warms the index with STRLEN (never GET) and refresh() picks up out-of-band writes", async () => {
		redis.strings.set(fileKey("/p/huge.jsonl"), "0123456789");
		redis.hashes.set("omp:sessions:meta", new Map([["/p/huge.jsonl", String(Date.now())]]));
		const warmed = await RedisSessionStorage.create({ client: redis });
		expect(warmed.statSync("/p/huge.jsonl").size).toBe(10);
		expect(redis.calls.some(call => call.method === "get")).toBe(false);
		expect(redis.calls.some(call => call.method === "strlen")).toBe(true);

		redis.strings.set(fileKey("/peer/x.jsonl"), "from peer\n");
		redis.hashes.get("omp:sessions:meta")?.set("/peer/x.jsonl", String(Date.now() + 5_000));
		expect(warmed.existsSync("/peer/x.jsonl")).toBe(false);
		await warmed.refresh();
		expect(await warmed.readText("/peer/x.jsonl")).toBe("from peer\n");
	});

	it("persists title updates as indexed fields across storage reloads", async () => {
		const sessionPath = "/sessions/p/titled.jsonl";
		await storage.writeText(
			sessionPath,
			`${serializeTitleSlot({ title: "Old", source: "auto", updatedAt: "t1" })}{}\n`,
		);

		await storage.updateSessionTitle(sessionPath, { title: "New", source: "user", updatedAt: "t2" });

		const expected = { type: "title", title: "New", source: "user", updatedAt: "t2" };
		for (const s of [storage, await RedisSessionStorage.create({ client: redis })]) {
			expect(JSON.parse((await s.readText(sessionPath)).split("\n")[0])).toMatchObject(expected);
			expect(JSON.parse((await s.readTextSlices(sessionPath, 256, 0))[0].split("\n")[0])).toMatchObject(expected);
		}
	});

	it("writer.append reaches Redis after drain; flags='w' truncates first", async () => {
		const appended = storage.openWriter("/p/session.jsonl");
		await appended.append("one\n");
		await appended.append("two\n");
		expect(await storage.readText("/p/session.jsonl")).toBe("one\ntwo\n");
		await storage.drain();
		expect(redis.strings.get(fileKey("/p/session.jsonl"))).toBe("one\ntwo\n");
		await appended.close();

		const truncated = storage.openWriter("/p/session.jsonl", { flags: "w" });
		await truncated.append("fresh\n");
		await truncated.close();
		expect(await storage.readText("/p/session.jsonl")).toBe("fresh\n");
		expect(redis.strings.get(fileKey("/p/session.jsonl"))).toBe("fresh\n");
	});

	it("listFilesSync matches direct children by glob; deleteSessionWithArtifacts removes JSONL plus sidecars", async () => {
		const removed = ["/p/s1.jsonl", "/p/s1/draft.txt", "/p/s1/sub/notes"];
		for (const p of [...removed, "/p/other.jsonl", "/p/note.bak"]) await storage.writeText(p, "x");
		expect(storage.listFilesSync("/p", "*.jsonl").sort()).toEqual(["/p/other.jsonl", "/p/s1.jsonl"]);
		expect(storage.listFilesSync("/p", "*.bak")).toEqual(["/p/note.bak"]);

		await storage.deleteSessionWithArtifacts("/p/s1.jsonl");

		for (const p of removed) {
			expect(storage.existsSync(p)).toBe(false);
			expect(redis.strings.has(fileKey(p))).toBe(false);
		}
		expect(storage.existsSync("/p/other.jsonl")).toBe(true);
		expect(redis.strings.has(fileKey("/p/other.jsonl"))).toBe(true);
	});

	it("rename moves content and meta, and rolls the index back when Redis RENAME fails", async () => {
		await storage.writeText("/p/orig.jsonl", "payload\n");
		const originalMtime = storage.statSync("/p/orig.jsonl").mtimeMs;

		await storage.rename("/p/orig.jsonl", "/p/renamed.jsonl");
		expect(storage.existsSync("/p/orig.jsonl")).toBe(false);
		expect(await storage.readText("/p/renamed.jsonl")).toBe("payload\n");
		expect(storage.statSync("/p/renamed.jsonl").mtimeMs).toBe(originalMtime);
		expect(redis.strings.get(fileKey("/p/renamed.jsonl"))).toBe("payload\n");
		expect(redis.strings.has(fileKey("/p/orig.jsonl"))).toBe(false);

		redis.failNext("rename", new Error("ERR redis rejected rename"));
		await expect(storage.rename("/p/renamed.jsonl", "/p/b.jsonl")).rejects.toThrow("ERR redis rejected");
		expect(storage.existsSync("/p/renamed.jsonl")).toBe(true);
		expect(storage.existsSync("/p/b.jsonl")).toBe(false);
	});

	it("readTextSlices returns head/tail byte windows via GETRANGE", async () => {
		const p = "/p/big.jsonl";
		await storage.writeText(p, "abcdefghij");

		expect(await storage.readTextSlices(p, 100, 0)).toEqual(["abcdefghij", ""]);
		expect(await storage.readTextSlices(p, 0, 100)).toEqual(["", "abcdefghij"]);
		redis.calls.length = 0;
		expect(await storage.readTextSlices(p, 4, 3)).toEqual(["abcd", "hij"]);
		expect(redis.calls).toEqual([
			{ method: "getrange", args: [fileKey(p), 0, 3] },
			{ method: "getrange", args: [fileKey(p), -3, -1] },
		]);
	});

	it("custom prefix isolates keyspaces; unlink on a missing key throws ENOENT", async () => {
		const prefixed = await RedisSessionStorage.create({ client: redis, prefix: "proj-a:" });
		await prefixed.writeText("/sessions/x.jsonl", "hello\n");
		expect(redis.strings.has("proj-a:file:/sessions/x.jsonl")).toBe(true);
		expect(redis.strings.has(fileKey("/sessions/x.jsonl"))).toBe(false);

		await expect(storage.unlink("/p/ghost.jsonl")).rejects.toMatchObject({ code: "ENOENT" });
	});

	// Each Redis glob construct in a prefix, with the SCAN MATCH pattern Redis parses as that prefix literally.
	// Outside a character class, the closing bracket may be literal or redundantly escaped.
	for (const [prefix, match] of [
		["project*:", ["project\\*:file:*"]],
		["project?:", ["project\\?:file:*"]],
		["project[qa]:", ["project\\[qa]:file:*", "project\\[qa\\]:file:*"]],
		["project\\:", ["project\\\\:file:*"]],
	] as ReadonlyArray<readonly [string, readonly string[]]>) {
		it(`refresh sends SCAN MATCH for literal prefix ${prefix}`, async () => {
			const prefixed = await RedisSessionStorage.create({ client: redis, prefix });
			redis.calls.length = 0;
			await prefixed.refresh();
			const scans = redis.calls.filter(call => call.method === "scan");
			expect(scans).toHaveLength(1);
			expect(match).toContain(String(scans[0].args[scans[0].args.indexOf("MATCH") + 1]));
		});
	}

	// The double applies Redis MATCH globbing: read as a pattern, each prefix would match its neighbor's keys.
	for (const [construct, lookalike] of [
		["*", "Z"],
		["?", "Z"],
		["[qa]", "q"],
		["\\", ""],
	] as const) {
		for (const scopedMetadata of [false, true]) {
			it(`lists only its own sessions under prefix project${construct}: beside project${lookalike}: (scopedMetadata=${scopedMetadata})`, async () => {
				const own = `project${construct}:`;
				const neighbor = await RedisSessionStorage.create({ client: redis, prefix: `project${lookalike}:` });
				await neighbor.writeText("/p/neighbor.jsonl", "neighbor session\n");
				const writer = await RedisSessionStorage.create({ client: redis, prefix: own });
				await writer.writeText("/p/own.jsonl", "own session\n");
				const reader = await RedisSessionStorage.create({ client: redis, prefix: own, scopedMetadata });
				await reader.load({ type: "directory", path: "/p" });
				expect(reader.listFilesSync("/p", "*.jsonl")).toEqual(["/p/own.jsonl"]);
				expect(reader.statSync("/p/own.jsonl").size).toBe(Buffer.byteLength("own session\n"));
				expect(await reader.readText("/p/own.jsonl")).toBe("own session\n");
			});
		}
	}

	// A key written without its mtime field takes the time it is read. The default store reads every key in one
	// load; a scoped store reads each directory, and the whole index, separately and must keep such keys tied
	// all the same.
	it.each([false, true])(
		"orders sessions without a stored mtime alike across the picker's directories and later reads (scopedMetadata=%s)",
		async scopedMetadata => {
			// Tied, the newer session lists first; the sibling directory is read after the local one.
			const newer = legacyTranscript("newer", "2026-12-02T00:00:00.000Z");
			const older = legacyTranscript("older", "2026-12-01T00:00:00.000Z");
			redis.strings.set(fileKey("/legacy/local/newer.jsonl"), newer);
			redis.strings.set(fileKey("/legacy/sibling/older.jsonl"), older);
			let tick = Date.now();
			const clock = spyOn(Date, "now").mockImplementation(() => ++tick);
			try {
				const reader = await RedisSessionStorage.create({ client: redis, scopedMetadata });
				let listing = await listSessionsForPicker("/legacy/local", reader, new Set(), ["/legacy/sibling"]);
				expect((await listing.complete).map(session => session.id)).toEqual(["newer", "older"]);
				// Whole-index reads, then a re-read of the local directory alone, keep the same answer.
				await reader.load();
				await reader.refresh();
				await reader.refresh({ type: "directory", path: "/legacy/local" });
				listing = await listSessionsForPicker("/legacy/local", reader, new Set(), ["/legacy/sibling"]);
				expect((await listing.complete).map(session => session.id)).toEqual(["newer", "older"]);
			} finally {
				clock.mockRestore();
			}
		},
	);
});
