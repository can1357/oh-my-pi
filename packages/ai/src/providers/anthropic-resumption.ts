/**
 * Reply resumption (beta `resumption-2026-10-08`), as Claude Code 2.1.336 runs it.
 *
 * A request carrying `resumption: {type: "enabled"}` opts its reply in. When the
 * server pauses that reply (`max_tokens`, `server_timeout`, `pause_turn`), its last
 * `message_delta` carries `stop_details.resumption: {type: "available", token}`, and
 * a block the pause cut ends with `content_block_stop` `{incomplete: true}`. The
 * same body sent again with the completed blocks as an assistant prefill and
 * `resumption: {type: "enabled", token}` continues that reply: the continuation
 * re-opens the cut block (same type and id), re-sends what was already delivered
 * as `replayed` deltas, then carries on.
 *
 * {@link spliceResumedReplies} joins the streams into one reply: block indexes
 * run on, a continuation's `message_start` becomes a usage-only `message_delta`,
 * and output tokens add up across the requests. A reply that cannot continue
 * ends at the pause exactly as the server sent it.
 *
 * @example
 * const events = spliceResumedReplies(response.events, {
 *   resume: async ({ token, content }) => (await send({ ...body, messages: [...body.messages, { role: "assistant", content }], resumption: { type: "enabled", token } })).events,
 * });
 */
import * as AIError from "../error";
import type {
	AnthropicStreamEvent,
	ContentBlockDelta,
	ContentBlockParam,
	RawContentBlockStopEvent,
	RawMessageDeltaEvent,
	ResponseContentBlock,
	ResponseMessage,
	Usage,
} from "./anthropic-wire";

/** Stop reasons a resumption token continues past. */
const PAUSE_LIMITS: Record<string, true> = { max_tokens: true, server_timeout: true, pause_turn: true };
/** Continuations one reply may chain before it stays paused. */
const MAX_CONTINUATIONS = 8;

/** A paused reply ready to continue: its token, and its completed blocks as the assistant prefill. */
export interface AnthropicPausedReply {
	token: string;
	content: ContentBlockParam[];
}

/** Hooks for {@link spliceResumedReplies}. */
export interface ResumedReplyHooks {
	/** Send the continuation; `undefined` leaves the reply paused. */
	resume(reply: AnthropicPausedReply): Promise<AsyncIterable<AnthropicStreamEvent> | undefined>;
	/** A continuation began: its message is now the reply's latest. */
	onContinued?(message: ResponseMessage): void;
}

interface ReplyBlock {
	/** Index in the spliced stream. */
	index: number;
	block: ResponseContentBlock;
	inputJson: string;
	/** The pause cut it; a continuation may re-open it. */
	cut: boolean;
	/** Re-opened by a continuation that is still re-sending delivered content. */
	replaying: boolean;
}

/**
 * Splice each continuation of a paused reply onto `events`, so the consumer sees one reply.
 * Without a pause carrying a token, events pass through unchanged.
 */
