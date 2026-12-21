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

/** Read a discovery file through the process-local content cache. */
export function readFile(filePath: string): Promise<string | null> {
	return readFileWithCache(filePath, contentCache);
}

async function readFileWithCache(filePath: string, cache: Map<string, string | null>): Promise<string | null> {
	const abs = resolvePath(filePath);
	const cached = cache.get(abs);
	if (cached !== undefined) return cached;

	try {
		// Gate on the file type first: discovery scans foreign config dirs
		// (`.claude`, `.codex`, project trees), and reading a FIFO/socket/char
		// device with `.text()` blocks until EOF — i.e. forever — hanging
		// startup with zero output. `stat` follows symlinks, so symlinked
		// context files (CLAUDE.md -> AGENTS.md) still resolve.
		const stats = await fs.promises.stat(abs);
		if (!stats.isFile()) {
			cache.set(abs, null);
			return null;
		}
		const content = await Bun.file(abs).text();
		cache.set(abs, content);
		return content;
	} catch {
		cache.set(abs, null);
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
 * Return a sorted listing, or null if it would exceed the remaining budget.
 * A fresh scan replaces only complete listings. Never cache a partial directory
 * or let filesystem order select which skills survive truncation.
 */
export async function refreshDirEntries(dirPath: string, maxEntries?: number): Promise<fs.Dirent[] | null> {
	const abs = resolvePath(dirPath);
	const cache = dirCache;
	cache.delete(abs);
	let entries: fs.Dirent[];
	if (maxEntries === undefined) {
		entries = await fs.promises.readdir(abs, { withFileTypes: true });
	} else {
		entries = [];
		const directory = await fs.promises.opendir(abs);
		for await (const entry of directory) {
			if (entries.length >= maxEntries) return null;
			entries.push(entry);
		}
	}
	cache.set(abs, entries);
	return entries.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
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
