import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { isEnoent, isEnotdir, logger } from "@oh-my-pi/pi-utils";
import { ChangeJournal, type ChangeRecord } from "../../commit/selective/journal";
import { isSettingsInitialized, settings } from "../../config/settings";
import { resolveSshDestination } from "../../internal-urls/ssh-protocol";
import { listSubSessionFiles } from "../sub-sessions";
import {
	type GitListing,
	type GitSource,
	LocalGit,
	openRemoteWorktree,
	RemoteGit,
	remoteFailure,
	scopeKey,
} from "./git-source";
import {
	dropSmallBatches,
	journalFiles,
	type RecordedFile,
	recordedPatch,
	shellBatches,
	sshFile,
	withoutFolderRemoval,
} from "./recorded-files";
import { type RemoteRun, type RemoteWrite, readTranscripts, transcriptCwd, type TranscriptFacts } from "./transcripts";
import type { ChangedFile, ChangeGroup, ChangeScope, SessionChanges, SessionCommit } from "./types";

const OUTSIDE = "outside";

interface GroupState {
	group: ChangeGroup;
	/** The folder on a host as the session spells it; `group.worktree` is where its repository really is. */
	folder?: string;
	recorded: RecordedFile[];
	/** Set once Git can be asked about the group. */
	git?: GitSource;
	/** Set with `git` on a host: where a path the session spells is there, as far as opening `folder` told. */
	locate?: (spelled: string) => string;
	listings: Map<string, GitListing>;
}

/** Where a local file belongs. */
type Place = { kind: "repo"; repo: VcsGitRepo; root: string } | { kind: "deleted"; root: string } | { kind: "outside" };

/** Separators of paths on this machine. */
const LOCAL_SEPARATORS = path.sep === "\\" ? "\\/" : "/";

/** Whether `dir` is `root` or below it, both on this machine unless other `separators` are given. */
function within(root: string, dir: string, separators = LOCAL_SEPARATORS): boolean {
	if (!dir.startsWith(root)) return false;
	return dir.length === root.length || separators.includes(dir[root.length]) || separators.includes(root.slice(-1));
}

/** {@link within} for a host, whose paths are always POSIX: a backslash is part of a name there. */
const withinOnHost = (root: string, dir: string): boolean => within(root, dir, "/");

/** Home folders and root on a host: they hold repositories, and nearly every folder is below one. */
const HOLDS_REPOSITORIES = /^(?:\/|~|\/root|\/(?:home|Users)\/[^/]+)$/;

/** Longest of the `roots` on a host that hold `dir`. */
function innermost(roots: Iterable<string>, dir: string): string | undefined {
	let best: string | undefined;
	for (const root of roots)
		if (withinOnHost(root, dir) && (best === undefined || root.length > best.length)) best = root;
	return best;
}

/** The repository holding `dir`; a damaged `.git` that cannot be followed is none. */
function gitAt(dir: string): VcsGitRepo | null {
	try {
		return vcs.git(dir);
	} catch (error) {
		logger.debug("Repository lookup failed", { dir, error: String(error) });
		return null;
	}
}

/** Root of the repository holding `dir`; `null` when `dir` is gone. */
async function repositoryAt(dir: string): Promise<string | null | undefined> {
	const found = await fs.stat(dir).catch(() => undefined);
	return found?.isDirectory() ? gitAt(dir)?.info().repoRoot : null;
}

/**
 * Those of `records` below `checkout` whose file is, in the repository it was merged into, in
 * `applied`. That is the repository of `folder`, where the agent that started the isolated one ran.
 */
