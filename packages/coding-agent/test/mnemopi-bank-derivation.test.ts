import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { computeMnemopiBankScope, extendRecallWithLegacyBanks } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { removeWithRetries, TempDir } from "@oh-my-pi/pi-utils";

// Same shape as `~/.omp/memories/mnemopi/` on a real install.
let rootDir: TempDir;
let dbDir: string;
let banksDir: string;
let mainDbPath: string;

beforeAll(async () => {
	rootDir = await TempDir.create("@mnemopi-bank-derivation-");
	dbDir = rootDir.join("mnemopi");
	banksDir = path.join(dbDir, "banks");
	await fs.mkdir(banksDir, { recursive: true });
	mainDbPath = path.join(dbDir, "mnemopi.db");
});

afterAll(() => rootDir.remove());

/** A bank holding only the `working_memory` columns the cwd probe reads. */
function createBankFixture(bank: string, metadataRows: readonly Record<string, unknown>[]): void {
	fsSync.mkdirSync(path.join(banksDir, bank), { recursive: true });
	const db = new Database(path.join(banksDir, bank, "mnemopi.db"), { create: true });
	try {
		db.exec("CREATE TABLE working_memory (id TEXT PRIMARY KEY, content TEXT, metadata_json TEXT)");
		using insert = db.prepare("INSERT INTO working_memory (id, content, metadata_json) VALUES (?, ?, ?)");
		for (const [index, meta] of metadataRows.entries()) {
			insert.run(`row-${bank}-${index}`, "content", JSON.stringify(meta));
		}
	} finally {
		db.close();
	}
}

describe("computeMnemopiBankScope (#2412)", () => {
	// An ancestor `.git` appearing or disappearing used to repoint the same cwd to another bank.
	it("returns the same per-project bank for one cwd regardless of git state", async () => {
		await using baseDir = await TempDir.create("@mnemopi-stable-bank-");
		const project = baseDir.join("projects", "omp-workstation");
		await fs.mkdir(project, { recursive: true });
		const bank = () => computeMnemopiBankScope(undefined, project, "per-project").bank;
		const banks = [bank()];
		await Bun.write(baseDir.join("projects", ".git"), "gitdir: /dev/null\n");
		banks.push(bank());
		await removeWithRetries(baseDir.join("projects", ".git"));
		banks.push(bank());
		expect(new Set(banks).size).toBe(1);
		expect(computeMnemopiBankScope(undefined, "/projects/repo-b", "per-project").bank).not.toBe(banks[0]);
	});

	it("per-project-tagged opens both the project bank and the shared default", () => {
		const scope = computeMnemopiBankScope(undefined, "/projects/repo", "per-project-tagged");
		expect(scope.retainBank).toBe(scope.bank);
		expect(scope.recallBanks).toEqual(expect.arrayContaining([scope.bank, "default"]));
	});

	it("global ignores the cwd entirely", () => {
		const here = computeMnemopiBankScope(undefined, "/projects/here", "global");
		expect(computeMnemopiBankScope(undefined, "/elsewhere", "global")).toEqual(here);
		expect(here.bank).toBe("default");
	});
});

describe("extendRecallWithLegacyBanks (#2412)", () => {
	it("adds a sibling bank only when all working_memory rows tag the active cwd", () => {
		const activeCwd = path.join(rootDir.path(), "projects", "myrepo");
		createBankFixture("legacy-A", [{ session_id: "old", cwd: activeCwd }]);
		createBankFixture("unrelated-B", [{ session_id: "other", cwd: path.join(rootDir.path(), "other", "place") }]);
		expect(extendRecallWithLegacyBanks(["active-bank"], mainDbPath, activeCwd)).toEqual(["active-bank", "legacy-A"]);
	});

	it("skips mixed-cwd legacy banks because recall cannot filter rows by cwd", () => {
		const childCwd = path.join(rootDir.path(), "projects", "safe-child");
		createBankFixture("mixed-cwd-legacy", [
			{ cwd: childCwd },
			{ cwd: path.join(rootDir.path(), "projects", "sibling-child") },
		]);
		const extended = extendRecallWithLegacyBanks(["active-bank"], mainDbPath, childCwd);
		expect(extended).not.toContain("mixed-cwd-legacy");
	});
});

