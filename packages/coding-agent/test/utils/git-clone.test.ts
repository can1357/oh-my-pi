import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as url from "node:url";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { git } from "../helpers/ucodingagen14";

// #1589: `git.clone({ sha })` hardcoded `--depth 1`, so a non-tip commit was missing and checkout failed.
describe("git.clone with options.sha", () => {
	const dir = TempDir.createSync("@omp-git-clone-test-");
	afterAll(() => dir.remove());
	const upstream = dir.join("upstream");
	// `file://` is required: local-path clones ignore `--depth`, which would mask the bug.
	const upstreamUrl = url.pathToFileURL(upstream).href;
	const shas: string[] = [];
	beforeAll(async () => {
		await fs.mkdir(upstream);
		git(upstream, "init", "-q", "-b", "main");
		for (const message of ["first", "second", "third"]) {
			git(upstream, "commit", "-q", "--allow-empty", "-m", message);
			shas.push(git(upstream, "rev-parse", "HEAD"));
		}
	});

	test.each([
		["a non-tip SHA", 0],
		["the tip SHA", 2],
	])("checks out %s", async (name, index) => {
		const target = dir.join(name.replaceAll(" ", "-"));
		await vcs.clone(upstreamUrl, target, { sha: shas[index] });
		expect(git(target, "rev-parse", "HEAD")).toBe(shas[index]!);
	});

	test("cleans up the target directory when SHA does not exist", async () => {
		const target = dir.join("clone-missing");
		await expect(vcs.clone(upstreamUrl, target, { sha: "0".repeat(40) })).rejects.toThrow(/failed to checkout SHA/);
		await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
	});
});
