import { isReplayableToolCall } from "../providers/transform-messages";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	CursorExecHandlers,
	Message,
	TextContent,
	Tool,
	ToolCall,
	UserContentBlock,
} from "../types";
import { getStreamingPartialJson, setStreamingPartialJson } from "./block-symbols";
import { AssistantMessageEventStream } from "./event-stream";
import glyphNotice from "./glyph-notice.md" with { type: "text" };

const GLYPH_OPEN = "⟦";
const GLYPH_ESCAPE = "⟦E⟧";
const GLYPH_ENCODE_PRECHECK = /[\uE000-\uF8FF\u{F0000}-\u{10FFFD}]|⟦(?=(?:U[0-9a-fA-F]{4,6}|E)⟧)/u;
const GLYPH_ENCODE_PATTERN =
	/([\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}])|⟦(?=(?:U[0-9a-fA-F]{4,6}|E)⟧)/gu;
const GLYPH_DECODE_PATTERN = /⟦E⟧|⟦U([0-9a-fA-F]{4,6})⟧/gu;

/** A trailing token or escape prefix that a later delta may still complete; sticky, tested at the last opener. */
const GLYPH_PENDING_TAIL = /⟦(?:U[0-9a-fA-F]{0,6}|E)?$/uy;

const kGlyphEncoded = Symbol("provider.context.glyphEncoded");

interface GlyphEncodedContext extends Context {
	[kGlyphEncoded]: true;
}

/** Per-request glyph codec applied at the provider wire boundary. */
export interface GlyphCodec {
	/**
	 * Context with model-bound glyphs encoded. The convention notice goes on the first encoded system prompt;
	 * without one, on every encoded tool description and once in the messages. There it goes on the first user,
	 * developer or tool-result text that is encoded or follows an encoded reply; a reply is replayed as written.
	 * Text that is dropped or cleared later can carry the notice, but the next such text then carries it again.
	 * After a native compaction summary, everything up to the last reply kept from before it is only encoded:
	 * signed thinking there is bound to those bytes. The first text after that reply carries the notice instead.
	 */
	context: Context;
	/** Decodes glyph tokens live: text and tool-call deltas, partial snapshots, completed tool calls, and the terminal message. */
	wrap(inner: AssistantMessageEventStream): AssistantMessageEventStream;
	/** Decodes Cursor Pi calls and encodes their provider-bound results. */
	wrapCursorExecHandlers(handlers: CursorExecHandlers): CursorExecHandlers;
	/** Whether this request has encoded at least one glyph or literal token prefix. */
	active: boolean;
}

/** Encode one string; returns the same reference when nothing changed. */
export function encodeGlyphText(text: string): string {
	return encodeGlyphTextInto(text);
}

/** Decodes glyph tokens and unescapes `⟦E⟧` to `⟦`. */
export function decodeGlyphText(text: string): string {
	return text.replace(GLYPH_DECODE_PATTERN, (token: string, hex: string | undefined) => {
		if (token === GLYPH_ESCAPE) return GLYPH_OPEN;
		const codepoint = Number.parseInt(hex ?? "", 16);
		return codepoint > 0x10ffff ? token : String.fromCodePoint(codepoint);
	});
}

/**
 * Encode a context for the provider wire without mutating stored history.
 * Reapplying it to the returned branded context is an inert identity pass.
 * `retainedReplyAt` is the earliest time of the replies that already follow these messages, for a request that
 * ends inside the conversation (`AnthropicCompactionRequest.retainedReplyAt`).
 */
