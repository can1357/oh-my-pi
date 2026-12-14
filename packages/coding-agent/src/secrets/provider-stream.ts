import { type AssistantMessage, type AssistantMessageEvent, type RawSseEvent, type ToolCall } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import * as AIError from "@oh-my-pi/pi-ai/error";
import {
	copyCursorExecResolved,
	getStreamingPartialJson,
	setStreamingPartialJson,
} from "@oh-my-pi/pi-ai/utils/block-symbols";
import { parseStreamingJson, tryParseJson } from "@oh-my-pi/pi-utils";
import { CostCapError } from "../session/cost-gate";
import {
	maskAssistantMessageExtras,
	obfuscateMessages,
	transformAssistantReplayText,
	transformNativeReplayText,
} from "./message-transform";
import type { SecretObfuscator } from "./obfuscator";
import { canonicalizeSecretWireReferences } from "./wire-aliases";

type Block = AssistantMessage["content"][number];
type DeltaEvent = Extract<AssistantMessageEvent, { delta: string }>;

const projectedStreams = new WeakSet<AssistantMessageEventStream>();

/**
 * Source growth that advances a streaming block's cut: at least this many
 * characters and a 64th of the block so far, so re-redacting the growing
 * prefix costs O(n log n) over a block.
 */
const MIN_STREAM_STEP = 16;

/** The open string of a streamed JSON prefix: where it starts, and how much of its value has settled. */
interface OpenJsonString {
	at: number;
	cut: number;
}

/** A block streaming its settled, redacted prefix ahead of its end event. */
interface LiveBlock {
	/** Source (text, thinking, or tool-call input/JSON) when the cut last advanced. */
	source: string;
	/** Source characters `block` holds: text, thinking, or a custom tool call's raw input. */
	cut: number;
	/** A JSON tool call's open string. */
	open?: OpenJsonString;
	/** The cut prefix, unredacted; `#partial` redacts it like a finished block. */
	block?: Block;
	/** Redacted text already sent as deltas. */
	sent: string;
	/** The source stopped extending what was cut: the rest waits for the block's end. */
	held?: true;
}

/**
 * Mask a raw provider frame for diagnostics. Each line is masked on its own,
 * so a secret split across frames or JSON-escaped in one can survive.
 *
 * With `payload: false`, for consumers that keep only `event` and the `raw`
 * lines, `data` comes back blanked (not masked) and `comment` is omitted: the
 * payload is already in `raw` as its `data:` line, so masking it separately
 * would scan every payload twice.
 */
export function obfuscateRawSseEvent(
	obfuscator: SecretObfuscator,
	event: RawSseEvent,
	options?: { payload?: boolean },
): RawSseEvent {
	const payload = options?.payload ?? true;
	return obfuscator.withOutputRedaction(() =>
		obfuscator.batch(() => {
			const masked: RawSseEvent = {
				event: event.event === null ? null : obfuscator.obfuscate(event.event),
				data: payload ? obfuscator.obfuscate(event.data) : "",
				raw: event.raw.map(line => obfuscator.obfuscate(line)),
			};
			if (event.requestId !== undefined) masked.requestId = event.requestId;
			if (payload && event.comment !== undefined) masked.comment = obfuscator.obfuscate(event.comment);
			return masked;
		}),
	);
}

/** Mask a transport rejection without forwarding its potentially raw stack, body or cause. */
export function obfuscateProviderError(obfuscator: SecretObfuscator | undefined, error: unknown): unknown {
	// A local refusal never reached the provider; callers consume its typed budget data.
	if (!obfuscator?.obfuscates() || error instanceof CostCapError) return error;
	const message =
		typeof error === "string"
			? error
			: typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
				? error.message
				: "Provider stream failed";
	const projected = new Error(obfuscator.obfuscate(message));
	if (error instanceof Error) projected.name = obfuscator.obfuscate(error.name);
	const status = AIError.status(error);
	if (status !== undefined) Object.assign(projected, { status });
	return AIError.attach(projected, AIError.classify(error));
}

