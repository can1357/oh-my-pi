/** Linked-worktree admin entries (`<common>/worktrees/<name>`) that a checkout's `.git` file points at. */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import { isEnoent } from "@oh-my-pi/pi-utils";

/** Admin directory (`<common>/worktrees/<name>`) that a linked checkout's `.git` file points at, if any. */
export async function readWorktreeAdminDir(worktreePath: string): Promise<string | undefined> {
	try {
		const pointer = (await fs.readFile(path.join(worktreePath, ".git"), "utf8")).trim();
		if (!pointer.startsWith("gitdir:")) return undefined;
		return path.resolve(worktreePath, pointer.slice("gitdir:".length).trim());
	} catch {
		return undefined;
	}
}

/**
 * Delete one linked-worktree admin entry. Used instead of a repository-wide `git worktree prune`, which would
 * also drop unrelated entries whose checkout is temporarily absent (for example a locked portable worktree).
 * Only a direct child of this repository's own `<commonDir>/worktrees` is removed, so a tampered `.git`
 * pointer cannot make this delete another repository's registration. Removal failures propagate.
 */
export async function removeWorktreeAdminDir(repository: VcsGitRepo, adminDir: string | undefined): Promise<void> {
	if (!adminDir) return;
	let owned: boolean;
	try {
		owned = await isOwnedWorktreeAdminDir(repository, adminDir);
	} catch (error) {
		if (isEnoent(error)) return; // Already gone.
		throw error;
	}
	if (owned) await fs.rm(adminDir, { recursive: true, force: true });
}

/** Whether `adminDir` is a direct child of this repository's own `<commonDir>/worktrees`. */
export async function isOwnedWorktreeAdminDir(repository: VcsGitRepo, adminDir: string | undefined): Promise<boolean> {
	if (!adminDir) return false;
	try {
		const worktreesDir = path.join(await fs.realpath(repository.info().commonDir), "worktrees");
		return path.dirname(await fs.realpath(adminDir)) === worktreesDir;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}
