import { $ } from "bun";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadNative } from "./loader-state.js";

let native;
function api() {
	native ??= loadNative();
	return native;
}
function vcsError(code, message) {
	const error = new Error(message);
	error.name = "VcsError";
	error.code = code;
	error.exitCode = 1;
	error.stdout = "";
	error.stderr = message;
	return error;
}

/**
 * True when `error` is a native VCS failure. The native layer constructs these
 * on the JS thread as real `Error` objects with `name: "VcsError"`, a
 * machine-readable `code`, and `exitCode`/`stdout`/`stderr` properties — an
 * `instanceof` check is impossible for foreign-constructed errors, so identity
 * rides on `name`.
 */
export function isVcsError(error) {
	return error instanceof Error && error.name === "VcsError";
}

/** True when a cherry-pick failed because the commit is already applied. */
export function isEmptyCherryPick(error) {
	return isVcsError(error) && error.code === "EmptyCherryPick";
}

/** Discover the git repository containing `dir`; `null` outside any checkout. */
export function git(dir, options) {
	return api().vcsGitDiscover(dir, options);
}
/** Discover the repository owning `dir`; `null` outside any repository. */
export function repo(dir) {
	return api().vcsDiscover(dir);
}

/** Like {@link repo}, but equal-root jj+git ties prefer Jujutsu for display. Git-safe automation must keep using {@link repo}. */
export function repoForDisplay(dir) {
	return api().vcsDiscoverForDisplay(dir);
}

/** Like {@link repo}, asserting any requested backend capabilities. */
export function require(dir, ...features) {
	const discovered = repo(dir);
	if (!discovered) throw vcsError("NotARepository", `not a repository: ${dir}`);
	for (const feature of features) {
		if (!discovered.supports(feature)) {
			throw vcsError(
				"Unsupported",
				`\`${feature}\` is not supported on a ${discovered.kind()} repository`,
			);
		}
	}
	return discovered;
}

/** Like {@link git}, but throws a `NotARepository` VcsError. */
export function requireGit(dir, options) {
	const repo = git(dir, options);
	if (!repo) {
		throw vcsError("NotARepository", `not a repository: ${dir}`);
	}
	return repo;
}

/** Repository metadata only (cheap fs walk) — for synchronous render paths. */
export function gitInfo(dir) {
	return api().vcsGitRepoInfo(dir);
}

/** Discover the Jujutsu workspace containing `dir`; `null` when absent. */
export function jj(dir) {
	return api().vcsJjDiscover(dir);
}

/** Whether jj is the nearest VCS ancestor, making git automation unsafe. */
export function isPureJj(dir) {
	return api().vcsIsPureJj(dir);
}

/** Clone a repository (git CLI under the hood for credential parity). */
export function clone(url, target, options = {}, signal) {
	return api().vcsGitClone(url, target, options, signal);
}

/** Sever a copied working tree from shared git metadata. */
export function detachGitDir(worktreeRoot, sourceCommonDir, signal) {
	return api().vcsDetachGitDir(worktreeRoot, sourceCommonDir, signal);
}

/**
 * Publish `from` at `to` only once fully written: copy to a sibling temp name,
 * then hard-link it into place (Git's own `finalize_object_file` strategy) so
 * readers never see a partial file and an interrupted copy leaves only a
 * `tmp_` file that `git gc` prunes. An existing `to` was itself published
 * whole and holds the same content-addressed bytes, so it is kept.
 */
async function publishGitObjectFile(from, to) {
	const tmp = path.join(path.dirname(to), `tmp_obj_omp_${crypto.randomUUID()}`);
	try {
		await fs.promises.copyFile(from, tmp, fs.constants.COPYFILE_EXCL);
		try {
			await fs.promises.link(tmp, to);
		} catch (error) {
			if (error?.code === "EEXIST") return;
			// Filesystems without hard links: rename is still atomic, and any
			// file it replaces holds identical content-addressed bytes.
			if (error?.code !== "EPERM" && error?.code !== "ENOTSUP" && error?.code !== "EXDEV") throw error;
			await fs.promises.rename(tmp, to);
		}
	} finally {
		await fs.promises.rm(tmp, { force: true });
	}
}

