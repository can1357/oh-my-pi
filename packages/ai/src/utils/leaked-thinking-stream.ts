/**
 * Central live healing for leaked reasoning markup in the visible text channel.
 *
 * Some providers emit their canonical reasoning idioms (` ```thinking `,
 * `<think>`, Gemma/Harmony channels, …) into the *visible* text stream instead
 * of a structured thinking part. {@link wrapLeakedThinkingStream} re-projects a
 * provider stream into a fresh {@link AssistantMessageEventStream}, splitting the
 * leaked fences out into proper `thinking` blocks *live* as deltas arrive.
 *
 * A reasoning block whose opener the chat template prefilled (DeepSeek-R1,
 * Qwen3-Thinking) streams only its close tag. The projector owns the whole
 * message, so when that bare close arrives it re-projects the leading text
 * block — the only content so far — as a closed thinking block, replacing the
 * block in place at its content index.
 *
 * Applied to every provider stream *except* official first-party endpoints
 * (the official Anthropic API and the official OpenAI / OpenAI-Codex endpoints),
 * which return structured thinking and never leak — `healLeakedThinking` in
 * `../stream.ts` gates the wrap so the healer cannot misfire on legitimate
 * fenced content those models emit as visible text.
 *
 * The healing is idempotent: a second pass over already-clean text finds no
 * fences, so wrapping a provider that already heals (or wrapping twice) is a
 * harmless pass-through. Signatures are load-bearing for Google/Gemini/Vertex
 * thought round-tripping, so text sub-blocks carry the source `textSignature`,
 * forwarded thinking blocks keep their signature and display metadata, and
 * forwarded tool calls carry their `thoughtSignature`.
 *
 * Modeled on {@link wrapInbandToolStream} / `InbandStreamProjector` in
 * `../dialect/owned-stream.ts`. Native tool-call events are forwarded verbatim;
 * with {@link LeakedMarkupOptions.toolCallPattern} the visible text also runs
 * through that model family's tool-call grammar (Kimi, DeepSeek DSML, Qwen XML),
 * so a call the model wrote as text becomes a structured call live, for
 * providers that do not host {@link MarkupHealingScanner} themselves.
 */

import type { InbandScanEvent } from "../dialect/types";
import { isAnthropicServerToolHistoryBlock } from "../providers/anthropic-wire";
import type {
	AnthropicServerToolContent,
	AssistantMessage,
	ImageContent,
	StopReason,
	TextContent,
	ThinkingContent,
	ToolCall,
} from "../types";
import {
	clearStreamingPartialJson,
	type StreamingPartialJsonCarrier,
	setStreamingPartialJson,
	syncToolCallSymbols,
} from "./block-symbols";
import { AssistantMessageEventStream } from "./event-stream";
import { generateHealedToolCallId, type MarkupHealingOptions, MarkupHealingScanner } from "./stream-markup-healing";

/** What {@link wrapLeakedThinkingStream} heals out of the visible text besides reasoning. */
export type LeakedMarkupOptions = Pick<
	MarkupHealingOptions,
	"toolCallPattern" | "context" | "callsRun" | "textCallLacksIntent"
>;

/** A natural `stop` becomes `toolUse` once a healed call joins the turn; any other finish stands. */
function healedStopReason<T extends StopReason>(reason: T, healedToolCall: boolean): T | "toolUse" {
	return healedToolCall && reason === "stop" ? "toolUse" : reason;
}

type StreamingToolCall = ToolCall & StreamingPartialJsonCarrier;

function cloneToolCall(source: StreamingToolCall): StreamingToolCall {
	const block: StreamingToolCall = { ...source, arguments: source.arguments };
	syncToolCallSymbols(block, source);
	return block;
}

function syncToolCall(target: StreamingToolCall, source: StreamingToolCall): void {
	Object.assign(target, source);
	syncToolCallSymbols(target, source);
}

/**
 * Follow every field the provider has set on the source block except its text, which is projected
 * separately. `for…in` leaves out symbol keys, the provider's own stream bookkeeping.
 */
