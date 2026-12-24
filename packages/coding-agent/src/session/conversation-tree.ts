import { singleLine, stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import { isBackgroundRecord } from "./session-topics";
import { isUserRequestEntry, textContent } from "./transcript/transcript-entry";

/** Characters of a prompt or reply the conversation tree keeps: enough to tell sibling branches apart. */
export const CONVERSATION_EXCERPT_CHARS = 240;

/**
 * The text of a message record's `content`, blocks joined by a space. Records are read unvalidated, so a
 * malformed one (content missing, an object, non-text or null blocks) yields what text it has, or "", rather
 * than throwing.
 */
export function recordText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return textContent(
		content.filter(
			(block): block is { type: "text"; text: string } => block?.type === "text" && typeof block.text === "string",
		),
		" ",
	);
}

/** One entry of a conversation path, as the tree keeps it. */
export interface ConversationStep {
	readonly id: string;
	readonly parentId: string | null;
	/** One-line excerpt of a user request (a prompt). */
	readonly prompt?: string;
	/** One-line excerpt of an assistant reply's text. */
	readonly reply?: string;
	/** A step inside a turn: a tool call or its result, before the turn's final reply. */
	readonly midTurn: boolean;
}

/** A persisted entry, as far as the conversation tree reads it. */
export type ConversationEntry = {
	readonly id: string;
	readonly parentId: string | null;
	readonly type: string;
	/** Set on an entry journaled off the branch: the leaf the session stayed on. */
	readonly activeLeafId?: string | null;
} & (
	| { readonly type: "message"; readonly message: { readonly role: string; readonly stopReason?: string } }
	| { readonly content?: unknown }
);

function excerpt(text: string): string | undefined {
	return singleLine(stripControl(text)).trim().slice(0, CONVERSATION_EXCERPT_CHARS) || undefined;
}

/** What the conversation tree keeps of `entry`: whether it is a prompt or a reply, and whether it is mid-turn. */
export function conversationStep(entry: ConversationEntry): ConversationStep {
	const message = entry.type === "message" && "message" in entry ? entry.message : undefined;
	const content = (holder: object): unknown => ("content" in holder ? holder.content : undefined);
	const prompt = isUserRequestEntry(entry) ? excerpt(recordText(content(message ?? entry))) : undefined;
	const reply = message?.role === "assistant" ? excerpt(recordText(content(message))) : undefined;
	return {
		id: entry.id,
		parentId: entry.parentId,
		...(prompt !== undefined ? { prompt } : {}),
		...(reply !== undefined ? { reply } : {}),
		midTurn: message?.role === "toolResult" || (message?.role === "assistant" && message.stopReason === "toolUse"),
	};
}

/** A conversation's tree (see {@link buildConversationTree}): where its branches part, and where each ended. */
export type ConversationNode = ConversationSplit | ConversationLeaf;

/** A point where branches of the conversation part, snapped to the user turn it lies in. */
export interface ConversationSplit {
	readonly kind: "split";
	/** The entry the branches part after (the first of the turn's splits); absent before any entry. */
	readonly at?: string;
	/** The closest user prompt at or before the split; absent when it comes before any (back to the start). */
	readonly prompt?: string;
	/** A nested split's branch: the first prompt it sent of its own, when that is not `prompt`. */
	readonly from?: string;
	readonly children: readonly ConversationNode[];
}

/** Where paths of the conversation end: one row, any further keys identical copies of the first. */
export interface ConversationLeaf {
	readonly kind: "leaf";
	/** The entry the paths end on; absent for paths that end before the first entry. */
	readonly at?: string;
	/** The keys of the paths ending here (session paths, leaf entry ids: whatever the caller keyed them by). */
	readonly keys: readonly string[];
	/** The first prompt its branch sent of its own: why it split. */
	readonly first?: string;
	/** The newest reply its branch wrote of its own (a retry's, when it sent no prompt). */
	readonly ownReply?: string;
	/** The last prompt on its path, and the reply to it if one came yet: where it ended. */
	readonly lastPrompt?: string;
	readonly reply?: string;
	/** Its branch left mid-turn: after a tool step, before that turn's final reply. */
	readonly midTurn: boolean;
}

