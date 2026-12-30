import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	Cookie,
	CookieMap,
	Glob,
	PureCookie,
	PureCookieMap,
	SHA1,
	SHA256,
	UnsupportedRuntimeError,
	WebSocket,
	bun,
	deepEquals,
	fallbackColor,
	fallbackConcatArrayBuffers,
	fallbackCookie,
	fallbackCookieMap,
	fallbackCryptoHasher,
	fallbackDeepEquals,
	fallbackEscapeHTML,
	fallbackGlob,
	fallbackHash,
	fallbackInspect,
	fallbackJscDeserialize,
	fallbackJscSerialize,
	fallbackJSON5,
	fallbackJSONC,
	fallbackJSONL,
	fallbackPathToFileURL,
	fallbackFileURLToPath,
	fallbackRandomUUIDv5,
	fallbackRandomUUIDv7,
	fallbackReadableStreamToText,
	fallbackSHA1,
	fallbackSHA256,
	fallbackSemver,
	fallbackSha,
	fallbackSleep,
	fallbackSleepSync,
	fallbackStripANSI,
	fallbackStringWidth,
	fallbackTOML,
	fallbackWrapAnsi,
	fallbackXML,
	fallbackYAML,
	file,
	fileURLToPath,
	hash,
	inspect,
	installBunPolyfill,
	isBrowser,
	isBun,
	isNode,
	loadBuiltinSync,
	matchGlob,
	pathToFileURL,
	randomUUIDv5,
	randomUUIDv7,
	registerFileSystem,
	registerSqlite,
	resolveSync,
	semver,
	spawn,
	sqlite,
	stripANSI,
	stringWidth,
	wrapAnsi,
	write,
} from "../src/bun/index";
import type { BrowserFileSystemAdapter, SqliteDatabase, SqliteStatement, SqliteTransaction } from "../src/bun/index";

const decoder = new TextDecoder();
const encoder = new TextEncoder();

