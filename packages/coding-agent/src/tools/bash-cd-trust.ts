/**
 * Working-directory trust and authoritative linked-worktree tracking for leading `cd <path> &&`
 * hoisting in bash approval.
 *
 * Linked worktrees are verified bidirectionally through both `<commonDir>/worktrees/<name>/gitdir`
 * and the worktree's own `<root>/.git` file pointing back to that admin dir, so neither an untrusted
 * directory nor a forged admin pointer can spoof membership.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { pathIsWithin, pathIsWithinLexical } from "@oh-my-pi/pi-utils";

export type BashCdTargetTrust = "workspace" | "session-worktree" | "session-trusted" | "untrusted";
const MAX_GITDIR_POINTER_BYTES = 16 * 1024;

export interface LinkedWorktreeEntry {
	readonly realRoot: string;
	readonly commonDir: string;
	readonly adminDir: string;
	readonly dev: number;
	readonly ino: number;
}

interface TrustedDirEntry {
	readonly dev: number;
	readonly ino: number;
}

function readSmallRegularFileSync(filePath: string): string | undefined {
	let fd: number | undefined;
	try {
		const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
		fd = fs.openSync(filePath, flags);
		const stat = fs.fstatSync(fd);
		if (!stat.isFile() || stat.size > MAX_GITDIR_POINTER_BYTES) return undefined;
		const buf = Buffer.allocUnsafe(stat.size);
		const bytesRead = fs.readSync(fd, buf, 0, stat.size, 0);
		return buf.toString("utf8", 0, bytesRead);
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {}
		}
	}
}

function lstatDirectorySync(dirPath: string): fs.Stats | undefined {
	try {
		const stat = fs.lstatSync(dirPath);
		return stat.isDirectory() ? stat : undefined;
	} catch {
		return undefined;
	}
}
function tryRealpathSync(filePath: string): string | undefined {
	try {
		return fs.realpathSync(filePath);
	} catch {
		return undefined;
	}
}

function isExistingDirectorySync(filePath: string): boolean {
	try {
		return fs.statSync(filePath).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Whether `realPath` is too broad to auto-trust as a worktree or session-trusted dir:
 * filesystem root, `$HOME`, or any strict ancestor of `sessionCwd`.
 */
export function isOverlyBroadTrustRootSync(realPath: string, sessionCwd: string): boolean {
	const parsed = path.parse(realPath);
	if (realPath === parsed.root) return true;
	const realHome = tryRealpathSync(os.homedir());
	if (realHome && realPath === realHome) return true;
	const realSessionCwd = tryRealpathSync(sessionCwd);
	if (realSessionCwd && realPath !== realSessionCwd && pathIsWithin(realPath, realSessionCwd)) {
		return true;
	}
	return false;
}

/**
 * Verify that `candidatePath` is a linked git worktree of `repoCwd`'s repository by checking
 * `<root>/.git` -> `<commonDir>/worktrees/<name>/gitdir` -> `<root>` bidirectionally.
 */
function verifyLinkedWorktreeSync(
	candidatePath: string,
	realCommonDir: string,
	sessionCwd: string,
): LinkedWorktreeEntry | undefined {
	const root = tryRealpathSync(candidatePath);
	if (!root || isOverlyBroadTrustRootSync(root, sessionCwd)) return undefined;
	const rootStat = lstatDirectorySync(root);
	if (!rootStat) return undefined;
	const reverse = readSmallRegularFileSync(path.join(root, ".git"))?.trim();
	if (!reverse) return undefined;
	const match = /^gitdir:\s*(.+)$/u.exec(reverse);
	if (!match) return undefined;
	const adminDir = tryRealpathSync(path.isAbsolute(match[1]!) ? match[1]! : path.resolve(root, match[1]!));
	if (!adminDir || path.dirname(adminDir) !== path.join(realCommonDir, "worktrees")) return undefined;
	const pointer = readSmallRegularFileSync(path.join(adminDir, "gitdir"))?.trim();
	if (!pointer) return undefined;
	const dotgitPath = path.isAbsolute(pointer) ? pointer : path.resolve(adminDir, pointer);
	if (path.basename(dotgitPath) !== ".git" || tryRealpathSync(path.dirname(dotgitPath)) !== root) return undefined;
	return { realRoot: root, commonDir: realCommonDir, adminDir, dev: rootStat.dev, ino: rootStat.ino };
}

