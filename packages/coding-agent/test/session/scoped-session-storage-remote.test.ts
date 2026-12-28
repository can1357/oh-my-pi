import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import type { IndexedSessionStorage } from "@oh-my-pi/pi-coding-agent/session/indexed-session-storage";
import {
	RedisSessionStorage,
	type RedisSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { SessionIndexScopeError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import {
	SqlSessionStorage,
	type SqlSessionStorageAdapter,
	type SqlSessionStorageClient,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { RedisClient, SQL } from "bun";

function fixtureKeys() {
	// Keep the existing raw '/' artifact-prefix contract on every platform.
	const directory = "/virtual/scoped%_![x]*?";
	const keys = {
		file: `${directory}/session.jsonl`,
		empty: `${directory}/empty.jsonl`,
		nested: `${directory}/session/nested/artifact.txt`,
		neighbor: `${directory}-neighbor/other.jsonl`,
		relative: path.relative(process.cwd(), `${directory}/relative.jsonl`),
		dotted: `${directory}/child/../dotted.jsonl`,
		repeated: `${directory}//repeated.jsonl`,
		trailing: `${directory}/trailing.jsonl/`,
		outsideAlias: `${directory}/child/../../outside-scoped/escaped.jsonl`,
	};
	return { directory, ...keys, all: Object.values(keys) };
}

/** Real remote engines share this data/normalization contract; the observer checks actual client I/O. */
async function scopedRoundTrip(
	writer: IndexedSessionStorage,
	open: () => Promise<IndexedSessionStorage>,
	inspect: (stage: "path" | "directory", covered: readonly string[]) => void,
) {
	const keys = fixtureKeys();
	const { directory, file, empty, nested, neighbor, relative, dotted, repeated, trailing, outsideAlias } = keys;
	await writer.writeText(file, `${serializeTitleSlot({ title: "old", source: "auto", updatedAt: "t1" })}{}\n`);
	await writer.updateSessionTitle(file, { title: "remote title", source: "user", updatedAt: "t2" });
	await writer.writeText(empty, "");
	await writer.writeText(nested, "nested artifact\n");
	await writer.writeText(neighbor, "untouched neighbor\n");
	for (const key of [relative, dotted, repeated, trailing]) await writer.writeText(key, `alias:${key}\n`);
	await writer.writeText(outsideAlias, "outside aliased session\n");
	const reader = await open();
	expect(() => reader.existsSync(file)).toThrow(SessionIndexScopeError);
	expect(JSON.parse((await reader.readText(file)).split("\n")[0])).toMatchObject({
		title: "remote title",
		source: "user",
	});
	inspect("path", [file]);
	expect(() => reader.listFilesSync(directory, "*.jsonl")).toThrow(SessionIndexScopeError);
	await reader.load({ type: "directory", path: directory });
	expect(reader.listFilesSync(directory, "*.jsonl").sort()).toEqual(
		[file, empty, relative, dotted, repeated, trailing].sort(),
	);
	expect(reader.statSync(empty).size).toBe(0);
	expect(await reader.readText(empty)).toBe("");
	expect(await reader.readText(relative)).toBe(`alias:${relative}\n`);
	expect(reader.statSync(nested).size).toBe(Buffer.byteLength("nested artifact\n"));
	for (const key of [neighbor, outsideAlias]) expect(() => reader.existsSync(key)).toThrow(SessionIndexScopeError);
	inspect("directory", [file, empty, nested, relative, dotted, repeated, trailing]);

	await reader.load({ type: "path", path: neighbor });
	await writer.writeText(empty, "written by another client\n");
	await writer.unlink(file);
	await reader.refresh({ type: "directory", path: directory });
	expect(reader.existsSync(file)).toBe(false);
	expect(reader.statSync(empty).size).toBe(Buffer.byteLength("written by another client\n"));
	expect(reader.statSync(neighbor).size).toBe(Buffer.byteLength("untouched neighbor\n"));
	await writer.writeText(file, "replacement session\n");
	await reader.refresh({ type: "path", path: file });
	// Artifact collection is deliberately whole: it preserves raw-prefix deletion.
	await reader.deleteSessionWithArtifacts(file);
	await reader.refresh();
	for (const key of keys.all) expect(reader.existsSync(key)).toBe(key !== file && key !== nested);
	expect(await reader.readText(neighbor)).toBe("untouched neighbor\n");
	expect(await reader.readText(outsideAlias)).toBe("outside aliased session\n");
	await reader.drain();
	await writer.drain();
}

const sqlBackends: Array<{ adapter: SqlSessionStorageAdapter; url: string | undefined }> = [
	{ adapter: "postgres", url: process.env.OMP_TEST_SQL_POSTGRES_URL },
	{ adapter: "mysql", url: process.env.OMP_TEST_SQL_MYSQL_URL },
];
for (const { adapter, url } of sqlBackends) {
	describe(`scoped storage on real ${adapter}`, () => {
		it.skipIf(!url)(
			"preserves legacy aliases while bounding scoped metadata and keeping exact-path reads keyed",
			async () => {
				const raw = new SQL(url!);
				const table = `omp_scope_${Bun.randomUUIDv7().replaceAll("-", "")}`;
				const metadata: string[] = [];
				const identifiers: string[] = [];
				const contentReads: string[] = [];
				let identifierQueries = 0;
				const client: SqlSessionStorageClient = {
					options: raw.options,
					async unsafe(query, values) {
						const result = await raw.unsafe(query, values);
						if (query.startsWith("SELECT path,"))
							metadata.push(...(result as Array<{ path: string }>).map(row => row.path));
						else if (query.startsWith("SELECT path FROM")) {
							identifierQueries++;
							identifiers.push(...(result as Array<{ path: string }>).map(row => row.path));
						} else if (query.startsWith("SELECT content")) contentReads.push(String(values?.[0]));
						return result;
					},
					transaction: callback => raw.transaction(transaction => callback(transaction)),
				};
				try {
					const writer = await SqlSessionStorage.create({ client, adapter, table, scopedMetadata: true });
					expect(metadata).toEqual([]);
					expect(identifierQueries).toBe(0);
					await scopedRoundTrip(
						writer,
						async () => {
							metadata.length = 0;
							identifiers.length = 0;
							contentReads.length = 0;
							identifierQueries = 0;
							return SqlSessionStorage.create({
								client,
								adapter,
								table,
								createTable: false,
								scopedMetadata: true,
							});
						},
						(stage, covered) => {
							expect([...new Set(metadata)].sort()).toEqual([...covered].sort());
							expect(contentReads.every(key => covered.includes(key))).toBe(true);
							if (stage === "path") expect(identifierQueries).toBe(0);
							else {
								expect(identifierQueries).toBe(1);
								expect(identifiers).toContain(fixtureKeys().outsideAlias);
							}
						},
					);
				} finally {
					try {
						await raw.unsafe(`DROP TABLE IF EXISTS ${table}`);
					} finally {
						await raw.end();
					}
				}
			},
		);
	});
}

describe("scoped storage on real Redis", () => {
	const url = process.env.OMP_TEST_REDIS_URL;
	it.skipIf(!url)("keeps missing-mtime keys tied rather than making later reads appear newer", async () => {
		const redis = new RedisClient(url!);
		const prefix = `omp:scope:legacy:${Bun.randomUUIDv7()}:`;
		const first = "/legacy/z.jsonl";
		const second = "/legacy/a.jsonl";
		let tick = Date.now();
		const clock = spyOn(Date, "now").mockImplementation(() => ++tick);
		try {
			await redis.set(`${prefix}file:${first}`, "legacy z\n");
			await redis.set(`${prefix}file:${second}`, "legacy a\n");
			const storage = await RedisSessionStorage.create({ client: redis, prefix, scopedMetadata: true });
			await storage.load({ type: "directory", path: "/legacy" });
			expect(storage.statSync(first).mtimeMs).toBe(storage.statSync(second).mtimeMs);
			expect(await storage.readText(first)).toBe("legacy z\n");
			expect(await storage.readText(second)).toBe("legacy a\n");
		} finally {
			clock.mockRestore();
			try {
				await redis.del(`${prefix}file:${first}`, `${prefix}file:${second}`, `${prefix}meta`, `${prefix}title`);
			} finally {
				redis.close();
			}
		}
	});

	it.skipIf(!url)(
		"preserves legacy aliases while scanning identifiers but reading only covered key metadata",
		async () => {
			const redis = new RedisClient(url!);
			const prefix = `omp:scope:[${Bun.randomUUIDv7()}]:*?:`;
			const filePrefix = `${prefix}file:`;
			const metadata: string[] = [];
			const identifiers: string[] = [];
			const contentReads: string[] = [];
			const wholeReads: string[] = [];
			let scans = 0;
			const client: RedisSessionStorageClient = {
				send(command, args) {
					if (command === "EVAL" && args[0].startsWith("-- OMP_READ_INDEX")) metadata.push(args[args.length - 1]);
					return redis.send(command, args);
				},
				get(key) {
					contentReads.push(key.slice(filePrefix.length));
					return redis.get(key);
				},
				getrange(key, start, end) {
					contentReads.push(key.slice(filePrefix.length));
					return redis.getrange(key, start, end);
				},
				strlen(key) {
					wholeReads.push(`STRLEN ${key}`);
					return redis.strlen(key);
				},
				async scan(cursor, ...args) {
					const result = await redis.scan(cursor, ...args);
					scans++;
					identifiers.push(...result[1]);
					return result;
				},
				hgetall(key) {
					wholeReads.push(`HGETALL ${key}`);
					return redis.hgetall(key);
				},
				set: redis.set.bind(redis),
				append: redis.append.bind(redis),
				del: redis.del.bind(redis),
				rename: redis.rename.bind(redis),
				hset: redis.hset.bind(redis),
				hdel: redis.hdel.bind(redis),
			};
			try {
				await redis.ping();
				const writer = await RedisSessionStorage.create({ client, prefix, scopedMetadata: true });
				expect(metadata).toEqual([]);
				expect(scans).toBe(0);
				await scopedRoundTrip(
					writer,
					async () => {
						metadata.length = 0;
						identifiers.length = 0;
						contentReads.length = 0;
						wholeReads.length = 0;
						scans = 0;
						return RedisSessionStorage.create({ client, prefix, scopedMetadata: true });
					},
					(stage, covered) => {
						expect([...new Set(metadata)].sort()).toEqual([...covered].sort());
						expect(contentReads.every(key => covered.includes(key))).toBe(true);
						expect(wholeReads).toEqual([]);
						if (stage === "path") expect(scans).toBe(0);
						else {
							expect(scans).toBeGreaterThan(0);
							expect(identifiers).toContain(`${filePrefix}${fixtureKeys().outsideAlias}`);
						}
					},
				);
			} finally {
				try {
					await redis.del(
						`${prefix}meta`,
						`${prefix}title`,
						...fixtureKeys().all.map(file => `${filePrefix}${file}`),
					);
				} finally {
					redis.close();
				}
			}
		},
	);
});
