import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { git } from "../helpers/ucodingagen14";

describe("git reference directory fallback", () => {
	const repo = TempDir.createSync("@omp-ref-fallback-");
	afterAll(() => repo.remove());

	test("resolves a packed branch whose loose ref path is a directory (EISDIR) from packed-refs", async () => {
		const dir = repo.path();
		git(dir, "init", "-q", "-b", "main");
		await Bun.write(repo.join("file.txt"), "hello world");
		git(dir, "add", "file.txt");
		git(dir, "commit", "-q", "-m", "initial commit");
		const commitSha = git(dir, "rev-parse", "HEAD");

		// `pi-flash` lives only in packed-refs (HEAD points at it), while a loose
		// `pi-flash/feature` branch makes refs/heads/pi-flash a directory.
		git(dir, "update-ref", "refs/heads/pi-flash", commitSha);
		await Bun.write(repo.join(".git", "HEAD"), "ref: refs/heads/pi-flash\n");
		git(dir, "pack-refs", "--all");
		expect(await Bun.file(repo.join(".git", "packed-refs")).text()).toContain("refs/heads/pi-flash");
		await fs.rm(repo.join(".git", "refs", "heads", "pi-flash"), { force: true });
		await Bun.write(repo.join(".git", "refs", "heads", "pi-flash", "feature"), commitSha);

		expect(vcs.requireGit(dir).headSync()?.commit).toBe(commitSha);
		expect(await vcs.git(dir)?.resolveRef("refs/heads/pi-flash")).toBe(commitSha);
	});
});
