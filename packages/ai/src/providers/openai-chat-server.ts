import { randomUUID } from "node:crypto";
import { type } from "@oh-my-pi/omptype";
import {
	isOpenAIReasoningEffort,
	isOpenAIServiceTier,
	openAIErrorResponse,
	resolvePromptCacheKey,
} from "../auth-gateway/http";
/**
 * Parsed inbound OpenAI chat-completions request, ready to feed into pi-ai
 * `stream(model, context, options)`.
 */
import type { AuthGatewayStreamControl, AuthGatewayParsedRequest as ParsedRequest } from "../auth-gateway/types";
import * as AIError from "../error";
import type {
	AssistantMessage,
	AssistantMessageEventStream,
	AudioContent,
	Context,
	ImageContent,
	Message,
	Model,
	StopReason,
	TextContent,
	Tool,
	ToolCall,
	ToolResultMessage,
	TSchema,
} from "../types";
import { audioMimeFromFormat } from "../utils/audio-mime";
import { encryptedReasoningTraces, isEncryptedReasoningTrace } from "../utils/reasoning-source";
import {
	type OpenAIChatContentPart,
	type OpenAIChatMessage,
	type OpenAIChatThinkingBlock,
	type OpenAIChatTool,
	type OpenAIChatToolCall,
	type OpenAIChatToolChoice,
	openaiChatRequestSchema,
} from "./openai-chat-server-schema";
import { decodeDataUri } from "./openai-data-uri";
import {
	geminiToolCallExtraContent,
	geminiToolCallFunctionSignature,
	rawGeminiToolCallSignature,
	storeGeminiToolCallSignature,
} from "./openai-completions";
import { coerceNullMessageContentInPlace } from "./openai-shared";

export type { ParsedRequest };

const UNSUPPORTED_EXPLICIT_PROMPT_CACHE_MESSAGE =
	"openai-chat: prompt_cache_options and prompt_cache_breakpoint are unsupported by this auth-gateway route; use /v1/pi/stream with options.promptCache instead";

function hasUnsupportedExplicitPromptCacheFields(body: unknown): boolean {
	if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
	const request = body as Record<string, unknown>;
	if ("prompt_cache_options" in request || "prompt_cache_breakpoint" in request) return true;
	if (!Array.isArray(request.messages)) return false;

	return request.messages.some(message => {
		if (typeof message !== "object" || message === null || Array.isArray(message)) return false;
		const wireMessage = message as Record<string, unknown>;
		if ("prompt_cache_breakpoint" in wireMessage) return true;
		return (
			Array.isArray(wireMessage.content) &&
			wireMessage.content.some(
				part =>
					typeof part === "object" && part !== null && !Array.isArray(part) && "prompt_cache_breakpoint" in part,
			)
		);
	});
}

function rejectUnsupportedExplicitPromptCacheFields(body: unknown): void {
	if (hasUnsupportedExplicitPromptCacheFields(body)) {
		throw new AIError.ValidationError(UNSUPPORTED_EXPLICIT_PROMPT_CACHE_MESSAGE);
	}
}

// ---------------------------------------------------------------------------
// parseRequest
// ---------------------------------------------------------------------------