/** Redact provider content before it crosses into agent events, tools, or history. */
export function obfuscateProviderStream(
	obfuscator: SecretObfuscator | undefined,
	inner: AssistantMessageEventStream,
	canonicalize?: (text: string) => string,
): AssistantMessageEventStream {
	if (!obfuscator?.obfuscates() || projectedStreams.has(inner)) return inner;
	const out = new AssistantMessageEventStream();
	projectedStreams.add(out);
	out.forwardLocalWorkFrom(inner);
	const projector = new StreamProjector(obfuscator, out, canonicalize);
	void (async () => {
		try {
			for await (const event of inner) {
				if (event.type === "done") {
					out.push({ ...event, message: projector.finish(event.message) });
					return;
				}
				if (event.type === "error") {
					out.push({ ...event, error: projector.finish(event.error) });
					return;
				}
				projector.push(event);
			}
			out.end(projector.finish(await inner.result()));
		} catch (error) {
			out.fail(obfuscator.withOutputRedaction(() => obfuscateProviderError(obfuscator, error)));
		} finally {
			out.forwardLocalWorkFrom(undefined);
		}
	})();
	return out;
}

/**
 * A raw delta or growing partial can split a literal, a regex match (including
 * lookaround), or a JSON escape. A streaming block sends only the prefix
 * {@link SecretObfuscator.streamPrefixEnd} settles, redacted as its finished
 * block would be; the rest waits for more text or the block's end. Values a
 * later block reveals to be secret are masked in end events and the result,
 * not in deltas already sent.
 */
class StreamProjector {
	readonly #complete = new Map<number, Block>();
	readonly #pending = new Map<number, DeltaEvent["type"]>();
	readonly #live = new Map<number, LiveBlock>();
	readonly #redact: (text: string) => string;
	#lastIndex = -1;

	constructor(
		readonly obfuscator: SecretObfuscator,
		readonly out: AssistantMessageEventStream,
		readonly canonicalize?: (text: string) => string,
	) {
		const normalize = canonicalize ?? ((text: string) => canonicalizeSecretWireReferences(obfuscator, text));
		this.#redact = text => obfuscator.obfuscate(normalize(text));
	}

	push(event: Extract<AssistantMessageEvent, { partial: AssistantMessage }>): void {
		if (event.type === "start") {
			this.#complete.clear();
			this.#pending.clear();
			this.#live.clear();
			this.#lastIndex = -1;
			this.out.push({ ...event, partial: this.#partial(event.partial) });
			return;
		}
		const { contentIndex, partial } = event;
		this.#lastIndex = Math.max(this.#lastIndex, contentIndex);
		const source = partial.content[contentIndex];
		switch (event.type) {
			case "text_delta":
			case "thinking_delta":
			case "toolcall_delta":
				this.#pending.set(contentIndex, event.type);
				this.#stream(event.type, contentIndex, partial);
				return;
			case "text_start":
			case "thinking_start":
			case "toolcall_start":
				this.out.push({ ...event, partial: this.#partial(partial) });
				return;
			case "text_end": {
				const view = this.#completeBlock(partial, contentIndex, {
					...(source?.type === "text" ? source : undefined),
					type: "text",
					text: event.content,
				});
				const block = view.content[contentIndex] as Extract<Block, { type: "text" }>;
				this.out.push({ ...event, content: block.text, partial: view });
				return;
			}
			case "thinking_end": {
				const view = this.#completeBlock(partial, contentIndex, {
					...(source?.type === "thinking" ? source : undefined),
					type: "thinking",
					thinking: event.content,
				});
				const block = view.content[contentIndex] as Extract<Block, { type: "thinking" }>;
				this.out.push({ ...event, content: block.thinking, partial: view });
				return;
			}
			case "toolcall_end": {
				const view = this.#completeBlock(partial, contentIndex, { ...event.toolCall });
				this.out.push({ ...event, toolCall: view.content[contentIndex] as ToolCall, partial: view });
				return;
			}
			case "image_end": {
				const view = this.#completeBlock(partial, contentIndex, event.content);
				this.out.push({ ...event, content: view.content[contentIndex] as typeof event.content, partial: view });
			}
		}
	}

