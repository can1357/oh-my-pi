import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { $ } from "bun";
import { sessionCommits } from "@oh-my-pi/pi-coding-agent/commit/selective/changed-worktrees";
import { createDraft } from "@oh-my-pi/pi-coding-agent/commit/selective/draft";
import { ChangeJournal, type ChangeRecord } from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { createCommitPrelude } from "@oh-my-pi/pi-coding-agent/commit/selective/prelude-definition";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { openDaemonTouch } from "@oh-my-pi/pi-coding-agent/daemon/touch-client";
import { disposeAllVmContexts, resetVmContext } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { executeJs } from "@oh-my-pi/pi-coding-agent/eval/js/executor";
import { disposeAllKernelSessions, executePython } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import { checkPythonKernelAvailability } from "@oh-my-pi/pi-coding-agent/eval/py/kernel";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { IsolatedDaemon } from "../fixtures/daemon-harness";
import { cleanupTempDirs, commitFiles, initRepo, tempDir } from "../helpers/tcodingagen38";
import { trackedFilesPrefix } from "../helpers/tracked-files";

const PY_KERNEL = (await checkPythonKernelAvailability(process.cwd(), undefined, { forceProbe: true })).ok;

/**
 * A cell that writes files, commits them, then writes one again. The log starts over after the draft: a
 * second write to a file already logged is recorded too.
 */
const CELL_COMMITS = {
	js: [
		'import * as fs from "node:fs";',
		'fs.writeFileSync("keep.txt", "two\\n");',
		'fs.writeFileSync("new.txt", "n\\n");',
		"const d = await commit.draft({ silent: true });",
		'await d.commit("chore: cell writes", { silent: true });',
		'fs.writeFileSync("keep.txt", "three\\n");',
	].join("\n"),
	py: [
		"open('keep.txt', 'w').write('two\\n')",
		"open('new.txt', 'w').write('n\\n')",
		"d = await commit.draft(silent=True)",
		"await d.commit('chore: cell writes', silent=True)",
		"open('keep.txt', 'w').write('three\\n')",
	].join("\n"),
};

/**
 * Text the eval `write()` helper writes is the agent's own work: `commit.draft()` preselects it like
 * an edit-tool write instead of listing it under Unrecorded (#21165).
 */
