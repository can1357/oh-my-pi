import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { sshDirectories } from "@oh-my-pi/pi-coding-agent/session/session-changes/shell-directories";
import { persistedText } from "@oh-my-pi/pi-coding-agent/session/session-persistence";
import type { ChangeScope } from "@oh-my-pi/pi-coding-agent/session/session-changes/types";
import { ptree } from "@oh-my-pi/pi-utils";
import * as connectionManager from "../../src/ssh/connection-manager";
import { diffSides } from "../../src/ui/apps/session-changes/app-model";
import { quotePosixArgument } from "../../src/utils/shell-quote";
import { fakeSshTransport } from "../helpers/fake-ssh-transport";
import { collectGroups, repoWith, SessionFixture } from "../helpers/session-changes-fixture";
import { cleanupTempDirs, git, tempDir } from "../helpers/tcodingagen38";

const signal = new AbortController().signal;
const APPLY_PATCH = "*** Begin Patch\n*** Update File: ssh://box/srv/app/a.txt\n@@\n-one\n+two\n*** End Patch";

describe("sshDirectories", () => {
	const remote = (command: string) => sshDirectories(command).map(({ host, dir, git: ran }) => [host, dir, ran]);

	it.each([
		["ssh -n -o BatchMode=yes box 'cd /srv/app && git status'", [["box", "/srv/app", true]]],
		// ssh joins its words, so the inner quotes are gone on the host.
		["ssh -p 2222 ann@box.example git -C '/srv/my app' log", [["ann@box.example:2222", "/srv/my", true]]],
		[`ssh -p 2222 ann@box.example "git -C '/srv/my app' log"`, [["ann@box.example:2222", "/srv/my app", true]]],
		[
			"ssh box 'cd ~/app; cd sub && git add .'",
			[
				["box", "~/app", false],
				["box", "~/app/sub", true],
			],
		],
		["ssh box \"bash -lc 'cd /srv/app && git diff'\"", [["box", "/srv/app", true]]],
		["ssh box 'cd -P /srv/app && git status'", [["box", "/srv/app", true]]],
		["ssh box 'cd -L -- /srv/app && git status'", [["box", "/srv/app", true]]],
		// A subshell's `cd` ends with it.
		[
			"ssh box '(cd /srv/app && git status); git log'",
			[
				["box", "/srv/app", true],
				["box", "~", true],
			],
		],
		["ssh box 'cd /srv/app; cat <<EOF > note\ncd /srv/text\nEOF\ngit status'", [["box", "/srv/app", true]]],
		["ssh box bash -s <<'EOF'\ncd /srv/app && git status\nEOF", [["box", "/srv/app", true]]],
		["ssh box <<'EOF'\ncd /srv/app && git status\nEOF", [["box", "/srv/app", true]]],
	])("reads %s", (command, expected) => {
		expect(remote(command)).toEqual(expected as never);
	});

	it.each([
		"ssh $HOST 'cd /srv/app && git status'",
		'ssh box "cd $DIR && git status"',
		"ssh box 'cd $DIR && git status'",
		"ssh box 'cd $(mktemp -d) && git status'",
		"ssh box 'cd `pwd`/x && git status'",
		"ssh box 'cd /srv/* && git status'",
		"ssh box bash -s <<EOF\ncd /srv/$APP && git status\nEOF",
		"ssh box 'cd -x /srv/app && git status'",
		"ssh box 'pushd +1 && git status'",
		// The shell here expands the tilde, to a home that is not the host's.
		"ssh box git -C ~/app status",
		"ssh -oProxyCommand=evil box 'cd /srv/app && git status'",
		"ssh -- -oProxyCommand=evil 'cd /srv/app && git status'",
		"ssh 'box;evil' 'cd /srv/app && git status'",
	])("skips %s", command => {
		expect(remote(command)).toEqual([]);
	});
});

