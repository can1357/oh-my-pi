import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeBash } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { InternalUrlFilesystem } from "@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem";
import { BashRunAccess } from "@oh-my-pi/pi-coding-agent/tools/bash-access";
import type { EditToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/edit";
import { FileChanges } from "@oh-my-pi/pi-coding-agent/tools/file-changes";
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
});
