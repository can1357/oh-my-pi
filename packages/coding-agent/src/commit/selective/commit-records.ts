/**
 * Records the commits an agent's runs make (bash, eval, merging a subagent) in the session's change journal,
 * from the entries Git appends to the HEAD log of the worktrees the session wrote in and the run's own.
 * What a service or another tool commits, such as autoresearch, is only recorded while such a run is active.
 *
 * Both ends of a run only compare file sizes; a log that grew is read later, on the journal's queue, if
 * the worktree is still there. Without a log file (`core.logAllRefUpdates=false`, reftable), `sessionCommits`
 * goes on judging commits by their files.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { isEnoent, logger, resolveEquivalentPath } from "@oh-my-pi/pi-utils";
import { authorship, type ChangeJournal, type CommitRecord, type JournalAgent } from "./journal";

/** Bytes read from the end of a log at most: over a thousand entries. */
const MAX_TAIL = 256 * 1024;

/**
 * Entries that make a commit, except merges and the steps of a rebase, which also rewrite commits of others.
 * omp's own commits have no message after the action.
 */
const COMMIT_ENTRY =
	/^[0-9a-f]+ ([0-9a-f]+) .*> (\d+) [+-]\d+\t(?:commit(?: \((?:initial|amend|cherry-pick)\))?|revert|cherry-pick(?!: fast-forward$)|am)(?::|$)/;

interface Run {
	owner: JournalAgent;
	started: number;
	/** Each log when the run started, by path; one found later is missing. */
	logs: Map<string, Log | undefined>;
}

/** Git directories of a worktree. */
interface GitDirs {
	/** Its own, with the HEAD log. Once a linked worktree is removed, Git can give it to a new one. */
	gitDir: string;
	/** The one shared by all worktrees of the repository. */
	commonDir: string;
}

/** HEAD log of a worktree. */
const headLog = ({ gitDir }: GitDirs) => path.join(gitDir, "logs", "HEAD");

interface Log {
	/** Tells it from another file at the same path. */
	id: string;
	size: number;
}

/** The log `file`, unless it is missing, empty or on a file system that does not identify files. */
function logAt(file: string): Log | undefined {
	try {
		const { dev, ino, birthtimeNs, size } = fs.statSync(file, { bigint: true });
		// A new file can get the inode of a deleted one.
		return size && ino && birthtimeNs ? { id: `${dev}:${ino}:${birthtimeNs}`, size: Number(size) } : undefined;
	} catch {
		return undefined;
	}
}

const watches = new WeakMap<ChangeJournal, CommitWatch>();

/** Watches the worktrees of one session tree, whose agents share the journal. */
export class CommitWatch {
	readonly #journal: ChangeJournal;
	/** Git directories of each worktree, by root. */
	readonly #dirs = new Map<string, GitDirs>();
	/** Root of the worktree around a folder. Forgotten when a run starts or ends, as it can make a repository. */
	readonly #roots = new Map<string, string>();
	readonly #runs = new Set<Run>();
	/** Worktrees and commits that have a record. */
	readonly #recorded = new Set<string>();

