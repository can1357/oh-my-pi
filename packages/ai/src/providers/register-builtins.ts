/**
 * First-use provider loading with shared stream error, cancellation, and timeout handling.
 */

import type { CompatOf } from "@oh-my-pi/pi-catalog/types";
import * as AIError from "../error";
import type { Api, AssistantMessage, AssistantMessageEvent, Context, Model, OptionsForApi } from "../types";
import { type AbortSourceTracker, createAbortSourceTracker } from "../utils/abort";
import { AssistantMessageEventStream as EventStreamImpl } from "../utils/event-stream";
import {
	getOpenAIStreamFirstEventTimeoutMs,
	getOpenAIStreamIdleTimeoutMs,
	getStreamFirstEventTimeoutMs,
	getStreamIdleTimeoutMs,
	iterateWithIdleTimeout,
} from "../utils/idle-iterator";
import type * as BedrockProvider from "./amazon-bedrock";
import type * as CursorProvider from "./cursor";

type ProviderStream<TApi extends Api> = (
	model: Model<TApi>,
	context: Context,
	options: OptionsForApi<TApi>,
) => AsyncIterable<AssistantMessageEvent>;

let cursorStreamOverride: typeof CursorProvider.streamCursor | undefined;
let bedrockStreamOverride: typeof BedrockProvider.streamBedrock | undefined;

/** Install a host-supplied Bedrock transport in place of the built-in provider. */
export function setBedrockProviderModule(module: Pick<typeof BedrockProvider, "streamBedrock">): void {
	bedrockStreamOverride = module.streamBedrock;
}

/** Install a host-supplied Cursor transport in place of the built-in provider. */
export function setCursorProviderModule(module: Pick<typeof CursorProvider, "streamCursor">): void {
	cursorStreamOverride = module.streamCursor;
}

// ---------------------------------------------------------------------------
// Stream forwarding / error helpers
// ---------------------------------------------------------------------------

const STREAM_IDLE_TIMEOUT_ERROR = "Provider stream stalled while waiting for the next event";
const STREAM_FIRST_EVENT_TIMEOUT_ERROR = "Provider stream timed out while waiting for the first event";

function hasFinalResult(
	source: AsyncIterable<AssistantMessageEvent>,
): source is AsyncIterable<AssistantMessageEvent> & { result(): Promise<AssistantMessage> } {
	return typeof (source as { result?: unknown }).result === "function";
}

function providerErrorFromSettledMessage(message: AssistantMessage): unknown {
	if (!message || typeof message !== "object") return undefined;
	if (message.stopReason !== "error" && message.stopReason !== "aborted") return undefined;
	// The provider's verdict travels with its status: a classification it already reached (a spent
	// retry budget, an exhausted quota) must outrank the cancellation exactly as its terminal status does.
	return {
		status: AIError.statusFromAssistantError(message, { rawId: true, skipAbortedMessage: true }),
		errorId: message.errorId,
	};
}

/**
 * Inspect an already-settled `source.result()` without waiting on a still-running
 * provider. When the watchdog aborts iteration on a caller cancel, this preserves
 * the failure the provider already published while letting a hung stream settle
 * immediately.
 */
async function peekSettledProviderError(source: AsyncIterable<AssistantMessageEvent>): Promise<unknown> {
	let resultPromise: Promise<AssistantMessage>;
	try {
		if (!hasFinalResult(source)) return undefined;
		resultPromise = Promise.resolve(source.result());
	} catch (reason) {
		return reason;
	}
	void resultPromise.catch(() => {});
	const settled = await Promise.race([
		resultPromise.then(
			value => ({ state: "fulfilled" as const, value }),
			reason => ({ state: "rejected" as const, reason }),
		),
		Promise.resolve().then(() => ({ state: "pending" as const })),
	]);
	if (settled.state === "rejected") return settled.reason;
	if (settled.state === "fulfilled") {
		try {
			return providerErrorFromSettledMessage(settled.value);
		} catch (reason) {
			return reason;
		}
	}
	return undefined;
}

/**
 * floor used when neither caller option nor env var pins a value. Generic env
 * vars (`PI_STREAM_FIRST_EVENT_TIMEOUT_MS`, `PI_STREAM_IDLE_TIMEOUT_MS`) still
 * take precedence unless a provider opts into OpenAI-family idle flooring for
 * local backends that users historically tuned with `PI_OPENAI_STREAM_IDLE_TIMEOUT_MS`.
 */
