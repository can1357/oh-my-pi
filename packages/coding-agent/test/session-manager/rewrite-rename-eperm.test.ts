import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { recoverOrphanedBackups } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage, MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

const fsError = (code: string, message: string) => Object.assign(new Error(message), { code });
const isTempReplace = (source: string, target: string) => source.includes(".tmp") && target.endsWith(".jsonl");

/**
 * Injects Windows-style rename failures at the sync layer used by FileSessionStorage.writeTextAtomic.
 * `tempFailures` temp→jsonl renames throw EPERM.
 */
class FailingRenameStorage extends FileSessionStorage {
	tempFailures = 0;
	tempAttempts = 0;
	backupPath: string | undefined;

	override renameSync(source: string, target: string): void {
		if (this.tempFailures > 0 && isTempReplace(source, target)) {
			this.tempFailures--;
			this.tempAttempts++;
			throw fsError(
				"EPERM",
				`EPERM ${this.tempAttempts === 1 ? "original" : "retry"}: rename '${source}' -> '${target}'`,
			);
		}
		if (source.endsWith(".jsonl") && target.endsWith(".bak")) this.backupPath = target;
		super.renameSync(source, target);
	}
}

let dir: string;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-eperm-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const leftovers = () => fs.readdirSync(dir).filter(name => name.endsWith(".tmp") || name.endsWith(".bak"));

async function diskSession(storage: FailingRenameStorage) {
	const session = SessionManager.create(dir, dir, storage);
	await session.ensureOnDisk();
	return { session, file: session.getSessionFile()! };
}

describe("SessionManager rewrite EPERM fallback", () => {
	it("keeps the active session healthy when replacing an existing file hits EPERM", async () => {
		const storage = new FailingRenameStorage();
		const { session, file } = await diskSession(storage);
		await session.setSessionName("renamed session", "user");
		storage.tempFailures = 1;
		await session.rewriteEntries();

		expect(await storage.readText(file)).toContain('"title":"renamed session"');
		expect(storage.backupPath).toBeString();
		expect(storage.existsSync(storage.backupPath!)).toBe(false);
		session.appendMessage({ role: "user", content: "after rewrite", timestamp: Date.now() });
		await session.flush();
	});

	it("preserves the original EPERM as the thrown error's cause when rollback also fails", async () => {
		const storage = new FailingRenameStorage();
		const { session, file } = await diskSession(storage);
		const original = fs.readFileSync(file, "utf8");
		storage.tempFailures = Number.POSITIVE_INFINITY;

		const link = spyOn(fs, "linkSync").mockImplementationOnce(() => {
			throw fsError("EPERM", "No hard links");
		});
		const realWriteFileSync = fs.writeFileSync;
		let rollbackWriteFailed = false;
		const write = spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
			if (typeof file !== "number" || rollbackWriteFailed) return realWriteFileSync(file, data, options);
			rollbackWriteFailed = true;
			if (!Buffer.isBuffer(data)) throw new Error("rollback copies raw bytes");
			realWriteFileSync(file, data.subarray(0, 5));
			throw fsError("EIO", "EIO rollback");
		});
		const thrown = (await session
			.rewriteEntries()
			.catch((err: unknown) => err)
			.finally(() => {
				link.mockRestore();
				write.mockRestore();
			})) as Error;
		expect(thrown).toBeInstanceOf(Error);
		expect(thrown.message).toContain("EIO rollback");
		expect(thrown.message).toContain("EPERM retry");
		expect((thrown.cause as Error).message).toContain("EPERM original");
		expect(fs.existsSync(file)).toBe(false);
		expect(storage.backupPath).toBeString();
		expect(fs.readFileSync(storage.backupPath!, "utf8")).toBe(original);
		await recoverOrphanedBackups(dir, storage);
		expect(fs.readFileSync(file, "utf8")).toBe(original);
		expect(leftovers()).toEqual([]);
	});
});

describe("FileSessionStorage.writeTextAtomic commitGuard cleanup", () => {
	it("discards the staged temp when commitGuard rejects on the direct rename path", async () => {
		const target = path.join(dir, "session.jsonl");
		await new FileSessionStorage().writeTextAtomic(target, "existing\n", { commitGuard: () => false });
		expect(leftovers()).toEqual([]);
		expect(fs.existsSync(target)).toBe(false);
	});

	// The guard passes before staging and before the primary rename (which hits EPERM), then rejects inside the fallback,
	// either after the move-aside (existing target) or on its ENOENT branch (missing target).
	it.each([
		["seed\n", "seed\n"],
		[undefined, undefined],
	])("discards the staged temp when the EPERM fallback's commitGuard rejects (seed=%p)", async (seed, expected) => {
		const storage = new FailingRenameStorage();
		storage.tempFailures = 1;
		const target = path.join(dir, "session.jsonl");
		if (seed) fs.writeFileSync(target, seed);
		await storage.writeTextAtomic(target, "next\n", { commitGuard: () => storage.tempAttempts === 0 });

		expect(storage.tempAttempts).toBe(1);
		expect(fs.existsSync(target)).toBe(false);
		expect(leftovers().filter(name => name.endsWith(".tmp"))).toEqual([]);
		if (seed) {
			expect(storage.backupPath).toBeString();
			expect(fs.readFileSync(storage.backupPath!, "utf8")).toBe(seed);
			await recoverOrphanedBackups(dir, storage);
		}
		expect(leftovers()).toEqual([]);
		expect(fs.existsSync(target) ? fs.readFileSync(target, "utf8") : undefined).toBe(expected);
	});
});

describe("recoverOrphanedBackups", () => {
	const primary = "/sessions/proj/session-abc.jsonl";

	it("promotes the newest orphaned backup when the primary is missing", async () => {
		const storage = new MemorySessionStorage();
		setSystemTime(1_000);
		storage.writeTextSync(`${primary}.100.bak`, "older");
		setSystemTime(2_000);
		storage.writeTextSync(`${primary}.200.bak`, "newer");
		setSystemTime();
		await recoverOrphanedBackups("/sessions/proj", storage);
		expect(await storage.readText(primary)).toBe("newer");
		expect(storage.existsSync(`${primary}.200.bak`)).toBe(false);
	});

	it("leaves the backup alone when the primary already exists", async () => {
		const storage = new MemorySessionStorage();
		storage.writeTextSync(primary, "keep");
		storage.writeTextSync(`${primary}.1700000000000.bak`, "stale");
		await recoverOrphanedBackups("/sessions/proj", storage);
		expect(await storage.readText(primary)).toBe("keep");
		expect(storage.existsSync(`${primary}.1700000000000.bak`)).toBe(true);
	});
});