export function applyGlyphCodec(context: Context, retainedReplyAt?: number): GlyphCodec {
	if (isGlyphEncodedContext(context)) {
		return {
			context,
			wrap: inner => inner,
			wrapCursorExecHandlers: handlers => handlers,
			active: false,
		};
	}

	let active = false;
	let noticeAdded = false;
	let systemPrompt = context.systemPrompt;
	let messages = context.messages;

	// Context.systemPrompt is typed string[], but legacy (earendil-works)
	// extensions pass a bare string; provider paths tolerate it via
	// normalizeSystemPrompts, so normalize here before iterating.
	const rawSystemPrompt = context.systemPrompt;
	const sourceSystemPrompt = typeof rawSystemPrompt === "string" ? [rawSystemPrompt] : rawSystemPrompt;
	if (sourceSystemPrompt !== undefined) {
		let output = sourceSystemPrompt;
		for (const [index, prompt] of sourceSystemPrompt.entries()) {
			const encoded = encodeGlyphText(prompt);
			if (encoded === prompt) continue;
			active = true;
			if (output === sourceSystemPrompt) output = [...sourceSystemPrompt];
			output[index] = noticeAdded ? encoded : appendGlyphNotice(encoded);
			noticeAdded = true;
		}
		systemPrompt = output;
	}

	// A definition can move between these lists, or into a control message, and has to keep its bytes: each
	// carries its own notice, and the notice in the messages does not depend on them.
	const systemNotice = noticeAdded;
	const encodeTools = (source: Tool[] | undefined): Tool[] | undefined => {
		if (source === undefined) return undefined;
		const output = mapChangedBlocks(source, tool => encodeTool(tool, !systemNotice));
		if (output !== source) active = true;
		return output;
	};
	const tools = encodeTools(context.tools);
	const inactiveTools = encodeTools(context.inactiveTools);
	const supersededTools = encodeTools(context.supersededTools);

	// Tokens were sent in text that cannot carry the notice, so the next text that can has to.
	let unexplained = false;
	let keptThrough = -1;
	let sendsBlankText = false;
	const encodeInputText = (text: string): string => {
		const encoded = encodeGlyphText(text);
		if (noticeAdded || (encoded === text && !unexplained)) return encoded;
		if (!sendsBlankText && text.trim().length === 0) return encoded;
		noticeAdded = true;
		return appendGlyphNotice(encoded);
	};
	for (const [index, message] of context.messages.entries()) {
		const summary = isCompactionSummary(message);
		if (summary) {
			// The compaction block replaces this text and everything before it.
			noticeAdded = systemNotice;
			unexplained = false;
			keptThrough = lastKeptReply(context.messages, index, retainedReplyAt);
		}
		const encodeOnly = message.role === "assistant" || (!summary && index <= keptThrough);
		// Blank user and developer text is dropped. A blank tool result is sent, and Claude may answer it next.
		sendsBlankText = message.role === "toolResult";
		const noticeBefore = noticeAdded;
		const encoded = transformMessage(message, encodeOnly ? encodeGlyphText : encodeInputText);
		if (encoded === message) continue;
		if (noticeAdded && !noticeBefore) noticeAdded = !summary && keepsInputText(context.messages, index);
		active = true;
		unexplained ||= encodeOnly || summary;
		if (messages === context.messages) messages = [...context.messages];
		messages[index] = encoded;
	}

	const encodedContext: GlyphEncodedContext = {
		...context,
		...(systemPrompt === undefined ? {} : { systemPrompt }),
		...(tools === undefined ? {} : { tools }),
		...(inactiveTools === undefined ? {} : { inactiveTools }),
		...(supersededTools === undefined ? {} : { supersededTools }),
		messages,
		[kGlyphEncoded]: true,
	};
	let cursorHandlersWrapped = false;
	return {
		context: encodedContext,
		wrap(inner) {
			return active || cursorHandlersWrapped ? wrapGlyphStream(inner) : inner;
		},
		wrapCursorExecHandlers(handlers) {
			cursorHandlersWrapped = true;
			const wrapped = createCursorExecHandlersCodec(handlers, () => {
				active = true;
			});
			return wrapped;
		},
		get active() {
			return active;
		},
	};
}

