/**
 * Thinking-loop guard.
 *
 * Gemini models (notably `gemini-3.5-flash` via OpenRouter) occasionally fall
 * into a degenerate reasoning loop: they re-emit the same paragraph intent over
 * and over with cosmetic wording drift ("Confirming Safety", "Verifying
 * Completion", …), burning the entire output budget without ever calling a tool
 * or answering. The runaway is *not* byte-identical, so a cheap verbatim
 * tail-repeat check alone misses it.
 *
 * This guard watches streamed deltas and, on a match, cuts the attempt off and
 * continues the turn: a follow-up request, with the same options and context
 * so the provider's prompt cache and response chain still apply, appends what
 * the model wrote before the loop began, as its own reply, plus a notice to act
 * on it now. The follow-up streams on in
 * the same stream behind a restart `start` event; its message leads with the
 * kept reasoning and bills both requests. A follow-up that loops too ends the
 * stream with a synthetic `error` {@link AssistantMessage} whose content is
 * empty, so no runaway is committed or replayed. Tagged with
 * `AIError.Flag.ThinkingLoop`, that error lets `AgentSession` discard the turn
 * and re-sample.
 *
 * Four failure shapes are detected:
 * 1. **Exact suffix cycles** — a byte-identical unit repeated back-to-back,
 *    including long cycles such as the observed 311-character Kiro runaway.
 *    This bounded detector applies to every model the guard covers. A cycle
 *    spanning a line break repeats whole lines — reasoning summarizers restate
 *    one status line ("Still writing the parser...") while hidden work runs —
 *    so it needs the long-cycle floor, not the short-stutter one.
 * 2. **Near-duplicate segments** — paragraphs that normalize to the same
 *    word-trigram fingerprint. Caught with a Jaccard window over recent
 *    paragraphs. Thresholds were calibrated on a real loop transcript plus
 *    13.5k non-loop thinking blocks (zero false positives; hardest negative
 *    scored 3 against the trigger of 4).
 * 3. **Progress-lexicon stall** — paragraphs that keep reshuffling the same
 *    motivational filler ("just doing it, pushing ahead, maintaining momentum")
 *    into fresh word order, so trigrams never match, yet introduce no new
 *    vocabulary and name nothing concrete. Caught by a run of low-novelty,
 *    anchor-free segments; a segment naming a path/identifier resets the run, so
 *    genuine but vocabulary-repetitive work (per-file templates) is spared.
 * 4. **Gemini summary-header runaway** — distinct titled thoughts with no tool
 *    call ({@link GeminiHeaderRunDetector}). Nothing repeats, so the cut keeps
 *    all the reasoning and the notice asks for a tool call instead. Gemini
 *    only, on the first attempt of a request; `loopGuard.toolCallReminder:
 *    false` turns it off.
 * 5. **Repeated tool calls** — one identical call emitted over and over in one
 *    reply ({@link RepeatedToolCallDetector}, limit 16 in a row). The flood
 *    repeats none of the model's own words, so the cut keeps all of them. The
 *    check runs at every level except `off`.
 *
 * The semantic heuristics (2, 3) judge prose only: code-shaped lines are dropped
 * before analysis because legitimate code repeats one keyword skeleton with
 * different literals, and numeric tokens are stripped during normalization.
 * Scripts written without word spaces (CJK, Thai, …) are tokenized as character
 * bigrams so reasoning in those languages is measured like space-delimited prose.
 * Segments that are recognisably structured rows (pipe-delimited table rows and
 * JSON key/value records, including fragments the chunker cut from them) are
 * skipped too; see {@link isStructuredSegment}.
 *
 * Scope: the `thinking-loop-guard` catalog axis picks the level per model line
 * ({@link loopGuardLevel}): exact cycles by default, plus semantic heuristics
 * for Gemini, DeepSeek, and Grok, and no guard for Claude. Thinking stays armed
 * after a tool call starts — xAI/Grok can keep emitting `thinking_delta` after
 * `toolcall_start`, and those deltas count as stream progress so the idle
 * watchdog never fires. Visible assistant text still latches the thinking
 * detector off. Native thinking is checked first; assistant text can also be
 * checked for providers that surface reasoning as visible prose. A repetition
 * stop the provider reports itself (a `ThinkingLoop`-flagged error) is
 * continued the same way, with nothing carried over. This guard is the only
 * layer that recovers from loops; its stall error is an ordinary retryable
 * failure to callers. Disable detection with `PI_NO_THINKING_LOOP_GUARD=1`.
 */
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { logger, prompt } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import continuationPrompt from "../prompts/thinking-loop-continuation.md" with { type: "text" };
import planningPrompt from "../prompts/thinking-planning-continuation.md" with { type: "text" };
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	Model,
	StreamOptions,
	ThinkingContent,
	Usage,
} from "../types";
import { isCursorExecResolved } from "./block-symbols";
import { AssistantMessageEventStream } from "./event-stream";

/** Stable lead phrase of the guard's error message; exported for tests. The
 *  message also carries "stream stall" so the session + transport retry
 *  classifiers treat it as a transient (retryable) stop without bespoke rules. */
export const THINKING_LOOP_ERROR_MARKER = "Thinking loop detected";

/** Rolling tail retained for exact suffix-cycle detection. */
const EXACT_TAIL_WINDOW = 4096;
/** Longest exact cycle length considered. */
const EXACT_MAX_UNIT = 1024;
/** New characters between scans. Large deltas are scanned immediately. */
const EXACT_CHECK_STRIDE = 128;
/** Short cycles need four repeats covering at least this many characters. */
const EXACT_SHORT_MAX_UNIT = 60;
const EXACT_SHORT_MIN_REPEATED_CHARS = 180;
/** Long cycles need at least three repeats covering at least this many chars.
 *  Short cycles that span a line break need it too: those repeat whole lines,
 *  which summarizer status lines do legitimately. */
const EXACT_LONG_MIN_REPEATED_CHARS = 1024;
/** Repeated characters before a punctuation-only run counts as a loop. Matches
 *  {@link EXACT_LONG_MIN_REPEATED_CHARS}: a model that has emitted a kilobyte of
 *  one punctuation cycle back-to-back is degenerate, while the short separators
 *  real output produces (table rules, dividers) never reach it. */
const EXACT_PUNCTUATION_MIN_REPEATED_CHARS = EXACT_LONG_MIN_REPEATED_CHARS;

/** Char cap for an unterminated segment; forces a flush so a wall-of-text loop
 *  (no blank lines / headings) still segments. */
const SEGMENT_CHAR_CAP = 700;
/** Normalized-length floor below which a segment is ignored (too short to be a
 *  meaningful paragraph; bare headings must not trip detection). */
