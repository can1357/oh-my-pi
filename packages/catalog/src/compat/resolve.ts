/**
 * `resolveModelPolicy` — the single model-policy resolver. Layering, later
 * layers win:
 *
 *   1. unconditional per-API compat defaults;
 *   2. host-derived flags: URL/provider detection via `hosts.ts`, including
 *      compound host×identity branches (keyed on {@link ModelIdentity} fields,
 *      never on model-name matching);
 *   3. compat-cascade axes compiled from `rules/` (pure identity- and
 *      provider-keyed policy lives there, not here);
 *   4. spec-authored sparse overrides (`applyCompatOverrides`), then the
 *      spec-undefined fixups the legacy builders applied.
 *
 * Thinking metadata resolves after compat: explicit spec thinking wins,
 * cascade thinking axes drive the ladder/mode/wire facts, and identity-generic
 * fallbacks cover unmatched targets.
 */
import { Effort, STANDARD_EFFORTS, THINKING_EFFORTS } from "../effort";
import { classifyEndpointHosts, hasLocalLoopbackBaseUrl, type KnownHost, modelMatchesHost } from "../hosts";
import {
	type Api,
	type CatalogPolicyInputs,
	type CompatOf,
	type Model,
	type ModelSpec,
	type OpenAICompat,
	type ResolvedAnthropicCompat,
	type ResolvedBedrockCompat,
	type ResolvedDevinCompat,
	type ResolvedGoogleCompat,
	type ResolvedGoogleInteractionsCompat,
	type ResolvedOllamaCompat,
	type ResolvedOpenAICompat,
	type ResolvedOpenAIResponsesCompat,
	type ResolvedOpenAISharedCompat,
	SAMPLING_PARAMETER_NAMES,
	type SamplingParameterName,
	STANDARD_SAMPLING_PARAMETERS,
	type ThinkingConfig,
} from "../types";
import { isOfficialCodexApiUrl } from "../wire/codex";
import {
	isAnthropicSigningProxyUrl,
	isAzureAnthropicRoute,
	isBedrockAnthropicRoute,
	isOfficialAnthropicApiUrl,
} from "./anthropic";
import { applyCompatOverrides } from "./apply";
import { API_COMPAT_RECORDS, AXES, type CompatRecordName } from "./axes";
import {
	catalogAxisProviders,
	hasModelScopedEffortsRule,
	resolveCascade,
	resolveCascadeCatalog,
	resolveCascadeCatalogAxis,
	resolveCascadeWireAxis,
} from "./cascade";
import { endpointTypes, providerEntry } from "./providers";
import { compareRevision, parseRevision, type Revision } from "./revision";
import { classifyModel, stripThinkingVariantSuffix } from "./taxonomy";
import type { ModelIdentity, ResolvedAxes, ResolveTarget } from "./types";

/** Result of resolving one model spec through the compat engine. */
export interface ResolvedModelPolicy<TApi extends Api = Api> {
	identity: ModelIdentity;
	compat: CompatOf<TApi>;
	thinking: ThinkingConfig | undefined;
	/** Catalog-data axis assignments (longContext, priority, …) for generation. */
	catalog: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Identity facts — every check reads ModelIdentity fields, never id strings.
// ---------------------------------------------------------------------------

/** Structured identity plus revision comparison helpers. */
class IdentityFacts {
	readonly revision: Revision | undefined;

	constructor(readonly identity: ModelIdentity) {
		this.revision = identity.revision === undefined ? undefined : parseRevision(identity.revision);
	}

	is(cls: string): boolean {
		return this.identity.class === cls;
	}

	family(...families: string[]): boolean {
		return this.identity.family !== undefined && families.includes(this.identity.family);
	}

	revGte(min: string): boolean {
		if (!this.revision) return false;
		const bound = parseRevision(min);
		return bound !== undefined && compareRevision(this.revision, bound) >= 0;
	}

	revMajor(): number | undefined {
		return this.revision?.[0];
	}

	/** Kimi K2.7-Code / K3 lines whose native hosts mandate enabled thinking. */
	get kimiMandatoryThinking(): boolean {
		return this.is("kimi") && this.family("k2.7-code", "k3");
	}

	/** Adaptive-thinking Claude generation floor (Opus ≥ min; Sonnet/Fable/Mythos ≥ 5; Haiku ≥ 5.5). */
	anthropicAdaptiveGenAtLeast(opusMin: string): boolean {
		if (!this.is("anthropic")) return false;
		if (this.family("opus")) return this.revGte(opusMin);
		if (this.family("sonnet", "fable", "mythos")) return this.revGte("5");
		if (this.family("haiku")) return this.revGte("5.5");
		return false;
	}
}

/**
 * The id a spec resolves identity and rules under: its own, unless that names
 * no model and the row sends a model that does on the wire. A custom alias
 * (`review-alias` → `gpt-6-luna`) thereby gets the wire model's reviewed rules
 * at build time.
 */
function policyModelId(spec: CatalogPolicyInputs): string {
	const wireId = spec.requestModelId;
	if (wireId === undefined || wireId === spec.id) return spec.id;
	if (classifyModel(spec.provider, spec.id).class !== "unknown") return spec.id;
	return classifyModel(spec.provider, wireId).class === "unknown" ? spec.id : wireId;
}

function resolveIdentity(spec: CatalogPolicyInputs): ModelIdentity {
	// Strict on purpose: ambiguous identity is a rule-authoring defect surfaced
	// at build/CI time, never silently degraded to `unknown`. Discovery
	// normalization opts into leniency through `classifyModel` directly.
	return classifyModel(spec.provider, policyModelId(spec));
}

// ---------------------------------------------------------------------------
// Axis application
// ---------------------------------------------------------------------------

interface AxisKeyInfo {
	records: readonly CompatRecordName[];
}

let keyRecords: Record<string, AxisKeyInfo> | undefined;

function getKeyRecords(): Record<string, AxisKeyInfo> {
	if (!keyRecords) {
		keyRecords = {};
		for (const directive in AXES) {
			const axis = AXES[directive];
			if (axis.set === "wire" && axis.records) {
				keyRecords[axis.key] = { records: axis.records };
			}
		}
	}
	return keyRecords;
}

/**
 * Assigns resolved wire axes onto a freshly-detected compat record. An axis
 * lands only when the model's API maps to one of the axis's declared records
 * — the axes table is the single applicability authority, so optional keys
 * absent from the detected baseline still land.
 */
function applyWireAxes(compat: object, wire: Record<string, unknown>, api: Api): void {
	const records = API_COMPAT_RECORDS[api];
	if (!records) return;
	const info = getKeyRecords();
	for (const key in wire) {
		const meta = info[key];
		if (!meta?.records.some(record => records.includes(record))) continue;
		Reflect.set(compat, key, wire[key]);
	}
}
/**
 * Preserves legacy per-key merge semantics for map-valued effort remaps: a
 * cascade-provided `reasoningEffortMap` is the detected base and sparse spec
 * overrides overlay it key by key (spec keys win, unseen keys survive).
 */
function overlayEffortMapAxis(
	compat: { reasoningEffortMap: Partial<Record<Effort, string>> },
	axes: ResolvedAxes,
	specCompat: OpenAICompat | undefined,
): void {
	const axisMap = effortRecord(axes.wire.reasoningEffortMap);
	if (axisMap && specCompat?.reasoningEffortMap) {
		compat.reasoningEffortMap = { ...axisMap, ...specCompat.reasoningEffortMap };
	}
}

function effortList(value: unknown): readonly Effort[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const out: Effort[] = [];
	for (const entry of value) {
		const effort = THINKING_EFFORTS.find(candidate => candidate === entry);
		if (effort === undefined) return undefined;
		out.push(effort);
	}
	return out;
}

function effortValue(value: unknown): Effort | undefined {
	return THINKING_EFFORTS.find(candidate => candidate === value);
}

function objectPayload(value: unknown): object | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;
}

function effortRecord(value: unknown): Partial<Record<Effort, string>> | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const out: Partial<Record<Effort, string>> = {};
	let any = false;
	for (const key in value) {
		const effort = effortValue(key);
		const mapped: unknown = Reflect.get(value, key);
		if (effort === undefined || typeof mapped !== "string") continue;
		out[effort] = mapped;
		any = true;
	}
	return any ? out : undefined;
}

function effortNumberRecord(value: unknown): Partial<Record<Effort, number>> | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const out: Partial<Record<Effort, number>> = {};
	let any = false;
	for (const key in value) {
		const effort = effortValue(key);
		const mapped: unknown = Reflect.get(value, key);
		if (effort === undefined || typeof mapped !== "number") continue;
		out[effort] = mapped;
		any = true;
	}
	return any ? out : undefined;
}

function thinkingMode(value: unknown): ThinkingConfig["mode"] | undefined {
	switch (value) {
		case "effort":
		case "budget":
		case "google-level":
		case "anthropic-adaptive":
		case "anthropic-budget-effort":
			return value;
		default:
			return undefined;
	}
}

// ---------------------------------------------------------------------------
// Detected baselines (layers 1+2) — ported from the legacy builders with
// pure identity/provider policy removed (rules own it).
// ---------------------------------------------------------------------------

const GLM_CODING_PLAN_STREAM_IDLE_TIMEOUT_MS = 600_000;
const LOCAL_OPENAI_COMPAT_STREAM_IDLE_TIMEOUT_MS = 300_000;

// Mechanism only: provider ids identify local/proxy endpoint shape, while
// loopback URL detection handles custom endpoints; neither is model policy.
const LOCAL_OPENAI_COMPAT_PROVIDERS: Record<string, true> = {
	"llama.cpp": true,
	"lm-studio": true,
	vllm: true,
	ollama: true,
};
const PROXY_OPENAI_COMPAT_PROVIDERS: Record<string, true> = { litellm: true, bifrost: true };

