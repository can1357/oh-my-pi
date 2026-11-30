/**
 * Working-directory trust tracking for leading `cd <path> &&` hoisting in bash approval.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathIsWithin, pathIsWithinLexical } from "@oh-my-pi/pi-utils";

export type BashCdTargetTrust = "workspace" | "session-trusted" | "untrusted";

interface TrustedDirEntry {
	readonly dev: number;
	readonly ino: number;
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
 * Whether `realPath` is too broad to auto-trust as a session-trusted dir:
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
 * Whether `realTarget` (already realpath-resolved) lies within `rootPath` (realpath-resolved).
 */
function isRealTargetWithinRoot(realTarget: string, rootPath: string): boolean {
	const realRoot = tryRealpathSync(rootPath);
	if (!realRoot) return false;
	return pathIsWithin(realRoot, realTarget);
}

/**
 * Per-session registry of arbitrary directories explicitly trusted by the user
 * for this session via the approval prompt.
 */
export class SessionBashCdTrust {
	readonly #trustedDirs = new Map<string, TrustedDirEntry>();
	#generation = 0;

	/** Clear all session-scoped directory trust (e.g. on `/new` or `/resume`). */
	reset(): void {
		this.#generation++;
		this.#trustedDirs.clear();
	}

	/** Current session generation (incremented on `reset()`). */
	get generation(): number {
		return this.#generation;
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
		if (isRealTargetWithinRoot(realTarget, sessionCwd)) {
			return { trust: "workspace", realTarget };
		}
		return { trust: "untrusted", realTarget };
	}
}
