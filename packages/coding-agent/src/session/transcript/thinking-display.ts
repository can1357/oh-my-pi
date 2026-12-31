import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isDotPlaceholder, isReasoningPlaceholder } from "@oh-my-pi/pi-ai/utils/reasoning-source";
import { closesFence, openingFence } from "../../utils/render-utils";

// Small per-mode MRU memo for formatThinkingForDisplay. During a streaming
// tick the same growing thinking text is formatted up to three times (reveal
// count, reveal slice, component render); this collapses them to one
// computation. Prose and raw modes produce different output for the same text,
// so each mode keeps its own slots. A message routinely holds several thinking
// blocks (thinking → text → thinking), and every tick formats each of them, so
// one slot per mode would thrash between blocks and turn every append into a
// full refold; {@link DISPLAY_CACHE_SLOTS} slots keep one checkpoint per live
// block. A miss recomputes exactly as before and evicts the least recently
// used slot.
//
// Each slot also carries the fold state for incremental extension: when the
// incoming text is an append of the previously formatted text (streaming only
// ever extends the trailing partial line), the fold resumes at the stored
// line boundary — only the appended suffix is re-scanned, reusing the
// committed output and the fence state captured entering that line. Append
// detection is exact: the stored text must be a verbatim prefix of the
// incoming text, checked with `startsWith` (memcmp speed, O(previous text)
// per genuinely-new text — deterministic, no unchecked byte a stream switch
// could hide in; the repeated renders within one tick are answered by the
// identity memo without rescanning). Anything else takes the full-recompute
// path. A partial line that grows past {@link MAX_RESUME_PARTIAL_BYTES} with
// no newline (seam stuck at 0) would otherwise refold the entire text every
// tick; past the cap the checkpoint is retired and the slot degrades to the
// identity memo — the pre-incremental asymptotics for that pathological
// shape, bounded per call. The last input line is always
// re-folded (never committed), so its transient effects — comment-noise
// skipping, the prose ellipsis — are replayed under the new context instead
// of leaking into the committed prefix. The committed output keeps the last
// non-blank line in a mutable tail slot so the prose ellipsis can rewrite it
// without re-joining (or even touching) the committed prefix.

/**
 * Fold accumulator for the output produced so far. Output lines are appended
 * once and frozen into `committed`; only the trailing region stays mutable.
 */
interface FoldState {
	/** joined output lines before the last non-blank line, fully finalized */
	committed: string;
	/** whether a non-blank output line exists (kept in {@link tailLine}) */
	hasTail: boolean;
	/** the last non-blank output line — rewritten in place by the prose ellipsis */
	tailLine: string;
	/** raw blank output lines after `tailLine`, each prefixed by its separator */
	tailBlankSep: string;
	/** whether any output line precedes `tailLine` (a lone leading blank line leaves `committed` empty) */
	tailPred: boolean;
	/** output lines emitted so far */
	emitted: number;
	inFence: boolean;
	fenceChar: string;
	fenceLen: number;
}

interface DisplayCache {
	/** last formatted text */
	text: string;
	/** formatted output for `text` */
	value: string;
	/** whether `text` contains `<!--` (extended incrementally on appends) */
	hadComment: boolean;
	/** byte offset of the start of the last (possibly partial) line of `text` */
	startLineByte: number;
	/** fold state ENTERING that last line — the resume point for appends */
	state: FoldState;
	/** whether the fold checkpoint in {@link state} is valid to resume from */
	resumable: boolean;
}

function freshFoldState(): FoldState {
	return {
		committed: "",
		hasTail: false,
		tailLine: "",
		tailBlankSep: "",
		tailPred: false,
		emitted: 0,
		inFence: false,
		fenceChar: "",
		fenceLen: 0,
	};
}

function freshDisplayCache(): DisplayCache {
	return { text: "", value: "", hadComment: false, startLineByte: 0, state: freshFoldState(), resumable: true };
}

