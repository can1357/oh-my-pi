import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { presentNarrationAsAnswer } from "@oh-my-pi/pi-ai/utils/narration";
import { batch } from "@oh-my-pi/pi-tui";
import { segmentGraphemes } from "@oh-my-pi/pi-utils/graphemes";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { formatThinkingForDisplay, hasDisplayableThinking } from "../../session/transcript/thinking-display";
import type { AssistantView } from "../types";

export const STREAMING_REVEAL_FRAME_MS = 1000 / 30;
export const MIN_STEP = 3;
export const CATCHUP_FRAMES = 8;

type AssistantContentBlock = AssistantMessage["content"][number];
type DisplayThinkingContentBlock = Extract<AssistantContentBlock, { type: "thinking" }> & { rawThinking?: string };
/** Where the reveal draws: the streaming reply's signals (each frame is a transient update). */
type StreamingRevealTarget = Pick<AssistantView, "message" | "transient">;
type GraphemeCounter = (index: number, text: string) => number;
type GraphemeSlicer = (index: number, text: string, units: number) => string;

type StreamingRevealControllerOptions = {
	getSmoothStreaming(): boolean;
	getHideThinkingBlock(): boolean;
	getProseOnlyThinking(): boolean;
};

const graphemeCountCache = new LRUCache<string, number>({ max: 128 });

function countGraphemes(text: string): number {
	const cached = graphemeCountCache.get(text);
	if (cached !== undefined) return cached;
	const { count } = segmentFrom(text, 0, Infinity);
	graphemeCountCache.set(text, count);
	return count;
}

/** Walk up to `clusters` graphemes of `text` from code-unit offset `start`: the end and
 *  start (`lastStart`) of the final cluster walked, and how many were found. */
function segmentFrom(text: string, start: number, clusters: number): { end: number; lastStart: number; count: number } {
	let count = 0;
	let lastStart = start;
	let end = start;
	for (const seg of segmentGraphemes(start === 0 ? text : text.slice(start))) {
		count += 1;
		lastStart = start + seg.index;
		end = lastStart + seg.segment.length;
		if (count >= clusters) break;
	}
	return { end, lastStart, count };
}

function prefixTo(text: string, end: number): string {
	return end >= text.length ? text : text.slice(0, end);
}

/** Memoizes per-block grapheme counts across reveal ticks. Streaming blocks only
 *  grow by appending, and an append can only alter the final grapheme cluster of
 *  the previous text, so only the suffix from that cluster needs re-segmenting. */
export class BlockUnitCounter {
	#entries = new Map<number, { text: string; count: number; tailStart: number }>();
	#sliceEntries = new Map<number, { text: string; units: number; end: number; lastStart: number }>();

	count(index: number, text: string): number {
		const entry = this.#entries.get(index);
		if (entry?.text === text) return entry.count;
		const resume =
			entry !== undefined && entry.count > 0 && text.length > entry.text.length && text.startsWith(entry.text);
		const tail = segmentFrom(text, resume ? entry.tailStart : 0, Infinity);
		const count = resume ? entry.count - 1 + tail.count : tail.count;
		this.#entries.set(index, { text, count, tailStart: tail.lastStart });
		return count;
	}

	reset(): void {
		this.#entries.clear();
		this.#sliceEntries.clear();
	}

	/** Slice `text` to its first `units` graphemes. Blocks only append and the reveal only
	 *  advances, so the previous slice is resumed from its boundary cluster (an append can
	 *  extend that cluster); only an exact (text, units) hit skips segmentation. */
	slice(index: number, text: string, units: number): string {
		if (units <= 0 || text.length === 0) return "";
		const entry = this.#sliceEntries.get(index);
		if (entry?.text === text && entry.units === units) return prefixTo(text, entry.end);
		const resume = entry !== undefined && text.startsWith(entry.text) && units >= entry.units;
		const seg = resume ? segmentFrom(text, entry.lastStart, units - entry.units + 1) : segmentFrom(text, 0, units);
		this.#sliceEntries.set(index, { text, units, end: seg.end, lastStart: seg.lastStart });
		return prefixTo(text, seg.end);
	}
}