const SEGMENT_MIN_NORM_CHARS = 60;
/** How many recent substantial segments are kept for similarity comparison. */
const SEGMENT_WINDOW = 16;
/** Word-trigram Jaccard at/above which two segments count as near-duplicates. */
const SEGMENT_SIMILARITY = 0.8;
/** Substantial segments required before detection may fire (warm-up). */
const SEGMENT_MIN_COUNT = 8;
/** Near-duplicate cluster size (current + matches) that trips the loop. */
const SEGMENT_MIN_CLUSTER = 4;

/** The tail of a JSON string that the chunker cut at the segment start: the text up to
 *  its closing quote, which a JSON delimiter follows. It is masked to `""` first, so the
 *  first real token after it is read as an opener. */
const JSON_STRING_TAIL = /^[^"\n]*"(?=\s*[,}\]:])/;
/** A JSON string value whose opening quote starts the segment: the `:` or `,` that
 *  introduced it landed at the end of the previous chunk, so the delimiter lookbehind
 *  of {@link JSON_STRING} is outside the segment and {@link JSON_STRING_TAIL} cannot
 *  cross the opening quote to find a closing one. The value may run to the segment
 *  end with no closing quote (`"?`); it is masked to `""` like any other string. */
const JSON_STRING_LEAD = /^\s*"(?:\\.|[^"\\\n])*"?(?=\s*[,}\]:]|$)/;
/** A JSON key or value string, closed or cut off at the segment end. It is masked to
 *  `""` before the record check, so a long descriptive value cannot hide the record
 *  around it. Anchored after `{`, `[`, `,` or `:` so a closing quote that the chunker
 *  left at a segment start is never read as an opener; a string whose opening quote
 *  starts the segment is {@link JSON_STRING_LEAD}'s case. */
const JSON_STRING = /(?<=[{[,:]\s*)"(?:\\.|[^"\\\n])*"?/g;
/** A scalar JSON value on masked text: a masked string, a number, or a literal. */
const JSON_SCALAR = /""|-?\d[\d.eE+-]*|true|false|null/;
/** A flat JSON array of scalar values on masked text, possibly empty. */
const JSON_SCALAR_ARRAY = new RegExp(
	`\\[\\s*(?:(?:${JSON_SCALAR.source})(?:\\s*,\\s*(?:${JSON_SCALAR.source}))*)?\\s*\\]`,
);
/** A JSON record field on masked text: `"key": value` after a `{` or `,` delimiter,
 *  with a masked key and a masked, number, literal, or flat-array value — or a leading
 *  masked value whose `:` the chunker cut off at the previous segment boundary. Global
 *  flag: collected with matchAll, never used with the stateful test(). */
const JSON_FIELD = new RegExp(
	`(?:^|[{,])\\s*""\\s*:\\s*(?:${JSON_SCALAR.source}|${JSON_SCALAR_ARRAY.source})|^\\s*""(?=\\s*[,}\\]])`,
	"gm",
);
/** JSON fields a segment needs before its field text can make it a record. */
const JSON_MIN_FIELDS = 2;
/** Least share of a segment's characters that must be JSON field text. */
const JSON_MIN_FIELD_SHARE = 0.5;
/** Pipe count at which a line is a markdown table row. */
const TABLE_ROW_MIN_PIPES = 2;
/** Non-blank lines a segment needs before its rows can make it a table. */
const TABLE_MIN_LINES = 2;
/** Least share of a segment's non-blank lines that must be table rows. */
const TABLE_ROW_MIN_SHARE = 0.6;

/** Recent segments whose pooled unigram vocabulary is the novelty baseline for
 *  progress-lexicon stall detection. */
const LEX_NOVELTY_WINDOW = 8;
/** Novelty (fraction of a segment's content words unseen across the recent
 *  window) at/below which a segment counts as recycling earlier wording.
 *  Calibrated against 536k real non-Gemini reasoning blocks: at 0.2 the longest
 *  low-information run any legitimate block reached was 7. */
const LEX_STALL_NOVELTY_FLOOR = 0.2;
/** Consecutive low-information segments that trip a progress-lexicon stall. Set
 *  to 8 (one above the worst legitimate run observed in the 536k-block corpus) so
 *  the heuristic stays clear of focused reasoning that briefly recycles wording;
 *  the real reasoning-summarizer loop sustains far longer runs (10+). */
const LEX_STALL_MIN_RUN = 8;

/** A concrete reference the model is actually reasoning about: a code span, a
 *  file extension / dotted member, a multi-segment path, or a snake/camel/Pascal
 *  identifier. A segment that introduces a NEW one resets the lexical-stall run —
 *  this spares genuine per-target work (per-file templates, focused single-symbol
 *  debugging) while still catching reworded filler that names nothing new ("just
 *  doing it, pushing ahead") or fixates on one unchanging reference. Excludes bare
 *  digits, abbreviations, and decimals (e.g. "Step 2", "i.e.", "1.2") so numbered
 *  or punctuated filler is not self-anchoring. Global flag: collected with
 *  matchAll, so never used with the stateful test(). */
const CONCRETE_ANCHOR =
	/`[^`]+`|\b\w{2,}\.[a-zA-Z]\w{0,4}\b|[\w-]+(?:\/[\w-]+){2,}|\b\w+_\w+\b|\b[a-z]+[A-Z]\w*\b|\b[A-Z][a-z]+[A-Z]\w*\b/g;

/** A whole line shaped like code rather than prose: a fence marker, an indented
 *  line that is not a nested list item, or a line ending in a block, statement,
 *  or markup delimiter. Classified per line rather than by fence state because Gemini
 *  thought summaries routinely end inside an unclosed fence; tracking fences
 *  would hide every later prose paragraph from the heuristics. */
const CODE_LINE = /^(?:[ \t]*```.*|(?: {2,}|\t)(?![ \t]*(?:[-*+]|\d+[.)])[ \t]).*|.*[{}[\](;,>][ \t]*)$/gm;

/**
 * How much of the loop guard runs on a stream: `off` none, `exact` only
 * exact suffix cycles, `semantic` exact cycles plus the near-duplicate and
 * progress-lexicon paragraph heuristics.
 */
export type LoopGuardLevel = "off" | "exact" | "semantic";

/**
 * Loop-guard level for a model stream. `PI_NO_THINKING_LOOP_GUARD=1` and
 * `loopGuard.enabled: false` turn it off. The model line's catalog policy
 * decides otherwise; `loopGuard.exactOnly` can downgrade `semantic` to `exact`.
 */
