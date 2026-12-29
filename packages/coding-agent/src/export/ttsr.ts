/**
 * Time Traveling Stream Rules (TTSR) Manager
 *
 * Manages rules that get injected mid-stream when their condition pattern matches
 * the agent's output. When a match occurs, the stream is aborted, the rule is
 * injected as a system reminder, and the request is retried.
 *
 * Judged rules (`question`) never match mid-stream: the session asks the judge
 * model about each completed output ({@link TtsrManager.judgedCandidates}) and
 * delivers a yes as a non-interrupting warning. Gate rules (`gate: before`) are
 * judged, or probed by their `command`, on each tool call before it runs
 * ({@link TtsrManager.gateCandidates}); a yes refuses the call.
 */
import * as path from "node:path";
import type { Judge, JudgeOptions, NoulQuestion } from "@oh-my-pi/pi-ai";
import { AstMatchStrictness, astMatch, truncateToTokens, wasmGrammarFor } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import { countCapturingGroups, type LinearRegExp, type RegexStream } from "@oh-my-pi/pi-utils/regex";
import { compileRuleCondition, type Rule } from "../capability/rule";
import { ensureGrammar } from "../utils/grammars";
import {
	compileRulePathGlobs,
	matchesRulePathGlob,
	mayMatchNames,
	type NameLookup,
	normalizeRulePath,
	parseToolScopeToken,
	type TtsrToolScope,
} from "./ttsr-scope";
import type { TtsrSettings } from "./ttsr-settings";

export type TtsrMatchSource = "text" | "thinking" | "tool";

/** Context about the stream content currently being checked against TTSR rules. */
export interface TtsrMatchContext {
	source: TtsrMatchSource;
	/** Tool name for tool argument deltas, e.g. "edit" or "write". */
	toolName?: string;
	/** Candidate file paths associated with the current stream chunk. */
	filePaths?: string[];
	/** Paths whose first extension names the content's language, when they are not `filePaths`. */
	languagePaths?: string[];
	/** Stable key to isolate buffering (for example a tool call ID). */
	streamKey?: string;
	/** The call also writes text to these files that the matched content does not hold. */
	partial?: boolean;
	/** Pieces of source that the matched content holds escaped: a gate's prefilter also matches each as it is. */
	texts?: readonly string[];
	/** Where one of the files is cannot be told, so it may be any file: every path glob matches. */
	unresolved?: boolean;
}

/** Options for {@link TtsrManager.checkDelta} and {@link TtsrManager.checkSnapshot}. */
export interface TtsrCheckOptions {
	/**
	 * Whether the stream is complete. Conditions without lookarounds or backreferences are exact
	 * on every check. A non-final check may defer the rest when they can match across lines,
	 * until the buffer has grown enough; a final check evaluates every condition against the
	 * whole buffer. Defaults: `false` for `checkDelta`, `true` for `checkSnapshot`.
	 */
	final?: boolean;
	/**
	 * Evaluate only the rules a non-final check skips. A rule that cannot interrupt the stream's
	 * source ({@link TtsrManager.interrupts}) reports after the output ends anyway, so it waits for
	 * the final check. Skips a stream that buffered no text: this settles a stream whose closing
	 * event never arrived, without interrupting finished output.
	 */
	deferredOnly?: boolean;
}

/** One completed assistant output (reply, reasoning, or one file of a tool call) as rules see it. */
export interface TtsrOutput {
	content: string;
	context: TtsrMatchContext;
	/** How warnings name the output, e.g. "reply" or "`edit` call on `src/a.ts`". */
	subject: string;
}

/** A judged rule eligible for one output, with its question. */
export interface JudgedCandidate {
	rule: Rule;
	question: string;
}

/** A gate rule that covers one tool call, unless its `astCondition` turns out not to match: asked its `question`, or probed by its `command`. */
export type GateCandidate = (JudgedCandidate | { rule: Rule; command: string }) & {
	/**
	 * Set while only the rule's `astCondition`, or names of the file still looked up, can tell whether it covers
	 * the call. Can take minutes to settle when the language's grammar is downloaded first. True as well when that
	 * grammar cannot be installed or loaded: the rule may cover the call, so it is not dropped.
	 */
	astMatch?: Promise<boolean>;
};

/** Yes-probability at or above which a judged rule counts as violated. */
export const JUDGED_RULE_THRESHOLD = 0.7;
/**
 * Jev tokens of output content sent per judgment. Jev rejects a judgment branch
 * past ~33k tokens (`max_tokens_exceeded`), and each branch also carries the
 * request template, the state keys, the subject and one question.
 */
export const JUDGED_CONTENT_MAX_TOKENS = 32_000;

/** Longest prefix of `text` within `maxTokens` Jev tokens, never ending on half a surrogate pair. */
export function jevPrefix(text: string, maxTokens: number): string {
	const end = truncateToTokens(text, maxTokens);
	return end === text.length ? text : text.slice(0, end);
}

/** Each candidate's yes-probability from one judge request, and whether the judge read all of the content. */
export interface RuleProbabilities {
	/** Index for index with the candidates. */
	probabilities: number[];
	/** The content passed {@link JUDGED_CONTENT_MAX_TOKENS}: the judge read only its prefix. */
	truncated: boolean;
}

/**
 * Ask every candidate's question about `output` in one request (Jev bills the
 * shared state once) and return each candidate's yes-probability. Judge
 * failures propagate to the caller.
 */
export async function judgeRuleProbabilities(
	judge: Judge,
	output: TtsrOutput,
	candidates: readonly JudgedCandidate[],
	options?: JudgeOptions,
): Promise<RuleProbabilities> {
	const questions: Record<string, NoulQuestion> = {};
	for (const [index, candidate] of candidates.entries()) {
		questions[`q${index}`] = { type: "noul", instructions: candidate.question };
	}
	const content = jevPrefix(output.content, JUDGED_CONTENT_MAX_TOKENS);
	const { answers } = await judge.judge({ state: { output: output.subject, content }, questions }, options);
	return {
		probabilities: candidates.map((_, index) => answers[`q${index}`].noul),
		truncated: content.length < output.content.length,
	};
}

/** The candidates {@link judgeRuleProbabilities} judges violated. */
export async function judgeRules(
	judge: Judge,
	output: TtsrOutput,
	candidates: readonly JudgedCandidate[],
	options?: JudgeOptions,
): Promise<Rule[]> {
	const { probabilities } = await judgeRuleProbabilities(judge, output, candidates, options);
	return candidates
		.filter((_, index) => probabilities[index] >= JUDGED_RULE_THRESHOLD)
		.map(candidate => candidate.rule);
}

interface TtsrScope {
	allowText: boolean;
	allowThinking: boolean;
	allowAnyTool: boolean;
	toolScopes: TtsrToolScope[];
}

