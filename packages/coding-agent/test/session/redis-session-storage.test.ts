import { RedisClient } from "bun";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import {
	defaultSessionStorage,
	FileSessionStorage,
	readSessionTextFrom,
	setDefaultSessionStorage,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import * as transcriptIndex from "@oh-my-pi/pi-coding-agent/session/transcript-index";
import { wordQuery } from "@oh-my-pi/pi-coding-agent/session/search-query";
import { setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createFakeRedis, type FakeRedis } from "../helpers/session-dirs-2";
import { beginSettingsTest, restoreSettingsTestState } from "../helpers/settings-test-state";

const fileKey = (path: string) => `omp:sessions:file:${path}`;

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

	it("renameNoReplace refuses a destination key another client set, leaving both keys", async () => {
		await storage.writeText("/sessions/p/a.jsonl", "ours\n");
		// Another process sets the destination after this store loaded its index.
		redis.strings.set("omp:sessions:file:/sessions/p/b.jsonl", "theirs\n");

		const error = await storage.renameNoReplace("/sessions/p/a.jsonl", "/sessions/p/b.jsonl").then(
			() => undefined,
			(err: unknown) => err,
		);

		expect(error).toMatchObject({ code: "EEXIST", path: "/sessions/p/b.jsonl" });
		expect(redis.strings.get("omp:sessions:file:/sessions/p/a.jsonl")).toBe("ours\n");
		expect(redis.strings.get("omp:sessions:file:/sessions/p/b.jsonl")).toBe("theirs\n");
		expect(await storage.readText("/sessions/p/a.jsonl")).toBe("ours\n");
	});

	it("renameNoReplace moves to a free key", async () => {
		await storage.writeText("/sessions/p/a.jsonl", "ours\n");

		await storage.renameNoReplace("/sessions/p/a.jsonl", "/sessions/p/c.jsonl");

		expect(redis.strings.has("omp:sessions:file:/sessions/p/a.jsonl")).toBe(false);
		expect(await storage.readText("/sessions/p/c.jsonl")).toBe("ours\n");
	});

	it("moves a key with its mtime and title in one script, dropping a stale title at the destination", async () => {
		await storage.writeText("/sessions/p/a.jsonl", "ours\n");
		const titles = redis.hashes.get("omp:sessions:title") ?? new Map<string, string>();
		redis.hashes.set("omp:sessions:title", titles);
		titles.set("/sessions/p/a.jsonl", JSON.stringify({ title: "Ours", updatedAt: "t1" }));
		titles.set("/sessions/p/b.jsonl", JSON.stringify({ title: "Stale", updatedAt: "t0" }));
		redis.calls.length = 0;

		await storage.renameNoReplace("/sessions/p/a.jsonl", "/sessions/p/b.jsonl");

		// Nothing runs after the script, so no other client's write can land between the parts.
		expect(redis.calls.map(call => call.method)).toEqual(["send"]);
		expect(titles.get("/sessions/p/b.jsonl")).toBe(JSON.stringify({ title: "Ours", updatedAt: "t1" }));
		expect(titles.has("/sessions/p/a.jsonl")).toBe(false);
		expect(redis.hashes.get("omp:sessions:meta")?.has("/sessions/p/a.jsonl")).toBe(false);
		expect(redis.hashes.get("omp:sessions:meta")?.has("/sessions/p/b.jsonl")).toBe(true);
	});

	it("deleteSessionWithArtifacts removes a child key another client set after the refresh", async () => {
		await storage.writeText("/sessions/p/s1.jsonl", "session\n");
		const refresh = storage.refresh.bind(storage);
		let injected = false;
		storage.refresh = async () => {
			await refresh();
			// Another process commits a subagent transcript once this view is loaded.
			redis.strings.set("omp:sessions:file:/sessions/p/s1/Late.jsonl", "late\n");
			injected = true;
		};

		await storage.deleteSessionWithArtifacts("/sessions/p/s1.jsonl");

		expect(injected).toBe(true);
		expect(redis.strings.has("omp:sessions:file:/sessions/p/s1.jsonl")).toBe(false);
		expect(redis.strings.has("omp:sessions:file:/sessions/p/s1/Late.jsonl")).toBe(false);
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

	it("requests each offset read in one script call without GETting the whole value", async () => {
		const content = `${"é".repeat(5)}\n€😀 tail\n`;
		await storage.writeText("/sessions/p/multi.jsonl", content);
		const bytes = Buffer.from(content, "utf-8");

		redis.calls.length = 0;
		expect(await readSessionTextFrom(storage, "/sessions/p/multi.jsonl", 11, 5)).toEqual({
			text: bytes.subarray(11, 16).toString("utf-8"),
			size: bytes.length,
		});
		expect(await readSessionTextFrom(storage, "/sessions/p/multi.jsonl", 11)).toEqual({
			text: bytes.subarray(11).toString("utf-8"),
			size: bytes.length,
		});
		expect(await readSessionTextFrom(storage, "/sessions/p/multi.jsonl", bytes.length, 4)).toEqual({
			text: "",
			size: bytes.length,
		});
		expect(redis.calls.map(call => call.method)).toEqual(["send", "send", "send"]);
	});

	it("names its store by the server, database and prefix it is given, else keeps it to this process", async () => {
		const a = await RedisSessionStorage.create({ client: redis, prefix: "proj-a:" });
		const b = await RedisSessionStorage.create({ client: redis, prefix: "proj-b:" });
		const sameKeyspace = await RedisSessionStorage.create({ client: redis, prefix: "proj-a:" });
		// Two keyspaces never share a transcript index; two stores of one keyspace on one client do.
		expect(transcriptIndex.transcriptIndexDbPath(a)).not.toBe(transcriptIndex.transcriptIndexDbPath(b));
		expect(transcriptIndex.transcriptIndexDbPath(sameKeyspace)).toBe(transcriptIndex.transcriptIndexDbPath(a));
		expect(a.storeIdentity?.shared).toBe(false);

		// Named, the store is the same in every process: another process's client of it shares the index.
		const server = { host: "redis.example", port: 6380, db: 2 };
		const named = await RedisSessionStorage.create({ client: redis, prefix: "proj-a:", server });
		const elsewhere = await RedisSessionStorage.create({ client: createFakeRedis(), prefix: "proj-a:", server });
		const otherPrefix = await RedisSessionStorage.create({ client: redis, prefix: "proj-b:", server });
		expect(named.storeIdentity).toEqual({ key: "redis:redis.example:6380/2:proj-a:", shared: true });
		expect(transcriptIndex.transcriptIndexDbPath(elsewhere)).toBe(transcriptIndex.transcriptIndexDbPath(named));
		expect(transcriptIndex.transcriptIndexDbPath(otherPrefix)).not.toBe(transcriptIndex.transcriptIndexDbPath(named));
	});

	it("custom prefix isolates keyspaces; unlink on a missing key throws ENOENT", async () => {
		const prefixed = await RedisSessionStorage.create({ client: redis, prefix: "proj-a:" });
		await prefixed.writeText("/sessions/x.jsonl", "hello\n");
		expect(redis.strings.has("proj-a:file:/sessions/x.jsonl")).toBe(true);
		expect(redis.strings.has(fileKey("/sessions/x.jsonl"))).toBe(false);

		await expect(storage.unlink("/p/ghost.jsonl")).rejects.toMatchObject({ code: "ENOENT" });
	});
});

// The fake Redis (`createFakeRedis`) does not run Lua; these run the move and remove scripts on a
// real server when `OMP_TEST_REDIS_URL` names a throwaway Redis 7.
describe.skipIf(!process.env.OMP_TEST_REDIS_URL)("RedisSessionStorage on a Redis server", () => {
	const clients: RedisClient[] = [];
	let prefix = "";
	const open = async (): Promise<{ client: RedisClient; storage: RedisSessionStorage }> => {
		const client = new RedisClient(process.env.OMP_TEST_REDIS_URL!);
		clients.push(client);
		return { client, storage: await RedisSessionStorage.create({ client, prefix }) };
	};
	const hget = async (client: RedisClient, hash: string, field: string) =>
		client.send("HGET", [`${prefix}${hash}`, field]);

	beforeEach(() => {
		prefix = `omp-test:${process.pid}:${Date.now().toString(36)}:`;
	});
	afterEach(async () => {
		const [first] = clients;
		if (first) {
			for (const key of (await first.send("KEYS", [`${prefix}*`])) as string[]) await first.send("DEL", [key]);
		}
		for (const client of clients.splice(0)) client.close();
	});

	it("a refused move leaves both keys and both hashes as they were", async () => {
		const { client, storage } = await open();
		const other = await open();
		await storage.writeText("/s/a.jsonl", "ours\n");
		await other.storage.writeText("/s/b.jsonl", "theirs\n");
		const before = [await client.hgetall(`${prefix}meta`), await client.hgetall(`${prefix}title`)];

		await expect(storage.renameNoReplace("/s/a.jsonl", "/s/b.jsonl")).rejects.toMatchObject({
			code: "EEXIST",
			path: "/s/b.jsonl",
		});

		expect(await client.get(`${prefix}file:/s/a.jsonl`)).toBe("ours\n");
		expect(await client.get(`${prefix}file:/s/b.jsonl`)).toBe("theirs\n");
		expect([await client.hgetall(`${prefix}meta`), await client.hgetall(`${prefix}title`)]).toEqual(before);
	});

	it("a move carries the title metadata and drops a stale title at the destination", async () => {
		const { client, storage } = await open();
		await storage.writeText("/s/a.jsonl", "ours\n");
		await client.send("HSET", [`${prefix}title`, "/s/a.jsonl", '{"title":"Ours","updatedAt":"t1"}']);
		await client.send("HSET", [`${prefix}title`, "/s/c.jsonl", '{"title":"Stale","updatedAt":"t0"}']);

		await storage.renameNoReplace("/s/a.jsonl", "/s/c.jsonl");

		expect(await client.get(`${prefix}file:/s/c.jsonl`)).toBe("ours\n");
		expect(await hget(client, "title", "/s/c.jsonl")).toBe('{"title":"Ours","updatedAt":"t1"}');
		expect(await hget(client, "title", "/s/a.jsonl")).toBeNull();
		expect(await hget(client, "meta", "/s/a.jsonl")).toBeNull();
		expect(await hget(client, "meta", "/s/c.jsonl")).not.toBeNull();
	});

	it("deleting a session removes, in one command, every key and its metadata under the directory", async () => {
		const { client, storage } = await open();
		const other = await open();
		await storage.writeText("/s/p.jsonl", "parent\n");
		// Set by another client after this store loaded its view, and never refreshed into it.
		await other.storage.writeText("/s/p/Late*[x].jsonl", "late\n");
		await other.storage.writeText("/s/p-sibling.jsonl", "sibling\n");
		const send = client.send.bind(client);
		const commands: string[] = [];
		client.send = (command: string, args: string[]) => {
			commands.push(command);
			return send(command, args);
		};
		storage.refresh = async () => {};

		await storage.deleteSessionWithArtifacts("/s/p.jsonl");

		expect(commands).toEqual(["EVAL"]);
		expect(await client.exists(`${prefix}file:/s/p.jsonl`)).toBe(false);
		expect(await client.exists(`${prefix}file:/s/p/Late*[x].jsonl`)).toBe(false);
		expect(await hget(client, "meta", "/s/p/Late*[x].jsonl")).toBeNull();
		expect(await client.get(`${prefix}file:/s/p-sibling.jsonl`)).toBe("sibling\n");
	});

	it("reads from an offset what a file read of the same bytes returns", async () => {
		const { storage } = await open();
		const content = `${"é€😀".repeat(40)}\n${"plain ".repeat(10)}\n😀\n`;
		await storage.writeText("/s/multi.jsonl", content);
		using dir = TempDir.createSync("@omp-redis-read-from-");
		const file = dir.join("multi.jsonl");
		await Bun.write(file, content);
		const reference = new FileSessionStorage();
		const size = Buffer.byteLength(content, "utf-8");
		// From a line start, cut inside a character, to the end, past the end, and nothing.
		for (const [offset, maxBytes] of [
			[0, 7],
			[0, undefined],
			[361, 11],
			[361, undefined],
			[size, 4],
			[0, 0],
		] as const) {
			expect({
				offset,
				maxBytes,
				read: await readSessionTextFrom(storage, "/s/multi.jsonl", offset, maxBytes),
			}).toEqual({
				offset,
				maxBytes,
				read: await readSessionTextFrom(reference, file, offset, maxBytes),
			});
		}
		await expect(readSessionTextFrom(storage, "/s/missing.jsonl", 0, 4)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("keeps one transcript index per prefix, so neither keyspace's sync drops the other's sessions", async () => {
		const settings = beginSettingsTest();
		const previousStorage = defaultSessionStorage();
		using dir = TempDir.createSync("@omp-redis-two-prefixes-");
		setAgentDir(dir.join("agent"));
		try {
			// Two keyspaces on one connection, both under the prefix the suite clears.
			const { client } = await open();
			const a = await RedisSessionStorage.create({ client, prefix: `${prefix}a:` });
			const b = await RedisSessionStorage.create({ client, prefix: `${prefix}b:` });
			const session = (id: string, text: string) =>
				`${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-03-01T00:00:00.000Z", cwd: "/p" })}\n` +
				`${JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: "2026-03-01T00:00:00.000Z", message: { role: "user", content: text, timestamp: 1 } })}\n`;
			await a.writeText("/s/p/1000_a.jsonl", session("redis-a", "alpharedis token"));
			await b.writeText("/s/p/2000_b.jsonl", session("redis-b", "betaredis token"));
			const synced: number[] = [];
			for (const storage of [a, b, a, b])
				synced.push((await transcriptIndex.syncTranscriptIndex({ sessionsRoot: "/s", storage })).messages);
			const found = (storage: RedisSessionStorage) => {
				setDefaultSessionStorage(storage);
				return ["alpharedis", "betaredis"].map(word => [
					...transcriptIndex.transcriptSessionIds(wordQuery(word)!, undefined),
				]);
			};

			// Each indexed its own session once; the other's sync dropped nothing of it.
			expect(synced).toEqual([1, 1, 0, 0]);
			expect(found(a)).toEqual([["redis-a"], []]);
			expect(found(b)).toEqual([[], ["redis-b"]]);
		} finally {
			setDefaultSessionStorage(previousStorage);
			transcriptIndex.closeTranscriptIndex();
			restoreSettingsTestState(settings);
		}
	});

	it("keeps a U+FEFF that a read from an offset starts at, and ends a cut character in one U+FFFD", async () => {
		const { storage } = await open();
		const header = JSON.stringify({ type: "session", version: 3, id: "bom", timestamp: "t0", cwd: "/cwd" });
		const record = JSON.stringify({
			type: "custom",
			customType: "pad",
			id: "pad",
			parentId: null,
			data: "\uFEFFp€q",
		});
		const body = `${header}\n${record}\n`;
		const size = Buffer.byteLength(body);
		const rest = body.slice(body.indexOf("\uFEFF"));
		const euro = Buffer.byteLength(body.slice(0, body.indexOf("€")));
		await storage.writeText("/s/bom.jsonl", body);

		expect({
			from: await storage.readTextFrom("/s/bom.jsonl", size - Buffer.byteLength(rest)),
			tail: (await storage.readTextSlices("/s/bom.jsonl", 0, Buffer.byteLength(rest)))[1],
			// The roster's window read takes a trailing U+FFFD for a cut character and reads that character again.
			cut: await storage.readTextFrom("/s/bom.jsonl", euro, 2),
		}).toEqual({ from: { text: rest, size }, tail: rest, cut: { text: "\uFFFD", size } });
	});
});
