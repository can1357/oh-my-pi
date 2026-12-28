/**
 * What the `/changes` view knows so far: the groups in the order they arrived, and per group the
 * scope it shows and what was loaded for it. Groups fill in while the session is read; everything
 * else is loaded only when the user asks for it.
 *
 * One request runs per group: a newer one cancels it, and {@link ChangesStore.dispose} cancels all.
 */
import { signal } from "@oh-my-pi/pi-tui";
import { displayLine } from "../git/document";
import type {
	ChangedFile,
	ChangeGroup,
	ChangeScope,
	SessionChanges,
	SessionCommit,
} from "../../../session/session-changes/types";

/** The scopes in the order the view offers them. */
export const SCOPES = ["session", "uncommitted", "branch", "commits"] as const;
export type ScopeKind = (typeof SCOPES)[number];

export const SCOPE_LABEL: Readonly<Record<ScopeKind, string>> = {
	session: "Session",
	uncommitted: "Uncommitted",
	branch: "Branch",
	commits: "Commits",
};

/** Something loaded on request. */
export interface Loaded<T> {
	readonly busy: boolean;
	readonly value?: T;
	readonly error?: string;
}

/** A group and what the view loaded for it. */
export interface GroupEntry {
	readonly group: ChangeGroup;
	readonly scope: ScopeKind;
	/** The user asked for the group's host. */
	readonly opening?: Loaded<never>;
	/** Counts up with each folder opened: of two that turn out to be one worktree, the first stays. */
	readonly openedAs?: number;
	/** What a folder on a host showed when the session was read again; opening it brings that back. */
	readonly was?: Pick<GroupEntry, "scope" | "commit">;
	/** Files of the `uncommitted` and `branch` scopes. */
	readonly files?: Loaded<readonly ChangedFile[]>;
	readonly commits?: Loaded<readonly SessionCommit[]>;
	/** The open commit and its files. */
	readonly commit?: { readonly id: string } & Loaded<readonly ChangedFile[]>;
}

/** Pause between redraws while groups arrive. */
const ARRIVAL_MS = 100;

