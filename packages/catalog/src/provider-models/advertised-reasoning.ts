import { resolveModelPolicy } from "../compat/resolve";
import { Effort, STANDARD_EFFORTS, type StandardEffort } from "../effort";
import type { Api, ModelSpec, OpenAICompat, ThinkingConfig } from "../types";
import { isRecord, toPositiveNumber } from "../utils";

/** What a discovery endpoint says about one row's own reasoning surface. */
export type AdvertisedReasoning =
	/** The row states it does not reason. */
	| { kind: "none" }
	/** The row confirms reasoning without advertising a controllable ladder, and may state whether thinking can be off. */
	| { kind: "native"; requiresEffort?: boolean }
	/** The row advertises an effort ladder, whether it accepts `none`, its aliases, and whether thinking can be off. */
	| {
			kind: "ladder";
			efforts: Effort[];
			acceptsNone: boolean;
			defaultLevel?: Effort;
			effortMap?: Partial<Record<Effort, Effort>>;
			requiresEffort?: boolean;
	  };

/**
 * Apply what the endpoint advertises for one of its own rows. The endpoint
 * states what it accepts on the wire, so its declaration outranks the reference
 * guess: a cross-provider reference carries no thinking at all, and a custom
 * provider's generic ladder drops provider-scoped tiers.
 *
 * OpenAI-shaped rows take the ladder in `effort` mode and drop a borrowed
 * `reasoningEffortMap` / `omitReasoningEffort`, since those describe another
 * host's wire (a reference that omits `reasoning_effort` would otherwise
 * suppress the advertised tier). An advertised `none` sets `none-effort` so a
 * thinking-off request sends the off-switch the endpoint listed rather than
 * the lowest tier.
 *
 * Anthropic- and Gemini-shaped rows (`keepsWireMode`) keep their
 * identity-derived mode — adaptive vs budget is a wire choice of their API —
 * and replace only the tiers.
 */
export function withAdvertisedEfforts(
	spec: ModelSpec<Api>,
	advertised: AdvertisedReasoning | undefined,
	keepsWireMode: boolean,
): ModelSpec<Api> {
	if (advertised === undefined) return spec;
	if (advertised.kind === "none") return withoutReasoning(spec, keepsWireMode);
	if (advertised.kind === "native") {
		if (advertised.requiresEffort === undefined) return { ...spec, reasoning: true };
		// Like `mapOpenRouterThinking`: keep the inherited or identity-derived ladder
		// under the row's own lock; an explicit `false` overrides an identity lock.
		const ladder = spec.thinking ?? resolveModelPolicy({ ...spec, reasoning: true }).thinking;
		return { ...spec, reasoning: true, thinking: ladder && { ...ladder, requiresEffort: advertised.requiresEffort } };
	}
	// `defaultLevel` is not decoration: `pickInitialThinkingLevel` (sdk.ts) and
	// the model switcher read it ahead of the user's `defaultThinkingLevel`
	// setting, so pinning it to the ladder's first tier would start every gateway
	// model at its lowest effort and reset it on each model switch. Keep a
	// default the ladder actually contains — the row's own, else whatever the
	// catalog rule resolved — and only fall back when it falls outside the ladder.
	// `resolveModelPolicy` already folds the catalog rule's default in, so an
	// absent `advertised.defaultLevel` can still honor a rule default — but only
	// when the ladder contains it. The value is always set, because an absent one
	// would let `fillExplicitThinking` backfill the very level the ladder excludes.
	const inheritedDefault = resolveModelPolicy(spec).thinking?.defaultLevel;
	const preferredDefault = advertised.defaultLevel ?? inheritedDefault;
	const defaultLevel =
		preferredDefault !== undefined && advertised.efforts.includes(preferredDefault)
			? preferredDefault
			: advertised.efforts[0];
	// The alias map and the thinking-off lock are wire facts of this row too.
	const thinking: ThinkingConfig = {
		mode: "effort",
		efforts: advertised.efforts,
		defaultLevel,
		...(advertised.effortMap !== undefined ? { effortMap: advertised.effortMap } : {}),
		...(advertised.requiresEffort !== undefined ? { requiresEffort: advertised.requiresEffort } : {}),
	};
	if (keepsWireMode) {
		const mode = resolveModelPolicy({ ...spec, reasoning: true }).thinking?.mode ?? "budget";
		return { ...spec, reasoning: true, thinking: { ...thinking, mode } };
	}
	return {
		...spec,
		reasoning: true,
		thinking,
		compat: {
			...stripBorrowedEffortCompat(spec),
			supportsReasoningEffort: true,
			...(advertised.acceptsNone ? { reasoningDisableMode: "none-effort" as const } : {}),
		},
	} as ModelSpec<Api>;
}

/**
 * Drop transport facts a bundled reference lent this row, because they describe
 * another host's wire: its `reasoningEffortMap` would rewrite tiers this
 * endpoint declared, and its `omitReasoningEffort` would suppress the very
 * field an advertised ladder enables.
 */
