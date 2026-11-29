import { partialSuffixOverlapAny } from "./coercion";
import { FencedThinkingScanner } from "./fenced-thinking";
import type { InbandScanEvent, InbandScanner } from "./types";

type Tag = {
	readonly open: string;
	readonly close: string;
	readonly fenced?: boolean;
	/** Chat templates prefill this opener into the prompt, so a bare close can imply it. */
	readonly impliedOpen?: boolean;
};

/**
 * Every dialect's in-band thinking section in its canonical `renderThinking`
 * form (see the sibling `./*.ts` scanners). {@link ThinkingInbandScanner} heals
 * reasoning a model leaked into its visible text channel back into thinking
 * events, whichever dialect idiom the leak used.
 *
 * Plain (attribute-free) delimiters only — matching what `renderThinking`
 * emits and what models leak in practice. Attributed or namespaced XML thinking
 * tags (`<thinking signature="…">`, `antml:thinking`) are recovered by the owned
 * anthropic-dialect parser, not this text-channel healing fallback.
 */
const TAGS: readonly Tag[] = [
	// deepseek, glm, hermes, kimi, qwen3 (and anthropic/minimax/xml). DeepSeek-R1
	// and Qwen3-Thinking templates prefill the opener, so the model streams only
	// the close when the host does not split reasoning into its own field.
	{ open: "<think>", close: "</think>", impliedOpen: true },
	{ open: "<thinking>", close: "</thinking>" }, // anthropic, minimax, xml
	{ open: "<scratchpad>", close: "</scratchpad>" }, // anthropic
	{ open: "```thinking\n", close: "```", fenced: true }, // gemini fenced thinking
	{ open: "<|channel>thought\n", close: "<channel|>" }, // gemma reasoning channel
	{ open: "<|start|>assistant<|channel|>analysis<|message|>", close: "<|end|>" }, // harmony analysis (rendered)
	{ open: "<|channel|>analysis<|message|>", close: "<|end|>" }, // harmony analysis (bare leak)
];
const OPENS = TAGS.map(tag => tag.open);
const IMPLIED_OPEN_TAGS = TAGS.filter(tag => tag.impliedOpen);
const IMPLIED_OPEN_DELIMITERS = [...OPENS, ...IMPLIED_OPEN_TAGS.map(tag => tag.close)];
/** A hold needs the buffer tail to be a proper prefix of some delimiter, so it must be shorter than this. */
const MAX_DELIMITER_LENGTH = Math.max(...IMPLIED_OPEN_DELIMITERS.map(delimiter => delimiter.length));
const BACKTICK = 0x60;
const BOUNDARY_LEAD_CODES = [...IMPLIED_OPEN_DELIMITERS.map(delimiter => delimiter.charCodeAt(0)), BACKTICK];
/**
 * `1` at the char code of every character a {@link scanVisible} boundary can
 * start on: the first character of any delimiter (a tag open, an implied close,
 * or a partial of either) and the backtick. Every other character — including
 * any code past the table — is skipped without comparing.
 */
const BOUNDARY_LEAD = new Uint8Array(Math.max(...BOUNDARY_LEAD_CODES) + 1);
for (const code of BOUNDARY_LEAD_CODES) BOUNDARY_LEAD[code] = 1;

export interface ThinkingInbandScannerOptions {
	/**
	 * Report a bare reasoning close tag (no open seen) as an `impliedThinkingEnd`
	 * event instead of passing it through as text. Off by default: only a
	 * consumer that owns the whole message can reclassify the text before it.
	 */
	readonly impliedOpen?: boolean;
}

export class ThinkingInbandScanner implements InbandScanner {
	readonly #impliedOpen: boolean;
	#buffer = "";
	#closeTag = "";
	#thinking = "";
	/** Fence-aware close-matcher while inside a ` ```thinking ` block; undefined otherwise. */
	#fenced: FencedThinkingScanner | undefined;
	/** Backtick count that opened the Markdown code span/fence we are inside; 0 when not in code. */
	#codeTicks = 0;
	/** True when {@link #codeTicks} opened a fenced block (closes on a fence line), not an inline span. */
	#codeFenced = false;
	/**
	 * Leading-space count on the current line of the open channel (visible text,
	 * or reasoning inside a section), or -1 once a non-space character has
	 * appeared. Starts at 0 (line start) so a fence opening the stream — or one
	 * indented ≤3 spaces, as CommonMark allows — is recognized; every section
	 * boundary resets it, as the text on either side renders as its own block.
	 */
	#lineIndent = 0;

