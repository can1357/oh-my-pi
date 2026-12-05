import { isAutomaticForkTrigger } from "../../../session/session-entries";
import type { SessionSelectorEntry } from "./session-selector";

/**
 * One lane of an unfolded family's commit-style graph on a row: the row's `node`, a `rail` running past it,
 * `blank`, or part of the row's branch-out to the right of its node: `across` an idle lane, `cross` over a
 * rail, `tee` opening a fork's lane with more to its right, `corner` opening the last.
 */
export type SessionGraphCell = "node" | "rail" | "blank" | "across" | "cross" | "tee" | "corner";

/**
 * Whether a fork that recorded no trigger (written before triggers were) is likely a rewind, edit or retry:
 * a branched copy, which names its parent by file path (whole-session forks, tans and transfers name it by
 * id), still going by its parent's name (title, else first prompt). A deliberate branched copy that kept the
 * name folds too; it stays one Alt+E away.
 */
function looksAutomatic(session: SessionSelectorEntry, parent: SessionSelectorEntry): boolean {
	return (
		session.parentSessionPath?.endsWith(".jsonl") === true &&
		(session.title ?? session.firstMessage) === (parent.title ?? parent.firstMessage)
	);
}

/** A session's place in an unfolded family's fork graph. */
export interface SessionFamilyShape {
	/** Automatic forks between the session and its family's root. */
	readonly depth: number;
	/** Has forks of its own below it. */
	readonly parent: boolean;
	/** The row's lanes, left to right; a fork's first branch continues its lane, later ones open lanes to its right. */
	readonly cells: readonly SessionGraphCell[];
	/** The lanes still running under the row, which its detail line carries down. */
	readonly below: readonly boolean[];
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
}

/**
 * Groups `sessions` (recency order) into families joined by automatic forks (`rewind`, `edit`, `retry`
 * whose parent is listed), and by forks from before their trigger was recorded that look automatic (see
 * {@link looksAutomatic}). A folded family shows one row in its newest member's place: `current` when it is
 * a member, else the newest. An unfolded family (root path in `open`) shows its whole fork tree there,
 * root first, each session's forks oldest first. `keep` sessions (pinned) never fold away.
 */
export function foldSessionFamilies<T extends SessionSelectorEntry>(
	sessions: readonly T[],
	open: ReadonlySet<string>,
	keep: (session: T) => boolean,
	current?: string,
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
	for (const forks of children.values()) forks.sort((a, b) => created(a) - created(b));

	const rows: T[] = [];
	const folded = new Map<string, number>();
	const shapes = new Map<string, SessionFamilyShape>();
	const placed = new Set<T>();
	// Each lane holds the session it runs down to, null when idle; one family's graph at a time.
	let lanes: (T | null)[] = [];
	const walk = (session: T, depth: number): void => {
		if (placed.has(session)) return;
		placed.add(session);
		rows.push(session);
		const forks = (children.get(session) ?? []).filter(fork => !placed.has(fork));
		let column = lanes.indexOf(session);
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
		shapes.set(session.path, {
			depth,
			parent: forks.length > 0,
			cells,
			below: lanes.map(lane => lane != null),
		});
		for (const fork of forks) walk(fork, depth + 1);
	};
	for (const session of sessions) {
		if (placed.has(session)) continue;
		const rootPath = familyOf.get(session.path);
		if (rootPath === undefined) {
			rows.push(session);
			continue;
		}
		const root = byPath.get(rootPath)!;
		if (open.has(rootPath)) {
			lanes = [];
			walk(root, 0);
			continue;
		}
		if (keep(session)) {
			placed.add(session);
			rows.push(session);
			continue;
		}
		// Recency order: the first unkept member seen is the newest.
		const family = members.get(root)!;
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
	return { rows, familyOf, folded, shapes, parents };
}