/** Slots per mode: enough for the thinking blocks of one streaming message. */
const DISPLAY_CACHE_SLOTS = 4;

// Most recently used first.
const proseSlots: DisplayCache[] = [];

const rawSlots: DisplayCache[] = [];

/**
 * Pick the slot to format `text` into and move it to the front: an exact memo
 * hit, else the resumable slot holding the longest verbatim prefix of `text`
 * (an append). A miss overwrites a non-resumable slot holding a prefix of
 * `text` — the same stream's retired checkpoint, e.g. the raw identity
 * shortcut — so such a stream never evicts the other blocks' checkpoints;
 * otherwise the least recently used slot (or a new one below the cap).
 * Append detection runs here once so the caller never re-verifies.
 */
function acquireDisplayCache(
	slots: DisplayCache[],
	text: string,
): { cache: DisplayCache; match: "hit" | "append" | "miss" } {
	// Identity pass first: the repeated renders of one streaming tick must not
	// pay any prefix verification against the other blocks' slots.
	let index = slots.findIndex(slot => slot.text === text);
	let match: "hit" | "append" | "miss" = index === -1 ? "miss" : "hit";
	if (index === -1) {
		let appendLength = 0;
		let retired = -1;
		let retiredLength = 0;
		for (let i = 0; i < slots.length; i++) {
			const slot = slots[i]!;
			const length = slot.text.length;
			if (length <= (slot.resumable ? appendLength : retiredLength) || !isAppend(slot, text)) continue;
			if (slot.resumable) {
				index = i;
				match = "append";
				appendLength = length;
			} else {
				retired = i;
				retiredLength = length;
			}
		}
		if (index === -1) index = retired;
	}
	if (index === -1) {
		if (slots.length < DISPLAY_CACHE_SLOTS) {
			const cache = freshDisplayCache();
			slots.unshift(cache);
			return { cache, match };
		}
		index = slots.length - 1;
	}
	const cache = slots[index]!;
	if (index > 0) {
		slots.splice(index, 1);
		slots.unshift(cache);
	}
	return { cache, match };
}

/** Visible message text, excluding blank and punctuation-only template fillers. */
export function canonicalizeMessage(text: string | null | undefined): string {
	return text && !isDotPlaceholder(text) ? text.trim() : "";
}

/**
 * Resume cap: a trailing partial line longer than this retires the fold
 * checkpoint. With no newline the seam sits at byte 0, so resuming would
 * refold the entire text every tick — O(total)/tick, O(n²) per stream. Past
 * the cap the slot falls back to the exact-key memo: O(1) on exact repeats,
 * a full recompute on growth (the pre-incremental asymptotics for this
 * pathological shape, bounded per call).
 */
const MAX_RESUME_PARTIAL_BYTES = 8192;

// gpt-5.x reasoning summaries pad every summary part with an empty HTML
// comment (`**Headline**\n\n<!-- -->`), streamed as a `<!--` delta followed by
// ` -->`. Comments with actual content are left untouched.
const EMPTY_COMMENT_RE = /^<!--\s*-->$/;

const OPEN_COMMENT_RE = /^<!--\s*$/;

/**
 * Whether `line` is reasoning-summary comment noise: an empty HTML comment,
 * or its still-unterminated `<!--` prefix on the last line while streaming.
 */
function isCommentNoise(line: string, isLastLine: boolean): boolean {
	const trimmed = line.trim();
	return EMPTY_COMMENT_RE.test(trimmed) || (isLastLine && OPEN_COMMENT_RE.test(trimmed));
}

/**
 * Whether `text` is an append of the previously formatted text: the stored
 * text must be a verbatim prefix of `text`. Verified exactly with
 * `startsWith` — its intrinsic compare runs at memcmp speed, and every byte
 * of the previous text is checked, leaving no gap a stream switch could hide
 * in (spot-check anchors were exploitable: texts crafted to match only at
 * the sampled positions slipped through as false-positive appends). This
 * reads O(previous text) per genuinely-new text; the repeated renders of one
 * streaming tick never reach here — the identity memo answers them first.
 */