/**
 * Keep objects created in an isolated Git repository reachable after its
 * worktree is removed, without changing the destination's refs or index.
 * Every file is published atomically; a pack is published before its index.
 */
export async function copyGitObjects(isolationRoot, sourceRoot) {
	const from = path.join(requireGit(isolationRoot).info().commonDir, "objects");
	const to = path.join(requireGit(sourceRoot).info().commonDir, "objects");
	for (const entry of await fs.promises.readdir(from, { withFileTypes: true })) {
		if (!entry.isDirectory() || !/^[0-9a-f]{2}$/.test(entry.name)) continue;
		await fs.promises.mkdir(path.join(to, entry.name), { recursive: true });
		for (const name of await fs.promises.readdir(path.join(from, entry.name))) {
			if (!/^[0-9a-f]{38,62}$/.test(name)) continue;
			await publishGitObjectFile(path.join(from, entry.name, name), path.join(to, entry.name, name));
		}
	}
	const packs = (await fs.promises.readdir(path.join(from, "pack"))).filter(name => name.startsWith("pack-"));
	await fs.promises.mkdir(path.join(to, "pack"), { recursive: true });
	// The index must only become visible after the pack it describes.
	for (const name of packs.filter(name => name.endsWith(".pack"))) {
		await publishGitObjectFile(path.join(from, "pack", name), path.join(to, "pack", name));
	}
	for (const name of packs.filter(name => /\.(?:idx|rev|keep|promisor|mtimes)$/.test(name))) {
		await publishGitObjectFile(path.join(from, "pack", name), path.join(to, "pack", name));
	}
}

/**
 * Git variables that pin a repository location. They describe the checkout the process itself was
 * launched from (git hooks, `git --git-dir` wrappers), so forwarding them to a child makes `git`
 * ignore the command's `cwd` and use the wrong worktree or index. The location subset of the list
 * `apply_env` in `crates/vcs/src/git/cli.rs` strips; its `GIT_*_PATHSPECS` entries are left out on
 * purpose, as they do not move a git process to another repository.
 */
const GIT_REPO_LOCATION_ENV_NAMES = [
	"GIT_DIR",
	"GIT_COMMON_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
];

/**
 * Removes {@link GIT_REPO_LOCATION_ENV_NAMES} from a copied child env in place. Windows environment
 * lookups are case-insensitive, so a block that spells a variable `git_dir` is just as binding there;
 * match case-insensitively on win32 and exactly elsewhere.
 */
export function stripGitRepoLocationEnv(env, platform = process.platform) {
	if (platform !== "win32") {
		for (const name of GIT_REPO_LOCATION_ENV_NAMES) {
			delete env[name];
		}
		return;
	}
	const folded = new Set(GIT_REPO_LOCATION_ENV_NAMES.map(name => name.toLowerCase()));
	for (const key of Object.keys(env)) {
		if (folded.has(key.toLowerCase())) {
			delete env[key];
		}
	}
}

/** The process environment without {@link GIT_REPO_LOCATION_ENV_NAMES}. */
function envWithoutGitLocation() {
	const env = { ...process.env };
	stripGitRepoLocationEnv(env);
	return env;
}

/**
 * The directory Git runs hooks from in `worktreeRoot`, absolute, or null when Git cannot say (no
 * `git`, a missing directory, not a repository) or names one that is not UTF-8. Git itself resolves
 * `core.hooksPath` (`~`, `%(prefix)`, includes, `GIT_CONFIG_*`, worktree config) and answers a
 * relative path against the working directory, which is the worktree root here. Repository-location
 * variables an enclosing git hook exported are dropped, so they cannot point the answer at another
 * repository.
 */
