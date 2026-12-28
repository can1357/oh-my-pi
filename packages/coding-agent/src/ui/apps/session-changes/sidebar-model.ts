/**
 * The `/changes` sidebar: the tree of repositories, worktrees and files (or a worktree's commits),
 * the selection in it, folding, the worker filter and the scope of the selected worktree.
 *
 * Rows are identified by what they stand for, so the selection stays on its row, and the row at its
 * place on the screen, while groups arrive around it.
 */
import * as path from "node:path";
import { batch, computed, type KeyEvent, signal, untrack } from "@oh-my-pi/pi-tui";
import type { ChangedFile as GitFile } from "../../../cli/git-tui/model/state";
import type { ChangedFile, ChangeGroup, ChangeScope, SessionCommit } from "../../../session/session-changes/types";
import { shortenPath } from "../../../utils/render-utils";
import type { ReviewSidebar } from "../git/review-model";
import { displayLine } from "../git/document";
import { itemKey, type ViewStyle } from "../git/sidebar-model";
import { type FileEntry, pathEntries, treeEntries } from "../git/tree";
import {
	canOpen,
	type ChangesStore,
	type GroupEntry,
	hasGitScopes,
	SCOPE_LABEL,
	SCOPES,
	type ScopeKind,
} from "./store";

export const SSH_NOTE = "Edits made by commands over SSH are not recorded line by line.";
export const NO_UNCOMMITTED = "No uncommitted changes";
export const NO_BRANCH_CHANGES = "No changes on this branch";
export const NO_COMMITS = "No commits";
export const NO_COMMIT_CHANGES = "No file changes";
export const unreadNote = (count: number): string =>
	`${plural(count, "transcript")} could not be read in full. SSH changes and commit names may be missing.`;

const hiddenNote = (count: number, noun: string): string => `${plural(count, noun)} hidden: worker unknown`;

/** A file row: what the shared diff parts read, and where its diff comes from. */
export interface SessionFile extends GitFile {
	readonly key: string;
	/** The path the group knows it by (`path` is how it is shown). */
	readonly source: string;
	readonly groupId: string;
	readonly scope: ChangeScope;
	readonly contentMissing: ChangedFile["contentMissing"];
}

export interface Counts {
	readonly files: number;
	readonly added: number;
	readonly removed: number;
}

/** One row of the tree. `depth` counts from the repository. */
export type ChangesRow =
	| {
			readonly kind: "repo";
			readonly key: string;
			readonly label: string;
			/** Where it is, when another repository has the same name. */
			readonly parent?: string;
			readonly folded: boolean;
			readonly counts: Counts;
	  }
	| {
			readonly kind: "host";
			readonly key: string;
			readonly label: string;
			readonly folders: number;
			readonly folded: boolean;
			readonly counts: Counts;
	  }
	| {
			readonly kind: "worktree";
			readonly key: string;
			readonly depth: number;
			readonly groupId: string;
			readonly label: string;
			readonly branch?: string;
			/** Where a folder on a host is. */
			readonly parent?: string;
			readonly path?: string;
			readonly agents: readonly string[];
			readonly folded: boolean;
			readonly counts: Counts;
	  }
	| {
			readonly kind: "open";
			readonly key: string;
			readonly depth: number;
			readonly groupId: string;
			readonly text: string;
			readonly busy: boolean;
	  }
	| {
			readonly kind: "commit";
			readonly key: string;
			readonly depth: number;
			readonly groupId: string;
			readonly commit: SessionCommit;
			readonly open: boolean;
	  }
	| {
			/** Many rows folded into one. */
			readonly kind: "bundle";
			readonly key: string;
			readonly depth: number;
			readonly groupId?: string;
			readonly label: string;
			readonly folded: boolean;
			readonly counts: Counts;
	  }
	| {
			readonly kind: "entry";
			readonly key: string;
			readonly groupId: string;
			readonly entry: FileEntry<SessionFile>;
	  }
	| {
			readonly kind: "worker";
			readonly key: string;
			/** Null shows every worker. */
			readonly worker: string | null;
			readonly files: number;
			readonly active: boolean;
	  }
	| {
			readonly kind: "note";
			readonly key: string;
			readonly depth: number;
			readonly text: string;
			readonly tone: "muted" | "strong" | "warning" | "error";
	  };

/** One terminal line: a row's first or second line, or a line of a wrapped text. */
export interface ChangesLine {
	readonly row: ChangesRow;
	/** 0: the row itself; 1: its detail line. */
	readonly line: number;
	readonly text?: string;
}

/** The scope pills a head line shows. */
export interface ScopePill {
	readonly scope: ScopeKind;
	readonly from: number;
	readonly to: number;
}

export interface ChangesLayout {
	readonly pills: readonly (readonly ScopePill[])[];
	readonly lines: readonly (ChangesLine | undefined)[];
}