export function resolveReasoningDisableMode(
	thinkingFormat: ResolvedOpenAISharedCompat["thinkingFormat"],
): ResolvedOpenAISharedCompat["reasoningDisableMode"] {
	switch (thinkingFormat) {
		case "openrouter":
			return "openrouter-enabled-false";
		case "zai":
		case "kimi":
			return "zai-thinking-disabled";
		case "qwen":
			return "qwen-enable-thinking-false";
		case "qwen-chat-template":
			return "qwen-template-false";
		case "chat-template":
			return "chat-template-thinking-false";
		default:
			return "lowest-effort";
	}
}

/** Strict official-OpenAI check: provider id `openai` and an `api.openai.com` host. */
function isOfficialOpenAIEndpoint(provider: string, baseUrl: string): boolean {
	if (provider !== "openai") return false;
	if (!baseUrl) return true;
	try {
		return new URL(baseUrl).hostname === "api.openai.com";
	} catch {
		return false;
	}
}

/** Endpoint facts shared by a provider's catalog rows; model identity stays row-specific. */
class OpenAIEndpoint {
	readonly hosts;
	readonly official: boolean;
	readonly loopback: boolean;
	/** The provider id or URL matches some known host class. */
	readonly knownHost: boolean;

	constructor(provider: string, baseUrl: string) {
		this.hosts = classifyEndpointHosts(provider, baseUrl);
		this.official = isOfficialOpenAIEndpoint(provider, baseUrl);
		this.loopback = hasLocalLoopbackBaseUrl(baseUrl);
		let knownHost = false;
		for (const host in this.hosts.model) knownHost ||= this.hosts.model[host as KnownHost];
		this.knownHost = knownHost;
	}
}

// Both inputs matter: a custom provider on the same URL inherits URL matches, not a native provider's flags.
const endpointsByUrl = new Map<string, Map<string, OpenAIEndpoint>>();
const MAX_ENDPOINTS = 256;
let endpointCount = 0;

function openAIEndpoint(provider: string, baseUrl: string): OpenAIEndpoint {
	let providers = endpointsByUrl.get(baseUrl);
	const cached = providers?.get(provider);
	if (cached) return cached;
	if (endpointCount >= MAX_ENDPOINTS) {
		endpointsByUrl.clear();
		endpointCount = 0;
		providers = undefined;
	}
	if (!providers) endpointsByUrl.set(baseUrl, (providers = new Map()));
	const endpoint = new OpenAIEndpoint(provider, baseUrl);
	providers.set(provider, endpoint);
	endpointCount++;
	return endpoint;
}

/** Hostname of `baseUrl` without a trailing root dot, and whether it is HTTPS; `undefined` when it does not parse. */
function parseHost(baseUrl: string | undefined): { hostname: string; https: boolean } | undefined {
	if (!baseUrl) return undefined;
	try {
		const url = new URL(baseUrl);
		return { hostname: url.hostname.replace(/\.$/, ""), https: url.protocol === "https:" };
	} catch {
		return undefined;
	}
}

/** Azure's own domain. A resource name under it can carry another host class's URL marker (`copilot-api.`, `dashscope`). */
function isAzureHostname(hostname: string | undefined): boolean {
	return hostname === "azure.com" || hostname?.endsWith(".azure.com") === true;
}

/**
 * Kimi's tool-turn placeholders — `"."` content and `"."` `reasoning_content`
 * on a tool-call turn that has neither — were added for Kimi on OpenRouter and
 * OpenCode. They hold at the hosts omp knows: a URL that matches a known host
 * class other than Azure OpenAI's (a proxy that names such a host in its URL
 * counts as that host, as everywhere in `hosts.ts`), or an HTTPS host the
 * provider lists in `endpoint-hosts`. Every other address — a gateway, a proxy
 * naming no known host, any Azure address — gets neither dot: `content` goes
 * out `""`, and `reasoning_content` goes out `""` where the encoder fills that
 * field and is left out where it does not. Kimi on Azure AI Foundry accepts
 * that, and copies a `"."` it is given into its next reply. Synthetic
 * reasoning stays allowed there, so after a model switch a reasoning Kimi
 * model under `moonshot` or `deepseek` gets the earlier model's tool-turn
 * thinking in `reasoning_content`, as at Fireworks (a provider whose thinking
 * format has no tool-turn filler, such as Qwen's, still sends it as visible
 * text).
 * The provider's bundled base URL does not count: `gen:models` bakes these
 * flags while it rewrites `models.json`, so a provider new to that file would
 * bake differently on its first and second run.
 */
function kimiTakesToolTurnPlaceholders(baseUrl: string, endpoint: OpenAIEndpoint, axes: ResolvedAxes): boolean {
	const parsed = parseHost(baseUrl);
	if (isAzureHostname(parsed?.hostname)) return false;
	for (const host in endpoint.hosts.url) {
		if (host !== "azureOpenAI" && endpoint.hosts.url[host as KnownHost]) return true;
	}
	// The rule compiler validates `endpoint-hosts` as an array of strings.
	const declared = axes.catalog.endpointHosts as readonly string[] | undefined;
	return parsed?.https === true && declared?.includes(parsed.hostname) === true;
}

interface OpenAIDetection {
	facts: IdentityFacts;
	endpoint: OpenAIEndpoint;
	isZai: boolean;
	isZhipu: boolean;
	isMoonshotNative: boolean;
	isOpenCodeHost: boolean;
	isOpenCodeProvider: boolean;
	isDirectDeepseekApi: boolean;
	isDeepseekReasoning: boolean;
	isDirectDeepseekReasoning: boolean;
	isVenice: boolean;
	requiresEnabledThinking: boolean;
	isXiaomiMimo: boolean;
	isLocalOpenAICompatBackend: boolean;
	isLocalServingBackend: boolean;
	isOpenRouter: boolean;
	/** A Kimi model at a host that takes its tool-turn placeholders ({@link kimiTakesToolTurnPlaceholders}). */
	isKimiPlaceholderHost: boolean;
}

function detectOpenAI(
	spec: ModelSpec<"openai-completions" | "openrouter">,
	facts: IdentityFacts,
	axes: ResolvedAxes,
	reasoningCapable: boolean,
): OpenAIDetection {
	const provider = spec.provider;
	const backendProvider = spec.providerType ?? provider;
	const endpoint = openAIEndpoint(provider, spec.baseUrl);
	const isZai = endpoint.hosts.model.zai;
	const isZhipu = endpoint.hosts.model.zhipu;
	const isMoonshotNative = endpoint.hosts.model.moonshotNative;
	const isXiaomiHost = endpoint.hosts.model.xiaomi;
	const isDirectDeepseekApi = endpoint.hosts.model.deepseekDirect;
	const isDeepseekFamily = endpoint.hosts.model.deepseekFamily || facts.is("deepseek");
	const isDeepseekReasoning = isDeepseekFamily && reasoningCapable;
	const isLocalOpenAICompatBackend =
		PROXY_OPENAI_COMPAT_PROVIDERS[backendProvider] !== true &&
		(LOCAL_OPENAI_COMPAT_PROVIDERS[backendProvider] === true || endpoint.loopback);
	return {
		facts,
		endpoint,
		isZai,
		isZhipu,
		isMoonshotNative,
		isOpenCodeHost: endpoint.hosts.model.opencode,
		isOpenCodeProvider: provider === "opencode-go" || provider === "opencode-zen",
		isDirectDeepseekApi,
		isDeepseekReasoning,
		isDirectDeepseekReasoning: isDirectDeepseekApi && isDeepseekReasoning,
		isVenice: endpoint.hosts.model.venice,
		requiresEnabledThinking: isMoonshotNative && facts.is("kimi") && facts.family("k2.7-code"),
		isXiaomiMimo: isXiaomiHost && facts.is("mimo"),
		isLocalOpenAICompatBackend,
		isLocalServingBackend: isLocalOpenAICompatBackend || endpoint.loopback,
		isOpenRouter: endpoint.hosts.model.openrouter,
		isKimiPlaceholderHost: facts.is("kimi") && kimiTakesToolTurnPlaceholders(spec.baseUrl, endpoint, axes),
	};
}

/**
 * Detected chat-completions baseline. Pure identity policy (Kimi max-token
 * behavior, DeepSeek reasoning-content contracts, Qwen dialects, sampling
 * restrictions, effort maps, markup healers, …) is rule-owned and absent
 * here; compound host×identity branches remain, keyed on identity fields.
 */
