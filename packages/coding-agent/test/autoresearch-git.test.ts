import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ensureAutoresearchBranch } from "../src/autoresearch/git";
import type { ExtensionAPI } from "../src/extensibility/extensions";
import { initGitWithCommit } from "./helpers/Ucodingagen29";

const api = {} as ExtensionAPI;
const makeJj = (dir: string) => fs.mkdir(path.join(dir, ".jj", "repo", "store"), { recursive: true });

it.each([false, true])("rejects a pure jj workspace (inside an outer git repo: %s)", async nested => {
	await using root = await TempDir.create("@omp-ar-jj-");
	const dir = nested ? root.join("inner") : root.path();
	if (nested) await initGitWithCommit(root.path());
	await makeJj(dir);

	const result = await ensureAutoresearchBranch(api, dir, "demo");
	if (result.ok) throw new Error("expected a pure Jujutsu diagnostic");
	expect(result.error).toMatch(/pure Jujutsu/);
	expect(result.error).toMatch(/jj git init --colocate/);
});

it.each([
	["colocated git+jj", "demo goal", "demo-goal"],
	["nested git under jj", "demo", "demo"],
	["git with a slug ending in a truncated separator", `${"a".repeat(47)} /tail`, "a".repeat(47)],
	["git with no usable slug", "!!!", "session"],
] as const)("creates a branch for %s", async (layout, goal, slug) => {
	await using root = await TempDir.create("@omp-ar-git-");
	let dir = root.path();
	if (layout === "colocated git+jj") await makeJj(dir);
	if (layout === "nested git under jj") {
		await makeJj(dir);
		dir = root.join("inner");
		await fs.mkdir(dir);
	}
	await initGitWithCommit(dir);

	const result = await ensureAutoresearchBranch(api, dir, goal);
	expect(result).toMatchObject({
		ok: true,
		created: true,
		branchName: expect.stringMatching(new RegExp(`^autoresearch/${slug}-\\d{8}$`)),
	});
});

it("warns without failing or selecting a branch outside any repository", async () => {
	await using dir = await TempDir.create("@omp-ar-empty-");
	expect(await ensureAutoresearchBranch(api, dir.path(), "demo")).toMatchObject({
		ok: true,
		branchName: null,
		warning: expect.stringContaining("Not in a git repository"),
	});
});
