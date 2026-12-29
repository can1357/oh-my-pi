import type { RefusalStreamEvent, RefusalTimeline } from "../types";
import type { AnthropicStreamEvent, Usage } from "./anthropic-wire";

// Only protocol identifiers, never arbitrary strings from a compatible endpoint. Omit suspect names
// rather than cutting them short: a prefix of a credential or prose still discloses its contents.
const IDENTIFIER = /^[a-z_][a-z0-9_-]{0,63}$/i;
const CREDENTIAL_PREFIX = /^(?:sk-|fct_|gh[opusr]_|github_pat_|glpat-|xox[baprs]-|AKIA|ASIA|eyJ)/i;
const MESSAGE_ID = /^msg_[A-Za-z0-9_]{1,64}$/;
const TOOL_ID = /^(?:toolu|srvtoolu)_[A-Za-z0-9_-]{1,64}$/;

function identifier(value: unknown): string | undefined {
	return typeof value === "string" && IDENTIFIER.test(value) && !CREDENTIAL_PREFIX.test(value) ? value : undefined;
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function recordUsage(row: RefusalStreamEvent, usage: Usage | undefined): void {
	if (!usage) return;
	if (isCount(usage.input_tokens)) row.inputTokens = usage.input_tokens;
	if (isCount(usage.output_tokens)) row.outputTokens = usage.output_tokens;
	if (isCount(usage.cache_read_input_tokens)) row.cacheReadTokens = usage.cache_read_input_tokens;
	if (isCount(usage.cache_creation_input_tokens)) row.cacheWriteTokens = usage.cache_creation_input_tokens;
	const reasoning = usage.output_tokens_details?.thinking_tokens ?? usage.output_tokens_details?.reasoning_tokens;
	if (isCount(reasoning)) row.reasoningTokens = reasoning;
}

function recordChars(row: RefusalStreamEvent, value: unknown): void {
	if (typeof value === "string") row.chars = value.length;
}

/** A single received response. Never retains the envelope, its raw lines, or the assembled assistant message. */
export class AnthropicRefusalCapture {
	readonly #events: RefusalStreamEvent[] = [];
	readonly #timeline: RefusalTimeline;
	readonly #startedAt: number;
	#closed = false;

	constructor(source: RefusalTimeline["source"], clientStart: number, fetchStart: number | undefined) {
		this.#startedAt = fetchStart ?? clientStart;
		this.#timeline = {
			source,
			clock: fetchStart === undefined ? "client" : "fetch",
			startedAt: performance.timeOrigin + this.#startedAt,
			events: this.#events,
		};
	}

	/** Called at dispatch, including for comments, unnamed, unknown and unparsable wire frames. */
	receive(name: unknown): RefusalStreamEvent | undefined {
		if (this.#closed) return undefined;
		const event = name === null ? "unnamed" : (identifier(name) ?? "unknown");
		const row = { event, elapsedMs: performance.now() - this.#startedAt };
		this.#events.push(row);
		return row;
	}

	/** Enrich that dispatch only with matching, already-decoded protocol data. No parse/stringify for diagnostics. */
	decoded(row: RefusalStreamEvent, envelope: AnthropicStreamEvent): void {
		if (row.event !== envelope?.type) return;
		switch (envelope.type) {
			case "message_start": {
				const msg = envelope.message;
				if (typeof msg?.id === "string" && MESSAGE_ID.test(msg.id)) row.messageId = msg.id;
				if (msg?.stop_reason) row.stopReason = identifier(msg.stop_reason);
				recordUsage(row, msg?.usage);
				break;
			}
			case "content_block_start": {
				if (isCount(envelope.index)) row.index = envelope.index;
				const block = envelope.content_block;
				if (!block) break;
				row.blockType = identifier(block.type);
				switch (block.type) {
					case "text":
						recordChars(row, block.text);
						break;
					case "thinking":
						recordChars(row, block.thinking);
						break;
					case "redacted_thinking":
						recordChars(row, block.data);
						break;
					case "compaction":
						recordChars(row, block.content);
						break;
					case "tool_use":
					case "server_tool_use":
						row.toolName = identifier(block.name);
						if (typeof block.id === "string" && TOOL_ID.test(block.id)) row.toolId = block.id;
						break;
				}
				break;
			}
			case "content_block_delta": {
				if (isCount(envelope.index)) row.index = envelope.index;
				if (typeof envelope.replayed === "boolean") row.replayed = envelope.replayed;
				const delta = envelope.delta;
				if (!delta) break;
				row.deltaType = identifier(delta.type);
				switch (delta.type) {
					case "text_delta":
						recordChars(row, delta.text);
						break;
					case "thinking_delta":
						recordChars(row, delta.thinking);
						break;
					case "signature_delta":
						recordChars(row, delta.signature);
						break;
					case "input_json_delta":
						recordChars(row, delta.partial_json);
						break;
				}
				break;
			}
			case "content_block_stop":
				if (isCount(envelope.index)) row.index = envelope.index;
				if (typeof envelope.incomplete === "boolean") row.incomplete = envelope.incomplete;
				break;
			case "message_delta":
				if (envelope.delta?.stop_reason) row.stopReason = identifier(envelope.delta.stop_reason);
				if (envelope.delta?.stop_details?.category) row.category = identifier(envelope.delta.stop_details.category);
				recordUsage(row, envelope.usage);
				break;
			case "message_stop":
				// The HTTP connection may continue draining in the background. The message has ended.
				this.#closed = true;
				break;
		}
	}

	/** Freeze observations at the refused reply; the result can outlive the stream. */
	finish(): RefusalTimeline {
		this.#closed = true;
		return this.#timeline;
	}

	/** Release observations belonging to a successful, superseded or aborted response. */
	discard(): void {
		this.#closed = true;
		this.#events.length = 0;
	}
}
