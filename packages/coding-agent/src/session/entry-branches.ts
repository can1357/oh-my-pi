/** Entry types journaled beside the conversation, never part of it: a subtree of only these is no branch. */
const BOOKKEEPING_ENTRIES: Readonly<Record<string, true>> = { model_usage: true, custom: true, sampling_change: true };

/** A node of a session's entry tree, as far as telling its branches apart reads it. */
export interface EntryNode {
	readonly entry: { readonly id: string; readonly type: string };
	readonly children: readonly EntryNode[];
}

/**
 * The nodes of an entry tree that carry the conversation on: an entry that is not bookkeeping, the current leaf, or
 * one with such an entry under it. Only these make branches: bookkeeping journaled off the branch (usage records,
 * sampling changes, working time, extension state) is a child of the entry the conversation went on from, yet no fork.
 *
 * @param order every node of the tree, each parent before its children.
 */
export function conversationNodes(order: readonly EntryNode[], currentLeafId: string | null): Set<EntryNode> {
	const carrying = new Set<EntryNode>();
	for (let index = order.length - 1; index >= 0; index--) {
		const node = order[index]!;
		if (
			!BOOKKEEPING_ENTRIES[node.entry.type] ||
			node.entry.id === currentLeafId ||
			node.children.some(child => carrying.has(child))
		)
			carrying.add(node);
	}
	return carrying;
}
