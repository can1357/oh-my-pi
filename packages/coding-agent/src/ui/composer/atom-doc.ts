import {
	flattenRichText,
	isRichTextAtom,
	type RichText,
	type RichTextAtom,
	type RichTextPart,
} from "@oh-my-pi/pi-wire";
import type { AudioContent } from "@oh-my-pi/pi-ai";
import { type AtomSymbols, formatAtomChip, shiftImageAtoms, stripAtomRefs } from "../../atoms";
import type { DraftImage } from "./attachments";

export interface ComposerClipboard {
	readonly richText: readonly RichTextPart[];
	readonly images: readonly (DraftImage | undefined)[];
}

export function joinClipboard(left: ComposerClipboard, right: ComposerClipboard, separator = ""): ComposerClipboard {
	return {
		richText: flattenRichText([left.richText, separator, shiftImageAtoms(right.richText, left.images.length)]),
		images: [...left.images, ...right.images],
	};
}
type VisionAtom = Extract<RichTextAtom, { type: "image" | "video" }>;
type AudioAtom = Extract<RichTextAtom, { type: "audio" }>;

export interface PositionedAtom {
	readonly id: number;
	readonly from: number;
	readonly to: number;
	readonly data: RichTextAtom;
	readonly label: string;
	readonly image?: DraftImage;
	readonly audio?: AudioContent;
}

export type PositionedAttachment = PositionedAtom & {
	readonly data: VisionAtom | AudioAtom | Extract<RichTextAtom, { type: "paste" }>;
};

interface MarkdownRange {
	readonly from: number;
	readonly to: number;
}

let nextAtomId = 0;

function shift<T extends MarkdownRange>(range: T, by: number): T {
	return by === 0 ? range : { ...range, from: range.from + by, to: range.to + by };
}

/** Display text and the atoms that own specific UTF-16 ranges, never identified by their labels. */
export class AtomDocument {
	constructor(
		readonly text = "",
		readonly atoms: readonly PositionedAtom[] = [],
		readonly markdown: readonly MarkdownRange[] = [],
	) {}

	static fromRichText(
		rich: RichText,
		symbols?: AtomSymbols,
		images?: readonly (DraftImage | undefined)[],
		audios?: readonly (AudioContent | undefined)[],
	): AtomDocument {
		if (typeof rich === "string") return new AtomDocument(rich);
		let text = "";
		const atoms: PositionedAtom[] = [];
		const markdown: MarkdownRange[] = [];
		for (const part of stripAtomRefs(rich)) {
			if (typeof part === "string") text += part;
			else if (isRichTextAtom(part)) {
				const label = formatAtomChip(part, symbols).label;
				const image = part.type === "image" || part.type === "video" ? images?.[part.n - 1] : undefined;
				const audio = part.type === "audio" ? audios?.[part.n - 1] : undefined;
				atoms.push({
					id: ++nextAtomId,
					from: text.length,
					to: text.length + label.length,
					data: part,
					label,
					...(image ? { image } : {}),
					...(audio ? { audio } : {}),
				});
				text += label;
			} else if (part.data) {
				markdown.push({ from: text.length, to: text.length + part.data.length });
				text += part.data;
			}
		}
		return new AtomDocument(text, atoms, markdown);
	}

	/** Whether a text edit would intersect a chip, including insertion inside its label. */
	overlapsAtom(from: number, to: number): boolean {
		return this.atoms.some(atom => atom.from < to && atom.to > from);
	}

	clampCursor(next: number, prev: number): number {
		next = Math.max(0, Math.min(this.text.length, next));
		for (const atom of this.atoms) {
			if (next <= atom.from) break;
			if (next < atom.to) return next < prev ? atom.from : atom.to;
		}
		return next;
	}

	snapRange(from: number, to: number): { from: number; to: number } {
		from = Math.max(0, Math.min(this.text.length, from));
		to = Math.max(from, Math.min(this.text.length, to));
		if (from !== to) {
			for (const atom of this.atoms) {
				if (atom.from >= to) break;
				if (atom.to > from) {
					from = Math.min(from, atom.from);
					to = Math.max(to, atom.to);
				}
			}
		}
		return { from, to };
	}

	applyEdit(from: number, to: number, insert: string, cursor: number): { document: AtomDocument; cursor: number } {
		return this.#edit(from, to, insert, cursor);
	}

	insertRichText(
		from: number,
		to: number,
		rich: RichText,
		symbols?: AtomSymbols,
		images?: readonly (DraftImage | undefined)[],
		audios?: readonly (AudioContent | undefined)[],
	): { document: AtomDocument; cursor: number } {
		return this.insertDocument(from, to, AtomDocument.fromRichText(rich, symbols, images, audios));
	}

	insertDocument(from: number, to: number, insert: AtomDocument): { document: AtomDocument; cursor: number } {
		return this.#edit(from, to, insert, from + insert.text.length);
	}

