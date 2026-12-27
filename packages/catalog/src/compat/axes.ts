/**
 * The closed compat-axis vocabulary: every KDL cascade directive, the resolved
 * camelCase field it assigns, its value shape, and — for wire axes — the
 * compat records it applies to.
 *
 * Single source of truth shared by the compile-time rule compiler
 * (`scripts/compat-compiler`) and the runtime engine (`./resolve`). The
 * compiler rejects any directive absent from this table; the runtime assigns
 * a wire axis onto a model's compat record only when the model's API maps to
 * one of the axis's declared records.
 */
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { STANDARD_EFFORTS, type StandardEffort, THINKING_EFFORTS } from "../effort";
import { INPUT_MODALITIES, MODEL_KINDS, SAMPLING_PARAMETER_NAMES, type ThinkingControlMode } from "../types";

/** Value shape a directive accepts (see `rules/README.md`). */
export type AxisShape = "scalar" | "array" | "object";

/** Axis namespace: request-wire compat, thinking control surface, or catalog metadata. */
export type AxisSet = "wire" | "thinking" | "catalog";

/** Resolved compat record families a wire axis may be assigned onto. */
export type CompatRecordName =
	| "openai"
	| "openai-responses"
	| "anthropic"
	| "bedrock"
	| "devin"
	| "google"
	| "google-interactions"
	| "ollama";

/** One axis definition: resolved key, namespace, shape, and applicability. */
export interface AxisDef {
	/** Resolved camelCase field the directive assigns. */
	key: string;
	set: AxisSet;
	shape: AxisShape;
	/** Wire axes only: records this key exists on. */
	records?: readonly CompatRecordName[];
	/** Closed value vocabulary for scalars / arrays (strings, and booleans on flag axes). */
	values?: readonly (string | boolean)[];
	/**
	 * Object axes only: payload child names are literal wire JSON keys copied
	 * verbatim (`extra-body`). Default object payloads author kebab-case names
	 * that compile to camelCase resolved keys.
	 */
	verbatimKeys?: true;
	/** Array axes only: a bare directive assigns an empty list (an explicit "none"). */
	emptyArray?: true;
}

const OAI = ["openai", "openai-responses"] as const;

/** Only ordinary depths participate in taxonomy collapse and routing. */
export const EFFORT_TIERS: readonly string[] = [...STANDARD_EFFORTS, "off"];

/**
 * How hard agent prompts push subagent delegation for a model lineage
 * (`delegation-bias` axis). `eager` actively pushes fan-out. `balanced`, the
 * unassigned default, neither pushes nor restricts fan-out beyond a light
 * nudge to explore unfamiliar code with a scout. `restrained` keeps fan-out
 * for genuinely parallel slices but forbids reflexive scouts and single-agent
 * babysitting. `gated` forbids subagents unless the user or a skill asks.
 */
export const DELEGATION_BIASES = ["eager", "balanced", "restrained", "gated"] as const;
const THINKING_MODES = [
	"effort",
	"budget",
	"google-level",
	"anthropic-adaptive",
	"anthropic-budget-effort",
] as const satisfies readonly ThinkingControlMode[];

/** Narrow a KDL string to a routable effort tier. */
export function isEffortTier(value: string): value is StandardEffort | "off" {
	return EFFORT_TIERS.includes(value);
}

/** Narrow a KDL string to a thinking control mode. */
export function isThinkingMode(value: string): value is ThinkingControlMode {
	return (THINKING_MODES as readonly string[]).includes(value);
}

function wire(
	key: string,
	records: readonly CompatRecordName[],
	shape: AxisShape = "scalar",
	values?: readonly string[],
): AxisDef {
	return { key, set: "wire", shape, records, values };
}

/**
 * KDL directive → axis definition. Keys are the kebab-case directive
 * spellings accepted inside `classes/*.kdl` and `providers/*.kdl` rule
 * blocks.
 */
