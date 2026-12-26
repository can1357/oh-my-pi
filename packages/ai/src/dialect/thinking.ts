import { FencedThinkingScanner } from "./fenced-thinking";
import { literalOpeners } from "./markup";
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
/** Every tag that starts healing: each reasoning open, and the closes healed without one. */
export const THINKING_MARKUP = literalOpeners(IMPLIED_OPEN_DELIMITERS);
/** A hold needs the buffer tail to be a proper prefix of some delimiter, so it must be shorter than this. */
const MAX_DELIMITER_LENGTH = Math.max(...IMPLIED_OPEN_DELIMITERS.map(delimiter => delimiter.length));
const BACKTICK = 0x60;
const BOUNDARY_LEAD_CODES = [...IMPLIED_OPEN_DELIMITERS.map(delimiter => delimiter.charCodeAt(0)), BACKTICK];
/**
 * `1` at the char code of every character a {@link scanProse} boundary can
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
	/** Bytes following an undecided close tag in code. Commit as reasoning if the code closes, else replay as text. */
	#pendingReply: string | undefined;
	#pendingOwnLine = false;
	#pendingBareFence = false;
	/** A potentially unbounded fence line or backtick run: inspect it only when new input can finish it. */
	#waiting: "newline" | "ticks" | undefined;
	/** Odd trailing backslash count in prose already emitted. Backslashes are literal inside code. */
	#escaped = false;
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
		if (this.#waiting === "newline" && !text.includes("\n")) return [];
		if (this.#waiting === "ticks" && isAllBackticks(text)) return [];
		this.#waiting = undefined;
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
			if (this.#buffer.length === 0) {
				if (final && this.#pendingReply !== undefined) {
					if (this.#pendingBareFence) this.#commitCode(events);
					else this.#recoverReply(events);
					continue;
				}
				break;
			}
			if (this.#codeTicks > 0) {
				if (this.#codeFenced ? this.#scanFenceLine(final, events) : this.#scanInline(final, events)) continue;
				break;
			}

			const hit = scanProse(this.#buffer, final, this.#closeTag, this.#impliedOpen, this.#escaped);
			if (hit.kind === "close") {
				this.#closeThinking(hit.index, events);
				continue;
			}
			if (hit.kind === "impliedClose") {
				this.#emitText(this.#buffer.slice(0, hit.index), events);
				this.#buffer = this.#buffer.slice(hit.index + hit.tag.close.length);
				this.#lineIndent = 0;
				this.#escaped = false;
				events.push({ type: "impliedThinkingEnd" });
				continue;
			}
			if (hit.kind === "tag") {
				this.#emitText(this.#buffer.slice(0, hit.index), events);
				this.#buffer = this.#buffer.slice(hit.index + hit.tag.open.length);
				this.#closeTag = hit.tag.close;
				this.#thinking = "";
				this.#lineIndent = 0;
				this.#escaped = false;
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
		const before = hit.kind === "none" ? this.#buffer.length : hit.index;
		this.#escaped = hit.kind !== "code" && escapedAt(this.#buffer, before, this.#escaped);
		this.#emit(this.#buffer.slice(0, before), events);
		this.#buffer = this.#buffer.slice(before);
		if (hit.kind !== "code") {
			if (hit.kind === "hold" && isAllBackticks(this.#buffer)) this.#waiting = "ticks";
			return false;
		}
		this.#codeFenced = hit.ticks >= 3 && this.#lineIndent >= 0 && this.#lineIndent <= 3;
		this.#codeTicks = hit.ticks;
		this.#takeCode(hit.ticks, events);
		return true;
	}

	/**
	 * Scan only up to the next inline boundary. A quoted close must be followed
	 * by its matching tick run on the same line; hold the undecided reply, not
	 * the scanner position, so later feeds need not rescan it.
	 */
	#scanInline(final: boolean, events: InbandScanEvent[]): boolean {
		let indent = this.#lineIndent;
		for (let i = 0; i < this.#buffer.length; i++) {
			const c = this.#buffer[i];
			if (indent >= 0) {
				if (c === " " || c === "\t") {
					indent += c === " " ? 1 : 4;
					continue;
				}
				if (
					c === "\n" ||
					this.#buffer.startsWith("\r\n", i) ||
					(indent <= 3 && matchesAt(BLOCK_START, this.#buffer, i))
				) {
					this.#takeCode(i, events);
					this.#codeTicks = 0;
					return true;
				}
				if (indent <= 3 && c === "|") {
					const firstEnd = this.#buffer.indexOf("\n", i);
					const secondEnd = firstEnd < 0 ? -1 : this.#buffer.indexOf("\n", firstEnd + 1);
					if (secondEnd < 0 && !final) {
						this.#takeCode(i, events);
						this.#waiting = "newline";
						return false;
					}
					if (
						firstEnd >= 0 &&
						TABLE_DELIMITER.test(this.#buffer.slice(firstEnd + 1, secondEnd < 0 ? undefined : secondEnd))
					) {
						this.#takeCode(i, events);
						this.#codeTicks = 0;
						return true;
					}
				}
				if (!final && matchesAt(PARTIAL_BLOCK_START, this.#buffer, i)) {
					this.#takeCode(i, events);
					return false;
				}
			}
			if (c === "`") {
				const run = backtickRun(this.#buffer, i);
				if (!final && i + run === this.#buffer.length) {
					this.#takeCode(i, events);
					this.#waiting = "ticks";
					return false;
				}
				if (run === this.#codeTicks) {
					this.#takeCode(i + run, events);
					this.#commitCode(events);
					return true;
				}
				i += run - 1;
			} else if (c === "\n" && this.#pendingReply !== undefined) {
				this.#takeCode(i, events);
				this.#recoverReply(events);
				return true;
			} else if (c === this.#closeTag[0] && this.#pendingReply === undefined) {
				if (this.#buffer.startsWith(this.#closeTag, i)) {
					if (indent >= 0) return this.#closeThinking(i, events);
					this.#takeCode(i, events);
					this.#buffer = this.#buffer.slice(this.#closeTag.length);
					this.#pendingReply = "";
					return true;
				}
				if (
					!final &&
					this.#buffer.length - i < this.#closeTag.length &&
					this.#closeTag.startsWith(this.#buffer.slice(i))
				) {
					this.#takeCode(i, events);
					return false;
				}
			}
			indent = c === "\n" ? 0 : -1;
		}
		this.#takeCode(this.#buffer.length, events);
		return final;
	}

	/** Classify each complete line once. A fresh info fence after a held tag belongs to the reply. */
	#scanFenceLine(final: boolean, events: InbandScanEvent[]): boolean {
		const nl = this.#buffer.indexOf("\n");
		if (nl === -1 && !final) {
			this.#waiting = "newline";
			return false;
		}
		const end = nl === -1 ? this.#buffer.length : nl + 1;
		const line = this.#buffer.slice(0, end);
		// The opening backticks have already been consumed: their info string is not a fence line.
		if (this.#lineIndent === 0 || this.#pendingReply !== undefined) {
			const fence = classifyFenceLine(line, this.#codeTicks);
			if (fence === "close") {
				if (this.#pendingOwnLine) {
					if (this.#pendingBareFence) {
						this.#recoverReply(events);
						return true;
					}
					this.#pendingBareFence = true;
					this.#takeCode(end, events);
					return true;
				}
				this.#takeCode(end, events);
				this.#commitCode(events);
				return true;
			}
			if (fence === "open" && this.#pendingOwnLine && !this.#pendingBareFence) {
				this.#recoverReply(events);
				return true;
			}
		}
		if (this.#pendingBareFence && line.includes(this.#closeTag)) {
			this.#commitCode(events);
			return true;
		}
		if (this.#pendingOwnLine && !this.#pendingBareFence && /^\s*<think> *`{3,}/.test(line)) {
			this.#recoverReply(events);
			return true;
		}
		const tag = this.#closeTag && this.#pendingReply === undefined ? line.indexOf(this.#closeTag) : -1;
		if (tag !== -1) {
			this.#emitThinking(line.slice(0, tag), events);
			this.#pendingReply = line.slice(tag + this.#closeTag.length);
			this.#pendingOwnLine = this.#lineIndent === 0 && line.slice(0, tag).trim() === "";
			this.#buffer = this.#buffer.slice(end);
			// A section boundary also starts a new line for the visible channel.
			if (classifyFenceLine(this.#pendingReply, this.#codeTicks) === "open") this.#recoverReply(events);
		} else this.#takeCode(end, events);
		return true;
	}

	#takeCode(end: number, events: InbandScanEvent[]): void {
		const text = this.#buffer.slice(0, end);
		if (this.#pendingReply === undefined) this.#emit(text, events);
		else this.#pendingReply += text;
		this.#buffer = this.#buffer.slice(end);
	}

	/** The code closed around the tag, so everything held is literal. */
	#commitCode(events: InbandScanEvent[]): void {
		if (this.#pendingReply !== undefined) {
			this.#emitThinking(this.#closeTag + this.#pendingReply, events);
			this.#pendingReply = undefined;
		}
		this.#codeTicks = 0;
		this.#codeFenced = false;
		this.#pendingOwnLine = false;
		this.#pendingBareFence = false;
	}

	/** The code did not close around the tag. Re-scan everything after it as visible prose. */
	#recoverReply(events: InbandScanEvent[]): void {
		this.#buffer = this.#pendingReply + this.#buffer;
		this.#pendingReply = undefined;
		this.#pendingOwnLine = false;
		this.#pendingBareFence = false;
		this.#endThinking(events);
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
		this.#escaped = false;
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

/** Outcome of scanning prose for the next channel or Markdown boundary. */
type ProseHit =
	| { readonly kind: "close"; readonly index: number }
	| { readonly kind: "tag"; readonly index: number; readonly tag: Tag }
	| { readonly kind: "impliedClose"; readonly index: number; readonly tag: Tag }
	| { readonly kind: "code"; readonly index: number; readonly ticks: number }
	| { readonly kind: "hold"; readonly index: number }
	| { readonly kind: "none" };

/** A boundary both channels' scans share: a code opener, a held tail, or none. */
type SharedHit = Extract<ProseHit, { readonly kind: "code" | "hold" | "none" }>;

/** An odd backslash run escapes the next punctuation in prose (not inside code). */
function escapedAt(text: string, at: number, prior: boolean): boolean {
	let start = at;
	while (start > 0 && text[start - 1] === "\\") start--;
	return ((at - start) % 2 === 1) !== (start === 0 && prior);
}

/** Walk once to the first boundary; never search the remaining suffix for a later tag. */
function scanProse(buffer: string, final: boolean, close: string, impliedOpen: boolean, escaped: boolean): ProseHit {
	const delimiters = impliedOpen ? IMPLIED_OPEN_DELIMITERS : OPENS;
	const holdFrom = final ? buffer.length : buffer.length - MAX_DELIMITER_LENGTH + 1;
	for (let i = 0; i < buffer.length; i++) {
		const code = buffer.charCodeAt(i);
		if (code >= BOUNDARY_LEAD.length || BOUNDARY_LEAD[code] === 0) continue;
		if (code === BACKTICK && escapedAt(buffer, i, escaped)) continue;
		if (close) {
			if (buffer.startsWith(close, i)) return { kind: "close", index: i };
			if (!final && buffer.length - i < close.length && close.startsWith(buffer.slice(i))) {
				return { kind: "hold", index: i };
			}
		} else {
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

// A paragraph can be interrupted by a list, quote, heading or fence. A pipe alone does
// not start a table, and only an ordered list starting at one interrupts a paragraph.
const BLOCK_START = /(?:[-+*][ \t]|0{0,8}1[.)][ \t]|#{1,6}[ \t]|>|```|~~~)/y;
const TABLE_DELIMITER = /^[ \t]*\|?[ \t]*:?-+:?(?:[ \t]*\|[ \t]*:?-+:?)+[ \t]*\|?\s*$/;
const PARTIAL_BLOCK_START = /(?:\r|[-+*]|0{1,8}|0{0,8}1[.)]?|#{1,6}|`{1,2}|~{1,2})$/y;
const FENCE_LINE = /^ {0,3}(`{3,})([^\n]*)/;

/** A shorter or different fence is literal inside the current fence and cannot steal its close. */
function classifyFenceLine(line: string, ticks: number): "open" | "close" | undefined {
	const fence = FENCE_LINE.exec(line);
	if (!fence || fence[1]!.length < ticks) return undefined;
	const info = fence[2]!.trim();
	if (info === "") return "close";
	return info.includes("`") ? undefined : "open";
}

/** Whether the sticky `re` matches `text` at `at`. */
function matchesAt(re: RegExp, text: string, at: number): boolean {
	re.lastIndex = at;
	return re.test(text);
}

/**
 * Leading indentation of the line at the tail of `text`, continuing from the
 * prior line's `indent` state (see {@link ThinkingInbandScanner.#lineIndent}).
 * Returns -1 once any non-space character has appeared on the current line.
 */
function trailingLineIndent(text: string, prior: number): number {
	const lastNl = text.lastIndexOf("\n");
	let indent = lastNl === -1 ? prior : 0;
	for (let i = lastNl + 1; i < text.length; i++) {
		if (indent === -1) break;
		indent = text[i] === " " ? indent + 1 : text[i] === "\t" ? indent + 4 : -1;
	}
	return indent;
}

/** True when `text` is non-empty and every character is a backtick. */
function isAllBackticks(text: string): boolean {
	for (let i = 0; i < text.length; i++) if (text[i] !== "`") return false;
	return text.length > 0;
}