export function stripBorrowedEffortCompat(spec: ModelSpec<Api>): OpenAICompat {
	const { reasoningEffortMap: _map, omitReasoningEffort: _omit, ...compat } = (spec.compat ?? {}) as OpenAICompat;
	return compat;
}

/**
 * Drop the reasoning surface for a row whose endpoint declares it does not
 * reason, overriding a reasoning-enabled bundled reference. The row's identity
 * still comes from the reference, but the dial it implied must not survive:
 * a model the deployment cannot reason with must not receive
 * `reasoning_effort`.
 */
function withoutReasoning(spec: ModelSpec<Api>, keepsWireMode: boolean): ModelSpec<Api> {
	if (keepsWireMode) return { ...spec, reasoning: false, thinking: undefined };
	return {
		...spec,
		reasoning: false,
		thinking: undefined,
		compat: { ...stripBorrowedEffortCompat(spec), supportsReasoningEffort: false },
	} as ModelSpec<Api>;
}

/**
 * Reasoning tiers omp can send as `reasoning_effort` on OpenAI-compatible
 * chat routes. `none` is the wire off-switch rather than an effort tier,
 * `minimal` is rejected upstream by the GPT-6 generation, and `ultra` has no
 * omp effort equivalent (it fans out to subagents). Persistent is a Codex
 * mode, not a compatible chat effort. Drop all four from these ladders.
 */
const ADVERTISED_REASONING_EFFORTS: readonly Effort[] = [
	Effort.Low,
	Effort.Medium,
	Effort.High,
	Effort.XHigh,
	Effort.Max,
];

function advertisedReasoningEffort(value: unknown): Effort | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.toLowerCase();
	return (ADVERTISED_REASONING_EFFORTS as readonly string[]).includes(normalized) ? (normalized as Effort) : undefined;
}

function extractReasoningLevels(value: unknown): Effort[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const efforts: Effort[] = [];
	for (const entry of value) {
		const effort = isRecord(entry) ? advertisedReasoningEffort(entry.effort) : advertisedReasoningEffort(entry);
		if (effort !== undefined && !efforts.includes(effort)) efforts.push(effort);
	}
	if (efforts.length === 0) return undefined;
	// Report the canonical least-to-most order regardless of wire order.
	efforts.sort(
		(left, right) => ADVERTISED_REASONING_EFFORTS.indexOf(left) - ADVERTISED_REASONING_EFFORTS.indexOf(right),
	);
	return efforts;
}

/**
 * Read server-advertised reasoning support from an OpenAI-compatible
 * `/v1/models` row. codex-lb nests the Codex registry fields under `metadata`
 * (`supported_reasoning_levels: [{ effort }]`, `default_reasoning_level`);
 * other gateways may advertise the same fields top-level, along with
 * `reasoning_effort_map` (where an unserved request lands) and
 * `reasoning_required`. OpenRouter-style rows carry the ladder as an object,
 * `reasoning: { supported_efforts, default_effort, mandatory }`. A row sending
 * both shapes keeps the flat ladder and ignores the object, and each default
 * applies only to the ladder of its own shape. Returns undefined when the row
 * says nothing usable about reasoning.
 *
 * An explicit non-reasoning declaration is reported as `{ kind: "none" }`
 * rather than `undefined`: the caller must be able to tell "this endpoint says
 * the model does not reason" (which outranks a reasoning-enabled bundled
 * reference) from "the endpoint is silent" (which leaves the reference in
 * charge). A stray ladder beside `reasoning: false` is ignored.
 */
export function extractAdvertisedReasoning(item: {
	metadata?: unknown;
	pricing?: unknown;
	supported_reasoning_levels?: unknown;
	default_reasoning_level?: unknown;
	reasoning?: unknown;
	reasoning_effort_map?: unknown;
	reasoning_required?: unknown;
}): AdvertisedReasoning | undefined {
	const metadata = isRecord(item.metadata) ? item.metadata : undefined;
	// codex-lb nests every reasoning field under `metadata`; read the denial from
	// the same place the ladder below comes from, or a nested `reasoning: false`
	// would keep the reference dial alive.
	const reasoning = metadata?.reasoning ?? item.reasoning;
	if (reasoning === false) return { kind: "none" };
	const flatLevels = metadata?.supported_reasoning_levels ?? item.supported_reasoning_levels;
	const reasoningObject = flatLevels == null && isRecord(reasoning) ? reasoning : undefined;
	const raw = reasoningObject ? reasoningObject.supported_efforts : flatLevels;
	// Like the OpenRouter catalog mapper, read only `mandatory: true`: a defaulted
	// `false` must not veto an identity lock.
	const requiresEffort =
		metadata?.reasoning_required ??
		item.reasoning_required ??
		(reasoningObject?.mandatory === true ? true : undefined);
	const efforts = extractReasoningLevels(raw);
	if (efforts === undefined) {
		if (reasoning === true) return { kind: "native" };
		return reasoningObject?.mandatory === true && typeof requiresEffort === "boolean"
			? { kind: "native", requiresEffort }
			: undefined;
	}
	const rawDefault = reasoningObject
		? reasoningObject.default_effort
		: (metadata?.default_reasoning_level ?? item.default_reasoning_level);
	const defaultLevel = advertisedReasoningEffort(rawDefault);
	const effortMap = extractReasoningEffortMap(metadata?.reasoning_effort_map ?? item.reasoning_effort_map);
	return {
		kind: "ladder",
		efforts,
		// `none` is the wire off-switch rather than a tier, so it never enters
		// `efforts`; remembering that the endpoint listed it is what lets a
		// thinking-off request send `reasoning_effort: "none"` instead of being
		// clamped to the lowest tier.
		acceptsNone: advisoryEffortEntries(raw).includes("none"),
		...(defaultLevel !== undefined && efforts.includes(defaultLevel) ? { defaultLevel } : {}),
		...(effortMap !== undefined ? { effortMap } : {}),
		// An explicit `false` is kept so it outranks an identity default that locks reasoning on.
		...(typeof requiresEffort === "boolean" ? { requiresEffort } : {}),
	};
}

