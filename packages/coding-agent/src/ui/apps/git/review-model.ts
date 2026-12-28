/**
 * What the fullscreen review apps (`omp git`, `/changes`) share: a diff pane beside a sidebar of
 * changed files, with the header and toolbar over them.
 *
 * The base loads the selected file into the pane, keeps the view settings (mode, wrap, whitespace),
 * the status message and the help sheet, and routes keys and the pointer to the pane with the
 * keyboard. An app adds its sidebar, where the contents come from, and its own keys and actions.
 */
import { type Accessor, batch, type KeyEvent, type ScrollRequest, signal, untrack } from "@oh-my-pi/pi-tui";
import type { MouseEvent } from "@oh-my-pi/pi-tui/driver/contract";
import type { HunkBlock, WhitespaceMode } from "../../../cli/git-tui/model/diff-pane";
import type {
	AssetFileContents,
	ChangedFile,
	FileStreamUpdate,
	TextFileContents,
} from "../../../cli/git-tui/model/state";
import { DiffPaneModel, type HunkAction, type ViewMode } from "./diff-pane-model";
import { buildDiffDocument } from "./document";

const STATUS_TTL_MS = 6_000;

/** Both sides of the shown file. */
export type ReviewContents =
	| AssetFileContents
	| (Pick<TextFileContents, "kind" | "oldText" | "newText"> &
			Partial<Pick<TextFileContents, "streamResult">> & {
				/** See `DiffBuildOptions.recorded`. */
				readonly recorded?: string;
			});

/** Which pane holds the keyboard. */
export type GitFocus = "diff" | "sidebar";

/** Tone of a status message (its color in the header, its span token natively). */
export type StatusTone = "success" | "warning" | "error" | "accent" | "dim";

/** The views in `1`–`4` order. */
export const VIEW_ORDER: readonly ViewMode[] = ["file", "split", "inline", "hunk"];

/** Columns below which the native layout stacks the sidebar under the diff. */
export const NARROW_COLS = 100;

/** A clickable range of the header or toolbar: columns `[from, to)` running `act`. */
export interface ChromeHit {
	readonly from: number;
	readonly to: number;
	readonly act: string;
}

/** How the terminal splits the screen at a width. */
export interface GitLayout {
	readonly sidebarWidth: number;
	readonly centerWidth: number;
	readonly contentHeight: number;
}

/** The split at `width` × `height`: the sidebar takes 30% (30–48 cells), the diff the rest. */
export function gitLayout(width: number, height: number): GitLayout {
	const sidebarWidth = Math.max(30, Math.min(48, Math.floor(width * 0.3)));
	return { sidebarWidth, centerWidth: width - sidebarWidth - 1, contentHeight: Math.max(10, height) - 2 };
}

/** Options of a {@link ReviewAppModel}. */
export interface ReviewAppOptions {
	/** Terminal columns (the native layout stacks below {@link NARROW_COLS}). */
	readonly columns: Accessor<number>;
	/** The app closed (`q`, escape, ⌃C, the close button). */
	onExit?(): void;
}

/** The sidebar as the app drives it. */
export interface ReviewSidebar<F extends ChangedFile> {
	/** A text field owns the keys: the app's shortcuts stand back. */
	editing(): unknown;
	setFocused(focused: boolean): void;
	/** Select the next/previous file, from `from` (the file the diff shows) or the selection. False at the end. */
	selectAdjacentFile(direction: 1 | -1, from?: F | null): boolean;
	handleEscape(): boolean;
	handleKey(key: KeyEvent): boolean;
	handleWheel(delta: number): void;
	/** A left click at sidebar-local cell (`row`, `col`) of the last layout. */
	handleClick(row: number, col: number): void;
	/** A native action. False when it is not the sidebar's. */
	runAction(act: string): boolean;
}

