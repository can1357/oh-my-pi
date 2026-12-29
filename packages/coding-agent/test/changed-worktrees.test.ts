import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as piUtils from "@oh-my-pi/pi-utils";
import { changedWorktrees } from "@oh-my-pi/pi-coding-agent/commit/selective/changed-worktrees";
import { ChangeJournal } from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { CHANGE_JOURNAL_FILE } from "@oh-my-pi/pi-coding-agent/session/artifacts-dir-entries";
import * as gitTui from "../src/cli/git-tui";
import * as hookSelector from "../src/ui/overlays/pickers/hook-selector";
import type { HookSelectorOption } from "../src/ui/overlays/pickers/hook-selector";
import { literalInlineMarkdown, plainInlineMarkdown } from "../src/ui/styles/pickers/common";
import { withPainted } from "./helpers/codingagen-11";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { cleanupTempDirs, commitFiles, git, initRepo, tempDir } from "./helpers/tcodingagen38";

// Tests that open the picker replace the module export.
const { HookSelector } = hookSelector;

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

	it("counts files with an unresolved merge conflict, also deleted ones and those HEAD lacks", async () => {
		const repo = await repository("repo");
		await commitFiles(repo, { "gone.ts": "1\n", "removed.ts": "1\n" });
		await git(repo, ["checkout", "-q", "-b", "feature"]);
		await commitFiles(repo, { "a.ts": "feature\n", "gone.ts": "2\n", "removed.ts": "2\n" });
		await git(repo, ["checkout", "-q", "main"]);
		await git(repo, ["rm", "-q", "gone.ts", "removed.ts"]);
		await commitFiles(repo, { "a.ts": "main\n", ".gitignore": "out/\n" });
		await expect(git(repo, ["merge", "-q", "feature"])).rejects.toThrow();
		expect((await git(repo, ["status", "--porcelain"])).trimEnd().split("\n")).toEqual([
			"UU a.ts",
			"DU gone.ts",
			"DU removed.ts",
		]);

		await write("Main", path.join(repo, "out/x"));
		expect((await changes()).worktrees).toEqual([]);
		await write("Main", path.join(repo, "a.ts"));
		expect((await changes()).worktrees).toEqual([{ root: repo, head: "main", agents: ["Main"], files: 1 }]);
		await write("Main", path.join(repo, "gone.ts"));
		expect((await changes()).worktrees[0]?.files).toBe(2);
		const removed = path.join(repo, "removed.ts");
		await fs.rm(removed);
		journal.recordChange({ agent: "Main", tool: "bash", path: removed, before: "2\n", after: null });
		expect((await changes()).worktrees[0]?.files).toBe(3);
	});

	it.skipIf(process.platform === "win32")(
		"looks only at the changed files, not at other untracked folders",
		async () => {
			const home = await repository("home");
			const gone = path.join(home, ".omp/wt/gone/a.ts");
			await write("Gone", gone);
			await fs.rm(path.dirname(gone), { recursive: true });
			await write("Main", path.join(home, "code/new.ts"));
			// Git opens the .gitignore of each folder it walks, which lets this writer finish.
			await Bun.write(path.join(home, "photos/a.jpg"), "a\n");
			const pipe = path.join(home, "photos/.gitignore");
			expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
			const writer = Bun.spawn(["sh", "-c", ': > "$0"', pipe]);
			try {
				const walked = writer.exited.then(() => "walked photos/");
				expect(await Promise.race([walked, changes()])).toEqual({
					worktrees: [{ root: home, head: "main", agents: ["Main"], files: 1 }],
					outside: 0,
				});
			} finally {
				writer.kill();
				await writer.exited;
			}
		},
	);

	it("counts all new files when their paths are too long for one git command", async () => {
		const repo = await repository("repo");
		await commitFiles(repo, { ".gitignore": "*.log\n" });
		const folder = "f".repeat(200);
		for (let i = 0; i < 100; i++) await write("Main", path.join(repo, folder, `[${i}].${i % 10 ? "ts" : "log"}`));

		expect((await changes()).worktrees[0]?.files).toBe(90);
	});

	it("counts a changed file outside the folders of a sparse checkout", async () => {
		const repo = await repository("repo");
		await commitFiles(repo, { "in/c.ts": "c\n" });
		await git(repo, ["sparse-checkout", "init", "--cone", "--sparse-index"]);
		await git(repo, ["sparse-checkout", "set", "in"]);
		await write("Main", path.join(repo, "old/b.ts"));
		expect((await changes()).worktrees[0]?.files).toBe(1);
	});

	it("counts a new file when Git refuses the repository, from a worktree inside it", async () => {
		const repo = await repository("repo");
		const inside = path.join(repo, ".worktrees/feature");
		await git(repo, ["worktree", "add", "-q", "-b", "feature", inside]);
		await write("Main", path.join(repo, "src/new.ts"));
		await journal.flush();
		// The process folder and the environment matter, so this needs a process of its own.
		const source = path.join(import.meta.dir, "../src/commit/selective");
		const script = `
			import { changedWorktrees } from ${JSON.stringify(path.join(source, "changed-worktrees.ts"))};
			import { ChangeJournal } from ${JSON.stringify(path.join(source, "journal.ts"))};
			const records = await ChangeJournal.at(${JSON.stringify(journal.dir)}).read();
			console.log(JSON.stringify((await changedWorktrees(records, process.cwd())).worktrees));`;
		const child = Bun.spawn([process.execPath, "-e", script], {
			cwd: inside,
			env: { ...process.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" },
			stdout: "pipe",
			stderr: "inherit",
		});
		expect(JSON.parse(await new Response(child.stdout).text())).toMatchObject([{ root: repo, files: 1 }]);
	});

	it("leaves out a repository whose files cannot be listed, but not the others", async () => {
		const [broken, unreadable, repo] = [await repository("one"), await repository("two"), await repository("repo")];
		for (const dir of [broken, unreadable, repo]) await write("Main", path.join(dir, "a.ts"));
		await Bun.write(path.join(broken, ".git/index"), "not an index");
		await Bun.write(path.join(unreadable, ".git/config"), "[core\n");
		expect((await changes()).worktrees.map(({ root, files }) => [root, files])).toEqual([[repo, 1]]);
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

describe("/git", () => {
	/** `/git` in `cwd`, picking row `pick` when asked (none: Escape). */
	function open(cwd: string, pick?: number) {
		vi.spyOn(piUtils, "getProjectDir").mockReturnValue(cwd);
		const overlay = vi.spyOn(gitTui, "showGitOverlay").mockResolvedValue(undefined);
		const select = vi.fn((_options: HookSelectorOption[]) => {});
		vi.spyOn(hookSelector, "HookSelector").mockImplementation(props => {
			const options = props.options as HookSelectorOption[];
			select(options);
			queueMicrotask(() => (pick === undefined ? props.onCancel() : props.onSelect(options[pick]!.label)));
			return jsx("picker", {});
		});
		const showStatus = vi.fn();
		const ctx = createInteractiveModeContext({
			sessionManager: { getArtifactsDir: () => path.join(root, "artifacts") },
			showStatus,
		});
		return {
			select,
			showStatus,
			run: () => new SelectorController(ctx).showGit(),
			opened: () => overlay.mock.calls.map(([, options]) => options?.cwd),
			rows: () => select.mock.calls.map(([options]) => options.map(option => plainInlineMarkdown(option.label))),
		};
	}

	it("opens the current repository without asking when nothing else was changed", async () => {
		const repo = await repository("repo");
		const other = await repository("other");
		await commitFiles(other, { ".gitignore": "out/\n" });
		const git = open(repo);
		await git.run();
		await write("Main", path.join(repo, "a.ts"));
		await git.run();
		await write("Main", path.join(other, "out/built.js"));
		await write("Main", path.join(root, "notes.txt"));
		await git.run();

		expect(git.opened()).toEqual([repo, repo, repo]);
		expect(git.select).not.toHaveBeenCalled();
		expect(git.showStatus).not.toHaveBeenCalled();
	});

	it("offers the current repository first, then the other worktrees, latest write first", async () => {
		const repo = await repository("repo");
		const [one, two] = [await repository("one"), await repository("two")];
		await write("Main", path.join(one, "a.ts"));
		await write("Main", path.join(two, "a.ts"));
		const unwritten = open(repo, 0);
		await unwritten.run();
		await write("Main", path.join(repo, "a.ts"));
		const written = open(repo, 2);
		await written.run();

		const names = [...unwritten.rows(), ...written.rows()].map(rows => rows.map(row => path.basename(row)));
		expect(names).toEqual([
			["repo", "two", "one"],
			["repo", "two", "one"],
		]);
		expect(written.opened()).toEqual([repo, one]);
	});

	it("lists the current repository once from a subfolder or through a link", async () => {
		const repo = await repository("repo");
		const link = path.join(root, "link");
		await fs.symlink(repo, link, "dir");
		await write("Main", path.join(repo, "a.ts"));
		const inside = path.join(link, "old");
		const direct = open(inside);
		await direct.run();
		expect(direct.select).not.toHaveBeenCalled();
		expect(direct.opened()).toEqual([inside]);

		await write("Main", path.join(await repository("other"), "a.ts"));
		const asked = open(inside, 0);
		await asked.run();
		expect(asked.rows()[0]!.map(row => path.basename(row))).toEqual(["repo", "other"]);
		expect(asked.opened().at(-1)).toBe(repo);
	});

	it("opens the only changed worktree from outside a repository, and asks between several", async () => {
		const one = await repository("one");
		await write("Main", path.join(one, "a.ts"));
		const single = open(root);
		await single.run();
		expect(single.select).not.toHaveBeenCalled();
		expect(single.opened()).toEqual([one]);

		await write("Main", path.join(await repository("two"), "a.ts"));
		const several = open(root, 1);
		await several.run();
		expect(several.rows()[0]!.map(row => path.basename(row))).toEqual(["two", "one"]);
		expect(several.opened()).toEqual([one, one]);
	});

	it("counts files outside any repository when there is no repository to open", async () => {
		await write("Main", path.join(root, "notes.txt"));
		const git = open(root);
		await git.run();
		expect(git.showStatus.mock.calls).toEqual([[expect.stringContaining("1 file")]]);
		expect(git.opened()).toEqual([]);
	});

	it("opens nothing on Escape", async () => {
		await write("Main", path.join(await repository("other"), "a.ts"));
		const git = open(await repository("repo"));
		await git.run();
		expect(git.select).toHaveBeenCalledTimes(1);
		expect(git.opened()).toEqual([]);
	});

	it("opens the current repository when the journal cannot be read", async () => {
		const repo = await repository("repo");
		await fs.mkdir(path.join(root, "artifacts", CHANGE_JOURNAL_FILE), { recursive: true });
		const git = open(repo);
		await git.run();
		expect(git.opened()).toEqual([repo]);
	});

	describe("with worktrees beside a bare repository", () => {
		let container: string;
		let worktree: string;

		beforeEach(async () => {
			const source = await repository("source");
			container = path.join(root, "proj");
			worktree = path.join(container, "main");
			await fs.mkdir(container);
			await git(container, ["clone", "-q", "--bare", source, ".bare"]);
			await Bun.write(path.join(container, ".git"), "gitdir: ./.bare\n");
			await git(container, ["worktree", "add", "-q", "-b", "work", worktree]);
		});

		/** What `/git` opens in the worktree, outside any repository and in the container; it must never ask. */
		async function openedFrom(...folders: string[]) {
			const opened: Array<string | undefined> = [];
			for (const folder of folders) {
				const git = open(folder);
				await git.run();
				expect(git.select).not.toHaveBeenCalled();
				opened.push(git.opened().at(-1));
				vi.restoreAllMocks();
			}
			return opened;
		}

		it("does not offer the container for a file of a removed worktree", async () => {
			const removed = path.join(container, "feat");
			await git(container, ["worktree", "add", "-q", "-b", "feat", removed]);
			await write("Main", path.join(removed, "a.ts"));
			await git(container, ["worktree", "remove", "--force", removed]);
			expect(await changes()).toEqual({ worktrees: [], outside: 0 });
			expect(await openedFrom(worktree, root)).toEqual([worktree, root]);

			await write("Main", path.join(worktree, "a.ts"));
			expect(await openedFrom(worktree, root, container)).toEqual([worktree, worktree, worktree]);
		});

		it("does not offer the container for a file written in it, also one its old index has", async () => {
			await write("Main", path.join(container, "notes.txt"));
			expect(await changes()).toEqual({ worktrees: [], outside: 0 });
			expect(await openedFrom(worktree, root)).toEqual([worktree, root]);

			await git(container, ["read-tree", "HEAD"]);
			await write("Main", path.join(container, "a.ts"));
			expect(await changes()).toEqual({ worktrees: [], outside: 0 });
			expect(await openedFrom(worktree, root)).toEqual([worktree, root]);
		});
	});

	it("shows folder, branch and agent names as they are", async () => {
		const folder = "[a](b) [c] $d$ _e_ *f* `g` <b>&amp; #fff";
		const branch = "www.example.com/_x_#abc";
		const repo = await repository(folder);
		await git(repo, ["checkout", "-q", "-b", branch]);
		await write("Fix_*[1]*_", path.join(repo, "a.ts"));
		const { select, run } = open(await repository("current"));
		await run();
		const options = select.mock.calls[0]![0];

		const rows = withPainted(
			() => HookSelector({ title: "Changes", options, onSelect: () => {}, onCancel: () => {} }),
			paint => paint(200),
			{ ascii: true },
		);
		const option = options[1]!;
		for (const shown of [rows.join("\n"), plainInlineMarkdown(`${option.label}\n${option.description}`)]) {
			expect(shown).toContain(`/${folder}`);
			expect(shown).toContain(`${branch} · 1 file · Fix_*[1]*_`);
		}
	});

	it.skipIf(process.platform === "win32")("keeps control characters in names from the terminal", async () => {
		const repo = await repository("esc\x1bc bell\x07 end");
		await git(repo, ["checkout", "-q", "-b", "csi\x9b2J"]);
		await write("Main", path.join(repo, "new.ts"));
		const { select, run, opened } = open(await repository("current"), 1);
		await run();
		const options = select.mock.calls[0]![0];

		const shown = withPainted(
			() => HookSelector({ title: "Changes", options, onSelect: () => {}, onCancel: () => {} }),
			paint => paint(200),
			{ ascii: true },
		).join("\n");
		expect(shown).toContain("bell end");
		for (const control of ["\x1bc", "\x07", "\x9b"]) expect(shown).not.toContain(control);
		expect(opened()).toEqual([repo]);
	});

	it("shows backslashes as they are", () => {
		const text = "C:\\[web]\\(a)\\_b_\\\\$c$";
		expect(plainInlineMarkdown(literalInlineMarkdown(text))).toBe(text);
	});
});