export function parseRequest(body: unknown, headers?: Headers): ParsedRequest {
	// The gateway forwards allow-listed request headers (openai-organization,
	// openai-project, openai-beta, x-stainless-*, …) itself, for the gateway
	// token only (`applyCallerTrust` in `auth-gateway/caller-options.ts`). We
	// consult `headers` here for `resolvePromptCacheKey` to pull a cache
	// identity out of inbound vendor-neutral headers when the body doesn't
	// carry one.
	rejectUnsupportedExplicitPromptCacheFields(body);
	const request =
		typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
	coerceNullMessageContentInPlace(request?.messages, message => message.role !== "function");
	const parsed = openaiChatRequestSchema(body);
	if (parsed instanceof type.errors) {
		throw new AIError.ValidationError(`openai-chat: ${parsed.summary}`);
	}
	const data = parsed;

	const now = Date.now();
	const systemParts: string[] = [];
	const messages: Message[] = [];
	// Map of `tool_call_id` → function name, populated as we walk assistant
	// turns. The OpenAI wire spec drops `name` from `role:"tool"` messages,
	// but downstream providers (notably Google: `functionResponse.name` is
	// required) need it. We back-resolve from the matching call. If the
	// client did send a wire `name` we still prefer that (forward-compat).
	const toolNamesById = new Map<string, string>();

	for (const m of data.messages as OpenAIChatMessage[]) {
		switch (m.role) {
			case "system": {
				const text = stringifyContent(m.content);
				if (text.length > 0) systemParts.push(text);
				break;
			}
			case "developer":
				messages.push({ role: "developer", content: parseUserLikeContent(m.content), timestamp: now });
				break;
			case "user":
				messages.push({ role: "user", content: parseUserLikeContent(m.content), timestamp: now });
				break;
			case "assistant":
				if (m.tool_calls) {
					for (const raw of m.tool_calls) {
						if (raw.type !== undefined && raw.type !== "function") continue;
						const fn = (raw as { function?: { name?: string } }).function;
						if (raw.id && fn?.name) toolNamesById.set(raw.id, fn.name);
					}
				}
				messages.push(
					buildAssistantMessage(
						(m.content ?? undefined) as string | OpenAIChatContentPart[] | undefined,
						m.tool_calls,
						(m as { reasoning_content?: string | null }).reasoning_content ?? undefined,
						m.thinking_blocks,
						data.model,
						now,
					),
				);
				break;
			case "tool": {
				// Prefer the wire `name` when present; otherwise back-resolve from
				// the assistant `tool_calls` map. Falls through to "" only when no
				// prior call shares this id, which is the well-known broken case.
				const wireName = (m as { name?: string }).name;
				const resolvedName = wireName ?? (m.tool_call_id ? toolNamesById.get(m.tool_call_id) : undefined);
				pushToolResultMessages(messages, m.content, m.tool_call_id, resolvedName, now);
				break;
			}
			case "function": {
				// Legacy `function` role (pre-tools API): the message carries the tool's
				// name on `name` and its output on `content`. Translate to a canonical
				// `toolResult` with a synthetic id (no original id on the wire).
				const fn = m as { role: "function"; name: string; content: string | null };
				pushToolResultMessages(messages, fn.content ?? "", undefined, fn.name, now);
				break;
			}
		}
	}

	const tools = data.tools ? buildTools(data.tools as OpenAIChatTool[]) : undefined;

	const context: Context = {
		messages,
		...(systemParts.length > 0 ? { systemPrompt: [systemParts.join("\n\n")] } : {}),
		...(tools ? { tools } : {}),
	};

	// Prefer max_completion_tokens (newer) over max_tokens.
	const maxOutputTokens = data.max_completion_tokens ?? data.max_tokens;
	const stopSequences = normalizeStop(data.stop);
	// Schema accepts the Anthropic-style {type:'tool', name} variant that the SDK
	// union doesn't model; the normalizer collapses it to a plain name lookup.
	const toolChoice = normalizeToolChoice(data.tool_choice as Parameters<typeof normalizeToolChoice>[0]);
	const includeStreamingUsage = data.stream_options?.include_usage === true;

	// `includeStreamingUsage` is the one genuinely-opaque flag — the streaming
	// encoder reads it later off `options.extra`. Everything else now lives on
	// a typed field; `extra` stays undefined when only typed values are set.
	const extra: Record<string, unknown> = {};
	let hasExtra = false;
	if (includeStreamingUsage) {
		extra.includeStreamingUsage = true;
		hasExtra = true;
	}

	const options: ParsedRequest["options"] = {};
	if (maxOutputTokens !== undefined) options.maxOutputTokens = maxOutputTokens;
	if (data.temperature !== undefined) options.temperature = data.temperature;
	if (data.top_p !== undefined) options.topP = data.top_p;
	if (stopSequences) options.stopSequences = stopSequences;
	if (toolChoice !== undefined) options.toolChoice = toolChoice;
	if (data.presence_penalty !== undefined) options.presencePenalty = data.presence_penalty;
	if (data.frequency_penalty !== undefined) options.frequencyPenalty = data.frequency_penalty;
	if (data.seed !== undefined) options.seed = data.seed;
	if (data.logit_bias !== undefined) options.logitBias = data.logit_bias;
	if (data.user !== undefined) options.user = data.user;
	if (data.response_format !== undefined) options.responseFormat = data.response_format;
	if (data.parallel_tool_calls !== undefined) options.parallelToolCalls = data.parallel_tool_calls;
	if (data.reasoning_effort === "none") {
		options.forceReasoningOff = true;
	} else if (data.reasoning_effort !== undefined && isOpenAIReasoningEffort(data.reasoning_effort)) {
		options.reasoning = data.reasoning_effort;
	}
	if (data.service_tier !== undefined && isOpenAIServiceTier(data.service_tier)) {
		options.serviceTier = data.service_tier;
	}
	if (data.metadata !== undefined) options.metadata = data.metadata;
	const cacheKey = resolvePromptCacheKey(body, headers);
	if (cacheKey !== undefined) options.promptCacheKey = cacheKey;
	if (hasExtra) options.extra = extra;

	return {
		modelId: data.model,
		context,
		stream: data.stream === true,
		options,
	};
}

