import { type AssistantMessage, type AssistantMessageEvent, type RawSseEvent, type ToolCall } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import * as AIError from "@oh-my-pi/pi-ai/error";
import {
	clearStreamingPartialJson,
	copyCursorExecResolved,
	getStreamingPartialJson,
	setStreamingPartialJson,
} from "@oh-my-pi/pi-ai/utils/block-symbols";
import { parseReasoningDetailsSignature } from "@oh-my-pi/pi-ai/utils/reasoning-source";
import { isRecord, parseStreamingJson, tryParseJson } from "@oh-my-pi/pi-utils";
import { CostCapError } from "../session/cost-gate";
import { obfuscateMessages, transformAssistantReplayText, transformNativeReplayText } from "./message-transform";
import type { JsonValue, SecretObfuscator } from "./obfuscator";
import { mapJsonStrings } from "./placeholder-scan";
import { canonicalizeSecretWireReferences } from "./wire-aliases";

type Block = AssistantMessage["content"][number];
type DeltaEvent = Extract<AssistantMessageEvent, { delta: string }>;

const projectedStreams = new WeakSet<AssistantMessageEventStream>();

// Each partial revisits completed blocks. Remember only the absence of readable details,
// never a redaction decision: later events can reveal new secrets or replace a signature.
const signaturesWithoutDetails = new WeakMap<Extract<Block, { type: "thinking" }>, string>();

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
export function obfuscateProviderError(
	obfuscator: SecretObfuscator | undefined,
	error: unknown,
	provider?: string,
): unknown {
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
	return AIError.attach(projected, AIError.classify(error, undefined, provider));
}

