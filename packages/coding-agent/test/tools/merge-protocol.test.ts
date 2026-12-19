import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { vcsGitDiscover } from "@oh-my-pi/pi-natives";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { getConflictHistory } from "@oh-my-pi/pi-coding-agent/tools/conflict-detect";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { addUnmergedPath } from "../helpers/unmerged-index";

function getText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter(entry => entry.type === "text")
		.map(entry => entry.text ?? "")
		.join("\n");
}

let tempDir: string;

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "merge-proto-"));
});

afterEach(async () => {
	await removeWithRetries(tempDir);
});

/** Runs git in `cwd`, returning stdout; a failing command throws. */
async function runGit(cwd: string, ...args: string[]): Promise<string> {
	const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	const code = await proc.exited;
	if (code !== 0) throw new Error(`git ${args.join(" ")} failed (${code}): ${stderr || stdout}`);
	return stdout.trimEnd();
}

/** A configured empty repository on `main`, in the `name` directory of the test's temp dir. */
async function initRepo(name = "repo"): Promise<string> {
	const root = path.join(tempDir, name);
	await fs.mkdir(root, { recursive: true });
	await runGit(root, "init", "-q", "-b", "main");
	await runGit(root, "config", "user.name", "Test");
	await runGit(root, "config", "user.email", "test@example.com");
	await runGit(root, "config", "core.autocrlf", "false");
	return root;
}

/** Writes `files` (null deletes) and commits them. */
async function commitFiles(cwd: string, message: string, files: Record<string, string | null>): Promise<void> {
	for (const [name, content] of Object.entries(files)) {
		const target = path.join(cwd, name);
		if (content === null) await fs.rm(target, { force: true });
		else await Bun.write(target, content);
	}
	await runGit(cwd, "add", "-A");
	await runGit(cwd, "commit", "-qm", message);
}

/** Tools a merge test drives: text-returning read/write plus the raw write result. */
interface MergeTools {
	read: (target: string) => Promise<string>;
	write: (target: string, content: string) => Promise<string>;
	writeMerge: (
		target: string,
		content: string,
	) => Promise<{ isError?: boolean; content: Array<{ type: string; text?: string }> }>;
	session: ToolSession;
}

/** Read/write tools of a session working in `root`; `activeRepoRoot` is the child checkout it selected, if any. */
async function toolsFor(root: string, activeRepoRoot?: string, settingsOverrides: Record<string, unknown> = {}) {
	const session = {
		cwd: root,
		hasUI: false,
		enableLsp: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getActiveRepoRoot: () => activeRepoRoot,
		settings: Settings.isolated(settingsOverrides),
	} as unknown as ToolSession;
	const [readTool, writeTool] = await createTools(session, ["read", "write"]);
	if (readTool?.name !== "read" || writeTool?.name !== "write") throw new Error("Missing read/write tools");
	return {
		session,
		read: async (target: string) => getText(await readTool.execute("read", { path: target })),
		write: async (target: string, content: string) =>
			getText(await writeTool.execute("write", { path: target, content })),
		writeMerge: (target: string, content: string) => writeTool.execute("write", { path: target, content }),
	};
}

/**
 * The plan's fixture: `main` and `topic` both edit `shared.txt`, `imports.kt`
 * and `registry.toml`, `topic` deletes `gone.txt` while `main` edits it, and
 * both add `both.txt`; a diff3 merge of `topic` into `main` conflicts on all
 * five paths without committing.
 */
