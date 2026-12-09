import type {
	VcsCloneOptions,
	VcsGitDiscoverOptions,
	VcsGitRepo,
	VcsGitRepoInfo,
	VcsHunkSelection,
	VcsHunkSelectionError,
	VcsJjWorkspace,
	VcsRepo,
} from "./index.js";
/** Portable capabilities that differ between Git and Jujutsu. */
export type VcsFeature = "stagedDiff" | "revDiff";

/**
 * A native VCS failure: a real `Error` constructed by the Rust layer on the
 * JS thread, carrying a machine-readable `code` and the CLI result fields.
 * Non-CLI failures synthesize `exitCode: 1` and mirror `message` into
 * `stderr`. Identify with {@link isVcsError} — `instanceof` cannot work for
 * foreign-constructed errors.
 */
export interface VcsError extends Error {
	name: "VcsError";
	code:
		| "NotARepository"
		| "RefNotFound"
		| "HeadMoved"
		| "ObjectNotFound"
		| "EmptyCherryPick"
		| "Conflict"
		| "PatchFailed"
		| "Cli"
		| "CliTimeout"
		| "Io"
		| "Backend"
		| "Canceled"
		| "Unsupported"
		| "OutputTooLarge";
	exitCode: number;
	stdout: string;
	stderr: string;
}

/** True when `error` is a native VCS failure. */
export declare function isVcsError(error: unknown): error is VcsError;

/** True when a cherry-pick failed because the commit is already applied. */
export declare function isEmptyCherryPick(error: unknown): error is VcsError & { code: "EmptyCherryPick" };

/** Discover the git repository containing `dir`; `null` outside any checkout. */
export declare function git(dir: string, options?: VcsGitDiscoverOptions): VcsGitRepo | null;
/** Discover the repository owning `dir`; `null` outside any repository. */
export declare function repo(dir: string): VcsRepo | null;
/** Like {@link repo}, but equal-root jj+git ties prefer Jujutsu for display. Git-safe automation must keep using {@link repo}. */
export declare function repoForDisplay(dir: string): VcsRepo | null;

/** Like {@link repo}, asserting any requested backend capabilities. */
export declare function require(dir: string, ...features: VcsFeature[]): VcsRepo;

/** Like {@link git}, but throws a `NotARepository` {@link VcsError}. */
export declare function requireGit(dir: string, options?: VcsGitDiscoverOptions): VcsGitRepo;

/** Repository metadata only (cheap fs walk) — for synchronous render paths. */
export declare function gitInfo(dir: string): VcsGitRepoInfo | null;

/** Discover the Jujutsu workspace containing `dir`; `null` when absent. */
export declare function jj(dir: string): VcsJjWorkspace | null;

/** Whether jj is the nearest VCS ancestor, making git automation unsafe. */
export declare function isPureJj(dir: string): boolean;

/** Clone a repository (git CLI under the hood for credential parity). */
export declare function clone(
	url: string,
	target: string,
	options?: VcsCloneOptions,
	signal?: AbortSignal,
): Promise<void>;

/** Sever a copied working tree from shared git metadata. */
export declare function detachGitDir(
	worktreeRoot: string,
	sourceCommonDir: string,
	signal?: AbortSignal,
): Promise<"no-git" | "independent" | "detached">;

/** Preserve isolation-local Git objects in the source without changing its refs or index. */
export declare function copyGitObjects(isolationRoot: string, sourceRoot: string): Promise<void>;

/**
 * Removes the git variables that pin a repository location (`GIT_DIR`, `GIT_COMMON_DIR`,
 * `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`) from
 * a copied child env in place, so git finds the repository from its working directory. Names match
 * case-insensitively on win32 and exactly elsewhere.
 */
export declare function stripGitRepoLocationEnv(
	env: Record<string, string | undefined>,
	platform?: NodeJS.Platform,
): void;

/**
 * The absolute directory Git runs hooks from in `worktreeRoot`, as Git resolves it, or null when Git
 * cannot say or names a path that is not UTF-8.
 */
export declare function resolveHooksDir(worktreeRoot: string): Promise<string | null>;

/** The executable `post-checkout` hook in `hooksDir` (on Windows also `post-checkout.exe`), or null. */
export declare function findPostCheckoutHook(hooksDir: string): Promise<string | null>;

/**
 * Run Git's checkout hook in a new linked worktree and return its output and exit status.
 * With `options.hooksDir` (absolute) the `post-checkout` file in exactly that directory runs
 * instead of the configured one. On POSIX the file is executed directly (through `sh` when it
 * is not directly executable), so config-defined hooks (`hook.<name>.event`) do not run and the
 * hook's git commands do not inherit a pinned `core.hooksPath`. On Windows Git runs it as
 * `git -c core.hooksPath=<dir> hook run`, and that pin is visible to the hook's git commands.
 * With `options.outputTailBytes`, `stdout` and `stderr` hold only that many bytes from the end of
 * each stream; by default they hold all of it.
 */
export declare function runPostCheckoutHook(
	worktreeRoot: string,
	head: string,
	options?: { hooksDir?: string; outputTailBytes?: number },
): Promise<{ exitCode: number; stdout: Uint8Array; stderr: Uint8Array }>;

/** Join patch fragments, preserving each part's trailing newline. */
export declare function joinPatches(parts: string[]): string;

/** Validate hunk selections against a raw diff. */
export declare function validateHunkSelections(
	rawDiff: string,
	selections: VcsHunkSelection[],
): VcsHunkSelectionError[];