function detectOpenAICompat(
	spec: ModelSpec<"openai-completions" | "openrouter">,
	d: OpenAIDetection,
	reasoningCapable: boolean,
): ResolvedOpenAICompat {
	const provider = spec.provider;
	const { endpoint, facts } = d;
	const isCerebras = endpoint.hosts.model.cerebras;
	const isCerebrasHost = endpoint.hosts.url.cerebras;
	const isKilo = endpoint.hosts.model.kilo;
	const isAlibaba = endpoint.hosts.model.alibabaDashscope;
	const isXiaomiHost = endpoint.hosts.model.xiaomi;
	const isGrok = endpoint.hosts.model.xai;
	const isMistral = endpoint.hosts.model.mistral;
	const isGoogleAistudioOpenAI = endpoint.hosts.url.googleAistudio;
	const isOpenAIHost = endpoint.hosts.model.openai;
	const isAzureHost = endpoint.hosts.model.azureOpenAI;
	const isVercelGateway = endpoint.hosts.model.vercelAIGateway;
	const isTogether = endpoint.hosts.model.together;
	const isFireworks = endpoint.hosts.url.fireworks;
	const isGroqHost = endpoint.hosts.model.groq;
	const isMiniMaxHost = endpoint.hosts.model.minimax;
	const isQwenPortal = endpoint.hosts.model.qwenPortal;
	const isMoonshotKimi = facts.is("kimi") && d.isMoonshotNative;
	const isMoonshotKimiK3 = isMoonshotKimi && facts.family("k3");
	const usesMoonshotKimiPreservedThinking = isMoonshotKimi && facts.family("k2.6");
	const isAnthropicModel = endpoint.hosts.model.anthropic || facts.is("anthropic");
	const isQwen = facts.is("qwen");
	const isDeepseekFamily = endpoint.hosts.model.deepseekFamily || facts.is("deepseek");
	const supportsZaiReasoningEffort = (d.isZai || d.isZhipu) && facts.is("glm") && facts.revGte("5.2");

	const isNonStandard =
		isCerebras ||
		isGrok ||
		isMistral ||
		isGoogleAistudioOpenAI ||
		endpoint.hosts.url.chutes ||
		endpoint.hosts.url.deepseekFamily ||
		isFireworks ||
		isAlibaba ||
		d.isZai ||
		d.isZhipu ||
		isKilo ||
		isQwen ||
		isXiaomiHost ||
		d.isMoonshotNative ||
		d.isOpenCodeHost;

	const useMaxTokens =
		isMistral ||
		d.isMoonshotNative ||
		d.isZai ||
		d.isZhipu ||
		endpoint.hosts.url.chutes ||
		isFireworks ||
		d.isDirectDeepseekApi;

	const supportsPromptCacheBreakpoints = endpoint.official && facts.is("openai") && facts.revGte("5.6");

	const supportsMultipleSystemMessagesDefault =
		!isMiniMaxHost &&
		!isAlibaba &&
		!isQwenPortal &&
		!isQwen &&
		(isOpenAIHost ||
			isAzureHost ||
			d.isOpenRouter ||
			isCerebras ||
			isTogether ||
			isFireworks ||
			isGroqHost ||
			isDeepseekFamily ||
			isMistral ||
			isGrok ||
			d.isZai ||
			d.isZhipu ||
			provider === "github-copilot" ||
			provider === "zenmux");

	// URL-keyed watchdogs: they also cover custom provider ids pointed at these
	// hosts, which provider-keyed rules (`stream-idle-timeout-ms` in
	// classes/{glm,kimi,mimo}.kdl) cannot match. KDL rules override them.
	const streamIdleTimeoutMs =
		facts.is("glm") &&
		facts.revGte("5") &&
		!facts.family("vision") &&
		(endpoint.hosts.url.zai || endpoint.hosts.url.zhipu || endpoint.hosts.url.opencode)
			? GLM_CODING_PLAN_STREAM_IDLE_TIMEOUT_MS
			: facts.is("mimo") && endpoint.hosts.url.xiaomi
				? 300_000
				: reasoningCapable &&
					  facts.is("kimi") &&
					  (facts.family("k3") || facts.family("k2.7-code")) &&
					  endpoint.hosts.url.moonshotNative
					? 300_000
					: reasoningCapable && facts.is("deepseek") && endpoint.hosts.url.deepseekDirect
						? 300_000
						: d.isLocalServingBackend
							? LOCAL_OPENAI_COMPAT_STREAM_IDLE_TIMEOUT_MS
							: undefined;

	const wireModelIdMode: ResolvedOpenAISharedCompat["wireModelIdMode"] = endpoint.hosts.url.openrouter
		? "openrouter"
		: "raw";

	// Provider and lineage formats are rule-owned; endpoint-only dialects remain here.
	const thinkingFormat: ResolvedOpenAISharedCompat["thinkingFormat"] =
		(facts.is("kimi") && !facts.family("k3") && endpoint.hosts.url.moonshotNative) ||
		endpoint.hosts.url.zai ||
		endpoint.hosts.url.zhipu ||
		(facts.is("mimo") && endpoint.hosts.url.xiaomi)
			? "zai"
			: endpoint.hosts.url.openrouter
				? "openrouter"
				: isQwen && endpoint.hosts.url.nvidia
					? "qwen-chat-template"
					: isQwen && (isFireworks || endpoint.hosts.url.venice)
						? "openai"
						: (endpoint.hosts.url.alibabaDashscope && !isAzureHostname(parseHost(spec.baseUrl)?.hostname)) ||
							  isQwen
							? "qwen"
							: "openai";

	return {
		supportsStore: !isNonStandard,
		supportsDeveloperRole: isOpenAIHost || isAzureHost,
		supportsMultipleSystemMessages: supportsMultipleSystemMessagesDefault,
		supportsReasoningEffort: !isGrok && !d.isXiaomiMimo && (!(d.isZai || d.isZhipu) || supportsZaiReasoningEffort),
		trustExplicitThinkingOnly: undefined,
		supportsReasoningParams: true,
		reasoningOpaqueReplay: false,
		encryptedReasoningTrace: false,
		supportsSamplingParams: true,
		samplingParameters: STANDARD_SAMPLING_PARAMETERS,
		supportsPenaltyAndStopParams: !(isGrok && reasoningCapable),
		reasoningEffortMap: {},
		supportsUsageInStreaming: !isCerebrasHost,
		alwaysSendMaxTokens: facts.is("kimi"),
		disableReasoningOnForcedToolChoice: (facts.is("kimi") && !isMoonshotKimiK3) || isAnthropicModel,
		disableReasoningOnToolChoice: isDeepseekFamily && reasoningCapable && !d.isOpenRouter,
		disableReasoningWithTools: false,
		supportsToolChoice: !d.isDirectDeepseekReasoning,
		supportsForcedToolChoice: !d.requiresEnabledThinking && !(d.isOpenCodeHost && d.isDeepseekReasoning),
		supportsNamedToolChoice: true,
		maxTokensField: useMaxTokens ? "max_tokens" : "max_completion_tokens",
		requiresToolResultName: isMistral,
		requiresAssistantAfterToolResult: isMistral,
		foldUserAfterToolResult: false,
		wrapToolResultJson: false,
		splitToolCalls: false,
		requiresThinkingAsText: isMistral,
		requiresMistralToolIds: isMistral,
		thinkingFormat,
		kimiApiFormat: undefined,
		reasoningDisableMode: d.isVenice ? "venice-disable-thinking" : resolveReasoningDisableMode(thinkingFormat),
		omitReasoningEffort: false,
		includeEncryptedReasoning: true,
		filterReasoningHistory: false,
		thinkingKeep: usesMoonshotKimiPreservedThinking ? "all" : undefined,
		reasoningContentField: "reasoning_content",
		mistralReasoningContentParts: undefined,
		requiresReasoningContentForToolCalls:
			(facts.is("kimi") && !d.isOpenCodeProvider) ||
			(isDeepseekFamily && reasoningCapable) ||
			d.isXiaomiMimo ||
			(d.isOpenRouter && reasoningCapable),
		requiresReasoningContentForAllAssistantTurns:
			!facts.is("kimi") && ((isDeepseekFamily && reasoningCapable) || d.isXiaomiMimo) && !d.isOpenRouter,
		allowsSyntheticReasoningContentForToolCalls:
			facts.is("kimi") || ((!isDeepseekFamily || !reasoningCapable) && !d.isXiaomiMimo),
		// Present as a key so models.yml `compat` can set it; `""` for Kimi off its placeholder hosts, else unset
		// unless configured.
		syntheticReasoningContentFallback: facts.is("kimi") && !d.isKimiPlaceholderHost ? "" : undefined,
		replayReasoningContent: d.isLocalOpenAICompatBackend,
		qwenPreserveThinking:
			(thinkingFormat === "qwen" || thinkingFormat === "qwen-chat-template") && d.isLocalOpenAICompatBackend,
		// Template effort support is a reviewed backend × model contract in KDL.
		qwenTemplateReasoningEffort: false,
		requiresAssistantContentForToolCalls: facts.is("kimi") ? d.isKimiPlaceholderHost : d.isDirectDeepseekReasoning,
		cacheControlFormat: d.isOpenRouter && isAnthropicModel ? "anthropic" : undefined,
		supportsPromptCacheBreakpoints,
		promptCacheBreakpointTtl: supportsPromptCacheBreakpoints ? "30m" : undefined,
		openRouterRouting: undefined,
		vercelGatewayRouting: undefined,
		isOpenRouterHost: d.isOpenRouter,
		wireModelIdMode,
		isVercelGatewayHost: isVercelGateway,
		supportsStrictMode:
			endpoint.hosts.url.openai ||
			endpoint.hosts.url.azureOpenAI ||
			endpoint.hosts.url.cerebras ||
			endpoint.hosts.url.together ||
			endpoint.hosts.url.openrouter ||
			endpoint.hosts.url.deepseekFamily,
		extraBody: undefined,
		toolStrictMode: isCerebrasHost ? "all_strict" : "mixed",
		toolSchemaFlavor:
			d.isMoonshotNative || facts.is("kimi")
				? "moonshot-mfjs"
				: d.isLocalOpenAICompatBackend
					? "grammar"
					: undefined,
		// Present as a key so rules and models.yml `compat` can set it; the local
		// engine providers declare 0 in their KDL. A loopback URL alone keeps the default.
		streamFirstEventTimeoutMs: undefined,
		streamIdleTimeoutMs,
		neutralizeDeepseekSpecialTokens: false,
		// Present as a key so models.yml `compat` can set it; unset unless a rule assigns it.
		stripThinkingHistory: undefined,
		// URL-derived like the Responses field; unset off the official OpenAI API.
		officialEndpoint: endpoint.official || undefined,
		streamMarkupHealingPattern: detectStreamMarkupHealing(endpoint),
		reasoningDeltasMayBeCumulative: false,
		emptyLengthFinishIsContextError: false,
		usesOpenAIToolCallIdLimit: false,
		// Present as keys so models.yml `compat` can set them; unset unless a rule assigns them.
		promptCacheSessionHeader: undefined,
		sessionHeader: undefined,
		dropThinkingWhenReasoningEffort: false,
		nativeKimiK3Reasoning: false,
		zaiReasoningEffortDialect: false,
		// URL-keyed like the watchdog above so custom providers on Z.ai hosts are covered. KDL rules override it.
		zaiPreservedThinking:
			facts.is("glm") && facts.revGte("4.7") && (endpoint.hosts.url.zai || endpoint.hosts.url.zhipu),
		clampOutputToModelMax: d.isLocalOpenAICompatBackend,
		stripImageInput: false,
		rejectRootObjectUnion: false,
		retryWithoutStrictOnGrammarError: false,
		supportsPromptCacheKey: false,
	};
}

