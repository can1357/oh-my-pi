import { literalOpeners } from "./markup";
import type { Message, ToolCall } from "../types";
import { parseToolCallArguments } from "../utils/tool-call-arguments";
import { asRecord, emitTextHolding, normalizeKimiFunctionName, partialSuffixOverlapAny } from "./coercion";
import dialectPrompt from "./kimi.md" with { type: "text" };
import {
	assistantTranscriptParts,
	collectToolResultRun,
	kimiCallId,
	messageContentText,
	stringifyJson,
} from "./rendering";
import { TerminatorWait } from "./terminator-wait";
import { ThinkingBlock } from "./thinking-block";
import type {
	DialectDefinition,
	DialectRenderOptions,
	DialectToolResult,
	InbandScanEvent,
	InbandScanner,
	InbandScannerOptions,
} from "./types";

export const KIMI_SECTION_BEGIN = "<|tool_calls_section_begin|>";
export const KIMI_SECTION_END = "<|tool_calls_section_end|>";
export const KIMI_CALL_BEGIN = "<|tool_call_begin|>";
export const KIMI_CALL_END = "<|tool_call_end|>";
export const KIMI_ARG_BEGIN = "<|tool_call_argument_begin|>";

const TOKENS = [KIMI_SECTION_BEGIN, KIMI_SECTION_END, KIMI_CALL_BEGIN, KIMI_CALL_END, KIMI_ARG_BEGIN] as const;
const THINK_OPEN = "<think>";
const THINK_CLOSE = "</think>";
const TOKENS_THINK = [
	KIMI_SECTION_BEGIN,
	KIMI_SECTION_END,
	KIMI_CALL_BEGIN,
	KIMI_CALL_END,
	KIMI_ARG_BEGIN,
	THINK_OPEN,
] as const;

type State = "outside" | "section" | "header" | "args" | "thinking";

export class KimiInbandScanner implements InbandScanner {
	#buffer = "";
	#state: State = "outside";
	#id = "";
	#name = "";
	#rawBlock = "";
	readonly #thinking = new ThinkingBlock();
	readonly #closeWait = new TerminatorWait();
	readonly #parseThinking: boolean;

	constructor(options: InbandScannerOptions = {}) {
		this.#parseThinking = options.parseThinking !== false;
	}

