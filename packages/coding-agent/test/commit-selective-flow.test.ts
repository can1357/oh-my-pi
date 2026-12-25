import { afterEach, describe, expect, it, vi } from "bun:test";
import { heapStats } from "bun:jsc";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import {
	type CommitOutcome,
	type CommitRequest,
	commitSelection,
} from "@oh-my-pi/pi-coding-agent/commit/selective/apply";
import { createDraft, type Draft, type DraftSource } from "@oh-my-pi/pi-coding-agent/commit/selective/draft";
import { ChangeJournal } from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { createCommitPrelude } from "@oh-my-pi/pi-coding-agent/commit/selective/prelude-definition";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeJs } from "@oh-my-pi/pi-coding-agent/eval/js/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { $which } from "@oh-my-pi/pi-utils";
import { cleanupTempDirs, commitFiles, git, initRepo, tempDir, trackTempPath } from "./helpers/tcodingagen38";

afterEach(async () => {
	vi.restoreAllMocks();
	await cleanupTempDirs();
});

const CHANGELOG = "# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- Fixed an old bug\n";
const jjBinary = $which("jj");
const posixOnly = it.skipIf(process.platform === "win32");

/** Raw bytes of one committed blob, so binary content can be compared exactly. */
async function gitBlob(cwd: string, spec: string): Promise<Buffer> {
	return (await vcs.requireGit(cwd).showBlob(spec)).data;
}

async function installHook(root: string, name: string, lines: readonly string[]): Promise<void> {
	await git(root, ["config", "core.hooksPath", ".git/hooks"]);
	const hook = path.join(root, ".git", "hooks", name);
	await Bun.write(hook, `${["#!/bin/sh", ...lines].join("\n")}\n`);
	await fs.chmod(hook, 0o755);
}

const installSubjectRewriteHook = (root: string) =>
	installHook(root, "commit-msg", [
		"cat > \"$1\" <<'EOF'",
		"fix(notes): kept the rewritten subject",
		"",
		"- Hook rewrote the body.",
		"EOF",
	]);