/**
 * Default leaked-markup healer: official OpenAI heals nothing; everything else
 * heals reasoning only. A tool-call grammar (`dsml`, `kimi`) turns text into
 * calls, so only a `stream-markup-healing-pattern` rule naming a host without
 * working tool calls assigns one.
 */
function detectStreamMarkupHealing(endpoint: OpenAIEndpoint): ResolvedOpenAISharedCompat["streamMarkupHealingPattern"] {
	return endpoint.official ? undefined : "thinking";
}

function fixupOpenAICompat(
	spec: ModelSpec<"openai-completions" | "openrouter">,
	compat: ResolvedOpenAICompat,
	d: OpenAIDetection,
	axes: ResolvedAxes,
): void {
	const deepseekThinking = compat.extraBody?.thinking;
	if (
		d.isDirectDeepseekReasoning &&
		typeof deepseekThinking === "object" &&
		deepseekThinking !== null &&
		"type" in deepseekThinking &&
		deepseekThinking.type === "enabled"
	) {
		const extraBody = { ...compat.extraBody };
		delete extraBody.thinking;
		compat.extraBody = Object.keys(extraBody).length > 0 ? extraBody : undefined;
	}
	if (spec.compat?.reasoningDisableMode === undefined && !("reasoningDisableMode" in axes.wire)) {
		compat.reasoningDisableMode = d.requiresEnabledThinking
			? "omit"
			: d.isDirectDeepseekReasoning
				? "zai-thinking-disabled"
				: d.isVenice
					? "venice-disable-thinking"
					: resolveReasoningDisableMode(compat.thinkingFormat);
	}
	if (
		spec.compat?.omitReasoningEffort === undefined &&
		!("omitReasoningEffort" in axes.wire) &&
		!compat.supportsReasoningEffort
	) {
		compat.omitReasoningEffort = true;
	}

	const axisWhenThinking = compatReasoning(spec, axes) ? objectPayload(axes.wire.whenThinking) : undefined;
	const whenThinkingPolicy =
		spec.compat?.whenThinking ??
		axisWhenThinking ??
		(d.isDirectDeepseekReasoning ? { extraBody: { ...compat.extraBody, thinking: { type: "enabled" } } } : undefined);
	if (whenThinkingPolicy) {
		const variant: ResolvedOpenAICompat = { ...compat, whenThinking: undefined };
		applyCompatOverrides(variant, whenThinkingPolicy);
		if (Reflect.get(whenThinkingPolicy, "reasoningDisableMode") === undefined) {
			variant.reasoningDisableMode = d.isVenice
				? "venice-disable-thinking"
				: resolveReasoningDisableMode(variant.thinkingFormat);
		}
		if (Reflect.get(whenThinkingPolicy, "omitReasoningEffort") === undefined && !variant.supportsReasoningEffort) {
			variant.omitReasoningEffort = true;
		}
		compat.whenThinking = variant;
	} else {
		compat.whenThinking = undefined;
	}
}

function resolveOpenAICompletionsPolicy(
	spec: ModelSpec<"openai-completions" | "openrouter">,
	facts: IdentityFacts,
	axes: ResolvedAxes,
): ResolvedOpenAICompat {
	const reasoningCapable = compatReasoning(spec, axes);
	const d = detectOpenAI(spec, facts, axes, reasoningCapable);
	const compat = detectOpenAICompat(spec, d, reasoningCapable);
	applyWireAxes(compat, axes.wire, "openai-completions");
	applyCompatOverrides(compat, spec.compat);
	overlayEffortMapAxis(compat, axes, spec.compat);
	fixupOpenAICompat(spec, compat, d, axes);
	return compat;
}

/** Detected Responses-API baseline (ported from `buildOpenAIResponsesCompat`). */
function resolveOpenAIResponsesPolicy(
	spec: ModelSpec<"openai-responses" | "azure-openai-responses" | "openai-codex-responses" | "openrouter">,
	facts: IdentityFacts,
	axes: ResolvedAxes,
	api: Api,
): ResolvedOpenAIResponsesCompat {
	const baseUrl = spec.baseUrl ?? "";
	const provider = spec.provider;
	const backendProvider = spec.providerType ?? provider;
	const endpoint = openAIEndpoint(provider, baseUrl);
	const isAzure = endpoint.hosts.model.azureOpenAI;
	const isOpenRouter = endpoint.hosts.model.openrouter;
	const isOpenAIUrl = endpoint.hosts.url.openai;
	const isVercelGateway = endpoint.hosts.model.vercelAIGateway;
	const isXaiHost = endpoint.hosts.model.xai;
	const supportsPromptCacheBreakpoints = endpoint.official && facts.is("openai") && facts.revGte("5.6");
	const thinkingFormat: ResolvedOpenAISharedCompat["thinkingFormat"] = isOpenRouter ? "openrouter" : "openai";
	const reasoningCapable = compatReasoning(spec, axes);
	const isLocalServingBackend =
		(PROXY_OPENAI_COMPAT_PROVIDERS[backendProvider] !== true &&
			LOCAL_OPENAI_COMPAT_PROVIDERS[backendProvider] === true) ||
		endpoint.loopback;
	const isAnthropicModel = facts.is("anthropic");
	const isDeepseekFamily = facts.is("deepseek");

	const compat: ResolvedOpenAIResponsesCompat = {
		supportsDeveloperRole: isAzure || isOpenAIUrl || endpoint.hosts.url.githubCopilot,
		supportsStrictMode:
			isAzure ||
			endpoint.hosts.url.openai ||
			endpoint.hosts.url.azureOpenAI ||
			endpoint.hosts.url.cerebras ||
			endpoint.hosts.url.together ||
			endpoint.hosts.url.openrouter ||
			endpoint.hosts.url.deepseekFamily,
		supportsReasoningEffort: !isXaiHost,
		trustExplicitThinkingOnly: undefined,
		supportsLongPromptCacheRetention: isOpenAIUrl,
		supportsPromptCacheBreakpoints,
		promptCacheBreakpointTtl: supportsPromptCacheBreakpoints ? "30m" : undefined,
		// Provider ids are rule-owned; the URL arm keeps custom Azure endpoints paired.
		strictResponsesPairing: endpoint.hosts.url.azureOpenAI,
		// Azure's provider id alone only implies support while its endpoint is
		// resolved at runtime; an explicit non-Azure baseUrl is a proxy, like Codex.
		supportsImageDetailOriginal:
			isOpenAIUrl || endpoint.hosts.url.azureOpenAI || (isAzure && !baseUrl) || endpoint.hosts.url.openaiCodex,
		supportsVideoRead: undefined,
		supportsReasoningSummary: !isXaiHost,
		statefulResponses: undefined,
		supportsAllTurnsReasoningContext: false,
		supportsConfigurationUpdate: false,
		supportsSteering: false,
		uncachedInstructions: false,
		supportsAdditionalTools: false,
		requiresReasoningOffJuiceInstruction: false,
		stripImageInput: false,
		reasoningEffortMap: {},
		supportsReasoningParams: true,
		supportsSamplingParams: true,
		samplingParameters: STANDARD_SAMPLING_PARAMETERS,
		supportsPenaltyAndStopParams: !isXaiHost,
		thinkingFormat,
		reasoningDisableMode: resolveReasoningDisableMode(thinkingFormat),
		omitReasoningEffort: false,
		includeEncryptedReasoning: true,
		filterReasoningHistory: false,
		disableReasoningOnForcedToolChoice: facts.is("kimi"),
		disableReasoningOnToolChoice: isDeepseekFamily && reasoningCapable && !isOpenRouter,
		disableReasoningWithTools: false,
		supportsToolChoice: true,
		supportsForcedToolChoice: true,
		supportsNamedToolChoice: true,
		reasoningContentField: "reasoning_content",
		requiresReasoningContentForToolCalls:
			(facts.is("kimi") || (isDeepseekFamily && reasoningCapable) || (isOpenRouter && reasoningCapable)) &&
			reasoningCapable,
		requiresReasoningContentForAllAssistantTurns: isDeepseekFamily && reasoningCapable && !isOpenRouter,
		allowsSyntheticReasoningContentForToolCalls: !isDeepseekFamily || !reasoningCapable,
		syntheticReasoningContentFallback: undefined,
		replayReasoningContent: false,
		qwenPreserveThinking: false,
		qwenTemplateReasoningEffort: false,
		requiresThinkingAsText: false,
		requiresMistralToolIds: false,
		requiresToolResultName: false,
		requiresAssistantAfterToolResult: false,
		foldUserAfterToolResult: false,
		wrapToolResultJson: false,
		splitToolCalls: false,
		requiresAssistantContentForToolCalls: facts.is("kimi"),
		openRouterRouting: undefined,
		vercelGatewayRouting: undefined,
		isOpenRouterHost: isOpenRouter,
		isVercelGatewayHost: isVercelGateway,
		wireModelIdMode: isOpenRouter ? "openrouter" : "raw",
		toolSchemaFlavor: facts.is("kimi") ? "moonshot-mfjs" : undefined,
		alwaysSendMaxTokens: facts.is("kimi"),
		clampOutputToModelMax:
			PROXY_OPENAI_COMPAT_PROVIDERS[backendProvider] !== true &&
			(LOCAL_OPENAI_COMPAT_PROVIDERS[backendProvider] === true || endpoint.loopback),
		supportsObfuscationOptOut: isOpenAIUrl || provider === "openai",
		storeResponses: false,
		connectionBoundNativeHistory: false,
		// The Codex backend is official at the URL its requests default to when `baseUrl` is unset, and at paths
		// under it such as `/codex` and `/codex/responses`, which its requests resolve to the same endpoint.
		officialEndpoint: endpoint.official || (api === "openai-codex-responses" && isOfficialCodexApiUrl(baseUrl)),
		harmonyLeakMitigation: false,
		rejectRootObjectUnion: false,
		retryWithoutStrictOnGrammarError: false,
		cacheControlFormat: isOpenRouter && isAnthropicModel ? "anthropic" : undefined,
		streamMarkupHealingPattern: detectStreamMarkupHealing(endpoint),
		reasoningDeltasMayBeCumulative: false,
		emptyLengthFinishIsContextError: false,
		usesOpenAIToolCallIdLimit: false,
		// Present as keys so models.yml `compat` can set them; unset unless a rule assigns them.
		promptCacheSessionHeader: undefined,
		sessionHeader: undefined,
		streamFirstEventTimeoutMs: undefined,
		streamIdleTimeoutMs: isLocalServingBackend
			? LOCAL_OPENAI_COMPAT_STREAM_IDLE_TIMEOUT_MS
			: spec.compat?.streamIdleTimeoutMs,
	};
	applyWireAxes(compat, axes.wire, api);
	applyCompatOverrides(compat, spec.compat);
	overlayEffortMapAxis(compat, axes, spec.compat);
	if (isXaiHost && "reasoningEffortMap" in axes.wire) {
		// The rules carry the canonical first-party xAI effort map; re-assert it
		// over stale spec/cache overrides and drop clamp keys the canonical map
		// no longer declares (xhigh-capable SKUs keep xhigh unmapped).
		const canonical = effortRecord(axes.wire.reasoningEffortMap) ?? {};
		compat.reasoningEffortMap = { ...compat.reasoningEffortMap, ...canonical };
		for (const key of [Effort.XHigh, Effort.Max]) {
			if (!(key in canonical)) delete compat.reasoningEffortMap[key];
		}
	}
	if (spec.compat?.reasoningDisableMode === undefined && !("reasoningDisableMode" in axes.wire)) {
		compat.reasoningDisableMode = resolveReasoningDisableMode(compat.thinkingFormat);
	}
	if (
		spec.compat?.omitReasoningEffort === undefined &&
		!("omitReasoningEffort" in axes.wire) &&
		!compat.supportsReasoningEffort
	) {
		compat.omitReasoningEffort = true;
	}
	if (
		provider === "xai-oauth" &&
		axes.wire.supportsReasoningEffort === true &&
		spec.compat?.supportsReasoningEffort !== false
	) {
		// Stale cached rows written before a SKU joined the effort-capable
		// rules still carry omitReasoningEffort; the rules are the live wire
		// contract.
		compat.supportsReasoningEffort = true;
		compat.omitReasoningEffort = false;
	}
	return compat;
}