/** Redact provider content before it crosses into agent events, tools, or history. */
export function obfuscateProviderStream(
	obfuscator: SecretObfuscator | undefined,
	inner: AssistantMessageEventStream,
	canonicalize?: (text: string) => string,
	provider?: string,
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
			out.fail(obfuscator.withOutputRedaction(() => obfuscateProviderError(obfuscator, error, provider)));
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
	readonly #normalize: (text: string) => string;
	readonly #redact: (text: string) => string;
	#lastIndex = -1;

	constructor(
		readonly obfuscator: SecretObfuscator,
		readonly out: AssistantMessageEventStream,
		readonly canonicalize?: (text: string) => string,
	) {
		this.#normalize = canonicalize ?? (text => canonicalizeSecretWireReferences(obfuscator, text));
		this.#redact = text => obfuscator.obfuscate(this.#normalize(text));
	}

	/**
	 * What a redacted block's deltas spell out. A thinking signature arrives after
	 * the text, so thinking deltas always spell secret aliases canonically, even
	 * where the signed block keeps them as received.
	 */
	#deltaText(block: Block | undefined): string | undefined {
		return block?.type === "thinking" ? this.#normalize(block.thinking) : deltaSource(block);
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
		this.#discardFrom(partial.content.length);
		this.#lastIndex = Math.max(this.#lastIndex, Math.min(contentIndex, partial.content.length - 1));
		const source = partial.content[contentIndex];
		switch (event.type) {
			case "text_delta":
			case "thinking_delta":
			case "toolcall_delta":
				if (source === undefined) return;
				this.#pending.set(contentIndex, event.type);
				this.#stream(event.type, contentIndex, partial);
				return;
			case "text_start":
			case "thinking_start":
			case "toolcall_start":
				this.out.push({ ...event, partial: this.#partial(partial) });
				return;
			case "text_end": {
				const { view, block } = this.#completeBlock(partial, contentIndex, {
					...(source?.type === "text" ? source : undefined),
					type: "text",
					text: event.content,
				});
				this.out.push({ ...event, content: (block as Extract<Block, { type: "text" }>).text, partial: view });
				return;
			}
			case "thinking_end": {
				const { view, block } = this.#completeBlock(partial, contentIndex, {
					...(source?.type === "thinking" ? source : undefined),
					type: "thinking",
					thinking: event.content,
				});
				this.out.push({
					...event,
					content: (block as Extract<Block, { type: "thinking" }>).thinking,
					partial: view,
				});
				return;
			}
			case "toolcall_end": {
				const { view, block } = this.#completeBlock(partial, contentIndex, { ...event.toolCall });
				this.out.push({ ...event, toolCall: block as ToolCall, partial: view });
				return;
			}
			case "image_end": {
				const { view, block } = this.#completeBlock(partial, contentIndex, event.content);
				this.out.push({ ...event, content: block as typeof event.content, partial: view });
			}
		}
	}

	/**
	 * Forget blocks past `length`. A provider that retries in place (Codex)
	 * balances the abandoned attempt's open blocks, then truncates its live
	 * message before this projector reads those events; the replay reuses the
	 * indexes, so state kept for the abandoned blocks would shadow it.
	 */
	#discardFrom(length: number): void {
		if (this.#lastIndex < length) return;
		for (const map of [this.#complete, this.#pending, this.#live]) {
			for (const index of map.keys()) if (index >= length) map.delete(index);
		}
		this.#lastIndex = length - 1;
	}

	/** Send the part of a streaming block that later text can no longer redact differently. */
	#stream(type: DeltaEvent["type"], index: number, message: AssistantMessage): void {
		const source = message.content[index];
		const text = streamSource(source);
		if (source === undefined || text === undefined) return;
		let live = this.#live.get(index);
		if (live === undefined) this.#live.set(index, (live = { source: "", cut: 0, sent: "" }));
		const titles = source.type === "thinking" && source.titles === true;
		if (live.held || (!titles && text.length - live.source.length < Math.max(MIN_STREAM_STEP, text.length >> 6))) {
			return;
		}
		if (!text.startsWith(live.source)) {
			live.held = true;
			return;
		}
		live.source = text;
		const settled = this.obfuscator.withOutputRedaction(() => this.#settle(source, text, live));
		if (settled === undefined) return;
		live.block = settled.block;
		const partial = this.#partial(message);
		const shown = settled.json ?? this.#deltaText(partial.content[index]);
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
		// Each thinking title arrives as a whole line and the next may be seconds away: a finished line is
		// redacted like a finished block, not held in case it grows into a secret.
		const cut =
			source.type === "thinking" && source.titles
				? text.lastIndexOf("\n") + 1
				: this.obfuscator.streamPrefixEnd(text, live.cut);
		if (cut === live.cut) return undefined;
		live.cut = cut;
		const prefix = text.slice(0, cut);
		switch (source.type) {
			case "text":
				return { block: { type: "text", text: prefix } };
			case "thinking":
				return {
					block: {
						type: "thinking",
						thinking: prefix,
						summary: source.summary,
						narration: source.narration,
						titles: source.titles,
					},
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
					content.push({
						type: "thinking",
						thinking: "",
						summary: block.summary,
						narration: block.narration,
						titles: block.titles,
					});
					break;
				case "toolCall":
					content.push(pendingCall(block, {}));
					break;
				default:
					content.push(block);
			}
		}
		const masked = this.#mask(message, content);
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

	/** Mask `content` as the content of `message`, without its byte-exact replay copies. */
	#mask(message: AssistantMessage, content: Block[]): AssistantMessage {
		return this.obfuscator.withOutputRedaction(() =>
			maskAssistantMessage(
				this.obfuscator,
				{ ...message, content, providerPayload: undefined, fallbackCreditHandle: undefined },
				this.canonicalize,
			),
		);
	}

	/**
	 * Settle a block at its end event: the projected message and the block's
	 * masked form. A block past the end of `message` belongs to an attempt the
	 * provider already discarded; it is masked on its own and leaves no state.
	 */
	#completeBlock(message: AssistantMessage, index: number, block: Block): { view: AssistantMessage; block: Block } {
		const sent = this.#live.get(index)?.sent ?? "";
		this.#live.delete(index);
		if (index >= message.content.length) {
			this.#pending.delete(index);
			return { view: this.#partial(message), block: this.#mask(message, [block]).content[0] };
		}
		this.#complete.set(index, block);
		const view = this.#partial(message);
		const deltaType =
			this.#pending.get(index) ??
			(block.type === "text" ? "text_delta" : block.type === "thinking" ? "thinking_delta" : undefined);
		this.#pending.delete(index);
		if (deltaType !== undefined) this.#emitDelta(deltaType, index, view, true, sent);
		return { view, block: view.content[index] };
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
		const shown = this.#deltaText(block);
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
		const content = transformAssistantReplayText(raw.content, normalize, { keepSignedThinking: true });
		const canonical = transformNativeReplayText(content === raw.content ? raw : { ...raw, content }, normalize);
		const message = obfuscateMessages(obfuscator, [canonical])[0] as AssistantMessage;
		const mask = (text: string): string => obfuscator.obfuscate(text);
		const redact = (text: string): string => obfuscator.obfuscate(normalize(text));
		const redactData = <T>(value: T): T => mapJsonStrings(value as JsonValue, redact) as T;
		let result = message;
		for (let index = 0; index < message.content.length; index++) {
			const block = message.content[index];
			let projected = block;
			switch (block.type) {
				case "thinking": {
					const signature = block.thinkingSignature;
					if (!signature || signaturesWithoutDetails.get(block) === signature) break;
					const envelope = parseReasoningDetailsSignature(signature);
					if (!envelope?.reasoningDetails) {
						signaturesWithoutDetails.set(block, signature);
						break;
					}
					// Signed bytes: an alias in them is already redacted, so only a real secret voids the envelope.
					if (
						envelope.reasoningDetails.some(detail =>
							detail.type === "reasoning.text"
								? maskTextFields(detail, ["text"], mask) !== detail
								: detail.type === "reasoning.summary" && maskTextFields(detail, ["summary"], mask) !== detail,
						)
					) {
						projected = { ...block, thinkingSignature: envelope.field };
					}
					break;
				}
				case "toolCall": {
					let { providerMetadata } = block;
					if (providerMetadata?.type === "computer") {
						const actions = mapChanged(providerMetadata.actions, action =>
							action.type === "type" ? maskTextFields(action, ["text"], redact) : action,
						);
						const pendingSafetyChecks = mapChanged(providerMetadata.pendingSafetyChecks, check =>
							maskTextFields(check, ["message"], redact),
						);
						if (
							actions !== providerMetadata.actions ||
							pendingSafetyChecks !== providerMetadata.pendingSafetyChecks
						) {
							providerMetadata = { ...providerMetadata, actions, pendingSafetyChecks };
						}
					}
					const source = raw.content[index];
					// Owned-tool syntax can carry a JSON-escaped copy that a literal
					// scan cannot match. A rewritten call cannot reuse that syntax.
					const rawBlock =
						source?.type === "toolCall" && source.arguments !== block.arguments ? undefined : block.rawBlock;
					if (
						getStreamingPartialJson(block) !== undefined ||
						providerMetadata !== block.providerMetadata ||
						rawBlock !== block.rawBlock
					) {
						projected = { ...block, providerMetadata, rawBlock };
						clearStreamingPartialJson(projected);
					}
					break;
				}
				case "anthropicServerTool": {
					const native = block.block;
					if (native.type === "server_tool_use") {
						const input = redactData(native.input);
						if (input !== native.input) projected = { ...block, block: { ...native, input } };
					} else {
						const content = Array.isArray(native.content)
							? mapChanged(native.content, item => maskTextFields(item, ["text", "title", "url"], redact))
							: typeof native.content === "string"
								? redact(native.content)
								: maskTextFields(native.content, ["message"], redact);
						if (content !== native.content) projected = { ...block, block: { ...native, content } };
					}
					break;
				}
				case "image": {
					const url = block.url === undefined ? undefined : redact(block.url);
					const providerFile = maskTextFields(block.providerFile, ["uri"], redact);
					if (url !== block.url || providerFile !== block.providerFile)
						projected = { ...block, url, providerFile };
				}
			}
			if (projected !== block) {
				if (result === message) result = { ...message, content: message.content.slice() };
				result.content[index] = projected;
			}
		}
		let { providerPayload, fallbackCreditHandle, stopDetails } = result;
		// These payloads retain a byte-exact second copy of the output. If it
		// contains secrets, omit the native state and replay the projected blocks.
		const hasSecret = (value: unknown) => redactData(value) !== value;
		switch (providerPayload?.type) {
			case "cursorHistory":
				if (providerPayload.records.some(record => cursorRecordHasSecret(record, hasSecret))) {
					providerPayload = undefined;
				}
				break;
			case "anthropicCompaction":
				if (hasSecret(providerPayload.content)) providerPayload = undefined;
				break;
		}
		if (fallbackCreditHandle?.refusedContent !== undefined) {
			const refusedContent = maskAssistantMessage(
				obfuscator,
				{
					...raw,
					providerPayload: undefined,
					fallbackCreditHandle: undefined,
					content: fallbackCreditHandle.refusedContent,
				},
				canonicalize,
			).content;
			if (refusedContent !== fallbackCreditHandle.refusedContent) {
				fallbackCreditHandle = { ...fallbackCreditHandle, refusedContent };
			}
		}
		if (stopDetails) {
			const explanation = redactData(stopDetails.explanation);
			if (explanation !== stopDetails.explanation) stopDetails = { ...stopDetails, explanation };
		}
		const errorMessage = redactData(result.errorMessage);
		const errorClassificationMessage = redactData(result.errorClassificationMessage);
		const toolCallAbortMessages = redactData(result.toolCallAbortMessages);
		const inputTransformations =
			result.inputTransformations &&
			mapChanged(result.inputTransformations, change => maskTextFields(change, ["path", "reason"], redact));
		if (
			providerPayload === result.providerPayload &&
			fallbackCreditHandle === result.fallbackCreditHandle &&
			stopDetails === result.stopDetails &&
			errorMessage === result.errorMessage &&
			errorClassificationMessage === result.errorClassificationMessage &&
			toolCallAbortMessages === result.toolCallAbortMessages &&
			inputTransformations === result.inputTransformations
		) {
			return result;
		}
		return {
			...result,
			providerPayload,
			fallbackCreditHandle,
			stopDetails,
			errorMessage,
			errorClassificationMessage,
			toolCallAbortMessages,
			inputTransformations,
		};
	});
}

