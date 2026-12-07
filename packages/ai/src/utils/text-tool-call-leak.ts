/**
 * Removal of a tool call the model wrote as text at the end of its turn, and
 * detection of one it wrote at the end of its reasoning.
 *
 * Models on OpenAI-compatible hosts sometimes end a turn with their call written
 * into `content` instead of made as a structured call: a hermes/Qwen
 * `<tool_call>` block, Qwen3-Coder `<function=…>` markup, or a bare
 * `{"name": …, "arguments": …}` object, usually because a malformed call (an
 * unclosed string or tag) defeated the host's parser. Such a turn carries no
 * call, so the agent would stop as if the model had finished. Callers strip the
 * call before the message is committed (replaying it teaches the model to keep
 * writing calls as text, as with DSML in `./dsml-leak`) and tell the model the
 * call failed; text is never executed as a call.
 *
 * A turn with no visible text can instead end with the call inside its
 * reasoning: when the model opens the call before closing its reasoning, the
 * host's reasoning parser keeps the call as reasoning and the turn ends with
 * reasoning alone. The same check runs on the end of that reasoning, which is
 * reported but never edited.
 *
 * Detection is structural, not per model: only the end of a `stop` turn's final
 * text block (or, with no visible text, its final reasoning block) counts, the
 * call must name a tool the request offered, and code the model quoted (fences,
 * inline spans) is never a call, so an answer that shows a call as an example
 * still ends the turn.
 */

import { isRecord } from "@oh-my-pi/pi-utils";
import { matchClose, type SpanSkip } from "../dialect/bracket-scan";
import { parseCompleteToolName } from "../dialect/coercion";
import type { AssistantMessage, OpenAIResponsesHistoryPayload, ProviderPayload, Tool } from "../types";

