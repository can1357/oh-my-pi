import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	countPatchLines,
	type GitScope,
	type GitSource,
	LocalGit,
	openRemoteWorktree,
	RemoteGit,
} from "@oh-my-pi/pi-coding-agent/session/session-changes/git-source";
import { splitPatchSections } from "@oh-my-pi/pi-coding-agent/utils/git-diff-paths";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { diffSides } from "../../src/ui/apps/session-changes/app-model";
import { fakeSshTransport } from "../helpers/fake-ssh-transport";
import { repoWith } from "../helpers/session-changes-fixture";
import { cleanupTempDirs, git, tempDir } from "../helpers/tcodingagen38";

const signal = new AbortController().signal;

let root: string;
beforeEach(async () => {
	root = await tempDir();
});
const locked: string[] = [];
/** Takes away the permission to enter `dir` until the test ends. */
const lock = async (dir: string) => {
	await fs.chmod(dir, 0);
	locked.push(dir);
};
afterEach(async () => {
	vi.restoreAllMocks();
	for (const dir of locked.splice(0)) await fs.chmod(dir, 0o700);
	await cleanupTempDirs();
});

const write = (repo: string, file: string, text: string) => Bun.write(path.join(repo, file), text);
const remove = (repo: string, file: string) => fs.rm(path.join(repo, file), { recursive: true });
const large = (line: string) => `${line}\n`.repeat(Math.ceil((8 * 1024 * 1024 + 1) / (line.length + 1)));
const canMigrateRefs = Bun.spawnSync(["git", "refs", "-h"]).stdout.toString().includes("--ref-format");
const five = "1\n2\n3\n4\n5\n";

interface State {
	files: Record<string, string>;
	change: (repo: string) => Promise<unknown>;
	/** Paths `git status` names though they are at HEAD again, or not there any more. */
	undone?: string[];
	/** Rows as `status path +added -removed`, with the reason for a missing text. */
	rows: string[];
	/** Takes away the permission to read a file or enter a folder, which stops neither root nor Windows. */
	locks?: boolean;
	/** Needs a named pipe, which Windows has not. */
	pipes?: boolean;
	/** `git status` fails here, so nothing says what it would name. */
	statusFails?: boolean;
	/** Where Git itself tells more than the in-process view: it prints the commits of a submodule. */
	gitRows?: string[];
	/** Where a host tells more than Git on this machine does. */
	hostRows?: string[];
}

const submodule = async (repo: string) => {
	await repoWith(path.join(repo, "sub"), { "l.txt": "l\n" });
	await git(repo, ["add", "sub"]);
	await git(repo, ["commit", "-qm", "submodule"]);
};

/** Puts a repository with one commit at `name`, in place of whatever is there. */
const putRepository = async (repo: string, name: string) => {
	await fs.rm(path.join(repo, name), { recursive: true, force: true });
	await repoWith(path.join(repo, name), { "l.txt": "l\n" });
};

const NO_FILTER = ["-c", "filter.x.clean=", "-c", "filter.x.required=false"];
/** Sets up filter `x`, and changes `edited`, which is not under it. */
const failingFilter = async (repo: string, settings: Record<string, string>, edited = "a") => {
	for (const [name, value] of Object.entries(settings)) await git(repo, ["config", `filter.x.${name}`, value]);
	await write(repo, edited, "2\n");
};
const filtered = { a: "1\n", "d/b.bin": "b\n", "d/c.bin": "c\n", ".gitattributes": "d/*.bin filter=x\n" };
/** Lets no file look as if it was changed while the index was written, which makes Git read it again. */
const settle = async (repo: string) => {
	const past = new Date(Date.now() - 60_000);
	const names = (await git(repo, ["ls-files", "-z"])).split("\0").filter(Boolean);
	for (const name of names) await fs.utimes(path.join(repo, name), past, past).catch(() => undefined);
	await git(repo, ["update-index", "-q", "--refresh"]).catch(() => undefined);
};

const replaceByFolder = async (repo: string) => {
	await git(repo, ["rm", "-q", "deploy", "old"]);
	await write(repo, "deploy/main", `${five}6\n`);
	await git(repo, ["add", "-A"]);
};

