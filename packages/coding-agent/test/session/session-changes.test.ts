import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { executeBash } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { LocalGit } from "@oh-my-pi/pi-coding-agent/session/session-changes/git-source";
import type { ChangedFile, ChangeGroup } from "@oh-my-pi/pi-coding-agent/session/session-changes/types";
import { persistedShellTrace } from "@oh-my-pi/pi-coding-agent/tools/shell-viz";
import { diffSides } from "../../src/ui/apps/session-changes/app-model";
import { aroundNow, collectGroups, repoWith, SessionFixture } from "../helpers/session-changes-fixture";
import { cleanupTempDirs, git, tempDir } from "../helpers/tcodingagen38";
import { usePlatformEnv } from "../helpers/ucodingagen14";

const signal = new AbortController().signal;
/** Taking away the permission to read stops the user who runs the tests. */
const canLock = process.platform !== "win32" && process.getuid?.() !== 0;
const setPlatform = usePlatformEnv();

let root: string;
let session: SessionFixture;

beforeEach(async () => {
	root = await tempDir();
	await fs.mkdir(path.join(root, "chat"));
	session = new SessionFixture(path.join(root, "sessions"), path.join(root, "chat"));
});
afterEach(async () => {
	vi.restoreAllMocks();
	await cleanupTempDirs();
});

const summary = (file: ChangedFile) => [file.path, file.status, file.added, file.removed, file.agents];
const only = (groups: ChangeGroup[]): ChangeGroup => {
	expect(groups).toHaveLength(1);
	return groups[0];
};

