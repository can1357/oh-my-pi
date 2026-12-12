import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { vcsDiscover, vcsGitClone, vcsGitDiscover, vcsGitRepoInfo } from "../native/index.js";
import * as vcs from "../native/vcs.js";
import { failureOf, spawnText, thrown, useTempDirs } from "./helpers/tnatives1";

const tempDir = useTempDirs();

async function git(cwd: string, ...args: string[]): Promise<string> {
	// `--no-ext-diff` keeps raw diffs stable under a host `diff.external` (e.g. difftastic).
	if (args[0] === "diff") args = ["diff", "--no-ext-diff", "--no-textconv", ...args.slice(1)];
	const { stdout, stderr, exitCode } = await spawnText(["git", ...args], { cwd });
	if (exitCode !== 0) throw new Error(stderr || stdout);
	return stdout.trimEnd();
}

/**
 * A repository with `files` committed on `main`. The config pins LF checkout (Git for Windows defaults to
 * CRLF), hooks under `.git/hooks` (a global `core.hooksPath` would hide fixture hooks) and no signing.
 */
async function repository(files: Record<string, string> = { "tracked.txt": "one\ntwo\n" }): Promise<string> {
	const root = tempDir("pi-natives-vcs-");
	await git(root, "init", "-q", "-b", "main");
	for (const [key, value] of [
		["user.name", "Native Test"],
		["user.email", "native@example.test"],
		["core.autocrlf", "false"],
		["core.hooksPath", ".git/hooks"],
		["commit.gpgsign", "false"],
	]) {
		await git(root, "config", key, value);
	}
	for (const name in files) await Bun.write(path.join(root, name), files[name]);
	await git(root, "add", ".");
	await git(root, "commit", "-q", "-m", "initial");
	return root;
}

async function hook(root: string, name: string, body: string): Promise<void> {
	const file = path.join(root, ".git", "hooks", name);
	await Bun.write(file, `#!/bin/sh\n${body}\n`);
	await fs.chmod(file, 0o755);
}

