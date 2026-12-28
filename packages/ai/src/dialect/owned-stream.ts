import type {
	Api,
	AssistantMessage,
	AssistantMessageEventStream as AssistantMessageEventStreamType,
	Model,
	StreamOptions,
	TextContent,
	ThinkingContent,
	ToolCall,
} from "../types";
import { type StreamingPartialJsonCarrier, syncToolCallSymbols } from "../utils/block-symbols";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { INVALID_ARGUMENTS_RAW_LIMIT, invalidToolCallArguments } from "../utils/tool-call-arguments";
import { refusedTextToolCallArguments } from "../utils/stream-markup-healing";
import { editPayloadTools, restoreToolMarkup } from "../utils/tool-markup-defuse";
import { buildStringArgsResolver } from "./coercion";
import { createInbandScanner, getDialectDefinition } from "./factory";
import type { Dialect, InbandScanEvent, InbandScanner, InbandTool } from "./types";

function firstTokenIndex(text: string, tokens: readonly string[]): number {
	let best = -1;
	for (const token of tokens) {
		const index = text.indexOf(token);
		if (index !== -1 && (best === -1 || index < best)) best = index;
	}
	return best;
}

type OpenText = { index: number } | undefined;
type OpenThinking = { index: number; text: string } | undefined;

type StreamingToolCall = ToolCall & StreamingPartialJsonCarrier;

function cloneToolCall(source: StreamingToolCall): StreamingToolCall {
	const block: StreamingToolCall = {
		type: "toolCall",
		id: source.id,
		name: source.name,
		arguments: source.arguments,
		...(source.rawBlock !== undefined ? { rawBlock: source.rawBlock } : {}),
	};
	syncToolCallSymbols(block, source);
	return block;
}

function syncToolCall(target: StreamingToolCall, source: StreamingToolCall): void {
	target.id = source.id;
	target.name = source.name;
	target.arguments = source.arguments;
	target.rawBlock = source.rawBlock;
	syncToolCallSymbols(target, source);
}

function hasNamedNativeToolCall(source: StreamingToolCall | undefined): source is StreamingToolCall {
	return source !== undefined && source.name.trim().length > 0;
}

export function parseInbandToolMessage(
	message: AssistantMessage,
	dialect: Dialect,
	tools: readonly InbandTool[],
): AssistantMessage {
	const projector = new InbandStreamProjector(new AssistantMessageEventStream(), tools, dialect, message, false);
	for (const block of message.content) {
		if (block.type === "text") projector.text(block.text);
		else projector.keep(block);
	}
	return projector.finish(message, false);
}