/** What the sidebar asks the app for. */
export interface ChangesSidebarHost {
	/** The selection, or what is listed under it, changed. */
	onChange(): void;
	onFocusDiff(): void;
	onScope(groupId: string, scope: ScopeKind): void;
	onOpen(groupId: string): void;
	onCommit(groupId: string, commit: string): void;
}

export const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

function countsOf(files: readonly ChangedFile[]): Counts {
	let added = 0;
	let removed = 0;
	for (const file of files) {
		added += file.added;
		removed += file.removed;
	}
	return { files: files.length, added, removed };
}

/** A path on one line; what is not UTF-8 in it shows as a replacement character. */
const shownPath = (file: string): string => displayLine(file.toWellFormed());

/** The workers a worktree row names. */
export const agentsText = (agents: readonly string[]): string => agents.join(", ");

/** A commit row's second line: its short id, by whom it was made if that is known, and when. */
export function commitDetail({ id, time, agent }: SessionCommit): string {
	const when = new Date(time).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
	return `${displayLine(id.slice(0, 7))}${agent !== undefined ? ` · ${agent}` : ""} · ${when}`;
}

/** Levels under the repositories and hosts; a file of the flat path view is under whatever row precedes it. */
function depthOf(row: ChangesRow): number {
	if (row.kind === "repo" || row.kind === "host" || row.kind === "worker") return 0;
	return row.kind === "entry" ? (row.entry.depth ?? Number.POSITIVE_INFINITY) : row.depth;
}

/** Name of a folder on `host`, or on this machine; hosts have POSIX paths. */
const folderName = (folder: string, host: string | undefined): string =>
	(host === undefined && process.platform === "win32" ? path.win32 : path.posix).basename(folder) || folder;

/** A file on this machine with slashes, as the tree splits it, and `~` for the home folder. */
function localPath(file: string): string {
	if (process.platform === "win32") return shortenPath(file).replaceAll("\\", "/");
	return file.startsWith("/") ? shortenPath(file) : file;
}

/** The groups of one host as the tree shows them. */
interface HostFolders {
	/** Folders in no other listed one. */
	readonly outer: readonly GroupEntry[];
	readonly inner: ReadonlyMap<GroupEntry, readonly GroupEntry[]>;
	/** Groups found to be the worktree of an open one, which lists their files. */
	readonly same: ReadonlyMap<GroupEntry, readonly GroupEntry[]>;
}

const DELETED = "bundle:deleted";
const OTHERS = "bundle:others:";
const INSIDE = "bundle:inside:";

const NO_FOLDERS: HostFolders = { outer: [], inner: new Map(), same: new Map() };

/**
 * A command names the folder it ran in, not its repository, so a long session lists hundreds of folders
 * of a few repositories: folders inside another listed one go under the outermost of those.
 */
function hostFolders(entries: readonly GroupEntry[]): HostFolders {
	const byPath = new Map<string, GroupEntry>();
	const same = new Map<GroupEntry, GroupEntry[]>();
	const inner = new Map<GroupEntry, GroupEntry[]>();
	const outer: GroupEntry[] = [];
	const add = (map: Map<GroupEntry, GroupEntry[]>, key: GroupEntry, entry: GroupEntry): void => {
		const members = map.get(key);
		if (members) members.push(entry);
		else map.set(key, [entry]);
	};
	const opened = (entry: GroupEntry): number => entry.openedAs ?? Number.POSITIVE_INFINITY;
	for (const entry of entries.toSorted((a, b) => (opened(a) === opened(b) ? 0 : opened(a) - opened(b)))) {
		const path = entry.group.worktree;
		const first = path === undefined ? undefined : byPath.get(path);
		if (first) add(same, first, entry);
		else if (path !== undefined) byPath.set(path, entry);
	}
	for (const entry of entries) {
		const path = entry.group.worktree;
		if (path === undefined) {
			outer.push(entry);
			continue;
		}
		if (byPath.get(path) !== entry) continue;
		let outermost: GroupEntry | undefined;
		for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1))
			outermost = byPath.get(path.slice(0, at)) ?? outermost;
		if (outermost) add(inner, outermost, entry);
		else outer.push(entry);
	}
	return { outer, inner, same };
}

/** Rows above the list: the totals, the worker filter, and the rule under the scope pills. */
const HEAD_ROWS = 3;

/** See the module docs. */
export class ChangesSidebarModel implements ReviewSidebar<SessionFile> {
	readonly #store: ChangesStore;
	readonly #host: ChangesSidebarHost;
	readonly focused = signal(true);
	readonly viewStyle = signal<ViewStyle>("tree");
	/** The worker shown; null shows all. */
	readonly worker = signal<string | null>(null);
	/** The list shows the workers to pick from. */
	readonly picking = signal(false);
	/** Keys of rows folded or unfolded against how their kind starts. */
	readonly #toggled = signal<ReadonlySet<string>>(new Set());
	readonly #selectedKey = signal<string | undefined>(undefined);
	/** The group the selected row is in: the selection falls back to it when the row goes. */
	#selectedGroupId: string | undefined;
	/** The selected row that went away; it is selected again if it returns before another one is. */
	#lost: string | undefined;
	readonly #scrollVersion = signal(0);
	#top = 0;
	#follow = false;
	/** The selected row and its line at the last layout. */
	#anchor: { key: string; at: number } | undefined;
	#visible: readonly (ChangesLine | undefined)[] = [];
	#pills: readonly (readonly ScopePill[])[] = [];
	#listHeight = 20;

