import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { abortOnGitFailure, CommitAbortedError, pushOrAbort } from "../src/commit/execute";

import { initGitWithCommit, runGit } from "./helpers/Ucodingagen29";

afterEach(() => vi.restoreAllMocks());

describe("abortOnGitFailure (issue #7834)", () => {
	it("surfaces a refusing hook's message and aborts with a sentinel instead of the raw error", async () => {
		await using temp = await TempDir.create("@omp-commit-hook-");
		const dir = temp.path();
		await initGitWithCommit(dir);
		// Native discovery reads user config too; explicitly enable this fixture's hooks.
		await runGit(dir, "config", "core.hooksPath", ".git/hooks");
		const hook = path.join(dir, ".git", "hooks", "pre-commit");
		await fs.writeFile(hook, '#!/bin/sh\necho "policy: this change is not allowed" >&2\nexit 1\n');
		await fs.chmod(hook, 0o755);
		await fs.appendFile(path.join(dir, "a.txt"), "two\n");
		await runGit(dir, "add", "-A");

		// A refused commit yields a VcsError from the native adapter;
		// this is the input both commit routes hand to abortOnGitFailure.
		let commitError: unknown;
		try {
			await vcs.requireGit(dir).commitCreate("feat: x", {});
		} catch (error) {
			commitError = error;
		}
		expect(vcs.isVcsError(commitError)).toBe(true);

		const stderrSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		expect(() =>
			abortOnGitFailure(
				"Commit 1 of 2 failed",
				commitError as vcs.VcsError,
				"0 of 2 commits created; 1 file(s) remain staged. No changes were lost.",
			),
		).toThrow(CommitAbortedError);

		const printed = stderrSpy.mock.calls.map(call => String(call[0])).join("");
		expect(printed).toContain("Commit 1 of 2 failed:");
		expect(printed).toContain("policy: this change is not allowed");
		expect(printed).toContain("0 of 2 commits created; 1 file(s) remain staged. No changes were lost.");
		// The readable message must not carry a stack trace / source dump.
		expect(printed).not.toContain("at ");
	});
});

describe("pushOrAbort (issue #7834)", () => {
	it("pushes existing commits when the working tree is clean", async () => {
		await using temp = await TempDir.create("@omp-push-clean-");
		const root = temp.path();
		const bare = path.join(root, "remote.git");
		await runGit(root, "init", "-q", "--bare", bare);
		const work = path.join(root, "work");
		await fs.mkdir(work);
		await initGitWithCommit(work);
		await runGit(work, "remote", "add", "origin", bare);
		await runGit(work, "push", "-q", "-u", "origin", "main");

		// A local commit that never made it to the remote — the defect-2 scenario.
		await fs.appendFile(path.join(work, "a.txt"), "two\n");
		await runGit(work, "add", "a.txt");
		await runGit(work, "commit", "-q", "-m", "local only");

		const localHead = await runGit(work, "rev-parse", "HEAD");
		expect(await runGit(bare, "rev-parse", "main")).not.toBe(localHead);

		vi.spyOn(process.stdout, "write").mockReturnValue(true);
		await pushOrAbort(work);

		expect(await runGit(bare, "rev-parse", "main")).toBe(localHead);
	});

	it("aborts with a sentinel when the branch has no upstream", async () => {
		await using temp = await TempDir.create("@omp-push-noupstream-");
		const dir = temp.path();
		await initGitWithCommit(dir);

		vi.spyOn(process.stderr, "write").mockReturnValue(true);
		await expect(pushOrAbort(dir)).rejects.toBeInstanceOf(CommitAbortedError);
	});
});
