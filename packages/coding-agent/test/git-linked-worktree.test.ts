import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { TempDir } from "@oh-my-pi/pi-utils";

function linkWorktree(project: string, worktreeRoot: string): void {
	const commonDir = path.join(project, ".git");
	const gitDir = path.join(commonDir, "worktrees", path.basename(worktreeRoot));
	fs.mkdirSync(gitDir, { recursive: true });
	fs.mkdirSync(worktreeRoot, { recursive: true });
	fs.writeFileSync(path.join(commonDir, "HEAD"), "ref: refs/heads/main\n", "utf8");
	fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/feature\n", "utf8");
	fs.writeFileSync(path.join(gitDir, "commondir"), `${path.relative(gitDir, commonDir)}\n`, "utf8");
	fs.writeFileSync(path.join(gitDir, "gitdir"), `${path.join(worktreeRoot, ".git")}\n`, "utf8");
	fs.writeFileSync(path.join(worktreeRoot, ".git"), `gitdir: ${path.relative(worktreeRoot, gitDir)}\n`, "utf8");
}

it("resolves a linked checkout from its root or a child without treating the primary as linked", () => {
	using dir = TempDir.createSync("omp-linked-worktree-");
	const root = fs.realpathSync.native(dir.path());
	const primaryRoot = path.join(root, "pi");
	const linked = path.join(root, ".tree", "pi", "xx");
	const child = path.join(linked, "packages", "foo");
	linkWorktree(primaryRoot, linked);
	fs.mkdirSync(child, { recursive: true });

	for (const cwd of [linked, child]) {
		expect(vcs.git(cwd)?.linkedWorktree()).toEqual({ root: linked, primaryRoot, registered: true });
	}
	expect(vcs.git(primaryRoot)?.linkedWorktree()).toBeNull();
	expect(vcs.git(root)?.linkedWorktree() ?? null).toBeNull();
});
