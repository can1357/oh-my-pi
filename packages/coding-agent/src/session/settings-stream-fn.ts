/**
 * Settings-aware stream wrapper shared by the main agent (sdk.ts) and the
 * advisor agent (AgentSession.#buildAdvisorRuntime).
 *
 * verbosity, stream watchdog budgets, per-provider in-flight caps, and the loop
 * guard out of `Settings`
 * per request, layering them onto whatever options the caller passed. Before
 * this helper existed, advisor turns called bare `streamSimple` while the main
 * turn went through an inline closure that read these settings — so an advisor on
 * OpenRouter never saw `providers.openrouterVariant`, breaking sticky routing
 * and OpenRouter response-cache hits across advisor calls.
 */
import {
	fitOutputTokensToContextWindow,
	refitOutputTokensAfterOverflow,
	type StreamFn,
	Tokenizer,
} from "@oh-my-pi/pi-agent-core";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type Model,
	type SimpleStreamOptions,
	streamSimple,
} from "@oh-my-pi/pi-ai";
import { openAIResponsesReplaysNativeHistory } from "@oh-my-pi/pi-ai/providers/openai-responses-state";
import { reportDiscardedAttempt } from "@oh-my-pi/pi-ai/utils/empty-completion-retry";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { serverSideFallbackModels } from "@oh-my-pi/pi-catalog/compat/server-side-fallback";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { Settings } from "../config/settings";
import { type AnthropicSlowModeLanes, anthropicSlowModeLanes } from "./anthropic-slow-mode";

