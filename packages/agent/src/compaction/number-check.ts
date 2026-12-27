/**
 * Numeric faithfulness for generated summaries.
 *
 * A compaction summary or handoff document is all the agent keeps of the turns
 * it replaces, so a number in it that the summarizer never saw (a miscopy, or
 * the writer's own sum) becomes a fact the agent cannot check. The check
 * extracts every number the summary writes, compares it with the numbers in
 * the input the summarizer was sent, names the unseen ones back to the writer
 * once in the same request fork, and blanks any still unseen to `?`.
 *
 * Blanking a correct number is worse than missing a wrong one: whatever the
 * check cannot read clearly stays as written.
 *
 * Based on the approach in nace-ai/intern.
 */
import { type Context, type Message, toolWireSchema } from "@oh-my-pi/pi-ai";
import { logger, prompt } from "@oh-my-pi/pi-utils";
import summaryNumberFixPrompt from "./prompts/summary-number-fix.md" with { type: "text" };

/** What one or more summary checks found: numbers the input never showed, and those still there after the fix. */
export interface NumberCheckReport {
	/** Numbers the summary wrote that appear nowhere in its input, as the summary wrote them. */
	unseenNumbers: string[];
	/** The subset still present after the writer's fix round, replaced by `?`. */
	blanked: string[];
}

/** Numbers as the input shows them, anywhere: `1234.5`, `.5`, `60_000`, `18.20.2`, digits inside identifiers. */
const SHOWN = /\.?\d+(?:[._]\d+)*/g;
/** Digits grouped by thousands, which {@link SHOWN} reads in pieces. */
const SHOWN_GROUPED = /\d{1,3}(?:,\d{3})+(?!\d)(?:\.\d+)?/g;
const UNIT = String.raw`(?:KiB|MiB|GiB|TiB|KB|MB|GB|TB|ms|us|ns|px|[%smhdBkKMGx])`;
/**
 * A number the summary states: a standalone one, with at most one unit suffix (`88.4%`, `4KB`, `3x`). Digits in or
 * joined to a word are not (`IPv6`, `v22.1`, `HTTP/2`, `3.13rc1`, a hash), nor is what follows the first number of a
 * ratio, range or date. Comma-joined digits are one token, read by {@link SeenNumbers.has}. A sign is not part of it:
 * the input shows `45 deletions(-)` for `-45`, and `tail -50` for 50 lines.
 */
const STATED = new RegExp(
	String.raw`(?<![\p{L}\p{N}_./]|[\p{L}\p{N}_./\-]-)\d+(?:[.,]\d+)*(?=${UNIT}(?![\p{L}\p{N}_])|(?![\p{L}\p{N}_]|[.,]\d))`,
	"gu",
);
/**
 * Where a line's content starts: after list, quote, checkbox, heading and emphasis markers, and after the line's own
 * number (`2.`, `- [ ] 3)`, `**4.**`, `### 1.2 Scope`), which is structure, not a value.
 */
