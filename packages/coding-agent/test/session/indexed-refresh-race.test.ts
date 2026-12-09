/**
 * `refresh()` racing the same storage's own write, delete or move, on SQLite, on PostgreSQL when
 * `OMP_TEST_SQL_POSTGRES_URL` names a database, on the in-memory Redis double, and on Redis when `OMP_TEST_REDIS_URL`
 * names a server. The metadata read parks after the backend answered it, so its rows predate the change, which
 * completes before the read returns. More cases queue a write as the refresh starts, race a write, a delete or a move
 * that the backend rejects, write and then remove a path another store created, leave a write in flight when the read
 * returns, confirm an atomic write or a delete with artifacts during the read, and leave a write in flight on a path
 * whose earlier change the backend confirmed.
 */
import { describe, expect, it } from "bun:test";
import type { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import {
	RedisSessionStorage,
	type RedisSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import {
	type SqlSessionStorageAdapter,
	SqlSessionStorage,
	type SqlSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { RedisClient, SQL } from "bun";
import { createFakeRedis } from "../helpers/session-dirs-2";

const postgresUrl = process.env.OMP_TEST_SQL_POSTGRES_URL || undefined;
const redisUrl = process.env.OMP_TEST_REDIS_URL || undefined;

const source = "/sessions/race/source.jsonl";
const destination = "/sessions/race/destination.jsonl";
const third = "/sessions/race/third.jsonl";
const peer = "/sessions/race/peer.jsonl";
const artifact = "/sessions/race/source/artifact.txt";
const oldBody = "old\n";
const midBody = "middle bytes\n";
const newBody = "new durable bytes\n";
const peerBody = "peer\n";
const peerLarge = "peer rewrote this file to be much larger\n";

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");

interface HeldRead {
	/** Resolves once the held call reached the gate. */
	started: PromiseWithResolvers<void>;
	/** The held call goes on once this resolves. */
	release: PromiseWithResolvers<void>;
}

/** Holds the next call that passes it after {@link hold}. */
class ReadGate {
	#held: HeldRead | undefined;

	hold(): HeldRead {
		this.#held = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
		return this.#held;
	}

	/** Called by a gated call: a metadata read once it has the backend's answer, a publish before it reaches the backend. */
	async passed(): Promise<void> {
		const held = this.#held;
		if (!held) return;
		this.#held = undefined;
		held.started.resolve();
		await held.release.promise;
	}
}

/** A call the next {@link RaceBackend.reject} fails: a removal, a move or a full-content publish before it changes anything, or a full-content publish after its content landed. */
type Rejection = "remove" | "move" | "write" | "write-after";

/** One shared backend; every store it opens reads its metadata through {@link hold}'s gate. */
interface RaceBackend extends AsyncDisposable {
	open(): Promise<IndexedSessionStorage>;
	/** Park the next metadata read after the backend answered it. */
	hold(): HeldRead;
	/** Park the next full-content publish before it reaches the backend. */
	holdPublish(): HeldRead;
	/** Make the next call of that kind fail. */
	reject(kind: Rejection): void;
}

function sqlBackend(adapter: SqlSessionStorageAdapter, url: string): RaceBackend {
	const raw = new SQL(url);
	const table = `omp_race_${Bun.randomUUIDv7().replaceAll("-", "").slice(-12)}`;
	const gate = new ReadGate();
	const publishGate = new ReadGate();
	let rejection: Rejection | undefined;
	const client: SqlSessionStorageClient = {
		options: raw.options,
		async unsafe(query, values) {
			const publish =
				query.startsWith(`INSERT INTO ${table} (path, content, mtime_ms, title`) ||
				query.startsWith(`UPDATE ${table} SET content`);
			if (publish) {
				await publishGate.passed();
				if (rejection === "write") {
					rejection = undefined;
					throw new Error("the backend rejected the write");
				}
			}
			if (rejection === "remove" && query.startsWith("DELETE")) {
				rejection = undefined;
				throw new Error("the backend rejected the removal");
			}
			const rows = await raw.unsafe(query, values);
			if (publish && rejection === "write-after") {
				rejection = undefined;
				throw new Error("the connection dropped after the write landed");
			}
			if (query.startsWith("SELECT path,")) await gate.passed();
			return rows;
		},
		async transaction(callback) {
			if (rejection === "move") {
				rejection = undefined;
				throw new Error("the backend rejected the move");
			}
			return raw.transaction(async transaction => callback(transaction));
		},
	};
	return {
		open: () => SqlSessionStorage.create({ client, adapter, table }),
		hold: () => gate.hold(),
		holdPublish: () => publishGate.hold(),
		reject(kind) {
			rejection = kind;
		},
		async [Symbol.asyncDispose]() {
			if (adapter !== "sqlite") await raw.unsafe(`DROP TABLE IF EXISTS ${table}`);
			await raw.end();
		},
	};
}

function redisBackend(client: RedisSessionStorageClient, prefix: string, dispose: () => Promise<void>): RaceBackend {
	const gate = new ReadGate();
	const publishGate = new ReadGate();
	let rejection: Rejection | undefined;
	const sourceKey = `${prefix}file:${source}`;
	const gated: RedisSessionStorageClient = {
		async send(command, args) {
			const publish = args[0]?.startsWith("-- OMP_WRITE_FULL") === true;
			if (publish) {
				await publishGate.passed();
				if (rejection === "write") {
					rejection = undefined;
					throw new Error("the backend rejected the write");
				}
			}
			const result = await client.send(command, args);
			if (publish && rejection === "write-after") {
				rejection = undefined;
				throw new Error("the connection dropped after the write landed");
			}
			return result;
		},
		get: key => client.get(key),
		getrange: (key, start, end) => client.getrange(key, start, end),
		// The index read ends with one STRLEN per file key, so the source's answer completes its row.
		async strlen(key) {
			const size = await client.strlen(key);
			if (key === sourceKey) await gate.passed();
			return size;
		},
		set: (key, value) => client.set(key, value),
		append: (key, value) => client.append(key, value),
		async del(...keys) {
			if (rejection === "remove") {
				rejection = undefined;
				throw new Error("the backend rejected the removal");
			}
			return client.del(...keys);
		},
		async rename(src, dst) {
			if (rejection === "move") {
				rejection = undefined;
				throw new Error("the backend rejected the move");
			}
			return client.rename(src, dst);
		},
		scan: (cursor, ...args) => client.scan(cursor, ...args),
		hset: (key, field, value) => client.hset(key, field, value),
		hgetall: key => client.hgetall(key),
		hdel: (key, ...fields) => client.hdel(key, ...fields),
	};
	return {
		open: () => RedisSessionStorage.create({ client: gated, prefix }),
		hold: () => gate.hold(),
		holdPublish: () => publishGate.hold(),
		reject(kind) {
			rejection = kind;
		},
		[Symbol.asyncDispose]: dispose,
	};
}

/** A Redis prefix tagged with a new hex id, whose keys are deleted afterwards. */
function liveRedisBackend(url: string): RaceBackend {
	const client = new RedisClient(url);
	const prefix = `omp-test-${Bun.randomUUIDv7().replaceAll("-", "").slice(-12)}:`;
	return redisBackend(client, prefix, async () => {
		let cursor = "0";
		do {
			// The id is hex, so the pattern's only glob syntax is its final `*`.
			const [next, keys] = await client.scan(cursor, "MATCH", `${prefix}*`, "COUNT", "1000");
			cursor = next;
			if (keys.length > 0) await client.del(...keys);
		} while (cursor !== "0");
		client.close();
	});
}

const BACKENDS: ReadonlyArray<{ name: string; skip: boolean; open: () => RaceBackend }> = [
	{ name: "SQLite", skip: false, open: () => sqlBackend("sqlite", "sqlite::memory:") },
	{ name: "PostgreSQL", skip: !postgresUrl, open: () => sqlBackend("postgres", postgresUrl ?? "") },
	{
		name: "in-memory Redis double",
		skip: false,
		open: () => redisBackend(createFakeRedis(), "omp:sessions:", async () => {}),
	},
	{ name: "Redis", skip: !redisUrl, open: () => liveRedisBackend(redisUrl ?? "") },
];

/** Each path's indexed byte size, or null when `storage` does not index it. */
function indexedSizes(storage: IndexedSessionStorage): Record<string, number | null> {
	return Object.fromEntries(
		[source, destination, peer].map(path => [path, storage.existsSync(path) ? storage.statSync(path).size : null]),
	);
}

/** Each path's indexed size, or null, and whether the index confirms it. */
function observe(storage: IndexedSessionStorage): Record<string, { size: number | null; confirmed: boolean }> {
	return Object.fromEntries(
		[source, destination, third, peer].map(path => [
			path,
			{
				size: storage.existsSync(path) ? storage.statSync(path).size : null,
				confirmed: storage.existsConfirmedSync(path),
			},
		]),
	);
}

/** {@link observe}, with each indexed path's mtime as well. */
function observeWithMtime(
	storage: IndexedSessionStorage,
): Record<string, { size: number | null; mtimeMs: number | null; confirmed: boolean }> {
	return Object.fromEntries(
		[source, destination, third, peer].map(path => {
			const stat = storage.existsSync(path) ? storage.statSync(path) : undefined;
			return [
				path,
				{ size: stat?.size ?? null, mtimeMs: stat?.mtimeMs ?? null, confirmed: storage.existsConfirmedSync(path) },
			];
		}),
	);
}

const settle = (promise: Promise<unknown>): Promise<unknown> =>
	promise.then(
		() => undefined,
		(error: unknown) => error,
	);

/** A storage holding `source`, with `peer` written by another store; with `stale`, a third store rewrites `source`. */
async function seed(backend: RaceBackend, stale: boolean): Promise<IndexedSessionStorage> {
	const storage = await backend.open();
	await storage.writeText(source, oldBody);
	await (await backend.open()).writeText(peer, peerBody);
	if (stale) await (await backend.open()).writeText(source, peerLarge);
	return storage;
}

const MUTATIONS = [
	{ mutation: "write", sizes: { [source]: byteLength(newBody), [destination]: null } },
	{ mutation: "delete", sizes: { [source]: null, [destination]: null } },
	{ mutation: "move", sizes: { [source]: null, [destination]: byteLength(oldBody) } },
] as const;

for (const { name, skip, open } of BACKENDS) {
	describe.skipIf(skip)(`IndexedSessionStorage.refresh() racing the same storage's change (${name})`, () => {
		// Before the fix the held rows replaced the whole index: the written source kept its old size, and the deleted
		// or moved source came back while the moved destination was lost.
		for (const { mutation, sizes } of MUTATIONS) {
			it(`keeps its own ${mutation} made during the metadata read, and indexes another store's session`, async () => {
				await using backend = open();
				const storage = await backend.open();
				await storage.writeText(source, oldBody);
				await (await backend.open()).writeText(peer, peerBody);

				const held = backend.hold();
				const refreshing = storage.refresh();
				await held.started.promise;
				if (mutation === "write") {
					storage.writeTextSync(source, newBody);
					await storage.drain();
				} else if (mutation === "delete") {
					await storage.unlink(source);
				} else {
					await storage.rename(source, destination);
				}
				held.release.resolve();
				await refreshing;

				const durable = { ...sizes, [peer]: byteLength(peerBody) };
				expect(indexedSizes(storage)).toEqual(durable);
				// A store opened afterwards reads the same sizes from the backend.
				expect(indexedSizes(await backend.open())).toEqual(durable);
			}, 30_000);
		}

		it("a write queued in the same tick as refresh() keeps its entry", async () => {
			await using backend = open();
			const storage = await backend.open();
			await storage.writeText(source, oldBody);
			await (await backend.open()).writeText(peer, peerBody);

			const held = backend.hold();
			// refresh() has not left its first await when the write queues, so the write is queued before the read begins.
			const refreshing = storage.refresh();
			storage.writeTextSync(source, newBody);
			await held.started.promise;
			await storage.drain();
			held.release.resolve();
			await refreshing;

			const durable = { [source]: byteLength(newBody), [destination]: null, [peer]: byteLength(peerBody) };
			expect(indexedSizes(storage)).toEqual(durable);
			expect(indexedSizes(await backend.open())).toEqual(durable);
		}, 30_000);

		it("a write the backend rejects during the read leaves the backend's size, not the stale one", async () => {
			await using backend = open();
			const storage = await backend.open();
			await storage.writeText(source, oldBody);
			await (await backend.open()).writeText(peer, peerBody);
			// Another store rewrites the source, so this storage's index of it is stale.
			await (await backend.open()).writeText(source, peerLarge);

			const held = backend.hold();
			const refreshing = storage.refresh();
			await held.started.promise;
			storage.writeTextSync(source, newBody, { expectedSize: byteLength(oldBody) });
			// Settle drain() before matching: `expect(pending).rejects` never returned on the live Redis client.
			const drained = await storage.drain().then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(drained).toMatchObject({ name: "SessionWriteConflictError" });
			held.release.resolve();
			await refreshing;

			expect(indexedSizes(storage)).toEqual({
				[source]: byteLength(peerLarge),
				[destination]: null,
				[peer]: byteLength(peerBody),
			});
		}, 30_000);

		// A change that failed leaves the path to the rows; each case expects what a store opened afterwards reads.
		for (const stale of [false, true]) {
			const when = stale ? "another store rewrote the source" : "the source is unchanged";
			it(`a delete the backend rejects during the read takes the backend's row (${when})`, async () => {
				await using backend = open();
				const storage = await seed(backend, stale);
				const held = backend.hold();
				const refreshing = storage.refresh();
				await held.started.promise;
				backend.reject("remove");
				expect(await settle(storage.unlink(source))).toBeInstanceOf(Error);
				held.release.resolve();
				await refreshing;
				expect(observe(storage)).toEqual(observe(await backend.open()));
			}, 30_000);

			it(`a move the backend rejects during the read takes the backend's rows (${when})`, async () => {
				await using backend = open();
				const storage = await seed(backend, stale);
				const held = backend.hold();
				const refreshing = storage.refresh();
				await held.started.promise;
				backend.reject("move");
				expect(await settle(storage.rename(source, destination))).toBeInstanceOf(Error);
				held.release.resolve();
				await refreshing;
				expect(observe(storage)).toEqual(observe(await backend.open()));
			}, 30_000);
		}

		// The path is created after this storage loaded its index, so the storage has no entry for it but the rows do.
		for (const removal of ["deleted", "moved away"] as const) {
			it(`a path another store created, then written and ${removal} here, stays ${removal}`, async () => {
				await using backend = open();
				const storage = await seed(backend, false);
				await (await backend.open()).writeText(third, peerBody);
				const held = backend.hold();
				const refreshing = storage.refresh();
				await held.started.promise;
				await storage.writeText(third, newBody);
				if (removal === "deleted") await storage.unlink(third);
				else await storage.rename(third, destination);
				held.release.resolve();
				await refreshing;
				expect(observe(storage)).toEqual(observe(await backend.open()));
			}, 30_000);
		}

		it("a write still in flight when the read returns keeps its size once it lands", async () => {
			await using backend = open();
			const storage = await seed(backend, false);
			const held = backend.hold();
			const refreshing = storage.refresh();
			await held.started.promise;
			const publish = backend.holdPublish();
			storage.writeTextSync(source, newBody);
			await publish.started.promise;
			held.release.resolve();
			await refreshing;
			publish.release.resolve();
			await storage.drain();
			expect(observe(storage)).toEqual(observe(await backend.open()));
		}, 30_000);

		it("a write still in flight when the read returns, then rejected, leaves the backend's size", async () => {
			await using backend = open();
			const storage = await seed(backend, true);
			const held = backend.hold();
			const refreshing = storage.refresh();
			await held.started.promise;
			const publish = backend.holdPublish();
			storage.writeTextSync(source, newBody, { expectedSize: byteLength(oldBody) });
			await publish.started.promise;
			held.release.resolve();
			await refreshing;
			// Until the write settles, the index shows it, as it does when no refresh runs.
			expect(storage.statSync(source).size).toBe(byteLength(newBody));
			publish.release.resolve();
			expect(await settle(storage.drain())).toMatchObject({ name: "SessionWriteConflictError" });
			expect(observe(storage)).toEqual(observe(await backend.open()));
		}, 30_000);

		// A change confirmed during the read keeps its entry, whichever way the backend confirmed it.
		it("an atomic write confirmed during the read is kept", async () => {
			await using backend = open();
			const storage = await seed(backend, false);
			const held = backend.hold();
			const refreshing = storage.refresh();
			await held.started.promise;
			await storage.writeTextAtomic(source, newBody);
			held.release.resolve();
			await refreshing;
			expect(storage.statSync(source).size).toBe(byteLength(newBody));
			expect(observeWithMtime(storage)).toEqual(observeWithMtime(await backend.open()));
		}, 30_000);

		it("an atomic write whose publish failed after the content landed is confirmed by its readback and kept", async () => {
			await using backend = open();
			const storage = await seed(backend, false);
			const held = backend.hold();
			const refreshing = storage.refresh();
			await held.started.promise;
			backend.reject("write-after");
			await storage.writeTextAtomic(source, newBody);
			held.release.resolve();
			await refreshing;
			expect(storage.statSync(source).size).toBe(byteLength(newBody));
			expect(observeWithMtime(storage)).toEqual(observeWithMtime(await backend.open()));
		}, 30_000);

		it("a session deleted with its artifacts stays deleted", async () => {
			await using backend = open();
			const storage = await backend.open();
			await storage.writeText(source, oldBody);
			await storage.writeText(artifact, "artifact\n");
			await (await backend.open()).writeText(peer, peerBody);
			const held = backend.hold();
			const refreshing = storage.refresh();
			await held.started.promise;
			await storage.deleteSessionWithArtifacts(source, {
				historyDbPath: ":memory:",
				statsDbPath: ":memory:",
				recapJournalPath: ":memory:",
			});
			held.release.resolve();
			await refreshing;
			const withArtifact = (indexed: IndexedSessionStorage) => ({
				...indexedSizes(indexed),
				[third]: indexed.existsSync(third) ? indexed.statSync(third).size : null,
				[artifact]: indexed.existsSync(artifact) ? indexed.statSync(artifact).size : null,
			});
			const durable = {
				[source]: null,
				[destination]: null,
				[third]: null,
				[peer]: byteLength(peerBody),
				[artifact]: null,
			};
			expect(withArtifact(storage)).toEqual(durable);
			expect(withArtifact(await backend.open())).toEqual(durable);
		}, 30_000);

		// A confirmed change and a change still in flight: the pending change rolls back to the confirmed entry, which the
		// rows predate, not to the row.
		it("a confirmed write, then a second write in flight across the merge and rejected, keeps the confirmed write", async () => {
			await using backend = open();
			const storage = await seed(backend, false);
			const held = backend.hold();
			const refreshing = storage.refresh();
			await held.started.promise;
			await storage.writeText(source, midBody);
			const publish = backend.holdPublish();
			backend.reject("write");
			storage.writeTextSync(source, newBody);
			await publish.started.promise;
			held.release.resolve();
			await refreshing;
			// In flight, the index shows the pending write, as it does when no refresh runs.
			expect(storage.statSync(source).size).toBe(byteLength(newBody));
			publish.release.resolve();
			expect(await settle(storage.drain())).toBeInstanceOf(Error);
			expect(storage.statSync(source).size).toBe(byteLength(midBody));
			expect(observeWithMtime(storage)).toEqual(observeWithMtime(await backend.open()));
		}, 30_000);

		it("a confirmed delete, then a write in flight across the merge and rejected, stays deleted", async () => {
			await using backend = open();
			const storage = await seed(backend, false);
			const held = backend.hold();
			const refreshing = storage.refresh();
			await held.started.promise;
			await storage.unlink(source);
			const publish = backend.holdPublish();
			backend.reject("write");
			storage.writeTextSync(source, newBody);
			await publish.started.promise;
			held.release.resolve();
			await refreshing;
			expect(storage.statSync(source).size).toBe(byteLength(newBody));
			publish.release.resolve();
			expect(await settle(storage.drain())).toBeInstanceOf(Error);
			expect(storage.existsSync(source)).toBe(false);
			expect(observeWithMtime(storage)).toEqual(observeWithMtime(await backend.open()));
		}, 30_000);
	});
}