	constructor(store: ChangesStore, host: ChangesSidebarHost) {
		this.#store = store;
		this.#host = host;
	}

	// ── rows ───────────────────────────────────────────────────────────────

	/** Groups the worker filter leaves, by the repository (and host) they belong to. */
	readonly #shown = computed((): readonly GroupEntry[] => {
		const worker = this.worker();
		const all = [...this.#store.entries().values()];
		return worker === null ? all : all.filter(entry => entry.group.agents.includes(worker));
	});

	#mine(files: readonly ChangedFile[]): readonly ChangedFile[] {
		const worker = this.worker();
		return worker === null ? files : files.filter(file => file.agents.includes(worker));
	}

	/** What the session changed in the groups shown; `partial` when it may have changed more. */
	readonly totals = computed((): Counts & { partial: boolean } => {
		const shown = this.#shown();
		const counts = countsOf(shown.flatMap(entry => this.#mine(entry.group.files)));
		return { ...counts, partial: this.#store.unread() > 0 || shown.some(entry => entry.group.recordedOnly) };
	});

	readonly rows = computed((): readonly ChangesRow[] => {
		if (this.picking()) return this.#workerRows();
		const repos = new Map<string, GroupEntry[]>();
		const hosts = new Map<string, GroupEntry[]>();
		const deleted: GroupEntry[] = [];
		const add = (map: Map<string, GroupEntry[]>, key: string, entry: GroupEntry): void => {
			const members = map.get(key);
			if (members) members.push(entry);
			else map.set(key, [entry]);
		};
		for (const entry of this.#shown()) {
			const { host, repo, repoRoot, state } = entry.group;
			if (host !== undefined) add(hosts, host, entry);
			else if (state === "unavailable") deleted.push(entry);
			// Without a repository each group stands alone.
			else add(repos, repo === undefined ? `group:${entry.group.id}` : `repo:${repoRoot ?? repo}`, entry);
		}
		const names = Map.groupBy(repos.values(), members => members[0]!.group.repo);
		const out: ChangesRow[] = [];
		for (const [key, members] of repos) {
			const { repo, repoRoot } = members[0]!.group;
			if (repo === undefined) {
				this.#groupRows(members[0]!, 0, out);
				continue;
			}
			const folded = this.#toggled().has(key);
			const parent =
				repoRoot !== undefined && names.get(repo)!.length > 1
					? displayLine(shortenPath(path.dirname(repoRoot)))
					: undefined;
			out.push({ kind: "repo", key, label: displayLine(repo), parent, folded, counts: this.#recorded(members) });
			if (!folded) for (const member of members) this.#groupRows(member, 1, out);
		}
		for (const [host, members] of hosts) this.#hostRows(host, members, out);
		if (deleted.length > 0) this.#folderBundle(DELETED, `Deleted folders (${deleted.length})`, deleted, 0, out);
		const unread = this.#store.unread();
		if (unread > 0)
			out.push({ kind: "note", key: "note:unread", depth: 0, text: unreadNote(unread), tone: "warning" });
		return out;
	});

	/** Recorded changes of `entries`, as far as the worker filter lists them. */
	#recorded(entries: readonly GroupEntry[]): Counts {
		return countsOf(entries.flatMap(entry => this.#mine(entry.group.files)));
	}

	readonly #folders = computed((): ReadonlyMap<string, HostFolders> => {
		const byHost = Map.groupBy(
			this.#shown().filter(entry => entry.group.host !== undefined),
			entry => entry.group.host!,
		);
		return new Map([...byHost].map(([host, entries]) => [host, hostFolders(entries)]));
	});

	/** A host: folders with recorded files, then the others in one row. */
	#hostRows(host: string, members: readonly GroupEntry[], out: ChangesRow[]): void {
		const { outer, inner, same } = this.#folders().get(host) ?? NO_FOLDERS;
		const key = `host:${host}`;
		const folded = !this.#toggled().has(key);
		const repeated = [...same.values()].reduce((sum, entries) => sum + entries.length, 0);
		const folders = members.filter(entry => entry.group.worktree !== undefined).length - repeated;
		out.push({ kind: "host", key, label: host, folders, folded, counts: this.#recorded(members) });
		if (folded) return;
		const recorded = (entry: GroupEntry): boolean =>
			[entry, ...(same.get(entry) ?? [])].some(item => this.#mine(item.group.files).length > 0);
		const [first, rest] = [true, false].map(wanted =>
			outer.filter(entry => [entry, ...(inner.get(entry) ?? [])].some(recorded) === wanted),
		) as [GroupEntry[], GroupEntry[]];
		for (const entry of first) this.#groupRows(entry, 1, out);
		if (rest.length > 0)
			this.#folderBundle(`${OTHERS}${host}`, `Other folders used over SSH (${rest.length})`, rest, 1, out);
	}

	/** Folders behind one row, folded at first. */
	#folderBundle(
		key: string,
		label: string,
		folders: readonly GroupEntry[],
		depth: number,
		out: ChangesRow[],
		groupId?: string,
	): void {
		const folded = !this.#toggled().has(key);
		out.push({ kind: "bundle", key, depth, groupId, label, folded, counts: this.#recorded(folders) });
		if (folded) return;
		const changed = Map.groupBy(folders, entry => this.#mine(entry.group.files).length > 0);
		for (const folder of [...(changed.get(true) ?? []), ...(changed.get(false) ?? [])])
			this.#groupRows(folder, depth + 1, out, groupId === undefined ? undefined : folder.group.worktree);
	}

	#workerRows(): ChangesRow[] {
		const files = new Map<string, number>([["Main", 0]]);
		let all = 0;
		for (const { group } of this.#store.entries().values()) {
			all += group.files.length;
			for (const agent of group.agents) if (!files.has(agent)) files.set(agent, 0);
			for (const file of group.files) for (const agent of file.agents) files.set(agent, (files.get(agent) ?? 0) + 1);
		}
		const active = this.worker();
		return [
			{ kind: "worker", key: "worker", worker: null, files: all, active: active === null },
			...[...files].map(([worker, count]): ChangesRow => ({
				kind: "worker",
				key: `worker:${worker}`,
				worker,
				files: count,
				active: active === worker,
			})),
		];
	}

	/** A folder and what is in it; `path` names it in full where it stands inside another one. */
	#groupRows(entry: GroupEntry, depth: number, out: ChangesRow[], path?: string): void {
		const { group, scope } = entry;
		const { id, host, worktree } = group;
		const key = `group:${id}`;
		// Folders on hosts and deleted ones can be many: they start folded.
		const folded = this.#toggled().has(key) !== this.#startsFolded(group);
		const place = host === undefined ? undefined : this.#folders().get(host);
		const inside = place?.inner.get(entry);
		// A worktree reached through several folders lists what was recorded in each.
		const sources = [entry, ...(place?.same.get(entry) ?? [])];
		const listed = scope === "session" ? group.files : (entry.files?.value ?? []);
		const files = this.#mine(listed);
		out.push({
			kind: "worktree",
			key,
			depth,
			groupId: id,
			label:
				worktree !== undefined
					? displayLine(path ?? folderName(worktree, host))
					: host === undefined
						? "Outside a repository"
						: "Files in other folders",
			branch: group.branch && displayLine(group.branch),
			parent:
				host !== undefined && worktree !== undefined && path === undefined
					? displayLine(worktree.slice(0, worktree.lastIndexOf("/")) || "/")
					: undefined,
			path: worktree && displayLine(worktree),
			agents: [...new Set(sources.flatMap(source => source.group.agents))],
			folded,
			counts:
				scope === "session" ? this.#recorded(folded ? [...sources, ...(inside ?? [])] : sources) : countsOf(files),
		});
		if (folded) return;
		const inner = depth + 1;
		const note = (name: string, text: string, tone: "muted" | "strong" | "warning" | "error" = "muted"): void => {
			out.push({ kind: "note", key: `note:${id}:${name}`, depth: inner, text: displayLine(text), tone });
		};
		if (group.state === "unavailable") note("reason", group.reason ?? "This worktree is not available.", "warning");
		if (scope === "session") {
			const recorded = sources.map(source => ({ id: source.group.id, files: this.#mine(source.group.files) }));
			this.#fileRows(id, "session", "session", recorded, inner, out);
		} else if (scope !== "commits" && entry.files?.value) {
			this.#fileRows(id, scope, scope, [{ id, files }], inner, out);
			if (listed.length === 0 && !entry.files.busy)
				note("empty", scope === "branch" ? NO_BRANCH_CHANGES : NO_UNCOMMITTED);
			this.#hiddenNote(listed.filter(file => file.agents.length === 0).length, "file", note);
		}
		if (scope === "session" && group.host !== undefined && group.recordedOnly) note("ssh", SSH_NOTE);
		if (canOpen(entry)) {
			const { host } = group;
			const busy = entry.opening?.busy ?? false;
			if (entry.opening?.error) note("open-error", entry.opening.error, "error");
			const retry = group.state === "unavailable" || entry.opening?.error !== undefined;
			const text = busy ? `Connecting to ${host}…` : retry ? `Try ${host} again` : `Open on ${host}`;
			out.push({ kind: "open", key: `open:${id}`, depth: inner, groupId: id, text, busy });
		}
		if (entry.files?.busy) note("busy", "Loading files…");
		if (entry.files?.error) note("error", entry.files.error, "error");
		this.#commitRows(entry, inner, note, out);
		if (inside) this.#folderBundle(`${INSIDE}${id}`, `Folders inside (${inside.length})`, inside, inner, out, id);
	}

	#startsFolded(group: ChangeGroup): boolean {
		return group.host !== undefined || group.state === "unavailable";
	}

	/** Git cannot name the worker of every change: say what the filter leaves out. */
	#hiddenNote(count: number, noun: string, note: (name: string, text: string) => void): void {
		if (this.worker() !== null && count > 0) note(`hidden-${noun}`, hiddenNote(count, noun));
	}

	/** Whether recorded files are listed under `entry`, or would be if all in it were unfolded. */
	listsRecorded(entry: GroupEntry): boolean {
		if (entry.scope !== "session") return false;
		const { host } = entry.group;
		const { inner, same } = (host === undefined ? undefined : this.#folders().get(host)) ?? NO_FOLDERS;
		return [entry, ...(inner.get(entry) ?? [])]
			.flatMap(folder => [folder, ...(same.get(folder) ?? [])])
			.some(source => this.#mine(source.group.files).length > 0);
	}

	/** Says that the worker filter hides all files or commits Git lists for `entry`, if it does. */
	allHidden({ files, commits }: GroupEntry): string | undefined {
		const worker = this.worker();
		if (worker === null) return undefined;
		const noun = files?.value ? "file" : "commit";
		const makers =
			files?.value?.map(file => file.agents) ??
			commits?.value?.map(({ agent }) => (agent === undefined ? [] : [agent])) ??
			[];
		if (makers.length === 0 || makers.some(agents => agents.includes(worker))) return undefined;
		const unknown = makers.filter(agents => agents.length === 0).length;
		return unknown > 0 ? hiddenNote(unknown, noun) : `No ${noun}s by ${displayLine(worker)}`;
	}

	#commitRows(
		entry: GroupEntry,
		depth: number,
		note: (name: string, text: string, tone?: "strong" | "error") => void,
		out: ChangesRow[],
	): void {
		const loaded = entry.commits;
		if (!loaded) return;
		const { branch } = entry.group;
		if (entry.scope === "session")
			note("commits", branch === undefined ? "Latest commits" : `Latest commits on ${branch}`, "strong");
		if (loaded.busy) note("commits-busy", "Loading commits…");
		if (loaded.error) note("commits-error", loaded.error, "error");
		if (!loaded.value) return;
		const id = entry.group.id;
		const worker = this.worker();
		if (loaded.value.length === 0 && !loaded.busy) note("commits-empty", NO_COMMITS);
		for (const commit of loaded.value) {
			if (worker !== null && commit.agent !== worker) continue;
			const open = entry.commit?.id === commit.id;
			out.push({
				kind: "commit",
				key: `commit:${id}:${commit.id}`,
				depth,
				groupId: id,
				commit: { ...commit, subject: displayLine(commit.subject) },
				open,
			});
			if (!open) continue;
			const { value, busy, error } = entry.commit!;
			if (busy) note("commit-busy", "Loading files…");
			if (error) note("commit-error", error, "error");
			if (value)
				this.#fileRows(id, `commit:${commit.id}`, { commit: commit.id }, [{ id, files: value }], depth + 1, out);
			if (value?.length === 0 && !busy) note("commit-empty", NO_COMMIT_CHANGES);
		}
		const unknown = loaded.value.filter(commit => commit.agent === undefined).length;
		this.#hiddenNote(unknown, "commit", note);
	}

	#fileRows(
		groupId: string,
		scopeKey: string,
		scope: ChangeScope,
		/** The files by the group that knows them. */
		sources: readonly { readonly id: string; readonly files: readonly ChangedFile[] }[],
		depth: number,
		out: ChangesRow[],
	): void {
		const section = `${groupId}|${scopeKey}`;
		const local = this.#store.entries().get(groupId)?.group.host === undefined;
		const single: SessionFile[] = [];
		const batches = new Map<string, SessionFile[]>();
		for (const [source, file] of sources.flatMap(({ id, files }) => files.map(item => [id, item] as const))) {
			const counted = !file.contentMissing || file.added + file.removed > 0;
			const row: SessionFile = {
				// Hashing a key would make names alike that differ only in what is not UTF-8.
				key: `file:${section}|${source}|${file.path.isWellFormed() ? file.path : JSON.stringify(file.path)}`,
				path: shownPath(local ? localPath(file.path) : file.path),
				source: file.path,
				origPath: file.oldPath && shownPath(file.oldPath),
				kind: file.status,
				area: "commit",
				additions: counted ? file.added : undefined,
				deletions: counted ? file.removed : undefined,
				groupId: source,
				scope,
				contentMissing: file.contentMissing,
			};
			if (file.batch === undefined) single.push(row);
			else {
				const members = batches.get(file.batch);
				if (members) members.push(row);
				else batches.set(file.batch, [row]);
			}
		}
		const list = (rows: readonly SessionFile[], name: string, at: number): void => {
			const entries = this.viewStyle() === "path" ? pathEntries(rows) : treeEntries(rows, name, this.#toggled());
			for (const entry of entries) {
				const placed = entry.depth === undefined ? entry : { ...entry, depth: entry.depth + at };
				out.push({ kind: "entry", key: entry.kind === "dir" ? entry.key : entry.file.key, groupId, entry: placed });
			}
		};
		list(single, section, depth);
		for (const [batchId, members] of batches) {
			const key = `bundle:${section}|${batchId}`;
			const folded = !this.#toggled().has(key);
			const counts = {
				files: members.length,
				added: members.reduce((sum, file) => sum + (file.additions ?? 0), 0),
				removed: members.reduce((sum, file) => sum + (file.deletions ?? 0), 0),
			};
			const label = `${plural(members.length, "file")} from one command`;
			out.push({ kind: "bundle", key, depth, groupId, label, folded, counts });
			if (!folded) list(members, key, depth + 1);
		}
	}

	// ── selection ──────────────────────────────────────────────────────────

	readonly #targets = computed(() => this.rows().filter(row => row.kind !== "note"));

	readonly selected = computed((): ChangesRow | undefined => {
		const key = this.#selectedKey();
		return this.#targets().find(row => row.key === key) ?? this.#targets()[0];
	});

	/** The group the selection is in: its scope is the one the pills show. */
	readonly selectedGroup = computed((): GroupEntry | undefined => {
		const row = this.selected();
		if (!row || !("groupId" in row) || row.groupId === undefined) return undefined;
		return this.#store.entries().get(row.groupId);
	});

	/** The selected file, or the files listed under the selected row. */
	selectedFiles(): SessionFile[] {
		const targets = untrack(this.#targets);
		const at = this.#index();
		const row = targets[at];
		if (!row) return [];
		const end = targets.findIndex((item, i) => i > at && depthOf(item) <= depthOf(row));
		const isFile = row.kind === "entry" && row.entry.kind === "file";
		return targets
			.slice(at, isFile ? at + 1 : end < 0 ? undefined : end)
			.flatMap(item => (item.kind === "entry" && item.entry.kind === "file" ? [item.entry.file] : []));
	}

	#select(row: ChangesRow, show = true): void {
		this.#selectedKey.set(row.key);
		this.#lost = undefined;
		this.#selectedGroupId = "groupId" in row ? row.groupId : undefined;
		this.#follow = true;
		if (show) this.#host.onChange();
	}

	/** Groups arrived: select the first file once there is one; a vanished selection falls back to its group. */
	settle(): void {
		const targets = untrack(this.#targets);
		const lost = this.#lost === undefined ? undefined : targets.find(row => row.key === this.#lost);
		if (lost) this.#select(lost);
		const key = untrack(this.#selectedKey);
		if (key !== undefined && !targets.some(row => row.key === key)) {
			const gone = this.#lost ?? key;
			this.#fallBack();
			this.#selectFirst();
			this.#lost = gone;
			return;
		}
		this.#selectFirst();
	}

	/** Select the first file while nothing is selected. */
	#selectFirst(): void {
		if (untrack(this.#selectedKey) !== undefined) return;
		const first = untrack(this.#targets).find(row => row.kind === "entry" && row.entry.kind === "file");
		if (first) this.#select(first);
	}

	/** The selected row is gone: its folder may have moved, or be listed as another one's worktree. */
	#fallBack(): void {
		const home = this.#selectedGroupId === undefined ? undefined : this.homeOf(this.#selectedGroupId);
		if (home !== undefined) this.selectGroup(home);
		else this.#selectedKey.set(undefined);
	}

	/** The listed group that shows `groupId`; undefined when the worker filter hides it. */
	homeOf(groupId: string): string | undefined {
		return untrack(() => {
			const entry = this.#shown().find(item => item.group.id === groupId);
			if (entry?.group.host === undefined) return entry?.group.id;
			const { same } = this.#folders().get(entry.group.host) ?? NO_FOLDERS;
			return ([...same].find(([, entries]) => entries.includes(entry))?.[0] ?? entry).group.id;
		});
	}

	/** Select a group's row, unfolding what it is in. */
	selectGroup(groupId: string): void {
		const group = untrack(this.#store.entries).get(groupId)?.group;
		if (!group) return;
		if (group.host !== undefined) {
			const { inner } = untrack(this.#folders).get(group.host) ?? NO_FOLDERS;
			const outer = [...inner].find(([, entries]) => entries.some(entry => entry.group.id === groupId))?.[0].group
				.id;
			this.#unfold(`host:${group.host}`);
			this.#unfold(`group:${groupId}`);
			if (outer !== undefined) {
				this.#unfold(`group:${outer}`);
				this.#unfold(`${INSIDE}${outer}`);
			}
			if (!this.#rowOf(outer ?? groupId)) this.#unfold(`${OTHERS}${group.host}`);
		} else if (group.state === "unavailable") this.#unfold(DELETED);
		const row = this.#rowOf(groupId);
		if (row) this.#select(row);
	}

	#rowOf(groupId: string): ChangesRow | undefined {
		return untrack(this.#targets).find(row => row.key === `group:${groupId}`);
	}

	/** Unfold a row that starts folded. */
	#unfold(key: string): void {
		if (!untrack(this.#toggled).has(key)) this.#toggled.update(keys => new Set(keys).add(key));
	}

	#index(): number {
		const key = untrack(this.selected)?.key;
		return untrack(this.#targets).findIndex(row => row.key === key);
	}

	#move(delta: number): void {
		const targets = untrack(this.#targets);
		const at = Math.max(0, this.#index());
		const next = targets[Math.max(0, Math.min(targets.length - 1, at + delta))];
		if (next) this.#select(next);
	}

	selectAdjacentFile(direction: 1 | -1, from?: SessionFile | null): boolean {
		const targets = untrack(this.#targets);
		let at = from ? targets.findIndex(row => row.key === from.key) : -1;
		if (at < 0) at = this.#index();
		for (let i = at + direction; i >= 0 && i < targets.length; i += direction) {
			const row = targets[i]!;
			if (row.kind !== "entry" || row.entry.kind !== "file") continue;
			this.#select(row);
			return true;
		}
		return false;
	}

	// ── actions ────────────────────────────────────────────────────────────

	editing(): undefined {
		return undefined;
	}

	setFocused(focused: boolean): void {
		this.focused.set(focused);
	}

	/** Whether the row's children show; undefined when it has none. */
	#open(row: ChangesRow): boolean | undefined {
		if (row.kind === "repo" || row.kind === "host" || row.kind === "worktree" || row.kind === "bundle")
			return !row.folded;
		if (row.kind === "commit") return row.open;
		return row.kind === "entry" && row.entry.kind === "dir" ? !row.entry.collapsed : undefined;
	}

	#toggle(row: ChangesRow): void {
		if (row.kind === "commit") {
			this.#host.onCommit(row.groupId, row.commit.id);
			return;
		}
		this.#toggled.update(keys => {
			const next = new Set(keys);
			if (!next.delete(row.key)) next.add(row.key);
			return next;
		});
		this.#host.onChange();
	}

	#activate(row: ChangesRow): void {
		if (row.kind === "worker") this.#pickWorker(row.worker);
		else if (row.kind === "open") {
			if (!row.busy) this.#host.onOpen(row.groupId);
		} else if (row.kind === "entry" && row.entry.kind === "file") this.#host.onFocusDiff();
		else this.#toggle(row);
	}

	#pickWorker(worker: string | null): void {
		batch(() => {
			this.worker.set(worker);
			this.#closeWorkers();
			this.settle();
		});
		this.#host.onChange();
	}

	/** Where the selection returns to when the worker list closes. */
	#before: string | undefined;

	toggleWorkers(): void {
		if (untrack(this.picking)) {
			// What arrived while the list was open is not shown yet.
			batch(() => {
				this.#closeWorkers();
				this.settle();
			});
			this.#host.onChange();
			return;
		}
		batch(() => {
			this.#before = untrack(this.#selectedKey);
			this.picking.set(true);
			const worker = untrack(this.worker);
			this.#selectedKey.set(worker === null ? "worker" : `worker:${worker}`);
			this.#follow = true;
		});
	}

	#closeWorkers(): void {
		this.picking.set(false);
		this.#selectedKey.set(this.#before);
		this.#follow = true;
	}

	setScope(scope: ScopeKind): void {
		const entry = untrack(this.selectedGroup);
		if (entry && entry.scope !== scope && hasGitScopes(entry.group)) this.#host.onScope(entry.group.id, scope);
	}

	cycleScope(): void {
		const entry = untrack(this.selectedGroup);
		if (entry) this.setScope(SCOPES[(SCOPES.indexOf(entry.scope) + 1) % SCOPES.length]!);
	}

	// ── input ──────────────────────────────────────────────────────────────

	handleEscape(): boolean {
		if (!untrack(this.picking)) return false;
		this.toggleWorkers();
		return true;
	}

	#collapseOrParent(row: ChangesRow): void {
		if (this.#open(row)) {
			this.#toggle(row);
			return;
		}
		const targets = untrack(this.#targets);
		for (let i = this.#index() - 1; i >= 0; i--) {
			if (depthOf(targets[i]!) >= depthOf(row)) continue;
			this.#select(targets[i]!);
			return;
		}
	}

	handleKey(key: KeyEvent): boolean {
		const row = untrack(this.selected);
		// Acting on the row makes it the user's pick: files that arrive later do not take the selection.
		if (row && (key.id === "enter" || key.id === "right" || key.id === "l")) this.#select(row, false);
		const page = Math.max(1, this.#listHeight - 2);
		switch (key.id) {
			case "up":
			case "k":
				return (this.#move(-1), true);
			case "down":
			case "j":
				return (this.#move(1), true);
			case "pageUp":
				return (this.#move(-page), true);
			case "pageDown":
				return (this.#move(page), true);
			case "home":
			case "g":
				return (this.#move(-Infinity), true);
			case "end":
			case "shift+g":
				return (this.#move(Infinity), true);
			case "left":
			case "h":
				if (row) this.#collapseOrParent(row);
				return true;
			case "right":
			case "l":
				if (!row) return true;
				if (this.#open(row)) this.#move(1);
				else this.#activate(row);
				return true;
			case "enter":
				if (row) this.#activate(row);
				return true;
		}
		return false;
	}

	handleWheel(delta: number): void {
		this.#top += delta * 3;
		this.#scrollVersion.update(v => v + 1);
	}

	handleClick(row: number, col: number): void {
		if (row === 1) return this.toggleWorkers();
		const pill = this.#pills[row - 2]?.find(({ from, to }) => col >= from && col < to);
		if (pill) return this.setScope(pill.scope);
		const target = this.#visible[row - HEAD_ROWS - this.#pills.length]?.row;
		if (target) this.pick(target.key, false);
	}

	/** A row clicked: it is selected, and opens or folds; a file opens on the second click. */
	pick(key: string, activate: boolean): boolean {
		const row = untrack(this.#targets).find(target => target.key === key);
		if (!row) return false;
		const again = untrack(this.selected)?.key === key;
		this.#select(row, false);
		const file = row.kind === "entry" && row.entry.kind === "file";
		if (!file || activate || again) this.#activate(row);
		this.#host.onChange();
		return true;
	}

	/** A native list row picked by its item key. */
	pickItem(item: string, activate: boolean): boolean {
		if (item === "path" || item === "tree") {
			if (untrack(this.viewStyle) !== item) this.toggleStyle();
			return true;
		}
		const row = untrack(this.#targets).find(target => itemKey(target.key) === item);
		return row !== undefined && this.pick(row.key, activate);
	}

	runAction(act: string): boolean {
		if (act === "workers") {
			this.toggleWorkers();
			return true;
		}
		const scope = SCOPES.find(kind => act === `scope:${kind}`);
		if (scope) this.setScope(scope);
		return scope !== undefined;
	}

	toggleStyle(): void {
		this.viewStyle.update(style => (style === "path" ? "tree" : "path"));
		this.settle();
		this.#host.onChange();
	}

	// ── terminal layout ────────────────────────────────────────────────────

	#pillRows(width: number): ScopePill[][] {
		const group = this.selectedGroup()?.group;
		const rows: ScopePill[][] = [[]];
		let col = 1;
		for (const scope of SCOPES) {
			const size = SCOPE_LABEL[scope].length + 2;
			if (col > 1 && col + size > width) {
				rows.push([]);
				col = 1;
			}
			rows.at(-1)!.push({ scope, from: col, to: col + size });
			col += size + 1;
		}
		// The rows stay when nothing is offered, so the list does not jump with the selection.
		return group && hasGitScopes(group) && !this.picking() ? rows : rows.map(() => []);
	}

	#lines(width: number): ChangesLine[] {
		const lines: ChangesLine[] = [];
		for (const row of this.rows()) {
			if (row.kind === "note" || row.kind === "bundle") {
				const { added, removed } = row.kind === "bundle" ? row.counts : { added: 0, removed: 0 };
				const taken = row.kind === "note" ? 2 : 3 + (added + removed > 0 ? `+${added} −${removed} `.length : 0);
				const room = Math.max(8, width - taken - row.depth);
				const text = Bun.wrapAnsi(row.kind === "note" ? row.text : row.label, room, { wordWrap: true, hard: true });
				text.split("\n").forEach((part, line) => lines.push({ row, line, text: part }));
				continue;
			}
			lines.push({ row, line: 0 });
			const named = row.kind === "worktree" && row.agents.length > 0 && !(row.folded && row.parent !== undefined);
			if (row.kind === "commit" || row.kind === "host" || named) lines.push({ row, line: 1 });
		}
		return lines;
	}

	/** The sidebar at `width` × `height`; clicks map through the last layout. */
	layout(width: number, height: number): ChangesLayout {
		this.#scrollVersion();
		const pills = this.#pillRows(width);
		const listHeight = Math.max(1, height - HEAD_ROWS - pills.length);
		const lines = this.#lines(width);
		const key = this.selected()?.key;
		const at = lines.findIndex(line => line.row.key === key);
		if (this.#follow) {
			this.#follow = false;
			const last = lines.findLastIndex(line => line.row.key === key);
			if (at >= 0) this.#top = Math.min(at, Math.max(this.#top, last - listHeight + 1));
		} else if (at >= 0 && this.#anchor?.key === key) this.#top += at - this.#anchor!.at;
		this.#anchor = key !== undefined && at >= 0 ? { key, at } : undefined;
		this.#top = Math.max(0, Math.min(this.#top, lines.length - listHeight));
		this.#listHeight = listHeight;
		this.#pills = pills;
		this.#visible = Array.from({ length: listHeight }, (_, i) => lines[this.#top + i]);
		return { pills, lines: this.#visible };
	}
}
