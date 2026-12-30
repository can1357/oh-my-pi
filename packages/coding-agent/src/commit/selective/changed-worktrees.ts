/**
 * The worktrees a session wrote in, found from its change journal (`/git`).
 *
 * A file counts while Git tracks it or reports it as changed, so that `/git` can still show it. That leaves
 * out ignored files, deleted worktrees and the removed checkouts of isolated subagents, whose merged files
 * the journal records again where they landed.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { VcsLogEntry } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { logger, resolveEquivalentPath } from "@oh-my-pi/pi-utils";
import { isBareRepository, shallowCommits } from "../../utils/git-config";
import { authorship, type ChangeRecord, type CommitRecord } from "./journal";

/** Paths passed to one git command, in characters; Windows caps a command line at 32K. */
const PATHS_LENGTH = 16_000;

/** Commits looked through, latest first, for those that match the session. */
const MAX_COMMITS = 200;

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

/** `file` as Git names it in the repository at `root`. */
const gitPath = (root: string, file: string) => path.relative(root, file).replaceAll(path.sep, "/");

/** Those of `files` that the repository at `root` neither tracks nor reports as changed. */
async function hiddenFiles(root: string, files: Iterable<string>): Promise<string[]> {
	const hidden = new Map(Array.from(files, file => [gitPath(root, file), file]));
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

/** The files `records` (oldest first) wrote, latest write first. */
function writtenFiles(records: readonly ChangeRecord[]) {
	const cache = new Map<string, string>();
	const resolve = (target: string) => resolveEquivalentPath(target, { throughMissing: true, cache });
	// A write follows links, a deletion does not.
	return records.toReversed().map(({ path: recorded, sum, agent, at, started = at }) => {
		const deleted = sum === "-";
		const file = deleted ? path.join(resolve(path.dirname(recorded)), path.basename(recorded)) : resolve(recorded);
		return { file, deleted, agent, started };
	});
}

/** Group the files of `records` (oldest first) by the worktree they are in, leaving out the one at `current`. */
export async function changedWorktrees(records: readonly ChangeRecord[], current?: string): Promise<SessionChanges> {
	// Insertion order is the order shown.
	const writes = writtenFiles(records);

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

/** A name or email to compare, without what Git can leave out of it in a commit: `<doe@example.com>`, `Doe <Jr>.` */
const identity = (value: string) => value.replace(/^[\s.,:;<>"\\']+|[\s.,:;<>"\\']+$|[<>\n]/g, "");

/**
 * The commits in the worktree at `root` that match the session, latest first, of those reachable from HEAD.
 *
 * A commit in `commits` is the session's, as is what amending or rebasing made of one its agents made anew,
 * unless that changed its author name or date, as `git rebase --reset-author-date` does.
 * Any other has to change a file the session wrote there and be authored no earlier than the first of those
 * writes; once commits are recorded there, its author also has to be the user, who can commit those files too,
 * unless Git's configuration does not tell who that is.
 * A cell or shell run counts from its start, since it can commit what it wrote before the write is recorded.
 * Merges are left out; the commits they bring in are judged on their own.
 */
export async function sessionCommits(
	records: readonly ChangeRecord[],
	root: string,
	commits: readonly CommitRecord[],
): Promise<VcsLogEntry[]> {
	const repo = vcs.requireGit(root);
	const files = new Set<string>();
	let since = Number.POSITIVE_INFINITY;
	const roots = new Map<string, string | undefined>();
	for (const { file, started } of writtenFiles(records)) {
		const dir = path.dirname(file);
		if (!roots.has(dir)) roots.set(dir, repositoryRoot(dir));
		if (roots.get(dir) !== root) continue;
		files.add(gitPath(root, file));
		since = Math.min(since, started);
	}
	/** Authorship of each recorded commit, by id. */
	const recorded = new Map<string, string | undefined>();
	let recordedFrom = Number.POSITIVE_INFINITY;
	for (const commit of commits) {
		const here = commit.root === root;
		// Those of other worktrees arrive here by a fast-forward. Only by id: what they copied can be here too.
		if (commit.sha) recorded.set(commit.sha, (here ? commit.authorship : undefined) ?? recorded.get(commit.sha));
		else if (here) recordedFrom = Math.min(recordedFrom, commit.at);
	}
	if (files.size === 0 && recorded.size === 0) return [];
	// Git dates have whole seconds.
	since = Math.floor(since / 1000) * 1000;
	recordedFrom = Math.floor(recordedFrom / 1000) * 1000;
	// What a commit at the boundary of a shallow clone changed is unknown: its parent was not fetched.
	const shallow = await shallowCommits(repo);
	const recent = await repo.logCommits({ limit: MAX_COMMITS });
	const reached = new Set(recent.map(({ sha }) => sha));
	const rewritten = new Set<string>();
	for (const [sha, author] of recorded) if (author && !reached.has(sha)) rewritten.add(author);
	// Each starts with its date, which tells the few commits to look at closer.
	const rewrittenDates = new Set(Array.from(rewritten, author => Number.parseInt(author, 10)));
	const user = async (key: string) => (await repo.configGet(`author.${key}`)) ?? (await repo.configGet(`user.${key}`));
	// Not needed without a start record; a reftable repository, which never has one, would start git for each.
	const [email, name] = recordedFrom < Infinity ? await Promise.all([user("email"), user("name")]) : [];
	// Compared here, since as pathspecs the files could exceed the command line and would match folders too.
	const written = async (base: string | undefined, head: string) =>
		(await repo.changedFiles({ base, head })).some(file => files.has(file));
	const own = await Promise.all(
		recent.map(async ({ sha, date }) => {
			if (recorded.has(sha)) return true;
			// Not a number for a date that cannot be read, as some old commits have.
			const authored = Date.parse(date);
			const recentEnough = authored >= since;
			if (!recentEnough && !rewrittenDates.has(authored)) return false;
			const { parents, author } = await repo.commitDetails(sha);
			if (parents.length > 1) return false;
			// The name as recorded: Git's encoding settings can change the one in the log.
			if (rewritten.has(authorship(author.name, authored))) return true;
			if (!recentEnough || shallow.has(sha)) return false;
			const byOther =
				email && (identity(author.email) !== identity(email) || (name && identity(author.name) !== identity(name)));
			if (authored >= recordedFrom && byOther) return false;
			const parent = parents[0];
			// A rename is listed by its new path only, so its old path takes the reverse comparison.
			return (await written(parent, sha)) || (parent !== undefined && (await written(sha, parent)));
		}),
	);
	return recent.filter((_, index) => own[index]);
}
