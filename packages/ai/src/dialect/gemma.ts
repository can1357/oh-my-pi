import { ContainerPath, type NestedWalk, runNested } from "@oh-my-pi/pi-utils";
import type { Message, ToolCall } from "../types";
import { matchClose, splitTopLevel, topLevelIndexOf } from "./bracket-scan";
import { mintToolCallId, scanToOpener } from "./coercion";
import dialectPrompt from "./gemma.md" with { type: "text" };
import { assistantTranscriptParts, collectToolResultRun, messageContentText } from "./rendering";
import { ThinkingBlock } from "./thinking-block";
import type {
	DialectDefinition,
	DialectRenderOptions,
	DialectToolResult,
	InbandScanEvent,
	InbandScanner,
	InbandScannerOptions,
} from "./types";

const CALL_OPEN = "<|tool_call>";
const CALL_CLOSE = "<tool_call|>";
const STRING = '<|"|>';
const RESPONSE_OPEN = "<|tool_response>";
const RESPONSE_CLOSE = "<tool_response|>";
const OPEN_TAGS = [CALL_OPEN] as const;
const THOUGHT_OPEN = "<|channel>thought\n";
const THOUGHT_CLOSE = "<channel|>";
const OPEN_TAGS_THINK = [CALL_OPEN, THOUGHT_OPEN] as const;
const CALL_HEAD = /^call:\s*([A-Za-z_]\w*)\s*\{/;

type State = "outside" | "tool" | "thinking";

interface ParsedCall {
	name: string;
	arguments: Record<string, unknown>;
}

/**
 * Scanner for the Gemma 4 token-delimited tool-calling convention (see
 * `docs/toolconv/gemma.md`). Each call is one `<|tool_call>call:NAME{…}<tool_call|>`
 * block whose argument list is `key:value` pairs; string values are wrapped in
 * the `<|"|>` token rather than ASCII quotes, so splitting must skip those spans.
 */
export class GemmaInbandScanner implements InbandScanner {
	#buffer = "";
	#state: State = "outside";
	readonly #thinking = new ThinkingBlock();
	/** Resume offset into `#buffer` for the in-tool close scan; everything before it is known not to close the call. */
	#closeScan = 0;
	/** Whether `#closeScan` sits inside a `<|"|>` string span. */
	#inString = false;
	readonly #parseThinking: boolean;

	constructor(options: InbandScannerOptions = {}) {
		this.#parseThinking = options.parseThinking !== false;
	}

	feed(text: string): InbandScanEvent[] {
		if (text.length === 0) return [];
		this.#buffer += text;
		return this.#consume(false);
	}

	flush(): InbandScanEvent[] {
		return this.#consume(true);
	}

	#consume(final: boolean): InbandScanEvent[] {
		const events: InbandScanEvent[] = [];
		while (this.#buffer.length > 0) {
			if (this.#state === "outside") {
				this.#consumeOutside(final, events);
				if (this.#state === "outside") break;
				continue;
			}
			if (this.#state === "thinking") {
				this.#consumeThinking(final, events);
				if (this.#state === "thinking") break;
				continue;
			}
			this.#consumeTool(final, events);
			if (this.#state === "tool") break;
		}
		if (final && this.#state === "thinking") {
			this.#thinking.end(events);
			this.#state = "outside";
		}
		return events;
	}

	#consumeOutside(final: boolean, events: InbandScanEvent[]): void {
		const { rest, opener } = scanToOpener(
			this.#buffer,
			this.#parseThinking ? OPEN_TAGS_THINK : OPEN_TAGS,
			final,
			events,
		);
		this.#buffer = rest;
		if (opener === undefined) return;
		if (opener === THOUGHT_OPEN) {
			this.#thinking.start(events);
			this.#state = "thinking";
			return;
		}
		this.#state = "tool";
	}

	#consumeThinking(final: boolean, events: InbandScanEvent[]): void {
		this.#buffer = this.#thinking.consumeUntil(this.#buffer, THOUGHT_CLOSE, final, events);
		if (!this.#thinking.open) this.#state = "outside";
	}

	#consumeTool(final: boolean, events: InbandScanEvent[]): void {
		const close = this.#findCallClose();
		if (close === -1) {
			if (final) {
				this.#buffer = "";
				this.#state = "outside";
				this.#resetCloseScan();
			}
			return;
		}
		const body = this.#buffer.slice(0, close);
		const parsed = parseGemmaCall(body);
		if (parsed) {
			const id = mintToolCallId();
			events.push({ type: "toolStart", id, name: parsed.name });
			events.push({
				type: "toolEnd",
				id,
				name: parsed.name,
				arguments: parsed.arguments,
				rawBlock: `${CALL_OPEN}${body}${CALL_CLOSE}`,
			});
		}
		this.#buffer = this.#buffer.slice(close + CALL_CLOSE.length);
		this.#state = "outside";
		this.#resetCloseScan();
	}

	/**
	 * Index of the `<tool_call|>` closing the open call, skipping `<|"|>` string
	 * spans. Resumes from where the previous feed stopped so a long body is scanned
	 * once overall; it stops short of any position where a token could still be
	 * completed by the next chunk.
	 */
	#findCallClose(): number {
		const text = this.#buffer;
		const lastClose = text.length - CALL_CLOSE.length;
		let i = this.#closeScan;
		while (true) {
			if (this.#inString) {
				const end = text.indexOf(STRING, i);
				if (end === -1) {
					this.#closeScan = Math.max(i, text.length - STRING.length + 1);
					return -1;
				}
				i = end + STRING.length;
				this.#inString = false;
			}
			// Past `lastClose` no complete close token fits; resume here once more text arrives.
			if (i > lastClose) {
				this.#closeScan = i;
				return -1;
			}
			if (text.startsWith(STRING, i)) {
				this.#inString = true;
				i += STRING.length;
				continue;
			}
			if (text.startsWith(CALL_CLOSE, i)) return i;
			i++;
		}
	}

	#resetCloseScan(): void {
		this.#closeScan = 0;
		this.#inString = false;
	}
}