/** Re-project `inner`'s text as the tool calls it spells in `dialect`. */
export function wrapInbandToolStream(
	inner: AssistantMessageEventStreamType,
	tools: readonly InbandTool[],
	dialect: Dialect,
	onAbort?: () => void,
	abortOnFabrication = true,
	/** The request's model, whose host may heal a grammar of its own that the request defused too. */
	model?: Model<Api>,
	/** `StreamOptions.textCallLacksIntent`: a call it flags is reported as failed instead. */
	lacksIntent?: StreamOptions["textCallLacksIntent"],
): AssistantMessageEventStreamType {
	const out = new AssistantMessageEventStream();
	void (async () => {
		try {
			let projector: InbandStreamProjector | undefined;
			for await (const event of inner) {
				switch (event.type) {
					case "start":
						projector = new InbandStreamProjector(out, tools, dialect, event.partial, true, model, lacksIntent);
						break;
					case "thinking_start":
						projector?.thinkingStart();
						break;
					case "thinking_delta":
						projector?.thinkingDelta(event.delta);
						break;
					case "thinking_end":
						projector?.thinkingEnd();
						break;
					case "image_end":
						projector?.keep(event.content);
						break;
					case "text_delta":
						// `text()` returns true once the model starts fabricating its own
						// tool result. In abort mode we cut the turn immediately so the
						// provider stops spending tokens on the hallucinated continuation; in
						// discard mode we keep draining the stream — the projector is now
						// stopped, so `finish` (on `done`) drops everything past the boundary.
						if (projector?.text(event.delta) && abortOnFabrication) {
							projector.finish(event.partial, true);
							onAbort?.();
							return;
						}
						break;
					case "toolcall_start": {
						// Provider emitted a native structured tool call (e.g. Gemini via
						// OpenRouter still returns `functionCall` parts even when owned mode
						// sends no `tools`). Forward the native lifecycle live so the UI
						// streams it; otherwise the turn loses its only actionable content
						// and the loop retries forever on a reasoning-only message. The
						// projector ignores nameless "ghost" parts and de-conflicts with the
						// in-band channel.
						const src = event.partial.content[event.contentIndex];
						projector?.nativeToolStart(event.contentIndex, src?.type === "toolCall" ? src : undefined);
						break;
					}
					case "toolcall_delta": {
						const src = event.partial.content[event.contentIndex];
						projector?.nativeToolDelta(
							event.contentIndex,
							event.delta,
							src?.type === "toolCall" ? src : undefined,
						);
						break;
					}
					case "toolcall_end":
						projector?.nativeToolEnd(event.contentIndex, event.toolCall);
						break;
					case "done":
						projector ??= new InbandStreamProjector(out, tools, dialect, event.message, true, model);
						projector.finish(event.message, true);
						return;
					case "error":
						out.push(event);
						return;
				}
			}
		} catch (err) {
			out.fail(err);
		}
	})();
	return out;
}

class InbandStreamProjector {
	readonly #out: AssistantMessageEventStream;
	readonly #scanner: InbandScanner;
	readonly #emitEvents: boolean;
	readonly #responseOpenTokens: readonly string[];
	readonly #responseOverlapLength: number;
	readonly #dialect: Dialect;
	readonly #model: Model<Api> | undefined;
	readonly #lacksIntent: StreamOptions["textCallLacksIntent"];
	/** Calls whose arguments keep a copied edit header defused for their payload's parser. */
	readonly #editTools: ReadonlySet<string>;
	#partial: AssistantMessage;
	#text: OpenText;
	#thinking: OpenThinking;
	#toolBlocks = new Map<string, { index: number; block: ToolCall; currentKey?: string; rawValue: string }>();
	#fedLen = 0;
	#stopped = false;
	#responsePending = "";
	// Bounded tail of the text actually fed to the scanner: the diagnostic for an
	// unfinished envelope, which excludes anything cut off after a response token.
	#scannerTail = "";
	// Provider-native tool calls forwarded live (e.g. Gemini still returns
	// `functionCall` parts under owned mode), keyed by the inner stream's
	// `contentIndex`. `#toolChannel` records which channel produced the turn's
	// first real call so the other is dropped — no double-dispatch, and no
	// guessing from emptiness. Nameless "ghost" parts never lock a channel.
	#nativeBlocks = new Map<number, { index: number; block: StreamingToolCall }>();
	#toolChannel: "native" | "inband" | undefined;

