/**
 * F2 live-steal repro: a live acquirer descheduled between lock create and holder record leaves a
 * contentless lock file older than the orphan budget. Writers also hold a process-owned OS gate
 * (`<lock>.os`, the sidecar `#withPublishLock` derives) from before create until after release,
 * which the kernel reclaims even on SIGKILL; while another holder owns it they fail closed.
 */
import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { FileSessionStorage, SessionLockError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { FileLock as NativeFileLock } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";

function setup(dir: TempDir) {
	const storage = new FileSessionStorage();
	const sessionPath = path.join(dir.path(), "session.jsonl");
	const lockPath = path.join(dir.path(), ".session.jsonl.lock");
	storage.writeTextSync(sessionPath, "original\n");
	return { storage, sessionPath, lockPath, read: () => fs.readFileSync(sessionPath, "utf8") };
}

function holdGate(lockPath: string, whileHeld: () => void): void {
	const gate = NativeFileLock.tryAcquire(`${lockPath}.os`);
	expect(gate.acquired).toBe(true);
	try {
		whileHeld();
	} finally {
		gate.release();
	}
}

it("refuses to steal an aged contentless lock while a live holder owns the gate", () => {
	using dir = TempDir.createSync("@omp-publish-gate-");
	const { storage, sessionPath, lockPath, read } = setup(dir);
	holdGate(lockPath, () => {
		fs.writeFileSync(lockPath, "");
		const aged = new Date(Date.now() - 60_000);
		fs.utimesSync(lockPath, aged, aged);
		expect(() => storage.writeTextSync(sessionPath, "B-content\n")).toThrow(SessionLockError);
		expect(read()).toBe("original\n");
	});
	// The holder resumes after its deschedule and publishes cleanly.
	storage.writeTextSync(sessionPath, "A-content\n");
	expect(read()).toBe("A-content\n");
});

it("fails an append closed while another writer owns the gate, poisoning the writer", async () => {
	using dir = TempDir.createSync("@omp-publish-gate-");
	const { storage, sessionPath, lockPath, read } = setup(dir);
	const writer = storage.openWriter(sessionPath);
	// Appends do not claim the lockfile, so only the gate keeps them out of another process's
	// check-then-rename, where they would land in the file about to be replaced.
	holdGate(lockPath, () => expect(() => writer.appendSync!("lost\n")).toThrow(SessionLockError));
	await expect(writer.close()).rejects.toBeInstanceOf(SessionLockError);
	expect(read()).toBe("original\n");
});