interface StreamLimits {
	defaultFirstEventTimeoutMs?: number;
	defaultIdleTimeoutMs?: number;
	/**
	 * The provider implementation already wraps its upstream transport with
	 * stream timeouts. Keep the shared watchdog from racing it with generic errors.
	 */
	providerHandlesStreamTimeouts?: boolean;
	/**
	 * Apply OpenAI-family idle timeout precedence in the shared wrapper. Used by
	 * local backends whose users historically tune slow prompt-processing gaps
	 * with `PI_OPENAI_STREAM_IDLE_TIMEOUT_MS`.
	 */
	openAIIdleEnvFloorsFirstEvent?: boolean;
}

/**
 * Gemini Interactions: a signature-only thought step can be the only event for
 * minutes, but a stream Google answered and then held open on keep-alive
 * comments alone (which are not events) has gone on for Google's whole 3600 s
 * deadline. Both watchdogs fail a stream silent for 5 minutes as a retryable
 * stall. Env and caller overrides still win.
 */
const GOOGLE_INTERACTIONS_STREAM_LIMITS: StreamLimits = {
	defaultFirstEventTimeoutMs: 300_000,
	defaultIdleTimeoutMs: 300_000,
};

const PROVIDER_HANDLED_STREAM_TIMEOUTS: StreamLimits = {
	providerHandlesStreamTimeouts: true,
};

const OPENAI_IDLE_FLOORED_STREAM_LIMITS: StreamLimits = {
	openAIIdleEnvFloorsFirstEvent: true,
};

function forwardStream<TApi extends Api>(
	target: EventStreamImpl,
	source: AsyncIterable<AssistantMessageEvent>,
	model: Model<TApi>,
	options: OptionsForApi<TApi>,
	abortTracker: AbortSourceTracker,
	limits?: StreamLimits,
): void {
	(async () => {
		let abortedByWatchdog = false;
		// A caller-declared stall fails the request like an idle timeout: abort the
		// provider locally and stop awaiting it (the iterator races `requestSignal`).
		const stallSignal = options.stallSignal;
		const onStall = () => abortTracker.abortLocally(new AIError.StreamTimeoutError(STREAM_IDLE_TIMEOUT_ERROR));
		if (stallSignal?.aborted) onStall();
		else stallSignal?.addEventListener("abort", onStall, { once: true });
		try {
			const providerHandlesStreamTimeouts = limits?.providerHandlesStreamTimeouts === true;
			// Per-model catalog compat can widen the fallback watchdog for hosts
			// with no keepalive events (e.g. Bedrock reasoning models that go
			// quiet for minutes mid-thinking, issue #4758). Caller options and
			// env overrides still take precedence over the compat fallback. The
			// annotated local up-casts the generic CompatOf<TApi> by assignment,
			// so any compat shape redeclaring `streamIdleTimeoutMs` with another
			// type is a compile error here.
			const compat: CompatOf<Api> | undefined = model.compat;
			const compatIdleTimeoutMs =
				compat !== undefined && "streamIdleTimeoutMs" in compat ? compat.streamIdleTimeoutMs : undefined;
			const idleTimeoutFallbackMs = compatIdleTimeoutMs ?? limits?.defaultIdleTimeoutMs;
			const idleTimeoutMs = providerHandlesStreamTimeouts
				? undefined
				: (options.streamIdleTimeoutMs ??
					(limits?.openAIIdleEnvFloorsFirstEvent
						? getOpenAIStreamIdleTimeoutMs(idleTimeoutFallbackMs)
						: getStreamIdleTimeoutMs(idleTimeoutFallbackMs)));
			const firstItemTimeoutMs = providerHandlesStreamTimeouts
				? 0
				: (options.streamFirstEventTimeoutMs ??
					(limits?.openAIIdleEnvFloorsFirstEvent
						? getOpenAIStreamFirstEventTimeoutMs(idleTimeoutMs, limits.defaultFirstEventTimeoutMs)
						: getStreamFirstEventTimeoutMs(idleTimeoutMs, limits?.defaultFirstEventTimeoutMs)));
			// Providers with a server-driven local tool bridge (e.g. the Cursor
			// exec channel) mark their stream busy while a local tool runs; the
			// watchdog must not read that silence as a provider stall (#4593).
			const localWorkSource = source instanceof EventStreamImpl ? source : undefined;
			const watchedSource = iterateWithIdleTimeout(source, {
				idleTimeoutMs,
				firstItemTimeoutMs,
				errorMessage: STREAM_IDLE_TIMEOUT_ERROR,
				firstItemErrorMessage: STREAM_FIRST_EVENT_TIMEOUT_ERROR,
				onIdle: () => abortTracker.abortLocally(new AIError.StreamTimeoutError(STREAM_IDLE_TIMEOUT_ERROR)),
				onFirstItemTimeout: () =>
					abortTracker.abortLocally(new AIError.StreamTimeoutError(STREAM_FIRST_EVENT_TIMEOUT_ERROR)),
				onAbort: () => {
					// A caller cancel stops the wrapper before the provider's own error settles:
					// read what the provider already published. A local stall or watchdog abort
					// throws its own timeout error here, which stays the surfaced error.
					abortedByWatchdog = abortTracker.wasCallerAbort();
				},
				abortSignal: abortTracker.requestSignal,
				// The synthetic `start` event is yielded immediately by every provider before
				// the upstream model has emitted any tokens. Treating it as the first "real"
				// item would flip the watchdog from `firstItemTimeoutMs` to the much shorter
				// `idleTimeoutMs` while we're still legitimately waiting on the model's
				// first response (slow first-token from reasoning models, cold proxies, etc.).
				isProgressItem: event => (event as AssistantMessageEvent).type !== "start",
				localWork: localWorkSource,
			});

			for await (const event of watchedSource) {
				target.push(event);
			}
			if (hasFinalResult(source)) {
				target.end(await source.result());
			} else {
				target.end();
			}
		} catch (error) {
			const providerError = abortedByWatchdog ? await peekSettledProviderError(source) : error;
			const message = await createProviderStreamError(model, providerError, abortTracker);
			target.push({ type: "error", reason: message.stopReason, error: message });
			target.end(message);
		} finally {
			stallSignal?.removeEventListener("abort", onStall);
		}
	})();
}