function isAppend(cache: DisplayCache, text: string): boolean {
	const prev = cache.text;
	return prev.length > 0 && text.startsWith(prev);
}

/** Fold one input line into the accumulator. Whitespace-only lines defer to the tail region. */
function pushFoldLine(state: FoldState, line: string): void {
	state.emitted++;
	if (line.trim() === "") {
		// Blank lines are kept verbatim (a `" "` line still renders its space);
		// they just never become the prose ellipsis target.
		if (state.hasTail) state.tailBlankSep += `\n${line}`;
		else state.committed += (state.emitted > 1 ? "\n" : "") + line;
		return;
	}
	if (state.hasTail) {
		state.committed += (state.tailPred ? "\n" : "") + state.tailLine + state.tailBlankSep;
		state.tailPred = true;
	} else {
		state.tailPred = state.emitted > 1;
	}
	state.tailLine = line;
	state.hasTail = true;
	state.tailBlankSep = "";
}

/** Prose-mode ellipsis: rewrite the last non-blank output line in place. */
function appendFoldEllipsis(state: FoldState): void {
	if (!state.hasTail) {
		pushFoldLine(state, "...");
		return;
	}
	const trimmed = state.tailLine.trimEnd();
	if (trimmed.endsWith("...")) {
		state.tailLine = trimmed;
	} else if (trimmed.endsWith(".")) {
		state.tailLine = `${trimmed.slice(0, -1)}...`;
	} else {
		state.tailLine = `${trimmed}...`;
	}
}

/** Materialize the folded output from the committed prefix and the tail region. */
function renderFold(state: FoldState): string {
	if (!state.hasTail) return state.committed;
	return state.committed + (state.tailPred ? "\n" : "") + state.tailLine + state.tailBlankSep;
}

/**
 * Thinking text prepared for display. Both modes drop empty `<!-- -->`
 * sentinel lines outside code fences (see {@link isCommentNoise}); prose-only
 * mode additionally elides fenced code down to a trailing ellipsis.
 */
export function formatThinkingForDisplay(text: string, proseOnly: boolean): string {
	if (!text) return text;
	const { cache, match } = acquireDisplayCache(proseOnly ? proseSlots : rawSlots, text);
	if (match === "hit") return cache.value;
	let hasComment: boolean;
	let fromByte: number;
	let state: FoldState;
	if (match === "append") {
		// Append: a `<!--` introduced by the suffix flips the noise gate, and a
		// marker straddling the seam can start at most 3 bytes back — identical
		// to rescanning the full text, at O(delta).
		hasComment = cache.hadComment || text.indexOf("<!--", Math.max(0, cache.text.length - 3)) !== -1;
		fromByte = cache.startLineByte;
		state = { ...cache.state };
	} else {
		hasComment = text.includes("<!--");
		fromByte = 0;
		state = freshFoldState();
	}
	// Raw mode without comments is the identity (fences pass through
	// verbatim), so skip the fold entirely, as the previous full-scan shortcut
	// did. Record the slot but leave the checkpoint cleared/non-resumable: no
	// fold state entering the last line was ever computed, so a later append
	// must recompute from scratch rather than resume from a stale checkpoint.
	if (!proseOnly && !hasComment) {
		cache.text = text;
		cache.value = text;
		cache.hadComment = false;
		cache.startLineByte = 0;
		cache.state = freshFoldState();
		cache.resumable = false;
		return text;
	}

	const lines = text.slice(fromByte).split("\n");
	const last = lines.length - 1;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		// Freeze the resume state entering the final (possibly partial) line;
		// that line is re-folded from here on the next append.
		if (i === last) cache.state = { ...state };

		if (state.inFence) {
			if (closesFence(line, state.fenceChar, state.fenceLen)) {
				state.inFence = false;
				state.fenceChar = "";
				state.fenceLen = 0;
			}
			// Prose mode skips all fence lines; raw mode keeps them verbatim
			// (comment markers inside fences are code, not noise).
			if (!proseOnly) pushFoldLine(state, line);
			continue;
		}

		// Drop the whole line so `**Headline**\n\n<!-- -->` leaves no blank tail.
		if (hasComment && isCommentNoise(line, i === last)) continue;

		const fence = openingFence(line);
		if (fence) {
			state.inFence = true;
			state.fenceChar = fence.char;
			state.fenceLen = fence.len;
			if (proseOnly) {
				appendFoldEllipsis(state);
			} else {
				pushFoldLine(state, line);
			}
			continue;
		}
		pushFoldLine(state, line);
	}

	const formatted = renderFold(state);
	cache.text = text;
	cache.value = formatted;
	cache.hadComment = hasComment;
	cache.startLineByte = text.lastIndexOf("\n") + 1;
	// A trailing partial line past the cap means no newline ever arrived (the
	// seam sits at 0 and resuming would refold the whole text every tick).
	// Retire the checkpoint: later calls hit the identity memo on exact
	// repeats and recompute fully on growth — bounded per call.
	cache.resumable = text.length - cache.startLineByte <= MAX_RESUME_PARTIAL_BYTES;
	return formatted;
}