function encodeGlyphTextInto(text: string): string {
	if (!GLYPH_ENCODE_PRECHECK.test(text)) return text;
	return text.replace(GLYPH_ENCODE_PATTERN, (match: string, glyph: string | undefined) => {
		if (glyph === undefined) return GLYPH_ESCAPE;
		const codepoint = glyph.codePointAt(0);
		return codepoint === undefined ? match : `⟦U${codepoint.toString(16)}⟧`;
	});
}

function appendGlyphNotice(text: string): string {
	return `${text}\n\n${glyphNotice}`;
}

function isGlyphEncodedContext(context: Context): context is GlyphEncodedContext {
	return kGlyphEncoded in context;
}

function isCompactionSummary(message: Message): boolean {
	return (
		(message.role === "user" || message.role === "developer") &&
		message.providerPayload?.type === "anthropicCompaction"
	);
}

/**
 * Index of the last reply kept from before the summary at `summaryIndex`, or `summaryIndex` without one. Goes by
 * replies because input times do not tell: a prompt can be stamped before the compaction that runs ahead of it,
 * and a replayed reminder after it. `completedAt` is local time; `timestamp` can come from a gateway's clock.
 */
function lastKeptReply(
	messages: readonly Message[],
	summaryIndex: number,
	retainedReplyAt: number | undefined,
): number {
	const savedAt = messages[summaryIndex]!.timestamp;
	if (retainedReplyAt !== undefined && retainedReplyAt <= savedAt) return messages.length - 1;
	for (let i = messages.length - 1; i > summaryIndex; i--) {
		const message = messages[i]!;
		if (message.role === "assistant" && (message.completedAt ?? message.timestamp) <= savedAt) return i;
	}
	return summaryIndex;
}

/**
 * Whether the input text at `index` stays in the conversation: a turn-scoped message is cleared at the next
 * user message, and `transformMessages` drops a tool result whose call it cannot pair or replay. Reads only
 * the history up to `index`, so the answer holds as the conversation grows.
 */
function keepsInputText(messages: readonly Message[], index: number): boolean {
	const message = messages[index]!;
	if (message.role === "assistant") return false;
	if (message.role !== "toolResult") {
		const payload = message.providerPayload;
		return payload?.type !== "anthropicMessage" || payload.clearAt !== "next_user_message";
	}
	for (let i = index - 1; i >= 0; i--) {
		const prior = messages[i]!;
		// A call keeps one result.
		if (prior.role === "toolResult" && prior.toolCallId === message.toolCallId) return false;
		if (prior.role !== "assistant") continue;
		// A repeated id pairs by order, so every call that has it must replay.
		const calls = prior.content.filter(block => block.type === "toolCall" && block.id === message.toolCallId);
		return calls.length > 0 && calls.every(call => call.type === "toolCall" && isReplayableToolCall(call));
	}
	return false;
}

type GlyphTextTransform = (text: string) => string;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/** `value` with every string in it (keys included) mapped by `transform`; `value` itself when nothing changed. */
export function transformValue(value: unknown, transform: GlyphTextTransform): unknown {
	if (typeof value === "string") return transform(value);
	if (Array.isArray(value)) {
		const input: readonly unknown[] = value;
		let output: unknown[] | undefined;
		for (const [index, item] of input.entries()) {
			const transformed = transformValue(item, transform);
			if (output !== undefined) {
				output.push(transformed);
			} else if (transformed !== item) {
				output = input.slice(0, index);
				output.push(transformed);
			}
		}
		return output ?? value;
	}
	return isPlainRecord(value) ? transformRecord(value, transform) : value;
}

function transformRecord(input: Record<string, unknown>, transform: GlyphTextTransform): Record<string, unknown> {
	let output: Record<string, unknown> | undefined;
	for (const key in input) {
		const value = input[key];
		const transformedKey = transform(key);
		const transformedValue = transformValue(value, transform);
		if (output === undefined && (transformedKey !== key || transformedValue !== value)) {
			output = {};
			for (const priorKey in input) {
				if (priorKey === key) break;
				output[priorKey] = input[priorKey];
			}
		}
		if (output !== undefined) output[transformedKey] = transformedValue;
	}
	return output ?? input;
}