async function createProviderStreamError<TApi extends Api>(
	model: Model<TApi>,
	error: unknown,
	abortTracker: AbortSourceTracker,
): Promise<AssistantMessage & { stopReason: "aborted" | "error" }> {
	const finalized = await AIError.finalize(error, {
		api: model.api,
		provider: model.provider,
		model: model.id,
		abortTracker,
	});
	return {
		role: "assistant",
		content: [],
		api: model.api,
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
		stopReason: finalized.stopReason,
		errorStatus: finalized.status,
		errorId: finalized.id || undefined,
		errorMessage: finalized.message,
		timestamp: Date.now(),
	};
}

// ---------------------------------------------------------------------------
// Provider stream wrapper
// ---------------------------------------------------------------------------

/**
 * Wraps a provider stream whose module loads on first call.
 *
 * `load` MUST call `import` with a string literal: `Bun.build` bundles only
 * literal specifiers, so a forwarded module name fails in compiled binaries.
 * A failed load or a throwing provider surfaces as the stream's `error` event.
 */
function createLazyProviderStream<TModule, TApi extends Api>(
	load: () => Promise<TModule>,
	pick: (mod: TModule) => ProviderStream<TApi>,
	limits?: StreamLimits,
): (model: Model<TApi>, context: Context, options: OptionsForApi<TApi>) => EventStreamImpl {
	return (model, context, options) => {
		const outer = new EventStreamImpl();
		const { signal: callerSignal, ...streamOptions } = options ?? {};
		const abortTracker = createAbortSourceTracker(callerSignal);
		const providerOptions: OptionsForApi<TApi> = { ...streamOptions, signal: abortTracker.requestSignal };

		load()
			.then(mod => {
				const inner = pick(mod)(model, context, providerOptions);
				forwardStream(outer, inner, model, streamOptions, abortTracker, limits);
			})
			.catch(async error => {
				const message = await createProviderStreamError(model, error, abortTracker);
				outer.push({ type: "error", reason: message.stopReason, error: message });
				outer.end(message);
			});

		return outer;
	};
}