/** See the module docs. */
export abstract class ReviewAppModel<F extends ChangedFile = ChangedFile> {
	readonly pane = new DiffPaneModel();
	abstract readonly sidebar: ReviewSidebar<F>;
	readonly columns: Accessor<number>;
	readonly focus = signal<GitFocus>("sidebar");
	readonly currentFile = signal<F | null>(null);
	readonly contents = signal<ReviewContents | null>(null);
	readonly whitespace = signal<WhitespaceMode>("off");
	readonly status = signal<{ text: string; tone: StatusTone; sticky: boolean; at: number }>({
		text: "",
		tone: "dim",
		sticky: false,
		at: 0,
	});
	/** Bumped when a status message expires. */
	readonly #statusClock = signal(0);
	readonly helpOpen = signal(false);
	readonly #options: ReviewAppOptions;
	/** For subclasses: resolves when the app closes, see {@link run}. */
	readonly done = Promise.withResolvers<void>();
	/** For subclasses: set once the app is closed; late answers are dropped. */
	disposed = false;
	#loadSeq = 0;
	#loadAbort: AbortController | null = null;
	#highlightAbort: AbortController | null = null;
	#statusTimer: NodeJS.Timeout | undefined;
	/** Set only while {@link #selectFile} picks a file, whose {@link showFile} takes it. */
	#pendingHunkEdge: "last" | null = null;
	#layout: GitLayout = gitLayout(120, 30);
	#headerHits: readonly ChromeHit[] = [];
	#toolbarHits: readonly ChromeHit[] = [];

	constructor(options: ReviewAppOptions) {
		this.columns = options.columns;
		this.#options = options;
	}

	// ── what an app supplies ───────────────────────────────────────────────

	/** Start loading; resolves when the app closes. */
	abstract run(): Promise<void>;
	/** For subclasses: read both sides of `file`, or why there is no diff to show. */
	abstract loadContents(
		file: F,
		onProgress: (update: FileStreamUpdate) => void,
		signal: AbortSignal,
	): Promise<ReviewContents | string>;
	/** For subclasses: the pane's message while no file is selected. */
	abstract noFileMessage(): string;
	/** A second line under the pane's message (native). */
	abstract emptyHint(): string;
	/** What the shown file is compared against. */
	abstract scopeChip(file: F): { readonly text: string; readonly tone: "success" | "warning" | "accent" };
	/** Shown in the scope chip's place while no file is selected. */
	abstract placeLabel(): string;
	/** The toolbar's stage button for `file`; null draws none. */
	stageVerb(_file: F): "Stage" | "Unstage" | null {
		return null;
	}
	/** For subclasses: which hunk buttons `file` gets. */
	patchTargetFor(_file: F): "stage" | "unstage" | null {
		return null;
	}
	/** For subclasses: a shortcut of the app, whichever pane has the keyboard. True when consumed. */
	handleAppKey(_id: string): boolean {
		return false;
	}
	/** For subclasses: a key of the diff pane besides moving and scrolling. */
	handleDiffKey(_id: string): void {}
	/** For subclasses: a hunk button was clicked. */
	onHunkAction(_hunk: HunkBlock, _action: HunkAction): void {}

	// ── lifetime ───────────────────────────────────────────────────────────

	/** Close the app. */
	quit(): void {
		this.done.resolve();
		this.#options.onExit?.();
	}

