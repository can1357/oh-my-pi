/**
 * Reads and drives what the /btw controller mounts on a real {@link Shell}: the inline panel in
 * the `btw` slot, the history sheet overlay and Tern's transcript notes.
 */
import { isUiNode, type UiNode } from "@oh-my-pi/pi-tui";
import { keyEvent } from "./input-harness";
import type { BtwNoteAction } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/btw-note";
import type { InteractiveModeContext, PresentOptions } from "@oh-my-pi/pi-coding-agent/modes/types";
import { printRows } from "@oh-my-pi/pi-coding-agent/ui/print-rows";
import type { BtwHistoryModel } from "@oh-my-pi/pi-coding-agent/ui/overlays/panels/btw-history-panel-model";
import type { Shell, TranscriptBlock } from "@oh-my-pi/pi-coding-agent/ui/shell/index";
import { propsOf, termOf } from "@oh-my-pi/pi-coding-agent/ui/styles/panels/common";
import type { TspMenuEntry } from "@oh-my-pi/pi-wire";

/** The fake-context members the btw controller reaches on the shell. */
export function btwShellMembers(shell: Shell): Pick<InteractiveModeContext, "shell" | "present" | "transcriptBlocks"> {
	return {
		shell,
		transcriptBlocks: new WeakMap(),
		present(factory, options?: PresentOptions): TranscriptBlock {
			const block = options?.before
				? shell.transcript.insertBefore(options.before, factory)
				: shell.transcript.append(factory);
			if (!options?.live) shell.transcript.settle(block);
			return block;
		},
	};
}

/** Render as Tern (`shell.native()` true). */
export function setNative(shell: Shell, native: boolean): void {
	Object.assign(shell, { native: () => native });
}

/** Plain text of `node` painted at `width`. */
export function nodeText(node: UiNode | undefined, width = 120): string {
	if (!node) return "";
	return Bun.stripANSI(printRows(() => node, width).join("\n"));
}

/** The inline panel's text (`btw` dock slot, empty when clear). */
export function inlineText(shell: Shell, width = 120): string {
	const view = shell.dock.slot("btw").view();
	return view ? Bun.stripANSI(printRows(() => view, width).join("\n")) : "";
}

function find(node: UiNode, match: (node: UiNode) => boolean): UiNode | undefined {
	if (match(node)) return node;
	for (const child of node.children()) {
		const found = find(child, match);
		if (found) return found;
	}
	return undefined;
}

function roleOf(node: UiNode): string | undefined {
	return propsOf<{ role?: string }>(node).role;
}

/** The open history sheet: its model, keys and text. */
export interface HistorySheet {
	/** The sheet's current node (it rebuilds on every model change). */
	readonly node: UiNode;
	/** The overlay holding it (and keyboard focus). */
	readonly overlay: UiNode;
	readonly model: BtwHistoryModel;
	readonly closed: boolean;
	press(id: string): boolean;
	paste(text: string): void;
	text(width?: number): string;
}

/** The history sheet on top of the overlay stack; throws when none is open. */
export function historySheet(shell: Shell): HistorySheet {
	const handle = shell.overlays.top();
	if (!handle) throw new Error("Expected the BTW history sheet");
	const current = () => {
		const node = find(handle.node, candidate => roleOf(candidate) === "omp.btw.sheet");
		if (!node) throw new Error("Expected the BTW history sheet");
		return node;
	};
	const model = termOf<{ model: BtwHistoryModel }>(current()).model;
	if (!model) throw new Error("Expected the BTW history model");
	return {
		get node() {
			return current();
		},
		overlay: handle.node,
		model,
		get closed() {
			return handle.closed;
		},
		press: id => handle.node.handlers.onKey?.(keyEvent(id)) ?? false,
		paste: text => void handle.node.handlers.onPaste?.({ text }),
		text: width => nodeText(current(), width),
	};
}

/** A side-answer card (held in `btwAside` or placed in the transcript). */
export interface NoteView {
	readonly block: TranscriptBlock | undefined;
	readonly node: UiNode;
	readonly role: string | undefined;
	readonly folded: boolean;
	/** The ids of its right-click entries. */
	readonly menu: string[];
	/** The labels of its right-click entries. */
	readonly menuLabels: (string | undefined)[];
	/** Its `outside` action: what Tern sends on a press outside it. */
	readonly outside: string | undefined;
	/** The roles of its parts whose click sends `act`, in tree order. */
	clicks(act: string): (string | undefined)[];
	press(act: BtwNoteAction): void;
	text(width?: number): string;
}