const states: Record<string, State> = {
	"a staged file": {
		files: { a: "1\n" },
		change: async repo => {
			await write(repo, "a", "2\n");
			await git(repo, ["add", "a"]);
		},
		rows: ["modified a +1 -1"],
	},
	"an unstaged file": { files: { a: "1\n" }, change: repo => write(repo, "a", "2\n"), rows: ["modified a +1 -1"] },
	"a staged change that was undone": {
		files: { a: "1\n" },
		change: async repo => {
			await write(repo, "a", "2\n");
			await git(repo, ["add", "a"]);
			await write(repo, "a", "1\n");
		},
		undone: ["a"],
		rows: [],
	},
	"an added file that is gone again": {
		files: { a: "1\n" },
		change: async repo => {
			await write(repo, "b", "b\n");
			await git(repo, ["add", "b"]);
			await remove(repo, "b");
		},
		undone: ["b"],
		rows: [],
	},
	"files with merge conflicts": {
		files: { both: "1\n", kept: "1\n", k: "1\n" },
		change: async repo => {
			await git(repo, ["checkout", "-qb", "other"]);
			await write(repo, "both", "other\n");
			await remove(repo, "kept");
			await git(repo, ["commit", "-qam", "other"]);
			await git(repo, ["checkout", "-q", "-"]);
			await write(repo, "both", "mine\n");
			await write(repo, "kept", "mine\n");
			await git(repo, ["commit", "-qam", "mine"]);
			await git(repo, ["merge", "other"]).catch(() => undefined);
			await write(repo, "k", "2\n");
		},
		rows: ["modified both +4 -0", "modified k +1 -1", "modified kept +0 -0"],
	},
	"a file removed from the index only": {
		files: { "a b": "1\n" },
		change: async repo => {
			await git(repo, ["rm", "-q", "--cached", "a b"]);
			await write(repo, "a b", "2\n");
		},
		rows: ["modified a b +1 -1"],
	},
	"a file replaced by a folder": {
		files: { a: "1\n", k: "1\n" },
		change: async repo => {
			await remove(repo, "a");
			await write(repo, "a/x", "x\n");
			await write(repo, "k", "2\n");
		},
		rows: ["added a/x +1 -0", "deleted a +0 -1", "modified k +1 -1"],
	},
	"a folder replaced by a file": {
		files: { "a/x": "1\n", k: "1\n" },
		change: async repo => {
			await remove(repo, "a");
			await write(repo, "a", "x\n");
			await write(repo, "k", "2\n");
		},
		rows: ["added a +1 -0", "deleted a/x +0 -1", "modified k +1 -1"],
	},
	"a folder replaced by a link to another": {
		files: { "a/x": "1\n", "b/x": "1\n" },
		change: async repo => {
			await remove(repo, "a");
			await fs.symlink("b", path.join(repo, "a"));
		},
		rows: ["added a +0 -0 not a file", "deleted a/x +0 -1"],
	},
	"a file replaced by a link": {
		files: { a: "1\n" },
		change: async repo => {
			await remove(repo, "a");
			await fs.symlink("z", path.join(repo, "a"));
		},
		rows: ["modified a +1 -1"],
	},
	"a renamed file": {
		files: { a: five },
		change: repo => git(repo, ["mv", "a", "b"]),
		rows: ["renamed a > b +0 -0"],
	},
	"a renamed file that Git stores filtered": {
		files: { a: five, ".gitattributes": "a filter=rot\nb filter=rot\n" },
		change: async repo => {
			await git(repo, ["config", "filter.rot.clean", "tr 1-5 a-e"]);
			await git(repo, ["config", "filter.rot.smudge", "tr a-e 1-5"]);
			await write(repo, "a", `${five}\n`);
			await git(repo, ["commit", "-qam", "filtered"]);
			await git(repo, ["mv", "a", "b"]);
		},
		rows: ["renamed a > b +0 -0"],
	},
	"a renamed and edited file": {
		files: { a: five },
		change: async repo => {
			await git(repo, ["mv", "a", "b"]);
			await write(repo, "b", five.replace("5", "6"));
		},
		rows: ["renamed a > b +1 -1"],
	},
	"a renamed file that is gone": {
		files: { a: five },
		change: async repo => {
			await git(repo, ["mv", "a", "b"]);
			await remove(repo, "b");
		},
		undone: ["b"],
		rows: ["deleted a +0 -5"],
	},
	"a new file under a renamed one's old name": {
		files: { a: five },
		change: async repo => {
			await git(repo, ["mv", "a", "b"]);
			await write(repo, "a", "new\n");
		},
		rows: ["modified a +1 -5", "renamed a > b +0 -0"],
	},
	"a renamed and edited large file": {
		files: { a: large("one") },
		change: async repo => {
			await git(repo, ["mv", "a", "b"]);
			await write(repo, "b", `${large("one")}two\n`);
		},
		rows: ["renamed a > b +0 -0 too large"],
	},
	"a renamed file staged before its filter failed": {
		files: { ...filtered, "d/b.bin": five },
		change: async repo => {
			await git(repo, ["mv", "d/b.bin", "d/e.bin"]);
			await write(repo, "d/e.bin", `${five}6\n`);
			await git(repo, ["add", "d/e.bin"]);
			await settle(repo);
			await failingFilter(repo, { clean: "/nope/clean", required: "true" });
		},
		rows: ["modified a +1 -1", "renamed d/b.bin > d/e.bin +1 -0"],
	},
	"a deleted file": { files: { a: "1\n" }, change: repo => remove(repo, "a"), rows: ["deleted a +0 -1"] },
	"a renamed file moved back and edited": {
		files: { a: five },
		change: async repo => {
			await git(repo, ["mv", "a", "b"]);
			await fs.rename(path.join(repo, "b"), path.join(repo, "a"));
			await write(repo, "a", `${five}6\n`);
		},
		undone: ["b"],
		rows: ["modified a +1 -0"],
	},
	"a renamed file that is gone, and a new one under its old name": {
		files: { a: five },
		change: async repo => {
			await git(repo, ["mv", "a", "b"]);
			await remove(repo, "b");
			await write(repo, "a", "new\n");
		},
		undone: ["b"],
		rows: ["modified a +1 -5"],
	},
	"an announced file that is gone again": {
		files: { a: "1\n", empty: "" },
		change: async repo => {
			await write(repo, "n", "n\n");
			await git(repo, ["add", "-N", "n"]);
			await remove(repo, "n");
			await remove(repo, "empty");
		},
		undone: ["n"],
		rows: ["deleted empty +0 -0"],
	},
	"a file announced again with the content of a deleted one": {
		files: { a: five, b: "1\n" },
		change: async repo => {
			await git(repo, ["rm", "-q", "--cached", "b"]);
			await fs.rename(path.join(repo, "a"), path.join(repo, "b"));
			await git(repo, ["add", "-N", "b"]);
		},
		rows: ["deleted a +0 -5", "modified b +4 -0"],
	},
	"a deleted file whose folder was a staged file in between": {
		files: { "a/x": five },
		change: async repo => {
			await git(repo, ["rm", "-qr", "a"]);
			await write(repo, "a", "new\n");
			await git(repo, ["add", "a"]);
			await remove(repo, "a");
			await write(repo, "a/x/z", "z\n");
		},
		undone: ["a"],
		rows: ["added a/x/z +1 -0", "deleted a/x +0 -5"],
	},
	"a file replaced by a folder with another one's content": {
		files: { deploy: five, old: `${five}6\n` },
		change: replaceByFolder,
		rows: ["deleted deploy +0 -5", "renamed old > deploy/main +0 -0"],
	},
	"a submodule at another commit": {
		files: { a: "1\n" },
		change: async repo => {
			await submodule(repo);
			await write(repo, "sub/l.txt", "2\n");
			await git(path.join(repo, "sub"), ["commit", "-qam", "next"]);
		},
		rows: ["modified sub +0 -0 not a file"],
		gitRows: ["modified sub +1 -1"],
	},
	"a submodule with changed files": {
		files: { a: "1\n" },
		change: async repo => {
			await submodule(repo);
			await write(repo, "sub/l.txt", "2\n");
		},
		rows: ["modified sub +0 -0 not a file"],
		gitRows: ["modified sub +1 -1"],
	},
	"a submodule with a new file": {
		files: { a: "1\n" },
		change: async repo => {
			await submodule(repo);
			await write(repo, "sub/new", "new\n");
		},
		rows: ["modified sub +0 -0 not a file"],
		hostRows: ["modified sub +1 -1"],
	},
	"a file, a binary file and a link replaced by submodules": {
		files: { lib: "1\n", binary: "a\0b", k: "1\n" },
		change: async repo => {
			await fs.symlink("k", path.join(repo, "link"));
			await git(repo, ["add", "link"]);
			await git(repo, ["commit", "-qm", "link"]);
			for (const name of ["lib", "binary", "link"]) await putRepository(repo, name);
			await git(repo, ["add", "lib", "binary", "link"]);
			await write(repo, "k", "2\n");
		},
		rows: ["modified binary +0 -0 binary", "modified k +1 -1", "modified lib +1 -1", "modified link +1 -1"],
	},
	"a file replaced by a repository that is not staged": {
		files: { lib: "1\n", k: "1\n" },
		change: async repo => {
			await putRepository(repo, "lib");
			await write(repo, "k", "2\n");
		},
		rows: ["modified k +1 -1", "modified lib +0 -0 not a file"],
		hostRows: ["modified k +1 -1", "modified lib +1 -1"],
	},
	"submodules replaced by a file and a link": {
		files: { k: "1\n" },
		change: async repo => {
			for (const name of ["file", "link"]) await putRepository(repo, name);
			await git(repo, ["add", "file", "link"]);
			await git(repo, ["commit", "-qm", "submodules"]);
			for (const name of ["file", "link"]) await remove(repo, name);
			await write(repo, "file", "1\n2\n");
			await fs.symlink("k", path.join(repo, "link"));
			await git(repo, ["add", "-A"]);
			await write(repo, "k", "2\n");
		},
		rows: ["modified file +2 -1", "modified k +1 -1", "modified link +1 -1"],
	},
	"a submodule replaced by a file that is not staged": {
		files: { k: "1\n" },
		change: async repo => {
			await submodule(repo);
			await remove(repo, "sub");
			await write(repo, "sub", "1\n2\n");
			await write(repo, "k", "2\n");
		},
		rows: ["modified k +1 -1", "modified sub +2 -1"],
	},
	"a renamed submodule": {
		files: { k: "1\n" },
		change: async repo => {
			await submodule(repo);
			await fs.rename(path.join(repo, "sub"), path.join(repo, "moved"));
			await git(repo, ["add", "-A"]);
			await write(repo, "k", "2\n");
		},
		rows: ["modified k +1 -1", "renamed sub > moved +0 -0"],
	},
	"a renamed submodule with changed files": {
		files: { k: "1\n" },
		change: async repo => {
			await submodule(repo);
			await fs.rename(path.join(repo, "sub"), path.join(repo, "moved"));
			await git(repo, ["add", "-A"]);
			await write(repo, "moved/l.txt", "2\n");
		},
		rows: ["renamed sub > moved +0 -0"],
		gitRows: ["renamed sub > moved +1 -1"],
	},
	"a submodule with conflicts": {
		files: { k: "1\n" },
		change: async repo => {
			await submodule(repo);
			const sub = path.join(repo, "sub");
			const commitIn = async (branch: string) => {
				await git(sub, ["checkout", "-qb", branch, "main"]);
				await git(sub, ["commit", "-q", "--allow-empty", "-m", branch]);
				await git(repo, ["commit", "-qam", branch]);
			};
			await git(repo, ["checkout", "-qb", "other"]);
			await commitIn("other");
			await git(repo, ["checkout", "-q", "main"]);
			await commitIn("mine");
			await git(repo, ["merge", "other"]).catch(() => undefined);
			await write(repo, "k", "2\n");
		},
		rows: ["modified k +1 -1", "modified sub +0 -0 not a file"],
		hostRows: ["modified k +1 -1", "modified sub +0 -0"],
	},
	...Object.fromEntries(
		["submodule.sub.ignore=untracked", "submodule.sub.ignore=all", "diff.ignoreSubmodules=untracked"].map(setting => [
			`a submodule with a new file under ${setting}`,
			{
				files: { a: "1\n" },
				change: async (repo: string) => {
					await submodule(repo);
					await write(repo, ".gitmodules", '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n');
					await git(repo, ["add", ".gitmodules"]);
					await git(repo, ["commit", "-qm", "modules"]);
					await git(repo, ["config", ...(setting.split("=") as [string, string])]);
					await write(repo, "sub/new", "new\n");
					await write(repo, "a", "2\n");
				},
				rows: ["modified a +1 -1"],
			},
		]),
	),
	"an untracked repository": {
		files: { a: "1\n" },
		change: async repo => {
			await repoWith(path.join(repo, "inner"), { x: "x\n" });
		},
		rows: ["added inner/ +0 -0 not a file"],
	},
	"changed modes": {
		files: { a: "1\n", staged: "1\n", undone: "1\n" },
		change: async repo => {
			await fs.chmod(path.join(repo, "a"), 0o755);
			for (const name of ["staged", "undone"]) await fs.chmod(path.join(repo, name), 0o755);
			await git(repo, ["add", "staged", "undone"]);
			await fs.chmod(path.join(repo, "undone"), 0o644);
		},
		undone: ["undone"],
		rows: ["modified a +0 -0", "modified staged +0 -0"],
	},
	"binary files": {
		files: { edited: "a\0b", staged: "a\0b", undone: "a\0b", touched: "a\0b" },
		change: async repo => {
			await settle(repo);
			await write(repo, "edited", "c\0d");
			for (const name of ["staged", "undone"]) await write(repo, name, "c\0d");
			await git(repo, ["add", "staged", "undone"]);
			await write(repo, "undone", "a\0b");
			await write(repo, "touched", "a\0b");
		},
		undone: ["undone"],
		rows: ["modified edited +0 -0 binary", "modified staged +0 -0 binary"],
	},
	"files that were only touched": {
		files: { a: "1\n", empty: "", k: "1\n", big: large("one") },
		change: async repo => {
			await settle(repo);
			for (const [name, text] of [
				["a", "1\n"],
				["empty", ""],
				["k", "2\n"],
				["big", large("one")],
			] as const)
				await write(repo, name, text);
		},
		rows: ["modified k +1 -1"],
	},
	"a large file that was staged and undone": {
		files: { a: large("one"), k: "1\n" },
		change: async repo => {
			await write(repo, "a", large("two"));
			await git(repo, ["add", "a"]);
			await write(repo, "a", large("one"));
			await write(repo, "k", "2\n");
		},
		undone: ["a"],
		rows: ["modified k +1 -1"],
	},
	"a file announced to the index": {
		files: { a: "1\n" },
		change: async repo => {
			await write(repo, "n", "n\n");
			await git(repo, ["add", "-N", "n"]);
		},
		rows: ["added n +1 -0"],
	},
	...Object.fromEntries(
		(
			[
				["a clean program that is missing", { clean: "/nope/clean", required: "true" }],
				["a clean program that fails", { clean: "false", required: "true" }],
				["a process program that is missing", { clean: "nope clean", process: "nope process", required: "true" }],
			] as const
		).map(([name, settings]) => [
			`changed files under a filter with ${name}`,
			{
				files: filtered,
				change: async (repo: string) => {
					await settle(repo);
					await failingFilter(repo, settings);
					await write(repo, "d/b.bin", "longer\n");
				},
				rows: ["modified a +1 -1", "modified d/b.bin +0 -0 unreadable"],
			},
		]),
	),
	"a file of the same size under a filter that fails": {
		files: filtered,
		change: async repo => {
			await settle(repo);
			await failingFilter(repo, { clean: "/nope/clean", required: "true" });
			await write(repo, "d/b.bin", "z\n");
		},
		statusFails: true,
		rows: ["modified a +1 -1", "modified d/b.bin +0 -0 unreadable"],
	},
	"a file under a filter that fails, though Git does not require it": {
		files: filtered,
		change: async repo => {
			await settle(repo);
			await failingFilter(repo, { clean: "/nope/clean" });
			await write(repo, "d/b.bin", "z\n");
		},
		// The in-process view cannot do without the filter, as Git then does.
		rows: ["modified a +1 -1", "modified d/b.bin +0 -0 unreadable"],
		gitRows: ["modified a +1 -1", "modified d/b.bin +1 -1"],
	},
	"files under two filters, one of which fails": {
		files: { ...filtered, "e.ok": "e\n", ".gitattributes": "d/*.bin filter=x\n*.ok filter=ok\n" },
		change: async repo => {
			await settle(repo);
			await git(repo, ["config", "filter.ok.clean", "tr e f"]);
			await failingFilter(repo, { clean: "/nope/clean", required: "true" });
			await write(repo, "d/b.bin", "longer\n");
			await write(repo, "e.ok", "e!\n");
		},
		rows: ["modified a +1 -1", "modified d/b.bin +0 -0 unreadable", "modified e.ok +1 -1"],
	},
	"a file no longer tracked under a filter that fails": {
		files: filtered,
		change: async repo => {
			await settle(repo);
			await git(repo, ["rm", "-q", "--cached", "d/b.bin"]);
			await failingFilter(repo, { clean: "/nope/clean", required: "true" });
			await write(repo, "d/b.bin", "longer\n");
		},
		rows: ["modified a +1 -1", "modified d/b.bin +1 -1"],
		hostRows: ["modified a +1 -1", "modified d/b.bin +0 -0 unreadable"],
	},
	"a renamed file under a filter that fails": {
		files: { ...filtered, "d/b.bin": five },
		change: async repo => {
			await settle(repo);
			await git(repo, ["mv", "d/b.bin", "d/e.bin"]);
			await failingFilter(repo, { clean: "/nope/clean", required: "true" });
			await write(repo, "d/e.bin", `${five}6\n`);
		},
		rows: ["modified a +1 -1", "renamed d/b.bin > d/e.bin +0 -0 unreadable"],
	},
	"a file staged before its filter failed": {
		files: filtered,
		change: async repo => {
			await write(repo, "d/b.bin", "longer\n");
			await git(repo, ["add", "d/b.bin"]);
			await settle(repo);
			await failingFilter(repo, { clean: "/nope/clean", required: "true" });
		},
		rows: ["modified a +1 -1", "modified d/b.bin +1 -1"],
	},
	"an added file edited after its filter failed, beside a deletion": {
		files: filtered,
		change: async repo => {
			await write(repo, "d/new.bin", "new\n");
			await git(repo, ["add", "d/new.bin"]);
			await settle(repo);
			await failingFilter(repo, { clean: "/nope/clean", required: "true" });
			await write(repo, "d/new.bin", "longer\n");
			await remove(repo, "d/c.bin");
		},
		rows: ["added d/new.bin +0 -0 unreadable", "deleted d/c.bin +0 -1", "modified a +1 -1"],
	},
	"a file with conflicts under a filter that fails": {
		files: filtered,
		change: async repo => {
			await git(repo, ["checkout", "-qb", "other"]);
			await write(repo, "d/b.bin", "other\n");
			await git(repo, ["commit", "-qam", "other"]);
			await git(repo, ["checkout", "-q", "-"]);
			await write(repo, "d/b.bin", "mine\n");
			await git(repo, ["commit", "-qam", "mine"]);
			await git(repo, ["merge", "other"]).catch(() => undefined);
			await settle(repo);
			await failingFilter(repo, { clean: "/nope/clean", required: "true" });
		},
		rows: ["modified a +1 -1", "modified d/b.bin +4 -0"],
		hostRows: ["modified a +1 -1", "modified d/b.bin +0 -0 unreadable"],
	},
	"an untracked file that cannot be read": {
		files: { a: "1\n" },
		change: async repo => {
			await write(repo, "n", "n\n");
			await fs.chmod(path.join(repo, "n"), 0);
			await write(repo, "a", "2\n");
		},
		locks: true,
		rows: ["added n +0 -0 unreadable", "modified a +1 -1"],
	},
	"a submodule whose filter fails": {
		files: { a: "1\n" },
		change: async repo => {
			await repoWith(path.join(repo, "sub"), { "l.bin": "l\n", ".gitattributes": "*.bin filter=x\n" });
			await git(repo, ["add", "sub"]);
			await git(repo, ["commit", "-qm", "submodule"]);
			await settle(path.join(repo, "sub"));
			await git(path.join(repo, "sub"), ["config", "filter.x.clean", "/nope/clean"]);
			await git(path.join(repo, "sub"), ["config", "filter.x.required", "true"]);
			await write(repo, "sub/l.bin", "m\n");
			await write(repo, "a", "2\n");
		},
		statusFails: true,
		rows: ["modified a +1 -1", "modified sub +0 -0 not a file"],
		gitRows: ["modified a +1 -1", "modified sub +0 -0 unreadable"],
		hostRows: ["modified a +1 -1", "modified sub +1 -1"],
	},
	"untracked files": {
		files: { a: "1\n" },
		change: async repo => {
			await write(repo, "d/new\nline", "x\ny\n");
			await write(repo, "d/empty", "");
			// Git takes this name for its stdin.
			await write(repo, "-", "x\ny\n");
		},
		rows: ["added - +2 -0", "added d/empty +0 -0", "added d/new\nline +2 -0"],
	},
	"lines that quote the start of a patch after a character some take for a line end": {
		files: { log: "1\n", notes: "1\n" },
		change: async repo => {
			await write(repo, "log", "1\n100%\rdiff --git a/ghost b/ghost\ntail\n");
			await write(repo, "notes", "1\n100%\u2028diff --git a/ghost b/ghost\ntail\n");
		},
		rows: ["modified log +2 -0", "modified notes +2 -0"],
	},
	"large files": {
		files: { a: "1\n", rewritten: large("one"), untracked: "1\n" },
		change: async repo => {
			// Of the same size, which Git compares line by line whatever its limit is.
			await write(repo, "rewritten", large("two"));
			await git(repo, ["rm", "-q", "--cached", "untracked"]);
			await write(repo, "untracked", large("two"));
			await write(repo, "new", large("two"));
			await write(repo, "a", "2\n");
		},
		rows: [
			"added new +0 -0 too large",
			"modified a +1 -1",
			"modified rewritten +0 -0 too large",
			"modified untracked +0 -0 too large",
		],
	},
	"large added files beside a deletion": {
		files: { a: "1\n" },
		change: async repo => {
			await write(repo, "announced", large("one"));
			await git(repo, ["add", "-N", "announced"]);
			await write(repo, "edited", "1\n");
			await write(repo, "touched", large("two"));
			await git(repo, ["add", "edited", "touched"]);
			await write(repo, "edited", large("three"));
			await fs.utimes(path.join(repo, "touched"), 1, 1);
			await remove(repo, "a");
		},
		rows: [
			"added announced +0 -0 too large",
			"added edited +0 -0 too large",
			"added touched +0 -0 too large",
			"deleted a +0 -1",
		],
	},
	"a large file replaced by a folder": {
		files: { deploy: large("one"), notes: "1\n" },
		change: async repo => {
			await remove(repo, "deploy");
			await write(repo, "deploy/main", "main\n");
			await write(repo, "deploy/two", "two\n");
			await git(repo, ["add", "-A"]);
			await write(repo, "notes", "2\n");
		},
		rows: [
			"added deploy/main +1 -0",
			"added deploy/two +1 -0",
			"deleted deploy +0 -0 too large",
			"modified notes +1 -1",
		],
	},
	"a large file moved into a folder of its name": {
		files: { deploy: large("one") },
		change: async repo => {
			await remove(repo, "deploy");
			await write(repo, "deploy/main", `${large("one")}more\n`);
			await write(repo, "deploy/two", "two\n");
			await git(repo, ["add", "-A"]);
		},
		rows: ["added deploy/two +1 -0", "renamed deploy > deploy/main +0 -0 too large"],
	},
	"names with pathspec characters": {
		files: { ":(top)c": "1\n", "[id]": "1\n", i: "1\n" },
		change: async repo => {
			await write(repo, ":(top)c", "2\n");
			await write(repo, "[id]", "2\n");
			await write(repo, "i", "2\n");
		},
		rows: ["modified :(top)c +1 -1", "modified [id] +1 -1", "modified i +1 -1"],
	},
	"a changed file that cannot be read": {
		files: { a: "1\n", k: "1\n" },
		change: async repo => {
			await write(repo, "a", "22\n");
			await fs.chmod(path.join(repo, "a"), 0);
			await write(repo, "k", "2\n");
		},
		locks: true,
		rows: ["modified a +0 -0 unreadable", "modified k +1 -1"],
	},
	"a tracked file in a folder that cannot be entered": {
		files: { "d/x": "1\n", "d/e/y": "1\n", k: "1\n" },
		change: async repo => {
			await write(repo, "k", "2\n");
			await lock(path.join(repo, "d"));
		},
		locks: true,
		rows: ["modified k +1 -1"],
	},
	"files staged before their folder was locked": {
		files: { "d/x": "1\n", "d/gone": "1\n", "d/same": "1\n", k: "1\n" },
		change: async repo => {
			await write(repo, "d/x", "2\n");
			await write(repo, "d/new", "new\n");
			await remove(repo, "d/gone");
			await git(repo, ["add", "-A"]);
			await write(repo, "k", "2\n");
			await lock(path.join(repo, "d"));
		},
		locks: true,
		rows: [
			"added d/new +0 -0 unreadable",
			"deleted d/gone +0 -1",
			"modified d/x +0 -0 unreadable",
			"modified k +1 -1",
		],
	},
	"a staged copy of a file in a folder that cannot be entered": {
		files: { "d/e/x": five, k: "1\n" },
		change: async repo => {
			await write(repo, "copy", five);
			await git(repo, ["add", "copy"]);
			await write(repo, "k", "2\n");
			await lock(path.join(repo, "d"));
		},
		locks: true,
		rows: ["added copy +5 -0", "modified k +1 -1"],
	},
	"a file moved out of a folder that cannot be entered, and edited again": {
		files: { "d/x": five, k: "1\n" },
		change: async repo => {
			await git(repo, ["mv", "d/x", "moved"]);
			await write(repo, "d/new", "new\n");
			await write(repo, "moved", `${five}6\n`);
			await write(repo, "k", "2\n");
			await lock(path.join(repo, "d"));
		},
		locks: true,
		rows: ["modified k +1 -1", "renamed d/x > moved +1 -0"],
	},
	"a submodule that cannot be entered": {
		files: { k: "1\n" },
		change: async repo => {
			await submodule(repo);
			await write(repo, "k", "2\n");
			await lock(path.join(repo, "sub"));
		},
		locks: true,
		rows: ["modified k +1 -1"],
	},
	"a tracked and a new file replaced by named pipes": {
		files: { lib: "1\n", k: "1\n" },
		change: async repo => {
			await write(repo, "new", "new\n");
			await git(repo, ["add", "new"]);
			for (const name of ["lib", "new"]) {
				await remove(repo, name);
				expect(Bun.spawnSync(["mkfifo", path.join(repo, name)]).exitCode).toBe(0);
			}
			await write(repo, "k", "2\n");
		},
		pipes: true,
		rows: ["added new +0 -0 not a file", "modified k +1 -1", "modified lib +0 -0 not a file"],
	},
	"a folder replaced by a staged file that cannot be read": {
		// The last name is what a glob for the unreadable file could spell.
		files: { "deploy/main": "1\n", k: "1\n", "\\deploy": "1\n" },
		change: async repo => {
			await remove(repo, "deploy");
			await write(repo, "deploy", "new\n");
			await git(repo, ["add", "-A"]);
			await write(repo, "deploy", "newer\n");
			await fs.chmod(path.join(repo, "deploy"), 0);
			await write(repo, "k", "2\n");
			await write(repo, "\\deploy", "2\n");
		},
		locks: true,
		rows: [
			"added deploy +0 -0 unreadable",
			"deleted deploy/main +0 -1",
			"modified \\deploy +1 -1",
			"modified k +1 -1",
		],
	},
	"a file replaced by a folder with a staged file that cannot be read": {
		files: { deploy: "1\n" },
		change: async repo => {
			await remove(repo, "deploy");
			await write(repo, "deploy/main", "new\n");
			await git(repo, ["add", "-A"]);
			await write(repo, "deploy/main", "newer\n");
			await fs.chmod(path.join(repo, "deploy/main"), 0);
		},
		locks: true,
		rows: ["added deploy/main +0 -0 unreadable", "deleted deploy +0 -1"],
	},
	"files with pathspec characters that cannot be read": {
		files: { "[a]*": "1\n", a1: "1\n", "\\b": "1\n", b: "1\n", 日: "1\n" },
		change: async repo => {
			for (const name of ["[a]*", "\\b", "日"]) {
				await write(repo, name, "22\n");
				await fs.chmod(path.join(repo, name), 0);
			}
			await write(repo, "a1", "2\n");
			await write(repo, "b", "2\n");
		},
		locks: true,
		rows: [
			"modified [a]* +0 -0 unreadable",
			"modified \\b +0 -0 unreadable",
			"modified a1 +1 -1",
			"modified b +1 -1",
			"modified 日 +0 -0 unreadable",
		],
	},
};