describe("in-process VCS bindings", () => {
	test("detects staged, unstaged, and untracked working-tree changes", async () => {
		const root = await repository();
		const repo = vcsGitDiscover(root)!;
		expect(await repo.isDirty()).toBe(false);
		await Bun.write(path.join(root, "tracked.txt"), "one\nchanged\n");
		expect(await repo.isDirty()).toBe(true);
		await git(root, "restore", "tracked.txt");
		expect(await repo.isDirty()).toBe(false);
		await Bun.write(path.join(root, "untracked.txt"), "new\n");
		expect(await repo.isDirty()).toBe(true);
		await git(root, "add", "untracked.txt");
		expect(await repo.isDirty()).toBe(true);
	});

	test("discovers, diffs, applies, stages, and commits", async () => {
		const root = await repository();
		const nested = path.join(root, "nested");
		await Bun.write(path.join(nested, "untracked.txt"), "new\n");
		await Bun.write(path.join(root, "tracked.txt"), "one\nchanged\n");

		const repo = vcsGitDiscover(nested)!;
		expect(vcsGitRepoInfo(nested)?.repoRoot).toBe(root);
		expect(repo.info().repoRoot).toBe(root);
		expect(repo.headSync()).toMatchObject({ kind: "ref", branch: "main" });
		expect(await repo.statusSummary()).toEqual({ staged: 0, unstaged: 1, untracked: 1 });

		const nativePatch = await repo.diffText({});
		expect(nativePatch.trimEnd()).toBe(await git(root, "diff"));
		expect(nativePatch).toContain("diff --git a/tracked.txt b/tracked.txt");

		await git(root, "restore", "tracked.txt");
		expect(await repo.canApplyPatch(nativePatch, {})).toBe(true);
		await repo.applyPatch(nativePatch, {});
		expect(await Bun.file(path.join(root, "tracked.txt")).text()).toBe("one\nchanged\n");

		await repo.stageFiles(["tracked.txt"]);
		expect(await repo.commitCreate("native commit", {})).toBe(await git(root, "rev-parse", "HEAD"));
	});

	test("throws rich VcsError objects", async () => {
		const root = await repository();
		const sha = await git(root, "rev-parse", "HEAD");
		const error = await failureOf(vcsGitDiscover(root)!.cherryPick(sha));
		expect(error).toBeInstanceOf(Error);
		expect(error).toMatchObject({ name: "VcsError", code: "EmptyCherryPick", message: expect.stringContaining(sha) });
	});

	test("applies cached patches to an alternate index", async () => {
		const root = await repository();
		const repo = vcsGitDiscover(root)!;
		await Bun.write(path.join(root, "tracked.txt"), "one\nsynthetic\n");
		const patch = await repo.diffText({});
		const indexPath = path.join(root, "synthetic.index");
		await repo.readTree("HEAD", indexPath);
		await repo.applyPatch(patch, { cached: true, indexPath });

		const headTree = await git(root, "rev-parse", "HEAD^{tree}");
		expect(await git(root, "write-tree")).toBe(headTree);
		expect(await repo.writeTree(indexPath)).not.toBe(headTree);
		expect(await git(root, "diff", "--cached")).toBe("");
	});

	test("aborts clone promptly", async () => {
		const controller = new AbortController();
		controller.abort();
		const started = performance.now();
		const target = path.join(tempDir("pi-natives-vcs-clone-"), "clone");
		const error = await failureOf(
			vcsGitClone("https://10.255.255.1/never.git", target, { timeoutMs: 60_000 }, controller.signal),
		);
		expect(error).toMatchObject({ name: "VcsError", code: expect.stringMatching(/^(Canceled|Cli|CliTimeout)$/) });
		expect(performance.now() - started).toBeLessThan(2_000);
	});

	test("cancels a task-backed repository operation without replacing an aborted signal handler", async () => {
		const repo = vcsGitDiscover(await repository())!;
		const controller = new AbortController();
		const onAbort = () => {};
		controller.signal.onabort = onAbort;
		controller.abort();
		await expect(repo.head(controller.signal)).rejects.toMatchObject({ name: "VcsError", code: "Canceled" });
		expect(controller.signal.onabort).toBe(onAbort);
	});

	test("keeps the VcsError shape when an AbortSignal fires before task settlement", async () => {
		const repo = vcsGitDiscover(await repository())!;
		const controller = new AbortController();
		const pending = repo.head(controller.signal);
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
		controller.abort();
		await expect(pending).rejects.toMatchObject({ name: "VcsError", code: "Canceled" });
	});

	test("rejects quoted path escapes git would not apply", async () => {
		const repo = vcsGitDiscover(await repository())!;
		const patch = ['diff --git "a/\\777.txt" "b/\\777.txt"', "old mode 100644", "new mode 100755", ""].join("\n");
		await expect(repo.applyPatch(patch, {})).rejects.toThrow(/invalid octal escape/);
	});
});

describe("VcsRepo", () => {
	test("dispatches portable Git operations", async () => {
		const root = await repository();
		await Bun.write(path.join(root, "tracked.txt"), "one\nunstaged\n");
		await Bun.write(path.join(root, "staged.txt"), "staged\n");
		await git(root, "add", "staged.txt");

		const repo = vcsDiscover(root)!;
		expect(repo.kind()).toBe("git");
		expect(repo.root()).toBe(root);
		expect(repo.supports("stagedDiff")).toBe(true);
		expect(repo.asGit()).not.toBeNull();
		expect(repo.asJj()).toBeNull();
		expect((await repo.uncommittedDiff([])).trimEnd()).toBe(await git(root, "diff", "HEAD"));
		const required = vcs.require(root, "stagedDiff");
		expect(required.kind()).toBe("git");
		expect(required.supports("revDiff")).toBe(true);
	});

	test("discovers Jujutsu and rejects unsupported features", async () => {
		const root = tempDir("pi-natives-vcs-jj-");
		await fs.mkdir(path.join(root, ".jj", "repo"), { recursive: true });

		const repo = vcsDiscover(root)!;
		expect(repo.kind()).toBe("jj");
		expect(repo.supports("stagedDiff")).toBe(false);
		expect(repo.asGit()).toBeNull();
		expect(repo.asJj()).not.toBeNull();
		expect(thrown(() => vcs.require(root, "stagedDiff"))).toMatchObject({ name: "VcsError", code: "Unsupported" });
		const unknown = thrown(() => repo.supports("unknown"));
		expect(unknown).toBeInstanceOf(Error);
		expect(unknown).toMatchObject({
			name: "VcsError",
			code: "Backend",
			message: expect.stringContaining("valid: stagedDiff, revDiff"),
		});
	});
});

