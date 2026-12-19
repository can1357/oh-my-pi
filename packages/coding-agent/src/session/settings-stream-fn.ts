/**
 * Settings-aware stream wrapper shared by the main agent (sdk.ts) and the
 * advisor agent (AgentSession.#buildAdvisorRuntime).
 *
 * Reads configured thinking budgets, Kimi API format, text verbosity, stream
 * watchdog budgets, per-provider in-flight caps, and the loop guard out of
 * `Settings` per request, layering them onto whatever options the caller
 * passed. An effort the user has not set stays off the request, so the model's
 * own budget still applies. Before this helper existed, advisor turns called
 * bare `streamSimple` while the main turn went through an inline closure that
 * read these settings — so an advisor on OpenRouter never saw
 * `providers.openrouterVariant`, breaking sticky routing and OpenRouter
 * response-cache hits across advisor calls.
 */
import {
	fitOutputTokensToContextWindow,
	MIN_FITTED_OUTPUT_TOKENS,
	OUTPUT_FIT_HEADWAY_TOKENS,
	type StreamFn,
	Tokenizer,
} from "@oh-my-pi/pi-agent-core";
import { type Model, providerHasInFlightLimit, type SimpleStreamOptions, streamSimple } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { openAIResponsesReplaysNativeHistory } from "@oh-my-pi/pi-ai/providers/openai-responses-state";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { notifyProviderRetry } from "@oh-my-pi/pi-ai/utils/retry-wait";
import { outputFitHeadway } from "@oh-my-pi/pi-catalog/compat/output-limits";
import { serverSideFallbackModels } from "@oh-my-pi/pi-catalog/compat/server-side-fallback";
import { logger } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { Settings } from "../config/settings";
import { type AnthropicSlowModeLanes, anthropicSlowModeLanes } from "./anthropic-slow-mode";

import {
	cfgModelLoopGuardCheckAssistantContent,
	cfgModelLoopGuardToolCallReminder,
	cfgModelLoopGuardEnabled,
	cfgOmitThinking,
	cfgThinkingBudgetsHigh,
	cfgThinkingBudgetsLow,
	cfgThinkingBudgetsMax,
	cfgThinkingBudgetsMedium,
	cfgThinkingBudgetsMinimal,
	cfgThinkingBudgetsXhigh,
	cfgThinkingProgressUpdates,
	cfgProvidersAnthropicServerSideFallback,
	cfgProvidersAnthropicCacheKeepalive,
	cfgProvidersAnthropicDumpRefusals,
	cfgProvidersAnthropicSlowMode,
	cfgProvidersCacheRetention,
	cfgProvidersDeltaTunnel,
	cfgProvidersGeminiStreamToolArguments,
	cfgProvidersKimiApiFormat,
	cfgProvidersMaxInFlightRequests,
	cfgProvidersMuseCodeStoreResponses,
	cfgProvidersOpenaiCodexDaybreak,
	cfgProvidersOpenaiLiveSteering,
	cfgProvidersOpenaiResponsesWebsockets,
	cfgProvidersOpenaiWebsockets,
	cfgProvidersOpenrouterVariant,
	cfgProvidersStreamFirstEventTimeoutSeconds,
	cfgProvidersStreamIdleTimeoutSeconds,
	cfgRetryMaxDelayMs,
	cfgTextVerbosity,
	validateProviderMaxInFlightRequests,
} from "./settings";

/** Apply each API's setting once; standard Responses preferences can only narrow it. */
export function resolveWebsocketPreference(
	settings: Settings,
	model: Model | undefined,
	requestPreference?: boolean,
): boolean | undefined {
	if (model?.api === "openai-responses") {
		return (
			cfgProvidersOpenaiResponsesWebsockets.get(settings) &&
			model.preferWebsockets !== false &&
			requestPreference !== false
		);
	}
	if (model?.api !== "openai-codex-responses") return requestPreference;
	const setting = cfgProvidersOpenaiWebsockets.get(settings);
	return requestPreference ?? (setting === "on" ? true : setting === "off" ? false : undefined);
}

function timeoutSecondsToMs(value: number): number | undefined {
	if (!Number.isFinite(value) || value < 0) return undefined;
	if (value === 0) return 0;
	return Math.max(1, Math.trunc(value * 1000));
}

