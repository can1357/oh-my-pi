/**
 * The `/changes` app: everything the session changed, by repository, worktree and worker, beside the
 * diff of the selected file. It opens at once and fills in while the session is read; closing it
 * cancels whatever still runs.
 */
import type { DiffRun, DiffStreamResult, PatchHunk } from "@oh-my-pi/pi-natives";
import { untrack } from "@oh-my-pi/pi-tui";
import { DIFF_CONTEXT_LINES, type FileStreamUpdate } from "../../../cli/git-tui/model/state";
import type { SessionChanges } from "../../../session/session-changes/types";
import { displayLine } from "../git/document";
import { ReviewAppModel, type ReviewAppOptions, type ReviewContents } from "../git/review-model";
import {
	ChangesSidebarModel,
	NO_BRANCH_CHANGES,
	NO_COMMIT_CHANGES,
	NO_COMMITS,
	NO_UNCOMMITTED,
	type SessionFile,
	unreadNote,
} from "./sidebar-model";
import { ChangesStore, isLoading, messageOf, SCOPE_LABEL } from "./store";

/** Stands between recorded pieces of a file whose other lines are not known. */
const GAP = "⋯";

const NO_FILE = "No file selected";
const CLOSED_COMMIT = "Open a commit to see its changes";

const NO_CONTENT: Readonly<Record<NonNullable<SessionFile["contentMissing"]>, string>> = {
	unrecorded: "The content of this change was not recorded",
	binary: "Binary file: there is no text to compare",
	"too large": "This file is too large to compare",
	"not a file": "This is a link or another special file: there is no text to compare",
	unreadable: "This file could not be read",
};

/**
 * Both sides of a one-file unified diff, and how it aligns them; without whole-file context, its pieces
 * with a gap between them. Aligning a rewritten file again takes time quadratic in its size.
 */
export function diffSides(diff: string): { oldText: string; newText: string; streamResult: DiffStreamResult } {
	let oldText = "";
	let newText = "";
	let hunks = 0;
	let last = "";
	const lines: string[] = [];
	const runs: DiffRun[] = [];
	const add = (tag: string, text: string): void => {
		if (tag !== "+") oldText += `${text}\n`;
		if (tag !== "-") newText += `${text}\n`;
		lines.push(tag + text);
		if (tag === last) runs.at(-1)!.count++;
		else runs.push({ count: 1, added: tag === "+", removed: tag === "-" });
		last = tag;
	};
	for (const line of diff.replace(/\n$/, "").split("\n")) {
		if (line.startsWith("diff --git ")) {
			// A file that became a link has two sections: its removal, then its addition.
			hunks = 0;
			continue;
		}
		if (line.startsWith("@@")) {
			if (hunks++ > 0) add(" ", GAP);
			continue;
		}
		if (hunks === 0) continue;
		const tag = line[0];
		if (tag === "\\") {
			// The line before it has no newline, on the side (or sides) it stands on.
			if (last !== "+") oldText = oldText.slice(0, -1);
			if (last !== "-") newText = newText.slice(0, -1);
			lines.push(line);
			continue;
		}
		add(tag === "+" || tag === "-" ? tag : " ", line.slice(1));
	}
	const streamResult = {
		runs,
		hunks: hunksOf(lines),
		oldEndsNewline: oldText.endsWith("\n"),
		newEndsNewline: newText.endsWith("\n"),
	};
	return { oldText, newText, streamResult };
}

/** The changes in `lines`, the body of a whole-file diff, each with a few unchanged lines around it. */
function hunksOf(lines: readonly string[]): PatchHunk[] {
	const hunks: PatchHunk[] = [];
	let hunk: PatchHunk | undefined;
	/** Unchanged lines since the last change, and the length of the hunk with those it keeps. */
	let unchanged = 0;
	let kept = 0;
	let oldLine = 1;
	let newLine = 1;
	const close = (): void => {
		if (!hunk) return;
		const extra = Math.max(0, unchanged - DIFF_CONTEXT_LINES);
		if (extra > 0) hunk.lines.length = kept;
		hunk.oldLines = oldLine - extra - hunk.oldStart;
		hunk.newLines = newLine - extra - hunk.newStart;
		// A side without lines starts at the line before.
		if (hunk.oldLines === 0) hunk.oldStart--;
		if (hunk.newLines === 0) hunk.newStart--;
		hunks.push(hunk);
		hunk = undefined;
	};
	lines.forEach((line, at) => {
		const tag = line[0];
		if (tag === "\\") {
			hunk?.lines.push(line);
			return;
		}
		if (tag === " ") {
			unchanged++;
			hunk?.lines.push(line);
			if (hunk && unchanged === DIFF_CONTEXT_LINES) kept = hunk.lines.length;
			oldLine++;
			newLine++;
			if (unchanged > 2 * DIFF_CONTEXT_LINES) close();
			return;
		}
		if (!hunk) {
			const before = Math.min(unchanged, DIFF_CONTEXT_LINES);
			hunk = {
				oldStart: oldLine - before,
				oldLines: 0,
				newStart: newLine - before,
				newLines: 0,
				lines: lines.slice(at - before, at),
			};
		}
		unchanged = 0;
		hunk.lines.push(line);
		if (tag === "-") oldLine++;
		else newLine++;
	});
	close();
	return hunks;
}