function syncThinking(target: ThinkingContent, source: ThinkingContent | undefined): void {
	const { thinking } = target;
	for (const key in source) Reflect.set(target, key, source[key as keyof ThinkingContent]);
	target.thinking = thinking;
}

/**
 * Wrap a provider stream so leaked reasoning fences are healed into thinking
 * blocks live, for every provider. Returns a new stream that re-projects the
 * inner one; the inner stream is fully consumed.
 */
export function wrapLeakedThinkingStream(
	inner: AssistantMessageEventStream,
	options: LeakedMarkupOptions = {},
): AssistantMessageEventStream {
	const out = new AssistantMessageEventStream();
	void (async () => {
		try {
			let projector: LeakedThinkingProjector | undefined;
			for await (const event of inner) {
				if ("partial" in event) projector?.sync(event.partial);
				switch (event.type) {
					case "start":
						projector = new LeakedThinkingProjector(out, event.partial, options);
						break;
					case "text_delta": {
						projector ??= new LeakedThinkingProjector(out, event.partial, options);
						const block = event.partial.content[event.contentIndex];
						projector.text(
							event.contentIndex,
							event.delta,
							block?.type === "text" ? block.textSignature : undefined,
						);
						break;
					}
					case "text_end": {
						projector ??= new LeakedThinkingProjector(out, event.partial, options);
						const block = event.partial.content[event.contentIndex];
						projector.textEnd(
							event.contentIndex,
							event.content,
							block?.type === "text" ? block.textSignature : undefined,
						);
						break;
					}
					case "thinking_start":
						projector ??= new LeakedThinkingProjector(out, event.partial, options);
						projector.thinkingStart(event.contentIndex);
						break;
					case "thinking_delta": {
						projector ??= new LeakedThinkingProjector(out, event.partial, options);
						const block = event.partial.content[event.contentIndex];
						projector.thinking(event.contentIndex, event.delta, block?.type === "thinking" ? block : undefined);
						break;
					}
					case "thinking_end": {
						const block = event.partial.content[event.contentIndex];
						projector?.thinkingEnd(event.contentIndex, block?.type === "thinking" ? block : undefined);
						break;
					}
					case "image_end":
						projector ??= new LeakedThinkingProjector(out, event.partial, options);
						projector.image(event.contentIndex, event.content);
						break;
					case "toolcall_start": {
						projector ??= new LeakedThinkingProjector(out, event.partial, options);
						const block = event.partial.content[event.contentIndex];
						projector.toolStart(event.contentIndex, block?.type === "toolCall" ? block : undefined);
						break;
					}
					case "toolcall_delta": {
						const block = event.partial.content[event.contentIndex];
						projector?.toolDelta(event.contentIndex, event.delta, block?.type === "toolCall" ? block : undefined);
						break;
					}
					case "toolcall_end":
						projector?.toolEnd(event.contentIndex, event.toolCall);
						break;
					case "done": {
						projector ??= new LeakedThinkingProjector(out, event.message, options);
						const content = projector.finish(event.message);
						const reason = healedStopReason(event.reason, projector.healedToolCall);
						out.push({ type: "done", reason, message: { ...event.message, content, stopReason: reason } });
						return;
					}
					case "error": {
						// An error message with empty content means the provider
						// discarded the partial turn; forward it as-is rather than
						// rebuild it from #partial, which would resurrect exactly what
						// was discarded. Non-empty error content is still healed: a
						// provider that reports partial output alongside the error did
						// send that output.
						if (projector !== undefined && event.error.content.length === 0) {
							out.push({ type: "error", reason: event.reason, error: event.error });
							return;
						}
						projector ??= new LeakedThinkingProjector(out, event.error, options);
						const content = projector.finish(event.error);
						out.push({ type: "error", reason: event.reason, error: { ...event.error, content } });
						return;
					}
					// text_start is ignored: the projector opens text blocks when there
					// is content to emit.
				}
			}
			// Inner ended via end(result) without a terminal event.
			if (!out.done) {
				const result = await inner.result();
				projector ??= new LeakedThinkingProjector(out, result, options);
				const content = projector.finish(result);
				out.end({ ...result, content, stopReason: healedStopReason(result.stopReason, projector.healedToolCall) });
			}
		} catch (err) {
			if (!out.done) out.fail(err);
		}
	})();
	return out;
}