/** The headlines of a thought that holds nothing else. */
export interface ThinkingHeadlines {
	/** Each headline's words, in order; empty while the first one has only typed its opening `**`. */
	readonly titles: readonly string[];
	/** The last title's closing `**` has not arrived. */
	readonly open: boolean;
}

/**
 * The headlines of display text made only of bold one-line paragraphs (OpenAI reasoning summaries:
 * `**Checking the cache**`), or undefined once any line says something else. The last line may be
 * cut anywhere, so every streamed prefix of a headline-only thought is headline-only too.
 */
export function thinkingHeadlines(text: string): ThinkingHeadlines | undefined {
	const titles: string[] = [];
	let open = false;
	let cut = false;
	for (let at = 0; at < text.length;) {
		const end = text.indexOf("\n", at);
		const line = text.slice(at, end === -1 ? text.length : end).trim();
		at = end === -1 ? text.length : end + 1;
		if (!line) continue;
		if (cut) return undefined;
		if (line === "*" || line === "**") {
			cut = true;
			continue;
		}
		if (!/^\*\*[^\s*]/.test(line)) return undefined;
		const closed = line.length > 4 && line.endsWith("**");
		const words = closed ? line.slice(2, -2).replace(/[\s.…]+$/u, "") : line.slice(2).replace(/\*$/, "").trimEnd();
		if (words.includes("**")) return undefined;
		cut = open = !closed;
		if (words) titles.push(words);
	}
	return cut || titles.length > 0 ? { titles, open } : undefined;
}

/** Whether a formatted thinking block has non-placeholder content worth rendering. */
export function hasDisplayableThinking(
	text: string | null | undefined,
	formattedText: string | null | undefined,
): boolean {
	if (!text || !formattedText) return false;
	// Visibility keys off the formatted text: a block whose raw text is only
	// comment noise (`<!-- -->\n`) formats to whitespace and stays hidden. The
	// raw check distinguishes a placeholder from code folded to an ellipsis.
	return formattedText.trim().length > 0 && !isReasoningPlaceholder(text);
}

/** Whether an assistant message contains thinking content the TUI can reveal. */
export function messageHasDisplayableThinking(message: AgentMessage, proseOnly: boolean): boolean {
	if (message.role !== "assistant") return false;
	for (const content of message.content) {
		if (content.type !== "thinking") continue;
		if (hasDisplayableThinking(content.thinking, formatThinkingForDisplay(content.thinking, proseOnly))) {
			return true;
		}
	}
	return false;
}
