/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A fold group: one compact transcript row standing for every block of a turn's
 * folded activity. Collapse older activity groups each inter-prompt span into
 * one row instead of one compact row per card.
 *
 * The row is a toggle that stays: expanding inserts the members right under it,
 * folding again stows them out of the drawn list. The group's
 * {@link TranscriptBlock} holds nothing but the row: the terminal draws it
 * through the `omp.fold-group` painter (`src/ui/styles/transcript/fold-group.ts`)
 * and Tern receives a bare folding card. The members stay mounted while stowed
 * (detached, never disposed), so unfolding returns them exactly as they were.
 */
import { type Accessor, type JSXNode, type Signal, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import { formatDuration } from "@oh-my-pi/pi-utils";
import type { Transcript, TranscriptBlock } from "../shell";

/** Every lifetime a folded member reports: its block's mount to its settle. */
export interface FoldMemberTime {
	/** When the member's block first appeared. */
	readonly mountedAt: number;
	/** When the member settled. */
	readonly settledAt: number;
}

/** One block a fold group stows. */
export interface FoldMember {
	readonly block: TranscriptBlock;
	readonly time?: FoldMemberTime;
	/** The member's kind label (the tool's name, `read`, `eval`), for the row's breakdown. */
	readonly label?: string;
	/** The run's own reply (a request drawing no prose): stowed and timed, but no activity the breakdown counts. */
	readonly reply?: true;
}

/** Terminal-only facts of a fold group row (`term`). */
export interface FoldGroupTerm {
	readonly look: "fold-group";
	readonly count: number;
	/** The span's true wall time: the first member's start to the last member's settle. */
	readonly elapsedMs?: number;
	/** Per-kind member counts, `Bash ×3 · Read ×1` shaped, Tern's own fold idiom; undefined when nothing is labeled. */
	readonly kinds?: string;
	/** Members without a label, `+N more` shaped; undefined when everything is labeled. */
	readonly rest?: string;
	/** A summary row's own head (`Earlier work`), in place of the span's `Worked for`. */
	readonly title?: string;
	readonly [fact: string]: unknown;
}

/** `Worked for 9.3s`: the head, Tern's own fold idiom; a summary row's own title; `Folded` when nothing carries a time. */
export function foldGroupLabel(term: FoldGroupTerm): string {
	if (term.title !== undefined) return term.title;
	return term.elapsedMs !== undefined ? `Worked for ${formatDuration(term.elapsedMs)}` : "Folded";
}

/** `Bash ×5 · 1 read · +2 more`: the muted meta after the head, Tern's own fold idiom. */
export function foldGroupMeta(term: FoldGroupTerm): string | undefined {
	const parts: string[] = [];
	if (term.kinds !== undefined) parts.push(term.kinds);
	if (term.rest !== undefined) parts.push(term.rest);
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** A fold group's display state: its row's facts and the fold toggle. */
export interface FoldGroupDisplay {
	/** The members stowed behind the row. */
	readonly folded: Accessor<boolean>;
	readonly term: Accessor<FoldGroupTerm>;
	/** A native or terminal fold toggle; the presenter answers by folding or expanding. */
	toggle(collapsed: boolean): void;
	/** The row's fold toggle (native or terminal) asked for a fold (`true`) or an expand (`false`). */
	onToggleRequest?: (collapsed: boolean) => void;
}

function foldGroupNode(display: FoldGroupDisplay): JSXNode {
	const term = display.term;
	// No text child: the terminal row is the painter's alone, and natively the
	// head and meta already carry the summary — a child repeating it painted a
	// second, dotted line inside the card.
	return (
		<card
			role="omp.fold-group"
			variant="bare"
			collapsible
			collapsed={display.folded}
			head={() => [{ t: foldGroupLabel(term()), s: "muted" }]}
			meta={() => foldGroupMeta(term())}
			onToggle={collapsed => display.toggle(collapsed)}
			term={term}
		/>
	);
}

/** The display state and node factory of one fold group row; `term` carries its facts (a grown group's change). */
export function foldGroupFactory(
	term: Accessor<FoldGroupTerm>,
	folded: Signal<boolean>,
): {
	readonly display: FoldGroupDisplay;
	factory(): JSXNode;
} {
	const display: FoldGroupDisplay = {
		folded,
		term,
		toggle(collapsed) {
			// The row asks; the presenter answers by folding or expanding the group.
			if (collapsed !== folded.peek()) display.onToggleRequest?.(collapsed);
		},
	};
	return {
		display,
		factory: () => foldGroupNode(display),
	};
}

/** A summary row's own head (`Earlier work`) and detail, in place of the span's breakdown. */
export interface FoldGroupSummary {
	readonly title: string;
	readonly detail?: string;
}

/** The row facts of a group standing for `members`. */
function foldGroupTerm(
	members: readonly FoldMember[],
	elapsedMs: number | undefined,
	summary: FoldGroupSummary | undefined,
): FoldGroupTerm {
	const kinds = summary ? summary.detail : kindBreakdown(members);
	const rest = summary ? undefined : restCount(members);
	return {
		look: "fold-group",
		count: members.length,
		...(elapsedMs !== undefined ? { elapsedMs } : {}),
		...(kinds !== undefined ? { kinds } : {}),
		...(summary ? { title: summary.title } : {}),
		...(rest !== undefined ? { rest } : {}),
	};
}

/** `Bash ×3 · Read ×1` shaped breakdown of the members' labels, Tern's own fold idiom. */
function kindBreakdown(members: readonly FoldMember[]): string | undefined {
	const counts = new Map<string, number>();
	for (const member of members) {
		if (member.label === undefined) continue;
		counts.set(member.label, (counts.get(member.label) ?? 0) + 1);
	}
	if (counts.size === 0) return undefined;
	return [...counts.entries()]
		.map(([label, count]) => `${label.charAt(0).toUpperCase()}${label.slice(1)} ×${count}`)
		.join(" · ");
}

/** `+N more` for the members no label covers; undefined when everything is labeled. */
function restCount(members: readonly FoldMember[]): string | undefined {
	const unlabeled = members.filter(member => member.label === undefined && !member.reply).length;
	return unlabeled > 0 ? `+${unlabeled} more` : undefined;
}

/**
 * A fold group mounted in the transcript: its row a permanent toggle, the
 * members stowed while folded and drawn right under the row while expanded.
 * Anything about to drop the row (a rebuild, a truncate, a session clear)
 * dissolves the group: folded members return to the list first, so a member
 * never leaks outside the drawn list.
 */
export interface FoldGroupHandle {
	readonly block: TranscriptBlock;
	readonly display: FoldGroupDisplay;
	/** The group's members, in transcript order. */
	readonly members: readonly FoldMember[];
	/** The members stowed while folded; drawn under the row while expanded. */
	readonly folded: Accessor<boolean>;
	/** Expand: the members return under the row, which stays as the toggle. */
	expand(): void;
	/** Fold again: the members stow behind the row. A group nothing is left of dissolves. */
	refold(): void;
	/**
	 * The row is about to drop: folded members return to the list so the drop
	 * takes them too, expanded ones are already in it. The group ends either way.
	 */
	dissolve(): void;
	/**
	 * Stow `added` (blocks listed after the folded row) behind the row too, which then stands for
	 * `elapsedMs` and `summary`: an `Earlier work` row takes in the next aged turn without handing
	 * back what it already stows.
	 */
	grow(added: readonly FoldMember[], elapsedMs: number | undefined, summary?: FoldGroupSummary): void;
	/** Whether the group still stands (its row live in the transcript). */
	readonly live: Accessor<boolean>;
}

/**
 * Stow `initial` behind one compact row inserted at `index` ({@link FoldGroupHandle.grow}
 * stows more). The members keep their blocks alive; the terminal and Tern stop drawing them
 * until the row expands.
 */
export function foldGroupBlock(
	transcript: Transcript,
	index: number,
	initial: readonly FoldMember[],
	elapsedMs: number | undefined,
	/** What changed rows leave scrollback (stowed members had rows there): the transcript replays it. */
	onListChange?: () => void,
	/** A summary row (`Earlier work`): its own head and detail in place of the span's breakdown. */
	summary?: FoldGroupSummary,
): FoldGroupHandle {
	const members = [...initial];
	const folded = signal(true);
	const term = signal(foldGroupTerm(members, elapsedMs, summary));
	const { display, factory } = foldGroupFactory(term, folded);
	const block = transcript.mount(factory, { compact: () => true });
	const live = signal(true);
	const replayIfRetired = (): void => {
		if (members.some(member => transcript.retired(member.block))) onListChange?.();
	};

	const reinsert = (): void => {
		// Back in order, right under the row; a member already drawn (a partial
		// lifecycle restore) is left where it is.
		let at = transcript.indexOf(block);
		at = at < 0 ? transcript.blocks().length : at + 1;
		for (const member of members) {
			if (transcript.indexOf(member.block) >= 0) continue;
			transcript.insertAt(at, member.block);
			at++;
		}
	};
	const stow = (): void => {
		// Members dropped while the group stood open (a rewind, a rebuild) are
		// gone for good: nothing stows a dead or missing block.
		for (const member of members) {
			if (member.block.node.disposed) continue;
			if (transcript.indexOf(member.block) >= 0) transcript.detach(member.block);
		}
	};
	const expand = (): void => {
		if (!live() || !folded.peek()) return;
		reinsert();
		folded.set(false);
		replayIfRetired();
	};
	const refold = (): void => {
		if (!live() || folded.peek()) return;
		// A group every member of which was dropped while open has nothing left
		// to stand for: it goes quietly instead of toggling an empty span.
		const remaining = members.filter(member => !member.block.node.disposed);
		if (remaining.length === 0) {
			live.set(false);
			transcript.remove(block);
			return;
		}
		stow();
		folded.set(true);
		replayIfRetired();
	};
	const dissolve = (): void => {
		if (!live()) return;
		live.set(false);
		if (folded.peek()) reinsert();
	};
	const grow = (added: readonly FoldMember[], grownMs: number | undefined, grownSummary?: FoldGroupSummary): void => {
		for (const member of added) {
			members.push(member);
			transcript.detach(member.block);
		}
		term.set(foldGroupTerm(members, grownMs, grownSummary));
		// The row's new facts and the blocks it now stows both change what scrollback shows.
		if (transcript.retired(block) || added.some(member => transcript.retired(member.block))) onListChange?.();
	};

	transcript.insertAt(index, block);
	for (const member of members) transcript.detach(member.block);
	// The row stands for finished work: it settles at once, so it retires to scrollback
	// like the blocks it replaces. Its members keep their own settle state.
	transcript.settle(block);
	return { block, display, members, folded, expand, refold, dissolve, grow, live };
}

/** The terminal row of `omp.fold-group`: the dim bullet and summary tucked cards share. */
function paintFoldGroup(node: UiNode, cx: PaintContext): Block {
	const theme = cx.theme;
	const term = readTerm(node);
	const label = theme.fg("muted", foldGroupLabel(term ?? { look: "fold-group", count: 0 }));
	const meta = term !== undefined ? foldGroupMeta(term) : undefined;
	const rest = meta !== undefined ? theme.fg("dim", ` · ${meta}`) : "";
	return { rows: [truncate(`${theme.fg("dim", "•")} ${label}${rest}`, cx.width)] };
}

/** The `term` prop the row carries for the terminal painter (stripped from the wire). */
function readTerm(node: UiNode): FoldGroupTerm | undefined {
	const own = node.props() as { term?: unknown };
	if (own.term && typeof own.term === "object" && (own.term as FoldGroupTerm).look === "fold-group")
		return own.term as FoldGroupTerm;
	for (const child of node.children()) {
		const props = child.props() as { term?: unknown };
		if (props.term && typeof props.term === "object" && (props.term as FoldGroupTerm).look === "fold-group")
			return props.term as FoldGroupTerm;
	}
	return undefined;
}

defineRolePainter("card", "omp.fold-group", paintFoldGroup);
