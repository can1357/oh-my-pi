import { resolveFactoryDroidPolicy } from "@oh-my-pi/pi-catalog/compat/factory-droid";
import type { RequestPolicy } from "@oh-my-pi/pi-catalog/compat/types";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { readSseJson } from "@oh-my-pi/pi-utils";
import * as AIError from "../../error";
import type {
	AssistantMessage,
	Context,
	GeminiNativeContentPayload,
	ImageContent,
	Message,
	Model,
	StreamOptions,
	Tool,
	ToolCall,
} from "../../types";
import { createAbortSourceTracker } from "../../utils/abort";
import { AssistantMessageEventStream } from "../../utils/event-stream";
import {
	getStreamFirstEventTimeoutMs,
	getStreamIdleTimeoutMs,
	iterateWithIdleTimeout,
} from "../../utils/idle-iterator";
import { notifyProviderResponse } from "../../utils/provider-response";
import { rawSseEvent } from "../../utils/sse-debug";
import { dereferenceJsonSchema, normalizeSchemaForFactoryDroid, toolWireSchema } from "../../utils/schema";
import {
	extractGoogleErrorMessage,
	FunctionCallOrder,
	googleStreamChunkError,
	GoogleTextBlocks,
	mapGoogleUsage,
	mapStopReasonString,
	nextToolCallId,
	SKIP_THOUGHT_SIGNATURE,
} from "../google-shared";
import type { Content, GenerateContentResponse, Part } from "../google-types";
import { flattenFallbackMediaBlocks } from "../vision-guard";
import { redactSensitiveInObject, transformMessages } from "../transform-messages";
import { toolNamesByWire } from "../../utils/tool-names";
import { sanitizeFactoryDroidToolName } from "./tool-names";
import { failStream } from "../assistant-stream";
import { isUnresolvedBlobRef, unresolvedBlobPlaceholder } from "../../utils/blob-ref";

/** Factory's Gemini endpoint speaks native generateContent SSE at `/api/llm/g/v1/generate`. */

/**
 * OMP effort → Gemini thinkingLevel (low/minimal→LOW, medium→MEDIUM when
 * supported, xhigh→the Gemini API's lowercase `xhigh`, else HIGH). `xhigh`
 * arrives only for ladders that expose it.
 */
function geminiThinkingLevel(effort: Effort | undefined, supportsMedium: boolean): "LOW" | "MEDIUM" | "HIGH" | "xhigh" {
	switch (effort) {
		case "low":
		case "minimal":
			return "LOW";
		case "medium":
			return supportsMedium ? "MEDIUM" : "HIGH";
		case "xhigh":
			return "xhigh";
		default:
			return "HIGH";
	}
}

/** Finish reasons the CLI reports as a content-filter block (with stopDetails). */
const FACTORY_DROID_BLOCK_REASONS: Record<string, true> = {
	BLOCKLIST: true,
	SAFETY: true,
	RECITATION: true,
	PROHIBITED_CONTENT: true,
	SPII: true,
	IMAGE_SAFETY: true,
	IMAGE_PROHIBITED_CONTENT: true,
};

function convertFactoryGeminiImagePart(item: ImageContent): Part {
	if (isUnresolvedBlobRef(item.data)) {
		return { text: unresolvedBlobPlaceholder(item.type) };
	}
	return { inlineData: { mimeType: item.mimeType, data: item.data } };
}

/**
 * Map a generateContent `finishReason` to OMP's StopReason using the CLI's
 * table: STOP→stop, MAX_TOKENS→length, content-filter family→error (with a
 * category), MALFORMED_FUNCTION_CALL→error, anything else→error. The CLI's
 * "unknown" bucket has no StopReason equivalent, so unknown terminators
 * surface as errors instead of masquerading as a clean stop.
 */
function mapFactoryDroidFinishReason(reason: string): {
	stopReason: "stop" | "length" | "error";
	errorMessage?: string;
} {
	// mapStopReasonString already implements the CLI's outcome table
	// (STOP→stop, MAX_TOKENS→length, everything else→error); the cast narrows
	// its wide StopReason return to the three values it ever produces.
	const stopReason = mapStopReasonString(reason) as "stop" | "length" | "error";
	if (stopReason !== "error") return { stopReason };
	if (FACTORY_DROID_BLOCK_REASONS[reason]) {
		return { stopReason: "error", errorMessage: `Generation was blocked by content filters (${reason})` };
	}
	if (reason === "MALFORMED_FUNCTION_CALL") {
		return { stopReason: "error", errorMessage: `Generation failed with finish reason: ${reason}` };
	}
	return { stopReason: "error", errorMessage: `Unknown finish reason: ${reason}` };
}