export function loopGuardLevel(model: Model<Api>, options?: StreamOptions): LoopGuardLevel {
	if (process.env.PI_NO_THINKING_LOOP_GUARD === "1" || options?.loopGuard?.enabled === false) return "off";
	const level = resolveCatalogPolicy(model).thinkingLoopGuard;
	if (level === "off") return "off";
	return level === "semantic" && !options?.loopGuard?.exactOnly ? "semantic" : "exact";
}

/**
 * Stateful detector fed the streamed thinking deltas. `push` returns a
 * human-readable reason the first time a loop shape is recognized; the caller
 * is responsible for stopping after the first hit.
 */
export class ThinkingLoopDetector {
	/** Rolling char tail for exact suffix-cycle detection. */
	#tail = "";
	/** Total characters received when the exact detector last scanned. */
	#exactScannedAt = 0;
	/** Pending thinking text not yet split into completed segments. */
	#pending = "";
	/** Fingerprints of the most recent substantial segments (≤ SEGMENT_WINDOW). */
	#window: Set<string>[] = [];
	/** Count of substantial segments seen so far (warm-up gate). */
	#count = 0;
	/** Unigram word sets of the most recent segments (≤ LEX_NOVELTY_WINDOW); the
	 *  novelty baseline for progress-lexicon stall detection. */
	#wordWindow: Set<string>[] = [];
	/** Consecutive low-information (low-novelty, anchor-free) segments seen. */
	#lexStallRun = 0;
	/** Concrete anchors seen per recent segment (≤ LEX_NOVELTY_WINDOW). A stall is
	 *  only broken by a *new* reference, so filler repeating one fixed
	 *  path/identifier every paragraph is still caught. */
	#anchorWindow: Set<string>[] = [];
	/** Characters fed so far; offsets below index into the fed text. */
	#fed = 0;
	/** Where each windowed segment starts (parallel to `#window`). */
	#windowAt: number[] = [];
	/** Where the current low-information run's first segment starts. */
	#stallAt = 0;
	/** Where the detected loop's earliest evidence starts. */
	#loopStart = 0;
	/** Where the bare titles since the last segment start: they head the next paragraph. */
	#titleAt: number | undefined;

	constructor(private readonly semanticHeuristics = true) {}

	/**
	 * Offset in the fed text where the detected loop's earliest evidence starts;
	 * the text before it is the model's last progress. Read after `push` or
	 * `flush` reports a loop.
	 */
	get loopStart(): number {
		return this.#loopStart;
	}

