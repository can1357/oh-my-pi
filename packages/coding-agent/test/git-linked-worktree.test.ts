import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { linkWorktree } from "./helpers/worktree-layout";

it("resolves a linked checkout from its root or a child without treating the primary as linked", () => {
	using dir = TempDir.createSync("omp-linked-worktree-");
	const root = fs.realpathSync.native(dir.path());
	const primaryRoot = path.join(root, "pi");
	const linked = path.join(root, ".tree", "pi", "xx");
	const child = path.join(linked, "packages", "foo");
	linkWorktree(path.join(primaryRoot, ".git"), linked, { relativePointer: true });
	fs.mkdirSync(child, { recursive: true });

	for (const cwd of [linked, child]) {
		expect(vcs.git(cwd)?.linkedWorktree()).toEqual({ root: linked, primaryRoot, registered: true });
	}
	expect(vcs.git(primaryRoot)?.linkedWorktree()).toBeNull();
	expect(vcs.git(root)?.linkedWorktree() ?? null).toBeNull();
});
