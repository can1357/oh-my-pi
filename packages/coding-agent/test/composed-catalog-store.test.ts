import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	type ComposedCatalog,
	composedCatalogDbPath,
	composedCatalogWrites,
	readComposedCatalog,
	readComposedCatalogDescriptor,
	storeComposedCatalog,
	writeComposedCatalog,
} from "@oh-my-pi/pi-coding-agent/config/composed-catalog";
import { TempDir } from "@oh-my-pi/pi-utils";

const NativeWorker = globalThis.Worker;
const STORE_MODULE = JSON.stringify(path.resolve(import.meta.dir, "../src/config/composed-catalog.ts"));
const HOUR = 3_600_000;
let temp: TempDir;
let cacheDbPath: string;
let now: number;
beforeEach(() => {
	temp = TempDir.createSync("omp-composed-catalog-");
	cacheDbPath = temp.join("models.db");
	now = Date.now();
});
afterEach(async () => {
	vi.restoreAllMocks();
	globalThis.Worker = NativeWorker;
	await composedCatalogWrites();
	temp.removeSync();
});

const catalog = (inputs: string, createdAt = now, size = 100): ComposedCatalog => ({
	inputs,
	createdAt,
	expiresAt: now + HOUR,
	payload: new Uint8Array(size).fill(inputs.charCodeAt(0)),
});
const kept = () => readComposedCatalogDescriptor(cacheDbPath)?.inputs;

it("keeps the event loop running while another process holds the lock, then stores the last catalog", async () => {
	await storeComposedCatalog(composedCatalogDbPath(cacheDbPath), catalog("old", now - 2));
	const peer = new Database(composedCatalogDbPath(cacheDbPath));
	peer.run("BEGIN IMMEDIATE");
	const startedAt = performance.now();
	writeComposedCatalog(catalog("first", now - 1), cacheDbPath);
	writeComposedCatalog(catalog("second"), cacheDbPath);
	expect(kept()).toBe("old");
	await Bun.sleep(1);
	expect(performance.now() - startedAt).toBeLessThan(500);
	peer.run("COMMIT");
	peer.close();
	await composedCatalogWrites();
	expect(kept()).toBe("second");
	expect(readComposedCatalog("second", now, cacheDbPath)).toEqual(catalog("second").payload);
});

it("does not block another thread either while the lock is held, and stores its catalog", async () => {
	const dbPath = composedCatalogDbPath(cacheDbPath);
	await storeComposedCatalog(dbPath, catalog("old", now - 1));
	const peer = new Database(dbPath);
	peer.run("BEGIN IMMEDIATE");
	const thread = new Worker(path.join(import.meta.dir, "fixtures/composed-catalog-thread.ts"));
	const blocked = Promise.withResolvers<number>();
	const stored = Promise.withResolvers<void>();
	thread.addEventListener("message", ({ data }: MessageEvent<number | "stored">) => {
		if (data === "stored") stored.resolve();
		else blocked.resolve(data);
	});
	thread.addEventListener("error", (event: ErrorEvent) => blocked.reject(new Error(event.message)));
	thread.postMessage({ catalog: catalog("new"), cacheDbPath });
	try {
		expect(await blocked.promise).toBeLessThan(500);
	} finally {
		peer.run("COMMIT");
		peer.close();
	}
	await stored.promise;
	thread.terminate();
	expect(kept()).toBe("new");
}, 20_000);

it("never replaces a catalog with one read earlier, except one dated in the future", async () => {
	const dbPath = composedCatalogDbPath(cacheDbPath);
	await storeComposedCatalog(dbPath, catalog("newer"));
	await storeComposedCatalog(dbPath, catalog("older", now - 1));
	expect(kept()).toBe("newer");
	await storeComposedCatalog(dbPath, catalog("future", now + HOUR));
	await storeComposedCatalog(dbPath, catalog("present"));
	expect(kept()).toBe("present");
});

it("keeps the newest of the catalogs several processes store at once", async () => {
	const children = [3, 1, 4, 2, 0].map(age =>
		Bun.spawn(
			[
				process.execPath,
				"-e",
				`import { storeComposedCatalog } from ${STORE_MODULE};
await storeComposedCatalog(${JSON.stringify(composedCatalogDbPath(cacheDbPath))}, { inputs: "age-${age}", createdAt: ${now - age}, expiresAt: ${now + HOUR}, payload: new Uint8Array(2_000_000).fill(${age}) });`,
			],
			{ stderr: "pipe" },
		),
	);
	for (const child of children) expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
	expect(kept()).toBe("age-0");
	expect(readComposedCatalog("age-0", now, cacheDbPath)).toEqual(new Uint8Array(2_000_000));
}, 20_000);

