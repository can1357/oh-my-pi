/**
 * `refresh()` racing the same storage's own write, delete or move, on SQLite, on PostgreSQL when
 * `OMP_TEST_SQL_POSTGRES_URL` names a database, on the in-memory Redis double, and on Redis when `OMP_TEST_REDIS_URL`
 * names a server. The metadata read parks after the backend answered it, so its rows predate the change, which
 * completes before the read returns. Two more cases queue a write as the refresh starts, and race a write that the
 * backend rejects.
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
const peer = "/sessions/race/peer.jsonl";
const oldBody = "old\n";
const newBody = "new durable bytes\n";
const peerBody = "peer\n";
const peerLarge = "peer rewrote this file to be much larger\n";

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");

interface HeldRead {
	/** Resolves once the backend answered the held metadata read. */
	started: PromiseWithResolvers<void>;
	/** The held read returns its rows once this resolves. */
	release: PromiseWithResolvers<void>;
}

/** Holds the next metadata read that passes it after {@link hold}. */
class ReadGate {
	#held: HeldRead | undefined;

	hold(): HeldRead {
		this.#held = { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
		return this.#held;
	}

	/** Called once a metadata read has the backend's answer. */
	async passed(): Promise<void> {
		const held = this.#held;
		if (!held) return;
		this.#held = undefined;
		held.started.resolve();
		await held.release.promise;
	}
}

/** One shared backend; every store it opens reads its metadata through {@link hold}'s gate. */
interface RaceBackend extends AsyncDisposable {
	open(): Promise<IndexedSessionStorage>;
	/** Park the next metadata read after the backend answered it. */
	hold(): HeldRead;
}

function sqlBackend(adapter: SqlSessionStorageAdapter, url: string): RaceBackend {
	const raw = new SQL(url);
	const table = `omp_race_${Bun.randomUUIDv7().replaceAll("-", "").slice(-12)}`;
	const gate = new ReadGate();
	const client: SqlSessionStorageClient = {
		options: raw.options,
		async unsafe(query, values) {
			const rows = await raw.unsafe(query, values);
			if (query.startsWith("SELECT path,")) await gate.passed();
			return rows;
		},
		transaction: callback => raw.transaction(async transaction => callback(transaction)),
	};
	return {
		open: () => SqlSessionStorage.create({ client, adapter, table }),
		hold: () => gate.hold(),
		async [Symbol.asyncDispose]() {
			if (adapter !== "sqlite") await raw.unsafe(`DROP TABLE IF EXISTS ${table}`);
			await raw.end();
		},
	};
}

function redisBackend(client: RedisSessionStorageClient, prefix: string, dispose: () => Promise<void>): RaceBackend {
	const gate = new ReadGate();
	const sourceKey = `${prefix}file:${source}`;
	const gated: RedisSessionStorageClient = {
		send: (command, args) => client.send(command, args),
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
		del: (...keys) => client.del(...keys),
		rename: (src, dst) => client.rename(src, dst),
		scan: (cursor, ...args) => client.scan(cursor, ...args),
		hset: (key, field, value) => client.hset(key, field, value),
		hgetall: key => client.hgetall(key),
		hdel: (key, ...fields) => client.hdel(key, ...fields),
	};
	return {
		open: () => RedisSessionStorage.create({ client: gated, prefix }),
		hold: () => gate.hold(),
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
	});
}