describe.skipIf(process.platform === "win32")("session changes on SSH hosts", () => {
	let root: string;
	let session: SessionFixture;

	beforeEach(async () => {
		root = await tempDir();
		session = new SessionFixture(path.join(root, "sessions"), root);
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await cleanupTempDirs();
	});

	const inRepo = (host: string, repo: string) => ({
		command: `ssh ${host} ${quotePosixArgument(`cd ${quotePosixArgument(repo)} && git status`)}`,
	});

	it("asks a host only once its group is opened, then reads every scope there", async () => {
		// A space and a quote in the path must reach the remote shell as text.
		const repo = await repoWith(path.join(root, "it's a garden"), { "a.txt": "one\n" });
		await git(repo, ["switch", "-qc", "topic"]);
		await Bun.write(path.join(repo, "b 'q'.txt"), "b\n");
		await git(repo, ["add", "-A"]);
		await git(repo, ["commit", "-qm", "add b"]);
		await Bun.write(path.join(repo, "a.txt"), "two\n");
		await Bun.write(path.join(repo, "new\nline.txt"), "x\ny\n");
		await Bun.write(path.join(repo, "blob.bin"), "a\0b");
		await Bun.write(path.join(repo, "empty.txt"), "");
		await Bun.write(path.join(repo, "x';echo INJECTED;'y.txt"), "z\n");
		const { commands } = fakeSshTransport(() => root);
		const now = Date.now();
		session.agent("Remote");
		session.call("Remote", "bash", inRepo("box", repo), { start: now - 60_000, end: now + 60_000 });
		const changes = await session.open();
		const [group, ...others] = await collectGroups(changes);
		expect(others).toEqual([]);
		expect(group).toMatchObject({ host: "box", state: "remote-unopened", agents: ["Remote"], recordedOnly: true });
		await expect(changes.commits(group.id, signal)).rejects.toThrow("Open this remote repository first");
		expect(commands).toEqual([]);
		expect(connectionManager.ensureConnection).not.toHaveBeenCalled();

		const opened = await changes.openRemote(group.id, signal);
		expect(opened).toMatchObject({
			id: group.id,
			state: "ready",
			repo: "it's a garden",
			worktree: repo,
			branch: "topic",
		});
		const uncommitted = await changes.files(group.id, "uncommitted", signal);
		expect(uncommitted.map(file => [file.path, file.status, file.added, file.removed, file.contentMissing])).toEqual([
			["a.txt", "modified", 1, 1, undefined],
			["blob.bin", "added", 0, 0, "binary"],
			["empty.txt", "added", 0, 0, undefined],
			["new\nline.txt", "added", 2, 0, undefined],
			["x';echo INJECTED;'y.txt", "added", 1, 0, undefined],
		]);
		expect(await changes.diff(group.id, "uncommitted", "x';echo INJECTED;'y.txt", signal)).toContain("+z\n");
		expect(await changes.diff(group.id, "uncommitted", "new\nline.txt", signal)).toContain("+x\n+y\n");
		expect((await changes.files(group.id, "branch", signal)).map(file => file.path)).toEqual(["b 'q'.txt"]);
		const [commit] = await changes.commits(group.id, signal);
		// Nothing recorded here shows who made it.
		expect([commit.subject, commit.agent]).toEqual(["add b", undefined]);
		expect(await changes.diff(group.id, { commit: commit.id }, "b 'q'.txt", signal)).toContain("+b\n");
		// The login shell parses the command line, and fish reads nested quotes differently: no name may be on it.
		expect([...new Set(commands.map(({ command }) => command))]).toEqual(["sh -s"]);
	});

	it("lists a folder commands on a host worked in without a git call that can be read", async () => {
		const repo = await repoWith(path.join(root, "garden"), { "a.txt": "one\n" });
		await Bun.write(path.join(repo, "a.txt"), "two\n");
		fakeSshTransport(() => root);
		const inFolder = (folder: string, command: string) => ({
			command: `ssh box ${quotePosixArgument(`cd ${folder} && ${command}`)}`,
		});
		session.agent("Remote");
		session.call("Remote", "bash", inFolder(quotePosixArgument(repo), "sed -i s/one/two/ a.txt"));
		session.call("Main", "bash", inFolder("/srv/web", "sudo git pull"));
		// Nearly every folder is below these.
		for (const folder of ["~", "/", "/home/ann"]) session.call("Main", "bash", inFolder(folder, "make"));
		const changes = await session.open();
		const groups = await collectGroups(changes);
		expect(groups.map(({ host, worktree, agents, state }) => [host, worktree, agents, state])).toEqual([
			// The main session is read before its subagents.
			["box", "/srv/web", ["Main"], "remote-unopened"],
			["box", repo, ["Remote"], "remote-unopened"],
		]);
		const { id } = groups.find(({ worktree }) => worktree === repo)!;
		expect((await changes.openRemote(id, signal)).state).toBe("ready");
		expect(await changes.files(id, "uncommitted", signal)).toMatchObject([
			{ path: "a.txt", status: "modified", added: 1, removed: 1 },
		]);
	});

	it("lists a folder commands on a host worked in once, under the one around it where git ran", async () => {
		session.agent("Remote");
		session.agent("Ann");
		for (const command of [
			"cd /srv/app/web && make",
			"cd /srv/app && git pull",
			"cd /srv/application && make",
			// A home folder may hold any number of repositories.
			"git status; cd ~/notes && make",
			"cd /tmp && make",
		])
			session.call("Main", "bash", { command: `ssh box ${quotePosixArgument(command)}` });
		session.call("Remote", "bash", { command: `ssh box ${quotePosixArgument("cd /srv/app/docs && make")}` });
		for (const file of ["/srv/app/web/index.html", "~/notes/todo.md", "~/.profile"])
			session.call("Ann", "write", { path: `ssh://box/${file.replace(/^\//, "")}`, content: "text\n" });
		const groups = await collectGroups(await session.open());
		expect(groups.map(({ worktree, agents, files }) => [worktree, agents, files.map(file => file.path)])).toEqual([
			["/srv/app", ["Ann", "Main", "Remote"], ["web/index.html"]],
			["~", ["Ann", "Main"], [".profile"]],
			["/srv/application", ["Main"], []],
			["~/notes", ["Ann", "Main"], ["todo.md"]],
			["/tmp", ["Main"], []],
		]);
	});

	it("names who wrote a file below a home folder that is a repository, whichever folder is opened", async () => {
		const files = { ".profile": "one\n", "notes/todo.md": "one\n" };
		const home = await repoWith(path.join(root, "ann"), files);
		for (const name of Object.keys(files)) await Bun.write(path.join(home, name), "two\n");
		fakeSshTransport(() => home);
		session.call("Main", "bash", { command: "ssh box 'git status; cd ~/notes && make'" });
		for (const [agent, file] of [
			["Ann", "notes/todo.md"],
			["Tester", ".profile"],
		]) {
			session.agent(agent);
			session.call(agent, "write", { path: `ssh://box/~/${file}`, content: "two\n" });
		}
		for (const folder of ["~", "~/notes"]) {
			const changes = await session.open();
			const { id } = (await collectGroups(changes)).find(({ worktree }) => worktree === folder)!;
			expect((await changes.openRemote(id, signal)).worktree).toBe(home);
			expect((await changes.files(id, "uncommitted", signal)).map(file => [file.path, file.agents])).toEqual([
				[".profile", ["Tester"]],
				["notes/todo.md", ["Ann"]],
			]);
		}
	});

	it("opens a folder fully when the session is read again while its host connects", async () => {
		const repo = await repoWith(path.join(root, "garden"), { "a.txt": "one\n" });
		fakeSshTransport(() => root);
		session.call("Main", "bash", inRepo("box", repo));
		const changes = await session.open();
		const [{ id }] = await collectGroups(changes);
		const connected = Promise.withResolvers<void>();
		vi.mocked(connectionManager.ensureConnection).mockReturnValue(connected.promise);
		const opening = changes.openRemote(id, signal);
		await collectGroups(changes);
		connected.resolve();
		expect((await opening).state).toBe("ready");
		expect(await changes.commits(id, signal)).toMatchObject([{ subject: "start" }]);
		expect(await changes.files(id, "uncommitted", signal)).toEqual([]);
	});

	it("fetches nothing a partial clone lacks and says so, here and on a host", async () => {
		const origin = await repoWith(path.join(root, "origin"), { "a.txt": "one\n" });
		await Bun.write(path.join(origin, "a.txt"), "two\n");
		await git(origin, ["commit", "-qam", "second"]);
		await git(origin, ["config", "uploadpack.allowFilter", "true"]);
		const clone = path.join(root, "clone");
		await git(root, ["clone", "-q", "--filter=blob:none", `file://${origin}`, clone]);
		// Puts the second commit on the branch only.
		await git(clone, ["update-ref", "refs/remotes/origin/main", "HEAD^"]);
		const missing = async () =>
			(await git(clone, ["rev-list", "--objects", "--all", "--missing=print"])).match(/^\?/gm)?.length;
		expect(await missing()).toBe(1);
		fakeSshTransport(() => root);
		session.call("Main", "bash", inRepo("box", clone));
		session.write("Main", path.join(clone, "a.txt"), "two\n", "three\n");
		const changes = await session.open();
		const groups = await collectGroups(changes);
		expect(groups.map(group => group.host)).toEqual([undefined, "box"]);
		await changes.openRemote(groups[1].id, signal);
		for (const { id } of groups) {
			const [commit] = await changes.commits(id, signal);
			expect(commit.subject).toBe("second");
			await expect(changes.files(id, { commit: commit.id }, signal)).rejects.toThrow("lacks Git objects");
			await expect(changes.diff(id, { commit: commit.id }, "a.txt", signal)).rejects.toThrow("lacks Git objects");
		}
		expect(await missing()).toBe(1);
	});

	it("keeps one path on two hosts apart and shows what the transcript holds", async () => {
		session.agent("Writer");
		session.call("Main", "bash", inRepo("red", "/srv/app"));
		session.call("Main", "bash", inRepo("blue", "/srv/app"));
		session.call("Main", "write", { path: "ssh://red/srv/app/a.txt", content: "red\n" });
		session.call(
			"Writer",
			"edit",
			{ input: "[ssh://blue/srv/app/a%20b.txt#1A2B]\nPUT 2.=2:\n+new\n" },
			{
				details: {
					path: "/tmp/omp-remote-edit/1f/a b.txt",
					diff: " 1|same\n-2|old\n+2|new",
					oldText: "same\nold\n",
					newText: "same\nnew\n",
				},
			},
		);
		session.call("Main", "write", { path: "ssh://-oProxyCommand=evil/srv/app/a.txt", content: "x" });
		session.call("Main", "write", { path: "ssh://red/srv/app/failed.txt", content: "x" }, { isError: true });
		const changes = await session.open();
		const groups = await collectGroups(changes);
		expect(
			groups.map(({ host, worktree, files }) => [
				host,
				worktree,
				files.map(file => [file.path, file.added, file.removed, file.agents]),
			]),
		).toEqual([
			["red", "/srv/app", [["a.txt", 1, 0, ["Main"]]]],
			["blue", "/srv/app", [["a b.txt", 1, 1, ["Writer"]]]],
		]);
		// A `write` never saw what it replaced.
		expect(groups[0].files[0].contentMissing).toBe("unrecorded");
		expect(await changes.diff(groups[0].id, "session", "a.txt", signal)).toContain("+red\n");
		expect(await changes.diff(groups[1].id, "session", "a b.txt", signal)).toContain(
			"@@ -1,2 +1,2 @@\n same\n-old\n+new\n",
		);
	});

	it("counts no line for an empty file an agent wrote on a host", async () => {
		session.call("Main", "write", { path: "ssh://box/srv/app/.gitkeep", content: "" });
		session.call("Main", "write", { path: "ssh://box/srv/app/blank.txt", content: "\n" });
		const changes = await session.open();
		const [group] = await collectGroups(changes);
		const listed = group.files.map(file => [path.posix.basename(file.path), file.added, file.removed]);
		expect(listed.sort()).toEqual([
			[".gitkeep", 0, 0],
			["blank.txt", 1, 0],
		]);
	});

	const mirror = (name: string, before: string, after: string) => ({
		path: `/tmp/omp-remote-edit/${Bun.hash(name).toString(16)}/${path.basename(name)}`,
		diff: `-1|${before}\n+1|${after}`,
		oldText: `${before}\n`,
		newText: `${after}\n`,
	});

	it.each([
		["replace", "edit", { path: "ssh://box/srv/app/a.txt", old_string: "one", new_string: "two" }],
		["patch", "edit", { path: "ssh://box/srv/app/a.txt", edits: [{ op: "update", diff: "@@\n-one\n+two" }] }],
		["apply_patch", "edit", { input: APPLY_PATCH }],
		// OpenAI's custom tool keeps its own name in the history.
		["apply_patch", "apply_patch", { input: APPLY_PATCH }],
	])("lists an edit made in %s mode and recorded as %s", async (_, name, args) => {
		session.call("Main", name, args, { details: mirror("/srv/app/a.txt", "one", "two") });
		const changes = await session.open();
		const [group] = await collectGroups(changes);
		expect(group).toMatchObject({ host: "box", files: [{ path: "/srv/app/a.txt", added: 1, removed: 1 }] });
		expect(await changes.diff(group.id, "session", "/srv/app/a.txt", signal)).toContain("-one\n+two\n");
	});

	it("lists a patch given to apply_patch as a shell command, of which no diff is kept", async () => {
		session.call("Main", "bash", { command: `apply_patch <<'EOF'\n${APPLY_PATCH}\nEOF` });
		const [group] = await collectGroups(await session.open());
		expect(group).toMatchObject({ host: "box", files: [{ path: "/srv/app/a.txt", contentMissing: "unrecorded" }] });
	});

	it("gives each remote file of an edit its own result, whatever else the edit changed", async () => {
		const local = { path: path.join(root, "src/config.ts"), diff: "", oldText: "local\n", newText: "LOCAL\n" };
		const input = [
			"[src/config.ts#1A2B]\nMV src/moved/config.ts",
			"[ssh://box/srv/config.ts#1A2B]\nPUT 1.=1:\n+red",
			"[ssh://box/srv/other/config.ts#1A2B]\nPUT 1.=1:\n+blue",
			// The engine merges this into the first section of that file.
			"[ssh://box/srv/config.ts#1A2B]\nPUT 9.=9:\n+red",
		].join("\n");
		const perFileResults = [
			local,
			mirror("/srv/config.ts", "was red", "red"),
			mirror("/srv/other/config.ts", "was blue", "blue"),
		];
		session.call("Main", "edit", { input }, { details: { diff: "", perFileResults } });
		const changes = await session.open();
		const [group] = await collectGroups(changes);
		expect(group.files.map(file => [file.path, file.contentMissing])).toEqual([
			["/srv/config.ts", undefined],
			["/srv/other/config.ts", undefined],
		]);
		expect(await changes.diff(group.id, "session", "/srv/config.ts", signal)).toContain("-was red\n+red\n");
		expect(await changes.diff(group.id, "session", "/srv/other/config.ts", signal)).toContain("-was blue\n+blue\n");
	});

	it("keeps a folder under the login's home apart from one of that name under another home", async () => {
		const app = await repoWith(path.join(root, "app"), { "config.yml": "a\n" });
		fakeSshTransport(() => root);
		session.call("Main", "bash", { command: "ssh ann@box 'cd ~/app && git status'" });
		session.call("Main", "bash", { command: "ssh ann@box 'cd /home/deploy/app && git log'" });
		session.call("Main", "write", { path: "ssh://ann@box/~/app/config.yml", content: "b\n" });
		const changes = await session.open();
		const groups = await collectGroups(changes);
		expect(groups.map(({ worktree, files }) => [worktree, files.map(file => file.path)])).toEqual([
			["~/app", ["config.yml"]],
			["/home/deploy/app", []],
		]);
		expect(await changes.openRemote(groups[0].id, signal)).toMatchObject({
			state: "ready",
			worktree: app,
			files: [{ path: "config.yml" }],
		});
	});

	it("shows a file that became a link, and back, as one change with both sides", async () => {
		const repo = await repoWith(path.join(root, "garden"), { "a.txt": "one\ntwo\n" });
		const file = path.join(repo, "a.txt");
		await fs.rm(file);
		await fs.symlink("keep", file);
		await git(repo, ["commit", "-qam", "link"]);
		await fs.rm(file);
		await Bun.write(file, "three\n");
		await git(repo, ["commit", "-qam", "file"]);
		fakeSshTransport(() => root);
		session.call("Main", "bash", inRepo("box", repo));
		const changes = await session.open();
		const [{ id }] = await collectGroups(changes);
		await changes.openRemote(id, signal);
		const [back, link] = await changes.commits(id, signal);
		for (const [{ id: commit }, added, removed, sides] of [
			[link, 1, 2, { oldText: "one\ntwo\n", newText: "keep" }],
			[back, 1, 1, { oldText: "keep", newText: "three\n" }],
		] as const) {
			expect(await changes.files(id, { commit }, signal)).toEqual([
				{ path: "a.txt", status: "modified", added, removed, agents: [] },
			]);
			expect(diffSides(await changes.diff(id, { commit }, "a.txt", signal))).toMatchObject(sides);
		}
	});

	const opened = async (repo: string) => {
		fakeSshTransport(() => root);
		session.call("Main", "bash", inRepo("box", repo));
		const changes = await session.open();
		const [{ id }] = await collectGroups(changes);
		await changes.openRemote(id, signal);
		return { changes, id };
	};

	it.each(["log", "diff"])("lists a changed submodule on a host that prefers its %s", async format => {
		const repo = await repoWith(path.join(root, "garden"), { "a.txt": "one\n" });
		const sub = await repoWith(path.join(repo, "sub"), { "l.txt": "l\n" });
		await git(repo, ["add", "sub"]);
		await git(repo, ["commit", "-qm", "submodule"]);
		await git(sub, ["commit", "-q", "--allow-empty", "-m", "next"]);
		await git(repo, ["config", "diff.submodule", format]);
		const { changes, id } = await opened(repo);
		expect((await changes.files(id, "uncommitted", signal)).map(file => file.path)).toEqual(["sub"]);
		expect(await changes.diff(id, "uncommitted", "sub", signal)).toContain("+Subproject commit");
		await git(repo, ["commit", "-qam", "bump"]);
		const [{ id: commit }] = await changes.commits(id, signal);
		expect((await changes.files(id, { commit }, signal)).map(file => file.path)).toEqual(["sub"]);
	});

	it("lists the other files beside one whose patch is too much to transfer", async () => {
		const lines = (text: string) => `${text}\n`.repeat(5 * 1024 * 1024);
		const repo = await repoWith(path.join(root, "garden"), { "a.txt": "one\n", "data.csv": lines("1111111") });
		await Bun.write(path.join(repo, "data.csv"), lines("2222222"));
		await Bun.write(path.join(repo, "a.txt"), "two\n");
		const { changes, id } = await opened(repo);
		const listed = async (scope: ChangeScope) =>
			(await changes.files(id, scope, signal)).map(file => [file.path, file.added, file.contentMissing]);
		const expected = [
			["a.txt", 1, undefined],
			["data.csv", 0, "too large"],
		];
		expect(await listed("uncommitted")).toEqual(expected as never);
		// The view asks for the patch of every file it shows.
		expect(await changes.diff(id, "uncommitted", "data.csv", signal)).toBe("");
		await git(repo, ["commit", "-qam", "rewrite"]);
		const [{ id: commit }] = await changes.commits(id, signal);
		expect(await listed({ commit })).toEqual(expected as never);
	});

	it("does not load a large untracked file on the host to count its lines", async () => {
		const repo = await repoWith(path.join(root, "garden"), { "a.txt": "one\n" });
		await Bun.write(path.join(repo, "blob.bin"), "a\0b");
		await Bun.write(path.join(repo, "dump.sql"), "");
		await fs.truncate(path.join(repo, "dump.sql"), 64 * 1024 * 1024);
		await Bun.write(path.join(repo, "new.txt"), "x\ny\n");
		const { changes, id } = await opened(repo);
		vi.spyOn(connectionManager, "buildRemoteCommand").mockImplementation(async (_, command) => [
			"--fixture",
			`HOME=${quotePosixArgument(root)} GIT_ALLOC_LIMIT=32m; export HOME GIT_ALLOC_LIMIT; ${command}`,
		]);
		const files = await changes.files(id, "uncommitted", signal);
		expect(files.map(file => [file.path, file.added, file.contentMissing])).toEqual([
			["blob.bin", 0, "binary"],
			["dump.sql", 0, "too large"],
			["new.txt", 2, undefined],
		]);
	});

	it("does not list a file that was only touched, whatever the host's Git is told", async () => {
		const repo = await repoWith(path.join(root, "garden"), { "a.txt": "one\n" });
		await git(repo, ["config", "diff.autoRefreshIndex", "false"]);
		await fs.utimes(path.join(repo, "a.txt"), 1, 1);
		const { changes, id } = await opened(repo);
		expect(await changes.files(id, "uncommitted", signal)).toEqual([]);
	});

	it.skipIf(process.platform !== "linux")("shows the patch of files whose names are not UTF-8", async () => {
		const repo = await repoWith(path.join(root, "garden"), { "a.txt": "one\n" });
		const named = (name: string) => Buffer.concat([Buffer.from(`${repo}/`), Buffer.from(name, "latin1")]);
		await fs.writeFile(named("caf\xe9's.txt"), "one\n");
		await fs.writeFile(named("caf\xe8's.txt"), "one\n");
		await git(repo, ["add", "-A"]);
		await git(repo, ["commit", "-qm", "names"]);
		await fs.writeFile(named("caf\xe9's.txt"), "two\n");
		await fs.writeFile(named("caf\xe8's.txt"), "three\n");
		await fs.writeFile(named("new\xe9.txt"), "new\n");
		const { changes, id } = await opened(repo);
		const files = await changes.files(id, "uncommitted", signal);
		expect(files.map(file => [file.status, file.added])).toEqual([
			["modified", 1],
			["modified", 1],
			["added", 1],
		]);
		const diffs = await Promise.all(files.map(file => changes.diff(id, "uncommitted", file.path, signal)));
		expect(diffs.map(diff => diffSides(diff).newText)).toEqual(["three\n", "two\n", "new\n"]);
	});

	it("keeps the names and workers of files reached through a linked folder", async () => {
		const repo = await repoWith(path.join(root, "releases/1"), { "sub/a.txt": "one\n" });
		await fs.symlink("releases/1", path.join(root, "current"));
		await Bun.write(path.join(repo, "sub/a.txt"), "two\n");
		fakeSshTransport(() => root);
		session.agent("Ann");
		session.call("Ann", "bash", inRepo("box", path.join(root, "current/sub")));
		session.call("Ann", "write", { path: `ssh://box${root}/current/sub/a.txt`, content: "two\n" });
		const changes = await session.open();
		const [{ id }] = await collectGroups(changes);
		// Opening the same folder again must not lose them either.
		for (let time = 0; time < 2; time++) {
			const group = await changes.openRemote(id, signal);
			expect([group.worktree, group.files.map(file => file.path)]).toEqual([repo, ["sub/a.txt"]]);
		}
		expect(await changes.files(id, "uncommitted", signal)).toMatchObject([{ path: "sub/a.txt", agents: ["Ann"] }]);
	});

	it("names in a Git scope whoever wrote a file through another folder of the worktree", async () => {
		const files = { "lib/valve.py": "one\n", "src/pump.py": "one\n" };
		const repo = await repoWith(path.join(root, "engine"), files);
		await fs.symlink("engine", path.join(root, "current"));
		for (const name of Object.keys(files)) await Bun.write(path.join(repo, name), "two\n");
		fakeSshTransport(() => root);
		session.call("Main", "bash", inRepo("box", repo));
		for (const [agent, file] of [
			["Ann", `${repo}/lib/valve.py`],
			["Tester", `${root}/current/src/pump.py`],
		]) {
			session.agent(agent);
			session.call(agent, "bash", inRepo("box", path.dirname(file)));
			session.call(agent, "write", { path: `ssh://box${file}`, content: "two\n" });
		}
		const changes = await session.open();
		const [top, inside, linked] = await collectGroups(changes);
		expect(inside.worktree).toBe(`${repo}/lib`);
		// Only the host can tell that the linked folder is in the same worktree.
		for (const { id } of [top, linked]) expect((await changes.openRemote(id, signal)).worktree).toBe(repo);
		expect((await changes.files(top.id, "uncommitted", signal)).map(file => [file.path, file.agents])).toEqual([
			["lib/valve.py", ["Ann"]],
			["src/pump.py", ["Tester"]],
		]);
	});

	it("does not list a file beside a folder in it, where a backslash is part of the file's name", async () => {
		session.call("Main", "bash", inRepo("box", "/srv/app"));
		session.call("Main", "write", { path: "ssh://box/srv/app%5Cnotes.txt", content: "x\n" });
		const groups = await collectGroups(await session.open());
		expect(groups.map(group => [group.worktree, group.files.map(file => file.path)])).toEqual([
			["/srv/app", []],
			[undefined, ["/srv/app\\notes.txt"]],
		]);
	});

	it("shows no text the agent did not write where the session kept only the start of it", async () => {
		const text = persistedText("line\n".repeat(120_000));
		session.call("Main", "write", { path: "ssh://box/srv/app/big.txt", content: text });
		const edit = { path: "ssh://box/srv/app/edited.txt", old_string: "one", new_string: "two" };
		const details = { ...mirror("/srv/app/edited.txt", "one", "two"), oldText: text, newText: text };
		session.call("Main", "edit", edit, { details });
		const changes = await session.open();
		const [group] = await collectGroups(changes);
		expect(group.files.map(file => [file.path, file.added, file.removed, file.contentMissing])).toEqual([
			["/srv/app/big.txt", 0, 0, "unrecorded"],
			["/srv/app/edited.txt", 1, 1, "unrecorded"],
		]);
		expect(await changes.diff(group.id, "session", "/srv/app/big.txt", signal)).toBe("");
		expect(await changes.diff(group.id, "session", "/srv/app/edited.txt", signal)).toContain("-one\n+two\n");
	});

	/** Put `scripts` before the programs of the host. */
	const withPrograms = async (scripts: Record<string, string>) => {
		const bin = path.join(root, "bin");
		for (const [name, script] of Object.entries(scripts)) {
			await Bun.write(path.join(bin, name), `#!/bin/sh\n${script}\n`);
			await fs.chmod(path.join(bin, name), 0o755);
		}
		vi.spyOn(connectionManager, "buildRemoteCommand").mockImplementation(async (_, command) => [
			"--fixture",
			`export HOME=${quotePosixArgument(root)} PATH=${quotePosixArgument(bin)}:"$PATH"; ${command}`,
		]);
	};

	// One of the files is locked, which does not stop root.
	it.skipIf(process.getuid?.() === 0).each([
		["the host's grep has few options", { grep: "echo 'unrecognized option' >&2; exit 2" }, 2, "binary"],
		[
			"the lines cannot be counted",
			{ git: `case " $* " in *" grep "*) exit 128;; esac; exec ${quotePosixArgument(Bun.which("git")!)} "$@"` },
			0,
			undefined,
		],
	])("does not take untracked text for binary when %s", async (_, programs, added, blob) => {
		const repo = await repoWith(path.join(root, "garden"), { "a.txt": "one\n" });
		await Bun.write(path.join(repo, "one.txt"), "x\ny");
		await Bun.write(path.join(repo, "blob.bin"), "a\0b");
		await fs.symlink("a.txt", path.join(repo, "link"));
		await Bun.write(path.join(repo, "locked.txt"), "x\n");
		await fs.chmod(path.join(repo, "locked.txt"), 0);
		// Its files belong to another repository.
		await repoWith(path.join(repo, "nested"), { "b.txt": "b\n" });
		fakeSshTransport(() => root);
		await withPrograms(programs);
		session.call("Main", "bash", inRepo("box", repo));
		const changes = await session.open();
		const [{ id }] = await collectGroups(changes);
		await changes.openRemote(id, signal);
		const files = new Map((await changes.files(id, "uncommitted", signal)).map(file => [file.path, file]));
		expect([...files.keys()]).toEqual(["blob.bin", "link", "locked.txt", "nested/", "one.txt"]);
		expect(files.get("one.txt")).toMatchObject({ added });
		expect(files.get("one.txt")!.contentMissing).toBeUndefined();
		expect(files.get("locked.txt")!.contentMissing).toBe("unreadable");
		for (const name of ["link", "nested/"]) expect(files.get(name)!.contentMissing).toBe("not a file");
		expect(files.get("blob.bin")!.contentMissing).toBe(blob as never);
	});

	it.each([
		["refuses the repository", { GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" }, /dubious ownership.*safe\.directory/],
		["is not installed", { PATH: "" }, /git.*(?:not found|No such file)/],
	])("says that Git on the host %s, not that there is no repository", async (_, env, reason) => {
		const repo = await repoWith(path.join(root, "garden"), { "a.txt": "one\n" });
		fakeSshTransport(() => root);
		const exports = Object.entries({ HOME: root, ...env })
			.map(([name, value]) => `${name}=${quotePosixArgument(value)}`)
			.join(" ");
		vi.spyOn(connectionManager, "buildRemoteCommand").mockImplementation(async (_target, command) => [
			"--fixture",
			`export ${exports}; ${command.replace(/^sh /, "/bin/sh ")}`,
		]);
		session.call("Main", "bash", inRepo("box", repo));
		session.call("Main", "bash", inRepo("box", root));
		const changes = await session.open();
		const [group, plain] = await collectGroups(changes);
		const opened = await changes.openRemote(group.id, signal);
		expect(opened.state).toBe("unavailable");
		expect(opened.reason).toMatch(reason);
		vi.restoreAllMocks();
		fakeSshTransport(() => root);
		expect((await changes.openRemote(plain.id, signal)).reason).toBe(
			"This folder is not in a Git repository on box.",
		);
	});

	it("gives the reason for a missing or closed folder and a failing host, and keeps the recorded files", async () => {
		fakeSshTransport(() => root);
		session.call("Main", "bash", inRepo("box", path.join(root, "gone")));
		session.call("Main", "write", { path: `ssh://box${root}/gone/a.txt`, content: "a\n" });
		const changes = await session.open();
		const [group] = await collectGroups(changes);
		expect(await changes.openRemote(group.id, signal)).toMatchObject({
			state: "unavailable",
			reason: "This folder does not exist on box, or this account may not open it.",
			files: [{ path: "a.txt" }],
		});
		vi.spyOn(connectionManager, "buildRemoteCommand").mockResolvedValue([
			"--fixture",
			"echo 'Connection refused' >&2; exit 255",
		]);
		expect((await changes.openRemote(group.id, signal)).reason).toContain("Connection refused");
		// The host is back: once the folder can be entered, the same group opens.
		vi.restoreAllMocks();
		fakeSshTransport(() => root);
		await fs.mkdir(path.join(root, "gone"));
		// Root may open any folder.
		if (process.getuid?.() !== 0) {
			await fs.chmod(path.join(root, "gone"), 0o000);
			const closed = await changes.openRemote(group.id, signal);
			await fs.chmod(path.join(root, "gone"), 0o700);
			expect(closed).toMatchObject({
				state: "unavailable",
				reason: "This folder does not exist on box, or this account may not open it.",
				files: [{ path: "a.txt" }],
			});
		}
		await repoWith(path.join(root, "gone"), { "a.txt": "a\n" });
		const opened = await changes.openRemote(group.id, signal);
		expect(opened.state).toBe("ready");
		expect(opened.reason).toBeUndefined();
	});

	it("gives up on a host that does not answer, and stops at once when cancelled", async () => {
		fakeSshTransport(() => root);
		vi.spyOn(connectionManager, "buildRemoteCommand").mockResolvedValue(["--fixture", "sleep 30"]);
		session.call("Main", "bash", inRepo("box", "/srv/app"));
		const changes = await session.open();
		const [group] = await collectGroups(changes);
		const combine = vi
			.spyOn(ptree, "combineSignals")
			.mockImplementation(given => AbortSignal.any([given as AbortSignal, AbortSignal.timeout(50)]));
		expect(await changes.openRemote(group.id, signal)).toMatchObject({
			state: "unavailable",
			reason: "box did not answer in time.",
		});
		combine.mockRestore();
		const controller = new AbortController();
		const opening = changes.openRemote(group.id, controller.signal);
		setTimeout(() => controller.abort(new Error("closed")), 20);
		await expect(opening).rejects.toThrow("closed");
	});
});