// Code the model deliberately quoted is not a tool call: a fence of three or more
// backticks or tildes, closed by the same run or left open to the end, or an
// inline span opened and closed by backtick runs of the same length (one or two).
const QUOTED_CODE_PATTERN = /(`{3,}|~{3,})[\s\S]*?(?:\1|$)|(?<!`)(``?)(?!`)[^\n]*?(?<!`)\2(?!`)/g;
const TOOL_CALL_OPEN = "<tool_call>";
const TOOL_CALL_CLOSE = "</tool_call>";
const FUNCTION_OPEN = "<function=";
const FUNCTION_CLOSE = "</function>";
// Where a call written as text can start: a `<tool_call>` wrapper, `<function=…>`
// markup, or a JSON object that opens a line.
const CALL_START = /<tool_call>|<function=|(?<=^[ \t]*)\{(?=\s*"name"\s*:)/gm;
// `<function=NAME>`, bare or as the body of a `<tool_call>` wrapper, followed by
// call structure (a `<parameter=` tag or `</function>`), so a tag named in prose is not a call.
const FUNCTION_HEAD = /^\s*<function=([^\s<>]+)>(?=\s*(?:<parameter=|<\/function>))/;
// A bare JSON call names its tool first, then its arguments under any of the keys models use for them.
const JSON_CALL_HEAD = /^\{\s*"name"\s*:\s*"(?:\\.|[^"\\])*"\s*,\s*"(?:arguments|args|parameters)"\s*:/;
// Closing brackets a malformed JSON call leaves after its object (mismatched nesting).
const STRAY_JSON_CLOSERS = /(?:\s*[\]}])*/y;
const NON_WHITESPACE = /\S/g;
const HAS_NON_WHITESPACE = /\S/;

/** Spans of `text` the model deliberately quoted as code (fences, inline code), in text order. */
export function quotedCodeSpans(text: string) {
	return text.matchAll(QUOTED_CODE_PATTERN);
}

/** One call written as text: the tool it names and the index just past it (the text length when it never closed). */
interface TextCall {
	readonly name: string;
	readonly end: number;
}

type TextCallParser = (text: string, at: number) => TextCall | undefined;

/** A `<tool_call>` block at `at`, named by its hermes JSON or Qwen `<function=…>` body. */
const parseWrappedCall: TextCallParser = (text, at) => {
	if (!text.startsWith(TOOL_CALL_OPEN, at)) return undefined;
	const bodyStart = at + TOOL_CALL_OPEN.length;
	const close = text.indexOf(TOOL_CALL_CLOSE, bodyStart);
	const body = close === -1 ? text.slice(bodyStart) : text.slice(bodyStart, close);
	const name = parseCompleteToolName(body) ?? FUNCTION_HEAD.exec(body)?.[1];
	if (name === undefined) return undefined;
	return { name, end: close === -1 ? text.length : close + TOOL_CALL_CLOSE.length };
};

/** Bare Qwen3-Coder `<function=…>` markup at `at`. */
const parseFunctionCall: TextCallParser = (text, at) => {
	if (!text.startsWith(FUNCTION_OPEN, at)) return undefined;
	const name = FUNCTION_HEAD.exec(text.slice(at))?.[1];
	if (name === undefined) return undefined;
	const close = text.indexOf(FUNCTION_CLOSE, at);
	return { name, end: close === -1 ? text.length : close + FUNCTION_CLOSE.length };
};

/**
 * A bare JSON call object at `at`, with any stray closing brackets after it; one
 * whose string or braces never close runs to the end of the text.
 */
const parseJsonCall: TextCallParser = (text, at) => {
	const rest = text.slice(at);
	const name = JSON_CALL_HEAD.test(rest) ? parseCompleteToolName(rest) : undefined;
	if (name === undefined) return undefined;
	const close = matchClose(text, at, "{", "}", skipJsonString);
	if (close === -1) return { name, end: text.length };
	STRAY_JSON_CLOSERS.lastIndex = close + 1;
	STRAY_JSON_CLOSERS.exec(text);
	return { name, end: STRAY_JSON_CLOSERS.lastIndex };
};

/** Index just past the JSON string opening at `i` (the text length when it never closes); -1 when none opens there. */
const skipJsonString: SpanSkip = (text, i) => {
	if (text[i] !== '"') return -1;
	for (let j = i + 1; j < text.length; j++) {
		if (text[j] === "\\") j++;
		else if (text[j] === '"') return j + 1;
	}
	return text.length;
};

/** Names of the calls running from `start` to the end of `text` with only whitespace between them; `undefined` when anything else is there. */
function trailingCallNames(text: string, start: number, parse: TextCallParser): string[] | undefined {
	const names: string[] = [];
	for (let at = start; at < text.length;) {
		const call = parse(text, at);
		if (call === undefined) return undefined;
		names.push(call.name);
		NON_WHITESPACE.lastIndex = call.end;
		at = NON_WHITESPACE.exec(text)?.index ?? text.length;
	}
	return names;
}

/** Where the calls `text` ends with start, outside quoted code, and the first offered tool they name. */
function findTrailingTextToolCall(
	text: string,
	isOffered: (name: string) => boolean,
): { start: number; tool: string } | undefined {
	let quoted: RegExpExecArray[] | undefined;
	for (const match of text.matchAll(CALL_START)) {
		const start = match.index;
		quoted ??= [...quotedCodeSpans(text)];
		if (quoted.some(span => start >= span.index && start < span.index + span[0].length)) continue;
		const parse =
			match[0] === TOOL_CALL_OPEN
				? parseWrappedCall
				: match[0] === FUNCTION_OPEN
					? parseFunctionCall
					: parseJsonCall;
		const names = trailingCallNames(text, start, parse);
		if (names === undefined) continue;
		// The earliest start covers every later one, so its names decide.
		const tool = names.find(isOffered);
		return tool === undefined ? undefined : { start, tool };
	}
	return undefined;
}

/** Text a Responses `message` content part contributes to the message's text block (see `finalizeMessageText`). */
function partText(part: unknown): string {
	if (!isRecord(part)) return "";
	const text = part.type === "output_text" ? part.text : part.refusal;
	return typeof text === "string" ? text : "";
}

/**
 * `payload` with the trailing call cut from its last `message` item as well:
 * same-model replay sends these items verbatim, so a call cut only from
 * `content` would go back to the model as it was written. The message's text
 * block joins all of the item's parts, so the call is found in that joined text
 * and every part from the cut on is shortened or dropped.
 * `undefined` when it is not a Responses payload or that text ends in no such call.
 */
function cutPayloadTextToolCall(
	payload: ProviderPayload | undefined,
	isOffered: (name: string) => boolean,
): OpenAIResponsesHistoryPayload | undefined {
	if (payload?.type !== "openaiResponsesHistory") return undefined;
	const index = payload.items.findLastIndex(item => item.type === "message");
	const item = payload.items[index];
	const parts: unknown = item?.content;
	if (!item || !Array.isArray(parts)) return undefined;
	const texts = parts.map(partText);
	const joined = texts.join("");
	const call = findTrailingTextToolCall(joined, isOffered);
	if (call === undefined) return undefined;
	const keep = joined.slice(0, call.start).trimEnd().length;
	const content: unknown[] = [];
	let offset = 0;
	for (const [i, part] of parts.entries()) {
		const text = texts[i]!;
		if (offset + text.length <= keep) content.push(part);
		else if (offset < keep && isRecord(part)) {
			content.push({ ...part, [part.type === "output_text" ? "text" : "refusal"]: text.slice(0, keep - offset) });
		} else break;
		offset += text.length;
	}
	const items =
		content.length > 0 ? payload.items.with(index, { ...item, content }) : payload.items.toSpliced(index, 1);
	return { ...payload, items };
}

/**
 * Strip the tool call `message` wrote as text at the end of its final text
 * block, when the turn ended (`stop`) without a structured call and the call
 * names one of `tools`. The block keeps the text before the call and is dropped
 * when nothing else is left; the native Responses replay payload is cut the same
 * way. Returns the first offered tool the call names, or `undefined` when the
 * turn ended normally (no such call, or one naming only unknown tools).
 */
export function removeTrailingTextToolCall(
	message: AssistantMessage,
	tools: readonly Pick<Tool, "name">[],
): string | undefined {
	if (message.stopReason !== "stop" || message.content.some(block => block.type === "toolCall")) return undefined;
	const index = message.content.findLastIndex(block => block.type === "text");
	const block = message.content[index];
	if (block?.type !== "text") return undefined;
	const isOffered = (name: string): boolean => tools.some(tool => tool.name === name);
	const call = findTrailingTextToolCall(block.text, isOffered);
	if (call === undefined) return undefined;
	const text = block.text.slice(0, call.start).trimEnd();
	message.content =
		text.length > 0 ? message.content.with(index, { ...block, text }) : message.content.toSpliced(index, 1);
	const payload = cutPayloadTextToolCall(message.providerPayload, isOffered);
	if (payload) message.providerPayload = payload;
	return call.tool;
}

/**
 * The first offered tool named by calls `message` wrote at the end of its
 * reasoning instead of making them: the turn ended (`stop`) with no structured
 * call and no visible text (whitespace-only text blocks aside), and its last
 * non-blank thinking block ends in calls of the shapes
 * {@link removeTrailingTextToolCall} reads, outside quoted code, naming one of
 * `tools`. `undefined` when the turn ended any other way.
 *
 * The reasoning is left as it is: a provider that signs or checks replayed
 * reasoning (Anthropic's thinking signatures, for one) rejects an edited copy,
 * and replay sends the call as reasoning, never as a call the next request
 * must answer.
 */
export function findTrailingReasoningToolCall(
	message: AssistantMessage,
	tools: readonly Pick<Tool, "name">[],
): string | undefined {
	if (message.stopReason !== "stop") return undefined;
	let reasoning: string | undefined;
	for (const block of message.content) {
		if (block.type === "toolCall" || (block.type === "text" && HAS_NON_WHITESPACE.test(block.text))) return undefined;
		if (block.type === "thinking" && HAS_NON_WHITESPACE.test(block.thinking)) reasoning = block.thinking;
	}
	if (reasoning === undefined) return undefined;
	return findTrailingTextToolCall(reasoning, name => tools.some(tool => tool.name === name))?.tool;
}