/** See the module docs. */
export class ChangesAppModel extends ReviewAppModel<SessionFile> {
	readonly store: ChangesStore;
	readonly sidebar: ChangesSidebarModel;
	#refreshes = 0;
	/** The status that says why the session could not be read. */
	#readError: unknown;

	constructor(changes: SessionChanges, options: ReviewAppOptions) {
		super(options);
		this.store = new ChangesStore(changes);
		this.sidebar = new ChangesSidebarModel(this.store, {
			onChange: () => this.#sync(),
			onFocusDiff: () => this.setFocus("diff"),
			onScope: (id, scope) => {
				const loading = this.store.setScope(id, scope);
				this.sidebar.selectGroup(id);
				void loading.then(() => this.#sync());
			},
			onOpen: id => void this.#open(id),
			onCommit: (id, commit) => {
				const loading = this.store.toggleCommit(id, commit);
				this.#sync();
				void loading.then(() => this.#sync());
			},
		});
	}

	run(): Promise<void> {
		this.showFile(null);
		void this.#read();
		return this.done.promise;
	}

	override dispose(): void {
		super.dispose();
		this.store.dispose();
	}

	async #read(): Promise<void> {
		try {
			const read = await this.store.read(() => this.#sync());
			if (read && this.#readError !== undefined && this.status.peek() === this.#readError)
				this.status.set({ text: "", tone: "dim", sticky: false, at: 0 });
		} catch (error) {
			this.setError(messageOf(error));
			this.#readError = this.status.peek();
		}
	}

	/** Open a remote folder and load what it shows. */
	async #open(id: string): Promise<void> {
		const opening = this.store.open(id);
		this.#sync();
		const opened = await opening;
		this.#sync();
		const home = this.sidebar.homeOf(id);
		if (!opened || home === undefined) return;
		// To a worktree that is open already, the folder adds only who wrote the files Git lists.
		const { files, commit } = this.store.entries.peek().get(home) ?? {};
		if (home !== id && !files && !commit) return;
		await this.store.load(home);
		this.#sync();
	}

	/**
	 * Read the session again, and what the selected worktree, the pane and the other worktrees on this
	 * machine show. Only the newest refresh goes on after the read, with the selection and scope of that
	 * moment; what the read itself resets, the store and the sidebar bring back.
	 */
	async #refresh(): Promise<void> {
		// The list of workers hides which worktree is selected.
		if (untrack(this.sidebar.picking)) this.sidebar.toggleWorkers();
		// The row of a repository or host stands for the worktree of the file it shows.
		const shown = untrack(this.currentFile);
		const home = (shown && this.sidebar.homeOf(shown.groupId)) ?? "";
		const refresh = ++this.#refreshes;
		const replaced = (): boolean => this.disposed || refresh !== this.#refreshes;
		await this.#read();
		if (replaced()) return;
		const entry = untrack(this.sidebar.selectedGroup) ?? this.store.entries.peek().get(home);
		// None of them waits for another one, or for a host.
		for (const id of this.store.comparedHere()) {
			if (id !== entry?.group.id)
				void this.store.load(id).then(() => {
					if (!replaced()) this.#syncReloaded(id);
				});
		}
		if (entry) {
			await this.store.restore(entry.group.id);
			if (replaced()) return;
			await this.store.load(entry.group.id);
			if (replaced()) return;
		}
		this.#syncReloaded(entry?.group.id, true);
	}

	/**
	 * A refresh has loaded the group `id`. While the shown file's own worktree still loads, the pane keeps
	 * that file: under the row of a repository, another worktree's file would take its place.
	 */
	#syncReloaded(id: string | undefined, reload = false): void {
		const shown = untrack(this.currentFile);
		const home = shown && this.sidebar.homeOf(shown.groupId);
		const entry = home ? this.store.entries.peek().get(home) : undefined;
		if (entry && home !== id && isLoading(entry)) return;
		this.#sync(reload || (entry !== undefined && home === id));
	}