export async function resolveHooksDir(worktreeRoot) {
	try {
		const result = await $`git rev-parse --git-path hooks`.cwd(worktreeRoot).env(envWithoutGitLocation()).quiet().nothrow();
		if (result.exitCode !== 0) return null;
		// Text that is not UTF-8 would name another directory; decoding it throws.
		const dir = gitPathLine(new TextDecoder("utf-8", { fatal: true }).decode(result.stdout));
		return dir ? path.resolve(worktreeRoot, dir) : null;
	} catch {
		return null;
	}
}

/** A path git printed on its own line, without the newline that ends it; spaces around it belong to the path. */
function gitPathLine(text) {
	return text.endsWith("\n") ? text.slice(0, -1) : text;
}

/** The executable `post-checkout` hook in `hooksDir` (on Windows also `post-checkout.exe`), or null. */
export async function findPostCheckoutHook(hooksDir) {
	for (const name of process.platform === "win32" ? ["post-checkout", "post-checkout.exe"] : ["post-checkout"]) {
		const file = path.join(hooksDir, name);
		const executable = await fs.promises.access(file, fs.constants.X_OK).then(
			() => true,
			() => false,
		);
		if (executable) return file;
	}
	return null;
}

/**
 * Run Git's checkout hook in a newly created linked worktree, using the same
 * null old HEAD and branch-switch flag as `git worktree add`. With
 * `options.hooksDir` (an absolute directory, normally from {@link resolveHooksDir})
 * the `post-checkout` file in exactly that directory runs, so a caller that
 * inspected it runs what it inspected even if `core.hooksPath` changes in
 * between. On POSIX the file is executed directly (through `sh` when it is not
 * directly executable, as Git does), so config-defined hooks (`hook.<name>.event`)
 * do not run and the hook's own git commands do not inherit a pinned
 * `core.hooksPath`. On Windows, which cannot start a `#!/bin/sh` hook directly,
 * Git runs it as `git -c core.hooksPath=<dir> hook run`, and that pin is visible
 * to the hook's own git commands. With `options.outputTailBytes` only that many
 * bytes from the end of each output stream are kept, so a hook that writes
 * without end cannot grow memory without bound; by default all output is kept.
 */
export async function runPostCheckoutHook(worktreeRoot, head, options = {}) {
	const nullOid = "0".repeat(head.length);
	const tailBytes = options.outputTailBytes ?? Infinity;
	if ((options.hooksDir && process.platform !== "win32") || (await gitPredatesHookRun())) {
		return runPostCheckoutHookFile(worktreeRoot, nullOid, head, options.hooksDir, tailBytes);
	}
	const hookRun = ["hook", "run", "--ignore-missing", "post-checkout", "--", nullOid, head, "1"];
	return options.hooksDir
		? spawnCaptured(["git", "-c", `core.hooksPath=${options.hooksDir}`, ...hookRun], worktreeRoot, envWithoutGitLocation(), tailBytes)
		: spawnCaptured(["git", ...hookRun], worktreeRoot, process.env, tailBytes);
}

/** True when the `git` on PATH predates the `git hook run` subcommand (Git 2.36). */
async function gitPredatesHookRun() {
	const match = /\d+\.\d+/.exec(await $`git --version`.quiet().nothrow().text());
	if (!match) return false;
	const [major, minor] = match[0].split(".").map(Number);
	return major < 2 || (major === 2 && minor < 36);
}

/**
 * Execute the `post-checkout` hook file directly the way Git would, for a caller
 * that gives the hooks directory and for Git before 2.36, which has no
 * `git hook run` (a worktree add whose clone path owes a post-checkout run
 * would fail with "git: 'hook' is not a git command" even though the worktree
 * was created). Without `givenHooksDir`, resolve `core.hooksPath` with `--path`
 * (expanding `~`/`~user` the way git_config_pathname does), falling back to the
 * common dir's `hooks/`. An absent or non-executable hook is success, like
 * `--ignore-missing`. The hook runs with Git's hook environment (GIT_EXEC_PATH,
 * the exec path on PATH, an empty GIT_PREFIX) and no stdin; its exit status
 * and output are kept.
 */