	feed(text: string): InbandScanEvent[] {
		if (text.length === 0) return [];
		if (this.#closeWait.absorb(text)) return [];
		this.#buffer = this.#closeWait.release(this.#buffer) + text;
		const events = this.#consume(false);
		if (this.#state === "args") this.#closeWait.arm(KIMI_CALL_END, this.#buffer);
		return events;
	}

	flush(): InbandScanEvent[] {
		this.#buffer = this.#closeWait.release(this.#buffer);
		return this.#consume(true);
	}

	#consume(final: boolean): InbandScanEvent[] {
		const events: InbandScanEvent[] = [];
		while (this.#buffer.length > 0) {
			if (this.#state === "outside") {
				if (!this.#consumeOutside(final, events)) break;
				continue;
			}

			if (this.#state === "thinking") {
				if (!this.#consumeThinking(final, events)) break;
				continue;
			}

			if (this.#state === "section") {
				if (!this.#consumeSection(final)) break;
				continue;
			}

			if (this.#state === "header") {
				if (!this.#consumeHeader(final, events)) break;
				continue;
			}

			if (!this.#consumeArgs(final, events)) break;
		}
		if (final && this.#state === "thinking") {
			this.#thinking.end(events);
			this.#state = "outside";
		}
		return events;
	}

	#consumeOutside(final: boolean, events: InbandScanEvent[]): boolean {
		const tokenStart = this.#nextTokenIndex();
		const thinkStart = this.#parseThinking ? this.#buffer.indexOf(THINK_OPEN) : -1;
		let start = tokenStart;
		if (thinkStart !== -1 && (start === -1 || thinkStart < start)) start = thinkStart;
		if (start === -1) {
			const tags = this.#parseThinking ? TOKENS_THINK : TOKENS;
			this.#buffer = emitTextHolding(this.#buffer, tags, final, events);
			return false;
		}

		if (start > 0) events.push({ type: "text", text: this.#buffer.slice(0, start) });
		this.#buffer = this.#buffer.slice(start);
		if (this.#parseThinking && this.#buffer.startsWith(THINK_OPEN)) {
			this.#buffer = this.#buffer.slice(THINK_OPEN.length);
			this.#thinking.start(events);
			this.#state = "thinking";
			return true;
		}
		const token = this.#tokenAtStart();
		if (!token) return false;
		this.#buffer = this.#buffer.slice(token.length);
		if (token === KIMI_SECTION_BEGIN) this.#state = "section";
		else events.push({ type: "text", text: token });
		return true;
	}

	#consumeThinking(final: boolean, events: InbandScanEvent[]): boolean {
		this.#buffer = this.#thinking.consumeUntil(this.#buffer, THINK_CLOSE, final, events);
		if (this.#thinking.open) return false;
		this.#state = "outside";
		return true;
	}

	#consumeSection(final: boolean): boolean {
		this.#skipWhitespace();
		if (this.#buffer.length === 0) return false;

		const token = this.#tokenAtStart();
		if (token === KIMI_SECTION_END) {
			this.#buffer = this.#buffer.slice(KIMI_SECTION_END.length);
			this.#state = "outside";
			return true;
		}
		if (token === KIMI_CALL_BEGIN) {
			this.#buffer = this.#buffer.slice(KIMI_CALL_BEGIN.length);
			this.#state = "header";
			return true;
		}
		if (token) {
			this.#buffer = this.#buffer.slice(token.length);
			return true;
		}

		if (!final && partialSuffixOverlapAny(this.#buffer, TOKENS) === this.#buffer.length) return false;
		this.#buffer = this.#buffer.slice(1);
		return true;
	}

	#consumeHeader(final: boolean, events: InbandScanEvent[]): boolean {
		const sep = this.#buffer.indexOf(KIMI_ARG_BEGIN);
		if (sep === -1) {
			if (final) this.#dropBufferedCall();
			return false;
		}

		const rawHeader = this.#buffer.slice(0, sep);
		this.#id = rawHeader.trim();
		this.#name = normalizeKimiFunctionName(this.#id);
		this.#rawBlock = `${KIMI_CALL_BEGIN}${rawHeader}${KIMI_ARG_BEGIN}`;
		events.push({ type: "toolStart", id: this.#id, name: this.#name });
		this.#buffer = this.#buffer.slice(sep + KIMI_ARG_BEGIN.length);
		this.#state = "args";
		return true;
	}

	#consumeArgs(final: boolean, events: InbandScanEvent[]): boolean {
		const end = this.#buffer.indexOf(KIMI_CALL_END);
		if (end === -1) {
			if (final) this.#dropBufferedCall();
			return false;
		}

		const rawArgsBlock = this.#buffer.slice(0, end);
		const rawArgs = rawArgsBlock.trim();
		events.push({
			type: "toolEnd",
			id: this.#id,
			name: this.#name,
			arguments: this.#parseArgs(rawArgs),
			rawBlock: `${this.#rawBlock}${rawArgsBlock}${KIMI_CALL_END}`,
		});
		this.#buffer = this.#buffer.slice(end + KIMI_CALL_END.length);
		this.#resetCall();
		this.#state = "section";
		return true;
	}

	#parseArgs(rawArgs: string): Record<string, unknown> {
		if (rawArgs.length === 0) return {};
		return asRecord(parseToolCallArguments(rawArgs));
	}

	#nextTokenIndex(): number {
		let best = -1;
		for (const token of TOKENS) {
			const index = this.#buffer.indexOf(token);
			if (index !== -1 && (best === -1 || index < best)) best = index;
		}
		return best;
	}

	#tokenAtStart(): string | undefined {
		for (const token of TOKENS) {
			if (this.#buffer.startsWith(token)) return token;
		}
		return undefined;
	}

	#skipWhitespace(): void {
		let i = 0;
		while (i < this.#buffer.length && isWhitespace(this.#buffer.charCodeAt(i))) i++;
		if (i > 0) this.#buffer = this.#buffer.slice(i);
	}

	#dropBufferedCall(): void {
		this.#buffer = "";
		this.#resetCall();
		this.#state = "outside";
	}

	#resetCall(): void {
		this.#id = "";
		this.#name = "";
		this.#rawBlock = "";
	}
}

function isWhitespace(cp: number): boolean {
	return cp === 0x20 || cp === 0x09 || cp === 0x0a || cp === 0x0d || cp === 0x0b || cp === 0x0c;
}

function renderToolCall(call: ToolCall, _options?: DialectRenderOptions): string {
	return kimiInvocation(call, 0);
}

function kimiInvocation(call: ToolCall, index: number): string {
	return `${KIMI_CALL_BEGIN}${kimiCallId(call.name, call.id, index)}${KIMI_ARG_BEGIN}${stringifyJson(call.arguments)}${KIMI_CALL_END}`;
}

function renderAssistantToolCalls(calls: readonly ToolCall[], _options?: DialectRenderOptions): string {
	if (calls.length === 0) return "";
	const body = calls.map((call, index) => kimiInvocation(call, index)).join("");
	return `${KIMI_SECTION_BEGIN}${body}${KIMI_SECTION_END}`;
}

function renderToolResults(results: readonly DialectToolResult[], _options?: DialectRenderOptions): string {
	return results
		.map(result =>
			kimiTurn(
				"system",
				result.name,
				`## Return of ${kimiCallId(result.name, result.id, result.index)}\n${result.text}`,
			),
		)
		.join("");
}

function renderThinking(text: string): string {
	if (!text) return "";
	return `${THINK_OPEN}\n${text}\n${THINK_CLOSE}`;
}

function renderTranscript(messages: readonly Message[], _options?: DialectRenderOptions): string {
	let out = "";
	for (let i = 0; i < messages.length;) {
		const message = messages[i]!;
		if (message.role === "assistant") {
			const parts = assistantTranscriptParts(message);
			out += kimiTurn(
				"assistant",
				"assistant",
				`${renderThinking(parts.thinking)}${parts.text}${renderAssistantToolCalls(parts.toolCalls)}`,
			);
			i++;
			continue;
		}
		if (message.role === "toolResult") {
			const run = collectToolResultRun(messages, i);
			out += renderToolResults(run.results);
			i = run.next;
			continue;
		}
		const name = message.role === "developer" ? "system" : message.role;
		const role = message.role === "developer" ? "system" : message.role;
		out += kimiTurn(role, name, messageContentText(message.content));
		i++;
	}
	return out;
}

function kimiTurn(role: "assistant" | "system" | "user", name: string, body: string): string {
	return `<|im_${role}|>${name}<|im_middle|>${body}<|im_end|>`;
}

/** Kimi's template feeds tool results back as system turns. */
const RESULT_OPEN = "<|im_system|>";

const definition: DialectDefinition = {
	dialect: "kimi",
	prompt: dialectPrompt,
	resultOpeners: [RESULT_OPEN],
	markup: literalOpeners([...TOKENS_THINK, THINK_CLOSE, RESULT_OPEN]),
	createScanner: options => new KimiInbandScanner(options),
	renderToolCall,
	renderAssistantToolCalls,
	renderToolResults,
	renderThinking,
	renderTranscript,
};

export default definition;