/** Session wiring for Anthropic subscription wrap-up and slow mode (`providers.anthropic.slowMode`), and server-side fallback opt-out. */
export interface SettingsStreamSlowModeContext {
	/** Defaults to the process-wide lane registry. */
	lanes?: AnthropicSlowModeLanes;
	/** Final gate before auto-accepting the lane for `model` (e.g. prefer sibling accounts). */
	canAutoAccept?: (model: Model) => boolean | Promise<boolean>;
	/** Route slow-mode notices to the requesting session. */
	notify?: (level: "info" | "warning" | "error", message: string) => void;
	/** Record which account lane served the session's latest Anthropic request. */
	onLane?: (lane: string) => void;
	/** Never inject the opt-in server-side fallback chain (per-call `model` workers never switch models). */
	disableServerSideFallback?: boolean;
}

const THINKING_BUDGET_SETTINGS = [
	["minimal", cfgThinkingBudgetsMinimal],
	["low", cfgThinkingBudgetsLow],
	["medium", cfgThinkingBudgetsMedium],
	["high", cfgThinkingBudgetsHigh],
	["xhigh", cfgThinkingBudgetsXhigh],
	["max", cfgThinkingBudgetsMax],
] as const;

/**
 * Thinking budgets the user has set. Schema defaults are omitted so an unset
 * effort still falls through to model policy.
 */
function configuredThinkingBudgets(settings: Settings): SimpleStreamOptions["thinkingBudgets"] {
	const budgets: NonNullable<SimpleStreamOptions["thinkingBudgets"]> = {};
	let configured = false;
	for (const [effort, setting] of THINKING_BUDGET_SETTINGS) {
		if (!setting.isConfigured(settings)) continue;
		budgets[effort] = setting.get(settings);
		configured = true;
	}
	return configured ? budgets : undefined;
}

/**
 * Build a {@link StreamFn} that reads provider routing/guard settings from
 * `settings` per call and forwards to `base` (defaults to `streamSimple`).
 *
 * Caller-supplied `streamOptions` normally win, including thinking budgets and
 * Kimi API format (`auto` leaves the format unset). Only thinking-budget levels
 * the user has set are added here; an unset level keeps the model's own budget.
 * Standard Responses WS requires its opt-in setting and honors either explicit
 * false; the output cap is lowered when prompt plus cap would exceed the model's
 * context window (see {@link fitOutputTokensToContextWindow}); when a provider
 * still rejects input plus output before emitting any content, that request is
 * retried once on the same model with the cap fitted from the provider's exact
 * counts. Every request this session drives, including advisor reviews and side
 * turns like `/btw`, goes through here.
 */