/** Maps blocks through `transformBlock`, copying the array only from the first changed block; unchanged content keeps its identity. */
function mapChangedBlocks<T>(content: T[], transformBlock: (block: T) => T): T[] {
	let output: T[] | undefined;
	for (const [index, block] of content.entries()) {
		const transformed = transformBlock(block);
		if (output !== undefined) {
			output.push(transformed);
		} else if (transformed !== block) {
			output = content.slice(0, index);
			output.push(transformed);
		}
	}
	return output ?? content;
}

function transformTextBlock(block: TextContent, transform: GlyphTextTransform): TextContent {
	const text = transform(block.text);
	return text === block.text ? block : { ...block, text };
}

function transformTextBlocks(content: UserContentBlock[], transform: GlyphTextTransform): UserContentBlock[] {
	return mapChangedBlocks(content, block => (block.type === "text" ? transformTextBlock(block, transform) : block));
}

function transformAssistantContent(
	content: AssistantMessage["content"],
	transform: GlyphTextTransform,
): AssistantMessage["content"] {
	return mapChangedBlocks(content, block => {
		if (block.type === "text") return transformTextBlock(block, transform);
		if (block.type === "toolCall") {
			const args = transformRecord(block.arguments, transform);
			if (args !== block.arguments) return { ...block, arguments: args };
		}
		return block;
	});
}

function transformMessage(message: Message, transform: GlyphTextTransform): Message {
	switch (message.role) {
		case "user":
		case "developer": {
			const content =
				typeof message.content === "string"
					? transform(message.content)
					: transformTextBlocks(message.content, transform);
			return content === message.content ? message : { ...message, content };
		}
		case "toolResult": {
			const content = transformTextBlocks(message.content, transform);
			return content === message.content ? message : { ...message, content };
		}
		case "assistant": {
			const content = transformAssistantContent(message.content, transform);
			return content === message.content ? message : { ...message, content };
		}
	}
}

function encodeTool(tool: Tool, withNotice: boolean): Tool {
	const encoded = encodeGlyphText(tool.description);
	if (encoded === tool.description) return tool;
	return { ...tool, description: withNotice ? appendGlyphNotice(encoded) : encoded };
}

function decodeAssistantMessageInPlace(message: AssistantMessage): void {
	for (const block of message.content) {
		if (block.type === "text") {
			block.text = decodeGlyphText(block.text);
			continue;
		}
		if (block.type !== "toolCall") continue;
		block.arguments = transformRecord(block.arguments, decodeGlyphText);
		const partialJson = getStreamingPartialJson(block);
		if (partialJson !== undefined) setStreamingPartialJson(block, decodeGlyphText(partialJson));
	}
}

/** Decoded copy of a tool call, or the block itself when it carries no tokens. */
function decodeToolCall(block: ToolCall): ToolCall {
	const args = transformRecord(block.arguments, decodeGlyphText);
	const partialJson = getStreamingPartialJson(block);
	const json = partialJson === undefined ? undefined : decodeGlyphText(partialJson);
	if (args === block.arguments && json === partialJson) return block;
	const decoded: ToolCall = { ...block, arguments: args };
	if (json !== undefined) setStreamingPartialJson(decoded, json);
	return decoded;
}

/** Decodes one streamed block incrementally, holding back a token split across deltas. */
class GlyphDeltaDecoder {
	#pending = "";

	/** Decodes everything in the held-back tail plus `delta` that no later delta can still change. */
	push(delta: string): string {
		const text = this.#pending + delta;
		const open = text.lastIndexOf(GLYPH_OPEN);
		let cut = text.length;
		if (open >= 0) {
			GLYPH_PENDING_TAIL.lastIndex = open;
			if (GLYPH_PENDING_TAIL.test(text)) cut = open;
		}
		this.#pending = text.slice(cut);
		return decodeGlyphText(cut === text.length ? text : text.slice(0, cut));
	}