/** Transports whose outputs carry Gemini-verifiable signatures (Factory's own outputs are stamped google-generative-ai). */
const GOOGLE_APIS: Record<string, true> = {
	"google-generative-ai": true,
	"google-vertex": true,
};

/** Whether Factory serves `model` on this Gemini generate wire rather than through an inner Anthropic or OpenAI model. */
export function isFactoryDroidGeminiWire(model: Pick<Model, "id" | "requestModelId">): boolean {
	return resolveFactoryDroidPolicy(model)?.wire === "google-generate";
}

/**
 * Whether {@link adoptFactoryReplay} may keep `turn`'s opaque reasoning payload
 * (thinking and call signatures): only a Google-origin turn's survive.
 */
export function keepsFactoryGeminiReasoning(turn: Pick<AssistantMessage, "api">): boolean {
	return GOOGLE_APIS[turn.api] === true;
}

/**
 * Digest of what a turn says: visible text, thinking and tool calls. A turn
 * whose digest still matches its recorded native content was not rewritten
 * (shaken, repaired, edited), so that content may replay in its place.
 */
function geminiTurnDigest(content: AssistantMessage["content"]): string {
	const projected = content.flatMap(block => {
		if (block.type === "text") return [["text", block.text]];
		if (block.type === "thinking") return [["thinking", block.thinking]];
		if (block.type === "toolCall") return [["call", block.name, block.arguments]];
		return [];
	});
	return Bun.SHA256.hash(JSON.stringify(projected), "hex");
}

/**
 * The native content recorded for this model's own turn, while the turn still
 * says what Gemini sent, its calls line up with the native ones, and outbound
 * credential redaction would leave it alone (native parts the rebuilt turn
 * drops, such as unsigned thoughts, never reach `transformMessages`).
 */
function replayableNativeContent(
	message: AssistantMessage,
	model: Model<"factory-droid-agent">,
): GeminiNativeContentPayload | undefined {
	const payload = message.providerPayload;
	if (payload?.type !== "geminiNativeContent") return undefined;
	if (message.provider !== model.provider || message.model !== model.id) return undefined;
	if (payload.digest !== geminiTurnDigest(message.content)) return undefined;
	const nativeCalls = payload.content.parts.flatMap(part => {
		const call = part.functionCall;
		return call && typeof call === "object" ? ["name" in call ? call.name : undefined] : [];
	});
	const calls = message.content.flatMap(block =>
		block.type === "toolCall" ? [sanitizeFactoryDroidToolName(block.name)] : [],
	);
	if (nativeCalls.length !== calls.length || nativeCalls.some((name, i) => name !== calls[i])) return undefined;
	if (redactSensitiveInObject(payload.content).changed) return undefined;
	return payload;
}

/**
 * Apply Factory's replay provenance before canonical normalization: only
 * signed, Google-origin thinking and Google-origin call signatures survive;
 * everything else is DROPPED (never demoted to visible text). A text block
 * keeps its signature only when this model signed it.
 *
 * Tool-call names are encoded to their wire form here, before
 * `transformMessages` drops calls whose names no provider could declare: the
 * proxy accepts any caller tool name once sanitized, so a declared
 * `my.tool/name` call must survive replay.
 *
 * Only Google-origin turns are stamped as the target, so `transformMessages`
 * keeps their surviving signatures verbatim instead of demoting/stripping them
 * as cross-model. Their ids are plain in either stamp, so pairing is
 * unaffected. Every other turn keeps its real provenance: tool-result pairing
 * reads it (Responses `call_id|item_id` results pair only with a
 * Responses-origin call), and with its reasoning already gone there is
 * nothing left for a cross-model pass to demote.
 *
 * Under native replay, a turn whose recorded native content may still replay
 * keeps that payload, re-digested over the adopted content so the converter
 * can tell whether outbound normalization then rewrote the turn; any other
 * turn's native payload is dropped.
 */