function stringifyContent(content: string | OpenAIChatContentPart[] | undefined): string {
	if (content === undefined) return "";
	if (typeof content === "string") return content;
	const out: string[] = [];
	for (const part of content) {
		if (part.type === "text") out.push(part.text);
	}
	return out.join("");
}

function parseUserLikeContent(
	content: string | OpenAIChatContentPart[] | undefined,
): string | (TextContent | ImageContent | AudioContent)[] {
	if (content === undefined) return "";
	if (typeof content === "string") return content;
	const parts: (TextContent | ImageContent | AudioContent)[] = [];
	for (const part of content) {
		if (part.type === "text") {
			parts.push({ type: "text", text: part.text });
			continue;
		}
		if (part.type === "input_audio") {
			const { data, format } = part.input_audio;
			parts.push({ type: "audio", data, mimeType: audioMimeFromFormat(format) });
			continue;
		}
		if (part.type !== "image_url") continue;
		// file / refusal / unknown-type parts are accepted by the schema for
		// forward-compat but dropped here — pi-ai's canonical user content has no
		// file or refusal block.
		const url = typeof part.image_url === "string" ? part.image_url : part.image_url.url;
		const decoded = decodeDataUri(url);
		if (decoded) {
			parts.push({ type: "image", data: decoded.data, mimeType: decoded.mimeType });
		} else {
			// No image fetcher available in the gateway; surface as a text placeholder so
			// downstream providers still receive a coherent message.
			parts.push({ type: "text", text: `[image: ${url}]` });
		}
	}
	return parts;
}

function buildAssistantMessage(
	content: string | OpenAIChatContentPart[] | undefined,
	toolCalls: OpenAIChatToolCall[] | undefined,
	reasoningContent: string | undefined,
	thinkingBlocks: OpenAIChatThinkingBlock[] | null | undefined,
	modelId: string,
	now: number,
): AssistantMessage {
	const parts: AssistantMessage["content"] = [];
	if (reasoningContent !== undefined && reasoningContent.length > 0) {
		// Replayed reasoning channel. The signature names the wire field so
		// completions providers that demand exact `reasoning_content` replay
		// (DeepSeek/Kimi) echo the model's actual reasoning back verbatim.
		parts.push({ type: "thinking", thinking: reasoningContent, thinkingSignature: "reasoning_content" });
	}
	// Echoed opaque `thinking_blocks` (an encrypted trace serialized by
	// `encodeStream` or `encodeResponse`) become redacted thinking, like the
	// LiteLLM inbound decode in openai-completions. Replay picks the field.
	if (thinkingBlocks) {
		for (const entry of thinkingBlocks) {
			if (entry.type !== "redacted_thinking" || !entry.data) continue;
			// Only traces the trace policy can replay are stored; other opaque
			// payloads have no reasoning field to return on.
			if (!isEncryptedReasoningTrace(entry.data)) continue;
			parts.push({ type: "redactedThinking", data: entry.data });
		}
	}
	const text = stringifyContent(content);
	if (text.length > 0) parts.push({ type: "text", text });
	if (toolCalls) {
		for (const raw of toolCalls) {
			// Schema only accepts type:"function" (or omitted); narrow the SDK
			// union here so the custom-tool variant doesn't trip TS.
			if (raw.type !== undefined && raw.type !== "function") continue;
			const fn = (raw as { function: { name: string; arguments: string } }).function;
			const argsStr = fn.arguments;
			let args: Record<string, unknown> = {};
			if (argsStr.length > 0) {
				try {
					const v: unknown = JSON.parse(argsStr);
					args =
						v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : { __raw: argsStr };
				} catch {
					args = { __raw: argsStr };
				}
			}
			// A Gemini tool call replays the signature its response carried; store it as this API's transport does.
			const thoughtSignature = storeGeminiToolCallSignature(raw);
			const call: ToolCall = {
				type: "toolCall",
				id: raw.id,
				name: fn.name,
				arguments: args,
				...(thoughtSignature ? { thoughtSignature } : {}),
			};
			parts.push(call);
		}
	}
	return {
		role: "assistant",
		content: parts,
		api: "openai-completions",
		provider: "openai",
		model: modelId,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: now,
	};
}

