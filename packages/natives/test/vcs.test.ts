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

test("stripGitRepoLocationEnv matches case-insensitively on win32 and exactly on POSIX", () => {
	const win32Env: Record<string, string> = { GIT_DIR: "a", git_dir: "b", GIT_WORK_TREE: "c", KEEP: "d" };
	vcs.stripGitRepoLocationEnv(win32Env, "win32");
	expect(win32Env).toEqual({ KEEP: "d" });
	const posixEnv: Record<string, string> = { GIT_DIR: "a", git_dir: "b", KEEP: "d" };
	vcs.stripGitRepoLocationEnv(posixEnv, "linux");
	expect(posixEnv).toEqual({ git_dir: "b", KEEP: "d" });
});

describe.skipIf(process.platform === "win32")("post-checkout hook directory", () => {
	async function worktree(root: string, name: string): Promise<{ path: string; head: string }> {
		const wt = `${root}-${name}`;
		await git(root, "worktree", "add", "-q", "-b", name, wt);
		return { path: await fs.realpath(wt), head: await git(wt, "rev-parse", "HEAD") };
	}

	test("resolveHooksDir answers as git does, a relative core.hooksPath against the worktree, spaces around it kept, null for a missing or non-UTF-8 path", async () => {
		const root = await repository();
		const wt = await worktree(root, "relative");
		const absolute = path.join(await fs.realpath(root), "elsewhere");
		await git(root, "config", "core.hooksPath", absolute);
		expect(await vcs.resolveHooksDir(wt.path)).toBe(absolute);
		await git(root, "config", "core.hooksPath", ".husky/_");
		expect(await vcs.resolveHooksDir(wt.path)).toBe(path.join(wt.path, ".husky", "_"));
		await git(root, "config", "core.hooksPath", " spaced ");
		expect(await vcs.resolveHooksDir(wt.path)).toBe(path.join(wt.path, " spaced "));
		// The last value wins; a byte that is not UTF-8 cannot be named exactly through decoded text.
		await fs.appendFile(
			path.join(root, ".git", "config"),
			Buffer.from("[core]\n\thooksPath = /tmp/\xffhooks\n", "latin1"),
		);
		expect(await vcs.resolveHooksDir(wt.path)).toBeNull();
		expect(await vcs.resolveHooksDir(path.join(root, "removed"))).toBeNull();
	});

	async function hooksDirWith(text: string): Promise<string> {
		const dir = tempDir("pi-natives-hooks-");
		await Bun.write(path.join(dir, "post-checkout"), text);
		await fs.chmod(path.join(dir, "post-checkout"), 0o755);
		return dir;
	}

	test("runPostCheckoutHook runs the given directory instead of the configured one", async () => {
		const root = await repository();
		const wt = await worktree(root, "given");
		await hook(root, "post-checkout", 'echo configured > "$PWD/ran"');
		const given = await hooksDirWith('#!/bin/sh\necho given > "$PWD/ran"\n');

		const result = await vcs.runPostCheckoutHook(wt.path, wt.head, { hooksDir: given });

		expect(result.exitCode).toBe(0);
		expect((await Bun.file(path.join(wt.path, "ran")).text()).trim()).toBe("given");
	});

	test("a hook run with hooksDir inherits neither a pinned core.hooksPath nor GIT_DIR", async () => {
		const root = await repository();
		const wt = await worktree(root, "env");
		const given = await hooksDirWith(
			// oxlint-disable-next-line no-template-curly-in-string -- shell parameter expansion, not a JS template
			'#!/bin/sh\nprintf "%s|%s" "${GIT_CONFIG_PARAMETERS-unset}" "${GIT_DIR-unset}" > "$PWD/env"\n',
		);
		const previous = process.env.GIT_DIR;
		process.env.GIT_DIR = path.join(root, ".git");
		try {
			await vcs.runPostCheckoutHook(wt.path, wt.head, { hooksDir: given });
		} finally {
			if (previous === undefined) delete process.env.GIT_DIR;
			else process.env.GIT_DIR = previous;
		}

		expect(await Bun.file(path.join(wt.path, "env")).text()).toBe("unset|unset");
	});

	test("a relative GIT_EXEC_PATH is exported as given and anchored on PATH, as git does", async () => {
		const root = await repository();
		const wt = await worktree(root, "exec-path");
		const given = await hooksDirWith(
			// oxlint-disable-next-line no-template-curly-in-string -- shell parameter expansion, not a JS template
			'#!/bin/sh\nprintf "%s|%s" "$GIT_EXEC_PATH" "${PATH%%:*}" > "$PWD/exec"\n',
		);
		const previous = process.env.GIT_EXEC_PATH;
		process.env.GIT_EXEC_PATH = "relative-git-exec";
		try {
			await vcs.runPostCheckoutHook(wt.path, wt.head, { hooksDir: given });
		} finally {
			if (previous === undefined) delete process.env.GIT_EXEC_PATH;
			else process.env.GIT_EXEC_PATH = previous;
		}

		expect(await Bun.file(path.join(wt.path, "exec")).text()).toBe(
			`relative-git-exec|${path.join(wt.path, "relative-git-exec")}`,
		);
	});

	test("findPostCheckoutHook ignores a hook file that is not executable", async () => {
		const dir = tempDir("pi-natives-hooks-");
		await Bun.write(path.join(dir, "post-checkout"), "#!/bin/sh\n");
		await fs.chmod(path.join(dir, "post-checkout"), 0o644);
		expect(await vcs.findPostCheckoutHook(dir)).toBeNull();
		await fs.chmod(path.join(dir, "post-checkout"), 0o755);
		expect(await vcs.findPostCheckoutHook(dir)).toBe(path.join(dir, "post-checkout"));
	});

	test("a hook with no #! line runs through sh, as git does", async () => {
		const root = await repository();
		const wt = await worktree(root, "noshebang");
		const given = await hooksDirWith('echo plain > "$PWD/ran"\nexit 4\n');

		const result = await vcs.runPostCheckoutHook(wt.path, wt.head, { hooksDir: given });

		expect(result.exitCode).toBe(4);
		expect((await Bun.file(path.join(wt.path, "ran")).text()).trim()).toBe("plain");
	});

	const noisy =
		'#!/bin/sh\nhead -c 200000 /dev/zero | tr "\\0" x\necho END\nhead -c 100000 /dev/zero | tr "\\0" y >&2\necho ERR >&2\n';
	const tailLimit = 4096;
	const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

	test("runPostCheckoutHook keeps only outputTailBytes from the end of each stream of a hook it runs from the file", async () => {
		const root = await repository();
		const wt = await worktree(root, "noisy-file");
		const hooksDir = await hooksDirWith(noisy);
		const result = await vcs.runPostCheckoutHook(wt.path, wt.head, { hooksDir, outputTailBytes: tailLimit });
		expect(result.stdout.byteLength).toBe(tailLimit);
		expect(decode(result.stdout).endsWith("xEND\n")).toBe(true);
		expect(result.stderr.byteLength).toBe(tailLimit);
		expect(decode(result.stderr).endsWith("yERR\n")).toBe(true);

		// Without the option (`omp worktree add` prints the hook's output) everything is kept.
		const full = await vcs.runPostCheckoutHook(wt.path, wt.head, { hooksDir });
		expect(full.stdout.byteLength).toBe(200_004);
		expect(full.stderr.byteLength).toBe(100_004);

		const none = await vcs.runPostCheckoutHook(wt.path, wt.head, { hooksDir, outputTailBytes: 0 });
		expect([none.exitCode, none.stdout.byteLength, none.stderr.byteLength]).toEqual([0, 0, 0]);
	});

	test("runPostCheckoutHook keeps only outputTailBytes of the output of a hook git runs", async () => {
		const root = await repository();
		const wt = await worktree(root, "noisy-git");
		await git(root, "config", "core.hooksPath", path.join(root, ".git", "hooks"));
		await Bun.write(path.join(root, ".git", "hooks", "post-checkout"), noisy);
		await fs.chmod(path.join(root, ".git", "hooks", "post-checkout"), 0o755);
		const result = await vcs.runPostCheckoutHook(wt.path, wt.head, { outputTailBytes: tailLimit });
		// `git hook run` sends the hook's stdout to stderr.
		expect(result.stdout.byteLength + result.stderr.byteLength).toBeLessThanOrEqual(2 * tailLimit);
		expect(decode(result.stderr).endsWith("ERR\n")).toBe(true);
	});
});
