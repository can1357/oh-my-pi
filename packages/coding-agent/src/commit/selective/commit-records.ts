/**
 * Records the commits an agent's runs make (bash, eval, merging a subagent) in the session's change journal,
 * from the entries Git appends to the HEAD log of the worktrees the session wrote in and the run's own.
 * A run in the background no longer counts: the user works beside it, and the log does not tell who made a commit.
 * What a service or another tool commits, such as autoresearch, is only recorded while a run counts.
 *
 * Its start and end only compare file sizes; a log that grew is read later, on the journal's queue, if
 * the worktree is still there. Without a log file (`core.logAllRefUpdates=false`, reftable), `sessionCommits`
 * goes on judging commits by their files.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { isEnoent, logger, resolveEquivalentPath } from "@oh-my-pi/pi-utils";
import { authorship, type ChangeJournal, type CommitRecord } from "./journal";

/** Bytes read from the end of a log at most: over a thousand entries. */
const MAX_TAIL = 256 * 1024;

/**
 * Entries that make a commit, except merges and the steps of a rebase, which also rewrite commits of others.
 * omp's own commits have no message after the action.
 */
const COMMIT_ENTRY =
	/^[0-9a-f]+ ([0-9a-f]+) .*> (\d+) [+-]\d+\t(?:commit(?: \((?:initial|amend|cherry-pick)\))?|revert|cherry-pick(?!: fast-forward$)|am)(?::|$)/;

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

	/**
	 * A run starts in `cwd`; call the result once it ended. If it moves to the background, call it then and at the
	 * end: the second call only adds commits begun before the first, as the user can make the later ones.
	 *
	 * A `nested` run is a call that another run makes. It claims nothing itself: the outer run, which can move to
	 * the background without it, watches its worktree too.
	 */
	run(cwd: string, nested = false): () => void {
		const look = () => {
			this.#roots.clear();
			this.#worktree(cwd);
		};
		look();
		if (nested) return look;
		const logs = new Map(Array.from(this.#dirs.values(), headLog).map(file => [file, logAt(file)]));
		const started = Date.now();
		let ended = Infinity;
		return () => {
			const until = ended;
			ended = Math.min(ended, Date.now());
			// The run may have made the repository.
			look();
			for (const [root, dirs] of this.#dirs) {
				const file = headLog(dirs);
				const log = logAt(file);
				const before = logs.get(file);
				if (log && (log.id !== before?.id || log.size !== before.size))
					this.#journal.recordCommits(() => this.#read(root, file, log, before, started, until));
			}
		};
	}

	/** An agent made the commit `sha` in the worktree at `dir`, by amending or `anew`. */
	committed(dir: string, sha: string, anew: boolean): void {
		// The run can have made the repository.
		this.#roots.clear();
		const root = this.#worktree(dir, "root");
		if (root) this.#journal.recordCommits(() => this.#record(root, sha, Date.now(), anew));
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
	async #record(root: string, sha: string, started: number, anew: number | boolean) {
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
		const record: CommitRecord = { type: "commit", at: Date.now(), root, sha };
		if (details && (anew === true || anew === date)) record.authorship = authorship(details.author.name, date);
		return [...this.#start(root, started), record];
	}

	/**
	 * Records of the commits in `root` that a run from `started` to `until` (epoch ms) began, by the log `file` as of
	 * `log`; `before` is that log when the run started.
	 */
	async #read(root: string, file: string, { id, size }: Log, before: Log | undefined, started: number, until: number) {
		// Git writes a new file when it drops old entries.
		const known = before?.id === id ? before.size : undefined;
		const from = Math.max(0, size - MAX_TAIL, known ?? 0);
		// One character per byte.
		const tail = await Bun.file(file).slice(from, size).bytes();
		// Looked up after reading: if the worktree was removed, moved or replaced, the log can be that of another one.
		const now = vcs.gitInfo(root);
		if (now?.repoRoot !== root || headLog(now) !== file || logAt(file)?.id !== id) return [];
		// Log times have whole seconds and follow GIT_COMMITTER_DATE, so they only decide where the sizes do not.
		const bySize = known !== undefined && until === Infinity;
		const [first, end] = [Math.floor(started / 1000), Math.floor(until / 1000)];
		const records: CommitRecord[] = [];
		for (const line of Buffer.from(tail).toString("latin1").split("\n")) {
			const [, sha, time] = COMMIT_ENTRY.exec(line) ?? [];
			const seconds = Number(time);
			if (!sha || (!bySize && (seconds < first || seconds >= end))) continue;
			records.push(...(await this.#record(root, sha, started, seconds * 1000)));
		}
		return records;
	}
}