/**
 * Stamp the replayed turns that carry a Gemini signature or an encrypted reasoning trace as `model`'s own: they
 * came from this gateway model, and a turn labeled as a foreign model loses both in `transformMessages`. Native
 * Gemini transports replay the raw signature; every other transport keeps the stored envelope. A trace is adopted
 * only when `model` can replay it (the trace policy on an OpenAI-compatible host); any other target loses it here,
 * since a foreign model would forward the ciphertext as its own native reasoning.
 */
export function adoptReplayedOpaqueReasoning(context: Context, model: Model): void {
	const nativeGemini =
		model.api === "google-generative-ai" || model.api === "google-vertex" || model.api === "google-interactions";
	const replaysTraces =
		model.api === "openai-completions" &&
		model.compat !== undefined &&
		"encryptedReasoningTrace" in model.compat &&
		model.compat.encryptedReasoningTrace === true;
	for (const message of context.messages) {
		if (message.role !== "assistant") continue;
		const traces = encryptedReasoningTraces(message.content);
		if (traces.length > 0 && !replaysTraces) {
			// Keep the turn's own other blocks: only the foreign ciphertext goes.
			const content = message.content.filter(
				block => !(block.type === "redactedThinking" && isEncryptedReasoningTrace(block.data)),
			);
			message.content = content;
		}
		const carriesSignature = message.content.some(block => block.type === "toolCall" && block.thoughtSignature);
		if (!carriesSignature && (traces.length === 0 || !replaysTraces)) continue;
		message.provider = model.provider;
		message.api = model.api;
		message.model = model.id;
		if (!nativeGemini) continue;
		for (const block of message.content) {
			if (block.type === "toolCall" && block.thoughtSignature) {
				block.thoughtSignature = rawGeminiToolCallSignature(block.thoughtSignature);
			}
		}
	}
}

/**
 * Walk a wire `tool` (or legacy `function`) message into canonical messages.
 * Tool-result content may carry images alongside text; pi-ai's
 * `ToolResultMessage` accepts both, but most downstream providers ignore
 * images on tool results. To mirror Rust's `encode_messages` behavior we
 * keep text inside the tool-result message and hoist any image parts into a
 * follow-up `user` message so they still reach the model.
 */