	/** Send the part of a streaming block that later text can no longer redact differently. */
	#stream(type: DeltaEvent["type"], index: number, message: AssistantMessage): void {
		const source = message.content[index];
		const text = streamSource(source);
		if (source === undefined || text === undefined) return;
		let live = this.#live.get(index);
		if (live === undefined) this.#live.set(index, (live = { source: "", cut: 0, sent: "" }));
		if (live.held || text.length - live.source.length < Math.max(MIN_STREAM_STEP, text.length >> 6)) return;
		if (!text.startsWith(live.source)) {
			live.held = true;
			return;
		}
		live.source = text;
		const settled = this.obfuscator.withOutputRedaction(() => this.#settle(source, text, live));
		if (settled === undefined) return;
		live.block = settled.block;
		const partial = this.#partial(message);
		const shown = settled.json ?? deltaSource(partial.content[index]);
		if (shown === undefined || !shown.startsWith(live.sent)) {
			live.held = true;
			return;
		}
		if (shown.length === live.sent.length) return;
		this.#send(type, index, partial, shown, live.sent);
		live.sent = shown;
	}

	/** Advance a streaming block's cut: the unredacted prefix to show, and a JSON tool call's redacted prefix. */
	#settle(source: Block, text: string, live: LiveBlock): { block: Block; json?: string } | undefined {
		if (source.type === "toolCall" && source.customWireName === undefined) {
			const { json, open } = redactJsonPrefix(
				text,
				this.#redact,
				(value, from) => this.obfuscator.streamPrefixEnd(value, from),
				live.open,
			);
			live.open = open;
			return json === live.sent ? undefined : { block: pendingCall(source, parseStreamingJson(json)), json };
		}
		const cut = this.obfuscator.streamPrefixEnd(text, live.cut);
		if (cut === live.cut) return undefined;
		live.cut = cut;
		const prefix = text.slice(0, cut);
		switch (source.type) {
			case "text":
				return { block: { type: "text", text: prefix } };
			case "thinking":
				return {
					block: { type: "thinking", thinking: prefix, summary: source.summary, narration: source.narration },
				};
			case "toolCall":
				return { block: pendingCall(source, { input: prefix }) };
		}
		return undefined;
	}

	/** Push the part of `shown` past `sent`; a tool call carries `shown` as its streamed JSON. */
	#send(type: DeltaEvent["type"], contentIndex: number, partial: AssistantMessage, shown: string, sent: string): void {
		const delta = shown.slice(sent.length);
		if (type === "toolcall_delta") {
			const call = { ...partial.content[contentIndex] } as ToolCall;
			setStreamingPartialJson(call, shown);
			const content = partial.content.slice();
			content[contentIndex] = call;
			partial = { ...partial, content };
		}
		this.out.push({ type, contentIndex, delta, partial });
	}

	#partial(message: AssistantMessage): AssistantMessage {
		// Provider events can all reference the same mutable message, even if a
		// future block is already present by the time we read the start event.
		const content: Block[] = [];
		const count = Math.min(message.content.length, this.#lastIndex + 1);
		for (let index = 0; index < count; index++) {
			const completed = this.#complete.get(index) ?? this.#live.get(index)?.block;
			if (completed !== undefined) {
				content.push(completed);
				continue;
			}
			const block = message.content[index];
			switch (block.type) {
				case "text":
					content.push({ type: "text", text: "" });
					break;
				case "thinking":
					content.push({ type: "thinking", thinking: "", summary: block.summary, narration: block.narration });
					break;
				case "toolCall":
					content.push(pendingCall(block, {}));
					break;
				default:
					content.push(block);
			}
		}
		const masked = this.obfuscator.withOutputRedaction(() =>
			maskAssistantMessage(
				this.obfuscator,
				{ ...message, content, providerPayload: undefined, fallbackCreditHandle: undefined },
				this.canonicalize,
			),
		);
		// Masking drops a call's raw streamed JSON. A call still streaming carries the redacted prefix
		// sent so far instead: consumers read a call without one as holding its final arguments.
		let streaming: Block[] | undefined;
		for (let index = 0; index < masked.content.length; index++) {
			const block = masked.content[index];
			if (block?.type !== "toolCall" || this.#complete.has(index)) continue;
			const call = { ...block };
			setStreamingPartialJson(call, this.#live.get(index)?.sent ?? "");
			(streaming ??= masked.content.slice())[index] = call;
		}
		return streaming ? { ...masked, content: streaming } : masked;
	}

	#completeBlock(message: AssistantMessage, index: number, block: Block): AssistantMessage {
		this.#complete.set(index, block);
		const sent = this.#live.get(index)?.sent ?? "";
		this.#live.delete(index);
		const partial = this.#partial(message);
		const deltaType =
			this.#pending.get(index) ??
			(block.type === "text" ? "text_delta" : block.type === "thinking" ? "thinking_delta" : undefined);
		this.#pending.delete(index);
		if (deltaType !== undefined) this.#emitDelta(deltaType, index, partial, true, sent);
		return partial;
	}

	/**
	 * Send what a block's deltas still owe: the redacted block past what was
	 * streamed. A block whose redaction changed what was already sent gets no
	 * delta; its end event and the result carry the masked text.
	 */
	#emitDelta(
		type: DeltaEvent["type"],
		contentIndex: number,
		partial: AssistantMessage,
		complete: boolean,
		sent: string,
	): void {
		const block = partial.content[contentIndex];
		if (block?.type === "toolCall" && !complete) return;
		const shown = deltaSource(block);
		if (shown !== undefined && shown.length > sent.length && shown.startsWith(sent)) {
			this.#send(type, contentIndex, partial, shown, sent);
		}
	}

	finish(message: AssistantMessage): AssistantMessage {
		const result = this.obfuscator.withOutputRedaction(() =>
			maskAssistantMessage(this.obfuscator, message, this.canonicalize),
		);
		for (const [index, type] of this.#pending) {
			this.#emitDelta(type, index, result, false, this.#live.get(index)?.sent ?? "");
		}
		return result;
	}
}

