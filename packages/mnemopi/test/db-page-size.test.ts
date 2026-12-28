import type { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { openDatabase } from "../src/db";
import { owned as closing } from "./helpers/Umnemopi1";

function pageSize(db: Database): number | undefined {
	return db.query<{ page_size: number }, []>("PRAGMA page_size").get()?.page_size;
}

it.each([
	[16384, 16384],
	[12345, 4096],
] as const)("new database page size request %i resolves to %i", (requested, expected) => {
	using root = TempDir.createSync();
	using db = closing(openDatabase(root.join("test.db"), { pageSize: requested }));
	expect(pageSize(db)).toBe(expected);
});

it("preserves the existing file page size and ignores page size for in-memory databases", () => {
	using root = TempDir.createSync();
	const dbPath = root.join("test.db");
	{
		using initial = closing(openDatabase(dbPath, { pageSize: 4096 }));
		initial.run("CREATE TABLE existing_data (value TEXT NOT NULL)");
	}
	using reopened = closing(openDatabase(dbPath, { pageSize: 16384 }));
	using memory = closing(openDatabase(":memory:", { pageSize: 16384 }));
	expect(pageSize(reopened)).toBe(4096);
	expect(pageSize(memory)).toBe(4096);
});
