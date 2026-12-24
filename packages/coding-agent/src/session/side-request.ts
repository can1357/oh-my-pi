/**
 * Cheap-model side requests that run beside a session's own stream: job
 * widgets and captions (the `widget` role), step summaries (the `tiny` role)
 * and chat topics (the models that title sessions). One request is tried
 * against each usable model of its chain, under the session's credentials,
 * cost gate, telemetry, and offline policy.
 */
import { type AgentTelemetryConfig, instrumentedCompleteSimple, resolveTelemetry } from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";
import {
	type AssistantMessage,
	type Model,
	providerHasInFlightLimit,
	type SimpleStreamOptions,
	type Tool,
	type ToolChoice,
	type UserMessage,
} from "@oh-my-pi/pi-ai";
import { markPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import { resolveRoleChain } from "../config/model-resolver";
import { providerRoleCandidatePool, roleCandidatePool } from "../config/model-roles";
import type { Settings } from "../config/settings";
import type { CostGateApi } from "./cost-gate";
import { cfgProvidersMaxInFlightRequests } from "./settings";

/** The session plumbing every side request runs under. */
export interface SideRequestOptions {
	settings: Settings;
	modelRegistry: ModelRegistry;
	/** The root session id, for session-sticky credentials and telemetry. */
	sessionId: () => string | undefined;
	telemetry?: () => AgentTelemetryConfig | undefined;
	/** The session tree's current cost gate: refuses the request at the cap and adds its cost. */
	costGate?: () => CostGateApi | undefined;
	/** Provider of the session's active model; offline mode (`models.offline`) sends requests only there. */
	getSessionProvider?: () => string | undefined;
	/**
	 * The session's side-request option preparation (`AgentSession.prepareSimpleStreamOptions`): applies
	 * the session's provider metadata, `providers.maxInFlightRequests` and stream hooks, since side requests
	 * run beside its stream.
	 */
	prepareStreamOptions?: (options: SimpleStreamOptions, provider: string) => SimpleStreamOptions;
	/** Each completed request's assistant message (a failed one included) and the user-turn text it answered, for usage accounting. */
	onUsage?: (message: AssistantMessage, prompt: string) => void;
}

/** Which models serve a request: the chain of a role (`widget`, `tiny`), or the given ones in order. */
type SideRequestModels = { role: string; models?: undefined } | { role?: undefined; models: readonly Model[] };

/** One request, sent unchanged to each candidate {@link completeSideRequest} tries. */
export type SideRequest = SideRequestModels & {
	systemPrompt: string;
	/** The user turn: text that never repeats across requests. */
	prompt: string;
	tools?: Tool[];
	maxTokens: number;
	toolChoice?: ToolChoice;
	temperature?: number;
	/** Provider-side routing id of the request's stream, when it should not share the session's own. */
	routingSessionId?: string;
	/** Telemetry kind of the request (`job_widget`, `job_caption`, `step_summary`, `chat_topics`). */
	oneshotKind: string;
	/**
	 * Treat a local primary as an explicit on-device boundary, like session titles do: when the chain's first
	 * model runs on the device (`local-inference`), it is the only one tried, so its failure never advances
	 * the request into an online fallback.
	 */
	localBoundary?: boolean;
	/**
	 * Skip candidates on a provider `providers.maxInFlightRequests` or its plan caps: a request that only decorates
	 * the transcript never takes a rationed slot the session's own next request could be waiting for.
	 */
	avoidCappedProviders?: boolean;
};

/**
 * The chain of `role`: the primary (configured, or resolved like the role's
 * alias), then `retry.fallbackChains.<role>`, else the role's built-in
 * defaults. Offline mode (`models.offline`) keeps it on
 * `getSessionProvider`'s provider, and leaves none without one.
 */
function roleModels(role: string, { settings, modelRegistry, getSessionProvider }: SideRequestOptions): Model[] {
	let pool: Model[] = [];
	if (!cfgOffline.get(settings)) {
		pool = roleCandidatePool(role, settings, modelRegistry);
	} else {
		// Offline mode reads only the session provider's catalog, and none without one.
		const provider = getSessionProvider?.();
		if (provider) pool = providerRoleCandidatePool(role, settings, modelRegistry, provider);
	}
	return resolveRoleChain(role, settings, pool).map(candidate => candidate.model);
}

/**
 * Sends a side request. Tries each model of the role's chain
 * ({@link roleModels}), or of the request's own `models`, with a usable
 * credential in order. A request with `localBoundary` whose primary is a local model
 * tries only that model; one with `avoidCappedProviders` skips capped
 * providers. Stops at the first reply that is not an error, so one request
 * may reach several models. Every attempt passes the cost gate and reaches
 * `onUsage`.
 *
 * Resolves `undefined` when no candidate is left to try or has a credential.
 * Throws `CostCapError` at the cost cap, an error on an aborted reply, and the
 * last attempt's error once every candidate has replied with one.
 */
export async function completeSideRequest(
	options: SideRequestOptions,
	request: SideRequest,
	signal: AbortSignal,
): Promise<AssistantMessage | undefined> {
	const { settings, modelRegistry } = options;
	const sessionId = options.sessionId();
	const costGate = options.costGate?.();
	let failure: AssistantMessage | undefined;
	const message: UserMessage = {
		role: "user",
		content: [{ type: "text", text: request.prompt }],
		timestamp: Date.now(),
	};
	// The system prompt and tools are the reusable prefix (cached by the provider). The user turn
	// never repeats, so a cache breakpoint on it would only bill a cache write.
	markPerCallContextMessage(message);
	const context = { systemPrompt: [request.systemPrompt], messages: [message], tools: request.tools };
	const chain = request.models ?? roleModels(request.role, options);
	const candidates = request.localBoundary && chain[0]?.api === "local-inference" ? chain.slice(0, 1) : chain;
	const capped = request.avoidCappedProviders ? cfgProvidersMaxInFlightRequests.get(settings) : undefined;
	for (const model of candidates) {
		if (capped && providerHasInFlightLimit(model.provider, capped)) {
			logger.debug("side request: skipping a provider with an in-flight request limit", {
				kind: request.oneshotKind,
				provider: model.provider,
				model: model.id,
			});
			continue;
		}
		if (!(await modelRegistry.getApiKey(model, sessionId, { signal }))) continue;
		costGate?.admit();
		const streamOptions: SimpleStreamOptions = {
			apiKey: modelRegistry.resolver(model, sessionId),
			signal,
			sessionId: request.routingSessionId,
			// Side requests are formatting work; a forced tool call also rules out thinking on some providers.
			disableReasoning: true,
			maxTokens: request.maxTokens,
			toolChoice: request.toolChoice,
			temperature: request.temperature,
		};
		const response = await instrumentedCompleteSimple(
			model,
			context,
			options.prepareStreamOptions?.(streamOptions, model.provider) ?? streamOptions,
			{ telemetry: resolveTelemetry(options.telemetry?.(), sessionId), oneshotKind: request.oneshotKind },
		);
		costGate?.record(response.usage.cost.total);
		options.onUsage?.(response, request.prompt);
		if (response.stopReason === "aborted" || signal.aborted) {
			throw new Error(response.errorMessage ?? `${request.oneshotKind} request aborted`);
		}
		if (response.stopReason !== "error") return response;
		failure = response;
	}
	if (failure) throw new Error(failure.errorMessage ?? `${request.oneshotKind} request failed`);
	return undefined;
}
