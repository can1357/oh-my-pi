import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	applyNestedPatches,
	captureBaseline,
	captureDeltaPatch,
	captureIsolationBaseline,
	cleanupIsolation,
	commitToBranch,
	ensureIsolation,
	getRepoRoot,
	ISOLATION_BASELINE_MAX_CONTENT_BYTES,
	IsolationBaselineTooLargeError,
	mergeTaskBranches,
	parseIsolationBackend,
	type WorktreeBaseline,
} from "@oh-my-pi/pi-coding-agent/task/worktree";
import { readRetainedMountBackend } from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";
import * as natives from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { removeWithRetries, setWorktreesDir } from "@oh-my-pi/pi-utils";

const tempDirs: string[] = [];
const isWindows = process.platform === "win32";
const posixNonRoot = !isWindows && process.getuid?.() !== 0;

// Identity (CI has none), verbatim line endings (Git for Windows autocrlf), and no auto
// maintenance (its transient locks race the fs.cp fixture copies).
const REPO_CONFIG =
	"[core]\n\tautocrlf = false\n[user]\n\temail = test@example.com\n\tname = Test User\n[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n";

const GIT_ENV = {
	...process.env,
	GIT_AUTHOR_NAME: "Test User",
	GIT_AUTHOR_EMAIL: "test@example.com",
	GIT_COMMITTER_NAME: "Test User",
	GIT_COMMITTER_EMAIL: "test@example.com",
};

