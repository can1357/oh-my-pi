import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

it("deleteSessionWithArtifacts removes the session's own .bak siblings so the picker cannot resurrect it (#11499)", async () => {
	await using dir = await TempDir.create("omp-delete-bak-");
	const sessionPath = path.join(dir.path(), "2026-09-21T00-00-00-000Z_abc123.jsonl");
	const ownBak = `${sessionPath}.999.bak`;
	const otherBak = path.join(dir.path(), "other.jsonl.111.bak");
	for (const file of [sessionPath, ownBak, otherBak]) await Bun.write(file, "x");

	await new FileSessionStorage().deleteSessionWithArtifacts(sessionPath);

	expect(await Bun.file(sessionPath).exists()).toBe(false);
	expect(await Bun.file(ownBak).exists()).toBe(false);
	expect(await Bun.file(otherBak).exists()).toBe(true);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"hasDirectorySync distinguishes absence from stat failures",
	async () => {
		await using dir = await TempDir.create("omp-hasdir-");
		const storage = new FileSessionStorage();
		const file = path.join(dir.path(), "file.txt");
		await Bun.write(file, "x");
		const locked = path.join(dir.path(), "locked");
		await Bun.write(path.join(locked, "inner.txt"), "x");
		await fs.chmod(locked, 0o000);
		try {
			expect(storage.hasDirectorySync(dir.path())).toBe(true);
			expect(storage.hasDirectorySync(path.join(dir.path(), "missing"))).toBe(false);
			expect(storage.hasDirectorySync(file)).toBe(false);
			expect(storage.hasDirectorySync(path.join(file, "child"))).toBe(false);
			expect(() => storage.hasDirectorySync(path.join(locked, "inner.txt"))).toThrow();
		} finally {
			await fs.chmod(locked, 0o700);
		}
	},
);