describe("session changes on this machine", () => {
	it("finds the repository of an edit when the chat's folder is in none", async () => {
		const repo = await repoWith(path.join(root, "garden"), { "src/a.txt": "one\ntwo\n" });
		session.write("Main", path.join(repo, "src/a.txt"), "one\ntwo\n", "one\nTWO\nthree\n");
		session.write("Main", path.join(root, "chat/note.md"), null, "hello\n");
		const groups = await collectGroups(await session.open());
		expect(groups.map(group => [group.repo, group.worktree, group.branch, group.files.map(summary)])).toEqual([
			["garden", repo, "main", [["src/a.txt", "modified", 2, 1, ["Main"]]]],
			[undefined, undefined, undefined, [[path.join(root, "chat/note.md"), "added", 1, 0, ["Main"]]]],
		]);
	});

	it("names files with slashes on Windows, so Git scopes know their worker", async () => {
		const repo = await repoWith(path.join(root, "garden"), { "src/a.txt": "one\n" });
		const file = path.join(repo, "src/a.txt");
		await Bun.write(file, "two\n");
		session.write("Ann", file, "one\n", "two\n");
		const changes = await session.open();
		const { relative } = path;
		vi.spyOn(path, "relative").mockImplementation((from, to) => relative(from, to).replaceAll("/", "\\"));
		setPlatform("win32");
		const group = only(await collectGroups(changes));
		const expected = [["src/a.txt", "modified", 1, 1, ["Ann"]]];
		expect(group.files.map(summary)).toEqual(expected);
		expect((await changes.files(group.id, "uncommitted", signal)).map(summary)).toEqual(expected);
	});

	it("keeps two worktrees of one repository apart, each with its worker", async () => {
		const repo = await repoWith(path.join(root, "garden"), { "a.txt": "one\n" });
		for (const name of ["red", "blue"]) await git(repo, ["worktree", "add", "-q", "-b", name, path.join(root, name)]);
		session.write("RedWorker", path.join(root, "red/a.txt"), "one\n", "red\n");
		session.write("BlueWorker", path.join(root, "blue/a.txt"), "one\n", "blue\n");
		const groups = await collectGroups(await session.open());
		expect(groups.map(group => [group.repo, group.worktree, group.branch, group.agents])).toEqual([
			["garden", path.join(root, "red"), "red", ["RedWorker"]],
			["garden", path.join(root, "blue"), "blue", ["BlueWorker"]],
		]);
	});

	it("shows the net diff of a file two workers edited, with both whole sides", async () => {
		const repo = await repoWith(path.join(root, "garden"), { "a.txt": "1\n2\n3\n4\n5\n6\n7\n8\n9\n" });
		const file = path.join(repo, "a.txt");
		session.write("First", file, "1\n2\n3\n4\n5\n6\n7\n8\n9\n", "1\ntemporary\n3\n4\n5\n6\n7\n8\n9\n");
		session.write("Second", file, "1\ntemporary\n3\n4\n5\n6\n7\n8\n9\n", "1\nfinal\n3\n4\n5\n6\n7\n8\n9\n");
		const changes = await session.open();
		const group = only(await collectGroups(changes));
		expect(group.files.map(summary)).toEqual([["a.txt", "modified", 1, 1, ["First", "Second"]]]);
		const diff = await changes.diff(group.id, "session", "a.txt", signal);
		expect(diff).not.toContain("temporary");
		expect(diff).toContain("@@ -1,9 +1,9 @@\n 1\n-2\n+final\n 3\n 4\n 5\n 6\n 7\n 8\n 9\n");
	});

	it("shows a recorded change below more than a million short lines on its line", async () => {
		const text = (line: string) => `${"0\n".repeat(1_400_000)}${line}\n${"0\n".repeat(99_999)}`;
		const file = path.join(root, "chat/n");
		session.write("Main", file, text("old"), text("new"));
		const changes = await session.open();
		const group = only(await collectGroups(changes));
		const diff = await changes.diff(group.id, "session", file, signal);
		// Unchanged, removed, added and unchanged lines.
		expect(diffSides(diff).streamResult.runs.map(run => run.count)).toEqual([1_400_000, 1, 1, 99_999]);
	}, 60_000);

	it.each([
		["in a repository", true],
		["outside any repository", false],
	])("lists a file %s once when it was also written through a linked folder", async (_, committed) => {
		const folder = path.join(root, "garden");
		if (committed) await repoWith(folder, { "a.txt": "1\n" });
		else await fs.mkdir(folder);
		await fs.symlink(folder, path.join(root, "alias"));
		session.write("First", path.join(folder, "a.txt"), "1\n", "2\n");
		session.write("Second", path.join(root, "alias/a.txt"), "2\n", "3\n");
		session.write("First", path.join(folder, "a.txt"), "3\n", "4\n");
		const changes = await session.open();
		const group = only(await collectGroups(changes));
		const name = committed ? "a.txt" : path.join(folder, "a.txt");
		expect(group.files.map(summary)).toEqual([[name, "modified", 1, 1, ["First", "Second"]]]);
		expect(await changes.diff(group.id, "session", name, signal)).toContain("-1\n+4\n");
	});

	it("shows nothing for a file that was created and deleted again", async () => {
		const repo = await repoWith(path.join(root, "garden"), { "a.txt": "one\n" });
		session.write("Main", path.join(repo, "scratch.txt"), null, "scratch\n");
		session.write("Main", path.join(repo, "scratch.txt"), "scratch\n", null);
		expect(await collectGroups(await session.open())).toEqual([]);
	});

	it("shows a move as one renamed file, also when the edit changed it", async () => {
		const repo = await repoWith(path.join(root, "garden"), { "keep.txt": "k\n" });
		const old = path.join(repo, "old name.txt");
		session.write("Main", old, "1\n2\n3\n4\n", null);
		session.write("Main", path.join(repo, "new name.txt"), null, "1\n2\nthree\n4\n");
		const changes = await session.open();
		const group = only(await collectGroups(changes));
		expect(group.files).toEqual([
			{ path: "new name.txt", oldPath: "old name.txt", status: "renamed", added: 1, removed: 1, agents: ["Main"] },
		]);
		const diff = await changes.diff(group.id, "session", "new name.txt", signal);
		expect(diff).toContain("rename from old name.txt\nrename to new name.txt\n");
		expect(diff).toContain("-3\n+three\n");
	});

	it("lists a binary and an oversized file as changed without content", async () => {
		const repo = await repoWith(path.join(root, "garden"), { "a.txt": "one\n" });
		session.write("Main", path.join(repo, "image.bin"), "a\0b", "a\0c");
		session.write("Main", path.join(repo, "large.txt"), "small\n", "x".repeat(8 * 1024 * 1024 + 1));
		const changes = await session.open();
		const group = only(await collectGroups(changes));
		expect(group.files.map(file => [file.path, file.contentMissing])).toEqual([
			["image.bin", "unrecorded"],
			["large.txt", "unrecorded"],
		]);
		expect(await changes.diff(group.id, "session", "image.bin", signal)).toBe("");
	});

	it("lists files from the older journal format as changed without content", async () => {
		const repo = await repoWith(path.join(root, "garden"), { "a.txt": "one\n" });
		// Until 19.1 a record named two whole snapshots instead of line changes.
		const record = { type: "change", at: 1_000_000, agent: "Main", tool: "edit", path: path.join(repo, "a.txt") };
		const journal = path.join(session.file.slice(0, -6), "changes.jsonl");
		await Bun.write(journal, `${JSON.stringify({ ...record, before: "1a", after: "2b" })}\n`);
		const group = only(await collectGroups(await session.open()));
		expect(group.files.map(file => [file.path, file.contentMissing])).toEqual([["a.txt", "unrecorded"]]);
	});

	it("marks a shell run over more than 50 files as one batch, a smaller one not", async () => {
		const repo = await repoWith(path.join(root, "garden"), { "a.txt": "one\n" });
		for (let index = 0; index < 51; index++) {
			session.write("Copier", path.join(repo, `copied/${index}.txt`), null, `${index}\n`, "bash");
		}
		for (let index = 0; index < 50; index++) {
			session.write("Main", path.join(repo, `few/${index}.txt`), null, `few ${index}\n`, "bash");
		}
		const { files } = only(await collectGroups(await session.open()));
		const batches = new Set(files.filter(file => file.path.startsWith("copied/")).map(file => file.batch));
		expect(batches.size).toBe(1);
		expect(batches.has(undefined)).toBe(false);
		expect(files.filter(file => file.path.startsWith("few/") && file.batch !== undefined)).toEqual([]);
	});

	it("keeps the group and the recorded diff of a deleted worktree", async () => {
		const repo = await repoWith(path.join(root, "garden"), { "src/a.txt": "one\n" });
		const worktree = path.join(root, "gone");
		await git(repo, ["worktree", "add", "-q", "-b", "gone", worktree]);
		session.agent("Worker", worktree);
		session.write("Worker", path.join(worktree, "src/a.txt"), "one\n", "two\n");
		await git(repo, ["worktree", "remove", "--force", worktree]);
		const changes = await session.open();
		const group = only(await collectGroups(changes));
		expect(group).toMatchObject({ state: "unavailable", worktree, agents: ["Worker"] });
		expect(group.reason).toBeTruthy();
		expect(group.files.map(summary)).toEqual([["src/a.txt", "modified", 1, 1, ["Worker"]]]);
		expect(await changes.diff(group.id, "session", "src/a.txt", signal)).toContain("-one\n+two\n");
		await expect(changes.files(group.id, "uncommitted", signal)).rejects.toThrow(group.reason);
	});

	it.each([
		[
			"what was changed there before",
			true,
			[
				["a.txt", "modified", 1, 1, ["Worker"]],
				["new.txt", "added", 1, 0, ["Worker"]],
			],
		],
		[
			"the removed files where nothing was changed",
			false,
			[
				["a.txt", "deleted", 0, 1, ["Main"]],
				["b.txt", "deleted", 0, 1, ["Main"]],
			],
		],
	])("shows of a folder that a command of the session removed %s", async (_, edited, expected) => {
		const at = (name: string) => path.join(root, "gone", name);
		if (edited) {
			session.write("Worker", at("a.txt"), "one\n", "two\n");
			session.write("Worker", at("new.txt"), null, "new\n");
			session.write("Main", at("new.txt"), "new\n", null, "bash");
		}
		session.write("Main", at("a.txt"), edited ? "two\n" : "one\n", null, "bash");
		session.write("Main", at("b.txt"), "b\n", null, "bash");
		const group = only(await collectGroups(await session.open()));
		expect(group.state).toBe("unavailable");
		expect(group.files.map(summary)).toEqual(expected as never);
	});

	it.each([
		["a folder never committed", false],
		["a worktree", true],
	])("keeps %s that was deleted inside a repository with that repository", async (_, worktree) => {
		const repo = await repoWith(path.join(root, "garden"), { "a.txt": "one\n" });
		const inner = path.join(repo, "drafts/old");
		if (worktree) await git(repo, ["worktree", "add", "-q", "-b", "gone", inner]);
		session.call("Main", "bash", { command: `cd ${inner} && git status` });
		session.write("Main", path.join(inner, "n.md"), "n\n", null, "bash");
		if (worktree) await git(repo, ["worktree", "remove", "--force", inner]);
		const group = only(await collectGroups(await session.open()));
		expect(group).toMatchObject({ state: "ready", worktree: repo });
		expect(group.files.map(summary)).toEqual([["drafts/old/n.md", "deleted", 0, 1, ["Main"]]]);
	});

	it("counts an isolated task once, under its own name", async () => {
		const repo = await repoWith(path.join(root, "garden"), { "a.txt": "one\n" });
		const checkout = await repoWith(path.join(root, "isolated/m"), { "a.txt": "one\n" });
		session.agent("Isolated", checkout);
		session.write("Isolated", path.join(checkout, "a.txt"), "one\n", "two\n");
		session.write("Isolated", path.join(repo, "a.txt"), "one\n", "two\n", "task");
		const group = only(await collectGroups(await session.open()));
		expect(group.worktree).toBe(repo);
		expect(group.files.map(summary)).toEqual([["a.txt", "modified", 1, 1, ["Isolated"]]]);
	});

	it.each(["garden", "lib"])("keeps what an isolated task changed in a repository nested in %s", async name => {
		const repo = await repoWith(path.join(root, name), { "a.txt": "one\n" });
		const checkout = await repoWith(path.join(root, "isolated/m"), { "a.txt": "one\n" });
		await repoWith(path.join(checkout, "lib"), { "a.txt": "one\n" });
		session.agent("Isolated", checkout);
		session.write("Isolated", path.join(checkout, "a.txt"), "one\n", "two\n");
		session.write("Isolated", path.join(checkout, "lib/a.txt"), "one\n", "two\n");
		// The merge into the nested repository leaves no record.
		session.write("Isolated", path.join(repo, "a.txt"), "one\n", "two\n", "task");
		const groups = await collectGroups(await session.open());
		const shown = groups.map(group => [group.worktree, group.files.map(summary)]);
		const row = ["a.txt", "modified", 1, 1, ["Isolated"]];
		expect(shown).toHaveLength(2);
		expect(shown).toContainEqual([repo, [row]]);
		expect(shown).toContainEqual([path.join(checkout, "lib"), [row]]);
	});

	it.each(["is there", "is gone"])(
		"keeps a nested change that ends like a merged path when the folder %s",
		async state => {
			const files = { "src/lib/index.ts": "one\n" };
			const repo = await repoWith(path.join(root, "garden"), files);
			const checkout = await repoWith(path.join(root, "isolated/m"), files);
			await repoWith(path.join(checkout, "lib"), { "index.ts": "one\n" });
			session.agent("Main", repo);
			session.agent("Isolated", checkout);
			session.write("Isolated", path.join(checkout, "src/lib/index.ts"), "one\n", "two\n");
			session.write("Isolated", path.join(checkout, "lib/index.ts"), "one\n", "three\n");
			// The merge into the nested repository leaves no record.
			session.write("Isolated", path.join(repo, "src/lib/index.ts"), "one\n", "two\n", "task");
			if (state === "is gone") await fs.rm(repo, { recursive: true });
			const groups = await collectGroups(await session.open());
			const listed = groups.flatMap(group => group.files.map(file => path.join(group.worktree!, file.path)));
			expect(listed.sort()).toEqual(
				[path.join(repo, "src/lib/index.ts"), path.join(checkout, "lib/index.ts")].sort(),
			);
		},
	);

	it("counts an isolated task once after the session moved to another worktree", async () => {
		const repo = await repoWith(path.join(root, "garden"), { "a.txt": "one\n" });
		const checkout = await repoWith(path.join(root, "isolated/m"), { "a.txt": "one\n" });
		await git(repo, ["worktree", "add", "-q", "-b", "next", path.join(root, "next")]);
		session.agent("Main", path.join(root, "next"));
		session.agent("Isolated", checkout);
		session.write("Isolated", path.join(checkout, "a.txt"), "one\n", "two\n");
		session.write("Isolated", path.join(repo, "a.txt"), "one\n", "two\n", "task");
		expect(only(await collectGroups(await session.open())).worktree).toBe(repo);
	});

	it("tells repositories of one name apart, but not the worktrees of one", async () => {
		const client = await repoWith(path.join(root, "client/app"), { "a.txt": "one\n" });
		const server = await repoWith(path.join(root, "server/app"), { "a.txt": "one\n" });
		const linked = path.join(root, "linked");
		await git(client, ["worktree", "add", "-q", "-b", "linked", linked]);
		for (const worktree of [client, server, linked])
			session.write("Main", path.join(worktree, "a.txt"), "one\n", "two\n");
		const groups = await collectGroups(await session.open());
		expect(groups.map(group => [group.repo, group.repoRoot])).toEqual([
			["app", client],
			["app", server],
			["app", client],
		]);
	});

	const remoteStatus = { command: "ssh box 'cd /srv/app && git status'" };

	it.each([
		["a number", "7"],
		["a text", '"seven"'],
		["null", "null"],
	])("shows the rest of a session when a transcript holds %s instead of an entry", async (_name, line) => {
		const file = path.join(root, "chat/note.md");
		session.agent("Worker");
		session.write("Worker", file, "one\n", "two\n");
		session.call("Worker", "bash", remoteStatus);
		const changes = await session.open();
		const transcript = path.join(session.file.slice(0, -6), "Worker.jsonl");
		// Compressed data under the plain name reads as torn lines with a few such values between them.
		const packed = Bun.gzipSync("an invented transcript");
		const entries = await fs.readFile(transcript);
		await fs.writeFile(transcript, Buffer.concat([packed, Buffer.from(`\n${line}\n`), entries]));
		const groups = await collectGroups(changes);
		expect(groups.map(group => group.id)).toEqual(["outside", "ssh:box:/srv/app"]);
		expect(changes.unread).toBe(1);
	});

	it("counts a damaged compressed transcript as not read in full", async () => {
		session.agent("Worker");
		session.call("Worker", "bash", remoteStatus);
		const changes = await session.open();
		const transcript = path.join(session.file.slice(0, -6), "Worker.jsonl");
		const packed = Bun.gzipSync(await fs.readFile(transcript));
		await fs.writeFile(`${transcript}.gz`, packed.subarray(0, packed.length - 12));
		await fs.rm(transcript);
		await collectGroups(changes);
		expect(changes.unread).toBe(1);
	});

	it.skipIf(!canLock).each([
		["", "edit"],
		[" that was merged", "task"],
	])("lists everything else when the folder of a subagent%s cannot be read", async (_, tool) => {
		const repos = [path.join(root, "one"), path.join(root, "two")];
		for (const repo of repos) {
			await repoWith(repo, { "a.txt": "one\n" });
			session.write("Main", path.join(repo, "a.txt"), "one\n", "two\n");
		}
		session.agent("Ann");
		session.write("Ann", path.join(repos[0], "b.txt"), null, "b\n", tool);
		session.agent("Worker");
		session.call("Worker", "bash", remoteStatus);
		const changes = await session.open();
		const folder = path.join(session.file.slice(0, -6), "Ann");
		await fs.mkdir(folder);
		await fs.chmod(folder, 0);
		try {
			const groups = await collectGroups(changes);
			expect(groups.map(group => [group.worktree, group.files.map(file => file.path)])).toEqual([
				[repos[0], ["a.txt", "b.txt"]],
				[repos[1], ["a.txt"]],
				["/srv/app", []],
			]);
			expect(changes.unread).toBe(1);
		} finally {
			await fs.chmod(folder, 0o755);
		}
	});

	it("shows what follows a torn line in a compressed transcript", async () => {
		session.agent("Worker");
		session.call("Worker", "bash", remoteStatus);
		const changes = await session.open();
		const transcript = path.join(session.file.slice(0, -6), "Worker.jsonl");
		const [header, ...entries] = (await Bun.file(transcript).text()).split("\n");
		await Bun.write(`${transcript}.gz`, Bun.gzipSync([header, '{"type":"mess', ...entries].join("\n")));
		await fs.rm(transcript);
		expect((await collectGroups(changes)).map(group => group.id)).toEqual(["ssh:box:/srv/app"]);
		expect(changes.unread).toBe(1);
	});

	it("skips and counts a transcript that cannot be read, and shows the others", async () => {
		session.agent("Broken");
		session.agent("Worker");
		session.call("Worker", "bash", remoteStatus);
		const changes = await session.open();
		const open = fs.open;
		vi.spyOn(fs, "open").mockImplementation(async (file, ...rest) => {
			if (String(file).endsWith("Broken.jsonl")) throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
			return open(file, ...rest);
		});
		expect((await collectGroups(changes)).map(group => group.id)).toEqual(["ssh:box:/srv/app"]);
		expect(changes.unread).toBe(1);
	});

	it.skipIf(!canLock)("lists a repository whose HEAD cannot be read, and everything beside it", async () => {
		const bad = await repoWith(path.join(root, "bad"), { "a.txt": "one\n" });
		const ok = await repoWith(path.join(root, "ok"), { "a.txt": "one\n" });
		for (const repo of [bad, ok]) session.write("Main", path.join(repo, "a.txt"), "one\n", "two\n");
		session.call("Main", "bash", remoteStatus);
		await fs.chmod(path.join(bad, ".git/HEAD"), 0);
		const changes = await session.open();
		const groups = await collectGroups(changes);
		expect(groups.map(group => [group.worktree, group.branch, group.files.map(file => file.path)])).toEqual([
			[bad, undefined, ["a.txt"]],
			[ok, "main", ["a.txt"]],
			["/srv/app", undefined, []],
		]);
		expect(await changes.diff(groups[0].id, "session", "a.txt", signal)).toContain("-one\n+two\n");
		await expect(changes.files(groups[0].id, "uncommitted", signal)).rejects.toThrow("Permission denied");
	});

	it("lists files beside a damaged .git file as outside a repository", async () => {
		const file = path.join(root, "torn/a.txt");
		await Bun.write(path.join(root, "torn/.git"), new Uint8Array([0xff]));
		session.write("Main", file, "one\n", "two\n");
		session.call("Main", "bash", remoteStatus);
		const groups = await collectGroups(await session.open());
		expect(groups.map(group => [group.id, group.files.map(item => item.path)])).toEqual([
			["outside", [file]],
			["ssh:box:/srv/app", []],
		]);
	});

	it("shows everything but the files whose stored content is damaged or cannot be read", async () => {
		const damaged = "stored whole\n";
		const unreadable = "stored whole, too\n";
		session.write("Main", path.join(root, "chat/a.txt"), damaged, "a\n");
		session.write("Main", path.join(root, "chat/b.txt"), "one\n", "two\n");
		session.write("Main", path.join(root, "chat/c.txt"), unreadable, "c\n");
		session.call("Main", "bash", remoteStatus);
		const changes = await session.open();
		const blobs = path.join(session.file.slice(0, -6), "blobs");
		const names = await fs.readdir(blobs);
		const blobOf = (text: string) =>
			path.join(
				blobs,
				names.find(blob => blob.startsWith(`${text.length.toString(36)}-`))!,
			);
		await fs.truncate(blobOf(damaged), 5);
		await fs.rm(blobOf(unreadable));
		await fs.mkdir(blobOf(unreadable));
		const groups = await collectGroups(changes);
		expect(groups.map(group => group.id)).toEqual(["outside", "ssh:box:/srv/app"]);
		expect(groups[0].files.map(file => [path.basename(file.path), file.added, file.contentMissing])).toEqual([
			["a.txt", 0, "unrecorded"],
			["b.txt", 1, undefined],
			["c.txt", 0, "unrecorded"],
		]);
	});

	it("lists nothing for a session file that does not exist yet", async () => {
		const unsaved = new SessionFixture(path.join(root, "never"), root);
		const changes = await unsaved.open();
		await fs.rm(unsaved.file);
		expect(await collectGroups(changes)).toEqual([]);
	});
});