const LEAD = /^(?:[\s>*_#+-]|\[[ xX]\]|\d{1,3}(?:\.\d{1,3})*[.)](?=[\s*_])|(?<=#\s+)\d{1,3}(?:\.\d{1,3})*(?=\s))*/;
/** A fenced code block's opening or closing line, from its content. With a later backtick it is a code span. */
const FENCE = /^(`{3,}(?!.*`)|~{3,})/;
/** An inline code span. */
const CODE_SPAN = /(`+)[^`].*?\1/g;

const FIX_OLD = /^\s*OLD:[ \t]?(.*)$/;
const FIX_NEW = /^\s*NEW:[ \t]?(.*)$/;

/** A number the summary states: where it is, as written, and the line (and its index) that holds it. */
interface NumberToken {
	index: number;
	text: string;
	line: string;
	lineIndex: number;
}

/**
 * The numbers `text` states, in order. Code is quoted, not stated: fenced blocks and inline
 * code spans are skipped, as are list and heading numbering.
 */
function numberTokens(text: string): NumberToken[] {
	const tokens: NumberToken[] = [];
	let offset = 0;
	let fence: string | undefined;
	let lineIndex = -1;
	for (const line of text.split("\n")) {
		lineIndex++;
		const lineStart = offset;
		offset += line.length + 1;
		const lead = LEAD.exec(line)![0].length;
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
		const code = [...line.matchAll(CODE_SPAN)].map(span => [span.index, span.index + span[0].length]);
		for (const { index, 0: number } of line.matchAll(STATED)) {
			if (index < lead || code.some(([start, end]) => index >= start && index < end)) continue;
			tokens.push({ index: lineStart + index, text: number, line, lineIndex });
		}
	}
	return tokens;
}

/** `1,234.50`, `1_234.5` and `1234.5` are one number; a dotted version (`1.10.0`) is kept as written. */
function numberValue(number: string): string {
	let plain = number.replace(/[,_]/g, "");
	if (plain.split(".").length === 2) plain = plain.replace(/0+$/, "").replace(/\.$/, "");
	plain = plain.replace(/^0+(?=\d)/, "");
	return plain === "" || plain.startsWith(".") ? `0${plain}` : plain;
}

/** The numbers an input shows, read as loosely as possible: a wider set can only make the check keep more. */
export class SeenNumbers {
	readonly #values = new Set<string>();

	add(text: string): void {
		for (const [number] of text.matchAll(SHOWN)) {
			this.#values.add(numberValue(number));
			for (const digits of number.split(/[._]/)) this.#values.add(numberValue(digits));
			// `22.11` is short for `22.11.0`.
			const parts = number.split(".", 4);
			for (let end = 2; end < parts.length; end++) this.#values.add(numberValue(parts.slice(0, end).join(".")));
		}
		for (const [number] of text.matchAll(SHOWN_GROUPED)) this.#values.add(numberValue(number));
	}

	/** Whether the input showed `number`, or the check cannot tell that it did not. */
	has(number: string): boolean {
		// One digit is too little to go by: the input spells such counts out, or shows that many things.
		const value = numberValue(number);
		if (number.length === 1 || this.#values.has(value)) return true;
		// `120,126` may be a packed list of numbers the input shows apart; no list item starts like the `000` of `5,000`.
		if (number.includes(",")) return !/,0\d/.test(number) && number.split(",").every(item => this.has(item));
		// A commit hash may be cut to its leading digits.
		if (number.length >= 7 && !number.includes(".")) {
			for (const shown of this.#values) if (shown.startsWith(value)) return true;
		}
		return false;
	}
}

/** Every number in `texts`. */
export function numbersSeenIn(texts: Iterable<string>): SeenNumbers {
	const seen = new SeenNumbers();
	for (const text of texts) seen.add(text);
	return seen;
}

function* messageTexts(message: Message): Generator<string> {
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
	// The provider sends each tool's description and its parameter schema (descriptions, enums, bounds).
	for (const tool of context.tools ?? []) {
		yield tool.description;
		yield JSON.stringify(toolWireSchema(tool));
	}
	for (const message of context.messages) yield* messageTexts(message);
}

/**
 * Whether `message` shows its reader something the check cannot: images (tool results rendered to
 * frames among them), audio, video, a provider's own tool blocks, or a native compaction item that
 * replaces the text it is sent with.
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
 * cannot read: any number may come from there, so none can be called unseen.
 */
export function numbersSeenInContext(context: Context): SeenNumbers | undefined {
	return context.messages.some(showsUnreadableContent) ? undefined : numbersSeenIn(contextTexts(context));
}

/** The numbers `text` states that `seen` lacks, as `text` writes them, sorted and unique. */
export function unseenNumbers(text: string, seen: SeenNumbers): string[] {
	return [...new Set(numberTokens(text).flatMap(token => (seen.has(token.text) ? [] : [token.text])))].sort();
}

/** `text` with every number it states that `seen` lacks replaced by `?`. */
export function blankUnseenNumbers(text: string, seen: SeenNumbers): string {
	let out = "";
	let at = 0;
	for (const token of numberTokens(text)) {
		if (seen.has(token.text)) continue;
		out += `${text.slice(at, token.index)}?`;
		at = token.index + token.text.length;
	}
	return out + text.slice(at);
}

/**
 * Apply the writer's `OLD:`/`NEW:` line fixes to `text`. A fix applies only when its OLD line
 * matches exactly one line of `text` (ignoring surrounding whitespace), that line is one of
 * `flaggedLines` (the lines the full-summary scan found an unseen number on, so never a line
 * inside a fenced block), and NEW does not open or close a fence. The fix round can only rewrite
 * or drop lines that hold an unseen number. An empty NEW drops the line.
 */
export function applyNumberFixes(text: string, reply: string, flaggedLines: ReadonlySet<number>): string {
	const lines: (string | null)[] = text.split("\n");
	const replyLines = reply.split("\n");
	for (let i = 0; i < replyLines.length - 1; i++) {
		const oldMatch = FIX_OLD.exec(replyLines[i]);
		const newMatch = oldMatch ? FIX_NEW.exec(replyLines[i + 1]) : null;
		if (!oldMatch || !newMatch) continue;
		i++;
		const target = oldMatch[1].trim();
		if (!target) continue;
		const at = lines.flatMap((line, index) => (line?.trim() === target ? [index] : []));
		if (at.length !== 1 || !flaggedLines.has(at[0])) continue;
		const replacement = newMatch[1].trim();
		if (FENCE.test(replacement.replace(LEAD, ""))) continue;
		const line = lines[at[0]] as string;
		lines[at[0]] = replacement ? (/^\s*/.exec(line)?.[0] ?? "") + replacement : null;
	}
	return lines.filter(line => line !== null).join("\n");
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
	 * `signal`, the caller's cancel, is aborted: that alone propagates. `fits`
	 * bounds the fixed summary to the original request's output budget: fixes that overrun it
	 * or empty it are dropped and the original summary is blanked instead.
	 */
	async verify(
		summary: string,
		seen: SeenNumbers,
		requestFix: (fixPrompt: string) => Promise<string | undefined>,
		signal?: AbortSignal,
		fits?: (text: string) => boolean,
	): Promise<string> {
		const tokens = numberTokens(summary).filter(token => !seen.has(token.text));
		if (tokens.length === 0) return summary;
		const flagged = [...new Set(tokens.map(token => token.text))].sort();
		// Each number with the first line that holds it, so the writer can copy that line as OLD.
		const items = flagged.map(number => ({
			number,
			line: tokens.find(token => token.text === number)?.line.trim(),
		}));
		let text = summary;
		try {
			const reply = await requestFix(prompt.render(summaryNumberFixPrompt, { items }));
			if (reply) {
				const fixed = applyNumberFixes(summary, reply, new Set(tokens.map(token => token.lineIndex)));
				if (fixed.trim() && (!fits || fits(fixed))) text = fixed;
			}
		} catch (error) {
			if (signal?.aborted) throw error;
			logger.warn("Summary number fix request failed; blanking unseen numbers", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
		signal?.throwIfAborted();
		const left = unseenNumbers(text, seen);
		// A fix line may itself write a number the input never showed; it is unseen and blanked too.
		for (const number of [...flagged, ...left]) this.#unseen.add(number);
		for (const number of left) this.#blanked.add(number);
		return blankUnseenNumbers(text, seen);
	}
}
