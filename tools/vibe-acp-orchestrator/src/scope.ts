/**
 * Workspace scoping for the session root and every ACP `fs/*` request path.
 * All checks run on real paths, so symlinks cannot point a request outside
 * the workspace.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";

/** A path request that falls outside the allowed workspace. */
export class ScopeError extends Error {
	override name = "ScopeError";
}

/** True when `candidate` is `root` itself or lies below it (both already normalized). */
export function isWithin(root: string, candidate: string): boolean {
	const relative = path.relative(root, candidate);
	if (relative === "") return true;
	if (path.isAbsolute(relative)) return false;
	return relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

function assertAbsolute(requested: string): void {
	if (requested.includes("\0")) throw new ScopeError("path contains a NUL byte");
	if (!path.isAbsolute(requested)) throw new ScopeError("path must be absolute");
}

/**
 * Real path of the session root. It must be an existing directory inside
 * `allowedRoot`, compared after resolving symlinks on both sides.
 */
export async function resolveSessionRoot(cwd: string, allowedRoot: string): Promise<string> {
	assertAbsolute(cwd);
	assertAbsolute(allowedRoot);
	const [real, root] = await Promise.all([fs.realpath(cwd), fs.realpath(allowedRoot)]);
	if (!(await fs.stat(real)).isDirectory()) throw new ScopeError("session cwd is not a directory");
	if (!isWithin(root, real)) throw new ScopeError("session cwd is outside the allowed root");
	return real;
}

/** Real path of an existing file to read; it must stay under `root`. */
export async function resolveReadPath(root: string, requested: string): Promise<string> {
	assertAbsolute(requested);
	const real = await fs.realpath(requested);
	if (!isWithin(root, real)) throw new ScopeError("read path is outside the workspace");
	return real;
}

/**
 * Target path for a write under `root`. The nearest existing ancestor is
 * resolved for real; missing components are appended. A dangling symlink on
 * the way is refused, since writing through it would land wherever it points.
 */
export async function resolveWritePath(root: string, requested: string): Promise<string> {
	assertAbsolute(requested);
	const missing: string[] = [];
	let existing = path.resolve(requested);
	while (true) {
		try {
			const real = await fs.realpath(existing);
			const target = path.join(real, ...missing.reverse());
			if (!isWithin(root, target) || target === root) throw new ScopeError("write path is outside the workspace");
			return target;
		} catch (error) {
			if (error instanceof ScopeError || !isErrno(error, "ENOENT")) throw error;
			if (await lstatExists(existing)) throw new ScopeError("write path crosses a dangling symlink");
			const parent = path.dirname(existing);
			if (parent === existing) throw new ScopeError("write path has no existing ancestor");
			missing.push(path.basename(existing));
			existing = parent;
		}
	}
}

async function lstatExists(target: string): Promise<boolean> {
	try {
		await fs.lstat(target);
		return true;
	} catch (error) {
		if (isErrno(error, "ENOENT")) return false;
		throw error;
	}
}

/** True for a Node errno error carrying `code`. */
export function isErrno(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