/** Raw content length of a block, independent of the display format: a block
 *  that only changed FORMAT keeps the length it had, while one the provider
 *  grew while it was hidden does not. */
function rawLengthOf(block: AssistantContentBlock): number {
	if (block.type === "text") return block.text.length;
	if (block.type === "thinking") return block.thinking.length;
	return 0;
}

function sliceGraphemes(text: string, units: number): string {
	return units <= 0 || text.length === 0 ? "" : prefixTo(text, segmentFrom(text, 0, units).end);
}

/** Text a block reveals, or undefined when it reveals nothing (non-text, hidden or undisplayable thinking). */
function revealedText(block: AssistantContentBlock, hideThinking: boolean, proseOnly: boolean): string | undefined {
	if (block.type === "text") return block.text;
	if (block.type !== "thinking" || hideThinking) return undefined;
	const formatted = formatThinkingForDisplay(block.thinking, proseOnly);
	return hasDisplayableThinking(block.thinking, formatted) ? formatted : undefined;
}

export function visibleUnits(
	message: AssistantMessage,
	hideThinking: boolean,
	proseOnly = true,
	countOf: GraphemeCounter = (_index, text) => countGraphemes(text),
): number {
	let total = 0;
	for (let i = 0; i < message.content.length; i++) {
		const text = revealedText(message.content[i]!, hideThinking, proseOnly);
		if (text !== undefined) total += countOf(i, text);
	}
	return total;
}

/** Render `target` truncated to the revealed units. `revealed` is either the
 *  aggregate count spent from the first visible block, or a per-block budget
 *  array (aligned with `target.content`) when the reveal keeps a budget per
 *  block — a block hidden mid-reveal and shown again resumes at its own count
 *  instead of being credited the units a later block already spent (#15336). */
export function buildDisplayMessage(
	target: AssistantMessage,
	revealed: number | readonly number[],
	hideThinking: boolean,
	proseOnly = true,
	countOf: GraphemeCounter = (_index, text) => countGraphemes(text),
	sliceOf: GraphemeSlicer = (_index, text, units) => sliceGraphemes(text, units),
): AssistantMessage {
	const perBlock = typeof revealed === "number" ? undefined : revealed;
	let remaining = perBlock === undefined ? Math.max(0, Math.floor(revealed)) : 0;
	const content = target.content.map((block, i): AssistantContentBlock | DisplayThinkingContentBlock => {
		const text = revealedText(block, hideThinking, proseOnly);
		if (text === undefined) return block;
		const units = countOf(i, text);
		const budget = perBlock === undefined ? remaining : Math.max(0, Math.floor(perBlock[i] ?? 0));
		const shown = budget <= 0 ? "" : budget >= units ? text : sliceOf(i, text, budget);
		if (perBlock === undefined) remaining = Math.max(0, remaining - units);
		if (block.type === "text") return shown === block.text ? block : { ...block, text: shown };
		return block.type === "thinking" ? { ...block, thinking: shown, rawThinking: block.thinking } : block;
	});
	return { ...target, content };
}

/** A leading block as snapped at the tool-call boundary: the live object plus
 *  its own-property values at snap time (all primitives). */
type SnappedBlock = { block: AssistantContentBlock; fields: [string, unknown][] };

/** Record the live blocks and their primitive fields, or undefined when a block
 *  carries a nested object (a later in-place edit to it would be invisible to
 *  a field-identity check, so those snaps compare by value only). */
function snapBlockFields(content: AssistantMessage["content"]): SnappedBlock[] | undefined {
	const snapped: SnappedBlock[] = [];
	for (const block of content) {
		const fields = Object.entries(block);
		if (fields.some(([, value]) => typeof value === "object" && value !== null)) return undefined;
		snapped.push({ block, fields });
	}
	return snapped;
}

/** Whether `content` holds the very blocks snapped with every field still `===` (O(fields):
 *  an in-place `block.text = …` swaps the string reference). `true` proves equality with the
 *  snap-time clone; `false` proves nothing. */
