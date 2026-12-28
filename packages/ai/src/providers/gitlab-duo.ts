import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { apiRouteFor } from "@oh-my-pi/pi-catalog/compat/behavior";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getGitLabDuoModels, resolveGitLabDuoModelIdentity } from "@oh-my-pi/pi-catalog/provider-models";
import * as AIError from "../error";
import { ANTHROPIC_THINKING, mapAnthropicToolChoice, standardEffort } from "../stream";
import type { Api, Context, FetchImpl, Model, ModelSpec, SimpleStreamOptions } from "../types";
import { AssistantMessageEventStream } from "../utils/event-stream";
import { createProviderErrorMessage } from "./error-message";
import type { OpenAICompletionsOptions } from "./openai-completions";
import type { OpenAIResponsesOptions } from "./openai-responses";
import { streamAnthropic, streamOpenAICompletions, streamOpenAIResponses } from "./register-builtins";

const GITLAB_COM_URL = "https://gitlab.com";
const AI_GATEWAY_URL = "https://cloud.gitlab.com";
const ANTHROPIC_PROXY_URL = `${AI_GATEWAY_URL}/ai/v1/proxy/anthropic/`;
const OPENAI_PROXY_URL = `${AI_GATEWAY_URL}/ai/v1/proxy/openai/v1`;
const DIRECT_ACCESS_TTL_MS = 25 * 60 * 1000;

export { getGitLabDuoModels };

interface DirectAccessToken {
	token: string;
	headers: Record<string, string>;
	expiresAt: number;
}

const directAccessCache = new Map<string, DirectAccessToken>();

async function getDirectAccessToken(
	gitlabAccessToken: string,
	fetchImpl: FetchImpl = fetch,
): Promise<DirectAccessToken> {
	const cached = directAccessCache.get(gitlabAccessToken);
	if (cached && cached.expiresAt > Date.now()) {
		return cached;
	}

	const response = await fetchImpl(`${GITLAB_COM_URL}/api/v4/ai/third_party_agents/direct_access`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${gitlabAccessToken}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			feature_flags: { DuoAgentPlatformNext: true },
		}),
	});

	if (!response.ok) {
		const detail = await response.text();
		if (response.status === 403) {
			throw new AIError.ProviderResponseError(
				`GitLab Duo access denied. Ensure Duo is enabled for this account. ${detail}`,
				{ provider: "gitlab-duo", kind: "runtime" },
			);
		}
		throw new AIError.GitLabDuoApiError(
			`Failed to get GitLab Duo direct access token: ${response.status} ${detail}`,
			response.status,
		);
	}

	const payload = (await response.json()) as { token?: string; headers?: Record<string, string> };
	if (!payload.token || typeof payload.token !== "string") {
		throw new AIError.ProviderResponseError("GitLab Duo direct access response missing token", {
			provider: "gitlab-duo",
			kind: "envelope",
		});
	}
	if (!payload.headers || typeof payload.headers !== "object") {
		throw new AIError.ProviderResponseError("GitLab Duo direct access response missing headers", {
			provider: "gitlab-duo",
			kind: "envelope",
		});
	}

	const token: DirectAccessToken = {
		token: payload.token,
		headers: payload.headers,
		expiresAt: Date.now() + DIRECT_ACCESS_TTL_MS,
	};
	directAccessCache.set(gitlabAccessToken, token);
	return token;
}

export function clearGitLabDuoDirectAccessCache(): void {
	directAccessCache.clear();
}

