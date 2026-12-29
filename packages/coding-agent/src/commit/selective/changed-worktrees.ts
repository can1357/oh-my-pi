/**
 * The worktrees a session wrote in, found from its change journal (`/git`).
 *
 * A file counts while Git tracks it or reports it as changed, so that `/git` can still show it. That leaves
 * out ignored files, deleted worktrees and the removed checkouts of isolated subagents, whose merged files
 * the journal records again where they landed.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { logger, resolveEquivalentPath } from "@oh-my-pi/pi-utils";
import { isBareRepository } from "../../utils/git-config";
import type { ChangeRecord } from "./journal";

/** Paths passed to one git command, in characters; Windows caps a command line at 32K. */
const PATHS_LENGTH = 16_000;

/** One worktree with the session's writes in it. */
export interface ChangedWorktree {
	root: string;
	/** Branch, or the detached commit. */
	head: string;
	/** Agents that wrote here, latest first. */
	agents: string[];
	/** Distinct files written. */
	files: number;
}

export interface SessionChanges {
	/** Latest write first. */
	worktrees: ChangedWorktree[];
	/** Existing files written outside any repository. */
	outside: number;
}

/** Root of the innermost repository around `dir`, which may be gone. */
export function repositoryRoot(dir: string): string | undefined {
	try {
		return vcs.gitInfo(dir)?.repoRoot;
	} catch (error) {
		logger.debug("Could not look up the repository of a changed file", { dir, error: String(error) });
		return undefined;
	}
}

/** Those of `files` that the repository at `root` neither tracks nor reports as changed. */
async function hiddenFiles(root: string, files: Iterable<string>): Promise<string[]> {
	const hidden = new Map(Array.from(files, file => [path.relative(root, file).replaceAll(path.sep, "/"), file]));
	try {
		const repo = vcs.requireGit(root);
		// Tracked files count though a rule ignores them.
		for (const name of await repo.lsFiles(false, false)) hidden.delete(name);
		// Only asks about the files left: a list of all untracked files can take minutes, as in a home folder.
		const literal = Array.from(hidden.keys(), name => `:(top,literal)${name}`);
		let length = 0;
		const batches = Map.groupBy(literal, spec => Math.floor((length += spec.length) / PATHS_LENGTH));
		for (const pathspecs of batches.values()) {
			const status = await repo.statusPorcelain({ untracked: "all", nulTerminated: true, pathspecs });
			// The old name of a rename follows as a record of its own, without a status before it.
			for (const line of status.split("\0")) if (line[2] === " ") hidden.delete(line.slice(3));
		}
	} catch (error) {
		logger.debug("Could not list the files of a changed worktree", { root, error: String(error) });
	}
	return [...hidden.values()];
}

/** Whether `/git` cannot open `root`: it only holds a bare repository, or its settings cannot be read. */
export async function isBare(root: string): Promise<boolean> {
	try {
		return await isBareRepository(vcs.requireGit(root));
	} catch {
		return true;
	}
}

export async function headLabel(root: string): Promise<string> {
	try {
		const head = await vcs.git(root)?.head();
		if (head?.kind === "ref") return head.branch ?? head.refName ?? "HEAD";
		if (head?.commit) return `detached at ${head.commit.slice(0, 8)}`;
	} catch (error) {
		logger.debug("Could not read HEAD of a changed worktree", { root, error: String(error) });
	}
	return "unknown branch";
}

/** Group the files of `records` (oldest first) by the worktree they are in, leaving out the one at `current`. */
export async function changedWorktrees(records: readonly ChangeRecord[], current?: string): Promise<SessionChanges> {
	const cache = new Map<string, string>();
	const resolve = (target: string) => resolveEquivalentPath(target, { throughMissing: true, cache });
	// A write follows links, a deletion does not. Newest first: insertion order is the order shown.
	const writes = records.toReversed().map(({ path: recorded, sum, agent }) => {
		const deleted = sum === "-";
		const file = deleted ? path.join(resolve(path.dirname(recorded)), path.basename(recorded)) : resolve(recorded);
		return { file, deleted, agent };
	});

	const roots = new Map<string, string | undefined>();
	const places = new Map(
		await Promise.all(
			Array.from(new Set(writes.map(write => write.file)), async file => {
				const dir = path.dirname(file);
				if (!roots.has(dir)) roots.set(dir, repositoryRoot(dir));
				const root = roots.get(dir);
				const stats = root && root === current ? undefined : await fs.lstat(file).catch(() => undefined);
				return [file, { root, stats }] as const;
			}),
		),
	);

	// Listing the files of `current` as well would slow down each `/git`.
	const unchecked = Map.groupBy(
		[...places].filter(([, { root }]) => root && root !== current),
		([, { root }]) => root!,
	);
	const lists = Array.from(unchecked, ([root, group]) => hiddenFiles(root, new Map(group).keys()));
	const hidden = new Set((await Promise.all(lists)).flat());

	const outside = new Set<string>();
	const groups = new Map<string, { files: Set<string>; agents: Set<string> }>();
	for (const { file, deleted, agent } of writes) {
		const { root, stats } = places.get(file)!;
		if (root ? root === current || hidden.has(file) : !stats || stats.isDirectory()) continue;
		// A written path that still is a link after resolving leads nowhere: the written file is gone.
		if (stats?.isSymbolicLink() && !deleted) continue;
		if (root === undefined) {
			outside.add(file);
			continue;
		}
		let group = groups.get(root);
		if (!group) groups.set(root, (group = { files: new Set(), agents: new Set() }));
		group.files.add(file);
		group.agents.add(agent);
	}
	for (const root of groups.keys()) if (await isBare(root)) groups.delete(root);
	const worktrees = await Promise.all(
		Array.from(groups, async ([root, { files, agents }]) => ({
			root,
			head: await headLabel(root),
			agents: [...agents],
			files: files.size,
		})),
	);
	return { worktrees, outside: outside.size };
}
