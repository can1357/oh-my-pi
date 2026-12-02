import type { ImageContent } from "@oh-my-pi/pi-ai";
import { batch, type KeyEvent, signal, type TextEdit, untrack } from "@oh-my-pi/pi-tui";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { matchesSelectCancel } from "../../../config/keybindings/matchers";
import { compactImageMarkers, formatVisionMarker } from "../../../modes/view-model/prompt/composer-attachments";
import { extractImagePastePathsFromText } from "../../../modes/view-model/prompt/custom-editor";
import { type DialogVim, UndoHistory, VimEditor } from "../../composer/vim-editor";
import { applyEdit } from "../../overlays/panels/common";
import { editLine, type LineState } from "../../overlays/settings/line-edit";

/** A committed note, with images indexed by its compacted markers. */
export interface SavedNote {
	readonly text: string;
	readonly images?: readonly ImageContent[];
}

interface Draft<T> {
	/** Identity of this opening, even when the same option or card is reopened. */
	readonly target: T;
	readonly line: LineState;
	readonly images: readonly ImageContent[];
}

/** The host's image paste entry points, enabled only for prompts that accept attachments. */
export interface NotePasteCallbacks {
	/** Read the clipboard when images are accepted, including an image-only bracketed paste. */
	onPasteImage?(): void;
	/** Attach each path from a paste made entirely of image paths. */
	onPasteImagePath?(path: string): void;
}

const EMPTY: LineState = { text: "", cursor: 0 };

/** The editor shared by an option note and a swipe card note. The owner decides where a saved note goes. */
export class NoteEditor<T extends object> {
	/** The open draft, including the stable identity of this editor opening. */
	readonly draft = signal<Draft<T> | undefined>(undefined);
	/** Vim editing state for hosts that show a mode badge or selection. */
	readonly vim: VimEditor | undefined;
	readonly #history: UndoHistory | undefined;
	readonly #pasteCallbacks: NotePasteCallbacks;

	constructor(pasteCallbacks: NotePasteCallbacks, vim?: DialogVim) {
		this.#pasteCallbacks = pasteCallbacks;
		if (!vim) return;
		this.#history = new UndoHistory();
		this.vim = new VimEditor({
			...vim,
			text: () => untrack(this.draft)?.line.text ?? "",
			cursor: () => untrack(this.draft)?.line.cursor ?? 0,
			set: (text, cursor) => {
				const draft = untrack(this.draft);
				if (draft) this.draft.set({ ...draft, line: { text, cursor } });
			},
			history: this.#history,
		});
	}

	/** Start a fresh draft from saved content. `target` must be new for each opening. */
	open(target: T, text: string, images: readonly ImageContent[] = []): void {
		if (untrack(this.draft)) return;
		batch(() => {
			this.draft.set({ target, line: text ? { text, cursor: text.length } : EMPTY, images });
			this.#history?.clear();
			this.vim?.begin();
		});
	}

	/** Discard the draft without changing the saved note. */
	keep(): void {
		this.draft.set(undefined);
	}

	/** Commit the draft, with undefined meaning deletion, and close atomically. */
	save(store: (target: T, note: SavedNote | undefined) => void): void {
		const draft = untrack(this.draft);
		if (!draft) return;
		const { text } = draft.line;
		let saved: SavedNote | undefined;
		if (text.trim() !== "") {
			const compacted = compactImageMarkers(text, draft.images.length, { byAppearance: true });
			const images = compacted ? compacted.keep.map(index => draft.images[index]!) : draft.images;
			saved = { text: compacted?.text ?? text, ...(images.length > 0 ? { images } : {}) };
		}
		batch(() => {
			store(draft.target, saved);
			this.keep();
		});
	}

	/** Native edit, history pick and image paste all keep the opening that initiated them. */
	edit(target: T, edit: TextEdit): void {
		const draft = untrack(this.draft);
		if (draft?.target !== target) return;
		const line = applyEdit(draft.line, edit);
		if (line) this.#edit(draft, line);
	}

	/** Replace the draft from a history pick bound to this opening. */
	setText(target: T, text: string): void {
		const draft = untrack(this.draft);
		if (draft?.target === target) this.#edit(draft, { text, cursor: text.length });
	}

	/** Insert an image marker at this opening's caret and track the matching image. */
	attachImage(target: T, image: ImageContent, dims?: { readonly width: number; readonly height: number }): void {
		const draft = untrack(this.draft);
		if (draft?.target !== target) return;
		const images = [...draft.images, image];
		const marker = formatVisionMarker("image", images.length, dims);
		this.#insert(draft, marker, images);
	}

	/** Text from a clipboard read reserved to this note, not a new image paste. */
	insertText(target: T, text: string): void {
		const draft = untrack(this.draft);
		if (draft?.target === target) this.#insert(draft, text.replace(/\r?\n/g, " "));
	}

	/** Handle bracketed or native paste while a draft is open. */
	paste(text: string): boolean {
		const draft = untrack(this.draft);
		if (!draft) return false;
		const { onPasteImage, onPasteImagePath } = this.#pasteCallbacks;
		if (onPasteImage) {
			if (text === "") {
				onPasteImage();
				return true;
			}
			const paths = onPasteImagePath && extractImagePastePathsFromText(text);
			if (paths) {
				for (const path of paths) onPasteImagePath(path);
				return true;
			}
		}
		this.#insert(draft, text.replace(/\r?\n/g, " "));
		return true;
	}

	/** Route note keys, returning false for app shortcuts the editor does not handle. */
	key(key: KeyEvent, actions: { save(): void; pasteClipboard(): void }): boolean {
		const draft = untrack(this.draft);
		if (!draft || key.kind === "release") return false;
		const bindings = getKeybindings();
		if (bindings.matches(key, "app.clipboard.pasteImage")) {
			(this.#pasteCallbacks.onPasteImage ?? actions.pasteClipboard)();
			return true;
		}
		if (this.vim?.consumesEscape() && (key.id === "escape" || key.id === "ctrl+[")) {
			this.vim.handle(key);
			return true;
		}
		if (bindings.matches(key, "tui.input.submit")) {
			actions.save();
			return true;
		}
		if (matchesSelectCancel(key)) {
			this.keep();
			return true;
		}
		if (this.vim?.handle(key)) return true;
		const line = editLine(draft.line, key);
		if (!line) return false;
		this.#edit(draft, line);
		return true;
	}

	#insert(draft: Draft<T>, insert: string, images = draft.images): void {
		if (!insert) return;
		const { text, cursor } = draft.line;
		this.#edit(
			draft,
			{ text: text.slice(0, cursor) + insert + text.slice(cursor), cursor: cursor + insert.length },
			images,
		);
	}

	#edit(draft: Draft<T>, line: LineState, images = draft.images): void {
		batch(() => {
			this.draft.set({ ...draft, line, images });
			this.vim?.edited(draft.line);
		});
	}
}
