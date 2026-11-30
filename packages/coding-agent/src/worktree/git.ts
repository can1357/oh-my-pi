import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { VcsWorktreeAddResult } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { getWorktreeDir, hashPath } from "@oh-my-pi/pi-utils";
import { cfgIsolationBackend, cfgWorktreeClone } from "../task/settings";
import { parseIsolationBackend } from "../task/worktree";
import type { WorktreeBackend } from "./backend";
import { readWorktreeAdminDir, removeWorktreeAdminDir } from "./git-admin";
import { managedGitWorktrees } from "./git-managed";
import { resolveAvailableWorktreePath } from "./paths";

/** Linked Git worktree implementation. */
export const gitWorktree: WorktreeBackend = {
	async create({ repository, settings, branch, sourceCwd, baseCommit, keptChanges, signal }) {
		const primaryRoot = repository.primaryRoot();
		const slug = branch.replaceAll(/[^A-Za-z0-9._-]+/g, "-");
		const basePath = getWorktreeDir(`${slug}-${hashPath(primaryRoot)}`);
		const worktreePath = await resolveAvailableWorktreePath(basePath, await repository.worktrees());
		await fs.mkdir(path.dirname(worktreePath), { recursive: true });

		const branchRef = `refs/heads/${branch}`;
		signal?.throwIfAborted();
		let result: VcsWorktreeAddResult;
		try {
			await repository.createBranch(branch, baseCommit, false, signal);
			result = await repository.worktreeAdd(
				worktreePath,
				branchRef,
				{
					detach: false,
					clone: cfgWorktreeClone.get(settings),
					backend: parseIsolationBackend(cfgIsolationBackend.get(settings)),
					keepChanges: keptChanges,
				},
				signal,
			);
			signal?.throwIfAborted();
		} catch (error) {
			// A canceled creation must not leave the branch or a half-built checkout behind. Branch creation is
			// inside the guard because a cancel can land after the ref is written but before the native call settles.
			if (signal?.aborted) {
				const adminDir = await readWorktreeAdminDir(worktreePath);
				await repository.worktreeRemove(worktreePath, true).catch(() => false);
				await fs.rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
				// The removal can leave its admin entry behind when the checkout was reached through another
				// spelling of the path (/tmp vs /private/tmp); that stale entry would keep the branch checked out.
				await removeWorktreeAdminDir(repository, adminDir).catch(() => undefined);
				await repository.deleteBranch(branch, true).catch(() => false);
			}
			throw error;
		}
		return {
			path: await fs.realpath(worktreePath),
			branch,
			clonedWith: result.clonedWith ?? undefined,
			cloneError: result.cloneError ?? undefined,
			sourceCwd,
			baseCommit,
			keptChanges,
		};
	},
	async inspect(wt) {
		const present = await Bun.file(path.join(wt.path, ".git")).exists();
		return {
			checkout: present ? vcs.git(wt.path) : null,
			branchRepo: vcs.git(wt.sourceCwd),
			missingBranchRepoMeansMoved: true,
		};
	},
	async remove(wt, moved) {
		const repository = vcs.requireGit(wt.sourceCwd);
		if (!(await repository.worktreeRemove(wt.path, true))) {
			throw new Error(`Failed to remove worktree ${wt.path}; branch '${wt.branch}' kept.`);
		}
		if (!moved && !(await repository.deleteBranch(wt.branch, true))) {
			throw new Error(`Removed worktree ${wt.path} but failed to delete branch '${wt.branch}'.`);
		}
	},
	managed: managedGitWorktrees,
	async locations(cwd) {
		const repo = vcs.git(cwd);
		if (!repo) return [];
		const source = repo.primaryRoot();
		return (await repo.worktrees()).map(wt => ({ root: wt.path, source }));
	},
};