async function conflictedRepo(
	name = "repo",
	settingsOverrides: Record<string, unknown> = {},
): Promise<{ root: string } & MergeTools> {
	const root = await initRepo(name);
	await commitFiles(root, "base", {
		"shared.txt": "a\nb\nc\n",
		"imports.kt": "import a.Base\n",
		"registry.toml": "[entries]\n",
		"gone.txt": "old\n",
		"src/deep/nested.txt": "base\n",
	});
	await runGit(root, "checkout", "-q", "-b", "topic");
	await commitFiles(root, "topic", {
		"shared.txt": "a\nb-topic\nc\n",
		"imports.kt": "import a.Base\nimport a.Topic\n",
		"src/deep/nested.txt": "topic\n",
		"registry.toml": '[entries]\ntopic_id = "topic"\n',
		"gone.txt": null,
		"both.txt": "topic\n",
	});
	await runGit(root, "checkout", "-q", "main");
	await commitFiles(root, "main", {
		"shared.txt": "a\nb-main\nc\n",
		"imports.kt": "import a.Base\nimport a.Main\n",
		"registry.toml": '[entries]\nmain_id = "main"\n',
		"gone.txt": "new\n",
		"both.txt": "main\n",
		"src/deep/nested.txt": "main\n",
	});
	await runGit(root, "-c", "merge.conflictStyle=diff3", "merge", "--no-commit", "topic").catch(() => "");
	return { root, ...(await toolsFor(root, undefined, settingsOverrides)) };
}