function pushToolResultMessages(
	messages: Message[],
	content: string | OpenAIChatContentPart[] | undefined | null,
	toolCallId: string | undefined,
	toolName: string | undefined,
	now: number,
): void {
	const textParts: TextContent[] = [];
	const imageParts: ImageContent[] = [];

	if (typeof content === "string") {
		if (content.length > 0) textParts.push({ type: "text", text: content });
	} else if (Array.isArray(content)) {
		for (const part of content) {
			if (part.type === "text") {
				textParts.push({ type: "text", text: part.text });
				continue;
			}
			if (part.type !== "image_url") continue;
			const url = typeof part.image_url === "string" ? part.image_url : part.image_url.url;
			const decoded = decodeDataUri(url);
			if (decoded) {
				imageParts.push({ type: "image", data: decoded.data, mimeType: decoded.mimeType });
			} else {
				// No fetcher available; degrade gracefully to a text placeholder.
				textParts.push({ type: "text", text: `[image: ${url}]` });
			}
		}
	}

	const toolMsg: ToolResultMessage = {
		role: "toolResult",
		toolCallId: toolCallId ?? "",
		// OpenAI's `tool` role omits the tool name on the wire; the legacy
		// `function` role supplies it. Downstream providers tolerate empty.
		toolName: toolName ?? "",
		content: textParts.length > 0 ? textParts : [{ type: "text", text: "" }],
		isError: false,
		timestamp: now,
	};
	messages.push(toolMsg);

	if (imageParts.length > 0) {
		messages.push({
			role: "user",
			content: imageParts,
			timestamp: now,
		});
	}
}

function buildTools(tools: OpenAIChatTool[]): Tool[] | undefined {
	if (tools.length === 0) return undefined;
	const out: Tool[] = [];
	for (const t of tools) {
		if (t.type !== "function") continue;
		out.push({
			name: t.function.name,
			description: t.function.description ?? "",
			parameters: (t.function.parameters ?? {}) as Record<string, unknown> as TSchema,
			...(typeof t.function.strict === "boolean" ? { strict: t.function.strict } : {}),
		});
	}
	return out;
}

function normalizeStop(value: string | string[] | undefined): string[] | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string") return [value];
	return value.length > 0 ? value : undefined;
}