type OpenBlock = { index: number } | undefined;
type ProjectedContent = AssistantMessage["content"][number];
type AnchoredContent = { block: ProjectedContent; sourceIndex: number; order: number };

/**
 * Re-projects an inner stream's events into `out`, healing leaked reasoning out
 * of the visible text channel while forwarding native thinking and tool calls.
 */
class LeakedThinkingProjector {
	readonly #out: AssistantMessageEventStream;
	readonly #scanner: MarkupHealingScanner;
	#healedToolCall = false;
	#partial: AssistantMessage;
	#text: OpenBlock;
	#thinking: OpenBlock;
	/** Visible text consumed per source block, used to recover terminal-only tails. */
	#fedTextLengths = new Map<number, number>();
	/** Source text block whose held healer output has not crossed a content boundary. */
	#activeTextSourceIndex: number | undefined;
	/** Original terminal content index for every projected block. */
	#sourceAnchors = new Map<ProjectedContent, number>();
	/** Latest non-undefined text signature seen, stamped onto held-back text flushed later. */
	#lastTextSignature: string | undefined;
	/** Projected text blocks per source text block, signed together when its signature completes. */
	#textBlocksBySource = new Map<number, TextContent[]>();
	/** Forwarded native tool calls, keyed by the inner stream's `contentIndex`. */
	#toolBlocks = new Map<number, { index: number; block: StreamingToolCall }>();
	/** Projected native thinking blocks, keyed by the inner stream's `contentIndex`. */
	#thinkingBlocks = new Map<number, number>();
	/** Native thinking blocks the source has open that have not been projected yet. */
	#unprojectedThinking = new Set<number>();
	/** Native thinking blocks whose projected `thinking_end` awaits the source end event. */
	#pendingThinkingEnds = new Set<number>();
	/** The source block healed text last came from: where a refused call is anchored. */
	#healedSource = 0;

	constructor(out: AssistantMessageEventStream, seed: AssistantMessage, options: LeakedMarkupOptions) {
		this.#out = out;
		this.#scanner = new MarkupHealingScanner({ ...options, impliedOpen: true });
		this.#partial = { ...seed, content: [] };
		this.#out.push({ type: "start", partial: this.#partial });
	}

	/** Whether a call was healed out of the visible text. */
	get healedToolCall(): boolean {
		return this.#healedToolCall;
	}

