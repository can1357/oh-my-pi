/**
 * The worktrees a session wrote in, found from its change journal (`/changes`).
 *
 * A file counts while `/git` can still show it: it exists and is not ignored, or HEAD has it and its
 * deletion is uncommitted. That leaves out deleted worktrees and the removed checkouts of isolated
 * subagents, whose merged files the journal records again where they landed.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { VcsTreeNodeKind } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { logger, resolveEquivalentPath } from "@oh-my-pi/pi-utils";
import type { ChangeRecord } from "./journal";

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
function repositoryRoot(dir: string): string | undefined {
	try {
		return vcs.gitInfo(dir)?.repoRoot;
	} catch (error) {
		logger.debug("Could not look up the repository of a changed file", { dir, error: String(error) });
		return undefined;
	}
}

/** Whether HEAD of the repository at `root` has a file or link at `file`; false before the first commit. */
async function inHead(root: string, file: string): Promise<boolean> {
	try {
		const entry = await vcs.git(root)?.treeEntryInfo("HEAD", path.relative(root, file).replaceAll(path.sep, "/"));
		return entry?.kind === VcsTreeNodeKind.Blob || entry?.kind === VcsTreeNodeKind.Symlink;
	} catch {
		return false;
	}
}

/** Those of `files`, which exist, that are ignored by the repository at `root` or part of its `.git`. */
async function hiddenFiles(root: string, files: readonly string[]): Promise<string[]> {
	const repo = vcs.git(root);
	let hidden = [...files];
	try {
		// Tracked files count though a rule ignores them; the walk for untracked ones is only for the rest.
		for (const untracked of [false, true]) {
			if (!repo || hidden.length === 0) break;
			const listed = new Set(await repo.lsFiles(untracked, untracked));
			hidden = hidden.filter(file => !listed.has(path.relative(root, file).replaceAll(path.sep, "/")));
		}
		return repo ? hidden : [];
	} catch (error) {
		logger.debug("Could not list the files of a changed worktree", { root, error: String(error) });
		return [];
	}
}

async function headLabel(root: string): Promise<string> {
	try {
		const head = await vcs.git(root)?.head();
		if (head?.kind === "ref") return head.branch ?? head.refName ?? "HEAD";
		if (head?.commit) return `detached at ${head.commit.slice(0, 8)}`;
	} catch (error) {
		logger.debug("Could not read HEAD of a changed worktree", { root, error: String(error) });
	}
	return "unknown branch";
}

/** Group the files of `records` (oldest first) by the worktree they are in. */
export async function changedWorktrees(records: readonly ChangeRecord[]): Promise<SessionChanges> {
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
				const stats = await fs.lstat(file).catch(() => undefined);
				const shown = stats?.isDirectory() === false || (root !== undefined && (await inHead(root, file)));
				return [file, { root, shown, exists: stats !== undefined, link: stats?.isSymbolicLink() }] as const;
			}),
		),
	);

	const existing = Map.groupBy(
		[...places].filter(([, { shown, exists }]) => shown && exists),
		([, { root }]) => root,
	);
	const hidden = new Set(
		(
			await Promise.all(
				Array.from(existing, ([root, files]) =>
					root === undefined
						? []
						: hiddenFiles(
								root,
								files.map(([file]) => file),
							),
				),
			)
		).flat(),
	);

	const outside = new Set<string>();
	const groups = new Map<string, { files: Set<string>; agents: Set<string> }>();
	for (const { file, deleted, agent } of writes) {
		const { root, shown, link } = places.get(file)!;
		// A written path that still is a link after resolving leads nowhere: the written file is gone.
		if (!shown || hidden.has(file) || (link && !deleted)) continue;
		if (root === undefined) {
			outside.add(file);
			continue;
		}
		let group = groups.get(root);
		if (!group) groups.set(root, (group = { files: new Set(), agents: new Set() }));
		group.files.add(file);
		group.agents.add(agent);
	}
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