function cardNode(root: UiNode): UiNode | undefined {
	return find(root, node => roleOf(node) === "omp.btw.aside" && noteHead(node) !== undefined);
}

function clickOf(node: UiNode): string | undefined {
	return propsOf<{ actions?: { click?: string } }>(node).actions?.click;
}

/** A card's head or folded line, which carries its click and menu. */
function noteHead(note: UiNode): UiNode | undefined {
	return note
		.children()
		.find(
			child =>
				["btw-focus", "btw-expand"].includes(clickOf(child) ?? "") ||
				roleOf(child) === "omp.btw.aside.head" ||
				roleOf(child) === "omp.btw.aside.folded",
		);
}

/** Whether `block` holds a side card (`aside` or `/btw`). */
export function isNoteBlock(block: TranscriptBlock): boolean {
	return cardNode(block.node) !== undefined;
}

function noteView(getRoot: () => UiNode | undefined, block?: TranscriptBlock): NoteView {
	const current = () => {
		const root = getRoot();
		const node = root ? cardNode(root) : undefined;
		if (!node) throw new Error("Expected a side card");
		return node;
	};
	const entries = () => {
		const menu = propsOf<{ actions?: { menu?: readonly TspMenuEntry[] } }>(noteHead(current())!).actions?.menu ?? [];
		return menu.flatMap(entry => (typeof entry === "object" && "id" in entry ? [entry] : []));
	};
	return {
		block,
		get node() {
			return current();
		},
		get role() {
			return roleOf(current());
		},
		get folded() {
			const head = noteHead(current());
			return head !== undefined && (clickOf(head) === "btw-expand" || roleOf(head) === "omp.btw.aside.folded");
		},
		get menu() {
			return entries().map(entry => entry.id);
		},
		get menuLabels() {
			return entries().map(entry => entry.label);
		},
		get outside() {
			return propsOf<{ actions?: { outside?: string } }>(current()).actions?.outside;
		},
		clicks(act) {
			const roles: (string | undefined)[] = [];
			const walk = (node: UiNode): void => {
				if (clickOf(node) === act) roles.push(roleOf(node));
				for (const child of node.children()) walk(child);
			};
			walk(current());
			return roles;
		},
		press(act) {
			current().handlers.onAction?.(act, { type: "action", key: "", act, mods: [] } as never);
		},
		// Resolved inside the print: the first one installs the theme, which rebuilds the card.
		text: (width = 120) => Bun.stripANSI(printRows(current, width).join("\n")),
	};
}

/** Side cards in transcript order, including any card currently held in `btwAside`. */
export function notesIn(shell: Shell): NoteView[] {
	const out: NoteView[] = shell.transcript
		.blocks()
		.filter(isNoteBlock)
		.map(block => noteView(() => block.node, block));
	const held = shell.dock.slot("btwAside").view();
	const heldCard = isUiNode(held) ? cardNode(held) : undefined;
	if (isUiNode(held) && heldCard) {
		const questionOf = (card: UiNode): string => {
			const q = find(card, n => roleOf(n) === "omp.btw.aside.question");
			return q ? nodeText(q) : "";
		};
		const question = questionOf(heldCard);
		out.push(
			noteView(() => {
				const live = shell.dock.slot("btwAside").view();
				const liveCard = isUiNode(live) ? cardNode(live) : undefined;
				if (isUiNode(live) && liveCard && (liveCard === heldCard || questionOf(liveCard) === question)) return live;
				// If it settled into the transcript after this NoteView was captured, follow it there.
				const match = shell.transcript.blocks().findLast(block => {
					const candidate = cardNode(block.node);
					return candidate !== undefined && questionOf(candidate) === question;
				});
				return match?.node ?? shell.transcript.blocks().findLast(isNoteBlock)?.node;
			}),
		);
	}
	return out;
}

export function noteIn(shell: Shell): NoteView {
	const [note] = notesIn(shell);
	if (!note) throw new Error("expected a side card in the transcript or held slot");
	return note;
}