/** Raw effort strings a row lists, before the `Effort` vocabulary filters them. */
function advisoryEffortEntries(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap(entry => {
		const raw = isRecord(entry) ? entry.effort : entry;
		return typeof raw === "string" ? [raw.toLowerCase()] : [];
	});
}

/**
 * A row's requested → served aliases (`{"medium": "high"}` for a low/high/max
 * route). Any ordinary depth may be requested; served values must be ladder tiers.
 */
function extractReasoningEffortMap(value: unknown): Partial<Record<Effort, Effort>> | undefined {
	if (!isRecord(value)) return undefined;
	let effortMap: Partial<Record<Effort, Effort>> | undefined;
	for (const [rawRequested, rawServed] of Object.entries(value)) {
		const requested = rawRequested.toLowerCase() as StandardEffort;
		const served = advertisedReasoningEffort(rawServed);
		if (served !== undefined && STANDARD_EFFORTS.includes(requested)) (effortMap ??= {})[requested] = served;
	}
	return effortMap;
}

/**
 * Lay the endpoint's own description of one listed row over the catalog row
 * `spec` starts from, field by field: a field the row omits keeps the catalog's
 * value. For a built-in provider at an endpoint that is not its vendor's (a
 * gateway names these fields as OpenRouter, Anthropic and LiteLLM do):
 *
 * - context window: `context_length`, else `max_input_tokens`
 * - maximum output: `max_completion_tokens`, else `top_provider.max_completion_tokens`, else `max_tokens`
 * - input types: `architecture.input_modalities`, else `input_modalities`
 * - reasoning: `supports_reasoning`, else whether `supported_parameters` lists `reasoning`
 * - effort levels: the ladder {@link extractAdvertisedReasoning} reads (`reasoning.supported_efforts`, …)
 */
export function withEndpointDescription<TApi extends Api>(
	entry: Record<string, unknown>,
	spec: ModelSpec<TApi>,
): ModelSpec<TApi> {
	const topProvider = isRecord(entry.top_provider) ? entry.top_provider : undefined;
	const architecture = isRecord(entry.architecture) ? entry.architecture : undefined;
	const modalities = architecture?.input_modalities ?? entry.input_modalities;
	const parameters = Array.isArray(entry.supported_parameters) ? entry.supported_parameters : undefined;
	const reasons =
		typeof entry.supports_reasoning === "boolean" ? entry.supports_reasoning : parameters?.includes("reasoning");
	const advertised: AdvertisedReasoning | undefined =
		reasons === false
			? { kind: "none" }
			: (extractAdvertisedReasoning(entry) ?? (reasons === true ? { kind: "native" } : undefined));
	const contextWindow = toPositiveNumber(
		entry.context_length,
		toPositiveNumber(entry.max_input_tokens, spec.contextWindow),
	);
	const maxTokens = toPositiveNumber(
		entry.max_completion_tokens,
		toPositiveNumber(topProvider?.max_completion_tokens, toPositiveNumber(entry.max_tokens, spec.maxTokens)),
	);
	const limited: ModelSpec<TApi> = {
		...spec,
		contextWindow,
		// An output cap past the window cannot be served.
		maxTokens: contextWindow !== null && maxTokens !== null && maxTokens > contextWindow ? contextWindow : maxTokens,
		...(Array.isArray(modalities) && {
			input: modalities.includes("image") ? (["text", "image"] as const) : (["text"] as const),
		}),
	};
	const keepsWireMode = spec.api === "anthropic-messages" || spec.api === "google-generative-ai";
	return withAdvertisedEfforts(limited as ModelSpec<Api>, advertised, keepsWireMode) as ModelSpec<TApi>;
}