export const AXES: Readonly<Record<string, AxisDef>> = {
	// ── wire: OpenAI-compatible surfaces (chat completions + Responses) ──
	"allows-synthetic-reasoning-content-for-tool-calls": wire("allowsSyntheticReasoningContentForToolCalls", OAI),
	"always-send-max-tokens": wire("alwaysSendMaxTokens", OAI),
	"cache-control-format": wire("cacheControlFormat", OAI, "scalar", ["anthropic"]),
	"clamp-output-to-model-max": wire("clampOutputToModelMax", OAI),
	"disable-reasoning-on-forced-tool-choice": wire("disableReasoningOnForcedToolChoice", OAI),
	"disable-reasoning-on-tool-choice": wire("disableReasoningOnToolChoice", OAI),
	"disable-reasoning-with-tools": wire("disableReasoningWithTools", ["openai"]),
	"dose-presets": { ...wire("dosePresets", ["openai"], "object"), verbatimKeys: true },
	"drop-thinking-when-reasoning-effort": wire("dropThinkingWhenReasoningEffort", ["openai"]),
	"empty-length-finish-is-context-error": wire("emptyLengthFinishIsContextError", OAI),
	"extra-body": { ...wire("extraBody", ["openai"], "object"), verbatimKeys: true },
	"filter-reasoning-history": wire("filterReasoningHistory", OAI),
	"include-encrypted-reasoning": wire("includeEncryptedReasoning", OAI),
	"kimi-api-format": wire("kimiApiFormat", ["openai"], "scalar", ["openai", "anthropic"]),
	"kimi-code-endpoint": {
		key: "kimiCodeEndpoint",
		set: "catalog",
		shape: "scalar",
		values: [true, false],
	},
	"max-tokens-field": wire("maxTokensField", ["openai"], "scalar", ["max_completion_tokens", "max_tokens"]),
	"mistral-reasoning-content-parts": wire("mistralReasoningContentParts", ["openai"]),
	"native-kimi-k3-reasoning": wire("nativeKimiK3Reasoning", ["openai"]),
	"omit-reasoning-effort": wire("omitReasoningEffort", OAI),
	"prompt-cache-breakpoint-ttl": wire("promptCacheBreakpointTtl", OAI, "scalar", ["30m"]),
	"prompt-cache-session-header": wire("promptCacheSessionHeader", OAI),
	"qwen-preserve-thinking": wire("qwenPreserveThinking", ["openai"]),
	"reject-root-object-union": wire("rejectRootObjectUnion", OAI),
	"retry-without-strict-on-grammar-error": wire("retryWithoutStrictOnGrammarError", OAI),
	"session-header": wire("sessionHeader", OAI),
	"reasoning-content-field": wire("reasoningContentField", OAI, "scalar", [
		"reasoning_content",
		"reasoning",
		"reasoning_text",
	]),
	"reasoning-deltas-may-be-cumulative": wire("reasoningDeltasMayBeCumulative", OAI),
	"reasoning-disable-mode": wire("reasoningDisableMode", OAI, "scalar", [
		"omit",
		"lowest-effort",
		"none-effort",
		"openrouter-enabled-false",
		"cline-enabled-false",
		"venice-disable-thinking",
		"zai-thinking-disabled",
		"qwen-enable-thinking-false",
		"qwen-template-false",
		"chat-template-thinking-false",
	]),
	"reasoning-effort-map": wire("reasoningEffortMap", OAI, "object"),
	"reasoning-opaque-replay": wire("reasoningOpaqueReplay", ["openai"]),
	"encrypted-reasoning-trace": wire("encryptedReasoningTrace", ["openai"]),
	"replay-reasoning-content": wire("replayReasoningContent", ["openai"]),
	"synthetic-reasoning-content-fallback": wire("syntheticReasoningContentFallback", ["openai"]),
	"requires-assistant-after-tool-result": wire("requiresAssistantAfterToolResult", ["openai"]),
	"fold-user-after-tool-result": wire("foldUserAfterToolResult", OAI),
	"wrap-tool-result-json": wire("wrapToolResultJson", OAI),
	"split-tool-calls": wire("splitToolCalls", OAI),
	"requires-assistant-content-for-tool-calls": wire("requiresAssistantContentForToolCalls", OAI),
	"requires-mistral-tool-ids": wire("requiresMistralToolIds", ["openai"]),
	"requires-reasoning-content-for-all-assistant-turns": wire("requiresReasoningContentForAllAssistantTurns", OAI),
	"requires-reasoning-content-for-tool-calls": wire("requiresReasoningContentForToolCalls", OAI),
	"requires-thinking-as-text": wire("requiresThinkingAsText", ["openai"]),
	"requires-tool-result-name": wire("requiresToolResultName", ["openai"]),
	"strict-responses-pairing": wire("strictResponsesPairing", ["openai-responses"]),
	"connection-bound-native-history": wire("connectionBoundNativeHistory", ["openai-responses"]),
	"stateful-responses": wire("statefulResponses", ["openai-responses"]),
	"requires-reasoning-off-juice-instruction": wire("requiresReasoningOffJuiceInstruction", ["openai-responses"]),
	"supports-all-turns-reasoning-context": wire("supportsAllTurnsReasoningContext", ["openai-responses"]),
	"supports-configuration-update": wire("supportsConfigurationUpdate", ["openai-responses"]),
	"supports-steering": wire("supportsSteering", ["openai-responses"]),
	"uncached-instructions": wire("uncachedInstructions", ["openai-responses"]),
	"supports-additional-tools": wire("supportsAdditionalTools", ["openai-responses"]),
	"neutralize-deepseek-special-tokens": wire("neutralizeDeepseekSpecialTokens", ["openai"]),
	"stream-markup-healing-pattern": wire("streamMarkupHealingPattern", [...OAI, "ollama"], "scalar", [
		"kimi",
		"dsml",
		"qwen",
		"thinking",
		"harmony",
	]),
	"supports-developer-role": wire("supportsDeveloperRole", OAI),
	"supports-image-detail-original": wire("supportsImageDetailOriginal", ["openai-responses"]),
	"supports-video-read": wire("supportsVideoRead", ["openai-responses"]),
	"supports-long-prompt-cache-retention": wire("supportsLongPromptCacheRetention", [...OAI, "bedrock"]),
	"supports-multiple-system-messages": wire("supportsMultipleSystemMessages", ["openai"]),
	"supports-named-tool-choice": wire("supportsNamedToolChoice", OAI),
	"supports-obfuscation-opt-out": wire("supportsObfuscationOptOut", ["openai-responses"]),
	"harmony-leak-mitigation": wire("harmonyLeakMitigation", ["openai-responses"]),
	"supports-penalty-and-stop-params": wire("supportsPenaltyAndStopParams", OAI),
	"supports-prompt-cache-breakpoints": wire("supportsPromptCacheBreakpoints", OAI),
	"supports-prompt-cache-key": wire("supportsPromptCacheKey", ["openai"]),
	"supports-reasoning-effort": wire("supportsReasoningEffort", OAI),
	"supports-reasoning-params": wire("supportsReasoningParams", OAI),
	"supports-reasoning-summary": wire("supportsReasoningSummary", ["openai-responses", "bedrock"]),
	"store-responses": wire("storeResponses", ["openai-responses"]),
	"tool-name-prefix": wire("toolNamePrefix", ["openai-responses"], "scalar", ["_"]),
	"reasoning-summary-default": wire("reasoningSummaryDefault", ["openai-responses"], "scalar", [
		"auto",
		"detailed",
		"concise",
	]),
	"supports-store": wire("supportsStore", ["openai"]),
	"supports-strict-mode": wire("supportsStrictMode", OAI),
	"supports-tool-choice": wire("supportsToolChoice", OAI),
	"supports-usage-in-streaming": wire("supportsUsageInStreaming", ["openai"]),
	"template-reasoning-effort": wire("qwenTemplateReasoningEffort", ["openai"]),
	"thinking-format": wire("thinkingFormat", OAI, "scalar", [
		"openai",
		"openrouter",
		"zai",
		"kimi",
		"qwen",
		"qwen-chat-template",
		"chat-template",
	]),
	"thinking-keep": wire("thinkingKeep", ["openai"]),
	"tool-schema-flavor": wire("toolSchemaFlavor", OAI, "scalar", [
		"moonshot-mfjs",
		"grammar",
		"google",
		"typed-root",
		"none",
	]),
	"tool-strict-mode": wire("toolStrictMode", ["openai"], "scalar", ["all_strict", "none", "mixed"]),
	"uses-openai-tool-call-id-limit": wire("usesOpenAIToolCallIdLimit", OAI),
	"when-thinking": wire("whenThinking", ["openai"], "object"),
	"wire-model-id-mode": wire("wireModelIdMode", OAI, "scalar", [
		"raw",
		"cline-pass",
		"firepass",
		"fireworks",
		"openrouter",
	]),
	"zai-preserved-thinking": wire("zaiPreservedThinking", ["openai"]),
	"zai-reasoning-effort-dialect": wire("zaiReasoningEffortDialect", ["openai"]),

	// ── wire: anthropic-messages ──
	"additive-session-header": wire("additiveSessionHeader", ["anthropic"], "scalar", ["x-client-session-id"]),
	"bedrock-messages-api": wire("bedrockMessagesApi", ["anthropic"]),
	"allow-anthropic-header-overrides": wire("allowAnthropicHeaderOverrides", ["anthropic"]),
	"disable-adaptive-thinking": wire("disableAdaptiveThinking", ["anthropic"]),
	"disable-strict-tools": wire("disableStrictTools", ["anthropic"]),
	"disabled-thinking": wire("disabledThinking", ["anthropic", "bedrock"], "scalar", [
		"omit",
		"disabled",
		"adaptive",
		"between-tools",
		"low-effort",
	]),
	"escape-builtin-tool-names": wire("escapeBuiltinToolNames", ["anthropic"]),
	"fast-mode": wire("fastMode", ["anthropic"]),
	"first-party-provider": wire("firstPartyProvider", ["anthropic"]),
	"honors-claude-code-beta-kill-switch": wire("honorsClaudeCodeBetaKillSwitch", ["anthropic"]),
	"inject-claude-code-instruction": wire("injectClaudeCodeInstruction", ["anthropic"]),
	"max-image-dimension": wire("maxImageDimension", ["anthropic", "google"]),
	"max-image-payload-bytes": wire("maxImagePayloadBytes", ["anthropic", "google"]),
	"official-endpoint": wire("officialEndpoint", ["anthropic", "openai-responses"]),
	"replay-unsigned-thinking": wire("replayUnsignedThinking", ["anthropic"]),
	"requires-thinking-enabled": wire("requiresThinkingEnabled", ["anthropic"]),
	"requires-thinking-presence": wire("requiresThinkingPresence", ["anthropic"]),
	"requires-tool-result-id": wire("requiresToolResultId", ["anthropic"]),
	"signing-endpoint": wire("signingEndpoint", ["anthropic"]),
	"strip-thinking-history": wire("stripThinkingHistory", ["openai", "anthropic", "ollama"]),
	"supports-context-management": wire("supportsContextManagement", ["anthropic"]),
	"supports-output-effort": wire("supportsOutputEffort", ["anthropic"]),
	"supports-eager-tool-input-streaming": wire("supportsEagerToolInputStreaming", ["anthropic"]),
	"supports-long-cache-retention": wire("supportsLongCacheRetention", ["anthropic"]),
	"supports-mid-conversation-system": wire("supportsMidConversationSystem", ["anthropic"]),
	"supports-mid-conversation-tool-changes": wire("supportsMidConversationToolChanges", ["anthropic"]),
	"tool-redefinition": wire("toolRedefinition", ["anthropic", "openai-responses"], "scalar", ["any", "added"]),
	"supports-per-message-effort": wire("supportsPerMessageEffort", ["anthropic"]),
	"supports-thinking-display-updates": wire("supportsThinkingDisplayUpdates", ["anthropic"]),
	"supports-thinking-display-titles": wire("supportsThinkingDisplayTitles", ["anthropic"]),
	"sends-thinking-heartbeat": wire("sendsThinkingHeartbeat", ["anthropic"]),
	"uncapped-strict-schemas": wire("uncappedStrictSchemas", ["anthropic"]),
	"supports-server-compaction": wire("supportsServerCompaction", ["anthropic", "bedrock"]),
	"supports-message-threads": wire("supportsMessageThreads", ["anthropic"]),
	"supports-between-tools-thinking": wire("supportsBetweenToolsThinking", ["anthropic"]),
	"supports-thinking-binding-controls": wire("supportsThinkingBindingControls", ["anthropic", "bedrock"]),
	"supports-turn-scoped-system": wire("supportsTurnScopedSystem", ["anthropic"]),

	// ── wire: bedrock-converse-stream ──
	"prompt-cache-maximum-checkpoints": wire("promptCacheMaximumCheckpoints", ["bedrock"]),
	"prompt-cache-minimum-tokens": wire("promptCacheMinimumTokens", ["bedrock"]),
	"prompt-cache-mode": wire("promptCacheMode", ["bedrock"], "scalar", ["none", "automatic", "explicit"]),

	// ── wire: devin-agent ──
	"model-router": wire("modelRouter", ["openai", "devin"]),
	"supports-parallel-tool-calls": wire("supportsParallelToolCalls", ["devin"]),
	"temperature-floor": wire("temperatureFloor", ["devin"]),
	"trust-explicit-thinking-only": wire("trustExplicitThinkingOnly", [...OAI, "devin"]),

	// ── wire: google APIs ──
	"multimodal-function-response": wire("multimodalFunctionResponse", ["google"]),
	"requires-skip-thought-signature": wire("requiresSkipThoughtSignature", ["google"]),
	"requires-skip-thought-signature-on-first-function-call": wire("requiresSkipThoughtSignatureOnFirstFunctionCall", [
		"google",
	]),
	"base64-skip-thought-signature": wire("base64SkipThoughtSignature", ["google"]),
	"supports-function-part-id": wire("supportsFunctionPartId", ["google"]),
	"stream-function-call-arguments": wire("streamFunctionCallArguments", ["google", "google-interactions"]),

	// ── wire: shared across surfaces ──
	/**
	 * Whether this wire may revise text it has already streamed: bytes
	 * reclassified out of the visible channel (a leaned-on thinking opener),
	 * carved into a tool call, reordered by content-block index, or replaced
	 * wholesale by an authoritative final payload. Unassigned means the wire
	 * only appends, so the transcript may retire finished lines into native
	 * scrollback while the turn is still streaming (see
	 * `AssistantMessageComponent`). Declare `possible` only with a citable
	 * mechanism: the renderer also verifies published rows every frame and stops
	 * retiring the block on the first mismatch, so this axis decides where
	 * mid-stream retirement is attempted, not whether it is safe.
	 */
	"stream-revision": wire("streamRevision", [...OAI, "bedrock"], "scalar", ["none", "possible"]),
	"stream-first-event-timeout-ms": wire("streamFirstEventTimeoutMs", [...OAI, "google"]),
	"stream-idle-timeout-ms": wire("streamIdleTimeoutMs", [...OAI, "anthropic", "bedrock", "google"]),
	"strip-image-input": wire("stripImageInput", [...OAI, "anthropic", "google"]),
	"supports-forced-tool-choice": wire("supportsForcedToolChoice", [...OAI, "anthropic", "bedrock"]),
	"supports-none-tool-choice": wire("supportsNoneToolChoice", ["anthropic"]),
	"sampling-parameters": wire("samplingParameters", [...OAI, "google"], "array", SAMPLING_PARAMETER_NAMES),
	"supports-sampling-params": wire("supportsSamplingParams", [
		...OAI,
		"anthropic",
		"bedrock",
		"devin",
		"google",
		"ollama",
	]),

	// ── thinking control surface ──
	"thinking-default-level": { key: "defaultLevel", set: "thinking", shape: "scalar", values: STANDARD_EFFORTS },
	"thinking-effort-budgets": { key: "effortBudgets", set: "thinking", shape: "object" },
	"thinking-effort-map": { key: "effortMap", set: "thinking", shape: "object" },
	/** Alias-only `thinking-effort-map`: folds an effort the ladder does not serve; never rewrites a served one. */
	"thinking-effort-aliases": { key: "effortAliases", set: "thinking", shape: "object" },
	"thinking-efforts": { key: "efforts", set: "thinking", shape: "array", values: THINKING_EFFORTS, emptyArray: true },
	"thinking-mode": {
		key: "mode",
		set: "thinking",
		shape: "scalar",
		values: THINKING_MODES,
	},
	"thinking-requires-effort": { key: "requiresEffort", set: "thinking", shape: "scalar" },
	"thinking-prefix-binding": { key: "prefixBinding", set: "thinking", shape: "scalar" },
	"thinking-suppress-when-off": { key: "suppressWhenOff", set: "thinking", shape: "scalar" },
	"thinking-supports-display": { key: "supportsDisplay", set: "thinking", shape: "scalar" },
	"thinking-upgrade-neutral": { key: "upgradeNeutral", set: "thinking", shape: "scalar" },
	/** Unclassified neutral ids here are capability-unknown: offer the ladder as opt-in. */
	"thinking-unverified": { key: "unverified", set: "thinking", shape: "scalar" },

	// ── catalog metadata ──
	"supports-websockets": { key: "supportsWebsockets", set: "catalog", shape: "scalar", values: [true, false] },
	/** The provider serves the `omp-tunnel.v1` WebSocket tunnel at `/v1/tunnel` of its origin; enablement is the client's. */
	"supports-delta-tunnel": { key: "supportsDeltaTunnel", set: "catalog", shape: "scalar", values: [true, false] },
	"apply-patch-tool-type": {
		key: "applyPatchToolType",
		set: "catalog",
		shape: "scalar",
		values: ["freeform", "function"],
	},
	"requires-native-tools": { key: "requiresNativeTools", set: "catalog", shape: "scalar", values: [true, false] },
	"tool-schemas-in-context": { key: "toolSchemasInContext", set: "catalog", shape: "scalar", values: [true, false] },
	"requires-tool-free-history-for-tool-opt-out": {
		key: "requiresToolFreeHistoryForToolOptOut",
		set: "catalog",
		shape: "scalar",
		values: [true, false],
	},
	/** Replayed tool calls must satisfy the target wire's declaration charset and length. */
	"tool-call-name-charset": {
		key: "toolCallNameCharset",
		set: "catalog",
		shape: "scalar",
		values: ["ascii", "google"],
	},
	"tool-call-name-max-length": { key: "toolCallNameMaxLength", set: "catalog", shape: "scalar" },
	/** Replay drops tool calls whose arguments never parsed (`__parseError`), together with their results. */
	"drop-unparsed-tool-calls": {
		key: "dropUnparsedToolCalls",
		set: "catalog",
		shape: "scalar",
		values: [true, false],
	},
	"preserves-max-output-tokens": {
		key: "preservesMaxOutputTokens",
		set: "catalog",
		shape: "scalar",
		values: [true, false],
	},
	"omit-max-output-tokens": {
		key: "omitMaxOutputTokens",
		set: "catalog",
		shape: "scalar",
		values: [true, false],
	},
	/**
	 * The host accepts a prompt plus `max_tokens` beyond the context window and
	 * ends generation at the window (Anthropic `model_context_window_exceeded`)
	 * instead of rejecting the request, so callers must not lower the output cap
	 * to fit the window.
	 */
	"stops-output-at-context-window": {
		key: "stopsOutputAtContextWindow",
		set: "catalog",
		shape: "scalar",
		values: [true, false],
	},
	/** Tokens reserved when fitting a request's output cap against the advertised window. */
	"output-fit-headway": { key: "outputFitHeadway", set: "catalog", shape: "scalar" },
	/**
	 * The model's input classifier refuses requests that reproduce assistant
	 * reasoning as quoted text (`reasoning_extraction`), so reasoning must not
	 * be replayed as text into its input: compaction archives, summarizer
	 * transcripts and demoted interrupted turns leave it out. Declared per class
	 * in `classes/*.kdl`.
	 */
	"classifier-cot-extraction": {
		key: "classifierCotExtraction",
		set: "catalog",
		shape: "scalar",
		values: [true, false],
	},
	"clamp-context-override": { key: "clampContextOverride", set: "catalog", shape: "scalar" },
	"context-promotion-target": { key: "contextPromotionTarget", set: "catalog", shape: "scalar" },
	"context-window-floor": { key: "contextWindowFloor", set: "catalog", shape: "scalar" },
	"context-window-authoritative": {
		key: "contextWindowAuthoritative",
		set: "catalog",
		shape: "scalar",
		values: [true, false],
	},
	/**
	 * The model's long-context price tier does not bound its runtime context
	 * window: with extended context off, the window is not capped at the
	 * tier's input threshold (subscription hosts carrying API-equivalent tier
	 * prices, or a model served at its full window). Explicit user context
	 * overrides still apply.
	 */
	"long-context-window-uncapped": {
		key: "longContextWindowUncapped",
		set: "catalog",
		shape: "scalar",
		values: [true, false],
	},
	"cost-patch": { key: "costPatch", set: "catalog", shape: "object" },
	"cost-fallback": { key: "costFallback", set: "catalog", shape: "object" },
	"voice-duration-rates": { key: "voiceDurationRates", set: "catalog", shape: "object" },
	"voice-fallback-ids": { key: "voiceFallbackIds", set: "catalog", shape: "array" },
	/**
	 * The host bills cache-hit input tokens at the full input rate (no cache
	 * discount), so the built row's `cacheRead` tracks its live `input` price.
	 */
	"cache-read-at-input-rate": {
		key: "cacheReadAtInputRate",
		set: "catalog",
		shape: "scalar",
		values: [true, false],
	},
	/**
	 * The host bills cache writes at this multiple of the row's live `input`
	 * price, for hosts whose discovery reports cache-write tokens but no
	 * cache-write rate. It replaces any `cacheWrite` the row carries, including
	 * a `cost-patch`/`cost-fallback` value and an absolute long-context tier's
	 * `cacheWrite` (rebased on the tier's `input`).
	 */
	"cache-write-rate": { key: "cacheWriteRate", set: "catalog", shape: "scalar" },
	/**
	 * The host's long-context tier bills cache reads and writes at the same
	 * multiple of the row it derives from as its input price. GitHub Copilot
	 * discovery applies it to the cache legs `billing.token_prices` omits on a
	 * synthesized `-1m` row; a reported `cache_price` wins.
	 */
	"tier-cache-follows-input": {
		key: "tierCacheFollowsInput",
		set: "catalog",
		shape: "scalar",
		values: [true, false],
	},
	/**
	 * How the model line bills a replayed signed thinking block as input:
	 * `output` bills the reasoning its signature carries, at the size the turn
	 * billed as output, and not the signature's bytes. Unassigned: estimated
	 * from the signature's bytes. Read through `./thinking-replay`.
	 */
	"thinking-replay-tokens": {
		key: "thinkingReplayTokens",
		set: "catalog",
		shape: "scalar",
		values: ["output", "signature"],
	},
	/**
	 * Stream loop guard for the model line, on every host and API (read
	 * through `loopGuardLevel` in pi-ai `utils/thinking-loop`). `semantic`
	 * adds near-duplicate and stalled-wording paragraph detection to the
	 * exact repeated-cycle check; `off` disables the guard. Unassigned: exact
	 * repeated cycles only.
	 */
	"thinking-loop-guard": {
		key: "thinkingLoopGuard",
		set: "catalog",
		shape: "scalar",
		values: ["off", "semantic"],
	},
	"delegation-bias": { key: "delegationBias", set: "catalog", shape: "scalar", values: DELEGATION_BIASES },
	"discovery-api": { key: "discoveryApi", set: "catalog", shape: "scalar" },
	"edit-prompt-variant": { key: "editPromptVariant", set: "catalog", shape: "scalar", values: ["full", "compact"] },
	"edit-revision": { key: "editRevision", set: "catalog", shape: "scalar" },
	"input-modalities": { key: "inputModalities", set: "catalog", shape: "array", values: INPUT_MODALITIES },
	kind: { key: "kind", set: "catalog", shape: "scalar", values: MODEL_KINDS },
	"web-search": {
		key: "webSearch",
		set: "catalog",
		shape: "scalar",
		values: ["gemini", "anthropic", "codex", "xai", "openrouter", "openai"],
	},
	"web-search-model": { key: "webSearchModel", set: "catalog", shape: "scalar" },
	/**
	 * Revision suffix the host appends to the model's id (Vertex `@default`): a
	 * `provider/id` selector written without it names this model exactly.
	 * Unassigned: the id has no implied revision and must be written in full.
	 */
	"selector-revision-suffix": { key: "selectorRevisionSuffix", set: "catalog", shape: "scalar" },
	"hosted-image": { key: "hostedImage", set: "catalog", shape: "scalar", values: [true, false] },
	/** How the model line bills an input image; shape and formulas in `./image-tokenization`. */
	"image-tokenization": { key: "imageTokenization", set: "catalog", shape: "object" },
	/**
	 * Most images one request may carry, documents included where the host
	 * counts them. Unassigned: unknown host, held to a conservative floor.
	 */
	"image-count-budget": { key: "imageCountBudget", set: "catalog", shape: "scalar" },
	/**
	 * Replaces `image-count-budget` while the request reaches the official
	 * endpoint (pi-ai `reachesBudgetedHost`): a limit measured or documented
	 * for the host's own endpoint, which a custom `baseUrl` or an
	 * `ANTHROPIC_BASE_URL`/`FOUNDRY_BASE_URL` reroute (proxy, gateway) need not share.
	 */
	"official-image-count-budget": { key: "officialImageCountBudget", set: "catalog", shape: "scalar" },
	/**
	 * Opt-in: the reader gets its snapcompact archive's kept text in place of the
	 * frames, as a reader without image input does, because it reads that text
	 * better per billed token than any frame layout. Other images it is sent stay
	 * images. Unassigned: frames.
	 */
	"snapcompact-text-archive": {
		key: "snapcompactTextArchive",
		set: "catalog",
		shape: "scalar",
		values: [true, false],
	},
	/**
	 * Opt-in: the reader may get a fresh `read` result as snapcompact frames
	 * (`snapcompact.toolResults`), because it edits as exactly from frames as
	 * from text. `"catalog-endpoint"` restricts the opt-in to the provider's own
	 * direct endpoint (`isCatalogEndpointUrl`, excluding `transport: "pi-native"`),
	 * for routes verified only on one provider's endpoint. Unassigned: `read`
	 * results stay text, since a reader that misreads indentation in frames
	 * makes inexact edits.
	 */
	"snapcompact-image-reads": {
		key: "snapcompactImageReads",
		set: "catalog",
		shape: "scalar",
		values: [true, false, "catalog-endpoint"],
	},
	/** Benchmarked Snapcompact grid override; frame size still follows the reader's resolution tier. */
	"snapcompact-variant": { key: "snapcompactVariant", set: "catalog", shape: "scalar" },
	/** Largest frame edge, in pixels, at which foveated archives may use a denser middle grid; larger frames keep the high grid. */
	"snapcompact-dense-max-frame-size": { key: "snapcompactDenseMaxFrameSize", set: "catalog", shape: "scalar" },
	/**
	 * Snapcompact frame edge, in pixels, for the reader's resolution tier: set where it reads frames larger than its
	 * grid's own at no extra cost. Unassigned: the grid's own size. Frames never exceed `image-max-edge`.
	 */
	"snapcompact-frame-size": { key: "snapcompactFrameSize", set: "catalog", shape: "scalar" },
	"image-model": { key: "imageModel", set: "catalog", shape: "scalar" },
	/** Longest image edge the host passes to the model: it downscales larger images to fit first. */
	"image-max-edge": { key: "imageMaxEdge", set: "catalog", shape: "scalar" },
	/**
	 * Longest image edge the model accepts at any image count, where it allows
	 * more in a request of few images. The Messages wire fits images to it from
	 * the first one on, so a growing count never changes an image already sent.
	 */
	"many-image-max-edge": { key: "manyImageMaxEdge", set: "catalog", shape: "scalar" },
	"inline-image-byte-budget": { key: "inlineImageByteBudget", set: "catalog", shape: "scalar" },
	/** Most base64 characters of inline audio and video one request may carry, under the same host gate. */
	"inline-media-byte-budget": { key: "inlineMediaByteBudget", set: "catalog", shape: "scalar" },
	/**
	 * Largest request body the host accepts. Where set, the inline-image byte clamp keeps images within what the
	 * request's other bytes leave of it, and keeps the newest user message's and newest tool result's images past
	 * `inline-image-byte-budget` while they fit that room.
	 */
	"request-body-byte-limit": { key: "requestBodyByteLimit", set: "catalog", shape: "scalar" },
	/**
	 * Most decoded audio one request may carry, in bytes, across every recording in context: earlier turns, tool
	 * results and video-read soundtracks included. Set by the model line's audio decoder, not the host, so it applies
	 * on every route. The coding agent drops the oldest recordings past it. Unassigned: no audio budget.
	 */
	"decoded-audio-byte-budget": { key: "decodedAudioByteBudget", set: "catalog", shape: "scalar" },
	/** Decoded bytes one second of audio costs against `decoded-audio-byte-budget`, whatever its rate and channels. */
	"decoded-audio-bytes-per-second": { key: "decodedAudioBytesPerSecond", set: "catalog", shape: "scalar" },
	/**
	 * Opt-in: the host budgets above apply whenever the request reaches the provider's own catalog endpoint
	 * (`endpoint-hosts`, or an unset `baseUrl`), for a hosted gateway whose compat names no official endpoint.
	 * Unassigned: they apply only on the official endpoint (pi-ai `reachesOfficialEndpoint`).
	 */
	"catalog-endpoint-budgets": {
		key: "catalogEndpointBudgets",
		set: "catalog",
		shape: "scalar",
		values: [true, false],
	},
	/**
	 * The provider's own endpoint is known to support native tool calls, so a call its models write as text is
	 * never run or offered. Applied only while the request reaches that endpoint (see `endpoint-hosts`).
	 * Unassigned: unknown.
	 */
	"native-tool-calls": { key: "nativeToolCalls", set: "catalog", shape: "scalar", values: [true, false] },
	/**
	 * Supported formats and size bounds for judgment-request images; `mime-types`
	 * is comma-separated because object payloads have no array shape.
	 */
	"judgment-image-input": { key: "judgmentImageInput", set: "catalog", shape: "object" },
	/** Supported formats and bounds for judgment-request audio attachments. */
	"judgment-audio-input": { key: "judgmentAudioInput", set: "catalog", shape: "object" },
	/** Supported formats and bounds for judgment-request video attachments. */
	"judgment-video-input": { key: "judgmentVideoInput", set: "catalog", shape: "object" },
	/** Supported formats and bounds for judgment-request document attachments (such as PDFs). */
	"judgment-document-input": { key: "judgmentDocumentInput", set: "catalog", shape: "object" },
	/** Cross-modality payload bounds for a native judgment request (inline bytes, request bytes, audio+video bytes). */
	"judgment-media-limits": { key: "judgmentMediaLimits", set: "catalog", shape: "object" },
	/** Question primitives a judgment model answers; unassigned inherits the wire dialect's supported primitives. */
	"judgment-question-types": {
		key: "judgmentQuestionTypes",
		set: "catalog",
		shape: "array",
		values: ["noul", "choice", "score", "box"],
	},
	/** Whether a native judgment model accepts requests with media and no text/JSON `state`. */
	"judgment-media-only": { key: "judgmentMediaOnly", set: "catalog", shape: "scalar", values: [true, false] },
	/** Out-of-band media upload transport available for a judgment deployment. */
	"judgment-upload": {
		key: "judgmentUpload",
		set: "catalog",
		shape: "scalar",
		values: ["none", "google-files"],
	},
	/**
	 * `Content-Encoding`s the host decodes on request bodies, most preferred
	 * first. Applied only while the request reaches the provider's own endpoint
	 * (see `endpoint-hosts`), so a proxy or rerouted endpoint never receives
	 * bytes it cannot read. Unassigned: bodies are sent uncompressed.
	 */
	"request-encodings": { key: "requestEncodings", set: "catalog", shape: "array", values: ["zstd", "gzip"] },
	/**
	 * HTTPS hostnames the provider itself serves besides its bundled base URL's
	 * host — per-account endpoints such as Copilot's plan hosts. Together with
	 * that host they define the provider's own endpoint, which tells first-party
	 * traffic from a custom gateway that reuses the provider id.
	 */
	"endpoint-hosts": { key: "endpointHosts", set: "catalog", shape: "array" },
	/**
	 * Pattern of the JSON 400/415 error body the host returns when it cannot
	 * decode a compressed request body. Unassigned: every JSON 400/415 is a
	 * possible rejection and is re-checked with an uncompressed resend. Either
	 * way, a 400/403/415 whose body is not JSON (presumed a proxy's answer, not
	 * the host's) is re-checked too.
	 */
	"request-encoding-rejection": { key: "requestEncodingRejection", set: "catalog", shape: "scalar" },
	/**
	 * Most questions one System One judgment request may carry; the judge
	 * splits larger requests. Unassigned: the endpoint takes any batch size.
	 */
	"judgment-questions-max": { key: "judgmentQuestionsMax", set: "catalog", shape: "scalar" },
	/**
	 * Path a deployment serves a native judgment API under, between the request
	 * base URL (after provider overrides and per-credential hosts) and the wire's
	 * own route. Unassigned: the wire's route sits directly under the base URL.
	 */
	"judgment-base-path": { key: "judgmentBasePath", set: "catalog", shape: "scalar" },
	"limits-patch": { key: "limitsPatch", set: "catalog", shape: "object" },
	/** Seeds `maxTokens` only when the row reports none; applied after `limits-patch`. */
	"max-tokens-fallback": { key: "maxTokensFallback", set: "catalog", shape: "scalar" },
	/** Most output tokens the host serves: a larger reported `maxTokens` is lowered to it; an unknown one stays unknown. */
	"max-tokens-ceiling": { key: "maxTokensCeiling", set: "catalog", shape: "scalar" },
	"long-context-cost": { key: "longContext", set: "catalog", shape: "object" },
	"prompt-cache": { key: "promptCache", set: "catalog", shape: "object" },
	/**
	 * The lane rewards routing related requests — Task siblings, forks, explicit
	 * `--prompt-cache-key` callers — under one shared prompt-cache key instead of
	 * each conversation's own identity. Unassigned: per-conversation routing.
	 */
	"shared-prompt-cache": {
		key: "sharedPromptCache",
		set: "catalog",
		shape: "scalar",
		values: [true, false],
	},
	/**
	 * Prompt-cache lookback in block positions: how far back from a cache
	 * breakpoint the provider looks for an earlier request's cache entry.
	 * Unassigned: no known lookback bound.
	 */
	"prompt-cache-lookback": { key: "promptCacheLookback", set: "catalog", shape: "scalar" },
	/**
	 * The provider's own endpoint keeps prompt-cache entries indefinitely
	 * (logged-in Codex subscriptions): an idle gap never cools the prefix, so
	 * rewriting it while idle only discards a warm cache. Read through
	 * `compat/prompt-cache-persistent.ts`. Unassigned: entries expire.
	 */
	"prompt-cache-persistent": { key: "promptCachePersistent", set: "catalog", shape: "scalar", values: [true, false] },
	/**
	 * When a forked `:side:` turn shares the live conversation's prompt cache.
	 * "always" (default): both mid-turn and turn-end forks hit the parent's cache.
	 * "turn-end": only forks taken after a completed turn hit cache; mid-turn forks go cold.
	 * "never": every forked `:side:` session misses the parent's prompt cache.
	 * Read through `compat/side-turn-cache.ts`.
	 */
	"side-turn-cache": {
		key: "sideTurnCache",
		set: "catalog",
		shape: "scalar",
		values: ["always", "turn-end", "never"],
	},
	/**
	 * Which provider session a blocking threshold handoff between turns runs on.
	 * "fork" (default): its own `:side:` session.
	 * "live": the conversation's own session id, reading its warm prefix. Declares
	 * that the host treats each request's `context` as the truth: when it no longer
	 * matches the conversation the host holds (the handoff turn is never part of
	 * later requests, and may have been cancelled mid-reply), the host rebuilds
	 * from `context`. Read through `compat/side-turn-cache.ts`.
	 */
	"handoff-session": {
		key: "handoffSession",
		set: "catalog",
		shape: "scalar",
		values: ["fork", "live"],
	},
	/**
	 * How the provider's endpoint refreshes a prompt-cache entry without a real
	 * reply. "prewarm": a `max_tokens: 0` request reads the prompt, refreshes
	 * the cache, and bills no output (first-party endpoint only). "replay":
	 * re-send with the wire API's minimum output cap, read to terminal
	 * usage. The coding agent's cache warmer reads it through
	 * `compat/prompt-cache-refresh.ts`. Unassigned: no refresh, the entry
	 * expires.
	 */
	"prompt-cache-refresh": {
		key: "promptCacheRefresh",
		set: "catalog",
		shape: "scalar",
		values: ["prewarm", "replay"],
	},
	/**
	 * Whether the provider fetches remote https image URLs (`image_url` with an
	 * http(s) URL, Anthropic url sources, Gemini `fileData`). `#false` marks a
	 * host that 400s on them and needs inline base64 data URLs, so the coding
	 * agent's image broker never attaches mirror URLs for it. Read through
	 * `compat/remote-image-urls.ts`. Unassigned: decided by API shape.
	 */
	"remote-image-urls": { key: "remoteImageUrls", set: "catalog", shape: "scalar", values: [true, false] },
	/** The provider reports a distinct server-side AI-credit charge on usage (`usage.aiu`); a reply without it is unknown, not free. */
	"reports-aiu": { key: "reportsAiu", set: "catalog", shape: "scalar", values: [true, false] },
	/** Chat Completions usage.cost is the authoritative USD charge when valid. */
	"reports-completions-cost": {
		key: "reportsCompletionsCost",
		set: "catalog",
		shape: "scalar",
		values: [true, false],
	},
	"long-usage-limit-fallback": { key: "longUsageLimitFallback", set: "catalog", shape: "scalar" },
	"max-context-window": { key: "maxContextWindow", set: "catalog", shape: "scalar" },
	/**
	 * Every host of the model returns its full plaintext trace wherever the
	 * wire does not mark reasoning as a summary (`ThinkingContent.summary ===
	 * false` vouches for nothing more), and its identity (class + family +
	 * revision) pins one set of weights, so a turn's reasoning may replay
	 * natively on another host serving the same model. Marked summaries never
	 * carry; do not declare it where a host serves summaries unmarked.
	 * Declared per family in `classes/*.kdl`; a host whose reasoning must not be
	 * carried in or out sets `#false` in its `providers/*.kdl`. Read through
	 * `compat/reasoning-carry.ts`.
	 */
	"portable-reasoning": { key: "portableReasoning", set: "catalog", shape: "scalar", values: [true, false] },
	"pricing-status": {
		key: "pricingStatus",
		set: "catalog",
		shape: "scalar",
		values: ["free", "included", "variable", "unknown"],
	},
	/**
	 * Cursor turns of this model rebuild their reasoning from the stored thinking blocks, so `hideThinkingSummary`
	 * must keep that thinking. Read by the Cursor provider for both decisions.
	 */
	"replays-cursor-thinking-from-content": {
		key: "replaysCursorThinkingFromContent",
		set: "catalog",
		shape: "scalar",
	},
	"requires-cursor-tool-schema-projection": {
		key: "requiresCursorToolSchemaProjection",
		set: "catalog",
		shape: "scalar",
	},
	"requires-tool-result-image-hoisting": {
		key: "requiresToolResultImageHoisting",
		set: "catalog",
		shape: "scalar",
	},
	"supports-assistant-prefill": { key: "supportsAssistantPrefill", set: "catalog", shape: "scalar" },
	/**
	 * Ordered Anthropic model ids forwarded as the server-side `fallbacks`
	 * chain when the user opts in. Each must appear in the requested model's
	 * `allowed_fallback_models` (GET /v1/models/{id}); anything else is a 400.
	 */
	"server-side-fallback-models": { key: "serverSideFallbackModels", set: "catalog", shape: "array" },
	/**
	 * Anthropic model ids a refusal's `fallback_credit_token` may be redeemed
	 * on (the refused model's permitted fallback targets). Unordered; a retry
	 * on any other model cannot redeem the credit.
	 */
	"fallback-credit-targets": { key: "fallbackCreditTargets", set: "catalog", shape: "array" },
	priority: { key: "priority", set: "catalog", shape: "scalar" },
	"service-tier-cost": { key: "serviceTierCost", set: "catalog", shape: "object" },
	"time-based-cost": { key: "timeBased", set: "catalog", shape: "object" },
};

