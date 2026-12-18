/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The transcript: the main region's blocks, in order.
 *
 * Each block is one owned node (see {@link ViewList}). Settling a block
 * tells the renderer it is final: a plain terminal may then move its rows
 * into scrollback, where they can no longer change; Tern drops its retained
 * description. Changing or removing a block whose rows already reached
 * scrollback needs a history replay, which {@link Transcript.redraw} and
 * {@link Transcript.truncate} run once per batch.
 *
 * A settled block whose content still has work in flight that changes its
 * rows ({@link holdSettle}: a figure whose raster has not landed) stays
 * live until that work ends, so scrollback gets its final rows.
 *
 * Compact blocks (one-row notices, markers) pack against compact neighbours:
 * the terminal draws no blank row between them and Tern shows the run as one
 * gapless block (a `col` with role `omp.compact`).
 */
import {
	type Accessor,
	batch,
	computed,
	createContext,
	createRoot,
	effect,
	getOwner,
	isSettled,
	type JSXNode,
	onCleanup,
	type Owner,
	provide,
	runWithOwner,
	type Signal,
	settle,
	signal,
	structural,
	type UiHandlers,
	type UiNode,
	untrack,
	useContext,
} from "@oh-my-pi/pi-tui";
import { holdsImage } from "@oh-my-pi/pi-tui/driver/images/anchor";
import type { ReplayOptions } from "@oh-my-pi/pi-tui/term/backend";
import { type Block, defineRolePainter, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { mountNode, type ViewEntry, ViewList } from "./views";

const replayIdentity = Symbol("transcript.replayIdentity");

/** A repair reorders borrowed rows into the authoritative replay; the park still owns them until commit. */
interface BlockRepair {
	readonly candidates: Map<string, Set<TranscriptBlock>>;
	readonly borrowed: Set<TranscriptBlock>;
	readonly finalizers: Map<TranscriptBlock, { finish: () => void; cancel?: () => void }>;
}

/** A block in the transcript. */
export interface TranscriptBlock extends ViewEntry {
	/** Candidate identities for an authoritative focus replay. Presenters validate content separately. */
	[replayIdentity]?: () => string | readonly string[] | undefined;
	/** A real user prompt for transcript navigation, not a synthetic message. */
	readonly prompt?: true;
	/** Whether the block currently draws as compact rows (reactive). */
	readonly compact: Accessor<boolean>;
	/** The block draws its own blank row below it: no separator follows it. */
	readonly spacedBelow: boolean;
	/** The block heads the transcript (see {@link BlockOptions.head}). */
	readonly head: boolean;
	/**
	 * The nodes Tern receives for the block (reactive): its content without the terminal's
	 * edge-trimming wrapper, or an inline block's children (see {@link BlockOptions.inline}).
	 */
	readonly native: Accessor<readonly UiNode[]>;
}

/**
 * Whether `node` draws something: a layout `col`/`row` only through a child that does. Selectors
 * over transcript turns (`/rewind`) step over a turn whose blocks draw nothing, such as the empty
 * reply a user interrupt leaves.
 */
export function showsAnything(node: UiNode): boolean {
	if (node.kind !== "col" && node.kind !== "row") return true;
	return node.children().some(showsAnything);
}

/** Options of {@link Transcript.append}. */
export interface BlockOptions {
	readonly prompt?: boolean;
	/** Pack against compact neighbours (may change over time). */
	readonly compact?: Accessor<boolean>;
	/**
	 * The block draws its own blank rows (the welcome card): they are kept, and the terminal adds no
	 * separator below it. Other blocks have blank edge rows trimmed.
	 */
	readonly spacedBelow?: boolean;
	/**
	 * The block heads the transcript and is not a session message (the welcome card, the header
	 * lines under it): a rebuild's {@link Transcript.commit} keeps it on top instead of dropping it.
	 */
	readonly head?: boolean;
	/**
	 * Natively the block's children stand in the main region themselves (the welcome card between
	 * its spacers, as Tern lays out omp's start screen). Only with {@link spacedBelow}.
	 */
	readonly inline?: boolean;
}

/** What the transcript needs from the running host. */
export interface TranscriptHost {
	/** Whether `node` has rows in terminal scrollback. */
	retired(node: UiNode): boolean;
	/** Whether the terminal acknowledged rows of `node`'s own content in scrollback, not only its separator. */
	contentInHistory(node: UiNode): boolean;
	/** Rebuild terminal scrollback from the current main region. */
	replayHistory(options?: ReplayOptions): void;
	/** Describe again the settled block holding `node` (Tern dropped its description). */
	redescribe(node: UiNode): void;
	/** The main region shows another document from the next frame on (Tern starts the view at its end). */
	renew(): void;
}

const NOT_COMPACT: Accessor<boolean> = () => false;

/** Registers a settle hold with the block being built. */
const SettleHolds = createContext<((pending: Accessor<boolean>) => void) | undefined>(undefined, "omp.settleHolds");

/**
 * Keep the transcript block being built live while `pending` is true, even
 * once it is settled: work that still changes its rows (a figure's raster)
 * must land before the block's rows go to scrollback. The hold ends with
 * the calling scope; outside a transcript block it does nothing.
 */
export function holdSettle(pending: Accessor<boolean>): void {
	useContext(SettleHolds)?.(pending);
}

/** Describes the block being built again once it is settled (see {@link settledRevision}). */
const SettledRevision = createContext<(() => void) | undefined>(undefined, "omp.settledRevision");

/**
 * How content of the transcript block being built says it changed after the
 * block settled (state the user changed from elsewhere: a bash card's
 * inspector): Tern, which dropped a settled block's description, gets it
 * again. Outside a transcript block the returned function does nothing.
 */
export function settledRevision(): () => void {
	return useContext(SettledRevision) ?? (() => {});
}

/** A mounted block's settle holds and the scope that owns it. */
interface BlockHolds {
	readonly owner: Owner | null;
	readonly pending: Signal<readonly Accessor<boolean>[]>;
	/** {@link Transcript.settle} was asked. */
	requested: boolean;
}

/** See the module docs. */
export class Transcript {
	/** The blocks drawn. */
	readonly #shown = new ViewList<TranscriptBlock>();
	/** Where edits go: the shown list, or a staged one while a rebuild builds off-screen. */
	readonly #target = signal(this.#shown);
	readonly #byNode = new WeakMap<UiNode, TranscriptBlock>();
	readonly #holds = new WeakMap<UiNode, BlockHolds>();
	/** Native wrappers of compact runs, keyed by the run's first member. */
	readonly #wrappers = new Map<UiNode, CompactRun>();
	/** Blocks a {@link commit} put aside: mounted, off-screen until {@link unpark} or {@link dropParked}. */
	readonly #parked = new ViewList<TranscriptBlock>();
	readonly #cover = signal(false);
	#repair: BlockRepair | undefined;
	/** {@link #wrappers} of the parked blocks' compact runs, kept so they come back as they were. */
	#parkedWrappers = new Map<UiNode, CompactRun>();
	readonly #nativeRuns = new NativeRuns(
		() => this.#wrappers,
		() => this.#parkedWrappers,
	);
	#host: TranscriptHost | undefined;
	#insertionPoint: TranscriptBlock | undefined;
	/**
	 * What a live fold group does when an operation is about to drop a block
	 * ({@link unfoldBeforeDrop}): a group's row reinserts its stowed members
	 * before it, so the drop takes them too; a member leaves its group and a
	 * stowed one returns to the list, so its removal disposes it. A member never
	 * outlives the transcript entry it belongs to this way.
	 */
	#dropHandler: ((block: TranscriptBlock) => void) | undefined;

	/** The handler fold groups register (one transcript has one presenter folding it). */
	setDropHandler(handler: ((block: TranscriptBlock) => void) | undefined): void {
		this.#dropHandler = handler;
	}

	/** A `select` no handler inside its block took: an extension link label clicked in Markdown (its href). */
	onSelect: ((item: string) => void) | undefined;
	/**
	 * An action no node inside a block handled (`subagents.focus=<id>` from a task card's agent row,
	 * a fleet button's `tray.stop`), with the value Tern split off it (`act=value` arrives as both).
	 */
	onAction: ((act: string, value: string | undefined) => void) | undefined;

	/** Blocks in order (reactive); while {@link stage}d, the staged ones. */
	readonly blocks: Accessor<readonly TranscriptBlock[]> = () => this.#target().entries();

	/** The committed blocks (reactive); consumers acting on the visible view never index an off-screen replay. */
	readonly shownBlocks = this.#shown.entries;

	/** The blocks' nodes, as the terminal draws them (reactive). */
	readonly nodes: Accessor<readonly UiNode[]> = this.#shown.nodes;

	get #blocks(): ViewList<TranscriptBlock> {
		return this.#target.peek();
	}

	/** Whether a rebuild is staged ({@link stage}). */
	get staged(): boolean {
		return this.#target.peek() !== this.#shown;
	}

	/**
	 * Build the next transcript off-screen: until {@link commit} or {@link abort}, every edit goes
	 * to an empty staged list while the shown blocks keep drawing.
	 */
	stage(): void {
		if (!this.staged) this.#target.set(new ViewList<TranscriptBlock>(this.#releaseStaged));
	}

	/** A removed/aborted stage entry that was borrowed remains owned by the parked document. */
	readonly #releaseStaged = (block: TranscriptBlock): void => {
		const repair = this.#repair;
		repair?.finalizers.get(block)?.cancel?.();
		repair?.finalizers.delete(block);
		if (!repair?.borrowed.delete(block)) block.dispose();
	};

	/** Stage an authoritative replay, allowing its presenters to borrow unchanged rows from the parked document. */
	stageRepair(): void {
		this.stage();
		const candidates = new Map<string, Set<TranscriptBlock>>();
		for (const block of this.#parked.peek()) {
			const keys = block[replayIdentity]?.();
			if (keys === undefined || block.node.disposed) continue;
			for (const key of typeof keys === "string" ? [keys] : keys) {
				let bucket = candidates.get(key);
				if (!bucket) candidates.set(key, (bucket = new Set()));
				bucket.add(block);
			}
		}
		this.#repair = { candidates, borrowed: new Set(), finalizers: new Map() };
	}

	/** Whether the current replay may reuse parked blocks rather than remounting them. */
	get repairing(): boolean {
		return this.#repair !== undefined;
	}

	/** Register a presenter's stable candidate key(s); the late read follows call ID rewrites and streamed completions. */
	remember(block: TranscriptBlock, keys: () => string | readonly string[] | undefined): void {
		block[replayIdentity] = keys;
	}

	/** Append the first unclaimed parked block whose identity and presentation match this replayed row. */
	reuse(key: string, accepts: (block: TranscriptBlock) => boolean): TranscriptBlock | undefined {
		const repair = this.#repair;
		const candidates = repair?.candidates.get(key);
		if (!repair || !candidates) return undefined;
		for (const block of candidates) {
			if (repair.borrowed.has(block) || block.node.disposed || !accepts(block)) continue;
			candidates.delete(block);
			repair.borrowed.add(block);
			this.#blocks.push(block);
			return block;
		}
		return undefined;
	}

	/** Apply derived state gathered across a repair only if the staged block actually commits. */
	onRepairCommit(block: TranscriptBlock, finish: () => void, cancel?: () => void): void {
		this.#repair?.finalizers.set(block, { finish, cancel });
	}

	/**
	 * Show the staged blocks in place of the shown ones, which are disposed (`preserve`: kept,
	 * after the staged ones; `parkExcept`: keep all but the supplied transient blocks for {@link unpark}, in place of any parked
	 * before). Head blocks ({@link BlockOptions.head}) stay above the staged ones. Scrollback is
	 * rebuilt when `history` asks or a removed block had rows there. `renew`: the staged blocks
	 * are another chat (another agent's), which Tern shows from its end.
	 */
	commit(options?: {
		preserve?: boolean;
		parkExcept?: ReadonlySet<TranscriptBlock>;
		history?: boolean;
		renew?: boolean;
	}): void {
		const staged = this.#target.peek();
		if (staged === this.#shown) return;
		if (!options?.preserve) {
			// The members of a dropped fold group return before the drop reads the list: they
			// reinsert into the shown blocks, so the retargeting comes first (while staged, edits
			// would land in the staged list). After it every edit is the commit's own.
			this.#target.set(this.#shown);
			// Parked blocks stay as they are for {@link unpark}; only those that go hand their members back.
			const parkExcept = options?.parkExcept;
			this.#unfoldBeforeDropping(block => !block.head && (!parkExcept || parkExcept.has(block)));
		}
		batch(() => {
			const built = staged.take();
			this.#target.set(this.#shown);
			if (this.#repair) {
				const { borrowed, finalizers } = this.#repair;
				this.#repair = undefined;
				this.#cover.set(false);
				for (const block of this.#parked.take()) {
					if (!borrowed.has(block)) this.#disposeParked(block);
				}
				for (const [first, wrapper] of this.#parkedWrappers) this.#wrappers.set(first, wrapper);
				this.#parkedWrappers.clear();
				for (const { finish } of finalizers.values()) finish();
			}
			const retired = this.#swap(built, options?.preserve ? "keep" : (options?.parkExcept ?? "dispose"));
			if (options?.renew) this.#host?.renew();
			if (options?.history || retired) this.#host?.replayHistory();
		});
	}

	/**
	 * Show the parked blocks and any staged suffix in place of the shown ones (head blocks stay
	 * on top), which are disposed. `history` and `renew` as for {@link commit}.
	 */
	unpark(options?: { history?: boolean; renew?: boolean }): void {
		batch(() => {
			const parked = this.#parked.take();
			this.#cover.set(false);
			// A focus catch-up stages only the new suffix. Keep the inline document covered until both are ready.
			const tail = this.staged ? this.#blocks.take() : [];
			this.#target.set(this.#shown);
			// The shown blocks go: a fold group among them hands its members back first, so they go too.
			this.#unfoldBeforeDropping(block => !block.head);
			for (const [first, wrapper] of this.#parkedWrappers) this.#wrappers.set(first, wrapper);
			this.#parkedWrappers = new Map();
			const retired = this.#swap(parked, "dispose", tail);
			if (options?.renew) this.#host?.renew();
			if (options?.history || retired) this.#host?.replayHistory();
		});
	}

	/** Dispose the parked blocks (a parked fold group's stowed members with its row). */
	dropParked(): void {
		this.#cover.set(false);
		if (this.#repair) {
			// A settings/session reset during a yielded repair: its staged rows now belong only to that stage.
			for (const block of this.#parked.take()) if (!this.#repair.borrowed.has(block)) this.#disposeParked(block);
			this.#repair.borrowed.clear();
			this.#repair.candidates.clear();
		} else for (const block of this.#parked.take()) this.#disposeParked(block);
		for (const wrapper of this.#parkedWrappers.values()) wrapper.dispose();
		this.#parkedWrappers.clear();
	}

	/** Dispose a parked block; a parked fold group ends first, taking its stowed members with it. */
	#disposeParked(block: TranscriptBlock): void {
		this.unfoldBeforeDrop(block);
		block.dispose();
	}

	/**
	 * Show `blocks` under the head blocks in one write, in place of the shown non-head blocks,
	 * which are disposed, kept below `blocks`, or parked. Returns whether a block that left had
	 * rows in scrollback.
	 */
	#swap(
		blocks: readonly TranscriptBlock[],
		previousGo: "dispose" | "keep" | ReadonlySet<TranscriptBlock>,
		tail: readonly TranscriptBlock[] = [],
	): boolean {
		this.#nativeRuns.checkOrder = true;
		const shown = this.#shown.take();
		const head = shown.filter(block => block.head);
		const previous = shown.filter(block => !block.head);
		// Asked before the blocks that leave are disposed.
		const retired = previousGo !== "keep" && previous.some(block => this.retired(block));
		this.#shown.push(...head, ...blocks, ...tail, ...(previousGo === "keep" ? previous : []));
		if (previousGo === "dispose") for (const block of previous) block.dispose();
		else if (previousGo !== "keep") {
			this.dropParked();
			this.#cover.set(true);
			for (const block of previous) {
				if (previousGo.has(block)) block.dispose();
				else this.#parked.push(block);
			}
			// Their compact runs' wrappers go with them, so Tern keeps the same nodes.
			for (const block of previous) {
				if (previousGo.has(block)) continue;
				const wrapper = this.#wrappers.get(block.node);
				if (!wrapper) continue;
				this.#wrappers.delete(block.node);
				this.#parkedWrappers.set(block.node, wrapper);
			}
		}
		return retired;
	}

	/** Drop the staged blocks; the shown ones stay. */
	abort(): void {
		const staged = this.#target.peek();
		if (staged === this.#shown) return;
		// A fold group in the staged list hands its members back first, so the drop takes them too.
		this.#unfoldBeforeDropping(() => true);
		this.#target.set(this.#shown);
		staged.clear();
		this.#repair = undefined;
	}

	/** Attach the running host (scrollback queries and replays). */
	attach(host: TranscriptHost | undefined): void {
		this.#host = host;
	}

	get length(): number {
		return this.#blocks.length;
	}

	/** Look up one block without retaining a snapshot (for prompt reactions during replay). */
	at(index: number): TranscriptBlock | undefined {
		return this.#blocks.at(index);
	}

	/** Mount a block at the end (before the insertion point while one is set); `factory` must build exactly one node. */
	append(factory: () => JSXNode, options?: BlockOptions): TranscriptBlock {
		if (this.#insertionPoint) return this.insertBefore(this.#insertionPoint, factory, options);
		const block = this.#mount(factory, options);
		this.#blocks.push(block);
		return block;
	}

	/**
	 * Make {@link append} insert before `anchor` until cleared (`undefined`): a rebuild replays
	 * history above blocks that stay live under it.
	 */
	setInsertionPoint(anchor: TranscriptBlock | undefined): void {
		this.#insertionPoint = anchor;
	}

	/**
	 * Mount a block without listing it: the caller places it with {@link insertAt}
	 * (a fold group's row mounts before its members make room for it). `factory`
	 * must build exactly one node.
	 */
	mount(factory: () => JSXNode, options?: BlockOptions): TranscriptBlock {
		return this.#mount(factory, options);
	}

	/**
	 * Remove every block but `keep`, in one pass; scrollback is rebuilt once when any removed
	 * block had rows there.
	 */
	retain(keep: ReadonlySet<TranscriptBlock>): void {
		this.#unfoldBeforeDropping(block => !keep.has(block));
		// Asked before the removed blocks are disposed.
		const retired = this.#blocks.peek().some(block => !keep.has(block) && this.retired(block));
		this.#nativeRuns.checkOrder = true;
		this.#blocks.retain(block => keep.has(block));
		if (retired) this.#host?.replayHistory({ preserveDock: true });
	}

	/**
	 * Take `block` out of the list without disposing it: its node leaves the
	 * terminal while the block itself stays live ({@link insertAt} returns it).
	 * A fold group stows its members this way. False when the block is not listed.
	 */
	detach(block: TranscriptBlock): boolean {
		this.#nativeRuns.checkOrder = true;
		return this.#blocks.detach(block);
	}

	/** Return a detached block at `index`, before whatever holds it now. */
	insertAt(index: number, block: TranscriptBlock): void {
		this.#nativeRuns.checkOrder = true;
		this.#blocks.insertAt(index, block);
	}

	/** `block`'s position in the list, -1 when it is not listed (a stowed fold member). */
	indexOf(block: TranscriptBlock): number {
		return this.#blocks.peek().indexOf(block);
	}

	/**
	 * Let a fold group hand its stowed members back before an operation drops
	 * its row ({@link retain}, {@link truncate}, {@link commit}, {@link clear},
	 * {@link remove}), so the members go or stay with it instead of leaking
	 * live blocks nothing draws; a member about to go ({@link remove}) leaves
	 * its group first, stowed or not. No-op for any other block.
	 */
	unfoldBeforeDrop(block: TranscriptBlock): void {
		this.#dropHandler?.(block);
	}

	/**
	 * {@link unfoldBeforeDrop} every listed block `drops` selects. The list is read again
	 * after each one: a group stowed among another group's members (a span row inside
	 * a folded-turns row) returns right under that row, so the walk reaches it and it hands
	 * back its own members in turn.
	 */
	#unfoldBeforeDropping(drops: (block: TranscriptBlock, index: number) => boolean): void {
		const handler = this.#dropHandler;
		if (handler === undefined) return;
		for (let i = 0; i < this.#blocks.length; i++) {
			const block = this.#blocks.peek()[i]!;
			if (drops(block, i)) handler(block);
		}
	}

	/** Mount a block before `anchor` (at the end when it is gone). */
	insertBefore(anchor: TranscriptBlock, factory: () => JSXNode, options?: BlockOptions): TranscriptBlock {
		const block = this.#mount(factory, options);
		this.#nativeRuns.checkOrder = true;
		this.#blocks.insertBefore(anchor, block);
		return block;
	}

	/** The block owning `node`, if any. */
	blockOf(node: UiNode): TranscriptBlock | undefined {
		return this.#byNode.get(node);
	}

	/** Mark `block` final, once no {@link holdSettle} of its content is pending. */
	settle(block: TranscriptBlock): void {
		const holds = this.#holds.get(block.node);
		if (!holds || block.node.disposed) {
			settleBlock(block);
			return;
		}
		if (holds.requested) return;
		holds.requested = true;
		// Content built on demand (a reply's figures once it stops streaming) registers its holds now,
		// not when the next frame paints the block.
		untrack(() => buildTree(block.node));
		runWithOwner(holds.owner, () =>
			effect(() => {
				if (!holds.pending().some(pending => pending())) untrack(() => settleBlock(block));
			}),
		);
	}

	/** Whether `block` has rows in terminal scrollback. */
	retired(block: TranscriptBlock): boolean {
		return this.#host?.retired(block.node) ?? false;
	}

	/** Whether the terminal acknowledged rows of `block`'s own content in scrollback, not only its separator. */
	contentInHistory(block: TranscriptBlock): boolean {
		return this.#host?.contentInHistory(block.node) ?? false;
	}

	/** Remove `block`; scrollback is rebuilt when it had rows there. */
	remove(block: TranscriptBlock): void {
		this.unfoldBeforeDrop(block);
		if (this.staged && this.#blocks.remove(block)) return;
		const retired = this.retired(block);
		// A shown block may go while a rebuild is staged (a notice, a displaced card).
		this.#nativeRuns.checkOrder = true;
		const removed = (this.staged && this.#parked.remove(block)) || this.#shown.remove(block);
		if (removed && retired) this.#host?.replayHistory();
	}

	/**
	 * Remove `block` and every block after it. Scrollback is rebuilt when any
	 * of them had rows there; `replay: false` reports that instead (returns
	 * false) so the caller can choose a full rebuild. Fold groups stowed under
	 * `block` hand their members back first, so the cut drops them too.
	 */
	truncate(block: TranscriptBlock, options?: { replay?: boolean }): boolean {
		const index = this.#blocks.peek().indexOf(block);
		if (index < 0) return true;
		const retired = this.#blocks
			.peek()
			.slice(index)
			.some(entry => this.retired(entry));
		if (retired && options?.replay === false) return false;
		this.#unfoldBeforeDropping((_, at) => at >= index);
		this.#nativeRuns.checkOrder = true;
		this.#blocks.truncate(index);
		if (retired) this.#host?.replayHistory();
		return true;
	}

	/**
	 * Run `redraw` over `blocks` (it returns whether the block's display
	 * changed). Live blocks repaint by themselves; changed blocks with rows in
	 * scrollback rebuild it once for the batch.
	 */
	redraw(blocks: Iterable<TranscriptBlock>, redraw: (block: TranscriptBlock) => boolean): void {
		let replay = false;
		for (const block of blocks) if (redraw(block) && this.retired(block)) replay = true;
		if (replay) this.#host?.replayHistory();
	}

	/** Remove every block; `history` also clears terminal scrollback (session switch, `/clear`). */
	clear(options?: { history?: boolean }): void {
		this.abort();
		this.#unfoldBeforeDropping(() => true);
		this.#nativeRuns.checkOrder = true;
		this.#blocks.clear();
		for (const run of this.#wrappers.values()) run.dispose();
		this.#wrappers.clear();
		if (options?.history) this.#host?.replayHistory();
	}

	/** Blank rows the terminal draws between two non-empty blocks: none inside a compact run or under a self-spaced block. */
	readonly separator = (above: UiNode, below: UiNode): number => {
		// A self-spaced block's own blank row stands in for the separator while it is on screen; once
		// it went into scrollback the next block takes its separator too (the old header's retirement).
		if (this.#byNode.get(above)?.spacedBelow) return this.#host?.retired(above) ? 1 : 0;
		return this.#compact(above) && this.#compact(below) ? 0 : 1;
	};

	/**
	 * The main region as Tern receives it: runs of two or more consecutive
	 * compact blocks wrapped in one gapless `col` (reactive). A wrapper is
	 * reused while its run starts with the same block and settles with its
	 * last member. A call never goes into a wrapper: Tern's work fold reads
	 * only main's own children (it never folds a nested tool), so a compact
	 * call (tucked, or a one-row presentation) stays one of them.
	 */
	readonly nativeNodes: Accessor<readonly UiNode[]> = structural(previous =>
		this.#nativeRuns.nodes(this.#shown.entries(), previous),
	);

	/** Whether the inline document is parked underneath another transcript (reactive). */
	readonly parked: Accessor<boolean> = this.#cover;

	/** Route `select`s and actions nothing under `node` handled to the transcript's handlers. */
	#fallback(node: UiNode): void {
		const handlers = node.handlers as UiHandlers;
		handlers.onSelect ??= item => this.onSelect?.(item);
		handlers.onAction ??= (act, event) => this.onAction?.(act, event.value);
	}

	#compact(node: UiNode): boolean {
		return this.#byNode.get(node)?.compact() ?? false;
	}

	#mount(factory: () => JSXNode, options: BlockOptions | undefined): TranscriptBlock {
		let holds: BlockHolds | undefined;
		const hold = (pending: Accessor<boolean>): void => {
			holds!.pending.update(list => [...list, pending]);
			onCleanup(() => holds!.pending.update(list => list.filter(other => other !== pending)));
		};
		const revise = (): void => {
			for (const node of untrack(native)) this.#host?.redescribe(node);
		};
		const build = (): JSXNode => {
			holds = { owner: getOwner(), pending: signal<readonly Accessor<boolean>[]>([]), requested: false };
			return provide(SettleHolds, hold, () => provide(SettledRevision, revise, factory));
		};
		// A self-spaced block keeps its blank rows; any other has them trimmed (the separator spaces it).
		const entry = options?.spacedBelow
			? mountNode(build, "A transcript block")
			: mountNode(() => <col role="omp.block">{build()}</col>, "A transcript block");
		this.#holds.set(entry.node, holds!);
		const own: readonly UiNode[] = [entry.node];
		const native: Accessor<readonly UiNode[]> = options?.spacedBelow
			? options.inline
				? () => entry.node.children()
				: () => own
			: () => entry.node.children();
		// A `select` nothing inside the block took (a link label in Markdown) reaches the transcript,
		// as does an action nothing inside it handled (a task card's agent row). Natively the
		// block's own nodes are the top of the path: they carry the fallbacks too.
		this.#fallback(entry.node);
		let fallen: readonly UiNode[] | undefined;
		// Every native region pass reads each block's packing: memoized, a change elsewhere in a block
		// (a streaming tool's args) does not recompute it, nor make the region pass again.
		const compact = options?.compact;
		const block: TranscriptBlock = {
			...entry,
			compact: compact ? runWithOwner(holds!.owner, () => computed(() => compact())) : NOT_COMPACT,
			spacedBelow: options?.spacedBelow === true,
			head: options?.head === true,
			...(options?.prompt ? { prompt: true } : {}),
			native: () => {
				const nodes = native();
				if (nodes !== fallen) {
					fallen = nodes;
					for (const node of nodes) this.#fallback(node);
				}
				return nodes;
			},
		};
		this.#byNode.set(entry.node, block);
		return block;
	}
}

/**
 * Whether `block` joins a compact run: a compact block that is not a call. A call is a `tool` node,
 * or a block in a call's role (`omp.tool.read`, a read group's column).
 */
function joinsRun(block: TranscriptBlock): boolean {
	if (!block.compact()) return false;
	return !block.native().some(node => {
		const props: object = node.props();
		return (
			node.kind === "tool" ||
			("role" in props && typeof props.role === "string" && props.role.startsWith("omp.tool."))
		);
	});
}

/** Blocks per chunk of {@link NativeRuns}. */
const CHUNK_BLOCKS = 64;
const NO_WRAPPERS: readonly CompactRun[] = [];

/** A chunk's share of the native region; its edge compact blocks are joined with its neighbours' by the pass. */
interface ChunkRuns {
	/** Compact blocks at its start (all of them when every block is compact). */
	readonly head: number;
	/** Compact blocks after its last non-compact one. */
	readonly tail: number;
	/** The native nodes of the blocks between, their compact runs wrapped. */
	readonly nodes: readonly UiNode[];
}

interface Chunk {
	readonly blocks: readonly TranscriptBlock[];
	readonly runs: Accessor<ChunkRuns>;
	/** Join checkpoint just before the trailing compact run (which may cross several chunks). */
	joined?: ChunkRuns;
	nodeCount: number;
	edgeCount: number;
	openRun: number;
	/** The wrappers of its compact runs (held). */
	wrappers: readonly CompactRun[];
	readonly dispose: () => void;
}

/**
 * Blocks as Tern receives them: runs of two or more consecutive compact blocks wrapped in one
 * gapless `col`. A wrapper in the registry is reused while its run starts with the same block and
 * settles with its last member; the others are disposed (a parked one is kept).
 *
 * The blocks are taken in chunks, each a cached computation over its own blocks: a pass recomputes
 * only the chunks whose blocks, or whose blocks' nodes, packing or settledness, changed (an append,
 * a streaming block), and joins the runs crossing chunk edges.
 */
class NativeRuns {
	readonly #registry: () => Map<UiNode, CompactRun>;
	readonly #parked: () => ReadonlyMap<UiNode, CompactRun>;
	/** Set before any edit other than appending: complete chunks may no longer be in place. */
	checkOrder = false;
	readonly #chunks: Chunk[] = [];
	/** Private join buffers. Only a snapshot of the nodes escapes to readers. */
	readonly #nodes: UiNode[] = [];
	readonly #edges: CompactRun[] = [];
	/** Wrappers a chunk or the edge runs let go of: disposed at the end of the pass unless held again. */
	readonly #dropped: CompactRun[] = [];

	constructor(registry: () => Map<UiNode, CompactRun>, parked: () => ReadonlyMap<UiNode, CompactRun>) {
		this.#registry = registry;
		this.#parked = parked;
	}

	nodes(blocks: readonly TranscriptBlock[], previous: readonly UiNode[] | undefined): readonly UiNode[] {
		const count = Math.ceil(blocks.length / CHUNK_BLOCKS);
		let first = count;
		for (let c = 0; c < count; c++) {
			const start = c * CHUNK_BLOCKS;
			const end = Math.min(start + CHUNK_BLOCKS, blocks.length);
			let chunk = this.#chunks[c];
			if (
				!chunk ||
				chunk.blocks.length !== end - start ||
				(this.checkOrder && !sameRange(chunk.blocks, blocks, start, end))
			) {
				if (chunk) {
					this.#release(chunk.wrappers);
					chunk.dispose();
				}
				chunk = this.#chunk(blocks.slice(start, end));
				this.#chunks[c] = chunk;
			}
			// Subscribe even to unchanged chunks: a historical block can change packing or settle.
			const runs = chunk.runs();
			if (runs !== chunk.joined) {
				first = Math.min(first, c);
				chunk.joined = runs;
			}
		}
		this.checkOrder = false;
		while (this.#chunks.length > count) {
			const chunk = this.#chunks.pop()!;
			this.#release(chunk.wrappers);
			chunk.dispose();
		}
		const prefix = this.#chunks[first - 1];
		const offset = prefix?.nodeCount ?? 0;
		const nodes = this.#nodes;
		nodes.length = offset;
		const edges = this.#edges;
		this.#release(edges, prefix?.edgeCount ?? 0);
		edges.length = prefix?.edgeCount ?? 0;
		// Edge dependencies live in the chunks, not this join: skipping a prefix must not unsubscribe them.
		untrack(() => {
			let run = prefix?.openRun ?? -1;
			for (let c = first; c < count; c++) {
				const chunk = this.#chunks[c]!;
				const runs = chunk.joined!;
				const start = c * CHUNK_BLOCKS;
				if (runs.head > 0 && run < 0) run = start;
				if (runs.head !== chunk.blocks.length) {
					if (run >= 0) this.#run(blocks, run, start + runs.head, nodes, edges);
					pushAll(nodes, runs.nodes);
					run = runs.tail > 0 ? start + chunk.blocks.length - runs.tail : -1;
				}
				chunk.nodeCount = nodes.length;
				chunk.edgeCount = edges.length;
				chunk.openRun = run;
			}
			if (run >= 0) this.#run(blocks, run, blocks.length, nodes, edges);
		});
		for (const wrapper of this.#dropped) {
			if (wrapper.holds > 0) continue;
			const first = wrapper.blocks[0]!.node;
			if (this.#parked().get(first) === wrapper) continue;
			const registry = this.#registry();
			if (registry.get(first) === wrapper) registry.delete(first);
			wrapper.dispose();
		}
		this.#dropped.length = 0;
		if (previous && previous.length === nodes.length) {
			let i = offset;
			while (i < nodes.length && previous[i] === nodes[i]) i++;
			if (i === nodes.length) return previous;
		}
		return nodes.slice();
	}

	#release(previous: readonly CompactRun[], from = 0): void {
		for (let i = from; i < previous.length; i++) {
			const wrapper = previous[i]!;
			wrapper.holds--;
			this.#dropped.push(wrapper);
		}
	}

	#chunk(blocks: readonly TranscriptBlock[]): Chunk {
		// Owned by no pass: a chunk outlives the region computation that made it.
		return createRoot(dispose => {
			const chunk: Chunk = {
				blocks,
				nodeCount: 0,
				edgeCount: 0,
				openRun: -1,
				wrappers: [],
				dispose,
				// It may run ahead of the pass (a pass's reader checking its sources): held wrappers are
				// counted, so the pass disposes only those nothing holds.
				runs: computed(() => {
					let head = 0;
					while (head < blocks.length && joinsRun(blocks[head]!)) trackEdge(blocks[head++]!);
					if (head === blocks.length) {
						this.#release(chunk.wrappers);
						chunk.wrappers = NO_WRAPPERS;
						return { head, tail: 0, nodes: [] };
					}
					let last = blocks.length;
					while (joinsRun(blocks[last - 1]!)) trackEdge(blocks[--last]!);
					const nodes: UiNode[] = [];
					const wrappers: CompactRun[] = [];
					let end = head;
					for (let start = head; start < last; start = end) {
						end = start + 1;
						if (!joinsRun(blocks[start]!)) {
							pushAll(nodes, blocks[start]!.native());
							continue;
						}
						while (joinsRun(blocks[end]!)) end++;
						this.#run(blocks, start, end, nodes, wrappers);
					}
					this.#release(chunk.wrappers);
					chunk.wrappers = wrappers;
					return { head, tail: blocks.length - last, nodes };
				}),
			};
			return chunk;
		});
	}

	/** Add the compact run `blocks[start..end)` to `nodes`: a lone block's nodes, else its wrapper (into `used`). */
	#run(blocks: readonly TranscriptBlock[], start: number, end: number, nodes: UiNode[], used: CompactRun[]): void {
		const block = blocks[start]!;
		if (end - start === 1) {
			pushAll(nodes, block.native());
			return;
		}
		const registry = this.#registry();
		let wrapper = registry.get(block.node);
		// Settling is final: a settled run of the same blocks needs no settledness read.
		const same = wrapper !== undefined && sameRange(wrapper.blocks, blocks, start, end);
		let settled = same && wrapper!.settled;
		if (!settled) {
			settled = true;
			for (let i = start; i < end && settled; i++) settled = isSettled(blocks[i]!.node);
		}
		// A run growing past its settled wrapper gets a fresh one (taking over the old one's wire id):
		// Tern follows the new member's changes, instead of getting the whole run again on each.
		if (wrapper?.settled && !settled) wrapper = undefined;
		if (!wrapper) {
			wrapper = compactRun(runMembers(blocks, start, end), blocks.slice(start, end));
			registry.set(block.node, wrapper);
		} else {
			if (!same) wrapper.blocks = blocks.slice(start, end);
			if (!sameMembers(wrapper.members.peek(), blocks, start, end))
				wrapper.members.set(runMembers(blocks, start, end));
		}
		if (settled && !wrapper.settled) {
			wrapper.settled = true;
			settle(wrapper.node);
		}
		wrapper.holds++;
		used.push(wrapper);
		nodes.push(wrapper.node);
	}
}

/** A chunk must invalidate the join if any member of its open runs changes. */
function trackEdge(block: TranscriptBlock): void {
	block.native();
	isSettled(block.node);
}

function pushAll<T>(out: T[], items: readonly T[]): void {
	for (let i = 0; i < items.length; i++) out.push(items[i]!);
}

/** The native nodes of `blocks[start..end)`. */
function runMembers(blocks: readonly TranscriptBlock[], start: number, end: number): UiNode[] {
	const members: UiNode[] = [];
	for (let i = start; i < end; i++) pushAll(members, blocks[i]!.native());
	return members;
}

/** Whether `members` are the native nodes of `blocks[start..end)` (each block's are read). */
function sameMembers(
	members: readonly UiNode[],
	blocks: readonly TranscriptBlock[],
	start: number,
	end: number,
): boolean {
	let at = 0;
	let same = true;
	for (let i = start; i < end; i++) {
		const native = blocks[i]!.native();
		if (!same) continue;
		for (let j = 0; j < native.length && same; j++) same = members[at++] === native[j];
	}
	return same && at === members.length;
}

/** Whether `run` is `blocks[start..end)`. */
function sameRange(
	run: readonly TranscriptBlock[],
	blocks: readonly TranscriptBlock[],
	start: number,
	end: number,
): boolean {
	if (run.length !== end - start) return false;
	for (let i = start; i < end; i++) if (run[i - start] !== blocks[i]) return false;
	return true;
}

/** Mark `block` final: its node, and the nodes Tern receives for it. */
function settleBlock(block: TranscriptBlock): void {
	settle(block.node);
	// A retired block left the transcript: no native nodes to settle (like `buildTree`, never read
	// a disposed node's children — a list that never resolved before disposal has no value).
	if (block.node.disposed) return;
	for (const node of block.native()) settle(node);
}

/** Resolve every child list under `node` (disposed nodes have none). */
function buildTree(node: UiNode): void {
	if (node.disposed) return;
	for (const child of node.children()) buildTree(child);
}

/** SGR that fills a cell without text: a background color, or inverse video. */
const FILLED_ROW = /\x1b\[(?:[0-9:]*;)*(?:48[;:]|7[;m])/;

/**
 * A row with nothing on it: no text, no fill (the padding rows of a bubble or an inverse notice box
 * are not blank) and no image.
 */
function blankRow(row: string): boolean {
	return stripEscapes(row).trim() === "" && !FILLED_ROW.test(row) && !holdsImage(row);
}

/**
 * A block as the terminal transcript draws it: its blank edge rows dropped (the separator stands
 * between blocks) and bare `text`/`md` set one cell in, like the transcript's prose.
 */
function paintBlock(node: UiNode, cx: PaintContext): Block {
	const child = node.children()[0];
	if (!child) return { rows: [] };
	const bare =
		(child.kind === "text" || child.kind === "md") && (child.props() as { role?: string }).role === undefined;
	const painted = bare
		? (() => {
				const inner = cx.paint(child, Math.max(1, cx.width - 2), cx.height);
				return { ...inner, rows: inner.rows.map(row => ` ${row}`) };
			})()
		: cx.paint(child, cx.width, cx.height);
	const rows = painted.rows;
	let start = 0;
	let end = rows.length;
	while (start < end && blankRow(rows[start]!)) start++;
	while (end > start && blankRow(rows[end - 1]!)) end--;
	if (start === 0 && end === rows.length && !bare) return painted;
	const shift = bare ? 1 : 0;
	return {
		rows: rows.slice(start, end),
		...(painted.cursor ? { cursor: { row: painted.cursor.row - start, col: painted.cursor.col + shift } } : {}),
		...(painted.hits
			? { hits: painted.hits.map(hit => ({ ...hit, row: hit.row - start, col: hit.col + shift })) }
			: {}),
		...(painted.stable !== undefined ? { stable: Math.max(0, painted.stable - start) } : {}),
	};
}

defineRolePainter("col", "omp.block", paintBlock);

/** The native wrapper of a compact run: a gapless column over the run's members. */
interface CompactRun {
	readonly node: UiNode;
	readonly members: Signal<readonly UiNode[]>;
	/** The blocks it was last built over. */
	blocks: readonly TranscriptBlock[];
	/** Its node was settled (with every member). */
	settled: boolean;
	/** How many {@link NativeRuns} chunks (or its edge runs) use it. */
	holds: number;
	dispose(): void;
}

function compactRun(initial: readonly UiNode[], blocks: readonly TranscriptBlock[]): CompactRun {
	const members = signal(initial);
	// Members belong to their blocks; the wrapper only lists them, so it is built outside the
	// region's reactive scope (a recompute must not dispose it).
	const entry = mountNode(
		() => (
			<col role="omp.compact" gap="none">
				{members}
			</col>
		),
		"A compact run",
	);
	return { node: entry.node, members, blocks, settled: false, holds: 0, dispose: entry.dispose };
}
