/**
 * Keeps live markup out of the prompt of a model whose reply text is parsed.
 *
 * A file, page or message holding markup the reply's scanners act on (a call
 * grammar, an edit payload header, a reasoning tag) would hand the model a
 * call, or a way to hide its reply, that it only has to repeat. So on the wire
 * copy of a request each such opener, as the scanners declare them
 * (`DialectDefinition.markup` and siblings), gets a zero-width space, and one
 * is taken back out of what the model copies into call arguments and visible
 * text. Stored history is never touched.
 *
 * A request is defused once ({@link withDefusedToolMarkup}, or the in-band
 * rewrite through {@link defuseInbandMessages}) and marked
 * `Context.markupDefused`. Tool definitions are not defused: they come from
 * omp or from extensions and MCP servers the user chose to trust.
 */

import type { Dialect } from "@oh-my-pi/pi-catalog/identity";
import { DEEPSEEK_ENCODER_MARKUP, DEEPSEEK_MARKUP, DEEPSEEK_MOVED_MARKUP } from "../dialect/deepseek";
import { getDialectDefinition } from "../dialect/factory";
import type { MarkupOpener } from "../dialect/markup";
import { QWEN_XML_MARKUP } from "../dialect/qwen-xml";
import { THINKING_MARKUP } from "../dialect/thinking";
import { reachesOfficialEndpoint } from "../providers/anthropic-state";
import type { Api, AssistantMessage, Context, Message, Model, ToolCall } from "../types";
import { AssistantMessageEventStream } from "./event-stream";
import { transformValue } from "./glyph-codec";
import { replyCallGrammar, type StreamMarkupHealingPattern } from "./stream-markup-healing";

const ZWSP = "\u200b";

/** An edit payload's file header, which inline edit recovery reads. */
const EDIT_PAYLOAD: MarkupOpener = { head: "@@", tail: ":open\\b" };

/** The markup of the scanner each healed call grammar is parsed by (see `MarkupHealingScanner`). */
function patternMarkup(pattern: Exclude<StreamMarkupHealingPattern, "thinking">): readonly MarkupOpener[] {
	if (pattern === "dsml") return DEEPSEEK_MARKUP;
	if (pattern === "kimi") return getDialectDefinition("kimi").markup;
	return QWEN_XML_MARKUP;
}

type TextMap = (text: string) => string;

interface Defuser {
	readonly defuse: TextMap;
	readonly restore: TextMap;
}

/** Zero-width spaces already after an opener are kept and one more is added, so taking one out is lossless. */
/** `moved` are spellings a model gives a defused opener when it copies one: restored, never written. */
function compile(openers: readonly MarkupOpener[], moved: readonly MarkupOpener[] = []): Defuser {
	const live = new RegExp(openers.map(({ head, tail }) => `${head}(?=${ZWSP}*${tail})`).join("|"), "gmu");
	const defused = new RegExp(
		[...openers, ...moved].map(({ head, tail }) => `${head}${ZWSP}(?=${ZWSP}*${tail})`).join("|"),
		"gmu",
	);
	return {
		defuse: text => text.replace(live, head => head + ZWSP),
		restore: text => (text.includes(ZWSP) ? text.replace(defused, head => head.slice(0, -1)) : text),
	};
}

interface RequestDefusers {
	/** Replayed reasoning is defused too: only where the host's encoder reads special tokens out of it. */
	readonly thinking: boolean;
	/** For messages: the markup and, where calls are text, the edit payload header. */
	readonly content: Defuser;
	/** For the system prompt, where omp documents the edit format itself: the markup alone. */
	readonly instructions: Defuser;
}

const DEFUSERS = new Map<string, RequestDefusers>();

/**
 * One layer covering everything a reply of `model` (in `dialect`, when in-band)
 * is parsed for; undefined when the reply is taken as written.
 */