const openOnHost = async (repo: string): Promise<GitSource> => {
	fakeSshTransport(() => root);
	const target = { name: "box", host: "box" };
	return new RemoteGit(target, await openRemoteWorktree(target, repo, signal));
};
const sources: Record<string, (repo: string) => Promise<GitSource>> = {
	"on this machine": async repo => new LocalGit(vcs.git(repo)!),
	"on this machine with reftable refs": async repo => {
		await git(repo, ["refs", "migrate", "--ref-format=reftable"]);
		const found = vcs.git(repo)!;
		expect(found.info().isReftable).toBe(true);
		return new LocalGit(found);
	},
	"on a host": openOnHost,
	"on a host with reftable refs": async repo => {
		await git(repo, ["refs", "migrate", "--ref-format=reftable"]);
		return openOnHost(repo);
	},
};
const places = Object.keys(sources).filter(place => canMigrateRefs || !place.includes("reftable"));

describe("Uncommitted", () => {
	const canLock = process.platform !== "win32" && process.getuid?.() !== 0;
	const testable = Object.keys(states).filter(
		state => (canLock || !states[state]!.locks) && (process.platform !== "win32" || !states[state]!.pipes),
	);
	const cases = testable.flatMap(state => places.map(place => [state, place] as const));

	it.each(cases)("lists %s %s once, as git status names it", async (state, place) => {
		const { files, change, undone = [], rows, gitRows, hostRows, statusFails } = states[state]!;
		const repo = await repoWith(path.join(root, "garden"), files);
		await change(repo);
		const source = await sources[place]!(repo);
		const listing = await source.list("uncommitted", signal);

		if (statusFails) await expect(git(repo, ["status", "--porcelain"])).rejects.toThrow();
		const named = (
			await git(repo, [...(statusFails ? NO_FILTER : []), "status", "--porcelain", "-z", "-uall", "--no-renames"])
		).split("\0");
		const expected = new Set(
			named.map(entry => entry.slice(3)).filter(file => file !== "" && !undone.includes(file)),
		);
		const listed = listing.files.flatMap(file => [file.path, ...(file.oldPath !== undefined ? [file.oldPath] : [])]);
		expect(new Set(listed)).toEqual(expected);

		const shown = listing.files.map(file => {
			const name = file.oldPath !== undefined ? `${file.oldPath} > ${file.path}` : file.path;
			return `${file.status} ${name} +${file.added} -${file.removed}${file.contentMissing ? ` ${file.contentMissing}` : ""}`;
		});
		expect(shown.sort()).toEqual(
			(place.startsWith("on a host") && hostRows) || (place !== "on this machine" && gitRows) || rows,
		);
		for (const file of listing.files) {
			if (file.contentMissing) continue;
			const patch = await source.patch("uncommitted", file, listing.direct.has(file.path), signal);
			const counts = splitPatchSections(patch).map(countPatchLines);
			const sum = (side: "added" | "removed") => counts.reduce((total, count) => total + count[side], 0);
			expect([file.path, sum("added"), sum("removed")]).toEqual([file.path, file.added, file.removed]);
		}
	});

	it.each(places)("only reads the repository %s", async place => {
		const repo = await repoWith(path.join(root, "garden"), { a: "1\n", k: "1\n", big: large("one") });
		await settle(repo);
		const source = await sources[place]!(repo);
		const ran = path.join(root, "hook-ran");
		const hook = path.join(repo, ".git/hooks/post-index-change");
		await Bun.write(hook, `#!/bin/sh\necho ran >> '${ran}'\n`);
		await fs.chmod(hook, 0o755);
		await git(repo, ["config", "diff.autoRefreshIndex", "true"]);
		await write(repo, "a", "1\n");
		await write(repo, "big", large("one"));
		await write(repo, "k", "2\n");
		const index = path.join(repo, ".git/index");
		const state = async () => ({
			bytes: Bun.hash(await fs.readFile(index)),
			mtime: (await fs.stat(index, { bigint: true })).mtimeNs,
			ran: await fs.exists(ran),
		});
		const before = await state();
		const { files, direct } = await source.list("uncommitted", signal);
		expect(files.map(file => file.path)).toEqual(["k"]);
		expect(await source.patch("uncommitted", files[0], direct.has("k"), signal)).toContain("+2");
		expect(before.ran).toBe(false);
		expect(await state()).toEqual(before);
		// The hook does run once something writes the index.
		await git(repo, ["update-index", "-q", "--refresh"]);
		expect(await fs.exists(ran)).toBe(true);
	});
});