export function adoptFactoryReplay(
	message: Message,
	model: Model<"factory-droid-agent">,
	nativeReplay = false,
): Message {
	if (message.role !== "assistant") return message;
	const googleOrigin = keepsFactoryGeminiReasoning(message);
	const sameModel = googleOrigin && message.provider === model.provider && message.model === model.id;
	// Settled on the stored turn: adoption below rewrites names and drops blocks.
	const native = nativeReplay ? replayableNativeContent(message, model) : undefined;
	const content: AssistantMessage["content"] = [];
	for (const block of message.content) {
		if (block.type === "thinking") {
			const signature = block.thinkingSignature?.trim();
			if (googleOrigin && block.thinking.trim() && signature && signature !== SKIP_THOUGHT_SIGNATURE) {
				content.push(block);
			}
		} else if (block.type === "toolCall") {
			const thoughtSignature = googleOrigin ? block.thoughtSignature : undefined;
			content.push({ ...block, name: sanitizeFactoryDroidToolName(block.name), thoughtSignature });
		} else if (block.type === "text" && !sameModel && block.textSignature) {
			content.push({ ...block, textSignature: undefined });
		} else {
			content.push(block);
		}
	}
	const providerPayload = native
		? { ...native, digest: geminiTurnDigest(content) }
		: message.providerPayload?.type === "geminiNativeContent"
			? undefined
			: message.providerPayload;
	return googleOrigin
		? { ...message, content, providerPayload, api: model.api, provider: model.provider, model: model.id }
		: { ...message, content, providerPayload };
}

/**
 * Message → contents converter for the proxy's gemini history contract:
 *
 * - History first passes the canonical outbound normalization (credential
 *   redaction, malformed-call sanitation, missing/aborted tool results) after
 *   {@link adoptFactoryReplay} settled which reasoning may replay.
 * - User and developer turns become user contents; images ride as `inlineData`.
 * - Signed thinking replays as plain text parts carrying its signature, and
 *   text carries the signature Gemini put on it.
 * - Tool calls replay as `functionCall` parts carrying their
 *   `thoughtSignature`; consecutive tool results group into ONE user content,
 *   because the proxy 400s when a call turn's response part count mismatches,
 *   and sort back into call order, because Gemini pairs id-less responses by
 *   position.
 * - Tool names are sanitized to the CLI's `[a-zA-Z0-9_-]` shape on
 *   declarations and on replayed call/response names.
 * - After the latest user turn containing a non-response part, function calls
 *   missing a signature get the validator-skip sentinel; under native replay,
 *   every rebuilt model turn gets it.
 * - Model turns with no valid parts are dropped.
 * - Under native replay, this model's own unrewritten turns go back as the
 *   native content Gemini streamed, and their tool results carry Gemini's call ids.
 */
