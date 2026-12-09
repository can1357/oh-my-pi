import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { createConnection } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createDraft } from "@oh-my-pi/pi-coding-agent/commit/selective/draft";
import {
	ChangeJournal,
	type ChangeRecord,
	type JournalAgent,
	shellChangeSnapshots,
} from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeBash } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { InternalUrlFilesystem } from "@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem";
import { quotePosixArgv } from "@oh-my-pi/pi-coding-agent/utils/shell-quote";
import { hasSeccompTracking } from "@oh-my-pi/pi-natives";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { initWorktreeFixture } from "./helpers/git-worktree";
import { cleanupTempDirs, commitFiles, initRepo, tempDir } from "./helpers/tcodingagen38";
import { trackedFilesPrefix } from "./helpers/tracked-files";
import { touchFrame } from "./fixtures/touch-wire";

/** A repository with `files` committed; real path, as the shell reports paths as the kernel resolves them. */
async function repoWith(files: Record<string, string>): Promise<string> {
	const root = await tempDir(trackedFilesPrefix("omp-shell-journal-repo-"));
	await initRepo(root);
	await commitFiles(root, files);
	return root;
}

/**
 * Run `script` in the embedded shell at `cwd`, journaling what it reports as `agent`'s (Main by
 * default). The script's last command writes `end`, whose report follows every other.
 */
async function runJournaled(
	script: string,
	cwd: string,
	journal: ChangeJournal,
	end: string,
	agent: JournalAgent = { agent: "Main" },
): Promise<void> {
	const done = Promise.withResolvers<void>();
	const result = await executeBash(script, {
		cwd,
		timeout: 20_000,
		filesystem: new InternalUrlFilesystem({
			context: { cwd },
			tier: "read",
			onFileChange: change => {
				journal.recordChange({ ...agent, tool: "bash", ...shellChangeSnapshots(change) });
				if (change.path === path.join(cwd, end)) done.resolve();
			},
		}).shellFilesystem(),
	});
	expect({ exitCode: result.exitCode, output: result.output }).toEqual({ exitCode: 0, output: "" });
	await done.promise;
}