	/** Releases the held-back tail verbatim: an unfinished token is literal text. */
	flush(): string {
		const tail = this.#pending;
		this.#pending = "";
		return tail;
	}
}

/** Decode state for one streamed text or tool-call block. */
interface GlyphChannel {
	kind: "text" | "toolCall";
	decoder: GlyphDeltaDecoder;
	/** Decoded text forwarded so far; text blocks only. */
	text: string;
	/** Whether a delta carried a token opener; tool-call stand-ins are only rebuilt then. */
	tokens: boolean;
	/** Decoded stand-in for the provider's block in forwarded partials. */
	view?: AssistantMessage["content"][number];
}

/**
 * Re-projects a provider stream with glyph tokens decoded as they arrive, so
 * delta consumers (side-channel replies, argument streams) and partial
 * snapshots (live rendering, speculation) never see wire tokens.
 *
 * Provider-owned blocks are never mutated mid-stream — the provider keeps
 * appending to them — so decoded stand-ins are swapped into each forwarded
 * partial instead. The terminal message is decoded in place once. Thinking
 * stays encoded, matching {@link decodeAssistantMessageInPlace}.
 */
class GlyphStreamProjector {
	readonly #out: AssistantMessageEventStream;
	readonly #channels = new Map<number, GlyphChannel>();
	/** Set once any block has a stand-in; until then events pass through untouched. */
	#projected = false;

	constructor(out: AssistantMessageEventStream) {
		this.#out = out;
	}

	push(event: AssistantMessageEvent): void {
		switch (event.type) {
			case "start":
				this.#channels.clear();
				this.#projected = false;
				this.#out.push(event);
				return;
			case "text_delta": {
				const channel = this.#channel(event.contentIndex, "text");
				const delta = channel.decoder.push(event.delta);
				channel.text += delta;
				const block = event.partial.content[event.contentIndex];
				if (block?.type === "text" && (channel.view !== undefined || delta !== event.delta)) {
					this.#setView(channel, { ...block, text: channel.text });
				}
				if (!delta) return;
				this.#out.push(
					delta === event.delta && !this.#projected
						? event
						: { ...event, delta, partial: this.#partial(event.partial) },
				);
				return;
			}
			case "text_end": {
				const channel = this.#channel(event.contentIndex, "text");
				this.#flush(event.contentIndex, channel, event.partial);
				const content = decodeGlyphText(event.content);
				const block = event.partial.content[event.contentIndex];
				if (block?.type === "text" && (channel.view !== undefined || content !== event.content)) {
					this.#setView(channel, { ...block, text: content });
				}
				this.#out.push(
					content === event.content && !this.#projected
						? event
						: { ...event, content, partial: this.#partial(event.partial) },
				);
				return;
			}
			case "toolcall_delta": {
				const channel = this.#channel(event.contentIndex, "toolCall");
				const delta = channel.decoder.push(event.delta);
				channel.tokens ||= event.delta.includes(GLYPH_OPEN);
				const block = event.partial.content[event.contentIndex];
				if (channel.tokens && block?.type === "toolCall") {
					const view = decodeToolCall(block);
					if (view === block) channel.view = undefined;
					else this.#setView(channel, view);
				}
				if (!delta) return;
				this.#out.push(
					delta === event.delta && !this.#projected
						? event
						: { ...event, delta, partial: this.#partial(event.partial) },
				);
				return;
			}
			case "toolcall_end": {
				const channel = this.#channel(event.contentIndex, "toolCall");
				this.#flush(event.contentIndex, channel, event.partial);
				const toolCall = decodeToolCall(event.toolCall);
				if (toolCall === event.toolCall) channel.view = undefined;
				else this.#setView(channel, toolCall);
				this.#out.push(
					toolCall === event.toolCall && !this.#projected
						? event
						: { ...event, toolCall, partial: this.#partial(event.partial) },
				);
				return;
			}
			case "done":
			case "error": {
				const message = event.type === "done" ? event.message : event.error;
				for (const [index, channel] of this.#channels) this.#flush(index, channel, message);
				decodeAssistantMessageInPlace(message);
				this.#out.push(event);
				return;
			}
			default:
				this.#out.push(this.#projected ? { ...event, partial: this.#partial(event.partial) } : event);
		}
	}

	#channel(index: number, kind: GlyphChannel["kind"]): GlyphChannel {
		let channel = this.#channels.get(index);
		if (channel === undefined) {
			channel = { kind, decoder: new GlyphDeltaDecoder(), text: "", tokens: false };
			this.#channels.set(index, channel);
		}
		return channel;
	}

