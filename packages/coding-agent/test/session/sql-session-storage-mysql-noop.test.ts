/**
 * MySQL reports `affectedRows: 0` for a matched-but-unchanged UPDATE, so a byte-identical `replaceIfSize`
 * must not surface as a `SessionWriteConflictError`. No live MySQL: the fake drives the REAL `mysql` adapter
 * branch with documented `affectedRows` semantics; driver flags (e.g. CLIENT_FOUND_ROWS) are unverified.
 */
import { describe, expect, it } from "bun:test";
import { SessionWriteConflictError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	SqlSessionStorage,
	type SqlSessionStorageClient,
	type SqlSessionStorageResult,
} from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";

const result = (affectedRows: number, rows: unknown[] = []): SqlSessionStorageResult =>
	Object.assign(rows, { affectedRows });

async function mysqlStorage() {
	const rows = new Map<string, string>();
	const client: SqlSessionStorageClient = {
		options: { adapter: "mysql" },
		async unsafe(sql: string, values: unknown[] = []) {
			if (sql.startsWith("SELECT content")) {
				const content = rows.get(values[0] as string);
				return result(0, content === undefined ? [] : [{ content }]);
			}
			if (sql.startsWith("INSERT INTO")) {
				rows.set(values[0] as string, values[1] as string);
				return result(1);
			}
			if (sql.startsWith("UPDATE")) {
				const [content, , , , , path, expectedSize] = values as [string, ...unknown[]];
				const row = rows.get(path as string);
				// Missing, size-mismatched, or matched-but-unchanged rows all report affectedRows 0.
				if (row === undefined || Buffer.byteLength(row, "utf8") !== expectedSize || row === content)
					return result(0);
				rows.set(path as string, content);
				return result(1);
			}
			// Schema setup; the index load starts empty.
			if (/^(CREATE|ALTER) TABLE|^SELECT path/.test(sql)) return result(0);
			throw new Error(`mysqlFake: unhandled statement: ${sql.slice(0, 60)}`);
		},
		transaction: async callback => callback(client),
	};
	const storage = await SqlSessionStorage.create({ client });
	return { storage, rows };
}

const BODY = "title-slot-line\nheader-line\nentry-one\n";
const SIZE = Buffer.byteLength(BODY, "utf8");

describe("SqlSessionStorage (MySQL no-op replace)", () => {
	it("accepts a byte-identical replace on both the sync publish and atomic paths", async () => {
		const { storage, rows } = await mysqlStorage();
		expect(storage.adapter).toBe("mysql");
		await storage.writeText("/s/n.jsonl", BODY);

		// `writeTextSync` has no content readback: a backend conflict would land in the drain error latch.
		storage.writeTextSync("/s/n.jsonl", BODY, { expectedSize: SIZE });
		await storage.drain();
		// `writeTextAtomic` re-reads on backend failure and accepts the size match.
		await storage.writeTextAtomic("/s/n.jsonl", BODY, { expectedSize: SIZE });
		expect(rows.get("/s/n.jsonl")).toBe(BODY);
	});

	it.each([
		["another writer changed the body", `${BODY}peer-line\n`, SIZE],
		["the row is missing", undefined, 42],
	])("still throws a genuine conflict when %s", async (_, existing, expectedSize) => {
		const { storage } = await mysqlStorage();
		if (existing !== undefined) await storage.writeText("/s/c.jsonl", existing);

		await expect(storage.writeTextAtomic("/s/c.jsonl", BODY, { expectedSize })).rejects.toBeInstanceOf(
			SessionWriteConflictError,
		);
	});
});
