import { afterAll, afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { createDraft } from "@oh-my-pi/pi-coding-agent/commit/selective/draft";
import { ChangeJournal } from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeAllVmContexts, resetVmContext } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { executeJs } from "@oh-my-pi/pi-coding-agent/eval/js/executor";
import { disposeAllKernelSessions, executePython } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { cleanupTempDirs, commitFiles, initRepo, tempDir } from "../helpers/tcodingagen38";

/**
 * Text the eval `write()` helper writes is the agent's own work: `commit.draft()` preselects it like
 * an edit-tool write instead of listing it under Unrecorded (#21165).
 */
describe("eval write() journaling", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0)) await cleanup();
		await cleanupTempDirs();
	});
	afterAll(async () => {
		await disposeAllVmContexts();
		await disposeAllKernelSessions();
	});

	for (const language of ["js", "py"] as const) {
		it(`${language}: preselects what write() created and overwrote`, async () => {
			const root = await tempDir("omp-eval-write-journal-");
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
			// No Python kernel on this host: nothing to check.
			if (language === "py" && result.exitCode === undefined && result.cancelled) return;
			expect(result.exitCode).toBe(0);
			expect(await Bun.file(path.join(root, "new", "a.txt")).text()).toBe("hello\n");

			const draft = await createDraft({ cwd: root, journal, caller: "Main" });
			expect(draft.selection().map(change => change.path)).toEqual(["keep.txt", "new/a.txt"]);
			expect(draft.summary()).not.toContain("Unrecorded");
		});
	}
});