/** What went wrong, as one line to show: it may quote a host or a file. */
export const messageOf = (error: unknown): string =>
	displayLine((error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim());

/** Whether Git can compare the group: a worktree that is there and, on a host, was opened. */
export const hasGitScopes = (group: ChangeGroup): boolean =>
	group.worktree !== undefined && group.repo !== undefined && group.state === "ready";

/** Whether something asked for the group is still on its way. */
export const isLoading = ({ files, commits, commit, opening }: GroupEntry): boolean =>
	[files, commits, commit, opening].some(loaded => loaded?.busy);

/** Whether the user can ask the group's host: not opened yet, or the last try failed. */
export const canOpen = (entry: GroupEntry): boolean =>
	entry.group.host !== undefined && entry.group.worktree !== undefined && entry.group.state !== "ready";

export class ChangesStore {
	readonly #changes: SessionChanges;
	readonly entries = signal<ReadonlyMap<string, GroupEntry>>(new Map());
	/** The session is still being read. */
	readonly reading = signal(true);
	/** Why the last read of the session stopped early. */
	readonly failure = signal<string | undefined>(undefined);
	/** Transcripts that could not be read in full. */
	readonly unread = signal(0);
	readonly #life = new AbortController();
	#read: AbortController | undefined;
	readonly #requests = new Map<string, AbortController>();
	/** The remote folder being opened. */
	#opening: string | undefined;
	#opened = 0;

	constructor(changes: SessionChanges) {
		this.#changes = changes;
	}

	dispose(): void {
		this.#life.abort();
	}

	/**
	 * Read the session's groups, showing them in batches; a later read drops groups that are gone.
	 * Remote folders then have to be opened again: the new read knows them only from the session.
	 * True once all was read, not when a later read or the close stopped it.
	 */
	async read(onArrival: () => void): Promise<boolean> {
		this.#read?.abort();
		const read = new AbortController();
		this.#read = read;
		const signal = AbortSignal.any([this.#life.signal, read.signal]);
		const seen = new Set<string>();
		let waiting: ChangeGroup[] = [];
		let timer: NodeJS.Timeout | undefined;
		const show = (): void => {
			timer = undefined;
			if (signal.aborted) return;
			this.#arrive(waiting);
			waiting = [];
			onArrival();
		};
		this.reading.set(true);
		this.failure.set(undefined);
		try {
			for await (const group of this.#changes.groups(signal)) {
				if (signal.aborted) return false;
				waiting.push(group);
				if (seen.size === 0) show();
				else timer ??= setTimeout(show, ARRIVAL_MS);
				seen.add(group.id);
			}
			if (signal.aborted) return false;
			this.#arrive(waiting);
			this.unread.set(this.#changes.unread);
			this.entries.update(entries => new Map([...entries].filter(([id]) => seen.has(id))));
			return true;
		} catch (error) {
			if (signal.aborted) return false;
			this.#arrive(waiting);
			this.failure.set(messageOf(error));
			throw error;
		} finally {
			clearTimeout(timer);
			if (this.#read === read && !this.#life.signal.aborted) {
				this.reading.set(false);
				onArrival();
			}
		}
	}

	#arrive(groups: readonly ChangeGroup[]): void {
		if (groups.length === 0) return;
		this.entries.update(entries => {
			const next = new Map(entries);
			for (const group of groups) {
				const known = next.get(group.id);
				const keep = known && group.state === "ready";
				if (keep || !known || group.host === undefined) {
					next.set(group.id, keep ? { ...known, group } : { scope: "session", group });
					continue;
				}
				const { scope, commit, opening } = known;
				const was = known.group.state === "ready" ? { scope, commit } : known.was;
				next.set(group.id, { scope: "session", group, was, opening: opening?.busy ? opening : undefined });
			}
			return next;
		});
	}

	#set(id: string, entry: GroupEntry): void {
		this.entries.update(entries => new Map(entries).set(id, entry));
	}

	#patch(id: string, patch: Partial<GroupEntry>): void {
		const entry = this.entries.peek().get(id);
		if (entry) this.#set(id, { ...entry, ...patch });
	}

	/** Run the group's one request; a result that comes after a newer request or the close is dropped. */
	async #request<T>(
		id: string,
		run: (signal: AbortSignal) => Promise<T>,
		show: (state: Loaded<T>) => Partial<GroupEntry>,
		/** What is shown until the answer is there. */
		previous?: T,
	): Promise<boolean> {
		this.#requests.get(id)?.abort();
		const request = new AbortController();
		this.#requests.set(id, request);
		const signal = AbortSignal.any([this.#life.signal, request.signal]);
		this.#patch(id, show({ busy: true, value: previous }));
		try {
			const value = await run(signal);
			if (signal.aborted) return false;
			this.#patch(id, show({ busy: false, value }));
			return true;
		} catch (error) {
			if (!signal.aborted) this.#patch(id, show({ busy: false, error: messageOf(error) }));
			return false;
		}
	}

	/** Ask the group's host for it, giving up on another folder still being opened. True once it is there. */
	async open(id: string): Promise<boolean> {
		const other = this.#opening;
		if (other !== undefined && other !== id) {
			this.#requests.get(other)?.abort();
			this.#patch(other, { opening: undefined });
		}
		this.#opening = id;
		await this.#request<ChangeGroup>(
			id,
			signal => this.#changes.openRemote(id, signal),
			({ busy, value, error }) => ({
				opening: { busy, error },
				...(value && { group: value }),
				...(value?.state === "ready" && {
					openedAs: this.#opened++,
					...this.entries.peek().get(id)?.was,
					was: undefined,
				}),
			}),
		);
		const entry = this.entries.peek().get(id);
		// The same folder may be asked for again meanwhile.
		if (this.#opening === id && !entry?.opening?.busy) this.#opening = undefined;
		return entry?.group.state === "ready";
	}

	/** Bring the group back as it was before the read; no host is asked for the other folders reset by it. */
	async restore(id: string): Promise<void> {
		this.entries.update(
			entries =>
				new Map(Array.from(entries, ([key, entry]) => [key, key === id ? entry : { ...entry, was: undefined }])),
		);
		if (this.entries.peek().get(id)?.was) await this.open(id);
	}

	/** Show the group in `scope`, loading what that needs. */
	async setScope(id: string, scope: ScopeKind): Promise<void> {
		// Whatever ran for the scope before is stopped, so nothing of it stays marked as loading.
		this.#requests.get(id)?.abort();
		this.#patch(id, { scope, files: undefined, commits: undefined, commit: undefined });
		await this.load(id);
	}

	/** Load what the group's scope shows, its open commit included. */
	async load(id: string): Promise<void> {
		const entry = this.entries.peek().get(id);
		if (!entry || !hasGitScopes(entry.group)) return;
		const { scope, group } = entry;
		if (scope === "commits" || (scope === "session" && group.host !== undefined)) {
			// The request stops one for the open commit's files, which are asked for again after it. Until
			// the list is there, the user may open another commit or close it.
			const loaded = await this.#request<readonly SessionCommit[]>(
				id,
				signal => this.#changes.commits(id, signal),
				commits => {
					const open = this.entries.peek().get(id)?.commit;
					return { commits, commit: open && { ...open, busy: false } };
				},
				entry.commits?.value,
			);
			if (!loaded) return;
			const { commits, commit } = this.entries.peek().get(id) ?? {};
			if (!commit) return;
			if (commits?.value?.some(item => item.id === commit.id)) await this.#loadCommit(id, commit.id);
			else this.#patch(id, { commit: undefined });
		} else if (scope !== "session") {
			await this.#request<readonly ChangedFile[]>(
				id,
				signal => this.#changes.files(id, scope, signal),
				files => ({ files }),
				entry.files?.value,
			);
		}
	}

	/** Worktrees on this machine that show what Git lists, not what the session recorded. */
	comparedHere(): string[] {
		return [...this.entries.peek().values()]
			.filter(({ group, scope }) => group.host === undefined && scope !== "session" && hasGitScopes(group))
			.map(({ group }) => group.id);
	}

	/** Open one commit's files, closing the one open before; the open commit closes. */
	async toggleCommit(id: string, commit: string): Promise<void> {
		const entry = this.entries.peek().get(id);
		const closes = entry?.commit?.id === commit;
		if (entry?.commits?.busy) {
			// The group's one request is for the list; `load` then goes on with the commit open by that time.
			this.#patch(id, { commit: closes ? undefined : { id: commit, busy: true } });
			return;
		}
		if (closes) {
			this.#requests.get(id)?.abort();
			this.#patch(id, { commit: undefined });
			return;
		}
		await this.#loadCommit(id, commit);
	}

	async #loadCommit(id: string, commit: string): Promise<void> {
		const open = this.entries.peek().get(id)?.commit;
		await this.#request<readonly ChangedFile[]>(
			id,
			signal => this.#changes.files(id, { commit }, signal),
			files => ({ commit: { id: commit, ...files } }),
			open?.id === commit ? open.value : undefined,
		);
	}

	diff(id: string, scope: ChangeScope, path: string, signal: AbortSignal): Promise<string> {
		return this.#changes.diff(id, scope, path, signal);
	}
}
