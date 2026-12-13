import { buildModel } from "./build";
import { resolveReasoningDisableMode } from "./compat/resolve";
import { type Effort, STANDARD_EFFORTS, type StandardEffort } from "./effort";
import {
	readCachedThinkingCapability,
	type ThinkingCapabilityCacheKey,
	writeCachedThinkingCapability,
} from "./model-cache";
import { getSupportedStandardEfforts, GOOGLE_THINKING_BUDGETS } from "./model-thinking";
import { toModelSpec } from "./provider-models/bundled-references";
import type { AnthropicCompat, Api, Model, OpenAICompat, OpenAIReasoningDisableMode, ThinkingConfig } from "./types";

/** Request parameter dialect exercised by an out-of-band reasoning probe. */
export type ThinkingProbeFormat =
	| "openai"
	| "openrouter"
	| "zai"
	| "qwen"
	| "qwen-chat-template"
	| "chat-template"
	| "responses"
	| "anthropic-adaptive"
	| "anthropic-budget"
	| "google-level"
	| "google-budget"
	| "none";

/** One completed probe; accepted parameters count even without visible reasoning. */
export interface ThinkingProbeAttempt {
	format: ThinkingProbeFormat;
	effort?: Effort;
	accepted: boolean;
	observed: boolean;
}

/** Learned reasoning-on controls and their complete probe evidence, timestamped in epoch milliseconds. */
export interface ThinkingEnableCapability {
	checkedAt: number;
	format: ThinkingProbeFormat;
	efforts: readonly Effort[];
	observed: boolean;
	attempts: readonly ThinkingProbeAttempt[];
	/** Standard tiers scheduled for this probe, including those that did not finish. */
	probeLadder?: readonly StandardEffort[];
	/** Some probes ahead of or within this format did not finish; cached only for {@link PARTIAL_RETRY_MS}. */
	partial?: boolean;
}

/** Learned chat-completions off switch; `"none"` when no probed encoding stopped reasoning. */
export type ThinkingDisableMode = OpenAIReasoningDisableMode | "none";

/** One completed off-switch probe: an encoding wins when accepted with no reasoning observed. */
export interface ThinkingDisableAttempt {
	mode: OpenAIReasoningDisableMode;
	accepted: boolean;
	observed: boolean;
}

/** Learned off switch and its probe evidence, timestamped in epoch milliseconds. */
export interface ThinkingDisableCapability {
	checkedAt: number;
	mode: ThinkingDisableMode;
	attempts: readonly ThinkingDisableAttempt[];
	/** A preferred encoding did not finish; cached only for {@link PARTIAL_RETRY_MS}. */
	partial?: boolean;
}

/**
 * Learned thinking controls of one provider/API/endpoint/wire id. Each direction is
 * probed on demand and expires on its own; an absent half is unknown, not unsupported.
 */