function unchangedSinceSnap(snapped: SnappedBlock[], content: AssistantMessage["content"]): boolean {
	return (
		snapped.length === content.length &&
		snapped.every(
			({ block, fields }, i) =>
				content[i] === block &&
				Object.keys(block).length === fields.length &&
				fields.every(([key, value]) => Reflect.get(block, key) === value),
		)
	);
}

export function nextStep(backlog: number): number {
	return Math.max(MIN_STEP, Math.ceil(Math.max(0, backlog) / CATCHUP_FRAMES));
}

export class StreamingRevealController {
	readonly #options: StreamingRevealControllerOptions;
	#target: AssistantMessage | undefined;
	#component: StreamingRevealTarget | undefined;
	#timer: NodeJS.Timeout | undefined;
	// Revealed units per content block index, in transcript order. A per-block
	// budget rather than one aggregate count: a block hidden mid-reveal keeps
	// its own units (see `#hiddenBlockSpend`), so showing it again restores the
	// prefix the user watched WITHOUT the units a later block already earned —
	// collapsing both into the scalar credited their sum to the leading block,
	// which blanked the revealed answer behind it while the unseen reasoning
	// jumped forward (#15336). Streaming messages only append, so an index keeps
	// its block until the message is replaced (begin → stop resets it).
	#blockRevealed: number[] = [];
	#targetDirty = false;
	// Snapped at the tool-call boundary. `content` is an immutable deep clone kept
	// independent of the live message so an in-place provider rewrite of a
	// previously emitted block (e.g. OpenAI Responses replacing streamed text with
	// authoritative terminal content) is still detected — aliasing the live array
	// would compare it to itself. `blocks` (live blocks + field values) proves
	// equality in O(blocks) while the leading content is frozen (every flush of a
	// tool-arg stream); any mismatch defers to the clone.
	#snap: { content: AssistantMessage["content"]; blocks: SnappedBlock[] | undefined } | undefined;
	// Reveal units a block had earned while visible, kept while it is hidden.
	// Keyed by block index: streaming messages only append, so a hidden block
	// keeps its slot until the message is replaced (begin → stop clears it).
	// Without it a hide/show round trip loses the reveal-shaped prefix and the
	// show pass credits the whole regenerated block.
	// `rawLength` is the block's raw content length when the spend was earned:
	// a block that only changed FORMAT keeps the length it had, while one the
	// provider grew while it was hidden does not — the two need different
	// outcomes when it is shown again.
	#hiddenBlockSpend = new Map<number, { spent: number; before: number; rawLength: number }>();
	// Reveal budget a block earned under the OTHER thinking format, keyed by
	// block index. A raw fenced block and its prose rendering have different
	// lengths, so one scalar budget cannot describe both: a raw → prose → raw
	// round trip must restore the prefix the user watched in the raw layout
	// instead of the shorter prose layout's clamp (#15336).
	#formatSpend = new Map<number, { raw?: number; prose?: number }>();
	#hideThinkingBlock = false;
	#proseOnlyThinking = true;
	#smoothStreaming = true;
	readonly #unitCounter = new BlockUnitCounter();
	readonly #countOf = (index: number, text: string): number => this.#unitCounter.count(index, text);
	readonly #sliceOf = (index: number, text: string, units: number): string =>
		this.#unitCounter.slice(index, text, units);

	constructor(options: StreamingRevealControllerOptions) {
		this.#options = options;
	}

	/** Aggregate revealed units: the sum of the per-block budgets. A block the
	 *  fresh flags hide has no visible units, so its budget stays 0 and the
	 *  aggregate is measured against the visible layout only. */
	#revealedTotal(): number {
		let total = 0;
		for (const units of this.#blockRevealed) total += units;
		return total;
	}