export async function* spliceResumedReplies(
	events: AsyncIterable<AnthropicStreamEvent>,
	hooks: ResumedReplyHooks,
): AsyncGenerator<AnthropicStreamEvent> {
	const complete: ReplyBlock[] = [];
	let open: ReplyBlock | undefined;
	let offset = 0;
	let nextIndex = 0;
	// Output tokens the paused requests before the current one produced.
	let outputBase = 0;
	let source = events;
	for (let continuations = 0; ; continuations++) {
		const continued = continuations > 0;
		let awaitsReplay = continued;
		let paused: { token: string; frame: RawMessageDeltaEvent } | undefined;
		let cutStop: RawContentBlockStopEvent | undefined;
		for await (const event of source) {
			switch (event.type) {
				case "message_start":
					if (!continued) {
						yield event;
						break;
					}
					hooks.onContinued?.(event.message);
					yield { type: "message_delta", delta: {}, usage: withOutputBase(event.message.usage, outputBase) };
					break;
				case "content_block_start": {
					const index = event.index + offset;
					if (awaitsReplay) {
						awaitsReplay = false;
						if (open?.cut && sameBlock(open.block, event.content_block)) {
							open.cut = false;
							open.replaying = true;
							cutStop = undefined;
							break;
						}
					}
					// The continuation did not re-open the cut block: close it as cut.
					if (cutStop) {
						yield cutStop;
						cutStop = undefined;
					}
					open = { index, block: { ...event.content_block }, inputJson: "", cut: false, replaying: false };
					yield offset === 0 ? event : { ...event, index };
					break;
				}
				case "content_block_delta":
					if (event.replayed && open?.replaying) break;
					if (open) {
						open.replaying = false;
						applyDelta(open, event.delta);
					}
					yield offset === 0 ? event : { ...event, index: event.index + offset };
					break;
				case "content_block_stop": {
					const index = event.index + offset;
					if (event.incomplete && open?.index === index) {
						open.cut = true;
						cutStop = { type: "content_block_stop", index };
						break;
					}
					if (open?.index === index) {
						complete.push(open);
						open = undefined;
					}
					nextIndex = index + 1;
					yield offset === 0 ? event : { ...event, index };
					break;
				}
				case "message_delta": {
					const frame =
						outputBase > 0 && event.usage ? { ...event, usage: withOutputBase(event.usage, outputBase) } : event;
					const token = continuations < MAX_CONTINUATIONS ? pauseToken(event) : undefined;
					if (token) {
						paused = { token, frame };
						break;
					}
					if (cutStop) {
						yield cutStop;
						cutStop = undefined;
					}
					yield frame;
					break;
				}
				case "message_stop":
					// Held while paused: the reply goes on, or stops below.
					if (!paused) yield event;
					break;
				default:
					yield event;
			}
		}
		if (!paused) return;
		const content = prefillOf(complete);
		const next = content && (await hooks.resume({ token: paused.token, content }));
		if (!next) {
			if (cutStop) yield cutStop;
			yield paused.frame;
			yield { type: "message_stop" };
			return;
		}
		outputBase = paused.frame.usage?.output_tokens ?? outputBase;
		offset = nextIndex;
		source = next;
	}
}

/** Whether a failure means the endpoint refused the resumption beta or field. */
export function isResumptionRejection(error: unknown): boolean {
	return AIError.status(error) === 400 && /resumption/i.test(error instanceof Error ? error.message : String(error));
}

/** The token a paused reply can continue from, when its stop is one resumption covers. */
function pauseToken(event: RawMessageDeltaEvent): string | undefined {
	const reason = event.delta.stop_reason;
	const resumption = event.delta.stop_details?.resumption;
	if (!reason || !Object.hasOwn(PAUSE_LIMITS, reason) || resumption?.type !== "available") return undefined;
	return resumption.token || undefined;
}

function withOutputBase(usage: Usage, base: number): Usage {
	return base > 0 ? { ...usage, output_tokens: (usage.output_tokens ?? 0) + base } : usage;
}

function sameBlock(cut: ResponseContentBlock, reopened: ResponseContentBlock): boolean {
	return cut.type === reopened.type && blockId(cut) === blockId(reopened);
}

function blockId(block: ResponseContentBlock): string | undefined {
	return "id" in block && typeof block.id === "string" ? block.id : undefined;
}

function applyDelta(target: ReplyBlock, delta: ContentBlockDelta): void {
	const { block } = target;
	switch (delta.type) {
		case "text_delta":
			if (block.type === "text") block.text += delta.text;
			break;
		case "thinking_delta":
			if (block.type === "thinking") block.thinking += delta.thinking;
			break;
		case "signature_delta":
			if (block.type === "thinking") block.signature = delta.signature;
			break;
		case "input_json_delta":
			target.inputJson += delta.partial_json;
			break;
	}
}

/** The completed blocks as wire params; `undefined` when one cannot be replayed (a tool input that does not parse). */
function prefillOf(blocks: readonly ReplyBlock[]): ContentBlockParam[] | undefined {
	const content: ContentBlockParam[] = [];
	for (const { block, inputJson } of blocks) {
		let input: Record<string, unknown> | undefined;
		if (inputJson) {
			try {
				input = JSON.parse(inputJson);
			} catch {
				return undefined;
			}
		}
		switch (block.type) {
			case "text":
				content.push({ type: "text", text: block.text });
				break;
			case "thinking":
				content.push({ type: "thinking", thinking: block.thinking, signature: block.signature ?? "" });
				break;
			case "tool_use":
				content.push({ type: "tool_use", id: block.id, name: block.name, input: input ?? block.input ?? {} });
				break;
			case "server_tool_use":
				content.push(input ? { ...block, input } : block);
				break;
			default:
				content.push(block);
		}
	}
	return content;
}
