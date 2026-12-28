/**
 * The `omp git` app: repository review in one screen. A header (the shown
 * file, its `+a −d`, key hints or the latest status, the content kind, Stage
 * file, close), a toolbar (scope chip, change navigation, the view switch,
 * whitespace and wrap toggles), the diff pane, and the sidebar (the change
 * lists and commit form, or the HEAD commit on a clean tree).
 *
 * The app owns the flow between the panes and the repository: it refreshes
 * the model every two seconds, streams the selected file into the pane,
 * carries out the sidebar's actions (stage, unstage, discard with a second
 * press to confirm, AI staging, commit message generation, commit) and the
 * pane's hunk and line actions, and routes keys and the pointer to the pane
 * with the keyboard.
 */
import { untrack } from "@oh-my-pi/pi-tui";
import { buildLineSelectionPatch, type HunkBlock } from "../../../cli/git-tui/model/diff-pane";
import type { GitTuiHost } from "../../../cli/git-tui/model/git-tui";
import type { SidebarAction } from "../../../cli/git-tui/model/sidebar";
import type { ChangedFile, FileContents, FileStreamUpdate, GitTuiModel } from "../../../cli/git-tui/model/state";
import { formatKey } from "@oh-my-pi/pi-tui/theme/keys";
import type { HunkAction } from "./diff-pane-model";
import { ReviewAppModel, type ReviewAppOptions } from "./review-model";
import { SidebarModel } from "./sidebar-model";

const REFRESH_MS = 2_000;

/** A key as status messages name it (`⌦`, `x`). */
const keyHint = (key: string): string => formatKey(key, { preset: "unicode", platform: process.platform });

/** See the module docs. */
export class GitAppModel extends ReviewAppModel {
	readonly host: GitTuiHost;
	readonly model: GitTuiModel;
	readonly sidebar: SidebarModel;
	#generationAbort: AbortController | null = null;
	#aiStageAbort: AbortController | null = null;
	#refreshTimer: NodeJS.Timeout | undefined;
	#busy = false;
	#pendingDiscard: string | null = null;

	constructor(host: GitTuiHost, options: ReviewAppOptions) {
		super(options);
		this.host = host;
		this.model = host.model;
		this.sidebar = new SidebarModel(() => this.model, {
			onSelectFile: file => this.showFile(file),
			onAction: action => void this.runSidebarAction(action),
			onFocusDiff: () => this.setFocus("diff"),
		});
		this.sidebar.setFocused(true);
	}

	/** Refresh, then keep refreshing until the app closes; resolves on close. */
	async run(): Promise<void> {
		await this.refresh(true);
		if (!this.disposed) this.#refreshTimer = setInterval(() => void this.refresh(false), REFRESH_MS);
		return this.done.promise;
	}

	override dispose(): void {
		super.dispose();
		this.#generationAbort?.abort();
		this.#aiStageAbort?.abort();
		clearInterval(this.#refreshTimer);
	}

	// ── data ───────────────────────────────────────────────────────────────

	/** Re-read the repository (`force`: even when nothing changed). */
	async refresh(force: boolean): Promise<void> {
		if (this.disposed) return;
		try {
			const changed = await this.model.refresh();
			if (!changed && !force) return;
			this.#syncSidebar(true);
			this.#loadDeferredDetails();
		} catch (error) {
			this.setError(error);
		}
	}

	/** Re-read the sidebar; reload the shown file when asked or when it is gone. */
	#syncSidebar(reloadCurrent: boolean): void {
		const suggested = this.sidebar.reconcile();
		const current = untrack(this.currentFile);
		const all = [...this.model.unstaged, ...this.model.staged, ...(this.model.headCommit?.files ?? [])];
		const stillExists =
			current !== null && all.some(candidate => candidate.path === current.path && candidate.area === current.area);
		const file = stillExists ? current : suggested;
		const same = file !== null && current !== null && file.path === current.path && file.area === current.area;
		if (reloadCurrent || !same) this.showFile(file);
	}