function parseGemmaCall(body: string): ParsedCall | undefined {
	const trimmed = body.trim();
	const head = CALL_HEAD.exec(trimmed);
	if (!head) return undefined;
	const braceStart = head[0].length - 1;
	const end = matchClose(trimmed, braceStart, "{", "}", skipGemmaSpan);
	const argsText = end === -1 ? trimmed.slice(braceStart + 1) : trimmed.slice(braceStart + 1, end);
	return { name: head[1]!, arguments: parseGemmaArgs(argsText) };
}

function parseGemmaArgs(text: string): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const segment of splitTopLevel(text, ",", skipGemmaSpan)) {
		const trimmed = segment.trim();
		if (trimmed.length === 0) continue;
		const colon = topLevelIndexOf(trimmed, ":", skipGemmaSpan);
		if (colon === -1) continue;
		const key = trimmed.slice(0, colon).trim();
		if (!/^[A-Za-z_]\w*$/.test(key)) continue;
		out[key] = parseGemmaValue(trimmed.slice(colon + 1).trim());
	}
	return out;
}

function parseGemmaValue(raw: string): unknown {
	const t = raw.trim();
	if (t.startsWith(STRING)) {
		const close = t.indexOf(STRING, STRING.length);
		return close === -1 ? t.slice(STRING.length) : t.slice(STRING.length, close);
	}
	if (t.startsWith("[")) {
		const end = matchClose(t, 0, "[", "]", skipGemmaSpan);
		const inner = end === -1 ? t.slice(1) : t.slice(1, end);
		return splitTopLevel(inner, ",", skipGemmaSpan)
			.map(part => part.trim())
			.filter(part => part.length > 0)
			.map(parseGemmaValue);
	}
	if (t.startsWith("{")) {
		const end = matchClose(t, 0, "{", "}", skipGemmaSpan);
		return parseGemmaArgs(end === -1 ? t.slice(1) : t.slice(1, end));
	}
	if (t === "true") return true;
	if (t === "false") return false;
	if (t === "null" || t === "none" || t === "None") return null;
	if (/^[+-]?(\d|\.)/.test(t)) {
		const num = Number(t);
		if (!Number.isNaN(num)) return num;
	}
	return t;
}

/** Span skipper over `<|"|>`-delimited strings: index just past the one opening at `i`, else -1. */
function skipGemmaSpan(text: string, i: number): number {
	if (!text.startsWith(STRING, i)) return -1;
	const close = text.indexOf(STRING, i + STRING.length);
	return close === -1 ? text.length : close + STRING.length;
}

