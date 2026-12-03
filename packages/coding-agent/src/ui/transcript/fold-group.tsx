/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A fold group: one compact transcript row standing for every block of a turn's
 * folded activity. Collapse older activity groups each inter-prompt span into
 * one row instead of one compact row per card.
 *
 * The row is a toggle that stays: expanding inserts the members right under it,
 * folding again stows them out of the drawn list. The group's
 * {@link TranscriptBlock} holds nothing but the row: the terminal draws it
 * through the `omp.fold-group` painter (`src/ui/styles/transcript/fold-group.ts`).
 * Only the terminal's presenter forms groups: on Tern's native surface the blocks
 * stay raw for Tern's own work fold. The members stay mounted while stowed
 * (detached, never disposed), so unfolding returns them exactly as they were.
 */
import { type Accessor, computed, type JSXNode, type Signal, signal } from "@oh-my-pi/pi-tui";
import { formatCount, formatElapsed } from "@oh-my-pi/pi-utils";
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
	/** The member's kind label (the tool's name, `read`, `eval`): a step the row counts. */
	readonly label?: string;
	/** How many calls of `label` the member stands for (a tool run's row); 1 when absent. */
	readonly count?: number;
}
/** Terminal-only facts of a fold group row (`term`). */
export type FoldGroupTerm = {
	readonly look: "fold-group";
	readonly count: number;
	/** The span's true wall time: the first member's start to the last member's settle. */
	readonly elapsedMs?: number;
	/** `5 steps` (Tern's own count), or a summary row's own detail (`3 turns`, a tool run's recipients); undefined when nothing counts. */
	readonly detail?: string;
	/** A summary row's own head (a folded-turns row's {@link workedFor}, a tool run's `Waited for 19m 00s`), in place of the span's `Worked for`. */
	readonly title?: string;
};

/** `Worked for 9.3s`: Tern's own head for a settled work run; `Worked` when nothing carries a time, as Tern reads an untimed run. */
export function workedFor(elapsedMs: number | undefined): string {
	return elapsedMs !== undefined ? `Worked for ${formatElapsed(elapsedMs)}` : "Worked";
}

/** The row's head: a summary row's own title, else {@link workedFor} the span. */
export function foldGroupLabel(term: Pick<FoldGroupTerm, "elapsedMs" | "title">): string {
	return term.title ?? workedFor(term.elapsedMs);
}

/** A fold group's display state: its row's facts and the fold toggle. */
export interface FoldGroupDisplay {
	/** The members stowed behind the row. */
	readonly folded: Accessor<boolean>;
	readonly term: Accessor<FoldGroupTerm>;
	/** The row draws nothing (a tool run's row while tool activity is hidden, like the calls it stands for). */
	readonly hidden?: Accessor<boolean>;
	/** The row is natively a note (a tool run's, see {@link FoldGroupSummary.note}). */
	readonly note?: boolean;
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
	// A tool run's row sits inside a turn's work: as a note, Tern folds it into the
	// work run around it instead of splitting that run.
	return (
		<card
			role="omp.fold-group"
			variant="bare"
			{...(display.note ? { chatPart: "note" as const } : {})}
			collapsible
			collapsed={display.folded}
			head={() => [{ t: foldGroupLabel(term()), s: "muted" }]}
			meta={() => term().detail}
			onToggle={collapsed => display.toggle(collapsed)}
			{...(display.hidden ? { hidden: display.hidden } : {})}
			term={term}
		/>
	);
}

/** The display state and node factory of one fold group row; `term` carries its facts (a grown or released group's change). */
function foldGroupFactory(
	term: Accessor<FoldGroupTerm>,
	folded: Signal<boolean>,
	summary?: FoldGroupSummary,
): {
	readonly display: FoldGroupDisplay;
	factory(): JSXNode;
} {
	const display: FoldGroupDisplay = {
		folded,
		term,
		...(summary?.hidden ? { hidden: summary.hidden } : {}),
		...(summary?.note ? { note: true } : {}),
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

/**
 * A summary row's own head and detail, in place of the span's step count: a folded-turns row's
 * (`Worked for 4m 05s`, `3 turns`) or a tool run's (`Waited for 19m 00s`, `4 calls`).
 */
export interface FoldGroupSummary {
	readonly title: string;
	readonly detail?: string;
	/** The row draws nothing while this says so (a tool run's row, with the tool activity it stands for). */
	readonly hidden?: Accessor<boolean>;
	/** The row sits inside a turn's work (a tool run's): natively a note, which Tern folds into the work run around it. */
	readonly note?: boolean;
}

/** The row facts of a group standing for `members`. */
function foldGroupTerm(
	members: readonly FoldMember[],
	elapsedMs: number | undefined,
	summary: FoldGroupSummary | undefined,
): FoldGroupTerm {
	const detail = summary ? summary.detail : stepCount(members);
	return {
		look: "fold-group",
		count: members.length,
		...(elapsedMs !== undefined ? { elapsedMs } : {}),
		...(detail !== undefined ? { detail } : {}),
		...(summary ? { title: summary.title } : {}),
	};
}

/** `5 steps`: the members' calls (a tool run's row counting each), Tern's own count; undefined when none is labeled. */
function stepCount(members: readonly FoldMember[]): string | undefined {
	let steps = 0;
	for (const member of members) if (member.label !== undefined) steps += member.count ?? 1;
	return steps > 0 ? formatCount("step", steps) : undefined;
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
	 * Stow `added` (blocks listed after the folded row) behind the row too, which then stands for
	 * `elapsedMs` and `summary`: a folded-turns row takes in the next aged turn without handing
	 * back what it already stows.
	 */
	grow(added: readonly FoldMember[], elapsedMs: number | undefined, summary?: FoldGroupSummary): void;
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
	/** A summary row (folded turns', a tool run's): its own head and detail in place of the span's step count. */
	summary?: FoldGroupSummary,
): FoldGroupHandle {
	const folded = signal(true);
	const current = signal<readonly FoldMember[]>([...initial]);
	const facts = signal({ elapsedMs, summary });
	const term = computed(() => foldGroupTerm(current(), facts().elapsedMs, facts().summary));
	const { display, factory } = foldGroupFactory(term, folded, summary);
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
	const grow = (added: readonly FoldMember[], grownMs: number | undefined, grownSummary?: FoldGroupSummary): void => {
		current.set([...current.peek(), ...added]);
		for (const member of added) transcript.detach(member.block);
		facts.set({ elapsedMs: grownMs, summary: grownSummary });
		// The row's new facts and the blocks it now stows both change what scrollback shows.
		if (transcript.retired(block) || added.some(member => transcript.retired(member.block))) onListChange?.();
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
	for (const member of current.peek()) transcript.detach(member.block);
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
		grow,
		release,
		live,
	};
}
