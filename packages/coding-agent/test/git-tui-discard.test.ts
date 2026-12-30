import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { $ } from "bun";
import { GitModel } from "../src/cli/git-tui/state";
import { withGitRepo } from "./helpers/tcodingagen42";

const BASE = Array.from({ length: 40 }, (_, line) => `line ${line}\n`).join("");
const STAGED = `${BASE}staged edit\n`;
const UNSTAGED = `${BASE}unstaged edit\n`;

const withCopiesRepo = (run: (repo: string) => Promise<void>) =>
	withGitRepo({ "source.txt": BASE }, {}, async repo => {
		await $`git config diff.renames copies`.cwd(repo).quiet();
		await run(repo);
	});

/** Everything git knows about the source: its index entry and its file on disk. */
async function sourceState(repo: string): Promise<{ index: string; disk: string }> {
	return {
		index: await $`git ls-files --stage -- source.txt`.cwd(repo).quiet().text(),
		disk: await Bun.file(path.join(repo, "source.txt")).text(),
	};
}

async function discardStaged(repo: string, file: string): Promise<void> {
	const model = new GitModel(repo);
	await model.refresh();
	const entry = model.staged.find(candidate => candidate.path === file);
	if (!entry) throw new Error(`staged file was not discovered: ${file}`);
	// Guards the setup: Git must pair the file with its source for the case to mean anything.
	expect(entry.origPath).toBe("source.txt");
	await model.discard([entry]);
}

describe("discarding a staged entry with diff.renames=copies", () => {
	// Git pairs a copy with its source only when the source has staged changes too.
	test.each([
		{ name: "staged edits", unstaged: undefined, edited: false },
		{ name: "staged and unstaged edits", unstaged: UNSTAGED, edited: false },
		{ name: "staged edits, copy edited again", unstaged: undefined, edited: true },
	])("removes only the copy when the source has $name", async ({ unstaged, edited }) => {
		await withCopiesRepo(async repo => {
			await Bun.write(path.join(repo, "copy.txt"), BASE);
			await Bun.write(path.join(repo, "source.txt"), STAGED);
			await $`git add -A`.cwd(repo).quiet();
			if (unstaged !== undefined) await Bun.write(path.join(repo, "source.txt"), unstaged);
			if (edited) await Bun.write(path.join(repo, "copy.txt"), `${BASE}later edit\n`);
			const before = await sourceState(repo);

			await discardStaged(repo, "copy.txt");

			expect(await sourceState(repo)).toEqual(before);
			expect(await $`git status --porcelain -- copy.txt`.cwd(repo).quiet().text()).toBe("");
			expect(await fs.exists(path.join(repo, "copy.txt"))).toBe(false);
		});
	});

	test("restores the original path of a rename", async () => {
		await withCopiesRepo(async repo => {
			await $`git mv source.txt moved.txt`.cwd(repo).quiet();

			await discardStaged(repo, "moved.txt");

			expect(await $`git status --porcelain`.cwd(repo).quiet().text()).toBe("");
			expect(await Bun.file(path.join(repo, "source.txt")).text()).toBe(BASE);
			expect(await fs.exists(path.join(repo, "moved.txt"))).toBe(false);
		});
	});
});