describe.skipIf(process.platform === "win32")("selective commit of shell changes", () => {
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: os.tmpdir() });
	});

	afterEach(async () => {
		resetSettingsForTest();
		await cleanupTempDirs();
	});

	it("attributes what a command's builtins and redirections wrote, and nothing a spawned program wrote itself", async () => {
		const root = await repoWith({
			"a.ts": "export const a = 1;\n",
			"old.ts": "old\n",
			"gone.ts": "gone\n",
			"log.md": "one\n",
			"dir/x.ts": "x\n",
			".gitignore": "*.log\n",
		});
		const outside = await tempDir("omp-shell-journal-outside-");
		const journal = new ChangeJournal(await tempDir("omp-shell-journal-artifacts-"));

		await runJournaled(
			[
				"sed -i 's/1/2/' a.ts",
				"cat > new.ts <<'EOF'\nexport const fresh = true;\nEOF",
				"mv old.ts moved.ts",
				"rm gone.ts",
				"echo two >> log.md",
				"cp a.ts copy.ts",
				"mv dir lib",
				// The shell opened `late.txt`; the program it spawned opened `external.txt` itself.
				"/bin/sh -c 'sleep 0.2; echo late' > late.txt",
				"/bin/sh -c 'echo own > external.txt'",
				// Neither system scratch nor the repository's ignored files are journaled.
				`echo scratch > '${outside}/scratch.txt'`,
				"echo noise > build.log",
				"echo end > zz.end",
			].join("\n"),
			root,
			journal,
			"zz.end",
		);

		const draft = await createDraft({ cwd: root, journal, caller: "Main" });
		const seccomp = hasSeccompTracking();
		expect(draft.selection().map(change => change.path)).toEqual([
			"a.ts",
			"copy.ts",
			"dir/x.ts",
			...(seccomp ? ["external.txt"] : []),
			"gone.ts",
			"late.txt",
			"lib/x.ts",
			"log.md",
			"moved.ts",
			"new.ts",
			"old.ts",
			"zz.end",
		]);
		const summary = draft.summary();
		expect(summary).not.toContain("Review:");
		if (seccomp) {
			expect(summary).not.toContain("Unrecorded");
		} else {
			expect(summary).toContain("Unrecorded: 1 path(s)");
			expect(summary).toContain("· external.txt  +1");
		}

		const records = (await journal.read()).filter((entry): entry is ChangeRecord => entry.type === "change");
		expect(records.filter(entry => entry.path === path.join(outside, "scratch.txt"))).toEqual([]);
		expect(records.filter(entry => entry.path.endsWith(".log"))).toEqual([]);
		// The redirection's file is compared once the spawned program is done writing through it.
		const late = records.filter(entry => entry.path === path.join(root, "late.txt"));
		expect(await journal.snapshots(late)).toEqual([{ agent: "Main", before: null, after: "late\n" }]);
	});

	it("attributes subprocess and daemon writes of the same file against one baseline", async () => {
		const root = await repoWith({ "notes.txt": "first\nmiddle\nlast\n" });
		const file = path.join(root, "notes.txt");
		await Bun.write(file, "user\nmiddle\nlast\n");
		const journal = new ChangeJournal(await tempDir("omp-shell-daemon-journal-"));
		const daemon = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(request) {
				const route: unknown = await request.json();
				if (!isRecord(route) || typeof route.sock !== "string" || typeof route.id !== "string") {
					return new Response(null, { status: 400 });
				}
				const conn = createConnection(route.sock);
				try {
					const ack = Promise.withResolvers<Buffer>();
					conn.once("data", ack.resolve);
					conn.once("error", ack.reject);
					conn.once("close", () => ack.reject(new Error("touch channel closed before acknowledging")));
					conn.write(touchFrame(1, route.id, Buffer.from(file)));
					expect(await ack.promise).toEqual(Buffer.from([1]));
					await Bun.write(file, "user\nlocal\ndaemon\n");
					return new Response(null, { status: 204 });
				} finally {
					conn.destroy();
				}
			},
		});
		try {
			const code = [
				'await Bun.write("notes.txt", "user\\nlocal\\nlast\\n");',
				"const body = JSON.stringify({ sock: process.env.PI_TOUCH_SOCK, id: process.env.PI_TOUCH_ID });",
				`const reply = await fetch(${JSON.stringify(daemon.url.href)}, { method: "POST", body });`,
				"if (!reply.ok) process.exit(1);",
			].join("\n");
			await runJournaled(
				`${quotePosixArgv([process.execPath, "-e", code])}\necho end > zz.end`,
				root,
				journal,
				"zz.end",
			);

			const records = (await journal.read()).filter(entry => entry.path === file);
			expect(await journal.snapshots(records)).toEqual([
				{ agent: "Main", before: "user\nmiddle\nlast\n", after: "user\nlocal\ndaemon\n" },
			]);
			const draft = await createDraft({ cwd: root, journal, caller: "Main" });
			expect(draft.selection().find(change => change.path === "notes.txt")).toMatchObject({
				kind: "text",
				after: { text: "first\nlocal\ndaemon\n" },
			});
		} finally {
			await daemon.stop(true);
		}
	});

	it.skipIf(!Bun.which("python3"))(
		"attributes what the Python a command launches wrote, and what its Python children wrote",
		async () => {
			const root = await repoWith({
				"a.py": "x = 1\n",
				"gone.txt": "gone\n",
				"notes.md": "one\ntwo\n",
				"pkg/m.py": "m\n",
				".gitignore": "out/\n",
			});
			const outside = await tempDir(trackedFilesPrefix("omp-shell-journal-outside-"));
			const journal = new ChangeJournal(await tempDir("omp-shell-journal-artifacts-"));
			const script = [
				"import os, pathlib, subprocess, sys",
				// An atomic rewrite: a temporary file replaced over the target.
				"open('a.py.tmp', 'w').write('x = 2\\n'); os.replace('a.py.tmp', 'a.py')",
				"os.remove('gone.txt')",
				"pathlib.Path('new').mkdir(); pathlib.Path('new/b.txt').write_text('b\\n')",
				"open('notes.md', 'a').write('three\\n')",
				"os.rename('pkg', 'lib')",
				"pathlib.Path('out').mkdir(); open('out/x.txt', 'w').write('ignored\\n')",
				`open(${JSON.stringify(path.join(outside, "scratch.txt"))}, 'w').write('scratch\\n')`,
				"subprocess.run([sys.executable, '-c', \"open('child.txt', 'w').write('child\\\\n')\"], check=True)",
			].join("\n");
			await runJournaled(
				[
					`python3 - <<'EOF'\n${script}\nEOF`,
					// The shell's own edit lands after the interpreter's, on what it left.
					"sed -i 's/three/3/' notes.md",
					"cat > tool.py <<'EOF'\n#!/usr/bin/env python3\nimport sys\nopen(sys.argv[1], 'w').write('s\\n')\nEOF",
					"chmod +x tool.py && ./tool.py script.txt",
					// A Python another program starts: the system shell, by path.
					"/bin/sh -c 'python3 tool.py launched.txt'",
					"echo end > zz.end",
				].join("\n"),
				root,
				journal,
				"zz.end",
			);

			const draft = await createDraft({ cwd: root, journal, caller: "Main" });
			expect(draft.selection().map(change => change.path)).toEqual([
				"a.py",
				"child.txt",
				"gone.txt",
				"launched.txt",
				"lib/m.py",
				"new/b.txt",
				"notes.md",
				"pkg/m.py",
				"script.txt",
				"tool.py",
				"zz.end",
			]);
			expect(draft.summary()).not.toContain("Review:");
			expect(draft.summary()).not.toContain("Unrecorded");
			const records = (await journal.read()).filter((entry): entry is ChangeRecord => entry.type === "change");
			expect(records.some(entry => entry.path === path.join(outside, "scratch.txt"))).toBe(false);
			expect(await Bun.file(path.join(outside, "scratch.txt")).text()).toBe("scratch\n");
			expect(records.filter(entry => entry.path.includes("/out/"))).toEqual([]);
			const notes = records.filter(entry => entry.path === path.join(root, "notes.md"));
			expect(await journal.snapshots(notes)).toEqual([
				{ agent: "Main", before: "one\ntwo\n", after: "one\ntwo\nthree\n" },
				{ agent: "Main", before: "one\ntwo\nthree\n", after: "one\ntwo\n3\n" },
			]);
		},
	);

	it.skipIf(!Bun.which("node") || !Bun.which("python3"))(
		"attributes what the Bun and Node programs a command launches wrote, and their Python children",
		async () => {
			const root = await repoWith({ "a.txt": "one\n", "old/x.ts": "x\n", "gone.txt": "gone\n" });
			const journal = new ChangeJournal(await tempDir("omp-shell-journal-artifacts-"));
			const bunScript = [
				'import * as fs from "node:fs";',
				'import { appendFileSync } from "node:fs";',
				'fs.writeFileSync("a.txt", "two\\n");',
				'appendFileSync("a.txt", "three\\n");',
				'await Bun.write("bun.txt", "b\\n");',
				'fs.renameSync("old", "new");',
			].join("\n");
			const nodeScript = [
				'const fs = require("node:fs");',
				'fs.rmSync("gone.txt");',
				'fs.writeFileSync("node.txt", "n\\n");',
				'require("node:child_process").execFileSync("python3", ["-c", "open(\'py.txt\', \'w\').write(\'p\\\\n\')"]);',
			].join("\n");
			await runJournaled(
				[
					`cat > script.ts <<'EOF'\n${bunScript}\nEOF`,
					"bun script.ts",
					`node -e '${nodeScript.replaceAll("'", "'\\''")}'`,
					// A Node ESM module importing `node:fs` by name.
					`printf '%s\\n' 'import { writeFileSync } from "node:fs"; writeFileSync("esm.txt", "e\\\\n");' > esm.mjs`,
					"node esm.mjs",
					// Bun's subcommands still run with the hook preloaded.
					`printf '%s\\n' 'import { test } from "bun:test"; import { writeFileSync } from "node:fs";' 'test("w", () => writeFileSync("from-test.txt", "t\\\\n"));' > w.test.ts`,
					"bun test ./w.test.ts >/dev/null 2>&1 || exit 7",
					"rm script.ts esm.mjs w.test.ts",
					"echo end > zz.end",
				].join("\n"),
				root,
				journal,
				"zz.end",
			);

			const draft = await createDraft({ cwd: root, journal, caller: "Main" });
			expect(draft.selection().map(change => change.path)).toEqual([
				"a.txt",
				"bun.txt",
				"esm.txt",
				"from-test.txt",
				"gone.txt",
				"new/x.ts",
				"node.txt",
				"old/x.ts",
				"py.txt",
				"zz.end",
			]);
			expect(draft.summary()).not.toContain("Unrecorded");
		},
	);

	it("keeps a later edit of the same file apart from what the shell wrote before it", async () => {
		const root = await repoWith({ "notes.md": "one\ntwo\nthree\n" });
		const journal = new ChangeJournal(await tempDir("omp-shell-journal-artifacts-"));

		await runJournaled("sed -i 's/two/2/' notes.md\necho end > zz.end", root, journal, "zz.end");
		// The user edits another line afterwards, outside any tool.
		await Bun.write(path.join(root, "notes.md"), "one\n2\nTHREE\n");

		const draft = await createDraft({ cwd: root, journal, caller: "Main" });
		const notes = draft.selection().find(change => change.path === "notes.md");
		expect(notes?.kind === "text" ? notes.after?.text : undefined).toBe("one\n2\nthree\n");
	});

	it("preselects what a subagent's commands wrote in its parent's draft", async () => {
		const root = await repoWith({ "thermo.ts": "export const t = 1;\n" });
		const journal = new ChangeJournal(await tempDir("omp-shell-journal-artifacts-"));

		await runJournaled(
			"sed -i 's/1/2/' thermo.ts\ncat > probe.ts <<'EOF'\nexport const probe = true;\nEOF\necho end > zz.end",
			root,
			journal,
			"zz.end",
			{ agent: "ApplyThermo", parent: "Main" },
		);

		const draft = await createDraft({ cwd: root, journal, caller: "Main" });
		expect(draft.selection().map(change => change.path)).toEqual(["probe.ts", "thermo.ts", "zz.end"]);
		expect(draft.summary()).not.toContain("Unrecorded");
	});

	it("preselects none of the user's untracked files next to the agent's own", async () => {
		const root = await repoWith({ "a.ts": "export const a = 1;\n" });
		const journal = new ChangeJournal(await tempDir("omp-shell-journal-artifacts-"));
		await Bun.write(path.join(root, "notes.md"), "user notes\n");
		await Bun.write(path.join(root, "scratch/todo.md"), "user todo\n");

		await runJournaled("sed -i 's/1/2/' a.ts\necho end > zz.end", root, journal, "zz.end");

		const draft = await createDraft({ cwd: root, journal, caller: "Main" });
		expect(draft.selection().map(change => change.path)).toEqual(["a.ts", "zz.end"]);
		expect(draft.summary()).toContain("Unrecorded: 2 path(s)");
	});

	it("preselects none of the user's work a command moved aside and back", async () => {
		const root = await repoWith({ "a.ts": "export const a = 1;\n" });
		const aside = await tempDir("omp-shell-journal-aside-");
		const journal = new ChangeJournal(await tempDir("omp-shell-journal-artifacts-"));
		// The user's work: an uncommitted line in a tracked file, and an untracked file.
		await Bun.write(path.join(root, "a.ts"), "export const a = 1;\nexport const user = 1;\n");
		await Bun.write(path.join(root, "notes.md"), "user notes\n");

		// A rebase helper moves the user's work out of the way and puts it back.
		await runJournaled(
			[`mv a.ts notes.md '${aside}/'`, `mv '${aside}/a.ts' '${aside}/notes.md' .`, "echo end > zz.end"].join("\n"),
			root,
			journal,
			"zz.end",
		);

		const draft = await createDraft({ cwd: root, journal, caller: "Main" });
		expect(draft.selection().map(change => change.path)).toEqual(["zz.end"]);
	});

	it.skipIf(!Bun.which("node"))("preselects what a Node formatter the agent ran rewrote", async () => {
		const prettier = path.join(
			path.dirname(Bun.resolveSync("prettier/package.json", import.meta.dir)),
			"bin/prettier.cjs",
		);
		const root = await repoWith({ "a.ts": "export const a = 1;\n\nexport function f() {\n  return a;\n}\n" });
		const journal = new ChangeJournal(await tempDir("omp-shell-journal-artifacts-"));

		await runJournaled(
			[
				// The agent's edit, then the formatter that reflows it and a line the agent never touched.
				"cat > a.ts <<'EOF'\nexport const a = 1;\nexport const b   =   {x:1,y:2}\n\nexport function f() {\n  return a\n    ;\n}\nEOF",
				`node '${prettier}' --write a.ts >/dev/null`,
				"echo end > zz.end",
			].join("\n"),
			root,
			journal,
			"zz.end",
		);

		const formatted =
			"export const a = 1;\nexport const b = { x: 1, y: 2 };\n\nexport function f() {\n  return a;\n}\n";
		expect(await Bun.file(path.join(root, "a.ts")).text()).toBe(formatted);
		const draft = await createDraft({ cwd: root, journal, caller: "Main" });
		const a = draft.selection().find(change => change.path === "a.ts");
		expect(a?.kind === "text" ? a.after?.text : undefined).toBe(formatted);
		expect(draft.summary()).not.toContain("Review:");
	});

	it.skipIf(!Bun.which("python3"))(
		"attributes an edit a program made after writing more ignored files than one run logs",
		async () => {
			const root = await repoWith({ "tracked.txt": "one\n", ".gitignore": "dist/\n" });
			const journal = new ChangeJournal(await tempDir("omp-shell-journal-artifacts-"));
			const script = [
				"import os",
				"os.mkdir('dist')",
				"for i in range(1100): open('dist/%d.js' % i, 'w').write('x\\n')",
				"open('tracked.txt', 'w').write('two\\n')",
			].join("\n");
			await runJournaled(`python3 - <<'EOF'\n${script}\nEOF\necho end > zz.end`, root, journal, "zz.end");

			const draft = await createDraft({ cwd: root, journal, caller: "Main" });
			expect(draft.selection().map(change => change.path)).toEqual(["tracked.txt", "zz.end"]);
			expect(draft.summary()).not.toContain("Unrecorded");
		},
	);

	it.skipIf(!Bun.which("python3"))(
		"attributes what a program wrote in another repository the command changed into",
		async () => {
			const first = await repoWith({ "a.txt": "a\n" });
			const second = await repoWith({ "seed.txt": "seed\n" });
			const journal = new ChangeJournal(await tempDir("omp-shell-journal-artifacts-"));
			await runJournaled(
				`cd '${second}' && python3 -c "open('b.txt', 'w').write('from-b\\n')" && echo end > zz.end`,
				first,
				journal,
				// The run ends in the second repository.
				path.relative(first, path.join(second, "zz.end")),
			);

			const draft = await createDraft({ cwd: second, journal, caller: "Main" });
			expect(draft.selection().map(change => change.path)).toEqual(["b.txt", "zz.end"]);
			expect(draft.summary()).not.toContain("Unrecorded");
		},
	);

	it("uses the destination worktree's ignore rules for writes from the main checkout", async () => {
		await using temp = await TempDir.create(trackedFilesPrefix("omp-shell-linked-"));
		const fixture = await initWorktreeFixture(temp, [{ name: "sibling", branch: "topic" }], {
			files: { ".gitignore": "result.csv\n" },
		});
		const main = await fs.realpath(fixture.cwd);
		const sibling = await fs.realpath(fixture.paths.sibling);
		await Bun.write(path.join(sibling, ".gitignore"), "private.tmp\n");
		const journal = new ChangeJournal(temp.join("artifacts"));
		const code = [
			`await Bun.write(${JSON.stringify(path.join(sibling, "result.csv"))}, "x,y\\n");`,
			`await Bun.write(${JSON.stringify(path.join(sibling, "private.tmp"))}, "ignored\\n");`,
		].join("\n");
		await runJournaled(
			`${quotePosixArgv([process.execPath, "-e", code])}\necho end > zz.end`,
			main,
			journal,
			"zz.end",
		);
		const records = await journal.read();
		expect(records.map(record => record.path).sort()).toEqual(
			[path.join(main, "zz.end"), path.join(sibling, "result.csv")].sort(),
		);
		const draft = await createDraft({ cwd: sibling, journal, caller: "Main" });
		expect(draft.selection().map(change => change.path)).toEqual(["result.csv"]);
	});

	it.skipIf(!Bun.which("python3"))("attributes what both programs of a pipeline wrote", async () => {
		const root = await repoWith({ "seed.txt": "seed\n" });
		const journal = new ChangeJournal(await tempDir("omp-shell-journal-artifacts-"));
		await runJournaled(
			[
				`python3 -c "open('p1.txt', 'w').write('1\\n'); print('ok')" | python3 -c "import sys; sys.stdin.read(); open('p2.txt', 'w').write('2\\n')"`,
				"echo end > zz.end",
			].join("\n"),
			root,
			journal,
			"zz.end",
		);

		const draft = await createDraft({ cwd: root, journal, caller: "Main" });
		expect(draft.selection().map(change => change.path)).toEqual(["p1.txt", "p2.txt", "zz.end"]);
		expect(draft.summary()).not.toContain("Unrecorded");
	});

	// Git's own writes are seen only through seccomp tracking.
	it.skipIf(!hasSeccompTracking())("skips files Git leaves exactly as HEAD records them", async () => {
		const root = await repoWith({ "f1.txt": "one\n", "f2.txt": "two\n" });
		await commitFiles(root, { "f1.txt": "one\nchanged\n", "f3.txt": "three\n" });
		await Bun.write(path.join(root, "draft.txt"), "uncommitted\n");
		const parent = await tempDir(trackedFilesPrefix("omp-shell-journal-wt-"));
		const added = path.join(parent, "added");
		const moved = path.join(parent, "moved");
		await Bun.$`git -C ${root} worktree add -q --detach ${moved} HEAD`.quiet();
		const journal = new ChangeJournal(await tempDir("omp-shell-journal-artifacts-"));
		await runJournaled(
			[
				`git worktree add -q --detach '${added}' HEAD`,
				`echo mine > '${added}/mine.txt'`,
				`echo more >> '${added}/f2.txt'`,
				// Rewrites f1.txt to HEAD~1's content and deletes f3.txt, which HEAD~1 lacks.
				`git -C '${moved}' checkout -q --detach HEAD~1`,
				// Content other than HEAD's is a change, whoever wrote it, and so is deleting a
				// tracked or never-committed file.
				"git checkout -q HEAD~1 -- f1.txt",
				"rm f2.txt draft.txt",
				"echo end > zz.end",
			].join("\n"),
			root,
			journal,
			"zz.end",
		);

		const records = (await journal.read()).filter((entry): entry is ChangeRecord => entry.type === "change");
		expect(records.map(record => record.path).sort()).toEqual(
			[
				path.join(root, "draft.txt"),
				path.join(root, "f1.txt"),
				path.join(root, "f2.txt"),
				path.join(root, "zz.end"),
				path.join(added, "f2.txt"),
				path.join(added, "mine.txt"),
			].sort(),
		);
	});
});