async function appliedAgain(
	records: readonly ChangeRecord[],
	checkout: string,
	applied: ReadonlySet<string>,
	folder: string | undefined,
): Promise<ChangeRecord[]> {
	const names = new Map<ChangeRecord, string>();
	for (const record of records) {
		if (record.tool !== "task" && within(checkout, record.path))
			names.set(record, `${path.sep}${path.relative(checkout, record.path)}`);
	}
	const target = folder === undefined ? undefined : await repositoryAt(folder);
	const roots = new Set<string>();
	for (const name of new Set(names.values()))
		for (const file of applied) if (file.endsWith(name)) roots.add(file.slice(0, -name.length));
	let root = target && roots.has(target) ? target : undefined;
	if (root === undefined) {
		// The session moved on, or that folder is gone. A path that only ends alike is no merge.
		const possible: string[] = [];
		for (const candidate of roots) {
			const found = await repositoryAt(candidate);
			if (found === candidate || (found === null && folder !== undefined && within(candidate, folder)))
				possible.push(candidate);
		}
		// A file listed twice is better than a lost one.
		if (possible.length !== 1) return [];
		[root] = possible;
	}
	return [...names].flatMap(([record, name]) => (applied.has(root + name) ? record : []));
}

function repositoryName(primaryRoot: string): string {
	return path.basename(primaryRoot.replace(/[\\/]\.git$/, "")).replace(/\.git$/, "");
}

/** {@link SessionChanges} read from a session's change journal and transcripts. */
export class RecordedSessionChanges implements SessionChanges {
	readonly #sessionFile: string;
	readonly #journal: ChangeJournal;
	readonly #groups = new Map<string, GroupState>();
	#facts: TranscriptFacts | undefined;

	constructor(sessionFile: string) {
		this.#sessionFile = sessionFile;
		this.#journal = ChangeJournal.at(sessionFile.replace(/\.jsonl(?:\.gz)?$/, ""));
	}

	get unread(): number {
		return this.#facts?.unread ?? 0;
	}