describe("merge://", () => {
	it("inventories every unresolved path by kind", async () => {
		const { read } = await conflictedRepo();
		const text = await read("merge://");
		for (const part of [
			"Merge in progress: ours = main",
			"Unresolved: 6 path(s) — 4 content, 1 add/add, 1 modify/delete",
			"1 block  imports.kt",
			"1 block  registry.toml",
			"add/add — both sides added the file",
			"both.txt",
			"modify/delete:",
			"deleted by them",
			"gone.txt",
			"git merge --continue",
		]) {
			expect(text).toContain(part);
		}
	});

	it("names the operation actually in progress in the inventory", async () => {
		const root = await initRepo();
		await commitFiles(root, "base", { "s.txt": "one\ntwo\nthree\n" });
		await runGit(root, "checkout", "-q", "-b", "topic");
		await commitFiles(root, "topic", { "s.txt": "one\ntopic\nthree\n" });
		await runGit(root, "checkout", "-q", "main");
		await commitFiles(root, "main", { "s.txt": "one\nmain\nthree\n" });
		await runGit(root, "checkout", "-q", "topic");
		await runGit(root, "rebase", "main").catch(() => "");
		const { read } = await toolsFor(root);
		const text = await read("merge://");
		expect(text).toContain("Rebase in progress");
		expect(text).not.toContain("Merge in progress");
		expect(text).toContain("git rebase --abort");
	});

	it("lets a real unresolved path win over the reserved message and preview names", async () => {
		const root = await initRepo();
		await commitFiles(root, "base", { message: "base\n", "preview/thing.txt": "base\n" });
		await runGit(root, "checkout", "-q", "-b", "topic");
		await commitFiles(root, "topic", { message: "topic\n", "preview/thing.txt": "topic\n" });
		await runGit(root, "checkout", "-q", "main");
		await commitFiles(root, "main", { message: "main\n", "preview/thing.txt": "main\n" });
		await runGit(root, "-c", "merge.conflictStyle=diff3", "merge", "--no-commit", "topic").catch(() => "");
		const { read } = await toolsFor(root);

		expect(await read("merge://message")).toContain("message — both sides changed lines");
		expect(await read("merge://message/ours")).toContain("main");
		expect(await read("merge://preview/thing.txt")).toContain("preview/thing.txt — both sides changed lines");
		// The reserved forms still work where no unresolved path has their name.
		expect(await read("merge://preview/topic")).toContain("would conflict");
	});

	it("details one path with stages, side changes, and its block class", async () => {
		const { read } = await conflictedRepo();
		const text = await read("merge://imports.kt");
		for (const part of [
			"imports.kt — both sides changed lines (markers in the file)",
			"stages: base ",
			"ours vs base: +1 -0",
			"theirs vs base: +1 -0",
			"theirs added lines missing from ours: 1",
			"+import a.Topic",
			"· additive",
			"merge://imports.kt/base|ours|theirs",
		]) {
			expect(text).toContain(part);
		}
	});

	it("addresses a nested path and its stages", async () => {
		const { read } = await conflictedRepo();
		const detail = await read("merge://src/deep/nested.txt");
		expect(detail).toContain("src/deep/nested.txt — both sides changed lines");
		expect(await read("merge://src/deep/nested.txt/ours")).toBe("main");
	});

	it("reads a present stage and refuses an absent one", async () => {
		const { read } = await conflictedRepo();
		await expect(read("merge://gone.txt/theirs")).rejects.toThrow(/not in the index/);
		expect(await read("merge://gone.txt/ours")).toBe("new");
	});

	it("previews a merge before running it, per branch and per range", async () => {
		const root = await initRepo();
		await commitFiles(root, "base", { "shared.txt": "a\nb\nc\n" });
		await runGit(root, "checkout", "-q", "-b", "topic");
		await commitFiles(root, "topic", { "shared.txt": "a\nb-topic\nc\n" });
		await runGit(root, "checkout", "-q", "main");
		await commitFiles(root, "main", { "shared.txt": "a\nb-main\nc\n" });
		const { read } = await toolsFor(root);

		const preview = await read("merge://preview/topic");
		expect(preview).toContain("Preview: merging topic into HEAD");
		expect(preview).toContain("1 path(s) would conflict");
		expect(preview).toContain("shared.txt");
		expect(await read("merge://preview/main..topic")).toContain("1 path(s) would conflict");

		await runGit(root, "checkout", "-q", "-b", "clean");
		await commitFiles(root, "clean", { "other.txt": "other\n" });
		expect(await read("merge://preview/clean")).toContain("is clean — no conflicts");
	});

	it("resolves paths and globs in one write", async () => {
		const { root, write } = await conflictedRepo();
		const text = await write(
			"merge://",
			["both.txt: @theirs", "gone.txt: @ours", "*.kt: @ours", "*.toml: @ours"].join("\n"),
		);
		expect(text).toContain("Resolved 1 path(s): @theirs");
		expect(text).toContain("Resolved 3 path(s): @ours");
		const imports = await Bun.file(path.join(root, "imports.kt")).text();
		expect(imports).toBe("import a.Base\nimport a.Main\n");
		expect(await Bun.file(path.join(root, "registry.toml")).text()).toBe('[entries]\nmain_id = "main"\n');
		expect(await Bun.file(path.join(root, "both.txt")).text()).toBe("topic\n");
		expect(await Bun.file(path.join(root, "gone.txt")).text()).toBe("new\n");
		// The nested content path is untouched by those directives.
		expect(await runGit(root, "diff", "--name-only", "--diff-filter=U")).toBe("shared.txt\nsrc/deep/nested.txt");
	});

	it("rejects an invalid directive without touching anything", async () => {
		const { root, write } = await conflictedRepo();
		const before = await runGit(root, "ls-files", "-s");
		await expect(write("merge://", "shared.txt: @union\ngone.txt: @bogus")).rejects.toThrow(
			/Invalid merge:\/\/ directive\(s\)/,
		);
		expect(await runGit(root, "ls-files", "-s")).toBe(before);
	});

	it("stages the last conflict block and names the continue command when auto-staging is on", async () => {
		const { root, read, write, session } = await conflictedRepo("repo", { "git.merge.autoStage": true });
		await read("merge://");
		await write(
			"merge://",
			["both.txt: @theirs", "gone.txt: @ours", "*.kt: @ours", "*.toml: @ours", "src/deep/nested.txt: @ours"].join(
				"\n",
			),
		);
		const entry = getConflictHistory(session)
			.entries()
			.find(block => block.absolutePath === path.join(root, "shared.txt"));
		expect(entry).toBeDefined();
		const text = await write(`conflict://${entry!.id}`, "a\nresolved\nc\n");
		expect(text).toContain("All 6 paths of this merge are resolved — continue with `git merge --continue`.");
		expect(await runGit(root, "diff", "--name-only", "--diff-filter=U")).toBe("");
	});

	it("auto-stages in the repository that owns the resolved file, not the session cwd's", async () => {
		const selected = await conflictedRepo("selected");
		const held = await conflictedRepo("held");
		const { read, write, session } = await toolsFor(held.root, selected.root, { "git.merge.autoStage": true });
		await read("merge://");
		await write(
			"merge://",
			["both.txt: @theirs", "gone.txt: @ours", "*.kt: @ours", "*.toml: @ours", "src/deep/nested.txt: @ours"].join(
				"\n",
			),
		);
		const entry = getConflictHistory(session)
			.entries()
			.find(block => block.absolutePath === path.join(selected.root, "shared.txt"));
		expect(entry).toBeDefined();
		const text = await write(`conflict://${entry!.id}`, "a\nresolved\nc\n");
		expect(text).toContain("All 6 paths of this merge are resolved — continue with `git merge --continue`.");
		expect(await runGit(selected.root, "diff", "--name-only", "--diff-filter=U")).toBe("");
	});

	it("leaves the last resolved block unstaged by default", async () => {
		const { root, read, write, session } = await conflictedRepo();
		await read("merge://");
		await write(
			"merge://",
			["both.txt: @theirs", "gone.txt: @ours", "*.kt: @ours", "*.toml: @ours", "src/deep/nested.txt: @ours"].join(
				"\n",
			),
		);
		const entry = getConflictHistory(session)
			.entries()
			.find(block => block.absolutePath === path.join(root, "shared.txt"));
		expect(entry).toBeDefined();
		const text = await write(`conflict://${entry!.id}`, "a\nresolved\nc\n");
		expect(text).toContain("Resolved but not staged: shared.txt");
		expect(text).toContain("auto-staging is off");
		expect(text).toContain("1 unmerged path(s) left in this merge.");
		expect(await runGit(root, "diff", "--name-only", "--diff-filter=U")).toBe("shared.txt");
	});

	it("reports leftover markers once every path is resolved", async () => {
		const { root, read, write } = await conflictedRepo();
		await write(
			"merge://",
			[
				"shared.txt: @ours",
				"both.txt: @theirs",
				"gone.txt: @ours",
				"*.kt: @ours",
				"*.toml: @ours",
				"src/deep/nested.txt: @ours",
			].join("\n"),
		);
		await Bun.write(
			path.join(root, "imports.kt"),
			"<<<<<<< HEAD\nimport a.Base\n=======\nimport a.Topic\n>>>>>>> topic\n",
		);
		await runGit(root, "add", "imports.kt");
		const text = await read("merge://");
		expect(text).toContain("All paths of this merge are resolved.");
		expect(text).toContain("Leftover conflict markers in staged files: 1 — imports.kt");
	});

	it("requires a repository", async () => {
		const bare = path.join(tempDir, "bare");
		await fs.mkdir(bare, { recursive: true });
		const { read } = await toolsFor(bare);
		await expect(read("merge://")).rejects.toThrow(/requires a git repository/);
	});
});