/** Read only documented textual fields; signatures, identifiers and opaque bytes are not redactable text. */
function maskTextFields<T>(value: T, keys: readonly string[], mask: (text: string) => string): T {
	if (!isRecord(value)) return value;
	let result: Record<string, unknown> | undefined;
	for (const key of keys) {
		const text = value[key];
		if (typeof text !== "string") continue;
		const projected = mask(text);
		if (projected === text) continue;
		(result ??= { ...value })[key] = projected;
	}
	return (result as T | undefined) ?? value;
}

function mapChanged<T>(items: T[], project: (item: T) => T): T[] {
	let result: T[] | undefined;
	for (let index = 0; index < items.length; index++) {
		const item = items[index];
		const next = project(item);
		if (next !== item) (result ??= items.slice())[index] = next;
	}
	return result ?? items;
}

function cursorRecordHasSecret(record: string, hasSecret: (value: unknown) => boolean): boolean {
	const parsed = tryParseJson(record);
	if (parsed === null) return hasSecret(record);
	if (!isRecord(parsed)) return typeof parsed === "string" && hasSecret(parsed);
	const { content } = parsed;
	if (typeof content === "string") return hasSecret(content);
	return (
		Array.isArray(content) &&
		content.some(part => {
			if (!isRecord(part)) return typeof part === "string" && hasSecret(part);
			switch (part.type) {
				case "text":
				case "reasoning":
					return hasSecret(part.text);
				case "tool-call":
					return hasSecret(part.args);
				case "tool-result":
					return hasSecret(part.result);
				default:
					return false;
			}
		})
	);
}