	async *groups(signal: AbortSignal): AsyncGenerator<ChangeGroup> {
		const records = await this.#sessionRecords(signal);
		const batches = shellBatches(records);
		const places = new LocalPlaces();
		const found = new Map<string, { name: string; place: Place }>();
		const byPlace = new Map<string, { place: Place; files: Map<string, ChangeRecord[]> }>();
		for (const record of records) {
			let at = found.get(record.path);
			if (!at) {
				signal.throwIfAborted();
				found.set(record.path, (at = await places.find(record.path)));
			}
			const { name, place } = at;
			const id = place.kind === "outside" ? OUTSIDE : `local:${place.root}`;
			let entry = byPlace.get(id);
			if (!entry) byPlace.set(id, (entry = { place, files: new Map() }));
			// Paths through a linked folder name the same file.
			const known = entry.files.get(name);
			if (known) known.push(record);
			else entry.files.set(name, [record]);
		}
		for (const [id, { place, files }] of byPlace) {
			const changed = place.kind === "deleted" ? withoutFolderRemoval(files) : files;
			const recorded = await journalFiles(this.#journal, changed, batches, signal);
			dropSmallBatches(recorded);
			if (recorded.length === 0) continue;
			yield this.#store({ group: await localGroup(id, place, recorded), recorded, git: gitOf(place) });
		}

		this.#facts = await readTranscripts(this.#sessionFile, signal);
		yield* this.#remoteGroups(this.#facts);
	}

	async openRemote(groupId: string, signal: AbortSignal): Promise<ChangeGroup> {
		const { group, folder } = this.#state(groupId);
		const { host } = group;
		if (host === undefined || folder === undefined) return group;
		try {
			signal.throwIfAborted();
			const target = await resolveSshDestination(
				host,
				this.#facts?.cwd,
				isSettingsInitialized() ? settings : undefined,
			);
			const found = await openRemoteWorktree(target, folder, signal);
			// Reading the session again meanwhile has replaced the state.
			const state = this.#state(groupId);
			state.git = new RemoteGit(target, found);
			state.listings.clear();
			const atHome = (spelled: string): string =>
				spelled.startsWith("~") ? path.posix.join(found.home, spelled.slice(1)) : spelled;
			const spelledDir = atHome(folder);
			// Git names the worktree without the links the folder was reached through.
			const locate = (file: string): string => {
				const spelled = atHome(file);
				return withinOnHost(spelledDir, spelled)
					? path.posix.join(found.dir, path.posix.relative(spelledDir, spelled))
					: spelled;
			};
			state.locate = locate;
			for (const { path: file, file: shown } of state.recorded) {
				const absolute = locate(file);
				shown.path = withinOnHost(found.root, absolute) ? path.posix.relative(found.root, absolute) : absolute;
			}
			const { reason: _, ...known } = state.group;
			return (state.group = {
				...known,
				repo: repositoryName(found.commonDir),
				worktree: found.root,
				branch: found.branch,
				state: "ready",
			});
		} catch (error) {
			signal.throwIfAborted();
			const state = this.#state(groupId);
			return (state.group = { ...state.group, state: "unavailable", reason: remoteFailure(host, error) });
		}
	}

	async files(groupId: string, scope: ChangeScope, signal: AbortSignal): Promise<ChangedFile[]> {
		const state = this.#state(groupId);
		if (scope === "session") return state.group.files;
		return (await this.#listing(state, scope, signal)).files;
	}

	async diff(groupId: string, scope: ChangeScope, file: string, signal: AbortSignal): Promise<string> {
		const state = this.#state(groupId);
		if (scope === "session") {
			const recorded = state.recorded.find(entry => entry.file.path === file);
			return recorded ? recordedPatch(this.#journal, recorded) : "";
		}
		const known = state.listings.get(scopeKey(scope)) ?? (await this.#listing(state, scope, signal));
		const listed = known.files.find(entry => entry.path === file);
		return listed && !listed.contentMissing && state.git
			? state.git.patch(scope, listed, known.direct.has(file), signal)
			: "";
	}

	async commits(groupId: string, signal: AbortSignal): Promise<SessionCommit[]> {
		const state = this.#state(groupId);
		const git = gitFor(state);
		if (!git) return [];
		const [{ commits, branch }, facts] = await Promise.all([git.history(signal), this.#transcripts(signal)]);
		// Nothing recorded here shows which command on a host made a commit.
		if (state.group.host !== undefined) return commits;
		const makers = new Map<string, Set<string>>();
		for (const { agent, id, subject } of facts.commits) {
			const [commit, ...others] = commits.filter(entry => entry.id.startsWith(id));
			if (commit?.subject !== subject || others.length > 0) continue;
			makers.set(commit.id, (makers.get(commit.id) ?? new Set()).add(agent));
		}
		return commits.flatMap(commit => {
			const [agent, ...others] = makers.get(commit.id) ?? [];
			if (agent !== undefined && others.length === 0) return { ...commit, agent };
			return branch?.has(commit.id) ? commit : [];
		});
	}

	#state(groupId: string): GroupState {
		const state = this.#groups.get(groupId);
		if (!state) throw new Error(`Unknown change group ${groupId}`);
		return state;
	}

	#store(state: Omit<GroupState, "listings">): ChangeGroup {
		this.#groups.set(state.group.id, { ...state, listings: new Map() });
		return state.group;
	}

	async #transcripts(signal: AbortSignal): Promise<TranscriptFacts> {
		return (this.#facts ??= await readTranscripts(this.#sessionFile, signal));
	}

	async #listing(state: GroupState, scope: Exclude<ChangeScope, "session">, signal: AbortSignal): Promise<GitListing> {
		const git = gitFor(state);
		if (!git) return { files: [], direct: new Set() };
		const listing = await git.list(scope, signal);
		const agents = this.#writers(state);
		for (const file of listing.files) file.agents = agents.get(file.path) ?? [];
		state.listings.set(scopeKey(scope), listing);
		return listing;
	}

	/** Who wrote each file recorded in the worktree of a group, on a host through whichever folder. */
	#writers({ group: { id, host, worktree, files }, locate }: GroupState): Map<string, string[]> {
		const writers = new Map(files.map(file => [file.path, file.agents]));
		if (host === undefined || worktree === undefined || locate === undefined) return writers;
		for (const { group: other } of this.#groups.values()) {
			if (other.host !== host || other.id === id) continue;
			for (const { path: name, agents } of other.files) {
				const absolute = locate(
					other.worktree === undefined || name.startsWith("/") ? name : path.posix.join(other.worktree, name),
				);
				if (!withinOnHost(worktree, absolute)) continue;
				const file = path.posix.relative(worktree, absolute);
				writers.set(file, [...new Set([...(writers.get(file) ?? []), ...agents])]);
			}
		}
		return writers;
	}

	/** Journal records of the tree, without those an isolated agent's merge records again. */
	async #sessionRecords(signal: AbortSignal): Promise<ChangeRecord[]> {
		const records = await this.#journal.read();
		// A `task` record is a merge, under the name of the isolated agent whose work it applied.
		const merged = Map.groupBy(
			records.filter(record => record.tool === "task"),
			record => record.agent,
		);
		if (merged.size === 0) return records;
		const again = new Set<ChangeRecord>();
		const agents = await listSubSessionFiles(this.#sessionFile, {
			includeCompressed: true,
			// Reading the transcripts counts it.
			onUnlistable: () => {},
		});
		for (const { agentId, parent, file } of agents) {
			const applied = merged.get(agentId);
			if (!applied) continue;
			const checkout = await transcriptCwd(file, signal);
			if (checkout === undefined) continue;
			const starter = parent === null ? this.#sessionFile : agents.find(({ key }) => key === parent)?.file;
			const folder = starter && (await transcriptCwd(starter, signal));
			// A merge records nothing for nested repositories: what it does not repeat stays.
			const files = new Set(applied.map(entry => entry.path));
			for (const record of await appliedAgain(records, checkout, files, folder)) again.add(record);
		}
		return records.filter(record => !again.has(record));
	}