describe("Git scopes of a local worktree", () => {
	it("lists uncommitted, branch and single-commit changes", async () => {
		const repo = await repoWith(path.join(root, "garden"), { "a.txt": "one\n", "moved.txt": "1\n2\n3\n4\n5\n" });
		await git(repo, ["switch", "-qc", "topic"]);
		await git(repo, ["mv", "moved.txt", "sub dir.txt"]);
		await git(repo, ["commit", "-qm", "move it"]);
		await Bun.write(path.join(repo, "a.txt"), "two\n");
		await Bun.write(path.join(repo, "new [1].txt"), "x\ny\n");
		await Bun.write(path.join(repo, "blob.bin"), "a\0b");
		await Bun.write(path.join(repo, "huge.txt"), "x".repeat(8 * 1024 * 1024 + 1));
		await fs.symlink("a.txt", path.join(repo, "link"));
		session.write("Main", path.join(repo, "a.txt"), "one\n", "two\n");
		const changes = await session.open();
		const { id } = only(await collectGroups(changes));

		const uncommitted = await changes.files(id, "uncommitted", signal);
		expect(uncommitted.map(summary).sort()).toEqual([
			["a.txt", "modified", 1, 1, ["Main"]],
			["blob.bin", "added", 0, 0, []],
			["huge.txt", "added", 0, 0, []],
			["link", "added", 0, 0, []],
			["new [1].txt", "added", 2, 0, []],
		]);
		const reasons = uncommitted.flatMap(file => (file.contentMissing ? [[file.path, file.contentMissing]] : []));
		expect(reasons.sort()).toEqual([
			["blob.bin", "binary"],
			["huge.txt", "too large"],
			["link", "not a file"],
		]);
		expect(await changes.diff(id, "uncommitted", "new [1].txt", signal)).toContain("+x\n+y\n");

		const moved = [
			{ path: "sub dir.txt", oldPath: "moved.txt", status: "renamed", added: 0, removed: 0, agents: [] },
		];
		expect(await changes.files(id, "branch", signal)).toEqual(moved as ChangedFile[]);
		const [commit] = await changes.commits(id, signal);
		expect(commit.subject).toBe("move it");
		expect(await changes.files(id, { commit: commit.id }, signal)).toEqual(moved as ChangedFile[]);
		await expect(changes.files(id, { commit: "--output=x" }, signal)).rejects.toThrow("Not a commit id");
	});

	it.skipIf(process.platform !== "linux")("says why a file whose name is not UTF-8 has no patch", async () => {
		const repo = await repoWith(path.join(root, "garden"), { "a.txt": "one\n" });
		const file = Buffer.concat([Buffer.from(`${repo}/caf`), Buffer.from([0xe9])]);
		await fs.writeFile(file, "one\n");
		await git(repo, ["add", "-A"]);
		await git(repo, ["commit", "-qm", "name"]);
		await fs.writeFile(file, "two\n");
		session.write("Main", path.join(repo, "a.txt"), "zero\n", "one\n");
		const changes = await session.open();
		const { id } = only(await collectGroups(changes));
		const list = async () =>
			(await changes.files(id, "uncommitted", signal)).map(row => [row.status, row.removed, row.contentMissing]);
		expect(await list()).toEqual([["modified", 0, "unreadable"]]);
		await fs.rm(file);
		expect(await list()).toEqual([["deleted", 1, undefined]]);
		const [{ path: name }] = await changes.files(id, "uncommitted", signal);
		await expect(changes.diff(id, "uncommitted", name, signal)).rejects.toThrow("not valid UTF-8");
	});

	it.each(["sha1", "sha256"])("shows staged and later edits before the first commit (%s)", async format => {
		const repo = path.join(root, "fresh");
		await git(root, ["init", "-q", `--object-format=${format}`, repo]);
		await Bun.write(path.join(repo, "a.txt"), "one\n");
		await git(repo, ["add", "a.txt"]);
		await Bun.write(path.join(repo, "a.txt"), "one\ntwo\n");
		session.write("Main", path.join(repo, "a.txt"), "one\n", "one\ntwo\n");
		const changes = await session.open();
		const { id } = only(await collectGroups(changes));
		const files = await changes.files(id, "uncommitted", signal);
		expect(files.map(summary)).toEqual([["a.txt", "added", 2, 0, ["Main"]]]);
		expect(await changes.diff(id, "uncommitted", "a.txt", signal)).toContain("+one\n+two\n");
	});

	describe("the worker of a commit", () => {
		let repo: string;
		beforeEach(async () => {
			repo = await repoWith(path.join(root, "garden"), { "a.txt": "one\n" });
			session.write("Main", path.join(repo, "a.txt"), "one\n", "two\n");
			for (const agent of ["Ann", "Ben"]) session.agent(agent, repo);
		});

		/** Commit for real; what git printed, and the id. */
		const commit = async (subject: string) => {
			const line = await git(repo, ["commit", "--allow-empty", "-m", subject]);
			return { line, id: (await git(repo, ["rev-parse", "HEAD"])).trim() };
		};
		const named = async () => {
			const changes = await session.open();
			const { id } = only(await collectGroups(changes));
			return (await changes.commits(id, signal)).flatMap(({ subject, agent }) => (agent ? [[subject, agent]] : []));
		};
		const making = (subject: string) => ["git", "-C", repo, "-c", "x.y=z", "commit", "--allow-empty", "-m", subject];

		it("is the one whose own git commit reported it, wherever and whenever others ran commands", async () => {
			const { line } = await commit("by Ann");
			await commit("quiet");
			session.shell("Ann", `cd ${repo} && git commit -m "by Ann" | tail -1`, [
				[making("by Ann"), `hook: ok\n${line}`],
				[making("quiet"), ""],
			]);
			session.call("Ben", "bash", { command: `cd ${repo} && ls` }, aroundNow());
			expect(await named()).toEqual([["by Ann", "Ann"]]);
		});

		it("is the one whose command, as omp runs and saves it, made the commit", async () => {
			for (const [agent, command] of [
				["Ann", `cd ${repo} && echo é && git -c x.y=z commit --allow-empty -m "by Ann"`],
				["Ben", "bash -c 'git commit --allow-empty -m ben' && git log -1 --format='[main %h] by Ann'"],
			] as const) {
				const { trace } = await executeBash(command, { cwd: repo, onTrace: () => {} });
				session.call(agent, "bash", { command }, { details: { trace: trace && persistedShellTrace(trace) } });
			}
			expect(await named()).toEqual([
				["ben", "Ben"],
				["by Ann", "Ann"],
			]);
		});

		it("stays known after the session moved to another folder", async () => {
			const { line } = await commit("before the move");
			session.agent("Ann", root);
			session.shell("Ann", "git commit", [[making("before the move"), line]]);
			expect(await named()).toEqual([["before the move", "Ann"]]);
		});

		it("is not one that only printed the report, of a log or of another agent", async () => {
			const { line, id } = await commit("by nobody");
			session.shell("Ben", "cat log; git log; git commit -m x", [
				[["cat", "log"], line],
				[["git", "log", "--oneline"], line],
				[["git", "commit", "-m", "x"], "nothing to commit\n"],
			]);
			// The same text, in a result without a trace.
			session.call("Ann", "bash", { command: 'git commit -m "by nobody"' }, aroundNow());
			const cell = { index: 0, code: "print(open('log').read())", output: line, status: "complete" };
			session.call("Ann", "eval", { code: cell.code }, { details: { cells: [cell] } });
			expect(id).toStartWith(/ ([0-9a-f]+)\]/.exec(line)![1]);
			expect(await named()).toEqual([]);
		});

		it("is unknown when two agents qualify, or when id or subject do not fit", async () => {
			const both = await commit("both");
			const other = await commit("other");
			for (const agent of ["Ann", "Ben"]) session.shell(agent, "git commit", [[making("both"), both.line]]);
			session.shell("Ann", "git commit", [[making("other"), other.line.replace("] other", "] another")]]);
			expect(await named()).toEqual([]);
		});

		it("is unknown when the short id fits two commits", async () => {
			const { line } = await commit("short");
			const { id } = await commit("later");
			session.shell("Ann", "git commit", [[making("short"), line]]);
			vi.spyOn(LocalGit.prototype, "history").mockResolvedValue({
				commits: [
					{ id, subject: "short", time: 1 },
					{ id: `${id.slice(0, 7)}${"0".repeat(33)}`, subject: "later", time: 1 },
				],
				branch: new Set([id]),
			});
			session.shell("Ben", "git commit", [[making("short"), `[main ${id.slice(0, 7)}] short\n`]]);
			expect(await named()).toEqual([]);
		});

		it("is the one whose eval cell called the commit helper with that subject", async () => {
			const helped = await commit('say "hi"');
			const shown = await commit("only shown");
			const cell = (code: string, output: string, ...subjects: string[]) => ({
				cells: [
					{
						index: 0,
						code,
						output,
						status: "complete",
						statusEvents: subjects.map(text => ({
							op: "commit",
							detail: `commit.commit(${JSON.stringify(text)})`,
						})),
					},
				],
			});
			const code = "await d.commit(subject)";
			session.call("Ann", "eval", { code }, { details: cell(code, helped.line + shown.line, 'say "hi"') });
			// Printed twice with different ids, or by a call that keeps quiet itself.
			const twice = `${shown.line}[main 1234567] only shown\n`;
			session.call("Ben", "eval", { code }, { details: cell(code, twice, "only shown") });
			const silent = "await d.commit(subject, { silent: true }); print(log)";
			session.call("Ben", "eval", { code: silent }, { details: cell(silent, shown.line, "only shown") });
			expect(await named()).toEqual([['say "hi"', "Ann"]]);
		});
	});
});