/** Records applicable to each API family; used by `resolve.ts` when applying wire axes. */
export const API_COMPAT_RECORDS: Readonly<Record<string, readonly CompatRecordName[]>> = {
	"ollama-chat": ["ollama"],
	"openai-completions": ["openai"],
	openrouter: ["openai", "openai-responses"],
	"openai-responses": ["openai-responses"],
	"azure-openai-responses": ["openai-responses"],
	"openai-codex-responses": ["openai-responses"],
	"anthropic-messages": ["anthropic"],
	"bedrock-converse-stream": ["bedrock"],
	"devin-agent": ["devin"],
	"google-generative-ai": ["google"],
	"google-vertex": ["google"],
	"google-interactions": ["google-interactions"],
};

/** Axis assignments of one rule block, split by namespace and keyed by resolved field. */
export interface RuleAxes {
	wire: Record<string, unknown>;
	thinking: Record<string, unknown>;
	catalog: Record<string, unknown>;
}

/**
 * Object-payload child name → resolved JSON key. Authored names are
 * kebab-case; an axis-directive spelling maps to its resolved axis key
 * (`template-reasoning-effort` → `qwenTemplateReasoningEffort`), anything else
 * converts mechanically (`input-threshold` → `inputThreshold`).
 */
export function axisPayloadKey(name: string): string {
	return AXES[name]?.key ?? name.replace(/-([a-z0-9])/g, (_, first: string) => first.toUpperCase());
}