function defusersFor(model: Model<Api> | undefined, dialect?: Dialect): RequestDefusers | undefined {
	// Defused as on a request that lets text calls run: the stricter spelling costs nothing when they do not.
	const grammar = model && replyCallGrammar(model, true);
	const pattern = grammar?.pattern;
	const reasoning = model !== undefined && !reachesOfficialEndpoint(model);
	const encoder = model !== undefined && readsEncoderTokens(model);
	if (!dialect && !pattern && !reasoning && !encoder) return undefined;
	const key = `${dialect ?? ""}/${pattern ?? ""}/${grammar?.runs === true}/${reasoning}/${encoder}`;
	let defusers = DEFUSERS.get(key);
	if (!defusers) {
		const markup = [
			...(dialect ? getDialectDefinition(dialect).markup : []),
			...(pattern ? patternMarkup(pattern) : []),
			...(reasoning ? THINKING_MARKUP : []),
			...(encoder ? DEEPSEEK_ENCODER_MARKUP : []),
		];
		const callsAreText = dialect !== undefined || grammar?.runs === true;
		const moved = pattern === "dsml" || encoder ? DEEPSEEK_MOVED_MARKUP : [];
		defusers = {
			thinking: encoder,
			content: compile(callsAreText ? [...markup, EDIT_PAYLOAD] : markup, moved),
			instructions: compile(markup, moved),
		};
		DEFUSERS.set(key, defusers);
	}
	return defusers;
}

/** `message` with its text and call arguments defused; itself when nothing changed. */
function defuseMessage(message: Message, defusers: RequestDefusers): Message {
	const map = defusers.content.defuse;
	let shown = message;
	if (typeof message.content === "string") {
		const content = map(message.content);
		if (content !== message.content) shown = { ...message, content } as Message;
	} else {
		let changed = false;
		const content = message.content.map(block => {
			if (block.type === "text") {
				const text = map(block.text);
				if (text === block.text) return block;
				changed = true;
				return { ...block, text };
			}
			if (block.type === "toolCall") {
				const args = transformValue(block.arguments, map) as typeof block.arguments;
				if (args === block.arguments) return block;
				changed = true;
				return { ...block, arguments: args };
			}
			if (block.type === "thinking" && defusers.thinking) {
				const thinking = map(block.thinking);
				if (thinking === block.thinking) return block;
				changed = true;
				return { ...block, thinking };
			}
			return block;
		});
		if (changed) shown = { ...message, content } as Message;
	}
	return shown;
}

/** `list` with `map` applied to each entry; `list` itself when nothing changed. */
function mapChanged<T>(list: readonly T[], map: (entry: T) => T): readonly T[] {
	let out: T[] | undefined;
	for (let index = 0; index < list.length; index++) {
		const entry = list[index]!;
		const mapped = map(entry);
		if (out) out.push(mapped);
		else if (mapped !== entry) {
			out = list.slice(0, index);
			out.push(mapped);
		}
	}
	return out ?? list;
}

/** `messages` of an in-band request defused, ahead of their rewrite into `dialect`'s text. */
export function defuseInbandMessages(
	messages: readonly Message[],
	dialect: Dialect,
	model?: Model<Api>,
): readonly Message[] {
	const defusers = defusersFor(model, dialect)!;
	return mapChanged(messages, message => defuseMessage(message, defusers));
}

/** The system prompt of an in-band request: `base` defused, then the dialect's own `instructions`, live. */
export function inbandSystemPrompt(
	base: readonly string[],
	instructions: string,
	dialect: Dialect,
	model?: Model<Api>,
): string[] {
	// The dialect's own instructions spell its syntax live, but never as tokens a DeepSeek encoder would read.
	const shown = model && readsEncoderTokens(model) ? breakEncoderTokens(instructions) : instructions;
	return [...base.map(defusersFor(model, dialect)!.instructions.defuse), shown];
}

/**
 * `value` with the defusing of what the model copied into it undone: the
 * arguments of a call an in-band reply made, or reply text that becomes a call
 * argument after the stream (a recovered edit payload).
 */
export function restoreToolMarkup<T>(value: T, model: Model<Api> | undefined, dialect?: Dialect): T {
	const restore = defusersFor(model, dialect)?.content.restore;
	return restore ? (transformValue(value, restore) as T) : value;
}

