import { type NarrowContext, type } from "@oh-my-pi/omptype";
import { AXES } from "@oh-my-pi/pi-catalog/compat/axes";
import { STANDARD_EFFORTS, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import {
	MODEL_KINDS,
	MODEL_TOKENIZERS,
	type OpenAIReasoningDisableMode,
	type OpenAIReasoningFormat,
	RUNNER_API_KINDS,
	SPEECH_FORMATS,
} from "@oh-my-pi/pi-catalog/types";
import { once } from "@oh-my-pi/pi-utils";
import {
	isConfigurableFrameSize,
	MAX_CONFIGURED_FRAME_SIZE,
	MIN_CONFIGURED_FRAME_SIZE,
	SHAPE_VARIANT_NAMES,
} from "@oh-my-pi/snapcompact";
import { PROVIDER_ENDPOINT_TYPES } from "./provider-endpoint-type";

/** String vocabulary a catalog axis declares; `T` is the catalog type over that vocabulary. */
function axisValues<T extends string>(axis: string): readonly T[] {
	const values = (AXES[axis]?.values ?? []).filter((value): value is T => typeof value === "string");
	if (values.length === 0) {
		throw new Error(`catalog ${axis} axis declares no values`);
	}
	return values;
}

/**
 * Input modalities the catalog can express (`input-modalities` axis). A
 * models.yml may name others; the file normalizer drops those before this
 * schema runs, so the schema and the normalizer have to read the same list.
 */
export function supportedInputModalities(): readonly string[] {
	return axisValues("input-modalities");
}

/**
 * `compat.reasoningDisableMode` values the catalog encodes. The file normalizer
 * drops any other value before the schema runs, so both read this list.
 */
export function reasoningDisableModes(): readonly OpenAIReasoningDisableMode[] {
	return axisValues<OpenAIReasoningDisableMode>("reasoning-disable-mode");
}

/**
 * `value` with its `baseUrl` trimmed, and without the field when nothing is left. Space around a
 * URL means nothing; a trailing one reached every request as `%20` before the appended path. A
 * blank value means unset at every level: a model takes its provider's base URL, and a provider
 * that must name one fails that requirement as if the field were omitted. A value that is not a
 * string (`null` from a JavaScript extension or JSON) is unset too. models.yml applies this while it
 * parses; a runtime registration applies it to its config, its models and its extension's rows.
 */
export function withTrimmedBaseUrl<T extends { baseUrl?: string }>(value: T): T {
	const raw: unknown = value.baseUrl;
	if (raw === undefined) return value;
	const baseUrl = typeof raw === "string" ? raw.trim() : "";
	if (baseUrl) return baseUrl === raw ? value : { ...value, baseUrl };
	const { baseUrl: _blank, ...rest } = value;
	return rest as T;
}

function validateMaxContextWindow(
	value: { maxContextWindow?: number; contextWindow?: number },
	ctx: NarrowContext,
): boolean {
	if (
		value.maxContextWindow !== undefined &&
		(!Number.isSafeInteger(value.maxContextWindow) ||
			value.maxContextWindow <= 0 ||
			(value.contextWindow !== undefined && value.maxContextWindow < value.contextWindow))
	) {
		return ctx.mustBe("maxContextWindow a positive integer no smaller than contextWindow");
	}
	return true;
}

function validateImageCountBudget(value: { imageCountBudget?: number }, ctx: NarrowContext): boolean {
	if (
		value.imageCountBudget !== undefined &&
		(!Number.isSafeInteger(value.imageCountBudget) || value.imageCountBudget <= 0)
	) {
		return ctx.mustBe("imageCountBudget a positive integer");
	}
	return true;
}

export const getModelsConfigSchemaBundle = once(() => {
	const OpenRouterRoutingSchema = type({
		"only?": "string[]",
		"order?": "string[]",
	});

	const VercelGatewayRoutingSchema = type({
		"only?": "string[]",
		"order?": "string[]",
	});

	const ReasoningEffortMapSchema = type({
		"minimal?": "string",
		"low?": "string",
		"medium?": "string",
		"high?": "string",
		"xhigh?": "string",
		"max?": "string",
	});

	const OpenAICompatFields = {
		"supportsStore?": "boolean",
		"supportsDeveloperRole?": "boolean",
		"supportsMultipleSystemMessages?": "boolean",
		"supportsReasoningEffort?": "boolean",
		"reasoningEffortMap?": ReasoningEffortMapSchema,
		"maxTokensField?": '"max_completion_tokens" | "max_tokens"',
		"supportsUsageInStreaming?": "boolean",
		"requiresToolResultName?": "boolean",
		"requiresMistralToolIds?": "boolean",
		"requiresAssistantAfterToolResult?": "boolean",
		"requiresThinkingAsText?": "boolean",
		"reasoningContentField?": '"reasoning_content" | "reasoning" | "reasoning_text"',
		"requiresReasoningContentForToolCalls?": "boolean",
		"allowsSyntheticReasoningContentForToolCalls?": "boolean",
		"requiresAssistantContentForToolCalls?": "boolean",
		"supportsToolChoice?": "boolean",
		"supportsForcedToolChoice?": "boolean",
		"disableReasoningOnForcedToolChoice?": "boolean",
		"disableReasoningOnToolChoice?": "boolean",
		"disableReasoningWithTools?": "boolean",
		"thinkingFormat?": type.enumerated(...axisValues<OpenAIReasoningFormat>("thinking-format")),
		"reasoningDisableMode?": type.enumerated(...reasoningDisableModes()),
		"qwenTemplateReasoningEffort?": "boolean",
		"openRouterRouting?": OpenRouterRoutingSchema,
		"vercelGatewayRouting?": VercelGatewayRoutingSchema,
		"extraBody?": { "[string]": "unknown" },
		"cacheControlFormat?": '"anthropic"',
		"promptCacheSessionHeader?": "string",
		"sessionHeader?": "string",
		"supportsStrictMode?": "boolean",
		"toolStrictMode?": '"all_strict" | "none"',
		"streamIdleTimeoutMs?": "number >= 0",
		"streamMarkupHealingPattern?": '"kimi" | "dsml" | "qwen" | "thinking"',
		"supportsPromptCacheBreakpoints?": "boolean",
		"supportsLongPromptCacheRetention?": "boolean",
		"supportsReasoningParams?": "boolean",
		"supportsReasoningSummary?": "boolean",
		"encryptedReasoningTrace?": "boolean",
		"statefulResponses?": "boolean",
		"alwaysSendMaxTokens?": "boolean",
		"strictResponsesPairing?": "boolean",
		"supportsImageDetailOriginal?": "boolean",
		"supportsConfigurationUpdate?": "boolean",
		"supportsSteering?": "boolean",
		"uncachedInstructions?": "boolean",
		"stripImageInput?": "boolean",
		"neutralizeDeepseekSpecialTokens?": "boolean",
		// anthropic-messages compat flags (same `compat` slot, per-api interpretation)
		"supportsContextManagement?": "boolean",
		"supportsNoneToolChoice?": "boolean",
		"supportsEagerToolInputStreaming?": "boolean",
		"allowAnthropicHeaderOverrides?": "boolean",
		"requiresToolResultId?": "boolean",
		"replayUnsignedThinking?": "boolean",
		"bedrockMessagesApi?": "boolean",
		"requiresThinkingPresence?": "boolean",
	} as const;

	const OpenAICompatFieldsSchema = type(OpenAICompatFields);

	const OpenAICompatSchema = type({
		...OpenAICompatFields,
		"whenThinking?": OpenAICompatFieldsSchema,
	});

	const BedrockCompatSchema = type({
		"promptCacheMode?": '"none" | "automatic" | "explicit"',
		"supportsLongPromptCacheRetention?": "boolean",
		"promptCacheMinimumTokens?": "number >= 0",
		"promptCacheMaximumCheckpoints?": "number >= 0",
		"supportsThinkingBindingControls?": "boolean",
	});

	// Provider-level overrides can target bundled models whose API is not repeated
	// in models.yml, so preserve the sparse compat shape for each supported API.
	const ApiCompatSchema = OpenAICompatSchema.and(BedrockCompatSchema);

	const ApiSchema = type(
		'"openai-completions" | "openai-responses" | "openai-codex-responses" | "azure-openai-responses" | "anthropic-messages" | "bedrock-converse-stream" | "google-generative-ai" | "google-vertex" | "openrouter-decisions" | "openai-decisions" | "google-decisions" | "workers-ai-systemone" | "liquid-systemone" | "nace-systemone" | "subq-systemone" | "stencil-systemone" | "typesafe"',
	);

	// Models may also name a runner API (web search is built in). `validateProviderConfiguration`
	// checks that `kind` matches the api's kind. `search` is left out with `web-search`: no api
	// a models.yml entry can name serves it.
	const ModelApiSchema = ApiSchema.or(
		type.enumerated(...Object.keys(RUNNER_API_KINDS).filter(api => api !== "web-search")),
	);
	const ModelKindSchema = type.enumerated(...MODEL_KINDS.filter(kind => kind !== "search"));
	const SpeechFormatsSchema = type.enumerated(...SPEECH_FORMATS).array();
	const ModelInputSchema = type.enumerated(...supportedInputModalities()).array();

	// A model may explicitly advertise persistent, but a range or default cannot opt the user in.
	const StandardEffortSchema = type.enumerated(...STANDARD_EFFORTS);
	const EffortSchema = type.enumerated(...THINKING_EFFORTS);

	const ThinkingControlModeSchema = type(
		'"effort" | "budget" | "google-level" | "anthropic-adaptive" | "anthropic-budget-effort"',
	);

	/**
	 * Accepts the canonical `efforts` vocabulary plus the legacy
	 * `minLevel`/`maxLevel`/`levels` range shape, normalizing both to
	 * `ThinkingConfig` (ordered `efforts`, never empty). Precedence mirrors the
	 * old runtime: explicit `levels` beat the min..max range; `efforts` beats both.
	 */
	const ModelThinkingSchema = type({
		mode: ThinkingControlModeSchema,
		"efforts?": EffortSchema.array(),
		"defaultLevel?": StandardEffortSchema,
		"effortMap?": ReasoningEffortMapSchema,
		"supportsDisplay?": "boolean",
		"requiresEffort?": "boolean",
		// Legacy range vocabulary (pre-efforts configs).
		"minLevel?": StandardEffortSchema,
		"maxLevel?": StandardEffortSchema,
		"levels?": EffortSchema.array(),
	})
		.narrow(
			(value, ctx) =>
				value.efforts !== undefined ||
				value.levels !== undefined ||
				(value.minLevel !== undefined && value.maxLevel !== undefined) ||
				ctx.mustBe("thinking with `efforts` (or legacy `levels`/`minLevel`+`maxLevel`)"),
		)
		.pipe((value: any) => {
			let resolved = value.efforts ?? value.levels;
			if (!resolved) {
				const minIndex = STANDARD_EFFORTS.indexOf(value.minLevel!);
				const maxIndex = STANDARD_EFFORTS.indexOf(value.maxLevel!);
				resolved = STANDARD_EFFORTS.slice(minIndex, Math.max(minIndex, maxIndex) + 1);
			}
			return {
				mode: value.mode,
				efforts: resolved,
				...(value.defaultLevel !== undefined && { defaultLevel: value.defaultLevel }),
				...(value.effortMap !== undefined && { effortMap: value.effortMap }),
				...(value.supportsDisplay !== undefined && { supportsDisplay: value.supportsDisplay }),
				...(value.requiresEffort !== undefined && { requiresEffort: value.requiresEffort }),
			};
		});

	const ModelTokenizerSchema = type.enumerated(...MODEL_TOKENIZERS);

	const SnapcompactShapeSchema = type({
		variant: type.enumerated(...SHAPE_VARIANT_NAMES),
		"frameSize?": "number",
	}).narrow(
		(value, ctx) =>
			value.frameSize === undefined ||
			isConfigurableFrameSize(value.frameSize) ||
			ctx.mustBe(
				`snapcompactShape.frameSize an integer from ${MIN_CONFIGURED_FRAME_SIZE} to ${MAX_CONFIGURED_FRAME_SIZE}`,
			),
	);

	const RemoteCompactionSchema = type({
		"enabled?": "boolean",
		"api?": ApiSchema,
		"endpoint?": "string",
		"model?": "string",
		"v2StreamingEnabled?": "boolean",
		"v2Endpoint?": "string",
		"streamingEndpoint?": "string",
	}).narrow((value, ctx) => {
		if (value.endpoint !== undefined && typeof value.endpoint === "string" && value.endpoint.length === 0) {
			return ctx.mustBe("remoteCompaction.endpoint a non-empty string");
		}
		if (value.model !== undefined && typeof value.model === "string" && value.model.length === 0) {
			return ctx.mustBe("remoteCompaction.model a non-empty string");
		}
		if (value.v2Endpoint !== undefined && typeof value.v2Endpoint === "string" && value.v2Endpoint.length === 0) {
			return ctx.mustBe("remoteCompaction.v2Endpoint a non-empty string");
		}
		if (
			value.streamingEndpoint !== undefined &&
			typeof value.streamingEndpoint === "string" &&
			value.streamingEndpoint.length === 0
		) {
			return ctx.mustBe("remoteCompaction.streamingEndpoint a non-empty string");
		}
		return true;
	});

	const ModelDefinitionSchema = type({
		id: "string",
		"name?": "string",
		"api?": ModelApiSchema,
		"kind?": ModelKindSchema,
		"baseUrl?": "string",
		"reasoning?": "boolean",
		"thinking?": ModelThinkingSchema,
		"input?": ModelInputSchema,
		"imageInputDecoder?": '"stb"',
		"imageCountBudget?": "number",
		"snapcompactShape?": SnapcompactShapeSchema,
		"tokenizer?": ModelTokenizerSchema,
		"supportsTools?": "boolean",
		"cost?": {
			input: "number",
			output: "number",
			cacheRead: "number",
			cacheWrite: "number",
		},
		"promptCache?": {
			"short?": "number",
			"long?": "number",
		},
		"premiumMultiplier?": "number",
		"voice?": "string",
		"speechFormats?": SpeechFormatsSchema,
		"contextWindow?": "number",
		"maxContextWindow?": "number",
		"maxTokens?": "number",
		"omitMaxOutputTokens?": "boolean",
		"preferWebsockets?": "boolean",
		"headers?": { "[string]": "string" },
		"compat?": ApiCompatSchema,
		"contextPromotionTarget?": "string",
		"compactionModel?": "string",
		"remoteCompaction?": RemoteCompactionSchema,
	})
		.narrow((value, ctx) => {
			// Enforce id non-empty
			if (typeof value.id === "string" && value.id.length === 0) {
				return ctx.mustBe("id a non-empty string");
			}
			if (value.name !== undefined && typeof value.name === "string" && value.name.length === 0) {
				return ctx.mustBe("name a non-empty string");
			}
			if (
				value.contextPromotionTarget !== undefined &&
				typeof value.contextPromotionTarget === "string" &&
				value.contextPromotionTarget.length === 0
			) {
				return ctx.mustBe("contextPromotionTarget a non-empty string");
			}
			if (
				value.compactionModel !== undefined &&
				typeof value.compactionModel === "string" &&
				value.compactionModel.length === 0
			) {
				return ctx.mustBe("compactionModel a non-empty string");
			}
			return validateImageCountBudget(value, ctx) && validateMaxContextWindow(value, ctx);
		})
		.pipe(withTrimmedBaseUrl);

	const ModelOverrideSchema = type({
		"name?": "string",
		"api?": ModelApiSchema,
		"kind?": ModelKindSchema,
		"reasoning?": "boolean",
		"thinking?": ModelThinkingSchema,
		"input?": ModelInputSchema,
		"imageInputDecoder?": '"stb"',
		"imageCountBudget?": "number",
		"snapcompactShape?": SnapcompactShapeSchema,
		"tokenizer?": ModelTokenizerSchema,
		"supportsTools?": "boolean",
		"cost?": {
			"input?": "number",
			"output?": "number",
			"cacheRead?": "number",
			"cacheWrite?": "number",
		},
		"promptCache?": {
			"short?": "number",
			"long?": "number",
		},
		"premiumMultiplier?": "number",
		"voice?": "string",
		"speechFormats?": SpeechFormatsSchema,
		"contextWindow?": "number",
		"maxContextWindow?": "number",
		"maxTokens?": "number",
		"omitMaxOutputTokens?": "boolean",
		"preferWebsockets?": "boolean",
		"headers?": { "[string]": "string" },
		"compat?": ApiCompatSchema,
		"contextPromotionTarget?": "string",
		"compactionModel?": "string",
		"remoteCompaction?": RemoteCompactionSchema,
	}).narrow((value, ctx) => {
		if (value.name !== undefined && typeof value.name === "string" && value.name.length === 0) {
			return ctx.mustBe("name a non-empty string");
		}
		if (
			value.contextPromotionTarget !== undefined &&
			typeof value.contextPromotionTarget === "string" &&
			value.contextPromotionTarget.length === 0
		) {
			return ctx.mustBe("contextPromotionTarget a non-empty string");
		}
		if (
			value.compactionModel !== undefined &&
			typeof value.compactionModel === "string" &&
			value.compactionModel.length === 0
		) {
			return ctx.mustBe("compactionModel a non-empty string");
		}
		return validateImageCountBudget(value, ctx) && validateMaxContextWindow(value, ctx);
	});

	const ProviderDiscoverySchema = type({
		type: '"ollama" | "llama.cpp" | "lm-studio" | "openai-models-list" | "proxy" | "litellm" | "openrouter" | "apple-foundation-models"',
		"timeoutMs?": "number",
		/**
		 * Defaults to `true`. Set `false` to fetch the model list from
		 * `{baseUrl}/models` without injecting `/v1` — for gateways that root
		 * their OpenAI-compatible surface at a versioned path (e.g.
		 * `https://api.opper.ai/v3/compat`) where the forced `/v1/models`
		 * returns a different, smaller model list.
		 */
		"injectV1?": "boolean",
		/**
		 * Defaults to `true`. Set `false` to ignore the reasoning ladder a
		 * `/v1/models` row advertises and build each model's thinking surface from
		 * the bundled catalog reference alone — for endpoints whose advertised
		 * levels do not match what the route actually accepts.
		 *
		 * Only the discovery types that read `/v1/models` rows accept it. LiteLLM
		 * is rejected rather than accepted-and-ignored: its authoritative
		 * reasoning metadata comes from `/model_group/info`, so the flag would
		 * apply only on the `/v1/models` fallback and silently do nothing the rest
		 * of the time.
		 */
		"advertisedReasoning?": "boolean",
	}).narrow((value, ctx) => {
		if (value.injectV1 !== undefined && value.type !== "openai-models-list") {
			return ctx.mustBe("injectV1 only on openai-models-list discovery");
		}
		if (
			value.advertisedReasoning !== undefined &&
			value.type !== "openai-models-list" &&
			value.type !== "lm-studio" &&
			value.type !== "proxy"
		) {
			return ctx.mustBe("advertisedReasoning only on discovery that reads /v1/models rows");
		}
		if (
			value.timeoutMs !== undefined &&
			(typeof value.timeoutMs !== "number" || value.timeoutMs <= 0 || !Number.isFinite(value.timeoutMs))
		) {
			return ctx.mustBe("timeoutMs a positive finite number");
		}
		return true;
	});

	const ProviderAuthSchema = type('"apiKey" | "none" | "oauth"');

	const ProviderConfigSchema = type({
		/**
		 * Serving engine or gateway behind this provider (a catalog provider id).
		 * Its models resolve that provider's catalog rules under this provider's
		 * name; `api` defaults to `openai-completions`.
		 */
		"type?": type.enumerated(...PROVIDER_ENDPOINT_TYPES),
		"baseUrl?": "string",
		"apiKey?": "string",
		"api?": ApiSchema,
		"headers?": { "[string]": "string" },
		"compat?": ApiCompatSchema,
		"remoteCompaction?": RemoteCompactionSchema,
		"authHeader?": "boolean",
		"auth?": ProviderAuthSchema,
		"discovery?": ProviderDiscoverySchema,
		"models?": ModelDefinitionSchema.array(),
		"modelOverrides?": { "[string]": ModelOverrideSchema },
		"disableStrictTools?": "boolean",
		/**
		 * Amazon Bedrock Guardrail id or ARN attached to every Converse request under
		 * this provider. Required by accounts that gate `bedrock:InvokeModel*` on the
		 * `bedrock:GuardrailIdentifier` condition key.
		 */
		"guardrailIdentifier?": "string",
		/** Bedrock guardrail version (defaults to `"DRAFT"` when a guardrail is set). */
		"guardrailVersion?": "string",
		/** Bedrock guardrail trace verbosity. */
		"guardrailTrace?": '"enabled" | "disabled" | "enabled_full"',
		/**
		 * Bedrock invocation-log tags attached to every Converse request under this
		 * provider (max 16 entries; keys/values limited to `[a-zA-Z0-9\s:_@$#=/+,-.]`).
		 */
		"requestMetadata?": { "[string]": "string" },
		/**
		 * Streaming transport override. When set to `"pi-native"`, omp dispatches
		 * every model under this provider via the auth-gateway's
		 * `POST /v1/pi/stream` endpoint instead of the per-provider SDK. The
		 * provider's `baseUrl` must point at a compatible `omp auth-gateway`
		 * and `apiKey` must carry the gateway bearer. The provider's model list
		 * comes from the gateway's `GET /v1/pi/models`.
		 */
		"transport?": '"pi-native"',
		/**
		 * The `baseUrl` is a LiteLLM model gateway (`"litellm"`), for the built-in
		 * `anthropic`, `openai` and `google` providers only. The provider then offers
		 * the chat models that gateway lists for it, by each entry's own `mode`, and
		 * asks for that list with the configured `apiKey`.
		 */
		"gateway?": '"litellm"',
	})
		.narrow((value, ctx) => {
			if (value.apiKey !== undefined && typeof value.apiKey === "string" && value.apiKey.length === 0) {
				return ctx.mustBe("apiKey a non-empty string");
			}
			return true;
		})
		.pipe(withTrimmedBaseUrl);

	const ModelsConfigSchema = type({
		"providers?": { "[string]": ProviderConfigSchema },
		/**
		 * Provider marks in Tern's pickers, by provider id: an icon name (`cpu`,
		 * `provider:openai` for another provider's logo) or a path to a picture
		 * (`.png`, `.jpg`, `.ico`, …). Kept out of `providers` so a build that
		 * predates it, which rejects a provider entry holding nothing it knows,
		 * still loads the file.
		 */
		"providerIcons?": { "[string]": "string" },
		/**
		 * Images one request may carry when no catalog rule and no model entry's
		 * `imageCountBudget` names the host: a positive integer, or `"off"` to send
		 * every image and let the endpoint enforce its own limit. Default 5.
		 */
		"fallbackImageCountBudget?": '"off" | number',
	}).narrow((value, ctx) => {
		const budget = value.fallbackImageCountBudget;
		if (typeof budget === "number" && (!Number.isSafeInteger(budget) || budget <= 0)) {
			return ctx.mustBe('fallbackImageCountBudget a positive integer or "off"');
		}
		return true;
	});

	return {
		ApiCompatSchema,
		OpenAICompatSchema,
		ModelOverrideSchema,
		ProviderDiscoverySchema,
		ProviderAuthSchema,
		ModelsConfigSchema,
	};
});

export const getModelsConfigSchema = () => getModelsConfigSchemaBundle().ModelsConfigSchema;