export function streamGitLabDuo(
	model: Model<Api>,
	context: Context,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();

	(async () => {
		try {
			const apiKey = typeof options?.apiKey === "string" ? options.apiKey : undefined;
			if (!apiKey || !options) {
				throw new AIError.MissingApiKeyError(
					undefined,
					"Missing GitLab access token. Run /login gitlab-duo or set GITLAB_TOKEN.",
				);
			}

			const identity = resolveGitLabDuoModelIdentity(model.id);
			if (!identity) {
				throw new AIError.ConfigurationError(`Unsupported GitLab Duo model: ${model.id}`);
			}
			const route = apiRouteFor("gitlab-duo", model.id);
			if (
				route?.api !== "anthropic-messages" &&
				route?.api !== "openai-responses" &&
				route?.api !== "openai-completions"
			) {
				throw new AIError.ConfigurationError(`Missing GitLab Duo API route for model: ${model.id}`);
			}

			const directAccess = await getDirectAccessToken(apiKey, options.fetch);
			const headers = {
				...directAccess.headers,
				...options.headers,
			};

			// This wrapper dispatches directly to the routed provider and bypasses
			// mapOptionsForApi(), so preserve the shared reasoning contracts here as
			// well. The anthropic-messages route derives thinking on/off from the
			// effort itself, so fold the explicit off into a cleared effort — capped
			// side turns rely on this to keep Anthropic from raising max_tokens for a
			// thinking budget. The OpenAI routes take the flags themselves, mirroring
			// mapOptionsForApi(), and keep the requested effort for their own
			// off/fallback handling.
			const thinkingOff = options.disableReasoning || options.forceReasoningOff;
			// Persistent is unused when thinking is off, so skip its validation then.
			const reasoningEffort =
				thinkingOff && options.reasoning === Effort.Persistent ? undefined : standardEffort(options.reasoning);
			const anthropicReasoningEffort = thinkingOff ? undefined : reasoningEffort;

			const inner =
				route.api === "anthropic-messages"
					? streamAnthropic(
							buildModel({
								...model,
								id: identity.upstreamModelId,
								api: "anthropic-messages",
								baseUrl: ANTHROPIC_PROXY_URL,
								compat: model.compatConfig,
							} as ModelSpec<"anthropic-messages">),
							context,
							{
								apiKey: directAccess.token,
								isOAuth: true,
								temperature: options.temperature,
								topP: options.topP,
								topK: options.topK,
								minP: options.minP,
								presencePenalty: options.presencePenalty,
								repetitionPenalty: options.repetitionPenalty,
								stopSequences: options.stopSequences,
								maxTokens: options.maxTokens ?? model.maxTokens ?? undefined,
								signal: options.signal,
								cacheRetention: options.cacheRetention,
								omitDemotedReasoning: options.omitDemotedReasoning,
								headers,
								maxRetryDelayMs: options.maxRetryDelayMs,
								retryRateLimits: options.retryRateLimits,
								onRateLimitRetrySkipped: options.onRateLimitRetrySkipped,
								metadata: options.metadata,
								sessionId: options.sessionId,
								promptCacheKey: options.promptCacheKey,
								providerSessionState: options.providerSessionState,
								onPayload: options.onPayload,
								onResponse: options.onResponse,
								onSseEvent: options.onSseEvent,
								onProviderRetry: options.onProviderRetry,
								onProviderLatch: options.onProviderLatch,
								fetch: options.fetch,
								thinkingEnabled: Boolean(anthropicReasoningEffort) && model.reasoning,
								thinkingBudgetTokens: anthropicReasoningEffort
									? (options.thinkingBudgets?.[anthropicReasoningEffort] ??
										ANTHROPIC_THINKING[anthropicReasoningEffort])
									: undefined,
								reasoning: anthropicReasoningEffort,
								toolChoice: mapAnthropicToolChoice(options.toolChoice),
								waitForTerminalDrain: options.waitForTerminalDrain,
							},
						)
					: route.api === "openai-responses"
						? streamOpenAIResponses(
								buildModel({
									...model,
									id: identity.upstreamModelId,
									api: "openai-responses",
									baseUrl: OPENAI_PROXY_URL,
									compat: model.compatConfig,
								} as ModelSpec<"openai-responses">),
								context,
								{
									apiKey: directAccess.token,
									textToolCalls: options.textToolCalls,
									textCallLacksIntent: options.textCallLacksIntent,
									temperature: options.temperature,
									topP: options.topP,
									topK: options.topK,
									minP: options.minP,
									presencePenalty: options.presencePenalty,
									repetitionPenalty: options.repetitionPenalty,
									maxTokens: options.maxTokens ?? model.maxTokens ?? undefined,
									signal: options.signal,
									cacheRetention: options.cacheRetention,
									headers,
									maxRetryDelayMs: options.maxRetryDelayMs,
									retryRateLimits: options.retryRateLimits,
									onRateLimitRetrySkipped: options.onRateLimitRetrySkipped,
									metadata: options.metadata,
									sessionId: options.sessionId,
									promptCacheKey: options.promptCacheKey,
									statefulResponses: options.statefulResponses,
									providerSessionState: options.providerSessionState,
									onPayload: options.onPayload,
									onResponse: options.onResponse,
									onSseEvent: options.onSseEvent,
									onProviderRetry: options.onProviderRetry,
									onProviderLatch: options.onProviderLatch,
									fetch: options.fetch,
									reasoning: reasoningEffort,
									disableReasoning: options.disableReasoning,
									forceReasoningOff: options.forceReasoningOff,
									toolChoice: options.toolChoice,
								} satisfies OpenAIResponsesOptions,
							)
						: streamOpenAICompletions(
								buildModel({
									...model,
									id: identity.upstreamModelId,
									api: "openai-completions",
									baseUrl: OPENAI_PROXY_URL,
									compat: model.compatConfig,
								} as ModelSpec<"openai-completions">),
								context,
								{
									apiKey: directAccess.token,
									textToolCalls: options.textToolCalls,
									textCallLacksIntent: options.textCallLacksIntent,
									temperature: options.temperature,
									topP: options.topP,
									topK: options.topK,
									minP: options.minP,
									presencePenalty: options.presencePenalty,
									repetitionPenalty: options.repetitionPenalty,
									stopSequences: options.stopSequences,
									frequencyPenalty: options.frequencyPenalty,
									maxTokens: options.maxTokens ?? model.maxTokens ?? undefined,
									signal: options.signal,
									cacheRetention: options.cacheRetention,
									headers,
									maxRetryDelayMs: options.maxRetryDelayMs,
									retryRateLimits: options.retryRateLimits,
									onRateLimitRetrySkipped: options.onRateLimitRetrySkipped,
									metadata: options.metadata,
									sessionId: options.sessionId,
									promptCacheKey: options.promptCacheKey,
									providerSessionState: options.providerSessionState,
									onPayload: options.onPayload,
									onResponse: options.onResponse,
									onSseEvent: options.onSseEvent,
									onProviderRetry: options.onProviderRetry,
									onProviderLatch: options.onProviderLatch,
									fetch: options.fetch,
									reasoning: reasoningEffort,
									// OpenAICompletionsOptions carries no forceReasoningOff; fold it
									// like the azure-openai-responses mapping does.
									disableReasoning: options.disableReasoning || options.forceReasoningOff,
									toolChoice: options.toolChoice,
									waitForTerminalDrain: options.waitForTerminalDrain,
								} satisfies OpenAICompletionsOptions,
							);

			for await (const event of inner) {
				stream.push(event);
			}
		} catch (err) {
			stream.push({
				type: "error",
				reason: "error",
				error: createProviderErrorMessage(model, err),
			});
		}
	})();

	return stream;
}
