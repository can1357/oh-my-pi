import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import { loadNative } from "./loader-state.js";

/**
 * Run a child process off the event loop, capturing its output as bytes. A
 * non-zero exit resolves, and a signal death resolves to `128 + signal` like a
 * shell; rejects only when the process could not be started.
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string; env?: Record<string, string | undefined> }} [options]
 * @returns {Promise<{ exitCode: number; stdout: Buffer; stderr: Buffer }>}
 */
function runCommand(command, args, options = {}) {
	const { promise, resolve, reject } = Promise.withResolvers();
	const child = childProcess.spawn(command, args, {
		cwd: options.cwd,
		env: options.env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const stdout = [];
	const stderr = [];
	child.stdout?.on("data", chunk => stdout.push(chunk));
	child.stderr?.on("data", chunk => stderr.push(chunk));
	child.once("error", reject);
	child.once("close", (code, signal) => {
		resolve({
			exitCode: code ?? 128 + os.constants.signals[signal],
			stdout: Buffer.concat(stdout),
			stderr: Buffer.concat(stderr),
		});
	});
	return promise;
}

/**
 * Run a child process and decode its stdout as UTF-8 text.
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string }} [options]
 * @returns {Promise<string>}
 */
async function runCommandText(command, args, options = {}) {
	return (await runCommand(command, args, options)).stdout.toString("utf-8");
}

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

/** Consulted before every git operation; `false` refuses the repository (see {@link setRepoGuard}). */
let repoGuard;
/** Handle methods that only read discovery metadata (no git process, no config): never guarded. */
const METADATA_METHODS = new Set([
	"info",
	"primaryRoot",
	"linkedWorktree",
	"prefixOf",
	"kind",
	"root",
	"watchTarget",
	"supports",
	"asJj",
]);
/** Synchronous handle methods that can still read repository state (reftable repos spawn host git): guarded by throwing. */
const SYNC_GUARDED_METHODS = new Set(["headSync"]);

/**
 * Install `guard` (`undefined` removes it): before every git operation on a repository (each async
 * method and `headSync` of any handle {@link git}, {@link repo} or {@link repoForDisplay} returned,
 * before or after the install, {@link detachGitDir}, {@link copyGitObjects} and
 * {@link runPostCheckoutHook}) it is asked about the repository's git entry (`.git`), git dir and
 * common dir; `false` fails the operation with a `Refused` VcsError, like a failed git call
 * (`headSync` throws it synchronously).
 */
export function setRepoGuard(guard) {
	repoGuard = guard;
}

function refusal(info) {
	if (!repoGuard || !info || repoGuard([info.gitEntryPath, info.gitDir, info.commonDir])) return undefined;
	return vcsError("Refused", `git refused: ${info.gitDir} holds metadata a sandboxed command created or replaced`);
}

/** `handle` (a git or repo handle, or `null`) with its git operations checked by the repo guard on each call. */
function guarded(handle) {
	if (!handle) return handle;
	const info = typeof handle.info === "function" ? handle.info() : handle.asGit()?.info();
	if (!info) return handle;
	return new Proxy(handle, {
		get(target, property) {
			const value = Reflect.get(target, property, target);
			if (typeof value !== "function" || METADATA_METHODS.has(property)) {
				return typeof value === "function" ? value.bind(target) : value;
			}
			if (property === "asGit") return () => guarded(target.asGit());
			if (SYNC_GUARDED_METHODS.has(property)) {
				return (...args) => {
					const refused = refusal(info);
					if (refused) throw refused;
					return value.apply(target, args);
				};
			}
			return (...args) => {
				const refused = refusal(info);
				return refused ? Promise.reject(refused) : value.apply(target, args);
			};
		},
	});
}

/** Discover the git repository containing `dir`; `null` outside any checkout. */
export function git(dir, options) {
	return guarded(api().vcsGitDiscover(dir, options));
}
/** Discover the repository owning `dir`; `null` outside any repository. */
export function repo(dir) {
	return guarded(api().vcsDiscover(dir));
}

/** Like {@link repo}, but equal-root jj+git ties prefer Jujutsu for display. Git-safe automation must keep using {@link repo}. */
export function repoForDisplay(dir) {
	return guarded(api().vcsDiscoverForDisplay(dir));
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
export async function detachGitDir(worktreeRoot, sourceCommonDir, signal) {
	const refused = refusal(gitInfo(worktreeRoot)) ?? refusal(pathInfo(sourceCommonDir));
	if (refused) throw refused;
	return api().vcsDetachGitDir(worktreeRoot, sourceCommonDir, signal);
}

/** Guard input for a bare git directory path (no discovery info exists for it). */
function pathInfo(gitDir) {
	return { gitEntryPath: gitDir, gitDir, commonDir: gitDir };
}

/**
 * Publish `from` at `to` only once fully written: copy to a sibling temp name,
 * then hard-link it into place (Git's own `finalize_object_file` strategy) so
 * readers never see a partial file and an interrupted copy leaves only a
 * `tmp_` file that `git gc` prunes. An existing `to` was itself published
 * whole and holds the same content-addressed bytes, so it is kept.
 * `from` is opened without following a final symlink, so a link swapped in
 * for an object file never has its target copied; such a file is skipped.
 */
async function publishGitObjectFile(from, to) {
	const tmp = path.join(path.dirname(to), `tmp_obj_omp_${crypto.randomUUID()}`);
	try {
		let source;
		try {
			source = await fs.promises.open(from, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
		} catch (error) {
			if (error?.code === "ELOOP") return;
			throw error;
		}
		try {
			const stat = await source.stat();
			// Without O_NOFOLLOW the open may have followed a link: only an entry that is itself the
			// opened regular file (same dev/ino as the unfollowed lstat) is copied.
			const entry = await fs.promises.lstat(from);
			if (!stat.isFile() || !entry.isFile() || entry.ino !== stat.ino || entry.dev !== stat.dev) return;
			await pipeline(
				source.createReadStream({ autoClose: false }),
				fs.createWriteStream(tmp, { flags: "wx", mode: stat.mode & 0o777 }),
			);
		} finally {
			await source.close();
		}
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
 * Both repositories are checked by the repo guard first, and symlinked
 * entries in the isolated object store are skipped, never followed.
 */
export async function copyGitObjects(isolationRoot, sourceRoot) {
	const fromInfo = requireGit(isolationRoot).info();
	const toInfo = requireGit(sourceRoot).info();
	const refused = refusal(fromInfo) ?? refusal(toInfo);
	if (refused) throw refused;
	const from = path.join(fromInfo.commonDir, "objects");
	const to = path.join(toInfo.commonDir, "objects");
	if (!(await fs.promises.lstat(from)).isDirectory()) return;
	for (const entry of await fs.promises.readdir(from, { withFileTypes: true })) {
		if (!entry.isDirectory() || !/^[0-9a-f]{2}$/.test(entry.name)) continue;
		await fs.promises.mkdir(path.join(to, entry.name), { recursive: true });
		for (const object of await fs.promises.readdir(path.join(from, entry.name), { withFileTypes: true })) {
			if (!object.isFile() || !/^[0-9a-f]{38,62}$/.test(object.name)) continue;
			await publishGitObjectFile(path.join(from, entry.name, object.name), path.join(to, entry.name, object.name));
		}
	}
	const packDir = path.join(from, "pack");
	if (!(await fs.promises.lstat(packDir)).isDirectory()) return;
	const packs = (await fs.promises.readdir(packDir, { withFileTypes: true }))
		.filter(entry => entry.isFile() && entry.name.startsWith("pack-"))
		.map(entry => entry.name);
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
 * Run Git's checkout hook in a newly created linked worktree, using the same
 * null old HEAD and branch-switch flag as `git worktree add`.
 */
export async function runPostCheckoutHook(worktreeRoot, head) {
	const refused = refusal(gitInfo(worktreeRoot));
	if (refused) throw refused;
	const nullOid = "0".repeat(head.length);
	if (await gitPredatesHookRun()) return runPostCheckoutHookFile(worktreeRoot, nullOid, head);
	return runCommand("git", ["hook", "run", "--ignore-missing", "post-checkout", "--", nullOid, head, "1"], {
		cwd: worktreeRoot,
	});
}

/** True when the `git` on PATH predates the `git hook run` subcommand (Git 2.36). */
async function gitPredatesHookRun() {
	const match = /\d+\.\d+/.exec(await runCommandText("git", ["--version"]));
	if (!match) return false;
	const [major, minor] = match[0].split(".").map(Number);
	return major < 2 || (major === 2 && minor < 36);
}

/**
 * Git before 2.36 has no `git hook run`, so a worktree add whose clone path
 * owes a post-checkout run would fail with "git: 'hook' is not a git command"
 * even though the worktree was created. Execute the hook file directly the way
 * Git would: resolve `core.hooksPath` with `--path` (expanding `~`/`~user` the
 * way git_config_pathname does), falling back to the common dir's `hooks/`,
 * treat an absent or non-executable hook as success like `--ignore-missing`
 * does, run it with Git's hook environment (GIT_EXEC_PATH, the exec path on
 * PATH, an empty GIT_PREFIX) and no stdin, and keep the hook's exit status
 * and output.
 */
async function runPostCheckoutHookFile(worktreeRoot, nullOid, head) {
	const configured = (
		await runCommandText("git", ["config", "--path", "--get", "core.hooksPath"], { cwd: worktreeRoot })
	).trim();
	const commonDir = (
		await runCommandText("git", ["rev-parse", "--git-common-dir"], { cwd: worktreeRoot })
	).trim();
	const hooksDir = configured || path.join(commonDir || ".git", "hooks");
	const file = path.resolve(worktreeRoot, hooksDir, "post-checkout");
	const executable = await fs.promises.access(file, fs.constants.X_OK).then(
		() => true,
		() => false,
	);
	if (!executable) return { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() };
	const execPath = (await runCommandText("git", ["--exec-path"])).trim();
	return runCommand(file, [nullOid, head, "1"], {
		cwd: worktreeRoot,
		env: {
			...process.env,
			GIT_EXEC_PATH: execPath,
			GIT_PREFIX: "",
			PATH: execPath ? `${execPath}:${process.env.PATH}` : process.env.PATH,
		},
	});
}

/** Join patch fragments, preserving each part's trailing newline. */
export function joinPatches(parts) {
	return api().vcsJoinPatches(parts);
}

/** Validate hunk selections against a raw diff. */
export function validateHunkSelections(rawDiff, selections) {
	return api().vcsValidateHunkSelections(rawDiff, selections);
}