export interface ThinkingCapability {
	enable?: ThinkingEnableCapability;
	disable?: ThinkingDisableCapability;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Retry window for partial results: long enough to stop per-turn reprobing, short enough to catch recovered tiers. */
const PARTIAL_RETRY_MS = 30 * 60 * 1000;
/** Bounded retries when another process rewrites the row between this process's read and write. */
const MERGE_WRITE_ATTEMPTS = 3;

const DISABLE_MODES: Record<OpenAIReasoningDisableMode, true> = {
	omit: true,
	"lowest-effort": true,
	"none-effort": true,
	"openrouter-enabled-false": true,
	"cline-enabled-false": true,
	"venice-disable-thinking": true,
	"zai-thinking-disabled": true,
	"qwen-enable-thinking-false": true,
	"qwen-template-false": true,
	"chat-template-thinking-false": true,
};

/** Fresh within its window; a result that settled on no control is rechecked after a day. */
function isFresh(half: { checkedAt: number; partial?: boolean }, settledOnNone: boolean): boolean {
	const age = Date.now() - half.checkedAt;
	const maxAge = half.partial ? PARTIAL_RETRY_MS : settledOnNone ? DAY_MS : 30 * DAY_MS;
	return age >= 0 && age < maxAge;
}

function isFormat(value: unknown): value is ThinkingProbeFormat {
	switch (value) {
		case "openai":
		case "openrouter":
		case "zai":
		case "qwen":
		case "qwen-chat-template":
		case "chat-template":
		case "responses":
		case "anthropic-adaptive":
		case "anthropic-budget":
		case "google-level":
		case "google-budget":
		case "none":
			return true;
		default:
			return false;
	}
}

function isEffort(value: unknown): value is StandardEffort {
	return STANDARD_EFFORTS.some(effort => effort === value);
}

function isDisableMode(value: unknown): value is OpenAIReasoningDisableMode {
	return typeof value === "string" && Object.hasOwn(DISABLE_MODES, value);
}

function isEvidence(value: unknown): value is { accepted: boolean; observed: boolean } {
	return (
		typeof value === "object" &&
		value !== null &&
		"accepted" in value &&
		typeof value.accepted === "boolean" &&
		"observed" in value &&
		typeof value.observed === "boolean" &&
		(!value.observed || value.accepted)
	);
}

function isTimestamped(value: object): value is { checkedAt: number; partial?: boolean } {
	return (
		"checkedAt" in value &&
		typeof value.checkedAt === "number" &&
		Number.isSafeInteger(value.checkedAt) &&
		value.checkedAt >= 0 &&
		(!("partial" in value) || value.partial === undefined || typeof value.partial === "boolean")
	);
}

function isAttempt(value: unknown): value is ThinkingProbeAttempt {
	return (
		isEvidence(value) &&
		"format" in value &&
		isFormat(value.format) &&
		(!("effort" in value) || value.effort === undefined || isEffort(value.effort))
	);
}

function isEnableCapability(value: unknown): value is ThinkingEnableCapability {
	if (typeof value !== "object" || value === null || !isTimestamped(value)) return false;
	if (!("format" in value) || !isFormat(value.format)) return false;
	if (!("observed" in value) || typeof value.observed !== "boolean") return false;
	if (!("efforts" in value) || !Array.isArray(value.efforts) || !value.efforts.every(isEffort)) return false;
	if ("probeLadder" in value && (!Array.isArray(value.probeLadder) || !value.probeLadder.every(isEffort)))
		return false;
	let previous = -1;
	for (const effort of value.efforts) {
		const index = STANDARD_EFFORTS.indexOf(effort);
		if (index <= previous) return false;
		previous = index;
	}
	if (value.format === "none" ? value.efforts.length !== 0 : value.efforts.length === 0) return false;
	return "attempts" in value && Array.isArray(value.attempts) && value.attempts.every(isAttempt);
}

function isDisableCapability(value: unknown): value is ThinkingDisableCapability {
	if (typeof value !== "object" || value === null || !isTimestamped(value)) return false;
	if (!("mode" in value) || (value.mode !== "none" && !isDisableMode(value.mode))) return false;
	return (
		"attempts" in value &&
		Array.isArray(value.attempts) &&
		value.attempts.every(attempt => isEvidence(attempt) && "mode" in attempt && isDisableMode(attempt.mode))
	);
}

function isCapability(value: unknown): value is ThinkingCapability {
	if (typeof value !== "object" || value === null) return false;
	const enable = "enable" in value ? value.enable : undefined;
	const disable = "disable" in value ? value.disable : undefined;
	if (enable === undefined && disable === undefined) return false;
	return (
		(enable === undefined || isEnableCapability(enable)) && (disable === undefined || isDisableCapability(disable))
	);
}

/** Only the fresh halves, or `undefined` when neither is. */
function freshHalves(capability: ThinkingCapability): ThinkingCapability | undefined {
	const { enable, disable } = capability;
	const freshEnable = enable !== undefined && isFresh(enable, enable.format === "none");
	const freshDisable = disable !== undefined && isFresh(disable, disable.mode === "none");
	if (freshEnable && (freshDisable || disable === undefined)) return capability;
	if (!freshEnable && !freshDisable) return undefined;
	return freshEnable ? { enable } : { disable };
}

function cacheKey(model: Model): ThinkingCapabilityCacheKey | undefined {
	try {
		const endpoint = new URL(model.baseUrl);
		// Authentication may travel in userinfo, queries or fragments; none belongs
		// in a capability key. Preserve the path because it selects deployments.
		endpoint.username = "";
		endpoint.password = "";
		endpoint.search = "";
		endpoint.hash = "";
		return {
			provider: model.provider,
			api: model.api,
			endpoint: endpoint.toString().replace(/\/+$/, ""),
			wireModelId: model.requestModelId ?? model.id,
		};
	} catch {
		// An unresolved runtime endpoint cannot safely share learned metadata.
		return undefined;
	}
}

function freshCapability(serialized: string): ThinkingCapability | undefined {
	try {
		const value: unknown = JSON.parse(serialized);
		// Rows saved before off-switch probing hold the enable controls alone.
		if (isEnableCapability(value)) return freshHalves({ enable: value });
		return isCapability(value) ? freshHalves(value) : undefined;
	} catch {
		return undefined;
	}
}

/** Candidate tiers for an enable probe: advertised depths for a known ladder, all depths otherwise. */
export function thinkingProbeLadder(model: Model): readonly StandardEffort[] {
	return model.thinking && !model.thinking.unverified ? getSupportedStandardEfforts(model) : STANDARD_EFFORTS;
}

/** Reuse enable evidence only when it covers every tier the current model would probe. */
function forModel(model: Model, capability: ThinkingCapability | undefined): ThinkingCapability | undefined {
	if (!capability?.enable || !model.thinking) return capability;
	const { enable, disable } = capability;
	const ladder = thinkingProbeLadder(model);
	const probed = enable.probeLadder;
	if (probed !== undefined) {
		if (ladder.every(effort => probed.includes(effort))) return capability;
	} else {
		// Older rows record finished attempts only. A binary winner does not filter tiers.
		const binary =
			enable.format !== "none" &&
			enable.attempts.some(
				attempt => attempt.format === enable.format && attempt.accepted && attempt.effort === undefined,
			);
		if (binary || ladder.every(effort => enable.attempts.some(attempt => attempt.effort === effort))) {
			return capability;
		}
	}
	return disable === undefined ? undefined : { disable };
}

/** Partial evidence never replaces a fresh complete half that covers the current probe. */
function mergeHalf<T extends { partial?: boolean }>(stored: T | undefined, incoming: T | undefined): T | undefined {
	if (incoming === undefined || (incoming.partial && stored !== undefined && !stored.partial)) return stored;
	return incoming;
}

function merge(stored: ThinkingCapability | undefined, incoming: ThinkingCapability): ThinkingCapability {
	const enable = mergeHalf(stored?.enable, incoming.enable);
	const disable = mergeHalf(stored?.disable, incoming.disable);
	return { ...(enable && { enable }), ...(disable && { disable }) };
}

/** Read fresh metadata for this endpoint and wire id, omitting enable evidence that misses current probe tiers. */
export function readThinkingCapability(model: Model, dbPath?: string): ThinkingCapability | undefined {
	const key = cacheKey(model);
	if (!key) return undefined;
	const serialized = readCachedThinkingCapability(key, dbPath);
	return serialized === undefined ? undefined : forModel(model, freshCapability(serialized));
}

/**
 * Merge probe evidence into the stored row and return the capability now in effect. A half
 * the evidence omits keeps its stored value. A partial half expires after a short retry
 * window and never replaces a fresh complete half that covers the current probe.
 */
export function writeThinkingCapability(
	model: Model,
	capability: ThinkingCapability,
	dbPath?: string,
): ThinkingCapability {
	const key = cacheKey(model);
	if (!key || !isCapability(capability)) return capability;
	let merged = capability;
	for (let attempt = 0; attempt < MERGE_WRITE_ATTEMPTS; attempt++) {
		const serialized = readCachedThinkingCapability(key, dbPath);
		const stored = serialized === undefined ? undefined : freshCapability(serialized);
		merged = merge(capability.enable === undefined ? stored : forModel(model, stored), capability);
		if (merged.enable === stored?.enable && merged.disable === stored?.disable) break;
		let raced = false;
		writeCachedThinkingCapability(key, JSON.stringify(merged), dbPath, {
			keep: current => {
				raced = current !== serialized;
				return raced;
			},
		});
		if (!raced) break;
	}
	return forModel(model, merged) ?? {};
}

/**
 * `resolvedFormat` is the dialect a known ladder already resolved to; `undefined` for an
 * unverified ladder, whose learned controls replace everything.
 */
function openAIOverrides(
	enable: ThinkingEnableCapability,
	ladderKnown: boolean,
	resolvedFormat: string | undefined,
): OpenAICompat | undefined {
	const format = enable.format;
	if (format === "none") {
		return {
			supportsReasoningParams: false,
			supportsReasoningEffort: false,
			omitReasoningEffort: true,
			reasoningDisableMode: "omit",
			trustExplicitThinkingOnly: true,
		};
	}
	// A known ladder keeps its own effort wire values; a learned one is sent verbatim.
	let reasoningEffortMap: Partial<Record<Effort, string>> | undefined;
	if (!ladderKnown) {
		reasoningEffortMap = {};
		for (const effort of enable.efforts) reasoningEffortMap[effort] = effort;
	}
	if (format === "responses") {
		return {
			supportsReasoningParams: true,
			supportsReasoningEffort: true,
			omitReasoningEffort: false,
			...(reasoningEffortMap && { reasoningEffortMap }),
		};
	}
	if (
		format !== "openai" &&
		format !== "openrouter" &&
		format !== "zai" &&
		format !== "qwen" &&
		format !== "qwen-chat-template" &&
		format !== "chat-template"
	)
		return undefined;
	const effortAccepted = enable.attempts.some(
		attempt => attempt.format === format && attempt.accepted && attempt.effort !== undefined,
	);
	const toggleOnly = (format === "zai" || format === "qwen" || format === "qwen-chat-template") && !effortAccepted;
	// A probed plain-`openai` format on an unknown ladder never learned an off switch: omit
	// the fields instead of the catalog's lowest-effort fallback. A known ladder confirmed in
	// its resolved dialect keeps that dialect's off switch; off-switch probing refines both.
	const reasoningDisableMode = !ladderKnown
		? format === "openai"
			? "omit"
			: resolveReasoningDisableMode(format)
		: format === resolvedFormat
			? undefined
			: resolveReasoningDisableMode(format);
	return {
		thinkingFormat: format,
		...(reasoningDisableMode && { reasoningDisableMode }),
		supportsReasoningParams: true,
		supportsReasoningEffort: !toggleOnly,
		omitReasoningEffort: toggleOnly,
		...(reasoningEffortMap && { reasoningEffortMap }),
		...(format === "qwen" || format === "qwen-chat-template" ? { qwenTemplateReasoningEffort: effortAccepted } : {}),
		...(format === "zai" ? { zaiReasoningEffortDialect: effortAccepted } : {}),
	};
}

function enableOverrides(
	model: Model<Api>,
	enable: ThinkingEnableCapability,
	ladderKnown: boolean,
): OpenAICompat | AnthropicCompat | undefined {
	switch (model.api) {
		case "openai-completions":
		case "openrouter":
		case "openai-responses":
		case "azure-openai-responses":
		case "openai-codex-responses": {
			const compat = model.compat;
			const resolvedFormat =
				ladderKnown && compat !== undefined && "thinkingFormat" in compat ? compat.thinkingFormat : undefined;
			return openAIOverrides(enable, ladderKnown, resolvedFormat);
		}
		case "anthropic-messages":
			return enable.format === "anthropic-adaptive"
				? { disableAdaptiveThinking: false, supportsOutputEffort: true }
				: enable.format === "none"
					? { disabledThinking: "omit", supportsOutputEffort: false }
					: undefined;
		default:
			return undefined;
	}
}

function learnedThinking(enable: ThinkingEnableCapability): ThinkingConfig | undefined {
	if (enable.format === "none") return undefined;
	const mode =
		enable.format === "anthropic-adaptive"
			? "anthropic-adaptive"
			: enable.format === "google-level"
				? "google-level"
				: enable.format === "anthropic-budget" || enable.format === "google-budget"
					? "budget"
					: "effort";
	const effortMap: Partial<Record<Effort, string>> = {};
	for (const effort of enable.efforts) effortMap[effort] = effort;
	return {
		mode,
		efforts: enable.efforts,
		effortMap,
		...(enable.format === "google-budget" ? { effortBudgets: GOOGLE_THINKING_BUDGETS } : {}),
	};
}

/** A known ladder narrowed to the tiers the host accepted; binary toggles send no effort, so keep it whole. */
function acceptedLadder(
	thinking: ThinkingConfig,
	enable: ThinkingEnableCapability,
	compat: OpenAICompat | AnthropicCompat | undefined,
): ThinkingConfig {
	if (compat && "omitReasoningEffort" in compat && compat.omitReasoningEffort) return thinking;
	const efforts = thinking.efforts.filter(effort => enable.efforts.includes(effort));
	return efforts.length === 0 || efforts.length === thinking.efforts.length ? thinking : { ...thinking, efforts };
}

/**
 * Purely overlay learned controls on a model whose thinking ladder or host dialect is
 * unverified, preserving authored/advertised capability. An unverified ladder takes the
 * learned one; a known ladder keeps its tiers and wire values and only narrows to accepted
 * tiers. A learned chat-completions off switch becomes `reasoningDisableMode`; `"none"`
 * keeps the resolved one. The result keeps `dialectUnverified` so a direction not yet
 * learned can still be probed.
 */
export function applyThinkingCapability<TApi extends Api>(
	model: Model<TApi>,
	capability: ThinkingCapability,
): Model<TApi> {
	const current = model.thinking;
	if (!current || (!current.unverified && !current.dialectUnverified) || !isCapability(capability)) return model;
	const { enable, disable } = capability;
	const ladderKnown = current.unverified !== true;
	const disableMode = model.api === "openai-completions" ? disable?.mode : undefined;
	const off: OpenAICompat | undefined =
		disableMode === undefined || disableMode === "none" ? undefined : { reasoningDisableMode: disableMode };
	// An unverified ladder only changes with learned enable controls.
	if (enable === undefined && (!ladderKnown || off === undefined)) return model;
	const spec = toModelSpec(model);
	const overrides = enable === undefined ? undefined : enableOverrides(model, enable, ladderKnown);
	const compat = overrides || off ? Object.assign({}, spec.compat, overrides, off) : spec.compat;
	let thinking: ThinkingConfig | undefined;
	let built: Model<TApi>;
	if (enable !== undefined && (!ladderKnown || enable.format === "none")) {
		thinking = learnedThinking(enable);
		built = buildModel<TApi>({ ...spec, reasoning: enable.format !== "none" || enable.observed, thinking, compat });
	} else {
		built = buildModel<TApi>({ ...spec, compat });
		thinking = enable === undefined ? current : acceptedLadder(current, enable, overrides);
	}
	// Native reasoning without a dial must not inherit a fallback ladder; learned
	// controls are exact, not inputs for further rule-owned ladder expansion.
	if (thinking === undefined || !current.dialectUnverified) return { ...built, thinking };
	const { unverified: _, ...learned } = thinking;
	return { ...built, thinking: { ...learned, dialectUnverified: true } };
}

/**
 * Load and apply cached controls while capability or host dialect remains unverified.
 * Partial halves stay request-time only: projecting one would clear `unverified`
 * on a long-lived model snapshot, so the probe could never retry after expiry.
 */
export function withThinkingCapability<TApi extends Api>(model: Model<TApi>, dbPath?: string): Model<TApi> {
	if (!model.thinking?.unverified && !model.thinking?.dialectUnverified) return model;
	const capability = readThinkingCapability(model, dbPath);
	if (capability === undefined) return model;
	const enable = capability.enable?.partial ? undefined : capability.enable;
	const disable = capability.disable?.partial ? undefined : capability.disable;
	if (enable === undefined && disable === undefined) return model;
	return applyThinkingCapability(model, { ...(enable && { enable }), ...(disable && { disable }) });
}