type ResponsesOnlyCompat = Omit<ResolvedOpenAIResponsesCompat, keyof ResolvedOpenAISharedCompat>;

function pickResponsesOnly(compat: ResolvedOpenAIResponsesCompat): ResponsesOnlyCompat {
	return {
		supportsLongPromptCacheRetention: compat.supportsLongPromptCacheRetention,
		strictResponsesPairing: compat.strictResponsesPairing,
		supportsImageDetailOriginal: compat.supportsImageDetailOriginal,
		supportsVideoRead: compat.supportsVideoRead,
		supportsObfuscationOptOut: compat.supportsObfuscationOptOut,
		storeResponses: compat.storeResponses,
		toolNamePrefix: compat.toolNamePrefix,
		reasoningSummaryDefault: compat.reasoningSummaryDefault,
		connectionBoundNativeHistory: compat.connectionBoundNativeHistory,
		supportsAllTurnsReasoningContext: compat.supportsAllTurnsReasoningContext,
		supportsConfigurationUpdate: compat.supportsConfigurationUpdate,
		supportsSteering: compat.supportsSteering,
		uncachedInstructions: compat.uncachedInstructions,
		supportsAdditionalTools: compat.supportsAdditionalTools,
		officialEndpoint: compat.officialEndpoint,
		harmonyLeakMitigation: compat.harmonyLeakMitigation,
		cacheControlFormat: compat.cacheControlFormat,
		requiresReasoningOffJuiceInstruction: compat.requiresReasoningOffJuiceInstruction,
		supportsReasoningSummary: compat.supportsReasoningSummary,
		statefulResponses: compat.statefulResponses,
		isVercelGatewayHost: compat.isVercelGatewayHost,
	} satisfies ResponsesOnlyCompat;
}

function resolveAnthropicPolicy(
	spec: ModelSpec<"anthropic-messages">,
	facts: IdentityFacts,
	axes: ResolvedAxes,
): ResolvedAnthropicCompat {
	const baseUrl = spec.baseUrl;
	const official = isOfficialAnthropicApiUrl(baseUrl);
	const isCopilot = modelMatchesHost(spec, "githubCopilot");
	const isZenmux = modelMatchesHost(spec, "zenmux");
	const requiresThinkingEnabled = modelMatchesHost(spec, "moonshotNative") && facts.kimiMandatoryThinking;
	const bedrockMessagesApi = isBedrockAnthropicRoute(baseUrl);
	// Both routes reject the top-level tool `strict` field.
	const rejectsStrictTools = isAzureAnthropicRoute(baseUrl) || bedrockMessagesApi;
	const signingEndpoint = official || isCopilot || isZenmux || isAnthropicSigningProxyUrl(baseUrl);
	const compat: ResolvedAnthropicCompat = {
		officialEndpoint: official,
		signingEndpoint,
		supportsContextManagement: true,
		supportsServerCompaction: false,
		supportsMessageThreads: false,
		firstPartyProvider: false,
		honorsClaudeCodeBetaKillSwitch: false,
		supportsOutputEffort: true,
		disableStrictTools: rejectsStrictTools,
		// Present as a key so models.yml `compat` can set it; unset unless detected.
		bedrockMessagesApi: bedrockMessagesApi || undefined,
		disableAdaptiveThinking: false,
		allowAnthropicHeaderOverrides: false,
		supportsEagerToolInputStreaming: official,
		supportsLongCacheRetention: official,
		supportsMidConversationSystem: official && !facts.family("sonnet") && facts.anthropicAdaptiveGenAtLeast("4.8"),
		supportsTurnScopedSystem: false,
		supportsMidConversationToolChanges: false,
		supportsPerMessageEffort: false,
		supportsThinkingDisplayUpdates: false,
		supportsThinkingBindingControls: false,
		supportsBetweenToolsThinking: false,
		supportsForcedToolChoice: !requiresThinkingEnabled && !facts.family("fable", "mythos"),
		supportsSamplingParams: true,
		requiresToolResultId: false,
		requiresThinkingEnabled,
		requiresThinkingPresence: false,
		replayUnsignedThinking:
			!signingEndpoint && (compatReasoning(spec, axes) || modelMatchesHost(spec, "deepseekFamily")),
		escapeBuiltinToolNames: false,
		injectClaudeCodeInstruction: true,
		stripImageInput: false,
		// Unset means "canonical Anthropic image contract"; the request builder
		// owns those numbers. The keys must exist for a KDL rule or a
		// user-authored `compat` block to override them.
		maxImageDimension: undefined,
		maxImagePayloadBytes: undefined,
		// Present as keys so models.yml `compat` can set them; unset unless a rule assigns them.
		stripThinkingHistory: undefined,
		fastMode: undefined,
		additiveSessionHeader: undefined,
		disabledThinking: undefined,
		supportsNoneToolChoice: undefined,
		streamIdleTimeoutMs: spec.compat?.streamIdleTimeoutMs,
	};
	applyWireAxes(compat, axes.wire, "anthropic-messages");
	applyCompatOverrides(compat, spec.compat);
	// A signing endpoint declared in models.yml refuses unsigned thinking like a detected one, unless the same
	// block sets the replay explicitly.
	if (spec.compat?.signingEndpoint && spec.compat.replayUnsignedThinking === undefined) {
		compat.replayUnsignedThinking = false;
	}
	return compat;
}

