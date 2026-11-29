import { Database } from "bun:sqlite";
import { describe, expect, it, setSystemTime } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createBackup, emergencyRestore, restoreBackup, verifyIntegrity } from "@oh-my-pi/pi-mnemopi/dr/recovery";
import { TempDir } from "@oh-my-pi/pi-utils";
import { closing } from "./helpers/Umnemopi2";

const SQLITE_HEADER = "SQLite format 3\0";

function seed(db: Database, content = "backup me"): void {
	db.exec("CREATE TABLE memories (id INTEGER PRIMARY KEY, content TEXT NOT NULL)");
	db.run("INSERT INTO memories (content) VALUES (?)", [content]);
}

function createSqliteDb(file: string): void {
	using db = closing(new Database(file));
	seed(db);
}

function readMemory(file: string): string | undefined {
	using db = closing(new Database(file, { readonly: true }));
	return db.query<{ content: string }, []>("SELECT content FROM memories WHERE id = 1").get()?.content;
}

function corruptBackup(backupDir: string): string {
	fs.mkdirSync(backupDir, { recursive: true });
	const file = path.join(backupDir, "mnemopi_backup_20260530_120000.db.gz");
	fs.writeFileSync(file, Bun.gzipSync(`${SQLITE_HEADER}corrupt backup payload`));
	return file;
}

describe("SQLite recovery helpers", () => {
	it("creates distinct same-second backups and restores compressed contents", () => {
		using dir = TempDir.createSync();
		const db = dir.join("mnemopi.db");
		createSqliteDb(db);
		const backupDir = dir.join("backups");
		const [first, next] = (() => {
			setSystemTime(new Date("2026-05-30T12:00:00.000Z"));
			try {
				return [createBackup(db, backupDir), createBackup(db, backupDir)] as const;
			} finally {
				setSystemTime();
			}
		})();
		expect(first.backup_path).not.toBe(next.backup_path);
		expect(first.metadata_path).not.toBe(next.metadata_path);
		for (const backup of [first, next]) {
			expect(backup.backup_path).toMatch(/\.db\.gz$/);
			expect(path.dirname(backup.backup_path)).toBe(backupDir);
			expect(fs.existsSync(backup.metadata_path)).toBe(true);
			expect(backup).toMatchObject({
				compressed: true,
				original_size: fs.statSync(db).size,
				backup_size: fs.statSync(backup.backup_path).size,
			});
			expect(
				Buffer.from(Bun.gunzipSync(fs.readFileSync(backup.backup_path)))
					.subarray(0, 16)
					.toString(),
			).toBe(SQLITE_HEADER);
		}
		const restoredPath = dir.join("restored.db");
		expect(restoreBackup(first.backup_path, restoredPath)).toEqual({
			restored: true,
			backup_used: first.backup_path,
			database_path: restoredPath,
			integrity_check: true,
		});
		expect(verifyIntegrity(restoredPath)).toBe(true);
		expect(readMemory(restoredPath)).toBe("backup me");
	});

	it("keeps the current WAL database untouched when a staged restore fails integrity", () => {
		using dir = TempDir.createSync();
		const dbPath = dir.join("mnemopi.db");
		const backupDir = dir.join("backups");
		const badBackup = corruptBackup(backupDir);
		using db = closing(new Database(dbPath, { create: true, readwrite: true, strict: true }));
		db.exec("PRAGMA journal_mode=WAL");
		seed(db, "wal protected");
		expect(fs.existsSync(`${dbPath}-wal`)).toBe(true);

		expect(() => restoreBackup(badBackup, dbPath)).toThrow(/integrity/);

		expect(fs.existsSync(`${dbPath}-wal`)).toBe(true);
		expect(db.query("SELECT content FROM memories WHERE id = 1").get()).toEqual({ content: "wal protected" });
	});

	it("leaves the original database intact when emergency restore exhausts corrupt backups", () => {
		using dir = TempDir.createSync();
		const dbPath = dir.join("mnemopi.db");
		const backupDir = dir.join("backups");
		createSqliteDb(dbPath);
		corruptBackup(backupDir);

		expect(() => emergencyRestore(backupDir, dbPath)).toThrow("All backups failed integrity check");
		expect(verifyIntegrity(dbPath)).toBe(true);
		expect(readMemory(dbPath)).toBe("backup me");
	});
});