import {
	cfgModelLoopGuardCheckAssistantContent,
	cfgModelLoopGuardToolCallReminder,
	cfgModelLoopGuardEnabled,
	cfgOmitThinking,
	cfgThinkingProgressUpdates,
	cfgProvidersAnthropicServerSideFallback,
	cfgProvidersAnthropicCacheKeepalive,
	cfgProvidersAnthropicSlowMode,
	cfgProvidersCacheRetention,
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

/**
 * Build a {@link StreamFn} that reads provider routing/guard settings from
 * `settings` per call and forwards to `base` (defaults to `streamSimple`).
 *
 * Caller-supplied `streamOptions` normally win. Standard Responses WS requires
 * its opt-in setting and honors either explicit false; the output cap is lowered
 * when prompt plus cap would exceed the model's context window (see
 * {@link fitOutputTokensToContextWindow}), and a request the host still rejects
 * because prompt plus cap overran its window is sent once more, before any
 * output, at the cap the host's own counts leave (see
 * {@link refitOutputTokensAfterOverflow}); every request this session drives,
 * including side turns like `/btw`, goes through here. `base` sends one provider
 * attempt and that replay is a second call to it, so a cost guard wrapped around
 * `base` admits and meters each attempt; the attempt the replay replaces is
 * reported through `onDiscardedAttempt`.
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
			Object.hasOwn(maxInFlightRequests, model.provider) ||
			openAIResponsesReplaysNativeHistory(model, streamOptions?.providerSessionState);
		const tokenizerKey = `${model.provider}\0${model.api}\0${model.id}\0${nativeHistoryReplay}`;
		let tokenizer = tokenizers.get(tokenizerKey);
		if (!tokenizer) {
			tokenizer = new Tokenizer(model, { nativeHistoryReplay });
			tokenizers.set(tokenizerKey, tokenizer);
		}
		const maxTokens = fitOutputTokensToContextWindow(model, context, streamOptions?.maxTokens, tokenizer);
		// The cap the request body carried: transports clamp `maxTokens` to the model's and their own
		// limits. Unset when an auth gateway builds the body (`transport: "pi-native"`); the refit
		// then halves the least that body could have carried.
		let sentOutputCap: number | undefined;
		const onPayload = streamOptions?.onPayload;
		const merged: SimpleStreamOptions = {
			...streamOptions,
			maxTokens,
			onPayload: async (payload, payloadModel, signal) => {
				const replacement = await onPayload?.(payload, payloadModel, signal);
				sentOutputCap = requestOutputCap(replacement === undefined ? payload : replacement);
				return replacement;
			},
			preferWebsockets: resolveWebsocketPreference(settings, model, streamOptions?.preferWebsockets),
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
			anthropicCacheKeepalive:
				streamOptions?.anthropicCacheKeepalive ?? cfgProvidersAnthropicCacheKeepalive.get(settings),
			// An off switch, not a default: the agent loop always offers its queue.
			liveSteering: cfgProvidersOpenaiLiveSteering.get(settings) ? streamOptions?.liveSteering : undefined,
			...(fallbacks !== undefined ? { fallbacks } : {}),
			...(storeResponses !== undefined ? { storeResponses } : {}),
			// A per-call worker never switches models: no fallback chain, including a
			// caller-supplied one, and Factory drops its own refusal chain.
			...(slowModeContext?.disableServerSideFallback || cfgOffline.get(settings)
				? { fallbacks: undefined, disableServerSideFallback: true }
				: {}),
			...(codexAccessPrograms !== undefined ? { codexAccessPrograms } : {}),
			...(slowModeHooks !== undefined ? { anthropicSlowMode: slowModeHooks } : {}),
		};
		// The host can count more prompt than the fit estimated and reject prompt plus cap;
		// one replay at a cap its own counts leave answers that without compaction.
		const replayWithRefittedCap = (failed: AssistantMessage) => {
			if (merged.signal?.aborted) return undefined;
			const refitted = refitOutputTokensAfterOverflow(model, maxTokens, failed, sentOutputCap);
			if (refitted === undefined) return undefined;
			logger.debug("Output cap overran the host's context window; replaying with a smaller cap", {
				provider: model.provider,
				model: model.id,
				maxTokens: refitted,
				error: failed.errorMessage,
			});
			// The rejected attempt reached the host and may be billed; the replay replaces it.
			reportDiscardedAttempt(merged, failed, "provider-error");
			return base(model, context, { ...merged, maxTokens: refitted });
		};
		const stream = base(model, context, merged);
		return stream instanceof Promise
			? stream.then(first => withOutputCapOverflowRetry(first, replayWithRefittedCap))
			: withOutputCapOverflowRetry(stream, replayWithRefittedCap);
	};
}

/**
 * Forwards `first`, except that a failure before any output for which `replay` returns a
 * stream (the same request at a smaller output cap) is replaced by that single replay. The
 * attempt's `start` stays buffered until the attempt commits, so a discarded attempt never
 * reaches the consumer; a replay refused before it is sent (the cost cap) fails the stream
 * with that refusal.
 */
function withOutputCapOverflowRetry(
	first: AssistantMessageEventStream,
	replay: (failed: AssistantMessage) => AssistantMessageEventStream | Promise<AssistantMessageEventStream> | undefined,
): AssistantMessageEventStream {
	const out = new AssistantMessageEventStream();
	out.forwardLocalWorkFrom(first);
	void (async () => {
		let source = first;
		try {
			let start: AssistantMessageEvent | undefined;
			let replacement: AssistantMessageEventStream | Promise<AssistantMessageEventStream> | undefined;
			let committed = false;
			for await (const event of first) {
				if (!committed) {
					if (event.type === "start") {
						start = event;
						continue;
					}
					committed = true;
					if (event.type === "error") {
						replacement = replay(event.error);
						if (replacement) break;
					}
					if (start) out.push(start);
				}
				out.push(event);
			}
			if (replacement) {
				source = await replacement;
				out.forwardLocalWorkFrom(source);
				for await (const event of source) out.push(event);
			} else if (!committed && start) {
				out.push(start);
			}
			if (!out.resultSettled) out.end(await source.result());
		} catch (error) {
			out.fail(error);
		} finally {
			out.forwardLocalWorkFrom(undefined);
		}
	})();
	return out;
}

/**
 * Output cap a Chat Completions, Responses or Messages request body carries; other wire
 * shapes read as unseen, and the refit falls back to the requested cap.
 */
function requestOutputCap(payload: unknown): number | undefined {
	if (!isRecord(payload)) return undefined;
	const cap = payload.max_completion_tokens ?? payload.max_output_tokens ?? payload.max_tokens;
	return typeof cap === "number" && cap > 0 ? cap : undefined;
}