	constructor(
		out: AssistantMessageEventStream,
		tools: readonly InbandTool[],
		dialect: Dialect,
		seed: AssistantMessage,
		emitEvents: boolean,
		model?: Model<Api>,
		lacksIntent?: StreamOptions["textCallLacksIntent"],
	) {
		this.#model = model;
		this.#lacksIntent = lacksIntent;
		this.#editTools = editPayloadTools(tools);
		this.#out = out;
		this.#emitEvents = emitEvents;
		this.#scanner = createInbandScanner(dialect, {
			tools,
			stringArgs: buildStringArgsResolver(tools),
			parseThinking: true,
		});
		this.#dialect = dialect;
		this.#responseOpenTokens = getDialectDefinition(dialect).resultOpeners;
		this.#responseOverlapLength = Math.max(0, ...this.#responseOpenTokens.map(token => token.length - 1));
		this.#partial = { ...seed, content: [] };
		if (emitEvents) this.#out.push({ type: "start", partial: this.#partial });
	}

	keep(block: AssistantMessage["content"][number]): void {
		this.#closeText();
		this.#closeThinking();
		this.#partial.content.push(block);
		if (this.#emitEvents && block.type === "image") {
			this.#out.push({
				type: "image_end",
				contentIndex: this.#partial.content.length - 1,
				content: block,
				partial: this.#partial,
			});
		}
	}

	// Forward a native tool call's lifecycle live. `source` comes from the inner
	// stream's current partial block. When owned mode wraps a provider that still
	// emits native tool calls, the projected block must mirror the provider's live
	// id / args / partial-json state rather than inventing `{ id: "", arguments:
	// {} }` placeholders — otherwise the UI loses streaming args, can mis-key the
	// call until `toolcall_end`.
	nativeToolStart(srcIndex: number, source: StreamingToolCall | undefined): void {
		if (this.#stopped || !hasNamedNativeToolCall(source) || this.#toolChannel === "inband") return;
		this.#toolChannel = "native";
		this.#closeText();
		this.#closeThinking();
		const block = cloneToolCall(source);
		this.#partial.content.push(block);
		const index = this.#partial.content.length - 1;
		this.#nativeBlocks.set(srcIndex, { index, block });
		if (this.#emitEvents) this.#out.push({ type: "toolcall_start", contentIndex: index, partial: this.#partial });
	}

	nativeToolDelta(srcIndex: number, delta: string, source: StreamingToolCall | undefined): void {
		if (this.#stopped) return;
		let entry = this.#nativeBlocks.get(srcIndex);
		if (!entry && hasNamedNativeToolCall(source) && this.#toolChannel !== "inband") {
			this.nativeToolStart(srcIndex, source);
			entry = this.#nativeBlocks.get(srcIndex);
		}
		if (!entry) return;
		if (source) syncToolCall(entry.block, source);
		if (this.#emitEvents)
			this.#out.push({ type: "toolcall_delta", contentIndex: entry.index, delta, partial: this.#partial });
	}

	nativeToolEnd(srcIndex: number, toolCall: ToolCall): void {
		if (this.#stopped) return;
		// A structured call copies from the same defused prompt as one written in text.
		toolCall.arguments = restoreToolMarkup(
			toolCall.arguments,
			this.#model,
			this.#dialect,
			this.#editTools.has(toolCall.name),
		);
		const entry = this.#nativeBlocks.get(srcIndex);
		if (entry) {
			syncToolCall(entry.block, toolCall);
			if (this.#emitEvents)
				this.#out.push({
					type: "toolcall_end",
					contentIndex: entry.index,
					toolCall: entry.block,
					partial: this.#partial,
				});
			this.#nativeBlocks.delete(srcIndex);
			return;
		}
		// Never streamed (name was empty at start). Salvage a real call whose name
		// only arrived now; drop nameless ghosts and anything the in-band channel
		// already claimed.
		if (!hasNamedNativeToolCall(toolCall) || this.#toolChannel === "inband") return;
		this.#toolChannel = "native";
		this.#closeText();
		this.#closeThinking();
		const block = cloneToolCall(toolCall);
		this.#partial.content.push(block);
		const index = this.#partial.content.length - 1;
		if (this.#emitEvents) {
			this.#out.push({ type: "toolcall_start", contentIndex: index, partial: this.#partial });
			this.#out.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: this.#partial });
		}
	}

	text(delta: string): boolean {
		if (this.#stopped) return true;
		this.#fedLen += delta.length;
		const combined = this.#responsePending + delta;
		const responseIndex = firstTokenIndex(combined, this.#responseOpenTokens);
		if (responseIndex !== -1) {
			this.#responsePending = "";
			this.#apply(this.#feedScanner(combined.slice(0, responseIndex)));
			this.#stopped = true;
			return true;
		}

		if (combined.length <= this.#responseOverlapLength) {
			this.#responsePending = combined;
			return false;
		}

		const emitLength = combined.length - this.#responseOverlapLength;
		this.#responsePending = combined.slice(emitLength);
		this.#apply(this.#feedScanner(combined.slice(0, emitLength)));
		return false;
	}

	thinkingStart(): void {
		if (this.#stopped) return;
		this.#closeText();
		if (this.#thinking) return;
		const block: ThinkingContent = { type: "thinking", thinking: "" };
		this.#partial.content.push(block);
		this.#thinking = { index: this.#partial.content.length - 1, text: "" };
		if (this.#emitEvents)
			this.#out.push({ type: "thinking_start", contentIndex: this.#thinking.index, partial: this.#partial });
	}

	thinkingDelta(delta: string): void {
		if (this.#stopped) return;
		if (!this.#thinking) this.thinkingStart();
		const thinking = this.#thinking;
		if (!thinking) return;
		const block = this.#partial.content[thinking.index] as ThinkingContent;
		block.thinking += delta;
		thinking.text += delta;
		if (this.#emitEvents)
			this.#out.push({ type: "thinking_delta", contentIndex: thinking.index, delta, partial: this.#partial });
	}

	thinkingEnd(): void {
		this.#closeThinking();
	}

	finish(message: AssistantMessage, emitDone: boolean): AssistantMessage {
		let fullText = "";
		for (const block of message.content) if (block.type === "text") fullText += block.text;
		if (!this.#stopped && fullText.length > this.#fedLen) this.text(fullText.slice(this.#fedLen));
		if (!this.#stopped && this.#responsePending.length > 0) {
			this.#apply(this.#feedScanner(this.#responsePending));
			this.#responsePending = "";
		}
		this.#apply(this.#scanner.flush());
		// Scanners discard incomplete envelopes, but their toolStart previews already
		// live in the message. Refuse those calls instead of executing partial fields.
		// The unfinished envelope ends the scanner-fed text, so the diagnostic keeps
		// that tail rather than any prose before the call.
		for (const entry of this.#toolBlocks.values()) {
			entry.block.arguments = invalidToolCallArguments(this.#scannerTail, "Incomplete in-band tool call");
			if (this.#emitEvents) {
				this.#out.push({
					type: "toolcall_end",
					contentIndex: entry.index,
					toolCall: entry.block,
					partial: this.#partial,
				});
			}
		}
		this.#toolBlocks.clear();
		this.#closeText();
		this.#closeThinking();
		const hasTools = this.#partial.content.some(block => block.type === "toolCall");
		const reason =
			hasTools && message.stopReason !== "length" ? "toolUse" : message.stopReason === "length" ? "length" : "stop";
		const finalMessage: AssistantMessage = { ...message, content: this.#partial.content, stopReason: reason };
		if (emitDone) this.#out.push({ type: "done", reason, message: finalMessage });
		return finalMessage;
	}

	#feedScanner(text: string): InbandScanEvent[] {
		this.#scannerTail = (this.#scannerTail + text).slice(-INVALID_ARGUMENTS_RAW_LIMIT);
		return this.#scanner.feed(text);
	}

	#apply(events: InbandScanEvent[]): void {
		for (const event of events) {
			switch (event.type) {
				case "text":
					this.#emitText(event.text);
					break;
				case "thinkingStart":
					this.thinkingStart();
					break;
				case "thinkingDelta":
					this.thinkingDelta(event.delta);
					break;
				case "thinkingEnd":
					this.thinkingEnd();
					break;
				case "impliedThinkingEnd":
					// Dialect scanners never emit this; only the leaked-thinking healer does.
					break;
				case "toolStart":
					this.#beginTool(event);
					break;
				case "toolArgDelta":
					this.#deltaTool(event);
					break;
				case "toolEnd":
					this.#endTool(event);
					break;
			}
		}
	}

	#emitText(text: string): void {
		if (text.length === 0) return;
		this.#closeThinking();
		if (!this.#text) {
			this.#partial.content.push({ type: "text", text: "" });
			this.#text = { index: this.#partial.content.length - 1 };
			if (this.#emitEvents)
				this.#out.push({ type: "text_start", contentIndex: this.#text.index, partial: this.#partial });
		}
		const block = this.#partial.content[this.#text.index] as TextContent;
		block.text += text;
		if (this.#emitEvents)
			this.#out.push({ type: "text_delta", contentIndex: this.#text.index, delta: text, partial: this.#partial });
	}

	#closeText(): void {
		if (!this.#text) return;
		const block = this.#partial.content[this.#text.index] as TextContent;
		if (this.#emitEvents) {
			this.#out.push({
				type: "text_end",
				contentIndex: this.#text.index,
				content: block.text,
				partial: this.#partial,
			});
		}
		this.#text = undefined;
	}

	#closeThinking(): void {
		if (!this.#thinking) return;
		const block = this.#partial.content[this.#thinking.index] as ThinkingContent;
		if (this.#emitEvents) {
			this.#out.push({
				type: "thinking_end",
				contentIndex: this.#thinking.index,
				content: block.thinking,
				partial: this.#partial,
			});
		}
		this.#thinking = undefined;
	}

	#beginTool(event: Extract<InbandScanEvent, { type: "toolStart" }>): void {
		// Native owns the turn → drop the in-band call to avoid double-dispatch.
		if (this.#toolChannel === "native") return;
		this.#toolChannel = "inband";
		this.#closeText();
		this.#closeThinking();
		if (this.#toolBlocks.has(event.id)) return;
		const block: ToolCall = { type: "toolCall", id: event.id, name: event.name, arguments: {} };
		this.#partial.content.push(block);
		const entry = { index: this.#partial.content.length - 1, block, rawValue: "" };
		this.#toolBlocks.set(event.id, entry);
		if (this.#emitEvents)
			this.#out.push({ type: "toolcall_start", contentIndex: entry.index, partial: this.#partial });
	}

	#deltaTool(event: Extract<InbandScanEvent, { type: "toolArgDelta" }>): void {
		let entry = this.#toolBlocks.get(event.id);
		if (!entry) {
			this.#beginTool({ type: "toolStart", id: event.id, name: event.name });
			entry = this.#toolBlocks.get(event.id);
		}
		if (!entry) return;
		if (entry.currentKey !== event.key) {
			entry.currentKey = event.key;
			entry.rawValue =
				typeof entry.block.arguments[event.key] === "string" ? String(entry.block.arguments[event.key]) : "";
		}
		entry.rawValue += event.delta;
		entry.block.arguments[event.key] = entry.rawValue;
		if (this.#emitEvents)
			this.#out.push({
				type: "toolcall_delta",
				contentIndex: entry.index,
				delta: event.delta,
				partial: this.#partial,
			});
	}

	#endTool(event: Extract<InbandScanEvent, { type: "toolEnd" }>): void {
		let entry = this.#toolBlocks.get(event.id);
		if (!entry) {
			this.#beginTool({ type: "toolStart", id: event.id, name: event.name });
			entry = this.#toolBlocks.get(event.id);
		}
		if (!entry) return;
		entry.block.name = event.name;
		// What the model copied into its arguments reached it defused; give the tool the original bytes.
		entry.block.arguments = this.#lacksIntent?.(event.name, event.arguments)
			? refusedTextToolCallArguments(JSON.stringify(event.arguments), "no-intent")
			: restoreToolMarkup(event.arguments, this.#model, this.#dialect, this.#editTools.has(event.name));
		if (event.rawBlock !== undefined) entry.block.rawBlock = event.rawBlock;
		if (this.#emitEvents)
			this.#out.push({
				type: "toolcall_end",
				contentIndex: entry.index,
				toolCall: entry.block,
				partial: this.#partial,
			});
		this.#toolBlocks.delete(event.id);
	}
}
