import type { Message } from "../types";
import { HermesInbandScanner, renderHermesToolCall, renderHermesToolCalls } from "./hermes";
import { literalOpeners } from "./markup";
import dialectPrompt from "./qwen3.md" with { type: "text" };
import { renderChatMlTranscript, renderToolResponseResults } from "./rendering";
import type { DialectDefinition, DialectRenderOptions, InbandScannerOptions } from "./types";

const TOOL_OPEN = "<tool_call>";
const THINK_OPEN = "<think>";
const THINK_CLOSE = "</think>";
const START_TAGS = [TOOL_OPEN, THINK_OPEN] as const;

export class Qwen3InbandScanner extends HermesInbandScanner {
	constructor(options: InbandScannerOptions = {}) {
		super(options, { defaultParseThinking: true, closeThinkingOnEmptyFlush: true });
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

const RESPONSE_OPEN = "<tool_response>";

const definition: DialectDefinition = {
	dialect: "qwen3",
	prompt: dialectPrompt,
	resultOpeners: [RESPONSE_OPEN],
	markup: literalOpeners([...START_TAGS, THINK_CLOSE, RESPONSE_OPEN]),
	createScanner: options => new Qwen3InbandScanner(options),
	renderToolCall: renderHermesToolCall,
	renderAssistantToolCalls: renderHermesToolCalls,
	renderToolResults: renderToolResponseResults,
	renderThinking,
	renderTranscript,
};

export default definition;
