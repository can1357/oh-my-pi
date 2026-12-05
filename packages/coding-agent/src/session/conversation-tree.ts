import { singleLine, stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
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
export type ConversationEntry = { readonly id: string; readonly parentId: string | null; readonly type: string } & (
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

const BOOKKEEPING_ENTRIES: Readonly<Record<string, true>> = {
	label: true,
	custom: true,
	model_change: true,
	model_usage: true,
	thinking_level_change: true,
	service_tier_change: true,
	sampling_change: true,
	title_change: true,
	credential_pin: true,
	session_init: true,
	ttsr_injection: true,
	mode_change: true,
	reset_boundary: true,
};

/** Whether this entry records settings or accounting rather than continuing the conversation. */
export function isBookkeepingEntry(type: string): boolean {
	return BOOKKEEPING_ENTRIES[type] === true;
}

/** Raw entry lookup and conversation ends, excluding paths that only add bookkeeping. */
export interface SessionConversationIndex<Node extends SessionTreeLike = SessionTreeLike> {
	readonly nodes: ReadonlyMap<string, Node>;
	readonly parentOf: ReadonlyMap<string, string | null>;
	readonly bookkeepingOnly: ReadonlySet<string>;
	readonly ends: readonly string[];
	readonly activeEnd: string | null;
	readonly currentLeafId: string | null;
}

/**
 * Index the session's branches without treating bookkeeping-only subtrees as continuations.
 * Bookkeeping on the way to a real entry stays in its path, so selectors can still land on it.
 */
export function indexSessionConversation<Node extends SessionTreeLike & { readonly children: readonly Node[] }>(
	roots: readonly Node[],
	currentLeafId: string | null,
): SessionConversationIndex<Node> {
	const parentOf = new Map<string, string | null>();
	const ordered: Node[] = [];
	const pending = [...roots].reverse();
	for (const root of roots) parentOf.set(root.entry.id, null);
	for (let node = pending.pop(); node; node = pending.pop()) {
		ordered.push(node);
		for (let index = node.children.length - 1; index >= 0; index--) {
			const child = node.children[index]!;
			parentOf.set(child.entry.id, node.entry.id);
			pending.push(child);
		}
	}

	const nodes = new Map<string, Node>();
	const bookkeepingOnly = new Set<string>();
	const ends: string[] = [];
	for (let index = ordered.length - 1; index >= 0; index--) {
		const node = ordered[index]!;
		const { id, type } = node.entry;
		nodes.set(id, node);
		if (node.children.some(child => !bookkeepingOnly.has(child.entry.id))) continue;
		if (isBookkeepingEntry(type)) bookkeepingOnly.add(id);
		else ends.push(id);
	}

	let activeEnd = currentLeafId;
	while (activeEnd !== null) {
		const node = nodes.get(activeEnd);
		if (node && !isBookkeepingEntry(node.entry.type)) break;
		activeEnd = parentOf.get(activeEnd) ?? null;
	}
	ends.reverse();
	if (activeEnd !== null) {
		const at = ends.indexOf(activeEnd);
		if (at >= 0) ends.splice(at, 1);
		ends.unshift(activeEnd);
	}
	return { nodes, parentOf, bookkeepingOnly, ends, activeEnd, currentLeafId };
}

/** How many conversation ends each entry has under it, including a current branch rewound to a split. */
export function sessionLeafCounts({ parentOf, ends }: SessionConversationIndex): Map<string, number> {
	const counts = new Map<string, number>();
	for (const end of ends)
		for (let id: string | null | undefined = end; id; id = parentOf.get(id))
			counts.set(id, (counts.get(id) ?? 0) + 1);
	return counts;
}

/** One path per conversation end, with the current branch first and keyed by its actual session leaf. */
export function sessionConversationPaths({
	nodes,
	parentOf,
	ends,
	activeEnd,
	currentLeafId,
}: SessionConversationIndex): ConversationPath[] {
	const steps = new Map<string, ConversationStep>();
	return ends.map(end => {
		const path: ConversationStep[] = [];
		for (let id: string | null | undefined = end; id; id = parentOf.get(id)) {
			let step = steps.get(id);
			if (!step) steps.set(id, (step = conversationStep(nodes.get(id)!.entry)));
			path.push(step);
		}
		return { key: end === activeEnd ? (currentLeafId ?? end) : end, steps: path.reverse() };
	});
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
 * from it at a split before any prompt. Branches keep the order their paths came in.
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
	/** The branches leaving `id`, splits later in the same turn folded in, and a leaf for paths ending at it. */
	const branches = (id: string): ConversationNode[] => {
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
