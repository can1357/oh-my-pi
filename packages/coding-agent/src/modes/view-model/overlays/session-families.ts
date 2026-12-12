import type { ConversationLeaf, ConversationNode, ConversationSplit } from "../../../session/conversation-tree";
import { isAutomaticForkTrigger } from "../../../session/session-entries";
import type { SessionSelectorEntry } from "./session-selector";

/**
 * One lane of an unfolded family's commit-style graph on a row: the row's `node`, a `rail` running past it,
 * `blank`, or part of the row's branch-out to the right of its node: `across` an idle lane, `cross` over a
 * rail, `tee` opening a fork's lane with more to its right, `corner` opening the last.
 */
export type SessionGraphCell = "node" | "rail" | "blank" | "across" | "cross" | "tee" | "corner";

/**
 * Whether a fork that recorded no trigger (written before triggers were) folds into its parent: it still goes
 * by its parent's name (title, else first prompt), so it reads as the same conversation, whichever way it was
 * made (a rewind, a `/fork`, a fork pane, a continuation). One renamed since stands on its own.
 */
function looksAutomatic(session: SessionSelectorEntry, parent: SessionSelectorEntry): boolean {
	return (session.title ?? session.firstMessage) === (parent.title ?? parent.firstMessage);
}

/** A session's place in an unfolded family's fork graph. */
export interface SessionFamilyShape {
	/** Side branches between the node and the root: a fork's first branch stays at its depth, later ones nest one deeper. */
	readonly depth: number;
	/** A lane runs into its node from above: every node but the root. */
	readonly top: boolean;
	/** Has forks of its own below it. */
	readonly parent: boolean;
	/** The row's lanes, left to right; a fork's first branch continues its lane, later ones open lanes to its right. */
	readonly cells: readonly SessionGraphCell[];
	/** The lanes still running under the row, which its detail line carries down. */
	readonly below: readonly boolean[];
}

/** A split row drawn above the leaf row it leads into, in an unfolded family's conversation tree. */
export interface FamilyTreeSplitRow {
	readonly split: ConversationSplit;
	readonly shape: SessionFamilyShape;
}

/** A leaf row of an unfolded family's conversation tree, by the session it resumes (the newest copy). */
export interface FamilyTreeLeafRow {
	readonly leaf: ConversationLeaf;
	/** The leaf and the rest of its split's branches, which its name must tell it from. */
	readonly siblings: readonly ConversationNode[];
	/** Sessions ending here, the shown one included. */
	readonly copies: number;
	/** The split rows drawn above it, top to bottom. */
	readonly splits: readonly FamilyTreeSplitRow[];
}

/**
 * Lays a tree out as a commit-style graph, one row per node in pre-order: a node's first child continues its
 * lane, later ones open lanes to its right, each running down to that child's row. The later children's subtrees
 * come before the first child's, as `git log --graph` draws them: a side branch closes its lane before the line it
 * left goes on, so a line that branched at every turn stays a few lanes wide instead of one lane per branch.
 */
export function layoutForkTree<N>(
	root: N,
	children: (node: N) => readonly N[],
): { order: N[]; shapes: Map<N, SessionFamilyShape> } {
	const order: N[] = [];
	const shapes = new Map<N, SessionFamilyShape>();
	// Each lane holds the node it runs down to, null when idle.
	const lanes: (N | null)[] = [];
	const walk = (node: N, depth: number, top: boolean): void => {
		if (shapes.has(node)) return;
		order.push(node);
		const forks = children(node).filter(fork => !shapes.has(fork) && fork !== node);
		let column = lanes.indexOf(node);
		if (column < 0) {
			column = lanes.indexOf(null);
			if (column < 0) column = lanes.push(null) - 1;
		}
		const opened: number[] = [];
		lanes[column] = forks[0] ?? null;
		for (const fork of forks.slice(1)) {
			let lane = lanes.indexOf(null, column + 1);
			if (lane < 0) lane = lanes.push(null) - 1;
			lanes[lane] = fork;
			opened.push(lane);
		}
		const reach = opened.at(-1) ?? column;
		const cells: SessionGraphCell[] = [];
		for (let lane = 0; lane < Math.max(lanes.length, reach + 1); lane++) {
			const running = lanes[lane] != null;
			if (lane === column) cells.push("node");
			else if (opened.includes(lane)) cells.push(lane === reach ? "corner" : "tee");
			else if (lane > column && lane < reach) cells.push(running ? "cross" : "across");
			else cells.push(running ? "rail" : "blank");
		}
		while (lanes.length > 0 && lanes.at(-1) == null) lanes.pop();
		while (cells.at(-1) === "blank") cells.pop();
		shapes.set(node, { depth, top, parent: forks.length > 0, cells, below: lanes.map(lane => lane != null) });
		for (const fork of forks.slice(1)) walk(fork, depth + 1, true);
		if (forks[0] !== undefined) walk(forks[0], depth, true);
	};
	walk(root, 0, false);
	return { order, shapes };
}

