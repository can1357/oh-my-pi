import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { recoverOrphanedBackups } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isEnoent, TempDir } from "@oh-my-pi/pi-utils";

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

it("explicit deletion prevents a missing journal from returning on the next scan", async () => {
	await using dir = await TempDir.create("omp-delete-orphan-bak-");
	const sessionPath = path.join(dir.path(), "2026-09-21T00-00-00-000Z_abc123.jsonl");
	const ownBak = `${sessionPath}.0123456789abcdef.bak`;
	const ownRecoveryBak = `${sessionPath}.999.bak`;
	const otherPath = path.join(dir.path(), "other.jsonl");
	const otherBak = `${otherPath}.fedcba9876543210.bak`;
	const otherArtifactsDir = otherPath.slice(0, -".jsonl".length);
	const preservedNames = [
		`${sessionPath}.bak`,
		`${sessionPath}.extra.part.bak`,
		`${sessionPath}2.0123456789abcdef.bak`,
	];
	for (const file of [ownBak, ownRecoveryBak, otherPath, otherBak, ...preservedNames]) await Bun.write(file, "x");
	await Bun.write(path.join(otherArtifactsDir, "artifact.txt"), "keep me");

	const storage = new FileSessionStorage();
	const thrown = await storage.deleteSessionWithArtifacts(sessionPath).catch(err => err);
	expect(isEnoent(thrown)).toBe(true);

	expect(await Bun.file(ownBak).exists()).toBe(false);
	expect(await Bun.file(ownRecoveryBak).exists()).toBe(false);
	await recoverOrphanedBackups(dir.path(), storage);
	expect(await Bun.file(sessionPath).exists()).toBe(false);
	expect(await Bun.file(otherPath).exists()).toBe(true);
	expect(await Bun.file(otherBak).exists()).toBe(true);
	for (const file of preservedNames) expect(await Bun.file(file).exists()).toBe(true);
	expect(await Bun.file(path.join(otherArtifactsDir, "artifact.txt")).exists()).toBe(true);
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