/** A path of the conversation, root first, under the key its leaf reports; no steps: it ends before any entry. */
export interface ConversationPath {
	readonly key: string;
	readonly steps: readonly ConversationStep[];
}

/** A node of a session's entry tree (`SessionManager.getTree`), as far as the conversation tree reads it. */
export interface SessionTreeLike {
	readonly entry: ConversationEntry;
	readonly children: readonly SessionTreeLike[];
}

/**
 * The conversation tree of one session's entry tree: every leaf of it (and the current leaf, when the session
 * moved back without a new entry), the current branch first, keyed by leaf entry id.
 */
export function sessionConversationTree(
	roots: readonly SessionTreeLike[],
	currentLeafId: string | null,
): ConversationNode | undefined {
	return buildConversationTree(sessionConversationPaths(roots, currentLeafId));
}

/** Entry types journaled beside the conversation, never part of it: a subtree of only these is no branch. */
const BOOKKEEPING_ENTRIES: Readonly<Record<string, true>> = { model_usage: true, custom: true, sampling_change: true };

/**
 * An entry tree walked flat: each entry's parent and entry, and its leaves (each root's in pre-order). A
 * bookkeeping-only subtree ends no branch, yet a branch ends on the bookkeeping it left behind on itself.
 */
interface EntryTreeWalk {
	readonly parentOf: Map<string, string | null>;
	readonly entryOf: Map<string, ConversationEntry>;
	readonly leaves: string[];
	/** Where the conversation stands: the current leaf, or the entry above its background records where branches part. */
	readonly position: string | null;
	/** The nearest of those records with a turn below it: it is part of that turn's branch, the current one then. */
	readonly through?: string;
}

/** Walks an entry tree iteratively: a long linear session nests thousands of entries deep. */
function walkEntryTree(roots: readonly SessionTreeLike[], currentLeafId: string | null): EntryTreeWalk {
	const parentOf = new Map<string, string | null>();
	const entryOf = new Map<string, ConversationEntry>();
	const childrenOf = new Map<string | null, readonly SessionTreeLike[]>([[null, roots]]);
	const order: SessionTreeLike[] = [];
	const unvisited = roots.map(root => ({ node: root, parent: null as string | null }));
	for (let next = unvisited.pop(); next; next = unvisited.pop()) {
		const { node, parent } = next;
		parentOf.set(node.entry.id, parent);
		entryOf.set(node.entry.id, node.entry);
		childrenOf.set(node.entry.id, node.children);
		order.push(node);
		for (let index = node.children.length - 1; index >= 0; index--)
			unvisited.push({ node: node.children[index]!, parent: node.entry.id });
	}
	// Children before parents: an entry carries the conversation on when it is not bookkeeping or has such an entry
	// under it. Bookkeeping journaled off the branch (usage records, extension state) ends no branch of its own.
	const live = new Set<string>();
	const carriesOn = (node: SessionTreeLike): boolean => live.has(node.entry.id);
	for (let index = order.length - 1; index >= 0; index--) {
		const node = order[index]!;
		if (!BOOKKEEPING_ENTRIES[node.entry.type] || node.children.some(carriesOn)) live.add(node.entry.id);
	}
	// Background records saved after a rewind do not move the conversation off the entry it went back to: where
	// another branch leaves an entry above them, the conversation stands there. On a line of their own they stay its end.
	let position = currentLeafId;
	let through: string | undefined;
	for (let id = currentLeafId; id !== null;) {
		const entry = entryOf.get(id);
		if (!entry || !isBackgroundRecord(entry)) break;
		if (live.has(id)) through ??= id;
		const parent: string | null = parentOf.get(id) ?? null;
		if (childrenOf.get(parent)!.some(child => child.entry.id !== id && carriesOn(child))) position = parent;
		id = parent;
	}
	for (let id: string | null | undefined = position; id && !live.has(id); id = parentOf.get(id)) live.add(id);
	const leaves: string[] = [];
	for (const node of order) {
		if (!carriesOn(node) || node.children.some(carriesOn)) continue;
		// Down the bookkeeping the branch left on itself (newest first), so switching back restores it. Entries
		// journaled off the branch record the leaf they left in place (`activeLeafId`). The current leaf stays put.
		let end = node;
		if (node.entry.id !== position)
			for (
				let tail = end.children.findLast(child => child.entry.activeLeafId === undefined);
				tail;
				tail = end.children.findLast(child => child.entry.activeLeafId === undefined)
			)
				end = tail;
		leaves.push(end.entry.id);
	}
	return { parentOf, entryOf, leaves, position, through };
}