describe("commitCreate message isolation", () => {
	// commit-msg runs between writing the message and reading it back; each call needs its own message file.
	const recordMessagePath = 'printf \'%s\' "$1" > "$GIT_DIR/seen-msg-path"';

	async function expectPrivateMessageFileRemoved(root: string): Promise<void> {
		const seen = (await Bun.file(path.join(root, ".git", "seen-msg-path")).text()).trim();
		expect(path.basename(seen)).not.toBe("COMMIT_EDITMSG");
		expect(await Bun.file(seen).exists()).toBe(false);
	}

	// A bash hook: `SECONDS` keeps a parked hook from spinning while the test waits.
	async function bashHook(root: string, name: string, body: string): Promise<void> {
		const file = path.join(root, ".git", "hooks", name);
		await Bun.write(file, `#!/bin/bash\n${body}\n`);
		await fs.chmod(file, 0o755);
	}

	async function readLines(filePath: string): Promise<string[]> {
		try {
			return (await Bun.file(filePath).text()).split("\n").filter(line => line.length > 0);
		} catch {
			return [];
		}
	}

	// Bounded by a clock deadline, not a loop count, so a slow runner has the full budget to reach the expected count.
	// The polled state comes from a hook child process, which exposes no event to await.
	async function waitForLineCount(filePath: string, count: number, budgetMs: number): Promise<string[]> {
		const deadline = Date.now() + budgetMs;
		let lines = await readLines(filePath);
		while (lines.length < count && Date.now() < deadline) {
			await Bun.sleep(25);
			lines = await readLines(filePath);
		}
		return lines;
	}

	// A native call that never settles exposes no signal; a clock guard turns a hang into a test failure.
	function within<T>(promise: Promise<T>, budgetMs: number, label: string): Promise<T> {
		const { promise: timedOut, reject } = Promise.withResolvers<never>();
		const timer = setTimeout(() => reject(new Error(`${label} did not finish within ${budgetMs} ms`)), budgetMs);
		return Promise.race([promise, timedOut]).finally(() => clearTimeout(timer));
	}

	test("keeps its subject and body when another call replaces COMMIT_EDITMSG", async () => {
		const root = await repository();
		await hook(
			root,
			"commit-msg",
			[
				recordMessagePath,
				"printf '\\nHook-Trailer: kept\\n' >> \"$1\"",
				"printf '%s\\n\\n%s\\n' 'stolen subject' 'stolen body' > \"$GIT_DIR/COMMIT_EDITMSG\"",
			].join("\n"),
		);
		const shared = path.join(root, ".git", "COMMIT_EDITMSG");
		await Bun.write(shared, "preexisting\n");

		const sha = await vcsGitDiscover(root)!.commitCreate("mine subject\n\nmine body\n", { allowEmpty: true });

		expect(sha).toBe(await git(root, "rev-parse", "HEAD"));
		const committed = await git(root, "log", "-1", "--format=%B");
		for (const part of ["mine subject", "mine body", "Hook-Trailer: kept"]) expect(committed).toContain(part);
		expect(committed).not.toContain("stolen subject");
		await expectPrivateMessageFileRemoved(root);
		expect(await Bun.file(shared).text()).toBe("stolen subject\n\nstolen body\n");
	});

	test("leaves no message file behind when noVerify skips the hook", async () => {
		const root = await repository();
		const gitDir = path.join(root, ".git");
		const before = new Set(await fs.readdir(gitDir));

		const sha = await vcsGitDiscover(root)!.commitCreate("private message\n", { allowEmpty: true, noVerify: true });

		expect(sha).toBe(await git(root, "rev-parse", "HEAD"));
		expect(await git(root, "log", "-1", "--format=%B")).toBe("private message");
		expect((await fs.readdir(gitDir)).filter(name => !before.has(name))).toEqual([]);
	});

	test("removes the message file when commit-msg rejects the commit", async () => {
		const root = await repository();
		await hook(root, "commit-msg", `${recordMessagePath}\nexit 1`);
		const shared = path.join(root, ".git", "COMMIT_EDITMSG");
		await Bun.write(shared, "preexisting\n");
		const head = await git(root, "rev-parse", "HEAD");

		await expect(vcsGitDiscover(root)!.commitCreate("will not land\n", { allowEmpty: true })).rejects.toThrow();

		expect(await git(root, "rev-parse", "HEAD")).toBe(head);
		await expectPrivateMessageFileRemoved(root);
		// Hooks that ignore `$1` and read COMMIT_EDITMSG see this call's message.
		expect(await Bun.file(shared).text()).toBe("will not land\n");
	});

	test("serializes the shared COMMIT_EDITMSG through the commit-msg hook", async () => {
		const root = await repository();
		const gitDir = path.join(root, ".git");
		// Mark pre-commit entry so the test proves the second call has entered
		// commit_with_index before checking that it stays blocked before commit-msg.
		await bashHook(root, "pre-commit", 'echo pre >> "$GIT_DIR/pre-commit-ran"');
		// Legacy hooks ignore $1 and read the documented COMMIT_EDITMSG path. The
		// hook parks after recording which call it is (its private file's name);
		// only once released does it record the shared file it actually saw.
		await bashHook(
			root,
			"commit-msg",
			[
				'name=$(basename "$1")',
				'echo "$name" >> "$GIT_DIR/hook-ran"',
				"end=$((SECONDS + 60))",
				'while [ ! -f "$GIT_DIR/release-all" ] && [ $SECONDS -lt $end ]; do sleep 0.1; done',
				'cat "$GIT_DIR/COMMIT_EDITMSG" > "$GIT_DIR/seen-$name"',
			].join("\n"),
		);
		const repo = vcsGitDiscover(root)!;
		const preRan = path.join(gitDir, "pre-commit-ran");
		const ran = path.join(gitDir, "hook-ran");

		const first = repo.commitCreate("first subject\n\nfirst body\n", { allowEmpty: true });
		// Keep unhandled rejections from leaking if an assertion fails early.
		first.catch(() => {});
		let second: Promise<string> | undefined;
		let results: PromiseSettledResult<string>[] | undefined;
		let runs1: string[];
		try {
			runs1 = await waitForLineCount(ran, 1, 10_000);
			expect(runs1).toHaveLength(1);
			// While the first hook is parked, a second call must not reach its own
			// hook. Without serialization it does, and the first hook then reads the
			// second call's message.
			second = repo.commitCreate("second subject\n\nsecond body\n", { allowEmpty: true });
			second.catch(() => {});
			expect(await waitForLineCount(preRan, 2, 10_000)).toHaveLength(2);
			const runsWhileParked = await waitForLineCount(ran, 2, 2_000);
			expect(runsWhileParked).toHaveLength(1);
		} finally {
			await Bun.write(path.join(gitDir, "release-all"), "");
			results = await Promise.allSettled([first, ...(second ? [second] : [])]);
		}
		// A CAS loser never lands, so both hook views are read from the hook log
		// after both calls settle, not from a success branch.
		const runs = await waitForLineCount(ran, 2, 10_000);
		expect(runs).toHaveLength(2);
		expect(runs[0]).toBe(runs1[0]);
		const seen = async (name: string): Promise<string> =>
			(await Bun.file(path.join(gitDir, `seen-${name}`)).text()).trim();
		expect(await seen(runs[0])).toBe("first subject\n\nfirst body");
		expect(await seen(runs[1])).toBe("second subject\n\nsecond body");
		const fulfilled = results.filter(result => result.status === "fulfilled");
		const rejected = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
		expect(fulfilled.length).toBeGreaterThanOrEqual(1);
		for (const failure of rejected) {
			expect(failure.reason).toMatchObject({ name: "VcsError", code: "HeadMoved" });
		}
	}, 30_000);

	test("does not let a concurrent noVerify commit overwrite COMMIT_EDITMSG during a verified hook", async () => {
		const root = await repository();
		const gitDir = path.join(root, ".git");
		await bashHook(
			root,
			"commit-msg",
			[
				'echo entered >> "$GIT_DIR/hook-ran"',
				"end=$((SECONDS + 60))",
				'while [ ! -f "$GIT_DIR/release-all" ] && [ $SECONDS -lt $end ]; do sleep 0.1; done',
				'cat "$GIT_DIR/COMMIT_EDITMSG" > "$GIT_DIR/seen-verified"',
			].join("\n"),
		);
		const repo = vcsGitDiscover(root)!;
		const ran = path.join(gitDir, "hook-ran");

		const verified = repo.commitCreate("verified subject\n\nverified body\n", { allowEmpty: true });
		verified.catch(() => {});
		try {
			expect(await waitForLineCount(ran, 1, 10_000)).toHaveLength(1);
			const unverifiedSha = await within(
				repo.commitCreate("unverified subject\n\nunverified body\n", { allowEmpty: true, noVerify: true }),
				10_000,
				"noVerify commit",
			);
			expect(unverifiedSha).toBe(await git(root, "rev-parse", "HEAD"));
		} finally {
			await Bun.write(path.join(gitDir, "release-all"), "");
			await Promise.allSettled([verified]);
		}
		const seen = (await Bun.file(path.join(gitDir, "seen-verified")).text()).trim();
		expect(seen).toBe("verified subject\n\nverified body");
	}, 30_000);

	test("keeps unrelated native calls responsive and cancels aborted waiters under lock contention", async () => {
		const root = await repository();
		const gitDir = path.join(root, ".git");
		await bashHook(
			root,
			"commit-msg",
			[
				'cat "$GIT_DIR/COMMIT_EDITMSG" >> "$GIT_DIR/all-seen"',
				'echo entered >> "$GIT_DIR/hook-ran"',
				"end=$((SECONDS + 60))",
				'while [ ! -f "$GIT_DIR/release-all" ] && [ $SECONDS -lt $end ]; do sleep 0.1; done',
			].join("\n"),
		);
		const head = await git(root, "rev-parse", "HEAD");
		const repo = vcsGitDiscover(root)!;
		const ran = path.join(gitDir, "hook-ran");

		const first = repo.commitCreate("holder subject\n", { allowEmpty: true });
		first.catch(() => {});
		const waiters: Promise<string>[] = [];
		try {
			expect(await waitForLineCount(ran, 1, 10_000)).toHaveLength(1);
			// Queue more waiters than libuv's default 4-thread pool so a pool-bound
			// lock wait would stall unrelated native calls.
			const controller = new AbortController();
			const canceled = repo.commitCreate("aborted waiter\n", { allowEmpty: true }, controller.signal);
			canceled.catch(() => {});
			waiters.push(canceled);
			for (let i = 0; i < 5; i++) {
				const pending = repo.commitCreate(`waiter ${i}\n`, { allowEmpty: true });
				pending.catch(() => {});
				waiters.push(pending);
			}
			// Let waiters reach the lock before probing responsiveness and abort.
			await Bun.sleep(100);
			expect(await within(repo.headSha(), 5_000, "unrelated libuv call")).toBe(head);
			controller.abort();
			await expect(within(canceled, 5_000, "aborted waiter")).rejects.toMatchObject({
				name: "VcsError",
				code: "Canceled",
			});
		} finally {
			await Bun.write(path.join(gitDir, "release-all"), "");
			await Promise.allSettled([first, ...waiters]);
		}
		const seen = await Bun.file(path.join(gitDir, "all-seen")).text();
		expect(seen).not.toContain("aborted waiter");
	}, 30_000);

	test("releases the shared-message lock before the post-commit hook", async () => {
		const root = await repository();
		const gitDir = path.join(root, ".git");
		await bashHook(root, "commit-msg", 'echo commit-msg >> "$GIT_DIR/hook-ran"\nexit 0');
		await bashHook(
			root,
			"post-commit",
			[
				'echo post-commit >> "$GIT_DIR/hook-ran"',
				"end=$((SECONDS + 60))",
				'while [ ! -f "$GIT_DIR/release-all" ] && [ $SECONDS -lt $end ]; do sleep 0.1; done',
			].join("\n"),
		);
		const repo = vcsGitDiscover(root)!;
		const ran = path.join(gitDir, "hook-ran");
		const hookRuns = async (): Promise<string[]> => {
			try {
				return (await Bun.file(ran).text()).split("\n").filter(line => line.length > 0);
			} catch {
				return [];
			}
		};

		const first = repo.commitCreate("first subject\n", { allowEmpty: true });
		first.catch(() => {});
		let second: Promise<string> | undefined;
		try {
			const deadline = Date.now() + 10_000;
			let runs = await hookRuns();
			while (!runs.includes("post-commit") && Date.now() < deadline) {
				await Bun.sleep(25);
				runs = await hookRuns();
			}
			expect(runs).toContain("post-commit");
			// commit-msg has returned, so the next commit must be able to run its
			// own commit-msg hook while this post-commit hook is still parked.
			second = repo.commitCreate("second subject\n", { allowEmpty: true });
			second.catch(() => {});
			const secondDeadline = Date.now() + 10_000;
			while (runs.filter(line => line === "commit-msg").length < 2 && Date.now() < secondDeadline) {
				await Bun.sleep(25);
				runs = await hookRuns();
			}
			expect(runs.filter(line => line === "commit-msg")).toHaveLength(2);
		} finally {
			await Bun.write(path.join(gitDir, "release-all"), "");
			await Promise.allSettled([first, ...(second ? [second] : [])]);
		}
	}, 30_000);

	test("rejects a hooked commit when COMMIT_EDITMSG cannot be written", async () => {
		const root = await repository();
		const shared = path.join(root, ".git", "COMMIT_EDITMSG");
		await fs.rm(shared, { force: true });
		await fs.mkdir(shared);
		await hook(root, "commit-msg", "exit 0");
		const head = await git(root, "rev-parse", "HEAD");
		const repo = vcsGitDiscover(root)!;

		await expect(repo.commitCreate("must not land\n", { allowEmpty: true })).rejects.toThrow(/COMMIT_EDITMSG/);
		expect(await git(root, "rev-parse", "HEAD")).toBe(head);

		const skipped = await repo.commitCreate("skipped the hook\n", { allowEmpty: true, noVerify: true });
		expect(skipped).toBe(await git(root, "rev-parse", "HEAD"));
		expect(await git(root, "log", "-1", "--format=%B")).toBe("skipped the hook");

		await fs.rm(path.join(root, ".git", "hooks", "commit-msg"));
		const unhooked = await repo.commitCreate("no hook reads it\n", { allowEmpty: true });
		expect(unhooked).toBe(await git(root, "rev-parse", "HEAD"));
		expect(await git(root, "log", "-1", "--format=%B")).toBe("no hook reads it");

		// A disabled config hook (`hook.<id>.enabled=false`) does not run and
		// must not fail when COMMIT_EDITMSG cannot be written.
		await git(root, "config", "hook.disabled.event", "commit-msg");
		await git(root, "config", "hook.disabled.enabled", "false");
		const repoWithDisabled = vcsGitDiscover(root)!;
		const disabled = await repoWithDisabled.commitCreate("disabled hook does not read it\n", { allowEmpty: true });
		expect(disabled).toBe(await git(root, "rev-parse", "HEAD"));
		expect(await git(root, "log", "-1", "--format=%B")).toBe("disabled hook does not read it");

		await git(root, "config", "hook.active.event", "commit-msg");
		await git(root, "config", "hook.active.command", "true");
		const repoWithActive = vcsGitDiscover(root)!;
		await expect(repoWithActive.commitCreate("enabled hook reads it\n", { allowEmpty: true })).rejects.toThrow(
			/COMMIT_EDITMSG/,
		);
		expect(await git(root, "rev-parse", "HEAD")).toBe(disabled);
	});

	test("rejects a hooked commit when the lock file cannot be locked instead of writing unlocked", async () => {
		const root = await repository();
		const gitDir = path.join(root, ".git");
		const shared = path.join(gitDir, "COMMIT_EDITMSG");
		const lockPath = path.join(gitDir, ".omp-commit-editmsg.lock");
		await Bun.write(shared, "untouched\n");
		await fs.mkdir(lockPath);
		await hook(root, "commit-msg", "exit 0");
		const head = await git(root, "rev-parse", "HEAD");
		const repo = vcsGitDiscover(root)!;

		await expect(repo.commitCreate("must not bypass lock\n", { allowEmpty: true })).rejects.toThrow(
			/lock COMMIT_EDITMSG/,
		);
		expect(await git(root, "rev-parse", "HEAD")).toBe(head);
		expect(await Bun.file(shared).text()).toBe("untouched\n");

		// A pre-existing read-only lock file (e.g. owned by another user on a
		// local filesystem) still serializes via read-only fallback.
		await fs.rmdir(lockPath);
		await Bun.write(lockPath, "");
		await fs.chmod(lockPath, 0o444);
		try {
			const sha = await repo.commitCreate("readonly lock still works\n", { allowEmpty: true });
			expect(sha).toBe(await git(root, "rev-parse", "HEAD"));
			expect(await git(root, "log", "-1", "--format=%B")).toBe("readonly lock still works");
		} finally {
			await fs.chmod(lockPath, 0o644);
		}
	});

	test.skipIf(process.platform === "win32")(
		"applies core.sharedRepository permissions to the commit lock and COMMIT_EDITMSG",
		async () => {
			const root = await repository();
			const gitDir = path.join(root, ".git");
			const lockPath = path.join(gitDir, ".omp-commit-editmsg.lock");
			const shared = path.join(gitDir, "COMMIT_EDITMSG");
			await fs.rm(shared, { force: true });
			await hook(root, "commit-msg", "exit 0");

			// Explicit octal mode must override the process umask on both files so
			// group members can reopen the lock read-write (required for NFS flock).
			await git(root, "config", "core.sharedRepository", "0660");
			const repoOctal = vcsGitDiscover(root)!;
			const sha1 = await repoOctal.commitCreate("shared octal\n", { allowEmpty: true });
			expect(sha1).toBe(await git(root, "rev-parse", "HEAD"));
			expect((await fs.stat(lockPath)).mode & 0o777).toBe(0o660);
			expect((await fs.stat(shared)).mode & 0o777).toBe(0o660);

			// `group` policy makes an existing 0644 lock file and COMMIT_EDITMSG
			// group-writable while preserving existing world-read bits.
			await fs.chmod(lockPath, 0o644);
			await fs.chmod(shared, 0o644);
			await git(root, "config", "core.sharedRepository", "group");
			const repoGroup = vcsGitDiscover(root)!;
			const sha2 = await repoGroup.commitCreate("shared group\n", { allowEmpty: true });
			expect(sha2).toBe(await git(root, "rev-parse", "HEAD"));
			expect((await fs.stat(lockPath)).mode & 0o777).toBe(0o664);
			expect((await fs.stat(shared)).mode & 0o777).toBe(0o664);
		},
	);

	test("rejects immediately when commitCreate receives an already-aborted signal", async () => {
		const root = await repository();
		const gitDir = path.join(root, ".git");
		const hookMarker = path.join(gitDir, "aborted-hook-ran");
		await hook(root, "commit-msg", 'echo ran > "$GIT_DIR/aborted-hook-ran"\nexit 0');
		const head = await git(root, "rev-parse", "HEAD");
		const repo = vcsGitDiscover(root)!;

		await expect(
			within(repo.commitCreate("should not run\n", { allowEmpty: true }, AbortSignal.abort()), 5_000, "pre-aborted"),
		).rejects.toMatchObject({ name: "VcsError", code: "Canceled" });
		expect(await git(root, "rev-parse", "HEAD")).toBe(head);
		expect(await Bun.file(hookMarker).exists()).toBe(false);
	});
});