async function runGit(repo: string, args: string[]): Promise<string> {
	const proc = Bun.spawn(["git", ...args], {
		cwd: repo,
		env: GIT_ENV,
		stderr: "pipe",
		stdout: "pipe",
		windowsHide: true,
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if ((exitCode ?? 0) !== 0) {
		throw new Error(stderr.trim() || stdout.trim() || `git ${args.join(" ")} failed with exit code ${exitCode ?? 0}`);
	}
	return stdout.trim();
}

async function initRepo(dir: string, branch = "main"): Promise<void> {
	await runGit(dir, ["init", "-q", "-b", branch]);
	await fs.appendFile(path.join(dir, ".git", "config"), REPO_CONFIG);
}

async function tmp(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-${prefix}-`));
	tempDirs.push(dir);
	return dir;
}

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
	for (const rel in files) {
		await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
		await fs.writeFile(path.join(root, rel), files[rel]);
	}
}

async function commitFiles(repo: string, files: Record<string, string>, message: string): Promise<void> {
	await writeFiles(repo, files);
	await runGit(repo, ["add", "--", ...Object.keys(files)]);
	await runGit(repo, ["commit", "-q", "-m", message]);
}

async function createGitRepo(files?: Record<string, string>): Promise<string> {
	const repo = await tmp("worktree");
	await initRepo(repo);
	if (files) await commitFiles(repo, files, "init");
	return repo;
}

async function commonDirOf(repo: string): Promise<string> {
	return path.resolve(await runGit(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
}

async function changedFiles(repo: string, rev: string): Promise<string[]> {
	const out = await runGit(repo, ["-c", "core.quotepath=false", "show", "--name-only", "--pretty=format:", rev]);
	return out.split("\n").filter(Boolean);
}

function resolution(...candidates: natives.IsoBackendKind[]) {
	return { kind: candidates[0], candidates, fellBack: false, reason: undefined };
}

/** Pins the resolver to rcopy and worktrees to a fresh temp dir while `fn` runs. */
async function withRcopyIsolation(fn: () => Promise<void>): Promise<void> {
	vi.spyOn(natives, "isoResolve").mockResolvedValue(resolution(natives.IsoBackendKind.Rcopy));
	const original = process.env.OMP_WORKTREE_DIR;
	delete process.env.OMP_WORKTREE_DIR;
	setWorktreesDir(await tmp("worktree-base"));
	try {
		await fn();
	} finally {
		setWorktreesDir(undefined);
		if (original === undefined) delete process.env.OMP_WORKTREE_DIR;
		else process.env.OMP_WORKTREE_DIR = original;
	}
}

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(tempDirs.splice(0).map(dir => removeWithRetries(dir)));
});

describe("worktree isolation helpers", () => {
	it("maps every isolation backend to the native backend contract", () => {
		const { IsoBackendKind: K } = natives;
		const settings = [
			"auto",
			"apfs",
			"btrfs",
			"zfs",
			"reflink",
			"overlayfs",
			"projfs",
			"block-clone",
			"rcopy",
		] as const;
		const kinds = [undefined, K.Apfs, K.Btrfs, K.Zfs, K.LinuxReflink, K.Overlayfs, K.Projfs, K.WindowsBlockClone];
		expect(settings.map(setting => parseIsolationBackend(setting))).toEqual([...kinds, K.Rcopy]);
	});

	// #17644: a failed unmount used to be followed by `rm -rf` through the live mount.
	it("retains a mount workspace with its backend sidecar when native stop fails", async () => {
		vi.spyOn(natives, "isoStop").mockRejectedValue(new Error("fusermount3 -u -z (exit 1): Device or resource busy"));
		const mounted = path.join(await tmp("cleanup"), "overlay");
		await fs.mkdir(path.join(mounted, "m"), { recursive: true });
		await fs.mkdir(path.join(mounted, "upper"));
		await cleanupIsolation({
			mergedDir: path.join(mounted, "m"),
			backend: natives.IsoBackendKind.Overlayfs,
			fellBack: false,
			fallbackReason: null,
		});
		expect((await fs.readdir(mounted)).sort()).toEqual([".omp-retained-backend.json", "m", "upper"]);
		expect(await readRetainedMountBackend(mounted)).toBe(natives.IsoBackendKind.Overlayfs);
	});

	// #8939: untracked size is checked before buffering; sparse files trip it without writing GBs.
	// An untracked symlink is sized as itself, not as its target.
	it("refuses to snapshot untracked content over the isolation budget, sizing symlinks as links", async () => {
		const repo = await createGitRepo({ "README.md": "hi\n" });
		const sparse = async (file: string, size: number) => {
			await fs.writeFile(file, "");
			await fs.truncate(file, size);
		};
		if (!isWindows) {
			const target = path.join(await tmp("worktree-symlink-target"), "large.bin");
			await sparse(target, ISOLATION_BASELINE_MAX_CONTENT_BYTES + 1);
			await fs.symlink(target, path.join(repo, "large-link.bin"));
			const baseline = await captureBaseline(repo);
			expect(baseline.root.untracked).toEqual(["large-link.bin"]);
			expect(baseline.root.untrackedPatch).toContain(target);
		}
		for (const name of ["big-a.bin", "big-b.bin"]) {
			await sparse(path.join(repo, name), Math.ceil(ISOLATION_BASELINE_MAX_CONTENT_BYTES / 2) + 1);
		}
		const error = await captureBaseline(repo).catch((err: unknown) => err);
		expect(error).toBeInstanceOf(IsolationBaselineTooLargeError);
		expect((error as IsolationBaselineTooLargeError).contentBytes).toBeGreaterThan(
			ISOLATION_BASELINE_MAX_CONTENT_BYTES,
		);
		expect((error as Error).message).toContain("task.isolation.enabled: false");
	});

	// Diff rendering stops at the budget (a huge staged diff once grew one process to 141 GB), and
	// the unstaged diff only gets what the staged diff left.
	it("bounds the staged diff, then the unstaged diff, by one shared budget", async () => {
		const repo = await createGitRepo({ "README.md": "hi\n", "tracked.txt": "tracked\n" });
		await writeFiles(repo, { "staged.txt": "staged line\n".repeat(30) });
		await runGit(repo, ["add", "staged.txt"]);
		await writeFiles(repo, { "tracked.txt": "unstaged line\n".repeat(20) });
		const { staged, unstaged } = (await captureBaseline(repo)).root;
		expect(staged).toContain("+++ b/staged.txt");
		expect(unstaged).toContain("+unstaged line");

		const stagedOnly = staged.length - 16;
		const shared = Math.max(staged.length, unstaged.length) + 16;
		expect(staged.length + unstaged.length).toBeGreaterThan(shared);
		for (const budget of [stagedOnly, shared]) {
			const error = await captureBaseline(repo, budget).catch((err: unknown) => err);
			expect(error).toBeInstanceOf(IsolationBaselineTooLargeError);
			expect(error).toMatchObject({ budgetBytes: budget, contentBytes: undefined });
			expect((error as Error).message).toContain("task.isolation.enabled: false");
		}
	});

	// One fixture repo with an immutable mergeable task branch, shared across tests.
	describe("git-backed worktree helpers", () => {
		const TASK_BRANCH = "task/merge-staged";
		const TASK = { branchName: TASK_BRANCH, taskId: "task-1" };
		let repo: string;
		let initialSha: string;

		beforeAll(async () => {
			repo = await fs.mkdtemp(path.join(os.tmpdir(), "omp-worktree-"));
			await initRepo(repo);
			await commitFiles(repo, { "merged.txt": "base version\n", "staged.txt": "base staged\n" }, "initial");
			initialSha = await runGit(repo, ["rev-parse", "HEAD"]);
			await runGit(repo, ["checkout", "-q", "-b", TASK_BRANCH]);
			await commitFiles(repo, { "merged.txt": "task branch change\n" }, "task-change");
			await runGit(repo, ["checkout", "-q", "main"]);
		});

		afterAll(() => removeWithRetries(repo));

		it("retries path-unavailable backends and keeps isolation paths compact", async () => {
			await withRcopyIsolation(async () => {
				const unavailable = new Error("ISO_UNAVAILABLE: btrfs source is not a subvolume");
				const { Btrfs, Rcopy } = natives.IsoBackendKind;
				const isoResolve = vi.spyOn(natives, "isoResolve").mockResolvedValue(resolution(Btrfs, Rcopy));
				const isoStart = vi
					.spyOn(natives, "isoStart")
					.mockRejectedValueOnce(unavailable)
					.mockResolvedValueOnce(undefined);
				vi.spyOn(natives, "isoIsUnavailableError").mockImplementation(message =>
					message.startsWith("ISO_UNAVAILABLE:"),
				);
				const longTaskId = "orchestrate-goal-execution.Test1-0982d2a";

				const handle = await ensureIsolation(repo, longTaskId);
				try {
					expect(isoResolve).toHaveBeenCalledWith(null);
					expect(isoStart.mock.calls.map(call => call[0])).toEqual([Btrfs, Rcopy]);
					expect(handle).toMatchObject({ backend: Rcopy, fellBack: true, fallbackReason: unavailable.message });
					const isolationSegment = path.basename(path.dirname(handle.mergedDir));
					expect(path.basename(handle.mergedDir)).toBe("m");
					expect(isolationSegment).not.toContain(longTaskId);
					expect(isolationSegment.length).toBeLessThanOrEqual(12);
				} finally {
					await cleanupIsolation(handle);
				}
			});
		});

		it("starts isolated checkouts from clean HEAD even when the parent checkout is dirty", async () => {
			await withRcopyIsolation(async () => {
				const parentOnly = path.join(repo, "parent-only.txt");
				await writeFiles(repo, {
					"merged.txt": "parent dirty tracked change\n",
					"parent-only.txt": "parent-only untracked\n",
				});
				await runGit(repo, ["add", "merged.txt"]);
				vi.spyOn(natives, "isoStart").mockImplementation(async (_backend, source, merged) => {
					await fs.cp(source, merged, { recursive: true });
				});

				try {
					const handle = await ensureIsolation(repo, "dirty-parent-clean-head");
					try {
						const [status, mergedContent, parentOnlyExists] = await Promise.all([
							runGit(handle.mergedDir, ["status", "--porcelain=v1"]),
							fs.readFile(path.join(handle.mergedDir, "merged.txt"), "utf8"),
							Bun.file(path.join(handle.mergedDir, "parent-only.txt")).exists(),
						]);

						expect(status).toBe("");
						expect(mergedContent).toBe("base version\n");
						expect(parentOnlyExists).toBe(false);
					} finally {
						await cleanupIsolation(handle);
					}
				} finally {
					await runGit(repo, ["reset", "-q", "--hard", initialSha]);
					await fs.rm(parentOnly, { force: true });
				}
			});
		});

		it("keeps independent nested repositories and local commit identity in the clean source", async () => {
			await withRcopyIsolation(async () => {
				const previousName = await runGit(repo, ["config", "--get", "user.name"]).catch(() => "");
				await runGit(repo, ["config", "user.name", "Local Only Identity"]);
				const excludePath = path.join(repo, ".git", "info", "exclude");
				const previousExclude = await fs.readFile(excludePath, "utf8").catch(() => "");
				const nested = path.join(repo, "vendor", "inner");
				await fs.mkdir(nested, { recursive: true });
				await runGit(nested, ["init", "-q"]);
				await runGit(nested, ["config", "user.email", "inner@example.invalid"]);
				await runGit(nested, ["config", "user.name", "Inner"]);
				await commitFiles(nested, { "inner.txt": "committed\n" }, "inner");
				await writeFiles(nested, { "inner.txt": "dirty nested edit\n" });
				await fs.appendFile(excludePath, "vendor/\n");
				vi.spyOn(natives, "isoStart").mockImplementation(async (_backend, source, merged) => {
					await fs.cp(source, merged, { recursive: true });
				});
				try {
					const handle = await ensureIsolation(repo, "nested-and-identity");
					try {
						const isolatedNested = path.join(handle.mergedDir, "vendor", "inner");
						expect(await runGit(isolatedNested, ["rev-parse", "HEAD"])).toBe(
							await runGit(nested, ["rev-parse", "HEAD"]),
						);
						expect(await fs.readFile(path.join(isolatedNested, "inner.txt"), "utf8")).toBe("committed\n");
						expect(await runGit(handle.mergedDir, ["config", "user.name"])).toBe("Local Only Identity");
					} finally {
						await cleanupIsolation(handle);
					}
				} finally {
					if (previousName) await runGit(repo, ["config", "user.name", previousName]);
					else await runGit(repo, ["config", "--unset", "user.name"]);
					await fs.writeFile(excludePath, previousExclude);
					await fs.rm(path.join(repo, "vendor"), { recursive: true, force: true });
				}
			});
		});
		describe("after rewinding the shared fixture", () => {
			beforeEach(async () => {
				await Promise.all([runGit(repo, ["reset", "-q", "--hard", initialSha]), runGit(repo, ["stash", "clear"])]);
			});

			/** [status, unmerged entries, stash list, merged.txt]. */
			const repoState = () =>
				Promise.all([
					runGit(repo, ["status", "--porcelain=v1"]),
					runGit(repo, ["ls-files", "--unmerged"]),
					runGit(repo, ["stash", "list"]),
					fs.readFile(path.join(repo, "merged.txt"), "utf8"),
				]);

			it("merges task branches while preserving unrelated untracked files", async () => {
				await fs.mkdir(path.join(repo, "finish-2026-09-22"), { recursive: true });
				const untrackedPath = path.join(repo, "finish-2026-09-22", "additive.patch");
				await fs.writeFile(untrackedPath, "manual landing note\n");
				try {
					const result = await mergeTaskBranches(repo, [TASK]);

					const [mergedContent, untrackedContent, status, stashList] = await Promise.all([
						fs.readFile(path.join(repo, "merged.txt"), "utf8"),
						fs.readFile(untrackedPath, "utf8"),
						runGit(repo, ["status", "--porcelain=v1"]),
						runGit(repo, ["stash", "list"]),
					]);
					expect(result).toEqual({ failed: [], merged: [TASK_BRANCH] });
					expect(mergedContent).toBe("task branch change\n");
					expect(untrackedContent).toBe("manual landing note\n");
					expect(status).toBe("?? finish-2026-09-22/");
					expect(stashList).toBe("");
				} finally {
					await fs.rm(path.join(repo, "finish-2026-09-22"), { recursive: true, force: true });
				}
			});

			it("reports a real untracked path collision instead of hiding it in the merge stash", async () => {
				const collisionBranch = "task/untracked-collision";
				await runGit(repo, ["checkout", "-q", "-b", collisionBranch, initialSha]);
				await commitFiles(repo, { "collision.txt": "task output\n" }, "add collision fixture");
				await runGit(repo, ["checkout", "-q", "main"]);
				await writeFiles(repo, { "collision.txt": "local untracked\n" });
				try {
					const result = await mergeTaskBranches(repo, [{ branchName: collisionBranch, taskId: "task-1" }]);
					const [status, unmerged, content] = await Promise.all([
						runGit(repo, ["status", "--porcelain=v1"]),
						runGit(repo, ["ls-files", "--unmerged"]),
						fs.readFile(path.join(repo, "collision.txt"), "utf8"),
					]);

					expect(result.merged).toEqual([]);
					expect(result.failed).toEqual([collisionBranch]);
					expect(result.conflict).toContain(collisionBranch);
					expect(result.conflict).toContain("collision.txt");
					expect(status).toBe("?? collision.txt");
					expect(unmerged).toBe("");
					expect(content).toBe("local untracked\n");
				} finally {
					await runGit(repo, ["branch", "-D", collisionBranch]).catch(() => {});
					await fs.rm(path.join(repo, "collision.txt"), { force: true });
				}
			});

			it("lands branches ahead of an untracked collision and reports only the remainder", async () => {
				const collisionBranch = "task/sequential-collision";
				await runGit(repo, ["checkout", "-q", "-b", collisionBranch, initialSha]);
				await commitFiles(repo, { "collision.txt": "task output\n" }, "add collision fixture");
				await runGit(repo, ["checkout", "-q", "main"]);
				await writeFiles(repo, { "collision.txt": "local untracked\n" });
				try {
					const result = await mergeTaskBranches(repo, [TASK, { branchName: collisionBranch, taskId: "task-2" }]);
					expect(result.merged).toEqual([TASK_BRANCH]);
					expect(result.failed).toEqual([collisionBranch]);
					expect(result.conflict).toContain("collision.txt");
					expect(await fs.readFile(path.join(repo, "merged.txt"), "utf8")).toBe("task branch change\n");
					expect(await fs.readFile(path.join(repo, "collision.txt"), "utf8")).toBe("local untracked\n");
				} finally {
					await runGit(repo, ["branch", "-D", collisionBranch]).catch(() => {});
					await fs.rm(path.join(repo, "collision.txt"), { force: true });
				}
			});

			it("without baseSha only the cherry-picked tip commit can collide", async () => {
				const legacyBranch = "task/legacy-tip-only";
				await runGit(repo, ["checkout", "-q", "-b", legacyBranch, initialSha]);
				await commitFiles(repo, { "older.txt": "older commit\n" }, "older commit");
				await commitFiles(repo, { "tip.txt": "tip commit\n" }, "tip commit");
				await runGit(repo, ["checkout", "-q", "main"]);
				await writeFiles(repo, { "older.txt": "local untracked\n" });
				try {
					const result = await mergeTaskBranches(repo, [{ branchName: legacyBranch, taskId: "task-1" }]);
					expect(result).toEqual({ failed: [], merged: [legacyBranch] });
					expect(await fs.readFile(path.join(repo, "older.txt"), "utf8")).toBe("local untracked\n");
					expect(await fs.readFile(path.join(repo, "tip.txt"), "utf8")).toBe("tip commit\n");
				} finally {
					await runGit(repo, ["branch", "-D", legacyBranch]).catch(() => {});
					await fs.rm(path.join(repo, "older.txt"), { force: true });
					await fs.rm(path.join(repo, "tip.txt"), { force: true });
				}
			});

			it("lands a pick beside staged, unstaged, and untracked edits without touching them", async () => {
				await writeFiles(repo, { "staged.txt": "local staged change\n", "scratch.txt": "untracked\n" });
				await runGit(repo, ["add", "staged.txt"]);
				await writeFiles(repo, { "staged.txt": "local unstaged change\n" });

				expect(await mergeTaskBranches(repo, [TASK])).toEqual({ failed: [], merged: [TASK_BRANCH] });

				expect(await repoState()).toEqual(["MM staged.txt\n?? scratch.txt", "", "", "task branch change\n"]);
				expect(await runGit(repo, ["diff", "--cached", "--", "staged.txt"])).toContain("+local staged change");
				expect(await fs.readFile(path.join(repo, "staged.txt"), "utf8")).toBe("local unstaged change\n");
				await fs.rm(path.join(repo, "scratch.txt"));
			});

			// Merges never stash; an overwriting pick is refused with no unmerged entries (#4175).
			it("refuses a pick that would overwrite uncommitted edits and leaves them intact", async () => {
				await writeFiles(repo, { "merged.txt": "user wip\n" });

				expect(await mergeTaskBranches(repo, [TASK])).toEqual({
					merged: [],
					failed: [TASK_BRANCH],
					conflict: expect.stringContaining("merged.txt"),
				});
				expect(await runGit(repo, ["rev-parse", "HEAD"])).toBe(initialSha);
				expect(await repoState()).toEqual(["M merged.txt", "", "", "user wip\n"]);
			});

			// #18958: a branch from a commit older than the baseline must not revert the baseline commit.
			it.each([
				{ agentCommits: true, expected: "A\tleftover.txt\nM\tmerged.txt" },
				{ agentCommits: false, expected: "A\tleftover.txt" },
			])(
				"keeps the baseline commit for work from an older parent (commits: $agentCommits)",
				async ({ agentCommits, expected }) => {
					await commitFiles(repo, { "added-at-baseline.txt": "baseline commit\n" }, "baseline commit");
					const baselineSha = await runGit(repo, ["rev-parse", "HEAD"]);
					await writeFiles(repo, { "staged.txt": "user wip\n" });
					const baseline = await captureBaseline(repo);

					const iso = path.join(await tmp("worktree-iso"), "repo");
					await runGit(repo, ["clone", "-q", repo, iso]);
					await writeFiles(iso, { "staged.txt": "user wip\n" });
					// The WIP carries over the checkout onto the older parent.
					await runGit(iso, ["checkout", "-q", "-b", "work", initialSha]);
					if (agentCommits) {
						await writeFiles(iso, { "merged.txt": "agent edit\n" });
						await runGit(iso, ["commit", "-q", "-am", "agent edit from an older parent"]);
					}
					await writeFiles(iso, { "leftover.txt": "uncommitted\n" });

					// Task branches stay behind in the shared fixture; their names are unique per test.
					const taskId = `older-parent-${agentCommits}`;
					const branchName = `omp/task/${taskId}`;
					expect((await commitToBranch(iso, baseline, taskId, "older parent"))?.branchName).toBe(branchName);
					expect(await runGit(repo, ["diff", "--name-status", baselineSha, branchName])).toBe(expected);
					if (agentCommits) expect(await runGit(repo, ["show", `${branchName}:merged.txt`])).toBe("agent edit");
				},
			);

			it("subtracts baseline dirty state even when the task commits it", async () => {
				await writeFiles(repo, { "merged.txt": "dirty change\n", "preexisting.txt": "baseline untracked\n" });
				const baseline = await captureBaseline(repo);
				await writeFiles(repo, { "task.txt": "task output\n" });
				await runGit(repo, ["add", "-A"]);
				await runGit(repo, ["commit", "-q", "-m", "committed inside isolation"]);

				const delta = await captureDeltaPatch(repo, baseline);

				expect(delta.nestedPatches).toEqual([]);
				expect(delta.rootPatch).toContain("+task output");
				expect(delta.rootPatch).not.toContain("dirty change");
				expect(delta.rootPatch).not.toContain("preexisting.txt");
			});

			/** Branch off the initial commit with the given commits; returns its merge entry. */
			async function sideBranch(name: string, commits: Array<[Record<string, string>, string]>) {
				await runGit(repo, ["checkout", "-q", "-b", name, initialSha]);
				for (const [files, message] of commits) await commitFiles(repo, files, message);
				await runGit(repo, ["checkout", "-q", "main"]);
				return { branchName: name, taskId: name, baseSha: initialSha };
			}

			// #4438: a pick that collapses to empty used to abort the range and drop later commits.
			it("auto-skips empty cherry-picks so remaining commits in the range still land", async () => {
				const side = await sideBranch("task/redundant-then-real", [
					[{ "merged.txt": "task branch change\n" }, "redundant: same as task branch tip"],
					[{ "downstream.txt": "unrelated follow-up\n" }, "unrelated follow-up commit"],
				]);

				const result = await mergeTaskBranches(repo, [TASK, side]);

				expect(result).toEqual({ failed: [], merged: [TASK_BRANCH, side.branchName] });
				expect(await repoState()).toEqual(["", "", "", "task branch change\n"]);
				expect(await fs.readFile(path.join(repo, "downstream.txt"), "utf8")).toBe("unrelated follow-up\n");
				const subjects = (await runGit(repo, ["log", "--pretty=%s", `${initialSha}..HEAD`])).split("\n");
				expect(subjects).toEqual(["unrelated follow-up commit", "task-change"]);
			});

			it("still aborts on genuine cherry-pick conflicts", async () => {
				const side = await sideBranch("task/genuine-conflict", [
					[{ "merged.txt": "incompatible edit\n" }, "incompatible merged.txt edit"],
				]);

				expect(await mergeTaskBranches(repo, [TASK, side])).toEqual({
					merged: [TASK_BRANCH],
					failed: [side.branchName],
					conflict: expect.stringContaining(side.branchName),
				});
				expect(await repoState()).toEqual(["", "", "", "task branch change\n"]);
				await expect(runGit(repo, ["rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"])).rejects.toThrow();
			});
		});
	});
});

describe("getRepoRoot", () => {
	const makeJj = (dir: string) => fs.mkdir(path.join(dir, ".jj", "repo", "store"), { recursive: true });

	it("returns the git root for plain and colocated jj-git checkouts", async () => {
		const repo = await createGitRepo();
		expect(await getRepoRoot(repo)).toBe(repo);
		await makeJj(repo);
		expect(await getRepoRoot(repo)).toBe(repo);
	});

	it("rejects repo-less dirs and pure jj workspaces (even inside git), but not git checkouts inside jj", async () => {
		const pure = await tmp("purejj");
		await expect(getRepoRoot(pure)).rejects.toThrow("Git repository not found for isolated task execution.");
		const nested = path.join(await createGitRepo(), "nested-jj");
		for (const dir of [pure, nested]) {
			await makeJj(dir);
			await expect(getRepoRoot(dir)).rejects.toThrow(/pure Jujutsu[\s\S]*jj git init --colocate/);
		}
		const inner = path.join(pure, "vendor");
		await fs.mkdir(inner);
		await initRepo(inner);
		expect(await getRepoRoot(inner)).toBe(inner);
	});

	// #19791: `repo/.git` is bare and the work tree lives in `repo/.worktrees/main`.
	it("rejects a bare-repository container naming its work trees, and accepts the linked work tree", async () => {
		const source = await createGitRepo();
		await runGit(source, ["commit", "-q", "--allow-empty", "-m", "init"]);
		const container = await tmp("bare-container");
		const gitDir = path.join(container, ".git");
		await runGit(container, ["clone", "-q", "--bare", source, gitDir]);
		const worktree = path.join(container, ".worktrees", "main");
		await runGit(gitDir, ["worktree", "add", "-q", worktree, "main"]);

		const rejection = getRepoRoot(container);
		await expect(rejection).rejects.toThrow(/requires a Git work tree/);
		await expect(rejection).rejects.toThrow(await fs.realpath(worktree));
		expect(await fs.realpath(await getRepoRoot(worktree))).toBe(await fs.realpath(worktree));
	});
});

describe("detachGitDir", () => {
	/** A checkout whose `.git` is a linked-worktree pointer file: the shape that makes copy backends leak. */
	async function makeLinkedWorktree(): Promise<{ main: string; wt: string; commonDir: string; baseSha: string }> {
		const main = await tmp("detach-main");
		await initRepo(main);
		await commitFiles(main, { "file.txt": "base\n" }, "base");
		const wt = `${main}-wt`;
		tempDirs.push(wt);
		await runGit(main, ["worktree", "add", "-q", wt, "-b", "feature/parent", "HEAD"]);
		return { main, wt, commonDir: await commonDirOf(main), baseSha: await runGit(wt, ["rev-parse", "HEAD"]) };
	}

	/** Mimic a copy backend (reflink/apfs/rcopy): verbatim tree copy including the `.git` pointer. */
	async function copyTree(source: string): Promise<string> {
		const iso = await tmp("detach-iso");
		await fs.cp(source, iso, { recursive: true });
		return iso;
	}

	/** Commit on a fresh `feature/a` inside `iso` and assert the branch did not leak into `wt`. */
	async function commitPrivately(iso: string, wt: string, startPoint: string[]): Promise<void> {
		await runGit(iso, ["checkout", "-q", "-b", "feature/a", ...startPoint]);
		await commitFiles(iso, { "a.txt": "task a\n" }, "task a");
		expect(await runGit(wt, ["branch", "--format=%(refname:short)"])).not.toContain("feature/a");
	}

	// The common dir is handed over through a symlink, as ensureIsolation does when the cwd traverses one.
	it.each([
		{ head: "feature/parent", unborn: false },
		{ head: "fresh-orphan", unborn: true },
	])("severs a copied linked-worktree on $head from the parent (unborn: $unborn)", async ({ head, unborn }) => {
		const { wt, commonDir, baseSha } = await makeLinkedWorktree();
		const aliasMain = path.join(await tmp("detach-alias"), "main-link");
		await fs.symlink(path.dirname(commonDir), aliasMain);
		if (unborn) {
			// An unborn HEAD still resolves through the shared common dir.
			await runGit(wt, ["checkout", "--orphan", head]);
			await runGit(wt, ["rm", "-rf", "--cached", "."]);
			await fs.rm(path.join(wt, "file.txt"));
		}
		await writeFiles(wt, { "staged.txt": "staged\n" });
		await runGit(wt, ["add", "staged.txt"]);
		if (!unborn) await writeFiles(wt, { "file.txt": "unstaged\n", "untracked.txt": "untracked\n" });
		const iso = await copyTree(wt);
		const statusBefore = await runGit(iso, ["status", "--porcelain=v1"]);

		expect(await vcs.detachGitDir(iso, path.join(aliasMain, ".git"))).toBe("detached");
		expect(await runGit(iso, ["status", "--porcelain=v1"])).toBe(statusBefore);
		expect(await runGit(iso, ["symbolic-ref", "HEAD"])).toBe(`refs/heads/${head}`);
		expect(await commonDirOf(iso)).not.toBe(commonDir);

		await commitPrivately(iso, wt, unborn ? [] : [baseSha]);
		expect(await runGit(wt, ["symbolic-ref", "HEAD"])).toBe(`refs/heads/${head}`);
		if (unborn) return;
		expect(await runGit(iso, ["rev-parse", "HEAD^"])).toBe(baseSha);
		// The alternates link to the source ODB is intact: the parent can fetch the task branch.
		await runGit(wt, ["fetch", iso, "feature/a:refs/heads/omp-fetched"]);
		expect(await runGit(wt, ["rev-parse", "omp-fetched"])).toBe(await runGit(iso, ["rev-parse", "HEAD"]));
	});

	// chmod(0) cannot revoke read access on Windows, nor for root.
	it.if(posixNonRoot)("keeps shared git metadata intact when the index cannot be read", async () => {
		const { wt, commonDir } = await makeLinkedWorktree();
		const iso = await copyTree(wt);
		const gitEntry = path.join(iso, ".git");
		const pointerBefore = await fs.readFile(gitEntry, "utf8");
		const indexPath = await runGit(iso, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
		const indexMode = (await fs.stat(indexPath)).mode;
		await fs.chmod(indexPath, 0);
		try {
			await expect(vcs.detachGitDir(iso, commonDir)).rejects.toMatchObject({
				code: "Io",
				stderr: expect.stringContaining("Permission denied"),
			});
		} finally {
			await fs.chmod(indexPath, indexMode);
		}
		expect(await fs.readFile(gitEntry, "utf8")).toBe(pointerBefore);
		expect(await runGit(iso, ["status", "--porcelain=v1"])).toBe("");
	});

	it("leaves an already-independent full-copy checkout untouched", async () => {
		const src = await createGitRepo({ "file.txt": "base\n" });
		const iso = await copyTree(src);
		expect(await vcs.detachGitDir(iso, await commonDirOf(src))).toBe("independent");
		expect(await Bun.file(path.join(iso, ".git", "objects", "info", "alternates")).exists()).toBe(false);
	});

	it("preserves sparse-checkout state so excluded files are not captured as deletions", async () => {
		const { main, wt, commonDir } = await makeLinkedWorktree();
		await commitFiles(main, { "keep/k.txt": "keep\n", "drop/d.txt": "drop\n" }, "add keep/drop");
		await runGit(wt, ["merge", "-q", "main"]);
		await runGit(wt, ["sparse-checkout", "init", "--cone"]);
		await runGit(wt, ["sparse-checkout", "set", "keep"]);

		const iso = await copyTree(wt);
		expect(await vcs.detachGitDir(iso, commonDir)).toBe("detached");
		expect(await runGit(iso, ["status", "--porcelain=v1"])).toBe("");
		expect(await runGit(iso, ["ls-files", "-t", "drop/d.txt"])).toBe("S drop/d.txt");
		expect(await runGit(iso, ["config", "core.sparseCheckout"])).toBe("true");
	});

	it("carries filemode, split-index, and shallow state into the detached repo", async () => {
		// Two commits so a depth-1 clone has a real shallow boundary. fsmonitor stays off:
		// its split-index interaction can crash during setup.
		const origin = await createGitRepo({ "one.txt": "one\n" });
		await runGit(origin, ["config", "core.fsmonitor", "false"]);
		await commitFiles(origin, { "two.txt": "two\n" }, "two");
		const [clone, wt] = [`${origin}-shallow`, `${origin}-shallow-wt`];
		tempDirs.push(clone, wt);
		const noFsmonitor = ["-c", "core.fsmonitor=false"];
		const cloneConfig = ["-c", "core.fileMode=false", "-c", "core.splitIndex=true", ...noFsmonitor];
		await runGit(origin, [...noFsmonitor, "clone", "-q", "--depth", "1", ...cloneConfig, `file://${origin}`, clone]);
		await runGit(clone, ["worktree", "add", "-q", wt, "-b", "feature/parent", "HEAD"]);
		await runGit(wt, [...noFsmonitor, "update-index", "--split-index"]);

		const iso = await copyTree(wt);
		expect(await vcs.detachGitDir(iso, await commonDirOf(clone))).toBe("detached");
		expect(await runGit(iso, ["config", "core.fileMode"])).toBe("false");
		// The detached repo must not inherit an unrelated global fsmonitor daemon.
		await runGit(iso, ["config", "core.fsmonitor", "false"]);
		expect(await runGit(iso, ["status", "--porcelain=v1"])).toBe("");
		expect(await Bun.file(path.join(iso, ".git", "shallow")).exists()).toBe(true);
		expect((await runGit(iso, ["rev-list", "HEAD"])).split("\n")).toHaveLength(1);
	});

	const addSubmodule = (repo: string, url: string, rel: string) =>
		runGit(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", url, rel]);

	it("isolates recursive submodule git state from a linked worktree", async () => {
		const leaf = await createGitRepo({ "leaf.txt": "leaf\n" });
		const middle = await createGitRepo();
		await addSubmodule(middle, leaf, "nested");
		await runGit(middle, ["commit", "-q", "-am", "middle"]);
		const { wt } = await makeLinkedWorktree();
		await addSubmodule(wt, middle, "packages/module");
		await runGit(wt, ["commit", "-q", "-am", "submodule"]);
		await runGit(wt, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive"]);
		const sourceHead = await runGit(wt, ["rev-parse", "HEAD"]);
		const sourceStatus = await runGit(wt, ["status", "--porcelain=v1"]);
		const expectSourceUntouched = async () => {
			expect(await runGit(wt, ["rev-parse", "HEAD"])).toBe(sourceHead);
			expect(await runGit(wt, ["status", "--porcelain=v1"])).toBe(sourceStatus);
		};

		await withRcopyIsolation(async () => {
			let branchName = "";
			let moduleCommit = "";
			for (const backend of ["copy", "rcopy"]) {
				if (backend === "copy") {
					vi.spyOn(natives, "isoStart").mockImplementationOnce(async (_kind, source, destination) => {
						await fs.cp(source, destination, { recursive: true });
					});
				}
				const handle = await ensureIsolation(wt, `recursive-submodule-${backend}`);
				const root = handle.mergedDir;
				const module = path.join(root, "packages/module");
				const nested = path.join(module, "nested");
				const baseline = await captureIsolationBaseline(root, wt);
				// git realpaths the admin dir (macOS /var -> /private/var) and prints forward slashes on Windows.
				const rootReal = await fs.realpath(root);
				for (const dir of [module, nested]) {
					expect(await runGit(dir, ["status", "--porcelain=v1"])).toBe("");
					const admin = path.resolve(await runGit(dir, ["rev-parse", "--absolute-git-dir"]));
					expect(admin.startsWith(rootReal + path.sep)).toBe(true);
				}
				await writeFiles(nested, { "leaf.txt": "isolated\n" });
				expect(await runGit(nested, ["diff", "--", "leaf.txt"])).toContain("+isolated");
				await expectSourceUntouched();
				await runGit(nested, ["commit", "-q", "-am", "isolated leaf"]);
				const leafCommit = await runGit(nested, ["rev-parse", "HEAD"]);
				await runGit(module, ["commit", "-q", "-am", "isolated module"]);
				moduleCommit = await runGit(module, ["rev-parse", "HEAD"]);
				await runGit(root, ["add", "packages/module"]);
				expect((await captureDeltaPatch(root, baseline)).rootPatch).toContain(moduleCommit);
				if (backend === "rcopy") {
					const committed = await commitToBranch(root, baseline, "recursive-submodule-pin", "submodule pin");
					branchName = committed?.branchName ?? "";
					expect(branchName).not.toBe("");
				}
				await cleanupIsolation(handle);
				await expectSourceUntouched();
				const sourceModule = path.join(wt, "packages/module");
				expect(await runGit(sourceModule, ["cat-file", "-t", moduleCommit])).toBe("commit");
				expect(await runGit(path.join(sourceModule, "nested"), ["cat-file", "-t", leafCommit])).toBe("commit");
			}
			const entry = { branchName, taskId: "recursive-submodule-pin", baseSha: sourceHead };
			expect((await mergeTaskBranches(wt, [entry])).merged).toContain(branchName);
			expect(await runGit(wt, ["ls-tree", "HEAD", "packages/module"])).toContain(moduleCommit);
		});
	}, 30_000);

	it("keeps a linked-worktree parent unmutated and preserves commits of a submodule added in isolation", async () => {
		const leaf = await createGitRepo({ "leaf.txt": "leaf\n" });
		const { wt, baseSha } = await makeLinkedWorktree();
		await withRcopyIsolation(async () => {
			const handle = await ensureIsolation(wt, "added-submodule");
			const root = handle.mergedDir;
			const baseline = await captureIsolationBaseline(root, wt);
			await addSubmodule(root, leaf, "packages/added");
			const added = path.join(root, "packages/added");
			await writeFiles(added, { "leaf.txt": "isolated\n" });
			await runGit(added, ["commit", "-q", "-am", "isolated leaf"]);
			const addedCommit = await runGit(added, ["rev-parse", "HEAD"]);
			await runGit(root, ["add", "packages/added"]);
			expect((await captureDeltaPatch(root, baseline)).rootPatch).toContain(addedCommit);

			await commitPrivately(root, wt, [baseSha]);
			expect(await runGit(root, ["rev-parse", "HEAD^"])).toBe(baseSha);
			expect(await runGit(wt, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("feature/parent");
			const worktrees = await runGit(wt, ["worktree", "list", "--porcelain"]);
			expect(worktrees.match(/^worktree /gm)).toHaveLength(2); // main + the linked parent only

			await cleanupIsolation(handle);
			// No source submodule checkout exists; the commit must survive in the parent ODB.
			expect(await runGit(wt, ["cat-file", "-t", addedCommit])).toBe("commit");
		});
	}, 30_000);
});

describe("captureIsolationBaseline", () => {
	// #16068: baselining copied in-tree linked worktrees as nested repos re-hashed every file.
	it("skips copied in-tree linked worktrees but keeps independent nested repos", async () => {
		const repo = await createGitRepo({ ".gitignore": ".claude/worktrees/\nvendor/\n" });
		await runGit(repo, ["worktree", "add", "-q", ".claude/worktrees/wt", "-b", "wt"]);
		await writeFiles(repo, { ".claude/worktrees/wt/dirty.txt": "wt\n" });
		const vendor = path.join(repo, "vendor/lib");
		await fs.mkdir(vendor, { recursive: true });
		await initRepo(vendor);

		const iso = await tmp("nested-iso");
		await fs.cp(repo, iso, { recursive: true });
		await vcs.detachGitDir(iso, vcs.requireGit(repo).info().commonDir);

		const baseline = await captureIsolationBaseline(iso, repo);
		expect(baseline.nested.map(n => n.relativePath)).toEqual([path.join("vendor", "lib")]);
	});
});

describe("applyNestedPatches", () => {
	const nestedRel = "sub";
	const PATCH = "diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-v1\n+v2\n";
	let fixtureParent: string;
	let parentRepo: string;
	let nestedDir: string;

	beforeAll(async () => {
		fixtureParent = await fs.mkdtemp(path.join(os.tmpdir(), "omp-nested-fixture-"));
		await initRepo(fixtureParent);
		await commitFiles(fixtureParent, { ".gitignore": "sub/\n" }, "parent-init");
		const fixtureNested = path.join(fixtureParent, nestedRel);
		await fs.mkdir(fixtureNested);
		await initRepo(fixtureNested);
		await commitFiles(fixtureNested, { "file.txt": "v1\n" }, "nested-init");
	});

	beforeEach(async () => {
		parentRepo = await tmp("nested-apply");
		await fs.cp(fixtureParent, parentRepo, { recursive: true });
		nestedDir = path.join(parentRepo, nestedRel);
	});

	afterAll(() => removeWithRetries(fixtureParent));

	const apply = (patch: string) => applyNestedPatches(parentRepo, [{ relativePath: nestedRel, patch }]);
	const nestedStatus = () => runGit(nestedDir, ["status", "--porcelain=v1"]);

	it("keeps pre-existing staged and untracked nested WIP out of the agent commit and restores it", async () => {
		await commitFiles(nestedDir, { "other.txt": "tracked v1\n" }, "add-other");
		await writeFiles(nestedDir, { "other.txt": "staged wip\n", "untracked.txt": "user wip\n" });
		await runGit(nestedDir, ["add", "other.txt"]);

		expect(await apply(PATCH)).toEqual([]);

		expect(await runGit(nestedDir, ["log", "-1", "--name-only", "--pretty=format:"])).toBe("file.txt");
		expect(await fs.readFile(path.join(nestedDir, "file.txt"), "utf8")).toBe("v2\n");
		expect(await fs.readFile(path.join(nestedDir, "untracked.txt"), "utf8")).toBe("user wip\n");
		// "M " = index-only modification: the stash pop re-staged it (--index).
		expect(await nestedStatus()).toBe("M  other.txt\n?? untracked.txt");
		expect(await runGit(nestedDir, ["diff", "--cached", "--", "other.txt"])).toContain("+staged wip");
	});

	it("returns a stash-restore warning when pop conflicts with the agent commit", async () => {
		await writeFiles(nestedDir, { "file.txt": "user wip\n" });

		const warnings = await apply(PATCH);

		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("could not be auto-restored");
		expect(warnings[0]).toContain(nestedRel);
		expect(await runGit(nestedDir, ["log", "-1", "--name-only", "--pretty=format:"])).toBe("file.txt");
		expect(await runGit(nestedDir, ["stash", "list"])).toContain("omp-isolation-");
	});

	it("commits nested edits and renames of spaced pathnames", async () => {
		const spaced = "my file.txt";
		const source = "docs b/guide.txt";
		await commitFiles(nestedDir, { [spaced]: "v1\n", "plain.txt": "p1\n", [source]: "body\n" }, "add spaced");
		await writeFiles(nestedDir, { [spaced]: "v2\n", "plain.txt": "p2\n" });
		const edits = await vcs.requireGit(nestedDir).diffText({});
		// Native diffs write the name verbatim; splitting the header on spaces would stage `my` and `file.txt`.
		expect(edits.startsWith(`diff --git a/${spaced} b/${spaced}\n`)).toBe(true);
		await runGit(nestedDir, ["checkout", "--", spaced, "plain.txt"]);
		// ` b/` occurs twice in the rename header, so staging must use the rename lines.
		const rename = `diff --git a/${source} b/renamed.txt\nsimilarity index 100%\nrename from ${source}\nrename to renamed.txt\n`;

		await apply(edits + rename);

		expect(await runGit(nestedDir, ["show", `HEAD:${spaced}`])).toBe("v2");
		expect(await runGit(nestedDir, ["show", "HEAD:plain.txt"])).toBe("p2");
		expect(await runGit(nestedDir, ["show", "HEAD:renamed.txt"])).toBe("body");
		expect(await Bun.file(path.join(nestedDir, source)).exists()).toBe(false);
		expect(await nestedStatus()).toBe("");
	});

	it.skipIf(isWindows)("commits a nested edit of a pathname ending with a carriage return", async () => {
		const crName = "my notes.txt\r";
		await commitFiles(nestedDir, { [crName]: "v1\n", "my notes.txt": "unrelated\n" }, "add cr pathname");
		await writeFiles(nestedDir, { [crName]: "v2\n" });
		const patch = await vcs.requireGit(nestedDir).diffText({});
		await runGit(nestedDir, ["checkout", "--", crName]);

		await apply(patch);

		expect(await runGit(nestedDir, ["show", `HEAD:${crName}`])).toBe("v2");
		expect(await runGit(nestedDir, ["show", "HEAD:my notes.txt"])).toBe("unrelated");
		expect(await nestedStatus()).toBe("");
	});
});

describe("commitToBranch preserves agent commits", () => {
	const FIXTURE = "EXP_CLEAN_COMMIT.txt";
	const LINES = Array.from({ length: 10 }, (_, i) => `line${i + 1}`);
	const withLines = (edits: Record<number, string>) => `${LINES.map((l, i) => edits[i] ?? l).join("\n")}\n`;
	const AGENT_EDIT = withLines({ 4: "LINE5-AGENT-WITH-MESSAGE" });
	let fixtureRepo: string;
	let parent: string;
	let isolation: string;

	beforeAll(async () => {
		fixtureRepo = await fs.mkdtemp(path.join(os.tmpdir(), "omp-commit-fixture-"));
		await initRepo(fixtureRepo);
		await commitFiles(fixtureRepo, { [FIXTURE]: withLines({}) }, "add clean test fixture");
	});

	beforeEach(async () => {
		// Separate object databases per test, copied from one immutable fixture.
		parent = await tmp("commit-parent");
		isolation = await tmp("commit-iso");
		for (const dir of [parent, isolation]) await fs.cp(fixtureRepo, dir, { recursive: true });
	});

	afterAll(() => removeWithRetries(fixtureRepo));

	async function writeBoth(files: Record<string, string>): Promise<void> {
		await Promise.all([writeFiles(parent, files), writeFiles(isolation, files)]);
	}

	type AiMessage = (diff: string) => Promise<string | null>;
	async function commitTask(baseline: WorktreeBaseline, taskId: string, aiMessage?: AiMessage): Promise<string> {
		const result = await commitToBranch(isolation, baseline, taskId, undefined, aiMessage);
		const branch = `omp/task/${taskId}`;
		expect(result?.branchName).toBe(branch);
		expect(result?.baseSha).toBe(baseline.root.headCommit);
		return branch;
	}

	async function mergeTask(branch: string, baseline: WorktreeBaseline): Promise<void> {
		const entry = { branchName: branch, taskId: branch, baseSha: baseline.root.headCommit };
		expect(await mergeTaskBranches(parent, [entry])).toEqual({ failed: [], merged: [branch] });
	}

	const subjects = async (rev: string, count: number) =>
		(await runGit(parent, ["log", `-${count}`, "--pretty=%s", rev])).split("\n");

	it.each([
		{ agentCommits: true, expected: ["chore: leftover wip", "feat: add alpha file"] },
		{ agentCommits: false, expected: ["chore: leftover wip"] },
	])("adds one AI-messaged commit for leftover work (commits: $agentCommits)", async ({ agentCommits, expected }) => {
		const baseline = await captureBaseline(parent);
		if (agentCommits) await commitFiles(isolation, { "a.txt": "alpha\n" }, "feat: add alpha file");
		await writeFiles(isolation, { "b.txt": "beta\n" });

		const aiMessage = vi.fn(async () => "chore: leftover wip");
		const branch = await commitTask(baseline, `leftover-${agentCommits}`, aiMessage);
		expect(aiMessage).toHaveBeenCalledTimes(1);
		expect(await subjects(branch, expected.length)).toEqual([...expected]);
	});

	it("returns null when nothing changed in isolation", async () => {
		expect(await commitToBranch(isolation, await captureBaseline(parent), "empty", undefined)).toBeNull();
	});

	// #3842: merged commits keep the agent's exact messages, not an AI summary.
	it("keeps agent commit messages and filters baseline WIP the agent committed with git add -A", async () => {
		await writeBoth({ "staged.txt": "baseline staged wip\n", "user-wip.txt": "baseline untracked wip\n" });
		await Promise.all([runGit(parent, ["add", "staged.txt"]), runGit(isolation, ["add", "staged.txt"])]);
		const baseline = await captureBaseline(parent);
		await writeFiles(isolation, { [FIXTURE]: AGENT_EDIT });
		await runGit(isolation, ["add", "-A"]);
		await runGit(isolation, ["commit", "-q", "-m", "fix(test): agent message"]);
		await commitFiles(isolation, { "b.txt": "beta\n" }, "test: add beta coverage");

		const aiMessage = vi.fn(async () => "fix: generated");
		const branch = await commitTask(baseline, "dirty-baseline", aiMessage);
		expect(aiMessage).not.toHaveBeenCalled();
		expect(await changedFiles(parent, `${branch}~1`)).toEqual([FIXTURE]);
		await mergeTask(branch, baseline);

		expect(await subjects("HEAD", 2)).toEqual(["test: add beta coverage", "fix(test): agent message"]);
		const status = await runGit(parent, ["status", "--porcelain=v1"]);
		expect(status.split("\n").sort()).toEqual(["?? user-wip.txt", "A  staged.txt"]);
		expect(await fs.readFile(path.join(parent, FIXTURE), "utf8")).toBe(AGENT_EDIT);
	});

	it.each([true, false])("merges an agent edit beside dirty-parent lines (committed: %p)", async committed => {
		await writeBoth({ [FIXTURE]: withLines({ 1: "LINE2-DIRTY-PARENT" }) });
		const baseline = await captureBaseline(parent);
		const agentContent = withLines({ 1: "LINE2-DIRTY-PARENT", 4: "LINE5-AGENT-EDIT" });
		await writeFiles(isolation, { [FIXTURE]: agentContent });
		if (committed) await runGit(isolation, ["commit", "-q", "-am", "agent: edit line 5"]);

		await mergeTask(await commitTask(baseline, `dirty-parent-${committed}`), baseline);
		expect(await fs.readFile(path.join(parent, FIXTURE), "utf8")).toBe(agentContent);
	});

	// #4136: baseline WIP missing from HEAD made the delta record hunks (or deletions) that
	// could not apply to a fresh worktree pinned at HEAD. Each scenario below reproduced it.
	it.each([
		{ name: "untouched untracked WIP in both checkouts", isolationHasWip: true },
		{ name: "parent-only untracked WIP the isolation never had", isolationHasWip: false },
	])("lands a clean agent commit while $name stays out of the branch", async ({ isolationHasWip }) => {
		const wip = { "generated/user-wip.patch": "baseline untracked wip\n" };
		await (isolationHasWip ? writeBoth(wip) : writeFiles(parent, wip));
		const baseline = await captureBaseline(parent);
		expect(baseline.root.untracked).toContain("generated/user-wip.patch");
		await commitFiles(isolation, { [FIXTURE]: AGENT_EDIT }, "fix(test): clean commit beside wip");

		const branch = await commitTask(baseline, `clean-with-wip-${isolationHasWip}`);
		expect(await changedFiles(parent, branch)).toEqual([FIXTURE]);
		await mergeTask(branch, baseline);
	});

	// A runtime lock the isolation held when it opened but the parent never did
	// (a Beads gate lock at the checkout root) is gone when the task ends. The
	// deletion is not the task's change and the parent cannot apply it, so it must
	// stay out of the captured patch while the task's own edit is still captured.
	it("leaves a root lock only the isolation held out of the captured patch", async () => {
		await fs.writeFile(path.join(isolation, ".beads.gate.lock"), "pid 2\n");
		const baseline = await captureIsolationBaseline(isolation, parent);

		await fs.rm(path.join(isolation, ".beads.gate.lock"), { force: true });
		await fs.writeFile(
			path.join(isolation, "EXP_CLEAN_COMMIT.txt"),
			"line1\nline2\nline3\nline4\nLINE5-TASK-EDIT\nline6\nline7\nline8\nline9\nline10\n",
		);
		const delta = await captureDeltaPatch(isolation, baseline);

		expect(delta.rootPatch).toContain("+LINE5-TASK-EDIT");
		expect(delta.rootPatch).not.toContain(".beads.gate.lock");

		const patchDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-lock-delta-"));
		tempDirs.push(patchDir);
		const patchFile = path.join(patchDir, "delta.patch");
		await fs.writeFile(patchFile, delta.rootPatch);
		await runGit(parent, ["apply", "--check", patchFile]);
	});

	// The task edits a runtime lock the isolation held and the parent never did.
	// The edit is the task's own change, so the patch must carry the modified
	// content as a creation the parent can apply.
	it("captures a modified root lock the isolation held as a creation", async () => {
		await fs.writeFile(path.join(isolation, ".beads.gate.lock"), "pid 2\n");
		const baseline = await captureIsolationBaseline(isolation, parent);

		await fs.writeFile(path.join(isolation, ".beads.gate.lock"), "pid 3\n");
		const delta = await captureDeltaPatch(isolation, baseline);

		expect(delta.rootPatch).toContain("+pid 3");

		const patchDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-lock-delta-"));
		tempDirs.push(patchDir);
		const patchFile = path.join(patchDir, "delta.patch");
		await fs.writeFile(patchFile, delta.rootPatch);
		await runGit(parent, ["apply", "--check", patchFile]);
	});

	// The same modified lock through commit mode: the task branch carries the
	// lock's new content and the parent merges it.
	it("commits a modified root lock the isolation held onto the task branch", async () => {
		await fs.writeFile(path.join(isolation, ".beads.gate.lock"), "pid 2\n");
		const baseline = await captureIsolationBaseline(isolation, parent);

		await fs.writeFile(path.join(isolation, ".beads.gate.lock"), "pid 3\n");
		const result = await commitToBranch(isolation, baseline, "modified-lock", undefined);

		expect(result?.rootPatch ?? "").toContain("+pid 3");
		expect(result?.branchName).toBe("omp/task/modified-lock");
		expect(await runGit(parent, ["show", "omp/task/modified-lock:.beads.gate.lock"])).toBe("pid 3");

		const merge = await mergeTaskBranches(parent, [
			{ branchName: result!.branchName!, taskId: "modified-lock", baseSha: result!.baseSha! },
		]);
		expect(merge).toEqual({ failed: [], merged: ["omp/task/modified-lock"] });
	});

	// A lock the isolation held and the task left alone is not the task's change,
	// so it stays out of the captured patch and the parent gets no stray lock file.
	it("leaves an unchanged root lock the isolation held out of the captured patch", async () => {
		await fs.writeFile(path.join(isolation, ".beads.gate.lock"), "pid 2\n");
		const baseline = await captureIsolationBaseline(isolation, parent);

		await fs.writeFile(
			path.join(isolation, "EXP_CLEAN_COMMIT.txt"),
			"line1\nline2\nline3\nline4\nLINE5-TASK-EDIT\nline6\nline7\nline8\nline9\nline10\n",
		);
		const delta = await captureDeltaPatch(isolation, baseline);

		expect(delta.rootPatch).toContain("+LINE5-TASK-EDIT");
		expect(delta.rootPatch).not.toContain(".beads.gate.lock");
	});

	// The lock is the only untracked file at baseline, so it is last there; the new
	// file sorts after it, so it is not last in the current patch. Its position must
	// not make an unchanged lock look modified.
	it("leaves an unchanged root lock out when the task adds an untracked file after it", async () => {
		await fs.writeFile(path.join(isolation, ".beads.gate.lock"), "pid 2\n");
		const baseline = await captureIsolationBaseline(isolation, parent);

		await fs.writeFile(path.join(isolation, "new.txt"), "task file\n");
		const delta = await captureDeltaPatch(isolation, baseline);

		expect(delta.rootPatch).toContain("+task file");
		expect(delta.rootPatch).not.toContain(".beads.gate.lock");
	});

	// The lock sorts before zz.txt, so it is not last at baseline; removing zz.txt
	// makes it last. Its position must not make an unchanged lock look modified.
	it("leaves an unchanged root lock out when the task removes an untracked file after it", async () => {
		await fs.writeFile(path.join(isolation, ".beads.gate.lock"), "pid 2\n");
		await fs.writeFile(path.join(isolation, "zz.txt"), "zz\n");
		await fs.writeFile(path.join(parent, "zz.txt"), "zz\n");
		const baseline = await captureIsolationBaseline(isolation, parent);

		await fs.rm(path.join(isolation, "zz.txt"));
		const delta = await captureDeltaPatch(isolation, baseline);

		expect(delta.rootPatch).toContain("diff --git a/zz.txt b/zz.txt");
		expect(delta.rootPatch).not.toContain(".beads.gate.lock");
	});

	// The parent turned a directory the isolation held into a regular file after
	// the copy. The baseline's untracked path below it is absent from the parent
	// (lstat reports ENOTDIR, not ENOENT), so it counts as vanished and the task's
	// own edit is still captured.
	it("treats a baseline untracked path under a parent file as vanished", async () => {
		await fs.mkdir(path.join(isolation, "sub"), { recursive: true });
		await fs.writeFile(path.join(isolation, "sub", "lock.txt"), "pid 2\n");
		const baseline = await captureIsolationBaseline(isolation, parent);
		await fs.writeFile(path.join(parent, "sub"), "a file, not a directory\n");

		await fs.writeFile(
			path.join(isolation, "EXP_CLEAN_COMMIT.txt"),
			"line1\nline2\nline3\nline4\nLINE5-TASK-EDIT\nline6\nline7\nline8\nline9\nline10\n",
		);
		const delta = await captureDeltaPatch(isolation, baseline);

		expect(delta.rootPatch).toContain("+LINE5-TASK-EDIT");
		expect(delta.rootPatch).not.toContain("sub/lock.txt");

		const patchDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-lock-delta-"));
		tempDirs.push(patchDir);
		const patchFile = path.join(patchDir, "delta.patch");
		await fs.writeFile(patchFile, delta.rootPatch);
		await runGit(parent, ["apply", "--check", patchFile]);
	});

	describe("with baseline WIP overlapping the agent's changes (#4136)", () => {
		const branchDiff = (branch: string) => runGit(parent, ["show", "--pretty=format:", branch]);

		/** Commit `files` on the parent, then refresh the isolation copy at the new HEAD. */
		async function seedCommit(files: Record<string, string>): Promise<void> {
			await commitFiles(parent, files, "seed");
			await fs.rm(isolation, { recursive: true, force: true });
			await fs.cp(parent, isolation, { recursive: true });
		}

		it("commits only the agent hunk via --3way when WIP and agent edit the same tracked file", async () => {
			const head = Array.from({ length: 40 }, (_, i) => `# line ${i + 1}`);
			await seedCommit({ "src/foo.py": `${head.join("\n")}\n` });
			const wipLines = head.with(9, "# line 10 thinkingLevel: medium");
			await writeBoth({ "src/foo.py": `${wipLines.join("\n")}\n` });
			await writeFiles(isolation, { "src/foo.py": `${wipLines.with(29, "# line 30 def new_func()").join("\n")}\n` });

			const diff = await branchDiff(await commitTask(await captureBaseline(parent), "wip-tracked-file"));
			expect(diff).toContain("+# line 30 def new_func()");
			expect(diff).not.toContain("thinkingLevel: medium");
		});

		// "wip-commit" (#4140 review): the agent's only commit replays baseline WIP via `git add -A`,
		// so it filters to empty and the leftover patch still needs the WIP seed.
		it.each(["untracked", "staged", "wip-commit"])("commits a %s WIP file the agent edits", async mode => {
			const file = "src/new.py";
			await writeBoth({ [file]: "WIP header\nunchanged\n" });
			if (mode === "staged") await Promise.all([runGit(parent, ["add", file]), runGit(isolation, ["add", file])]);
			if (mode === "wip-commit") {
				await runGit(isolation, ["add", "-A"]);
				await runGit(isolation, ["commit", "-q", "-m", "chore: capture baseline"]);
			}
			await writeFiles(isolation, { [file]: "WIP header\nagent-edit\n" });

			const baseline = await captureBaseline(parent);
			if (mode === "staged") expect(baseline.root.staged).toContain("new file mode");
			else expect(baseline.root.untracked).toContain(file);
			const diff = await branchDiff(await commitTask(baseline, `wip-${mode}`));
			for (const part of ["new file mode", file, "+WIP header", "+agent-edit"]) expect(diff).toContain(part);
		});

		type Files = Record<string, string>;
		it.each<{ name: string; seed?: Files; wip: Files; agent: Files; expected: string[] }>([
			{
				name: "tracked WIP-only edits",
				seed: { "src/wanted.py": "unchanged\n", "src/wip-only.py": "unchanged\n" },
				wip: { "src/wip-only.py": "wip edit\n", "src/wanted.py": "wip mixed\n", "user-wip.txt": "user wip\n" },
				agent: { "src/wanted.py": "wip mixed\nagent line\n" },
				expected: ["src/wanted.py"],
			},
			{
				name: "the agent adds a spaced pathname",
				wip: { "src/new.py": "WIP header\nunchanged\n", "notes.txt": "user secret\n" },
				agent: { "src/new.py": "WIP header\nagent-edit\n", "my notes.txt": "agent\n" },
				expected: ["my notes.txt", "src/new.py"],
			},
			{
				name: "the WIP file has a spaced pathname",
				wip: { "src/new.py": "WIP header\nunchanged\n", "my notes.txt": "user secret\n" },
				agent: { "src/new.py": "WIP header\nagent-edit\n" },
				expected: ["src/new.py"],
			},
		])("leaves untouched WIP out of the branch commit: $name", async ({ seed, wip, agent, expected }) => {
			if (seed) await seedCommit(seed);
			await writeBoth(wip);
			await writeFiles(isolation, agent);

			const branch = await commitTask(await captureBaseline(parent), "wip-filter");
			expect((await changedFiles(parent, branch)).sort()).toEqual(expected);
		});
	});
});