const BEDROCK_REASONING_STREAM_IDLE_TIMEOUT_MS = 600_000;
function resolveBedrockPolicy(spec: ModelSpec<"bedrock-converse-stream">, axes: ResolvedAxes): ResolvedBedrockCompat {
	// Prompt-cache checkpoint tables are rule-owned (class/family/revision
	// rules under `on "amazon-bedrock"`); the baseline is the conservative
	// no-checkpoint shape.
	const compat: ResolvedBedrockCompat = {
		promptCacheMode: "none",
		supportsServerCompaction: false,
		supportsLongPromptCacheRetention: false,
		supportsReasoningSummary: false,
		promptCacheMinimumTokens: 0,
		promptCacheMaximumCheckpoints: 0,
		supportsForcedToolChoice: true,
		// Opt-out: every prefix-bound Claude line on Converse takes the controls,
		// including custom Bedrock-wire providers; KDL or models.yml sets `false`.
		supportsThinkingBindingControls: true,
	};
	// Reasoning capability is a mechanism gate; adaptive-lineage duration is rule-owned.
	compat.streamIdleTimeoutMs = compatReasoning(spec, axes) ? BEDROCK_REASONING_STREAM_IDLE_TIMEOUT_MS : undefined;
	applyWireAxes(compat, axes.wire, "bedrock-converse-stream");
	applyCompatOverrides(compat, spec.compat);
	return compat;
}

function resolveOllamaPolicy(spec: ModelSpec<"ollama-chat">, axes: ResolvedAxes): ResolvedOllamaCompat {
	const compat: ResolvedOllamaCompat = {
		stripThinkingHistory: false,
		supportsSamplingParams: undefined,
		// Reasoning only; a tool-call grammar is a rule's to assign (see `detectStreamMarkupHealing`).
		streamMarkupHealingPattern: "thinking",
	};
	applyWireAxes(compat, axes.wire, "ollama-chat");
	applyCompatOverrides(compat, spec.compat);
	return compat;
}

function resolveGoogleInteractionsPolicy(
	spec: ModelSpec<"google-interactions">,
	axes: ResolvedAxes,
): ResolvedGoogleInteractionsCompat {
	const compat: ResolvedGoogleInteractionsCompat = { streamFunctionCallArguments: false };
	applyWireAxes(compat, axes.wire, "google-interactions");
	applyCompatOverrides(compat, spec.compat);
	return compat;
}

function resolveDevinPolicy(spec: ModelSpec<"devin-agent">, axes: ResolvedAxes): ResolvedDevinCompat {
	const compat: ResolvedDevinCompat = {
		// Rule-owned: `on-api "devin-agent"` in providers/devin.kdl opts in.
		trustExplicitThinkingOnly: false,
		modelRouter: false,
		supportsParallelToolCalls: false,
		temperatureFloor: undefined,
	};
	applyWireAxes(compat, axes.wire, "devin-agent");
	applyCompatOverrides(compat, spec.compat);
	return compat;
}

function resolveGooglePolicy(
	spec: ModelSpec<"google-generative-ai" | "google-vertex">,
	axes: ResolvedAxes,
): ResolvedGoogleCompat {
	const compat: ResolvedGoogleCompat = {
		supportsFunctionPartId: false,
		requiresSkipThoughtSignature: false,
		requiresSkipThoughtSignatureOnFirstFunctionCall: false,
		multimodalFunctionResponse: false,
		stripImageInput: false,
		// Unset means "no image contract": images go out as sent. Keys exist so
		// a KDL rule or a user `compat` block can declare one.
		maxImageDimension: undefined,
		maxImagePayloadBytes: undefined,
		// Unset keeps the bundled catalog rows byte-identical; the key must exist for `compat` overrides to apply.
		base64SkipThoughtSignature: undefined,
		streamFunctionCallArguments: undefined,
		supportsSamplingParams: undefined,
		samplingParameters: undefined,
	};
	applyWireAxes(compat, axes.wire, spec.api);
	applyCompatOverrides(compat, spec.compat);
	return compat;
}

// ---------------------------------------------------------------------------
// Thinking resolution
// ---------------------------------------------------------------------------

const DEFAULT_REASONING_EFFORTS: readonly Effort[] = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High];
const DEFAULT_REASONING_EFFORTS_WITH_XHIGH: readonly Effort[] = [...DEFAULT_REASONING_EFFORTS, Effort.XHigh];

function omitsWireReasoningEffort(api: Api, compat: CompatOf<Api>): boolean {
	if (api !== "openai-responses" && api !== "openai-codex-responses" && api !== "azure-openai-responses") {
		return false;
	}
	return compat !== undefined && "supportsReasoningEffort" in compat && compat.supportsReasoningEffort === false;
}

function readCompatEffortMap(compat: CompatOf<Api>): Partial<Record<Effort, string>> | undefined {
	if (compat === undefined || !("reasoningEffortMap" in compat)) return undefined;
	const map = compat.reasoningEffortMap;
	return map && Object.keys(map).length > 0 ? map : undefined;
}
/**
 * URL-keyed Fireworks effort remap: covers custom provider ids pointed at the
 * Fireworks host, which the `fireworks`/`firepass` `thinking-effort-map`
 * rules cannot match. Rule and configured maps override it.
 */
const FIREWORKS_THINKING_EFFORT_MAP: Readonly<Partial<Record<Effort, string>>> = {
	[Effort.Minimal]: "none",
};

/** Identity/API-derived default control mode; `thinking-mode` rules override. */
function defaultThinkingMode<TApi extends Api>(spec: ModelSpec<TApi>, facts: IdentityFacts): ThinkingConfig["mode"] {
	switch (spec.api) {
		case "google-generative-ai":
		case "google-vertex":
			// Gemini 3+ `google-level` is a `thinking-mode` rule in classes/gemini.kdl.
			return "budget";
		case "anthropic-messages":
			if (facts.is("anthropic")) {
				// Haiku stays on budget thinking until 5.5, its first adaptive generation.
				if (facts.revGte(facts.family("haiku") ? "5.5" : "4.6")) return "anthropic-adaptive";
				if (facts.family("opus") && facts.revGte("4.5")) return "anthropic-budget-effort";
			}
			return "budget";
		case "bedrock-converse-stream":
			if (facts.is("anthropic")) {
				if (facts.anthropicAdaptiveGenAtLeast("4.6")) return "anthropic-adaptive";
				if (facts.family("opus") && facts.revGte("4.5")) return "anthropic-budget-effort";
			}
			if (facts.is("openai")) return "effort";
			return "budget";
		default:
			return "effort";
	}
}

/** API/compat-generic fallback ladder for targets no rule covered. */
function fallbackEfforts<TApi extends Api>(spec: ModelSpec<TApi>, compat: CompatOf<TApi>): readonly Effort[] {
	if (spec.api === "anthropic-messages") return DEFAULT_REASONING_EFFORTS_WITH_XHIGH;
	if (spec.api === "bedrock-converse-stream") return DEFAULT_REASONING_EFFORTS;
	if (
		(spec.api === "openai-completions" || spec.api === "openrouter") &&
		compat !== undefined &&
		"thinkingFormat" in compat
	) {
		// Both dialects pass the effort string through unvalidated (top-level
		// field or template kwarg), so neither narrows the generic ladder.
		if (
			(compat.thinkingFormat === "openai" || compat.thinkingFormat === "chat-template") &&
			compat.supportsReasoningEffort
		) {
			return DEFAULT_REASONING_EFFORTS_WITH_XHIGH;
		}
		return DEFAULT_REASONING_EFFORTS;
	}
	if (
		spec.api === "openai-responses" ||
		spec.api === "openai-codex-responses" ||
		spec.api === "azure-openai-responses"
	) {
		return DEFAULT_REASONING_EFFORTS_WITH_XHIGH;
	}
	return DEFAULT_REASONING_EFFORTS;
}

function filterEffortMap(
	map: Partial<Record<Effort, string>>,
	efforts: readonly Effort[],
): Partial<Record<Effort, string>> | undefined {
	let filtered: Partial<Record<Effort, string>> | undefined;
	for (const effort of efforts) {
		const mapped = map[effort];
		if (mapped === undefined) continue;
		filtered ??= {};
		filtered[effort] = mapped;
	}
	return filtered;
}

interface RuleThinking {
	mode?: ThinkingConfig["mode"];
	efforts?: readonly Effort[];
	defaultLevel?: Effort;
	effortMap?: Partial<Record<Effort, string>>;
	effortBudgets?: Partial<Record<Effort, number>>;
	requiresEffort?: boolean;
	suppressWhenOff?: boolean;
	supportsDisplay?: boolean;
	prefixBinding?: boolean;
	upgradeNeutral?: boolean;
	unverified?: boolean;
}

function readRuleThinking(axes: ResolvedAxes): RuleThinking {
	const raw = axes.thinking;
	const out: RuleThinking = {};
	const mode = thinkingMode(raw.mode);
	if (mode !== undefined) out.mode = mode;
	const efforts = effortList(raw.efforts);
	if (efforts !== undefined) out.efforts = efforts;
	const defaultLevel = effortValue(raw.defaultLevel);
	if (defaultLevel !== undefined) out.defaultLevel = defaultLevel;
	const effortMap = effortRecord(raw.effortMap);
	if (effortMap !== undefined) out.effortMap = effortMap;
	const effortBudgets = effortNumberRecord(raw.effortBudgets);
	if (effortBudgets !== undefined) out.effortBudgets = effortBudgets;
	if (typeof raw.requiresEffort === "boolean") out.requiresEffort = raw.requiresEffort;
	if (typeof raw.suppressWhenOff === "boolean") out.suppressWhenOff = raw.suppressWhenOff;
	if (typeof raw.supportsDisplay === "boolean") out.supportsDisplay = raw.supportsDisplay;
	if (typeof raw.prefixBinding === "boolean") out.prefixBinding = raw.prefixBinding;
	if (typeof raw.upgradeNeutral === "boolean") out.upgradeNeutral = raw.upgradeNeutral;
	if (typeof raw.unverified === "boolean") out.unverified = raw.unverified;
	return out;
}