/**
 * How many branch ends of an entry tree each entry has at or under it: its leaves, and the current leaf when the
 * session moved back onto an entry with descendants (an end of its own, as in {@link sessionConversationPaths}).
 */
export function sessionLeafCounts(
	roots: readonly SessionTreeLike[],
	currentLeafId: string | null,
): Map<string, number> {
	const { parentOf, leaves, position } = walkEntryTree(roots, currentLeafId);
	if (position !== null && parentOf.has(position) && !leaves.includes(position)) leaves.push(position);
	const counts = new Map<string, number>();
	for (const leaf of leaves)
		for (let id: string | null | undefined = leaf; id; id = parentOf.get(id))
			counts.set(id, (counts.get(id) ?? 0) + 1);
	return counts;
}

/**
 * The paths of {@link sessionConversationTree}: one per leaf of the entry tree, the current branch first. The current
 * path keeps the current leaf as its key where background records follow the entry it ends on.
 */
export function sessionConversationPaths(
	roots: readonly SessionTreeLike[],
	currentLeafId: string | null,
): ConversationPath[] {
	const { parentOf, entryOf, leaves, position, through } = walkEntryTree(roots, currentLeafId);
	if (position !== null && entryOf.has(position) && !leaves.includes(position)) leaves.push(position);
	const current = new Set<string>();
	for (let id: string | null | undefined = position; id; id = parentOf.get(id)) current.add(id);
	leaves.sort((a, b) => Number(current.has(b)) - Number(current.has(a)));
	const steps = new Map<string, ConversationStep>();
	const paths = leaves.map((leaf): ConversationPath => {
		const path: ConversationStep[] = [];
		for (let id: string | null | undefined = leaf; id; id = parentOf.get(id)) {
			let step = steps.get(id);
			if (!step) steps.set(id, (step = conversationStep(entryOf.get(id)!)));
			path.push(step);
		}
		return { key: leaf === position ? (currentLeafId ?? leaf) : leaf, steps: path.reverse() };
	});
	if (through !== undefined) {
		const at = paths.findIndex(path => path.steps.some(step => step.id === through));
		if (at > 0) paths.unshift(...paths.splice(at, 1));
	}
	return paths;
}

interface TreeNode extends ConversationStep {
	readonly children: string[];
	/** Keys of the paths ending here. */
	readonly ends: string[];
}

/**
 * The tree of conversation `paths` merged by entry id (a fork copies the turns it keeps with their ids, and
 * branches of one session share their entries): where branches part, each split snapped to the user turn it
 * lies in (splits within one turn merge), and where each path ends. Paths ending on the same entry share one
 * leaf. Paths sharing no entry with the first (a fork back to the start, a copy that renumbered its entries) part
 * from it at a split before any prompt. Where the first path goes on, its branch comes first; elsewhere the largest
 * branch (the newest of equals) does, the rest keeping the order their paths came in.
 */
