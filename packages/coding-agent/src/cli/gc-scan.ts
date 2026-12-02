/**
 * Tree scans for `omp gc` that survive unreadable directories.
 *
 * `Bun.Glob.scan` ends the whole walk at the first directory it cannot list,
 * so a single root-owned directory under the sessions root (EACCES) would
 * abort every phase that enumerates sessions. {@link scanTree} lists one
 * directory at a time and hands each failure to the caller, which records it
 * and keeps going, or rethrows ({@link failScan}) when a partial listing is
 * unsafe.
 */
import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { errorMessage, isEnoent } from "@oh-my-pi/pi-utils";

/** Receives each directory that could not be listed; throwing ends the scan with that error. */
export type ScanErrorHandler = (dir: string, error: unknown) => void;

/** For scans whose callers cannot act on a partial listing: the first unreadable directory fails the scan. */
export const failScan: ScanErrorHandler = (_dir, error) => {
	throw error;
};

/**
 * Records each unreadable directory in `errors`, as `<dir>: <message>`, and
 * skips it. A phase that lists a tree more than once records each failure once.
 */
export function reportScanErrors(errors: string[]): ScanErrorHandler {
	return (dir, error) => {
		const message = `${dir}: ${errorMessage(error)}`;
		if (!errors.includes(message)) errors.push(message);
	};
}

export interface TreeScanOptions {
	/** Match and descend into dot-named entries, like `Glob.scan({ dot: true })`. */
	dot?: boolean;
	/** Also match directories, like `Glob.scan({ onlyFiles: false })`. */
	onlyFiles?: boolean;
	/** Deepest path, in segments, that is listed (`*\/*.jsonl` needs 2); unbounded when omitted. */
	maxDepth?: number;
}

/**
 * Paths relative to `root` that `glob` matches, as `glob.scan({ cwd: root })`
 * returns them (symlinks are neither matched nor followed), in no particular
 * order. A missing `root` yields none. Any other directory that cannot be
 * listed, `root` included, goes to `onError` and its subtree is skipped.
 */
export async function scanTree(
	root: string,
	glob: Bun.Glob,
	onError: ScanErrorHandler,
	options: TreeScanOptions = {},
): Promise<string[]> {
	const { dot = false, onlyFiles = true, maxDepth = Number.POSITIVE_INFINITY } = options;
	const matches: string[] = [];
	const pending: Array<{ relative: string; depth: number }> = [{ relative: "", depth: 0 }];
	for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
		const dir = path.join(root, next.relative);
		let entries: Dirent[];
		try {
			entries = await fs.readdir(dir, { withFileTypes: true });
		} catch (error) {
			// A missing root, or a directory removed since its parent was listed.
			if (!isEnoent(error)) onError(dir, error);
			continue;
		}
		const depth = next.depth + 1;
		for (const entry of entries) {
			if (!dot && entry.name.startsWith(".")) continue;
			const relative = next.relative === "" ? entry.name : path.join(next.relative, entry.name);
			const isDirectory = entry.isDirectory();
			// Glob patterns separate segments with `/` on every platform.
			const globPath = path.sep === "/" ? relative : relative.replaceAll(path.sep, "/");
			if ((entry.isFile() || (isDirectory && !onlyFiles)) && glob.match(globPath)) {
				matches.push(relative);
			}
			if (isDirectory && depth < maxDepth) pending.push({ relative, depth });
		}
	}
	return matches;
}