	/**
	 * Follow the source message's non-content fields. Providers replace some of
	 * them while streaming (Gemini assigns a fresh `usage` per chunk), and the
	 * projected partial is what downstream wrappers read mid-stream.
	 */
	sync(source: AssistantMessage): void {
		const content = this.#partial.content;
		Object.assign(this.#partial, source);
		this.#partial.content = content;
	}

	/** Feed a visible-text delta through the healer, splitting leaked fences live. */
	text(srcIndex: number, delta: string, signature: string | undefined): void {
		const startsSource = this.#activeTextSourceIndex !== srcIndex;
		if (this.#activeTextSourceIndex !== undefined && startsSource) this.#closeTextSource();
		this.#projectThinkingBefore(srcIndex);
		this.#activeTextSourceIndex = srcIndex;
		this.#fedTextLengths.set(srcIndex, (this.#fedTextLengths.get(srcIndex) ?? 0) + delta.length);
		if (startsSource || signature !== undefined) this.#lastTextSignature = signature;
		this.#healedSource = srcIndex;
		this.#apply(this.#scanner.feed(delta), this.#lastTextSignature, srcIndex);
	}

	/** Note a native thinking block the source opened; it is projected once it or a later block has content. */
	thinkingStart(srcIndex: number): void {
		if (!this.#thinkingBlocks.has(srcIndex)) this.#unprojectedThinking.add(srcIndex);
	}

	/**
	 * Open every earlier native thinking block the source still has in flight, before content of
	 * `srcIndex` is projected. Responses hosts can finish a reasoning item (encrypted, no deltas) after
	 * the reply has streamed. Projected at its end, it would stream behind the reply but sort ahead of
	 * it in the final message, and consumers that match the two by content index, a second healing pass
	 * among them, would take both blocks for new content.
	 */
	#projectThinkingBefore(srcIndex: number): void {
		for (const earlier of this.#unprojectedThinking) {
			if (earlier >= srcIndex) continue;
			this.#unprojectedThinking.delete(earlier);
			this.#closeTextSource();
			const index = this.#openThinking(earlier);
			this.#thinkingBlocks.set(earlier, index);
			this.#pendingThinkingEnds.add(index);
			// Healed thinking that follows gets its own block.
			this.#closeThinking();
		}
	}

	/** Forward a native thinking delta with its source identity and metadata. */
	thinking(srcIndex: number, delta: string, source: ThinkingContent | undefined): void {
		let index = this.#thinkingBlocks.get(srcIndex);
		if (index === undefined) {
			this.#projectThinkingBefore(srcIndex);
			this.#unprojectedThinking.delete(srcIndex);
			if (this.#thinking && this.#pendingThinkingEnds.has(this.#thinking.index)) this.#closeThinking();
			index = this.#openThinking(srcIndex);
			this.#thinkingBlocks.set(srcIndex, index);
			this.#pendingThinkingEnds.add(index);
		}
		const block = this.#partial.content[index] as ThinkingContent;
		block.thinking += delta;
		syncThinking(block, source);
		this.#out.push({ type: "thinking_delta", contentIndex: index, delta, partial: this.#partial });
	}

	/**
	 * Finalize a native thinking block by source identity. Its projected end is
	 * deferred until this event so consumers see the completed signature and
	 * narration flag before the block closes, even when later blocks started first.
	 *
	 * A block that never streamed a delta but closes with a signature is
	 * projected here instead of dropped: Gemini thought signatures arrive via
	 * OpenRouter's Responses translation as a text-less reasoning item whose id
	 * is the following function call's `call_id`. Losing that signature makes
	 * every current-turn function-call replay unsigned, which Gemini 3 punishes
	 * with empty stops and `server_error: stream closed with reason: error`.
	 */
	thinkingEnd(srcIndex: number, source: ThinkingContent | undefined): void {
		const index = this.#thinkingBlocks.get(srcIndex);
		if (index === undefined) {
			this.#unprojectedThinking.delete(srcIndex);
			if (source?.thinkingSignature) this.#projectSignedThinking(srcIndex, source);
			return;
		}
		this.#appendThinkingTail(index, source);
		syncThinking(this.#partial.content[index] as ThinkingContent, source);
		if (!this.#pendingThinkingEnds.delete(index)) return;
		if (this.#thinking?.index === index) this.#thinking = undefined;
		this.#emitThinkingEnd(index);
	}

	/**
	 * Project a completed signature-bearing thinking block whose deltas never
	 * reached the projector. Releases held-back text first (same boundary
	 * semantics as {@link toolStart}) so block order survives for replay —
	 * the signature item must precede the function call it signs.
	 */
	#projectSignedThinking(srcIndex: number, source: ThinkingContent): void {
		this.#closeTextSource();
		this.#projectThinkingBefore(srcIndex);
		const block: ThinkingContent = { type: "thinking", thinking: "" };
		syncThinking(block, source);
		this.#partial.content.push(block);
		const index = this.#partial.content.length - 1;
		this.#anchor(index, srcIndex);
		this.#thinkingBlocks.set(srcIndex, index);
		this.#out.push({ type: "thinking_start", contentIndex: index, partial: this.#partial });
		this.#appendThinkingTail(index, source);
		this.#emitThinkingEnd(index);
	}

	/** Emit only finalized native thinking that did not arrive as deltas. */
	#appendThinkingTail(index: number, source: ThinkingContent | undefined): void {
		const block = this.#partial.content[index] as ThinkingContent;
		if (!source || source.thinking.length <= block.thinking.length || !source.thinking.startsWith(block.thinking))
			return;
		const delta = source.thinking.slice(block.thinking.length);
		block.thinking += delta;
		this.#out.push({ type: "thinking_delta", contentIndex: index, delta, partial: this.#partial });
	}

	/** Forward a completed native image after releasing held text. */
	image(srcIndex: number, content: ImageContent): void {
		this.#closeTextSource();
		this.#projectThinkingBefore(srcIndex);
		this.#partial.content.push(content);
		const index = this.#partial.content.length - 1;
		this.#anchor(index, srcIndex);
		this.#out.push({
			type: "image_end",
			contentIndex: index,
			content,
			partial: this.#partial,
		});
	}

	/** Finalize this source block once its last text and replay signature are known. */
	textEnd(srcIndex: number, content: string, signature: string | undefined): void {
		this.#syncFinalText(srcIndex, content, signature);
		if (this.#activeTextSourceIndex === srcIndex) this.#closeTextSource();
	}

	#syncFinalText(srcIndex: number, content: string, signature: string | undefined): void {
		if (signature !== undefined) {
			// Gemini can sign a reply after its last text delta; sign all pieces split from it.
			if (this.#activeTextSourceIndex === srcIndex) this.#lastTextSignature = signature;
			const projected = this.#textBlocksBySource.get(srcIndex);
			if (projected) for (const block of projected) block.textSignature = signature;
		}
		const fedLength = this.#fedTextLengths.get(srcIndex) ?? 0;
		if (content.length > fedLength) this.text(srcIndex, content.slice(fedLength), signature);
	}

	/** Forward a native tool call's start, releasing any held-back text first. */
	toolStart(srcIndex: number, source: StreamingToolCall | undefined): void {
		if (!source) return;
		this.#closeTextSource();
		this.#projectThinkingBefore(srcIndex);
		const block = cloneToolCall(source);
		this.#partial.content.push(block);
		const index = this.#partial.content.length - 1;
		this.#anchor(index, srcIndex);
		this.#toolBlocks.set(srcIndex, { index, block });
		this.#out.push({ type: "toolcall_start", contentIndex: index, partial: this.#partial });
	}

	toolDelta(srcIndex: number, delta: string, source: StreamingToolCall | undefined): void {
		let entry = this.#toolBlocks.get(srcIndex);
		if (!entry && source) {
			this.toolStart(srcIndex, source);
			entry = this.#toolBlocks.get(srcIndex);
		}
		if (!entry) return;
		if (source) syncToolCall(entry.block, source);
		this.#out.push({ type: "toolcall_delta", contentIndex: entry.index, delta, partial: this.#partial });
	}

	toolEnd(srcIndex: number, toolCall: ToolCall): void {
		const entry = this.#toolBlocks.get(srcIndex);
		if (entry) {
			syncToolCall(entry.block, toolCall);
			this.#out.push({
				type: "toolcall_end",
				contentIndex: entry.index,
				toolCall: entry.block,
				partial: this.#partial,
			});
			this.#toolBlocks.delete(srcIndex);
			return;
		}
		// `end` without a matching `start` — release held text, then forward whole.
		this.#closeTextSource();
		this.#projectThinkingBefore(srcIndex);
		const block = cloneToolCall(toolCall);
		this.#partial.content.push(block);
		const index = this.#partial.content.length - 1;
		this.#anchor(index, srcIndex);
		this.#out.push({ type: "toolcall_start", contentIndex: index, partial: this.#partial });
		this.#out.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: this.#partial });
	}

	/**
	 * Finalize: replay any un-streamed visible-text tail from `message.content`,
	 * flush held-back fragments, close open blocks, and return the healed content.
	 */
	finish(message: AssistantMessage): AssistantMessage["content"] {
		for (const [srcIndex] of this.#thinkingBlocks) {
			const block = message.content[srcIndex];
			this.thinkingEnd(srcIndex, block?.type === "thinking" ? block : undefined);
		}
		// Safety net: signature-bearing thinking blocks whose events never
		// reached the projector at all (e.g. a terminal message assembled from
		// blocks that skipped per-item events) must still survive with their
		// text and signature intact.
		for (let srcIndex = 0; srcIndex < message.content.length; srcIndex++) {
			const block = message.content[srcIndex];
			if (block?.type !== "thinking" || !block.thinkingSignature) continue;
			if (this.#thinkingBlocks.has(srcIndex)) continue;
			this.#projectSignedThinking(srcIndex, block);
		}
		for (let srcIndex = 0; srcIndex < message.content.length; srcIndex++) {
			const block = message.content[srcIndex];
			if (block?.type === "text") this.#syncFinalText(srcIndex, block.text, block.textSignature);
		}
		this.#closeTextSource();
		const madeCall = this.#partial.content.some(block => block.type === "toolCall");
		for (const call of this.#scanner.refused(madeCall)) {
			this.#emitHealedToolCall(call.name, call.arguments, this.#healedSource);
		}
		return this.#mergeServerToolHistory(message);
	}

	#apply(events: readonly InbandScanEvent[], signature: string | undefined, srcIndex: number): void {
		for (const event of events) {
			if (event.type === "text") this.#emitText(event.text, signature, srcIndex);
			else if (event.type === "thinkingDelta") this.#emitHealedThinking(event.delta, srcIndex);
			else if (event.type === "impliedThinkingEnd") this.#closeImpliedThinking(srcIndex);
			else if (event.type === "toolEnd") this.#emitHealedToolCall(event.name, event.arguments, srcIndex);
		}
	}

	/** A call healed out of the visible text, emitted complete in stream order. */
	#emitHealedToolCall(name: string, args: Record<string, unknown>, srcIndex: number): void {
		this.#closeText();
		this.#closeThinking();
		const json = JSON.stringify(args);
		const block: StreamingToolCall = { type: "toolCall", id: generateHealedToolCallId(), name, arguments: args };
		setStreamingPartialJson(block, json);
		this.#partial.content.push(block);
		const index = this.#partial.content.length - 1;
		this.#anchor(index, srcIndex);
		this.#healedToolCall = true;
		this.#out.push({ type: "toolcall_start", contentIndex: index, partial: this.#partial });
		this.#out.push({ type: "toolcall_delta", contentIndex: index, delta: json, partial: this.#partial });
		clearStreamingPartialJson(block);
		this.#out.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: this.#partial });
	}