	dispose(): void {
		this.disposed = true;
		this.#loadAbort?.abort();
		this.#highlightAbort?.abort();
		clearTimeout(this.#statusTimer);
	}

	// ── data ───────────────────────────────────────────────────────────────

	/** For subclasses: load `file` into the pane; null shows {@link noFileMessage}. */
	showFile(file: F | null): void {
		this.#loadAbort?.abort();
		this.#loadAbort = null;
		this.#highlightAbort?.abort();
		this.#highlightAbort = null;
		const seq = ++this.#loadSeq;
		const edge = this.#pendingHunkEdge;
		batch(() => {
			this.currentFile.set(file);
			this.contents.set(null);
			this.pane.patchTarget = file ? this.patchTargetFor(file) : null;
			if (!file) {
				this.pane.emptyMessage = this.noFileMessage();
				this.pane.setDocument(null, "empty");
			} else this.pane.startStream(file.path);
		});
		if (!file) return;
		const abort = new AbortController();
		this.#loadAbort = abort;
		this.loadContents(
			file,
			update => {
				if (seq === this.#loadSeq && !this.disposed) this.pane.updateStream(update);
			},
			abort.signal,
		)
			.then(contents => {
				if (seq !== this.#loadSeq || this.disposed) return;
				if (this.#loadAbort === abort) this.#loadAbort = null;
				if (typeof contents === "string") {
					this.pane.emptyMessage = contents;
					this.pane.setDocument(null, "empty");
					return;
				}
				this.contents.set(contents);
				this.#rebuildDocument();
				if (edge) this.pane.seekHunk(edge);
			})
			.catch(error => {
				if (seq !== this.#loadSeq || abort.signal.aborted) return;
				this.#showFailure(error);
			});
	}

	/** Say why the selected file cannot be shown: a view must not end the session. */
	#showFailure(error: unknown): void {
		this.setError(error);
		this.pane.emptyMessage = untrack(this.status).text;
		this.pane.setDocument(null, "empty");
	}

	/** Build the pane's document from the loaded contents (view toggles re-run it). */
	#rebuildDocument(): void {
		const file = untrack(this.currentFile);
		const contents = untrack(this.contents);
		if (!file || !contents) return;
		this.#highlightAbort?.abort();
		this.#highlightAbort = null;
		if (contents.kind === "asset") {
			this.pane.setAsset(file.path, contents.old, contents.new);
			return;
		}
		const doc = buildDiffDocument(contents.oldText, contents.newText, file.path, {
			whitespace: untrack(this.whitespace),
			streamResult: contents.streamResult,
			recorded: contents.recorded,
		});
		this.pane.setDocument(doc, "ready");
		const abort = new AbortController();
		this.#highlightAbort = abort;
		void this.pane.highlightAsync(abort.signal).catch(() => undefined);
	}

	/** Show `text` in the header for six seconds. */
	setStatus(tone: StatusTone, text: string): void {
		this.status.set({ text, tone, sticky: false, at: Date.now() });
		clearTimeout(this.#statusTimer);
		this.#statusTimer = setTimeout(() => this.#statusClock.update(v => v + 1), STATUS_TTL_MS);
		this.#statusTimer.unref?.();
	}

	/** For subclasses: a one-line error that stays until the next status. */
	setError(error: unknown): void {
		const message = error instanceof Error ? error.message : String(error);
		clearTimeout(this.#statusTimer);
		this.status.set({ text: message.replace(/\s+/g, " ").trim(), tone: "error", sticky: true, at: Date.now() });
	}

	/** The status message while it shows. */
	visibleStatus(): { text: string; tone: StatusTone } | null {
		this.#statusClock();
		const status = this.status();
		if (status.text === "") return null;
		return status.sticky || Date.now() - status.at < STATUS_TTL_MS ? status : null;
	}

	// ── view ───────────────────────────────────────────────────────────────

	setFocus(focus: GitFocus): void {
		batch(() => {
			this.focus.set(focus);
			this.sidebar.setFocused(focus === "sidebar");
			this.pane.focused = focus === "diff";
		});
	}

	setMode(mode: ViewMode): void {
		this.pane.setMode(mode);
	}

	/** Exact → ignore whitespace → ignore formatting and imports. */
	cycleWhitespace(): void {
		const next = { off: "whitespace", whitespace: "formatting", formatting: "off" } as const;
		const mode = next[untrack(this.whitespace)];
		this.whitespace.set(mode);
		this.setStatus(
			"dim",
			mode === "off"
				? "Showing all changes"
				: mode === "whitespace"
					? "Ignoring whitespace-only line changes"
					: "Ignoring formatting and import-only changes",
		);
		try {
			this.#rebuildDocument();
		} catch (error) {
			this.#showFailure(error);
		}
	}

	/** Next/previous change, rolling into the adjacent file at the edges. */
	jumpHunkOrFile(direction: 1 | -1): void {
		if (this.pane.jumpHunk(direction)) return;
		this.#selectFile(direction, direction < 0 ? "last" : "first");
	}

	#selectFile(direction: 1 | -1, edge: "first" | "last" = "first"): void {
		this.#pendingHunkEdge = edge === "last" ? "last" : null;
		this.sidebar.selectAdjacentFile(direction, untrack(this.currentFile));
		this.#pendingHunkEdge = null;
	}

	toggleHelp(): void {
		this.helpOpen.update(open => !open);
	}

	// ── input ──────────────────────────────────────────────────────────────

	#moveDiffCursor(delta: number, by: ScrollRequest["by"]): true {
		this.pane.moveCursor(delta, false);
		if (this.pane.doc) this.pane.requestScroll(by);
		return true;
	}

	/** A key nothing else consumed. */
	handleKey(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		const id = key.id;
		if (id === "ctrl+c") return (this.quit(), true);
		if (id === "tab" || id === "shift+tab") {
			this.setFocus(untrack(this.focus) === "diff" ? "sidebar" : "diff");
			return true;
		}
		const focus = untrack(this.focus);
		if (id === "escape") {
			if (focus === "sidebar" && this.sidebar.handleEscape()) return true;
			if (focus === "diff" && this.pane.clearSelection()) return true;
			this.quit();
			return true;
		}
		if (!(focus === "sidebar" && untrack(() => this.sidebar.editing()))) {
			const text = key.text;
			if (id === "q") return (this.quit(), true);
			if (id === "alt+down" || id === "super+alt+down") return (this.jumpHunkOrFile(1), true);
			if (id === "alt+up" || id === "super+alt+up") return (this.jumpHunkOrFile(-1), true);
			if (text === "]") return (this.#selectFile(1), true);
			if (text === "[") return (this.#selectFile(-1), true);
			if (id === "v") return (this.pane.cycleMode(), true);
			if (text !== undefined && text >= "1" && text <= "4" && text.length === 1) {
				return (this.setMode(VIEW_ORDER[Number(text) - 1]!), true);
			}
			if (id === "w") return (this.pane.toggleWrap(), true);
			if (id === "b") return (this.cycleWhitespace(), true);
			if (text === "?") return (this.toggleHelp(), true);
			if (this.handleAppKey(id)) return true;
		}
		if (focus === "sidebar") return this.sidebar.handleKey(key);
		const page = Math.max(1, this.#layout.contentHeight - 2);
		switch (id) {
			case "shift+up":
				return (this.pane.moveCursor(-1, true), true);
			case "shift+down":
				return (this.pane.moveCursor(1, true), true);
			case "up":
			case "k":
				return this.#moveDiffCursor(-1, "line-up");
			case "down":
			case "j":
				return this.#moveDiffCursor(1, "line-down");
			case "pageUp":
				return this.#moveDiffCursor(-page, "page-up");
			case "pageDown":
				return this.#moveDiffCursor(page, "page-down");
			case "left":
			case "h":
				return (this.pane.scrollLeftBy(-8), true);
			case "right":
			case "l":
				return (this.pane.scrollLeftBy(8), true);
			case "home":
			case "g":
				this.pane.cursorToEdge("start");
				if (this.pane.doc) this.pane.requestScroll("start");
				return true;
			case "end":
			case "shift+g":
				this.pane.cursorToEdge("end");
				if (this.pane.doc) this.pane.requestScroll("end");
				return true;
			case "enter":
				return (this.jumpHunkOrFile(1), true);
		}
		this.handleDiffKey(id);
		return true;
	}

	/** Record the terminal layout and the header/toolbar buttons of the last paint. */
	recordChrome(layout: GitLayout, header: readonly ChromeHit[], toolbar: readonly ChromeHit[]): void {
		this.#layout = layout;
		this.#headerHits = header;
		this.#toolbarHits = toolbar;
	}

	/** A toolbar/header/native action. False when it is not the app's. */
	runAction(act: string): boolean {
		switch (act) {
			case "prev-hunk":
				this.jumpHunkOrFile(-1);
				return true;
			case "next-hunk":
				this.jumpHunkOrFile(1);
				return true;
			case "whitespace":
				this.cycleWhitespace();
				return true;
			case "wrap":
				this.pane.toggleWrap();
				return true;
			case "help":
				this.toggleHelp();
				return true;
			case "close":
				this.quit();
				return true;
		}
		if (act.startsWith("view:")) {
			const mode = VIEW_ORDER.find(view => view === act.slice(5));
			if (mode) this.setMode(mode);
			return true;
		}
		return false;
	}

	/** A pointer event at app cell (`mouse.row`, `mouse.col`). */
	handleMouse(mouse: MouseEvent): boolean {
		const { centerWidth } = this.#layout;
		const wheel = mouse.button === "wheel-down" ? 1 : mouse.button === "wheel-up" ? -1 : 0;
		if (wheel !== 0) {
			if (mouse.row < 2) return true;
			if (mouse.col < centerWidth) this.pane.scrollBy(wheel * 3);
			else if (mouse.col > centerWidth) this.sidebar.handleWheel(wheel);
			return true;
		}
		if (mouse.button !== "left" || mouse.action !== "press") return true;
		if (mouse.row < 2) {
			const hits = mouse.row === 0 ? this.#headerHits : this.#toolbarHits;
			const hit = hits.find(candidate => mouse.col >= candidate.from && mouse.col < candidate.to);
			if (hit) this.runAction(hit.act);
			return true;
		}
		const line = mouse.row - 2;
		if (mouse.col > centerWidth) {
			if (untrack(this.focus) !== "sidebar") this.setFocus("sidebar");
			this.sidebar.handleClick(line, mouse.col - centerWidth - 1);
		} else if (mouse.col < centerWidth) {
			if (untrack(this.focus) !== "diff") this.setFocus("diff");
			const click = this.pane.clickAt(mouse.col, line, mouse.mods.includes("shift"));
			if (click?.type === "hunk-action") this.onHunkAction(click.hunk, click.action);
		}
		return true;
	}
}
