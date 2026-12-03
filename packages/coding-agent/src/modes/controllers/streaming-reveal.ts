import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { presentNarrationAsAnswer } from "@oh-my-pi/pi-ai/utils/narration";
import { batch } from "@oh-my-pi/pi-tui";
import { segmentGraphemes } from "@oh-my-pi/pi-utils/graphemes";
import { jsonDeepEquals } from "@oh-my-pi/pi-utils/json";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { structuredCloneDeep } from "@oh-my-pi/pi-utils/structured-clone";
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

export function buildDisplayMessage(
	target: AssistantMessage,
	revealed: number,
	hideThinking: boolean,
	proseOnly = true,
	countOf: GraphemeCounter = (_index, text) => countGraphemes(text),
	sliceOf: GraphemeSlicer = (_index, text, units) => sliceGraphemes(text, units),
): AssistantMessage {
	let remaining = Math.max(0, Math.floor(revealed));
	const content = target.content.map((block, i): AssistantContentBlock | DisplayThinkingContentBlock => {
		const text = revealedText(block, hideThinking, proseOnly);
		if (text === undefined) return block;
		const units = countOf(i, text);
		const shown = remaining <= 0 ? "" : remaining >= units ? text : sliceOf(i, text, remaining);
		remaining = Math.max(0, remaining - units);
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
	#revealed = 0;
	#targetDirty = false;
	// Snapped at the tool-call boundary. `content` is an immutable deep clone kept
	// independent of the live message so an in-place provider rewrite of a
	// previously emitted block (e.g. OpenAI Responses replacing streamed text with
	// authoritative terminal content) is still detected — aliasing the live array
	// would compare it to itself. `blocks` (live blocks + field values) proves
	// equality in O(blocks) while the leading content is frozen (every flush of a
	// tool-arg stream); any mismatch defers to the clone.
	#snap: { content: AssistantMessage["content"]; blocks: SnappedBlock[] | undefined } | undefined;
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

	begin(component: StreamingRevealTarget, message: AssistantMessage, hasToolCalls: boolean): void {
		this.stop();
		this.#component = component;
		message = this.#adopt(message);
		const total = this.#visibleUnits(message);
		if (!this.#smoothStreaming) {
			this.#show(component, message, total);
			return;
		}
		if (hasToolCalls) {
			// A tool call is a transcript-order boundary: finish any leading
			// assistant text before EventController renders the separate tool card.
			this.#revealed = total;
			this.#show(component, message, total);
			this.#snapToolBoundary(message.content);
			return;
		}
		this.#show(component, message, this.#revealed);
		this.#syncTimer(total);
	}

	setTarget(message: AssistantMessage, hasToolCalls: boolean): void {
		message = this.#adopt(message);
		const component = this.#component;
		if (!component) return;
		const total = this.#visibleUnits(message);
		if (!this.#smoothStreaming || hasToolCalls) {
			// A tool call is a transcript-order boundary: finish any leading
			// assistant text before EventController renders the separate tool card.
			const alreadySnapped = this.#smoothStreaming && this.#revealed === total && this.#isSnapped(message.content);
			this.#revealed = total;
			this.#targetDirty = false;
			this.#stopTimer();
			if (alreadySnapped) return;
			this.#show(component, message, total);
			if (this.#smoothStreaming) this.#snapToolBoundary(message.content);
			return;
		}
		this.#snap = undefined;
		this.#revealed = Math.min(this.#revealed, total);
		if (this.#revealed < total) {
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
		this.#revealed = 0;
		this.#targetDirty = false;
		this.#snap = undefined;
		this.#unitCounter.reset();
	}

	/**
	 * Re-read cached visibility flags (hideThinkingBlock, proseOnlyThinking)
	 * and re-render the current target. Called when the thinking level changes
	 * mid-stream so the reveal controller doesn't keep rendering with stale values.
	 */
	resyncVisibility(): void {
		const target = this.#target;
		const component = this.#component;
		if (!target || !component) return;
		this.#hideThinkingBlock = this.#options.getHideThinkingBlock();
		this.#proseOnlyThinking = this.#options.getProseOnlyThinking();
		// Hiding thinking blocks may reduce the total below the reveal position.
		const total = this.#visibleUnits(target);
		this.#revealed = Math.min(this.#revealed, total);
		this.#show(component, target, this.#revealed);
		this.#syncTimer(total);
	}

	/**
	 * Re-read whether smooth streaming applies; when it no longer does (e.g. extension text renderers
	 * were just enabled), drop the typing reveal and draw the whole target now rather than leaving the
	 * running tick to keep drawing partial prefixes until the next provider delta.
	 */
	resyncSmoothStreaming(): void {
		this.#smoothStreaming = this.#options.getSmoothStreaming();
		const target = this.#target;
		const component = this.#component;
		if (this.#smoothStreaming || !target || !component) return;
		this.#stopTimer();
		this.#targetDirty = false;
		this.#revealed = this.#visibleUnits(target);
		this.#show(component, target, this.#revealed);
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
		// A server tool's input before the tool call is any JSON the model wrote, as deep as `JSON.parse` reads, so
		// this copy and `#isSnapped`'s comparison with it walk on a stack of their own.
		this.#snap = { content: structuredCloneDeep(content), blocks: snapBlockFields(content) };
	}

	#isSnapped(content: AssistantMessage["content"]): boolean {
		const snap = this.#snap;
		if (!snap) return false;
		if (snap.blocks !== undefined && unchangedSinceSnap(snap.blocks, content)) return true;
		if (!jsonDeepEquals(snap.content, content)) return false;
		// Equal by value, not by reference (e.g. a block object was replaced):
		// re-anchor the fast check on the live blocks.
		snap.blocks = snapBlockFields(content);
		return true;
	}

	/** Total reveal units of `message`, memoized per block across ticks. */
	#visibleUnits(message: AssistantMessage): number {
		return visibleUnits(message, this.#hideThinkingBlock, this.#proseOnlyThinking, this.#countOf);
	}

	/** Every controller render is an in-flight streaming snapshot, even when smooth
	 *  reveal has caught up; the message_end handler performs the only stable render. */
	#show(component: StreamingRevealTarget, target: AssistantMessage, revealed: number): void {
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
		if (this.#revealed >= total) this.#stopTimer();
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
		if (this.#revealed >= total) {
			if (this.#targetDirty) {
				this.#targetDirty = false;
				this.#revealed = total;
				this.#show(component, target, total);
			}
			this.#stopTimer();
			return;
		}
		this.#revealed = Math.min(total, this.#revealed + nextStep(total - this.#revealed));
		this.#show(component, target, this.#revealed);
		if (this.#revealed >= total) this.#stopTimer();
	}
}