interface TtsrEntry {
	rule: Rule;
	conditions: LinearRegExp[];
	/** Incremental-matching traits of `conditions`, index for index. */
	conditionTraits: ConditionTraits[];
	/** ast-grep pattern strings; matched only against edit/write tool snapshots. */
	astConditions: string[];
	/** Judge question; set → conditions only prefilter completed output, never stream matches. */
	question?: string;
	/** `gate: before`: `question` is judged on each in-scope tool call before it runs, never after output. */
	gate: boolean;
	/** `gate: before` probe run instead of judging `question`; set only on gates with a condition. */
	command?: string;
	scope: TtsrScope;
	globalPathGlobs?: Bun.Glob[];
}

/** Tracks when a rule was last injected (for repeat gating). */
interface InjectionRecord {
	/** Message count (turn index) when the rule was last injected. */
	lastInjectedAt: number;
}

const DEFAULT_SETTINGS: TtsrSettings = {
	enabled: true,
	judge: "auto",
	contextMode: "discard",
	interruptMode: "always",
	repeatMode: "once",
	repeatGap: 10,
	builtinRules: true,
	disabledRules: [],
};

/**
 * Fixed TTSR settings (omitted fields take the defaults), or a getter the manager reads on every
 * check so live setting changes apply immediately.
 */
export type TtsrSettingsSource = Partial<TtsrSettings> | (() => TtsrSettings);

const DEFAULT_SCOPE: TtsrScope = {
	allowText: true,
	allowThinking: false,
	allowAnyTool: true,
	toolScopes: [],
};

/**
 * How a condition can be evaluated against a growing buffer without rescanning
 * all of it. Lines here end at `\n` only: `.` never matches it and `^`/`$` with
 * `m` treat it as a boundary, so a line followed by `\n` never changes again.
 */
interface ConditionTraits {
	/**
	 * Matching a suffix that starts at a line start finds exactly the whole-buffer
	 * matches that start in it: no sticky flag, lookbehind, or input-start `^`.
	 */
	sliceSafe: boolean;
	/** Slice-safe, and nothing in it can match `\n`, so no match leaves its line. */
	lineLocal: boolean;
	/** Appending text never removes a match: no `$`, `\b`, `\B`, or negative lookahead. */
	monotonic: boolean;
}

/** Traits for syntax the analysis does not model: whole-buffer scans only. */
const OPAQUE_CONDITION: ConditionTraits = { sliceSafe: false, lineLocal: false, monotonic: false };

/** Escape value: a class including `\n` (`\s`, `\W`, `\D`). */
const ESCAPE_ANY_LINE_BREAK = -1;
/** Escape value: never matches `\n` (`\S`, `\w`, `\d`, backreferences). */
const ESCAPE_NO_LINE_BREAK = -2;
/** Escape value: `\b` or `\B` outside a class. */
const ESCAPE_BOUNDARY = -3;

interface RegexEscape {
	/** Code unit the escape matches, or an `ESCAPE_*` kind. */
	value: number;
	/** Index just past the escape. */
	next: number;
}

function isDecimalDigit(code: number): boolean {
	return code >= 0x30 && code <= 0x39;
}

function readHexEscape(source: string, start: number, digits: number, literal: number): RegexEscape {
	const hex = source.slice(start, start + digits);
	return hex.length === digits && /^[0-9a-f]+$/i.test(hex)
		? { value: Number.parseInt(hex, 16), next: start + digits }
		: { value: literal, next: start };
}

/** `\` followed by a digit at `start`: a backreference, or (Annex B) a legacy octal or literal digit. */
function readDecimalEscape(source: string, start: number, groupCount: number, inClass: boolean): RegexEscape {
	if (!inClass && source[start] !== "0") {
		let end = start;
		while (end < source.length && isDecimalDigit(source.charCodeAt(end))) end++;
		if (Number(source.slice(start, end)) <= groupCount) return { value: ESCAPE_NO_LINE_BREAK, next: end };
	}
	let value = 0;
	let next = start;
	while (next - start < 3 && next < source.length) {
		const digit = source.charCodeAt(next) - 0x30;
		if (digit < 0 || digit > 7 || value * 8 + digit > 0o377) break;
		value = value * 8 + digit;
		next++;
	}
	return next === start ? { value: source.charCodeAt(start), next: start + 1 } : { value, next };
}