describe.skipIf(process.platform === "win32")("commit compare-and-swap", () => {
	// `commit-msg` runs after the expected-HEAD check and before the swap that updates HEAD.
	test.each([
		["a HEAD move", true],
		["a branch deletion", false],
	])("reports %s inside the hook window as HeadMoved", async (_label, move) => {
		const root = await repository();
		const repo = vcs.git(root)!;
		const base = (await repo.headSha())!;
		// A concurrent commit with the same tree, moved in by Git while this commit is in flight.
		const moved = move ? await repo.commitTree(base, [base], "concurrent") : undefined;
		await hook(
			root,
			"commit-msg",
			moved ? `git update-ref refs/heads/main ${moved}` : "git update-ref -d refs/heads/main",
		);
		await Bun.write(path.join(root, "tracked.txt"), "changed\n");
		await repo.stageFiles(["tracked.txt"]);

		const error = await failureOf(repo.commitCreate("raced", { expectedHead: base }));

		if (!vcs.isVcsError(error)) throw error;
		expect(error.code).toBe("HeadMoved");
		expect(error.message).toContain(base);
		expect(error.message).toContain(moved ?? "found unborn HEAD");
		expect((await repo.headSha()) ?? null).toBe(moved ?? null);
	});
});

describe("unresolved index commits", () => {
	/** Content conflict on `conflicted.txt` (stages 1-3, no stage 0) plus a staged `extra.txt`. */
	async function conflictedCheckout() {
		const root = await repository({ "conflicted.txt": "base\n", "kept.txt": "kept\n" });
		for (const [branch, create] of [
			["side", true],
			["main", false],
		] as const) {
			await git(root, "checkout", "-q", ...(create ? ["-b"] : []), branch);
			await Bun.write(path.join(root, "conflicted.txt"), `${branch}\n`);
			await git(root, "commit", "-q", "-am", branch);
		}
		const head = await git(root, "rev-parse", "HEAD");
		expect((await spawnText(["git", "merge", "side"], { cwd: root })).exitCode).not.toBe(0);
		const stages = (await git(root, "ls-files", "-s", "--", "conflicted.txt")).split("\n");
		expect(stages.map(line => line.split(/\s+/)[2]).sort()).toEqual(["1", "2", "3"]);
		await Bun.write(path.join(root, "extra.txt"), "extra\n");
		await git(root, "add", "extra.txt");
		return { root, head, repo: vcsGitDiscover(root)! };
	}

	async function expectUnmerged(operation: Promise<unknown>, file: string, context: string): Promise<void> {
		const error = await failureOf(operation);
		expect(error).toMatchObject({ name: "VcsError", code: "Backend" });
		if (!(error instanceof Error)) throw error;
		expect(error.message).toStartWith(context);
		expect(error.message).toContain("unmerged entries");
		expect(error.message).toContain(file);
	}

	async function expectNothingCommitted(root: string, head: string, unmerged?: string): Promise<void> {
		expect(await git(root, "rev-parse", "HEAD")).toBe(head);
		expect(await git(root, "ls-tree", "-r", "--name-only", "HEAD")).not.toContain("extra.txt");
		if (unmerged) expect(await git(root, "ls-files", "-u", "--", unmerged)).toContain(unmerged);
	}

	test("refuses to commit an unresolved index and commits once resolved", async () => {
		const { root, head, repo } = await conflictedCheckout();
		await hook(root, "pre-commit", "echo ran > hook-ran");
		const hookMarker = Bun.file(path.join(root, "hook-ran"));

		for (const options of [{}, { allowEmpty: true }, { amend: true }, { noVerify: true }]) {
			await expectUnmerged(repo.commitCreate("should refuse", options), "conflicted.txt", "git commit:");
		}
		expect(await hookMarker.exists()).toBe(false);
		await expectNothingCommitted(root, head, "conflicted.txt");

		await git(root, "add", "conflicted.txt");
		const sha = await repo.commitCreate("resolved", {});
		expect(sha).toBe(await git(root, "rev-parse", "HEAD"));
		expect(sha).not.toBe(head);
		expect(await hookMarker.exists()).toBe(true);
		const names = (await git(root, "ls-tree", "-r", "--name-only", "HEAD")).split("\n");
		expect(names).toContain("conflicted.txt");
		expect(names).toContain("extra.txt");
		expect(await git(root, "ls-files", "-u")).toBe("");
	});

	test("refuses write-tree and pathspec commits from an unresolved default or alternate index", async () => {
		const { root, head, repo } = await conflictedCheckout();
		const alternate = path.join(root, "conflicted.index");
		await fs.copyFile(path.join(root, ".git/index"), alternate);

		await expectUnmerged(repo.writeTree(), "conflicted.txt", "git write-tree:");
		await expectUnmerged(repo.writeTree(alternate), "conflicted.txt", "git write-tree:");
		await expectUnmerged(repo.commitCreate("partial", { files: ["extra.txt"] }), "conflicted.txt", "git commit:");
		await expectNothingCommitted(root, head, "conflicted.txt");

		await git(root, "add", "conflicted.txt");
		await expectUnmerged(
			repo.commitCreate("partial", { files: ["extra.txt"], indexPath: alternate }),
			"conflicted.txt",
			"git commit:",
		);
		await expectNothingCommitted(root, head);
	});

	test("refuses a pathspec commit when a pre-commit hook leaves unresolved stages", async () => {
		const root = await repository({ "tracked.txt": "base\n" });
		await Bun.write(path.join(root, "extra.txt"), "extra\n");
		await git(root, "add", "extra.txt");
		const head = await git(root, "rev-parse", "HEAD");
		await hook(
			root,
			"pre-commit",
			[
				"set -e",
				"base=$(git rev-parse HEAD:tracked.txt)",
				"ours=$(printf 'ours\\n' | git hash-object -w --stdin)",
				"git update-index --force-remove tracked.txt",
				'printf \'100644 %s 1\\ttracked.txt\\n100644 %s 2\\ttracked.txt\\n\' "$base" "$ours" | git update-index --index-info',
				"echo ran > hook-ran",
			].join("\n"),
		);

		await expectUnmerged(
			vcsGitDiscover(root)!.commitCreate("partial", { files: ["extra.txt"] }),
			"tracked.txt",
			"git commit:",
		);
		expect(await Bun.file(path.join(root, "hook-ran")).exists()).toBe(true);
		await expectNothingCommitted(root, head, "tracked.txt");
	});
});