	constructor(options: ThinkingInbandScannerOptions = {}) {
		this.#impliedOpen = options.impliedOpen === true;
	}

	feed(text: string): InbandScanEvent[] {
		if (text.length === 0) return [];
		this.#buffer += text;
		return this.#consume(false);
	}

	flush(): InbandScanEvent[] {
		const events = this.#consume(true);
		if (this.#buffer.length === 0) return events;
		if (this.#closeTag) {
			this.#emitThinking(this.#buffer, events);
			this.#endThinking(events);
		} else {
			events.push({ type: "text", text: this.#buffer });
		}
		this.#buffer = "";
		return events;
	}

	#consume(final: boolean): InbandScanEvent[] {
		const events: InbandScanEvent[] = [];
		for (;;) {
			if (this.#fenced) {
				// Run even with an empty buffer so a held partial close flushes on final.
				const result = this.#fenced.feed(this.#buffer, final);
				this.#buffer = result.closed ? result.rest : "";
				this.#emitThinking(result.thinking, events);
				if (result.closed || final) {
					this.#fenced = undefined;
					this.#endThinking(events);
					continue;
				}
				break;
			}
			if (this.#buffer.length === 0) break;
			if (this.#codeTicks > 0) {
				if (this.#emitCode(final, events)) continue;
				break;
			}
			if (this.#closeTag) {
				const hit = scanThinking(this.#buffer, this.#closeTag, final);
				if (hit.kind === "close") {
					this.#closeThinking(hit.index, events);
					continue;
				}
				if (this.#advance(hit, events)) continue;
				break;
			}

			const hit = scanVisible(this.#buffer, final, this.#impliedOpen);
			if (hit.kind === "impliedClose") {
				this.#emitText(this.#buffer.slice(0, hit.index), events);
				this.#buffer = this.#buffer.slice(hit.index + hit.tag.close.length);
				this.#lineIndent = 0;
				events.push({ type: "impliedThinkingEnd" });
				continue;
			}
			if (hit.kind === "tag") {
				this.#emitText(this.#buffer.slice(0, hit.index), events);
				this.#buffer = this.#buffer.slice(hit.index + hit.tag.open.length);
				this.#closeTag = hit.tag.close;
				this.#thinking = "";
				this.#lineIndent = 0;
				if (hit.tag.fenced) this.#fenced = new FencedThinkingScanner();
				events.push({ type: "thinkingStart" });
				continue;
			}
			if (this.#advance(hit, events)) continue;
			break;
		}
		return events;
	}

	/**
	 * Emit the open channel up to `hit`: all of it for `none`, the text before a
	 * held tail, or through a code opener, entering code mode. True when code
	 * opened and scanning goes on, false when it waits for more input.
	 */
	#advance(hit: SharedHit, events: InbandScanEvent[]): boolean {
		if (hit.kind === "none") {
			this.#emit(this.#buffer, events);
			this.#buffer = "";
			return false;
		}
		this.#emit(this.#buffer.slice(0, hit.index), events);
		if (hit.kind === "hold") {
			this.#buffer = this.#buffer.slice(hit.index);
			return false;
		}
		const fenced = hit.ticks >= 3 && this.#lineIndent >= 0 && this.#lineIndent <= 3;
		this.#emit(this.#buffer.slice(hit.index, hit.index + hit.ticks), events);
		this.#buffer = this.#buffer.slice(hit.index + hit.ticks);
		this.#codeTicks = hit.ticks;
		this.#codeFenced = fenced;
		return true;
	}

	/**
	 * Emit the open channel's buffered content while inside a Markdown code
	 * region, suppressing reasoning-tag detection. A fenced block closes only on
	 * a fence line (a line of backticks ≥ the opener); an inline span closes on
	 * the first backtick run of exactly the opener length, or ends unmatched with
	 * its paragraph ({@link paragraphEnd}).
	 *
	 * Inside a reasoning section, the section's close tag in the region is
	 * literal only once the region closes around it. Ending at it otherwise keeps
	 * an unmatched backtick in the reasoning from swallowing the answer: inline,
	 * a quoted tag must close its span on its own line and not start the line.
	 * Returns true when the region or section ended and the loop should
	 * continue, false when it held back and should break.
	 */
	#emitCode(final: boolean, events: InbandScanEvent[]): boolean {
		const tag = this.#closeTag ? this.#buffer.indexOf(this.#closeTag) : -1;
		if (this.#codeFenced) {
			// A close tag before the closing fence line is code.
			const end = findFenceCloseEnd(this.#buffer, this.#codeTicks, final);
			if (end !== -1) return this.#leaveCode(end, events);
			if (tag !== -1) return this.#holdTag(tag, final, events);
			if (final) return this.#leaveCode(this.#buffer.length, events);
			// Stream committed lines; hold only the last (possibly partial) fence line.
			const lastNl = this.#buffer.lastIndexOf("\n");
			if (lastNl !== -1) {
				this.#emit(this.#buffer.slice(0, lastNl + 1), events);
				this.#buffer = this.#buffer.slice(lastNl + 1);
			}
			return false;
		}
		const close = findBacktickRun(this.#buffer, 0, this.#codeTicks);
		const closed = close !== -1 && (final || close + this.#codeTicks < this.#buffer.length);
		const end = paragraphEnd(this.#buffer, close === -1 ? this.#buffer.length : close, final);
		const spanEnd = end.kind !== "none" ? end.index : close === -1 ? this.#buffer.length : close;
		if (tag !== -1 && tag < spanEnd) {
			const eol = this.#buffer.indexOf("\n", tag);
			if (this.#startsLine(tag) || (eol !== -1 && (close === -1 || close > eol))) {
				return this.#closeThinking(tag, events);
			}
			if (!closed) return this.#holdTag(tag, final, events);
		}
		// Markdown renders an opener left unmatched in its paragraph as literal
		// backticks, so the text after the paragraph is prose again; staying in code
		// would pair later runs off by one and expose a quoted reasoning tag.
		if (end.kind === "end") return this.#leaveCode(end.index, events);
		if (end.kind === "hold") {
			this.#emit(this.#buffer.slice(0, end.index), events);
			this.#buffer = this.#buffer.slice(end.index);
			return false;
		}
		if (closed) return this.#leaveCode(close + this.#codeTicks, events);
		// No committed close yet: emit text, holding a trailing backtick run that
		// may still grow into — or past — the closing delimiter, and a partial close tag.
		const partialTag = this.#closeTag ? partialSuffixOverlapAny(this.#buffer, [this.#closeTag]) : 0;
		const hold = final ? 0 : Math.max(trailingBacktickRun(this.#buffer), partialTag);
		this.#emit(this.#buffer.slice(0, this.#buffer.length - hold), events);
		this.#buffer = this.#buffer.slice(this.#buffer.length - hold);
		if (final) this.#codeTicks = 0;
		return false;
	}

	/** Emit the code region through `end` and scan the open channel again. */
	#leaveCode(end: number, events: InbandScanEvent[]): true {
		this.#emit(this.#buffer.slice(0, end), events);
		this.#buffer = this.#buffer.slice(end);
		this.#codeTicks = 0;
		this.#codeFenced = false;
		return true;
	}

	/**
	 * The section's close tag at `tag` sits in code that has not closed yet:
	 * hold from it until the code decides, or end the section there once the
	 * stream ends with the code still open.
	 */
	#holdTag(tag: number, final: boolean, events: InbandScanEvent[]): boolean {
		if (final) return this.#closeThinking(tag, events);
		this.#emitThinking(this.#buffer.slice(0, tag), events);
		this.#buffer = this.#buffer.slice(tag);
		return false;
	}

	/** Whether only spaces precede buffer index `at` on its line, counting text already emitted. */
	#startsLine(at: number): boolean {
		for (let i = at - 1; i >= 0; i--) {
			const c = this.#buffer[i];
			if (c === "\n") return true;
			if (c !== " ") return false;
		}
		return this.#lineIndent >= 0;
	}

	/** End the reasoning section at its close tag, at buffer index `at`. */
	#closeThinking(at: number, events: InbandScanEvent[]): true {
		this.#emitThinking(this.#buffer.slice(0, at), events);
		this.#buffer = this.#buffer.slice(at + this.#closeTag.length);
		this.#endThinking(events);
		return true;
	}

	/** Close the open reasoning section; the text after it starts a new block. */
	#endThinking(events: InbandScanEvent[]): void {
		events.push({ type: "thinkingEnd", thinking: this.#thinking });
		this.#thinking = "";
		this.#closeTag = "";
		this.#codeTicks = 0;
		this.#codeFenced = false;
		this.#lineIndent = 0;
	}

	/** Emit to the open channel: reasoning inside a section, else visible text. */
	#emit(text: string, events: InbandScanEvent[]): void {
		if (this.#closeTag) this.#emitThinking(text, events);
		else this.#emitText(text, events);
	}

	#emitText(text: string, events: InbandScanEvent[]): void {
		if (text.length === 0) return;
		events.push({ type: "text", text });
		this.#lineIndent = trailingLineIndent(text, this.#lineIndent);
	}

	#emitThinking(delta: string, events: InbandScanEvent[]): void {
		if (delta.length === 0) return;
		this.#thinking += delta;
		events.push({ type: "thinkingDelta", delta });
		this.#lineIndent = trailingLineIndent(delta, this.#lineIndent);
	}
}

/** Outcome of scanning idle visible text for the next reasoning-tag or code-span boundary. */
type VisibleHit =
	| { readonly kind: "tag"; readonly index: number; readonly tag: Tag }
	| { readonly kind: "impliedClose"; readonly index: number; readonly tag: Tag }
	| { readonly kind: "code"; readonly index: number; readonly ticks: number }
	| { readonly kind: "hold"; readonly index: number }
	| { readonly kind: "none" };

/** A boundary both channels' scans share: a code opener, a held tail, or none. */
type SharedHit = Extract<VisibleHit, { readonly kind: "code" | "hold" | "none" }>;

/** Outcome of scanning reasoning outside code for its section's close tag or a code boundary. */
type ThinkingHit = { readonly kind: "close"; readonly index: number } | SharedHit;

/**
 * Walk reasoning outside code for the earliest boundary: the section's `close`
 * tag, a Markdown code-span/fence opener (a backtick run, so a quoted close
 * stays reasoning), or — when more chunks may follow — a held partial close or
 * backtick run at the buffer tail.
 */
function scanThinking(buffer: string, close: string, final: boolean): ThinkingHit {
	const tag = buffer.indexOf(close);
	const tick = buffer.indexOf("`");
	if (tick !== -1 && (tag === -1 || tick < tag)) {
		const ticks = backtickRun(buffer, tick);
		if (!final && tick + ticks === buffer.length) return { kind: "hold", index: tick };
		return { kind: "code", index: tick, ticks };
	}
	if (tag !== -1) return { kind: "close", index: tag };
	const hold = final ? 0 : partialSuffixOverlapAny(buffer, [close]);
	return hold === 0 ? { kind: "none" } : { kind: "hold", index: buffer.length - hold };
}

/**
 * Walk idle visible text for the earliest boundary: a leaked reasoning-tag open,
 * a bare close of an implied-open tag (when `impliedOpen`), a Markdown
 * code-span/fence opener (a backtick run), or — when more chunks may follow — a
 * held partial delimiter at the buffer tail.
 *
 * Reasoning tags win at any position so the gemini ` ```thinking ` fence is
 * healed instead of being read as a code fence. Backtick runs enter code mode so
 * a literal `<think>` inside inline code or a fenced block stays visible text.
 */
function scanVisible(buffer: string, final: boolean, impliedOpen: boolean): VisibleHit {
	const delimiters = impliedOpen ? IMPLIED_OPEN_DELIMITERS : OPENS;
	// Only the tail can be a proper prefix of a delimiter.
	const holdFrom = final ? buffer.length : buffer.length - MAX_DELIMITER_LENGTH + 1;
	for (let i = 0; i < buffer.length; i++) {
		const code = buffer.charCodeAt(i);
		if (code >= BOUNDARY_LEAD.length || BOUNDARY_LEAD[code] === 0) continue;
		for (const tag of TAGS) {
			if (buffer.startsWith(tag.open, i)) return { kind: "tag", index: i, tag };
		}
		if (impliedOpen) {
			for (const tag of IMPLIED_OPEN_TAGS) {
				if (buffer.startsWith(tag.close, i)) return { kind: "impliedClose", index: i, tag };
			}
		}
		if (i >= holdFrom) {
			const rest = buffer.slice(i);
			if (delimiters.some(delimiter => delimiter.length > rest.length && delimiter.startsWith(rest))) {
				return { kind: "hold", index: i };
			}
		}
		if (code === BACKTICK) {
			const ticks = backtickRun(buffer, i);
			if (!final && i + ticks === buffer.length) return { kind: "hold", index: i };
			return { kind: "code", index: i, ticks };
		}
	}
	return { kind: "none" };
}

/** Length of the maximal backtick run beginning at `from`. */
function backtickRun(buffer: string, from: number): number {
	let end = from;
	while (end < buffer.length && buffer[end] === "`") end++;
	return end - from;
}

/** Index of the first maximal backtick run of exactly `ticks` at/after `from`, else -1. */
function findBacktickRun(buffer: string, from: number, ticks: number): number {
	for (let i = buffer.indexOf("`", from); i !== -1; i = buffer.indexOf("`", i)) {
		const run = backtickRun(buffer, i);
		if (run === ticks) return i;
		i += run;
	}
	return -1;
}

/**
 * Sticky, tried at a line start: a line that ends the paragraph before it —
 * blank, or opening a list item, ATX heading, block quote, fence or table row.
 */
const BLOCK_START = /[ \t]*(?:\r?\n|[-+*][ \t]|\d{1,9}[.)][ \t]|#{1,6}[ \t]|>|\||```|~~~)/y;
/** Sticky, tried at a line start: the rest of the buffer, which more input could still make a {@link BLOCK_START}. */
const PARTIAL_BLOCK_START = /[ \t]*(?:\r|[-+*]|\d{1,9}[.)]?|#{1,6}|`{1,2}|~{1,2})?$/y;

/** Where the paragraph holding an open inline span ends ({@link paragraphEnd}). */
type ParagraphEnd =
	| { readonly kind: "end"; readonly index: number }
	| { readonly kind: "hold"; readonly index: number }
	| { readonly kind: "none" };
const NO_PARAGRAPH_END: ParagraphEnd = { kind: "none" };

/**
 * The first line break before `limit` that ends the paragraph an inline code
 * span is open in: `end` when the next line is blank or a {@link BLOCK_START},
 * `hold` when that line is still too short to tell and more input may follow
 * (not `final`), `none` when the paragraph runs on past `limit`.
 */
function paragraphEnd(buffer: string, limit: number, final: boolean): ParagraphEnd {
	for (let nl = buffer.indexOf("\n"); nl !== -1 && nl < limit; nl = buffer.indexOf("\n", nl + 1)) {
		if (matchesAt(BLOCK_START, buffer, nl + 1)) return { kind: "end", index: nl };
		if (!final && matchesAt(PARTIAL_BLOCK_START, buffer, nl + 1)) return { kind: "hold", index: nl };
	}
	return NO_PARAGRAPH_END;
}

/** Whether the sticky `re` matches `text` at `at`. */
function matchesAt(re: RegExp, text: string, at: number): boolean {
	re.lastIndex = at;
	return re.test(text);
}

/** Length of a backtick run that ends at the buffer tail; 0 when the tail is not a backtick. */
function trailingBacktickRun(buffer: string): number {
	let start = buffer.length;
	while (start > 0 && buffer[start - 1] === "`") start--;
	return buffer.length - start;
}

/**
 * Leading-space count of the line at the tail of `text`, continuing from the
 * prior line's `indent` state (see {@link ThinkingInbandScanner.#lineIndent}).
 * Returns -1 once any non-space character has appeared on the current line.
 */
function trailingLineIndent(text: string, prior: number): number {
	const lastNl = text.lastIndexOf("\n");
	let indent = lastNl === -1 ? prior : 0;
	for (let i = lastNl + 1; i < text.length; i++) {
		if (indent === -1) break;
		indent = text[i] === " " ? indent + 1 : -1;
	}
	return indent;
}

/**
 * Index just past the first closing fence line for a fenced block opened with
 * `ticks` backticks, or -1 when none is committed yet. A closing fence is a whole
 * line whose trimmed content is only backticks, at least `ticks` of them. A line
 * without a terminating newline is committed only when `final` (no more input can
 * extend it into a non-fence line).
 */
function findFenceCloseEnd(buffer: string, ticks: number, final: boolean): number {
	for (let start = 0; start <= buffer.length;) {
		const nl = buffer.indexOf("\n", start);
		const terminated = nl !== -1;
		const line = buffer.slice(start, terminated ? nl : buffer.length).trim();
		if (line.length >= ticks && isAllBackticks(line) && (terminated || final)) {
			return terminated ? nl + 1 : buffer.length;
		}
		if (!terminated) break;
		start = nl + 1;
	}
	return -1;
}

/** True when `text` is non-empty and every character is a backtick. */
function isAllBackticks(text: string): boolean {
	for (let i = 0; i < text.length; i++) if (text[i] !== "`") return false;
	return text.length > 0;
}