describe("bun namespace fast path on Bun", () => {
	test("runtime metadata", () => {
		expect(bun.isAvailable).toBe(true);
		expect(bun.isBrowser).toBe(false);
		expect(bun.isNode).toBe(false);
		expect(isBun).toBe(true);
		expect(isBrowser).toBe(false);
		expect(isNode).toBe(false);
		expect(typeof bun.version).toBe("string");
		expect(bun.version.length).toBeGreaterThan(0);
		expect(typeof bun.main).toBe("string");
		expect(Array.isArray(bun.argv)).toBe(true);
		expect(typeof bun.isMainThread).toBe("boolean");
		expect(bun.env).toBe(Bun.env);
		expect(() => bun.gc()).not.toThrow();
		expect(bun.require("version")).toBe(Bun.version);
		const sqliteModule = bun.require<{ Database: unknown }>("bun:sqlite");
		expect(sqliteModule.Database).toBeDefined();
		expect(() => bun.require("featureThatDoesNotExistForTests")).toThrow(UnsupportedRuntimeError);
	});

	test("core helpers delegate to Bun", async () => {
		await bun.sleep(1);
		bun.sleepSync(1);
		expect(bun.deepEquals({ a: [1, 2], b: new Set([1, 2]) }, { a: [1, 2], b: new Set([2, 1]) })).toBe(true);
		expect(bun.deepEquals(1, "1")).toBe(false);
		expect(bun.escapeHTML(`<a href="x">&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&#x27;&lt;/a&gt;");
		const uuid = bun.randomUUIDv7();
		expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		expect(bun.randomUUIDv5("example.com", "6ba7b810-9dad-11d1-80b4-00c04fd430c8")).toBe(
			"cfbff0d1-9375-5685-968c-48ce8b15ae17",
		);
		expect(bun.inspect({ a: 1 })).toContain("a: 1");
		expect(bun.inspect.table([{ a: 1, b: 2 }], ["a"])).toContain("│ 0 │ 1 │");
		expect(bun.semver.order("1.2.3", "1.2.4")).toBe(-1);
		expect(bun.semver.satisfies("1.2.3", "^1.0.0")).toBe(true);
		expect(bun.color("#ff8800", "ansi-16m")).toBe("\x1b[38;2;255;136;0m");
		const concatenated = bun.concatArrayBuffers([new Uint8Array([1, 2]), new Uint8Array([3])]);
		expect(concatenated).toBeInstanceOf(ArrayBuffer);
		expect(Array.from(new Uint8Array(concatenated))).toEqual([1, 2, 3]);
		expect(await bun.readableStreamToText(new Response("stream-text").body!)).toBe("stream-text");
		expect(bun.WebSocket).toBe(globalThis.WebSocket);
		const cookie = new bun.Cookie("sid", "abc", { httpOnly: true });
		expect(cookie.toString()).toContain("sid=abc");
		expect(cookie.toString()).toContain("HttpOnly");
		expect(cookie.httpOnly).toBe(true);
	});

	test("crypto and hashing delegate to Bun", () => {
		expect(bun.hash.crc32("abc")).toBe(891568578);
		expect(bun.hash.xxHash32("abc")).toBe(852579327);
		expect(bun.hash.xxHash64("abc")).toBe(4952883123889572249n);
		expect(bun.hash === Bun.hash).toBe(true);
		expect(bun.CryptoHasher === Bun.CryptoHasher).toBe(true);
		expect(new bun.CryptoHasher("sha256").update("abc").digest("hex")).toBe(
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		);
		expect(bun.SHA256.hash("abc", "hex")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
		expect(bun.SHA1.hash("abc", "hex")).toBe("a9993e364706816aba3e25717850c26c9cd0d89d");
		expect(bun.sha("abc", "hex")).toBe("53048e2681941ef99b2e29b76b4c7dabe4c2d0c634fc6d46e0e2f13107e7af23");
	});

	test("text and format helpers delegate to Bun", () => {
		expect(bun.stripANSI("\x1b[31mred\x1b[0m")).toBe("red");
		expect(bun.stringWidth("hello 世界")).toBe(10);
		expect(bun.wrapAnsi("hello world this is a test", 10)).toBe("hello\nworld this\nis a test");
		expect(new bun.Glob("**/*.ts").match("src/a.ts")).toBe(true);
		expect(new bun.Glob("*.ts").match("src/a.ts")).toBe(false);
		expect(bun.JSONL.parse('{"a":1}\n{"b":2}\n')).toEqual([{ a: 1 }, { b: 2 }]);
		expect(bun.JSON5.parse("{a: 1, /* c */ b: [1, 2,],}")).toEqual({ a: 1, b: [1, 2] });
		expect(bun.JSONC.parse('{\n // comment\n "a": 1,\n}')).toEqual({ a: 1 });
		expect(bun.YAML.parse("a: 1\nb:\n  - x\n  - y\n")).toEqual({ a: 1, b: ["x", "y"] });
		expect(bun.TOML.parse('a = 1\n[t]\nb = "x"')).toEqual({ a: 1, t: { b: "x" } });
		expect(bun.XML.parse(`<a x="1">hi<b/>there</a>`)).toEqual({ a: { "@x": "1", "#text": "hithere", b: "" } });
	});

	test("compression helpers delegate to Bun", async () => {
		const gz = bun.gzipSync("hello gzip");
		expect(decoder.decode(bun.gunzipSync(gz))).toBe("hello gzip");
		const deflated = bun.deflateSync("hello deflate");
		expect(decoder.decode(bun.inflateSync(deflated))).toBe("hello deflate");
		const zstd = bun.zstdCompressSync("hello zstd");
		expect(decoder.decode(bun.zstdDecompressSync(zstd))).toBe("hello zstd");
		const zstdAsync = await bun.zstdCompress("hello async zstd");
		expect(decoder.decode(await bun.zstdDecompress(zstdAsync))).toBe("hello async zstd");
	});

	test("filesystem helpers work on Bun and Node wrapper", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-utils-bun-"));
		try {
			const target = path.join(tempDir, "hello.txt");
			expect(await bun.write(target, "hello world")).toBe(11);
			const handle = bun.file(target);
			expect(await handle.exists()).toBe(true);
			expect(await handle.text()).toBe("hello world");
			expect(handle.size).toBe(11);
			expect(await handle.slice(6, 11).text()).toBe("world");
			expect(await handle.bytes()).toEqual(encoder.encode("hello world"));
			expect(await handle.arrayBuffer()).toBeInstanceOf(ArrayBuffer);
			expect(handle.type).toContain("text/plain");
			const writerTarget = path.join(tempDir, "writer.txt");
			const sink = bun.file(writerTarget).writer();
			sink.write("written");
			await sink.end();
			expect(await bun.file(writerTarget).text()).toBe("written");
			expect(await bun.file(target).delete()).toBeUndefined();
			expect(await bun.file(target).exists()).toBe(false);

			const jsonTarget = path.join(tempDir, "data.json");
			await write(jsonTarget, '{"ok":true}');
			expect(await file(jsonTarget).json()).toEqual({ ok: true });

			const scanned = [...new Glob("*.json").scanSync({ cwd: tempDir })];
			expect(scanned).toContain("data.json");
			const asyncScanned: string[] = [];
			for await (const entry of new Glob("*.txt").scan({ cwd: tempDir })) asyncScanned.push(entry);
			expect(asyncScanned).toContain("writer.txt");

			expect(fileURLToPath(pathToFileURL(target).href)).toBe(target);
			expect(fallbackFileURLToPath("file:///tmp/a%20b")).toBe("/tmp/a b");
			expect(fallbackPathToFileURL("/tmp/a b").href).toBe("file:///tmp/a%20b");
			expect(resolveSync("./package.json", path.join(import.meta.dir, ".."))).toBe(
				path.resolve(import.meta.dir, "../package.json"),
			);
			expect(bun.which("definitely-missing-binary-for-tests")).toBeNull();
		} finally {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("child processes, sqlite, ffi, jsc, and shell are available", async () => {
		const syncResult = bun.spawnSync(["echo", "sync-ok"]);
		expect(syncResult.success).toBe(true);
		expect(decoder.decode(syncResult.stdout)).toContain("sync-ok");

		const child = spawn(["echo", "async-ok"]);
		expect(await child.exited).toBe(0);

		const db = bun.sqlite.openDatabase(":memory:");
		expect(bun.sqlite.isAvailable).toBe(true);
		db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)");
		db.run("INSERT INTO items (name) VALUES (?)", "alpha");
		expect(db.query("SELECT id, name FROM items").get()).toEqual({ id: 1, name: "alpha" });
		db.close();
		const db2 = new bun.sqlite.Database(":memory:");
		db2.exec("CREATE TABLE t (x INTEGER)");
		db2.run("INSERT INTO t VALUES (7)");
		expect(db2.query("SELECT x FROM t").get()).toEqual({ x: 7 });
		db2.close();

		expect(bun.ffi.isAvailable).toBe(true);
		expect(typeof bun.ffi.dlopen).toBe("function");
		expect(bun.jsc.isAvailable).toBe(true);
		const serialized = bun.jsc.serialize({ nested: [1, "two", 3n] });
		expect(bun.jsc.deserialize(serialized)).toEqual({ nested: [1, "two", 3n] });
		expect(typeof bun.jsc.memoryUsage()).toBe("object");
		expect(typeof bun.jsc.heapStats()).toBe("object");
		expect(typeof bun.shell).toBe("function");
		expect(typeof loadBuiltinSync<{ join: (...parts: string[]) => string }>("node:path").join).toBe("function");
	});
});

describe("pure-JS fallbacks", () => {
	test("runtime detection exports and UnsupportedRuntimeError", () => {
		const error = new UnsupportedRuntimeError("Bun.test");
		expect(error).toBeInstanceOf(Error);
		expect(error.name).toBe("UnsupportedRuntimeError");
		expect(error.feature).toBe("Bun.test");
		expect(error.message).toContain("Bun.test");
	});

	test("fallbackSleep and fallbackSleepSync resolve", async () => {
		const start = Date.now();
		await fallbackSleep(5);
		expect(Date.now() - start).toBeGreaterThanOrEqual(0);
		fallbackSleepSync(1);
		expect(fallbackSleepSync(0)).toBeUndefined();
	});

	test("fallbackDeepEquals handles primitives, collections, buffers, and cycles", () => {
		expect(fallbackDeepEquals(Number.NaN, Number.NaN)).toBe(true);
		expect(fallbackDeepEquals(0, -0)).toBe(false);
		expect(fallbackDeepEquals(1, "1")).toBe(false);
		expect(fallbackDeepEquals(new Date(100), new Date(100))).toBe(true);
		expect(fallbackDeepEquals(new Date(100), new Date(101))).toBe(false);
		expect(fallbackDeepEquals(/abc/gi, /abc/gi)).toBe(true);
		expect(fallbackDeepEquals(/abc/g, /abc/i)).toBe(false);
		expect(
			fallbackDeepEquals(
				new Map<unknown, unknown>([
					["a", 1],
					["b", [2]],
				]),
				new Map<unknown, unknown>([
					["b", [2]],
					["a", 1],
				]),
			),
		).toBe(true);
		expect(fallbackDeepEquals(new Map([["a", 1]]), new Map([["a", 2]]))).toBe(false);
		expect(fallbackDeepEquals(new Set([1, 2]), new Set([2, 1]))).toBe(true);
		expect(fallbackDeepEquals(new Set([1, 2]), new Set([1, 3]))).toBe(false);
		expect(fallbackDeepEquals(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true);
		expect(fallbackDeepEquals(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
		expect(fallbackDeepEquals(new Uint8Array([1, 2]), new Uint16Array([1, 2]))).toBe(false);
		expect(fallbackDeepEquals(new Uint8Array([1, 2, 3, 4]).buffer, new Uint8Array([1, 2, 3, 4]).buffer)).toBe(true);

		const a: Record<string, unknown> = { name: "cycle", list: [1, 2] };
		a.self = a;
		const b: Record<string, unknown> = { name: "cycle", list: [1, 2] };
		b.self = b;
		expect(fallbackDeepEquals(a, b)).toBe(true);

		class Box {
			value = 1;
		}
		expect(fallbackDeepEquals(new Box(), { value: 1 })).toBe(true);
		expect(fallbackDeepEquals(new Box(), { value: 1 }, true)).toBe(false);
		expect(fallbackDeepEquals({ a: { b: 1 } }, { a: { b: 1 } }, true)).toBe(true);
	});

	test("fallbackEscapeHTML escapes special characters", () => {
		expect(fallbackEscapeHTML(`<a href="x">&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&#x27;&lt;/a&gt;");
		expect(deepEquals(fallbackEscapeHTML("plain"), "plain")).toBe(true);
	});

	test("fallbackRandomUUIDv7 and fallbackRandomUUIDv5", () => {
		const first = fallbackRandomUUIDv7();
		expect(typeof first).toBe("string");
		if (typeof first !== "string") throw new Error("expected string UUID");
		expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		expect(first[14]).toBe("7");
		expect(["8", "9", "a", "b"]).toContain(first[19]);

		const fixedTimestamp = 1_700_000_000_000;
		const id1 = fallbackRandomUUIDv7("hex", fixedTimestamp);
		const id2 = fallbackRandomUUIDv7("hex", fixedTimestamp);
		expect(id1 < id2).toBe(true);
		expect(id1.slice(0, 13)).toBe(id2.slice(0, 13));

		const base64 = fallbackRandomUUIDv7("base64", fixedTimestamp);
		expect(typeof base64).toBe("string");
		expect((base64 as string).length).toBe(24);
		const base64url = fallbackRandomUUIDv7("base64url", fixedTimestamp);
		expect(typeof base64url).toBe("string");
		expect((base64url as string).length).toBe(22);
		expect(base64url as string).not.toContain("+");
		expect(base64url as string).not.toContain("/");
		expect(base64url as string).not.toContain("=");
		const buffer = fallbackRandomUUIDv7("buffer", fixedTimestamp);
		expect(buffer).toBeInstanceOf(Uint8Array);
		expect((buffer as Uint8Array).length).toBe(16);

		expect(fallbackRandomUUIDv5("example.com", "6ba7b810-9dad-11d1-80b4-00c04fd430c8")).toBe(
			"cfbff0d1-9375-5685-968c-48ce8b15ae17",
		);
		expect(randomUUIDv5("example.com", "6ba7b810-9dad-11d1-80b4-00c04fd430c8")).toBe(
			"cfbff0d1-9375-5685-968c-48ce8b15ae17",
		);
		expect(typeof randomUUIDv7()).toBe("string");
		expect(() => fallbackRandomUUIDv5("x", "not-a-uuid")).toThrow();
	});

	test("fallbackSemver order and satisfies", () => {
		expect(fallbackSemver.order("1.2.3", "1.2.4")).toBe(-1);
		expect(fallbackSemver.order("2.0.0", "1.9.9")).toBe(1);
		expect(fallbackSemver.order("1.2.3", "1.2.3")).toBe(0);
		expect(fallbackSemver.order("1.2.3-alpha", "1.2.3")).toBe(-1);
		expect(fallbackSemver.order("1.2.3-alpha.1", "1.2.3-alpha.2")).toBe(-1);
		expect(fallbackSemver.satisfies("1.2.3", ">=1.0.0 <2.0.0")).toBe(true);
		expect(fallbackSemver.satisfies("2.0.0", ">=1.0.0 <2.0.0")).toBe(false);
		expect(fallbackSemver.satisfies("1.2.3", "^1.2.0")).toBe(true);
		expect(fallbackSemver.satisfies("2.0.0", "^1.2.0")).toBe(false);
		expect(fallbackSemver.satisfies("0.2.5", "^0.2.3")).toBe(true);
		expect(fallbackSemver.satisfies("0.3.0", "^0.2.3")).toBe(false);
		expect(fallbackSemver.satisfies("1.2.9", "~1.2.3")).toBe(true);
		expect(fallbackSemver.satisfies("1.3.0", "~1.2.3")).toBe(false);
		expect(fallbackSemver.satisfies("1.5.0", "1.x")).toBe(true);
		expect(fallbackSemver.satisfies("2.5.0", "1.x")).toBe(false);
		expect(fallbackSemver.satisfies("2.0.0", "1.2.3 || 2.0.0")).toBe(true);
		expect(fallbackSemver.satisfies("1.2.3-beta.1", ">=1.2.3-beta.0 <2.0.0")).toBe(true);
		expect(fallbackSemver.satisfies("1.2.3-beta.1", "^1.2.0")).toBe(false);
		expect(semver.order("1.0.0", "1.0.1")).toBe(-1);
	});

	test("fallbackHash vectors and determinism", () => {
		expect(fallbackHash.crc32("abc")).toBe(891568578);
		expect(fallbackHash.crc32("")).toBe(0);
		expect(fallbackHash.adler32("abc")).toBe(38600999);
		expect(fallbackHash.adler32("")).toBe(1);
		expect(fallbackHash.xxHash32("abc")).toBe(852579327);
		expect(fallbackHash.xxHash32("")).toBe(46947589);
		expect(fallbackHash.xxHash64("abc")).toBe(4952883123889572249n);
		expect(fallbackHash.xxHash64("")).toBe(17241709254077376921n);
		expect(fallbackHash.murmur32v3("abc")).toBe(3017643002);
		expect(fallbackHash.murmur64v2("abc")).toBe(11297775770902552315n);
		expect(fallbackHash.murmur32v3("abc")).not.toBe(fallbackHash.murmur32v3("abc", 1));
		expect(fallbackHash.xxHash32("abc")).toBe(fallbackHash.xxHash32(encoder.encode("abc")));
		expect(fallbackHash.xxHash64("abc")).toBe(fallbackHash.xxHash64(encoder.encode("abc")));
		expect(typeof fallbackHash("abc")).toBe("bigint");
		expect(fallbackHash("abc")).toBe(Bun.hash("abc"));
		expect(fallbackHash.wyhash("abc")).toBe(Bun.hash.wyhash("abc"));
		expect(fallbackHash.wyhash("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")).toBe(
			Bun.hash.wyhash("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"),
		);
		expect(fallbackHash.wyhash("")).toBe(Bun.hash.wyhash(""));
		expect(fallbackHash.wyhash("abc")).toBe(fallbackHash.wyhash("abc"));
		expect(fallbackHash.xxHash3("abc")).toBe(fallbackHash.xxHash3("abc"));
		expect(fallbackHash.cityHash32("abc")).toBe(fallbackHash.cityHash32("abc"));
		expect(fallbackHash.cityHash64("abc")).toBe(fallbackHash.cityHash64("abc"));
		expect(fallbackHash("abc", 42n)).not.toBe(fallbackHash("abc"));
		expect(hash.crc32("abc")).toBe(891568578);
	});

	test("fallbackCryptoHasher covers SHA-2, SHA-1, MD5, BLAKE2b, HMAC, copy, and encoding", () => {
		expect(new fallbackCryptoHasher("sha256").update("abc").digest("hex")).toBe(
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		);
		expect(new fallbackCryptoHasher("sha256").update("abc").digest("base64")).toBe(
			"ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=",
		);
		expect(new fallbackCryptoHasher("sha-256").update("a").update("bc").digest("hex")).toBe(
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		);
		expect(new fallbackCryptoHasher("sha1").update("abc").digest("hex")).toBe(
			"a9993e364706816aba3e25717850c26c9cd0d89d",
		);
		expect(new fallbackCryptoHasher("sha224").update("abc").digest("hex")).toBe(
			"23097d223405d8228642a477bda255b32aadbce4bda0b3f7e36c9da7",
		);
		expect(new fallbackCryptoHasher("sha512").update("abc").digest("hex")).toBe(
			"ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
		);
		expect(new fallbackCryptoHasher("sha384").update("abc").digest("hex")).toBe(
			"cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7",
		);
		expect(new fallbackCryptoHasher("md5").update("abc").digest("hex")).toBe("900150983cd24fb0d6963f7d28e17f72");
		expect(new fallbackCryptoHasher("blake2b512").update("abc").digest("hex")).toBe(
			"ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d17d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923",
		);
		expect(new fallbackCryptoHasher("blake2b256").update("abc").digest("hex")).toBe(
			"bddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319",
		);

		// HMAC-SHA256("key", "abc")
		expect(new fallbackCryptoHasher("sha256", "key").update("abc").digest("hex")).toBe(
			"9c196e32dc0175f86f4b1cb89289d6619de6bee699e4c378e68309ed97a1a6ab",
		);
		const hmacBytes = new fallbackCryptoHasher("sha256", encoder.encode("key")).update("abc").digest("hex");
		expect(hmacBytes).toBe("9c196e32dc0175f86f4b1cb89289d6619de6bee699e4c378e68309ed97a1a6ab");

		// copy(), reset after digest(), and hashInto
		const base = new fallbackCryptoHasher("sha256").update("a");
		const branch = base.copy();
		base.update("bc");
		branch.update("bd");
		expect(base.digest("hex")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
		expect(branch.digest("hex")).toBe("a52d159f262b2c6ddb724a61840befc36eb30c88877a4030b65cbe86298449c9");
		expect(base.digest("hex")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");

		const target = new Uint8Array(32);
		const result = new fallbackCryptoHasher("sha256").update("abc").digest(target);
		expect(result).toBe(target);
		expect(Array.from(target.slice(0, 4))).toEqual([0xba, 0x78, 0x16, 0xbf]);

		expect(fallbackCryptoHasher.hash("sha256", "abc", "hex")).toBe(
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		);
		expect(fallbackCryptoHasher.hash("sha256", "abc", "buffer")).toBeInstanceOf(Uint8Array);
		expect(fallbackSHA256.hash("abc", "hex")).toBe(
			"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		);
		expect(fallbackSHA1.hash("abc", "hex")).toBe("a9993e364706816aba3e25717850c26c9cd0d89d");
		expect(fallbackSha("abc", "hex")).toBe("53048e2681941ef99b2e29b76b4c7dabe4c2d0c634fc6d46e0e2f13107e7af23");
		expect(fallbackSha("abc")).toBeInstanceOf(Uint8Array);
		expect(SHA256.hash("abc", "hex")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
		expect(SHA1.hash("abc", "hex")).toBe("a9993e364706816aba3e25717850c26c9cd0d89d");
		expect(() => new fallbackCryptoHasher("not-an-algorithm")).toThrow();
	});

	test("fallback ANSI helpers", () => {
		expect(fallbackStripANSI("\x1b[31mred\x1b[0m plain")).toBe("red plain");
		expect(fallbackStripANSI("\x1b]8;;https://example.com\x07link\x1b]8;;\x07")).toBe("link");
		expect(fallbackStringWidth("hello 世界")).toBe(10);
		expect(fallbackStringWidth("\x1b[31mred\x1b[0m")).toBe(3);
		expect(fallbackStringWidth("e\u0301")).toBe(1);
		expect(fallbackStringWidth("😀")).toBe(2);
		expect(fallbackStringWidth("a\x1b[0mb", { countAnsiEscapeCodes: true })).toBeGreaterThan(2);
		expect(fallbackWrapAnsi("hello world this is a test", 10)).toBe("hello\nworld this\nis a test");
		expect(fallbackWrapAnsi("supercalifragilistic", 5)).toBe("supercalifragilistic");
		expect(fallbackWrapAnsi("supercalifragilistic", 5, { hard: true })).toBe("super\ncalif\nragil\nistic");
		expect(fallbackWrapAnsi("hello   world", 8, { trim: false })).toBe("hello   \nworld");
		expect(fallbackWrapAnsi("hello world", 5, { wordWrap: false })).toBe("hello\nworld");
		const ansiWrapped = fallbackWrapAnsi("\x1b[31mhello world\x1b[0m", 5);
		expect(fallbackStripANSI(ansiWrapped)).toBe("hello\nworld");
		expect(stripANSI("\x1b[32mgreen\x1b[0m")).toBe("green");
		expect(stringWidth("hello 世界")).toBe(10);
		expect(wrapAnsi("hello world", 5)).toContain("world");
	});

	test("Glob matching works in pure JS", () => {
		expect(matchGlob("*.ts", "index.ts")).toBe(true);
		expect(matchGlob("*.ts", "src/index.ts")).toBe(false);
		expect(matchGlob("**/*.ts", "index.ts")).toBe(true);
		expect(matchGlob("**/*.ts", "src/deep/index.ts")).toBe(true);
		expect(matchGlob("src/*.{ts,tsx}", "src/app.tsx")).toBe(true);
		expect(matchGlob("src/*.{ts,tsx}", "src/app.js")).toBe(false);
		expect(matchGlob("file?.txt", "file1.txt")).toBe(true);
		expect(matchGlob("file?.txt", "file12.txt")).toBe(false);
		expect(matchGlob("file[0-9].txt", "file7.txt")).toBe(true);
		expect(matchGlob("file[!0-9].txt", "filea.txt")).toBe(true);
		expect(matchGlob("*.ts", ".hidden.ts")).toBe(false);
		expect(matchGlob("*.ts", ".hidden.ts", true)).toBe(true);
		expect(matchGlob(".*.ts", ".hidden.ts")).toBe(true);

		const glob = new fallbackGlob("src/**/*.ts");
		expect(glob.match("src/a/b.ts")).toBe(true);
		expect(glob.match("src/a/b.js")).toBe(false);
		expect(glob.match("lib/a/b.ts")).toBe(false);
		expect(new Glob("**/*.json").match("a/b.json")).toBe(true);
	});

	test("fallback JSONL parse and parseChunk", () => {
		expect(fallbackJSONL.parse('{"a":1}\n{"b":2}\n')).toEqual([{ a: 1 }, { b: 2 }]);
		expect(fallbackJSONL.parse("")).toEqual([]);
		expect(fallbackJSONL.parse(encoder.encode('{"a":1}\r\n{"b":2}\r\n'))).toEqual([{ a: 1 }, { b: 2 }]);
		expect(fallbackJSONL.parse('{"a":1}\nnot-json\n')).toEqual([{ a: 1 }]);
		expect(() => fallbackJSONL.parse("not-json\n")).toThrow(SyntaxError);

		expect(fallbackJSONL.parseChunk('{"a":1}\n{"b":2}\n')).toEqual({
			values: [{ a: 1 }, { b: 2 }],
			read: 16,
			done: true,
			error: null,
		});
		expect(fallbackJSONL.parseChunk('{"a":1}')).toEqual({
			values: [{ a: 1 }],
			read: 7,
			done: true,
			error: null,
		});
		const partial = fallbackJSONL.parseChunk('{"a":1}\n{"b":');
		expect(partial.values).toEqual([{ a: 1 }]);
		expect(partial.read).toBe(8);
		expect(partial.done).toBe(false);
		expect(partial.error).toBeNull();
		const bad = fallbackJSONL.parseChunk('{"a":1}\nbad\n');
		expect(bad.values).toEqual([{ a: 1 }]);
		expect(bad.read).toBe(8);
		expect(bad.done).toBe(false);
		expect(bad.error).toBeInstanceOf(SyntaxError);
		const byteChunk = fallbackJSONL.parseChunk(encoder.encode('{"a":1}\n{"b":2}'));
		expect(byteChunk.values).toEqual([{ a: 1 }, { b: 2 }]);
		expect(byteChunk.read).toBe(15);
		expect(byteChunk.done).toBe(true);
	});

	test("fallback JSON5 and JSONC", () => {
		expect(
			fallbackJSON5.parse(`{
				// line comment
				unquoted: 'single quoted',
				trailing: [1, 2, 3,],
				hex: 0xff,
				plus: +2,
				leadingDot: .5,
				trailingDot: 5.,
				inf: Infinity,
				nan: NaN,
				/* block */ nested: { ok: true },
			}`),
		).toEqual({
			unquoted: "single quoted",
			trailing: [1, 2, 3],
			hex: 255,
			plus: 2,
			leadingDot: 0.5,
			trailingDot: 5,
			inf: Infinity,
			nan: Number.NaN,
			nested: { ok: true },
		});
		const parsedNan = fallbackJSON5.parse("NaN") as number;
		expect(Number.isNaN(parsedNan)).toBe(true);
		expect(fallbackJSON5.stringify({ a: 1, b: [1, 2], c: "text" })).toBe('{a:1,b:[1,2],c:"text"}');
		expect(fallbackJSON5.parse(fallbackJSON5.stringify({ a: 1, b: "x", c: [true, null] })!)).toEqual({
			a: 1,
			b: "x",
			c: [true, null],
		});
		expect(fallbackJSON5.stringify({ a: 1 }, null, 2)).toBe("{\n  a: 1\n}");

		expect(
			fallbackJSONC.parse(`{
				// comment
				"a": 1, /* inline */
				"b": [1, 2,],
			}`),
		).toEqual({ a: 1, b: [1, 2] });
	});

	test("fallback YAML parse and stringify", () => {
		const source = `name: oh-my-pi
version: 1.5
enabled: true
nothing: null
items:
  - alpha
  - beta
nested:
  key: "quoted: value"
  single: 'it''s fine'
  multiline: |
    line one
    line two
flow: [1, 2, 3]
flowMap: {a: 1, b: two}
anchored: &base
  x: 1
  y: 2
derived:
  <<: *base
  z: 3
`;
		const parsed = fallbackYAML.parse(source) as Record<string, unknown>;
		expect(parsed.name).toBe("oh-my-pi");
		expect(parsed.version).toBe(1.5);
		expect(parsed.enabled).toBe(true);
		expect(parsed.nothing).toBeNull();
		expect(parsed.items).toEqual(["alpha", "beta"]);
		expect(parsed.nested).toEqual({ key: "quoted: value", single: "it's fine", multiline: "line one\nline two\n" });
		expect(parsed.flow).toEqual([1, 2, 3]);
		expect(parsed.flowMap).toEqual({ a: 1, b: "two" });
		expect(parsed.anchored).toEqual({ x: 1, y: 2 });
		expect(parsed.derived).toEqual({ x: 1, y: 2, z: 3 });

		expect(fallbackYAML.parse("---\na: 1\n---\nb: 2\n")).toEqual([{ a: 1 }, { b: 2 }]);
		expect(fallbackYAML.parse("empty:")).toEqual({ empty: null });
		expect(fallbackYAML.parse("- one\n- two\n")).toEqual(["one", "two"]);
		expect(fallbackYAML.parse("folded: >\n  hello\n  world\n")).toEqual({ folded: "hello world\n" });
		expect(fallbackYAML.parse("plain: hello world # comment\n")).toEqual({ plain: "hello world" });

		const value = {
			name: "config",
			count: 2,
			enabled: false,
			quoted: "hello: world",
			list: ["a", "b", 3],
			nested: { key: "value", child: [1, 2] },
		};
		const serialized = fallbackYAML.stringify(value);
		expect(fallbackYAML.parse(serialized)).toEqual(value);
		expect(serialized).not.toContain("[object Object]");
	});

	test("fallback TOML parser", () => {
		const parsed = fallbackTOML.parse(`# comment
title = "TOML Example"
enabled = true
count = 42
pi = 3.14
hex = 0xdead_beef
array = [1, 2, 3]
multiline_array = [
  1,
  2,
]

[owner]
name = "Tom"
dob = 1979-05-27

[database]
ports = [8001, 8002]
enabled = true
inline = { a = 1, b = "two" }
multiline = """
line one
line two"""

[servers.alpha]
ip = "10.0.0.1"

[[products]]
name = "Hammer"

[[products]]
name = "Nail"
`);
		expect(parsed.title).toBe("TOML Example");
		expect(parsed.enabled).toBe(true);
		expect(parsed.count).toBe(42);
		expect(parsed.pi).toBe(3.14);
		expect(parsed.hex).toBe(0xdeadbeef);
		expect(parsed.array).toEqual([1, 2, 3]);
		expect(parsed.multiline_array).toEqual([1, 2]);
		expect(parsed.owner).toEqual({ name: "Tom", dob: "1979-05-27" });
		expect(parsed.database).toEqual({
			ports: [8001, 8002],
			enabled: true,
			inline: { a: 1, b: "two" },
			multiline: "line one\nline two",
		});
		expect(parsed.servers).toEqual({ alpha: { ip: "10.0.0.1" } });
		expect(parsed.products).toEqual([{ name: "Hammer" }, { name: "Nail" }]);
	});

	test("fallback XML parser compact and full shapes", () => {
		const xml = `<root id="1"><item name="a">A &amp; B</item><item name="b"><![CDATA[x<y]]></item><!-- comment --><empty/><?pi test?></root>`;
		const full = fallbackXML.parse(xml, { compact: false }) as {
			name: string;
			attributes: Record<string, string>;
			children: Array<
				string | { name: string; attributes: Record<string, string>; children: Array<string | unknown> }
			>;
		};
		expect(full.name).toBe("root");
		expect(full.attributes).toEqual({ id: "1" });
		const elements = full.children.filter(
			(child): child is Exclude<typeof child, string> => typeof child !== "string",
		);
		expect(elements.map(element => element.name)).toEqual(["item", "item", "empty"]);
		expect(elements[0]!.children).toEqual(["A & B"]);
		expect(elements[1]!.attributes).toEqual({ name: "b" });
		expect(elements[1]!.children).toEqual(["x<y"]);

		const compact = fallbackXML.parse(xml) as Record<string, unknown>;
		expect(compact.root).toEqual({
			"@id": "1",
			item: [
				{ "@name": "a", "#text": "A & B" },
				{ "@name": "b", "#text": "x<y" },
			],
			empty: "",
		});
		expect(fallbackXML.parse("<a/>")).toEqual({ a: "" });
		expect(() => fallbackXML.parse("<a><b></a>")).toThrow(SyntaxError);
	});

	test("fallback inspect, color, cookie, buffers, streams, and JSC helpers", async () => {
		expect(fallbackInspect("hello")).toBe('"hello"');
		expect(fallbackInspect({ a: 1, b: [1, 2] })).toContain("a: 1");
		expect(
			fallbackInspect.table([
				{ a: 1, b: "x" },
				{ a: 2, b: "y" },
			]),
		).toContain("│ 1 │ 2 │ y │");
		expect(inspect({ ok: true })).toContain("ok: true");

		expect(fallbackColor("#ff8800cc", "css")).toBe("#f80c");
		expect(fallbackColor("#ff0000", "hex")).toBe("#ff0000");
		expect(fallbackColor("#ff0000", "HEX")).toBe("#FF0000");
		expect(fallbackColor("#ff8800", "number")).toBe(0xff8800);
		expect(fallbackColor("#ff8800", "rgb")).toBe("rgb(255, 136, 0)");
		expect(fallbackColor("rgba(255, 0, 0, 0.5)", "[rgba]")).toEqual([255, 0, 0, 128]);
		expect(fallbackColor("rgb(255, 0, 0)", "{rgba}")).toEqual({ r: 255, g: 0, b: 0, a: 1 });
		expect(fallbackColor("#ff0000", "ansi-16m")).toBe("\x1b[38;2;255;0;0m");
		expect(fallbackColor("not-a-color")).toBeNull();
		expect(WebSocket).toBe(globalThis.WebSocket);

		const cookie = new fallbackCookie("session", "abc", {
			domain: "example.com",
			path: "/app",
			httpOnly: true,
			secure: true,
			sameSite: "strict",
			maxAge: 60,
			expires: new Date(0),
		});
		expect(cookie).toBeInstanceOf(PureCookie);
		expect(cookie.serialize()).toContain("session=abc");
		expect(cookie.serialize()).toContain("Domain=example.com");
		expect(cookie.serialize()).toContain("SameSite=Strict");
		expect(cookie.isExpired()).toBe(true);
		expect(cookie.toJSON().name).toBe("session");
		const initCookie = new fallbackCookie({ name: "x", value: "y", path: "/p" });
		expect(initCookie.toString()).toContain("x=y");

		const concatenated = fallbackConcatArrayBuffers([new Uint8Array([1, 2]), new Uint8Array([3, 4])]);
		expect(Array.from(new Uint8Array(concatenated))).toEqual([1, 2, 3, 4]);
		expect(await fallbackReadableStreamToText(new Response("streamed").body!)).toBe("streamed");

		const serialized = fallbackJscSerialize({ a: 1, big: 9007199254740993n, list: ["x"] });
		expect(serialized).toBeInstanceOf(Uint8Array);
		expect(fallbackJscDeserialize(serialized)).toEqual({ a: 1, big: 9007199254740993n, list: ["x"] });
	});

	test("registerFileSystem provides an in-memory VFS", async () => {
		const files = new Map<string, string>();
		const adapter: BrowserFileSystemAdapter = {
			readFile(p) {
				const value = files.get(p);
				if (value === undefined) throw new Error(`ENOENT: ${p}`);
				return value;
			},
			writeFile(p, data) {
				files.set(p, decoder.decode(data));
			},
			stat(p) {
				const value = files.get(p);
				if (value === undefined) return null;
				return { size: encoder.encode(value).length, mtimeMs: 1234, isFile: true, isDirectory: false };
			},
			deleteFile(p) {
				if (!files.delete(p)) throw new Error(`ENOENT: ${p}`);
			},
			readDir() {
				return [];
			},
		};
		const previous = registerFileSystem(adapter);
		expect(previous).toBeNull();
		try {
			expect(await write("/vfs/a.txt", "hello")).toBe(5);
			const handle = file("/vfs/a.txt");
			expect(await handle.exists()).toBe(true);
			expect(await handle.text()).toBe("hello");
			expect(handle.size).toBe(5);
			expect(handle.type).toContain("text/plain");
			expect(await handle.slice(1, 4).text()).toBe("ell");
			expect(await handle.bytes()).toEqual(encoder.encode("hello"));
			expect(await handle.stat()).toMatchObject({ size: 5, mtimeMs: 1234 });

			await handle.write('{"ok":true}');
			expect(await file("/vfs/a.txt").json()).toEqual({ ok: true });

			const sink = file("/vfs/stream.txt").writer();
			expect(sink.write("ab")).toBe(2);
			expect(sink.write("cd")).toBe(2);
			expect(await sink.end()).toBe(4);
			expect(await file("/vfs/stream.txt").text()).toBe("abcd");
			expect(await file("/vfs/stream.txt").delete()).toBeUndefined();
			expect(await file("/vfs/stream.txt").exists()).toBe(false);
		} finally {
			expect(registerFileSystem(previous)).toBe(adapter);
		}
		expect(() => file("/vfs/a.txt")).not.toThrow();
	});

	test("registerFileSystem slices fresh handles with promise-returning stat", async () => {
		const adapter: BrowserFileSystemAdapter = {
			readFile(p) {
				if (p !== "/vfs/note.txt") throw new Error(`ENOENT: ${p}`);
				return "hello";
			},
			async stat(p) {
				if (p !== "/vfs/note.txt") return null;
				return { size: 5, mtimeMs: 1234, isFile: true, isDirectory: false };
			},
		};
		const previous = registerFileSystem(adapter);
		try {
			expect(await file("/vfs/note.txt").slice(1, 4).text()).toBe("ell");
			expect(await file("/vfs/note.txt").slice(-3).text()).toBe("llo");
			expect(await file("/vfs/note.txt").slice(1, 4).slice(-2).text()).toBe("ll");
			expect(await fallbackReadableStreamToText(file("/vfs/note.txt").slice(1, 4).stream())).toBe("ell");
			expect(await fallbackReadableStreamToText(file("/vfs/note.txt").slice(-3).stream())).toBe("llo");
		} finally {
			registerFileSystem(previous);
		}
	});

	test("registerFileSystem slices fresh handles when stat is omitted", async () => {
		const adapter: BrowserFileSystemAdapter = {
			readFile(p) {
				if (p !== "/vfs/note.txt") throw new Error(`ENOENT: ${p}`);
				return "hello";
			},
		};
		const previous = registerFileSystem(adapter);
		try {
			expect(await file("/vfs/note.txt").slice(1, 4).text()).toBe("ell");
			expect(await file("/vfs/note.txt").slice(-3).text()).toBe("llo");
			expect(await file("/vfs/note.txt").slice(1, 4).slice(-2).text()).toBe("ll");
			expect(await fallbackReadableStreamToText(file("/vfs/note.txt").slice(1, 4).stream())).toBe("ell");
			expect(await fallbackReadableStreamToText(file("/vfs/note.txt").slice(-3).stream())).toBe("llo");
		} finally {
			registerFileSystem(previous);
		}
	});

	test("registerSqlite provides an adapter-backed database", () => {
		const opened: string[] = [];
		const statement: SqliteStatement = {
			run() {
				return { changes: 1, lastInsertRowid: 1 };
			},
			get<T>() {
				return { answer: 42 } as T;
			},
			all<T>() {
				return [{ answer: 42 }] as T[];
			},
			values<T>() {
				return [[42]] as unknown as T[];
			},
			iterate<T>() {
				return [{ answer: 42 }][Symbol.iterator]() as IterableIterator<T>;
			},
			safeIntegers() {
				return this;
			},
			finalize() {},
			[Symbol.dispose]() {},
			columnNames: [],
			paramsCount: 0,
		};
		const database: SqliteDatabase = {
			close() {},
			[Symbol.dispose]() {},
			prepare<TReturn = unknown, TParams = unknown>() {
				return statement as SqliteStatement<TReturn, TParams>;
			},
			query<TReturn = unknown, TParams = unknown>() {
				return statement as SqliteStatement<TReturn, TParams>;
			},
			run() {
				return { changes: 1, lastInsertRowid: 1 };
			},
			exec() {},
			transaction<Args extends unknown[], Result>(fn: (...args: Args) => Result): SqliteTransaction<Args, Result> {
				const wrapped = ((...args: Args) => fn(...args)) as SqliteTransaction<Args, Result>;
				wrapped.deferred = (...args: Args) => fn(...args);
				wrapped.immediate = (...args: Args) => fn(...args);
				wrapped.exclusive = (...args: Args) => fn(...args);
				return wrapped;
			},
		};
		const adapter = {
			openDatabase(filename: string) {
				opened.push(filename);
				return database;
			},
		};
		const previous = registerSqlite(adapter);
		expect(previous).toBeNull();
		try {
			expect(sqlite.isAvailable).toBe(true);
			const db = sqlite.openDatabase("/virtual.db");
			expect(opened).toEqual(["/virtual.db"]);
			expect(db.prepare("SELECT 42").get()).toEqual({ answer: 42 });
			const viaConstructor = new sqlite.Database("/constructor.db");
			expect(opened).toEqual(["/virtual.db", "/constructor.db"]);
			expect(viaConstructor.run("INSERT")).toEqual({ changes: 1, lastInsertRowid: 1 });
		} finally {
			expect(registerSqlite(previous)).toBe(adapter);
		}
	});

	test("installBunPolyfill installs global Bun on force and no-ops on native Bun", () => {
		const originalBun = globalThis.Bun;
		const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "Bun");
		const envKey = "PI_UTILS_BUN_POLYFILL_TEST";
		const previousEnv = Object.hasOwn(bun.env, envKey) ? bun.env[envKey] : undefined;
		try {
			expect(installBunPolyfill()).toBe(false);
			expect(globalThis.Bun).toBe(originalBun);
			expect(installBunPolyfill({ force: true, env: { [envKey]: "1" } })).toBe(true);
			expect(bun.env[envKey]).toBe("1");
			expect(typeof globalThis.Bun.Cookie.parse).toBe("function");
			expect(typeof globalThis.Bun.CookieMap).toBe("function");
			expect(typeof globalThis.Bun.SHA256.hash).toBe("function");
			expect(typeof globalThis.Bun.YAML.parse).toBe("function");
			expect("$" in globalThis.Bun).toBe(true);
			expect(new globalThis.Bun.Cookie("sid", "abc", { httpOnly: true }).httpOnly).toBe(true);
		} finally {
			if (previousEnv === undefined) delete bun.env[envKey];
			else bun.env[envKey] = previousEnv;
			if (originalDescriptor) {
				if (!Object.is(globalThis.Bun, originalBun)) {
					Object.defineProperty(globalThis, "Bun", originalDescriptor);
				}
			} else if (Object.hasOwn(globalThis, "Bun")) {
				Reflect.deleteProperty(globalThis, "Bun");
			}
		}
	});

	test("SHA256 and SHA1 are constructible and expose static hash", () => {
		const expected256 = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
		const expected1 = "aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d";
		expect(new SHA256().update("hello").digest("hex")).toBe(expected256);
		expect(SHA256.hash("hello", "hex")).toBe(expected256);
		expect(new SHA256().update("hel").update("lo").digest("hex")).toBe(expected256);
		expect(new fallbackSHA256().update("hello").digest("hex")).toBe(expected256);
		expect(fallbackSHA256.hash("hello", "hex")).toBe(expected256);
		expect(new SHA1().update("hello").digest("hex")).toBe(expected1);
		expect(SHA1.hash("hello", "hex")).toBe(expected1);
		expect(new fallbackSHA1().update("hello").digest("hex")).toBe(expected1);
		expect(fallbackSHA1.hash("hello", "hex")).toBe(expected1);
	});

	test("PureCookie.parse and CookieMap fallback", () => {
		const parsed = PureCookie.parse(
			"sid=abc; Domain=example.com; Path=/app; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Max-Age=60; Secure; HttpOnly; SameSite=Strict; Partitioned",
		);
		expect(parsed).toBeInstanceOf(PureCookie);
		expect(parsed.name).toBe("sid");
		expect(parsed.value).toBe("abc");
		expect(parsed.domain).toBe("example.com");
		expect(parsed.path).toBe("/app");
		expect(parsed.maxAge).toBe(60);
		expect(parsed.secure).toBe(true);
		expect(parsed.httpOnly).toBe(true);
		expect(parsed.partitioned).toBe(true);
		expect(parsed.sameSite).toBe("strict");
		expect(parsed.isExpired()).toBe(true);
		expect(parsed.serialize()).toContain("SameSite=Strict");

		const live = PureCookie.parse("theme=dark");
		expect(live.path).toBe("/");
		expect(live.sameSite).toBe("lax");
		expect(live.isExpired()).toBe(false);

		const parsedCookie = Cookie.parse("token=xyz; HttpOnly; Max-Age=0");
		expect(parsedCookie.name).toBe("token");
		expect(parsedCookie.httpOnly).toBe(true);
		expect(parsedCookie.isExpired()).toBe(true);

		const map = new CookieMap();
		map.set("a", "1");
		map.set("b", "2", { httpOnly: true, path: "/app", sameSite: "strict" });
		expect(map.size).toBe(2);
		expect(map.get("a")).toBe("1");
		expect(map.get("missing")).toBeNull();
		expect(map.has("b")).toBe(true);
		expect([...map.keys()]).toEqual(["a", "b"]);
		expect([...map.entries()]).toEqual([
			["a", "1"],
			["b", "2"],
		]);
		expect(map.toJSON()).toEqual({ a: "1", b: "2" });
		const headers = map.toSetCookieHeaders();
		expect(headers).toContain("a=1; Path=/; SameSite=Lax");
		expect(headers).toContain("b=2; Path=/app; HttpOnly; SameSite=Strict");
		map.delete("a");
		expect(map.has("a")).toBe(false);
		expect(map.toJSON()).toEqual({ b: "2" });

		const fallbackMap = new PureCookieMap("x=1; y=2");
		expect(fallbackMap.size).toBe(2);
		expect(fallbackMap.get("x")).toBe("1");
		expect([...fallbackMap]).toEqual([
			["x", "1"],
			["y", "2"],
		]);
		fallbackMap.set("z", "3");
		expect(fallbackMap.toSetCookieHeaders()).toEqual(["z=3; Path=/; SameSite=Lax"]);
		fallbackMap.delete("z");
		expect(fallbackMap.toSetCookieHeaders()).toEqual([
			"z=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax",
		]);
		expect(new fallbackCookieMap({ a: "1" }).get("a")).toBe("1");
	});

	test("bun shims import lazily and polyfill bundles for browsers", async () => {
		// Dynamic imports intentionally exercise shim module-load boundaries and lazy top-level evaluation.
		const bunShim = await import("@oh-my-pi/pi-utils/bun/shims/bun");
		expect(typeof bunShim.$).toBe("function");
		expect(typeof bunShim.SHA256).toBe("function");
		expect(typeof bunShim.CookieMap).toBe("function");
		expect(bunShim.default).toBe(bun);
		expect(bunShim.env).toBe(bun.env);

		const sqliteShim = await import("@oh-my-pi/pi-utils/bun/shims/sqlite");
		expect(typeof sqliteShim.Database).toBe("function");
		expect(sqliteShim.SQLiteError.prototype).toBeInstanceOf(Error);
		expect(sqliteShim.constants.SQLITE_OPEN_READONLY).toBe(1);

		const ffiShim = await import("@oh-my-pi/pi-utils/bun/shims/ffi");
		expect(ffiShim.FFIType.i32).toBe(5);
		expect(ffiShim.FFIType.ptr).toBe(12);
		expect(typeof ffiShim.dlopen).toBe("function");
		expect(typeof ffiShim.ptr).toBe("function");
		expect(typeof ffiShim.CString).toBe("function");
		expect(typeof ffiShim.toArrayBuffer).toBe("function");

		const jscShim = await import("@oh-my-pi/pi-utils/bun/shims/jsc");
		expect(typeof jscShim.serialize).toBe("function");
		expect(typeof jscShim.deserialize).toBe("function");
		expect(typeof jscShim.memoryUsage).toBe("function");
		expect(typeof jscShim.heapStats).toBe("function");
		expect(typeof jscShim.profile).toBe("function");
		expect(typeof jscShim.startSamplingProfiler).toBe("function");
		expect(typeof jscShim.samplingProfilerStackTraces).toBe("function");

		const bundler = await import("@oh-my-pi/pi-utils/bun/shims/bundler");
		expect(bundler.BUN_VIRTUAL_MODULES).toEqual(["bun", "bun:sqlite", "bun:ffi", "bun:jsc"]);
		expect(bundler.bunShimMap.bun).toBe("@oh-my-pi/pi-utils/bun/shims/bun");
		const shimsDir = path.join(import.meta.dir, "../src/bun/shims");
		const plugin = bundler.createBunWebPlugin();
		expect(plugin.name.length).toBeGreaterThan(0);
		let redirected: string | undefined;
		plugin.setup({
			onResolve(_options, callback) {
				redirected = callback({ path: "bun:sqlite" })?.path;
			},
		});
		expect(redirected).toBe(path.join(shimsDir, "sqlite.ts"));
		expect(plugin.resolveId("bun:ffi")).toBe(path.join(shimsDir, "ffi.ts"));

		const entry = path.join(import.meta.dir, "../src/bun/polyfill.ts");
		const result = await Bun.build({ entrypoints: [entry], target: "browser" });
		expect(result.success).toBe(true);
		expect(result.outputs.length).toBeGreaterThan(0);
		const bundleText = await result.outputs[0]!.text();
		expect(bundleText).not.toContain('from "bun:');
		expect(bundleText).not.toContain('from "node:');
		expect(bundleText).toContain("installBunPolyfill");
	});

	test("packages zero fallback bytes for Bun client targets via conditional exports", async () => {
		const workspaceDir = path.resolve(import.meta.dir, "..");
		const dir = fs.mkdtempSync(path.join(workspaceDir, ".tmp-bun-cond-"));
		try {
			const polyfillEntry = path.join(dir, "polyfill.ts");
			const bunEntry = path.join(dir, "bun.ts");
			const rootEntry = path.join(dir, "root.ts");
			fs.writeFileSync(polyfillEntry, 'import "@oh-my-pi/pi-utils/bun/polyfill";\nexport const ok = true;\n');
			fs.writeFileSync(
				bunEntry,
				'import { bun } from "@oh-my-pi/pi-utils/bun";\nexport const ok = bun.isAvailable;\n',
			);
			fs.writeFileSync(
				rootEntry,
				'import * as utils from "@oh-my-pi/pi-utils";\nexport const ok = Boolean(utils);\n',
			);

			const bunPolyfillBuild = await Bun.build({
				entrypoints: [polyfillEntry],
				target: "bun",
				minify: { whitespace: true, syntax: true, identifiers: false },
			});
			expect(bunPolyfillBuild.success).toBe(true);
			const bunPolyfillCode = await bunPolyfillBuild.outputs[0]!.text();
			expect(bunPolyfillCode.length).toBeLessThan(200);
			expect(bunPolyfillCode).not.toMatch(/fallbackCryptoHasher|fallbackDeepEquals|fallbackYAML|PureCookieMap/);

			const bunApiBuild = await Bun.build({
				entrypoints: [bunEntry],
				target: "bun",
				minify: { whitespace: true, syntax: true, identifiers: false },
			});
			expect(bunApiBuild.success).toBe(true);
			const bunApiCode = await bunApiBuild.outputs[0]!.text();
			expect(bunApiCode).not.toMatch(/fallbackCryptoHasher|fallbackDeepEquals|fallbackYAML|PureCookieMap/);

			const bunRootBuild = await Bun.build({
				entrypoints: [rootEntry],
				target: "bun",
				minify: { whitespace: true, syntax: true, identifiers: false },
			});
			expect(bunRootBuild.success).toBe(true);
			const bunRootCode = await bunRootBuild.outputs[0]!.text();
			expect(bunRootCode).not.toMatch(
				/fallbackCryptoHasher|fallbackDeepEquals|fallbackYAML|PureCookieMap|wasi_snapshot_preview1|instantiateNapiModuleSync|getDefaultContext/,
			);

			const browserPolyfillBuild = await Bun.build({
				entrypoints: [polyfillEntry],
				target: "browser",
				minify: { whitespace: true, syntax: true, identifiers: false },
			});
			expect(browserPolyfillBuild.success).toBe(true);
			const browserPolyfillCode = await browserPolyfillBuild.outputs[0]!.text();
			expect(browserPolyfillCode).toMatch(/fallbackCryptoHasher/);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("browser build succeeds with no unresolved Bun or Node imports", async () => {
		const entry = path.join(import.meta.dir, "../src/bun/index.ts");
		const result = await Bun.build({ entrypoints: [entry], target: "browser" });
		expect(result.success).toBe(true);
		expect(result.outputs.length).toBeGreaterThan(0);
		const bundleText = await result.outputs[0]!.text();
		expect(bundleText).not.toContain('from "bun:');
		expect(bundleText).not.toContain('from "node:');
		expect(bundleText).toContain("UnsupportedRuntimeError");
	});
});