describe("legacy WAL bank recall (#16694)", () => {
	it("does not create databases in empty bank directories", async () => {
		await using dir = await TempDir.create("@mnemopi-missing-bank-");
		const bankDir = dir.join("banks", "empty");
		await fs.mkdir(bankDir, { recursive: true });
		expect(extendRecallWithLegacyBanks(["active"], dir.join("mnemopi.db"), dir.join("project"))).toEqual(["active"]);
		expect(await fs.readdir(bankDir)).toEqual([]);
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each(["WAL", "DELETE"] as const)(
		"handles a read-only %s bank without modifying it",
		async mode => {
			await using dir = await TempDir.create("@mnemopi-readonly-bank-");
			const bankDir = dir.join("banks", "legacy");
			await fs.mkdir(bankDir, { recursive: true });
			const bankPath = path.join(bankDir, "mnemopi.db");
			const cwd = dir.join("project");
			const db = new Database(bankPath, { create: true });
			try {
				db.exec(`PRAGMA journal_mode=${mode}`);
				db.exec("CREATE TABLE working_memory (metadata_json TEXT)");
				db.run("INSERT INTO working_memory VALUES (?)", [JSON.stringify({ cwd })]);
				if (mode === "WAL") db.query("PRAGMA wal_checkpoint(TRUNCATE)").all();
			} finally {
				db.close();
			}
			await fs.rm(`${bankPath}-wal`, { force: true });
			await fs.rm(`${bankPath}-shm`, { force: true });
			const before = await Bun.file(bankPath).bytes();
			await fs.chmod(bankPath, 0o444);
			await fs.chmod(bankDir, 0o555);
			try {
				const recalled = extendRecallWithLegacyBanks(["active"], dir.join("mnemopi.db"), cwd);
				// WAL requires writable sidecars; an unreadable bank must remain safely excluded.
				expect(recalled.includes("legacy")).toBe(mode === "DELETE");
				expect(await Bun.file(bankPath).bytes()).toEqual(before);
				expect(await fs.readdir(bankDir)).toEqual(["mnemopi.db"]);
			} finally {
				await fs.chmod(bankDir, 0o755);
				await fs.chmod(bankPath, 0o644);
			}
		},
	);

	it("recalls a checkpointed WAL bank without sidecar files", async () => {
		await using dir = await TempDir.create("@mnemopi-wal-recall-");
		const bankDir = dir.join("banks", "legacy");
		await fs.mkdir(bankDir, { recursive: true });
		const bankPath = path.join(bankDir, "mnemopi.db");
		const cwd = dir.join("project");
		const db = new Database(bankPath, { create: true });
		try {
			db.exec("PRAGMA journal_mode=WAL");
			db.exec("CREATE TABLE working_memory (metadata_json TEXT)");
			db.run("INSERT INTO working_memory VALUES (?)", [JSON.stringify({ cwd })]);
			db.query("PRAGMA wal_checkpoint(TRUNCATE)").all();
		} finally {
			db.close();
		}
		await fs.rm(`${bankPath}-wal`, { force: true });
		await fs.rm(`${bankPath}-shm`, { force: true });
		expect(extendRecallWithLegacyBanks(["active"], dir.join("mnemopi.db"), cwd)).toContain("legacy");
	});

	it("does not recall a bank with another cwd in a live WAL", async () => {
		await using dir = await TempDir.create("@mnemopi-live-wal-");
		const bankDir = dir.join("banks", "legacy");
		await fs.mkdir(bankDir, { recursive: true });
		const bankPath = path.join(bankDir, "mnemopi.db");
		const cwd = dir.join("project");
		const db = new Database(bankPath, { create: true });
		try {
			db.exec("PRAGMA journal_mode=WAL");
			db.exec("CREATE TABLE working_memory (metadata_json TEXT)");
			db.run("INSERT INTO working_memory VALUES (?)", [JSON.stringify({ cwd })]);
			db.query("PRAGMA wal_checkpoint(TRUNCATE)").all();
			db.run("INSERT INTO working_memory VALUES (?)", [JSON.stringify({ cwd: dir.join("other") })]);
			expect(extendRecallWithLegacyBanks(["active"], dir.join("mnemopi.db"), cwd)).not.toContain("legacy");
		} finally {
			db.close();
		}
	});
});

describe("extendRecallWithLegacyBanks edge cases", () => {
	it("ignores banks already in the recall set and a missing banks/ dir", () => {
		const cwd = path.join(rootDir.path(), "projects", "already-in-set");
		createBankFixture("already-in-set", [{ cwd }]);
		expect(extendRecallWithLegacyBanks(["already-in-set"], mainDbPath, cwd)).toEqual(["already-in-set"]);
		const missingRoot = rootDir.join("no-such-mnemopi", "mnemopi.db");
		expect(extendRecallWithLegacyBanks(["one"], missingRoot, "/home/user/anywhere")).toEqual(["one"]);
	});

	it("tolerates a corrupt bank database without throwing", async () => {
		await Bun.write(path.join(banksDir, "corrupt-C", "mnemopi.db"), "not a sqlite file");
		const out = extendRecallWithLegacyBanks(["active"], mainDbPath, path.join(rootDir.path(), "some", "cwd"));
		expect(out).toContain("active");
		expect(out).not.toContain("corrupt-C");
	});

	// An unfinalized prepared statement makes close() fail silently (the probe swallows
	// it), leaving the bank database open until GC; on Windows that blocks deleting it.
	const canObserveOpenFiles = process.platform === "win32" || fsSync.existsSync("/proc/self/fd");
	it.skipIf(!canObserveOpenFiles)("closes every legacy bank database it probes", () => {
		const cwd = path.join(rootDir.path(), "projects", "fd-leak");
		createBankFixture("fd-leak-A", [{ cwd }]);
		createBankFixture("fd-leak-B", [{ cwd }]);
		// Legacy banks follow readdir order, which is filesystem-dependent.
		expect([...extendRecallWithLegacyBanks(["active"], mainDbPath, cwd)].sort()).toEqual([
			"active",
			"fd-leak-A",
			"fd-leak-B",
		]);
		const probed = ["fd-leak-A", "fd-leak-B"].map(bank => path.join(banksDir, bank, "mnemopi.db"));
		if (process.platform === "win32") {
			// Windows refuses to delete a file another handle still holds open.
			for (const dbPath of probed) fsSync.rmSync(dbPath);
			return;
		}
		const open = fsSync
			.readdirSync("/proc/self/fd")
			.map(fd => {
				try {
					return fsSync.readlinkSync(`/proc/self/fd/${fd}`);
				} catch {
					return "";
				}
			})
			.filter(target => probed.includes(target));
		expect(open).toEqual([]);
	});
});