/**
 * Compat-time reasoning capability. `axes.reasoning` also promotes targets on
 * reviewed effort corrections (the cascade's thinking-axis gate), but compat
 * repairs missing or stale capability evidence only where the matching contract
 * opted in with `thinking-upgrade-neutral`. Otherwise explicit false is authoritative.
 */
function compatReasoning<TApi extends Api>(spec: ModelSpec<TApi>, axes: ResolvedAxes): boolean {
	if (spec.reasoning === true) return true;
	return axes.reasoning && readRuleThinking(axes).upgradeNeutral === true;
}

/** Identity-derived `requiresEffort` default (mandatory-reasoning lineages). */
function impliesMandatoryReasoning(facts: IdentityFacts, modelId: string): boolean {
	if (facts.identity.thinkingVariant) return true;
	// Thinking-variant orphans: a bounded pair token anywhere in the id
	// (`runtime-thinking-model`, `qwen3-…-thinking-2507`) names the
	// reasoning-locked sibling even when it is not a collapse suffix.
	if (stripThinkingVariantSuffix(modelId) !== undefined) return true;
	return false;
}

function isQwenTemplateReasoningEffortCompat(compat: CompatOf<Api>): boolean {
	return (
		compat !== undefined && "qwenTemplateReasoningEffort" in compat && compat.qwenTemplateReasoningEffort === true
	);
}

function resolveThinkingPolicy<TApi extends Api>(
	spec: ModelSpec<TApi>,
	facts: IdentityFacts,
	axes: ResolvedAxes,
	compat: CompatOf<TApi>,
): ThinkingConfig | undefined {
	const rule = readRuleThinking(axes);
	const explicitThinking =
		spec.thinking !== undefined && Array.isArray(spec.thinking.efforts) && spec.thinking.efforts.length > 0
			? spec.thinking
			: undefined;
	// Reviewed neutral-upgrade rules may repair stale false capability data;
	// reviewed unverified rules also preserve their existing provisional opt-in
	// for capability-less seeds. An explicit vocabulary remains authoritative.
	if (
		spec.reasoning === false &&
		!compatReasoning(spec, axes) &&
		(rule.unverified !== true || explicitThinking !== undefined)
	) {
		return undefined;
	}
	const unverified = !compatReasoning(spec, axes) && explicitThinking === undefined;
	if (unverified) {
		const supportedApi =
			spec.api === "openai-completions" ||
			spec.api === "openrouter" ||
			spec.api === "openai-responses" ||
			spec.api === "azure-openai-responses" ||
			spec.api === "anthropic-messages" ||
			spec.api === "google-generative-ai" ||
			spec.api === "google-vertex";
		if ((spec.kind ?? "chat") !== "chat" || (!supportedApi && rule.unverified !== true)) return undefined;
		return markThinkingDialect(spec, axes, {
			mode: rule.mode ?? defaultThinkingMode(spec, facts),
			efforts: STANDARD_EFFORTS,
			unverified: true,
		});
	}
	if (omitsWireReasoningEffort(spec.api, compat)) return undefined;
	if (explicitThinking !== undefined) {
		const filled = fillExplicitThinking(spec, facts, compat, explicitThinking, rule);
		return resolvePersistentThinking(spec, rule, markThinkingDialect(spec, axes, filled));
	}
	if (compat !== undefined && "trustExplicitThinkingOnly" in compat && compat.trustExplicitThinkingOnly === true) {
		return undefined;
	}
	if (rule.efforts?.length === 0) return undefined;
	const config: ThinkingConfig = {
		mode: rule.mode ?? defaultThinkingMode(spec, facts),
		efforts: rule.efforts ?? fallbackEfforts(spec, compat),
	};
	if (config.efforts.length === 0) {
		throw new Error(`Model ${spec.provider}/${spec.id} resolved to an empty thinking range`);
	}
	const effortMap = mergeEffortMap(spec, rule.effortMap, compat, config.efforts);
	if (effortMap !== undefined) config.effortMap = effortMap;
	if (rule.defaultLevel !== undefined) config.defaultLevel = rule.defaultLevel;
	if (rule.effortBudgets !== undefined) config.effortBudgets = rule.effortBudgets;
	const supportsDisplay = rule.supportsDisplay ?? defaultSupportsDisplay(spec, facts);
	if (supportsDisplay) config.supportsDisplay = true;
	if (rule.prefixBinding) config.prefixBinding = true;
	const requiresEffort =
		rule.requiresEffort ?? (impliesMandatoryReasoning(facts, spec.id) || isQwenTemplateReasoningEffortCompat(compat));
	if (requiresEffort) config.requiresEffort = true;
	if (rule.suppressWhenOff) config.suppressWhenOff = true;
	return resolvePersistentThinking(spec, rule, markThinkingDialect(spec, axes, config));
}

/**
 * Codex lists may add or withdraw persistent without changing the generation's
 * ordinary depths. Never carry the opt-in mode across a copied model reference
 * to a transport without a matching wire contract.
 */
function resolvePersistentThinking(
	spec: ModelSpec<Api>,
	rule: RuleThinking,
	thinking: ThinkingConfig,
): ThinkingConfig | undefined {
	const offered = thinking.efforts.includes(Effort.Persistent);
	if (!offered && !spec.supportsPersistentThinking) return thinking;
	const wire = spec.api === "openai-codex-responses" ? rule.effortMap?.[Effort.Persistent] : undefined;
	if (wire !== undefined && spec.supportsPersistentThinking !== false) {
		if (offered && thinking.effortMap?.[Effort.Persistent] === wire) return thinking;
		return {
			...thinking,
			efforts: offered ? thinking.efforts : [...thinking.efforts, Effort.Persistent],
			effortMap: { ...thinking.effortMap, [Effort.Persistent]: wire },
		};
	}
	if (!offered) return thinking;
	const efforts = thinking.efforts.filter(effort => effort !== Effort.Persistent);
	if (efforts.length === 0) return undefined;
	const { effortMap, ...rest } = thinking;
	const ordinary = effortMap && filterEffortMap(effortMap, STANDARD_EFFORTS);
	return { ...rest, efforts, ...(ordinary && { effortMap: ordinary }) };
}

/**
 * Whether nothing establishes the chat-completions host's reasoning dialect:
 * no endpoint type (`providerType`), catalog entry or endpoint-type rules for
 * the provider id, known host, or rule- or config-set `thinkingFormat` /
 * `reasoningDisableMode`. Loopback servers count: an unnamed local engine is
 * as unknown as a remote one.
 */
function hasUnverifiedThinkingDialect(spec: ModelSpec<Api>, axes: ResolvedAxes): boolean {
	if (!specUsesApi(spec, "openai-completions") || spec.providerType !== undefined) return false;
	if (providerEntry(spec.provider) !== undefined || Object.hasOwn(endpointTypes(), spec.provider)) return false;
	// Configured, rule-owned or variant-level dialect controls are authoritative.
	for (const source of [spec.compat, spec.compat?.whenThinking, axes.wire]) {
		if (source?.thinkingFormat !== undefined || source?.reasoningDisableMode !== undefined) return false;
	}
	return !openAIEndpoint(spec.provider, spec.baseUrl ?? "").knownHost;
}

/** Derive `dialectUnverified` afresh: a value carried in by explicit spec thinking is never trusted. */
function markThinkingDialect(spec: ModelSpec<Api>, axes: ResolvedAxes, thinking: ThinkingConfig): ThinkingConfig {
	const unverified = hasUnverifiedThinkingDialect(spec, axes);
	if (unverified === (thinking.dialectUnverified === true)) return thinking;
	if (unverified) return { ...thinking, dialectUnverified: true };
	const { dialectUnverified: _, ...verified } = thinking;
	return verified;
}
/**
 * Displayable-thinking default: an api-conditioned lineage fact (Anthropic
 * wire dialects streaming adaptive Claude 4.7+ thinking) that KDL cannot
 * express — cascade selectors have no api dimension. `thinking-supports-display`
 * rules override per deployment.
 */
function defaultSupportsDisplay<TApi extends Api>(spec: ModelSpec<TApi>, facts: IdentityFacts): boolean {
	return (
		(spec.api === "anthropic-messages" || spec.api === "bedrock-converse-stream") &&
		facts.anthropicAdaptiveGenAtLeast("4.7")
	);
}

function mergeEffortMap(
	spec: ModelSpec<Api>,
	ruleMap: Partial<Record<Effort, string>> | undefined,
	compat: CompatOf<Api>,
	efforts: readonly Effort[],
): Partial<Record<Effort, string>> | undefined {
	const detected =
		(spec.api === "openai-completions" || spec.api === "openrouter") &&
		modelMatchesHost({ provider: spec.provider, baseUrl: spec.baseUrl ?? "" }, "fireworks")
			? FIREWORKS_THINKING_EFFORT_MAP
			: undefined;
	const configured = readCompatEffortMap(compat);
	if (detected === undefined && ruleMap === undefined && configured === undefined) return undefined;
	const served = filterEffortMap({ ...detected, ...ruleMap, ...configured }, efforts);
	const aliases = ruleMap === undefined ? undefined : effortAliases(ruleMap, efforts);
	return aliases === undefined ? served : { ...served, ...aliases };
}

/**
 * `thinking-effort-map` entries that send an unserved effort to a served tier
 * (`medium "high"` on a low/high/max ladder); `clampThinkingLevelForModel`
 * follows them instead of stepping down. Wire-value maps never alias.
 */
