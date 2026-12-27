/**
 * Numeric faithfulness for generated summaries.
 *
 * A compaction summary or handoff document is all the agent keeps of the turns
 * it replaces, so a number in it that the summarizer never saw (a miscopy, or
 * the writer's own sum) becomes a fact the agent cannot check. The check
 * looks for every number the summary states in the input the summarizer was
 * sent, names the unseen ones back to the writer once in the same request
 * fork, and blanks any still unseen to `?`.
 *
 * Blanking a correct number is worse than missing a wrong one: whatever the
 * check cannot read clearly stays as written.
 *
 * Based on the approach in nace-ai/intern.
 */
import { type Context, type Message, toolWireSchema } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { logger, prompt } from "@oh-my-pi/pi-utils";
import summaryNumberFixPrompt from "./prompts/summary-number-fix.md" with { type: "text" };

/** What one or more summary checks found: numbers the input never showed, and those still there after the fix. */
export interface NumberCheckReport {
	/** Numbers the summary wrote that appear nowhere in its input, as the summary wrote them. */
	unseenNumbers: string[];
	/** The subset still present after the writer's fix round, replaced by `?`. */
	blanked: string[];
}

/** What may join two digit groups of one number in the input: one character, but no ASCII letter, tab or line break. */
const GAP = String.raw`[^\dA-Za-z\t\r\n]`;
const UNIT = String.raw`(?:KiB|MiB|GiB|TiB|KB|MB|GB|TB|ms|us|ns|px|[%smhdBkKMGx])`;
/**
 * A number the summary states: a standalone one, with at most one unit suffix (`88.4%`, `4KB`, `3x`). Digits in or
 * joined to a word are not (`IPv6`, `v22.1`, `HTTP/2`, `3.13rc1`, a hash), nor is what follows the first number of a
 * ratio, range or date, whichever dash or colon joins them (`2024–25`, `80%-90%`, `14:05`). Group 1 is set on such a
 * first number. Comma-joined digits are one token, read by {@link SeenNumbers.has}. A sign is not part of it: the input
 * shows `45 deletions(-)` for `-45`, and `tail -50` for 50 lines.
 */
const STATED = new RegExp(
	String.raw`(?<![\p{L}\p{N}_./]|\d,|[\p{L}\p{N}_./\-][\-\u2010\u2011]|\d${UNIT}?[\p{Pd}\u2212~:])\d+(?:[.,]\d+)*(?=${UNIT}(?![\p{L}\p{N}_])|(?![\p{L}\p{N}_]|[.,]\d))(?=(${UNIT}?[\p{Pd}\u2212~:/]\d)?)`,
	"gu",
);
/**
 * Where a line's content starts: after list, quote, checkbox, heading and emphasis markers, and after the line's own
 * number (`2.`, `- [ ] 3)`, `**4.**`, `### 1.2 Scope`, `## **10:** Next`), which is structure, not a value.
 */
