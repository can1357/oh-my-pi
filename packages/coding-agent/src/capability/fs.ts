import * as fs from "node:fs";
import * as path from "node:path";

// Replaced, not cleared, by `clearCache`: a read in flight across a clear writes to the map it
// started with, so it cannot republish bytes read before the clear.
let contentCache = new Map<string, string | null>();
let dirCache = new Map<string, fs.Dirent[]>();

function resolvePath(filePath: string): string {
	return path.resolve(filePath);
}

/** Read discovery files through a cache scoped to one scan. */
export function createFileReader(): (filePath: string) => Promise<string | null> {
	const cache = new Map<string, string | null>();
	return filePath => readFileWithCache(filePath, cache);
}

/**
 * Read a discovery file through the process-local content cache.
 * `cache: false` bypasses both cache reads and writes without changing file-type checks.
 */
export function readFile(filePath: string, options?: { cache?: boolean }): Promise<string | null> {
	return readFileWithCache(filePath, options?.cache === false ? null : contentCache);
}

async function readFileWithCache(filePath: string, cache: Map<string, string | null> | null): Promise<string | null> {
	const abs = resolvePath(filePath);
	if (cache) {
		const cached = cache.get(abs);
		if (cached !== undefined) return cached;
	}

	try {
		// Gate on the file type first: discovery scans foreign config dirs
		// (`.claude`, `.codex`, project trees), and reading a FIFO/socket/char
		// device with `.text()` blocks until EOF — i.e. forever — hanging
		// startup with zero output. `stat` follows symlinks, so symlinked
		// context files (CLAUDE.md -> AGENTS.md) still resolve.
		const stats = await fs.promises.stat(abs);
		if (!stats.isFile()) {
			cache?.set(abs, null);
			return null;
		}
		const content = await Bun.file(abs).text();
		cache?.set(abs, content);
		return content;
	} catch {
		cache?.set(abs, null);
		return null;
	}
}

/** Fresh, regular-file-only read for callers that must publish configuration synchronously. */
export function readFileSync(filePath: string): string | null {
	try {
		if (!fs.statSync(filePath).isFile()) return null;
		return fs.readFileSync(filePath, "utf-8");
	} catch {
		return null;
	}
}

export async function readDirEntries(dirPath: string): Promise<fs.Dirent[]> {
	const abs = resolvePath(dirPath);
	const cache = dirCache;
	const cached = cache.get(abs);
	if (cached) return cached;

	try {
		const entries = await fs.promises.readdir(abs, { withFileTypes: true });
		cache.set(abs, entries);
		return entries;
	} catch {
		cache.set(abs, []);
		return [];
	}
}

/**
 * Walk up from startDir looking for a `.git` entry (file or directory).
 * Returns the directory containing `.git` (the repo root), or null if not in a git repo.
 * Results are based on the cached readDirEntries, so repeated calls are cheap.
 */
export async function findRepoRoot(startDir: string): Promise<string | null> {
	let current = resolvePath(startDir);
	while (true) {
		const entries = await readDirEntries(current);
		if (entries.some(e => e.name === ".git")) {
			return current;
		}
		const parent = path.dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

export function cacheStats(): { content: number; dir: number } {
	return {
		content: contentCache.size,
		dir: dirCache.size,
	};
}

export function clearCache(): void {
	contentCache = new Map();
	dirCache = new Map();
}

export function invalidate(filePath: string): void {
	const abs = resolvePath(filePath);
	contentCache.delete(abs);
	dirCache.delete(abs);
	const parent = path.dirname(abs);
	if (parent !== abs) {
		dirCache.delete(parent);
	}
}
