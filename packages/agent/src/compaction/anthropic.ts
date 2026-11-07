/**
 * Anthropic on-demand compaction (`compact-2026-09-04` beta).
 *
 * The request sends only the prefix to summarize, as the live conversation
 * sent it: same system prompt, tools, history bytes and thinking settings.
 * The returned signed block replaces that prefix; the retained tail is
 * replayed from session entries.
 */

import type {
	AnthropicCompactionFiles,
	AnthropicCompactionPayload,
	ApiKey,
	AssistantMessage,
	Context,
	Effort,
	Model,
	SimpleStreamOptions,
	Usage,
} from "@oh-my-pi/pi-ai";
import { isBuiltinApi } from "@oh-my-pi/pi-ai/api-registry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import {
	declaresAnthropicCompactionEndpoint,
	supportsAnthropicCompaction,
	supportsBedrockConverseCompaction,
} from "@oh-my-pi/pi-ai/providers/anthropic-compaction";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import { type InstrumentedChatSpanOptions, instrumentedCompleteSimple } from "../telemetry";
import type { AgentMessage } from "../types";
import anthropicCompactionInstructionsPrompt from "./prompts/anthropic-compaction-instructions.md" with { type: "text" };

export const ANTHROPIC_COMPACTION_PRESERVE_KEY = "anthropicCompaction";

/** Summary persisted under {@link ANTHROPIC_COMPACTION_PRESERVE_KEY}. */
export interface AnthropicCompactionPreserveData {
	provider: string;
	content: string;
	/** Opaque signed tool-change records; replayed without normalization. */
	toolChanges?: Record<string, unknown>[];
	/** Signature attached to an on-demand block; replayed verbatim. */
	signature?: string;
	/** Legacy threshold block state; replay-only. */
	encryptedContent?: string;
	/** Harness file metadata (`<files>` section) replayed after the retained tail. */
	filesText?: string;
	/** Earlier summaries' file metadata replayed inside the retained tail. */
	retainedFiles?: AnthropicCompactionFiles[];
	/** The retained tail replays unchanged (see `AnthropicCompactionPayload.exactTail`). */
	exactTail?: true;
	/** Model that wrote the summary. */
	model?: string;
	/** Prompt tokens the compaction request processed, for display. */
	usedTokens?: number;
}

function isAnthropicMessagesModel(model: Model): model is Model<"anthropic-messages"> {
	return model.api === "anthropic-messages";
}

function isBedrockConverseModel(model: Model): model is Model<"bedrock-converse-stream"> {
	return model.api === "bedrock-converse-stream";
}

/**
 * Whether a custom api (an extension's `registerProvider` stream, never a
 * built-in adapter) declares that it dispatches its model to Anthropic
 * Messages with an endpoint that serves on-demand compaction
 * (`declaresAnthropicCompactionEndpoint`). The request goes through the
 * model's own api like any turn, so the custom stream shapes and
 * authenticates it, and the Anthropic provider it delegates to still applies
 * its own model and endpoint policy. The stream receives the caller's
 * `reasoning` as is: it resolves the effort earlier controls left in force
 * (`resolveAnthropicCompactionEffort`) on the Anthropic model it delegates to,
 * which the agent never sees.
 */
function declaresAnthropicCompaction(model: Model): boolean {
	return !isBuiltinApi(model.api) && declaresAnthropicCompactionEndpoint(model);
}

/**
 * Whether a model compacts through the Anthropic compaction beta. Model
 * eligibility is catalog policy (`compat.supportsServerCompaction`, the
 * lineage the beta documents); endpoint eligibility is resolved the way the
 * provider routes requests, so a Foundry or `ANTHROPIC_BASE_URL` reroute of a
 * first-party model is excluded unless the route opted in with
 * `remoteCompaction.enabled`. Bedrock Converse models compact through a
 * Bedrock Runtime side request; their ordinary turns stay on Converse. A
 * custom api qualifies through {@link declaresAnthropicCompaction}.
 */
export function shouldUseAnthropicNativeCompaction(model: Model): boolean {
	if (isAnthropicMessagesModel(model)) return supportsAnthropicCompaction(model);
	if (isBedrockConverseModel(model)) return supportsBedrockConverseCompaction(model);
	return declaresAnthropicCompaction(model);
}

