import type { Message } from "../types";
import { emitTextHolding, mintToolCallId, parseCompleteToolName } from "./coercion";
import { emitHermesToolCall, renderHermesToolCall, renderHermesToolCalls } from "./hermes";
import dialectPrompt from "./qwen3.md" with { type: "text" };
import { renderChatMlTranscript, renderToolResponseResults } from "./rendering";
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

const TOOL_START_TAGS = [TOOL_OPEN] as const;
const START_TAGS = [TOOL_OPEN, THINK_OPEN] as const;

type State = "outside" | "thinking" | "tool";

export class Qwen3InbandScanner implements InbandScanner {
	#buffer = "";
	#state: State = "outside";
	#id = "";
	#name = "";
	#started = false;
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
		if (this.#state === "tool" && this.#started) this.#closeWait.arm(TOOL_CLOSE, this.#buffer);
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
		const tool = this.#buffer.indexOf(TOOL_OPEN);
		const think = this.#parseThinking ? this.#buffer.indexOf(THINK_OPEN) : -1;
		let start = tool;
		let isThink = false;
		if (think !== -1 && (start === -1 || think < start)) {
			start = think;
			isThink = true;
		}

		if (start === -1) {
			const tags = this.#parseThinking ? START_TAGS : TOOL_START_TAGS;
			this.#buffer = emitTextHolding(this.#buffer, tags, final, events);
			return;
		}

		if (start > 0) events.push({ type: "text", text: this.#buffer.slice(0, start) });
		if (isThink) {
			this.#buffer = this.#buffer.slice(start + THINK_OPEN.length);
			this.#state = "thinking";
			this.#thinking.start(events);
			return;
		}

		this.#buffer = this.#buffer.slice(start + TOOL_OPEN.length);
		this.#state = "tool";
		this.#id = mintToolCallId();
		this.#name = "";
		this.#started = false;
	}

	#consumeThinking(final: boolean, events: InbandScanEvent[]): void {
		this.#buffer = this.#thinking.consumeUntil(this.#buffer, THINK_CLOSE, final, events);
		if (!this.#thinking.open) this.#state = "outside";
	}

	#consumeTool(final: boolean, events: InbandScanEvent[]): void {
		const close = this.#buffer.indexOf(TOOL_CLOSE);
		const body = close === -1 ? this.#buffer : this.#buffer.slice(0, close);
		if (!this.#started) this.#tryStart(body, events);
		if (close === -1) {
			if (final) this.#resetTool();
			return;
		}

		emitHermesToolCall(body, this.#id, this.#started, events);
		this.#buffer = this.#buffer.slice(close + TOOL_CLOSE.length);
		this.#resetTool();
	}

	#tryStart(body: string, events: InbandScanEvent[]): void {
		const name = parseCompleteToolName(body);
		if (!name) return;
		this.#name = name;
		this.#started = true;
		events.push({ type: "toolStart", id: this.#id, name: this.#name });
	}

	#resetTool(): void {
		this.#state = "outside";
		this.#id = "";
		this.#name = "";
		this.#started = false;
	}
}

function renderThinking(text: string): string {
	if (!text) return "";
	return `${THINK_OPEN}\n${text}\n${THINK_CLOSE}`;
}

function renderTranscript(messages: readonly Message[], options: DialectRenderOptions = {}): string {
	return renderChatMlTranscript(messages, options, {
		toolResultRole: "user",
		renderThinking,
		renderCalls: renderHermesToolCalls,
		renderResultsBody: renderToolResponseResults,
	});
}

const definition: DialectDefinition = {
	dialect: "qwen3",
	prompt: dialectPrompt,
	createScanner: options => new Qwen3InbandScanner(options),
	renderToolCall: renderHermesToolCall,
	renderAssistantToolCalls: renderHermesToolCalls,
	renderToolResults: renderToolResponseResults,
	renderThinking,
	renderTranscript,
};

export default definition;
