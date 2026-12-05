import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeBash } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { InternalUrlFilesystem } from "@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem";
import { BashRunAccess } from "@oh-my-pi/pi-coding-agent/tools/bash-access";
import type { EditToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/edit";
import {
	fileChangeCalls,
	omittedFileChangeCount,
} from "@oh-my-pi/pi-coding-agent/session/transcript/file-change-calls";
import { FileChanges, MAX_CHANGE_CARDS, MAX_TOTAL_CHANGE_CHARS } from "@oh-my-pi/pi-coding-agent/tools/file-changes";
import { cleanupTempDirs, commitFiles, initRepo, tempDir } from "./helpers/tcodingagen38";
import { trackedFilesPrefix } from "./helpers/tracked-files";

/**
 * Run `script` in the embedded shell at `cwd` and fold what its filesystem reports into a
 * {@link BashRunAccess}. The script's last command writes `zz.end`, whose change report follows
 * every other.
 */
async function runObserved(script: string, cwd: string): Promise<BashRunAccess> {
	const access = new BashRunAccess();
	const end = path.join(cwd, "zz.end");
	const done = Promise.withResolvers<void>();
	const result = await executeBash(`${script}\necho end > zz.end`, {
		cwd,
		timeout: 20_000,
		filesystem: new InternalUrlFilesystem({
			context: { cwd },
			tier: "write",
			onAccess: kind => access.note(kind),
			onFileChange: change => {
				if (change.path === end) done.resolve();
				else access.change(change);
			},
		}).shellFilesystem(),
	});
	expect(result.exitCode).toBe(0);
	await done.promise;
	return access;
}

/** Access class of `script` run alone at `cwd`, with no closing write. */
async function accessOf(script: string, cwd: string): Promise<string | undefined> {
	const access = new BashRunAccess();
	const result = await executeBash(script, {
		cwd,
		timeout: 20_000,
		filesystem: new InternalUrlFilesystem({
			context: { cwd },
			tier: "write",
			onAccess: kind => access.note(kind),
		}).shellFilesystem(),
	});
	expect(result.exitCode).toBe(0);
	// Each escalation is queued to the event loop as it happens, ahead of the run's own settlement.
	return access.access().access;
}

describe.skipIf(process.platform === "win32")("bash access", () => {
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: os.tmpdir() });
	});

	afterEach(async () => {
		resetSettingsForTest();
		await cleanupTempDirs();
	});

	it("classes a run by the most consequential work it did: nothing < read < write < execute", async () => {
		const root = await tempDir("omp-bash-access-");
		await Bun.write(path.join(root, "a.txt"), "one\n");

		expect(await accessOf('echo hi > /dev/null; x=1; [ -n "$x" ]', root)).toBeUndefined();
		expect(await accessOf("cat a.txt; ls", root)).toBe("read");
		// Writing first and reading after still reads as the write.
		expect(await accessOf("echo two > b.txt; cat a.txt", root)).toBe("write");
		expect(await accessOf("cat a.txt; /bin/sh -c 'exit 0'", root)).toBe("execute");
	});

	it("shows a changed file as an edit and a created one as a write", async () => {
		const root = await tempDir(trackedFilesPrefix("omp-bash-access-repo-"));
		await initRepo(root);
		await commitFiles(root, { "notes.md": "one\ntwo\n" });

		const access = await runObserved("sed -i 's/two/2/' notes.md\nprintf 'fresh\\n' > new.md", root);
		const { changes } = await access.details();

		expect(changes?.map(change => [change.tool, change.args?.path])).toEqual([
			["edit", path.join(root, "notes.md")],
			["write", path.join(root, "new.md")],
		]);
		const edit = changes?.[0]?.inner as EditToolDetails;
		expect(edit.diff).toContain("-");
		expect(edit.diff).toContain("two");
		expect(edit.diff).toContain("+");
		expect(changes?.[1]?.args?.content).toBe("fresh\n");
	});

	it("reports large edits and deletions without a diff, without hiding later small edits", async () => {
		const changes = new FileChanges();
		changes.add({ path: "long-line.txt", before: "a".repeat(256 * 1024 + 1), after: null });
		changes.add({ path: "rewrite.txt", before: "old\n".repeat(130), after: "new\n".repeat(130) });
		changes.add({ path: "small.txt", before: "a\nb\n", after: "a\nc\n" });

		expect(await changes.dispatches()).toEqual([
			expect.objectContaining({ inner: { path: "long-line.txt", op: "delete", diff: "", diffOmitted: true } }),
			expect.objectContaining({ inner: { path: "rewrite.txt", diff: "", diffOmitted: true } }),
			expect.objectContaining({
				inner: { path: "small.txt", firstChangedLine: 2, diff: " 1|a\n-2|b\n+2|c" },
			}),
		]);
	});

	it("caps per-call cards at MAX_CHANGE_CARDS and reports omitted changes", async () => {
		const changes = new FileChanges();
		for (let i = 0; i < MAX_CHANGE_CARDS + 7; i++) {
			changes.add({ path: `file-${i}.txt`, before: null, after: `line ${i}\n` });
		}
		// Reverting an overflowed file drops it from the omitted count.
		changes.add({ path: `file-${MAX_CHANGE_CARDS + 6}.txt`, before: `line ${MAX_CHANGE_CARDS + 6}\n`, after: null });
		// Reverting a tracked file frees a card slot for a subsequent file.
		changes.add({ path: "file-0.txt", before: "line 0\n", after: null });
		changes.add({ path: "fresh.txt", before: null, after: "kept\n" });

		const summary = await changes.collect();
		expect(summary.changes?.length).toBe(MAX_CHANGE_CARDS);
		expect(summary.changesOmitted).toBe(6);
		expect(summary.changes?.some(change => change.args?.path === "fresh.txt")).toBe(true);
		expect(summary.changes?.some(change => change.args?.path === "file-0.txt")).toBe(false);
	});

	it("bounds total inline text across cards to MAX_TOTAL_CHANGE_CHARS", async () => {
		const changes = new FileChanges();
		const big = `${"x".repeat(1023)}\n`.repeat(70); // > 64 KiB each
		for (let i = 0; i < 6; i++) {
			changes.add({ path: `big-${i}.txt`, before: null, after: big });
		}
		changes.add({ path: "after-budget.txt", before: "a\n", after: "b\n" });

		const summary = await changes.collect();
		expect(summary.changes?.length).toBe(7);
		const totalChars = (summary.changes ?? []).reduce((sum, change) => {
			const text =
				change.tool === "write"
					? String(change.args?.content ?? "")
					: String((change.inner as EditToolDetails).diff ?? "");
			return sum + text.length;
		}, 0);
		expect(totalChars).toBeLessThanOrEqual(MAX_TOTAL_CHANGE_CHARS + 128);
		expect((summary.changes?.[6]?.inner as EditToolDetails | undefined)?.diffOmitted).toBe(true);
	});

	it("caps legacy oversized details.changes arrays on transcript replay", () => {
		const legacy = Array.from({ length: MAX_CHANGE_CARDS + 15 }, (_, i) => ({
			tool: "write",
			mode: "execute",
			exitCode: 0,
			args: { path: `f-${i}.txt`, content: "hi" },
			inner: { resolvedPath: `f-${i}.txt` },
		}));
		const calls = fileChangeCalls("call-1", "bash", { changes: legacy });
		expect(calls.length).toBe(MAX_CHANGE_CARDS);
		expect(omittedFileChangeCount({ changes: legacy })).toBe(15);
	});

	it("caps bulk bash file creations and skips bare-repo metadata in one run", async () => {
		const root = await tempDir(trackedFilesPrefix("omp-bash-bulk-"));
		await initRepo(root);
		await commitFiles(root, { "seed.txt": "seed\n" });

		const total = MAX_CHANGE_CARDS + 5;
		const access = await runObserved(`for i in $(seq 1 ${total}); do echo "v$i" > "gen-$i.txt"; done`, root);
		const details = await access.details();
		expect(details.changes?.length).toBe(MAX_CHANGE_CARDS);
		expect(details.changesOmitted).toBe(total - MAX_CHANGE_CARDS);

		// Bare container (`container/.git` -> `./.bare` with `core.bare = true`)
		// must never report writes under `.bare/`, while its linked worktree still tracks edits.
		const container = await tempDir(trackedFilesPrefix("omp-bash-bare-"));
		const bare = path.join(container, ".bare");
		const mainWt = path.join(container, "main");
		const init = Bun.spawnSync(["git", "init", "-q", "--bare", "-b", "main", bare]);
		expect(init.exitCode).toBe(0);
		await Bun.write(path.join(container, ".git"), "gitdir: ./.bare\n");
		const add = Bun.spawnSync(["git", "worktree", "add", "-q", "--orphan", "-b", "main", mainWt], {
			cwd: container,
		});
		expect(add.exitCode).toBe(0);

		const bareAccess = await runObserved(
			`printf 'hook\\n' > "${path.join(bare, "hooks", "custom-hook")}"\nprintf 'ok\\n' > "${path.join(mainWt, "hello.ts")}"`,
			mainWt,
		);
		const bareDetails = await bareAccess.details();
		expect(bareDetails.changes?.map(change => [change.tool, change.args?.path])).toEqual([
			["write", path.join(mainWt, "hello.ts")],
		]);
		expect(bareDetails.changesOmitted).toBeUndefined();
	});
});
