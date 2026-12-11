import { flattenLine } from "@oh-my-pi/pi-tui/text/sanitize";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import type { ConversationLeaf, ConversationNode, ConversationSplit } from "../../../session/conversation-tree";
import { layoutForkTree, type SessionFamilyShape } from "./session-families";

/** A row of a conversation tree drawn as a lane graph: a split (where branches part) or a leaf (where one ends). */
export interface ConversationRow {
	readonly kind: "split" | "leaf";
	/** The entry the row stands on: a split's last shared entry, a leaf's last entry; absent before any entry. */
	readonly at?: string;
	/** A leaf's path keys. */
	readonly keys: readonly string[];
	readonly shape: SessionFamilyShape;
	/** A split's label (the closest prompt before it), a leaf's name (why its branch split). */
	readonly label: string;
	readonly detail?: string;
	/** A split drawn with only one of its branches (the rest left off the view): how many branches part there. */
	readonly parting?: number;
}

/**
 * `tree`'s rows top to bottom (pre-order), each split above the branches leaving it, laid out as lanes.
 * `foldEnds`: a branch ending on its split's own entry (a leaf moved back there with nothing new) is no row of its
 * own: the split's row stands for it, taking its keys, and no lane opens for it.
 */
export function conversationRows(tree: ConversationNode, foldEnds = false): ConversationRow[] {
	const childrenOf = new Map<ConversationNode, readonly ConversationNode[]>();
	const endKeys = new Map<ConversationNode, readonly string[]>();
	const siblingsOf = new Map<ConversationNode, readonly ConversationNode[]>();
	const collect = (node: ConversationNode): void => {
		if (node.kind !== "split") return;
		const ends = foldEnds
			? node.children.filter(child => child.kind === "leaf" && node.at !== undefined && child.at === node.at)
			: [];
		const children = ends.length > 0 ? node.children.filter(child => !ends.includes(child)) : node.children;
		childrenOf.set(node, children);
		if (ends.length > 0)
			endKeys.set(
				node,
				ends.flatMap(end => (end.kind === "leaf" ? end.keys : [])),
			);
		for (const child of children) {
			siblingsOf.set(child, children);
			collect(child);
		}
	};
	collect(tree);
	const layout = layoutForkTree(tree, node => childrenOf.get(node) ?? []);
	return layout.order.map((node): ConversationRow => {
		const shape = layout.shapes.get(node)!;
		if (node.kind === "split") {
			const text = conversationSplitText(node);
			return {
				kind: "split",
				...(node.at !== undefined ? { at: node.at } : {}),
				keys: endKeys.get(node) ?? [],
				shape,
				label: text.label,
				...(text.detail ? { detail: text.detail } : {}),
			};
		}
		const text = conversationLeafText(node, siblingsOf.get(node) ?? [node], node.keys.length);
		return {
			kind: "leaf",
			...(node.at !== undefined ? { at: node.at } : {}),
			keys: node.keys,
			shape,
			label: text.name,
			...(text.detail ? { detail: text.detail } : {}),
		};
	});
}

/** Separates a prompt from its reply. */
const EXCHANGE_SEPARATOR = " → ";
/** Separates the parts of a detail line. */
const DETAIL_SEPARATOR = " · ";

/** One line of transcript text, as excerpts reach a row. */
function line(text: string): string {
	return flattenLine(sanitizeText(text));
}

/** What a leaf of a conversation tree goes by on its own: its first prompt, else its own reply, else nothing new. */
function leafOwnName(leaf: ConversationLeaf): string {
	return leaf.first ?? (leaf.ownReply !== undefined ? `→ ${leaf.ownReply}` : "nothing new yet");
}

/**
 * A leaf row's name and detail. It goes by why its branch split (its first prompt of its own), or by its newest
 * reply where a sibling would go by the same name (a retry, an identical edit, two branches that sent nothing).
 * The detail says where it ended (its last prompt → reply), whether it left mid-turn, and its copies.
 */
export function conversationLeafText(
	leaf: ConversationLeaf,
	siblings: readonly ConversationNode[],
	copies = 1,
): { name: string; detail: string } {
	const own = leafOwnName(leaf);
	const clash = siblings.some(other => other !== leaf && other.kind === "leaf" && leafOwnName(other) === own);
	const name = clash && leaf.reply !== undefined ? `→ ${leaf.reply}` : own;
	const reply = leaf.reply !== undefined && name !== `→ ${leaf.reply}` ? leaf.reply : undefined;
	const prompt = leaf.lastPrompt !== undefined && leaf.lastPrompt !== leaf.first ? leaf.lastPrompt : undefined;
	const exchange = prompt && reply ? `${prompt}${EXCHANGE_SEPARATOR}${reply}` : (prompt ?? (reply && `→ ${reply}`));
	const detail = [exchange, leaf.midTurn ? "from mid-turn" : "", copies > 1 ? `${copies} copies` : ""]
		.filter(Boolean)
		.join(DETAIL_SEPARATOR);
	return { name: line(name), detail: line(detail) };
}

/** A split row's label (the closest prompt before it) and detail (a nested branch's own first prompt). */
export function conversationSplitText(split: ConversationSplit): { label: string; detail?: string } {
	return {
		label: split.prompt !== undefined ? `after “${line(split.prompt)}”` : "from the start",
		...(split.from !== undefined ? { detail: `branched with “${line(split.from)}”` } : {}),
	};
}