async function runPostCheckoutHookFile(worktreeRoot, nullOid, head, givenHooksDir, tailBytes) {
	let hooksDir = givenHooksDir;
	if (!hooksDir) {
		const configured = gitPathLine(await $`git config --path --get core.hooksPath`.cwd(worktreeRoot).quiet().nothrow().text());
		const commonDir = gitPathLine(await $`git rev-parse --git-common-dir`.cwd(worktreeRoot).quiet().nothrow().text());
		hooksDir = configured || path.join(commonDir || ".git", "hooks");
	}
	const file = await findPostCheckoutHook(path.resolve(worktreeRoot, hooksDir));
	if (!file) return { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() };
	const execPath = await gitExecPath();
	const env = {
		// A caller that pinned the directory (`pr_checkout`) gets no repository-location variables; the
		// directory-less `/wt` fallback keeps the process environment as it always had.
		...(givenHooksDir ? envWithoutGitLocation() : process.env),
		GIT_PREFIX: "",
		// Git exports the exec path as given but anchors its PATH entry, so it survives the hook changing directory.
		...(execPath && {
			GIT_EXEC_PATH: execPath,
			PATH: `${path.resolve(worktreeRoot, execPath)}${path.delimiter}${process.env.PATH}`,
		}),
	};
	const args = [nullOid, head, "1"];
	try {
		return await spawnCaptured([file, ...args], worktreeRoot, env, tailBytes);
	} catch (error) {
		// Like Git, run an executable without a `#!` line through `sh`.
		if (error?.code === "ENOEXEC" && process.platform !== "win32") return spawnCaptured(["sh", file, ...args], worktreeRoot, env, tailBytes);
		throw error;
	}
}

/**
 * Git's exec directory as `git --exec-path` resolves it: a non-empty `GIT_EXEC_PATH` as given, else
 * the installation's built-in directory; undefined when git reports none, or one that is not UTF-8
 * (the captured text would hold it lossily), leaving the inherited variables alone.
 */
async function gitExecPath() {
	if (process.env.GIT_EXEC_PATH) return process.env.GIT_EXEC_PATH;
	const builtIn = gitPathLine(await $`git --exec-path`.quiet().nothrow().text());
	return builtIn && !builtIn.includes("\uFFFD") ? builtIn : undefined;
}

/** Spawn `argv` with no stdin and collect its exit status and the last `tailBytes` of stdout and stderr. */
async function spawnCaptured(argv, cwd, env, tailBytes) {
	const proc = Bun.spawn(argv, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, exitCode] = await Promise.all([
		readTail(proc.stdout, tailBytes),
		readTail(proc.stderr, tailBytes),
		proc.exited,
	]);
	return { exitCode, stdout, stderr };
}

/** Read `stream` to its end, holding at most `limit` bytes plus one chunk, and return its last `limit` bytes. */
async function readTail(stream, limit) {
	const chunks = [];
	let size = 0;
	for await (const chunk of stream) {
		chunks.push(chunk);
		size += chunk.byteLength;
		while (chunks.length > 1 && size - chunks[0].byteLength >= limit) size -= chunks.shift().byteLength;
	}
	const bytes = Buffer.concat(chunks);
	return bytes.subarray(Math.max(0, bytes.byteLength - limit));
}

/** Join patch fragments, preserving each part's trailing newline. */
export function joinPatches(parts) {
	return api().vcsJoinPatches(parts);
}

/** Validate hunk selections against a raw diff. */
export function validateHunkSelections(rawDiff, selections) {
	return api().vcsValidateHunkSelections(rawDiff, selections);
}