function resolveCommonDirSync(cwd: string): string | undefined {
	try {
		const commonDir = vcs.git(cwd)?.info().commonDir;
		return commonDir ? tryRealpathSync(commonDir) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Whether `realTarget` (already realpath-resolved) lies within `rootPath` (realpath-resolved).
 */
function isRealTargetWithinRoot(realTarget: string, rootPath: string): boolean {
	const realRoot = tryRealpathSync(rootPath);
	if (!realRoot) return false;
	return pathIsWithin(realRoot, realTarget);
}

/**
 * Per-session registry of trusted `cd` directories:
 * - Linked git worktrees created during this session (verified live against `<commonDir>/worktrees/`).
 * - Arbitrary directories explicitly trusted by the user for this session via the approval prompt.
 */
export class SessionBashCdTrust {
	readonly #sessionWorktrees = new Map<string, LinkedWorktreeEntry>();
	readonly #untrustedWorktrees = new Set<string>();
	readonly #trustedDirs = new Map<string, TrustedDirEntry>();
	#generation = 0;

	/** Clear all session-scoped worktree and directory trust (e.g. on `/new` or `/resume`). */
	reset(): void {
		this.#generation++;
		this.#sessionWorktrees.clear();
		this.#untrustedWorktrees.clear();
		this.#trustedDirs.clear();
	}

	/** Current session generation (incremented on `reset()`), used to ignore late completions from prior sessions. */
	get generation(): number {
		return this.#generation;
	}

	/**
	 * Register linked worktrees reported by the embedded shell's `git worktree add` hook.
	 * Enrolls only paths bidirectionally verified in `cwd`'s `<commonDir>/worktrees/` and not
	 * marked untrusted, ignoring stale completions from prior sessions (`reset()`).
	 */
	registerCreatedWorktrees(cwd: string, paths: readonly string[] | undefined, generation: number): void {
		if (generation !== this.#generation || !paths?.length) return;
		const commonDir = resolveCommonDirSync(cwd);
		if (!commonDir) return;
		for (const worktreePath of paths) {
			const entry = verifyLinkedWorktreeSync(worktreePath, commonDir, cwd);
			if (!entry || this.#untrustedWorktrees.has(entry.realRoot)) continue;
			this.#sessionWorktrees.set(entry.realRoot, entry);
		}
	}

	/**
	 * Explicitly register a worktree created by an omp tool or `/wt`.
	 * Linked git worktrees are bidirectionally verified; `allowNonLinked` also
	 * admits non-linked checkouts such as `/wt` ovnfs checkouts as session-trusted.
	 */
	registerSessionWorktree(worktreePath: string, options?: { allowNonLinked?: boolean }): void {
		const real = tryRealpathSync(worktreePath);
		if (!real || !lstatDirectorySync(real)) return;
		this.#untrustedWorktrees.delete(real);
		const commonDir = resolveCommonDirSync(real);
		const entry = commonDir ? verifyLinkedWorktreeSync(real, commonDir, real) : undefined;
		if (entry) {
			this.#sessionWorktrees.set(real, entry);
		} else if (options?.allowNonLinked && !isOverlyBroadTrustRootSync(real, real)) {
			this.trustDirectory(real);
		}
	}

	/** Explicitly mark a linked worktree as untrusted (e.g. cross-repository fork PR/MR checkout). */
	registerUntrustedWorktree(worktreePath: string): void {
		const real = tryRealpathSync(worktreePath);
		if (real && isExistingDirectorySync(real)) {
			this.#sessionWorktrees.delete(real);
			this.#untrustedWorktrees.add(real);
		}
	}

	/** Explicitly trust a canonical directory (and its subdirectories) for the remainder of this session. */
	trustDirectory(dirPath: string, expectedIdentity?: { dev: number; ino: number }): void {
		const real = tryRealpathSync(dirPath);
		if (!real) return;
		const stat = lstatDirectorySync(real);
		if (!stat) return;
		if (expectedIdentity && (stat.dev !== expectedIdentity.dev || stat.ino !== expectedIdentity.ino)) {
			return;
		}
		this.#trustedDirs.set(real, { dev: stat.dev, ino: stat.ino });
	}

	/** Classify `targetPath` for leading `cd <path> &&` approval hoisting. */
	classifyTarget(targetPath: string, sessionCwd: string): { trust: BashCdTargetTrust; realTarget?: string } {
		const realTarget = tryRealpathSync(targetPath);
		if (!realTarget || !isExistingDirectorySync(realTarget)) {
			return { trust: "untrusted" };
		}
		// Explicit user trust for this session always wins, pinned to the directory's lstat identity
		// and checked lexically so replacing the trusted root with a symlink never migrates trust.
		for (const [trustedRoot, identity] of this.#trustedDirs) {
			const stat = lstatDirectorySync(trustedRoot);
			if (!stat || stat.dev !== identity.dev || stat.ino !== identity.ino) {
				this.#trustedDirs.delete(trustedRoot);
				continue;
			}
			if (pathIsWithinLexical(trustedRoot, realTarget)) {
				return { trust: "session-trusted", realTarget };
			}
		}
		// Explicitly marked untrusted fork checkouts are never implicitly trusted, even if nested under workspace.
		for (const untrustedRoot of this.#untrustedWorktrees) {
			if (pathIsWithinLexical(untrustedRoot, realTarget)) {
				return { trust: "untrusted", realTarget };
			}
		}
		if (isRealTargetWithinRoot(realTarget, sessionCwd)) {
			return { trust: "workspace", realTarget };
		}
		if (this.#sessionWorktrees.size > 0) {
			const commonDir = resolveCommonDirSync(sessionCwd);
			for (const [root, stored] of this.#sessionWorktrees) {
				if (commonDir !== stored.commonDir) {
					continue;
				}
				const live = verifyLinkedWorktreeSync(root, commonDir, sessionCwd);
				if (!live || live.adminDir !== stored.adminDir || live.dev !== stored.dev || live.ino !== stored.ino) {
					this.#sessionWorktrees.delete(root);
					continue;
				}
				if (pathIsWithinLexical(root, realTarget)) {
					return { trust: "session-worktree", realTarget };
				}
			}
		}
		return { trust: "untrusted", realTarget };
	}
}
