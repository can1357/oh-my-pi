import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";

export interface GitCommitFixtureSpec {
	files?: Record<string, string | Uint8Array>;
	symlinks?: Record<string, string>;
	message?: string;
}

export interface GitRevFixture {
	repoDir: string;
	repo: VcsGitRepo;
	commit(spec: GitCommitFixtureSpec): Promise<string>;
	checkoutNewBranch(name: string): Promise<void>;
	checkout(rev: string): Promise<void>;
}

/**
 * Initialize a Git repository via `@oh-my-pi/pi-natives/vcs` with isolated
 * test config and an initial commit on `main`.
 */
export async function createGitRevFixture(
	repoDir: string,
	initialFiles: Record<string, string | Uint8Array> = { "README.md": "# Main\n" },
): Promise<GitRevFixture> {
	const repo = vcs.gitInit(repoDir, "main");
	await repo.configSet("user.name", "Test User");
	await repo.configSet("user.email", "test@example.com");
	await repo.configSet("core.autocrlf", "false");
	await repo.configSet("core.hooksPath", "/dev/null");
	await repo.configSet("commit.gpgsign", "false");

	const commit = async (spec: GitCommitFixtureSpec): Promise<string> => {
		for (const [relPath, content] of Object.entries(spec.files ?? {})) {
			const fullPath = path.join(repoDir, relPath);
			await fs.mkdir(path.dirname(fullPath), { recursive: true });
			await Bun.write(fullPath, content);
		}
		for (const [relPath, target] of Object.entries(spec.symlinks ?? {})) {
			const fullPath = path.join(repoDir, relPath);
			await fs.mkdir(path.dirname(fullPath), { recursive: true });
			await fs.symlink(target, fullPath);
		}
		await repo.stageFiles([]);
		return repo.commitCreate(spec.message ?? "commit", {
			author: { name: "Test User", email: "test@example.com" },
			noVerify: true,
		});
	};

	await commit({ files: initialFiles, message: "initial" });

	return {
		repoDir,
		repo,
		commit,
		checkoutNewBranch: name => repo.checkoutNewBranch(name),
		checkout: rev => repo.checkout(rev),
	};
}