/** Stream Anthropic responses with provider-owned timeout handling. */
export const streamAnthropic = createLazyProviderStream(
	() => import("./anthropic"),
	mod => mod.streamAnthropic,
	PROVIDER_HANDLED_STREAM_TIMEOUTS,
);

/** Stream Azure Responses with provider-owned timeout handling. */
export const streamAzureOpenAIResponses = createLazyProviderStream(
	() => import("./azure-openai-responses"),
	mod => mod.streamAzureOpenAIResponses,
	PROVIDER_HANDLED_STREAM_TIMEOUTS,
);

/** Stream Google's direct API through the shared watchdog. */
export const streamGoogle = createLazyProviderStream(
	() => import("./google"),
	mod => mod.streamGoogle,
);

/** Stream Gemini Interactions (per-user quota) through the shared watchdog. */
export const streamGoogleInteractions = createLazyProviderStream(
	() => import("./google-interactions"),
	mod => mod.streamGoogleInteractions,
	GOOGLE_INTERACTIONS_STREAM_LIMITS,
);

/** Stream the Vertex API through the shared watchdog. */
export const streamGoogleVertex = createLazyProviderStream(
	() => import("./google-vertex"),
	mod => mod.streamGoogleVertex,
);

/**
 * Stream Kiro with provider-owned timeout handling. Loaded on first use like
 * every other built-in provider in this table (see `createLazyProviderStream`):
 * a static import would pull the Kiro transport into every process's startup.
 */
export const streamKiro = createLazyProviderStream(
	() => import("./kiro/stream"),
	(mod): ProviderStream<"kiro-api"> => mod.streamKiro,
	PROVIDER_HANDLED_STREAM_TIMEOUTS,
);

/** Stream Codex with provider-owned timeout handling. */
export const streamOpenAICodexResponses = createLazyProviderStream(
	() => import("./openai-codex-responses"),
	mod => mod.streamOpenAICodexResponses,
	PROVIDER_HANDLED_STREAM_TIMEOUTS,
);

/** Stream Chat Completions with provider-owned timeout handling. */
export const streamOpenAICompletions = createLazyProviderStream(
	() => import("./openai-completions"),
	mod => mod.streamOpenAICompletions,
	PROVIDER_HANDLED_STREAM_TIMEOUTS,
);

/** Stream Responses with provider-owned timeout handling. */
export const streamOpenAIResponses = createLazyProviderStream(
	() => import("./openai-responses"),
	mod => mod.streamOpenAIResponses,
	PROVIDER_HANDLED_STREAM_TIMEOUTS,
);

/** Stream through the host Cursor transport when installed, otherwise the built-in transport. */
export const streamCursor = createLazyProviderStream(
	() => import("./cursor"),
	(builtin): ProviderStream<"cursor-agent"> =>
		(model, context, options) =>
			(cursorStreamOverride ?? builtin.streamCursor)(model, context, options),
);

/** Stream Devin through the shared watchdog. */
export const streamDevin = createLazyProviderStream(
	() => import("./devin"),
	mod => mod.streamDevin,
);

/** Stream the Antigravity CLI (`agy acp`) through the shared watchdog. */
export const streamAntigravityCli = createLazyProviderStream(
	() => import("./antigravity-cli"),
	mod => mod.streamAntigravityCli,
);

/** Stream Apple's on-device Foundation Model through the shared watchdog. */
export const streamAppleFoundationModels = createLazyProviderStream(
	() => import("./apple-foundation-models"),
	mod => mod.streamAppleFoundationModels,
);

/** Stream Ollama with OpenAI-compatible idle timeout precedence. */
export const streamOllama = createLazyProviderStream(
	() => import("./ollama"),
	mod => mod.streamOllama,
	OPENAI_IDLE_FLOORED_STREAM_LIMITS,
);

/** Stream through the host Bedrock transport when installed, otherwise the built-in transport. */
export const streamBedrock = createLazyProviderStream(
	() => import("./amazon-bedrock"),
	(builtin): ProviderStream<"bedrock-converse-stream"> =>
		(model, context, options) =>
			(bedrockStreamOverride ?? builtin.streamBedrock)(model, context, options),
);