function toGeminiContents(
	model: Model<"factory-droid-agent">,
	context: Context,
	nativeReplay: boolean,
): {
	contents: Array<{ role: "user" | "model"; parts: Part[] }>;
	systemInstruction?: { parts: Part[] };
} {
	const contents: Array<{ role: "user" | "model"; parts: Part[] }> = [];
	const callOrder = new FunctionCallOrder();
	const nativeContents = new Set<Content>();
	const nativeCallIds = new Map<string, string>();
	const messages = transformMessages(
		context.messages.map(message => adoptFactoryReplay(message, model, nativeReplay)),
		model,
	);
	for (const message of messages) {
		if (message.role === "user" || message.role === "developer") {
			const parts: Part[] = [];
			if (typeof message.content === "string") {
				if (message.content) parts.push({ text: message.content });
			} else {
				for (const block of flattenFallbackMediaBlocks(message.content)) {
					if (block.type === "text" && block.text) parts.push({ text: block.text });
					else if (block.type === "image") parts.push(convertFactoryGeminiImagePart(block));
				}
			}
			if (parts.length > 0) contents.push({ role: "user", parts });
			continue;
		}
		if (message.role === "assistant") {
			// Outbound normalization may still drop a malformed call (empty id or
			// name, overlong name): only a turn it left alone replays natively.
			const payload = message.providerPayload;
			if (payload?.type === "geminiNativeContent" && payload.digest === geminiTurnDigest(message.content)) {
				const native = structuredClone(payload.content) as Content & { parts: Part[] };
				const nativeIds = native.parts.flatMap(part => (part.functionCall ? [part.functionCall.id] : []));
				let callIndex = 0;
				for (const block of message.content) {
					if (block.type !== "toolCall") continue;
					callOrder.call(block.id);
					const nativeId = nativeIds[callIndex++];
					if (nativeId) nativeCallIds.set(block.id, nativeId);
				}
				nativeContents.add(native);
				contents.push(native as { role: "model"; parts: Part[] });
				continue;
			}
			const parts: Part[] = [];
			for (const block of message.content) {
				if (block.type === "text" && block.text) {
					parts.push({ text: block.text, ...(block.textSignature && { thoughtSignature: block.textSignature }) });
				} else if (block.type === "thinking" && block.thinkingSignature) {
					parts.push({ text: block.thinking, thoughtSignature: block.thinkingSignature });
				} else if (block.type === "toolCall") {
					callOrder.call(block.id);
					parts.push({
						functionCall: { name: block.name, args: block.arguments },
						...(block.thoughtSignature ? { thoughtSignature: block.thoughtSignature } : {}),
					});
				}
			}
			if (parts.length > 0) contents.push({ role: "model", parts });
			continue;
		}
		const textParts: string[] = [];
		const binaryParts: Part[] = [];
		for (const block of flattenFallbackMediaBlocks(message.content)) {
			if (block.type === "text" && block.text) textParts.push(block.text);
			else if (block.type === "image") {
				if (isUnresolvedBlobRef(block.data)) textParts.push(unresolvedBlobPlaceholder(block.type));
				else binaryParts.push(convertFactoryGeminiImagePart(block));
			}
		}
		const nativeId = nativeCallIds.get(message.toolCallId);
		const part: Part = {
			functionResponse: {
				...(nativeId ? { id: nativeId } : {}),
				name: sanitizeFactoryDroidToolName(message.toolName),
				response: {
					result:
						textParts.length > 0
							? textParts.join("\n")
							: binaryParts.length > 0
								? `Binary content provided (${binaryParts.length} item(s)).`
								: "Tool execution succeeded.",
				},
				...(binaryParts.length > 0 ? { parts: binaryParts } : {}),
			},
		};
		callOrder.response(part, message.toolCallId);
		const last = contents[contents.length - 1];
		if (last && last.role === "user" && last.parts.every(p => p.functionResponse)) {
			last.parts.push(part);
		} else {
			contents.push({ role: "user", parts: [part] });
		}
	}
	callOrder.apply(contents);
	// Sentinel injection: scope to model turns at/after the latest user turn
	// with a non-response part (the validator only checks the current tail).
	// Native replay sends recorded turns untouched and stamps every rebuilt one.
	let lastUserText = 0;
	for (let i = contents.length - 1; i >= 0 && !nativeReplay; i--) {
		const entry = contents[i];
		if (entry.role === "user" && entry.parts.some(part => !part.functionResponse)) {
			lastUserText = i;
			break;
		}
	}
	for (let i = lastUserText; i < contents.length; i++) {
		const entry = contents[i];
		if (entry.role !== "model" || nativeContents.has(entry)) continue;
		for (const part of entry.parts) {
			if (part.functionCall && !part.thoughtSignature?.trim()) part.thoughtSignature = SKIP_THOUGHT_SIGNATURE;
		}
	}
	// The CLI joins system blocks with a single newline into one part.
	const system = (context.systemPrompt ?? []).join("\n");
	return {
		contents,
		...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
	};
}

export function toGeminiTools(tools: Tool[] | undefined): Array<{ functionDeclarations: unknown[] }> | undefined {
	if (!tools || tools.length === 0) return undefined;
	return [
		{
			functionDeclarations: tools.map(tool => ({
				name: sanitizeFactoryDroidToolName(tool.name),
				description: tool.description,
				parameters: normalizeSchemaForFactoryDroid(dereferenceJsonSchema(toolWireSchema(tool))),
			})),
		},
	];
}

export interface FactoryDroidGeminiOptions extends StreamOptions {
	/** Base URL including the `/api/llm/g/v1` namespace. */
	baseUrl: string;
	reasoning?: Effort;
	disableReasoning?: boolean;
	/** Additional droid identity headers (merged over the client's own). */
	headers: Record<string, string>;
	/** Thinking dialect selected by the route policy. */
	thinkingDialect?: RequestPolicy["googleThinking"];
	/** Argon-style request policy selected by the route. */
	requestPolicy?: Pick<RequestPolicy, "googleOmitSampling" | "googlePinMaxOutputTokens" | "googleNativeReplay">;
}

