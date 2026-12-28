/**
 * The search for a session's continuation in SQL or Redis storage reads the headers of the later sessions in the
 * directory together, not one statement or round trip each. PostgreSQL runs when `OMP_TEST_SQL_POSTGRES_URL` names a
 * database.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { findSessionContinuation } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import type { SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { SqlSessionStorage, type SqlSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { SQL } from "bun";
import { createFakeRedis } from "../helpers/session-dirs-2";

// Storage keys are platform paths; `/sessions/...` is only drive-relative on Windows.
const DIR = path.resolve("/sessions/p");
const LATER = 250;

/** A session `minute` minutes into 2026 with one turn; `continuationOf` names the session it goes on from. */
async function save(storage: SessionStorage, id: string, minute: number, continuationOf?: string): Promise<string> {
	const timestamp = new Date(Date.UTC(2026, 0, 1) + minute * 60_000).toISOString();
	const file = path.join(DIR, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
	const turn = { type: "message", parentId: null, message: { role: "user", content: `prompt of ${id}` } };
	const lines = [
		{ type: "session", version: 3, id, timestamp, cwd: "/work", continuationOf },
		{ ...turn, id: "00000001", timestamp: new Date(Date.UTC(2026, 0, 1)).toISOString() },
		...(continuationOf ? [{ ...turn, id: "00000002", timestamp }] : []),
	];
	const slot = serializeTitleSlot({ title: "", updatedAt: timestamp });
	await storage.writeText(file, `${slot}${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
	return file;
}

/** The oldest session, {@link LATER} later ones, and the continuation of the oldest among them, with a title of its own. */
async function fill(storage: SessionStorage): Promise<{ from: string; to: string }> {
	const from = await save(storage, "first", 0);
	for (let minute = 1; minute <= LATER; minute++) await save(storage, `later-${minute}`, minute);
	const to = await save(storage, "moved", 125.5, "first");
	await storage.updateSessionTitle(to, { title: "Moved", source: "user", updatedAt: "2026-01-02T00:00:00.000Z" });
	return { from, to };
}

describe("finding a session's continuation in indexed storage", () => {
	const postgresUrl = process.env.OMP_TEST_SQL_POSTGRES_URL;
	it.each([["sqlite", "sqlite::memory:"], ...(postgresUrl ? [["postgres", postgresUrl] as const] : [])] as const)(
		"reads the later headers in a few statements, and one by one when a statement fails (%s)",
		async (_, url) => {
			const table = `omp_heads_${Bun.randomUUIDv7().slice(-12)}`;
			const real = new SQL(url);
			let reads = 0;
			let failBatches = false;
			const client: SqlSessionStorageClient = {
				options: real.options,
				async unsafe(query, values) {
					if (query.startsWith("SELECT") && query.includes(" AS head")) reads++;
					if (failBatches && query.includes(" IN (")) throw new Error("statement timeout");
					return real.unsafe(query, values);
				},
				transaction: callback => real.transaction(callback),
			};
			try {
				const { from, to } = await fill(await SqlSessionStorage.create({ client, table }));

				reads = 0;
				const found = await findSessionContinuation(from, await SqlSessionStorage.create({ client, table }));
				expect(found?.session).toMatchObject({ path: to, id: "moved", title: "Moved" });
				expect(reads).toBeLessThanOrEqual(12);

				failBatches = true;
				const storage = await SqlSessionStorage.create({ client, table });
				expect((await findSessionContinuation(from, storage))?.session.path).toBe(to);
			} finally {
				await real.unsafe(`DROP TABLE IF EXISTS ${table}`);
				await real.end();
			}
		},
		60_000,
	);

	it("asks Redis for the later headers together", async () => {
		const redis = createFakeRedis();
		const { from, to } = await fill(await RedisSessionStorage.create({ client: redis }));
		const getrange = redis.getrange;
		let waiting = 0;
		let mostTogether = 0;
		redis.getrange = async (...args) => {
			mostTogether = Math.max(mostTogether, ++waiting);
			const text = await getrange(...args);
			waiting--;
			return text;
		};
		const found = await findSessionContinuation(from, await RedisSessionStorage.create({ client: redis }));
		expect(found?.session.path).toBe(to);
		expect(mostTogether).toBeGreaterThanOrEqual(50);
	});
});
