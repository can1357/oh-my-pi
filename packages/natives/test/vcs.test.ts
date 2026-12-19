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

/**
 * Leaves `name` (raw bytes, valid UTF-8 or not) unresolved in the index of `root`: stages 1 to 3, each its own
 * blob. An index can hold a name no worktree file can be called, which is how a checkout comes to have unresolved
 * paths that are not valid UTF-8.
 */
async function unmergeRaw(root: string, name: Uint8Array): Promise<void> {
	const run = async (input: Uint8Array, ...args: string[]): Promise<string> => {
		const child = Bun.spawn(["git", ...args], { cwd: root, stdin: input, stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		if (exitCode !== 0) throw new Error(stderr || stdout);
		return stdout;
	};
	const records: Uint8Array[] = [];
	for (const [index, side] of ["base", "ours", "theirs"].entries()) {
		const blob = (await run(Buffer.from(`${side}\n`), "hash-object", "-w", "--stdin")).trim();
		records.push(Buffer.concat([Buffer.from(`100644 ${blob} ${index + 1}\t`), name, Buffer.from("\n")]));
	}
	await run(Buffer.concat(records), "update-index", "--index-info");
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

describe("merge bindings", () => {
	/** A conflicted merge with content, add/add, and both modify/delete kinds. */
	async function conflictedMerge() {
		const root = await repository({ "shared.txt": "a\nb\nc\n", "gone.txt": "old\n" });
		await git(root, "checkout", "-q", "-b", "topic");
		await Bun.write(path.join(root, "shared.txt"), "a\nb-topic\nc\n");
		await Bun.write(path.join(root, "imports.kt"), "import a.Topic\n");
		await fs.rm(path.join(root, "gone.txt"));
		await git(root, "add", "-A");
		await git(root, "commit", "-qm", "topic");
		await git(root, "checkout", "-q", "main");
		await Bun.write(path.join(root, "shared.txt"), "a\nb-main\nc\n");
		await Bun.write(path.join(root, "imports.kt"), "import a.Base\nimport a.Main\n");
		await Bun.write(path.join(root, "gone.txt"), "new\n");
		await git(root, "add", "-A");
		await git(root, "commit", "-qm", "main");
		expect((await spawnText(["git", "merge", "topic"], { cwd: root })).exitCode).not.toBe(0);
		return { root, repo: vcsGitDiscover(root)! };
	}

	test("mergeState reports kinds, labels, and the operation", async () => {
		const { root, repo } = await conflictedMerge();
		const state = await repo.mergeState();
		expect(state.operation).toBe("merge");
		expect(state.ours).toBe("main");
		expect(state.theirs).toBeTruthy();
		const kinds = new Map(state.entries.map(entry => [entry.path, entry.kind]));
		expect(kinds.get("shared.txt")).toBe("content");
		expect(kinds.get("imports.kt")).toBe("add-add");
		expect(kinds.get("gone.txt")).toBe("deleted-by-them");
		expect(state.entries.flatMap(entry => entry.stages.filter(Boolean))).toHaveLength(7);
		const shared = state.entries.find(entry => entry.path === "shared.txt")!;
		expect(shared.stages.map(stage => stage?.mode)).toEqual(["100644", "100644", "100644"]);
		for (const stage of shared.stages) expect(stage?.id).toMatch(/^[0-9a-f]{40}$/);
		expect(await git(root, "rev-parse", "HEAD")).toBeTruthy();
	});

	test("mergeStageContent reads each side and rejects missing stages", async () => {
		const { repo } = await conflictedMerge();
		expect(Buffer.from((await repo.mergeStageContent("shared.txt", 1)).bytes).toString()).toBe("a\nb\nc\n");
		expect(Buffer.from((await repo.mergeStageContent("shared.txt", 2)).bytes).toString()).toBe("a\nb-main\nc\n");
		expect(Buffer.from((await repo.mergeStageContent("shared.txt", 3)).bytes).toString()).toBe("a\nb-topic\nc\n");
		const missing = await failureOf(repo.mergeStageContent("gone.txt", 3));
		expect(missing).toMatchObject({ code: "Backend" });
		const badStage = await failureOf(repo.mergeStageContent("shared.txt", 4));
		expect(badStage).toMatchObject({ code: "Backend" });
	});

	test("mergeResolve applies every choice and refuses marked worktree content", async () => {
		const { root, repo } = await conflictedMerge();
		const refused = await repo.mergeResolve([{ path: "shared.txt", choice: "worktree" }]);
		expect(refused.outcomes[0]).toMatchObject({ path: "shared.txt", status: "refused" });
		expect(refused.remaining).toBe(3);

		const report = await repo.mergeResolve([
			{ path: "shared.txt", choice: "ours" },
			{ path: "imports.kt", choice: "theirs" },
			{ path: "gone.txt", choice: "ours" },
		]);
		expect(report.outcomes.map(outcome => [outcome.path, outcome.status])).toEqual([
			["gone.txt", "resolved"],
			["imports.kt", "resolved"],
			["shared.txt", "resolved"],
		]);
		expect(report.remaining).toBe(0);
		expect(await Bun.file(path.join(root, "shared.txt")).text()).toBe("a\nb-main\nc\n");
		expect(await Bun.file(path.join(root, "imports.kt")).text()).toBe("import a.Topic\n");
		expect(await Bun.file(path.join(root, "gone.txt")).text()).toBe("new\n");
		expect(await git(root, "diff", "--name-only", "--diff-filter=U")).toBe("");
	});

	test("mergePreview reports conflicts and clean merges", async () => {
		const { root, repo } = await conflictedMerge();
		await git(root, "merge", "--abort");
		const preview = await repo.mergePreview("topic", null);
		expect(preview.clean).toBe(false);
		expect(preview.entries.map(entry => entry.path)).toEqual(["gone.txt", "imports.kt", "shared.txt"]);
		const explicit = await repo.mergePreview("topic", "main");
		expect(explicit.entries).toEqual(preview.entries);
		expect(explicit.clean).toBe(false);
		await git(root, "checkout", "-q", "-b", "clean");
		await Bun.write(path.join(root, "other.txt"), "other\n");
		await git(root, "add", "other.txt");
		await git(root, "commit", "-qm", "clean");
		expect((await repo.mergePreview("clean", "main")).clean).toBe(true);
	});

	test("mergeMarkerHits lists staged files that still hold markers", async () => {
		const { root, repo } = await conflictedMerge();
		// Unmerged entries are not stage-0 files yet.
		expect(await repo.mergeMarkerHits()).toEqual([]);
		await Bun.write(
			path.join(root, "imports.kt"),
			"<<<<<<< HEAD\nimport a.Base\n=======\nimport a.Topic\n>>>>>>> topic\n",
		);
		await git(root, "add", "imports.kt");
		expect(await repo.mergeMarkerHits()).toEqual([{ path: "imports.kt", blocks: 1 }]);
	});

	test("mergeState counts unresolved paths whose names are not valid UTF-8 apart from its entries", async () => {
		const { root, repo } = await conflictedMerge();
		await unmergeRaw(root, Buffer.from("caf\u00E9.txt", "latin1"));
		const state = await repo.mergeState();
		expect(state.nonUtf8Paths).toBe(1);
		expect(state.entries.map(entry => entry.path)).toEqual(["gone.txt", "imports.kt", "shared.txt"]);
		// The spelling git displays the raw name with reaches nothing, and the path still counts as unresolved.
		const report = await repo.mergeResolve([{ path: "caf\uFFFD.txt", choice: "ours" }]);
		expect(report.outcomes).toMatchObject([{ path: "caf\uFFFD.txt", status: "not-unmerged" }]);
		expect(report.remaining).toBe(4);
	});

	test("mergeResolve refuses a name that an unaddressable path displays like", async () => {
		const { root, repo } = await conflictedMerge();
		// `a` + 0xFF is not valid UTF-8 and displays as `a\uFFFD`, the valid name beside it.
		await unmergeRaw(root, Buffer.from("a\u00FF", "latin1"));
		await unmergeRaw(root, Buffer.from("a\uFFFD", "utf8"));
		const report = await repo.mergeResolve([{ path: "a\uFFFD", choice: "ours" }]);
		expect(report.outcomes[0]).toMatchObject({ path: "a\uFFFD", status: "refused" });
		expect(report.outcomes[0]?.reason).toContain("not valid UTF-8");
		// Neither path's stages were touched.
		const left = await repo.mergeState();
		expect(left.entries.map(entry => entry.path)).toContain("a\uFFFD");
		expect(left.nonUtf8Paths).toBe(1);
	});

	test("a path's conflict-marker-size sets the width its markers are read at", async () => {
		const root = await repository({
			".gitattributes": "wide.txt conflict-marker-size=10\n",
			"wide.txt": "one\ntwo\nthree\n",
		});
		await git(root, "checkout", "-q", "-b", "topic");
		await Bun.write(path.join(root, "wide.txt"), "one\ntopic\nthree\n");
		await git(root, "commit", "-qam", "topic");
		await git(root, "checkout", "-q", "main");
		await Bun.write(path.join(root, "wide.txt"), "one\nmain\nthree\n");
		await git(root, "commit", "-qam", "main");
		expect((await spawnText(["git", "merge", "topic"], { cwd: root })).exitCode).not.toBe(0);
		const repo = vcsGitDiscover(root)!;
		// git wrote markers ten characters wide, which a default-width scan does not see.
		expect(await Bun.file(path.join(root, "wide.txt")).text()).toContain(`${"<".repeat(10)} HEAD`);

		const refused = await repo.mergeResolve([{ path: "wide.txt", choice: "worktree" }]);
		expect(refused.outcomes[0]).toMatchObject({ path: "wide.txt", status: "refused" });
		expect(refused.remaining).toBe(1);

		await git(root, "add", "wide.txt");
		expect(await repo.mergeMarkerHits()).toEqual([{ path: "wide.txt", blocks: 1 }]);
	});

	test("mergePreview never runs the repository's custom merge drivers", async () => {
		const root = await repository({ ".gitattributes": "*.txt merge=custom\n", "shared.txt": "a\nb\nc\n" });
		await git(root, "config", "merge.custom.driver", "touch driver-ran.flag; exit 0");
		await git(root, "checkout", "-q", "-b", "topic");
		await Bun.write(path.join(root, "shared.txt"), "a\nb-topic\nc\n");
		await git(root, "commit", "-qam", "topic");
		await git(root, "checkout", "-q", "main");
		await Bun.write(path.join(root, "shared.txt"), "a\nb-main\nc\n");
		await git(root, "commit", "-qam", "main");
		const repo = vcsGitDiscover(root)!;

		// git itself runs the driver: the premise of the assertions below.
		await git(root, "merge-tree", "--write-tree", "HEAD", "topic");
		const flag = path.join(root, "driver-ran.flag");
		expect(await Bun.file(flag).exists()).toBe(true);
		await fs.rm(flag);

		const preview = await repo.mergePreview("topic", null);
		expect(await Bun.file(flag).exists()).toBe(false);
		expect(preview.clean).toBe(false);
		expect(preview.entries.map(entry => entry.path)).toEqual(["shared.txt"]);
		expect(preview.notes.join("\n")).toContain("custom merge driver(s) custom are configured but were not run");
	});
});