function renderToolCall(call: ToolCall, _options: DialectRenderOptions = {}): string {
	const args = Object.entries(call.arguments)
		.map(([key, value]) => `${key}:${gemmaValue(value)}`)
		.join(",");
	return `${CALL_OPEN}call:${call.name}{${args}}${CALL_CLOSE}`;
}

function renderAssistantToolCalls(calls: readonly ToolCall[], options: DialectRenderOptions = {}): string {
	return calls.map(call => renderToolCall(call, options)).join("");
}

function renderToolResults(results: readonly DialectToolResult[], _options: DialectRenderOptions = {}): string {
	return results
		.map(
			result =>
				`${RESPONSE_OPEN}response:${result.name}{output:${gemmaValue(parseMaybeJson(result.text))}}${RESPONSE_CLOSE}`,
		)
		.join("");
}

function renderThinking(text: string): string {
	if (!text) return "";
	return `${THOUGHT_OPEN}${text}${THOUGHT_CLOSE}`;
}

function renderTranscript(messages: readonly Message[], options: DialectRenderOptions = {}): string {
	if (messages.length === 0) return "";
	let out = "<bos>";
	for (let i = 0; i < messages.length;) {
		const message = messages[i]!;
		if (message.role === "assistant") {
			const parts = assistantTranscriptParts(message);
			let body = `${renderThinking(parts.thinking)}${parts.text}${renderAssistantToolCalls(parts.toolCalls, options)}`;
			let next = i + 1;
			if (next < messages.length && messages[next]!.role === "toolResult") {
				const run = collectToolResultRun(messages, next);
				body += renderToolResults(run.results);
				next = run.next;
			}
			out += gemmaTurn("model", body);
			i = next;
			continue;
		}
		if (message.role === "toolResult") {
			const run = collectToolResultRun(messages, i);
			out += gemmaTurn("model", renderToolResults(run.results));
			i = run.next;
			continue;
		}
		const role = message.role === "developer" ? "system" : message.role;
		out += gemmaTurn(role, messageContentText(message.content));
		i++;
	}
	return out;
}

/**
 * A value in Gemma's argument syntax. The walk keeps its own stack ({@link runNested}): a tool
 * call's arguments and a tool's JSON result are any JSON, as deep as `JSON.parse` reads.
 */
function gemmaValue(value: unknown): string {
	return value !== null && typeof value === "object"
		? runNested(gemmaContainer(value, new ContainerPath()))
		: gemmaScalar(value);
}

/** {@link gemmaValue} of a value that is not an object or array. */
function gemmaScalar(value: unknown): string {
	if (value === null || value === undefined) return "null";
	if (typeof value === "boolean") return value ? "true" : "false";
	if (typeof value === "number") return String(value);
	if (typeof value === "string") return `${STRING}${value}${STRING}`;
	return `${STRING}${String(value)}${STRING}`;
}

/** {@link gemmaValue} of an array or object `path` is inside of; each nested one is a nested step. */
function* gemmaContainer(value: object, path: ContainerPath): NestedWalk<string> {
	path.enter(value);
	const parts: string[] = [];
	if (Array.isArray(value)) {
		for (let index = 0; index < value.length; index++) {
			// A hole renders empty, as `Array.prototype.map` then `join` leave it.
			if (!(index in value)) {
				parts.push("");
				continue;
			}
			const item: unknown = value[index];
			parts.push(
				item !== null && typeof item === "object"
					? ((yield gemmaContainer(item, path)) as string)
					: gemmaScalar(item),
			);
		}
		path.leave(value);
		return `[${parts.join(",")}]`;
	}
	for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
		const rendered =
			item !== null && typeof item === "object" ? ((yield gemmaContainer(item, path)) as string) : gemmaScalar(item);
		parts.push(`${key}:${rendered}`);
	}
	path.leave(value);
	return `{${parts.join(",")}}`;
}

function parseMaybeJson(text: string): unknown {
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return text;
	}
}

function gemmaTurn(role: "model" | "system" | "user", body: string): string {
	return `<|turn>${role}\n${body}<turn|>`;
}

const definition: DialectDefinition = {
	dialect: "gemma",
	prompt: dialectPrompt,
	createScanner: options => new GemmaInbandScanner(options),
	renderToolCall,
	renderAssistantToolCalls,
	renderToolResults,
	renderThinking,
	renderTranscript,
};

export default definition;