it.each(places)("tells large deleted, added and modified files apart in every scope %s", async place => {
	const repo = await repoWith(path.join(root, "garden"), {
		changed: large("one"),
		gone: large("two"),
		removed: large("three"),
	});
	await git(repo, ["switch", "-qc", "topic"]);
	await write(repo, "changed", large("four"));
	await write(repo, "fresh", large("five"));
	await remove(repo, "gone");
	await git(repo, ["rm", "-q", "removed"]);
	await git(repo, ["add", "fresh"]);
	const source = await sources[place]!(repo);
	const list = async (scope: GitScope) =>
		(await source.list(scope, signal)).files.map(file => `${file.status} ${file.path} ${file.contentMissing}`).sort();
	const expected = [
		"added fresh too large",
		"deleted gone too large",
		"deleted removed too large",
		"modified changed too large",
	];
	expect(await list("uncommitted")).toEqual(expected);
	await git(repo, ["commit", "-qam", "change them"]);
	expect(await list("branch")).toEqual(expected);
	expect(await list({ commit: (await git(repo, ["rev-parse", "HEAD"])).trim() })).toEqual(expected);
});

it.each(places)(
	"lists files and submodules that replaced each other, and a renamed one, in commits %s",
	async place => {
		const repo = await repoWith(path.join(root, "garden"), { lib: "1\n", k: "1\n" });
		for (const name of ["sub", "old"]) await putRepository(repo, name);
		await git(repo, ["add", "sub", "old"]);
		await git(repo, ["commit", "-qm", "submodules"]);
		await git(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
		await git(repo, ["switch", "-qc", "topic"]);
		await putRepository(repo, "lib");
		await remove(repo, "sub");
		await write(repo, "sub", "1\n2\n");
		await fs.rename(path.join(repo, "old"), path.join(repo, "renamed"));
		await write(repo, "k", "2\n");
		await git(repo, ["add", "-A"]);
		await git(repo, ["commit", "-qm", "replace them"]);
		const source = await sources[place]!(repo);
		for (const scope of ["branch", { commit: (await git(repo, ["rev-parse", "HEAD"])).trim() }] as const) {
			const { files, direct } = await source.list(scope, signal);
			expect(files.map(file => `${file.status} ${file.path} +${file.added} -${file.removed}`).sort()).toEqual([
				"modified k +1 -1",
				"modified lib +1 -1",
				"modified sub +2 -1",
				"renamed renamed +0 -0",
			]);
			for (const file of files) {
				const patch = await source.patch(scope, file, direct.has(file.path), signal);
				const counts = splitPatchSections(patch).map(countPatchLines);
				const sum = (side: "added" | "removed") => counts.reduce((total, count) => total + count[side], 0);
				expect([file.path, sum("added"), sum("removed")]).toEqual([file.path, file.added, file.removed]);
			}
		}
	},
);

it.each(places)("compares the oldest commit of a shallow clone with nothing %s", async place => {
	const origin = await repoWith(path.join(root, "origin"), { a: "1\n", b: "1\n" });
	for (const text of ["2\n", "3\n"]) {
		await write(origin, "a", text);
		await git(origin, ["commit", "-qam", `write ${text}`]);
	}
	const repo = path.join(root, "garden");
	await git(root, ["clone", "-q", "--depth=2", `file://${origin}`, repo]);
	const source = await sources[place]!(repo);
	const { commits } = await source.history(signal);
	const listed = commits.map(async ({ id }) => {
		const { files } = await source.list({ commit: id }, signal);
		const patch = await source.patch({ commit: id }, files[0]!, false, signal);
		return [
			...files.map(file => `${file.status} ${file.path} +${file.added} -${file.removed}`),
			countPatchLines(patch),
		];
	});
	expect(await Promise.all(listed)).toEqual([
		["modified a +1 -1", { added: 1, removed: 1 }],
		["added a +1 -0", "added b +1 -0", { added: 1, removed: 0 }],
	]);
	await git(repo, ["config", "user.name", "Ann"]);
	await git(repo, ["config", "user.email", "ann@example.com"]);
	await write(repo, "b", "2\n");
	await git(repo, ["commit", "-qam", "edit b"]);
	const { files } = await source.list("branch", signal);
	expect(files.map(file => `${file.status} ${file.path}`)).toEqual(["modified b"]);
});

it.each(places)("lists the folder that replaced a large file in a commit %s", async place => {
	const repo = await repoWith(path.join(root, "garden"), { deploy: large("one") });
	await remove(repo, "deploy");
	await write(repo, "deploy/main", "main\n");
	await write(repo, "deploy/two", "two\n");
	await git(repo, ["add", "-A"]);
	await git(repo, ["commit", "-qm", "folder"]);
	const source = await sources[place]!(repo);
	const { files } = await source.list({ commit: (await git(repo, ["rev-parse", "HEAD"])).trim() }, signal);
	expect(files.map(file => `${file.status} ${file.path}`).sort()).toEqual([
		"added deploy/main",
		"added deploy/two",
		"deleted deploy",
	]);
});

it.each(places)(
	"lists files whose patches together are too much to render %s",
	async place => {
		const line = "a line of the export\n";
		const text = line.repeat((7 * 1024 * 1024) / line.length);
		const count = text.length / line.length;
		const moved = Array.from({ length: 100 }, (_, i) => `row ${i}\n`).join("");
		const repo = await repoWith(path.join(root, "garden"), { notes: "1\n", from: moved });
		const names = Array.from({ length: 10 }, (_, i) => `export${i}`);
		for (const name of names) await write(repo, name, text);
		await git(repo, ["mv", "from", "to"]);
		await write(repo, "to", `${moved}more\n`);
		await write(repo, "notes", "2\n");
		// Git names no file by the damaged name the native layer gives this one.
		const damaged = process.platform === "linux";
		if (damaged) await fs.writeFile(Buffer.concat([Buffer.from(`${repo}/z`), Buffer.from([0xe9])]), "z\n");
		await git(repo, ["add", "-A"]);
		const source = await sources[place]!(repo);
		const list = async (scope: GitScope) =>
			(await source.list(scope, signal)).files
				.map(file => `${file.status} ${file.path.toWellFormed()} ${file.added} ${file.removed}`)
				.sort();
		const expected = [
			...names.map(name => `added ${name} ${count} 0`),
			...(damaged ? ["added z\ufffd 1 0"] : []),
			"modified notes 1 1",
			"renamed to 1 0",
		];
		const uncommitted = place.startsWith("on this machine")
			? expected.map(row => row.replace("z\ufffd 1 0", "z\ufffd 0 0"))
			: expected;
		expect(await list("uncommitted")).toEqual(uncommitted);
		await git(repo, ["commit", "-qm", "export"]);
		expect(await list("branch")).toEqual(expected);
		expect(await list({ commit: (await git(repo, ["rev-parse", "HEAD"])).trim() })).toEqual(expected);
	},
	60_000,
);

it.each(places)(
	"lists a file whose many small changes have more headers than text %s",
	async place => {
		// Git repeats the line above that looks like the start of a function in every header.
		const title = `${"title".repeat(16)}\n`;
		const times = 1_000_000;
		const repo = await repoWith(path.join(root, "garden"), { a: title + "1\n\n".repeat(times), k: "1\n" });
		await write(repo, "a", title + "2\n\n".repeat(times));
		await write(repo, "k", "2\n");
		const { files } = await (await sources[place]!(repo)).list("uncommitted", signal);
		expect(files.map(file => [file.path, file.added, file.removed]).sort()).toEqual([
			["a", times, times],
			["k", 1, 1],
		]);
	},
	60_000,
);

it.each(places)(
	"shows a change below more than a million short lines on its line %s",
	async place => {
		const text = (line: string) => `${"0\n".repeat(1_400_000)}${line}\n${"0\n".repeat(99_999)}`;
		const repo = await repoWith(path.join(root, "garden"), { n: text("old") });
		await write(repo, "n", text("new"));
		const source = await sources[place]!(repo);
		const { files, direct } = await source.list("uncommitted", signal);
		const patch = await source.patch("uncommitted", files[0]!, direct.has("n"), signal);
		// Unchanged, removed, added and unchanged lines.
		expect(diffSides(patch).streamResult.runs.map(run => run.count)).toEqual([1_400_000, 1, 1, 99_999]);
	},
	60_000,
);

const lines = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n";
const edited = lines.replace("five", "5");
/** What `d/x` has, unlike anything in `a`. */
const held = lines.toUpperCase();
const move = async (repo: string, from: string, to: string, text = lines) => {
	await remove(repo, from);
	await write(repo, to, text);
};

/** Changes of `a`, `d/x` and `empty`, before anything is staged. */
const changes: Record<string, (repo: string) => Promise<unknown>> = {
	"a file replaced by a folder": repo => move(repo, "a", "a/x", "new\n"),
	"a file replaced by a folder that holds it": repo => move(repo, "a", "a/x"),
	"a folder replaced by a file": repo => move(repo, "d", "d", "new\n"),
	"a folder replaced by the file it held": repo => move(repo, "d", "d", held),
	"a renamed file": repo => move(repo, "a", "b"),
	"a renamed and edited file": repo => move(repo, "a", "b", edited),
	"a renamed empty file": repo => move(repo, "empty", "none", ""),
	"a file renamed beside a new one under its old name": async repo => {
		await move(repo, "a", "b");
		await write(repo, "a", "new\n");
	},
	"a renamed file beside one announced under its old name": async repo => {
		await git(repo, ["mv", "a", "b"]);
		await write(repo, "a", "new\n");
		await git(repo, ["add", "-N", "a"]);
	},
	"a copied file": repo => write(repo, "b", lines),
	"a copied file whose source was edited": async repo => {
		await write(repo, "b", lines);
		await write(repo, "a", edited);
	},
	"a copied and edited file": repo => write(repo, "b", edited),
};

const stages: Record<string, (repo: string) => Promise<unknown>> = {
	staged: repo => git(repo, ["add", "-A"]),
	unstaged: async () => undefined,
	announced: repo => git(repo, ["add", "-N", "."]),
	"staged and edited again": async repo => {
		await git(repo, ["add", "-A"]);
		for (const name of ["b", "a/x", "d"]) {
			const target = path.join(repo, name);
			if ((await fs.stat(target).catch(() => undefined))?.isFile()) await fs.appendFile(target, "more\n");
		}
	},
};

const settings = ["unset", "false", "true", "copies"];
const every = settings.flatMap(status => settings.map(diff => [status, diff] as const));
const same = settings.map(value => [value, value] as const);

/** Paths and renames in the fields of `git status --porcelain -z`. */
const namedBy = (status: string) => {
	const fields = status.split("\0").filter(Boolean);
	const entries: { code: string; path: string; oldPath?: string }[] = [];
	for (let at = 0; at < fields.length; at++) {
		const code = fields[at]!.slice(0, 2);
		entries.push({ code, path: fields[at]!.slice(3), ...(/[RC]/.test(code) ? { oldPath: fields[++at] } : {}) });
	}
	return entries;
};
const totalOf = (numstat: string) =>
	numstat
		.split("\n")
		.map(line => line.split("\t"))
		.reduce(([added, removed], [more, less]) => [added + (Number(more) || 0), removed + (Number(less) || 0)], [0, 0]);
const uniqueNames = (rows: readonly { path: string; oldPath?: string }[]) =>
	[...new Set(rows.flatMap(row => (row.oldPath === undefined ? [row.path] : [row.path, row.oldPath])))].sort();

describe("whatever the rename settings of the user are", () => {
	const variants: [place: string, failing: boolean, pairs: readonly (readonly [string, string])[]][] = [
		["on this machine", false, every],
		["on this machine", true, same],
		["on this machine with reftable refs", false, same],
		["on a host", false, [same[0]!, same[3]!]],
	];
	const cases = variants
		.filter(([place]) => places.includes(place))
		.flatMap(([place, failing, pairs]) =>
			Object.keys(changes).flatMap(change =>
				Object.keys(stages).map(
					stage => [change, stage, failing ? "beside a failing filter " : "", place, failing, pairs] as const,
				),
			),
		);

	it.each(cases)(
		"lists %s, %s, once %s%s",
		async (change, stage, _beside, place, failing, pairs) => {
			const repo = await repoWith(path.join(root, "garden"), {
				a: lines,
				"d/x": held,
				empty: "",
				k: "1\n",
				"z.bin": "z\n",
				".gitattributes": "z.bin filter=x\n",
			});
			await changes[change]!(repo);
			await stages[stage]!(repo);
			if (failing) {
				await settle(repo);
				await failingFilter(repo, { clean: "/nope/clean", required: "true" }, "k");
				await write(repo, "z.bin", "longer\n");
			} else await write(repo, "k", "2\n");
			await write(repo, "zz", "untracked\n");
			const source = await sources[place]!(repo);
			for (const [status, diff] of pairs) {
				for (const [name, value] of [
					["status.renames", status],
					["diff.renames", diff],
				] as const) {
					if (value === "unset") await git(repo, ["config", "--unset", name]).catch(() => undefined);
					else await git(repo, ["config", name, value]);
				}
				const where = `status.renames ${status}, diff.renames ${diff}`;
				const { files, direct } = await source.list("uncommitted", signal);
				const named = namedBy(
					await git(repo, [...NO_FILTER, "-c", "status.renames=true", "status", "--porcelain", "-z", "-uall"]),
				);
				const paths = files.map(file => file.path);
				expect([where, paths.length]).toEqual([where, new Set(paths).size]);
				expect([where, ...uniqueNames(files)]).toEqual([where, ...uniqueNames(named)]);
				// Once Git tracks a new file under the old name, that one is the changed file, as in `git diff HEAD`.
				const tracked = new Set(named.filter(({ code }) => code !== "??").map(entry => entry.path));
				for (const entry of named.filter(({ code, oldPath }) => code[0] === "R" && !tracked.has(oldPath!)))
					expect([where, files.find(file => file.path === entry.path)?.oldPath]).toEqual([where, entry.oldPath]);
				const renames = files.some(file => file.status === "renamed") ? "-M" : "--no-renames";
				const [added, removed] = totalOf(
					await git(repo, [...NO_FILTER, "diff", "--numstat", renames, "HEAD", "--", ".", ":(exclude)z.bin"]),
				);
				const untracked = named.filter(({ code }) => code === "??").map(entry => entry.path);
				let more = 0;
				for (const name of untracked) more += (await Bun.file(path.join(repo, name)).text()).split("\n").length - 1;
				const sum = (side: "added" | "removed") => files.reduce((total, file) => total + file[side], 0);
				expect([where, sum("added"), sum("removed")]).toEqual([where, added! + more, removed]);
				if (status !== diff) continue;
				for (const file of files) {
					if (file.contentMissing) continue;
					const patch = await source.patch("uncommitted", file, direct.has(file.path), signal);
					const counts = splitPatchSections(patch).map(countPatchLines);
					const shown = (side: "added" | "removed") => counts.reduce((total, count) => total + count[side], 0);
					expect([where, file.path, shown("added"), shown("removed")]).toEqual([
						where,
						file.path,
						file.added,
						file.removed,
					]);
				}
			}
			if (stage !== "staged" || failing) return;
			await git(repo, ["add", "-A"]);
			await git(repo, ["commit", "-qm", "change"]);
			const head = (await git(repo, ["rev-parse", "HEAD"])).trim();
			const inCommit = ["diff", "-M", "refs/remotes/origin/main", "HEAD"];
			const [added, removed] = totalOf(await git(repo, [...inCommit, "--numstat"]));
			const fields = (await git(repo, [...inCommit, "--name-status", "-z"])).split("\0").filter(Boolean);
			const names = new Set(fields.filter(field => !/^(?:[AMDT]|R\d+)$/.test(field)));
			for (const [status, diff] of pairs) {
				if (status !== diff) continue;
				if (diff === "unset") await git(repo, ["config", "--unset", "diff.renames"]).catch(() => undefined);
				else await git(repo, ["config", "diff.renames", diff]);
				for (const scope of ["branch", { commit: head }] as const) {
					const { files } = await source.list(scope, signal);
					const sum = (side: "added" | "removed") => files.reduce((total, file) => total + file[side], 0);
					expect([diff, files.length, ...uniqueNames(files)]).toEqual([
						diff,
						new Set(files.map(file => file.path)).size,
						...[...names].sort(),
					]);
					expect([diff, sum("added"), sum("removed")]).toEqual([diff, added, removed]);
				}
			}
		},
		60_000,
	);
});

it.each(places)("shows a deleted file whose name a folder took in every scope %s", async place => {
	const repo = await repoWith(path.join(root, "garden"), { deploy: five, old: `${five}6\n` });
	await git(repo, ["switch", "-qc", "topic"]);
	await replaceByFolder(repo);
	const source = await sources[place]!(repo);
	const removed = async (scope: GitScope) => {
		const { files, direct } = await source.list(scope, signal);
		const file = files.find(({ path }) => path === "deploy")!;
		return [file.status, countPatchLines(await source.patch(scope, file, direct.has("deploy"), signal)).removed];
	};
	expect(await removed("uncommitted")).toEqual(["deleted", 5]);
	await git(repo, ["commit", "-qm", "replace them"]);
	expect(await removed("branch")).toEqual(["deleted", 5]);
	expect(await removed({ commit: (await git(repo, ["rev-parse", "HEAD"])).trim() })).toEqual(["deleted", 5]);
});

/** Random numbers from 0 to `below`, the same ones for each `seed`. */
function randomOf(seed: number): (below: number) => number {
	let state = seed;
	return below => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
	};
}