const LEAD =
	/^(?:[\s>*_#+-]|\[[ xX]\]|\d{1,3}(?:\.\d{1,3})*[.)](?=[\s*_]|$)|(?<=#[\s*_]+)\d{1,3}(?:\.\d{1,3})*(?=[\s*_:\p{Pd}]|$))*/u;
/**
 * A nested step's number without a dot after it (`1.2 Wire it`), from the line's content. It is the line's own number
 * only below an item or heading whose number starts the same.
 */
const OUTLINE = /^\d{1,3}(?:\.\d{1,3})+(?=[*_]*:?[*_]*\s)/;
/** A fenced code block's opening or closing line, from its content. With a later backtick it is a code span. */
const FENCE = /^(`{3,}(?!.*`)|~{3,})/;
/** An inline code span. */
const CODE_SPAN = /(`+)[^`].*?\1/g;
/**
 * Digits grouped by spaces or apostrophes (`10 000`, `CHF1'500'000`, `3.141 592`). They may be one number or several
 * in a row (`run 12 500 times`, `step 3 128 000 rows`), so they are not read at all.
 */
const SPACED = /(?<!\p{N}|\d[.,])(?:\d{1,3}|\d+[.,]\d{3})(?:[\p{Zs}'\u2019]\d{3}(?:[.,]\d{3})?)+(?!\d)/gu;
/** A dotted date that ends in its year (`27.12.2026`), which the input may show in another order. */
const DOTTED_DATE = /(?<![\d.,])\d{1,2}\.\d{1,2}\.(?:19|20)\d\d(?!\d|[.,]\d)/g;
/**
 * Every number a line writes, also where {@link numberTokens} reads none. Group 2 is a {@link DOTTED_DATE}; group 1 or 3
 * is set when the number is part of a ratio, range, date or time.
 */
const WRITTEN = new RegExp(
	String.raw`(?<=(\d${UNIT}?[\p{Pd}\u2212~:/])?)(?:${SPACED.source}|(${DOTTED_DATE.source})|\d+(?:[.,]\d+)*)(?=(${UNIT}?[\p{Pd}\u2212~:/]\d)?)`,
	"gu",
);

const FIX_OLD = /^\s*OLD:[ \t]?(.*)$/;
const FIX_NEW = /^\s*NEW:[ \t]?(.*)$/;

/** A number the summary states: where it is, as written, and the line (and its index) that holds it. */
interface NumberToken {
	index: number;
	/** Where it is in `line`. */
	column: number;
	text: string;
	/** Whether it is the first number of a ratio, range, date or time. */
	joined: boolean;
	line: string;
	lineIndex: number;
}

/**
 * The numbers `text` states, in order. Code is quoted, not stated: fenced blocks and inline
 * code spans are skipped, as are {@link SPACED} digits, a {@link DOTTED_DATE}, and list, {@link OUTLINE} and heading
 * numbering.
 */
function numberTokens(text: string): NumberToken[] {
	const tokens: NumberToken[] = [];
	let offset = 0;
	let fence: string | undefined;
	let lineIndex = -1;
	// First parts of the numbers that the latest heading and the items below it carry.
	const sections = new Set<string>();
	for (const line of text.split("\n")) {
		lineIndex++;
		const lineStart = offset;
		offset += line.length + 1;
		const markers = LEAD.exec(line)![0];
		let lead = markers.length;
		const content = line.slice(lead);
		const marker = FENCE.exec(content)?.[1];
		if (fence !== undefined) {
			// Only a bare marker closes: "```sh" inside a block is part of its code.
			if (marker?.startsWith(fence) && content.trim() === marker) fence = undefined;
			continue;
		}
		if (marker) {
			fence = marker;
			continue;
		}
		// A heading, not a reference such as `- #123`.
		if (/#[\s*_]/.test(markers)) sections.clear();
		const own = /\d+/.exec(markers)?.[0];
		if (own !== undefined) {
			sections.add(own);
		} else {
			const outline = OUTLINE.exec(content)?.[0];
			if (outline && sections.has(outline.slice(0, outline.indexOf(".")))) lead += outline.length;
		}
		const skipped = [CODE_SPAN, SPACED, DOTTED_DATE].flatMap(pattern =>
			[...line.matchAll(pattern)].map(span => [span.index, span.index + span[0].length]),
		);
		for (const { index, 0: number, 1: rest } of line.matchAll(STATED)) {
			if (index < lead || skipped.some(([start, end]) => index >= start && index < end)) continue;
			tokens.push({
				index: lineStart + index,
				column: index,
				text: number,
				joined: rest !== undefined,
				line,
				lineIndex,
			});
		}
	}
	return tokens;
}

/**
 * Where an input shows `number`: its digit groups in the same order, with one {@link GAP} or none at each join and no
 * further digit at either end. An undivided integer may be grouped by thousands. Leading zeros do not count, nor do
 * those that end a decimal. The first number of a `joinedRun` may have further digits at both ends: the input may write
 * `2026-01-05` as `20260105`.
 */
function shownPattern(number: string, joinedRun: boolean): RegExp {
	const join = (groups: string) => groups.replace(/[.,]/g, `${GAP}?`);
	const grouped = number.replace(/^0+(?=\d)/, "").replace(/^\d{4,}/, run => {
		const head = run.length % 3 || 3;
		return run.slice(0, head) + run.slice(head).replace(/\d{3}/g, ",$&");
	});
	let form = join(grouped);
	const decimal = /^([\d,]+)\.(\d+)$/.exec(grouped);
	if (decimal) {
		const fraction = decimal[2].replace(/0+$/, "");
		// `0.5` may be shown as `.5`, but not as the `05` of a date.
		if (fraction && decimal[1] === "0") form = `(?:0${GAP}|\\.)${fraction}0*`;
		else form += `|${join(decimal[1])}${fraction && `${GAP}${fraction}0*`}`;
	}
	if (joinedRun) return new RegExp(form);
	// Seven digits or more may be the start of a longer commit hash.
	return new RegExp(`(?<!\\d)0*(?:${form})${/^\d{7,}$/.test(number) ? "" : "(?!\\d)"}`);
}

/** Looks up stated numbers in the texts of an input. */
export class SeenNumbers {
	readonly #texts: readonly string[];
	readonly #known = new Map<string, boolean>();

	constructor(texts: Iterable<string>) {
		this.#texts = [...texts];
	}

	/** Whether the input showed `number`, or the check cannot tell that it did not. See {@link shownPattern}. */
	has(number: string, joinedRun = false): boolean {
		// One digit is too little to go by: the input spells such counts out, or shows that many things.
		if (number.length === 1) return true;
		const key = joinedRun ? `${number}-` : number;
		let known = this.#known.get(key);
		if (known === undefined) {
			const pattern = shownPattern(number, joinedRun);
			known =
				this.#texts.some(text => pattern.test(text)) ||
				// `120,126` may be a packed list of numbers the input shows apart, but `5,000` is one number.
				(number.includes(",") &&
					!/^[1-9]\d{0,2}(?:,\d{3})*,0\d\d(?:,\d{3})*(?:\.\d+)?$/.test(number) &&
					number.split(",").every(item => this.has(item, joinedRun)));
			this.#known.set(key, known);
		}
		return known;
	}
}

function* messageTexts(message: Message): Generator<string> {
	if (message.role === "toolResult" && message.providerMetadata && message.providerMetadata.type !== "computer") {
		// Providers with native video tools send this in place of the content.
		const metadata = message.providerMetadata;
		yield typeof metadata.output === "string" ? metadata.output : JSON.stringify(metadata.output);
		if (metadata.type === "video_read" && metadata.note) yield metadata.note;
	}
	if (typeof message.content === "string") {
		yield message.content;
		return;
	}
	for (const block of message.content) {
		switch (block.type) {
			case "text":
				yield block.text;
				break;
			case "thinking":
				yield block.thinking;
				break;
			case "toolCall":
				yield JSON.stringify(block.arguments);
				break;
		}
	}
}

function* contextTexts(context: Context): Generator<string> {
	if (context.systemPrompt) yield* context.systemPrompt;
	// The provider sends each tool's description and its parameter schema (descriptions, enums, bounds), and Anthropic
	// also those of withdrawn and redefined tools.
	for (const tools of [context.tools, context.inactiveTools, context.supersededTools]) {
		for (const tool of tools ?? []) {
			yield tool.description;
			yield JSON.stringify(toolWireSchema(tool));
		}
	}
	for (const message of context.messages) yield* messageTexts(message);
}

/**
 * Whether `message` shows its reader something the check cannot: images (tool results rendered to
 * frames among them), audio, video, a provider's own tool blocks, or a native compaction item that
 * replaces the text it is sent with. Reasoning the provider replays hidden (redacted, or signed with
 * no text) does not count: it is in most handoff requests of models that hide their reasoning, so
 * counting it would leave them all unchecked.
 */
function showsUnreadableContent(message: Message): boolean {
	if (message.role === "toolResult" && message.providerMetadata) {
		const metadata = message.providerMetadata;
		if (metadata.type === "computer") return true;
		if (metadata.type === "video_read" && typeof metadata.output !== "string") return true;
	}
	if (
		message.role !== "toolResult" &&
		message.providerPayload?.type === "openaiResponsesHistory" &&
		message.providerPayload.items.some(item => item.type === "compaction" || item.type === "compaction_summary")
	) {
		return true;
	}
	if (typeof message.content === "string") return false;
	return message.content.some(
		block =>
			block.type === "image" ||
			block.type === "audio" ||
			block.type === "video" ||
			block.type === "anthropicServerTool",
	);
}

/**
 * Every number a provider request shows: system prompt, tools with their parameter schemas, text,
 * reasoning, tool arguments and results. `undefined` when the request also shows content the check
 * cannot read ({@link showsUnreadableContent}): any number may come from there, so none can be
 * called unseen.
 */
export function numbersSeenInContext(context: Context): SeenNumbers | undefined {
	return context.messages.some(showsUnreadableContent) ? undefined : new SeenNumbers(contextTexts(context));
}

function unseenTokens(text: string, seen: SeenNumbers): NumberToken[] {
	return numberTokens(text).filter(token => !seen.has(token.text, token.joined));
}

/** The numbers `text` states that `seen` lacks, as `text` writes them, sorted and unique. */
export function unseenNumbers(text: string, seen: SeenNumbers): string[] {
	return [...new Set(unseenTokens(text, seen).map(token => token.text))].sort();
}

/** `text` with every number it states that `seen` lacks replaced by `?`. */
export function blankUnseenNumbers(text: string, seen: SeenNumbers): string {
	let out = "";
	let at = 0;
	for (const token of unseenTokens(text, seen)) {
		out += `${text.slice(at, token.index)}?`;
		at = token.index + token.text.length;
	}
	return out + text.slice(at);
}

/**
 * The numbers a line writes that are not among the `tokens` read from its text (code spans, {@link SPACED} digits, a
 * {@link DOTTED_DATE}, the line's own number, digits joined to a word or another number), in the form
 * {@link SeenNumbers.has} takes.
 */
function unreadNumbers(line: string, lineIndex: number, tokens: NumberToken[]): { number: string; joined: boolean }[] {
	const read = new Set(tokens.filter(token => token.lineIndex === lineIndex).map(token => token.column));
	return [...line.matchAll(WRITTEN)]
		.filter(({ index }) => !read.has(index))
		.map(({ 0: written, 1: before, 2: date, 3: after }) => ({
			// Comma-joined, digit groups count as one number or as several the input shows apart, in any order.
			number: written.replace(date ? /\./g : /[\p{Zs}'\u2019]/gu, ","),
			joined: Boolean(before ?? date ?? after),
		}));
}

/**
 * Whether putting `replacement` at line `at` would take an unseen number out of the check's sight: by writing one that
 * the line did not already hold where the check reads none, or by changing the numbering that tells which decimals on
 * other lines are step numbers ({@link OUTLINE}).
 */
function hidesUnseenNumber(lines: readonly string[], at: number, replacement: string, seen: SeenNumbers): boolean {
	const before = numberTokens(lines.join("\n"));
	const after = numberTokens(lines.with(at, replacement).join("\n"));
	const [unseenBefore, unseenAfter] = [before, after].map(tokens =>
		tokens
			.filter(token => token.lineIndex !== at && !seen.has(token.text, token.joined))
			.map(token => token.lineIndex)
			.join(),
	);
	if (unseenBefore !== unseenAfter) return true;
	const kept = unreadNumbers(lines[at], at, before).map(({ number }) => number);
	return unreadNumbers(replacement, at, after).some(({ number, joined }) => {
		const at = kept.indexOf(number);
		if (at === -1) return !seen.has(number, joined);
		kept.splice(at, 1);
		return false;
	});
}

/**
 * Apply the writer's `OLD:`/`NEW:` line fixes to `text`. A fix applies only when its OLD line
 * matches exactly one line of `text` (ignoring surrounding whitespace), that line is one of
 * `flaggedLines` (the lines the full-summary scan found an unseen number on, so never a line
 * inside a fenced block), and NEW neither opens or closes a fence nor hides a number that `seen`
 * lacks from the check. The fix round can only rewrite or drop lines that hold an unseen number.
 * An empty NEW drops the line.
 */
export function applyNumberFixes(
	text: string,
	reply: string,
	flaggedLines: ReadonlySet<number>,
	seen: SeenNumbers,
): string {
	const lines = text.split("\n");
	const dropped = new Set<number>();
	const replyLines = reply.split(/\r?\n/);
	for (let i = 0; i < replyLines.length - 1; i++) {
		const oldMatch = FIX_OLD.exec(replyLines[i]);
		const newMatch = oldMatch ? FIX_NEW.exec(replyLines[i + 1]) : null;
		if (!oldMatch || !newMatch) continue;
		i++;
		const target = oldMatch[1].trim();
		if (!target) continue;
		const at = lines.flatMap((line, index) => (line.trim() === target ? [index] : []));
		if (at.length !== 1 || !flaggedLines.has(at[0])) continue;
		const fixed = newMatch[1].trim();
		if (FENCE.test(fixed.replace(LEAD, ""))) continue;
		const line = lines[at[0]];
		const replacement = fixed && /^\s*/.exec(line)![0] + fixed + (line.endsWith("\r") ? "\r" : "");
		if (hidesUnseenNumber(lines, at[0], replacement, seen)) continue;
		lines[at[0]] = replacement;
		if (!replacement) dropped.add(at[0]);
	}
	return lines.filter((_line, index) => !dropped.has(index)).join("\n");
}

/**
 * Checks summaries and accumulates what it found across every summary of one
 * compaction (folded windows, split-turn prefix). Passing one to a summary
 * call enables the check.
 */
export class SummaryNumberCheck {
	readonly #unseen = new Set<string>();
	readonly #blanked = new Set<string>();

	/** What the checks found, or `undefined` when every number was seen. */
	get report(): NumberCheckReport | undefined {
		if (this.#unseen.size === 0) return undefined;
		return { unseenNumbers: [...this.#unseen].sort(), blanked: [...this.#blanked].sort() };
	}

	/**
	 * `summary` with numbers its input never showed fixed by one `requestFix` round, and those
	 * still unseen blanked. `requestFix` sends the fix prompt in the summary request's own fork
	 * and returns the reply text; a failed or empty reply skips straight to blanking, unless
	 * `signal`, the caller's cancel, is aborted: that alone propagates. `fits` bounds a fixed
	 * summary that grew to the original request's output budget: fixes that overrun it or empty
	 * the summary are dropped and the original is blanked instead.
	 */
	async verify(
		summary: string,
		seen: SeenNumbers,
		requestFix: (fixPrompt: string) => Promise<string | undefined>,
		signal?: AbortSignal,
		fits?: (text: string) => boolean,
	): Promise<string> {
		const tokens = unseenTokens(summary, seen);
		if (tokens.length === 0) return summary;
		// Each line once with all its unseen numbers: a line takes only one fix, whose OLD is that line.
		const items = Array.from(
			Map.groupBy(tokens, token => token.line.trim()),
			([line, held]) => ({ line, numbers: [...new Set(held.map(token => token.text))] }),
		);
		let text = summary;
		try {
			const reply = await requestFix(prompt.render(summaryNumberFixPrompt, { items }));
			if (reply) {
				const fixed = applyNumberFixes(summary, reply, new Set(tokens.map(token => token.lineIndex)), seen);
				const inBudget = fixed.length <= summary.length || !fits || fits(fixed);
				if (fixed.trim() && inBudget) text = fixed;
			}
		} catch (error) {
			if (!signal?.aborted) {
				logger.warn("Summary number fix request failed; blanking unseen numbers", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		if (signal?.aborted) throw new AIError.AbortError("Summary number check aborted", { cause: signal.reason });
		const left = unseenNumbers(text, seen);
		// A fix line may itself write a number the input never showed; it is unseen and blanked too.
		for (const number of [...tokens.map(token => token.text), ...left]) this.#unseen.add(number);
		for (const number of left) this.#blanked.add(number);
		return blankUnseenNumbers(text, seen);
	}
}