/** The lanes of a graph shown at once, `start` to `end` (exclusive), of `lanes` in all. */
export interface LaneWindow {
	readonly start: number;
	readonly end: number;
	readonly lanes: number;
}

/** A window of at most `shown` of `lanes` lanes, centered on the `focus` lane (the selected row's) where it can be. */
export function laneWindow(lanes: number, focus: number, shown: number): LaneWindow {
	if (lanes <= shown) return { start: 0, end: lanes, lanes };
	const width = Math.max(1, shown);
	const start = Math.max(0, Math.min(lanes - width, focus - Math.floor((width - 1) / 2)));
	return { start, end: start + width, lanes };
}

/** The picker's rows with automatic-fork families folded or unfolded. */
export interface SessionFamilies<T extends SessionSelectorEntry> {
	readonly rows: T[];
	/** Root path of the family of every session in a family of two or more, by path. */
	readonly familyOf: ReadonlyMap<string, string>;
	/** Sessions a folded family's row stands for besides itself, by that row's path. */
	readonly folded: ReadonlyMap<string, number>;
	/** Tree shapes of the rows of unfolded families, by path. */
	readonly shapes: ReadonlyMap<string, SessionFamilyShape>;
	/** The session each family member branches off, by path to path. */
	readonly parents: ReadonlyMap<string, string>;
	/** Leaf rows of the unfolded families drawn from their conversation trees, by the path of the session shown. */
	readonly treeRows: ReadonlyMap<string, FamilyTreeLeafRow>;
}

/**
 * Groups `sessions` (recency order) into families joined by automatic forks (`rewind`, `edit`, `retry`
 * whose parent is listed), and by forks from before their trigger was recorded that look automatic (see
 * {@link looksAutomatic}). A folded family shows one row in its newest member's place: `current` when it is
 * a member, else the newest. An unfolded family (root path in `open`) shows its whole fork tree there,
 * root first, each session's side forks (oldest first) above the one its line goes on along (see
 * {@link layoutForkTree}); or, when `trees` holds its conversation tree (by root path)
 * covering every member, that tree's leaves, each the newest of the sessions ending there.
 * `keep` sessions (pinned) never fold away.
 */