	/** Grow the per-block budgets to the live content length (a new block
	 *  starts unrevealed) and drop budgets past it, then clamp every budget to
	 *  the block's current units so a shrinking block cannot stay over-drawn.
	 *
	 *  A block that just became INVISIBLE must not lose the reveal it had
	 *  earned: a provider that streams reasoning as text and then closes the
	 *  implied thinking replaces the streamed text block with a thinking block
	 *  at the same index, and while thinking is hidden the replacement has no
	 *  visible units. Parking the spend keeps the prefix the user watched, so
	 *  showing thinking again restores it instead of crediting the whole
	 *  regenerated block. */
	#alignBlocks(message: AssistantMessage, previousContent?: AssistantMessage["content"]): void {
		const live = message.content.length;
		if (this.#blockRevealed.length > live) this.#blockRevealed.length = live;
		for (let i = this.#blockRevealed.length; i < live; i++) this.#blockRevealed.push(0);
		for (let i = 0; i < live; i++) {
			const units = this.#blockUnits(message.content[i]!, this.#hideThinkingBlock, this.#proseOnlyThinking, i);
			const granted = this.#blockRevealed[i]!;
			if (granted > units) {
				const previous = previousContent?.[i];
				if (units === 0 && granted > 0 && previous !== undefined) {
					const before = this.#blockUnits(previous, this.#hideThinkingBlock, this.#proseOnlyThinking, i);
					this.#hiddenBlockSpend.set(i, {
						spent: granted,
						before: before > 0 ? before : granted,
						rawLength: rawLengthOf(previous),
					});
				}
				this.#blockRevealed[i] = units;
			}
		}
	}

	/** Credit every block its full visible budget: the boundary snap and the
	 *  no-smoothing path both finalize the leading segment whole. */
	#revealWhole(message: AssistantMessage): void {
		this.#alignBlocks(message);
		for (let i = 0; i < message.content.length; i++) {
			this.#blockRevealed[i] = this.#blockUnits(
				message.content[i]!,
				this.#hideThinkingBlock,
				this.#proseOnlyThinking,
				i,
			);
		}
	}

	/** Spend `units` on the first blocks that still owe reveal units, in
	 *  transcript order. The frontier walks forward exactly like the single
	 *  aggregate count did; a block that kept its own budget across a hide/show
	 *  round trip resumes where it stopped instead of being handed a later
	 *  block's units. */
	#advance(message: AssistantMessage, units: number): void {
		let budget = units;
		for (let i = 0; i < message.content.length && budget > 0; i++) {
			const size = this.#blockUnits(message.content[i]!, this.#hideThinkingBlock, this.#proseOnlyThinking, i);
			const granted = this.#blockRevealed[i] ?? 0;
			if (granted >= size) continue;
			const credit = Math.min(size - granted, budget);
			this.#blockRevealed[i] = granted + credit;
			budget -= credit;
		}
	}

	begin(component: StreamingRevealTarget, message: AssistantMessage, hasToolCalls: boolean): void {
		this.stop();
		this.#component = component;
		message = this.#adopt(message);
		const total = this.#visibleUnits(message);
		if (!this.#smoothStreaming) {
			this.#revealWhole(message);
			this.#show(component, message, this.#blockRevealed);
			return;
		}
		if (hasToolCalls) {
			// A tool call is a transcript-order boundary: finish any leading
			// assistant text before EventController renders the separate tool card.
			this.#revealWhole(message);
			this.#show(component, message, this.#blockRevealed);
			this.#snapToolBoundary(message.content);
			return;
		}
		this.#alignBlocks(message);
		this.#show(component, message, this.#blockRevealed);
		this.#syncTimer(total);
	}

	setTarget(message: AssistantMessage, hasToolCalls: boolean): void {
		// The previous content tells #alignBlocks which block a spend belongs to
		// when the provider replaces a streamed text block with a thinking one.
		const previous = this.#target;
		message = this.#adopt(message);
		this.#alignBlocks(message, previous?.content);
		const component = this.#component;
		if (!component) return;
		const total = this.#visibleUnits(message);
		if (!this.#smoothStreaming || hasToolCalls) {
			// A tool call is a transcript-order boundary: finish any leading
			// assistant text before EventController renders the separate tool card.
			const alreadySnapped = this.#smoothStreaming && this.#revealedTotal() === total && this.#isSnapped(message.content);
			// The leading segment is committed whole here, so the spend a hidden
			// block saved for a later show pass is spent with it — restoring that
			// partial prefix afterwards would render less than the committed copy
			// above a running tool card and strand the remaining reasoning (#15336).
			// The no-smoothing path commits whole for the same reason: keeping a
			// saved partial armed would replay a stale prefix on the next show
			// pass over the committed whole block.
			this.#hiddenBlockSpend.clear();
			this.#revealWhole(message);
			this.#targetDirty = false;
			this.#stopTimer();
			if (alreadySnapped) return;
			this.#show(component, message, this.#blockRevealed);
			if (this.#smoothStreaming) this.#snapToolBoundary(message.content);
			return;
		}
		this.#snap = undefined;
		if (this.#revealedTotal() < total) {
			// Behind: the running reveal tick renders the newest target at the
			// cadence; skip the redundant per-delta render (the reveal cadence
			// bounds markdown work even when the provider deltas arrive faster).
			this.#targetDirty = false;
			this.#startTimer();
			return;
		}
		// Caught up: defer the render to the next reveal tick so a burst of
		// post-catch-up deltas coalesces into one render instead of one per
		// token. The tick always renders the latest target — nothing is lost.
		this.#startTimer();
		this.#targetDirty = true;
	}

	stop(): void {
		this.#stopTimer();
		this.#target = undefined;
		this.#component = undefined;
		this.#blockRevealed = [];
		this.#targetDirty = false;
		this.#snap = undefined;
		this.#hiddenBlockSpend.clear();
		this.#formatSpend.clear();
		this.#unitCounter.reset();
	}

	/**
	 * The one display resync: re-read the cached display flags (hideThinkingBlock,
	 * proseOnlyThinking, smoothStreaming) and re-render the current target
	 * through the reveal view. Every mid-stream display change routes here —
	 * the thinking toggles (Ctrl+T, /settings, on-disk reload) and the extension
	 * text renderers, which turn smooth streaming off — so none of them can
	 * render with stale flags or bypass the truncating view.
	 *
	 * When smoothing no longer applies (e.g. text renderers were just enabled),
	 * drop the typing reveal and draw the whole target now rather than leaving
	 * the running tick to keep drawing partial prefixes until the next provider
	 * delta.
	 *
	 * A visibility toggle changes which blocks are visible and how many units
	 * each one has, which would move every later block by the units the toggle
	 * adds or drops. Re-anchor per block instead: the revealed amount of every
	 * block that stays visible is preserved, so a hide/show after the reveal
	 * reached the answer leaves the answer where it was instead of clamping the
	 * whole budget to the text total (answer snapped to 100%) or spending the
	 * answer's units on the freshly shown thinking prefix (answer re-hidden).
	 * Each block is re-credited from its OWN saved units, so one block's budget
	 * can never fund another block's — the two are summed into one count and
	 * both were spent off the leading block, blanking the answer behind it
	 * (#15336). A block the old layout consumed whole stays whole under its new
	 * size, so a prose toggle that expands or shrinks it does not hand the
	 * difference to the block after it; a partially revealed one keeps its
	 * position, clamped to its new length. A block that just became visible is
	 * snapped whole only while the old budget still covers it — crediting one
	 * past that frontier hands units the reveal never earned to the blocks
	 * before it, so the visible answer jumps forward or completes — unless it
	 * was hidden mid-reveal, in which case the reveal it had earned is restored
	 * so a hide/show round trip keeps the prefix the user already watched
	 * stream out.
	 */
	resyncVisibility(): void {
		// Read the smooth flag before the liveness guard: a toggle can turn
		// smoothing off with no live target, and the cached value must not stay
		// stale for the tick that is still running.
		this.#smoothStreaming = this.#options.getSmoothStreaming();
		const target = this.#target;
		const component = this.#component;
		if (!target || !component) return;
		const hideBefore = this.#hideThinkingBlock;
		const proseBefore = this.#proseOnlyThinking;
		this.#hideThinkingBlock = this.#options.getHideThinkingBlock();
		this.#proseOnlyThinking = this.#options.getProseOnlyThinking();
		// Smoothing can be turned off between deltas: a hide/show round trip with
		// no provider update in between then reaches this resync, and restoring
		// the latent partial would re-arm the reveal timer and retype reasoning
		// the user asked to see whole. Non-smooth renders the full target, so
		// spend every block and drop the saved partials with it.
		if (!this.#smoothStreaming) {
			this.#hiddenBlockSpend.clear();
			this.#revealWhole(target);
			this.#targetDirty = false;
			this.#stopTimer();
			this.#show(component, target, this.#blockRevealed);
			return;
		}
		// Per-block unit counts under the old and the fresh flags, plus the
		// reveal each block had already earned under the old layout.
		const sizes: { before: number; after: number; spent: number }[] = [];
		for (let i = 0; i < target.content.length; i++) {
			const before = this.#blockUnits(target.content[i]!, hideBefore, proseBefore, i);
			const after = this.#blockUnits(target.content[i]!, this.#hideThinkingBlock, this.#proseOnlyThinking, i);
			sizes.push({ before, after, spent: Math.min(this.#blockRevealed[i] ?? 0, before) });
		}
		// First block that still owed units under the old layout: the reveal
		// frontier. A block at or past it may be credited whole; one before it
		// was never reached, and crediting it whole hands its units to the blocks
		// before it — the visible answer jumps forward or completes. No such
		// block means the old budget covered the whole old layout.
		let frontier = -1;
		for (let i = 0; i < sizes.length; i++) {
			const { before, spent } = sizes[i]!;
			if (before > 0 && spent < before) {
				frontier = i;
				break;
			}
		}
		// Walk the blocks, re-crediting each one from its own saved spend.
		const blocks: number[] = [];
		for (let i = 0; i < sizes.length; i++) {
			const { before, after, spent } = sizes[i]!;
			// A block whose visible size depends on the thinking format keeps one
			// budget per format: the prose rendering of a fenced block is much
			// shorter than the raw one, so the budget earned in one layout says
			// nothing about the other. Remember what this layout earned before
			// leaving it, and restore the budget the block already earned in the
			// layout it is entering.
			const formatSensitive = before !== after;
			let own: number | undefined;
			if (formatSensitive) {
				const slot = this.#formatSpend.get(i) ?? {};
				if (proseBefore) slot.prose = this.#blockRevealed[i] ?? 0;
				else slot.raw = this.#blockRevealed[i] ?? 0;
				this.#formatSpend.set(i, slot);
				own = this.#proseOnlyThinking ? slot.prose : slot.raw;
			}
			if (before > 0 && after > 0) {
				if (own !== undefined) {
					// The block already earned a budget in this format: restore it
					// instead of folding the other format's budget into this size,
					// so a raw → prose → raw round trip keeps the prefix the user
					// watched in the raw layout.
					blocks.push(Math.min(own, after));
				} else {
					// Fully consumed under the old size: consume it whole under the
					// new one, so the prose-mode expansion of a fence is not funded by
					// the answer's saved units. Partially revealed: keep the position,
					// clamped to the new length.
					blocks.push(spent >= before ? after : Math.min(spent, after));
				}
			} else if (before === 0 && after > 0) {
				// Newly visible. A block the hide pass took away keeps the reveal
				// it had earned: restoring that spend keeps the user's watched
				// prefix instead of crediting the whole regenerated block, which
				// would flash the remaining reasoning to completion (and, with a
				// later unrevealed text block, restart the reveal from zero).
				const latent = this.#hiddenBlockSpend.get(i);
				if (latent !== undefined) {
					this.#hiddenBlockSpend.delete(i);
					// A block the user watched WHOLE keeps that shape under the new
					// size when only the format changed: the raw text is the same, so
					// the shorter layout it was watched in must not cut the longer
					// one back — the completed thought would be truncated and the
					// reveal timer would retype the rest. A block the provider grew
					// while it was hidden resumes from the watched point instead:
					// the reasoning generated in the meantime must not flash in at
					// once.
					const grew = rawLengthOf(target.content[i]!) !== latent.rawLength;
					blocks.push(latent.spent >= latent.before && !grew ? after : Math.min(latent.spent, after));
				} else if (frontier < 0 || frontier >= i) {
					// Never revealed while hidden: snap it whole only if the old
					// frontier lies at or past it, or the old budget covered the
					// whole old layout.
					blocks.push(after);
				} else {
					blocks.push(0);
				}
			} else if (before > 0) {
				// Just hidden: retain the reveal it had earned for a later show
				// pass, which restores the shaped prefix instead of restarting
				// the block from zero.
				this.#hiddenBlockSpend.set(i, { spent, before, rawLength: rawLengthOf(target.content[i]!) });
				blocks.push(0);
			} else {
				blocks.push(0);
			}
		}
		this.#blockRevealed = blocks;
		const total = this.#visibleUnits(target);
		this.#show(component, target, this.#blockRevealed);
		this.#syncTimer(total);
	}

	/** Make `message` the reveal target and re-read the settings it renders with. */
	#adopt(message: AssistantMessage): AssistantMessage {
		// Reveal counts narration as answer text, matching how the component renders it.
		this.#target = presentNarrationAsAnswer(message);
		this.#hideThinkingBlock = this.#options.getHideThinkingBlock();
		this.#proseOnlyThinking = this.#options.getProseOnlyThinking();
		this.#smoothStreaming = this.#options.getSmoothStreaming();
		return this.#target;
	}

	#snapToolBoundary(content: AssistantMessage["content"]): void {
		this.#snap = { content: structuredClone(content), blocks: snapBlockFields(content) };
	}

	#isSnapped(content: AssistantMessage["content"]): boolean {
		const snap = this.#snap;
		if (!snap) return false;
		if (snap.blocks !== undefined && unchangedSinceSnap(snap.blocks, content)) return true;
		if (!Bun.deepEquals(snap.content, content)) return false;
		// Equal by value, not by reference (e.g. a block object was replaced):
		// re-anchor the fast check on the live blocks.
		snap.blocks = snapBlockFields(content);
		return true;
	}

	/** Visible units of one block under an explicit visibility pair. */
	#blockUnits(block: AssistantContentBlock, hideThinking: boolean, proseOnly: boolean, index: number): number {
		const text = revealedText(block, hideThinking, proseOnly);
		return text === undefined ? 0 : this.#unitCounter.count(index, text);
	}

	/** Total reveal units of `message`, memoized per block across ticks. */
	#visibleUnits(message: AssistantMessage): number {
		return visibleUnits(message, this.#hideThinkingBlock, this.#proseOnlyThinking, this.#countOf);
	}

	/** Every controller render is an in-flight streaming snapshot, even when smooth
	 *  reveal has caught up; the message_end handler performs the only stable render. */
	#show(component: StreamingRevealTarget, target: AssistantMessage, revealed: number | readonly number[]): void {
		const message = buildDisplayMessage(
			target,
			revealed,
			this.#hideThinkingBlock,
			this.#proseOnlyThinking,
			this.#countOf,
			this.#sliceOf,
		);
		batch(() => {
			component.transient.set(true);
			component.message.set(message);
		});
	}

	#syncTimer(total: number): void {
		if (this.#revealedTotal() >= total) this.#stopTimer();
		else this.#startTimer();
	}

	#startTimer(): void {
		if (this.#timer) return;
		this.#timer = setInterval(() => this.#tick(), STREAMING_REVEAL_FRAME_MS);
		this.#timer.unref?.();
	}

	#stopTimer(): void {
		clearInterval(this.#timer);
		this.#timer = undefined;
	}

	#tick(): void {
		const target = this.#target;
		const component = this.#component;
		if (!target || !component) {
			this.stop();
			return;
		}
		const total = this.#visibleUnits(target);
		if (this.#revealedTotal() >= total) {
			if (this.#targetDirty) {
				this.#targetDirty = false;
				this.#revealWhole(target);
				this.#show(component, target, this.#blockRevealed);
			}
			this.#stopTimer();
			return;
		}
		this.#advance(target, nextStep(total - this.#revealedTotal()));
		this.#show(component, target, this.#blockRevealed);
		if (this.#revealedTotal() >= total) this.#stopTimer();
	}
}