	/**
	 * Show what is selected: its file, the first file listed under it, or why there is none. The file
	 * already shown is loaded again when its row changed, or with `reload`.
	 */
	#sync(reload = false): void {
		if (this.disposed) return;
		this.sidebar.settle();
		const shown = untrack(this.currentFile);
		if (untrack(this.sidebar.picking)) {
			if (reload) this.showFile(shown);
			return;
		}
		const files = this.sidebar.selectedFiles();
		const file = files.find(item => item.key === shown?.key) ?? files[0];
		if (!file) this.showFile(null);
		else if (
			reload ||
			file.key !== shown?.key ||
			file.additions !== shown.additions ||
			file.deletions !== shown.deletions ||
			file.kind !== shown.kind
		)
			this.showFile(file);
	}

	async loadContents(
		file: SessionFile,
		_onProgress: (update: FileStreamUpdate) => void,
		signal: AbortSignal,
	): Promise<ReviewContents | string> {
		let diff: string;
		try {
			diff = await this.store.diff(file.groupId, file.scope, file.source, signal);
		} catch (error) {
			return messageOf(error);
		}
		const { contentMissing } = file;
		// Every line of a hunk is prefixed: only a hunk header starts with `@@`.
		if ((!contentMissing || contentMissing === "unrecorded") && /^@@/m.test(diff)) {
			const recorded =
				contentMissing === "unrecorded"
					? diff.slice(diff.search(/^@@/m)).split("\n").map(displayLine).join("\n")
					: undefined;
			return { kind: "text", ...diffSides(diff), recorded };
		}
		if (contentMissing) return NO_CONTENT[contentMissing];
		return file.kind === "renamed" ? `Renamed from ${file.origPath}` : "No differences in the text";
	}

	noFileMessage(): string {
		const row = untrack(this.sidebar.selected);
		// Whatever is known of the open commit says nothing about another one.
		if (row?.kind === "commit" && !row.open) return CLOSED_COMMIT;
		// Nor does what is known of a folder say anything about the rows folded into one in it.
		if (row?.kind === "bundle") return NO_FILE;
		const entry = untrack(this.sidebar.selectedGroup);
		// The files of such a row are only folded: the commits listed beside them are not the reason.
		const folded = entry !== undefined && row?.kind !== "commit" && untrack(() => this.sidebar.listsRecorded(entry));
		const about = folded ? { ...entry, commits: undefined, commit: undefined } : entry;
		const hidden = about && untrack(() => this.sidebar.allHidden(about));
		if (hidden !== undefined) return hidden;
		if (about && isLoading(about)) return "Loading…";
		const { group, scope, files, commit, commits, opening } = about ?? {};
		const failure = opening?.error ?? files?.error ?? commits?.error ?? commit?.error ?? group?.reason;
		if (failure) return displayLine(failure);
		if (commits?.value?.length && !commit) return CLOSED_COMMIT;
		if (commit?.value?.length === 0) return NO_COMMIT_CHANGES;
		if (scope === "commits" && commits?.value?.length === 0) return NO_COMMITS;
		if (scope === "uncommitted" && files?.value?.length === 0) return NO_UNCOMMITTED;
		if (scope === "branch" && files?.value?.length === 0) return NO_BRANCH_CHANGES;
		if (untrack(this.store.entries).size > 0) return NO_FILE;
		if (untrack(this.store.reading)) return "Reading the session…";
		const unreadable = untrack(this.store.failure);
		if (unreadable !== undefined) return `The session could not be read: ${unreadable}`;
		const unread = untrack(this.store.unread);
		// Not every command on a host names the folder it changed.
		return unread > 0 ? `No changes found. ${unreadNote(unread)}` : "No changes recorded in this session";
	}

	emptyHint(): string {
		return this.pane.emptyMessage === NO_FILE ? "Pick a file on the right to see its changes." : "";
	}

	scopeChip(file: SessionFile): { text: string; tone: "success" | "warning" | "accent" } {
		if (file.contentMissing === "unrecorded") return { text: "Recorded lines only", tone: "warning" };
		if (typeof file.scope === "object") return { text: file.scope.commit.slice(0, 7), tone: "accent" };
		return { text: SCOPE_LABEL[file.scope], tone: file.scope === "uncommitted" ? "warning" : "accent" };
	}

	placeLabel(): string {
		return "Session changes";
	}

	override handleAppKey(id: string): boolean {
		switch (id) {
			case "f":
				this.setFocus("sidebar");
				this.sidebar.toggleWorkers();
				return true;
			case "s":
				this.sidebar.cycleScope();
				return true;
			case "t":
				this.sidebar.toggleStyle();
				return true;
			case "r":
				void this.#refresh();
				return true;
		}
		return false;
	}
}
