export * from "@oh-my-pi/pi-catalog/effort";
export * from "@oh-my-pi/pi-catalog/types";

import type { Type } from "@oh-my-pi/omptype";
import type { ToolEffect } from "./tool-effects";
import type { AnthropicSlowModeHooks } from "./providers/anthropic-slow-mode";
import type {
	DeleteArgs,
	DeleteResult,
	DiagnosticsArgs,
	DiagnosticsResult,
	GrepArgs,
	GrepResult,
	LsArgs,
	LsResult,
	McpResult,
	PiBashExecArgs,
	PiBashExecResult,
	PiEditExecArgs,
	PiEditExecResult,
	PiFindExecArgs,
	PiFindExecResult,
	PiGrepExecArgs,
	PiGrepExecResult,
	PiLsExecArgs,
	PiLsExecResult,
	PiReadExecArgs,
	PiReadExecResult,
	PiWriteExecArgs,
	PiWriteExecResult,
	ReadArgs,
	ReadResult,
	ShellArgs,
	ShellResult,
	WriteArgs,
	WriteResult,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { Api, FetchImpl, KnownApi, Model, Provider, ThinkingBudgets, Usage } from "@oh-my-pi/pi-catalog/types";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import type { ApiKey } from "./auth-retry";
import type { OAuthRequestIdentity } from "./auth/types";
import type { BedrockOptions } from "./providers/amazon-bedrock";
import type { AnthropicOptions } from "./providers/anthropic";
import type { AntigravityCliOptions } from "./providers/antigravity-cli";
import type { FallbackParam, MessageCreateParamsStreaming, StopDetails } from "./providers/anthropic-wire";
import type { AzureOpenAIResponsesOptions } from "./providers/azure-openai-responses";
import type { CursorOptions } from "./providers/cursor";
import type { AppleFoundationModelsOptions } from "./providers/apple-foundation-models";
import type { DevinOptions } from "./providers/devin";
import type { GitLabDuoWorkflowOptions } from "./providers/gitlab-duo-workflow";
import type { GoogleOptions } from "./providers/google";
import type { GoogleInteractionsOptions } from "./providers/google-interactions";
import type { GoogleVertexOptions } from "./providers/google-vertex";
import type { KiroOptions } from "./providers/kiro/stream";
import type { OllamaChatOptions } from "./providers/ollama";
import type { OpenAICodexResponsesOptions } from "./providers/openai-codex-responses";
import type { OpenAICompletionsOptions } from "./providers/openai-completions";
import type { OpenAIResponsesOptions } from "./providers/openai-responses";
import type { kStreamingPartialJson } from "./utils/block-symbols";
import type { AssistantMessageEventStream } from "./utils/event-stream";

export type { StopDetails } from "./providers/anthropic-wire";
export type { AssistantMessageEventStream } from "./utils/event-stream";

/**
 * Ceiling on the output-token count omp requests from any OpenAI-family endpoint
 * (openai-responses, azure/xai responses, and openai-completions).
 *
 * Catalog `maxTokens` frequently reflects a model's context window rather than a
 * given upstream's real per-request output cap. OpenRouter, for instance,
 * advertises 131072 output tokens for `z-ai/glm-4.7`, but the Cerebras upstream
 * only allows ~131072 tokens total — so requesting the full ceiling overflows
 * with a 400. Requested output is clamped to this value (and to `model.maxTokens`).
 */
export const OPENAI_MAX_OUTPUT_TOKENS = 64000;

export interface ApiOptionsMap {
	"anthropic-messages": AnthropicOptions;
	"bedrock-converse-stream": BedrockOptions;
	"openai-completions": OpenAICompletionsOptions;
	"openai-responses": OpenAIResponsesOptions;
	openrouter: OpenAIResponsesOptions | OpenAICompletionsOptions;
	"openai-codex-responses": OpenAICodexResponsesOptions;
	"azure-openai-responses": AzureOpenAIResponsesOptions;
	"google-generative-ai": GoogleOptions;
	"google-vertex": GoogleVertexOptions;
	"google-interactions": GoogleInteractionsOptions;
	"kiro-api": KiroOptions;
	"ollama-chat": OllamaChatOptions;
	"cursor-agent": CursorOptions;
	"gitlab-duo-agent": GitLabDuoWorkflowOptions;
	"devin-agent": DevinOptions;
	"antigravity-acp": AntigravityCliOptions;
	"apple-foundation-models": AppleFoundationModelsOptions;
}
// Compile-time exhaustiveness check - this will fail if ApiOptionsMap doesn't have all KnownApi keys
type _CheckExhaustive =
	ApiOptionsMap extends Record<KnownApi, StreamOptions>
		? Record<KnownApi, StreamOptions> extends ApiOptionsMap
			? true
			: ["ApiOptionsMap is missing some KnownApi values", Exclude<KnownApi, keyof ApiOptionsMap>]
		: ["ApiOptionsMap doesn't extend Record<KnownApi, StreamOptions>"];
true satisfies _CheckExhaustive;
export type OptionsForApi<TApi extends Api> =
	| StreamOptions
	| (TApi extends keyof ApiOptionsMap ? ApiOptionsMap[TApi] : never);

export interface TokenTaskBudget {
	type: "tokens";
	total: number;
	remaining?: number;
}

export type MessageAttribution = "user" | "agent";

export type NativeToolMarker = { type: "computer" } | { type: "video_read"; execution: "client" };

export type ToolChoice =
	| "auto"
	| "none"
	| "any"
	| "required"
	| { type: "function"; name: string }
	| { type: "function"; function: { name: string } }
	| { type: "tool"; name: string }
	| { type: "computer" };

// Base options all providers share
export type CacheRetention = "none" | "short" | "long";

/**
 * Service tier hint for processing priority / cost control. These are the
 * values providers consume on the wire:
 *
 * - OpenAI / OpenAI-Codex: sent verbatim as the `service_tier` field
 *   (`flex`/`scale`/`priority`/`ultrafast`). `ultrafast` is a separate
 *   low-latency serving path: sent to the OpenAI API as-is (preview access is
 *   per project), and to Codex only for models whose discovery advertises it.
 * - Google (Gemini API + Vertex AI): sent as the top-level `serviceTier`
 *   field (`flex`/`priority`).
 * - OpenRouter: passed through as `service_tier`; OpenRouter realizes it for
 *   the OpenAI- and Google-family upstreams it supports and ignores it
 *   otherwise.
 * - Direct Anthropic: `"priority"` is translated into `speed: "fast"` plus the
 *   fast-mode beta on supported Opus models. Other tiers are ignored.
 * - Devin: `"priority"` sends the model's fast-lane wire id
 *   ({@link Model.priorityLane}). Other tiers are ignored.
 *
 * Per-family scoping is expressed by {@link ServiceTierByFamily}, not by
 * scoped sentinel values — see {@link serviceTierFamily}.
 */
export type ServiceTier = "auto" | "default" | "flex" | "scale" | "priority" | "ultrafast";

/** Provider families that expose an independent service-tier knob. */
export const SERVICE_TIER_FAMILIES = ["openai", "anthropic", "google", "devin"] as const;

/** One of {@link SERVICE_TIER_FAMILIES}. */
export type ServiceTierFamily = (typeof SERVICE_TIER_FAMILIES)[number];

/**
 * Per-family service-tier selection. A request consults only the entry for the
 * family its model belongs to (see {@link resolveModelServiceTier}), so a user
 * can opt one family into priority without affecting the others when switching
 * models mid-session.
 */
export type ServiceTierByFamily = Partial<Record<ServiceTierFamily, ServiceTier>>;

type ServiceTierModel = Pick<Model, "provider" | "api" | "identity"> &
	Partial<Pick<Model, "serviceTiers" | "priorityLane" | "compat">>;

/** The resolved Anthropic compat facts that decide whether a request sends Fast mode. */
export interface AnthropicFastModeCompat {
	fastMode?: boolean;
	firstPartyProvider?: boolean;
}

/**
 * Whether an Anthropic Messages request sends Fast mode (`speed: "fast"`): a
 * fast-mode SKU always does, and a first-party host does when the request asks
 * for the `priority` tier. Stencil never does: it carries its speed in its own
 * header. The encoder and the service-tier checks share it.
 */
export function anthropicSendsFastMode(
	provider: string,
	compat: AnthropicFastModeCompat,
	serviceTier: ServiceTier | null | undefined,
): boolean {
	return (
		provider !== "stencil" &&
		(compat.fastMode === true || (compat.firstPartyProvider === true && serviceTier === "priority"))
	);
}

/** Whether `model` sends Fast mode on every request whatever the tier: an Anthropic Messages fast-mode SKU. */
export function anthropicForcesFastMode(model: ServiceTierModel): boolean {
	return (
		model.api === "anthropic-messages" &&
		model.compat !== undefined &&
		"firstPartyProvider" in model.compat &&
		anthropicSendsFastMode(model.provider, model.compat, undefined)
	);
}

// The service-tier matrix below intentionally stays in TypeScript rather than
// the KDL compat tree: `shouldSendServiceTier` accepts bare provider strings
// (agent telemetry, google-shared header placement) and the stats parser
// rebuilds slim `{ provider, api, identity }` models from historical session
// JSONL — neither path holds a resolved compat record, so a KDL axis would
// merely duplicate this table as its own fallback. The functions branch on
// structured `classifyModel` facts, api, and a short provider list, which is
// the sanctioned mechanism layer.

function isOpenAIServiceTierApi(api: Api | undefined): boolean {
	return api === "openai-completions" || api === "openai-responses" || api === "openai-codex-responses";
}

function excludesInferredOpenAIServiceTier(provider: Provider | undefined): boolean {
	// Fireworks has its own priority-only control. GitHub Copilot proxies OpenAI
	// models but rejects OpenAI's `service_tier` request field.
	return provider === "fireworks" || provider === "fireworks-nexus" || provider === "github-copilot";
}

function isOpenAIServiceTierModel(model: ServiceTierModel): boolean {
	return (
		!excludesInferredOpenAIServiceTier(model.provider) &&
		isOpenAIServiceTierApi(model.api) &&
		model.identity.class === "openai"
	);
}

/**
 * Classify a model into the service-tier family whose knob governs it, or
 * `undefined` when the model exposes no serving-priority control.
 *
 * OpenRouter models are classified by id namespace (`anthropic/`, `google/`,
 * `openai/`); Claude on Bedrock/Vertex (api `anthropic-messages`) is the
 * anthropic family even though its provider is `amazon-bedrock`/`google-vertex`.
 * Custom OpenAI-compatible relays that serve OpenAI model ids are OpenAI family
 * too unless the provider owns a separate tier control (Fireworks) or rejects
 * OpenAI's service-tier field (GitHub Copilot). Devin models with a fast lane
 * share one `devin` knob whatever lineage they serve.
 */
export function serviceTierFamily(model: ServiceTierModel): ServiceTierFamily | undefined {
	if (model.api === "devin-agent") {
		return model.priorityLane !== undefined || model.serviceTiers?.includes("priority") === true
			? "devin"
			: undefined;
	}
	const provider = model.provider;
	if (provider === "openrouter") {
		if (model.identity.class === "anthropic") return "anthropic";
		if (model.identity.class === "gemini") return "google";
		if (model.identity.class === "openai") return "openai";
		return undefined;
	}
	if (provider === "openai" || provider === "openai-codex") return "openai";
	if (model.api === "anthropic-messages") return "anthropic";
	if (provider === "google" || provider === "google-vertex") return "google";
	if (isOpenAIServiceTierModel(model)) return "openai";
	return undefined;
}

/**
 * Reduce a per-family tier map to the single wire tier for `model` — the entry
 * for the model's family, or `undefined` when the model has no family.
 *
 * An `ultrafast` selection a model cannot send degrades to `priority` when that
 * model realizes Fast (Codex models whose discovered tier list omits Ultrafast,
 * GPT-6.3 Astra, a relay that advertises only Fast): a selection made on a
 * supporting model keeps Fast when the session switches to one that lacks it,
 * instead of leaving the turn untiered.
 */
export function resolveModelServiceTier(
	tiers: ServiceTierByFamily | null | undefined,
	model: ServiceTierModel,
): ServiceTier | undefined {
	if (!tiers) return undefined;
	const family = serviceTierFamily(model);
	if (!family) return undefined;
	const tier = tiers[family];
	// The pass is strictly opt-in per model and tier: never degrade Ultrafast to Fast.
	if (model.provider === "stencil") return shouldSendServiceTier(tier, model) ? tier : undefined;
	if (tier !== "ultrafast" || shouldSendServiceTier(tier, model)) return tier;
	return realizesPriorityServiceTier("priority", model) ? "priority" : tier;
}

/**
 * True when the tier should be sent on the wire as the provider's service-tier
 * request field. `auto` is never forwarded — it is OpenAI's implicit default, so
 * omitting `service_tier` is identical to requesting `auto`, and the Codex
 * (ChatGPT OAuth) endpoint rejects an explicit `auto` outright. OpenAI /
 * OpenAI-Codex accept every other {@link ServiceTier}; Google (Gemini API +
 * Vertex) and OpenRouter accept `flex`/`priority`; Fireworks Serverless
 * realizes only its Priority serving path. Anthropic is absent because it
 * realizes `priority` via `speed: "fast"`.
 *
 * Codex-backend models (`openai-codex-responses`): `ultrafast` is sent only
 * when the model's discovered `service_tiers` lists it. `priority`/`scale`
 * are dropped only when that list is non-empty and omits them (codex-rs
 * `service_tier_for_request`); an empty or missing list counts as "not
 * reported" — accounts whose `/models` lists no tiers keep `/fast` — so the
 * provider-level answer stands. `flex` and `default` are never gated.
 * First-party OpenAI takes `ultrafast` as-is. An OpenAI-family relay on the
 * Responses/Completions APIs gets `ultrafast` only when its discovered
 * `service_tiers` lists it. A bare provider string cannot carry the list, so
 * it answers for the provider alone.
 */
export function shouldSendServiceTier(
	serviceTier: ServiceTier | null | undefined,
	target: Provider | ServiceTierModel | undefined,
): boolean {
	if (!serviceTier || serviceTier === "auto") return false;
	const provider = typeof target === "string" ? target : target?.provider;
	if (provider === "stencil") {
		return (
			typeof target === "object" &&
			(serviceTier === "priority" || serviceTier === "ultrafast") &&
			target.serviceTiers?.includes(serviceTier) === true
		);
	}
	if (
		typeof target !== "string" &&
		target?.api === "openai-codex-responses" &&
		serviceTier !== "flex" &&
		serviceTier !== "default"
	) {
		const advertised = target.serviceTiers;
		if (serviceTier === "ultrafast") return advertised?.includes(serviceTier) === true;
		if (advertised !== undefined && advertised.length > 0) return advertised.includes(serviceTier);
	}
	if (serviceTier === "ultrafast") {
		if (typeof target === "string") return provider === "openai" || provider === "openai-codex";
		if (provider === "openai") return true;
		return (
			target !== undefined && isOpenAIServiceTierModel(target) && target.serviceTiers?.includes(serviceTier) === true
		);
	}
	if (provider === "openai" || provider === "openai-codex") return true;
	if (provider === "openrouter") {
		return serviceTier === "flex" || serviceTier === "scale" || serviceTier === "priority";
	}
	if (typeof target !== "string" && target && isOpenAIServiceTierModel(target)) return true;
	if (provider === "google") {
		return serviceTier === "flex" || serviceTier === "priority";
	}
	// Vertex realizes only priority (via header); flex has no documented control.
	if (provider === "google-vertex" || provider === "fireworks") {
		return serviceTier === "priority";
	}
	// Nexus discovery lists the models that have a Priority lane.
	if (provider === "fireworks-nexus") {
		return (
			serviceTier === "priority" && typeof target === "object" && target.serviceTiers?.includes("priority") === true
		);
	}
	return false;
}

/**
 * Whether each account that discovery listed for `model` offers `serviceTier`,
 * keyed by the account key of {@link Model.accountAccess}. Each account is
 * judged by {@link shouldSendServiceTier} against its own advertised tier list
 * instead of the model's cross-account union, so a plan-gated tier (Codex
 * Ultrafast) is sent to, and credential selection prefers, only the accounts
 * that hold it. `undefined` when discovery recorded no per-account tier list,
 * leaving every account on the model-level answer.
 */
export function serviceTierOffersByAccount(
	model: ServiceTierModel & Pick<Model, "accountAccess">,
	serviceTier: ServiceTier | null | undefined,
): Record<string, boolean> | undefined {
	const accountAccess = model.accountAccess;
	if (!serviceTier || !accountAccess) return undefined;
	let reported = false;
	const offers: Record<string, boolean> = {};
	for (const accountKey in accountAccess) {
		const access = accountAccess[accountKey]!;
		reported ||= access.serviceTiers !== undefined;
		offers[accountKey] = shouldSendServiceTier(serviceTier, {
			provider: model.provider,
			api: model.api,
			identity: model.identity,
			serviceTiers: access.serviceTiers,
		});
	}
	return reported ? offers : undefined;
}

/**
 * True when `priority` will actually be realized on the wire for `model`.
 * An Anthropic Messages model with resolved compat realizes it when selecting
 * `priority` changes what {@link anthropicSendsFastMode} sends: a first-party
 * host does, while a fast-mode SKU sends Fast on every request whatever the
 * tier. A model without compat (stats rebuilds) falls back to the provider
 * (direct Anthropic realizes fast mode). OpenAI/Google/Fireworks emit the
 * service-tier field; OpenRouter realizes it only for its OpenAI- and
 * Google-family upstreams; Devin routes to the model's fast lane.
 * Bedrock/Vertex Claude and OpenRouter Anthropic models do not realize
 * priority and return `false`.
 */
export function realizesPriorityServiceTier(
	serviceTier: ServiceTier | null | undefined,
	model: ServiceTierModel,
): boolean {
	if (serviceTier !== "priority") return false;
	if (model.provider === "stencil") return shouldSendServiceTier(serviceTier, model);
	if (model.api === "anthropic-messages" && model.compat && "firstPartyProvider" in model.compat) {
		return anthropicSendsFastMode(model.provider, model.compat, serviceTier) && !anthropicForcesFastMode(model);
	}
	if (model.provider === "anthropic") return true;
	if (model.api === "devin-agent") return serviceTierFamily(model) === "devin";
	if (model.provider === "openrouter") {
		const family = serviceTierFamily(model);
		return family === "openai" || family === "google";
	}
	if (model.api === "anthropic-messages") return false;
	return shouldSendServiceTier(serviceTier, model);
}

/**
 * Premium-request weight contributed by a request a provider bills above
 * standard. Priority (Fast mode) counts 1 on every provider that realizes it;
 * `ultrafast` counts 1 on the OpenAI family, where it is a premium serving tier
 * (its cost premium is recorded separately in `usage.cost`). Mirrors GitHub
 * Copilot's `premiumRequests` accounting so the "premium requests" stat
 * aggregates premium traffic across the OpenAI family, direct Anthropic fast
 * mode, and Google priority.
 *
 * Returns 1 only when the tier is actually realized on the wire for `model`
 * (see {@link realizesPriorityServiceTier} and {@link shouldSendServiceTier})
 * and the provider bills it as a premium request. OpenRouter is excluded — it
 * bills per its own pricing, not Copilot-premium semantics — as are
 * Bedrock/Vertex Claude, where priority is silently dropped.
 *
 * Pass `served: true` when the tier is the one the provider reported serving
 * (an assistant message's {@link AssistantMessage.serviceTier}) rather than a
 * requested setting: realization is then already proven, so the wire gate is
 * skipped and a model without discovery metadata (a stats-backfill row) still
 * counts.
 */
export function getPremiumServiceTierRequests(
	serviceTier: ServiceTier | null | undefined,
	model: ServiceTierModel,
	options?: { served?: boolean },
): number {
	const provider = model.provider;
	if (provider === "stencil") {
		return options?.served === true && (serviceTier === "priority" || serviceTier === "ultrafast") ? 1 : 0;
	}
	if (serviceTier === "ultrafast") {
		if (provider !== "openai" && provider !== "openai-codex") return 0;
		return options?.served === true || shouldSendServiceTier("ultrafast", model) ? 1 : 0;
	}
	if (serviceTier !== "priority") return 0;
	// A served tier is proof it reached the wire, so the realization gate only
	// applies to requested-tier inference.
	if (!options?.served && !realizesPriorityServiceTier(serviceTier, model)) return 0;
	return provider === "openai" ||
		provider === "openai-codex" ||
		provider === "anthropic" ||
		provider === "google" ||
		provider === "google-vertex"
		? 1
		: 0;
}

/** Parse a provider-reported `service_tier` echo into a known tier, or `undefined` for anything else. */
export function parseServiceTier(value: unknown): ServiceTier | undefined {
	switch (value) {
		case "fast":
			return "priority";
		case "auto":
		case "default":
		case "flex":
		case "scale":
		case "priority":
		case "ultrafast":
			return value;
		default:
			return undefined;
	}
}

/**
 * Coerce a persisted service-tier value to a {@link ServiceTierByFamily}. Newer
 * sessions store the family map directly; legacy sessions stored a single
 * scalar — `"priority"` applied everywhere, `"openai-only"`/`"claude-only"`
 * scoped to one family, and the remaining values were OpenAI-only semantics.
 */
export function coerceServiceTierByFamily(value: unknown): ServiceTierByFamily | undefined {
	if (value === null || value === undefined) return undefined;
	if (typeof value === "object") {
		const src = value as Record<string, unknown>;
		const out: ServiceTierByFamily = {};
		for (const family of SERVICE_TIER_FAMILIES) {
			const tier = src[family];
			if (
				tier === "auto" ||
				tier === "default" ||
				tier === "flex" ||
				tier === "scale" ||
				tier === "priority" ||
				tier === "ultrafast"
			) {
				out[family] = tier;
			}
		}
		return Object.keys(out).length > 0 ? out : undefined;
	}
	switch (value) {
		case "priority":
			return { openai: "priority", anthropic: "priority", google: "priority" };
		case "openai-only":
			return { openai: "priority" };
		case "claude-only":
			return { anthropic: "priority" };
		case "auto":
			return { openai: "auto" };
		case "default":
			return { openai: "default" };
		case "flex":
			return { openai: "flex" };
		case "scale":
			return { openai: "scale" };
		default:
			return undefined;
	}
}

export interface ServerManagedContextQuery {
	readonly model: Pick<Model, "api" | "provider" | "id">;
	/** Active provider routing session ID. */
	readonly sessionId: string;
}

export interface ProviderSessionState {
	close(): void;
	/** Release one routing session after its final request, preserving shared provider fallbacks. */
	releaseSession?(sessionId: string): void;
	/**
	 * Synchronous, side-effect-free probe for ownership of the active transcript.
	 * Return true only for a live or cleanly resumable conversation on this
	 * model whose server usage is authoritative across remote compaction.
	 */
	managesServerContext?(query: ServerManagedContextQuery): boolean;
}

/**
 * A request attempt a provider retried on its own: the failure that ended it and
 * the wait before the next. Reported through {@link StreamOptions.onProviderRetry}
 * and kept on the reply as {@link AssistantMessage.providerRetries}.
 */
export interface ProviderRetry {
	/** Epoch ms the wait began. */
	at: number;
	/** 1-based number of the attempt that failed. */
	attempt: number;
	/** Attempts the provider makes before surfacing the failure; undefined when it does not bound them. */
	maxAttempts?: number;
	/** HTTP status of the failed attempt, when it got a response. */
	status?: number;
	/** First line of the failure (at most 200 characters), when it has one. */
	reason?: string;
	/** Wait before the next attempt (ms). */
	delayMs: number;
}

/**
 * A sticky serialization change a provider made for the rest of its provider
 * session (e.g. strict tools disabled after a grammar 400): later requests for
 * unchanged input serialize to different bytes than earlier ones. Reported
 * through {@link StreamOptions.onProviderLatch} once, when the latch flips.
 */
export interface ProviderLatch {
	/** `Model.provider` of the request that flipped the latch. */
	provider: string;
	/** `Model.api` of the request that flipped the latch. */
	api: string;
	/** `Model.id` of the request that flipped the latch. */
	modelId: string;
	/** Latch identifier, e.g. `"strict-tools"`, `"thinking-replay"`, `"cache-control"`, `"native-history"`. */
	name: string;
}

export interface ProviderResponseMetadata {
	status: number;
	headers: Record<string, string>;
	requestId?: string | null;
	metadata?: Record<string, unknown>;
	/** Stored credential row that signed the request behind this response, when known. */
	credentialId?: number;
}

export interface RawSseEvent {
	/** ID of the HTTP response that carried this frame, when the transport exposes it. */
	requestId?: string;
	event: string | null;
	data: string;
	raw: string[];
	/** Set on a comment frame (an SSE keep-alive such as `: keep-alive`): its text; `event` is null, `data` empty. */
	comment?: string;
}

/** Lifecycle fields shared by every Codex compaction implementation. */
export interface CodexCompactionContext {
	/** Stable only for one logical compaction, including parallel summary calls. */
	operationId: string;
	trigger: "manual" | "auto";
	reason: "user_requested" | "context_limit" | "model_downshift" | "comp_hash_changed";
	phase: "standalone_turn" | "pre_turn" | "mid_turn";
	strategy: "memento" | "prefix_compaction";
}

/** Canonical nested metadata serialized into the Codex turn envelope. */
export interface CodexCompactionMetadata {
	trigger: "manual" | "auto";
	reason: "user_requested" | "context_limit" | "model_downshift" | "comp_hash_changed";
	implementation: "responses" | "responses_compaction_v2" | "responses_compact";
	phase: "standalone_turn" | "pre_turn" | "mid_turn";
	strategy: "memento" | "prefix_compaction";
}

/** Dispatch context combining canonical metadata with its local operation identity. */
export interface CodexCompactionRequestContext extends CodexCompactionMetadata {
	operationId: string;
}

/** On-demand compaction request (`compact-2026-09-04` beta). */
export interface AnthropicCompactionRequest {
	/** Custom summarization prompt; replaces the API default entirely when set. */
	instructions?: string;
	/**
	 * Replayed summaries' file metadata due before this time (ms) ends the request;
	 * later metadata replays with the retained tail, which the new summary carries.
	 */
	filesDueBefore?: number;
}

/** OpenAI's GPT-5.6+ explicit prompt-cache controls. */
export interface OpenAIPromptCacheOptions {
	/** `explicit` disables OpenAI's automatic latest-message breakpoint. */
	mode: "implicit" | "explicit";
	/**
	 * Request-wide minimum cache lifetime, default `30m`; `12h` (Responses API only)
	 * bills every write at 2.5× input instead of 1.25×. Without it, `cacheRetention:
	 * "long"` gives only the system prompt and tools head a `12h` lifetime.
	 */
	ttl?: "30m" | "12h";
	/**
	 * Marker placement. `message-boundaries` (default) marks the system prompt and
	 * tools head and, in explicit mode, the end of the leading instructions, each
	 * user message, and each run of tool outputs, so every request reads the
	 * prefix the previous one wrote; `none` places no markers, leaving caching to
	 * markers the payload already carries.
	 */
	breakpoint?: "message-boundaries" | "none";
}
export type OpenAIResponseInclude =
	| "file_search_call.results"
	| "web_search_call.results"
	| "web_search_call.action.sources"
	| "message.input_image.image_url"
	| "computer_call_output.output.image_url"
	| "code_interpreter_call.outputs"
	| "reasoning.encrypted_content"
	| "message.output_text.logprobs";

/** Why a replay-safe retry discarded an attempt; see {@link StreamOptions.onDiscardedAttempt}. */
export type DiscardedAttemptReason = "empty-completion" | "provider-error";

/** One MLP neuron pushed by `dose` times its layer's typical residual norm; a negative dose pushes the other way. */
export interface NeuronDose {
	readonly layer: number;
	readonly neuron: number;
	readonly dose: number;
}

/** Neurons to dose and the model they belong to: their indices mean nothing to another one. */
export interface ModelDoses {
	readonly modelId: string;
	readonly neurons: readonly NeuronDose[];
}

export interface StreamOptions {
	/**
	 * Whether a tool call the model writes as text runs, for models the
	 * catalog gives a text-call grammar. Off unless `true`, and dangerous on: a
	 * call the model meant cannot be told from call syntax it repeats out of a
	 * file, a page or an image, or was talked into spelling out. Off, such a
	 * call is reported as a failed tool call and nothing runs.
	 */
	textToolCalls?: boolean;
	/**
	 * Whether a call the model wrote as text lacks the intent argument its tool
	 * was sent with. Such a call is likely copied from content that never saw
	 * the schema, so it is refused even with {@link textToolCalls} on. The
	 * reverse proves nothing: a call with an intent is trusted no further.
	 */
	textCallLacksIntent?: (name: string, args: Readonly<Record<string, unknown>>) => boolean;
	temperature?: number;
	topP?: number;
	topK?: number;
	minP?: number;
	presencePenalty?: number;
	repetitionPenalty?: number;
	/** MLP neurons to dose at every token. Sent only to models with `supportsDoses`. */
	doses?: readonly NeuronDose[];
	/**
	 * Stop sequences. Anthropic encodes as `stop_sequences` (array, max 4);
	 * OpenAI chat-completions encodes as `stop` (string or array of up to 4);
	 * OpenAI Responses API has no `stop` field today (silently dropped by the
	 * provider when present).
	 */
	stopSequences?: string[];
	/**
	 * Frequency penalty (OpenAI). Penalizes new tokens based on existing frequency
	 * in the text so far. Range -2.0 to 2.0. Parallel to {@link presencePenalty}.
	 */
	frequencyPenalty?: number;
	maxTokens?: number;
	/** @internal Estimated occupancy of the input used to fit this request's output cap. */
	estimatedPromptTokens?: number;
	signal?: AbortSignal;
	/**
	 * HTTP attempt budget for Chat Completions, Responses SSE and Anthropic Messages.
	 * Set to one when the caller owns transient retries and model fallback.
	 */
	maxHttpAttempts?: number;
	apiKey?: string;
	/** @internal Stored credential row serving this request, when known. */
	credentialId?: number;
	/** @internal Non-secret identity of the bearer serving this attempt; never persisted in history. */
	oauthIdentity?: OAuthRequestIdentity;
	cacheRetention?: CacheRetention;
	/**
	 * Anthropic preserved-thinking behavior when a signed block no longer matches
	 * its conversation prefix. Binding-capable models default to `"drop_block"`.
	 */
	anthropicPrefixMismatchBehavior?: "drop_block" | "error";
	/**
	 * Leave other models' reasoning, which would replay as text, out of the
	 * request. Anthropic Messages only; other providers ignore it.
	 */
	omitDemotedReasoning?: boolean;
	/**
	 * Save each refused request, with the reply streamed before the refusal, to
	 * the rejected-request dumps (`~/.omp/logs/http-400-requests/`). Also attach
	 * the payload-free refusalTimeline to that reply. Anthropic Messages only.
	 */
	dumpRefusals?: boolean;
	/**
	 * Anthropic on-demand compaction (`compact-2026-09-04` beta). Sends a
	 * top-level `compaction: { type: "summarize", instructions? }` request; the
	 * signed summary arrives as an {@link AnthropicCompactionPayload}.
	 * Ignored by providers and endpoints without on-demand compaction support.
	 */
	anthropicCompaction?: AnthropicCompactionRequest;
	/** Attribute Anthropic Messages requests to this user profile (`anthropic-user-profile-id`). */
	userProfileId?: string;
	/**
	 * Additional headers to include in provider requests.
	 * These are merged on top of model-defined headers.
	 */
	headers?: Record<string, string>;
	/**
	 * Optional explicit request attribution override for providers that support it.
	 */
	initiatorOverride?: MessageAttribution;
	/**
	 * Maximum delay in milliseconds to wait for a retry when the server requests a long wait.
	 * If the server's requested delay exceeds this value, the request fails immediately
	 * with an error containing the requested delay, allowing higher-level retry logic
	 * to handle it with user visibility.
	 * Default: 60000 (60 seconds). Set to 0 to disable the cap.
	 */
	maxRetryDelayMs?: number;
	/**
	 * Optional metadata to include in API requests.
	 * Providers extract the fields they understand and ignore the rest.
	 * For example, Anthropic uses `user_id` for abuse tracking and rate limiting.
	 */
	metadata?: Record<string, unknown>;
	/**
	 * Provider-owned request configuration. Provider hooks interpret this bag;
	 * generic API transports do not forward its fields onto the wire.
	 */
	providerOptions?: Readonly<Record<string, unknown>>;
	/** OpenAI Responses/Codex response fields to include verbatim. */
	include?: OpenAIResponseInclude[];
	/**
	 * Config options for the thinking/response loop guard.
	 */
	loopGuard?: {
		enabled?: boolean;
		checkAssistantContent?: boolean;
		/** Keep exact-cycle protection but skip semantic repetition heuristics. */
		exactOnly?: boolean;
		/**
		 * Cut Gemini reasoning that narrates `GEMINI_HEADER_RUNAWAY_THRESHOLD`
		 * titled thoughts without a tool call, and continue with a reminder to
		 * act. Unset: on.
		 */
		toolCallReminder?: boolean;
	};
	/**
	 * Advisory token budget for a full agentic loop. Anthropic encodes this as
	 * `output_config.task_budget` with the `task-budgets-2026-03-13` beta header.
	 */
	taskBudget?: TokenTaskBudget;
	/**
	 * Optional session identifier for providers that support session-based
	 * routing, request affinity, or transport reuse. Providers may also use this
	 * as the prompt-cache key when `promptCacheKey` is not set.
	 */
	sessionId?: string;
	/**
	 * Optional prompt-cache identity. OpenAI-family providers use this for
	 * `prompt_cache_key` payloads and cache-affinity headers such as
	 * `x-grok-conv-id`; when omitted, they fall back to `sessionId`.
	 */
	promptCacheKey?: string;
	/** Cache route of an independent fork. Unlike parentSessionId this never inherits request controls. */
	cacheAffinitySessionId?: string;
	/**
	 * OpenAI GPT-5.6+ prompt-cache policy. Ignored by providers that do not
	 * support explicit OpenAI cache breakpoints; explicit mode fails locally on
	 * incompatible OpenAI-compatible endpoints.
	 */
	promptCache?: OpenAIPromptCacheOptions;
	/**
	 * Server-side turn chaining: OpenAI Responses `previous_response_id` and
	 * Anthropic message threads. `false` sends every request in full (diagnostic
	 * callers comparing independent requests); `true` chains even where the
	 * provider would not by default. Unset follows the provider default.
	 */
	statefulResponses?: boolean;
	/**
	 * Store this request's result server-side on hosts that support it
	 * (`compat.storeResponses`, e.g. Muse Code), so a stream that drops
	 * mid-turn resumes from `GET /responses/{id}` instead of re-running the
	 * turn. Privacy: stored runs retain prompts and outputs on the provider.
	 * Unset falls back to `PI_MUSE_STORE_RESPONSES`, then the host's
	 * `configureProviderStoreResponses` default, else off. Ignored on hosts
	 * without the capability.
	 */
	storeResponses?: boolean;
	/**
	 * Gemini: stream function-call arguments as they are generated, on models whose
	 * catalog row accepts it (`compat.streamFunctionCallArguments`: Vertex and the
	 * Interactions API, Gemini 3+). Off unless `true`: with it on, Gemini fails
	 * calls with long arguments as `malformed_tool_call` far more often. Ignored
	 * elsewhere.
	 */
	streamFunctionCallArguments?: boolean;
	/**
	 * Request the Daybreak Blue cyber access program on Codex when the account
	 * is eligible (see `openai-codex/access-programs.ts`). `false` omits
	 * `access_programs`. Unset falls back to the host's
	 * `configureCodexAccessPrograms` default, else on. Ignored elsewhere.
	 */
	codexAccessPrograms?: boolean;
	/**
	 * Disable native reasoning when the caller supplies an external scratchpad.
	 * OpenAI Responses emits `reasoning: { effort: "none" }`; Anthropic and
	 * Google transports use their native thinking-off controls.
	 */
	forceReasoningOff?: boolean;
	/**
	 * Provider-scoped mutable state store for this agent session.
	 * Providers can use this to persist transport/session state between turns.
	 */
	providerSessionState?: Map<string, ProviderSessionState>;
	/** @internal Registry-scoped models.db for persistent unknown-model thinking probes. */
	thinkingCapabilityDbPath?: string;
	/**
	 * Session a side request branches from, so it can read the parent's cached
	 * prefix. Providers that keep per-conversation request controls (OpenAI
	 * `configuration_update` effort baselines) plan the request against a copy
	 * of that session's controls, never changing the parent's state; the Codex
	 * backend and OpenCode (`x-opencode-session`) also route it with the
	 * parent's cache affinity (session headers).
	 */
	parentSessionId?: string;
	/**
	 * Explicit cursor role in the session radix tree. Only `"main"` turns record
	 * the session's frozen live wire root for downstream forks (e.g. V2 compaction);
	 * local summarizers and side requests without `"main"` never overwrite it.
	 */
	cursorRole?: "main" | "fork";
	/**
	 * Provider state of the {@link parentSessionId} session, for a side request that keeps its own
	 * `providerSessionState` map. The parent's per-conversation request controls (OpenAI
	 * `configuration_update` effort baselines) are read from here, never written.
	 */
	parentProviderSessionState?: Map<string, ProviderSessionState>;
	/**
	 * Plan OpenAI `configuration_update` effort against a copy of this
	 * session's controls: the request replays the conversation's recorded
	 * updates, so it shares the turn's cached prefix, and its own effort never
	 * reaches the session. Provider-native compaction re-issuing a turn sets it.
	 */
	forkEffortControls?: boolean;
	/**
	 * Run at the model's lowest effort where the transport carries the change as
	 * a per-message control that keeps the cached prefix (Anthropic per-message
	 * effort, OpenAI `configuration_update`). Elsewhere the requested effort
	 * applies unchanged: changing request-level reasoning forfeits the cache.
	 */
	minimizeEffort?: boolean;
	/**
	 * Source of user steering a provider may deliver into the response it is
	 * streaming (OpenAI Responses `response.steer` over the Codex WebSocket).
	 * Providers without mid-response input ignore it; unclaimed steering stays
	 * with the caller for its next request.
	 */
	liveSteering?: LiveSteering;
	/** Canonical Codex compaction classification; ignored by other providers. */
	codexCompaction?: CodexCompactionRequestContext;
	/**
	 * Optional per-provider concurrent request cap for LLM stream calls. Keys are
	 * provider ids (`model.provider`); positive numeric values cap in-flight
	 * requests across local OMP processes that share the same config root. Omitted
	 * providers are unlimited. Non-chat provider APIs that bypass stream helpers
	 * are not covered.
	 */
	maxInFlightRequests?: Record<string, number>;
	/** Called after the provider slot is acquired, before each model dispatch; throwing refuses that attempt. */
	beforeDispatch?: () => void;
	/** @internal Keep the in-flight permit until a provider's bounded terminal drain finishes. */
	waitForTerminalDrain?: boolean;
	/**
	 * Optional callback for inspecting or replacing provider payloads before sending.
	 * Return undefined to keep the payload unchanged.
	 * A pre-send standard Responses WS fallback rebuilds the HTTP candidate and
	 * invokes this hook again. WS connection-local delta shaping follows it.
	 */
	onPayload?: (
		payload: unknown,
		model?: Model<Api>,
		signal?: AbortSignal,
	) => unknown | undefined | Promise<unknown | undefined>;
	/**
	 * Optional callback for provider response metadata after headers are received.
	 * Standard Responses WS reports each physical handshake once with
	 * metadata.transport="websocket" and metadata.phase="handshake", not each
	 * generation. Its headers are not per-generation cache/request metadata.
	 */
	onResponse?: (response: ProviderResponseMetadata, model?: Model<Api>, signal?: AbortSignal) => void | Promise<void>;
	/**
	 * Optional callback for raw Server-Sent Events as they arrive from HTTP streaming providers,
	 * plus synthesized SSE-shaped frames for the Codex WebSocket transport (one synthetic frame
	 * per JSON request/response message). WebSocket frames are tagged with a leading
	 * `: ws → <type>` (outbound) or `: ws ← <type>` (inbound) comment line in `RawSseEvent.raw`.
	 *
	 * Diagnostic only: provider implementations must ignore callback failures and must not
	 * let observers alter stream contents.
	 */
	onSseEvent?: (event: RawSseEvent, model?: Model<Api>) => void;
	/**
	 * Optional override for the first-event watchdog in milliseconds. Built-in
	 * providers apply this budget twice when they can: once to the underlying
	 * SDK/request while waiting for the HTTP stream object to exist, then again
	 * in the iterator while waiting for the first semantic stream event. Set to
	 * `0` to disable both layers for this request. After the first semantic
	 * event arrives, `streamIdleTimeoutMs` governs inter-event stalls. Falls
	 * back to `PI_STREAM_FIRST_EVENT_TIMEOUT_MS` and then to a 900s default.
	 * OpenAI-family transports additionally honor
	 * `PI_OPENAI_STREAM_FIRST_EVENT_TIMEOUT_MS` as the most-specific override and
	 * floor the first-event budget at the resolved idle (per-call
	 * `streamIdleTimeoutMs` or `PI_OPENAI_STREAM_IDLE_TIMEOUT_MS`) so slow local
	 * OpenAI-compatible servers are not undercut during prompt processing.
	 *
	 * Iterator-level honored by: every built-in provider (via the lazy-stream
	 * forwarder in `register-builtins`). SDK-request honored by:
	 * `openai-completions`, `openai-responses`, `azure-openai-responses`,
	 * `anthropic-messages`.
	 */
	streamFirstEventTimeoutMs?: number;
	/**
	 * Optional override for the maximum idle gap between streamed events in
	 * milliseconds. Once the first event arrives, this guards against silent
	 * mid-stream stalls (broker dies, half-open socket, model produces no real
	 * progress for too long). Set to `0` to disable. Falls back to
	 * `PI_STREAM_IDLE_TIMEOUT_MS` (alias: `PI_OPENAI_STREAM_IDLE_TIMEOUT_MS`)
	 * and then to a 900s default.
	 */
	streamIdleTimeoutMs?: number;
	/**
	 * Optional observer of retries a provider makes on its own: called as it starts
	 * waiting to resend a request whose attempt failed (overload, rate limit,
	 * transport error). Covers provider retry loops and `fetchWithRetry`'s HTTP
	 * retries. Diagnostic only: providers ignore observer failures.
	 */
	onProviderRetry?: (retry: ProviderRetry, model?: Model<Api>) => void;
	/**
	 * Optional observer of sticky provider-session serialization changes: called
	 * once when a provider flips a latch that alters the bytes of later requests
	 * for unchanged input (see {@link ProviderLatch}). Only reported when the
	 * latch persists past the request (in `providerSessionState` or the reply's
	 * persisted provider payload). Diagnostic only: providers ignore observer
	 * failures.
	 */
	onProviderLatch?: (latch: ProviderLatch) => void;
	/**
	 * Aborting this signal ends the request the way the stream idle watchdog does:
	 * the stream fails with a retryable `StreamTimeoutError` (the "stalled" error),
	 * not a caller abort, so a host's automatic retry resends it. Honored by every
	 * built-in provider (the shared stream forwarder in `register-builtins`).
	 */
	stallSignal?: AbortSignal;
	/**
	 * Optional cap on Codex SSE pre-response attempts, including the initial
	 * request. WebSocket retries and outer agent retries have separate budgets.
	 * Finite values below `1` and non-finite values are clamped to one request;
	 * omission preserves the provider default.
	 */
	codexSseMaxAttempts?: number;
	/**
	 * Optional retry delay hook for tests and transports that need custom scheduling.
	 */
	providerRetryWait?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
	/**
	 * Receives each attempt a replay-safe retry discards (an empty completion, a
	 * transient provider error) before the replacement request is sent. The
	 * provider may have billed it; the delivered result never carries its usage.
	 * Attempts with no tokens and no billing frame (a bare 429 or 5xx) are not reported.
	 */
	onDiscardedAttempt?: (message: AssistantMessage, reason: DiscardedAttemptReason) => void;
	/**
	 * Accept a normal provider stop with no visible text or tool call as a
	 * successful completion. Passive callers and zero-output cache refreshes use
	 * this because silence is their expected result; interactive agent turns
	 * retain empty-response retries by default.
	 */
	acceptEmptyResponse?: boolean;
	/**
	 * Optional `fetch` implementation override. Providers route every HTTP
	 * request — direct calls, SDK clients, and retry helpers — through this
	 * implementation when set. Defaults to `globalThis.fetch`. Providers that
	 * do not use `fetch` (Bedrock's AWS SDK transport, Cursor's HTTP/2
	 * channel) silently ignore the override.
	 * Standard Responses defaults to HTTP/SSE when set unless a request or model
	 * explicitly selects WebSockets. WebSocket connections do not use this hook.
	 */
	fetch?: FetchImpl;
	/** Current session working directory for providers that need workspace-scoped discovery. */
	cwd?: string;
	/**
	 * This request will not be continued. Antigravity CLI runs it on a
	 * disposable host so the finished process is stopped and its conversation
	 * files are deleted when the request ends, even when `sessionId` is set.
	 * Other built-in providers ignore this flag. Providers registered by
	 * extensions receive it too: a stateful one should answer on a throwaway
	 * session, since `sessionId` can name the live conversation.
	 */
	oneOff?: boolean;

	/** Cursor exec/MCP tool handlers (cursor-agent only). */
	execHandlers?: CursorExecHandlers;
	/**
	 * Anthropic fallback credit redemption handle from a prior classifier refusal.
	 * When present, the Anthropic provider replays the frozen request body and betas with
	 * the new model and `fallback_credit_token` to redeem prompt cache credit.
	 */
	fallbackCreditRedemption?: AnthropicFallbackCreditHandle;
	/**
	 * Anthropic subscription usage-limit state machine (wrap-up allowance and
	 * Claude Code's `/low-priority`). Consulted only for first-party OAuth
	 * `anthropic` requests: stamps `anthropic-usage-limit: slow` while active,
	 * observes limit headers, and decides capacity waits.
	 */
	anthropicSlowMode?: AnthropicSlowModeHooks;
	/**
	 * Keep an Anthropic subscription session's 1-hour prompt cache warm with
	 * `cache_touch` renewals while the session is active (beta
	 * `cache-keepalive-2026-09-03`; first-party OAuth agent-loop requests with a
	 * `sessionId`). While a record is live the cache lapses about five minutes
	 * after the last touch rather than an hour after the last request.
	 */
	anthropicCacheKeepalive?: boolean;
	/**
	 * Prompt-cache pre-warm (Anthropic Messages only). The provider builds the
	 * request exactly as it would otherwise (same `onPayload` hooks, auth, and
	 * headers, so the cache key is identical), then sends it non-streaming
	 * with `max_tokens: 0`: the endpoint reads the prompt, refreshes the cache
	 * at its breakpoints, and returns usage with no output billed. The stream
	 * emits `start` then `done` with empty content, `stopReason: "length"`,
	 * and that usage. Ends in an `error` event, sending nothing, when the
	 * request has budget thinking, a forced `tool_choice`, or structured
	 * output, which the endpoint rejects. Other providers ignore the flag and generate normally,
	 * so callers gate it on `promptCacheRefresh` returning "prewarm".
	 */
	prewarm?: boolean;
}

/**
 * Caller-owned queue of user steering that a provider pulls from while a
 * response streams. See {@link StreamOptions.liveSteering}.
 */
export interface LiveSteering {
	/** Resolves once steering may be claimable, or when `signal` aborts. Never consumes input. */
	wait(signal: AbortSignal): Promise<void>;
	/** Takes the queued steering as provider messages; `undefined` when none is deliverable now. */
	claim(signal: AbortSignal): Promise<LiveSteerClaim | undefined>;
}

/**
 * Steering taken from a {@link LiveSteering} source. The provider settles it
 * exactly once; later calls are ignored.
 */
export interface LiveSteerClaim {
	readonly messages: readonly UserMessage[];
	/** The server owns the input: the caller records it right after the current response. */
	accept(): void;
	/** Not delivered: the caller sends the input with its next request. */
	reject(): void;
}

/** Reasoning summary detail level (Responses/Converse `reasoning.summary`); provider options use `null` to suppress it. */
export type ReasoningSummary = "auto" | "concise" | "detailed";

// Unified options with reasoning passed to streamSimple() and completeSimple()
export interface SimpleStreamOptions extends Omit<StreamOptions, "apiKey"> {
	/**
	 * API key for the request: either a static bearer string, or an
	 * {@link ApiKeyResolver} that mints/rotates the key across the central
	 * a/b/c auth-retry policy. `streamSimple`/`completeSimple` resolve a
	 * resolver to a string before per-provider dispatch, so providers only
	 * ever see the resolved {@link StreamOptions.apiKey} string.
	 */
	apiKey?: ApiKey;
	reasoning?: Effort;
	/**
	 * Force-disable reasoning for the request even when the model supports it.
	 * Takes precedence over `reasoning`. Useful for fast utility calls
	 * (e.g. title generation) where the model would otherwise burn the entire
	 * output budget on internal thinking. Provider support is format-specific:
	 * some transports can disable reasoning directly, while generic
	 * effort-based OpenAI-compatible endpoints use the lowest supported effort.
	 */
	disableReasoning?: boolean;
	/**
	 * If true, request that the provider omit thinking/reasoning summaries
	 * from the response (e.g. Anthropic `thinking.display = "omitted"`,
	 * OpenAI Responses `reasoning.summary` left unset). The model still
	 * reasons internally; only the human-readable summary stream is dropped.
	 * Useful when the UI hides thinking blocks anyway and the summary is wasted bandwidth.
	 */
	hideThinkingSummary?: boolean;
	/** Request a visible reasoning summary at this level, with or without an effort; `hideThinkingSummary` wins. */
	reasoningSummary?: ReasoningSummary;
	/**
	 * Show the progress updates a model writes between tool calls instead of
	 * reasoning summaries, where it writes them (Anthropic `thinking.display:
	 * "updates"`); reasoning comes back empty. Elsewhere summaries are unchanged.
	 * {@link hideThinkingSummary} wins.
	 */
	thinkingProgressUpdates?: boolean;
	/**
	 * Show short live titles of what the model is working on instead of
	 * reasoning summaries, where the endpoint writes them (Anthropic
	 * `thinking.display: "titles"`). Elsewhere summaries are unchanged. Wins over
	 * {@link thinkingProgressUpdates}; {@link hideThinkingSummary} wins over both.
	 */
	thinkingTitles?: boolean;
	/** OpenAI Responses/Codex `text.verbosity` response detail level. */
	textVerbosity?: "low" | "medium" | "high";
	/** Custom token budgets for thinking levels (token-based providers only) */
	thinkingBudgets?: ThinkingBudgets;
	/** Use the wire API's minimum output cap for a cache replay, including adaptive thinking. */
	cacheReplay?: boolean;
	/** Cursor exec handlers for local tool execution */
	cursorExecHandlers?: CursorExecHandlers;
	/**
	 * Optional rewrite of Cursor exec-channel tool results. May return a Promise.
	 *
	 * The Agent reserves the original result in its buffer before awaiting this
	 * hook, and the `message_end` drain waits for a still-pending rewrite, so an
	 * async transformer is honored even when the turn closes in the same chunk.
	 * A rejecting transformer is swallowed and the reserved payload stands in.
	 */
	cursorOnToolResult?: CursorToolResultHandler;
	/** The caller's client runs every tool: Cursor offers them all as MCP tools and hands each call off to it. */
	cursorExternalToolExecutor?: boolean;
	/**
	 * Amazon Bedrock Guardrail settings forwarded through transports that do not
	 * dispatch directly to the Bedrock provider. Model-level values take
	 * precedence when both are present.
	 */
	guardrailIdentifier?: string;
	guardrailVersion?: string;
	guardrailTrace?: "enabled" | "disabled" | "enabled_full";
	/**
	 * Bedrock invocation-log tags forwarded through transports that do not dispatch
	 * directly to the Bedrock provider. Unlike the guardrail fields above, these
	 * MERGE per key with the model's own `requestMetadata` (these win) rather than
	 * replacing it wholesale — they are independent attribution tags, not one value.
	 */
	requestMetadata?: Record<string, string>;
	/** Optional tool choice override for compatible providers */
	toolChoice?: ToolChoice;
	/** OpenAI service tier for processing priority/cost control. Ignored by non-OpenAI providers. */
	serviceTier?: ServiceTier;
	/** Explicit Kimi Code API format override; omitted uses live per-model protocol metadata. */
	kimiApiFormat?: "openai" | "anthropic";
	/** API format for Synthetic provider: "openai" or "anthropic" (default: "openai") */
	syntheticApiFormat?: "openai" | "anthropic";
	/** Standard Responses is opt-in and catalog-gated; either model/request false vetoes true. Codex keeps its independent policy. */
	preferWebsockets?: boolean;
	/**
	 * Send the request through the provider's WebSocket delta tunnel, which uploads only what changed
	 * since the session's previous request. Applies to providers whose catalog rule sets
	 * `supports-delta-tunnel` and to `transport: "pi-native"` providers (their gateway's
	 * `/v1/tunnel`); default off.
	 */
	deltaTunnel?: boolean;
	/**
	 * OpenRouter routing-variant suffix automatically appended to model IDs when
	 * the request targets OpenRouter (`model.provider === "openrouter"`). Common
	 * values: `"nitro"` (throughput), `"floor"` (cheapest), `"online"` (web
	 * search plugin), `"exacto"` (cherry-picked high-quality providers, only
	 * defined for some models). Ignored when the resolved model id already
	 * contains a `:<variant>` suffix (e.g. the user typed `:nitro` explicitly
	 * or the catalog entry already names the variant).
	 */
	openrouterVariant?: string;
	/**
	 * Caller-owned Google context-cache resource name. Forwarded only to the
	 * direct Gemini GenerateContent and Vertex GenerateContent APIs; all other
	 * providers ignore it. Callers own the cache lifecycle and compatibility.
	 */
	cachedContent?: string;
	/**
	 * Anthropic `server-side-fallback-2026-06-01` fallback chain (top-level
	 * `fallbacks` request field). Opt-in ONLY — leaving this undefined is
	 * the default and preserves the pre-fallback behavior on every
	 * provider. Non-Anthropic providers ignore the field.
	 */
	fallbacks?: FallbackParam[];
}

// Generic StreamFunction with typed options
export type StreamFunction<TApi extends Api> = (
	model: Model<TApi>,
	context: Context,
	options: OptionsForApi<TApi>,
) => AssistantMessageEventStream;

/**
 * Responses API assistant message phase. `partial_answer` (Codex 0.162+) marks
 * answer text that more output or tool calls may follow; `final_answer` ends the turn.
 */
export type AssistantMessagePhase = "commentary" | "final_answer" | "partial_answer";

export interface TextSignatureV1 {
	v: 1;
	id: string;
	phase?: AssistantMessagePhase;
}

export interface TextContent {
	type: "text";
	text: string;
	textSignature?: string; // e.g., for OpenAI responses, message metadata (legacy id string or TextSignatureV1 JSON)
	/**
	 * Where `text` of a signed Anthropic Messages turn differs from what the model
	 * wrote: it copied defused markup, which is stored restored
	 * (`utils/tool-markup-defuse.ts`). Replay puts the spaces back, so the turn's
	 * signature still covers its text. Never sent to a provider.
	 */
	restoredMarkup?: RestoredMarkup;
}

/** The zero-width spaces taken out of a {@link TextContent.text}. */
export interface RestoredMarkup {
	/** Length of the text they were taken out of; any other length means the text was rewritten since. */
	length: number;
	/** Ascending offsets into that text, one per space. */
	offsets: number[];
}

export interface ThinkingContent {
	type: "thinking";
	thinking: string;
	thinkingSignature?: string; // e.g., for OpenAI responses, the reasoning item ID
	itemId?: string; // item.id from output_item.added, used to match output_item.done
	/**
	 * `true`: `thinking` is a provider-written summary of the model's reasoning
	 * (OpenAI Responses `summary_text`, Gemini thought summaries). `false`: the
	 * wire delivered it as the reasoning itself, not marked as a summary
	 * (chat-completions reasoning fields, Responses `reasoning_text`, Devin
	 * `thinking`); whether that is the full trace is vouched for per family by
	 * the catalog's `portable-reasoning`. Unset when provenance is unknown,
	 * including turns recorded before parsers set it. Only `false` blocks
	 * replay natively on another host.
	 */
	summary?: boolean;
	/**
	 * `true`: the block is narration — prose the model addressed to the user
	 * between tool calls, which the provider returned as a signed thinking block
	 * (Anthropic connector-text summarization). It stays a thinking block for
	 * replay; user-facing surfaces present it as answer text.
	 */
	narration?: boolean;
	/**
	 * `true`: `thinking` holds short status titles, one per line, that the provider
	 * wrote in place of a summary (Anthropic `thinking.display: "titles"`). They
	 * describe the reasoning without carrying it, so only the signed block replays.
	 */
	titles?: boolean;
	/**
	 * How long the model spent on this block (ms), from its `thinking_start` to its
	 * `thinking_end` on the stream ({@link AssistantMessageEventStream} stamps it), so a
	 * transcript replayed from history still reads the time. Unset for a block cut off
	 * before it ended, or recorded before it was measured. Never sent to a provider.
	 */
	duration?: number;
}

export interface RedactedThinkingContent {
	type: "redactedThinking";
	data: string;
}

/**
 * Anthropic server-side-fallback boundary marker persisted on assistant
 * turns whose response switched models mid-stream, whether the request
 * opted into `AnthropicOptions.fallbacks` or a gateway opted in on its
 * behalf. Consumers other than the Anthropic provider MUST ignore it —
 * `transformMessages` strips the block on any non-Anthropic hop, and
 * `convertAnthropicMessages` only puts it on the wire for an opted-in
 * request to the official endpoint.
 */
export interface AnthropicFallbackContent {
	type: "fallback";
	from: { model: string };
	to: { model: string };
}

/**
 * Verbatim Anthropic web-search or tool-search call/result retained for
 * same-provider history replay. Other providers discard it in
 * `transformMessages`.
 */
export interface AnthropicServerToolContent {
	type: "anthropicServerTool";
	block:
		| {
				type: "server_tool_use";
				id: string;
				name: "web_search" | "tool_search_tool_regex" | "tool_search_tool_bm25";
				input?: Record<string, unknown> | null;
				[key: string]: unknown;
		  }
		| {
				type: "web_search_tool_result" | "tool_search_tool_result";
				tool_use_id: string;
				content: unknown;
				[key: string]: unknown;
		  };
}

/** Provider-native uploaded file reference for image reuse without retransmitting bytes. */
export interface ProviderFileReference {
	provider: "openai" | "anthropic" | "google";
	id?: string;
	uri?: string;
	expiresAt?: number;
}

export interface ImageContent {
	type: "image";
	data: string; // base64 encoded image data
	mimeType: string; // e.g., "image/jpeg", "image/png"
	/**
	 * OpenAI-only resolution hint. `"original"` preserves native resolution
	 * (required for snapcompact frames, whose glyphs do not survive the
	 * default `auto` downscale). Providers without a detail knob ignore it.
	 */
	detail?: "auto" | "low" | "high" | "original";
	/** Provider-native file reference preferred only by its matching provider. */
	providerFile?: ProviderFileReference;
	/**
	 * Optional https mirror of `data`, served by a caller-run blob server.
	 * Providers whose API fetches remote images send this URL instead of the
	 * base64 payload; every other provider ignores it. `data` remains the
	 * source of truth — the URL must serve exactly those bytes, and callers
	 * are responsible for keeping it stable across turns (prefix caches hash
	 * the URL string, and Anthropic silently forgets images when a resent
	 * turn differs byte-wise).
	 */
	url?: string;
}

/** Audio input block carried in user or tool-result messages for native audio models. */
export interface AudioContent {
	type: "audio";
	/** Base64-encoded audio bytes. */
	data: string;
	/** Audio media type (e.g. `audio/mpeg`, `audio/wav`, `audio/mp4`, `audio/ogg`, `audio/webm`, `audio/pcm`). */
	mimeType: string;
	/** Optional audio format descriptor (required for headerless `audio/pcm`). */
	format?: {
		type: string;
		sampleRate?: number;
	};
	/** Probed duration in seconds, when available. */
	durationSeconds?: number;
	/** Local path or `local://` session URL where the source file is kept. */
	sourcePath?: string;
}

/** Client-backed video attachment for native `video_read` models, with an optional contact-sheet fallback preview. */
export interface VideoReferenceContent {
	type: "video";
	/** Client video identifier (1..64 UTF-8 bytes) referenced by `input_video_reference` and `video_read` calls. */
	videoId: string;
	/** Local path or `local://` session URL where the video file is kept. */
	sourcePath: string;
	/** Container MIME type (e.g. `video/mp4`). */
	mimeType: string;
	/** Contact-sheet preview image used for UI display and fallback on models that cannot take the video. */
	preview?: ImageContent;
	/** Base64 bytes, loaded only into a request to a model that takes inline video; never stored in history. */
	data?: string;
	/** Optional probed stream metadata. */
	metadata?: {
		durationSeconds?: number;
		width?: number;
		height?: number;
		sourceFps?: number;
		hasAudio?: boolean;
		/** File size in bytes. */
		fileSize?: number;
	};
}

/** Content blocks permitted inside user, developer, and tool-result messages. */
export type UserContentBlock = TextContent | ImageContent | AudioContent | VideoReferenceContent;

export type ComputerAction =
	| {
			type: "click";
			button: "left" | "right" | "wheel" | "back" | "forward";
			x: number;
			y: number;
			keys?: string[] | null;
	  }
	| { type: "double_click"; x: number; y: number; keys: string[] | null }
	| { type: "drag"; path: Array<{ x: number; y: number }>; keys?: string[] | null }
	| { type: "keypress"; keys: string[] }
	| { type: "move"; x: number; y: number; keys?: string[] | null }
	| { type: "screenshot" }
	| { type: "scroll"; x: number; y: number; scroll_x: number; scroll_y: number; keys?: string[] | null }
	| { type: "type"; text: string }
	| { type: "wait" };

export interface ComputerSafetyCheck {
	id: string;
	code?: string | null;
	message?: string | null;
}

export interface ComputerToolCallMetadata {
	type: "computer";
	providerItemId: string;
	actions: ComputerAction[];
	pendingSafetyChecks: ComputerSafetyCheck[];
}

export interface VideoMetadataToolCallMetadata {
	type: "video_metadata";
	providerItemId: string;
	execution: "client" | "server";
	videoId?: string;
	fileId?: string;
}

export interface VideoReadFrameCrop {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface VideoReadFrameSize {
	width: number;
	height: number;
}

export interface VideoReadFrameOptions {
	fps: number;
	crop?: VideoReadFrameCrop | null;
	size?: VideoReadFrameSize | null;
}

export interface VideoReadToolCallMetadata {
	type: "video_read";
	providerItemId: string;
	execution: "client" | "server";
	videoId?: string;
	fileId?: string;
	startSeconds: number;
	endSeconds: number;
	modalities: ("frames" | "audio")[];
	frames?: VideoReadFrameOptions | null;
	compression?: number | null;
}

export type ToolCallProviderMetadata =
	| ComputerToolCallMetadata
	| VideoMetadataToolCallMetadata
	| VideoReadToolCallMetadata;

export type ComputerScreenshotRef =
	| { type: "computer_screenshot"; image_url: string; file_id?: never }
	| { type: "computer_screenshot"; file_id: string; image_url?: never };

export interface ComputerToolResultMetadata {
	type: "computer";
	screenshot: ComputerScreenshotRef;
	acknowledgedSafetyChecks: ComputerSafetyCheck[];
}

export interface VideoMetadataWireOutput {
	duration_seconds: number;
	width: number;
	height: number;
	source_fps?: number | null;
	has_audio: boolean;
}

export interface VideoMetadataToolResultMetadata {
	type: "video_metadata";
	execution: "client" | "server";
	output: VideoMetadataWireOutput | string;
}

export interface VideoReadFrameWireOutput {
	timestamp_seconds: number;
	image_url: string;
}

export interface VideoReadAudioWireOutput {
	start_seconds: number;
	audio_url: string;
}

export interface VideoReadMediaWireOutput {
	frames?: VideoReadFrameWireOutput[] | null;
	audio?: VideoReadAudioWireOutput | null;
}

export interface VideoReadToolResultMetadata {
	type: "video_read";
	execution: "client" | "server";
	output: VideoReadMediaWireOutput | string;
	/** Text sent to the model after the result, whose output has no field for it. */
	note?: string;
}

export type ToolResultProviderMetadata =
	| ComputerToolResultMetadata
	| VideoMetadataToolResultMetadata
	| VideoReadToolResultMetadata;

export interface ToolCall {
	type: "toolCall";
	id: string;
	name: string;
	arguments: Record<string, unknown>;
	[kStreamingPartialJson]?: string;
	thoughtSignature?: string; // Google-specific: opaque signature for reusing thought context
	intent?: string; // Harness-level intent metadata extracted from traced tool arguments
	/**
	 * Verbatim in-band syntax block that produced this synthetic `ptc_*` call.
	 * Present only for owned prompt/tool-call formats; provider-native calls omit it.
	 */
	rawBlock?: string;
	/**
	 * Original wire-level name when the tool was invoked via OpenAI's custom-tool
	 * mechanism (e.g., `apply_patch`). Set by `openai-responses` on receive so
	 * the history-replay path can re-emit the call as `custom_tool_call` with
	 * its paired tool-result as `custom_tool_call_output`. Absent for regular
	 * JSON function tools.
	 */
	customWireName?: string;
	/** Responses API namespace for namespaced function and custom tools. */
	namespace?: string;
	/** Provider-native metadata required to execute and faithfully replay this call. */
	providerMetadata?: ToolCallProviderMetadata;
}

export type StopReason = "stop" | "length" | "toolUse" | "error" | "aborted";

export interface OpenAIResponsesHistoryPayload {
	type: "openaiResponsesHistory";
	provider?: string;
	dt?: boolean;
	items: Array<Record<string, unknown>>;
	/**
	 * Set on a turn whose request was retried after the server refused replayed
	 * encrypted reasoning (key rotation, another credential). That retry carried
	 * no encrypted reasoning from earlier turns, and later requests omit it too,
	 * so the refused blobs are never sent again.
	 */
	encryptedReasoningFloor?: boolean;
}

/** Anthropic `output_config.effort` level. */
export type AnthropicOutputEffort = "low" | "medium" | "high" | "xhigh" | "max";

/**
 * One `tool_addition`/`tool_removal` block of an Anthropic mid-conversation system message. An
 * addition with a `definition` defines the tool by value (`toolRedefinition`), replacing any
 * earlier definition of the name from that position on; without one it offers a declared tool.
 */
export type AnthropicToolChange =
	| { type: "tool_addition"; name: string; definition?: Tool }
	| { type: "tool_removal"; name: string };

/** Anthropic-only controls attached to a mid-conversation system message. */
export interface AnthropicMessagePayload {
	type: "anthropicMessage";
	clearAt?: "never" | "next_user_message";
	effort?: AnthropicOutputEffort;
	toolChanges?: AnthropicToolChange[];
}

/**
 * Controls an Anthropic request declared, recorded on its response so later
 * requests over the same transcript replay a byte-identical prefix.
 * Written by the Anthropic provider; read by it and by the Agent's inactive-tool lookup.
 */
export interface AnthropicRequestControls {
	/**
	 * `context.messages.length` of the request that produced this response, i.e. the
	 * response's own index. A record found at another index belongs to a history that was
	 * rewritten before it (compaction, dropped messages) and is not replayed as controls.
	 */
	messageIndex: number;
	/** Present when the request kept a stable tool declaration (`supportsMidConversationToolChanges`). Source tool names, not wire names. */
	tools?: {
		/** Top-level `tools` in wire order. */
		declared: string[];
		/** Subset of `declared` sent with `defer_loading: true`. */
		deferred: string[];
		/** Tools active at the end of the request, in `context.tools` order. */
		active: string[];
		/** Definitions this request sent by value after its history, as sent, so later requests replay them. */
		redefined?: Tool[];
	};
	/** Present when the request kept a stable effort (`supportsPerMessageEffort`); `null` = API default. */
	effort?: { topLevel: AnthropicOutputEffort | null; tail: AnthropicOutputEffort | null };
}

/**
 * Anthropic on-demand compaction summary (`compact-2026-09-04` beta).
 *
 * Produced by the Anthropic provider on the assistant message of a request
 * that streamed a `compaction` content block, and attached to the user-role
 * compaction summary message that replaces the compacted history so the
 * provider can replay the block verbatim: the API drops every block that
 * precedes it. `content` is the plain-text summary, so every other provider
 * reads the message text and ignores the payload.
 */
export interface AnthropicCompactionPayload {
	type: "anthropicCompaction";
	/** Provider that produced the summary; only that provider replays it natively. */
	provider: string;
	content: string;
	/** Signature of an on-demand block; replayed verbatim. */
	signature?: string;
	/** Net tool changes across the summarized range; covered by the signature, replayed verbatim. */
	toolChanges?: Record<string, unknown>[];
	/** Legacy threshold block state (`compact-2026-01-12`); replay-only. */
	encryptedContent?: string;
	/**
	 * Harness-appended file metadata (`<files>` section) kept out of the
	 * byte-identical block. The converter replaces the summary message with the
	 * block and skips its text, so it replays this as a user message after the
	 * block's retained tail: before the first message created after the summary.
	 */
	filesText?: string;
	/**
	 * File metadata of earlier summaries whose replay position lies inside this
	 * summary's retained tail. Retained messages must reach the API unchanged,
	 * so each keeps replaying where it did: before the first message created
	 * after `after` (the earlier summary's commit time).
	 */
	retainedFiles?: AnthropicCompactionFiles[];
	/**
	 * Set on summaries whose retained tail replays unchanged: file metadata
	 * after the tail, earlier metadata at `retainedFiles`. Summaries persisted
	 * without it keep their original layout (metadata after the first retained
	 * turn), since later thinking was signed against those bytes.
	 */
	exactTail?: true;
}

/** File metadata replayed at a fixed point of a natively compacted conversation. */
export interface AnthropicCompactionFiles {
	text: string;
	/** Replays before the first message created after this time (ms). */
	after: number;
}

/**
 * Records Cursor's server wrote into the client's conversation store for one
 * assistant turn: the `rootPromptMessagesJson` entries after the user's message,
 * reasoning signatures and redacted reasoning included. Written and read by the
 * Cursor provider, which sends them back unchanged to the wire model that produced them.
 */
export interface CursorHistoryPayload {
	type: "cursorHistory";
	/** Wire route the records were written under, as sent (requested model, details id, max mode, parameters). */
	wireRoute: string;
	/** Digest of the turn's opening user message, content and paired tool results when recorded; a rewritten turn rebuilds instead. */
	digest: string;
	/** Record bytes (UTF-8 JSON) in conversation order; each blob id is the SHA-256 of its bytes. */
	records: string[];
}

/** Row counts of an agy conversation store at a turn end; truncating to them rewinds the conversation there. */
export interface AntigravityCliCheckpoint {
	steps: number;
	generations: number;
	executions: number;
}

/**
 * Where an Antigravity CLI (`agy`) step ran. Written and read by the
 * `antigravity-acp` transport: when the transcript diverges from agy's own
 * history, it rewinds agy's conversation to the newest turn end whose digest
 * still matches instead of replaying the whole transcript as text.
 */
export interface AntigravityCliPayload {
	type: "antigravityCli";
	/** agy conversation (ACP session) the step ran in. */
	conversationId: string;
	/** Structural digest of the transcript through this message. */
	digest: string;
	/** Present on the step that ended agy's turn. */
	checkpoint?: AntigravityCliCheckpoint;
}

export type ProviderPayload =
	| OpenAIResponsesHistoryPayload
	| AnthropicMessagePayload
	| AnthropicCompactionPayload
	| CursorHistoryPayload
	| AntigravityCliPayload;

/** Provider-reported rewrite applied to request content before inference. */
export interface ProviderInputTransformation {
	type: string;
	path?: string;
	reason?: string;
	[key: string]: unknown;
}

export interface UserMessage {
	role: "user";
	content: string | UserContentBlock[];
	/** Structured prompt; projected to provider content only at the request boundary. */
	richText?: readonly RichTextPart[];
	/** Original sender and body of a parent-agent IRC steer, for transcript presentation only. */
	parentIrc?: { from: string; body: string };
	/** True if the message was injected by the system (e.g., auto-continue). */
	synthetic?: boolean;
	/** True when injected mid-turn as a steer; consumed by the agent's pre-LLM transform to wrap it for emphasis. Never rendered. */
	steering?: boolean;
	/** The user wrote this input during a live voice call; it does not return the answer to the screen. */
	duringLiveCall?: true;
	/** An MCP server's resource notification: nobody's request. Never sent to the provider. */
	mcpNotification?: true;
	/** A `/live` voice server's steer or follow-up: no proof the user asked for it. Never sent to the provider. */
	liveControl?: true;
	/** Text an extension sent: no proof the user asked for it. Never sent to the provider. */
	fromExtension?: true;
	/**
	 * What of the content the user typed: `true` is all of it, a string only these words, where a command, a template,
	 * an attachment or a hook wrote the rest. Absent, nothing is known to be typed and the tool guard never takes the
	 * message as a request. Never sent to the provider.
	 */
	typedRequest?: string | true;
	/** True when the provider delivered this steer into the response it was streaming (`response.steer`). Display-only; never sent. */
	liveSteered?: boolean;
	/** Timestamp of a client-side history rewrite represented by this message. */
	historyRewriteAt?: number;
	/** Who initiated this message for billing/attribution semantics. */
	attribution?: MessageAttribution;
	/** Provider-specific opaque payload used to reconstruct transport-native history. */
	providerPayload?: ProviderPayload;
	timestamp: number; // Unix timestamp in milliseconds
}

export interface DeveloperMessage {
	role: "developer";
	content: string | UserContentBlock[];
	/** Who initiated this message for billing/attribution semantics. */
	attribution?: MessageAttribution;
	/** True if the message was injected by the system (e.g., auto-continue) and initiates a fresh run rather than continuing the current one. */
	synthetic?: boolean;
	/** True when the synthetic prompt was a deliberate operator action (`.`, `c` continue shortcut) rather than an automatic continuation — its timestamp is the turn's prompt time. */
	userInitiated?: boolean;
	/** See {@link UserMessage.typedRequest}. */
	typedRequest?: string | true;
	/** Provider-specific opaque payload used to reconstruct transport-native history. */
	providerPayload?: ProviderPayload;
	/**
	 * Set only on the message the OpenAI Responses provider inserts for a developer-role
	 * `additional_tools` input item (see {@link ResponsesToolControls}); never stored.
	 */
	additionalTools?: Tool[];
	timestamp: number; // Unix timestamp in milliseconds
}

/**
 * The tool declaration an OpenAI Responses request kept stable (`supportsAdditionalTools`),
 * recorded on its response so later requests over the same transcript replay a byte-identical
 * prefix: top-level `tools` stays `declared`, and tools enabled since ride `additional_tools`
 * items at the position each was first sent. Source tool names, not wire names.
 */
export interface ResponsesToolControls {
	/**
	 * `context.messages.length` of the request that produced this response, i.e. the response's
	 * own index. A record found at another index belongs to a rewritten history and is not replayed.
	 */
	messageIndex: number;
	/** Top-level `tools` in wire order. */
	declared: string[];
	/** Tools this request added in an `additional_tools` item placed right before its response. */
	added: string[];
	/** Tools that item defined again, as sent, so later requests replay them. */
	redefined?: Tool[];
}

/** How an automatic retry recovered or ultimately settled a failed attempt. */
export type AssistantRetryRecoveryKind = "credential" | "model" | "wait" | "plain";

/** Persisted presentation state for an assistant error superseded by an automatic retry saga. */
export type AssistantRetryRecovery =
	| {
			kind: "auto-retry";
			status: "recovered";
			attempt: number;
			recoveredAt: string;
			recovery: AssistantRetryRecoveryKind;
			note: string;
			supersededBy?: {
				timestamp: number;
				responseId?: string;
				provider: string;
				model: string;
			};
	  }
	| {
			kind: "auto-retry";
			status: "superseded";
			attempt: number;
			recovery: AssistantRetryRecoveryKind;
			note: string;
	  };

export interface ContextSnapshot {
	promptTokens: number; // authoritative provider prompt/input tokens
	nonMessageTokens: number; // estimated non-message total at send time
	/**
	 * Estimated tool-schema tokens included in `nonMessageTokens` (0 when the
	 * model defers schemas server-side). Lets a later model whose schema policy
	 * differs rebase the provider anchor instead of inheriting its schemas.
	 */
	toolSchemaTokens?: number;
	/** Estimated prompt tokens removed by local history rewrites after this provider snapshot was recorded. */
	historyRewriteTokensRemoved?: number;
	/**
	 * Compaction epoch current when this snapshot's provider request was recorded.
	 * A later compaction bumps the session epoch, so an anchor whose epoch is
	 * older than the current in-flight snapshot describes pre-compaction history
	 * and must not override the rebased estimate.
	 */
	compactionEpoch?: number;
	lastMessageTimestamp?: number;
	/**
	 * Snapcompact archive frames the request carried once every image limit had applied, never overstated. Absent when
	 * its archive had none to send, or when that was not recorded.
	 */
	archiveFrames?: number;
}

/** A received Anthropic frame or SDK event. Only structural metadata is retained. */
export interface RefusalStreamEvent {
	/** Monotonic milliseconds from the request start specified by the timeline's clock. */
	elapsedMs: number;
	event: string;
	index?: number;
	blockType?: string;
	deltaType?: string;
	/** UTF-16 code units in the observed primary block-start or delta string; zero is meaningful. */
	chars?: number;
	toolName?: string;
	toolId?: string;
	messageId?: string;
	stopReason?: string;
	category?: string;
	inputTokens?: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
	outputTokens?: number;
	reasoningTokens?: number;
	replayed?: boolean;
	incomplete?: boolean;
}

/** Payload-free arrival log of the physical response that refused an opt-in Anthropic request. */
export interface RefusalTimeline {
	/** SSE decoder dispatch versus an already-decoded transport iterator (not reconstructed SSE). */
	readonly source: "sse" | "sdk";
	/** Dispatch of the returned response's fetch, or messages.create for an opaque transport. */
	readonly clock: "fetch" | "client";
	/** Epoch milliseconds at this response's clock origin (performance.timeOrigin + monotonic start). */
	readonly startedAt: number;
	readonly events: readonly RefusalStreamEvent[];
}

export interface AssistantMessage {
	role: "assistant";
	content: (
		| TextContent
		| ThinkingContent
		| RedactedThinkingContent
		| AnthropicFallbackContent
		| AnthropicServerToolContent
		| ImageContent
		| ToolCall
	)[];
	api: Api;
	provider: Provider;
	model: string;
	/** Stored credential row that produced this turn; absent for external or unknown keys. */
	credentialId?: number;
	contextSnapshot?: ContextSnapshot;
	retryRecovery?: AssistantRetryRecovery;
	responseId?: string; // Provider-specific response/message identifier when the upstream API exposes one
	/** Provider request id (Anthropic's `request-id` response header); provider support asks for it when a request is refused or fails. */
	requestId?: string;
	/** Payload-free stream observations of this refused response; present only with dumpRefusals. */
	refusalTimeline?: RefusalTimeline;
	/**
	 * Name of the upstream provider an aggregator routed this request to, as
	 * reported in the response (e.g. OpenRouter's top-level `provider` field:
	 * `"OpenAI"`, `"Anthropic"`, `"Together"`). Distinct from `provider`, which
	 * is the configured gateway we called (`"openrouter"`). Undefined for direct
	 * providers that expose no such field.
	 */
	upstreamProvider?: string;
	/**
	 * Concrete model that produced this turn when it is knowable independently
	 * of the requested id: reported by a router that selected one, or recovered
	 * from a signed thinking block (Anthropic signatures name the serving
	 * model). Compared against `model` to notice a gateway serving something
	 * other than what was requested.
	 */
	upstreamModel?: string;
	/**
	 * Service tier the provider reported serving this turn, when the API echoes
	 * one (`response.service_tier`), falling back to the tier the request carried
	 * when the response omits the echo. Absent when the provider reports no tier
	 * or the echo cannot be trusted (proxies). This is the tier the turn actually
	 * ran on, which is what cost, premium-request, and speed accounting key on —
	 * the session's live setting may already have changed.
	 */
	serviceTier?: ServiceTier;
	usage: Usage;
	/**
	 * Visible output tokens a history rewrite (shake) has since removed from
	 * `content`. `usage.output` still counts them, so a replay estimate subtracts
	 * them to keep the turn's reasoning without recharging the removed text.
	 */
	elidedOutputTokens?: number;
	stopReason: StopReason;
	stopDetails?: StopDetails | null;
	errorMessage?: string;
	/** Stable recovery-classification text when errorMessage includes display-only diagnostics. */
	errorClassificationMessage?: string;
	/** True only when an exact request-body-read timeout failed on a full Responses replay, not a previous-response delta. */
	requestBodyReadTimeoutFullReplay?: boolean;
	/** Per-tool abort messages used when an aborted assistant turn needs different placeholder results per tool call. */
	toolCallAbortMessages?: Record<string, string>;
	/** HTTP status surfaced by the provider when the request failed. Populated by every provider's catch block alongside `errorMessage` so consumers (auth retry, telemetry, UI) can branch without regex-scraping the message. */
	errorStatus?: number;
	/** Structured machine-readable error classifier; see `utils/error-id.ts` for bit layout and helpers. */
	errorId?: number;
	/**
	 * True when the failure is a usage limit the provider stated for `model` alone
	 * (a per-model quota pool): credential bookkeeping blocks only that model and
	 * the credential's other models keep serving. Set from `AIError.markModelScopedLimit`.
	 */
	errorModelScoped?: boolean;
	/**
	 * True when the agent loop ended the turn with this error itself (for example, after the model
	 * kept missing a soft tool requirement), so no provider request failed.
	 */
	errorFromAgentLoop?: boolean;
	/**
	 * True when the run threw this error and nothing marks it as a provider failure (no HTTP status,
	 * no error kind): a bug, hook, or gate in the harness, not a failed request. The agent logs its stack.
	 */
	errorInternal?: boolean;
	/**
	 * True when the provider rejected the request because it requires a shorter
	 * history, even if the request fits the local context window. Routes directly
	 * to history compaction without retry, fallback-model switch, or context promotion.
	 */
	errorRequiresCompaction?: boolean;
	/**
	 * Stable identifiers for request features the provider silently dropped
	 * during this turn (e.g. `"priority"`). Set when a server-side rejection
	 * triggered an in-provider fallback retry that succeeded without the
	 * feature. Callers can use this to sync user-facing toggles back to the
	 * server's actual state.
	 */
	disabledFeatures?: string[];
	/** Provider-reported input rewrites such as dropped bound-thinking blocks. */
	inputTransformations?: ProviderInputTransformation[];
	/**
	 * Controls an Anthropic request declared, recorded on its response so later
	 * requests over the same transcript replay a byte-identical prefix.
	 */
	requestControls?: AnthropicRequestControls;
	/** Tool declaration an OpenAI Responses request kept stable; see {@link ResponsesToolControls}. */
	responsesToolControls?: ResponsesToolControls;
	/** Provider-specific opaque payload used to reconstruct transport-native history. */
	providerPayload?: ProviderPayload;
	/** In-memory fallback credit handle attached when a refusal response carries a fallback credit token. */
	fallbackCreditHandle?: AnthropicFallbackCreditHandle;
	/** On a refusal: how many of other models' reasoning blocks the refused request replayed as text. */
	demotedReasoningBlocks?: number;
	timestamp: number; // Unix timestamp in milliseconds
	duration?: number; // Request duration in milliseconds
	ttft?: number; // Time to first token in milliseconds
	/** Local wall-clock time the response finished streaming (ms since epoch); stamped by the session at message_end so prompt→yield timing never depends on provider-reported duration. */
	completedAt?: number;
	/** Retries the provider made on its own before this response, oldest first; stamped by the session at message_end. */
	providerRetries?: ProviderRetry[];
	/**
	 * Longest silence of the stream (ms): the widest gap between data frames after the
	 * first, or from the last one (the response headers, when no frame came) to the end.
	 * Stamped by the session at message_end, only when it reached the session's notice threshold.
	 */
	longestSilenceMs?: number;
}

export interface ToolResultMessage<TDetails = unknown> {
	role: "toolResult";
	toolCallId: string;
	toolName: string;
	content: UserContentBlock[];
	details?: TDetails;
	isError: boolean;
	/** Who initiated this message for billing/attribution semantics. */
	attribution?: MessageAttribution;
	/** Timestamp when output was pruned (ms since epoch). Undefined if unpruned. */
	prunedAt?: number;
	/**
	 * Timestamp when output was structurally compacted (ms since epoch). Kept
	 * separate from `prunedAt` so a tighter pass can still escalate it to full elision.
	 */
	compactedAt?: number;
	/**
	 * Timestamp when this tool result and its paired toolCall block were collapsed
	 * out of LLM context together (ms since epoch). Persisted for transcript display,
	 * omitted from provider requests and token counts.
	 */
	collapsedAt?: number;
	/**
	 * Set when this result is the stub left behind by collapsing a paired
	 * `toolCall` exchange: the call keeps an empty argument object and this
	 * result carries a one-line note. Unlike `collapsedAt`, a stub still reaches
	 * the provider — dropping it would orphan the kept `toolCall` — so it is
	 * excluded from collapse planning without being hidden from the request.
	 */
	collapsedStub?: boolean;
	/** Provider-native metadata required to faithfully replay this result. */
	providerMetadata?: ToolResultProviderMetadata;
	/**
	 * Tool-declared: this result carried no information worth retaining once
	 * consumed (zero matches, elapsed wait). Compaction passes may elide it.
	 * Never set together with isError.
	 */
	useless?: boolean;
	/**
	 * Tool-declared: the call was a poll with nothing to wait for. The loop guard
	 * counts repeated empty polls toward its threshold even when the poll tool
	 * is exempt. Never set together with isError.
	 */
	noop?: boolean;
	timestamp: number; // Unix timestamp in milliseconds
}

export type Message = (UserMessage | DeveloperMessage | AssistantMessage | ToolResultMessage) & {
	/** When shake rewrote this part of the prefix for subsequent turns. */
	shakeRewriteAt?: number;
};

/** Yield every image block of the messages that can carry images (user, developer, tool result), in order. */
export function* messageImageBlocks(messages: readonly Message[]): Generator<ImageContent> {
	for (const message of messages) {
		if (message.role !== "user" && message.role !== "developer" && message.role !== "toolResult") continue;
		if (!Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (block.type === "image") yield block;
		}
	}
}

export type CursorExecHandlerResult<T> = { result: T; toolResult?: ToolResultMessage } | T | ToolResultMessage;

/**
 * Optional rewrite of a Cursor exec-channel tool result.
 * May return a Promise. Returning `undefined` keeps the original result.
 *
 * The Agent reserves the original result in its buffer before awaiting this
 * hook, and the `message_end` drain waits for a still-pending rewrite, so an
 * async transformer is honored even when the turn closes in the same chunk.
 * A rejecting transformer is swallowed and the reserved payload stands in.
 */
export type CursorToolResultHandler = (
	result: ToolResultMessage,
) => ToolResultMessage | undefined | Promise<ToolResultMessage | undefined>;

/**
 * Identifies the synthesized assistant block a Cursor exec call was filed
 * under, so paths that produce no handler `toolResult` can still pair one.
 */
export interface CursorExecPairing {
	toolCallId: string;
	toolName: string;
}

export interface CursorMcpCall {
	name: string;
	providerIdentifier: string;
	toolName: string;
	toolCallId: string;
	args: Record<string, unknown>;
	rawArgs: Record<string, Uint8Array>;
	/**
	 * The frame asks only whether this call would be permitted — it must not
	 * run. The server sends it to resolve a smart-mode approval decision ahead
	 * of the real invocation, and answers with the dedicated `approved`
	 * variant, so executing here would fire a side-effecting tool the user has
	 * not yet been asked about (and fire it twice once the real call arrives).
	 */
	approvalOnly?: boolean;
}

export interface CursorTodoSnapshotItem {
	content: string;
	status: "pending" | "in_progress" | "completed" | "abandoned";
}

/**
 * Authoritative todo list state settled by Cursor's server-side
 * `update_todos` / `read_todos` tools.
 */
export interface CursorTodoSnapshot {
	todos: CursorTodoSnapshotItem[];
	/** True when the server reported the update as a merge. Presentation only. */
	merged: boolean;
}

/**
 * Settles a native todo call in the host.
 *
 * Called for every completed native todo call, not just successful ones: the
 * interactive todo card only resolves on a matching `tool_execution_end`, so a
 * refused or failed call that stayed silent would animate forever.
 *
 * `snapshot` is the server-confirmed list, or `null` when there is nothing to
 * mirror — a server error (`error` set), or a benign refusal with `error` null:
 * a filtered, truncated, or empty read, or a snapshot the local model cannot
 * represent (two rows sharing content). Local state MUST be left untouched
 * unless a snapshot is supplied.
 *
 * `toolCallId` is the id of the streamed native call, which is also the key the
 * interactive transcript filed the visible block under. The host MUST reuse it
 * when emitting the synthetic completion, or that block never resolves.
 *
 * Returns the result to persist for that block — always, since every settle
 * needs a paired result or `buildSessionContext` strips the block as dangling.
 * Only the host knows the phase grouping the todo renderer replays from, so the
 * provider persists this value verbatim. When no handler is registered at all,
 * the provider falls back to its own summary-only result.
 */
export type CursorTodoSyncHandler = (
	snapshot: CursorTodoSnapshot | null,
	toolCallId: string,
	error: string | null,
	origin?: "read" | "update",
) => ToolResultMessage;

export interface CursorShellStreamCallbacks {
	onStdout(data: string): void;
	onStderr(data: string): void;
}

/**
 * A modern Pi exec frame plus the call id the dispatcher minted for it.
 *
 * Unlike the legacy exec args (`ReadArgs`, `ShellArgs`, ...), the Pi frames
 * carry no `tool_call_id` field: on modern builds the id rides the streamed
 * `ToolCall` envelope (`ToolCall.tool_call_id = 57`) instead of each variant's
 * args. The exec channel has no access to that envelope, so the dispatcher
 * mints an id and hands it to the handler, keeping the synthesized transcript
 * block and its paired `toolResult` on the same key.
 */
export interface CursorPiCall<TArgs> {
	args: TArgs;
	toolCallId: string;
}

/** One resource a host's MCP servers advertise. */
export interface CursorMcpResource {
	uri: string;
	name?: string;
	description?: string;
	mimeType?: string;
	/** The server advertising it; Cursor addresses reads by this name. */
	server: string;
}

/**
 * The content of one resource read.
 *
 * `text` and `blob` are the wire's content oneof: exactly one is sent, with
 * `text` winning when a host supplies both. A download instead sets
 * `downloadPath` and no content at all — the model is told where the file
 * landed rather than being handed its bytes.
 */
export interface CursorMcpResourceContent {
	uri: string;
	name?: string;
	description?: string;
	mimeType?: string;
	text?: string;
	blob?: Uint8Array;
	/**
	 * Where the host wrote the resource, workspace-relative, when the frame
	 * asked for a download. Set this INSTEAD of `text`/`blob`: the wire
	 * contract is that a download returns no content to the model.
	 */
	downloadPath?: string;
}

/** What the provider knows about an exec frame beyond its arguments. */
export interface CursorExecFrameContext {
	/**
	 * The frame materializes a native StrReplace or Write: Cursor reads the
	 * whole file and writes it back under the edit's call id. The streamed
	 * `edit` block owns that id, so the frame surfaces no call of its own, and
	 * the write reports as `edit` with the diff it made.
	 */
	editMaterialization?: boolean;
	/** Caller's cancellation signal for the streaming Cursor turn. */
	signal?: AbortSignal;
	/**
	 * Settles once every call the model issued before this one has finished; `undefined` when none is left. The frame
	 * itself starts once those it depends on are done, so only a check of the call that must see all of them waits
	 * here. Rejects when the run ends first: the call must then not run.
	 */
	earlierSettled?(): Promise<void> | undefined;
}

export interface CursorExecHandlers {
	read?: (args: ReadArgs, frame?: CursorExecFrameContext) => Promise<CursorExecHandlerResult<ReadResult>>;
	ls?: (args: LsArgs, frame?: CursorExecFrameContext) => Promise<CursorExecHandlerResult<LsResult>>;
	grep?: (args: GrepArgs, frame?: CursorExecFrameContext) => Promise<CursorExecHandlerResult<GrepResult>>;
	write?: (args: WriteArgs, frame?: CursorExecFrameContext) => Promise<CursorExecHandlerResult<WriteResult>>;
	delete?: (args: DeleteArgs, frame?: CursorExecFrameContext) => Promise<CursorExecHandlerResult<DeleteResult>>;
	shell?: (args: ShellArgs, frame?: CursorExecFrameContext) => Promise<CursorExecHandlerResult<ShellResult>>;
	shellStream?: (
		args: ShellArgs,
		callbacks: CursorShellStreamCallbacks,
		frame?: CursorExecFrameContext,
	) => Promise<CursorExecHandlerResult<ShellResult>>;
	diagnostics?: (
		args: DiagnosticsArgs,
		frame?: CursorExecFrameContext,
	) => Promise<CursorExecHandlerResult<DiagnosticsResult>>;
	mcp?: (call: CursorMcpCall, frame?: CursorExecFrameContext) => Promise<CursorExecHandlerResult<McpResult>>;
	/**
	 * Answers "would this MCP call be permitted", without running it.
	 *
	 * A modern `mcpArgs` frame carrying `smart_mode_approval_only` asks for the
	 * permission decision alone, ahead of the real invocation. Executing the
	 * tool to answer it would fire a side effect the user never approved — and
	 * fire it twice once the real call arrives.
	 *
	 * `true` only when the host's policy resolves to a definite allow. A pending
	 * prompt is `false`: it can only be answered interactively at execution
	 * time, and there is no "ask me later" reply in this frame's result. When no
	 * handler is registered the provider refuses, since it cannot decide.
	 */
	mcpApprovalPreflight?: (call: CursorMcpCall) => Promise<boolean>;
	/**
	 * What a locally executed MCP call does, ordering it against the run's
	 * other exec frames by {@link effectWaitsFor}. Resolve it from the tool the
	 * call will actually run — the frame's name may be an alias the host
	 * rewrites onto another tool. `undefined` means the call runs nothing.
	 * Without it every MCP call is `"exec"`; a throwing handler is `"write"`.
	 * Approval probes execute nothing, so they are never classified.
	 */
	mcpEffect?: (call: CursorMcpCall) => ToolEffect | undefined;
	/**
	 * Names the series an MCP call belongs to, if any: the calls of one series run one after another whatever their
	 * effect, like cells sharing a kernel. Asked only along with {@link mcpEffect}, and like it for the tool that will run.
	 */
	mcpSeries?: (call: CursorMcpCall) => string | undefined;
	/**
	 * Modern Cursor CLI Pi tool frames (`ExecServerMessage` 45-51). They are a
	 * distinct frame family from the legacy `readArgs`/`shellArgs`/... set, not
	 * an alias: different args, different result oneofs, and no `tool_call_id`.
	 */
	piRead?: (
		call: CursorPiCall<PiReadExecArgs>,
		frame?: CursorExecFrameContext,
	) => Promise<CursorExecHandlerResult<PiReadExecResult>>;
	piBash?: (
		call: CursorPiCall<PiBashExecArgs>,
		frame?: CursorExecFrameContext,
	) => Promise<CursorExecHandlerResult<PiBashExecResult>>;
	piEdit?: (
		call: CursorPiCall<PiEditExecArgs>,
		frame?: CursorExecFrameContext,
	) => Promise<CursorExecHandlerResult<PiEditExecResult>>;
	piWrite?: (
		call: CursorPiCall<PiWriteExecArgs>,
		frame?: CursorExecFrameContext,
	) => Promise<CursorExecHandlerResult<PiWriteExecResult>>;
	piGrep?: (
		call: CursorPiCall<PiGrepExecArgs>,
		frame?: CursorExecFrameContext,
	) => Promise<CursorExecHandlerResult<PiGrepExecResult>>;
	piFind?: (
		call: CursorPiCall<PiFindExecArgs>,
		frame?: CursorExecFrameContext,
	) => Promise<CursorExecHandlerResult<PiFindExecResult>>;
	piLs?: (
		call: CursorPiCall<PiLsExecArgs>,
		frame?: CursorExecFrameContext,
	) => Promise<CursorExecHandlerResult<PiLsExecResult>>;
	/**
	 * The resources the host's MCP servers advertise, optionally filtered to one
	 * server. Without a handler the provider answers an empty catalog, which
	 * hides resources a host is in fact holding live connections to.
	 */
	listMcpResources?: (args: { server?: string }) => Promise<CursorMcpResource[]>;
	/**
	 * Read one resource. `null` means the server or uri is genuinely unknown,
	 * which the provider answers as `not_found`; throwing surfaces as `error`.
	 */
	readMcpResource?: (
		args: {
			server: string;
			uri: string;
			/**
			 * When set, write the resource here (workspace-relative) and return
			 * `downloadPath` instead of content.
			 */
			downloadPath?: string;
		},
		frame?: CursorExecFrameContext,
	) => Promise<CursorMcpResourceContent | null>;
	/** Mirror Cursor's server-owned todo list into local session state. */
	todoSync?: CursorTodoSyncHandler;
	/**
	 * Settle a native StrReplace or Write the server completed without a
	 * materializing write (a failed match, a refusal). Its read surfaced no
	 * call, so nothing else ends the live card.
	 */
	editSettled?: (result: ToolResultMessage) => void;
	onToolResult?: CursorToolResultHandler;
}

/**
 * Plain JSON Schema document used by extension-authored tools (legacy TypeBox
 * emits this shape). Distinguished from arktype at runtime.
 */
export type TJsonSchema = Record<string, unknown>;

/**
 * Schema type accepted by the {@link Tool} interface.
 *
 * Canonical authoring uses ArkType. Extension compat may supply a JSON Schema
 * object (including TypeBox static schema objects).
 */
export type TSchema = Type | TJsonSchema;

/** Resolve parameter types for tool execution / handlers. */
export type Static<S> = S extends Type ? S["infer"] : S extends { static: infer T } ? T : unknown;

export interface ToolCallExample<TArgs = Record<string, unknown>> {
	caption?: string;
	call: TArgs;
}
export interface ToolCompareExample<TArgs = Record<string, unknown>> {
	caption?: string;
	bad: TArgs;
	good: TArgs;
}
export interface ToolNoteExample {
	caption: string;
	note?: string;
}
export type ToolExample<TArgs = Record<string, unknown>> =
	| ToolCallExample<TArgs>
	| ToolCompareExample<TArgs>
	| ToolNoteExample;

/** The grammar a custom (freeform) tool's raw input follows; see {@link Tool.customFormat}. */
export interface CustomToolFormat {
	syntax: "lark" | "regex";
	definition: string;
}

export interface Tool<TParameters extends TSchema = TSchema> {
	name: string;
	description: string;
	parameters: TParameters;
	/** If true, tool is strictly typed and validated against the parameters schema before execution */
	strict?: boolean;
	/** Withhold this Anthropic tool until a `tool_addition` message references it. */
	deferLoading?: boolean;
	/**
	 * Optional grammar constraint for OpenAI custom-tool emission.
	 * When set, providers that support grammar-constrained tools (currently only
	 * `openai-responses` against models with the right capability flag) may emit
	 * this tool as `{type: "custom", format: {type: "grammar", …}}` instead of a
	 * JSON function tool. Other providers ignore the field.
	 */
	customFormat?: CustomToolFormat;
	/**
	 * Optional wire-level name used when this tool is emitted as a custom tool
	 * (e.g. OpenAI's `{type: "custom"}` shape). Models trained on specific tool
	 * names — like GPT-5 on `apply_patch` — need to see that exact name on the
	 * wire, but it may differ from the harness-internal `name`. The agent-loop
	 * dispatcher matches both `name` and `customWireName` so returned tool
	 * calls route correctly. Absent for regular JSON function tools.
	 */
	customWireName?: string;
	/** Selects a provider-native hosted tool instead of a JSON-schema function tool. */
	native?: NativeToolMarker;
	/**
	 * The tool's string arguments are an edit payload whose parser reads `@@:open`, `@@:find`,
	 * `@@:rep` … rows as headers (omp's sloppy edit). A request offering such a tool shows every
	 * model those headers defused, and what the model copies into this tool's arguments stays
	 * defused: the payload's parser takes a copied header as text, never as another file or
	 * operation. Other tools get the original bytes. The parser takes one zero-width space out of
	 * every defused header it reads, so a payload that bypassed the request's defusing (written by
	 * code, an eval cell's tool call) loses one from a header it holds literally.
	 */
	editPayload?: boolean;
	/**
	 * Illustrative calls/notes; the AI layer renders them into an `<examples>`
	 * block in the model's native tool-call syntax and appends to the wire
	 * description. Author `call`/`bad`/`good` as plain argument objects WITHOUT
	 * `i` — when intent tracing injects `i` into the schema, the renderer adds
	 * a placeholder `i` automatically. Type each tool's `examples` against its
	 * own schema (e.g. `readonly ToolExample<typeof schema["type"]>[]`).
	 */
	examples?: readonly ToolExample[];
}

export interface Context {
	systemPrompt?: string[];
	messages: Message[];
	tools?: Tool[];
	/**
	 * Definitions of declared tools that are not in `tools`: those the transcript's latest Anthropic request declared,
	 * or, before any request declared tools, those that may become active later. Only the Anthropic provider reads it.
	 */
	inactiveTools?: Tool[];
	/**
	 * The definitions the transcript's requests first declared for tools redefined since. A provider that can
	 * redefine tools (`toolRedefinition`) keeps declaring these and sends the newer definition after the history.
	 */
	supersededTools?: Tool[];
	/**
	 * Set on the wire copy of a request once the markup its reply is parsed for has been defused
	 * (`utils/tool-markup-defuse.ts`): no later layer defuses it again, and whoever set it restores the reply.
	 */
	markupDefused?: true;
}

export type AssistantMessageEvent =
	| { type: "start"; contentIndex?: undefined; partial: AssistantMessage }
	| { type: "text_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "text_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "text_end"; contentIndex: number; content: string; partial: AssistantMessage }
	| { type: "thinking_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "thinking_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "thinking_end"; contentIndex: number; content: string; partial: AssistantMessage }
	| { type: "image_end"; contentIndex: number; content: ImageContent; partial: AssistantMessage }
	| { type: "toolcall_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "toolcall_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "toolcall_end"; contentIndex: number; toolCall: ToolCall; partial: AssistantMessage }
	| {
			type: "done";
			contentIndex?: undefined;
			reason: Extract<StopReason, "stop" | "length" | "toolUse">;
			message: AssistantMessage;
	  }
	| {
			type: "error";
			contentIndex?: undefined;
			reason: Extract<StopReason, "aborted" | "error">;
			error: AssistantMessage;
	  };

export interface AnthropicFallbackCreditHandle {
	token: string;
	prefillClaim?: boolean | null;
	/** The refused request's body, replayed with the credit token on the fallback model. */
	params: MessageCreateParamsStreaming;
	betas?: readonly string[];
	betaHeader?: string;
	expiresAt: number;
	/** The refused response's content, in `AssistantMessage` block form. */
	refusedContent?: AssistantMessage["content"];
	/** How many of other models' reasoning blocks the refused request replayed as text. */
	demotedReasoningBlocks?: number;
}
