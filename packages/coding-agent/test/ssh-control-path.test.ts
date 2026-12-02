import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { controlPathFitsBudget, resolveSshControlDir, sshControlFallbackDir } from "../src/ssh/connection-manager";
import { assertOwnerPrivateDir, ownerPrivateDirError } from "../src/utils/owner-private-dir";

const canonical = "/Users/arthur/.omp/ssh-control";
const longProfile = "/Users/arthur/.omp/profiles/upstream/ssh-control";

it.each([
	["darwin", canonical, true],
	["darwin", longProfile, false],
	["darwin", "a".repeat(40), true],
	["darwin", "a".repeat(41), false],
	["linux", "a".repeat(44), true],
	["linux", "a".repeat(45), false],
] as const)("enforces the %s control-path budget for %s (#9070)", (platform, dir, fits) => {
	expect(controlPathFitsBudget(dir, platform)).toBe(fits);
});

it("uses a stable bounded fallback isolated by directory and uid", () => {
	const fallback = sshControlFallbackDir(longProfile, 501, "/tmp");
	expect(fallback).toBe("/tmp/omp-5434354bc38f9a50fbbd");
	expect(sshControlFallbackDir(longProfile, 501, "/tmp")).toBe(fallback);
	expect(sshControlFallbackDir(longProfile, 502, "/tmp")).not.toBe(fallback);
	expect(sshControlFallbackDir(canonical, 501, "/tmp")).not.toBe(fallback);
	expect(controlPathFitsBudget(fallback, "darwin")).toBe(true);
});

it.each([
	[canonical, "darwin", 501, false],
	[longProfile, "darwin", 501, true],
	[longProfile, "win32", 501, false],
	[longProfile, "darwin", undefined, false],
] as const)("chooses a control dir for %s on %s with uid %s", (canonicalDir, platform, uid, shared) => {
	const dir = shared ? "/tmp/omp-5434354bc38f9a50fbbd" : canonicalDir;
	expect(resolveSshControlDir({ canonicalDir, platform, uid, tmpBase: "/tmp" })).toEqual({ dir, shared });
});

describe("ownerPrivateDirError", () => {
	const ok = { isSymlink: false, isDir: true, uid: 501, mode: 0o700 };

	it("accepts an owner-private directory", () => {
		expect(ownerPrivateDirError(ok, 501)).toBeNull();
	});

	it("rejects a symlink, non-directory, foreign owner, and loose mode", () => {
		expect(ownerPrivateDirError({ ...ok, isSymlink: true }, 501)).toBe("is a symlink");
		expect(ownerPrivateDirError({ ...ok, isDir: false }, 501)).toBe("is not a directory");
		expect(ownerPrivateDirError({ ...ok, uid: 999 }, 501)).toContain("not 501");
		expect(ownerPrivateDirError({ ...ok, mode: 0o755 }, 501)).toContain("0700");
	});

	it("skips the owner check when the process has no uid", () => {
		expect(ownerPrivateDirError({ ...ok, uid: 999 }, undefined)).toBeNull();
	});
});

describe("assertOwnerPrivateDir", () => {
	const posixIt = it.skipIf(process.platform === "win32");

	posixIt("normalizes loose permissions on the real directory in place", () => {
		using root = TempDir.createSync("@omp-ssh-guard-");
		const dir = root.join("ctl");
		fs.mkdirSync(dir);
		fs.chmodSync(dir, 0o755);
		assertOwnerPrivateDir(dir, "SSH control directory");
		expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
	});

	posixIt("refuses a symlinked final component even when its target is valid", () => {
		using root = TempDir.createSync("@omp-ssh-guard-");
		const victim = root.join("victim");
		const link = root.join("ctl");
		fs.mkdirSync(victim, { mode: 0o700 });
		fs.symlinkSync(victim, link);
		expect(() => assertOwnerPrivateDir(link, "SSH control directory")).toThrow("is a symlink");
	});

	it("refuses a non-directory", () => {
		using root = TempDir.createSync("@omp-ssh-guard-");
		const file = root.join("ctl");
		fs.writeFileSync(file, "");
		expect(() => assertOwnerPrivateDir(file, "SSH control directory")).toThrow("is not a directory");
	});
});