	*#remoteGroups(facts: TranscriptFacts): Generator<ChangeGroup> {
		const hosts = new Map<string, { runs: RemoteRun[]; writes: RemoteWrite[] }>();
		const of = (host: string) => {
			let entry = hosts.get(host);
			if (!entry) hosts.set(host, (entry = { runs: [], writes: [] }));
			return entry;
		};
		for (const run of facts.runs) of(run.host).runs.push(run);
		for (const write of facts.writes) of(write.host).writes.push(write);
		for (const [host, { runs, writes }] of hosts) {
			// Only the host knows where `~` is: its folders keep that spelling until one is opened.
			const repositories = new Set(runs.filter(run => run.git).map(run => run.dir));
			// A `cd` to where repositories are kept says nothing about one, and one below a folder Git ran in
			// most likely leads to the same repository.
			const visited = runs
				.map(run => run.dir)
				.filter(dir => {
					const repository = innermost(repositories, dir);
					return (
						!HOLDS_REPOSITORIES.test(dir) && (repository === undefined || HOLDS_REPOSITORIES.test(repository))
					);
				});
			const byFile = Map.groupBy(writes, write => write.path);
			// Commands change files without Git too, and only the host knows whether a folder is in a repository.
			const members = new Map<string, RecordedFile[]>([...repositories, ...visited].map(dir => [dir, []]));
			const loose: RecordedFile[] = [];
			for (const [file, fileWrites] of byFile) {
				const recorded = sshFile(file, fileWrites);
				if (!recorded) continue;
				const dir = innermost(members.keys(), file);
				if (dir === undefined) {
					loose.push(recorded);
					continue;
				}
				recorded.file.path = path.posix.relative(dir, file);
				members.get(dir)!.push(recorded);
			}
			for (const [dir, recorded] of members) {
				const ran = runs.filter(run => withinOnHost(dir, run.dir)).map(run => run.agent);
				yield this.#store({
					group: {
						id: `ssh:${host}:${dir}`,
						host,
						repo: repositoryName(dir),
						worktree: dir,
						agents: [...new Set([...recorded.flatMap(entry => entry.file.agents), ...ran])],
						files: recorded.map(entry => entry.file),
						state: "remote-unopened",
						recordedOnly: true,
					},
					folder: dir,
					recorded,
				});
			}
			if (loose.length > 0) {
				yield this.#store({
					group: {
						id: `ssh:${host}`,
						host,
						agents: [...new Set(loose.flatMap(entry => entry.file.agents))],
						files: loose.map(entry => entry.file),
						state: "ready",
						recordedOnly: true,
					},
					recorded: loose,
				});
			}
		}
	}
}