	/**
	 * A bare reasoning close with no open in this stream. When the open text
	 * block is the message's only content, everything in it was reasoning behind
	 * a template-prefilled opener: re-project it as a closed thinking block at
	 * the same index (`thinking_start` at an index replaces the block for
	 * event-replaying consumers). Any other position — content already
	 * preceded the text, or the text is blank — makes the tag a stray, which is
	 * dropped so it never reaches the stored turn.
	 */
	#closeImpliedThinking(srcIndex: number): void {
		if (!this.#text || this.#text.index !== 0 || this.#partial.content.length !== 1) return;
		const text = (this.#partial.content[0] as TextContent).text;
		if (text.trim().length === 0) return;
		this.#closeText();
		const block: ThinkingContent = { type: "thinking", thinking: text };
		this.#partial.content[0] = block;
		this.#anchor(0, srcIndex);
		this.#out.push({ type: "thinking_start", contentIndex: 0, partial: this.#partial });
		this.#out.push({ type: "thinking_delta", contentIndex: 0, delta: text, partial: this.#partial });
		this.#emitThinkingEnd(0);
	}

	#emitText(text: string, signature: string | undefined, srcIndex: number): void {
		if (text.length === 0) return;
		this.#closeThinking();
		if (!this.#text) {
			const block: TextContent =
				signature === undefined ? { type: "text", text: "" } : { type: "text", text: "", textSignature: signature };
			this.#partial.content.push(block);
			this.#text = { index: this.#partial.content.length - 1 };
			this.#anchor(this.#text.index, srcIndex);
			const projected = this.#textBlocksBySource.get(srcIndex);
			if (projected) projected.push(block);
			else this.#textBlocksBySource.set(srcIndex, [block]);
			this.#out.push({ type: "text_start", contentIndex: this.#text.index, partial: this.#partial });
		} else if (signature !== undefined) {
			(this.#partial.content[this.#text.index] as TextContent).textSignature = signature;
		}
		const block = this.#partial.content[this.#text.index] as TextContent;
		block.text += text;
		this.#out.push({ type: "text_delta", contentIndex: this.#text.index, delta: text, partial: this.#partial });
	}

	/** Healed (leaked) thinking carries no signature, matching the source fence. */
	#emitHealedThinking(text: string, srcIndex: number): void {
		if (text.length === 0) return;
		const index = this.#openThinking(srcIndex);
		const block = this.#partial.content[index] as ThinkingContent;
		block.thinking += text;
		this.#out.push({ type: "thinking_delta", contentIndex: index, delta: text, partial: this.#partial });
	}