export function buildConversationTree(paths: readonly ConversationPath[]): ConversationNode | undefined {
	const nodes = new Map<string, TreeNode>();
	const roots: string[] = [];
	const empty: string[] = [];
	for (const path of paths) {
		if (path.steps.length === 0) {
			empty.push(path.key);
			continue;
		}
		let parent: TreeNode | undefined;
		for (const step of path.steps) {
			let node = nodes.get(step.id);
			if (!node) {
				node = { ...step, children: [], ends: [] };
				nodes.set(step.id, node);
				if (!parent) roots.push(step.id);
			}
			if (parent && !parent.children.includes(step.id)) parent.children.push(step.id);
			parent = node;
		}
		parent?.ends.push(path.key);
	}

	/** The last exchange at `id`: the closest prompt at or above it, and the reply to it, if one came yet. */
	const exchangeAt = (id: string): { prompt?: string; reply?: string } => {
		let reply: string | undefined;
		for (let at: string | null = id; at !== null;) {
			const node = nodes.get(at);
			if (!node) break;
			if (node.prompt !== undefined) return { prompt: node.prompt, ...(reply !== undefined ? { reply } : {}) };
			reply ??= node.reply;
			at = node.parentId;
		}
		return reply !== undefined ? { reply } : {};
	};
	/** Walks a branch down from `start` to where it ends or parts: the first prompt and newest reply on the way. */
	const follow = (start: string): { end: string; first?: string; ownReply?: string } => {
		let first: string | undefined;
		let ownReply: string | undefined;
		for (let id = start; ;) {
			const node = nodes.get(id)!;
			first ??= node.prompt;
			if (node.reply !== undefined) ownReply = node.reply;
			if (node.children.length !== 1 || node.ends.length > 0) return { end: id, first, ownReply };
			id = node.children[0]!;
		}
	};
	const leafAt = (id: string, branch: { first?: string; ownReply?: string }, midTurn: boolean): ConversationLeaf => {
		// A leaf ending on a pending prompt has no reply yet: never the turn's before it.
		const last = exchangeAt(id);
		return {
			kind: "leaf",
			at: id,
			keys: nodes.get(id)!.ends,
			...(branch.first !== undefined ? { first: branch.first } : {}),
			...(branch.ownReply !== undefined ? { ownReply: branch.ownReply } : {}),
			...(last.prompt !== undefined ? { lastPrompt: last.prompt } : {}),
			...(last.reply !== undefined ? { reply: last.reply } : {}),
			midTurn,
		};
	};
	const firstPath = new Set(paths[0]?.steps.map(step => step.id));
	const sizes = new Map<ConversationNode, number>();
	/** Rows under and at `node`: its splits and leaves. */
	const sizeOf = (node: ConversationNode): number => {
		let size = sizes.get(node);
		if (size === undefined) {
			size = node.kind === "leaf" ? 1 : node.children.reduce((sum, child) => sum + sizeOf(child), 1);
			sizes.set(node, size);
		}
		return size;
	};
	/**
	 * The branches leaving `id`, splits later in the same turn folded in, and a leaf for paths ending at it. The
	 * first path's branch stays first where it passes; elsewhere the largest branch (the newest of equals) goes first,
	 * so the line that went on, not an abandoned stub beside it, is the one a lane layout continues.
	 */
	const branches = (id: string): ConversationNode[] => {
		const out = parting(id);
		// Where the first path goes on below `id`, its branch is already first (paths are inserted in order).
		if (firstPath.has(nodes.get(id)!.children[0]!) || out.length < 2) return out;
		let main = 0;
		for (let at = 1; at < out.length; at++) if (sizeOf(out[at]!) >= sizeOf(out[main]!)) main = at;
		return main === 0 ? out : [out[main]!, ...out.slice(0, main), ...out.slice(main + 1)];
	};
	const parting = (id: string): ConversationNode[] => {
		const node = nodes.get(id)!;
		const out: ConversationNode[] = [];
		for (const child of node.children) {
			const branch = follow(child);
			const end = nodes.get(branch.end)!;
			if (end.children.length === 0) out.push(leafAt(branch.end, branch, node.midTurn));
			else if (branch.first === undefined) out.push(...branches(branch.end));
			else {
				const prompt = exchangeAt(branch.end).prompt;
				out.push({
					kind: "split",
					at: branch.end,
					...(prompt !== undefined ? { prompt } : {}),
					...(branch.first !== prompt ? { from: branch.first } : {}),
					children: branches(branch.end),
				});
			}
		}
		if (node.ends.length > 0) out.push(leafAt(id, {}, node.midTurn));
		return out;
	};
	const top = (root: string): ConversationNode => {
		const branch = follow(root);
		if (nodes.get(branch.end)!.children.length === 0) return leafAt(branch.end, branch, false);
		const prompt = exchangeAt(branch.end).prompt;
		return {
			kind: "split",
			at: branch.end,
			...(prompt !== undefined ? { prompt } : {}),
			children: branches(branch.end),
		};
	};
	const [main, ...others] = [
		...roots.map(top),
		...(empty.length > 0 ? [{ kind: "leaf", keys: empty, midTurn: false } satisfies ConversationLeaf] : []),
	];
	if (!main) return undefined;
	return others.length === 0 ? main : { kind: "split", children: [main, ...others] };
}