/**
 * Restore `message`'s visible text, so nothing defused is stored or shown. Only
 * once every recovery that reads that text has run: restored markup is live again.
 */
export function restoreReplyText(message: AssistantMessage, model: Model<Api>, dialect?: Dialect): void {
	const restore = defusersFor(model, dialect)?.content.restore;
	if (!restore) return;
	for (const block of message.content) {
		if (block.type === "text") block.text = restore(block.text);
	}
}

/** Whether `model`'s host reads DeepSeek's special tokens out of message text (`neutralize-deepseek-special-tokens`). */
function readsEncoderTokens(model: Model<Api>): boolean {
	const compat = model.compat;
	return (
		compat !== undefined &&
		"neutralizeDeepseekSpecialTokens" in compat &&
		compat.neutralizeDeepseekSpecialTokens === true
	);
}

const ENCODER_TOKEN = new RegExp(DEEPSEEK_ENCODER_MARKUP.map(({ head, tail }) => `${head}(?=${tail})`).join("|"), "gu");

/** `text` with live encoder tokens broken; one already defused is left as it is. */
function breakEncoderTokens(text: string): string {
	return text.includes("｜") ? text.replace(ENCODER_TOKEN, head => head + ZWSP) : text;
}

/**
 * `messages` an in-band rewrite just rendered, with the special tokens it
 * spelled into them (the model's own calls in a DeepSeek dialect) broken for a
 * host whose encoder would read them. Text already defused is left as it is.
 */
export function breakRenderedEncoderTokens(messages: Message[], model: Model<Api> | undefined): Message[] {
	if (!model || !readsEncoderTokens(model)) return messages;
	const strict = breakEncoderTokens;
	return messages.map(message => {
		if (typeof message.content === "string") return { ...message, content: strict(message.content) } as Message;
		const content = message.content.map(block =>
			block.type === "text" ? { ...block, text: strict(block.text) } : block,
		);
		return { ...message, content } as Message;
	});
}

/**
 * Run `dispatch` on `context` with its markup defused, restoring it in the
 * arguments of the calls the reply makes. A request already defused, or one
 * whose reply is taken as written, dispatches as it is.
 */
export function withDefusedToolMarkup(
	model: Model<Api>,
	context: Context,
	dispatch: (context: Context) => AssistantMessageEventStream,
): AssistantMessageEventStream {
	const defusers = context.markupDefused ? undefined : defusersFor(model);
	if (!defusers) return dispatch(context);
	const { content, instructions } = defusers;
	const systemPrompt = context.systemPrompt && mapChanged(context.systemPrompt, instructions.defuse);
	const messages = mapChanged(context.messages, message => defuseMessage(message, defusers));
	// Shown nothing defused, the model can copy nothing that needs restoring.
	if (systemPrompt === context.systemPrompt && messages === context.messages) {
		return dispatch({ ...context, markupDefused: true });
	}
	const inner = dispatch({
		...context,
		systemPrompt: systemPrompt && [...systemPrompt],
		messages: [...messages],
		markupDefused: true,
	});
	// A block is shared by its end event and the final message, and only one space per opener may come out.
	const restored = new WeakSet<ToolCall>();
	const restoreCall = (block: ToolCall): void => {
		if (restored.has(block)) return;
		restored.add(block);
		block.arguments = transformValue(block.arguments, content.restore) as ToolCall["arguments"];
	};
	const restoreCalls = (message: AssistantMessage): void => {
		for (const block of message.content) {
			if (block.type === "toolCall") restoreCall(block);
		}
	};
	const out = new AssistantMessageEventStream();
	void (async () => {
		try {
			for await (const event of inner) {
				if (event.type === "toolcall_end") restoreCall(event.toolCall);
				else if (event.type === "done") restoreCalls(event.message);
				else if (event.type === "error") restoreCalls(event.error);
				out.push(event);
			}
			if (!out.done) {
				const result = await inner.result();
				restoreCalls(result);
				out.end(result);
			}
		} catch (err) {
			if (!out.done) out.fail(err);
		}
	})();
	return out;
}
