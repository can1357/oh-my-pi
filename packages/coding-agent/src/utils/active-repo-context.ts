import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";

import * as vcs from "@oh-my-pi/pi-natives/vcs";

import type { Settings } from "../config/settings";
import { cfgGitChildRepoDiscovery } from "../modes/settings";
import type { ActiveRepoContext } from "../modes/view-model/status-line/host";

function buildContext(cwd: string, repoRoot: string): ActiveRepoContext {
	const resolvedCwd = path.resolve(cwd);
	const resolvedRepoRoot = path.resolve(repoRoot);
	return {
		cwd: resolvedCwd,
		repoRoot: resolvedRepoRoot,
		relativeRepoRoot: path.relative(resolvedCwd, resolvedRepoRoot),
		source: "single-direct-child-repo",
	};
}

/** Whether `cwd` already sits inside a VCS repository. */
function insideRepository(cwd: string): boolean {
	try {
		return vcs.repo(cwd) !== null;
	} catch {
		return false;
	}
}

async function readDirectChildren(cwd: string): Promise<fs.Dirent[]> {
	try {
		return await fsPromises.readdir(cwd, { withFileTypes: true });
	} catch {
		return [];
	}
}

function readDirectChildrenSync(cwd: string): fs.Dirent[] {
	try {
		return fs.readdirSync(cwd, { withFileTypes: true });
	} catch {
		return [];
	}
}

async function resolveDirectChildDirectory(cwd: string, entry: fs.Dirent): Promise<string | null> {
	const childPath = path.join(cwd, entry.name);
	if (entry.isDirectory()) return childPath;
	if (!entry.isSymbolicLink()) return null;
	try {
		const stat = await fsPromises.stat(childPath);
		return stat.isDirectory() ? childPath : null;
	} catch {
		return null;
	}
}

function resolveDirectChildDirectorySync(cwd: string, entry: fs.Dirent): string | null {
	const childPath = path.join(cwd, entry.name);
	if (entry.isDirectory()) return childPath;
	if (!entry.isSymbolicLink()) return null;
	try {
		const stat = fs.statSync(childPath);
		return stat.isDirectory() ? childPath : null;
	} catch {
		return null;
	}
}

async function hasGitRepository(childPath: string): Promise<boolean> {
	try {
		// Skip markerless siblings before native discovery can walk their ancestors.
		const stat = await fsPromises.stat(path.join(childPath, ".git"));
		if (!stat.isDirectory() && !stat.isFile()) return false;
		const info = vcs.gitInfo(childPath);
		// Resolve gitfiles through the shared parser, but never adopt an ancestor.
		if (!info || path.resolve(info.repoRoot) !== childPath) return false;
		return (await fsPromises.stat(info.headPath)).isFile();
	} catch {
		return false;
	}
}

function hasGitRepositorySync(childPath: string): boolean {
	try {
		const stat = fs.statSync(path.join(childPath, ".git"));
		if (!stat.isDirectory() && !stat.isFile()) return false;
		const info = vcs.gitInfo(childPath);
		if (!info || path.resolve(info.repoRoot) !== childPath) return false;
		return fs.statSync(info.headPath).isFile();
	} catch {
		return false;
	}
}

/**
 * Directories with this many children are scratch spaces (temp dirs, caches),
 * not project wrappers. Scanning every child for a `.git` marker costs seconds
 * there and never yields a single-repo context; skip the scan entirely.
 */
const MAX_REPO_SCAN_CHILDREN = 4_096;

async function findSingleDirectChildRepo(cwd: string): Promise<ActiveRepoContext | null> {
	const entries = await readDirectChildren(cwd);
	if (entries.length > MAX_REPO_SCAN_CHILDREN) return null;
	let context: ActiveRepoContext | null = null;
	for (const entry of entries) {
		const childPath = await resolveDirectChildDirectory(cwd, entry);
		if (!childPath) continue;
		if (!(await hasGitRepository(childPath))) continue;
		if (context) return null;
		context = buildContext(cwd, childPath);
	}
	return context;
}

function findSingleDirectChildRepoSync(cwd: string): ActiveRepoContext | null {
	const entries = readDirectChildrenSync(cwd);
	if (entries.length > MAX_REPO_SCAN_CHILDREN) return null;
	let context: ActiveRepoContext | null = null;
	for (const entry of entries) {
		const childPath = resolveDirectChildDirectorySync(cwd, entry);
		if (!childPath) continue;
		if (!hasGitRepositorySync(childPath)) continue;
		if (context) return null;
		context = buildContext(cwd, childPath);
	}
	return context;
}

async function hasJjWorkspace(childPath: string): Promise<boolean> {
	try {
		if (!(await fsPromises.stat(path.join(childPath, ".jj"))).isDirectory()) return false;
		const root = vcs.jj(childPath)?.root();
		return root !== undefined && path.resolve(root) === childPath;
	} catch {
		return false;
	}
}

/** Every direct child of a cwd outside any repository that is a git or jj checkout root (symlinks followed), by name. */
export async function listDirectChildRepos(cwd: string): Promise<string[]> {
	const resolvedCwd = path.resolve(cwd);
	if (insideRepository(resolvedCwd)) return [];
	const repos: string[] = [];
	for (const entry of await readDirectChildren(resolvedCwd)) {
		const childPath = await resolveDirectChildDirectory(resolvedCwd, entry);
		if (childPath && ((await hasGitRepository(childPath)) || (await hasJjWorkspace(childPath))))
			repos.push(childPath);
	}
	return repos.sort();
}

export async function resolveActiveRepoContext(cwd: string): Promise<ActiveRepoContext | null> {
	const resolvedCwd = path.resolve(cwd);
	if (insideRepository(resolvedCwd)) return null;
	return findSingleDirectChildRepo(resolvedCwd);
}

export function resolveActiveRepoContextSync(cwd: string): ActiveRepoContext | null {
	const resolvedCwd = path.resolve(cwd);
	if (insideRepository(resolvedCwd)) return null;
	return findSingleDirectChildRepoSync(resolvedCwd);
}

/** Working directory for an implicit repository lookup, not for workspace-relative paths. */
export async function resolveActiveRepoCwd(cwd: string, settings?: Settings): Promise<string> {
	if (!settings || !cfgGitChildRepoDiscovery.get(settings)) return cwd;
	return (await resolveActiveRepoContext(cwd))?.repoRoot ?? cwd;
}
