/**
 * Resolved Hindsight runtime configuration.
 *
 * Every field reads a `hindsight.*` setting handle. Handles declare their `HINDSIGHT_*`
 * environment variable, which wins over the settings layers because operators frequently
 * override per-shell (CI, prod) without touching the persisted settings file.
 */
import type { Settings } from "../config/settings";
import {
	cfgHindsightApiToken,
	cfgHindsightApiUrl,
	cfgHindsightAutoRecall,
	cfgHindsightAutoRetain,
	cfgHindsightBankId,
	cfgHindsightBankIdPrefix,
	cfgHindsightBankMission,
	cfgHindsightConversationTags,
	cfgHindsightDebug,
	cfgHindsightGlobalScope,
	cfgHindsightMentalModelAutoSeed,
	cfgHindsightMentalModelMaxRenderChars,
	cfgHindsightMentalModelMaxTokens,
	cfgHindsightMentalModelsEnabled,
	cfgHindsightRecallBudget,
	cfgHindsightRecallContextTurns,
	cfgHindsightRecallMaxQueryChars,
	cfgHindsightRecallMaxTokens,
	cfgHindsightRecallReferenceKeys,
	cfgHindsightRecallTimeoutMs,
	cfgHindsightRecallTypes,
	cfgHindsightReflectTimeoutMs,
	cfgHindsightRequestTimeoutMs,
	cfgHindsightRetainContext,
	cfgHindsightRetainEveryNTurns,
	cfgHindsightRetainEntityKeys,
	cfgHindsightRetainExcludePatterns,
	cfgHindsightRetainMetadata,
	cfgHindsightRetainMission,
	cfgHindsightRetainMode,
	cfgHindsightRetainOverlapTurns,
	cfgHindsightRetainTimeoutMs,
	cfgHindsightScoping,
} from "./settings";

export type HindsightScoping = "global" | "per-project" | "per-project-tagged";

export interface HindsightConfig {
	hindsightApiUrl: string | null;
	hindsightApiToken: string | null;

	bankId: string | null;
	bankIdPrefix: string;
	scoping: HindsightScoping;
	/** Whether `retain`/`learn` may store `scope: "global"` items untagged; opt-in through `hindsight.globalScope`. */
	globalScope: boolean;
	bankMission: string;
	retainMission: string | null;

	autoRecall: boolean;
	autoRetain: boolean;

	retainMode: "full-session" | "last-turn" | "append";
	retainEveryNTurns: number;
	retainOverlapTurns: number;
	retainContext: string;
	conversationTags: string[];
	// The append-mode and reference fields are optional so that a config built field by field
	// (an embedder, a test) need not name them; `loadHindsightConfig` always sets them.
	/** Append mode: metadata key to source (`env:<NAME>`, `repository` or `commit`). */
	retainMetadata?: Readonly<Record<string, string>>;
	/** Append mode: metadata keys whose values are also sent as entities. */
	retainEntityKeys?: string[];
	/** Append mode: regular-expression sources whose matches are cut from every text sent. */
	retainExcludePatterns?: string[];

	recallBudget: "low" | "mid" | "high";
	recallMaxTokens: number;
	recallTypes: string[];
	recallContextTurns: number;
	recallMaxQueryChars: number;
	recallPromptPreamble: string;
	/** Metadata keys whose values the recall output shows after each memory; none when unset or empty. */
	recallReferenceKeys?: string[];

	debug: boolean;

	/** Default per-request client deadline (ms) for ops without a specific override. */
	requestTimeoutMs: number;
	/** Client deadline (ms) for reflect (agentic synthesis; costlier than a metadata fetch). */
	reflectTimeoutMs: number;
	/** Client deadline (ms) for recall. */
	recallTimeoutMs: number;
	/** Client deadline (ms) for retain / retainBatch. */
	retainTimeoutMs: number;

	mentalModelsEnabled: boolean;
	mentalModelAutoSeed: boolean;
	mentalModelMaxRenderChars: number;
	/** Completion budget for newly seeded mental models; unset keeps each seed's built-in `max_tokens`. */
	mentalModelMaxTokens?: number;
}