/** Reads the escape whose backslash precedes `start` (non-unicode syntax). */
function readEscape(source: string, start: number, groupCount: number, inClass: boolean): RegexEscape {
	// A trailing backslash is invalid syntax; treat it as the most permissive escape.
	if (start >= source.length) return { value: ESCAPE_ANY_LINE_BREAK, next: start };
	switch (source[start]) {
		case "s":
		case "W":
		case "D":
			return { value: ESCAPE_ANY_LINE_BREAK, next: start + 1 };
		case "S":
		case "w":
		case "d":
			return { value: ESCAPE_NO_LINE_BREAK, next: start + 1 };
		case "b":
			return { value: inClass ? 0x08 : ESCAPE_BOUNDARY, next: start + 1 };
		case "B":
			return { value: inClass ? 0x42 : ESCAPE_BOUNDARY, next: start + 1 };
		case "t":
			return { value: 0x09, next: start + 1 };
		case "n":
			return { value: 0x0a, next: start + 1 };
		case "v":
			return { value: 0x0b, next: start + 1 };
		case "f":
			return { value: 0x0c, next: start + 1 };
		case "r":
			return { value: 0x0d, next: start + 1 };
		case "x":
			return readHexEscape(source, start + 1, 2, 0x78);
		case "u":
			return readHexEscape(source, start + 1, 4, 0x75);
		case "c": {
			const code = source.charCodeAt(start + 1);
			const letter = (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
			const classControl = inClass && (isDecimalDigit(code) || code === 0x5f);
			// Without a control letter `\c` is a literal backslash; the `c` is read next.
			return letter || classControl ? { value: code % 32, next: start + 2 } : { value: 0x5c, next: start };
		}
		case "k": {
			const close = !inClass && source[start + 1] === "<" ? source.indexOf(">", start + 2) : -1;
			return close === -1 ? { value: 0x6b, next: start + 1 } : { value: ESCAPE_NO_LINE_BREAK, next: close + 1 };
		}
	}
	const code = source.charCodeAt(start);
	return isDecimalDigit(code)
		? readDecimalEscape(source, start, groupCount, inClass)
		: { value: code, next: start + 1 };
}

/** Parses a character class body starting after `[`; reports whether the class matches `\n`. */
function readClass(source: string, start: number): { matchesLineBreak: boolean; next: number } {
	let index = start;
	const negated = source[index] === "^";
	if (negated) index++;
	let includesLineBreak = false;
	while (index < source.length && source[index] !== "]") {
		const low =
			source[index] === "\\"
				? readEscape(source, index + 1, 0, true)
				: { value: source.charCodeAt(index), next: index + 1 };
		index = low.next;
		if (source[index] === "-" && index + 1 < source.length && source[index + 1] !== "]") {
			index++;
			const high =
				source[index] === "\\"
					? readEscape(source, index + 1, 0, true)
					: { value: source.charCodeAt(index), next: index + 1 };
			index = high.next;
			if (low.value >= 0 && high.value >= 0) {
				if (low.value <= 0x0a && high.value >= 0x0a) includesLineBreak = true;
				continue;
			}
			// A class escape at either end makes the `-` literal.
			if (high.value === ESCAPE_ANY_LINE_BREAK || high.value === 0x0a) includesLineBreak = true;
		}
		if (low.value === ESCAPE_ANY_LINE_BREAK || low.value === 0x0a) includesLineBreak = true;
	}
	return { matchesLineBreak: negated !== includesLineBreak, next: index + 1 };
}

/** Classifies a compiled condition for incremental matching; unmodeled syntax stays opaque. */
function analyzeCondition(condition: RegExp): ConditionTraits {
	if (condition.unicode || condition.unicodeSets) return OPAQUE_CONDITION;
	const { source } = condition;
	const groupCount = countCapturingGroups(source);
	let sliceSafe = !condition.sticky;
	let crossesLines = false;
	let monotonic = true;
	let index = 0;
	while (index < source.length) {
		const char = source[index];
		if (char === "\\") {
			const escape = readEscape(source, index + 1, groupCount, false);
			if (escape.value === ESCAPE_ANY_LINE_BREAK || escape.value === 0x0a) crossesLines = true;
			else if (escape.value === ESCAPE_BOUNDARY) monotonic = false;
			index = escape.next;
			continue;
		}
		if (char === "[") {
			const charClass = readClass(source, index + 1);
			if (charClass.matchesLineBreak) crossesLines = true;
			index = charClass.next;
			continue;
		}
		if (char === "(" && source[index + 1] === "?") {
			const kind = source[index + 2];
			const lookbehind = kind === "<" && (source[index + 3] === "=" || source[index + 3] === "!");
			if (lookbehind) sliceSafe = false;
			else if (kind === "!") monotonic = false;
			else if (kind !== ":" && kind !== "=" && kind !== "<") return OPAQUE_CONDITION;
			index += lookbehind ? 4 : 3;
			continue;
		}
		if (char === "." && condition.dotAll) crossesLines = true;
		else if (char === "^" && !condition.multiline) sliceSafe = false;
		else if (char === "$") monotonic = false;
		else if (char === "\n") crossesLines = true;
		index++;
	}
	return { sliceSafe, lineLocal: sliceSafe && !crossesLines, monotonic };
}

/** A condition's progress through one stream buffer. */
interface ConditionScan {
	/** Buffer length at the last line-region scan, or -1 before the first. */
	scannedTo: number;
	/** Start of the line holding `scannedTo`; the next region scan starts there. */
	lineStart: number;
	/**
	 * Result at `scannedTo`, or `false` while a region rescan is deferred; `false` is exact only for
	 * line-local conditions scanned at the current length or after a full scan at that length.
	 */
	matched: boolean;
	/** A match appending can no longer remove. */
	settled: boolean;
	/** Buffer length at the last whole-buffer scan of the current text, or -1. */
	fullScannedTo: number;
	/** Buffer length at the last whole-buffer scan, kept across rewrites to pace rescans; -1 before the first. */
	paceFrom: number;
}

/**
 * A cross-line condition rescans the whole buffer once it has grown by this fraction since its
 * last full scan; any condition rescans a long region (an unterminated line) at the same pace.
 */
const FULL_RESCAN_GROWTH = 0.25;
/** Buffers and regions up to this length are cheap enough to rescan whole on every check. */
const FULL_RESCAN_ALWAYS_BELOW = 4096;
/** Characters of surrounding context and matched text retained in an interrupt excerpt. */
const EXCERPT_CONTEXT = 60;
const EXCERPT_MATCH_MAX = 120;

/** One bounded line of text around a regex match, with whitespace runs collapsed. */
function matchExcerpt(text: string, index: number, length: number): string {
	const matchEnd = index + Math.min(length, EXCERPT_MATCH_MAX);
	const start = Math.max(0, index - EXCERPT_CONTEXT);
	const end = Math.min(text.length, matchEnd + EXCERPT_CONTEXT);
	const body = text.slice(start, end).replace(/\s+/g, " ").trim();
	return `${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`;
}

/**
 * One stream's accumulated text and how far each condition has scanned it.
 *
 * Each condition runs as a {@link RegexStream} fed every delta, so a check
 * costs the delta alone. Without lookarounds or backreferences the stream's
 * answer is exact; otherwise its "no" is final and its "yes" is confirmed by
 * scanning with the condition itself, paced as follows.
 *
 * Scans: line-local conditions scan only from the start of the line
 * holding the previous end; cross-line conditions scan that region too (a match
 * there is a whole-buffer match) and rescan the whole buffer geometrically, or
 * on a final check. A long region — a line that never ends, like raw
 * tool-argument JSON whose newlines are escaped — is rescanned geometrically
 * too, so a non-final check may report its matches late. Deltas stay in
 * `#parts` until a scan needs the text.
 */
class StreamBuffer {
	readonly #scans = new Map<RegExp, ConditionScan>();
	readonly #streams = new Map<LinearRegExp, RegexStream>();
	readonly excerpts = new Map<string, string | undefined>();
	#parts: string[] = [];
	#joined = "";
	#length = 0;
	/** Start of the last, unterminated line. */
	#lineStart = 0;
	/** Text of the last, unterminated line. */
	#tail = "";
	/** Length before the latest update; conditions scanned at this length next scan `#region`. */
	#previousLength = 0;
	/** Start of the line that held the end before the latest update. */
	#regionStart = 0;
	/** Text from `#regionStart` to the end. */
	#region = "";

	append(delta: string): void {
		if (delta.length > 0) {
			this.#parts.push(delta);
			for (const stream of this.#streams.values()) stream.push(delta);
		}
		this.#advance(delta);
	}

	/** Replace the text; a snapshot that extends the current text keeps scan progress. */
	replace(snapshot: string): void {
		const current = this.#text();
		if (snapshot === current || snapshot.startsWith(current)) {
			const extension = snapshot.slice(current.length);
			for (const stream of this.#streams.values()) stream.push(extension);
			this.#advance(extension);
			this.#joined = snapshot;
			return;
		}
		this.excerpts.clear();
		this.#streams.clear();
		for (const scan of this.#scans.values()) {
			scan.scannedTo = -1;
			scan.lineStart = 0;
			scan.matched = false;
			scan.settled = false;
			scan.fullScannedTo = -1;
		}
		this.#length = 0;
		this.#lineStart = 0;
		this.#tail = "";
		this.#advance(snapshot);
		this.#joined = snapshot;
	}

	/** Whether `condition` matches the text; a non-final check may defer confirming scans. */
	matches(condition: LinearRegExp, traits: ConditionTraits, final: boolean): boolean {
		const stream = this.#stream(condition);
		if (stream) {
			if (!stream.matched) return false;
			if (condition.streamsExactly) return true;
		}
		let scan = this.#scans.get(condition);
		if (!scan) {
			scan = { scannedTo: -1, lineStart: 0, matched: false, settled: false, fullScannedTo: -1, paceFrom: -1 };
			this.#scans.set(condition, scan);
		}
		if (scan.settled) return true;
		const length = this.#length;
		if (scan.scannedTo !== length) {
			if (final || this.#regionRescanDue(scan)) this.#scanRegion(condition, traits, scan);
			else scan.matched = false;
		}
		if (scan.matched || traits.lineLocal || scan.fullScannedTo === length) return scan.matched;
		const rescanDue =
			final ||
			scan.paceFrom < 0 ||
			length <= FULL_RESCAN_ALWAYS_BELOW ||
			length - scan.paceFrom >= scan.paceFrom * FULL_RESCAN_GROWTH;
		if (!rescanDue) return false;
		condition.lastIndex = 0;
		scan.matched = condition.test(this.#text());
		scan.settled = scan.matched && traits.monotonic;
		scan.fullScannedTo = length;
		scan.paceFrom = length;
		return scan.matched;
	}

	/** Bounded one-line excerpt around the first matching condition. */
	excerpt(ruleName: string, conditions: readonly LinearRegExp[]): string | undefined {
		if (this.excerpts.has(ruleName)) return this.excerpts.get(ruleName);
		const text = this.#text();
		let excerpt: string | undefined;
		for (const condition of conditions) {
			condition.lastIndex = 0;
			const match = condition.exec(text);
			if (match && match[0].length > 0) {
				excerpt = matchExcerpt(text, match.index, match[0].length);
				break;
			}
		}
		this.excerpts.set(ruleName, excerpt);
		return excerpt;
	}

	/** The condition's stream over this buffer, fed the text so far when first asked for. */
	#stream(condition: LinearRegExp): RegexStream | undefined {
		let stream = this.#streams.get(condition);
		if (!stream) {
			stream = condition.stream();
			if (!stream) return undefined;
			stream.push(this.#text());
			this.#streams.set(condition, stream);
		}
		return stream;
	}

	/** Whether a non-final check should rescan the region from the condition's last line start. */
	#regionRescanDue(scan: ConditionScan): boolean {
		if (scan.scannedTo < 0) return true;
		const region = this.#length - scan.lineStart;
		const scanned = scan.scannedTo - scan.lineStart;
		return region <= FULL_RESCAN_ALWAYS_BELOW || region - scanned >= scanned * FULL_RESCAN_GROWTH;
	}

	/** Scan from the start of the line holding the condition's last scanned end. */
	#scanRegion(condition: RegExp, traits: ConditionTraits, scan: ConditionScan): void {
		scan.matched = false;
		if (traits.sliceSafe) {
			const inSync = scan.scannedTo === this.#previousLength;
			const start = inSync ? this.#regionStart : scan.lineStart;
			const region = inSync ? this.#region : this.#text().slice(start);
			condition.lastIndex = 0;
			if (condition.test(region)) {
				scan.matched = true;
				// A line-local match starting on a line already followed by `\n` can never change.
				scan.settled = traits.monotonic || (traits.lineLocal && region.search(condition) < this.#lineStart - start);
			}
			// From offset 0 the region is the whole buffer: this was the full scan too.
			if (start === 0) {
				scan.fullScannedTo = this.#length;
				scan.paceFrom = this.#length;
			}
		}
		scan.scannedTo = this.#length;
		scan.lineStart = this.#lineStart;
	}

	#advance(delta: string): void {
		this.#previousLength = this.#length;
		this.#regionStart = this.#lineStart;
		this.#region = this.#tail + delta;
		const lastBreak = delta.lastIndexOf("\n");
		if (lastBreak === -1) {
			this.#tail = this.#region;
		} else {
			this.#lineStart = this.#length + lastBreak + 1;
			this.#tail = delta.slice(lastBreak + 1);
		}
		this.#length += delta.length;
	}

	#text(): string {
		if (this.#parts.length > 0) {
			this.#joined += this.#parts.join("");
			this.#parts.length = 0;
		}
		return this.#joined;
	}
}

export class TtsrManager {
	readonly #settingsSource: () => TtsrSettings;
	readonly #rules = new Map<string, TtsrEntry>();
	readonly #injectionRecords = new Map<string, InjectionRecord>();
	readonly #buffers = new Map<string, StreamBuffer>();
	/** Last snapshot evaluated for AST conditions, keyed by stream key, to dedupe matcher runs. */
	readonly #lastAstSnapshots = new Map<string, string>();
	#messageCount = 0;
	#canMatchText = false;
	#canMatchThinking = false;
	#hasJudgedRules = false;
	#hasGateRules = false;
	#hasJudgedGateRules = false;

	constructor(settings?: TtsrSettingsSource) {
		if (typeof settings === "function") {
			this.#settingsSource = settings;
		} else {
			const snapshot: TtsrSettings = { ...DEFAULT_SETTINGS, ...settings };
			this.#settingsSource = () => snapshot;
		}
	}

	/** Current settings; resolved per call so a live source is never cached. */
	get #settings(): TtsrSettings {
		return this.#settingsSource();
	}

	/** Check if a rule can be triggered: its own `repeatMode` frontmatter wins over the global setting. */
	#canTrigger(rule: Rule): boolean {
		const record = this.#injectionRecords.get(rule.name);
		if (!record) {
			return true;
		}

		const repeatMode = rule.repeatMode ?? this.#settings.repeatMode;
		if (repeatMode === "once") {
			return false;
		}

		// `always` is the minimal gap: eligible again once a turn ends after the turn the reminder landed in.
		// Interrupt and deferred reminders land in the turn they spawn, so that turn cannot re-fire the rule
		// and feed itself another retry or continuation.
		const repeatGap = repeatMode === "always" ? 1 : this.#settings.repeatGap;
		return this.#messageCount - record.lastInjectedAt >= repeatGap;
	}

	#compileConditions(rule: Rule): LinearRegExp[] {
		const compiled: LinearRegExp[] = [];
		for (const pattern of rule.condition ?? []) {
			try {
				compiled.push(compileRuleCondition(pattern));
			} catch (error) {
				logger.warn("TTSR condition has invalid regex pattern, skipping condition", {
					ruleName: rule.name,
					pattern,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}

		return compiled;
	}

	#buildScope(rule: Rule): TtsrScope {
		if (!rule.scope || rule.scope.length === 0) {
			return {
				allowText: DEFAULT_SCOPE.allowText,
				allowThinking: DEFAULT_SCOPE.allowThinking,
				allowAnyTool: DEFAULT_SCOPE.allowAnyTool,
				toolScopes: [...DEFAULT_SCOPE.toolScopes],
			};
		}

		const scope: TtsrScope = {
			allowText: false,
			allowThinking: false,
			allowAnyTool: false,
			toolScopes: [],
		};

		for (const rawToken of rule.scope) {
			const token = rawToken.trim();
			const normalizedToken = token.toLowerCase();
			if (token.length === 0) {
				continue;
			}

			if (normalizedToken === "text") {
				scope.allowText = true;
				continue;
			}

			if (normalizedToken === "thinking") {
				scope.allowThinking = true;
				continue;
			}

			if (normalizedToken === "tool" || normalizedToken === "toolcall") {
				scope.allowAnyTool = true;
				continue;
			}

			const toolScope = parseToolScopeToken(token);
			if (!toolScope) {
				logger.warn("TTSR scope token is invalid, skipping token", {
					ruleName: rule.name,
					token: rawToken,
				});
				continue;
			}

			if (!toolScope.toolName && !toolScope.pathGlob) {
				scope.allowAnyTool = true;
				continue;
			}

			scope.toolScopes.push(toolScope);
		}

		return scope;
	}

	#hasReachableScope(scope: TtsrScope): boolean {
		return scope.allowText || scope.allowThinking || scope.allowAnyTool || scope.toolScopes.length > 0;
	}

	#bufferKey(context: TtsrMatchContext): string {
		if (context.streamKey && context.streamKey.trim().length > 0) {
			return context.streamKey;
		}
		if (context.source !== "tool") {
			return context.source;
		}
		const toolName = context.toolName?.trim().toLowerCase();
		return toolName ? `tool:${toolName}` : "tool";
	}

	/** With `lookups`, also whether a name they may find could match. */
	#matchesGlobalPaths(entry: TtsrEntry, context: TtsrMatchContext, lookups: readonly NameLookup[] = []): boolean {
		if (!entry.globalPathGlobs || entry.globalPathGlobs.length === 0 || context.unresolved) {
			return true;
		}

		for (const glob of entry.globalPathGlobs) {
			if (matchesRulePathGlob(glob, context.filePaths)) {
				return true;
			}
		}

		return entry.rule.globs?.some(glob => glob.trim() && mayMatchNames(glob, lookups)) === true;
	}

	/** `toolAliases` (lowercase) are further names a tool scope matches besides `context.toolName`; `lookups` as above. */
	#matchesScope(
		entry: TtsrEntry,
		context: TtsrMatchContext,
		toolAliases?: readonly string[],
		lookups: readonly NameLookup[] = [],
	): boolean {
		if (context.source === "text") {
			return entry.scope.allowText;
		}

		if (context.source === "thinking") {
			return entry.scope.allowThinking;
		}

		if (entry.scope.allowAnyTool) {
			return true;
		}

		const toolName = context.toolName?.trim().toLowerCase();
		for (const toolScope of entry.scope.toolScopes) {
			if (toolScope.toolName && toolScope.toolName !== toolName && !toolAliases?.includes(toolScope.toolName)) {
				continue;
			}
			const { pathGlob, pathPattern = "" } = toolScope;
			if (
				pathGlob &&
				!context.unresolved &&
				!matchesRulePathGlob(pathGlob, context.filePaths) &&
				!mayMatchNames(pathPattern, lookups)
			) {
				continue;
			}
			return true;
		}

		return false;
	}

	/** Add a TTSR rule to be monitored. */
	addRule(rule: Rule): boolean {
		if (!this.#settings.enabled) {
			return false;
		}
		if (this.#rules.has(rule.name)) {
			return false;
		}

		const conditions = this.#compileConditions(rule);
		const astConditions = (rule.astCondition ?? []).map(pattern => pattern.trim()).filter(p => p.length > 0);
		let question = rule.question?.trim() || undefined;
		const command = rule.command?.trim() || undefined;
		const gate = rule.gate === "before";
		if (command) {
			if (!gate) {
				logger.warn("TTSR command rule is not a gate: before rule, skipping rule", { ruleName: rule.name });
				return false;
			}
			// A project-level rule ships with the checkout: running its command would execute
			// repository-supplied code with the user's privileges, unprompted.
			if (rule._source?.level === "project") {
				logger.warn(
					`TTSR rule ${rule.name} has command: but its source is not trusted (level project); the probe will not run`,
					{ ruleName: rule.name, path: rule.path },
				);
				return false;
			}
			if (conditions.length === 0 && astConditions.length === 0) {
				logger.warn("TTSR command rule has no condition, skipping rule", { ruleName: rule.name });
				return false;
			}
			if (question) {
				logger.warn("TTSR gate rule sets both command and question; the command decides", {
					ruleName: rule.name,
				});
				question = undefined;
			}
		} else if (gate && !question) {
			logger.warn("TTSR gate rule has no question or command, skipping rule", { ruleName: rule.name });
			return false;
		}
		if (conditions.length === 0 && astConditions.length === 0 && !question) {
			return false;
		}

		const scope = this.#buildScope(rule);
		if (gate) {
			// Gates judge tool calls only; with no `scope` that is every tool call.
			if (rule.scope?.length && (scope.allowText || scope.allowThinking)) {
				logger.warn("TTSR gate rule judges tool calls only, ignoring text and thinking scope", {
					ruleName: rule.name,
				});
			}
			scope.allowText = false;
			scope.allowThinking = false;
			if (rule.repeatMode || rule.interruptMode) {
				logger.warn("TTSR gate rule judges every call, ignoring repeatMode and interruptMode", {
					ruleName: rule.name,
				});
			}
		}
		if (!this.#hasReachableScope(scope)) {
			logger.warn("TTSR scope excludes all streams, skipping rule", {
				ruleName: rule.name,
				scope: rule.scope,
			});
			return false;
		}
		const globalPathGlobs = compileRulePathGlobs(rule.globs);
		this.#rules.set(rule.name, {
			rule,
			conditions,
			conditionTraits: conditions.map(analyzeCondition),
			astConditions,
			question,
			gate,
			command,
			scope,
			globalPathGlobs,
		});
		if (gate) {
			this.#hasGateRules = true;
			if (question) this.#hasJudgedGateRules = true;
		} else if (question) {
			this.#hasJudgedRules = true;
		} else {
			if (scope.allowText) this.#canMatchText = true;
			if (scope.allowThinking) this.#canMatchThinking = true;
		}

		return true;
	}

	/**
	 * Add a stream chunk to its scoped buffer and return matching rules.
	 *
	 * Buffers are isolated by source/tool key so matches don't bleed across
	 * assistant prose, thinking text, and unrelated tool argument streams.
	 * Conditions confined to one line are matched exactly on every delta;
	 * conditions that can span lines may wait for the buffer to grow until
	 * `options.final` (default `false`) asks for the whole buffer.
	 */
	checkDelta(delta: string, context: TtsrMatchContext, options?: TtsrCheckOptions): Rule[] {
		if (context.source === "text" && !this.#canMatchText) {
			return [];
		}
		if (context.source === "thinking" && !this.#canMatchThinking) {
			return [];
		}
		if (options?.deferredOnly && !this.#buffers.has(this.#bufferKey(context))) {
			return [];
		}
		const buffer = this.#streamBuffer(context);
		buffer.append(delta);
		return this.#matchBuffer(buffer, context, options?.final ?? false, options?.deferredOnly ?? false);
	}

	/**
	 * Replace the scoped buffer with a tool-provided normalized snapshot and
	 * return matching rules.
	 *
	 * Used for tools exposing `matcherDigest`: the digest is recomputed from the
	 * full (partial) arguments on every delta, so it replaces the buffer instead
	 * of being appended to it. A snapshot extending the previous one is scanned
	 * incrementally. Pass `{ final: false }` while the arguments still stream to
	 * let conditions that can span lines wait for the buffer to grow.
	 */
	checkSnapshot(snapshot: string, context: TtsrMatchContext, options?: TtsrCheckOptions): Rule[] {
		const buffer = this.#streamBuffer(context);
		buffer.replace(snapshot);
		return this.#matchBuffer(buffer, context, options?.final ?? true, options?.deferredOnly ?? false);
	}

	/**
	 * Whether `rule` interrupts output from `source`: its own `interruptMode` wins over the global
	 * setting. A rule that does not only reports the match after the output ends.
	 */
	interrupts(rule: Rule, source: TtsrMatchSource): boolean {
		switch (rule.interruptMode ?? this.#settings.interruptMode) {
			case "always":
				return true;
			case "prose-only":
				return source === "text" || source === "thinking";
			case "tool-only":
				return source === "tool";
			default:
				return false;
		}
	}

	/**
	 * Whether a non-final check of a `toolName` call's stream can match anything: some regex rule
	 * that can still trigger interrupts tool calls and is scoped to this tool (path globs aside).
	 * When none is, the call needs only its final check.
	 */
	interruptsToolStream(toolName: string): boolean {
		if (!this.#settings.enabled) {
			return false;
		}
		const tool = toolName.trim().toLowerCase();
		for (const entry of this.#rules.values()) {
			if (
				entry.question ||
				entry.gate ||
				entry.conditions.length === 0 ||
				!this.#canTrigger(entry.rule) ||
				!this.interrupts(entry.rule, "tool")
			) {
				continue;
			}
			if (
				entry.scope.allowAnyTool ||
				entry.scope.toolScopes.some(scope => !scope.toolName || scope.toolName === tool)
			) {
				return true;
			}
		}
		return false;
	}

	#streamBuffer(context: TtsrMatchContext): StreamBuffer {
		const bufferKey = this.#bufferKey(context);
		let buffer = this.#buffers.get(bufferKey);
		if (!buffer) {
			buffer = new StreamBuffer();
			this.#buffers.set(bufferKey, buffer);
		}
		return buffer;
	}

	/** Derive an ast-grep language alias from the context's paths (bare extension, e.g. "ts"), if any. */
	#deriveLang({ filePaths, languagePaths = filePaths }: TtsrMatchContext): string | undefined {
		for (const filePath of languagePaths ?? []) {
			const ext = path.extname(normalizeRulePath(filePath));
			if (ext.length > 1) {
				return ext.slice(1).toLowerCase();
			}
		}
		return undefined;
	}

	/**
	 * Evaluate ast-grep `astCondition` rules against a reconstructed tool snapshot.
	 *
	 * Only edit/write tool streams reach here (AST conditions need a language, which
	 * we infer from the file extension on the tool's path argument). The snapshot is
	 * matched in memory by the native engine (`astMatch`), so this is async and
	 * intentionally throttled: identical consecutive snapshots (the common case when
	 * only non-source arguments change between deltas) are skipped.
	 */
	async checkAstSnapshot(snapshot: string, context: TtsrMatchContext): Promise<Rule[]> {
		if (!this.#settings.enabled || context.source !== "tool") {
			return [];
		}

		const lang = this.#deriveLang(context);
		if (!lang) {
			return [];
		}

		const candidates: TtsrEntry[] = [];
		for (const entry of this.#rules.values()) {
			if (entry.astConditions.length === 0 || entry.question || entry.gate) {
				continue;
			}
			if (
				!this.#canTrigger(entry.rule) ||
				!this.#matchesScope(entry, context) ||
				!this.#matchesGlobalPaths(entry, context)
			) {
				continue;
			}
			candidates.push(entry);
		}
		if (candidates.length === 0) {
			return [];
		}

		// Throttle: skip re-running the matcher when the source content is unchanged.
		const bufferKey = this.#bufferKey(context);
		if (this.#lastAstSnapshots.get(bufferKey) === snapshot) {
			return [];
		}
		this.#lastAstSnapshots.set(bufferKey, snapshot);

		const matches: Rule[] = [];
		for (const entry of candidates) {
			if (await this.#astConditionsMatch(entry.astConditions, snapshot, lang)) {
				matches.push(entry.rule);
				logger.debug("TTSR ast condition matched", {
					ruleName: entry.rule.name,
					astConditions: entry.rule.astCondition,
					toolName: context.toolName,
					filePaths: context.filePaths,
				});
			}
		}
		return matches;
	}

	/**
	 * Whether any of `patterns` matches `source`. `withoutGrammar` is the answer when the on-demand
	 * grammar of `lang` cannot be installed or loaded; an unsupported language never matches. A
	 * `partial` source always matches otherwise, since the rest of the text may, and so does a `piece`
	 * of a file with a syntax error, since it can be one only out of its place.
	 */
	async #astConditionsMatch(
		patterns: string[],
		source: string,
		lang: string,
		withoutGrammar = false,
		partial = false,
		piece = false,
	): Promise<boolean> {
		try {
			await ensureGrammar({ lang });
			const result = await astMatch({
				patterns,
				source,
				lang,
				strictness: AstMatchStrictness.Smart,
				limit: 1,
			});
			// `parseErrors` also names bad patterns; those match nothing.
			const broken = piece && result.parseErrors?.some(issue => issue.startsWith("parse error"));
			return partial || broken || result.totalMatches > 0;
		} catch (error) {
			const matched = withoutGrammar && wasmGrammarFor({ lang }) !== null;
			logger.warn(`TTSR ast match failed, treating as ${matched ? "a possible" : "no"} match`, {
				patterns,
				lang,
				error: error instanceof Error ? error.message : String(error),
			});
			return matched;
		}
	}

	/** True when any stream-matched rule carries ast-grep conditions. */
	hasAstRules(): boolean {
		if (!this.#settings.enabled) {
			return false;
		}
		for (const entry of this.#rules.values()) {
			if (entry.astConditions.length > 0 && !entry.question && !entry.gate) {
				return true;
			}
		}
		return false;
	}

	/** True when any registered rule is judged after output (`question` without `gate`). */
	hasJudgedRules(): boolean {
		return this.#settings.enabled && this.#hasJudgedRules;
	}

	/** True when any registered rule gates tool calls before they run (`gate: before`). */
	hasGateRules(): boolean {
		return this.#settings.enabled && this.#hasGateRules;
	}

	/** True when any registered gate rule asks the judge (`question`) rather than running a `command`. */
	hasJudgedGateRules(): boolean {
		return this.#settings.enabled && this.#hasJudgedGateRules;
	}

	/** Whether a gate rule is scoped to a tool of any of `names` (lowercase), path globs aside. */
	gatesTool(names: readonly string[]): boolean {
		return this.#hasGateFor(names, () => true);
	}

	/** {@link gatesTool} for the rules that run a `command`. */
	probesTool(names: readonly string[]): boolean {
		return this.#hasGateFor(names, rule => rule.command !== undefined);
	}

	/**
	 * Whether a gate may hold a call until the earlier calls of its message finished: a `command` rule does that to
	 * any call it covers, every gate to a call that finds the files it writes on disk (`edit`, `write`).
	 */
	gatesWait(): boolean {
		if (this.gatesTool(["edit", "apply_patch", "write"])) return true;
		if (!this.hasGateRules()) return false;
		for (const { command } of this.#rules.values()) if (command !== undefined) return true;
		return false;
	}

	#hasGateFor(names: readonly string[], matches: (rule: Rule) => boolean): boolean {
		if (!this.hasGateRules()) return false;
		for (const { rule, gate, scope } of this.#rules.values()) {
			if (!gate || !matches(rule)) continue;
			if (scope.allowAnyTool) return true;
			if (scope.toolScopes.some(({ toolName }) => !toolName || names.includes(toolName))) return true;
		}
		return false;
	}

	/**
	 * Judged rules to ask about one completed output: in scope, inside the rule's
	 * path globs, past the repeat gate, and — when the rule also declares
	 * `condition`/`astCondition` — passing that cheap prefilter first.
	 */
	async judgedCandidates(content: string, context: TtsrMatchContext): Promise<JudgedCandidate[]> {
		if (!this.hasJudgedRules()) {
			return [];
		}
		const candidates: JudgedCandidate[] = [];
		for (const entry of this.#rules.values()) {
			if (
				!entry.question ||
				entry.gate ||
				!this.#canTrigger(entry.rule) ||
				!this.#matchesScope(entry, context) ||
				!this.#matchesGlobalPaths(entry, context) ||
				!(await this.#passesPrefilter(entry, content, context))
			) {
				continue;
			}
			candidates.push({ rule: entry.rule, question: entry.question });
		}
		return candidates;
	}

	/**
	 * Gate rules to ask about, or probe, one tool call before it runs: in scope,
	 * inside the rule's path globs, and past the `condition`/`astCondition`
	 * prefilter. No repeat gate: a refused call retried unchanged is gated again.
	 * Tool scopes match `context.toolName` or any of `toolAliases` (lowercase). A rule
	 * that only a name `lookups` finds could match stays undecided until those that could are loaded.
	 */
	gateCandidates(
		content: string,
		context: TtsrMatchContext,
		toolAliases?: readonly string[],
		lookups: readonly NameLookup[] = [],
	): GateCandidate[] {
		if (!this.hasGateRules()) {
			return [];
		}
		const candidates: GateCandidate[] = [];
		for (const entry of this.#rules.values()) {
			if (!entry.gate) continue;
			const inScope = (paths: TtsrMatchContext, pending?: readonly NameLookup[]) =>
				this.#matchesScope(entry, paths, toolAliases, pending);
			const inGlobs = (paths: TtsrMatchContext, pending?: readonly NameLookup[]) =>
				this.#matchesGlobalPaths(entry, paths, pending);
			const scoped = inScope(context);
			const globbed = inGlobs(context);
			if (!scoped && !inScope(context, lookups)) continue;
			if (!globbed && !inGlobs(context, lookups)) continue;
			let passes = this.#passesPrefilter(entry, content, context);
			if (passes === false) continue;
			if (!scoped || !globbed) {
				// The names of the call's other files say nothing about this rule, nor does a failure to find them.
				const relevant = lookups.filter(
					lookup => (!scoped && inScope(context, [lookup])) || (!globbed && inGlobs(context, [lookup])),
				);
				passes = this.#passesOnceNamed(
					passes,
					context,
					relevant,
					(paths, pending) => inScope(paths, pending) && inGlobs(paths, pending),
				);
			}
			const astMatch = passes === true ? undefined : passes;
			if (entry.command) candidates.push({ rule: entry.rule, command: entry.command, astMatch });
			else if (entry.question) candidates.push({ rule: entry.rule, question: entry.question, astMatch });
		}
		return candidates;
	}

	/**
	 * `passes` when a rule covers the call by the names `lookups` find, else false; settled as soon as the lookups still
	 * running cannot change it. One that fails counts as a match where `matches` says that a name it may find could be
	 * one.
	 */
	#passesOnceNamed(
		passes: true | Promise<boolean>,
		context: TtsrMatchContext,
		lookups: readonly NameLookup[],
		matches: (paths: TtsrMatchContext, pending?: readonly NameLookup[]) => boolean,
	): Promise<boolean> {
		const { promise, resolve, reject } = Promise.withResolvers<boolean>();
		const filePaths = [...(context.filePaths ?? [])];
		const named = { ...context, filePaths };
		const running = new Set(lookups);
		const failed: NameLookup[] = [];
		const settle = (lookup: NameLookup, names: string[] | undefined) => {
			running.delete(lookup);
			if (names) filePaths.push(...names);
			else failed.push(lookup);
			if (matches(named, failed)) resolve(passes);
			else if (!matches(named, [...failed, ...running])) resolve(false);
		};
		for (const lookup of lookups) {
			lookup.load().then(
				names => settle(lookup, names),
				() => settle(lookup, undefined),
			);
		}
		if (passes !== true) {
			passes.then(passed => {
				if (!passed) resolve(false);
			}, reject);
		}
		return promise;
	}

	/**
	 * Whether `content` passes the entry's prefilter; a promise when only its `astCondition` can tell.
	 * A gate rule also passes when the grammar its `astCondition` needs is unavailable, or when the call
	 * writes text there that `content` does not hold.
	 */
	#passesPrefilter(entry: TtsrEntry, content: string, context: TtsrMatchContext): boolean | Promise<boolean> {
		if (entry.conditions.length === 0 ? entry.astConditions.length === 0 : context.partial) {
			return true;
		}
		const texts = context.texts ?? [];
		const sources = [content, ...texts];
		for (const condition of entry.conditions) {
			for (const source of sources) {
				condition.lastIndex = 0;
				if (condition.test(source)) return true;
			}
		}
		const lang = context.source === "tool" ? this.#deriveLang(context) : undefined;
		if (lang === undefined || entry.astConditions.length === 0) return false;
		const matched = this.#astConditionsMatch(entry.astConditions, content, lang, entry.gate, context.partial);
		return texts.length === 0 ? matched : this.#astConditionsMatchPiece(entry, texts, lang, matched);
	}

	/** Whether an `astCondition` `matched`, or matches one of `texts`; a piece that does not parse alone may match. */
	async #astConditionsMatchPiece(
		{ astConditions, gate }: TtsrEntry,
		texts: readonly string[],
		lang: string,
		matched: Promise<boolean>,
	): Promise<boolean> {
		if (await matched) return true;
		for (const text of texts) {
			if (await this.#astConditionsMatch(astConditions, text, lang, gate, false, true)) return true;
		}
		return false;
	}

	/**
	 * Claim judged verdicts for delivery: drop rules another verdict already
	 * claimed or that cannot repeat yet, and mark the rest injected so
	 * concurrent judgments cannot deliver them twice.
	 */
	claim(rules: readonly Rule[]): Rule[] {
		const claimed = rules.filter(rule => this.#canTrigger(rule));
		this.markInjected(claimed);
		return claimed;
	}

	#matchBuffer(buffer: StreamBuffer, context: TtsrMatchContext, final: boolean, deferredOnly: boolean): Rule[] {
		if (!this.#settings.enabled) {
			return [];
		}
		const matches: Rule[] = [];
		const deferred: TtsrEntry[] = [];
		for (const entry of this.#rules.values()) {
			if (entry.question || entry.gate || !this.#canTrigger(entry.rule)) {
				continue;
			}
			const interrupts = this.interrupts(entry.rule, context.source);
			if (deferredOnly && interrupts) {
				continue;
			}
			if (!this.#matchesScope(entry, context) || !this.#matchesGlobalPaths(entry, context)) {
				continue;
			}
			if (!final && !interrupts) {
				deferred.push(entry);
			} else if (this.#bufferMatches(buffer, entry, context, final)) {
				matches.push(entry.rule);
			}
		}
		// A non-final match interrupts the stream, so this is the deferred rules' last check:
		// the interrupt names every rule the discarded output broke.
		if (matches.length > 0) {
			for (const entry of deferred) {
				if (this.#bufferMatches(buffer, entry, context, true)) matches.push(entry.rule);
			}
		}
		return matches;
	}

	#bufferMatches(buffer: StreamBuffer, entry: TtsrEntry, context: TtsrMatchContext, final: boolean): boolean {
		if (
			!entry.conditions.some((condition, index) => buffer.matches(condition, entry.conditionTraits[index], final))
		) {
			return false;
		}
		const name = entry.rule.name;
		logger.debug("TTSR condition matched", {
			ruleName: name,
			conditions: entry.rule.condition,
			excerpt: buffer.excerpt(name, entry.conditions),
			source: context.source,
			toolName: context.toolName,
			filePaths: context.filePaths,
		});
		return true;
	}

	/** Text that matched this rule in this stream; AST-only and zero-width matches have no excerpt. */
	matchExcerpt(ruleName: string, context: TtsrMatchContext): string | undefined {
		const key = this.#bufferKey(context);
		for (const [bufferKey, buffer] of this.#buffers) {
			if (bufferKey !== key && !bufferKey.startsWith(`${key}#`)) continue;
			const excerpt = buffer.excerpts.get(ruleName);
			if (excerpt !== undefined) return excerpt;
		}
		return undefined;
	}

	/** Mark rules as injected (won't trigger again until conditions allow). */
	markInjected(rulesToMark: Rule[]): void {
		this.markInjectedByNames(rulesToMark.map(rule => rule.name));
	}

	/**
	 * Mark rule names as injected (won't trigger again until conditions allow). `deliveryTurn` is the
	 * turn the reminder lands in when that is a later turn than the current one (an interrupt's retry).
	 */
	markInjectedByNames(ruleNames: string[], deliveryTurn = this.#messageCount): void {
		const lastInjectedAt = Math.max(deliveryTurn, this.#messageCount);
		for (const rawName of ruleNames) {
			const ruleName = rawName.trim();
			if (ruleName.length === 0) {
				continue;
			}
			const record = this.#injectionRecords.get(ruleName);
			if (!record) {
				this.#injectionRecords.set(ruleName, { lastInjectedAt });
			} else {
				// Never lower a record: a later-landing reminder (an interrupt's retry) must keep its exemption.
				record.lastInjectedAt = Math.max(record.lastInjectedAt, lastInjectedAt);
			}
			logger.debug("TTSR rule marked as injected", { ruleName, lastInjectedAt });
		}
	}

	/** Get names of all injected rules (for persistence). */
	getInjectedRuleNames(): string[] {
		return Array.from(this.#injectionRecords.keys());
	}

	/** Restore injected state from a list of rule names. */
	restoreInjected(ruleNames: string[]): void {
		for (const name of ruleNames) {
			this.#injectionRecords.set(name, { lastInjectedAt: 0 });
		}
		if (ruleNames.length > 0) {
			logger.debug("TTSR injected state restored", { ruleNames });
		}
	}

	/** Start a new transcript with no repeat history while keeping the registered rules. */
	resetSession(): void {
		this.#injectionRecords.clear();
		this.#messageCount = 0;
		this.resetBuffer();
	}

	/**
	 * Reset stream buffers. Called at every stream boundary: a new turn, a new
	 * assistant message within a turn, and a restarted response. Buffers never
	 * span two assistant messages; repeat-after-gap counters are untouched.
	 */
	resetBuffer(): void {
		this.#buffers.clear();
		this.#lastAstSnapshots.clear();
	}

	/** Clear only one tool stream's transient matcher state. */
	clearStream(streamKey: string): void {
		const prefix = `${streamKey}#`;
		for (const key of this.#buffers.keys()) {
			if (key === streamKey || key.startsWith(prefix)) this.#buffers.delete(key);
		}
		for (const key of this.#lastAstSnapshots.keys()) {
			if (key === streamKey || key.startsWith(prefix)) this.#lastAstSnapshots.delete(key);
		}
	}

	/** Check if any TTSR rules are registered. */
	hasRules(): boolean {
		if (!this.#settings.enabled) {
			return false;
		}
		return this.#rules.size > 0;
	}

	/**
	 * Atomically replace monitored rules while retaining injection state for names
	 * that remain registered. While TTSR is disabled nothing registers, so injection
	 * state is kept intact for when it is re-enabled.
	 *
	 * Returns the names accepted for TTSR monitoring so the caller can bucket
	 * rejected conditional rules through its normal fallback path.
	 */
	replaceRules(rules: readonly Rule[]): Set<string> {
		const replacement = new TtsrManager(this.#settingsSource);
		for (const rule of rules) {
			replacement.addRule(rule);
		}

		const registered = new Set(replacement.#rules.keys());
		this.#rules.clear();
		for (const [name, entry] of replacement.#rules) {
			this.#rules.set(name, entry);
		}
		this.#canMatchText = replacement.#canMatchText;
		this.#canMatchThinking = replacement.#canMatchThinking;
		this.#hasJudgedRules = replacement.#hasJudgedRules;
		this.#hasGateRules = replacement.#hasGateRules;
		this.#hasJudgedGateRules = replacement.#hasJudgedGateRules;
		this.resetBuffer();

		if (!this.#settings.enabled) return registered;
		for (const name of this.#injectionRecords.keys()) {
			if (!registered.has(name)) this.#injectionRecords.delete(name);
		}
		return registered;
	}

	/** All rules currently registered for TTSR monitoring, in registration order. */
	getRules(): Rule[] {
		return Array.from(this.#rules.values(), entry => entry.rule);
	}

	/** Increment message counter (call after each turn). */
	incrementMessageCount(): void {
		this.#messageCount++;
	}

	/** Get current message count. */
	getMessageCount(): number {
		return this.#messageCount;
	}

	/** Current settings, read live from the manager's source. */
	getSettings(): TtsrSettings {
		return this.#settings;
	}
}
