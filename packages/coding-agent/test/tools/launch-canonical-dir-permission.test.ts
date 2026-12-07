import { afterEach, expect, it, vi } from "bun:test";
import type { PathLike } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { canonicalProjectDir } from "../../src/daemon/paths";

afterEach(() => vi.restoreAllMocks());

/** Makes realpath fail with `code` for `dir` only. */
function failRealpath(dir: string, code: string): void {
	const realpath = fs.realpath.bind(fs);
	vi.spyOn(fs, "realpath").mockImplementation((async (p: PathLike) => {
		if (path.resolve(String(p)) !== dir) return realpath(p);
		throw Object.assign(new Error(`${code}: denied`), { code, syscall: "realpath" });
	}) as typeof fs.realpath);
}

it.each(["EPERM", "EACCES"])("resolves the normalized absolute path when realpath throws %s", async code => {
	using dir = TempDir.createSync("@omp-canonical-");
	failRealpath(path.resolve(dir.path()), code);
	await expect(canonicalProjectDir(dir.path())).resolves.toBe(path.resolve(dir.path()));
});

it("rethrows realpath errors that are not missing-path or permission errors", async () => {
	using dir = TempDir.createSync("@omp-canonical-");
	failRealpath(path.resolve(dir.path()), "ELOOP");
	await expect(canonicalProjectDir(dir.path())).rejects.toMatchObject({ code: "ELOOP" });
});

it("still resolves symlinks to their real target when realpath succeeds", async () => {
	using dir = TempDir.createSync("@omp-canonical-");
	const target = dir.join("target");
	await fs.mkdir(target);
	await fs.symlink(target, dir.join("link"), "dir");
	await expect(canonicalProjectDir(dir.join("link"))).resolves.toBe(await fs.realpath(target));
});