	#setView(channel: GlyphChannel, view: AssistantMessage["content"][number]): void {
		channel.view = view;
		this.#projected = true;
	}

	/** Forwards a block's held-back tail before the block ends or the stream settles. */
	#flush(index: number, channel: GlyphChannel, partial: AssistantMessage): void {
		const tail = channel.decoder.flush();
		if (!tail) return;
		if (channel.kind === "toolCall") {
			this.#out.push({ type: "toolcall_delta", contentIndex: index, delta: tail, partial: this.#partial(partial) });
			return;
		}
		channel.text += tail;
		const block = partial.content[index];
		if (block?.type === "text") this.#setView(channel, { ...block, text: channel.text });
		this.#out.push({ type: "text_delta", contentIndex: index, delta: tail, partial: this.#partial(partial) });
	}

	#partial(partial: AssistantMessage): AssistantMessage {
		if (!this.#projected) return partial;
		return { ...partial, content: partial.content.map((block, index) => this.#channels.get(index)?.view ?? block) };
	}
}

function wrapGlyphStream(inner: AssistantMessageEventStream): AssistantMessageEventStream {
	const out = new AssistantMessageEventStream();
	const projector = new GlyphStreamProjector(out);
	void (async () => {
		try {
			for await (const event of inner) projector.push(event);
			if (!out.done) {
				const result = await inner.result();
				decodeAssistantMessageInPlace(result);
				out.end(result);
			}
		} catch (err) {
			if (!out.done) out.fail(err);
		}
	})();
	return out;
}

type GlyphStringPredicate = (text: string) => boolean;

function containsTransformableString(value: unknown, predicate: GlyphStringPredicate): boolean {
	if (typeof value === "string") return predicate(value);
	if (Array.isArray(value)) return value.some(item => containsTransformableString(item, predicate));
	if (!isPlainRecord(value)) return false;
	for (const key in value) {
		if (predicate(key) || containsTransformableString(value[key], predicate)) return true;
	}
	return false;
}

function transformClonedValue(value: unknown, transform: GlyphTextTransform): unknown {
	if (typeof value === "string") return transform(value);
	if (typeof value === "object" && value !== null) transformObjectStringsInPlace(value, transform);
	return value;
}

function transformObjectStringsInPlace(value: object, transform: GlyphTextTransform): void {
	if (Array.isArray(value)) {
		const items: unknown[] = value;
		for (const [index, item] of items.entries()) items[index] = transformClonedValue(item, transform);
		return;
	}
	if (!isPlainRecord(value)) return;
	const entries = Object.entries(value);
	const transformedEntries: Array<[string, unknown]> = [];
	let keyChanged = false;
	for (const [key, child] of entries) {
		const transformedKey = transform(key);
		keyChanged ||= transformedKey !== key;
		transformedEntries.push([transformedKey, transformClonedValue(child, transform)]);
	}
	if (keyChanged) {
		for (const [key] of entries) delete value[key];
	}
	for (const [key, child] of transformedEntries) value[key] = child;
}

function transformObjectStrings<T extends object>(
	value: T,
	predicate: GlyphStringPredicate,
	transform: GlyphTextTransform,
): T {
	if (!containsTransformableString(value, predicate)) return value;
	const cloned = structuredClone(value);
	transformObjectStringsInPlace(cloned, transform);
	return cloned;
}

function decodeCursorArgs<T extends object>(args: T): T {
	return transformObjectStrings(args, text => decodeGlyphText(text) !== text, decodeGlyphText);
}

function encodeCursorResult<T extends object>(result: T, onEncoded: () => void): T {
	return transformObjectStrings(
		result,
		text => encodeGlyphText(text) !== text,
		text => {
			const encoded = encodeGlyphText(text);
			if (encoded !== text) onEncoded();
			return encoded;
		},
	);
}

function createCursorExecHandlersCodec(handlers: CursorExecHandlers, onEncoded: () => void): CursorExecHandlers {
	const sourcePiRead = handlers.piRead;
	const piRead: CursorExecHandlers["piRead"] = sourcePiRead
		? async call => {
				const args = decodeCursorArgs(call.args);
				const result = await sourcePiRead.call(handlers, args === call.args ? call : { ...call, args });
				return encodeCursorResult(result, onEncoded);
			}
		: undefined;
	const sourcePiBash = handlers.piBash;
	const piBash: CursorExecHandlers["piBash"] = sourcePiBash
		? async call => {
				const args = decodeCursorArgs(call.args);
				const result = await sourcePiBash.call(handlers, args === call.args ? call : { ...call, args });
				return encodeCursorResult(result, onEncoded);
			}
		: undefined;
	const sourcePiEdit = handlers.piEdit;
	const piEdit: CursorExecHandlers["piEdit"] = sourcePiEdit
		? async call => {
				const args = decodeCursorArgs(call.args);
				const result = await sourcePiEdit.call(handlers, args === call.args ? call : { ...call, args });
				return encodeCursorResult(result, onEncoded);
			}
		: undefined;
	const sourcePiWrite = handlers.piWrite;
	const piWrite: CursorExecHandlers["piWrite"] = sourcePiWrite
		? async call => {
				const args = decodeCursorArgs(call.args);
				const result = await sourcePiWrite.call(handlers, args === call.args ? call : { ...call, args });
				return encodeCursorResult(result, onEncoded);
			}
		: undefined;
	const sourcePiGrep = handlers.piGrep;
	const piGrep: CursorExecHandlers["piGrep"] = sourcePiGrep
		? async call => {
				const args = decodeCursorArgs(call.args);
				const result = await sourcePiGrep.call(handlers, args === call.args ? call : { ...call, args });
				return encodeCursorResult(result, onEncoded);
			}
		: undefined;
	const sourcePiFind = handlers.piFind;
	const piFind: CursorExecHandlers["piFind"] = sourcePiFind
		? async call => {
				const args = decodeCursorArgs(call.args);
				const result = await sourcePiFind.call(handlers, args === call.args ? call : { ...call, args });
				return encodeCursorResult(result, onEncoded);
			}
		: undefined;
	const sourcePiLs = handlers.piLs;
	const piLs: CursorExecHandlers["piLs"] = sourcePiLs
		? async call => {
				const args = decodeCursorArgs(call.args);
				const result = await sourcePiLs.call(handlers, args === call.args ? call : { ...call, args });
				return encodeCursorResult(result, onEncoded);
			}
		: undefined;

	// Preserve class-backed handler objects; object spread drops prototype methods.
	return new Proxy(handlers, {
		get(target, property, receiver) {
			switch (property) {
				case "piRead":
					return piRead;
				case "piBash":
					return piBash;
				case "piEdit":
					return piEdit;
				case "piWrite":
					return piWrite;
				case "piGrep":
					return piGrep;
				case "piFind":
					return piFind;
				case "piLs":
					return piLs;
				default:
					return Reflect.get(target, property, receiver);
			}
		},
	});
}
