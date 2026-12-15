import * as fs from "node:fs";
import * as path from "node:path";

/** The git directory of a repository (`<checkout>/.git`, or a bare repository itself), as far as discovery looks. */
export function initRepository(gitDir: string): void {
	fs.mkdirSync(gitDir, { recursive: true });
	fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
}

/**
 * A bare repository: what git's `is_git_directory` asks of a git directory (`HEAD`, `objects/`, `refs/`), which the
 * git-directory-aware discovery stops at, where plain discovery climbs past it to an enclosing checkout.
 */
export function initBareRepository(gitDir: string): void {
	initRepository(gitDir);
	for (const dir of ["objects", "refs"]) fs.mkdirSync(path.join(gitDir, dir), { recursive: true });
}

/**
 * What `git worktree add` leaves behind: the worktree's `.git` pointer, and its entry under the common dir, which
 * records the worktree's `.git` file in `gitdir`. The test container has no git, so the layout is written by hand.
 */
export function linkWorktree(commonDir: string, worktree: string): void {
	const adminDir = path.join(commonDir, "worktrees", path.basename(worktree));
	fs.mkdirSync(adminDir, { recursive: true });
	fs.mkdirSync(worktree, { recursive: true });
	fs.writeFileSync(path.join(adminDir, "HEAD"), "ref: refs/heads/feature\n");
	fs.writeFileSync(path.join(adminDir, "commondir"), "../..\n");
	fs.writeFileSync(path.join(adminDir, "gitdir"), `${path.join(worktree, ".git")}\n`);
	fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${adminDir}\n`);
}