describe("merge:// extensions", () => {
	it("@base writes the common ancestor over a conflicted path", async () => {
		const { root, write } = await conflictedRepo();
		const text = await write("merge://", "shared.txt: @base");
		expect(text).toContain("Resolved 1 path(s): @base");
		expect(await Bun.file(path.join(root, "shared.txt")).text()).toBe("a\nb\nc\n");
	});

	it("@rerere applies git's recorded resolution", async () => {
		const root = await initRepo();
		await runGit(root, "config", "rerere.enabled", "true");
		await commitFiles(root, "base", { "s.txt": "one\ntwo\nthree\n" });
		await runGit(root, "checkout", "-q", "-b", "topic");
		await commitFiles(root, "topic", { "s.txt": "one\ntopic\nthree\n" });
		await runGit(root, "checkout", "-q", "main");
		await commitFiles(root, "main", { "s.txt": "one\nmain\nthree\n" });
		await runGit(root, "merge", "topic").catch(() => "");
		// Resolve and finish once so git records the resolution.
		await Bun.write(path.join(root, "s.txt"), "one\nresolved\nthree\n");
		await runGit(root, "add", "s.txt");
		await runGit(root, "commit", "-qm", "merged");
		// Replay the same conflict.
		await runGit(root, "reset", "-q", "--hard", "HEAD~1");
		await runGit(root, "merge", "topic").catch(() => "");
		// git auto-applied the recorded resolution, so the worktree is already
		// resolved and MERGE_RR is gone: regenerate a conflict from the index
		// stages for @rerere to match against the recorded preimage.
		const stage = async (n: number) =>
			Buffer.from((await vcsGitDiscover(root)!.showBlob(`:${n}:s.txt`)).data).toString();
		const [ours, theirs] = [await stage(2), await stage(3)];
		// rerere records the 2-way marker form (no base section).
		await Bun.write(path.join(root, "s.txt"), `<<<<<<< HEAD\n${ours}=======\n${theirs}>>>>>>> topic\n`);

		const { read, write } = await toolsFor(root);
		expect(await read("merge://s.txt")).toContain("rerere: a resolution of this conflict is recorded");
		const text = await write("merge://", "s.txt: @rerere");
		expect(text).toContain("Resolved 1 path(s): @rerere");
		expect(await Bun.file(path.join(root, "s.txt")).text()).toBe("one\nresolved\nthree\n");
		expect(await runGit(root, "diff", "--name-only", "--diff-filter=U")).toBe("");
	});

	it("@rerere reports a path git never recorded", async () => {
		const { writeMerge } = await conflictedRepo();
		const written = await writeMerge("merge://", "shared.txt: @rerere");
		expect(written.isError).toBe(true);
		expect(getText(written)).toContain("no recorded resolution");
	});

	it("reads and writes the pending merge message", async () => {
		const { root, read, write } = await conflictedRepo();
		expect(await read("merge://message")).toContain("Merge branch 'topic'");
		await write("merge://message", "merge topic into main\n\nKeeps both registries.\n");
		expect(await Bun.file(path.join(root, ".git", "MERGE_MSG")).text()).toBe(
			"merge topic into main\n\nKeeps both registries.\n",
		);
	});

	it("refuses to write MERGE_MSG when no operation is in progress, and never names a message tool", async () => {
		const root = await initRepo();
		await commitFiles(root, "base", { "a.txt": "a\n" });
		const { read, writeMerge } = await toolsFor(root);
		await expect(writeMerge("merge://message", "stray message\n")).rejects.toThrow(
			"no merge, rebase, cherry-pick, revert or git am is in progress",
		);
		expect(await Bun.file(path.join(root, ".git", "MERGE_MSG")).exists()).toBe(false);
		const empty = await read("merge://message");
		expect(empty).not.toContain("message tool");
	});

	it("previews a rebase commit by commit", async () => {
		const root = await initRepo();
		await commitFiles(root, "base", { "s.txt": "one\ntwo\n" });
		await runGit(root, "checkout", "-q", "-b", "topic");
		await commitFiles(root, "first", { "s.txt": "one\ntopic\n" });
		await commitFiles(root, "second", { "t.txt": "topic only\n" });
		await runGit(root, "checkout", "-q", "main");
		await commitFiles(root, "main", { "s.txt": "one\nmain\n" });
		await runGit(root, "checkout", "-q", "topic");
		const { read } = await toolsFor(root);

		const text = await read("merge://preview/rebase/main");
		expect(text).toContain("stops at commit 1/2");
		expect(text).toContain("s.txt");

		await runGit(root, "checkout", "-q", "-b", "clean", "main");
		await commitFiles(root, "clean", { "other.txt": "other\n" });
		expect(await read("merge://preview/main..clean")).toContain("is clean — no conflicts");
	});

	it("previews without writing objects into the user's repository", async () => {
		const root = await initRepo();
		await commitFiles(root, "base", { "s.txt": "one\ntwo\n" });
		await runGit(root, "checkout", "-q", "-b", "topic");
		await commitFiles(root, "first", { "s.txt": "one\ntopic\n" });
		await commitFiles(root, "second", { "t.txt": "topic only\n" });
		await runGit(root, "checkout", "-q", "main");
		await commitFiles(root, "main", { "s.txt": "one\nmain\n" });
		await runGit(root, "checkout", "-q", "topic");
		const { read } = await toolsFor(root);
		const objects = async () => Number((await runGit(root, "count-objects", "-v")).match(/^count: (\d+)$/m)?.[1]);

		const before = await objects();
		expect(await read("merge://preview/rebase/main")).toContain("stops at commit 1/2");
		expect(await read("merge://preview/main")).toContain("would conflict");
		expect(await objects()).toBe(before);
	});

	it("previews a rebase whose range starts at a root commit instead of throwing", async () => {
		const root = await initRepo();
		await commitFiles(root, "main root", { "s.txt": "one\nmain\n" });
		await runGit(root, "checkout", "-q", "--orphan", "side");
		await runGit(root, "rm", "-q", "-rf", ".");
		await commitFiles(root, "side root", { "s.txt": "one\nside\n" });
		await commitFiles(root, "side second", { "t.txt": "side\n" });
		const { read } = await toolsFor(root);
		const text = await read("merge://preview/rebase/main");
		expect(text).toContain("stops at commit 1/2");
		expect(text).toContain("side root");
	});

	it("names a merge commit in the rebase range as unsupported instead of replaying it wrongly", async () => {
		const root = await initRepo();
		await commitFiles(root, "base", { "s.txt": "one\ntwo\n" });
		await runGit(root, "checkout", "-q", "-b", "topic");
		await commitFiles(root, "topic work", { "t.txt": "topic\n" });
		await runGit(root, "checkout", "-q", "-b", "side", "HEAD~1");
		await commitFiles(root, "side work", { "u.txt": "side\n" });
		await runGit(root, "checkout", "-q", "topic");
		await runGit(root, "merge", "-q", "--no-ff", "-m", "merge side into topic", "side");
		await runGit(root, "checkout", "-q", "main");
		await commitFiles(root, "main work", { "v.txt": "main\n" });
		await runGit(root, "checkout", "-q", "topic");
		const { read } = await toolsFor(root);
		const text = await read("merge://preview/rebase/main");
		expect(text).toContain("merge side into topic");
		expect(text).toContain("is a merge commit");
	});
});