describe("after random commands", () => {
	// Each of the first ones once found a mistake.
	const found = [284, 336, 567, 587, 724, 903, 1365, 1394, 2093, 2134, 2270, 5550];
	const seeds = [...found, ...Array.from({ length: 12 }, (_, seed) => seed + 1)];
	const names = ["a", "a/x", "a/x/z", "b", "b/y", "d/x", "d"];
	const linesIn = (text: string) => text.split("\n").length - 1;

	it.each(seeds)("lists what Git would commit, seed %i", async seed => {
		const random = randomOf(seed);
		const pick = () => names[random(names.length)]!;
		const text = () => {
			const kind = "kmp"[random(3)];
			return `${Array.from({ length: 8 }, (_, line) => `${kind} ${line}\n`).join("")}${"more\n".repeat(random(3))}`;
		};
		const repo = path.join(root, "garden");
		/** Writes `name`, in place of whatever keeps it from being a file. */
		const put = async (name: string) => {
			for (let at = name.indexOf("/"); at !== -1; at = name.indexOf("/", at + 1)) {
				const above = path.join(repo, name.slice(0, at));
				if ((await fs.lstat(above).catch(() => undefined))?.isFile()) await fs.rm(above);
			}
			await fs.rm(path.join(repo, name), { recursive: true, force: true });
			await write(repo, name, text());
		};
		await repoWith(repo, { k: "k\n" });
		for (let i = 0; i < 4; i++) await put(pick());
		await git(repo, ["add", "-A"]);
		await git(repo, ["commit", "-qm", "files", "--allow-empty"]);
		if (canMigrateRefs && seed % 4 === 0) await git(repo, ["refs", "migrate", "--ref-format=reftable"]);

		const ran: string[] = [];
		const steps: Record<string, (name: string, other: string) => Promise<unknown>> = {
			write: put,
			edit: name => fs.appendFile(path.join(repo, name), "edited\n"),
			delete: name => fs.rm(path.join(repo, name), { recursive: true }),
			move: (name, other) => fs.rename(path.join(repo, name), path.join(repo, other)),
			"git mv": (name, other) => git(repo, ["mv", name, other]),
			"git add": name => git(repo, ["add", "-A", "--", name]),
			"git add -A": () => git(repo, ["add", "-A"]),
			"git add -N": name => git(repo, ["add", "-N", "--", name]),
			"git rm --cached": name => git(repo, ["rm", "-rfq", "--cached", "--", name]),
		};
		const kinds = Object.keys(steps);
		for (let i = 0; i < 9; i++) {
			const there = (await Array.fromAsync(new Bun.Glob("**").scan({ cwd: repo }))).sort();
			const [kind, other] = [kinds[random(kinds.length)]!, pick()];
			const name = random(4) > 0 ? (there[random(there.length)] ?? other) : pick();
			// Many steps cannot work on what is there, and then change nothing.
			const done = await steps[kind]!(name, other).then(
				() => true,
				() => false,
			);
			if (done) ran.push(`${kind} ${name} ${other}`);
		}

		const copy = path.join(root, "index");
		await fs.copyFile(path.join(repo, ".git/index"), copy);
		const status = await git(repo, ["status", "--porcelain", "-uall"]);
		const tracked = new Set((await git(repo, ["ls-files", "-z"])).split("\0"));
		await git(repo, ["add", "-A"], { GIT_INDEX_FILE: copy });
		const compare = ["diff", "--cached", "--no-renames", "-z", "HEAD"];
		const kindsOf = (await git(repo, [...compare, "--name-status"], { GIT_INDEX_FILE: copy })).split("\0");
		const truth = new Map<string, string>();
		for (const line of (await git(repo, [...compare, "--numstat"], { GIT_INDEX_FILE: copy })).split("\0")) {
			const [added, removed, name] = line.split("\t");
			if (name === undefined) continue;
			const kind = { A: "added", D: "deleted", M: "modified" }[kindsOf[kindsOf.indexOf(name) - 1]!];
			truth.set(name, `${kind} +${added} -${removed}`);
		}

		for (const place of ["on this machine", "on a host"]) {
			const source = await sources[place]!(repo);
			const { files, direct } = await source.list("uncommitted", signal);
			const about = { seed, place, ran, status };
			const paths = files.map(file => file.path);
			expect({ ...about, paths: paths.length }).toEqual({ ...about, paths: new Set(paths).size });
			const listed = new Map<string, string>();
			for (const { path: name, oldPath, status, added, removed } of files) {
				if (status !== "renamed") {
					// Git no longer tracks it, but it is as it was at HEAD: `git status` names it all the same.
					const same = status === "modified" && added + removed === 0 && !truth.has(name) && !tracked.has(name);
					if (!same) listed.set(name, `${status} +${added} -${removed}`);
					continue;
				}
				listed.set(name, `added +${linesIn(await Bun.file(path.join(repo, name)).text())} -0`);
				if (!paths.includes(oldPath!))
					listed.set(oldPath!, `deleted +0 -${linesIn(await git(repo, ["show", `HEAD:${oldPath}`]))}`);
			}
			const sorted = (rows: Map<string, string>) => Object.fromEntries([...rows].sort());
			expect({ ...about, rows: sorted(listed) }).toEqual({ ...about, rows: sorted(truth) });
			for (const file of files) {
				const patch = await source.patch("uncommitted", file, direct.has(file.path), signal);
				const counts = splitPatchSections(patch).map(countPatchLines);
				const sum = (side: "added" | "removed") => counts.reduce((total, count) => total + count[side], 0);
				expect({ ...about, file: file.path, added: sum("added"), removed: sum("removed") }).toEqual({
					...about,
					file: file.path,
					added: file.added,
					removed: file.removed,
				});
			}
		}
	});
});