/** Git access of a group; `undefined` for files outside a repository. */
function gitFor({ group, git }: GroupState): GitSource | undefined {
	if (git || group.worktree === undefined) return git;
	throw new Error(group.reason ?? "Open this remote repository first.");
}

function gitOf(place: Place): GitSource | undefined {
	return place.kind === "repo" ? new LocalGit(place.repo) : undefined;
}

async function localGroup(id: string, place: Place, recorded: readonly RecordedFile[]): Promise<ChangeGroup> {
	const common = {
		id,
		agents: [...new Set(recorded.flatMap(entry => entry.file.agents))],
		files: recorded.map(entry => entry.file),
		recordedOnly: false,
	};
	if (place.kind === "outside") return { ...common, state: "ready" };
	if (place.kind === "deleted") {
		return { ...common, worktree: place.root, state: "unavailable", reason: "This folder no longer exists." };
	}
	const primaryRoot = place.repo.primaryRoot();
	const repoRoot = await fs.realpath(primaryRoot).catch(() => primaryRoot);
	// Without a readable HEAD the recorded edits still show; the Git scopes give the reason.
	const branch = await place.repo.currentBranch().catch(error => {
		logger.debug("Branch is unreadable", { worktree: place.root, error: String(error) });
		return undefined;
	});
	return {
		...common,
		repo: repositoryName(repoRoot),
		repoRoot,
		worktree: place.root,
		branch: branch ?? undefined,
		state: "ready",
	};
}

/** Looks up the worktree of local files, asking once per folder. */
class LocalPlaces {
	readonly #folders = new Map<string, Promise<{ real: string; place: Place }>>();

	/** Place of `file` and its name there: relative to a worktree and with slashes, as Git names it, else absolute. */
	async find(file: string): Promise<{ name: string; place: Place }> {
		const { real, place } = await this.#folder(path.dirname(file));
		const absolute = path.join(real, path.basename(file));
		if (place.kind === "outside") return { name: absolute, place };
		const name = path.relative(place.root, absolute);
		return { name: process.platform === "win32" ? name.replaceAll("\\", "/") : name, place };
	}

	#folder(dir: string): Promise<{ real: string; place: Place }> {
		let folder = this.#folders.get(dir);
		if (!folder) this.#folders.set(dir, (folder = this.#look(dir)));
		return folder;
	}

	async #look(dir: string): Promise<{ real: string; place: Place }> {
		let real: string;
		try {
			real = await fs.realpath(dir);
		} catch (error) {
			const parent = path.dirname(dir);
			if (parent === dir || !(isEnoent(error) || isEnotdir(error))) return { real: dir, place: { kind: "outside" } };
			// What is gone from a repository stays with it; elsewhere the outermost missing folder stands for it.
			const above = await this.#folder(parent);
			real = path.join(above.real, path.basename(dir));
			return { real, place: above.place.kind === "outside" ? { kind: "deleted", root: real } : above.place };
		}
		const repo = gitAt(real);
		if (!repo) return { real, place: { kind: "outside" } };
		const { repoRoot } = repo.info();
		return { real, place: { kind: "repo", repo, root: await fs.realpath(repoRoot).catch(() => repoRoot) } };
	}
}