describe("merge:// target selection", () => {
	it("reads and writes the checkout the session selected, never the one its cwd holds", async () => {
		const selected = await conflictedRepo("selected");
		// One path fewer to resolve here, so a read of the other checkout shows.
		await runGit(selected.root, "add", "gone.txt");
		const held = await conflictedRepo("held");
		const heldIndex = await runGit(held.root, "ls-files", "-s");
		const { read, write } = await toolsFor(held.root, selected.root);

		expect(await read("merge://")).toContain("Unresolved: 5 path(s)");
		const written = await write("merge://", "both.txt: @theirs");
		expect(written).toContain("Resolved 1 path(s): @theirs");
		expect(written).toContain("4 unmerged path(s) left in this merge.");
		expect(await Bun.file(path.join(selected.root, "both.txt")).text()).toBe("topic\n");
		expect(await runGit(held.root, "ls-files", "-s")).toBe(heldIndex);
		expect(await Bun.file(path.join(held.root, "both.txt")).text()).toContain("<<<<<<<");
	});

	it("refuses writes that name anything but the inventory or the commit message", async () => {
		const { root, write } = await conflictedRepo();
		const index = await runGit(root, "ls-files", "-s");
		for (const target of ["merge://shared.txt", "merge://shared.txt/ours", "merge://preview/topic"]) {
			await expect(write(target, "shared.txt: @ours")).rejects.toThrow(
				"merge:// writes address the whole inventory",
			);
		}
		expect(await runGit(root, "ls-files", "-s")).toBe(index);
		expect(await Bun.file(path.join(root, "shared.txt")).text()).toContain("<<<<<<<");
	});
});