it.each<[string, string[][], RegExp]>([
	["on an unrelated branch", [["commit", "-q", "--allow-empty", "-m", "unrelated"]], /no commit in common/],
	["before the branch has a commit", [], /no commit in common/],
	[
		"without a default branch",
		[
			["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"],
			["update-ref", "-d", "refs/remotes/origin/main"],
		],
		/No default branch of a remote is known/,
	],
])("says here and on a host why a branch cannot be compared: %s", async (_, steps, reason) => {
	const root = await tempDir();
	const repo = await repoWith(path.join(root, "repo"), { a: "1\n" });
	await git(repo, ["switch", "-q", "--orphan", "topic"]);
	for (const step of steps) await git(repo, step);
	fakeSshTransport(() => root);
	const target = { name: "box", host: "box" };
	const remote = new RemoteGit(target, await openRemoteWorktree(target, repo, signal));
	for (const source of [new LocalGit(vcs.git(repo)!), remote]) {
		await expect(source.list("branch", signal)).rejects.toThrow(reason);
	}
});

it.each<[string, Record<string, string>]>([
	["the remote renamed the default branch", { "origin/HEAD": "origin/old", "origin/main": "base" }],
	["only its old name is known", { "origin/HEAD": "origin/old", "origin/master": "base" }],
	[
		"another remote names one",
		{ "origin/HEAD": "origin/old", "upstream/HEAD": "upstream/dev", "upstream/dev": "base", "origin/main": "start" },
	],
	["no remote names one", { "origin/main": "base", "origin/master": "start" }],
	["a remote names one", { "origin/HEAD": "origin/dev", "origin/dev": "base", "origin/main": "start" }],
])("compares a branch with the same commit here and on a host: %s", async (_, refs) => {
	const root = await tempDir();
	const repo = await repoWith(path.join(root, "repo"), { a: "1\n" });
	await git(repo, ["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"]);
	await git(repo, ["update-ref", "-d", "refs/remotes/origin/main"]);
	await git(repo, ["tag", "start"]);
	await write(repo, "a", "2\n");
	await git(repo, ["commit", "-qam", "base work"]);
	await git(repo, ["tag", "base"]);
	for (const [name, target] of Object.entries(refs)) {
		const ref = `refs/remotes/${name}`;
		if (name.endsWith("/HEAD")) await git(repo, ["symbolic-ref", ref, `refs/remotes/${target}`]);
		else await git(repo, ["update-ref", ref, target]);
	}
	await write(repo, "t", "1\n");
	await git(repo, ["add", "t"]);
	await git(repo, ["commit", "-qm", "topic work"]);
	fakeSshTransport(() => root);
	const target = { name: "box", host: "box" };
	const local = new LocalGit(vcs.git(repo)!);
	for (const source of [local, new RemoteGit(target, await openRemoteWorktree(target, repo, signal))]) {
		const { files } = await source.list("branch", signal);
		expect(files.map(file => file.path)).toEqual(["t"]);
	}
	const { commits, branch } = await local.history(signal);
	expect(commits.filter(commit => branch?.has(commit.id)).map(commit => commit.subject)).toEqual(["topic work"]);
});