export function foldSessionFamilies<T extends SessionSelectorEntry>(
	sessions: readonly T[],
	open: ReadonlySet<string>,
	keep: (session: T) => boolean,
	current?: string,
	trees?: ReadonlyMap<string, ConversationNode>,
): SessionFamilies<T> {
	const byPath = new Map<string, T>();
	const byId = new Map<string, T>();
	for (const session of sessions) {
		byPath.set(session.path, session);
		byId.set(session.id, session);
	}
	const parentOf = new Map<T, T>();
	const children = new Map<T, T[]>();
	for (const session of sessions) {
		const link = session.parentSessionPath;
		if (!link) continue;
		const recorded = session.forkTrigger !== undefined;
		if (recorded && !isAutomaticForkTrigger(session.forkTrigger)) continue;
		// Nest under the session it branches off in the conversation, else (unrecorded, or not listed) the one it
		// was made from.
		const parent =
			(session.branchOf === undefined ? undefined : byId.get(session.branchOf)) ??
			byPath.get(link) ??
			byId.get(link);
		if (!parent || parent === session || (!recorded && !looksAutomatic(session, parent))) continue;
		parentOf.set(session, parent);
		const siblings = children.get(parent);
		if (siblings) siblings.push(session);
		else children.set(parent, [session]);
	}

	const familyOf = new Map<string, string>();
	const members = new Map<T, T[]>();
	for (const session of sessions) {
		if (!parentOf.has(session) && !children.has(session)) continue;
		let root = session;
		const seen = new Set<T>([root]);
		for (let up = parentOf.get(root); up && !seen.has(up); up = parentOf.get(root)) {
			root = up;
			seen.add(root);
		}
		familyOf.set(session.path, root.path);
		const family = members.get(root);
		if (family) family.push(session);
		else members.set(root, [session]);
	}

	const created = (session: T): number => session.created?.getTime() ?? session.modified.getTime();
	// Sessions at and under each one (a fork cycle in corrupt links counts once).
	const sizes = new Map<T, number>();
	const sizeOf = (session: T): number => {
		const known = sizes.get(session);
		if (known !== undefined) return known;
		sizes.set(session, 0);
		let size = 1;
		for (const fork of children.get(session) ?? []) size += sizeOf(fork);
		sizes.set(session, size);
		return size;
	};
	const onCurrent = new Set<T>();
	for (
		let at = current === undefined ? undefined : byPath.get(current);
		at && !onCurrent.has(at);
		at = parentOf.get(at)
	)
		onCurrent.add(at);
	// Oldest first, but the fork the line goes on along leads (see `layoutForkTree`): the one leading to the current
	// session, else the largest (the newest of equals), so abandoned forks, not the line past them, take side lanes.
	for (const forks of children.values()) {
		forks.sort((a, b) => created(a) - created(b));
		let main = forks.findIndex(fork => onCurrent.has(fork));
		if (main < 0)
			for (let at = 0; at < forks.length; at++)
				if (main < 0 || sizeOf(forks[at]!) >= sizeOf(forks[main]!)) main = at;
		if (main > 0) forks.unshift(...forks.splice(main, 1));
	}

	const rows: T[] = [];
	const folded = new Map<string, number>();
	const shapes = new Map<string, SessionFamilyShape>();
	const treeRows = new Map<string, FamilyTreeLeafRow>();
	const placed = new Set<T>();
	const placeSessions = (root: T): void => {
		const layout = layoutForkTree(root, session => children.get(session) ?? []);
		for (const session of layout.order) {
			if (placed.has(session)) continue;
			placed.add(session);
			rows.push(session);
			shapes.set(session.path, layout.shapes.get(session)!);
		}
	};
	/** Places a family from its conversation tree; false when the tree misses a member (read before it existed). */
	const placeTree = (tree: ConversationNode, family: readonly T[]): boolean => {
		const covered = new Set<string>();
		const parentOf = new Map<ConversationNode, ConversationSplit>();
		const visit = (node: ConversationNode): void => {
			if (node.kind === "leaf") for (const path of node.keys) covered.add(path);
			else
				for (const child of node.children) {
					parentOf.set(child, node);
					visit(child);
				}
		};
		visit(tree);
		if (family.some(member => !covered.has(member.path))) return false;
		const layout = layoutForkTree(tree, node => (node.kind === "split" ? node.children : []));
		let pending: FamilyTreeSplitRow[] = [];
		for (const node of layout.order) {
			const shape = layout.shapes.get(node)!;
			if (node.kind === "split") {
				pending.push({ split: node, shape });
				continue;
			}
			// The current session stands for its copies, else the newest.
			const rank = (session: T): number => (session.path === current ? Infinity : session.modified.getTime());
			const present = node.keys
				.map(path => byPath.get(path))
				.filter((session): session is T => session !== undefined && !placed.has(session))
				.sort((a, b) => rank(b) - rank(a));
			// Copies share the leaf's row, except a pinned one: it keeps a row of its own (on the same node).
			const shown = present.find(session => !keep(session)) ?? present[0];
			if (!shown) continue;
			const copies = present.filter(session => session === shown || !keep(session));
			for (const session of present) placed.add(session);
			const siblings = parentOf.get(node)?.children ?? [node];
			rows.push(shown);
			shapes.set(shown.path, shape);
			treeRows.set(shown.path, { leaf: node, siblings, copies: copies.length, splits: pending });
			pending = [];
			for (const pinned of present.filter(session => !copies.includes(session))) {
				rows.push(pinned);
				shapes.set(pinned.path, shape);
				treeRows.set(pinned.path, { leaf: node, siblings, copies: 1, splits: [] });
			}
		}
		return true;
	};
	for (const session of sessions) {
		if (placed.has(session)) continue;
		const rootPath = familyOf.get(session.path);
		if (rootPath === undefined) {
			rows.push(session);
			continue;
		}
		const root = byPath.get(rootPath)!;
		const family = members.get(root)!;
		if (open.has(rootPath)) {
			// An unfolded family opens whole where its first unpinned member stands, its pinned members in it.
			if (keep(session) && !family.every(keep)) continue;
			const tree = trees?.get(rootPath);
			if (!tree || !placeTree(tree, family)) placeSessions(root);
			continue;
		}
		if (keep(session)) {
			placed.add(session);
			rows.push(session);
			continue;
		}
		// Recency order: the first unkept member seen is the newest.
		const shown = family.find(member => member.path === current && !keep(member)) ?? session;
		let hidden = 0;
		for (const member of family) {
			if (member === shown || keep(member)) continue;
			placed.add(member);
			hidden++;
		}
		placed.add(shown);
		rows.push(shown);
		if (hidden > 0) folded.set(shown.path, hidden);
	}
	const parents = new Map<string, string>();
	for (const [child, parent] of parentOf) parents.set(child.path, parent.path);
	return { rows, familyOf, folded, shapes, parents, treeRows };
}