describe("merge:// registration limits", () => {
	it("tells a file past the scan cap from one whose blocks are too large to register", async () => {
		const root = await initRepo();
		// 10240 lines of exactly 1 KiB fill the 10 MiB scan cap, so the block after them is never scanned.
		const filler = `${"a".repeat(1023)}\n`.repeat(10_240);
		const bulk = "x".repeat(700 * 1024);
		const files = (tail: string, middle: string) => ({
			"huge.txt": `${filler}${tail}\n`,
			"wide.txt": `head\n${middle}\ntail\n`,
		});
		await commitFiles(root, "base", files("tail", "mid"));
		await runGit(root, "checkout", "-q", "-b", "topic");
		await commitFiles(root, "topic", files("tail-topic", `${bulk}-topic`));
		await runGit(root, "checkout", "-q", "main");
		await commitFiles(root, "main", files("tail-main", `${bulk}-main`));
		await runGit(root, "merge", "--no-commit", "topic").catch(() => "");
		const { read } = await toolsFor(root);

		const text = await read("merge://");
		expect(text).toContain("huge.txt  (no blocks registered: over the scan cap)");
		expect(text).toContain("wide.txt  (no blocks registered: blocks too large to register)");
	}, 60_000);
});

describe("merge:// unresolved paths it cannot address", () => {
	/** `caf` + 0xE9 + `.txt`: Latin-1, so not valid UTF-8. */
	const lossy = Buffer.from("caf\u00E9.txt", "latin1");
	const NOT_UTF8 = "1 unresolved path(s) have names that are not valid UTF-8, so merge:// cannot address them.";

	it("lists them apart from what it resolves and never calls the operation resolved while they remain", async () => {
		const { root, read, write } = await conflictedRepo();
		await addUnmergedPath(root, lossy);

		const inventory = await read("merge://");
		expect(inventory).toContain("Unresolved: 6 path(s)");
		expect(inventory).toContain(NOT_UTF8);

		const written = await write(
			"merge://",
			[
				"shared.txt: @ours",
				"both.txt: @theirs",
				"gone.txt: @ours",
				"*.kt: @ours",
				"*.toml: @ours",
				"src/deep/nested.txt: @ours",
			].join("\n"),
		);
		expect(written).toContain(NOT_UTF8);
		expect(written).not.toContain("are resolved");
		const after = await read("merge://");
		expect(after).toContain(NOT_UTF8);
		expect(after).not.toContain("are resolved");
	});

	it("has nothing to resolve by name when only such paths remain", async () => {
		const root = await initRepo();
		await commitFiles(root, "base", { "a.txt": "a\n" });
		await runGit(root, "checkout", "-q", "-b", "topic");
		await commitFiles(root, "topic", { "b.txt": "b\n" });
		await runGit(root, "checkout", "-q", "main");
		await runGit(root, "merge", "--no-commit", "--no-ff", "topic");
		await addUnmergedPath(root, lossy);
		const { read, write } = await toolsFor(root);

		const inventory = await read("merge://");
		expect(inventory).toContain("Merge in progress");
		expect(inventory).toContain(NOT_UTF8);
		expect(inventory).not.toContain("are resolved");
		await expect(write("merge://", "a.txt: @ours")).rejects.toThrow("merge:// has no path it can resolve.");
	});
});

describe("merge://preview", () => {
	it("never runs the repository's custom merge drivers, and says so", async () => {
		const root = await initRepo();
		await commitFiles(root, "base", { "shared.txt": "a\nb\nc\n", ".gitattributes": "*.txt merge=custom\n" });
		await runGit(root, "config", "merge.custom.driver", "touch driver-ran.flag; exit 0");
		await runGit(root, "checkout", "-q", "-b", "topic");
		await commitFiles(root, "topic", { "shared.txt": "a\nb-topic\nc\n" });
		await runGit(root, "checkout", "-q", "main");
		await commitFiles(root, "main", { "shared.txt": "a\nb-main\nc\n" });

		// git itself runs the driver: the premise of the assertions below.
		await runGit(root, "merge-tree", "--write-tree", "HEAD", "topic");
		const flag = path.join(root, "driver-ran.flag");
		expect(await Bun.file(flag).exists()).toBe(true);
		await fs.rm(flag);

		const { read } = await toolsFor(root);
		const preview = await read("merge://preview/topic");
		expect(await Bun.file(flag).exists()).toBe(false);
		expect(preview).toContain("1 path(s) would conflict");
		expect(preview).toContain("custom merge driver(s) custom are configured but were not run");
	});
});