const DEFAULT_PREAMBLE =
	"Relevant memories from past conversations (prioritize recent when conflicting). " +
	"Only use memories that are directly useful to continue this conversation; ignore the rest:";

/**
 * Load the resolved Hindsight config. `HINDSIGHT_*` environment variables override settings
 * through the setting definitions (`hindsight/settings.ts`); invalid values fall back to defaults.
 */
export function loadHindsightConfig(settings: Settings): HindsightConfig {
	const conversationTags: string[] = [];
	for (const tag of cfgHindsightConversationTags.get(settings)) {
		if (typeof tag !== "string") continue;
		const trimmed = tag.trim();
		if (trimmed) conversationTags.push(trimmed);
	}
	const config: HindsightConfig = {
		hindsightApiUrl: cfgHindsightApiUrl.get(settings),
		hindsightApiToken: cfgHindsightApiToken.get(settings) ?? null,

		bankId: cfgHindsightBankId.get(settings) ?? null,
		bankIdPrefix: cfgHindsightBankIdPrefix.get(settings) ?? "",
		scoping: cfgHindsightScoping.get(settings),
		globalScope: cfgHindsightGlobalScope.get(settings),
		bankMission: cfgHindsightBankMission.get(settings) ?? "",
		retainMission: cfgHindsightRetainMission.get(settings) ?? null,

		autoRecall: cfgHindsightAutoRecall.get(settings),
		autoRetain: cfgHindsightAutoRetain.get(settings),

		retainMode: cfgHindsightRetainMode.get(settings),
		retainEveryNTurns: cfgHindsightRetainEveryNTurns.get(settings),
		retainOverlapTurns: cfgHindsightRetainOverlapTurns.get(settings),
		retainContext: cfgHindsightRetainContext.get(settings),
		conversationTags,
		retainMetadata: stringValues(cfgHindsightRetainMetadata.get(settings)),
		retainEntityKeys: strings(cfgHindsightRetainEntityKeys.get(settings)),
		retainExcludePatterns: strings(cfgHindsightRetainExcludePatterns.get(settings)),

		recallBudget: cfgHindsightRecallBudget.get(settings),
		recallMaxTokens: cfgHindsightRecallMaxTokens.get(settings),
		recallTypes: [...cfgHindsightRecallTypes.get(settings)],
		recallContextTurns: cfgHindsightRecallContextTurns.get(settings),
		recallMaxQueryChars: cfgHindsightRecallMaxQueryChars.get(settings),
		recallPromptPreamble: DEFAULT_PREAMBLE,
		recallReferenceKeys: strings(cfgHindsightRecallReferenceKeys.get(settings)),

		debug: cfgHindsightDebug.get(settings),

		requestTimeoutMs: cfgHindsightRequestTimeoutMs.get(settings),
		reflectTimeoutMs: cfgHindsightReflectTimeoutMs.get(settings),
		recallTimeoutMs: cfgHindsightRecallTimeoutMs.get(settings),
		retainTimeoutMs: cfgHindsightRetainTimeoutMs.get(settings),

		mentalModelsEnabled: cfgHindsightMentalModelsEnabled.get(settings),
		mentalModelAutoSeed: cfgHindsightMentalModelAutoSeed.get(settings),
		mentalModelMaxRenderChars: cfgHindsightMentalModelMaxRenderChars.get(settings),
		mentalModelMaxTokens: cfgHindsightMentalModelMaxTokens.get(settings),
	};

	return config;
}

/** The string entries of a configured list; a hand-edited file can hold any JSON value. */
function strings(values: readonly unknown[]): string[] {
	return values.filter((value): value is string => typeof value === "string");
}

/** The string-valued entries of a configured record. */
function stringValues(record: Readonly<Record<string, unknown>>): Readonly<Record<string, string>> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(record)) {
		if (typeof value === "string") out[key] = value;
	}
	return out;
}

/** Whether the caller has enough config to talk to a Hindsight server. */
export function isHindsightConfigured(
	config: HindsightConfig,
): config is HindsightConfig & { hindsightApiUrl: string } {
	return typeof config.hindsightApiUrl === "string" && config.hindsightApiUrl.length > 0;
}