	private constructor(journal: ChangeJournal) {
		this.#journal = journal;
		// A resumed session has worktrees this process has not seen. The others keep the guess until used again.
		journal.commitRoots().then(
			roots => roots.forEach(root => this.#worktree(root, "root")),
			error => {
				if (!isEnoent(error)) logger.warn("Could not read this session's worktrees", { error: String(error) });
			},
		);
	}

	static at(journal: ChangeJournal): CommitWatch {
		let watch = watches.get(journal);
		if (!watch) watches.set(journal, (watch = new CommitWatch(journal)));
		return watch;
	}

	/** The session wrote `file`, in a run that started at `started`. */
	wrote(file: string, started = Date.now()): void {
		const root = this.#worktree(file, "file");
		if (root && !this.#recorded.has(root)) this.#journal.recordCommits(async () => this.#start(root, started));
	}

	/** A run of `owner` starts in `cwd`; call the result once it ended. */
	run(owner: JournalAgent, cwd: string): () => void {
		this.#roots.clear();
		this.#worktree(cwd);
		const logs = new Map(Array.from(this.#dirs.values(), headLog).map(file => [file, logAt(file)]));
		const run: Run = { owner, started: Date.now(), logs };
		this.#runs.add(run);
		return () => {
			this.#runs.delete(run);
			// The run may have made the repository.
			this.#roots.clear();
			this.#worktree(cwd);
			// Those still going could have made the same commits.
			const runs = [run, ...this.#runs];
			for (const [root, dirs] of this.#dirs) {
				const file = headLog(dirs);
				const log = logAt(file);
				const before = logs.get(file);
				if (log && (log.id !== before?.id || log.size !== before.size))
					this.#journal.recordCommits(() => this.#read(root, file, log, runs));
			}
		};
	}

	/** `owner` made the commit `sha` in the worktree at `dir`, by amending or `anew`. */
	committed(owner: JournalAgent, dir: string, sha: string, anew: boolean): void {
		// The run can have made the repository.
		this.#roots.clear();
		const root = this.#worktree(dir, "root");
		if (root) this.#journal.recordCommits(() => this.#record(root, sha, Date.now(), anew, owner));
	}

	/** Root of the worktree around `place`, or at it for a `root`, watched from now on. */
	#worktree(place: string, kind: "folder" | "file" | "root" = "folder"): string | undefined {
		// The folder of a command can be a URL.
		if (!path.isAbsolute(place)) return undefined;
		try {
			const real = resolveEquivalentPath(place, { throughMissing: true });
			const dir = kind === "file" ? path.dirname(real) : real;
			const known = this.#roots.get(dir);
			if (known) return known;
			const info = vcs.gitInfo(dir);
			if (!info) return undefined;
			// In place of a removed worktree, Git finds the one around it, which the session may never have used.
			if (kind === "root" ? info.repoRoot !== real : !this.#dirs.has(info.repoRoot) && !fs.existsSync(real))
				return undefined;
			this.#roots.set(dir, info.repoRoot);
			this.#dirs.set(info.repoRoot, info);
			return info.repoRoot;
		} catch (error) {
			logger.debug("Could not look up the repository of a run", { place, error: String(error) });
			return undefined;
		}
	}

	/** The record that starts those of the worktree at `root`, once it has a log. */
	#start(root: string, at: number): CommitRecord[] {
		if (this.#recorded.has(root) || !logAt(headLog(this.#dirs.get(root)!))) return [];
		this.#recorded.add(root);
		return [{ type: "commit", at, root }];
	}

	/**
	 * The record of the commit `sha`. It is new work if `anew`, or if authored at that time (epoch ms), the one in
	 * the log: Git takes both at once, before it runs hooks or an editor, while a copy or amend keeps its author date.
	 */
	async #record(root: string, sha: string, started: number, anew: number | boolean, owner?: JournalAgent) {
		const key = `${root}\0${sha}`;
		if (this.#recorded.has(key)) return [];
		this.#recorded.add(key);
		// The worktree may be gone.
		const repo = vcs.requireGit(this.#dirs.get(root)!.commonDir, { gitDirs: true });
		// Fails on a copy of a commit whose author date cannot be read, as some old commits have.
		const details = await repo.commitDetails(sha).catch(() => undefined);
		// An amended merge.
		if (details ? details.parents.length > 1 : await repo.resolveRef(`${sha}^2`)) return [];
		const date = Date.parse(details?.author.date ?? "");
		const record: CommitRecord = { type: "commit", at: Date.now(), root, sha, ...owner };
		if (details && (anew === true || anew === date)) record.authorship = authorship(details.author.name, date);
		return [...this.#start(root, started), record];
	}

	/** Records of the commits the first of `runs` can have made in `root`, by the log `file` as of `log`. */
	async #read(root: string, file: string, { id, size }: Log, runs: readonly Run[]): Promise<CommitRecord[]> {
		// Git writes a new file when it drops old entries.
		const before = ({ logs }: Run) => (logs.get(file)?.id === id ? logs.get(file)!.size : undefined);
		let at = Math.max(0, size - MAX_TAIL, before(runs[0]!) ?? 0);
		// One character per byte.
		const tail = await Bun.file(file).slice(at, size).bytes();
		// Looked up after reading: if the worktree was removed, moved or replaced, the log can be that of another one.
		const now = vcs.gitInfo(root);
		if (now?.repoRoot !== root || headLog(now) !== file || logAt(file)?.id !== id) return [];
		const records: CommitRecord[] = [];
		for (const line of Buffer.from(tail).toString("latin1").split("\n")) {
			const start = at;
			at += line.length + 1;
			const [, sha, seconds] = COMMIT_ENTRY.exec(line) ?? [];
			// Log times have whole seconds and follow GIT_COMMITTER_DATE, so they only decide without a size.
			const possible = runs.filter(run =>
				before(run) === undefined ? Number(seconds) >= Math.floor(run.started / 1000) : start >= before(run)!,
			);
			if (!sha || possible[0] !== runs[0]) continue;
			const owners = new Map(possible.map(({ owner }) => [owner.agent, owner]));
			const owner = owners.size === 1 ? possible[0].owner : undefined;
			records.push(...(await this.#record(root, sha, runs[0]!.started, Number(seconds) * 1000, owner)));
		}
		return records;
	}
}
