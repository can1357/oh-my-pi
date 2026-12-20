import { resolveModelPolicy } from "../compat/resolve";
import type { Effort } from "../effort";
import type { Api, ModelSpec, OpenAICompat, ThinkingConfig } from "../types";

/** What a discovery endpoint says about one row's own reasoning surface. */
export type AdvertisedReasoning =
	/** The row states it does not reason. */
	| { kind: "none" }
	/** The row confirms reasoning without advertising a controllable ladder, and may state whether thinking can be off. */
	| { kind: "native"; requiresEffort?: boolean }
	/** The row advertises an effort ladder, whether it accepts `none`, its aliases, and whether thinking can be off. */
	| {
			kind: "ladder";
			efforts: readonly Effort[];
			acceptsNone: boolean;
			defaultLevel?: Effort;
			/** An explicit off default suppresses the catalog default on optional models. */
			defaultOff?: boolean;
			/** Literal wire tiers override aliases. Inferred tiers keep the model's existing transport. */
			wireLevels?: "identity" | "inherited";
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
 * Anthropic-shaped rows keep their identity-derived mode — adaptive vs budget
 * is an Anthropic wire choice — and replace only the tiers.
 */
export function withAdvertisedEfforts(
	spec: ModelSpec<Api>,
	advertised: AdvertisedReasoning | undefined,
	isAnthropic: boolean,
): ModelSpec<Api> {
	if (advertised === undefined) return spec;
	if (advertised.kind === "none") return withoutReasoning(spec, isAnthropic);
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
	// when the ladder contains it. Explicit off defaults also prevent
	// `fillExplicitThinking` from backfilling an excluded level.
	const inheritedDefault = spec.thinking?.defaultLevel ?? resolveModelPolicy(spec).thinking?.defaultLevel;
	const preferredDefault = advertised.defaultLevel ?? inheritedDefault;
	// The alias map and the thinking-off lock are wire facts of this row too.
	const thinking: ThinkingConfig = {
		mode: "effort",
		efforts: advertised.efforts,
		...(advertised.effortMap !== undefined ? { effortMap: advertised.effortMap } : {}),
		...(advertised.requiresEffort !== undefined ? { requiresEffort: advertised.requiresEffort } : {}),
	};
	if (advertised.defaultOff && !advertised.requiresEffort) {
		thinking.defaultOff = true;
	} else if (preferredDefault !== undefined && advertised.efforts.includes(preferredDefault)) {
		thinking.defaultLevel = preferredDefault;
	} else if (preferredDefault !== undefined || advertised.wireLevels !== "inherited") {
		// Only pick a tier for a new ladder or an excluded default. Otherwise keep the session setting.
		thinking.defaultLevel = advertised.efforts[0];
	}
	if (isAnthropic) {
		const mode = resolveModelPolicy({ ...spec, reasoning: true }).thinking?.mode ?? "budget";
		return { ...spec, reasoning: true, thinking: { ...thinking, mode } };
	}
	const compat: OpenAICompat =
		advertised.wireLevels === "inherited"
			? { ...spec.compat }
			: { ...stripBorrowedEffortCompat(spec), supportsReasoningEffort: true };
	if (advertised.wireLevels === "identity") {
		// Pin served wire values here so the resolver can still alias unserved levels.
		compat.reasoningEffortMap = Object.fromEntries(advertised.efforts.map(level => [level, level]));
		compat.omitReasoningEffort = false;
	}
	if (advertised.acceptsNone) compat.reasoningDisableMode = "none-effort";
	else if (advertised.wireLevels && advertised.requiresEffort) compat.reasoningDisableMode = "lowest-effort";
	return { ...spec, reasoning: true, thinking, compat } as ModelSpec<Api>;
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
function withoutReasoning(spec: ModelSpec<Api>, isAnthropic: boolean): ModelSpec<Api> {
	if (isAnthropic) return { ...spec, reasoning: false, thinking: undefined };
	return {
		...spec,
		reasoning: false,
		thinking: undefined,
		compat: { ...stripBorrowedEffortCompat(spec), supportsReasoningEffort: false },
	} as ModelSpec<Api>;
}
