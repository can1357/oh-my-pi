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
import { type Accessor, computed, type JSXNode, type Signal, signal } from "@oh-my-pi/pi-tui";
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
export type FoldGroupTerm = {
	readonly look: "fold-group";
	readonly count: number;
	/** The span's true wall time: the first member's start to the last member's settle. */
	readonly elapsedMs?: number;
	/** Per-kind member counts, `Bash ×3 · Read ×1` shaped, Tern's own fold idiom; undefined when nothing is labeled. */
	readonly kinds?: string;
	/** Members without a label, `+N more` shaped; undefined when everything is labeled. */
	readonly rest?: string;
};

/** `Worked for 9.3s`: the head, Tern's own fold idiom; `Folded` when nothing carries a time. */
export function foldGroupLabel(term: Pick<FoldGroupTerm, "elapsedMs">): string {
	return term.elapsedMs !== undefined ? `Worked for ${formatDuration(term.elapsedMs)}` : "Folded";
}

/** `Bash ×5 · 1 read · +2 more`: the muted meta after the head, Tern's own fold idiom. */
export function foldGroupMeta(term: Pick<FoldGroupTerm, "kinds" | "rest">): string | undefined {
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
	// head and meta already carry the summary (a child repeating it painted a
	// second, dotted line inside the card).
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

/** The display state and node factory of one fold group row; its facts follow `members`. */
function foldGroupFactory(
	members: Accessor<readonly FoldMember[]>,
	elapsedMs: number | undefined,
	folded: Signal<boolean>,
): {
	readonly display: FoldGroupDisplay;
	factory(): JSXNode;
} {
	const term = computed((): FoldGroupTerm => {
		const current = members();
		const kinds = kindBreakdown(current);
		const rest = restCount(current);
		return {
			look: "fold-group",
			count: current.length,
			...(elapsedMs !== undefined ? { elapsedMs } : {}),
			...(kinds !== undefined ? { kinds } : {}),
			...(rest !== undefined ? { rest } : {}),
		};
	});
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
	/** The group's members, in transcript order (a released one is no longer among them). */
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
	 * Member `block` is about to be removed: it leaves the group (the row's facts follow). A stowed
	 * one first returns to the list right under the row, so the removal finds and disposes it; a
	 * group left with nothing stowed goes. Returns whether `block` was a member.
	 */
	release(block: TranscriptBlock): boolean;
	/** Whether the group still stands (its row live in the transcript). */
	readonly live: Accessor<boolean>;
}

/**
 * Stow `members` behind one compact row inserted at `index`. The members keep
 * their blocks alive; the terminal and Tern stop drawing them until the row
 * expands.
 */
export function foldGroupBlock(
	transcript: Transcript,
	index: number,
	members: readonly FoldMember[],
	elapsedMs: number | undefined,
	/** What changed rows leave scrollback (stowed members had rows there): the transcript replays it. */
	onListChange?: () => void,
): FoldGroupHandle {
	const folded = signal(true);
	const current = signal(members);
	const { display, factory } = foldGroupFactory(current, elapsedMs, folded);
	const block = transcript.mount(factory, { compact: () => true });
	const live = signal(true);
	const replayIfRetired = (): void => {
		if (current.peek().some(member => transcript.retired(member.block))) onListChange?.();
	};

	const reinsert = (): void => {
		// Back in order, right under the row; a member already drawn (a partial
		// lifecycle restore) is left where it is.
		let at = transcript.indexOf(block);
		at = at < 0 ? transcript.blocks().length : at + 1;
		for (const member of current.peek()) {
			if (transcript.indexOf(member.block) >= 0) continue;
			transcript.insertAt(at, member.block);
			at++;
		}
	};
	const stow = (): void => {
		// Members dropped while the group stood open (a rewind, a rebuild) are
		// gone for good: nothing stows a dead or missing block.
		for (const member of current.peek()) {
			if (member.block.node.disposed) continue;
			if (transcript.indexOf(member.block) >= 0) transcript.detach(member.block);
		}
	};
	/** The group goes: its row leaves the transcript. */
	const end = (): void => {
		live.set(false);
		transcript.remove(block);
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
		const remaining = current.peek().filter(member => !member.block.node.disposed);
		if (remaining.length === 0) {
			end();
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
	const release = (target: TranscriptBlock): boolean => {
		const list = current.peek();
		const at = list.findIndex(member => member.block === target);
		if (!live() || at < 0) return false;
		const remaining = list.toSpliced(at, 1);
		current.set(remaining);
		// An open group's members are listed (shown, even while a rebuild is staged): the
		// removal finds the member there, and the open row stays the span's toggle. A stowed
		// one returns under the row for the removal to dispose; a group left with nothing goes.
		if (folded.peek()) {
			const row = transcript.indexOf(block);
			transcript.insertAt(row < 0 ? transcript.blocks().length : row + 1, target);
			if (remaining.every(member => member.block.node.disposed)) {
				end();
				return true;
			}
		}
		// The row's facts changed: a row already in scrollback is drawn there again.
		if (transcript.retired(block)) onListChange?.();
		return true;
	};

	transcript.insertAt(index, block);
	for (const member of members) transcript.detach(member.block);
	// The row stands for finished work: it settles at once, so it retires to scrollback
	// like the blocks it replaces. Its members keep their own settle state.
	transcript.settle(block);
	return {
		block,
		display,
		get members() {
			return current.peek();
		},
		folded,
		expand,
		refold,
		dissolve,
		release,
		live,
	};
}
