import { expect, test } from "bun:test";
import * as path from "node:path";
import { FileLock } from "../native/index.js";
import { useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();

test("FileLock binds release to one native owner", async () => {
	const lockPath = path.join(tempDir("pi-native-lock-"), "resource.lock");
	const first = FileLock.tryAcquire(lockPath);
	expect(first.acquired).toBe(true);
	const blocked = FileLock.tryAcquire(lockPath);
	expect(blocked.acquired).toBe(false);
	blocked.release();

	first.release();
	const successor = FileLock.tryAcquire(lockPath);
	expect(successor.acquired).toBe(true);

	// A stale owner's second release must not free the successor's lock.
	first.release();
	const third = FileLock.tryAcquire(lockPath);
	expect(third.acquired).toBe(false);
	third.release();
	expect(successor.acquired).toBe(true);
	expect(await Bun.file(lockPath).exists()).toBe(process.platform !== "win32");

	successor.release();
	const finalOwner = FileLock.tryAcquire(lockPath);
	expect(finalOwner.acquired).toBe(true);
	finalOwner.release();
});