	#loadDeferredDetails(): void {
		const apply = (changed: boolean): void => {
			if (changed && !this.disposed) this.#syncSidebar(false);
		};
		const fail = (error: unknown): void => {
			if (!this.disposed) this.setError(error);
		};
		void this.model.loadChangeStats().then(apply, fail);
		if (this.model.clean) void this.model.loadHeadFiles().then(apply, fail);
	}

	override patchTargetFor(file: ChangedFile): "stage" | "unstage" | null {
		if (file.area === "unstaged") return file.kind === "untracked" || file.kind === "conflicted" ? null : "stage";
		return file.area === "staged" ? "unstage" : null;
	}

	loadContents(
		file: ChangedFile,
		onProgress: (update: FileStreamUpdate) => void,
		signal: AbortSignal,
	): Promise<FileContents> {
		return this.model.streamContents(file, onProgress, signal);
	}

	noFileMessage(): string {
		return this.model.clean && !this.model.headCommit ? "No commits yet" : "No changes";
	}

	emptyHint(): string {
		return this.model.clean ? "The working tree is clean." : "Pick a file on the right to see its changes.";
	}

	scopeChip(file: ChangedFile): { text: string; tone: "success" | "warning" | "accent" } {
		if (file.area === "staged") return { text: "Staged", tone: "success" };
		if (file.area === "unstaged")
			return { text: file.kind === "untracked" ? "Untracked" : "Unstaged", tone: "warning" };
		return { text: this.model.headCommit?.shortSha ?? "commit", tone: "accent" };
	}

	placeLabel(): string {
		return this.model.branch ?? "detached";
	}

	override stageVerb(file: ChangedFile): "Stage" | "Unstage" | null {
		return file.area === "unstaged" ? "Stage" : file.area === "staged" ? "Unstage" : null;
	}

	// ── actions ────────────────────────────────────────────────────────────

	/** Carry out a sidebar action (discards ask for a second press first). */
	async runSidebarAction(action: SidebarAction): Promise<void> {
		if (action.type === "discard") {
			const key = action.selection.files.map(file => `${file.area}:${file.path}`).join("\0");
			if (this.#pendingDiscard !== key) {
				this.#pendingDiscard = key;
				this.setStatus(
					"warning",
					`Discard changes to ${action.selection.label}? Press ${keyHint("delete")} again to confirm`,
				);
				return;
			}
			this.#pendingDiscard = null;
		}
		if (this.#busy) return;
		this.#busy = true;
		try {
			switch (action.type) {
				case "discard":
					await this.model.discard(action.selection.files);
					this.setStatus("success", `Discarded ${action.selection.label}`);
					break;
				case "stage":
					await this.model.stage(action.selection?.files);
					this.setStatus("success", action.selection ? `Staged ${action.selection.label}` : "Staged all changes");
					break;
				case "unstage":
					await this.model.unstage(action.selection?.files);
					this.setStatus(
						"success",
						action.selection ? `Unstaged ${action.selection.label}` : "Unstaged all changes",
					);
					break;
				case "stage-ai":
					await this.#aiStage(action.prompt);
					break;
				case "generate":
					await this.#generate();
					break;
				case "commit":
					if (action.stageAll) await this.model.stage();
					await this.model.commit(action.message, { amend: action.amend });
					this.sidebar.clearForm();
					this.setStatus("success", action.amend ? "Amended commit" : "Created commit");
					break;
			}
			await this.refresh(true);
		} catch (error) {
			this.setError(error);
		} finally {
			this.#busy = false;
		}
	}

	async #aiStage(prompt: string): Promise<void> {
		const abort = new AbortController();
		this.#aiStageAbort = abort;
		this.setStatus("accent", `Filtering changes: ${prompt}`);
		try {
			const outcome = await this.host.aiStage({
				cwd: this.model.cwd,
				instruction: prompt,
				files: this.model.unstaged,
				signal: abort.signal,
				onProgress: message => {
					if (!this.disposed) this.setStatus("dim", message);
				},
			});
			if (outcome.stagedHunks === 0 && outcome.wholeFiles === 0) {
				this.setStatus("warning", `No changes matched "${prompt}"`);
				return;
			}
			const parts: string[] = [];
			if (outcome.stagedHunks > 0) parts.push(`${outcome.stagedHunks} of ${outcome.totalHunks} hunks`);
			if (outcome.wholeFiles > 0)
				parts.push(`${outcome.wholeFiles} whole file${outcome.wholeFiles === 1 ? "" : "s"}`);
			this.setStatus(
				"success",
				`Staged ${parts.join(" + ")} (${outcome.matchedFiles}/${outcome.totalFiles} files matched)`,
			);
		} finally {
			if (this.#aiStageAbort === abort) this.#aiStageAbort = null;
		}
	}

	async #generate(): Promise<void> {
		const abort = new AbortController();
		this.#generationAbort = abort;
		this.sidebar.setGenerating(true);
		this.setStatus("accent", "Generating commit message…");
		try {
			const generated = await this.host.generateCommitMessage({
				cwd: this.model.cwd,
				stageIfEmpty: true,
				signal: abort.signal,
				onProgress: message => {
					if (!this.disposed) this.setStatus("dim", message);
				},
			});
			this.sidebar.setGeneratedCommit(generated.commit);
			if (generated.validationError) {
				this.setStatus("warning", `Generated message needs review: ${generated.validationError}`);
			} else {
				this.setStatus(
					"success",
					generated.stagedAll ? "Staged all changes and generated commit message" : "Generated commit message",
				);
			}
		} finally {
			if (this.#generationAbort === abort) this.#generationAbort = null;
			this.sidebar.setGenerating(false);
		}
	}

	override onHunkAction(hunk: HunkBlock, action: HunkAction): void {
		void this.#hunkAction(hunk, action);
	}

	async #hunkAction(hunk: HunkBlock, action: HunkAction): Promise<void> {
		if (!hunk.patch) return;
		if (action === "discard" && this.#pendingDiscard !== hunk.patch) {
			this.#pendingDiscard = hunk.patch;
			this.setStatus("warning", `Discard hunk? Press ${keyHint("x")} (or click) again to confirm`);
			return;
		}
		this.#pendingDiscard = null;
		if (this.#busy) return;
		this.#busy = true;
		try {
			if (action === "stage") await this.model.applyPatch(hunk.patch, { cached: true });
			else if (action === "unstage") await this.model.applyPatch(hunk.patch, { cached: true, reverse: true });
			else await this.model.applyPatch(hunk.patch, { reverse: true });
			this.setStatus(
				"success",
				action === "stage" ? "Staged hunk" : action === "unstage" ? "Unstaged hunk" : "Discarded hunk",
			);
			await this.refresh(true);
		} catch (error) {
			this.setError(error);
		} finally {
			this.#busy = false;
		}
	}

	/** Stage/unstage/discard the selected lines of the shown file. */
	async #lineAction(action: HunkAction): Promise<void> {
		const doc = this.pane.doc;
		const span = this.pane.selection;
		if (!doc || !span) return;
		const patch = buildLineSelectionPatch(doc, span.from, span.to, action === "stage" ? "apply" : "revert");
		if (!patch) {
			this.setStatus("warning", "Selection contains no changes");
			return;
		}
		if (action === "discard" && this.#pendingDiscard !== patch) {
			this.#pendingDiscard = patch;
			this.setStatus("warning", `Discard selected lines? Press ${keyHint("x")} again to confirm`);
			return;
		}
		this.#pendingDiscard = null;
		if (this.#busy) return;
		this.#busy = true;
		try {
			await this.model.applyPatch(patch, { cached: action !== "discard" });
			this.pane.clearSelection();
			this.setStatus(
				"success",
				action === "stage"
					? "Staged selection"
					: action === "unstage"
						? "Unstaged selection"
						: "Discarded selection",
			);
			await this.refresh(true);
		} catch (error) {
			this.setError(error);
		} finally {
			this.#busy = false;
		}
	}

	stageCurrentFile(): void {
		const file = untrack(this.currentFile);
		if (!file) return;
		const selection = { files: [file], label: file.path };
		if (file.area === "unstaged") void this.runSidebarAction({ type: "stage", selection });
		else if (file.area === "staged") void this.runSidebarAction({ type: "unstage", selection });
	}

	#discardCurrentFile(): void {
		const file = untrack(this.currentFile);
		if (!file || file.area === "commit") return;
		void this.runSidebarAction({ type: "discard", selection: { files: [file], label: file.path } });
	}

	// ── input ──────────────────────────────────────────────────────────────

	override handleAppKey(id: string): boolean {
		if (id === "r") return (void this.refresh(true), true);
		if (id !== "c") return false;
		if (this.sidebar.focusCommitForm()) this.setFocus("sidebar");
		return true;
	}

	override handleDiffKey(id: string): void {
		const target = this.pane.patchTarget;
		// Hunk-view rows do not map back to document rows: the keys act on the focused hunk there.
		const hunk = this.pane.mode === "hunk" ? this.pane.currentHunk : null;
		switch (id) {
			case "space":
				if (target && hunk) void this.#hunkAction(hunk, target);
				else if (target && this.pane.selection) void this.#lineAction(target);
				return;
			case "s":
			case "u":
				if (this.pane.selection?.explicit && target) void this.#lineAction(target);
				else if (hunk && target) void this.#hunkAction(hunk, target);
				else this.stageCurrentFile();
				return;
			case "x":
				if (target !== "stage") return;
				if (this.pane.selection?.explicit) void this.#lineAction("discard");
				else if (hunk) void this.#hunkAction(hunk, "discard");
				return;
			case "delete":
				this.#discardCurrentFile();
		}
	}

	override runAction(act: string): boolean {
		if (act !== "stage-file") return super.runAction(act);
		this.stageCurrentFile();
		return true;
	}
}