/** Whether `value` is in the axis's closed vocabulary; axes without one accept any value. */
export function axisAcceptsValue(axis: AxisDef, value: unknown): boolean {
	return (
		axis.values === undefined ||
		((typeof value === "string" || typeof value === "boolean") && axis.values.includes(value))
	);
}

function isPayloadScalar(value: unknown): value is string | number | boolean {
	return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

/** JSON object payload → resolved JSON, with the KDL compiler's key rules (`extra-body` subtrees stay verbatim). */
function payloadValue(directive: string, object: Record<string, unknown>, verbatim: boolean): Record<string, unknown> {
	const resolved: Record<string, unknown> = {};
	for (const name in object) {
		if (!verbatim && /[A-Z]/.test(name)) {
			throw new Error(`\`${directive}\`: object payload key \`${name}\` must be kebab-case`);
		}
		const value = object[name];
		const key = verbatim ? name : axisPayloadKey(name);
		if (isPayloadScalar(value)) resolved[key] = value;
		else if (isRecord(value)) resolved[key] = payloadValue(directive, value, verbatim || name === "extra-body");
		else throw new Error(`\`${directive}\`: payload key \`${name}\` must be a scalar or an object`);
	}
	return resolved;
}

function directiveValue(name: string, axis: AxisDef, value: unknown): unknown {
	const scalar = (item: unknown): string | number | boolean => {
		if (!isPayloadScalar(item)) throw new Error(`\`${name}\` takes a string, number, or boolean`);
		if (!axisAcceptsValue(axis, item)) throw new Error(`axis \`${name}\` rejects value \`${item}\``);
		return item;
	};
	switch (axis.shape) {
		case "scalar": {
			const item = scalar(value);
			if (axis.key === "editRevision" && (typeof item !== "string" || !item.trim())) {
				throw new Error(`\`${name}\` takes a non-empty string`);
			}
			return item;
		}
		case "array":
			if (!Array.isArray(value)) throw new Error(`\`${name}\` takes an array`);
			if (value.length === 0 && axis.emptyArray !== true) throw new Error(`\`${name}\` takes at least one value`);
			return value.map(scalar);
		case "object":
			if (!isRecord(value)) throw new Error(`\`${name}\` takes an object`);
			return payloadValue(name, value, axis.verbatimKeys === true);
	}
}

/** Whether this build knows the rule directive `name`. */
export function isRuleDirective(name: string): boolean {
	return Object.hasOwn(AXES, name);
}

/**
 * Compiles directive → value assignments, the JSON form of a KDL rule block's
 * axis lines (`{ "requires-native-tools": true }`), into resolved axes with the
 * same validation as the KDL compiler. Object payloads use kebab-case keys.
 *
 * @throws Error naming an unknown directive, a value of the wrong shape, a
 * value outside the axis vocabulary, or two directives assigning one axis.
 */
export function compileRuleDirectives(directives: Readonly<Record<string, unknown>>): RuleAxes {
	const axes: RuleAxes = { wire: {}, thinking: {}, catalog: {} };
	for (const name in directives) {
		const axis = AXES[name];
		if (!axis) throw new Error(`unknown directive \`${name}\``);
		const map = axes[axis.set];
		if (axis.key in map) throw new Error(`axis \`${axis.key}\` assigned twice`);
		map[axis.key] = directiveValue(name, axis, directives[name]);
	}
	return axes;
}