	push(delta: string): string | null {
		if (!delta) return null;
		this.#fed += delta.length;

		// 1. Exact suffix cycles. Scan at a bounded cadence rather than doing
		// quadratic work for every token-sized delta.
		this.#tail += delta;
		if (this.#tail.length > EXACT_TAIL_WINDOW) this.#tail = this.#tail.slice(-EXACT_TAIL_WINDOW);
		this.#exactScannedAt += delta.length;
		if (this.#exactScannedAt >= EXACT_CHECK_STRIDE || delta.length >= EXACT_CHECK_STRIDE) {
			this.#exactScannedAt = 0;
			const exact = detectExactSuffixCycle(this.#tail);
			if (exact) return this.#exactCycle(exact);
		}

		if (!this.semanticHeuristics) return null;

		// 2. Near-duplicate paragraph loop. Append, then drain completed segments.
		this.#pending += delta;
		while (true) {
			const boundary = /\n\s*\n/.exec(this.#pending);
			const at = this.#fed - this.#pending.length;
			let raw: string;
			if (boundary) {
				raw = this.#pending.slice(0, boundary.index);
				this.#pending = this.#pending.slice(boundary.index + boundary[0].length);
			} else if (this.#pending.length > SEGMENT_CHAR_CAP) {
				// No boundary yet but the segment is runaway-long: force a flush.
				raw = this.#pending.slice(0, SEGMENT_CHAR_CAP);
				this.#pending = this.#pending.slice(SEGMENT_CHAR_CAP);
			} else {
				return null;
			}
			const hit = this.#consumeChunks(raw, at);
			if (hit) return hit;
		}
	}

	/** Process the buffered trailing paragraph (one with no blank-line / heading
	 *  terminator). Called when the thinking block ends so the final segment —
	 *  which may be the one that completes a duplicate cluster — is not dropped. */
	flush(): string | null {
		// A stream can end before the next cadence boundary. Force one final exact
		// check even when semantic heuristics are disabled and #pending is empty.
		const exact = detectExactSuffixCycle(this.#tail);
		if (exact) return this.#exactCycle(exact);
		if (!this.semanticHeuristics || !this.#pending) return null;
		const raw = this.#pending;
		this.#pending = "";
		return this.#consumeChunks(raw, this.#fed - raw.length);
	}

	/** Report an exact suffix cycle; the loop starts where the periodic run does. */
	#exactCycle([unit, times, run]: [unit: string, count: number, run: number]): string {
		this.#loopStart = this.#fed - run;
		return `repeated an exact ${unit.length}-character cycle ${times}× back-to-back`;
	}

	/** Consume a segment starting at fed offset `at`, chunked so each piece stays comparable. */
	#consumeChunks(raw: string, at: number): string | null {
		for (let start = 0; start < raw.length; start += SEGMENT_CHAR_CAP) {
			const hit = this.#consumeSegment(raw.slice(start, start + SEGMENT_CHAR_CAP), at + start);
			if (hit) return hit;
		}
		return null;
	}

	#consumeSegment(raw: string, at: number): string | null {
		// Reasoning-summarizer titles ("**Maintaining Momentum**", "## Heading")
		// are per-thought formatting, not chain-of-thought; their ever-changing
		// wording would otherwise mask a loop by inflating novelty. Strip them and
		// code lines before analysis (a title- or code-only segment then falls below
		// the length gate).
		const untitled = raw.replace(/^[ \t]*#{1,6}[ \t].*$/gm, "").replace(/^[ \t]*\*{2,3}.+?\*{2,3}[ \t]*$/gm, "");
		if (untitled.trim() === "") {
			// A bare title heads the next paragraph: a loop starting there starts at its title.
			this.#titleAt ??= at;
			return null;
		}
		const titleAt = this.#titleAt;
		this.#titleAt = undefined;
		const segment = untitled.replace(CODE_LINE, "");
		const normalized = normalizeSegment(segment);
		if (normalized.length < SEGMENT_MIN_NORM_CHARS) return null;
		// Structured answer content is not reasoning. Its rows differ only in data that
		// normalization drops, so they would cluster like a loop. Skipping it leaves
		// the cluster count and the stall run untouched.
		if (isStructuredSegment(segment)) return null;
		const start = titleAt ?? at;

		// (a) Near-duplicate trigram cluster: the same paragraph reused with
		// cosmetic wording drift (high word-trigram overlap).
		const fingerprint = trigramShingles(normalized);
		let cluster = 1;
		let clusterAt = start;
		for (let i = 0; i < this.#window.length; i++) {
			if (jaccard(fingerprint, this.#window[i]) < SEGMENT_SIMILARITY) continue;
			if (cluster === 1) clusterAt = this.#windowAt[i];
			cluster++;
		}

		// (b) Progress-lexicon stall: paragraphs that recycle the recent
		// vocabulary (low novelty) and add no *new* concrete reference — reworded
		// filler that burns budget without advancing. The trigram check above
		// already claims high-overlap near-duplicates; this catches the
		// low-overlap, reshuffled-wording shape it misses. Requiring a NEW anchor
		// (not merely any anchor) still catches filler that name-drops one fixed
		// path/identifier every paragraph, while sparing genuine per-target work
		// that names a fresh file/symbol each time.
		const words = new Set<string>(normalized.split(" ").filter(Boolean));
		const priorVocab = new Set<string>();
		for (const set of this.#wordWindow) for (const w of set) priorVocab.add(w);
		let unseen = 0;
		for (const w of words) if (!priorVocab.has(w)) unseen++;
		const novelty = priorVocab.size === 0 ? 1 : unseen / words.size;

		const anchors = new Set<string>();
		// Canonicalize so the same reference written as `Foo`, Foo, or FOO is one
		// anchor and cannot masquerade as "new" to keep a fixed-reference stall alive.
		for (const match of segment.matchAll(CONCRETE_ANCHOR)) anchors.add(match[0].replace(/`/g, "").toLowerCase());
		let newAnchor = false;
		for (const anchor of anchors) {
			if (this.#anchorWindow.every(seen => !seen.has(anchor))) {
				newAnchor = true;
				break;
			}
		}

		if (novelty <= LEX_STALL_NOVELTY_FLOOR && !newAnchor) {
			if (this.#lexStallRun++ === 0) this.#stallAt = start;
		} else {
			this.#lexStallRun = 0;
		}

		this.#window.push(fingerprint);
		this.#windowAt.push(start);
		if (this.#window.length > SEGMENT_WINDOW) {
			this.#window.shift();
			this.#windowAt.shift();
		}
		this.#wordWindow.push(words);
		if (this.#wordWindow.length > LEX_NOVELTY_WINDOW) this.#wordWindow.shift();
		this.#anchorWindow.push(anchors);
		if (this.#anchorWindow.length > LEX_NOVELTY_WINDOW) this.#anchorWindow.shift();
		this.#count++;

		if (this.#count >= SEGMENT_MIN_COUNT) {
			if (cluster >= SEGMENT_MIN_CLUSTER) {
				this.#loopStart = clusterAt;
				return `${cluster} near-identical segments within the last ${SEGMENT_WINDOW}`;
			}
			if (this.#lexStallRun >= LEX_STALL_MIN_RUN) {
				this.#loopStart = this.#stallAt;
				return `${this.#lexStallRun} low-information segments recycling recent wording`;
			}
		}
		return null;
	}
}

/**
 * Consecutive Gemini thought-summary headers in one uninterrupted reasoning
 * stream that trips the tool-call reminder. Gemini occasionally narrates a long
 * chain of titled summaries ("Examining Result Handling", "Refining Result
 * Rendering", …) without ever calling a tool, burning the whole budget on
 * planning. This is the over-planning shape {@link ThinkingLoopDetector} misses —
 * those titles are stripped before its similarity analysis precisely because their
 * wording keeps changing, so a genuinely-distinct planning runaway never trips it.
 *
 * Set well above legitimate hard-problem depth: a capable model can emit ~10
 * distinct, progressing hypotheses in a single reasoning block before acting (and
 * a false trip still costs a follow-up request that ends the reasoning early). A
 * real narration runaway burns dozens-to-hundreds of titles, so this still trips
 * fast on the actual pathology.
 */
export const GEMINI_HEADER_RUNAWAY_THRESHOLD = 64;

/**
 * True when a single trimmed line is a Gemini reasoning-summary title: a markdown
 * ATX heading (`## …`) or a whole-line bold / bold-italic run (`**Title**`,
 * `***Title***`). Inline emphasis inside prose never matches — the bold run must
 * span the entire line. Mirrors the title shapes {@link ThinkingLoopDetector}
 * strips before similarity analysis.
 */
export function isReasoningSummaryHeader(line: string): boolean {
	return /^#{1,6}[ \t]+\S/.test(line) || /^\*{2,3}.+\*{2,3}$/.test(line);
}

/**
 * Counts consecutive Gemini reasoning-summary headers across a streamed thinking
 * block. {@link push} returns true exactly once — when the running header count
 * first reaches {@link GEMINI_HEADER_RUNAWAY_THRESHOLD} — and the caller then
 * interrupts the stream and reminds the model to issue a tool call. Paragraph
 * lines between titles do NOT reset the run (Gemini emits header + paragraph per
 * thought, so the run IS the number of summaries); leaving the reasoning channel
 * does, via {@link reset} on a new thinking block / prose / tool call.
 */
export class GeminiHeaderRunDetector {
	/** Thinking text not yet split into completed lines. */
	#pending = "";
	/** Summary-title lines seen in the current run. */
	#count = 0;
	/** Latches after the first threshold hit so each run fires at most once. */
	#fired = false;

	/** Feed a thinking delta. Returns true the first time the run hits the threshold. */
	push(delta: string): boolean {
		if (this.#fired || !delta) return false;
		this.#pending += delta;
		let nl = this.#pending.indexOf("\n");
		while (nl !== -1) {
			const line = this.#pending.slice(0, nl).trim();
			this.#pending = this.#pending.slice(nl + 1);
			if (line !== "" && isReasoningSummaryHeader(line) && ++this.#count >= GEMINI_HEADER_RUNAWAY_THRESHOLD) {
				this.#fired = true;
				return true;
			}
			nl = this.#pending.indexOf("\n");
		}
		return false;
	}

	/** Number of summary titles counted in the current run (for the reminder/log). */
	get count(): number {
		return this.#count;
	}

	/** Re-arm for a fresh reasoning block: clears the buffer, count, and latch. */
	reset(): void {
		this.#pending = "";
		this.#count = 0;
		this.#fired = false;
	}
}

/** Identical consecutive tool calls in one reply that count as a loop. */
const TOOL_CALL_REPEAT_LIMIT = 16;

/**
 * Counts identical tool calls that follow each other inside one reply. Each call is judged once,
 * at its `toolcall_end` when the provider sends one (Anthropic-style, including calls that stream
 * no arguments) or, on chat-completions streams that hold every call open until the reply ends, at
 * the next call's start. `seenCursorExec` reports whether the attempt already ended a call Cursor
 * executed server-side. Such a call has a result buffered out of band, and a cut after it would
 * strand the pair.
 */
class RepeatedToolCallDetector {
	/** The current call's block, waiting to be judged at its end or the next start. */
	#pending: AssistantMessage["content"][number] | undefined;
	#index: number | undefined;
	#args = "";
	#last = "";
	#run = 0;
	/** Turns off when arguments arrive for an earlier call. Interleaved calls are incomplete when judged. */
	#armed = true;
	/** True once this attempt already ended a call Cursor executed server-side. */
	#cursorExec = false;

	get seenCursorExec(): boolean {
		return this.#cursorExec;
	}

	/** The judged call's comparison key, built from its name and full arguments. A call that is
	 *  still streaming arguments, or one Cursor already ran (cutting it strands its buffered
	 *  result), does not count. */
	#key(block: AssistantMessage["content"][number] | undefined, ended: boolean): string {
		if (block?.type !== "toolCall" || isCursorExecResolved(block)) return "";
		if (this.#args) return `${block.name}\0${this.#args}`;
		// Anthropic-style calls stream no arguments; an ended call carries the parsed arguments
		// on the block. Object arguments compare equal to the same arguments streamed as a
		// delta only for keys plain JSON orders the same.
		return ended ? `${block.name}\0${JSON.stringify(block.arguments)}` : "";
	}

	/** Counts one judged call. An empty key (exempt or still-open call) breaks the run. */
	#judge(block: AssistantMessage["content"][number] | undefined, ended: boolean): void {
		const key = this.#key(block, ended);
		this.#run = key !== "" && key === this.#last ? this.#run + 1 : 1;
		this.#last = key;
	}

	push(event: AssistantMessageEvent): string | null {
		if (!this.#armed) return null;
		if (event.type === "toolcall_delta") {
			if (event.contentIndex === this.#index) this.#args += event.delta;
			else this.#armed = false;
			return null;
		}
		if (event.type === "toolcall_start") {
			if (this.#pending !== undefined) this.#judge(this.#pending, false);
			this.#pending = event.partial.content[event.contentIndex];
			this.#index = event.contentIndex;
			this.#args = "";
			return this.#run >= TOOL_CALL_REPEAT_LIMIT ? `${this.#run} identical tool calls in a row` : null;
		}
		if (event.type === "toolcall_end") {
			// Calls Cursor already ran are not counted, because cutting one strands its result.
			if (isCursorExecResolved(event.toolCall)) this.#cursorExec = true;
			this.#pending = undefined;
			this.#judge(event.toolCall, true);
			return this.#run >= TOOL_CALL_REPEAT_LIMIT ? `${this.#run} identical tool calls in a row` : null;
		}
		return null;
	}
}

/** Loop-guard settings for one request. */
interface GuardConfig {
	/** Run the near-duplicate and progress-lexicon heuristics, not only exact cycles. */
	semantic: boolean;
	/** Watch visible assistant text as well as native thinking. */
	checkText: boolean;
	/** Cut a Gemini planning-header runaway on the first attempt. */
	headerRunaway: boolean;
}

/** Where a guarded attempt stopped making progress. */
interface LoopCut {
	/** The loop's shape, for logs and the error message. */
	detail: string;
	/** What the looping channel produced before the loop began. */
	progress: string;
	/** The loop ran in native thinking rather than visible text. */
	inThinking: boolean;
	/** What the continuation tells the model, after its progress. */
	notice: string;
	/** The provider's latest snapshot of the attempt. */
	snapshot: AssistantMessage | undefined;
	/** Wall-clock time of the attempt's first delta. */
	firstDeltaAt: number | undefined;
}

/** A cut attempt, as its continuation's message carries it. */
interface CutAttempt {
	/** The attempt's loop error: its spend and timing. */
	failed: AssistantMessage;
	/** Reasoning from before the loop; leads the continuation's reply. */
	reasoning: ThinkingContent | undefined;
}

/**
 * Run a request under the loop guard at the model's {@link loopGuardLevel};
 * `off` dispatches unwrapped. Each attempt gets its own abort signal, so a
 * detected loop tears down only that upstream. The first loop is cut and the
 * turn continues: `dispatch` runs again with the same options on
 * {@link continuationContext}, which only appends to `context`, and its events
 * stream on behind a restart `start`. A loop in the continuation ends the stream with the empty stall
 * error.
 */
export function withThinkingLoopGuard<
	O extends { signal?: AbortSignal; loopGuard?: StreamOptions["loopGuard"] } | undefined,
>(
	model: Model<Api>,
	context: Context,
	options: O,
	dispatch: (context: Context, options: O) => AssistantMessageEventStream,
): AssistantMessageEventStream {
	const level = loopGuardLevel(model, options);
	if (level === "off") return dispatch(context, options);
	const config: GuardConfig = {
		semantic: level === "semantic",
		checkText: options?.loopGuard?.checkAssistantContent !== false,
		headerRunaway: options?.loopGuard?.toolCallReminder !== false && model.identity.class === "gemini",
	};
	const caller = options?.signal;
	const launch = (attemptContext: Context, attemptOptions: O) => {
		const controller = new AbortController();
		const signal = caller ? AbortSignal.any([caller, controller.signal]) : controller.signal;
		return { controller, events: dispatch(attemptContext, { ...attemptOptions, signal } as O) };
	};
	const outer = new AssistantMessageEventStream();
	// Dispatched synchronously: a request that fails to build still throws to the caller.
	const first = launch(context, options);
	void (async () => {
		try {
			const cut = await pumpAttempt(first.events, outer, config);
			if (!cut) return;
			const prior = abandon(first.controller, model, cut);
			if (caller?.aborted) {
				outer.push({ type: "error", reason: "error", error: prior.failed });
				return;
			}
			logger.warn("Loop guard cut the reply; continuing from the progress before it.", {
				model: model.id,
				provider: model.provider,
				detail: cut.detail,
			});
			const next = launch(continuationContext(model, context, cut), options);
			const again = await pumpAttempt(next.events, outer, config, prior);
			if (!again) return;
			logger.warn("Loop detected again after continuing; failing the stream for retry.", {
				model: model.id,
				provider: model.provider,
				detail: again.detail,
			});
			outer.push({
				type: "error",
				reason: "error",
				error: foldCut(abandon(next.controller, model, again).failed, prior),
			});
		} catch (err) {
			if (!outer.done) outer.fail(err);
		}
	})();
	return outer;
}

/**
 * Forward one attempt's events to `outer` until it ends or loops. A loop is
 * returned, never forwarded. A continuation's events (`prior` set) are shifted
 * behind the cut attempt by {@link behindCut}, so `outer` reads as one message.
 */
async function pumpAttempt(
	inner: AssistantMessageEventStream,
	outer: AssistantMessageEventStream,
	config: GuardConfig,
	prior?: CutAttempt,
): Promise<LoopCut | undefined> {
	const thinkingDetector = new ThinkingLoopDetector(config.semantic);
	const textDetector = new ThinkingLoopDetector(config.semantic);
	// A continuation is already the reminder: tripping again would only restart a long reasoning pass.
	const headerDetector = config.headerRunaway && !prior ? new GeminiHeaderRunDetector() : undefined;
	const toolCallDetector = new RepeatedToolCallDetector();
	let thinkingArmed = true;
	let textArmed = config.checkText;
	let textStarted = false;
	// What each detector was fed; its `loopStart` indexes into it.
	let thinking = "";
	let text = "";
	// The provider's latest snapshot of this attempt, and when (wall clock,
	// like its `timestamp`) its first delta arrived: the guard reports the
	// attempt that tripped, not the wrapper's lifetime around retries. The
	// attempt's start is kept as a value: providers that retry may reset
	// the same output object's `timestamp` in place.
	let snapshot: AssistantMessage | undefined;
	let attemptStart: number | undefined;
	let firstDeltaAt: number | undefined;
	for await (const event of inner) {
		const next = "partial" in event ? event.partial : event.type === "done" ? event.message : undefined;
		if (next) {
			if (next.timestamp !== attemptStart) {
				attemptStart = next.timestamp;
				firstDeltaAt = undefined;
			}
			snapshot = next;
		}
		if (
			firstDeltaAt === undefined &&
			(event.type === "text_delta" || event.type === "thinking_delta" || event.type === "toolcall_delta")
		) {
			firstDeltaAt = Date.now();
		}
		if (event.type === "error" && AIError.is(event.error.errorId, AIError.Flag.ThinkingLoop)) {
			// The provider stopped a repetition itself; where it began is unknown, so nothing carries over.
			const detail = event.error.errorMessage ?? "provider reported a repetition stop";
			const notice = prompt.render(continuationPrompt, { progress: false });
			return { detail, progress: "", inThinking: true, notice, snapshot: event.error, firstDeltaAt };
		}
		if (headerDetector) {
			// Leaving the reasoning channel ends a run of titled thoughts.
			if (event.type === "thinking_start" || event.type === "text_start" || event.type === "toolcall_start") {
				headerDetector.reset();
			} else if (event.type === "thinking_delta" && !textStarted && headerDetector.push(event.delta)) {
				const count = headerDetector.count;
				const progress = `${thinking}${event.delta}`.trimEnd();
				return {
					detail: `${count} consecutive planning headers without a tool call`,
					progress,
					inThinking: true,
					notice: prompt.render(planningPrompt, { count, progress: progress !== "" }),
					snapshot,
					firstDeltaAt,
				};
			}
		}
		let detail: string | null = null;
		let inThinking = true;
		if (event.type === "thinking_delta") {
			// Re-arm after thinking_end / toolcall_start unless visible answer
			// text has already latched the detector off. Grok/xAI Responses can
			// keep reasoning after the first toolcall_start; those deltas still
			// count as stream progress while the TUI sits on a streamed preview.
			if (!textStarted) {
				thinkingArmed = true;
				thinking += event.delta;
				detail = thinkingDetector.push(event.delta);
			}
		} else if (event.type === "thinking_end") {
			if (thinkingArmed) {
				detail = thinkingDetector.flush();
			}
		} else if (event.type === "text_start") {
			// Responses emits this as soon as an empty message item is added.
			// No visible answer text yet — do not latch the thinking detector.
		} else if (event.type === "text_delta") {
			if (event.delta.length > 0) {
				thinkingArmed = false;
				textStarted = true;
			}
			if (textArmed) {
				text += event.delta;
				detail = textDetector.push(event.delta);
				inThinking = false;
			}
		} else if (event.type === "toolcall_start" || event.type === "toolcall_delta" || event.type === "toolcall_end") {
			textArmed = false;
			detail = toolCallDetector.push(event);
			inThinking = false;
		} else if (event.type === "done") {
			if (thinkingArmed) {
				detail = thinkingDetector.flush();
			}
			if (!detail && textArmed) {
				detail = textDetector.flush();
				inThinking = false;
			}
		}
		if (detail && !(detail.endsWith("identical tool calls in a row") && toolCallDetector.seenCursorExec)) {
			// A tool-call flood repeats none of what the model wrote; unlike a prose loop, all of it
			// stays useful. Keep the full answer text, or the full reasoning when there is no text,
			// unless a thinking/text detector set the cut point too.
			const toolCallCut = detail.endsWith("identical tool calls in a row");
			const progress = toolCallCut
				? (text.trimEnd() || thinking.trimEnd()).trimEnd()
				: (inThinking
						? thinking.slice(0, thinkingDetector.loopStart)
						: text.slice(0, textDetector.loopStart)
					).trimEnd();
			const notice = prompt.render(continuationPrompt, { progress: progress !== "" });
			return {
				detail,
				progress,
				// With no answer text, the kept progress is reasoning and must survive abandon().
				inThinking: toolCallCut ? text.trimEnd() === "" : inThinking,
				notice,
				snapshot,
				firstDeltaAt,
			};
		}
		outer.push(prior ? behindCut(event, prior) : event);
		if (outer.done) return undefined;
	}
	if (!outer.done) {
		const result = await inner.result();
		outer.end(prior ? foldCut(result, prior) : result);
	}
	return undefined;
}

/** Abort a looping attempt, keeping its loop error and the reasoning before the loop. */
function abandon(controller: AbortController, model: Model<Api>, cut: LoopCut): CutAttempt {
	// Built before the abort: the provider keeps mutating its output while it tears down.
	const failed = buildThinkingLoopError(model, cut.detail, cut.snapshot, cut.firstDeltaAt);
	controller.abort(AIError.attach(new Error(THINKING_LOOP_ERROR_MARKER), AIError.create(AIError.Flag.ThinkingLoop)));
	if (!cut.inThinking || !cut.progress) return { failed, reasoning: undefined };
	const summary = cut.snapshot?.content.find((block): block is ThinkingContent => block.type === "thinking")?.summary;
	return {
		failed,
		reasoning: { type: "thinking", thinking: cut.progress, ...(summary !== undefined && { summary }) },
	};
}

/**
 * The cut attempt's request, continued: its progress before the loop as the
 * model's own reply (plain text replays on every provider), then a notice to
 * act on it now instead of deliberating again.
 */
function continuationContext(model: Model<Api>, context: Context, cut: LoopCut): Context {
	const timestamp = Date.now();
	const messages = [...context.messages];
	if (cut.progress) {
		messages.push({
			role: "assistant",
			content: [{ type: "text", text: cut.progress }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: zeroUsage(),
			stopReason: "stop",
			timestamp,
		});
	}
	messages.push({ role: "user", content: cut.notice, attribution: "agent", timestamp });
	return { ...context, messages };
}

/**
 * A continuation's event as part of the whole turn: block indices shifted past
 * the kept reasoning, snapshots led by it, terminals folded by {@link foldCut}.
 */
function behindCut(event: AssistantMessageEvent, prior: CutAttempt): AssistantMessageEvent {
	const { reasoning } = prior;
	switch (event.type) {
		case "done":
			return { ...event, message: foldCut(event.message, prior) };
		case "error":
			return { ...event, error: foldCut(event.error, prior) };
		case "start":
			return reasoning ? { ...event, partial: ledBy(reasoning, event.partial) } : event;
		default:
			return reasoning
				? { ...event, contentIndex: event.contentIndex + 1, partial: ledBy(reasoning, event.partial) }
				: event;
	}
}

function ledBy(reasoning: ThinkingContent, message: AssistantMessage): AssistantMessage {
	return { ...message, content: [reasoning, ...message.content] };
}

/**
 * A continuation's message as the whole turn: the cut attempt's spend added,
 * timed from the cut attempt's start, and led by its kept reasoning. An error
 * keeps only its own content: retry classifiers read an empty error as
 * replay-safe.
 */
function foldCut(message: AssistantMessage, prior: CutAttempt): AssistantMessage {
	const { failed, reasoning } = prior;
	const end = message.duration === undefined ? undefined : message.timestamp + message.duration;
	return {
		...message,
		content: reasoning && message.stopReason !== "error" ? [reasoning, ...message.content] : message.content,
		usage: addUsage(failed.usage, message.usage),
		timestamp: failed.timestamp,
		...(failed.ttft !== undefined && { ttft: failed.ttft }),
		...(end !== undefined && { duration: end - failed.timestamp }),
	};
}

/**
 * Spend of two requests billed as one turn. Counters and charges add; reported
 * state (context size) and per-request breakdowns follow `b`.
 */
function addUsage(a: Usage, b: Usage): Usage {
	const reasoningTokens = addOptional(a.reasoningTokens, b.reasoningTokens);
	const premiumRequests = addOptional(a.premiumRequests, b.premiumRequests);
	return {
		...b,
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		totalTokens: a.totalTokens + b.totalTokens,
		cost: {
			input: a.cost.input + b.cost.input,
			output: a.cost.output + b.cost.output,
			cacheRead: a.cost.cacheRead + b.cost.cacheRead,
			cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
			total: a.cost.total + b.cost.total,
		},
		...(reasoningTokens !== undefined && { reasoningTokens }),
		...(premiumRequests !== undefined && { premiumRequests }),
		...(a.aiu && { aiu: { nano: a.aiu.nano + (b.aiu?.nano ?? 0) } }),
	};
}

/** Sum of two optional counters; unknown only when both are. */
function addOptional(a: number | undefined, b: number | undefined): number | undefined {
	return a === undefined ? b : b === undefined ? a : a + b;
}

function zeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/**
 * The loop-abort error for one attempt. It keeps what the provider had
 * reported for that attempt when the guard tripped (usage so far, start time,
 * response id, and timing a finished snapshot already carries); otherwise
 * duration and time to first delta run from the attempt's own start, since
 * the provider's timers stop with the abort.
 */
function buildThinkingLoopError(
	model: Model<Api>,
	detail: string,
	snapshot: AssistantMessage | undefined,
	firstDeltaAt: number | undefined,
): AssistantMessage {
	const now = Date.now();
	const duration = snapshot ? (snapshot.duration ?? now - snapshot.timestamp) : undefined;
	const ttft =
		snapshot?.ttft ??
		(snapshot && firstDeltaAt !== undefined ? Math.max(0, firstDeltaAt - snapshot.timestamp) : undefined);
	return {
		role: "assistant",
		// Empty content is load-bearing: loop-guard output is replay garbage, even
		// when it arrived as assistant text instead of native thinking. Keeping it
		// would persist the failed attempt before AgentSession retries.
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		// Cloned: the provider keeps mutating its output while it tears down.
		usage: snapshot?.usage ? structuredClone(snapshot.usage) : zeroUsage(),
		stopReason: "error",
		// "stream stall" makes the transport/session retry classifiers treat this
		// as a transient (retryable) failure with no bespoke rule.
		errorMessage: `${THINKING_LOOP_ERROR_MARKER}: the model repeated near-identical content (${detail}). Treating as a stream stall and retrying.`,
		errorId: AIError.create(AIError.Flag.ThinkingLoop),
		...(snapshot?.responseId && { responseId: snapshot.responseId }),
		...(duration !== undefined && { duration }),
		...(ttft !== undefined && { ttft }),
		timestamp: snapshot?.timestamp ?? now,
	};
}

/** Reused Z-array scratch; scans are synchronous, so one buffer suffices. */
const exactZ = new Uint16Array(EXACT_MAX_UNIT + 1);

/**
 * Detect an exact cycle at the text suffix: its unit, whole repeats, and the
 * length of the periodic run (where repetition began, partial unit included).
 * A Z-array over the reversed tail
 * finds every possible suffix period in linear time without substring churn.
 * The reversal is virtual (indexed from the end) and only `z[1..maxUnit]` is
 * computed — the period check reads nothing past it, and each `z[i]` reads
 * only `z[i - left]` with `i - left < i`, which is already filled. Short
 * cycles retain the original 180-character/four-repeat sensitivity; long
 * cycles and short ones spanning a line break require at least three repeats
 * and 1024 repeated characters.
 *
 * A unit carrying a letter or an emoji matches at those thresholds. A unit with
 * neither, such as the `?!?!` run a stuck model emits, matches only once it has
 * repeated for {@link EXACT_PUNCTUATION_MIN_REPEATED_CHARS} characters, and never
 * when it holds only digits and whitespace: padding, indentation and zero-filled
 * hexdumps or literals are ordinary output at any length.
 */
function detectExactSuffixCycle(text: string): [unit: string, count: number, run: number] | null {
	const n = text.length;
	if (n < EXACT_SHORT_MIN_REPEATED_CHARS) return null;
	const maxUnit = Math.min(EXACT_MAX_UNIT, Math.floor(n / 3));
	// Every match requires `z[len] >= min(EXACT_SHORT_MIN_REPEATED_CHARS - EXACT_SHORT_MAX_UNIT,
	// 2 * (EXACT_SHORT_MAX_UNIT + 1))` = 120, so the last 32 chars must recur at `n - 32 - len`
	// for some `len` in `[2, maxUnit]`. Forward `indexOf` from `needleEnd - maxUnit` scans at
	// most `maxUnit` chars in native SIMD and rejects non-repeating tails while preserving the
	// O(n) Z-array fallback for repeating/whitespace tails.
	const needleLen = 32;
	const needleEnd = n - needleLen;
	const hit = text.indexOf(text.slice(needleEnd), needleEnd - maxUnit);
	if (hit === -1 || hit > needleEnd - 2) return null;

	const last = n - 1;
	const z = exactZ;
	let left = 0;
	let right = 0;
	for (let i = 1; i <= maxUnit; i++) {
		let zi = i <= right ? Math.min(right - i + 1, z[i - left]) : 0;
		while (i + zi < n && text.charCodeAt(last - zi) === text.charCodeAt(last - i - zi)) zi++;
		z[i] = zi;
		if (zi > 0 && i + zi - 1 > right) {
			left = i;
			right = i + zi - 1;
		}
	}

	for (let len = 2; len <= maxUnit; len++) {
		const count = 1 + Math.floor(z[len] / len);
		const minCount = len <= EXACT_SHORT_MAX_UNIT ? 4 : 3;
		if (count < minCount) continue;
		const unit = text.slice(-len);
		if (/\p{L}|\p{Extended_Pictographic}/u.test(unit)) {
			// `unit` is one whole period, so it holds a newline iff the cycle does.
			const minChars =
				len <= EXACT_SHORT_MAX_UNIT && !unit.includes("\n")
					? EXACT_SHORT_MIN_REPEATED_CHARS
					: EXACT_LONG_MIN_REPEATED_CHARS;
			if (len * count >= minChars) return [unit, count, len + z[len]];
			continue;
		}
		if (/^[\p{N}\s]*$/u.test(unit)) continue;
		if (len * count >= EXACT_PUNCTUATION_MIN_REPEATED_CHARS) return [unit, count, len + z[len]];
	}
	return null;
}

/** Structured answer content: a segment whose text is mostly JSON key/value fields
 *  (a record, or a fragment of one cut mid-line), or whose non-blank lines are mostly
 *  markdown table rows. A table row leads with a pipe: prose that merely contains two
 *  pipes (a union type such as `A | B`, a shell pipeline such as `cat f | grep x`) is
 *  reasoning and must still trip. Bullet and numbered lists are not structured here. */
function isStructuredSegment(segment: string): boolean {
	const masked = segment.replace(JSON_STRING_TAIL, '""').replace(JSON_STRING_LEAD, '""').replace(JSON_STRING, '""');
	let fields = 0;
	let fieldChars = 0;
	for (const match of masked.matchAll(JSON_FIELD)) {
		fields++;
		fieldChars += match[0].length;
	}
	if (fields >= JSON_MIN_FIELDS && fieldChars >= masked.trim().length * JSON_MIN_FIELD_SHARE) return true;
	const lines = segment.split("\n").filter(line => line.trim() !== "");
	if (lines.length < TABLE_MIN_LINES) return false;
	// A table row leads with a pipe (GFM). A line that only contains two pipes is prose —
	// a union type or a shell pipeline — and counts as reasoning, not as a table row.
	const tableRows = lines.filter(
		line => /^\s*\|/.test(line) && (line.match(/\|/g)?.length ?? 0) >= TABLE_ROW_MIN_PIPES,
	).length;
	return tableRows >= lines.length * TABLE_ROW_MIN_SHARE;
}

/** One segment token: group 1 is a run of a script written without spaces
 *  between words (Han, kana, Thai, Lao, Khmer, Myanmar, plus the katakana
 *  prolonged-sound mark); otherwise a letter/mark/digit run in any other
 *  script. The second branch excludes the first's scripts so `tool调用` splits
 *  in two. */
const SEGMENT_TOKEN =
	/([\p{sc=Han}\p{sc=Hira}\p{sc=Kana}\p{sc=Thai}\p{sc=Laoo}\p{sc=Khmr}\p{sc=Mymr}\u30FC]+)|[[\p{L}\p{M}\p{N}]--[\p{sc=Han}\p{sc=Hira}\p{sc=Kana}\p{sc=Thai}\p{sc=Laoo}\p{sc=Khmr}\p{sc=Mymr}\u30FC]]+/gv;

/**
 * Lowercase and tokenize prose plus code/path payloads into space-joined
 * words, dropping pure numbers. Space-delimited scripts split on word
 * boundaries; runs of unspaced scripts (CJK, Thai, …) become overlapping
 * character bigrams, the word-sized unit the novelty and trigram signals
 * compare, so text in those scripts is measured rather than discarded
 * (issue #20096).
 */
function normalizeSegment(segment: string): string {
	const tokens: string[] = [];
	for (const [token, unspaced] of segment.toLowerCase().matchAll(SEGMENT_TOKEN)) {
		if (unspaced) {
			const chars = Array.from(unspaced);
			if (chars.length === 1) tokens.push(unspaced);
			for (let i = 1; i < chars.length; i++) tokens.push(chars[i - 1] + chars[i]);
		} else if (/\p{L}/u.test(token)) {
			tokens.push(token);
		}
	}
	return tokens.join(" ");
}

/** Word-trigram shingle set of a normalized segment. */
function trigramShingles(normalized: string): Set<string> {
	const words = normalized.split(" ").filter(Boolean);
	if (words.length < 3) return new Set(words.length > 0 ? [words.join(" ")] : []);
	const shingles = new Set<string>();
	for (let i = 0; i + 3 <= words.length; i++) {
		shingles.add(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
	}
	return shingles;
}

function jaccard(a: Set<string>, b: Set<string>): number {
	if (a.size === 0 || b.size === 0) return 0;
	const [small, large] = a.size < b.size ? [a, b] : [b, a];
	let intersection = 0;
	for (const x of small) {
		if (large.has(x)) intersection++;
	}
	const union = a.size + b.size - intersection;
	return union === 0 ? 0 : intersection / union;
}