async function jj(cwd: string, args: readonly string[]): Promise<void> {
	if (!jjBinary) throw new Error("jj is unavailable");
	const proc = Bun.spawn([jjBinary, ...args], {
		cwd,
		env: { ...process.env, HOME: cwd, JJ_CONFIG: "", JJ_USER: "test", JJ_EMAIL: "test@example.com" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
	if (code !== 0) throw new Error(`jj ${args.join(" ")} failed (${code}): ${err}`);
}

/** Repository without commits, with helpers that edit files the way agent edit tools do: journaled. */
async function emptyRepo() {
	const root = await tempDir("omp-selective-");
	const artifacts = await tempDir("omp-selective-artifacts-");
	// Drafts convert content in-process, reading the developer's global config, where `core.autocrlf` may be set.
	await initRepo(root);
	const journal = ChangeJournal.at(artifacts);
	const at = (file: string) => path.join(root, file);
	const write = async (agent: string, parent: string | undefined, file: string, after: string) => {
		const before = await Bun.file(at(file))
			.text()
			.catch(() => null);
		await Bun.write(at(file), after);
		journal.recordChange({ agent, parent, tool: "edit", path: at(file), before, after });
	};
	return {
		root,
		artifacts,
		journal,
		at,
		write,
		/** Writes `files` and commits everything. */
		seed: (files: Record<string, string | Uint8Array>, message = "seed") => commitFiles(root, files, message),
		/** Journals `agent`'s edits of `files`, then flushes. */
		edit: async (files: Record<string, string>, agent = "Main") => {
			for (const file in files) await write(agent, undefined, file, files[file]);
			await journal.flush();
		},
		draft: (source: Partial<DraftSource> = {}) => createDraft({ cwd: root, journal, caller: "Main", ...source }),
		commit: (draft: Draft, request: CommitRequest | string, signal?: AbortSignal) =>
			commitSelection(draft, typeof request === "string" ? { subject: request } : request, { signal }),
		git: (...args: string[]) => git(root, args),
		head: async () => (await git(root, ["rev-parse", "HEAD"])).trim(),
		read: (file: string) => Bun.file(at(file)).text(),
	};
}
/** A tool session over `repo` for the commit prelude. */
function preludeSession(repo: { root: string; artifacts: string }, overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd: repo.root,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getArtifactsDir: () => repo.artifacts,
		getAgentId: () => "Main",
		settings: Settings.isolated({}),
		...overrides,
	};
}

/** Superproject with a `module` gitlink seeded at `before`; the child checkout sits at `after`. */
async function gitlinkWorkspace() {
	const repo = await emptyRepo();
	const module = repo.at("module");
	await fs.mkdir(module);
	await initRepo(module);
	const commits: string[] = [];
	for (const content of ["one\n", "two\n", "three\n"]) {
		await commitFiles(module, { "content.txt": content }, content.trim());
		commits.push((await git(module, ["rev-parse", "HEAD"])).trim());
	}
	const [before, after, later] = commits;
	await git(module, ["checkout", "-q", before]);
	await Bun.write(repo.at("user.txt"), "original\n");
	await repo.git("add", "user.txt");
	await repo.git("update-index", "--add", "--cacheinfo", `160000,${before},module`);
	await repo.git("commit", "-qm", "seed gitlink");
	await git(module, ["checkout", "-q", after]);
	return { ...repo, module, before, after, later };
}

/**
 * Shared workspace: the user staged a fix in `b.ts` and added a changelog bullet; agent Main
 * edited `a.ts` and added its own bullet; its subagent ParserFix created `parser.ts`.
 */
async function sharedWorkspace() {
	const repo = await emptyRepo();
	await repo.seed({ "CHANGELOG.md": CHANGELOG, "a.ts": "export const a = 1;\n", "b.ts": "export const b = 1;\n" });
	const head = await repo.head();
	await Bun.write(repo.at("b.ts"), "export const b = 2;\n");
	await repo.git("add", "b.ts");
	const userChangelog = CHANGELOG.replace("### Fixed\n\n", "### Fixed\n\n- Fixed the theme flicker\n");
	await Bun.write(repo.at("CHANGELOG.md"), userChangelog);
	await repo.write("Main", undefined, "a.ts", "export const a = 2;\n");
	await repo.write(
		"Main",
		undefined,
		"CHANGELOG.md",
		userChangelog.replace("### Fixed\n\n", "### Fixed\n\n- Fixed /commit\n"),
	);
	await repo.write("ParserFix", "Main", "parser.ts", "export function parse() {}\n");
	await repo.journal.flush();
	return { ...repo, head };
}

const paths = (draft: Draft) => draft.selection().map(change => change.path);

describe("selective commit flow", () => {
	it.skipIf(!jjBinary)("refuses a colocated Jujutsu workspace without advancing Git HEAD", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "a.txt": "one\n" }, "base");
		await repo.edit({ "a.txt": "one\ntwo\n" });
		const staleDraft = await repo.draft();
		await jj(repo.root, ["git", "init", "--colocate"]);
		await jj(repo.root, ["status"]); // snapshots the edit into jj's working-copy change
		const before = await repo.head();

		await expect(repo.draft()).rejects.toThrow(/Jujutsu.*`jj`/);
		await expect(repo.commit(staleDraft, "describe the edit")).rejects.toThrow(/Jujutsu.*`jj`/);
		expect(await repo.head()).toBe(before);
	});

	it("commits an inserted statement before a return changed only in the worktree", async () => {
		const repo = await emptyRepo();
		const head = "local function value()\n    return 1\nend\n";
		const foreign = head.replace("return 1", "return 2");
		const insert = (source: string) => source.replace("    return", "    assert(true)\n    return");
		await repo.seed({ "value.luau": head });
		await repo.edit({ "value.luau": foreign }, "Other");
		await repo.edit({ "value.luau": insert(foreign) });

		await repo.commit(await repo.draft(), "test: assert before return");
		expect(await repo.git("show", "HEAD:value.luau")).toBe(insert(head));
		expect(await repo.read("value.luau")).toBe(insert(foreign));

		const replay = await repo.draft();
		expect(replay.selection()).toEqual([]);
		expect(replay.summary()).not.toContain("Review:");
		const remaining = await repo.draft({ caller: "Other" });
		await commitSelection(remaining, { subject: "test: update return" }, {});
		expect(await repo.git("show", "HEAD:value.luau")).toBe(insert(foreign));
		expect(await repo.git("status", "--porcelain")).toBe("");
	});

	it("never selects a second copy of a paragraph already committed during a reorder", async () => {
		const repo = await emptyRepo();
		const contents = (order: string, main = "old", other = "old") =>
			Array.from(order, key => `## ${key}\n\nsame body\n\n\n`).join("") +
			`footer\nmain: ${main}\nseparator\nother: ${other}\n`;
		await repo.seed({ "notes.md": contents("AB") });
		await repo.edit({ "notes.md": contents("BAC") });
		await repo.edit({ "notes.md": contents("BADC", "old", "pending") }, "Other");
		// Another commit takes D alone without touching the working file.
		await Bun.write(repo.at(".git/snapshot"), contents("ABD"));
		const sha = (await repo.git("hash-object", "-w", ".git/snapshot")).trim();
		await repo.git("update-index", "--cacheinfo", `100644,${sha},notes.md`);
		await repo.git("commit", "-qm", "take D");
		await repo.edit({ "notes.md": contents("ABCD", "pending", "pending") });

		const draft = await repo.draft();
		expect(draft.summary()).toContain("review the net change");
		expect(draft.diff()).toContain("+main: pending");
		expect(draft.diff()).not.toContain("+## B");
		await draft.take({ path: "notes.md", units: ["1"] }); // C only, not the other writer's footer
		await repo.commit(draft, "add C");
		expect(await repo.git("show", "HEAD:notes.md")).toBe(contents("ABCD", "pending", "old"));
		expect(await repo.read("notes.md")).toBe(contents("ABCD", "pending", "pending"));
	});

	it("prints a long edited line as one row within the session's column cap while diff still returns the patch", async () => {
		const repo = await emptyRepo();
		// Four changes far apart in one line of some 530 characters.
		const line = (word: string) =>
			`${[0, 1, 2, 3].map(n => `${"prompt history, ".repeat(8)}${word}${n}`).join(" ")}.\n`;
		await repo.seed({ "notes.md": line("old") });
		await repo.edit({ "notes.md": line("new") });
		const session = preludeSession(repo, { settings: Settings.isolated({ "tools.outputMaxColumns": 256 }) });
		const commit = createCommitPrelude(session);
		const call = (parameters: object) => commit.invoke(parameters, { session, toolCallId: "test" });

		const { id } = type({ id: "string" }).assert((await call({ action: "draft" })).details);
		const shown = await call({ action: "diff", draft: id });

		const printed = shown.content.map(block => (block.type === "text" ? block.text : "")).join("");
		const row = printed.split("\n").find(printedLine => printedLine.startsWith("!")) ?? "";
		expect(row.match(/\[-old\d-\]\{\+new\d\+\}/g)).toHaveLength(4);
		expect(Buffer.byteLength(row)).toBeLessThanOrEqual(256);
		expect(shown.details).toEqual({
			patch: `diff --git a/notes.md b/notes.md\n--- a/notes.md\n+++ b/notes.md\n@@ -1,1 +1,1 @@\n-${line("old")}+${line("new")}`,
		});
	});

	it("drafts and commits a new file of a million lines", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "README.md": "seed\n" });
		// One inserted run longer than a spread call can pass as arguments.
		const text = "x\n".repeat(1_000_000);
		await Bun.write(repo.at("big.txt"), text);

		const draft = await repo.draft();
		await draft.take({ path: "big.txt" });
		await repo.commit(draft, "test: big file");

		expect(await repo.git("show", "HEAD:big.txt")).toBe(text);
	});

	it("expires older drafts once the kept drafts hold more file text than the budget, never the newest", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "README.md": "seed\n" });
		// Nine untracked 4 MB text files: reading them into a draft holds 36M characters, over the 32M budget.
		// Unrecorded paths are read on show/take, so show one file per draft to load its text.
		const text = `${"x".repeat(999)}\n`.repeat(4000);
		for (let n = 0; n < 9; n++) await Bun.write(repo.at(`data-${n}.txt`), text);
		const session = preludeSession(repo);
		const commit = createCommitPrelude(session);
		const call = (parameters: object) => commit.invoke(parameters, { session, toolCallId: "test" });
		const draft = async () => type({ id: "string" }).assert((await call({ action: "draft" })).details).id;

		const first = await draft();
		// Reading all nine files into the first draft loads its 36M characters.
		await call({ action: "show", draft: first, path: "data-*.txt" });
		const second = await draft();
		await call({ action: "show", draft: second, path: "data-*.txt" });
		await expect(call({ action: "show", draft: first })).rejects.toThrow(`Draft ${first} expired`);
		await call({ action: "show", draft: second });
	});

	posixOnly("passes active session metadata to commit hooks", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "sample.txt": "before\n" });
		const head = await repo.head();
		await installHook(repo.root, "pre-commit", [
			// oxlint-disable-next-line no-template-curly-in-string -- shell parameter expansion, not a JS template
			'printf \'%s|%s|%s\\n\' "$PI_SESSION_ID" "${PI_SESSION_FILE-<unset>}" "$PI_TOOL_CALL_ID" > "$GIT_DIR/hook-session"',
			'[ "$PI_SESSION_ID" = "session-active" ] || { echo "wrong session: $PI_SESSION_ID" >&2; exit 37; }',
		]);
		await repo.edit({ "sample.txt": "after\n" });

		let sessionId = "session-draft";
		const persistedFile = path.join(repo.artifacts, "draft session.jsonl");
		let sessionFile: string | null = persistedFile;
		const session = preludeSession(repo, { getSessionFile: () => sessionFile, getSessionId: () => sessionId });
		const commit = createCommitPrelude(session);
		const call = (parameters: object, toolCallId: string) => commit.invoke(parameters, { session, toolCallId });
		const { id } = type({ id: "string" }).assert((await call({ action: "draft" }, "draft")).details);
		const submit = (toolCallId: string) =>
			call({ action: "commit", draft: id, subject: "test: hook session" }, toolCallId);
		const observed = Bun.file(repo.at(".git/hook-session"));

		await expect(submit("commit-rejected")).rejects.toThrow("wrong session: session-draft");
		expect(await repo.head()).toBe(head);
		expect(await observed.text()).toBe(`session-draft|${persistedFile}|commit-rejected\n`);

		sessionId = "session-active";
		sessionFile = null;
		await submit("commit-accepted");
		expect(await observed.text()).toBe("session-active||commit-accepted\n");
		expect(await repo.git("show", "HEAD:sample.txt")).toBe("after\n");
	});

	posixOnly("gives every hook git's editor-less env and the shell tool's agent markers", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "sample.txt": "before\n" });
		const names = ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"];
		for (const name of names) {
			await installHook(repo.root, name, [
				`printf '%s|%s|%s|%s|%s\\n' "$0" "$GIT_EDITOR" "$OMPCODE" "$CLAUDECODE" "$PI_SESSION_ID" >> "$GIT_DIR/hook-log"`,
			]);
		}
		await repo.edit({ "sample.txt": "after\n" });
		const session = preludeSession(repo, { getSessionId: () => "session-env" });
		const commit = createCommitPrelude(session);
		const call = (parameters: object) => commit.invoke(parameters, { session, toolCallId: "markers" });
		const { id } = type({ id: "string" }).assert((await call({ action: "draft" })).details);

		await call({ action: "commit", draft: id, subject: "test: hook markers" });

		const lines = (await Bun.file(repo.at(".git/hook-log")).text()).trim().split("\n");
		expect(lines.map(line => `${path.basename(line.split("|")[0])}|${line.split("|").slice(1).join("|")}`)).toEqual(
			names.map(name => `${name}|:|1|1|session-env`),
		);
	});

	describe("gitlinks", () => {
		it("explicitly selects a gitlink SHA with ordinary edits without committing child dirt or other staged work", async () => {
			const repo = await gitlinkWorkspace();
			const { module, before, after } = repo;
			await Bun.write(repo.at("user.txt"), "user staged\n");
			await repo.git("add", "user.txt");
			await repo.edit({ "agent.txt": "agent\n" });
			await Bun.write(path.join(module, "content.txt"), "child dirty\n");
			const childStatus = await git(module, ["status", "--porcelain"]);
			const draft = await repo.draft();

			expect(paths(draft)).toEqual(["agent.txt"]);
			expect(draft.skipped).not.toContain("module");
			expect(await draft.show()).toContain(`${before} → ${after}`);
			await expect(draft.take({ path: "module", units: ["2"] })).rejects.toThrow(/only unit 1/);
			await draft.take({ path: "module", units: ["1"] });
			draft.drop({ path: "module" });
			expect(paths(draft)).toEqual(["agent.txt"]);
			await draft.take({ path: "module" });
			draft.only(["module", "agent.txt"]);
			expect(draft.diff()).toContain(`-Subproject commit ${before}\n+Subproject commit ${after}\n`);
			const outcome = await repo.commit(draft, "fix: update module and agent");

			expect(outcome.paths.sort()).toEqual(["agent.txt", "module"]);
			expect(outcome.indexNotes).toEqual([]);
			expect(await repo.git("ls-tree", "HEAD", "module")).toBe(`160000 commit ${after}\tmodule\n`);
			expect(await repo.git("show", "HEAD:agent.txt")).toBe("agent\n");
			expect(await repo.git("show", "HEAD:user.txt")).toBe("original\n");
			expect(await repo.git("diff", "--cached", "--name-only")).toBe("user.txt\n");
			expect(await git(module, ["status", "--porcelain"])).toBe(childStatus);
			expect(await Bun.file(path.join(module, "content.txt")).text()).toBe("child dirty\n");
		});

		it("does not offer a gitlink update when only files inside the child are dirty", async () => {
			const repo = await gitlinkWorkspace();
			await git(repo.module, ["checkout", "-q", repo.before]);
			await Bun.write(path.join(repo.module, "content.txt"), "dirty\n");
			const draft = await repo.draft();
			expect(draft.paths).not.toContain("module");
			expect(draft.selection()).toEqual([]);
		});

		it.each([
			{ name: "a changed child HEAD", error: /submodule HEAD changed.*new draft/ },
			{ name: "a conflicting superproject commit", error: /HEAD moved.*module.*new draft/ },
		])("rejects $name after drafting without changing the parent HEAD or index", async ({ name, error }) => {
			const repo = await gitlinkWorkspace();
			const draft = await repo.draft();
			await draft.take({ path: "module" });
			if (name === "a changed child HEAD") {
				await git(repo.module, ["checkout", "-q", repo.later]);
			} else {
				await repo.git("update-index", "--cacheinfo", `160000,${repo.later},module`);
				await repo.git("commit", "-qm", "other pointer");
			}
			const head = await repo.head();
			const index = await repo.git("ls-files", "--stage");

			await expect(repo.commit(draft, "fix: stale")).rejects.toThrow(error);
			expect(await repo.head()).toBe(head);
			expect(await repo.git("ls-files", "--stage")).toBe(index);
		});

		it("preserves a different staged gitlink while committing the selected worktree SHA", async () => {
			const repo = await gitlinkWorkspace();
			await repo.git("update-index", "--cacheinfo", `160000,${repo.later},module`);
			const draft = await repo.draft();
			await draft.take({ path: "module" });
			const outcome = await repo.commit(draft, "fix: selected pointer");
			expect((await repo.git("rev-parse", "HEAD:module")).trim()).toBe(repo.after);
			expect(await repo.git("ls-files", "--stage", "module")).toBe(`160000 ${repo.later} 0\tmodule\n`);
			expect(outcome.indexNotes).toEqual([expect.stringContaining("someone else's staged changes")]);
		});

		it.each(["uninitialized", "deleted", "file"])(
			"skips an unsupported %s gitlink checkout while still drafting ordinary edits",
			async state => {
				const repo = await gitlinkWorkspace();
				await fs.rm(repo.module, { recursive: true });
				if (state === "uninitialized") await fs.mkdir(repo.module);
				if (state === "file") await Bun.write(repo.module, "not a checkout\n");
				await repo.edit({ "agent.txt": "agent\n" });
				const draft = await repo.draft();
				expect(draft.paths).not.toContain("module");
				expect(paths(draft)).toEqual(["agent.txt"]);
			},
		);
	});

	it("commits the agent tree's lines and leaves the user's staged and unstaged work alone", async () => {
		const repo = await sharedWorkspace();
		const outcome = await repo.commit(await repo.draft(), {
			subject: "fix(parser): added parse",
			body: ["- Added the parser."],
			fixes: 7,
		});

		expect(outcome.parent).toBe(repo.head);
		expect(outcome.paths.sort()).toEqual(["CHANGELOG.md", "a.ts", "parser.ts"]);
		expect(await repo.git("show", "HEAD:CHANGELOG.md")).toBe(
			CHANGELOG.replace("### Fixed\n\n", "### Fixed\n\n- Fixed /commit\n"),
		);
		expect(await repo.git("show", "HEAD:b.ts")).toBe("export const b = 1;\n");
		expect(await repo.git("log", "-1", "--format=%B")).toBe(
			"fix(parser): added parse\n\n- Added the parser.\n\nFixes #7\n\n",
		);
		// The user's staged fix is still exactly what is staged; the worktree keeps only the user's lines as changes.
		expect(await repo.git("diff", "--cached", "--name-only")).toBe("b.ts\n");
		expect(await repo.git("diff", "--name-only")).toBe("CHANGELOG.md\n");
		expect(await repo.read("CHANGELOG.md")).toContain("- Fixed the theme flicker");
	});

	it("commits only one subagent's changes when scoped to it", async () => {
		const repo = await sharedWorkspace();
		const outcome = await repo.commit(await repo.draft({ agents: "ParserFix" }), "feat: added parser");
		expect(outcome.paths).toEqual(["parser.ts"]);
		expect((await repo.git("show", "--name-only", "--format=", "HEAD")).trim()).toBe("parser.ts");
	});

	it("leaves the shared index clean after committing a staged git mv with an edit (#20298)", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "a.txt": "one\ntwo\nthree\n" });
		await fs.mkdir(repo.at("dir"));
		await repo.git("mv", "a.txt", "dir/a.txt");
		// The agent edits the moved file, as an `edit` tool would.
		const after = "one\ntwo, edited after git mv\nthree\n";
		await repo.write("Main", undefined, "dir/a.txt", after);
		await repo.journal.flush();

		const draft = await repo.draft();
		await draft.take({ path: "**" });
		const outcome = await repo.commit(draft, "refactor: moved a.txt into dir");

		expect(outcome.indexNotes).toEqual([]);
		expect(await repo.git("status", "--short")).toBe("");
		expect(await repo.git("show", "HEAD:dir/a.txt")).toBe(after);
	});

	it("deletes a git mv's old path that a symlink to the new location now covers (#23214)", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "a/skills/X/SKILL.md": "hi\n" });
		await fs.mkdir(repo.at(".agents/skills"), { recursive: true });
		await repo.git("mv", "a/skills/X", ".agents/skills/X");
		await fs.symlink("../../.agents/skills/X", repo.at("a/skills/X"));

		// Reading through the link finds SKILL.md, but git sees it deleted.
		const linkOnly = await repo.draft();
		await linkOnly.take({ path: "a/skills/X" });
		await expect(repo.commit(linkOnly, "refactor: linked skills")).rejects.toThrow(
			"'a/skills/X' appears as both a file and as a directory",
		);

		const draft = await repo.draft();
		await draft.take({ path: ".agents/skills/X/SKILL.md" });
		await draft.take({ path: "a/skills/X" });
		await draft.take({ path: "a/skills/X/SKILL.md" });
		await repo.commit(draft, "refactor: moved skills");

		expect(await repo.git("ls-tree", "-r", "--format=%(objectmode) %(path)", "HEAD")).toBe(
			"100644 .agents/skills/X/SKILL.md\n120000 a/skills/X\n",
		);
		// The target is stored in git's form, `/`-separated even where the OS reports `\`.
		expect(await repo.git("cat-file", "blob", "HEAD:a/skills/X")).toBe("../../.agents/skills/X");
		expect(await repo.git("fsck", "--no-progress")).toBe("");
	});

	it("syncs the shared index once another git process lets go of its lock", async () => {
		const repo = await sharedWorkspace();
		// A real `index.lock` the native index writer refuses to take: only a real delay releases it mid-commit.
		const lock = repo.at(".git/index.lock");
		await Bun.write(lock, "");
		const released = Bun.sleep(250).then(() => fs.rm(lock));

		const outcome = await repo.commit(await repo.draft(), "fix: locked");
		await released;

		expect(outcome.indexNotes).toEqual([]);
		expect(await repo.git("diff", "--cached", "--name-only")).toBe("b.ts\n");
	});

	it("does not advance HEAD or stage a reversal when the shared index stays locked", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "agent.txt": "before\n", "other.txt": "before\n", "delete.txt": "delete me\n" });
		const head = await repo.head();
		await Bun.write(repo.at("other.txt"), "staged by someone else\n");
		await repo.git("add", "other.txt");
		const staged = await repo.git("diff", "--cached");
		await repo.write("Main", undefined, "agent.txt", "after\n");
		await fs.rm(repo.at("delete.txt"));
		repo.journal.recordChange({
			agent: "Main",
			tool: "edit",
			path: repo.at("delete.txt"),
			before: "delete me\n",
			after: null,
		});
		await repo.journal.flush();
		const draft = await repo.draft();

		const lock = repo.at(".git/index.lock");
		await Bun.write(lock, "");
		try {
			await expect(repo.commit(draft, "fix: locked")).rejects.toThrow("shared index");
			expect(await repo.git("diff", "--cached")).toBe(staged);
			expect(await repo.head()).toBe(head);
			expect(await Bun.file(lock).exists()).toBe(true);
		} finally {
			await fs.rm(lock);
		}
		const fresh = await repo.draft();
		expect(fresh.staged).toEqual(["other.txt"]);
		expect(paths(fresh).sort()).toEqual(["agent.txt", "delete.txt"]);
		await repo.commit(fresh, "fix: retry");
		expect(await repo.git("ls-tree", "--name-only", "HEAD")).toBe("agent.txt\nother.txt\n");
		expect(await repo.git("show", "HEAD:agent.txt")).toBe("after\n");
		expect(await repo.git("diff", "--cached")).toBe(staged);
	}, 60_000);

	posixOnly("runs hooks without reporting sparse-checkout paths as unstaged deletions", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "kept/inside": "before\n", "away/deep/outside": "outside\n", "away/other": "other\n" });
		await repo.git("sparse-checkout", "init", "--cone", "--sparse-index");
		await repo.git("sparse-checkout", "set", "kept");
		const sorted = async (...args: string[]) => (await repo.git(...args)).trim().split("\n").sort();

		// The shared index collapses the excluded subtree to one `away/` entry; the cached diff must expand it.
		expect(await sorted("ls-files", "--sparse")).toEqual(["away/", "kept/inside"]);
		expect(await vcs.git(repo.root)?.changedFiles({ cached: true })).toEqual([]);
		const hook = repo.at(".git/hooks/pre-commit");
		await Bun.write(
			hook,
			[
				"#!/bin/sh",
				"set -e",
				'[ -z "$(git diff --name-only)" ]',
				"git add kept/inside",
				"git sparse-checkout reapply --sparse-index",
				'git ls-files --sparse > "$GIT_DIR/omp-hook-sparse.txt"',
			].join("\n") + "\n",
		);
		await fs.chmod(hook, 0o755);

		await repo.edit({ "kept/inside": "after\n" });
		await repo.commit(await repo.draft(), "fix: sparse commit");

		// The hook really did hand write_index_tree a collapsed `away/` directory entry.
		expect((await repo.read(".git/omp-hook-sparse.txt")).trim().split("\n").sort()).toEqual(["away/", "kept/inside"]);
		expect(await repo.git("show", "HEAD:kept/inside")).toBe("after\n");
		expect(await sorted("ls-tree", "-r", "--name-only", "HEAD")).toEqual([
			"away/deep/outside",
			"away/other",
			"kept/inside",
		]);
		expect(await repo.git("show", "HEAD:away/deep/outside")).toBe("outside\n");
		await repo.git("fsck", "--strict");
	});

	posixOnly("syncs the shared index to what a formatting pre-commit hook committed", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "fixture.txt": "let value = 0\n", "other.txt": "other\n" });
		await Bun.write(repo.at("other.txt"), "staged by the user\n");
		await repo.git("add", "other.txt");
		// Formats the file in place and stages the result into the index the hook was handed.
		await installHook(repo.root, "pre-commit", [
			"set -eu",
			"sed 's/value=/value = /' fixture.txt > fixture.tmp",
			"mv fixture.tmp fixture.txt",
			"blob=$(git hash-object -w fixture.txt)",
			'git update-index --cacheinfo "100644,$blob,fixture.txt"',
		]);

		for (const value of [1, 2]) {
			await repo.edit({ "fixture.txt": `let value=${value}\n` });
			const outcome = await repo.commit(await repo.draft(), `fix: set value ${value}`);

			const formatted = `let value = ${value}\n`;
			expect(outcome.indexNotes).toEqual([]);
			expect(await repo.git("show", "HEAD:fixture.txt")).toBe(formatted);
			expect(await repo.git("show", ":fixture.txt")).toBe(formatted);
			expect(await repo.read("fixture.txt")).toBe(formatted);
			// The user's staged work is neither committed nor unstaged.
			expect(await repo.git("status", "--porcelain")).toBe("M  other.txt\n");
		}
	});

	it("commits modes, executable deletions, symlinks, BOMs, and non-UTF-8 files exactly as in the worktree", async () => {
		const repo = await emptyRepo();
		const latin1 = (text: string) => Buffer.from(text, "latin1");
		await Bun.write(repo.at("run.sh"), "#!/bin/sh\necho run\n");
		await Bun.write(repo.at("tool.sh"), "#!/bin/sh\necho tool\n");
		await fs.chmod(repo.at("run.sh"), 0o755);
		await fs.chmod(repo.at("tool.sh"), 0o755);
		await repo.seed({ "plain.txt": "plain\n", "latin1.txt": latin1("caf\xe9\n"), "bom.ass": "placeholder\n" });

		await fs.chmod(repo.at("run.sh"), 0o644);
		await fs.rm(repo.at("tool.sh"));
		await repo.write("Main", undefined, "plain.txt", "plain\nmore\n");
		await fs.chmod(repo.at("plain.txt"), 0o755);
		await Bun.write(repo.at("latin1.txt"), latin1("caf\xe9\nna\xefve\n"));
		await Bun.write(repo.at("bom.ass"), "\uFEFF[Script Info]\r\nTitle: d\r\n");
		await fs.symlink("plain.txt", repo.at("link"));
		await repo.journal.flush();

		const draft = await repo.draft();
		await draft.take({ path: "**" });
		await repo.commit(draft, "chore: committed everything");

		// The commit is exactly git's own snapshot of the worktree on top of the seed, as `git add -A` records it.
		const oracleIndex = { GIT_INDEX_FILE: repo.at(".git/oracle-index") };
		await git(repo.root, ["read-tree", "HEAD~1"], oracleIndex);
		await git(repo.root, ["add", "-A"], oracleIndex);
		expect(await repo.git("rev-parse", "HEAD^{tree}")).toBe(await git(repo.root, ["write-tree"], oracleIndex));
		expect(await repo.git("status", "--porcelain")).toBe("");

		// The fixture really exercised each case: otherwise the snapshot comparison passes vacuously.
		const modes = Object.fromEntries(
			(await repo.git("ls-tree", "HEAD"))
				.trim()
				.split("\n")
				.map(line => {
					const [meta, file] = line.split("\t");
					return [file, meta.split(" ")[0]];
				}),
		);
		expect(modes).toEqual(expect.objectContaining({ "bom.ass": "100644", "latin1.txt": "100644", link: "120000" }));
		expect(modes).not.toHaveProperty("tool.sh");
		// Git records executable bits only with core.fileMode, which `git init` turns off on NTFS.
		const tracksExecBit = await repo.git("config", "--type=bool", "--default=true", "--get", "core.filemode");
		if (tracksExecBit.trim() === "true") {
			expect(modes).toEqual(expect.objectContaining({ "plain.txt": "100755", "run.sh": "100644" }));
		}
	});

	it("keeps HEAD's file modes without core.fileMode, as git does on Windows", async () => {
		const repo = await emptyRepo();
		await repo.git("config", "core.fileMode", "false");
		await repo.seed({ "run.sh": "#!/bin/sh\necho one\n", "plain.txt": "plain\n" });
		await repo.git("update-index", "--chmod=+x", "run.sh");
		await repo.git("commit", "-qm", "make run.sh executable");

		// The worktree's executable bits disagree with HEAD on every path; git ignores them all.
		await repo.write("Main", undefined, "run.sh", "#!/bin/sh\necho two\n");
		await fs.chmod(repo.at("run.sh"), 0o644);
		await repo.write("Main", undefined, "plain.txt", "plain\nmore\n");
		await fs.chmod(repo.at("plain.txt"), 0o755);
		await repo.write("Main", undefined, "new.sh", "#!/bin/sh\n");
		await fs.chmod(repo.at("new.sh"), 0o755);
		await repo.journal.flush();

		const draft = await repo.draft();
		expect(draft.summary()).not.toMatch(/mode \d+ →/);
		await repo.commit(draft, "fix: text-only edits");

		const oracleIndex = { GIT_INDEX_FILE: repo.at(".git/oracle-index") };
		await git(repo.root, ["read-tree", "HEAD~1"], oracleIndex);
		await git(repo.root, ["add", "-A"], oracleIndex);
		expect(await repo.git("rev-parse", "HEAD^{tree}")).toBe(await git(repo.root, ["write-tree"], oracleIndex));
		expect(await repo.git("ls-tree", "HEAD")).toMatch(
			/^100644 .*\tnew\.sh\n100644 .*\tplain\.txt\n100755 .*\trun\.sh\n$/,
		);
	});

	it("keeps a link checked out as a plain file without core.symlinks, as git add does", async () => {
		const repo = await emptyRepo();
		await repo.git("config", "core.fileMode", "false");
		await repo.git("config", "core.symlinks", "false");
		await repo.seed({ "AGENTS.md": "# Agents\n" });
		await Bun.write(repo.at(".git/link-target"), "AGENTS.md");
		const target = (await repo.git("hash-object", "-w", ".git/link-target")).trim();
		await repo.git("update-index", "--add", "--cacheinfo", `120000,${target},CLAUDE.md`);
		await repo.git("commit", "-qm", "link CLAUDE.md");
		await repo.git("checkout", "--", "CLAUDE.md");
		expect((await fs.lstat(repo.at("CLAUDE.md"))).isFile()).toBe(true);

		await repo.edit({ "CLAUDE.md": "docs/AGENTS.md" });
		const draft = await repo.draft();
		await draft.take({ path: "CLAUDE.md" });
		await repo.commit(draft, "docs: retargeted CLAUDE.md");

		const oracleIndex = { GIT_INDEX_FILE: repo.at(".git/oracle-index") };
		await git(repo.root, ["read-tree", "HEAD~1"], oracleIndex);
		await git(repo.root, ["add", "-A"], oracleIndex);
		expect(await repo.git("rev-parse", "HEAD^{tree}")).toBe(await git(repo.root, ["write-tree"], oracleIndex));
		expect(await repo.git("ls-tree", "HEAD", "CLAUDE.md")).toMatch(/^120000 /);
		expect(await repo.git("cat-file", "-p", "HEAD:CLAUDE.md")).toBe("docs/AGENTS.md");
	});

	it("makes the first commit of a repository without commits", async () => {
		const repo = await emptyRepo();
		await repo.edit({ "first.txt": "first\n", "second.txt": "second\n" });

		const draft = await repo.draft();
		expect(draft.summary()).toContain("✓ first.txt  +1  [Main]");
		const report = draft.only(["first.txt", "docs/**", "missing.txt"]);
		expect(report).toContain("Deselected 1 path(s)");
		expect(report).toContain("Unmatched: docs/**, missing.txt");
		expect(paths(draft)).toEqual(["first.txt"]);
		const outcome = await repo.commit(draft, "feat: first");

		expect(outcome.parent).toBeNull();
		expect(await repo.git("rev-list", "--count", "HEAD")).toBe("1\n");
		expect(await repo.git("ls-tree", "--name-only", "HEAD")).toBe("first.txt\n");
		expect(await repo.git("status", "--porcelain")).toBe("?? second.txt\n");
	});

	it("lists deselected agent edits separately from unrecorded paths", async () => {
		const repo = await emptyRepo();
		await Bun.write(repo.at("unrecorded.txt"), "outside the journal\n");
		await repo.edit({ "first.txt": "first\n", "second.txt": "second\n" });

		const draft = await repo.draft({ agents: "self" });
		expect(draft.summary()).toContain("✓ second.txt  +1  [Main]");
		draft.only(["first.txt"]);

		const [beforeUnrecorded, unrecorded] = draft.summary().split("\nUnrecorded:");
		expect(beforeUnrecorded).toContain("Left out: 1 path(s)");
		expect(beforeUnrecorded).toContain("take(path) to select");
		expect(beforeUnrecorded).toContain("  · second.txt  +1  [Main]");
		expect(unrecorded).toContain("1 path(s)");
		expect(unrecorded).toContain("  · unrecorded.txt  new, 20B");
		expect(unrecorded).not.toContain("second.txt");
	});

	it("shows mixed ownership and unit selection for a deselected path", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "mixed.txt": "base\n" });
		await repo.write("Main", undefined, "mixed.txt", "base\nagent line\n");
		await Bun.write(repo.at("mixed.txt"), "base\nagent line\nmanual line\n");
		await repo.journal.flush();

		const draft = await repo.draft({ agents: "self" });
		draft.drop({ path: "mixed.txt" });
		const summary = draft.summary();
		expect(summary).toContain("  · mixed.txt  +1 of +2; also: unrecorded  [Main]");
		expect(summary).toContain("show(path)");
		expect(summary).toContain("take(path, units)");
		expect(summary).not.toContain("take()");

		const unit = (await draft.show("mixed.txt")).match(/^ {2}(\d+[a-z]+) · Main$/m)?.[1];
		if (!unit) throw new Error("Expected show() to list Main's deselected unit");
		await draft.take({ path: "mixed.txt", units: [unit] });
		expect(draft.diff()).toContain("+agent line");
		expect(draft.diff()).not.toContain("manual line");
	});

	it("keeps review hunks distinct from deselected agent lines on a mixed path", async () => {
		const repo = await emptyRepo();
		const context = Array.from({ length: 12 }, (_, index) => `line ${index}\n`).join("");
		await repo.seed({ "mixed.txt": `start\n${context}` });
		await Bun.write(repo.at("mixed.txt"), `start\npre-existing line\n${context}`);
		await repo.write("Other", undefined, "mixed.txt", `start\npre-existing line\noutside scope\n${context}`);
		const owned = `start\npre-existing line\noutside scope\nagent line\n${context}`;
		await repo.write("Main", undefined, "mixed.txt", `${owned}format me\n`);
		await Bun.write(repo.at("mixed.txt"), `${owned}formatted\n`);
		await repo.edit({ "whole.txt": "whole\n" });

		const draft = await repo.draft({ agents: "self" });
		draft.drop({ path: "mixed.txt" });
		draft.drop({ path: "whole.txt" });
		const summary = draft.summary();
		expect(summary).toContain("  ? mixed.txt  hunk");
		const row = summary.split("\n").find(line => line.startsWith("  · mixed.txt  "));
		for (const part of ["+1 of +4", "pre-existing", "Other", "unrecorded (review)"]) expect(row).toContain(part);
		expect(summary).toContain("take(path) for paths without other edits");
		expect(summary).toContain("for mixed paths, show(path) then take(path, units)");
	});

	it("rejects unmatched only, take, drop, and show targets without changing the selection", async () => {
		const repo = await emptyRepo();
		await repo.edit({ "first.txt": "first\n", "second.txt": "second\n" });

		const draft = await repo.draft();
		draft.drop({ path: "second.txt" });
		const selected = draft.selection();
		expect(paths(draft)).toEqual(["first.txt"]);
		expect(() => draft.only(["missing.txt", "docs/**"])).toThrow(
			/No changed path matches .*missing\.txt.*docs\/\*\*/,
		);
		for (const target of ["missing.txt", "docs/**"]) {
			await expect(draft.take({ path: target })).rejects.toThrow(/No changed path matches/);
			expect(() => draft.drop({ path: target })).toThrow(/No changed path matches/);
			await expect(draft.show(target)).rejects.toThrow(/No changed path matches/);
		}
		expect(draft.selection()).toEqual(selected);
	});

	it("reports zero lines for a grep take or drop that changes nothing when text files are in scope", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "a.txt": "one\n" });
		await repo.edit({ "a.txt": "one\ntwo\n" });
		const draft = await repo.draft();

		expect(await draft.take({ grep: "two" })).toBe("Selected 0 change line(s).");
		expect(draft.drop({ grep: "two" })).toBe("Deselected 1 change line(s).");
		expect(draft.drop({ grep: "two" })).toBe("Deselected 0 change line(s).");
		expect(await draft.take({ grep: "two" })).toBe("Selected 1 change line(s).");
		expect(await draft.take({ grep: "two" })).toBe("Selected 0 change line(s).");
		const selected = draft.selection();
		expect(await draft.take({ grep: "no such line" })).toBe("Selected 0 change line(s).");
		expect(draft.selection()).toEqual(selected);
	});

	it("runs the rest of an eval cell after a repeated grep take and drop", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "a.txt": "one\n" });
		await repo.edit({ "a.txt": "one\ntwo\n" });
		const session = preludeSession(repo);
		const prelude = createCommitPrelude(session);
		session.getEvalPreludes = () => [prelude];
		const code = [
			"const d = await commit.draft({ silent: true });",
			'await d.take({ grep: "two" });',
			'await d.drop({ grep: "two" });',
			'await d.drop({ grep: "two" });',
			'print("reached the end");',
		].join("\n");

		const result = await executeJs(code, { cwd: repo.root, sessionId: crypto.randomUUID(), session });

		expect(result.output).toContain("reached the end");
		expect(result.exitCode).toBe(0);
	});

	it("refuses a grep take when the only change is a whole-file one", async () => {
		const repo = await emptyRepo();
		await Bun.write(repo.at("blob.bin"), new Uint8Array([0, 1, 2, 3]));
		const draft = await repo.draft();

		await expect(draft.take({ grep: "anything" })).rejects.toThrow(/No change line matches/);
		expect(draft.selection()).toEqual([]);
	});

	it("reports zero lines for a grep drop while the only change is an unread unrecorded path", async () => {
		const repo = await emptyRepo();
		await Bun.write(repo.at("notes.txt"), "marker\n");
		const draft = await repo.draft();

		expect(draft.drop({ grep: "marker" })).toBe("Deselected 0 change line(s).");
		expect(draft.selection()).toEqual([]);
	});

	it("takes an unrecorded tracked path whole, as the Unrecorded hint advises", async () => {
		// A formatter or generator the agent ran rewrote a.txt outside the journal.
		const repo = await emptyRepo();
		await repo.seed({ "a.txt": "line 1\nline 2\n" });
		await Bun.write(repo.at("a.txt"), "line 1 formatted\nline 2\n");

		const draft = await repo.draft();
		await draft.take({ path: "a.txt" });
		expect(draft.diff()).toContain("+line 1 formatted\n");
	});

	// `[id].txt` names one file exactly, so it is not a glob and the bare take refuses as for `a.txt`.
	it.each([
		{ file: "a.txt", owner: "pre-existing" },
		{ file: "[id].txt", owner: "pre-existing" },
		{ file: "a.txt", owner: "Other" },
	])(
		"refuses a bare take of $file that would add $owner lines, but not grep or glob takes (#20036)",
		async ({ file, owner }) => {
			const original = Array.from({ length: 10 }, (_, i) => `line ${i + 1}\n`).join("");
			const foreign = original.replace("line 1\n", "other session\n");
			const repo = await emptyRepo();
			await repo.seed({ [file]: original });
			if (owner === "Other") await repo.write("Other", undefined, file, foreign);
			else await Bun.write(repo.at(file), foreign);
			await repo.edit({ [file]: foreign.replace("line 10\n", "main session\n") });

			const draft = await repo.draft();
			const selected = draft.selection();
			await expect(draft.take({ path: file })).rejects.toThrow(
				new RegExp(`take\\(\\) without units would add lines that are not yours: .*${owner}`),
			);
			expect(draft.selection()).toEqual(selected);
			draft.drop({ path: file });
			await draft.take({ path: file, grep: "other session" });
			expect(draft.diff()).toContain("-line 1\n+other session\n");
			expect(draft.diff()).not.toContain("main session");
			await draft.take({ path: "**" });
			expect(draft.diff()).toContain("-line 10\n+main session\n");
		},
	);

	it("attributes edits journaled through a symlinked directory", async () => {
		const repo = await emptyRepo();
		const alias = trackTempPath(`${repo.root}-alias`);
		await fs.symlink(repo.root, alias);
		const file = path.join(alias, "notes.md");
		await Bun.write(file, "hello\n");
		repo.journal.recordChange({ agent: "Main", tool: "write", path: file, before: null, after: "hello\n" });
		await repo.journal.flush();

		expect((await repo.draft()).summary()).toContain("✓ notes.md  +1  [Main]");
	});

	it("lists what no edit tool changed as unrecorded and commits it once taken", async () => {
		const repo = await emptyRepo();
		const files: Record<string, string> = {};
		for (const file of ["gone.ts", "old.ts", "generated.ts", "user.ts"])
			files[file] = `export const file = "${file}";\n`;
		await repo.seed(files);
		await repo.write("Main", undefined, "own.ts", "export const own = true;\n");
		// What the agent's commands did, none of it through an edit tool, and the user's own edit.
		await fs.rm(repo.at("gone.ts"));
		await fs.rename(repo.at("old.ts"), repo.at("new.ts"));
		await Bun.write(repo.at("generated.ts"), "export const generated = true;\n");
		await Bun.write(repo.at("user.ts"), "export const user = true;\n");
		await repo.journal.flush();

		const draft = await repo.draft();
		const summary = draft.summary();
		expect(paths(draft)).toEqual(["own.ts"]);
		expect(summary).not.toContain("Review:");
		expect(summary).toContain("Unrecorded: 5 path(s)");
		const unrecorded = ["generated.ts", "gone.ts", "new.ts", "old.ts", "user.ts"];
		expect(summary.split("\n").flatMap(line => line.match(/^ {2}· (\S+) {2}/)?.slice(1) ?? [])).toEqual(unrecorded);

		for (const file of unrecorded.slice(0, 4)) await draft.take({ path: file });
		await repo.commit(draft, "refactor: moved files");
		expect(await repo.git("ls-tree", "-r", "--name-only", "HEAD")).toBe("generated.ts\nnew.ts\nown.ts\nuser.ts\n");
		expect(await repo.git("show", "HEAD:generated.ts")).toBe("export const generated = true;\n");
		expect(await repo.git("status", "--porcelain")).toBe(" M user.ts\n");
	});

	it("holds a formatter's rewrite of the agent's lines for review and commits it once taken", async () => {
		const repo = await emptyRepo();
		const head = "fn a() {}\n\nfn keep() {}\n\nfn user() {}\n";
		await repo.seed({ "lib.rs": head });
		const edited = head.replace("fn a() {}", "fn a() { let  x=1; }");
		await repo.write("Main", undefined, "lib.rs", edited);
		// A formatter the agent ran reflows its line; the user changes another function.
		const formatted = edited.replace("fn a() { let  x=1; }", "fn a() {\n    let x = 1;\n}");
		const work = formatted.replace("fn user() {}", "fn user() { todo!() }");
		await Bun.write(repo.at("lib.rs"), work);
		await repo.journal.flush();

		const draft = await repo.draft();
		expect(draft.selection()).toEqual([]);
		expect(draft.summary()).toContain(
			"? lib.rs  hunk 1: in-scope lines rewritten afterwards by an unrecorded change",
		);
		expect(draft.summary()).toContain('show("lib.rs") lists unit ids; take("lib.rs", units)');
		expect(await draft.show()).toContain("+    let x = 1;");

		await draft.take({ path: "lib.rs", units: ["1"] });
		await repo.commit(draft, "feat: a");
		expect(await repo.git("show", "HEAD:lib.rs")).toBe(formatted);
		expect(await repo.read("lib.rs")).toBe(work);
	});

	it("asks for review of a file whose recorded edits cannot be replayed", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "data.txt": "one\n" });
		// Content with a NUL is not stored: the record names its editor but replays nothing.
		await repo.write("Main", undefined, "data.txt", "one\0two\n");
		await Bun.write(repo.at("data.txt"), "one\ntwo\n");
		await repo.journal.flush();

		const draft = await repo.draft();
		expect(draft.selection()).toEqual([]);
		expect(draft.summary()).toContain("? data.txt  +1; edited by Main, but the edit record cannot be replayed");
		expect(await draft.show()).toContain("+two");
	});

	it("refuses to commit on a HEAD that moved onto the same lines", async () => {
		const repo = await sharedWorkspace();
		const draft = await repo.draft({ agents: "self" });
		// Someone else commits a conflicting a.ts meanwhile.
		await repo.git("commit", "-q", "-m", "other", "--only", "b.ts");
		await Bun.write(repo.at("a.ts"), "export const a = 3;\n");
		await repo.git("commit", "-q", "-m", "conflict", "--only", "a.ts");

		await expect(repo.commit(draft, "fix: a")).rejects.toThrow(/HEAD moved .* changed a\.ts/);
	});

	posixOnly("retries the commit when a hook moves HEAD after the expected-HEAD check", async () => {
		const repo = await sharedWorkspace();
		const draft = await repo.draft();
		// A concurrent commit carrying the seed's tree, made without touching the worktree or index.
		const moved = (await repo.git("commit-tree", `${repo.head}^{tree}`, "-p", repo.head, "-m", "concurrent")).trim();
		// `commit-msg` runs after the expected-HEAD check and before the swap that updates HEAD.
		await installHook(repo.root, "commit-msg", [`git update-ref refs/heads/main ${moved}`]);

		const outcome = await repo.commit(draft, "fix(parser): added parse");

		// The lost swap is retried on the new HEAD instead of failing the commit.
		expect(outcome.parent).toBe(moved);
		expect((await repo.git("rev-parse", "HEAD~1")).trim()).toBe(moved);
		expect(await repo.git("show", "HEAD:a.ts")).toBe("export const a = 2;\n");
	});

	describe("refusals during unfinished git operations", () => {
		/** `base` on main, a conflicting `side` branch, and a conflicting commit back on main. */
		async function divergedRepo() {
			const repo = await emptyRepo();
			await repo.seed({ "conflict.txt": "base\n" }, "base");
			await repo.git("checkout", "-qb", "side");
			await repo.seed({ "conflict.txt": "side\n" }, "side");
			const patch = await repo.git("format-patch", "--stdout", "-1");
			await repo.git("checkout", "-q", "main");
			await repo.seed({ "conflict.txt": "main\n" }, "main");
			return { ...repo, patch };
		}

		/** Asserts committing in `root` fails with `error` and leaves HEAD, index, and git-dir state untouched. */
		async function expectRefused(journal: ChangeJournal, root: string, error: RegExp): Promise<void> {
			const gitDir = (await git(root, ["rev-parse", "--absolute-git-dir"])).trim();
			const state = await fs.readdir(gitDir);
			const head = await git(root, ["rev-parse", "HEAD"]);
			const index = await git(root, ["ls-files", "--stage"]);
			const file = path.join(root, "agent.txt");
			await Bun.write(file, "agent\n");
			journal.recordChange({ agent: "Main", tool: "write", path: file, before: null, after: "agent\n" });
			await journal.flush();

			const draft = await createDraft({ cwd: root, journal, caller: "Main" });
			const committing = commitSelection(draft, { subject: "fix: agent" }, {});
			await expect(committing).rejects.toThrow(error);
			expect(await git(root, ["rev-parse", "HEAD"])).toBe(head);
			expect(await git(root, ["ls-files", "--stage"])).toBe(index);
			expect(await fs.readdir(gitDir)).toEqual(state);
		}

		it("refuses to commit during a merge in a linked worktree", async () => {
			const repo = await emptyRepo();
			await repo.seed({ "base.txt": "base\n" }, "base");
			await repo.git("checkout", "-qb", "side");
			await repo.seed({ "side.txt": "side\n" }, "side");
			await repo.git("checkout", "-q", "main");
			await repo.seed({ "main.txt": "main\n" }, "main");
			const root = trackTempPath(`${repo.root}-linked`);
			await repo.git("worktree", "add", "-q", "-b", "topic", root, "main");
			await git(root, ["merge", "--no-commit", "--no-ff", "side"]);
			await expectRefused(repo.journal, root, /merge is in progress; finish or abort.*git commit/);
			expect(await git(root, ["rev-list", "--count", "HEAD"])).toBe("2\n");
		});

		it.each([
			{ operation: "cherry-pick", args: ["cherry-pick", "--no-edit", "side"], marker: "CHERRY_PICK_HEAD" },
			{ operation: "revert", args: ["revert", "--no-edit", "side"], marker: "REVERT_HEAD" },
			{ operation: "rebase", args: ["rebase", "--merge", "side"], marker: "rebase-merge" },
			{ operation: "rebase", args: ["rebase", "--apply", "side"], marker: "rebase-apply" },
			{ operation: "git am", args: ["am", "--3way", ".git/side.patch"], marker: "rebase-apply" },
		])("refuses to commit during $operation ($marker)", async ({ operation, args, marker }) => {
			const repo = await divergedRepo();
			await Bun.write(repo.at(".git/side.patch"), repo.patch);
			await expect(repo.git(...args)).rejects.toThrow(operation === "git am" ? /failed \(128\)/ : /failed \(1\)/);
			expect(await fs.readdir(repo.at(".git"))).toContain(marker);
			await expectRefused(
				repo.journal,
				repo.root,
				new RegExp(`${operation} is in progress; finish or abort.*git commit`),
			);
		});

		it("refuses an unmerged index without state files when stash pop conflicts after drafting", async () => {
			const repo = await emptyRepo();
			await repo.seed({ "conflict.txt": "base\n" }, "base");
			await Bun.write(repo.at("conflict.txt"), "stashed\n");
			await repo.git("stash", "push", "-m", "stashed");
			await repo.seed({ "conflict.txt": "main\n" }, "main");
			await repo.edit({ "agent.txt": "agent\n" });
			const draft = await repo.draft();
			await expect(repo.git("stash", "pop")).rejects.toThrow(/failed \(1\)/);
			const state = await fs.readdir(repo.at(".git"));
			for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"]) {
				expect(state).not.toContain(marker);
			}
			const head = await repo.head();
			const index = await repo.git("ls-files", "--stage");
			expect(await repo.git("ls-files", "--unmerged")).toContain("conflict.txt");
			const conflict = await repo.read("conflict.txt");

			await expect(repo.commit(draft, "fix: agent")).rejects.toThrow(
				/index has unresolved conflicts; resolve them before using commit/,
			);
			expect(await repo.head()).toBe(head);
			expect(await repo.git("ls-files", "--stage")).toBe(index);
			expect(await fs.readdir(repo.at(".git"))).toEqual(state);
			expect(await repo.read("conflict.txt")).toBe(conflict);
		});
	});

	it("tells an empty repository apart from an empty selection when committing", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "a.ts": "export const a = 1;\n" });

		const clean = await repo.draft();
		await expect(repo.commit(clean, "fix: a")).rejects.toThrow(/Nothing to commit: .* has no changes against HEAD/);
		// Error output must not expose the absolute home directory.
		Object.defineProperty(clean, "root", { value: path.join(os.homedir(), "workspace") });
		await expect(repo.commit(clean, "fix: a")).rejects.toThrow(
			"Nothing to commit: ~/workspace has no changes against HEAD.",
		);

		// A nested repository is dirty but skipped: the repository is not clean.
		await fs.mkdir(repo.at("vendor"));
		await git(repo.at("vendor"), ["init", "-q"]);
		const skippedOnly = await repo.draft();
		expect(skippedOnly.skipped).toEqual(["vendor"]);
		await expect(repo.commit(skippedOnly, "fix: a")).rejects.toThrow(
			"Nothing to commit: only vendor changed (submodule or nested repository), which selective commits skip.",
		);
		await fs.rm(repo.at("vendor"), { recursive: true });

		// The user's unjournaled edit is a change, just not selected.
		await Bun.write(repo.at("a.ts"), "export const a = 2;\n");
		await expect(repo.commit(await repo.draft(), "fix: a")).rejects.toThrow("Nothing selected; use take() first.");
	});

	it("commits an empty selection only when allowEmpty is set, leaving other staged work staged", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "a.ts": "export const a = 1;\n", "b.ts": "export const b = 1;\n" });
		// Another contributor's staged edit must stay staged and stay out of the new commit.
		await Bun.write(repo.at("b.ts"), "export const b = 2;\n");
		await repo.git("add", "b.ts");
		const parent = await repo.head();

		await expect(repo.commit(await repo.draft(), "ci: rerun pipeline")).rejects.toThrow(
			"Nothing selected; use take() first.",
		);
		expect(await repo.head()).toBe(parent);

		const outcome = await repo.commit(await repo.draft(), { subject: "ci: rerun pipeline", allowEmpty: true });
		expect(outcome.sha).not.toBe(parent);
		expect((await repo.git("rev-parse", `${outcome.sha}^`)).trim()).toBe(parent);
		expect((await repo.git("rev-parse", `${outcome.sha}^{tree}`)).trim()).toBe(
			(await repo.git("rev-parse", `${parent}^{tree}`)).trim(),
		);
		expect(await repo.git("diff", "--cached", "--name-only")).toBe("b.ts\n");
	});

	it("rejects an unknown hunk unit id without changing the selection", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "a.ts": "export const a = 1;\n", "b.ts": "export const b = 1;\n" });
		await repo.edit({ "a.ts": "export const a = 2;\nexport const extra = 3;\n" });
		await repo.edit({ "a.ts": "export const a = 2;\nexport const extra = 3;\nexport const foreign = 4;\n" }, "Other");
		await repo.edit({ "b.ts": "export const b = 2;\n" });

		const draft = await repo.draft();
		const selected = draft.diff();
		expect(selected).toContain("export const a = 2");
		expect(selected).not.toContain("foreign");

		await expect(draft.take({ path: "a.ts", units: ["1z"] })).rejects.toThrow(/a\.ts has no unit "1z"/);
		expect(() => draft.drop({ path: "a.ts", units: ["1z"] })).toThrow(/a\.ts has no unit "1z"/);
		// b.ts has hunk 1 but no unit 1b; the call must fail before a.ts's 1b is selected.
		await expect(draft.take({ path: "*.ts", units: ["1b"] })).rejects.toThrow(/has no unit "1b"/);
		await expect(draft.take({ path: "a.ts", units: ["1b", "1z"] })).rejects.toThrow(/a\.ts has no unit "1z"/);
		expect(draft.diff()).toBe(selected);

		expect(await draft.take({ path: "a.ts", units: ["1b"] })).toBe("Selected 1 change line(s).");
		expect(draft.diff()).toContain("+export const foreign = 4;");
		expect(draft.drop({ path: "a.ts", units: ["1a"] })).toBe("Deselected 3 change line(s).");
		expect(draft.diff()).not.toContain("export const extra = 3");

		const byHunk = await repo.draft();
		expect(await byHunk.take({ path: "a.ts", units: ["1"] })).toBe("Selected 1 change line(s).");
		expect(byHunk.diff()).toContain("+export const foreign = 4;");
		expect(byHunk.diff()).toContain("export const a = 2");
	});

	posixOnly("commits a filename that requires a quoted diff header", async () => {
		const repo = await emptyRepo();
		const filename = 'has"quote.txt';
		await repo.seed({ [filename]: "before\n" });
		await repo.edit({ [filename]: "after\n" });

		const outcome = await repo.commit(await repo.draft(), "fix: quoted filename");
		expect(outcome.paths).toEqual([filename]);
		expect(await repo.git("show", `HEAD:${filename}`)).toBe("after\n");
	});

	describe("whole-file changes", () => {
		const BIG = 4 * 1024 * 1024;

		it("commits additions, modifications, and deletions as captured at draft time, not later worktree edits", async () => {
			const repo = await emptyRepo();
			// NUL bytes make the .bin files non-text; big.txt is over the 4 MiB attribution limit.
			await repo.seed({
				"logo.bin": Buffer.from([0, 1, 2]),
				"gone.bin": Buffer.from([0, 9]),
				"big.txt": `${"a".repeat(BIG)}\n`,
			});
			const drafted = {
				"logo.bin": Buffer.from([0, 3, 3, 3]),
				"added.bin": Buffer.from([0, 1, 2]),
				"big.txt": `${"b".repeat(BIG)}\n`,
			};
			for (const file in drafted) await Bun.write(repo.at(file), drafted[file as keyof typeof drafted]);
			await fs.rm(repo.at("gone.bin"));
			const draft = await repo.draft();
			await draft.take({ path: "**" });

			// Another process edits the whole-file paths after the draft captured them.
			await Bun.write(repo.at("logo.bin"), Buffer.from([0, 7, 7, 7, 7, 7]));
			await Bun.write(repo.at("added.bin"), Buffer.from([0, 8, 8, 8]));
			await Bun.write(repo.at("big.txt"), `${"c".repeat(BIG)}\n`);
			await Bun.write(repo.at("gone.bin"), Buffer.from([0, 5, 5]));

			const outcome = await repo.commit(draft, "chore: assets");
			expect(outcome.paths).toEqual(["added.bin", "big.txt", "gone.bin", "logo.bin"]);
			expect(await gitBlob(repo.root, "HEAD:logo.bin")).toEqual(drafted["logo.bin"]);
			expect(await gitBlob(repo.root, "HEAD:added.bin")).toEqual(drafted["added.bin"]);
			expect((await gitBlob(repo.root, "HEAD:big.txt")).toString()).toBe(drafted["big.txt"]);
			// The deletion the draft saw stays a deletion; the file recreated afterwards is not committed.
			expect(await repo.git("ls-tree", "--name-only", "HEAD")).toBe("added.bin\nbig.txt\nlogo.bin\n");
		});

		it("commits clean-filtered whole files from the bytes captured at draft time", async () => {
			const repo = await emptyRepo();
			const script = path.join(await tempDir("omp-clean-filter-"), "clean.sh");
			// logo.bin stands in for a Git LFS file; wide.dat is not valid UTF-8 and its attribute turns CRLF into LF.
			await Bun.write(script, "#!/bin/sh\nprintf 'pointer:'\ncat\n");
			// Git runs the filter through `sh -c`, which would eat a Windows path's backslashes unquoted.
			await repo.git("config", "filter.asset.clean", `sh '${script}'`);
			await repo.git("config", "filter.asset.required", "true");
			const wide = (text: string) => Buffer.concat([Buffer.from(text), Buffer.from([0xff])]);
			await repo.seed({
				".gitattributes": "*.bin filter=asset\nwide.dat text eol=lf\n",
				"logo.bin": Buffer.from([0, 1]),
				"wide.dat": wide("a\r\nb\r\n"),
			});

			const draftedLogo = Buffer.from([0, 2, 2, 2]);
			await Bun.write(repo.at("logo.bin"), draftedLogo);
			await Bun.write(repo.at("wide.dat"), wide("c\r\nd\r\n"));
			const draft = await repo.draft();
			await draft.take({ path: "logo.bin" });
			await draft.take({ path: "wide.dat" });
			await Bun.write(repo.at("logo.bin"), Buffer.from([0, 9, 9, 9, 9]));
			await Bun.write(repo.at("wide.dat"), wide("z\r\nz\r\n"));

			const outcome = await repo.commit(draft, "chore: assets");
			expect(outcome.paths).toEqual(["logo.bin", "wide.dat"]);
			expect(await gitBlob(repo.root, "HEAD:logo.bin")).toEqual(
				Buffer.concat([Buffer.from("pointer:"), draftedLogo]),
			);
			expect(await gitBlob(repo.root, "HEAD:wide.dat")).toEqual(wide("c\nd\n"));
		});

		it("commits other edits when an unchanged oversized file has a staged intermediate version", async () => {
			const repo = await emptyRepo();
			const original = `${"a".repeat(BIG)}\n`;
			const staged = `${"b".repeat(BIG)}\n`;
			await repo.seed({ "big.txt": original, "notes.txt": "before\n" });
			// The index differs from HEAD, but the worktree content is back to HEAD's bytes.
			await Bun.write(repo.at("big.txt"), staged);
			await repo.git("add", "big.txt");
			await Bun.write(repo.at("big.txt"), original);
			await repo.edit({ "notes.txt": "after\n" });

			const draft = await repo.draft();
			await draft.take({ path: "**" });
			const outcome = await repo.commit(draft, "fix: notes");

			expect(outcome.paths).toEqual(["notes.txt"]);
			expect(await repo.git("show", "HEAD:notes.txt")).toBe("after\n");
			expect((await gitBlob(repo.root, "HEAD:big.txt")).toString()).toBe(original);
			expect((await gitBlob(repo.root, ":big.txt")).toString()).toBe(staged);
		});

		/** A draft that took `logo.bin` at bytes ff 02 02. */
		async function draftedLogo() {
			const repo = await emptyRepo();
			await repo.seed({ "logo.bin": Buffer.from([0xff, 1]) });
			await Bun.write(repo.at("logo.bin"), Buffer.from([0xff, 2, 2]));
			const draft = await repo.draft();
			await draft.take({ path: "logo.bin" });
			return { ...repo, draft };
		}

		it("refuses a whole-file commit when a newer commit changed that file", async () => {
			const repo = await draftedLogo();
			await repo.seed({ "logo.bin": Buffer.from([0xff, 3, 3, 3]) }, "other");
			const other = await repo.head();

			await expect(repo.commit(repo.draft, "chore: logo")).rejects.toThrow(/HEAD moved .* changed logo\.bin/);
			expect(await repo.head()).toBe(other);
			expect([...(await gitBlob(repo.root, "HEAD:logo.bin"))]).toEqual([0xff, 3, 3, 3]);
		});

		it("leaves a newer staged whole file in place when committing the drafted bytes", async () => {
			const repo = await draftedLogo();
			await Bun.write(repo.at("logo.bin"), Buffer.from([0xff, 3, 3, 3]));
			await repo.git("add", "logo.bin");

			const outcome = await repo.commit(repo.draft, "chore: logo");
			expect(outcome.paths).toEqual(["logo.bin"]);
			expect([...(await gitBlob(repo.root, "HEAD:logo.bin"))]).toEqual([0xff, 2, 2]);
			expect([...(await gitBlob(repo.root, ":logo.bin"))]).toEqual([0xff, 3, 3, 3]);
			expect(outcome.indexNotes.join("\n")).toContain("logo.bin");
		});

		it("still commits a drafted whole file when a newer commit left that file unchanged", async () => {
			const repo = await draftedLogo();
			await Bun.write(repo.at("notes.txt"), "unrelated\n");
			await repo.git("add", "notes.txt");
			await repo.git("commit", "-q", "-m", "other");

			const outcome = await repo.commit(repo.draft, "chore: logo");
			expect(outcome.paths).toEqual(["logo.bin"]);
			expect([...(await gitBlob(repo.root, "HEAD:logo.bin"))]).toEqual([0xff, 2, 2]);
			expect(await repo.git("show", "HEAD:notes.txt")).toBe("unrelated\n");
		});

		it("shows every file the summary lists under Review", async () => {
			const repo = await emptyRepo();
			await repo.edit({ "blob.bin": "binary\0content\n" });
			const draft = await repo.draft();

			expect(draft.summary()).toContain("? blob.bin  whole binary, non-UTF-8, or large file; edited by Main");
			expect(await draft.show()).toBe(
				"blob.bin  whole-file change (binary, non-UTF-8, or large file); edited by Main\n  1 ? whole file",
			);
		});
	});

	it("reads a saved commit's subject back when the caller stops meanwhile", async () => {
		// The commit exists once that read starts, so the read is not cancelled.
		const repo = await emptyRepo();
		await installSubjectRewriteHook(repo.root);
		await repo.edit({ "notes.txt": "notes\n" });

		const draft = await repo.draft();
		const controller = new AbortController();
		const requireGit = vcs.requireGit.bind(vcs);
		const read: { signal?: AbortSignal } = {};
		const spy = vi.spyOn(vcs, "requireGit").mockImplementation((dir: string) => {
			const target = requireGit(dir);
			if (path.resolve(target.info().repoRoot) !== path.resolve(draft.root)) return target;
			return new Proxy(target, {
				get(inner, prop) {
					if (prop === "commitDetails") {
						return (rev: string, signal?: AbortSignal) => {
							read.signal = signal;
							controller.abort();
							return signal === undefined ? inner.commitDetails(rev) : inner.commitDetails(rev, signal);
						};
					}
					const value: unknown = Reflect.get(inner, prop, inner);
					return typeof value === "function" ? value.bind(inner) : value;
				},
			});
		});

		const outcome: CommitOutcome = await repo.commit(
			draft,
			{ subject: "chore: original subject", body: ["- Original body."] },
			controller.signal,
		);
		expect(read).toEqual({ signal: undefined });
		expect(controller.signal.aborted).toBe(true);
		// Callers see the subject the commit-msg hook stored, not the one they submitted.
		expect(outcome.subject).toBe("fix(notes): kept the rewritten subject");
		expect(await repo.git("log", "-1", "--format=%B")).toBe(
			"fix(notes): kept the rewritten subject\n\n- Hook rewrote the body.\n\n",
		);

		spy.mockRestore();
		await repo.edit({ "notes.txt": "notes\nrevised\n" });
		const amended = await repo.commit(await repo.draft(), {
			subject: "fix(notes): amended the root commit",
			amend: true,
		});
		expect(await repo.head()).toBe(amended.sha);
		// The amend replaced the root commit: no parent, the replaced commit named, its paths kept.
		expect(amended).toMatchObject({ amended: outcome.sha, parent: null, paths: ["notes.txt"] });
		expect(await repo.git("rev-list", "--count", "HEAD")).toBe("1\n");
	});

	it("amends only the message on a clean worktree", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "seed.txt": "seed\n" });
		const parent = await repo.head();
		await repo.seed({ "note.txt": "note\n" }, "feat: original subject");
		const head = await repo.head();
		const tree = await repo.git("rev-parse", "HEAD^{tree}");

		const amended = await repo.commit(await repo.draft(), { subject: "feat: corrected subject", amend: true });
		expect(amended).toMatchObject({ amended: head, parent, paths: ["note.txt"] });
		expect(await repo.head()).toBe(amended.sha);
		expect(amended.sha).not.toBe(head);
		expect(await repo.git("log", "-1", "--format=%s")).toBe("feat: corrected subject\n");
		expect(await repo.git("rev-parse", "HEAD^{tree}")).toBe(tree);
	});

	it("amends only the message without committing another agent's staged or unstaged edits", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "other.txt": "original\n", "staged.txt": "original\n" });
		const tree = await repo.git("rev-parse", "HEAD^{tree}");
		await repo.edit({ "other.txt": "unstaged\n", "staged.txt": "staged\n" }, "Other");
		await repo.git("add", "staged.txt");
		const index = await repo.git("ls-files", "--stage");

		await repo.commit(await repo.draft(), { subject: "docs: corrected subject", amend: true });
		expect(await repo.git("log", "-1", "--format=%s")).toBe("docs: corrected subject\n");
		expect(await repo.git("rev-parse", "HEAD^{tree}")).toBe(tree);
		expect(await repo.git("ls-files", "--stage")).toBe(index);
		expect(await repo.read("other.txt")).toBe("unstaged\n");
		expect(await repo.read("staged.txt")).toBe("staged\n");
	});

	it("refuses a message-only amend while changes await review, unless an empty selection is allowed", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "lib.rs": "fn a() {}\n" });
		const tree = await repo.git("rev-parse", "HEAD^{tree}");
		await repo.write("Main", undefined, "lib.rs", "fn a() { let  x=1; }\n");
		// A formatter reflows the agent's line, which leaves it for review.
		await Bun.write(repo.at("lib.rs"), "fn a() {\n    let x = 1;\n}\n");
		await repo.journal.flush();
		const head = await repo.head();

		const amend = { subject: "feat: reworded", amend: true };
		await expect(repo.commit(await repo.draft(), amend)).rejects.toThrow("changes await review");
		expect(await repo.head()).toBe(head);

		await repo.commit(await repo.draft(), { ...amend, allowEmpty: true });
		expect(await repo.git("log", "-1", "--format=%s")).toBe("feat: reworded\n");
		expect(await repo.git("rev-parse", "HEAD^{tree}")).toBe(tree);
	});

	it("refuses a message-only amend while a draft without a journal leaves changes unattributed", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "a.txt": "a\n" });
		await repo.edit({ "a.txt": "a\nmore\n" });
		const head = await repo.head();
		await expect(
			repo.commit(await repo.draft({ journal: null }), { subject: "feat: reworded", amend: true }),
		).rejects.toThrow("changes await review");
		expect(await repo.head()).toBe(head);
	});

	it("still lets Git reject a message-only amend that would leave an empty commit", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "seed.txt": "seed\n" });
		await repo.git("commit", "--allow-empty", "-qm", "ci: empty marker");
		const head = await repo.head();

		await expect(repo.commit(await repo.draft(), { subject: "ci: corrected marker", amend: true })).rejects.toThrow(
			"nothing to commit, working tree clean",
		);
		expect(await repo.head()).toBe(head);
	});

	it("amends a commit made outside the flow, but only the one the draft was made on", async () => {
		const unborn = await emptyRepo();
		await unborn.edit({ "a.txt": "a\n" });
		await expect(unborn.commit(await unborn.draft(), { subject: "feat: a", amend: true })).rejects.toThrow(
			"Nothing to amend",
		);

		const repo = await emptyRepo();
		await repo.seed({ "seed.txt": "seed\n" });
		const seed = await repo.head();
		await repo.seed({ "a.txt": "a\n" }, "feat: a");
		const user = await repo.head();
		const stale = await repo.draft();
		await repo.edit({ "a.txt": "a\nmore\n" });
		const amended = await repo.commit(await repo.draft(), { subject: "feat: a", amend: true });
		expect(amended).toMatchObject({ amended: user, parent: seed, paths: ["a.txt"] });
		expect(await repo.git("show", "HEAD:a.txt")).toBe("a\nmore\n");
		expect(await repo.git("rev-list", "--count", "HEAD")).toBe("2\n");
		// The stale draft names the replaced commit; amending now would rewrite the amend instead.
		await expect(repo.commit(stale, { subject: "feat: a", amend: true })).rejects.toThrow(
			/HEAD moved from .* since the draft/,
		);
	});

	it("reports an amend against the replaced commit's parent with all of its paths", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "seed.txt": "seed\n" });
		const seed = await repo.head();
		await repo.edit({ "a.txt": "a\n", "b.txt": "b\n" });
		const first = await repo.commit(await repo.draft(), "feat: a and b");

		await repo.edit({ "a.txt": "a\nmore\n" });
		const amended = await repo.commit(await repo.draft(), { subject: "feat: a and b", amend: true });
		expect(amended).toMatchObject({ amended: first.sha, parent: seed, paths: ["a.txt", "b.txt"] });
		expect(await repo.git("rev-list", "--count", "HEAD")).toBe("2\n");
	});

	it("compares and commits worktree content in its git form", async () => {
		const repo = await emptyRepo();
		await repo.git("config", "core.autocrlf", "true");
		await repo.seed({ "notes.txt": "one\r\ntwo\r\nthree\r\n" });
		await repo.edit({ "notes.txt": "one\r\n2\r\nthree\r\n" });
		const draft = await repo.draft();

		expect(draft.summary()).toContain("✓ notes.txt  +1 −1");
		await repo.commit(draft, "fix: two");
		expect(await repo.git("show", "HEAD:notes.txt")).toBe("one\n2\nthree\n");
	});

	it("keeps an agent's lines when HEAD predates the attribute that cleans its line endings", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "notes.txt": "one\r\n" });
		await Bun.write(repo.at(".gitattributes"), "notes.txt text eol=lf\n");
		await repo.git("add", ".gitattributes");
		await repo.git("commit", "-qm", "attributes");
		await Bun.write(repo.at("notes.txt"), "scratch\n");
		// Both writes clean to `one\n`; only B's equals HEAD's unnormalized `one\r\n` as written.
		await repo.edit({ "notes.txt": "one\n" }, "A");
		await repo.edit({ "notes.txt": "one\r\n" }, "B");

		// Replaying from B's write would show A's `+one` as pre-existing.
		expect(await (await repo.draft({ caller: "A" })).show("notes.txt")).toMatch(/ A\n +\+one/);
	});

	it("keeps the lines written since the last commit in a CRLF checkout", async () => {
		const repo = await emptyRepo();
		await repo.git("config", "core.autocrlf", "true");
		await repo.edit({ "notes.txt": "one\r\n" }, "A");
		await repo.git("add", "notes.txt");
		await repo.git("commit", "-qm", "one");
		expect(await repo.git("show", "HEAD:notes.txt")).toBe("one\n");
		await repo.edit({ "notes.txt": "one\r\ntwo\r\n" }, "B");
		await repo.edit({ "notes.txt": "one\r\ntwo\r\nthree\r\n" }, "A");

		const shown = await (await repo.draft({ caller: "A" })).show("notes.txt");
		expect(shown).toMatch(/ B\n +\+two/);
		expect(shown).toMatch(/ A\n +\+three/);
		expect(shown).not.toContain("one\r");
	});

	it("says so when the session keeps no change journal", async () => {
		const repo = await emptyRepo();
		await Bun.write(repo.at("a.txt"), "a\n");
		const summary = (await repo.draft({ journal: null })).summary();

		expect(summary).toContain("No change journal: this session keeps no artifacts");
		expect(summary).toContain("Unrecorded: 1 path(s)");
	});

	it("keeps a draft of many untracked files near their size", async () => {
		const repo = await emptyRepo();
		const body = Array.from({ length: 200 }, (_, line) => String(1_000_000 + line)).join("\n");
		await Promise.all(
			Array.from({ length: 1_000 }, (_, file) => Bun.write(repo.at(`evidence/${file}.txt`), `${body}\n`)),
		);
		Bun.gc(true);
		const before = heapStats().heapSize;
		const draft = await repo.draft();
		Bun.gc(true);

		// 1.6 MB of text; per-line attribution of every file held ~60 MB.
		expect(heapStats().heapSize - before).toBeLessThan(20 * 1024 * 1024);
		expect(draft.summary()).toContain("Unrecorded: 1000 path(s)");
		expect(draft.summary()).toContain("… 988 more");
	});

	it("commits one taken hunk of a file no edit record explains", async () => {
		const repo = await emptyRepo();
		const lines = Array.from({ length: 20 }, (_, line) => `line ${line}`);
		const edit = (indexes: number[]) =>
			`${lines.map((line, index) => (indexes.includes(index) ? `${line} edited` : line)).join("\n")}\n`;
		await repo.seed({ "notes.txt": edit([]) });
		await Bun.write(repo.at("notes.txt"), edit([1, 18]));
		const draft = await repo.draft();

		await draft.take({ path: "notes.txt", units: ["2"] });
		expect(await draft.show("notes.txt")).toContain("+line 18 edited");
		await repo.commit(draft, "fix: notes");
		expect(await repo.git("show", "HEAD:notes.txt")).toBe(edit([18]));
	});

	it("searches every unread path when a grep names no path", async () => {
		const repo = await emptyRepo();
		await repo.seed({ "a.ts": "export const a = 1;\n" });
		await repo.edit({ "a.ts": "export const a = 2; // marker\n" });
		await Bun.write(repo.at("notes.txt"), "marker\n");
		const draft = await repo.draft();
		draft.drop({ path: "a.ts" });

		// A pathless grep reads the unread notes.txt first, so both changed files match and are selected.
		expect(await draft.take({ grep: "marker" })).toBe("Selected 4 change line(s).");
		expect(paths(draft)).toEqual(["a.ts", "notes.txt"]);
	});

	it("fails a take of a literal name whose file is gone instead of matching it as a glob", async () => {
		const repo = await emptyRepo();
		await Bun.write(repo.at("a[1].txt"), "literal\n");
		await Bun.write(repo.at("a1.txt"), "another writer's file\n");
		const draft = await repo.draft();
		await draft.show("a1.txt");
		await fs.rm(repo.at("a[1].txt"));

		// Read as a glob, `a[1].txt` matches a1.txt: resolving the name again after the read selected that file.
		await expect(draft.take({ path: "a[1].txt" })).rejects.toThrow(
			/changed from file to absent since the draft was made; redraft/,
		);
		expect(draft.selection()).toEqual([]);
	});

	describe("large unrelated files (#20176)", () => {
		const LARGE_BYTES = 8 * 1024 * 1024;
		const LARGE_FILES = ["unrelated.asar", "unrelated.dmg"];

		/** Repo with a committed `src.ts`, an edit to it, and two unrelated 8 MiB untracked files. */
		async function largeUnrelatedRepo() {
			const repo = await emptyRepo();
			await repo.write("Main", undefined, "src.ts", "one\n");
			await repo.seed({});
			await repo.write("Main", undefined, "src.ts", "two\n");
			for (const file of LARGE_FILES) await Bun.write(repo.at(file), new Uint8Array(LARGE_BYTES).fill(7));
			return repo;
		}

		it("stores and converts nothing for unrelated files until one is taken", async () => {
			const repo = await largeUnrelatedRepo();
			// Spy on the native conversion, recording the paths each call converts together.
			const calls: string[][] = [];
			const observe = (target: VcsGitRepo): VcsGitRepo =>
				new Proxy(target, {
					get(inner, prop) {
						if (prop === "worktreeToGit") {
							return (inputs: Array<{ path: string; data: Uint8Array }>, signal?: unknown) => {
								calls.push(inputs.map(input => input.path));
								return inner.worktreeToGit(inputs, signal);
							};
						}
						const value = Reflect.get(inner, prop, inner);
						return typeof value === "function" ? value.bind(inner) : value;
					},
				});
			const realGit = vcs.git.bind(vcs);
			const realRequireGit = vcs.requireGit.bind(vcs);
			vi.spyOn(vcs, "git").mockImplementation(dir => {
				const found = realGit(dir);
				return found && observe(found);
			});
			vi.spyOn(vcs, "requireGit").mockImplementation(dir => observe(realRequireGit(dir)));
			const converted = () => calls.flat().filter(file => LARGE_FILES.includes(file));
			const objects = () => repo.git("count-objects");
			const stored = await objects();

			// Before the fix a draft read both files and left each in .git as a loose object nobody referenced.
			const draft = await repo.draft();
			expect(draft.paths).toEqual(expect.arrayContaining(LARGE_FILES));
			expect(draft.summary()).toContain("  · unrelated.asar  new, 8.0MB");
			// Narrowing the selection and dropping an unread path need no content either.
			expect(draft.only(["unrelated.*"])).toBe("Deselected 1 path(s) outside unrelated.*.");
			expect(draft.drop({ path: "unrelated.dmg" })).toBe("Deselected 0 change line(s).");
			expect(converted()).toEqual([]);
			expect(await objects()).toBe(stored);

			await draft.take({ path: "unrelated.*" });
			expect(converted().sort()).toEqual(LARGE_FILES);
			for (const call of calls) {
				if (call.some(file => LARGE_FILES.includes(file))) expect(call).toHaveLength(1);
			}
		});

		it("reads a path two concurrent takes name once", async () => {
			const repo = await largeUnrelatedRepo();
			const draft = await repo.draft();
			await Promise.all([draft.take({ path: "unrelated.asar" }), draft.take({ path: "unrelated.*" })]);

			expect(paths(draft)).toEqual(["src.ts", ...LARGE_FILES]);
		});

		it("leaves the selection alone when a take is cancelled while it waits for another read", async () => {
			const repo = await largeUnrelatedRepo();
			const draft = await repo.draft();
			const cancel = new AbortController();
			const showing = draft.show("unrelated.asar");
			// Caught at once: `expect(promise).rejects` would settle the take before the abort below.
			const taking = draft.take({ path: "unrelated.asar" }, cancel.signal).catch((error: unknown) => error);
			cancel.abort();

			await showing;
			expect(await taking).toMatchObject({ name: "AbortError" });
			expect(paths(draft)).toEqual(["src.ts"]);
		});

		posixOnly.skipIf(process.getuid?.() === 0)(
			"lists a file it cannot read and fails only the take that needs it",
			async () => {
				const repo = await largeUnrelatedRepo();
				await fs.chmod(repo.at("unrelated.dmg"), 0o000);

				const draft = await repo.draft();
				expect(draft.summary()).toContain("Unrecorded: 2 path(s)");
				await expect(draft.take({ path: "unrelated.dmg" })).rejects.toThrow(/EACCES|permission denied/i);
				await draft.take({ path: "unrelated.asar" });
				expect(paths(draft)).toEqual(["src.ts", "unrelated.asar"]);
			},
		);

		it("selected large file commits its exact bytes", async () => {
			const repo = await largeUnrelatedRepo();
			const draft = await repo.draft();
			await draft.take({ path: "unrelated.asar" });
			const change = draft.selection().find(item => item.path === "unrelated.asar");
			if (change?.kind !== "whole" || !change.after) throw new Error("expected a whole-file change");
			expect((await repo.git("cat-file", "-s", change.after.id)).trim()).toBe(String(LARGE_BYTES));
		});
	});
});