function normalizeToolChoice(value: OpenAIChatToolChoice | undefined): ParsedRequest["options"]["toolChoice"] {
	if (value === undefined) return undefined;
	if (value === "auto" || value === "none" || value === "required") return value;
	if (typeof value === "object" && value !== null) {
		// OpenAI canonical: { type: 'function', function: { name } }
		if ("function" in value && value.function) return { name: value.function.name };
		// Anthropic-style passthrough (schema-allowed): { type: 'tool', name }
		const anthropicLike = value as unknown as { type?: string; name?: string };
		if (anthropicLike.type === "tool" && typeof anthropicLike.name === "string") {
			return { name: anthropicLike.name };
		}
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// encodeResponse (non-streaming)
// ---------------------------------------------------------------------------

export function encodeResponse(message: AssistantMessage, requestedModelId: string): Record<string, unknown> {
	const { text, reasoning, toolCalls } = flattenAssistant(message);

	const responseMessage: Record<string, unknown> = {
		role: "assistant",
		content: text.length > 0 ? text : null,
		// pi-ai does not surface real refusals yet; emit `null` so SDKs that
		// probe `.refusal` see the documented field shape rather than missing.
		refusal: null,
	};
	if (reasoning.length > 0) {
		// DeepSeek-style / o-series reasoning channel.
		responseMessage.reasoning_content = reasoning;
	}
	// Encrypted traces are excluded from the readable reasoning channel by
	// `flattenAssistant`; serialize them opaquely in `thinking_blocks` like
	// the streaming done-case so non-streaming clients can retain and replay
	// them instead of losing the ciphertext.
	const encryptedTraces = encryptedReasoningTraces(message.content);
	if (encryptedTraces.length > 0) {
		responseMessage.thinking_blocks = encryptedTraces.map(data => ({ type: "redacted_thinking", data }));
	}
	if (toolCalls.length > 0) {
		responseMessage.tool_calls = toolCalls.map(tc => {
			const extraContent = geminiToolCallExtraContent(tc.thoughtSignature);
			const functionSignature = geminiToolCallFunctionSignature(tc.thoughtSignature);
			return {
				id: tc.id,
				type: "function",
				function: {
					name: tc.name,
					arguments: stringifyArgs(tc.arguments),
					...(functionSignature ? { thought_signature: functionSignature } : {}),
				},
				...(extraContent ? { extra_content: extraContent } : {}),
			};
		});
	}

	return {
		id: makeId(),
		object: "chat.completion",
		created: Math.floor(Date.now() / 1000),
		model: requestedModelId,
		service_tier: message.provider === "stencil" ? message.serviceTier : undefined,
		// Real OpenAI always emits this key, even when the value is null. Mirror
		// the contract so probing SDKs do not throw on a missing field.
		system_fingerprint: null,
		choices: [
			{
				index: 0,
				message: responseMessage,
				finish_reason: mapFinishReason(message.stopReason, toolCalls.length > 0),
				logprobs: null,
			},
		],
		usage: buildUsage(message),
	};
}

function buildUsage(message: AssistantMessage): Record<string, unknown> {
	const promptTokens = message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
	const usage: Record<string, unknown> = {
		prompt_tokens: promptTokens,
		completion_tokens: message.usage.output,
		total_tokens: promptTokens + message.usage.output,
		prompt_tokens_details: { cached_tokens: message.usage.cacheRead },
	};
	if (message.usage.reasoningTokens !== undefined) {
		usage.completion_tokens_details = { reasoning_tokens: message.usage.reasoningTokens };
	}
	return usage;
}

function flattenAssistant(message: AssistantMessage): {
	text: string;
	reasoning: string;
	toolCalls: ToolCall[];
} {
	let text = "";
	let reasoning = "";
	const toolCalls: ToolCall[] = [];
	for (const part of message.content) {
		switch (part.type) {
			case "text":
				text += part.text;
				break;
			case "thinking":
				reasoning += part.thinking;
				break;
			case "redactedThinking":
				// Opaque blob — surface verbatim on the reasoning channel so the
				// concatenation round-trips through clients that just echo it.
				// Encrypted `rt1` traces are the exception: they must not surface
				// as readable reasoning text on the non-streaming wire.
				if (!isEncryptedReasoningTrace(part.data)) reasoning += part.data;
				break;
			case "toolCall":
				toolCalls.push(part);
				break;
		}
	}
	return { text, reasoning, toolCalls };
}

function isOnlyRaw(args: Record<string, unknown>): boolean {
	for (const k in args) {
		if (k !== "__raw") return false;
	}
	return true;
}

function stringifyArgs(args: Record<string, unknown>): string {
	// `__raw` is our fallback marker for un-parseable inbound args; preserve it verbatim on the way out.
	if (typeof args.__raw === "string" && isOnlyRaw(args)) return args.__raw;
	try {
		return JSON.stringify(args);
	} catch {
		return "{}";
	}
}

function mapFinishReason(reason: StopReason, hasToolCalls: boolean): string {
	if (reason === "toolUse" || (hasToolCalls && reason === "stop")) return "tool_calls";
	if (reason === "length") return "length";
	// pi-ai's StopReason does not currently carry a content-filter signal;
	// when it does, map it to "content_filter" here.
	return "stop";
}

function makeId(): string {
	return `chatcmpl-${randomUUID()}`;
}

// ---------------------------------------------------------------------------
// encodeStream (SSE)
// ---------------------------------------------------------------------------

// Keepalive cadence for the SSE encoder. Some upstreams go silent for minutes
// mid-stream (e.g. xAI emits a large tool call's arguments only when complete);
// without bytes on the wire the listener's idle timeout and client watchdogs
// drop a healthy stream. SSE comment lines are ignored by spec-compliant clients.
const STREAM_KEEPALIVE_INTERVAL_MS = 15_000;
const SSE_KEEPALIVE = ": keepalive\n\n";

export function encodeStream(
	events: AssistantMessageEventStream,
	requestedModelId: string,
	options?: ParsedRequest["options"],
	control?: AuthGatewayStreamControl,
): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	const id = makeId();
	const created = Math.floor(Date.now() / 1000);
	const includeUsage = options?.extra?.includeStreamingUsage === true;
	let cancelled = control?.signal?.aborted === true;
	const markCancelled = () => {
		cancelled = true;
	};
	control?.signal?.addEventListener("abort", markCancelled, { once: true });
	let keepaliveTimer: NodeJS.Timeout | undefined;
	const stopKeepalive = () => {
		if (keepaliveTimer !== undefined) {
			clearInterval(keepaliveTimer);
			keepaliveTimer = undefined;
		}
	};

	const baseChunk = (delta: Record<string, unknown>, finishReason: string | null, message?: AssistantMessage) => ({
		id,
		object: "chat.completion.chunk",
		created,
		model: requestedModelId,
		system_fingerprint: null,
		choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }],
		service_tier: message?.provider === "stencil" ? message.serviceTier : undefined,
		...(includeUsage ? { usage: null } : {}),
	});

	const writeSse = (controller: ReadableStreamDefaultController<Uint8Array>, payload: unknown): void => {
		if (!cancelled) controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
	};

	const writeUsage = (controller: ReadableStreamDefaultController<Uint8Array>, message: AssistantMessage): void => {
		writeSse(controller, {
			id,
			object: "chat.completion.chunk",
			created,
			model: requestedModelId,
			system_fingerprint: null,
			choices: [],
			usage: buildUsage(message),
		});
	};

	return new ReadableStream<Uint8Array>({
		async start(controller) {
			// contentIndex (from pi-ai events) -> tool_calls index on the wire.
			const toolIndexByContentIndex = new Map<number, number>();
			// wire index -> metadata emitted so far, to detect values that need a
			// concatenation-safe corrective chunk before the finish.
			const sentToolMeta = new Map<
				number,
				{
					id: string;
					name: string;
					hasArgumentBytes: boolean;
					sentExtraContent: boolean;
					sentFunctionSignature: boolean;
				}
			>();
			let nextToolIndex = 0;
			let hasToolCalls = false;
			let finishReason: string = "stop";

			keepaliveTimer = setInterval(() => {
				try {
					if (cancelled) {
						stopKeepalive();
						return;
					}
					controller.enqueue(encoder.encode(SSE_KEEPALIVE));
				} catch {
					// Controller already closed/errored (client gone); stop the timer.
					stopKeepalive();
				}
			}, STREAM_KEEPALIVE_INTERVAL_MS);

			try {
				if (cancelled) {
					controller.close();
					return;
				}
				// Initial role chunk.
				writeSse(controller, baseChunk({ role: "assistant" }, null));

				for await (const event of events) {
					if (cancelled) return;
					switch (event.type) {
						case "text_delta":
							if (event.delta.length > 0) {
								writeSse(controller, baseChunk({ content: event.delta }, null));
							}
							break;

						case "thinking_delta":
							// DeepSeek-style / o-series reasoning channel. Clients that don't
							// understand it ignore the unknown delta key.
							if (event.delta.length > 0) {
								writeSse(controller, baseChunk({ reasoning_content: event.delta }, null));
							}
							break;

						case "toolcall_start": {
							hasToolCalls = true;
							const idx = nextToolIndex++;
							toolIndexByContentIndex.set(event.contentIndex, idx);
							const partial = event.partial.content[event.contentIndex];
							const call = partial && partial.type === "toolCall" ? partial : undefined;
							const extraContent = geminiToolCallExtraContent(call?.thoughtSignature);
							const functionSignature = geminiToolCallFunctionSignature(call?.thoughtSignature);
							sentToolMeta.set(idx, {
								id: call?.id ?? "",
								name: call?.name ?? "",
								hasArgumentBytes: false,
								sentExtraContent: extraContent !== undefined,
								sentFunctionSignature: functionSignature !== undefined,
							});
							writeSse(
								controller,
								baseChunk(
									{
										tool_calls: [
											{
												index: idx,
												id: call?.id ?? "",
												type: "function",
												function: {
													name: call?.name ?? "",
													arguments: "",
													...(functionSignature ? { thought_signature: functionSignature } : {}),
												},
												...(extraContent ? { extra_content: extraContent } : {}),
											},
										],
									},
									null,
								),
							);
							break;
						}

						case "toolcall_delta": {
							const idx = toolIndexByContentIndex.get(event.contentIndex);
							if (idx === undefined) break;
							const sent = sentToolMeta.get(idx);
							if (sent && event.delta.length > 0) sent.hasArgumentBytes = true;
							writeSse(
								controller,
								baseChunk({ tool_calls: [{ index: idx, function: { arguments: event.delta } }] }, null),
							);
							break;
						}

						case "toolcall_end": {
							const idx = toolIndexByContentIndex.get(event.contentIndex);
							if (idx === undefined) break;
							const sent = sentToolMeta.get(idx);
							if (sent === undefined) break;
							// Upstream providers can settle id, name, or arguments after the
							// start chunk. Emit corrections only for fields whose streamed
							// value was empty: accumulating clients concatenate each field,
							// so "" + value is the only safe correction.
							const correctId = sent.id === "" && event.toolCall.id !== "" ? event.toolCall.id : undefined;
							const correctName =
								sent.name === "" && event.toolCall.name !== "" ? event.toolCall.name : undefined;
							const correctArguments = sent.hasArgumentBytes
								? undefined
								: stringifyArgs(event.toolCall.arguments);
							const extraContent = sent.sentExtraContent
								? undefined
								: geminiToolCallExtraContent(event.toolCall.thoughtSignature);
							const functionSignature = sent.sentFunctionSignature
								? undefined
								: geminiToolCallFunctionSignature(event.toolCall.thoughtSignature);
							if (
								correctId !== undefined ||
								correctName !== undefined ||
								correctArguments !== undefined ||
								extraContent !== undefined ||
								functionSignature !== undefined
							) {
								writeSse(
									controller,
									baseChunk(
										{
											tool_calls: [
												{
													index: idx,
													...(extraContent ? { extra_content: extraContent } : {}),
													...(correctId !== undefined ? { id: correctId } : {}),
													...(correctName !== undefined ||
													correctArguments !== undefined ||
													functionSignature !== undefined
														? {
																function: {
																	...(correctName !== undefined ? { name: correctName } : {}),
																	...(correctArguments !== undefined
																		? { arguments: correctArguments }
																		: {}),
																	...(functionSignature !== undefined
																		? { thought_signature: functionSignature }
																		: {}),
																},
															}
														: {}),
												},
											],
										},
										null,
									),
								);
							}
							break;
						}

						case "done": {
							finishReason =
								event.reason === "toolUse"
									? "tool_calls"
									: event.reason === "length"
										? "length"
										: hasToolCalls
											? "tool_calls"
											: "stop";
							// Encrypted traces never stream as deltas; preserve them opaquely so
							// clients keep the replayable payload without rendering it as thinking text.
							for (const data of encryptedReasoningTraces(event.message.content)) {
								writeSse(
									controller,
									baseChunk({ thinking_blocks: [{ type: "redacted_thinking", data }] }, null),
								);
							}
							writeSse(controller, baseChunk({}, finishReason, event.message));
							if (includeUsage) writeUsage(controller, event.message);
							controller.enqueue(encoder.encode("data: [DONE]\n\n"));
							controller.close();
							return;
						}

						case "error": {
							const msg = event.error.errorMessage ?? "stream error";
							writeSse(controller, { error: { message: msg, type: "upstream_error" } });
							controller.close();
							return;
						}

						// Drop start / *_start and text/thinking *_end — chat-completions
						// wire only surfaces deltas and the terminal finish_reason.
						default:
							break;
					}
				}

				// Stream ended without a terminal `done` (defensive). Close gracefully.
				if (!cancelled) {
					writeSse(controller, baseChunk({}, hasToolCalls ? "tool_calls" : "stop"));
					controller.enqueue(encoder.encode("data: [DONE]\n\n"));
					controller.close();
				}
			} catch (err) {
				if (!cancelled) {
					const msg = err instanceof Error ? err.message : String(err);
					writeSse(controller, { error: { message: msg, type: "upstream_error" } });
					controller.close();
				}
			} finally {
				stopKeepalive();
				control?.signal?.removeEventListener("abort", markCancelled);
			}
		},
		cancel(reason) {
			cancelled = true;
			stopKeepalive();
			control?.signal?.removeEventListener("abort", markCancelled);
			control?.onCancel?.(reason);
		},
	});
}

// ---------------------------------------------------------------------------
// formatError
// ---------------------------------------------------------------------------

/**
 * OpenAI chat-completions error envelope:
 *   `{ error: { message, type } }`
 * Matches the shape the official SDK auto-parses into `APIError`.
 */
export const formatError = openAIErrorResponse;