/** A tool call's identity with `args`, before its arguments are known to be safe to show. */
function pendingCall(block: ToolCall, args: ToolCall["arguments"]): ToolCall {
	const call: ToolCall = {
		type: "toolCall",
		id: block.id,
		name: block.name,
		arguments: args,
		customWireName: block.customWireName,
		namespace: block.namespace,
	};
	copyCursorExecResolved(call, block);
	return call;
}

/** The growing text a streaming block's deltas come from: text, thinking, or a tool call's input/JSON. */
function streamSource(block: Block | undefined): string | undefined {
	switch (block?.type) {
		case "text":
			return block.text;
		case "thinking":
			return block.thinking;
		case "toolCall":
			return getStreamingPartialJson(block);
	}
	return undefined;
}

/** What a redacted block's deltas spell out: its text, or a tool call's raw input or argument JSON. */
function deltaSource(block: Block | undefined): string | undefined {
	switch (block?.type) {
		case "text":
			return block.text;
		case "thinking":
			return block.thinking;
		case "toolCall": {
			const input = block.customWireName === undefined ? undefined : block.arguments.input;
			return typeof input === "string" ? input : JSON.stringify(block.arguments);
		}
	}
	return undefined;
}

/**
 * Redact a streamed tool-call JSON prefix into the shape `JSON.stringify`
 * gives the finished arguments: string values decoded, passed through `redact`
 * and re-encoded; keys, numbers and punctuation kept; whitespace between
 * tokens dropped. An unterminated value shows up to `cutAt` (see
 * {@link SecretObfuscator.streamPrefixEnd}), resuming from `open` when it is
 * the same string; everything after it is held.
 */