describe("eval write() journaling", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	// A cell's file I/O reaches the journal only over the daemon's touch channel; without it the cell runs
	// untracked and its commit.draft() selects nothing. Own the daemon instead of sharing the user's or the
	// CI host's, and start it before any cell so a missing channel fails here, not as a bare exit code.
	let daemon: IsolatedDaemon | undefined;
	beforeAll(async () => {
		daemon = await IsolatedDaemon.create();
		const route = await openDaemonTouch("write-journal-warmup");
		expect(route).toBeDefined();
		route?.close();
	}, 30_000);
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0)) await cleanup();
		await cleanupTempDirs();
	});
	afterAll(async () => {
		await disposeAllVmContexts();
		await disposeAllKernelSessions();
		await daemon?.dispose();
	});

	for (const language of ["js", "py"] as const) {
		it.skipIf(language === "py" && !PY_KERNEL)(
			`${language}: preselects what write() created and overwrote`,
			async () => {
				const root = await tempDir(trackedFilesPrefix("omp-eval-write-journal-"));
				await initRepo(root);
				await commitFiles(root, { "keep.txt": "one\n" });
				const journal = new ChangeJournal(await tempDir("omp-eval-write-journal-artifacts-"));
				const session: ToolSession = {
					cwd: root,
					hasUI: false,
					getSessionFile: () => null,
					getSessionSpawns: () => null,
					settings: Settings.isolated(),
					recordFileChange: ({ tool, path, before, after }) =>
						journal.recordChange({ agent: "Main", tool, path, before, after }),
				};
				const code =
					language === "js"
						? 'await write("new/a.txt", "hello\\n"); await write("keep.txt", "two\\n");'
						: 'write("new/a.txt", "hello\\n"); write("keep.txt", "two\\n")';
				const sessionId = `eval-write-journal-${language}-${crypto.randomUUID()}`;
				if (language === "js") cleanups.push(() => resetVmContext(sessionId));
				const result =
					language === "js"
						? await executeJs(code, { cwd: root, sessionId, session })
						: await executePython(code, { cwd: root, sessionId, toolSession: session, kernelMode: "per-call" });
				expect(result.exitCode).toBe(0);
				expect(await Bun.file(path.join(root, "new", "a.txt")).text()).toBe("hello\n");

				const draft = await createDraft({ cwd: root, journal, caller: "Main" });
				expect(draft.selection().map(change => change.path)).toEqual(["keep.txt", "new/a.txt"]);
				expect(draft.summary()).not.toContain("Unrecorded");
			},
		);
	}

	for (const language of ["js", "py"] as const) {
		it.skipIf(language === "py" && !PY_KERNEL)(
			`${language}: commit.draft() in the cell that wrote the files preselects them`,
			async () => {
				const root = await tempDir(trackedFilesPrefix("omp-eval-io-commit-"));
				await initRepo(root);
				await commitFiles(root, { "keep.txt": "one\n" });
				const artifacts = await tempDir("omp-eval-io-commit-artifacts-");
				const journal = ChangeJournal.at(artifacts);
				const session: ToolSession = {
					cwd: root,
					hasUI: false,
					getSessionFile: () => null,
					getSessionSpawns: () => null,
					getArtifactsDir: () => artifacts,
					settings: Settings.isolated(),
					recordFileChange: ({ tool, path, before, after }) =>
						journal.recordChange({ agent: "Main", tool, path, before, after }),
				};
				const prelude = createCommitPrelude(session);
				session.getEvalPreludes = () => [prelude];
				const code = CELL_COMMITS[language];
				const sessionId = `eval-io-commit-${language}-${crypto.randomUUID()}`;
				if (language === "js") cleanups.push(() => resetVmContext(sessionId));
				const result =
					language === "js"
						? await executeJs(code, { cwd: root, sessionId, session })
						: await executePython(code, { cwd: root, sessionId, toolSession: session, kernelMode: "per-call" });
				expect(result.exitCode).toBe(0);

				const committed = await $`git show --name-only --format=%s HEAD`.cwd(root).text();
				expect(committed.split("\n").filter(Boolean)).toEqual(["chore: cell writes", "keep.txt", "new.txt"]);
				const head = (await $`git rev-parse HEAD`.cwd(root).text()).trim();
				const { commits } = await journal.readAll();
				expect(commits.filter(({ sha }) => sha)).toMatchObject([{ sha: head, agent: "Main" }]);
				const draft = await createDraft({ cwd: root, journal, caller: "Main" });
				expect(draft.selection().map(change => change.path)).toEqual(["keep.txt"]);
				expect(draft.summary()).not.toContain("Unrecorded");
			},
		);
	}

	it("js: a commit the cell made of its own write counts as the session's", async () => {
		const root = await tempDir(trackedFilesPrefix("omp-eval-cell-commit-"));
		await initRepo(root);
		await commitFiles(root, { "keep.txt": "one\n" });
		const journal = new ChangeJournal(await tempDir("omp-eval-cell-commit-artifacts-"));
		const session: ToolSession = {
			cwd: root,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			settings: Settings.isolated(),
			// As if the cell had gone on for a minute after its commit.
			recordFileChange: change => {
				const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
				journal.recordChange({ ...change, agent: "Main" });
				clock.mockRestore();
			},
		};
		const sessionId = `eval-cell-commit-${crypto.randomUUID()}`;
		cleanups.push(() => resetVmContext(sessionId));
		const code = [
			'import * as fs from "node:fs";',
			'fs.writeFileSync("keep.txt", "two\\n");',
			`Bun.spawnSync(["git", "-C", ${JSON.stringify(root)}, "commit", "-qam", "in the cell"]);`,
		].join("\n");
		expect((await executeJs(code, { cwd: root, sessionId, session })).exitCode).toBe(0);

		const commits = await sessionCommits(await journal.read(), root, []);
		expect(commits.map(commit => commit.subject)).toContain("in the cell");
	});

	it.skipIf(!PY_KERNEL)("py: preselects what the cell's own file I/O and its Python children wrote", async () => {
		const root = await tempDir(trackedFilesPrefix("omp-eval-io-journal-"));
		await initRepo(root);
		await commitFiles(root, { "keep.txt": "one\n", "gone.txt": "gone\n" });
		const journal = new ChangeJournal(await tempDir("omp-eval-io-journal-artifacts-"));
		const session: ToolSession = {
			cwd: root,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			settings: Settings.isolated(),
			recordFileChange: ({ tool, path, before, after }) =>
				journal.recordChange({ agent: "Main", tool, path, before, after }),
		};
		const code = [
			"import os, subprocess, sys",
			"open('keep.txt', 'w').write('two\\n')",
			"os.remove('gone.txt')",
			"subprocess.run([sys.executable, '-c', \"open('child.txt', 'w').write('child\\\\n')\"], check=True)",
		].join("\n");
		const sessionId = `eval-io-journal-${crypto.randomUUID()}`;
		const result = await executePython(code, { cwd: root, sessionId, toolSession: session });
		expect(result.exitCode).toBe(0);
		// A later cell logs into its own touch log: only what it changes is recorded again.
		await executePython("open('keep.txt', 'w').write('three\\n')", { cwd: root, sessionId, toolSession: session });

		const draft = await createDraft({ cwd: root, journal, caller: "Main" });
		expect(draft.selection().map(change => change.path)).toEqual(["child.txt", "gone.txt", "keep.txt"]);
		expect(draft.summary()).not.toContain("Unrecorded");
		const keep = (await journal.read()).filter(
			(entry): entry is ChangeRecord => entry.type === "change" && entry.path === path.join(root, "keep.txt"),
		);
		expect(await journal.snapshots(keep)).toEqual([
			{ agent: "Main", before: "one\n", after: "two\n" },
			{ agent: "Main", before: "two\n", after: "three\n" },
		]);
	});
});