export function createSettingsAwareStreamFn(
	settings: Settings,
	base: StreamFn = streamSimple,
	slowModeContext?: SettingsStreamSlowModeContext,
): StreamFn {
	// One tokenizer per reading model and native-history replay state, so
	// per-message counts are reused across requests: its prices (images,
	// replayed thinking and reasoning) belong to that model and request state.
	const tokenizers = new Map<string, Tokenizer>();
	return (model, context, streamOptions) => {
		const openrouterRoutingPreset = cfgProvidersOpenrouterVariant.get(settings);
		const openrouterVariant =
			openrouterRoutingPreset && openrouterRoutingPreset !== "default" ? openrouterRoutingPreset : undefined;
		// Read per call so a `/settings` change reaches the next request. `auto`
		// leaves the option unset so live model metadata keeps choosing the format.
		const configuredKimiApiFormat = cfgProvidersKimiApiFormat.get(settings);
		const kimiApiFormat = configuredKimiApiFormat === "auto" ? undefined : configuredKimiApiFormat;
		const textVerbosity =
			model.api === "openai-codex-responses" || model.api === "openai-responses"
				? cfgTextVerbosity.get(settings)
				: undefined;
		// "auto" leaves the option unset so provider defaults and the
		// PI_CACHE_RETENTION env override keep working; anything else is an
		// explicit per-request retention (long restores 1h Anthropic TTLs and
		// implicitly disables the short-entry keep-alive refresh loop).
		const cacheRetentionSetting = cfgProvidersCacheRetention.get(settings);
		const cacheRetention = cacheRetentionSetting === "auto" ? undefined : cacheRetentionSetting;
		const streamFirstEventTimeoutMs = timeoutSecondsToMs(cfgProvidersStreamFirstEventTimeoutSeconds.get(settings));
		const streamIdleTimeoutMs = timeoutSecondsToMs(cfgProvidersStreamIdleTimeoutSeconds.get(settings));
		// Server-side fallback (opt-in): when the user enables it, inject the
		// catalog-owned `fallbacks` chain (`server-side-fallback-models` axis,
		// authored for Fable/Mythos on first-party Anthropic). The provider
		// layer picks it up, sends the beta header, and honors the response
		// signals. Models without a rule-assigned chain are untouched.
		const serverSideFallbackChain =
			streamOptions?.fallbacks === undefined && cfgProvidersAnthropicServerSideFallback.get(settings)
				? serverSideFallbackModels(model)
				: [];
		const fallbacks =
			streamOptions?.fallbacks ??
			(serverSideFallbackChain.length > 0 ? serverSideFallbackChain.map(id => ({ model: id })) : undefined);
		// Anthropic usage-limit stages: the provider consults these hooks only for
		// first-party OAuth requests, so attaching them per anthropic call is safe.
		// Wrap-up tracking runs for everyone; the setting (`/slow`) gates only the
		// low-priority lane, read per call so a mid-request toggle takes effect.
		const slowModeLanes = slowModeContext?.lanes ?? anthropicSlowModeLanes;
		const canAutoAccept = slowModeContext?.canAutoAccept;
		const slowModeHooks =
			streamOptions?.anthropicSlowMode === undefined && model.provider === "anthropic"
				? slowModeLanes.hooks({
						lowPriority: () => cfgProvidersAnthropicSlowMode.get(settings) === "auto",
						canAutoAccept: canAutoAccept ? () => canAutoAccept(model) : undefined,
						notify: slowModeContext?.notify,
						onLane: slowModeContext?.onLane,
					})
				: undefined;
		// Opt-in: storage keeps prompts and outputs on Meta's side. The setting
		// also reads PI_MUSE_STORE_RESPONSES, which overrides it while set.
		const storeResponses =
			streamOptions?.storeResponses ??
			(model.provider === "muse-code" ? cfgProvidersMuseCodeStoreResponses.get(settings) : undefined);
		// Per request from this session's settings: the process-wide default in
		// pi-ai follows whichever session bound effects last.
		const codexAccessPrograms =
			streamOptions?.codexAccessPrograms ??
			(model.api === "openai-codex-responses" ? cfgProvidersOpenaiCodexDaybreak.get(settings) : undefined);
		const maxInFlightRequests = validateProviderMaxInFlightRequests(
			streamOptions?.maxInFlightRequests ?? cfgProvidersMaxInFlightRequests.get(settings),
		);
		// A cold Responses session rebuilds turns without their encrypted reasoning.
		// A request that may wait for a provider slot is built when it gets one,
		// after a concurrent response may have warmed the session, so it is
		// fitted as replaying.
		const nativeHistoryReplay =
			providerHasInFlightLimit(model.provider, maxInFlightRequests) ||
			openAIResponsesReplaysNativeHistory(model, streamOptions?.providerSessionState);
		const tokenizerKey = `${model.provider}\0${model.api}\0${model.id}\0${nativeHistoryReplay}`;
		let tokenizer = tokenizers.get(tokenizerKey);
		if (!tokenizer) {
			tokenizer = new Tokenizer(model, { nativeHistoryReplay });
			tokenizers.set(tokenizerKey, tokenizer);
		}
		const { maxTokens, estimatedPromptTokens } = fitOutputTokensToContextWindow(
			model,
			context,
			streamOptions?.maxTokens,
			tokenizer,
		);
		const merged: SimpleStreamOptions = {
			...streamOptions,
			maxTokens,
			estimatedPromptTokens,
			preferWebsockets: resolveWebsocketPreference(settings, model, streamOptions?.preferWebsockets),
			deltaTunnel: streamOptions?.deltaTunnel ?? cfgProvidersDeltaTunnel.get(settings),
			openrouterVariant: streamOptions?.openrouterVariant ?? openrouterVariant,
			textVerbosity: streamOptions?.textVerbosity ?? textVerbosity,
			cacheRetention: streamOptions?.cacheRetention ?? cacheRetention,
			streamFirstEventTimeoutMs: streamOptions?.streamFirstEventTimeoutMs ?? streamFirstEventTimeoutMs,
			streamIdleTimeoutMs: streamOptions?.streamIdleTimeoutMs ?? streamIdleTimeoutMs,
			maxRetryDelayMs: streamOptions?.maxRetryDelayMs ?? cfgRetryMaxDelayMs.get(settings),
			maxInFlightRequests,
			loopGuard: {
				enabled: cfgModelLoopGuardEnabled.get(settings),
				checkAssistantContent: cfgModelLoopGuardCheckAssistantContent.get(settings),
				toolCallReminder: cfgModelLoopGuardToolCallReminder.get(settings),
				...streamOptions?.loopGuard,
			},
			hideThinkingSummary: streamOptions?.hideThinkingSummary ?? cfgOmitThinking.get(settings),
			thinkingProgressUpdates: streamOptions?.thinkingProgressUpdates ?? cfgThinkingProgressUpdates.get(settings),
			thinkingBudgets: streamOptions?.thinkingBudgets ?? configuredThinkingBudgets(settings),
			kimiApiFormat: streamOptions?.kimiApiFormat ?? kimiApiFormat,
			streamFunctionCallArguments:
				streamOptions?.streamFunctionCallArguments ?? cfgProvidersGeminiStreamToolArguments.get(settings),
			dumpRefusals: streamOptions?.dumpRefusals ?? cfgProvidersAnthropicDumpRefusals.get(settings),
			anthropicCacheKeepalive:
				streamOptions?.anthropicCacheKeepalive ?? cfgProvidersAnthropicCacheKeepalive.get(settings),
			// An off switch, not a default: the agent loop always offers its queue.
			liveSteering: cfgProvidersOpenaiLiveSteering.get(settings) ? streamOptions?.liveSteering : undefined,
			...(fallbacks !== undefined ? { fallbacks } : {}),
			...(storeResponses !== undefined ? { storeResponses } : {}),
			// A per-call worker never switches models: no fallback chain, including a
			// caller-supplied one.
			...(slowModeContext?.disableServerSideFallback || cfgOffline.get(settings) ? { fallbacks: undefined } : {}),
			...(codexAccessPrograms !== undefined ? { codexAccessPrograms } : {}),
			...(slowModeHooks !== undefined ? { anthropicSlowMode: slowModeHooks } : {}),
		};
		// Synchronous first attempt: callers inspect the provider call the moment
		// this returns, and ungated requests keep the exact passthrough below.
		// `estimatedPromptTokens` is set only when the fit ran against a declared
		// window and cap, so providers that never get a fitted cap pay nothing.
		const firstAttempt = base(model, context, merged);
		if (estimatedPromptTokens === undefined) return firstAttempt;
		const outer = new AssistantMessageEventStream();
		const run = async (): Promise<void> => {
			let attempt = firstAttempt;
			let retried = false;
			for (;;) {
				const inner = await attempt;
				outer.forwardLocalWorkFrom(inner);
				let sawAttemptContent = false;
				// The retry reopens the message the consumer already has: drop its leading `start` only.
				let dropRetryStart = retried;
				let fittedRetry: number | undefined;
				for await (const event of inner) {
					if (event.type === "start") {
						if (dropRetryStart) dropRetryStart = false;
						else outer.push(event);
						continue;
					}
					if (!sawAttemptContent && !retried && event.type === "error") {
						const overflow = AIError.parseOutputReservationOverflow(event.error.errorMessage);
						if (overflow) {
							const fitted =
								overflow.contextWindow -
								overflow.inputTokens -
								(outputFitHeadway(model) ?? OUTPUT_FIT_HEADWAY_TOKENS);
							if (
								!merged.signal?.aborted &&
								fitted >= MIN_FITTED_OUTPUT_TOKENS &&
								fitted < overflow.requestedOutputTokens
							) {
								logger.debug("settings-stream-fn: retrying reservation overflow with exact fitted cap", {
									inputTokens: overflow.inputTokens,
									requestedOutputTokens: overflow.requestedOutputTokens,
									contextWindow: overflow.contextWindow,
									fittedMaxTokens: fitted,
								});
								notifyProviderRetry(merged, model, {
									attempt: 1,
									maxAttempts: 2,
									status: event.error.errorStatus,
									reason: event.error.errorMessage,
									delayMs: 0,
								});
								fittedRetry = fitted;
								break;
							}
						}
					}
					if (event.type !== "error") sawAttemptContent = true;
					outer.push(event);
				}
				outer.forwardLocalWorkFrom(undefined);
				if (fittedRetry === undefined) {
					// A stream may end through `end(result)` without a terminal event: hand
					// its own settled result over rather than ending without one.
					if (!outer.done) outer.end(await inner.result());
					return;
				}
				retried = true;
				attempt = base(model, context, { ...merged, maxTokens: fittedRetry });
			}
		};
		void run().catch(error => {
			if (!outer.done) outer.fail(error);
		});
		return outer;
	};
}