	#edit(
		from: number,
		to: number,
		insert: string | AtomDocument,
		cursor: number,
	): { document: AtomDocument; cursor: number } {
		const incoming = typeof insert === "string" ? undefined : insert;
		const inserted = typeof insert === "string" ? insert : insert.text;
		const originalFrom = from;
		const originalTo = to;
		({ from, to } = this.snapRange(from, to));
		if (from === to) from = to = this.clampCursor(from, from);
		const delta = inserted.length - (to - from);
		const newCursor =
			cursor <= originalFrom
				? Math.min(cursor, from)
				: cursor <= originalFrom + inserted.length
					? cursor + from - originalFrom
					: cursor + originalTo - to + from - originalFrom;
		if (from === to && inserted === "") return { document: this, cursor: this.clampCursor(newCursor, originalFrom) };
		const text = this.text.slice(0, from) + inserted + this.text.slice(to);
		if (!this.atoms.length && !this.markdown.length && !incoming?.atoms.length && !incoming?.markdown.length) {
			const document = text === this.text ? this : new AtomDocument(text);
			return { document, cursor: document.clampCursor(newCursor, originalFrom) };
		}
		const atoms: PositionedAtom[] = [];
		for (const atom of this.atoms) if (atom.to <= from) atoms.push(atom);
		if (incoming) for (const atom of incoming.atoms) atoms.push(shift(atom, from));
		for (const atom of this.atoms) if (atom.from >= to) atoms.push(shift(atom, delta));
		const markdown: MarkdownRange[] = [];
		for (const range of this.markdown) {
			if (range.from >= from) break;
			markdown.push(range.to <= from ? range : { from: range.from, to: from });
		}
		if (incoming) for (const range of incoming.markdown) markdown.push(shift(range, from));
		for (const range of this.markdown) {
			if (range.to <= to) continue;
			markdown.push(shift(range.from >= to ? range : { from: to, to: range.to }, delta));
		}
		const document = new AtomDocument(text, atoms, markdown);
		return { document, cursor: document.clampCursor(newCursor, originalFrom) };
	}

	toRichText(): readonly RichTextPart[] {
		return this.sliceRichText(0, this.text.length);
	}

	sliceRichText(from: number, to: number): readonly RichTextPart[] {
		({ from, to } = this.snapRange(from, to));
		if (from === to) return [];
		const parts: RichTextPart[] = [];
		let offset = from;
		let i = 0;
		let j = 0;
		while (offset < to) {
			while (this.atoms[i] && this.atoms[i]!.to <= offset) i++;
			while (this.markdown[j] && this.markdown[j]!.to <= offset) j++;
			const atom = this.atoms[i];
			const md = this.markdown[j];
			if (atom?.from === offset) {
				parts.push(atom.data);
				offset = atom.to;
			} else if (md && md.from <= offset) {
				const end = Math.min(md.to, to);
				parts.push({ type: "md", data: this.text.slice(offset, end) });
				offset = end;
			} else {
				const end = Math.min(atom?.from ?? to, md?.from ?? to, to);
				parts.push(this.text.slice(offset, end));
				offset = end;
			}
		}
		return parts;
	}

	/** Relabel without changing atom identity, returning the offset correspondence for caret/selection. */
	relabel(symbols?: AtomSymbols): { document: AtomDocument; offset: (at: number) => number } {
		return this.#update(
			this.atoms.map(atom => {
				const label = formatAtomChip(atom.data, symbols).label;
				return label === atom.label ? atom : { ...atom, label };
			}),
		);
	}

	updateAtom(
		predicate: (atom: PositionedAtom) => boolean,
		update: (atom: PositionedAtom) => { data: RichTextAtom; image?: DraftImage },
		symbols?: AtomSymbols,
	): { document: AtomDocument; offset: (at: number) => number } {
		return this.#update(
			this.atoms.map(atom => {
				if (!predicate(atom)) return atom;
				const changed = update(atom);
				return { ...atom, ...changed, label: formatAtomChip(changed.data, symbols).label };
			}),
		);
	}

	#update(next: readonly PositionedAtom[]): { document: AtomDocument; offset: (at: number) => number } {
		if (next.every((atom, i) => atom === this.atoms[i])) return { document: this, offset: at => at };
		let move = 0;
		let end = 0;
		let text = "";
		const atoms = next.map((atom, i) => {
			const old = this.atoms[i]!;
			const from = old.from + move;
			text += this.text.slice(end, old.from) + atom.label;
			end = old.to;
			move += atom.label.length - old.label.length;
			const to = old.to + move;
			return atom.from === from && atom.to === to ? atom : { ...atom, from, to };
		});
		const offset = (at: number): number => {
			let delta = 0;
			for (let i = 0; i < this.atoms.length; i++) {
				const old = this.atoms[i]!;
				const atom = atoms[i]!;
				if (at <= old.from) break;
				if (at < old.to) return at - old.from < old.to - at ? atom.from : atom.to;
				delta = atom.to - old.to;
			}
			return at + delta;
		};
		return {
			document: new AtomDocument(
				text + this.text.slice(end),
				atoms,
				this.markdown.map(range => ({ from: offset(range.from), to: offset(range.to) })),
			),
			offset,
		};
	}
}

export function isVisionAtom(atom: RichTextAtom): atom is VisionAtom {
	return atom.type === "image" || atom.type === "video";
}

export function isAudioAtom(atom: RichTextAtom): atom is AudioAtom {
	return atom.type === "audio";
}