	#openThinking(srcIndex: number): number {
		this.#closeText();
		if (!this.#thinking) {
			this.#partial.content.push({ type: "thinking", thinking: "" });
			this.#thinking = { index: this.#partial.content.length - 1 };
			this.#anchor(this.#thinking.index, srcIndex);
			this.#out.push({ type: "thinking_start", contentIndex: this.#thinking.index, partial: this.#partial });
		}
		return this.#thinking.index;
	}

	#closeTextSource(): void {
		const srcIndex = this.#activeTextSourceIndex;
		if (srcIndex !== undefined) {
			this.#apply(this.#scanner.flush(), this.#lastTextSignature, srcIndex);
		}
		this.#activeTextSourceIndex = undefined;
		this.#closeText();
		this.#closeThinking();
	}

	#anchor(index: number, srcIndex: number): void {
		const block = this.#partial.content[index];
		if (block) this.#sourceAnchors.set(block, srcIndex);
	}

	#mergeServerToolHistory(message: AssistantMessage): AssistantMessage["content"] {
		const pendingCalls = new Map<string, number>();
		const pairedIndexes = new Set<number>();
		for (let srcIndex = 0; srcIndex < message.content.length; srcIndex++) {
			const content = message.content[srcIndex];
			if (content?.type !== "anthropicServerTool" || !isAnthropicServerToolHistoryBlock(content.block)) continue;
			if (content.block.type === "server_tool_use") {
				pendingCalls.set(content.block.id, srcIndex);
				continue;
			}
			const callIndex = pendingCalls.get(content.block.tool_use_id);
			if (callIndex === undefined) continue;
			pairedIndexes.add(callIndex);
			pairedIndexes.add(srcIndex);
			pendingCalls.delete(content.block.tool_use_id);
		}

		const anchored: AnchoredContent[] = this.#partial.content.map((block, order) => ({
			block,
			sourceIndex: this.#sourceAnchors.get(block) ?? message.content.length + order,
			order,
		}));
		for (const srcIndex of pairedIndexes) {
			const content = message.content[srcIndex];
			if (content?.type !== "anthropicServerTool") continue;
			const cloned: AnthropicServerToolContent = {
				type: "anthropicServerTool",
				block: structuredClone(content.block),
			};
			anchored.push({ block: cloned, sourceIndex: srcIndex, order: srcIndex });
		}
		anchored.sort((left, right) => left.sourceIndex - right.sourceIndex || left.order - right.order);
		return anchored.map(({ block }) => block);
	}
	#closeText(): void {
		if (!this.#text) return;
		const block = this.#partial.content[this.#text.index] as TextContent;
		this.#out.push({ type: "text_end", contentIndex: this.#text.index, content: block.text, partial: this.#partial });
		this.#text = undefined;
	}

	#closeThinking(): void {
		if (!this.#thinking) return;
		const index = this.#thinking.index;
		this.#thinking = undefined;
		if (this.#pendingThinkingEnds.has(index)) return;
		this.#emitThinkingEnd(index);
	}

	#emitThinkingEnd(index: number): void {
		const block = this.#partial.content[index] as ThinkingContent;
		this.#out.push({
			type: "thinking_end",
			contentIndex: index,
			content: block.thinking,
			partial: this.#partial,
		});
	}
}