function effortAliases(
	map: Partial<Record<Effort, string>>,
	efforts: readonly Effort[],
): Partial<Record<Effort, string>> | undefined {
	let aliases: Partial<Record<Effort, string>> | undefined;
	for (const effort of STANDARD_EFFORTS) {
		const target = effortValue(map[effort]);
		if (efforts.includes(effort) || target === undefined || !efforts.includes(target)) continue;
		aliases ??= {};
		aliases[effort] = target;
	}
	return aliases;
}

/**
 * Backfill missing wire/default fields onto explicit thinking metadata.
 * Explicit spec thinking is layer 4 of the resolution order: its ladder and
 * every explicitly-set field always win; only absent fields are filled from
 * the rules and identity-derived defaults.
 */
function fillExplicitThinking<TApi extends Api>(
	spec: ModelSpec<TApi>,
	facts: IdentityFacts,
	compat: CompatOf<TApi>,
	thinking: ThinkingConfig,
	rule: RuleThinking,
): ThinkingConfig {
	const effortMap =
		thinking.effortMap === undefined ? mergeEffortMap(spec, rule.effortMap, compat, thinking.efforts) : undefined;
	const needsDisplay =
		thinking.supportsDisplay === undefined && (rule.supportsDisplay ?? defaultSupportsDisplay(spec, facts));
	const needsRequiresEffort =
		thinking.requiresEffort === undefined &&
		(rule.requiresEffort ??
			(impliesMandatoryReasoning(facts, spec.id) || isQwenTemplateReasoningEffortCompat(compat)));
	const needsDefaultLevel = thinking.defaultLevel === undefined && rule.defaultLevel !== undefined;
	const needsPrefixBinding = thinking.prefixBinding === undefined && rule.prefixBinding === true;
	const needsEffortBudgets = thinking.effortBudgets === undefined && rule.effortBudgets !== undefined;
	if (
		effortMap === undefined &&
		!needsDisplay &&
		!needsRequiresEffort &&
		!needsDefaultLevel &&
		!needsPrefixBinding &&
		!needsEffortBudgets
	) {
		return thinking;
	}
	const filled: ThinkingConfig = { ...thinking };
	if (effortMap !== undefined) filled.effortMap = effortMap;
	if (needsDisplay) filled.supportsDisplay = true;
	if (needsDefaultLevel && rule.defaultLevel !== undefined) filled.defaultLevel = rule.defaultLevel;
	if (needsRequiresEffort) filled.requiresEffort = true;
	if (needsPrefixBinding) filled.prefixBinding = true;
	if (needsEffortBudgets) filled.effortBudgets = rule.effortBudgets;
	return filled;
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

function buildResolveTarget(
	spec: CatalogPolicyInputs,
	identity: ModelIdentity,
	providerType = spec.providerType ?? spec.provider,
): ResolveTarget {
	const target: ResolveTarget = {
		provider: providerType,
		api: spec.api,
		class: identity.class,
		model: policyModelId(spec),
		reasoning: Boolean(spec.reasoning),
	};
	if (identity.family !== undefined) target.family = identity.family;
	if (identity.revision !== undefined) target.revision = identity.revision;
	return target;
}

/** Allowed OpenAI-style knobs, including rules newer than a bundled or cached compat record. */
export function resolveOpenAISamplingParameters(
	model: CatalogPolicyInputs,
	configured: readonly SamplingParameterName[] | undefined,
): readonly SamplingParameterName[] {
	if (configured !== undefined) return configured;

	const target = buildResolveTarget(model, resolveIdentity(model));
	if (model.thinking?.unverified) target.reasoning = false;
	const allowed = resolveCascadeWireAxis(target, "samplingParameters");
	return Array.isArray(allowed) && allowed.every(isSamplingParameterName) ? allowed : STANDARD_SAMPLING_PARAMETERS;
}

function isSamplingParameterName(value: unknown): value is SamplingParameterName {
	return SAMPLING_PARAMETER_NAMES.some(parameter => parameter === value);
}

/** Allowed sampling knobs for a provider dispatch; undefined leaves filtering to the adapter. */
export function resolveSamplingParameters(model: Model<Api>): readonly SamplingParameterName[] | undefined {
	const compat = model.compat;
	const configured = compat && "samplingParameters" in compat ? compat.samplingParameters : undefined;
	if (configured !== undefined) return configured;
	const records = API_COMPAT_RECORDS[model.api];
	if (records?.includes("openai") || records?.includes("openai-responses")) {
		return resolveOpenAISamplingParameters(model, undefined);
	}
	return undefined;
}

function specUsesApi<TApi extends Api>(spec: ModelSpec<Api>, api: TApi): spec is ModelSpec<TApi> {
	return spec.api === api;
}

/** Resolve the request adapter assigned to a discovery backend before materialization. */
export function resolveDiscoveryApi(spec: ModelSpec<Api>, providerType: string): Api {
	const identity = resolveIdentity(spec);
	const discoveryApi = resolveCascade(buildResolveTarget(spec, identity, providerType)).catalog.discoveryApi;
	return typeof discoveryApi === "string" ? discoveryApi : spec.api;
}

/**
 * Catalog-data axis assignments for one model spec — the `catalog` field of
 * {@link resolveModelPolicy} without resolving the compat and thinking
 * policies, which dominate its cost on catalog-wide scans.
 */
export function resolveCatalogAxes(spec: CatalogPolicyInputs): Record<string, unknown> {
	const target = buildResolveTarget(spec, resolveIdentity(spec));
	return resolveCascadeCatalog(target);
}

/** One catalog assignment for a built model; skip identity and rule resolution for ineligible providers. */
export function resolveCatalogAxis(model: CatalogPolicyInputs, axis: string): unknown {
	const provider = model.providerType ?? model.provider;
	const providers = catalogAxisProviders(axis);
	if (providers && !providers.has(provider)) return undefined;
	const target = buildResolveTarget(model, resolveIdentity(model), provider);
	// A built row's provisional thinking ladder is not evidence of reasoning capability.
	if (model.thinking?.unverified) target.reasoning = false;
	return resolveCascadeCatalogAxis(target, axis);
}

/**
 * Resolves the full policy surface for one model spec: structured identity,
 * complete compat record, thinking metadata, and catalog-data corrections.
 */
export function resolveModelPolicy<TApi extends Api>(spec: ModelSpec<TApi>): ResolvedModelPolicy<TApi>;
export function resolveModelPolicy(input: ModelSpec<Api>): ResolvedModelPolicy<Api> {
	const spec = input.thinking?.unverified ? { ...input, reasoning: undefined, thinking: undefined } : input;
	const identity = resolveIdentity(spec);
	const facts = new IdentityFacts(identity);
	const target = buildResolveTarget(spec, identity);
	const axes = resolveCascade(target);
	let compat: CompatOf<Api>;
	if (specUsesApi(spec, "openrouter")) {
		const chat = resolveOpenAICompletionsPolicy(spec, facts, axes);
		const responses = resolveOpenAIResponsesPolicy(spec, facts, axes, "openrouter");
		compat = { ...chat, ...pickResponsesOnly(responses) };
	} else if (specUsesApi(spec, "openai-completions")) {
		compat = resolveOpenAICompletionsPolicy(spec, facts, axes);
	} else if (specUsesApi(spec, "openai-images")) {
		// Image endpoints read only `compat.extraBody` (e.g. SenseNova's `watermark: false`); a row
		// configuring one resolves the shared OpenAI-compatible record, the rest keep no compat.
		compat = spec.compat?.extraBody
			? resolveOpenAICompletionsPolicy(
					{ ...spec, api: "openai-completions", remoteCompaction: undefined },
					facts,
					axes,
				)
			: undefined;
	} else if (
		specUsesApi(spec, "openai-responses") ||
		specUsesApi(spec, "azure-openai-responses") ||
		specUsesApi(spec, "openai-codex-responses")
	) {
		compat = resolveOpenAIResponsesPolicy(spec, facts, axes, spec.api);
	} else if (specUsesApi(spec, "anthropic-messages")) {
		compat = resolveAnthropicPolicy(spec, facts, axes);
	} else if (specUsesApi(spec, "bedrock-converse-stream")) {
		compat = resolveBedrockPolicy(spec, axes);
	} else if (specUsesApi(spec, "ollama-chat")) {
		compat = resolveOllamaPolicy(spec, axes);
	} else if (specUsesApi(spec, "devin-agent")) {
		compat = resolveDevinPolicy(spec, axes);
	} else if (specUsesApi(spec, "google-generative-ai") || specUsesApi(spec, "google-vertex")) {
		compat = resolveGooglePolicy(spec, axes);
	} else if (specUsesApi(spec, "google-interactions")) {
		compat = resolveGoogleInteractionsPolicy(spec, axes);
	} else {
		compat = undefined;
	}
	return {
		identity,
		compat,
		thinking: resolveThinkingPolicy(spec, facts, axes, compat),
		catalog: axes.catalog,
	};
}

/**
 * Whether reviewed rules know THIS model's effort ladder, as opposed to it
 * inheriting a provider-wide default or {@link resolveThinkingPolicy} falling
 * through to the neutral wire ladder.
 *
 * Discovery uses this to tell "omp knows this model's tiers" apart from "omp
 * is guessing them", so catalog-published tiers can correct the guess without
 * ever overriding reviewed knowledge.
 */
export function hasModelScopedEffortLadder<TApi extends Api>(spec: ModelSpec<TApi>): boolean {
	return hasModelScopedEffortsRule(buildResolveTarget(spec, resolveIdentity(spec)));
}
