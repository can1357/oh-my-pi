import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { mergeIsolatedChanges } from "@oh-my-pi/pi-coding-agent/task/isolation-runner";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { $ } from "bun";

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map(dir => removeWithRetries(dir)));
});

/** A repo with `filename` committed as `content`; `patch(edited, name)` writes the diff of an edit and reverts it. */
async function repoWith(filename: string, content: string) {
	const repo = await fs.mkdtemp(path.join(os.tmpdir(), "omp-isolation-merge-"));
	tempDirs.push(repo);
	const file = path.join(repo, filename);
	await Bun.write(file, content);
	await $`git init -q -b main && git config core.autocrlf false && git add -- ${filename} && git -c user.email=t@t -c user.name=t commit -qm base`
		.cwd(repo)
		.quiet();
	const patch = async (edited: string, index: number): Promise<SingleResult> => {
		await Bun.write(file, edited);
		const patchPath = path.join(repo, `.git/p${index}.patch`);
		await Bun.write(patchPath, await $`git diff --no-ext-diff --no-textconv`.cwd(repo).quiet().text());
		await $`git checkout -q -- ${filename}`.cwd(repo).quiet();
		return {
			index,
			id: `t${index}`,
			agent: "task",
			agentSource: "bundled",
			task: "edit one line",
			exitCode: 0,
			output: "",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 1,
			requests: 1,
			patchPath,
		};
	};
	return { repo, file, patch };
}

describe("mergeIsolatedChanges patch mode", () => {
	// #18483: concurrent merge-backs touching one file each rewrote it from the same preimage, so the
	// last writer dropped the others' hunks while every caller still reported "Applied patches: yes".
	it("lands every same-file patch when parallel tasks merge back concurrently", async () => {
		const workers = 16;
		const lines = Array.from({ length: workers * 10 }, (_, i) => `line ${i}`);
		const { repo, file, patch } = await repoWith("shared.txt", `${lines.join("\n")}\n`);
		const results: SingleResult[] = [];
		for (let i = 0; i < workers; i++)
			results.push(await patch(`${lines.with(i * 10 + 5, `edited by worker ${i}`).join("\n")}\n`, i));

		const outcomes = await Promise.all(
			results.map(result => mergeIsolatedChanges({ result, repoRoot: repo, mergeMode: "patch" })),
		);

		const landed = (await Bun.file(file).text()).split("\n").filter(line => line.startsWith("edited by worker"));
		expect(landed).toHaveLength(workers);
		expect(outcomes.every(o => o.changesApplied && o.hadAnyChanges)).toBe(true);
	});

	it.skipIf(process.platform === "win32")("records task edits for quoted diff paths", async () => {
		const { repo, file, patch } = await repoWith('has"quote.txt', "before\n");
		const changes: Array<{ path: string; before: string | null; after: string | null }> = [];
		const outcome = await mergeIsolatedChanges({
			result: await patch("after\n", 1),
			repoRoot: repo,
			mergeMode: "patch",
			recordFileChange: ({ path, before, after }) => changes.push({ path, before, after }),
		});

		expect(outcome.changesApplied).toBe(true);
		expect(outcome.hadAnyChanges).toBe(true);
		expect(changes).toEqual([{ path: file, before: "before\n", after: "after\n" }]);
	});
});