export function getPreservedAnthropicCompactionData(
	preserveData: Record<string, unknown> | undefined,
): AnthropicCompactionPreserveData | undefined {
	const candidate = preserveData?.[ANTHROPIC_COMPACTION_PRESERVE_KEY];
	if (!isRecord(candidate)) return undefined;
	if (typeof candidate.provider !== "string" || candidate.provider.length === 0) return undefined;
	if (typeof candidate.content !== "string" || candidate.content.length === 0) return undefined;
	const toolChanges = candidate.toolChanges;
	// The signature covers `tool_changes`: a block missing or mangling them cannot replay.
	if (toolChanges !== undefined && (!Array.isArray(toolChanges) || !toolChanges.every(isRecord))) return undefined;
	return {
		provider: candidate.provider,
		content: candidate.content,
		...(typeof candidate.signature === "string" && candidate.signature.length > 0
			? { signature: candidate.signature }
			: {}),
		...(typeof candidate.encryptedContent === "string" && candidate.encryptedContent.length > 0
			? { encryptedContent: candidate.encryptedContent }
			: {}),
		...(typeof candidate.filesText === "string" && candidate.filesText.length > 0
			? { filesText: candidate.filesText }
			: {}),
		...(Array.isArray(candidate.retainedFiles) && candidate.retainedFiles.length > 0
			? {
					retainedFiles: candidate.retainedFiles.filter(
						(files): files is AnthropicCompactionFiles =>
							isRecord(files) && typeof files.text === "string" && typeof files.after === "number",
					),
				}
			: {}),
		...(toolChanges !== undefined ? { toolChanges } : {}),
		...(candidate.exactTail === true ? { exactTail: true as const } : {}),
		...(typeof candidate.model === "string" ? { model: candidate.model } : {}),
		...(typeof candidate.usedTokens === "number" ? { usedTokens: candidate.usedTokens } : {}),
	};
}

/** Set or strip the Anthropic compaction slot; a new compaction never inherits a stale summary. */
export function withAnthropicCompactionPreserveData(
	preserveData: Record<string, unknown> | undefined,
	compaction: AnthropicCompactionPreserveData | undefined,
): Record<string, unknown> | undefined {
	if (compaction) {
		return { ...preserveData, [ANTHROPIC_COMPACTION_PRESERVE_KEY]: compaction };
	}
	if (!preserveData || !(ANTHROPIC_COMPACTION_PRESERVE_KEY in preserveData)) {
		return preserveData;
	}
	const { [ANTHROPIC_COMPACTION_PRESERVE_KEY]: _removed, ...rest } = preserveData;
	return Object.keys(rest).length > 0 ? rest : undefined;
}

/** Replay payload for a compaction summary the active model produced natively. */
export function getAnthropicCompactionPayload(
	preserveData: Record<string, unknown> | undefined,
): AnthropicCompactionPayload | undefined {
	const preserved = getPreservedAnthropicCompactionData(preserveData);
	if (!preserved) return undefined;
	return {
		type: "anthropicCompaction",
		provider: preserved.provider,
		content: preserved.content,
		...(preserved.signature ? { signature: preserved.signature } : {}),
		...(preserved.encryptedContent ? { encryptedContent: preserved.encryptedContent } : {}),
		...(preserved.filesText ? { filesText: preserved.filesText } : {}),
		...(preserved.toolChanges ? { toolChanges: preserved.toolChanges } : {}),
		...(preserved.retainedFiles?.length ? { retainedFiles: preserved.retainedFiles } : {}),
		...(preserved.exactTail ? { exactTail: true as const } : {}),
	};
}

/**
 * Move the existing keep-tail boundary forward until the summary/tail boundary
 * alternates wire roles and no tool call is separated from its result. If no
 * boundary is safe, the request summarizes the entire snapshot (empty tail).
 */
export function findAnthropicCompactionCut(
	messages: readonly (AgentMessage | { role: "system"; content: string; timestamp: number })[],
	initialCut: number,
): number {
	let calls: Map<string, number> | undefined;
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type === "toolCall") (calls ??= new Map()).set(block.id, i);
		}
	}
	let lastResult: Int32Array | undefined;
	if (calls) {
		lastResult = new Int32Array(messages.length);
		for (let i = 0; i < messages.length; i++) {
			const message = messages[i];
			if (message.role !== "toolResult") continue;
			const callIndex = calls.get(message.toolCallId);
			if (callIndex !== undefined) lastResult[callIndex] = i;
		}
	}
	let protectedThrough = -1;
	for (let i = 0; i < initialCut; i++) protectedThrough = Math.max(protectedThrough, lastResult?.[i] ?? -1);
	for (let cut = initialCut; cut < messages.length; cut++) {
		protectedThrough = Math.max(protectedThrough, lastResult?.[cut - 1] ?? -1);
		if (cut <= protectedThrough) continue;
		const first = messages[cut];
		if (first.role === "system" || first.role === "developer") continue;
		const previous = messages[cut - 1];
		if (!previous) continue;
		if ((previous.role === "assistant") !== (first.role === "assistant")) return cut;
	}
	return messages.length;
}

/** Instructions replace the API default; the request contains only summarized messages. */
export function buildAnthropicCompactionInstructions(
	basePrompt: string,
	customInstructions: string | undefined,
	extraContext: string | undefined,
): string {
	return prompt.render(anthropicCompactionInstructionsPrompt, {
		basePrompt,
		customInstructions,
		extraContext,
	});
}

