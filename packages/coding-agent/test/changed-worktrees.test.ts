import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { changedWorktrees } from "@oh-my-pi/pi-coding-agent/commit/selective/changed-worktrees";
import { ChangeJournal } from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import * as gitTui from "../src/cli/git-tui";
import { HookSelector, type HookSelectorOption } from "../src/ui/overlays/pickers/hook-selector";
import { literalInlineMarkdown, plainInlineMarkdown } from "../src/ui/styles/pickers/common";
import { withPainted } from "./helpers/codingagen-11";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { cleanupTempDirs, commitFiles, git, initRepo, tempDir } from "./helpers/tcodingagen38";

let root: string;
let journal: ChangeJournal;

beforeEach(async () => {
	root = await fs.realpath(await tempDir());
	journal = ChangeJournal.at(path.join(root, "artifacts"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	await cleanupTempDirs();
});

async function repository(name: string): Promise<string> {
	const dir = path.join(root, name);
	await fs.mkdir(dir, { recursive: true });
	await initRepo(dir);
	await commitFiles(dir, { "a.ts": "a\n", "old/b.ts": "b\n" });
	return dir;
}

/** Write a file as `agent` would, journaled. */
async function write(agent: string, file: string, tool = "write"): Promise<void> {
	await Bun.write(file, `${agent}\n`);
	journal.recordChange({ agent, tool, path: file, before: null, after: `${agent}\n` });
}

const changes = async () => changedWorktrees(await journal.read());

describe("changedWorktrees", () => {
	it("lists each worktree with its branch, agents and distinct files, latest write first", async () => {
		const repo = await repository("repo");
		const linked = path.join(root, "linked");
		await git(repo, ["worktree", "add", "-q", "-b", "feature", linked]);
		await write("Main", path.join(repo, "a.ts"));
		await write("Alpha", path.join(linked, "a.ts"));
		await write("Beta", path.join(repo, "new/c.ts"));
		await write("Beta", path.join(repo, "a.ts"));

		expect(await changes()).toEqual({
			worktrees: [
				{ root: repo, head: "main", agents: ["Beta", "Main"], files: 2 },
				{ root: linked, head: "feature", agents: ["Alpha"], files: 1 },
			],
			outside: 0,
		});

		await git(linked, ["checkout", "-q", "--detach"]);
		const commit = (await git(linked, ["rev-parse", "HEAD"])).trim();
		expect((await changes()).worktrees[1]?.head).toBe(`detached at ${commit.slice(0, 8)}`);
	});

	it("leaves out a deleted worktree, also one that was inside another repository", async () => {
		const repo = await repository("repo");
		await write("Main", path.join(repo, "a.ts"));
		for (const gone of [path.join(root, "gone"), path.join(repo, ".worktrees/gone")]) {
			await git(repo, ["worktree", "add", "-q", "--detach", gone]);
			await write("Gone", path.join(gone, "a.ts"));
			await git(repo, ["worktree", "remove", "--force", gone]);
		}

		expect(await changes()).toEqual({
			worktrees: [{ root: repo, head: "main", agents: ["Main"], files: 1 }],
			outside: 0,
		});
	});

	it("counts an isolated subagent's merged file once, where it landed", async () => {
		const repo = await repository("repo");
		const isolated = await repository("isolated");
		await write("Main", path.join(repo, "a.ts"));
		await write("Worker", path.join(isolated, "a.ts"), "edit");
		await fs.rm(isolated, { recursive: true });
		await write("Worker", path.join(repo, "a.ts"), "task");

		expect((await changes()).worktrees).toEqual([{ root: repo, head: "main", agents: ["Worker", "Main"], files: 1 }]);
	});

	it("counts a deleted file until its deletion is committed", async () => {
		const repo = await repository("repo");
		const file = path.join(repo, "old/b.ts");
		await fs.rm(path.dirname(file), { recursive: true });
		journal.recordChange({ agent: "Main", tool: "bash", path: file, before: "b\n", after: null });

		expect((await changes()).worktrees).toEqual([{ root: repo, head: "main", agents: ["Main"], files: 1 }]);
		await git(repo, ["commit", "-qam", "remove"]);
		expect(await changes()).toEqual({ worktrees: [], outside: 0 });
	});

	it("keeps a recorded deletion in its repository when a link now sits there", async () => {
		const repo = await repository("repo");
		const file = path.join(repo, "old/b.ts");
		journal.recordChange({ agent: "Main", tool: "bash", path: file, before: "b\n", after: null });
		await fs.rm(file);
		await Bun.write(path.join(root, "outside.ts"), "outside\n");
		await fs.symlink(path.join(root, "outside.ts"), file);

		expect(await changes()).toEqual({
			worktrees: [{ root: repo, head: "main", agents: ["Main"], files: 1 }],
			outside: 0,
		});
	});

	it("follows a linked file to the repository whose file was written", async () => {
		const linking = await repository("linking");
		const target = await repository("target");
		for (const link of [path.join(root, "link.ts"), path.join(linking, "link.ts")]) {
			await fs.symlink(path.join(target, "a.ts"), link);
			await write("Main", link);
		}

		expect(await changes()).toEqual({
			worktrees: [{ root: target, head: "main", agents: ["Main"], files: 1 }],
			outside: 0,
		});
	});

	it("leaves out a write through a link whose target was deleted with its worktree", async () => {
		const linking = await repository("linking");
		const linked = path.join(root, "linked");
		await git(await repository("target"), ["worktree", "add", "-q", "-b", "feature", linked]);
		const link = path.join(linking, "link.ts");
		await fs.symlink(path.join(linked, "a.ts"), link);
		await git(linking, ["add", "link.ts"]);
		await git(linking, ["commit", "-qm", "link"]);
		await write("Main", link);
		expect((await changes()).worktrees.map(worktree => worktree.root)).toEqual([linked]);

		await fs.rm(linked, { recursive: true });
		expect(await changes()).toEqual({ worktrees: [], outside: 0 });
	});

	it("leaves out ignored files and those under .git, but not tracked files a rule ignores", async () => {
		const repo = await repository("repo");
		await commitFiles(repo, { ".gitignore": "out/\n" });
		await fs.appendFile(path.join(repo, ".git/info/exclude"), "local.txt\n");
		await write("Main", path.join(repo, "out/x"));
		await write("Main", path.join(repo, "local.txt"));
		await write("Main", path.join(repo, ".git/hooks/pre-commit"));
		expect(await changes()).toEqual({ worktrees: [], outside: 0 });

		await write("Alpha", path.join(repo, "out/tracked"));
		await git(repo, ["add", "-f", "out/tracked"]);
		await write("Beta", path.join(repo, "new ö.txt"));
		expect((await changes()).worktrees).toEqual([{ root: repo, head: "main", agents: ["Beta", "Alpha"], files: 2 }]);
	});

	it("does not count a deleted file whose path a directory took", async () => {
		const repo = await repository("repo");
		const file = path.join(repo, "util");
		await write("Main", file);
		await fs.rm(file);
		journal.recordChange({ agent: "Main", tool: "bash", path: file, before: "Main\n", after: null });
		await fs.mkdir(file);
		expect(await changes()).toEqual({ worktrees: [], outside: 0 });

		await write("Main", path.join(file, "index.ts"));
		expect((await changes()).worktrees[0]?.files).toBe(1);
		await git(repo, ["add", "util"]);
		await git(repo, ["commit", "-qm", "util"]);
		expect((await changes()).worktrees[0]?.files).toBe(1);
	});

	it("counts a deletion recorded through a directory link after its directory is gone", async () => {
		const repo = await repository("repo");
		await commitFiles(repo, { "app/src/c.ts": "c\n" });
		const link = path.join(root, "app");
		await fs.symlink(path.join(repo, "app"), link, "dir");
		await fs.rm(path.join(link, "src"), { recursive: true });
		journal.recordChange({
			agent: "Main",
			tool: "edit",
			path: path.join(link, "src/c.ts"),
			before: "c\n",
			after: null,
		});

		expect((await changes()).worktrees).toEqual([{ root: repo, head: "main", agents: ["Main"], files: 1 }]);
	});

	it("orders agents by their latest write in the worktree, not by file", async () => {
		const repo = await repository("repo");
		await write("Main", path.join(repo, "a.ts"));
		await write("Alpha", path.join(repo, "b.ts"));
		await write("Beta", path.join(repo, "a.ts"));

		expect((await changes()).worktrees[0]?.agents).toEqual(["Beta", "Alpha", "Main"]);
	});

	it("gives a file to the innermost repository and counts those outside any", async () => {
		const repo = await repository("repo");
		const nested = await repository("repo/vendor/nested");
		await write("Main", path.join(repo, "a.ts"));
		await write("Main", path.join(nested, "src/a.ts"));
		await write("Main", path.join(root, "notes.txt"));

		const { worktrees, outside } = await changes();
		expect(worktrees.map(({ root, files }) => [root, files])).toEqual([
			[nested, 1],
			[repo, 1],
		]);
		expect(outside).toBe(1);
	});
});

describe("/changes", () => {
	function open(pick = 0) {
		const overlay = vi.spyOn(gitTui, "showGitOverlay").mockResolvedValue(undefined);
		const select = vi.fn(async (_title: string, options: Array<string | { label: string }>) => {
			const option = options[pick];
			return typeof option === "string" ? option : option?.label;
		});
		const showStatus = vi.fn();
		const ctx = createInteractiveModeContext({
			sessionManager: { getArtifactsDir: () => path.join(root, "artifacts") },
			showHookSelector: select,
			showStatus,
		});
		return { overlay, select, showStatus, run: () => new SelectorController(ctx).showChanges() };
	}

	it("opens /git in the selected worktree of a session started outside any repository", async () => {
		await write("Alpha", path.join(await repository("__one__"), "a.ts"));
		await write("Beta", path.join(await repository("two"), "a.ts"));
		const { overlay, run } = open(1);

		await run();

		expect(overlay).toHaveBeenCalledTimes(1);
		expect(overlay.mock.calls[0]?.[1]).toMatchObject({ cwd: path.join(root, "__one__") });
	});

	it("shows folder, branch and agent names as they are", async () => {
		const folder = "[a](b) [c] $d$ _e_ *f* `g` <b>&amp; #fff";
		const branch = "www.example.com/_x_#abc";
		const repo = await repository(folder);
		await git(repo, ["checkout", "-q", "-b", branch]);
		await write("Fix_*[1]*_", path.join(repo, "a.ts"));
		const { select, run } = open();
		await run();
		const options = select.mock.calls[0]![1] as HookSelectorOption[];

		const rows = withPainted(
			() => HookSelector({ title: "Changes", options, onSelect: () => {}, onCancel: () => {} }),
			paint => paint(200),
			{ ascii: true },
		);
		const [option] = options;
		for (const shown of [rows.join("\n"), plainInlineMarkdown(`${option!.label}\n${option!.description}`)]) {
			expect(shown).toContain(`/${folder}`);
			expect(shown).toContain(`${branch} · 1 file · Fix_*[1]*_`);
		}
	});

	it("shows backslashes as they are", () => {
		const text = "C:\\[web]\\(a)\\_b_\\\\$c$";
		expect(plainInlineMarkdown(literalInlineMarkdown(text))).toBe(text);
	});

	it("reports a status, with the files outside any repository, when there is nothing to open", async () => {
		const { overlay, select, showStatus, run } = open();
		await run();
		await write("Main", path.join(root, "notes.txt"));
		await run();

		const [none, outside, ...more] = showStatus.mock.calls.map(([message]) => message);
		expect(more).toEqual([]);
		expect(outside).toContain("1 file");
		expect(outside).not.toBe(none);
		expect(select).not.toHaveBeenCalled();
		expect(overlay).not.toHaveBeenCalled();
	});
});
