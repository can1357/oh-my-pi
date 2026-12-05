import { indexSessionConversation } from "../../../session/conversation-tree";
import type { SessionTreeNode } from "../../../session/session-entries";
import { isTranscriptEntry, type TranscriptEntry } from "../../../session/session-context";
import type { BranchVariantPath } from "./rewind-selector";

/**
 * Alternate branches of `entryId`'s turn for the rewind selector's strip:
 * every other child of its parent, each unrolled along its newest child that
 * still leads to transcript. Children are timestamp-ordered; a late bookkeeping
 * record (composer-prediction usage) may be last without ending the branch.
 */
export function siblingBranchPaths(forest: readonly SessionTreeNode[], entryId: string): BranchVariantPath[] {
	const index = indexSessionConversation(forest, null);
	const entry = index.nodes.get(entryId);
	if (!entry) return [];
	const parentId = entry.entry.parentId;
	const siblings =
		parentId === null
			? forest.filter(node => node.entry.id !== entryId)
			: (index.nodes.get(parentId)?.children ?? []).filter(node => node.entry.id !== entryId);
	const paths: BranchVariantPath[] = [];
	for (const sibling of siblings) {
		const entries: TranscriptEntry[] = [];
		let node: SessionTreeNode | undefined = sibling;
		while (node) {
			if (isTranscriptEntry(node.entry)) entries.push(node.entry);
			node = node.children.filter(child => !index.bookkeepingOnly.has(child.entry.id)).at(-1);
		}
		if (entries.length > 0) paths.push({ rootId: sibling.entry.id, entries });
	}
	return paths;
}