it("never writes a catalog to disk from the thread that reads one, even when it closes last", async () => {
	const dbPath = composedCatalogDbPath(cacheDbPath);
	await storeComposedCatalog(dbPath, catalog("old", now - 1));
	const close = Database.prototype.close;
	/** The database file just before and just after the reader closes it. */
	const files: Buffer[] = [];
	// Another process stores its catalog, and is gone again, while the reader still has the database open.
	vi.spyOn(Database.prototype, "close").mockImplementationOnce(function (this: Database, throwOnError?: boolean) {
		Bun.spawnSync([
			process.execPath,
			"-e",
			`import { storeComposedCatalog } from ${STORE_MODULE};
await storeComposedCatalog(${JSON.stringify(dbPath)}, { inputs: "new", createdAt: ${now}, expiresAt: ${now + HOUR}, payload: new Uint8Array(2_000_000) });`,
		]);
		files.push(fs.readFileSync(dbPath));
		close.call(this, throwOnError);
		files.push(fs.readFileSync(dbPath));
	});
	expect(kept()).toBe("old");
	expect(files).toHaveLength(2);
	expect(files[1].equals(files[0])).toBe(true);
	expect(readComposedCatalog("new", now, cacheDbPath)).toEqual(new Uint8Array(2_000_000));
}, 20_000);

it("goes on without the stored catalog while the OS refuses a worker, and stores the next one", async () => {
	globalThis.Worker = class {
		constructor() {
			throw new TypeError("Failed to spawn worker thread");
		}
	} as unknown as typeof Worker;
	writeComposedCatalog(catalog("refused"), cacheDbPath);
	await composedCatalogWrites();
	expect(kept()).toBeUndefined();
	globalThis.Worker = NativeWorker;
	writeComposedCatalog(catalog("next"), cacheDbPath);
	await composedCatalogWrites();
	expect(kept()).toBe("next");
});

it("exits at once during a write, which leaves the old catalog whole", async () => {
	const dbPath = composedCatalogDbPath(cacheDbPath);
	await storeComposedCatalog(dbPath, catalog("old", now - 1));
	const peer = new Database(dbPath);
	peer.run("BEGIN IMMEDIATE");
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`import { writeComposedCatalog } from ${STORE_MODULE};
writeComposedCatalog({ inputs: "new", createdAt: ${now}, expiresAt: ${now + HOUR}, payload: new Uint8Array(5_000_000) }, ${JSON.stringify(cacheDbPath)});
await Bun.sleep(300);
const exitAt = Date.now();
process.on("exit", () => console.log(exitAt));`,
		],
		{ stdout: "pipe" },
	);
	expect(await child.exited).toBe(0);
	const exitedAt = Date.now();
	expect(exitedAt - Number(await new Response(child.stdout).text())).toBeLessThan(800);
	peer.run("COMMIT");
	peer.close();
	expect(kept()).toBe("old");
	expect(readComposedCatalog("old", now, cacheDbPath)).toEqual(catalog("old").payload);
});

it("replaces a damaged catalog database", async () => {
	await Bun.write(composedCatalogDbPath(cacheDbPath), "not a database, but long enough to be read as one".repeat(100));
	expect(kept()).toBeUndefined();
	writeComposedCatalog(catalog("new"), cacheDbPath);
	await composedCatalogWrites();
	expect(kept()).toBe("new");
});

it("keeps nothing on disk for an in-memory model cache", async () => {
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`import { composedCatalogWrites, readComposedCatalogDescriptor, writeComposedCatalog } from ${STORE_MODULE};
writeComposedCatalog({ inputs: "memory", createdAt: ${now}, expiresAt: ${now + HOUR}, payload: new Uint8Array(100) }, ":memory:");
await composedCatalogWrites();
console.log(readComposedCatalogDescriptor(":memory:"));`,
		],
		{ cwd: temp.path(), stdout: "pipe", stderr: "pipe" },
	);
	expect(await child.exited, await new Response(child.stderr).text()).toBe(0);
	expect(await fs.promises.readdir(temp.path())).toEqual([]);
	expect((await new Response(child.stdout).text()).trim()).toBe("null");
});

it("drops the catalog older versions kept in models.db, but never waits for its lock", async () => {
	const cache = new Database(cacheDbPath);
	cache.run("PRAGMA journal_mode = WAL");
	cache.run("CREATE TABLE composed_catalog (slot INTEGER PRIMARY KEY, payload BLOB)");
	cache.run("INSERT INTO composed_catalog VALUES (1, zeroblob(2000000))");
	cache.run("CREATE TABLE model_cache (provider_id TEXT)");
	cache.run("INSERT INTO model_cache VALUES ('kept')");
	const tables = () =>
		cache.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").values().flat();

	cache.run("BEGIN IMMEDIATE");
	writeComposedCatalog(catalog("first", now - 1), cacheDbPath);
	// The lock is held until the worker is done, so waiting for it would never end.
	await composedCatalogWrites();
	cache.run("COMMIT");
	expect(kept()).toBe("first");
	expect(tables()).toEqual(["composed_catalog", "model_cache"]);

	writeComposedCatalog(catalog("second"), cacheDbPath);
	await composedCatalogWrites();
	expect(kept()).toBe("second");
	expect(tables()).toEqual(["model_cache"]);
	expect(cache.query("SELECT provider_id FROM model_cache").values()).toEqual([["kept"]]);
	cache.close();
});