export interface AnthropicNativeCompactionRequest {
	/** The summarized prefix as the live turn would send it. */
	context: Context;
	instructions: string;
	/** Replayed file metadata due before this time ends the request (see `AnthropicCompactionRequest.filesDueBefore`). */
	filesDueBefore?: number;
	maxTokens: number;
	reasoning?: Effort;
}

export interface AnthropicNativeCompactionResponse {
	content: string;
	signature: string;
	toolChanges?: Record<string, unknown>[];
	usage: Usage;
	model: string;
}

export interface AnthropicNativeCompactionOptions
	extends
		Pick<
			SimpleStreamOptions,
			| "initiatorOverride"
			| "metadata"
			| "fetch"
			| "sessionId"
			| "promptCacheKey"
			| "providerSessionState"
			| "maxInFlightRequests"
			| "forceReasoningOff"
			| "omitDemotedReasoning"
		>,
		Pick<InstrumentedChatSpanOptions, "completeImpl" | "telemetry" | "retry" | "onAttemptCompleted"> {}

/**
 * Why a billed Anthropic compaction response produced nothing usable, or
 * undefined when it did.
 *
 * A native compaction response is only usable when the provider wrote a signed
 * compaction block. Anything else — a refusal, an output limit, a plain text
 * answer — leaves the caller without a summary, so the attempt is recorded as a
 * failed request rather than a successful one. A provider error and a
 * cancellation keep their own outcome.
 */
export function anthropicCompactionRejection(response: AssistantMessage): string | undefined {
	if (response.stopReason === "error" || response.stopReason === "aborted") return undefined;
	if (response.stopDetails?.type === "compaction") {
		const payload = response.providerPayload;
		if (payload?.type === "anthropicCompaction" && payload.content && payload.signature) return undefined;
		return "Anthropic compaction returned no signed summary";
	}
	return `Anthropic compaction response carried no compaction block (stop reason: ${response.stopDetails?.type ?? response.stopReason})`;
}

/**
 * Run one compaction request and return the summary and signature the API wrote. `completeSimple`
 * resolves terminal failures as messages, so their classification is restored
 * here: an aborted response is an `AbortError` (a cancellation, never a native
 * failure) and an error response keeps its HTTP status, so auth and timeout
 * handling downstream classify it the same way as the OpenAI lanes. A response
 * without a summary is a native failure, including tool use, refusals and
 * output limits; the configured method order can then choose a fallback.
 */
export async function requestAnthropicNativeCompaction(
	model: Model,
	apiKey: ApiKey,
	request: AnthropicNativeCompactionRequest,
	signal: AbortSignal | undefined,
	options: AnthropicNativeCompactionOptions,
): Promise<AnthropicNativeCompactionResponse> {
	// Pure compaction policy checks must not load the provider; only an actual request needs it.
	const reasoning = isAnthropicMessagesModel(model)
		? (await import("@oh-my-pi/pi-ai/providers/anthropic")).resolveAnthropicCompactionEffort(
				model,
				request.context.messages,
				request.reasoning,
			)
		: request.reasoning;
	const response = await instrumentedCompleteSimple(
		model,
		request.context,
		{
			apiKey,
			signal,
			maxTokens: request.maxTokens,
			reasoning,
			initiatorOverride: options.initiatorOverride,
			metadata: options.metadata,
			fetch: options.fetch,
			sessionId: options.sessionId,
			promptCacheKey: options.promptCacheKey,
			providerSessionState: options.providerSessionState,
			maxInFlightRequests: options.maxInFlightRequests,
			forceReasoningOff: options.forceReasoningOff,
			omitDemotedReasoning: options.omitDemotedReasoning,
			anthropicCompaction: { instructions: request.instructions, filesDueBefore: request.filesDueBefore },
		},
		{
			telemetry: options.telemetry,
			oneshotKind: "compaction_native",
			completeImpl: options.completeImpl,
			retry: options.retry,
			onAttemptCompleted: options.onAttemptCompleted,
		},
	);
	if (response.stopReason === "aborted") {
		throw new AIError.AbortError("Anthropic compaction aborted", { cause: signal?.reason });
	}
	if (response.stopReason === "error") {
		const message = `Anthropic compaction failed: ${response.errorMessage ?? "unknown error"}`;
		throw response.errorStatus === undefined
			? new Error(message)
			: new AIError.ProviderHttpError(message, response.errorStatus);
	}
	const rejection = anthropicCompactionRejection(response);
	if (rejection) {
		throw new Error(rejection);
	}
	const payload = response.providerPayload;
	if (payload?.type !== "anthropicCompaction" || !payload.content || !payload.signature) {
		throw new Error("Anthropic compaction returned no signed summary");
	}
	return {
		content: payload.content,
		signature: payload.signature,
		...(payload.toolChanges ? { toolChanges: payload.toolChanges } : {}),
		usage: response.usage,
		model: response.model,
	};
}