export function streamFactoryDroidGemini(
	model: Model<"factory-droid-agent">,
	context: Context,
	options: FactoryDroidGeminiOptions,
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();

	(async () => {
		const startTime = performance.now();
		let firstTokenTime: number | undefined;
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "google-generative-ai",
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};

		// The proxy buffers generated output and can stall before the first
		// event (long reasoning) and between events (post-tool-call silence).
		// Local timeouts abort through the tracker so the caller's own cancel
		// still wins when both fire.
		const tracker = createAbortSourceTracker(options.signal);
		const stalled = new AIError.StreamTimeoutError("Factory Gemini stream stalled");
		let firstEventTimer: NodeJS.Timeout | undefined;

		try {
			const policy = options.requestPolicy ?? {};
			const nativeReplay = policy.googleNativeReplay === true;
			const { contents, systemInstruction } = toGeminiContents(model, context, nativeReplay);
			let body: Record<string, unknown> = {
				model: model.requestModelId ?? model.id,
				contents,
				...(systemInstruction ? { systemInstruction } : {}),
				generationConfig: {
					...(policy.googleOmitSampling
						? {}
						: {
								temperature: options.temperature ?? 1,
								topP: options.topP ?? 0.95,
								topK: options.topK ?? 64,
							}),
					...(policy.googlePinMaxOutputTokens ? { maxOutputTokens: model.maxTokens } : {}),
					...(options.stopSequences !== undefined ? { stopSequences: options.stopSequences } : {}),
					thinkingConfig:
						options.disableReasoning === true
							? { includeThoughts: false }
							: {
									includeThoughts: true,
									thinkingLevel: geminiThinkingLevel(
										clampThinkingLevelForModel(model, options.reasoning),
										options.thinkingDialect === "level-medium",
									),
								},
				},
			};
			const wireNames = toolNamesByWire(context.tools, sanitizeFactoryDroidToolName);
			const tools = toGeminiTools(context.tools);
			if (tools) body.tools = tools;
			const replacement = await options.onPayload?.(body, model, options.signal);
			if (replacement !== undefined) body = replacement as Record<string, unknown>;

			// Caller wins, then env, then the idle-floored default — same
			// precedence as the anthropic transport. The first-event deadline is
			// end to end: it covers the fetch, a non-2xx body read, and the wait
			// for the first SSE chunk, which inherits only the remaining budget.
			const idleTimeoutMs = getStreamIdleTimeoutMs(options.streamIdleTimeoutMs);
			const firstEventTimeoutMs = options.streamFirstEventTimeoutMs ?? getStreamFirstEventTimeoutMs(idleTimeoutMs);
			const firstEventDeadline = firstEventTimeoutMs === undefined ? undefined : Date.now() + firstEventTimeoutMs;
			if (firstEventTimeoutMs !== undefined) {
				firstEventTimer = setTimeout(() => tracker.abortLocally(stalled), firstEventTimeoutMs);
				firstEventTimer.unref?.();
			}

			const response = await (options.fetch ?? fetch)(`${options.baseUrl}/generate`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "*/*",
					...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
					...options.headers,
				},
				body: JSON.stringify(body),
				signal: tracker.requestSignal,
			});
			if (!response.ok) {
				const bodyText = await response.text().catch(() => "");
				throw new AIError.GoogleApiError(
					`Factory Gemini generate failed (${response.status}): ${extractGoogleErrorMessage(bodyText, response.status)}`,
					response.status,
					{ headers: response.headers },
				);
			}
			await notifyProviderResponse(options, response, model, response.headers.get("x-request-id"));
			if (!response.body) throw new Error("Factory Gemini generate returned an empty body");

			stream.push({ type: "start", partial: output });

			// Factory replays signed thinking as plain text, so summaries stay as received.
			const textBlocks = new GoogleTextBlocks(output, stream, "verbatim");
			let finishReason: string | undefined;
			let blockReason: string | undefined;
			const toolCallIndices: number[] = [];
			// Native replay keeps every streamed part as received, one part per chunk part, in arrival order.
			let nativeContent: GeminiNativeContentPayload["content"] | undefined;

			clearTimeout(firstEventTimer);
			const chunks = iterateWithIdleTimeout(
				readSseJson<GenerateContentResponse>(response.body, tracker.requestSignal, event =>
					options.onSseEvent?.(rawSseEvent(event), model),
				),
				{
					idleTimeoutMs,
					firstItemTimeoutMs:
						firstEventDeadline === undefined ? undefined : Math.max(1, firstEventDeadline - Date.now()),
					errorMessage: stalled.message,
					onIdle: () => tracker.abortLocally(stalled),
					onFirstItemTimeout: () => tracker.abortLocally(stalled),
					abortSignal: options.signal,
				},
			);
			for await (const chunk of chunks) {
				// A server-declared error keeps its status and the same classification
				// as the Google provider; only a stream that just stops is a premature close.
				if (chunk.error) throw googleStreamChunkError(chunk.error, model.provider);
				if (firstTokenTime === undefined && chunk.candidates?.[0]?.content?.parts?.some(part => part.text)) {
					firstTokenTime = performance.now();
				}
				if (chunk.usageMetadata) {
					output.usage = mapGoogleUsage(chunk.usageMetadata);
					calculateCost(model, output.usage, output.timestamp);
				}
				// The last chunk's reason stands (streams repeat benign
				// intermediate reasons before the terminal one).
				finishReason = chunk.candidates?.[0]?.finishReason ?? finishReason;
				blockReason = chunk.promptFeedback?.blockReason ?? blockReason;
				const candidateContent = chunk.candidates?.[0]?.content;
				if (nativeReplay && candidateContent) {
					const { parts: chunkParts, ...fields } = structuredClone(candidateContent);
					nativeContent ??= { role: "model", parts: [] };
					Object.assign(nativeContent, fields);
					nativeContent.parts.push(...((chunkParts ?? []) as unknown as Record<string, unknown>[]));
				}
				const parts = candidateContent?.parts ?? [];
				for (const part of parts) {
					if (part.functionCall) {
						textBlocks.close();
						const contentIndex = output.content.length;
						const wireName = part.functionCall.name || "";
						const toolCall: ToolCall = {
							type: "toolCall",
							id: nextToolCallId(wireName || "tool"),
							name: wireNames.get(wireName) ?? wireName,
							arguments: part.functionCall.args ?? {},
							...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
						};
						output.content.push(toolCall);
						toolCallIndices.push(contentIndex);
						stream.push({ type: "toolcall_start", contentIndex, partial: output });
						stream.push({
							type: "toolcall_delta",
							contentIndex,
							delta: JSON.stringify(toolCall.arguments),
							partial: output,
						});
						continue;
					}
					textBlocks.push(part);
				}
			}
			output.duration = performance.now() - startTime;
			if (firstTokenTime !== undefined) output.ttft = firstTokenTime - startTime;

			textBlocks.close();
			// A stream that reaches EOF without a finishReason (and without a
			// promptFeedback block) was truncated, even when it already carried
			// functionCall parts; fail it as retryable instead of finishing the turn.
			if (finishReason === undefined && !blockReason) {
				// Worded like the other incomplete-stream errors so turn recovery
				// continues a stream that already rendered text.
				throw new AIError.ProviderResponseError(
					"Factory Droid Gemini stream closed before a finish_reason was received",
					{
						provider: model.provider,
						kind: "incomplete-stream",
					},
				);
			}
			if (nativeContent) {
				output.providerPayload = {
					type: "geminiNativeContent",
					digest: geminiTurnDigest(output.content),
					content: nativeContent,
				};
			}
			for (const contentIndex of toolCallIndices) {
				const toolCall = output.content[contentIndex] as ToolCall;
				stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
			}
			// Native terminal mapping: any tool call wins over every finish
			// reason; otherwise a promptFeedback blockReason takes precedence,
			// then the last chunk's finishReason decides stop/length/error.
			if (toolCallIndices.length > 0) {
				output.stopReason = "toolUse";
				stream.push({ type: "done", reason: "toolUse", message: output });
			} else if (blockReason) {
				output.stopReason = "error";
				output.errorMessage = `Generation was blocked by content filters (${blockReason})`;
				output.stopDetails = { type: "content_filter", category: blockReason };
				stream.push({ type: "error", reason: "error", error: output });
			} else if (finishReason !== undefined) {
				const mapped = mapFactoryDroidFinishReason(finishReason);
				output.stopReason = mapped.stopReason;
				if (mapped.errorMessage) {
					output.errorMessage = mapped.errorMessage;
					if (mapped.stopReason === "error" && FACTORY_DROID_BLOCK_REASONS[finishReason]) {
						output.stopDetails = { type: "content_filter", category: finishReason };
					}
				}
				if (mapped.stopReason === "error") {
					stream.push({ type: "error", reason: "error", error: output });
				} else {
					stream.push({ type: "done", reason: mapped.stopReason, message: output });
				}
			}
			stream.end();
		} catch (error) {
			const result = await AIError.finalize(error, {
				api: model.api,
				provider: model.provider,
				abortTracker: tracker,
			});
			failStream(stream, output, result, startTime, firstTokenTime);
		} finally {
			clearTimeout(firstEventTimer);
		}
	})();

	return stream;
}