function redactJsonPrefix(
	raw: string,
	redact: (text: string) => string,
	cutAt: (value: string, from: number) => number,
	open: OpenJsonString | undefined,
): { json: string; open?: OpenJsonString } {
	let json = "";
	const objects: boolean[] = [];
	let key = false;
	for (let at = 0; at < raw.length; at++) {
		const char = raw[at]!;
		if (char !== '"') {
			if (char === " " || char === "\n" || char === "\r" || char === "\t") continue;
			if (char === "{" || char === "[") {
				objects.push(char === "{");
				key = char === "{";
			} else if (char === "}" || char === "]") {
				objects.pop();
			} else if (char === ",") {
				key = objects.at(-1) === true;
			} else if (char === ":") {
				key = false;
			}
			json += char;
			continue;
		}
		const close = jsonStringEnd(raw, at);
		if (close === -1) {
			const value = decodeOpenJsonString(raw.slice(at + 1));
			if (value === undefined) break;
			if (key) return { json: json + JSON.stringify(value).slice(0, -1) };
			const cut = cutAt(value, open?.at === at ? open.cut : 0);
			return { json: json + JSON.stringify(redact(value.slice(0, cut))).slice(0, -1), open: { at, cut } };
		}
		const value = tryParseJson<string>(raw.slice(at, close + 1));
		if (typeof value !== "string") break;
		json += JSON.stringify(key ? value : redact(value));
		at = close;
	}
	return { json };
}

/** Index of the quote closing the JSON string opened at `at`; -1 while it is open. */
function jsonStringEnd(raw: string, at: number): number {
	for (let quote = raw.indexOf('"', at + 1); quote !== -1; quote = raw.indexOf('"', quote + 1)) {
		let slashes = 0;
		while (raw[quote - 1 - slashes] === "\\") slashes++;
		if (slashes % 2 === 0) return quote;
	}
	return -1;
}

/** The value of an unterminated JSON string body, a trailing partial escape left out; undefined when malformed. */
function decodeOpenJsonString(body: string): string | undefined {
	const escape = /\\(?:u[0-9a-fA-F]{0,3})?$/.exec(body);
	if (escape) {
		let slashes = 0;
		while (body[escape.index - 1 - slashes] === "\\") slashes++;
		if (slashes % 2 === 0) body = body.slice(0, escape.index);
	}
	const value = tryParseJson<string>(`"${body}"`);
	return typeof value === "string" ? value : undefined;
}

/** Mask a settled message without touching clean signed replay or encrypted bytes. */
export function maskAssistantMessage(
	obfuscator: SecretObfuscator | undefined,
	raw: AssistantMessage,
	canonicalize?: (text: string) => string,
): AssistantMessage {
	if (!obfuscator?.obfuscates()) return raw;
	// Gateway/proxy providers can omit terminal content; side turns already
	// tolerate that envelope and still report its usage and textual error.
	if (!Array.isArray(raw.content)) raw = { ...raw, content: [] };
	return obfuscator.batch(() => {
		const normalize = canonicalize ?? ((text: string) => canonicalizeSecretWireReferences(obfuscator, text));
		const content = transformAssistantReplayText(raw.content, normalize);
		const canonical = transformNativeReplayText(content === raw.content ? raw : { ...raw, content }, normalize);
		const message = obfuscateMessages(obfuscator, [canonical])[0] as AssistantMessage;
		const redact = (text: string): string => obfuscator.obfuscate(normalize(text));
		return maskAssistantMessageExtras(message, redact, {
			rawContent: raw.content,
			clearStreamingPartial: true,
		});
	});
}
