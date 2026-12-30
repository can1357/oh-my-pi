import { literalOpeners } from "./markup";
import { parseJsonWithRepair } from "@oh-my-pi/pi-utils";
import type { Message, ToolCall } from "../types";
import { parseToolCallArguments } from "../utils/tool-call-arguments";
import { asRecord, mintToolCallId, parseCompleteToolName, scanToOpener } from "./coercion";
import dialectPrompt from "./hermes.md" with { type: "text" };
import { renderChatMlTranscript, renderDelimitedThinking, renderToolResponseResults, stringifyJson } from "./rendering";
import { TerminatorWait } from "./terminator-wait";
import { ThinkingBlock } from "./thinking-block";
import type {
	DialectDefinition,
	DialectRenderOptions,
	InbandScanEvent,
	InbandScanner,
	InbandScannerOptions,
} from "./types";

const TOOL_OPEN = "<tool_call>";
const TOOL_CLOSE = "</tool_call>";
const THINK_OPEN = "<think>";
const THINK_CLOSE = "</think>";
const HOLD_TAGS = [TOOL_OPEN, TOOL_CLOSE, THINK_OPEN, THINK_CLOSE] as const;
const OPEN_TAGS = [TOOL_OPEN] as const;
const OPEN_TAGS_THINK = [TOOL_OPEN, THINK_OPEN] as const;

export interface HermesScannerConfig {
	readonly defaultParseThinking: boolean;
	readonly holdTags?: readonly string[];
	readonly closeThinkingOnEmptyFlush?: boolean;
}

export class HermesInbandScanner implements InbandScanner {
	#buffer = "";
	#inside = false;
	#id = "";
	#name = "";
	#started = false;
	readonly #parseThinking: boolean;
	readonly #holdTags: readonly string[] | undefined;
	readonly #closeThinkingOnEmptyFlush: boolean;
	readonly #thinking = new ThinkingBlock();
	readonly #closeWait = new TerminatorWait();

	constructor(
		options: InbandScannerOptions = {},
		config: HermesScannerConfig = { defaultParseThinking: false, holdTags: HOLD_TAGS },
	) {
		this.#parseThinking = config.defaultParseThinking
			? options.parseThinking !== false
			: options.parseThinking === true;
		this.#holdTags = config.holdTags;
		this.#closeThinkingOnEmptyFlush = config.closeThinkingOnEmptyFlush === true;
	}

	feed(text: string): InbandScanEvent[] {
		if (text.length === 0) return [];
		if (this.#closeWait.absorb(text)) return [];
		this.#buffer = this.#closeWait.release(this.#buffer) + text;
		const events = this.#consume(false);
		if (this.#inside && this.#started && !this.#thinking.open) this.#closeWait.arm(TOOL_CLOSE, this.#buffer);
		return events;
	}

	flush(): InbandScanEvent[] {
		this.#buffer = this.#closeWait.release(this.#buffer);
		return this.#consume(true);
	}

	#consume(final: boolean): InbandScanEvent[] {
		const events: InbandScanEvent[] = [];
		while (this.#buffer.length > 0) {
			if (this.#thinking.open) {
				this.#buffer = this.#thinking.consumeUntil(this.#buffer, THINK_CLOSE, final, events);
				if (this.#thinking.open) break;
				continue;
			}

			if (!this.#inside) {
				const { rest, opener } = scanToOpener(
					this.#buffer,
					this.#parseThinking ? OPEN_TAGS_THINK : OPEN_TAGS,
					final,
					events,
					this.#holdTags,
				);
				this.#buffer = rest;
				if (opener === undefined) break;
				if (opener === THINK_OPEN) {
					this.#thinking.start(events);
					continue;
				}
				this.#inside = true;
				this.#id = mintToolCallId();
				this.#name = "";
				this.#started = false;
				continue;
			}

			const close = this.#buffer.indexOf(TOOL_CLOSE);
			const body = close === -1 ? this.#buffer : this.#buffer.slice(0, close);
			if (!this.#started) this.#tryStart(body, events);
			if (close === -1) {
				if (final) this.#reset();
				break;
			}

			emitHermesToolCall(body, this.#id, this.#started, events);
			this.#buffer = this.#buffer.slice(close + TOOL_CLOSE.length);
			this.#reset();
		}
		if (final && this.#closeThinkingOnEmptyFlush && this.#thinking.open) {
			this.#thinking.end(events);
		}
		return events;
	}

	#tryStart(body: string, events: InbandScanEvent[]): void {
		const name = parseCompleteToolName(body);
		if (!name) return;
		this.#name = name;
		this.#started = true;
		events.push({ type: "toolStart", id: this.#id, name: this.#name });
	}

	#reset(): void {
		this.#inside = false;
		this.#id = "";
		this.#name = "";
		this.#started = false;
	}
}

function parseHermesToolCall(body: string): { name: string; arguments: Record<string, unknown> } | undefined {
	try {
		const parsed = parseJsonWithRepair<{ name?: unknown; arguments?: unknown }>(body.trim());
		if (typeof parsed.name !== "string" || parsed.name.length === 0) return undefined;
		let args = parsed.arguments;
		if (typeof args === "string") {
			args = parseToolCallArguments(args);
		}
		return { name: parsed.name, arguments: asRecord(args) };
	} catch {
		return undefined;
	}
}

/**
 * Emits the `toolEnd` of a complete `<tool_call>` JSON body (preceded by its
 * `toolStart` when the name never streamed); shared with qwen3, which speaks
 * the same tool-call format.
 */
export function emitHermesToolCall(body: string, id: string, started: boolean, events: InbandScanEvent[]): void {
	const parsed = parseHermesToolCall(body);
	if (!parsed) return;
	if (!started) events.push({ type: "toolStart", id, name: parsed.name });
	events.push({
		type: "toolEnd",
		id,
		name: parsed.name,
		arguments: parsed.arguments,
		rawBlock: `${TOOL_OPEN}${body}${TOOL_CLOSE}`,
	});
}

/** One `<tool_call>` JSON block; shared with qwen3. */
export function renderHermesToolCall(call: ToolCall): string {
	return `${TOOL_OPEN}\n${stringifyJson({ name: call.name, arguments: call.arguments })}\n${TOOL_CLOSE}`;
}

/** Parallel calls as newline-separated `<tool_call>` blocks; shared with qwen3. */
export function renderHermesToolCalls(calls: readonly ToolCall[]): string {
	return calls.map(renderHermesToolCall).join("\n");
}

function renderThinking(text: string): string {
	return renderDelimitedThinking(THINK_OPEN, THINK_CLOSE, text);
}

function renderTranscript(messages: readonly Message[], options: DialectRenderOptions = {}): string {
	return renderChatMlTranscript(messages, options, {
		toolResultRole: "tool",
		renderThinking,
		renderCalls: renderHermesToolCalls,
		renderResultsBody: renderToolResponseResults,
	});
}

const RESPONSE_OPEN = "<tool_response>";

const definition: DialectDefinition = {
	dialect: "hermes",
	prompt: dialectPrompt,
	resultOpeners: [RESPONSE_OPEN],
	markup: literalOpeners([...HOLD_TAGS, RESPONSE_OPEN]),
	createScanner: options => new HermesInbandScanner(options),
	renderToolCall: renderHermesToolCall,
	renderAssistantToolCalls: renderHermesToolCalls,
	renderToolResults: renderToolResponseResults,
	renderThinking,
	renderTranscript,
};

export default definition;
