import type { ResolvedThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { Effort, STANDARD_EFFORTS, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import {
	clampThinkingLevelForModel,
	getSupportedEfforts,
	getSupportedStandardEfforts,
	minimumSupportedEffort,
	resolveEffortCeilingForModel,
} from "@oh-my-pi/pi-catalog/model-thinking";
import { routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { matchModelPattern, type ModelPatternEntry } from "../utils/model-patterns";

/**
 * Metadata used to render thinking selector values in the coding-agent UI.
 */
export interface ThinkingLevelMetadata {
	value: ThinkingLevel;
	label: string;
	description: string;
}

const THINKING_LEVEL_METADATA: Record<ThinkingLevel, ThinkingLevelMetadata> = {
	[ThinkingLevel.Inherit]: {
		value: ThinkingLevel.Inherit,
		label: "inherit",
		description: "Inherit session default",
	},
	[ThinkingLevel.Off]: { value: ThinkingLevel.Off, label: "off", description: "No reasoning" },
	[ThinkingLevel.Minimal]: {
		value: ThinkingLevel.Minimal,
		label: "min",
		description: "Very brief reasoning (~1k tokens)",
	},
	[ThinkingLevel.Low]: { value: ThinkingLevel.Low, label: "low", description: "Light reasoning (~2k tokens)" },
	[ThinkingLevel.Medium]: {
		value: ThinkingLevel.Medium,
		label: "medium",
		description: "Moderate reasoning (~8k tokens)",
	},
	[ThinkingLevel.High]: { value: ThinkingLevel.High, label: "high", description: "Deep reasoning (~16k tokens)" },
	[ThinkingLevel.XHigh]: {
		value: ThinkingLevel.XHigh,
		label: "xhigh",
		description: "Extended reasoning (~32k tokens)",
	},
	[ThinkingLevel.Max]: {
		value: ThinkingLevel.Max,
		label: "max",
		description: "Maximum reasoning the model supports",
	},
	[ThinkingLevel.Persistent]: {
		value: ThinkingLevel.Persistent,
		label: "persistent",
		description: "Sustained reasoning for long-running tasks",
	},
};

const EFFORT_BY_SELECTOR: Readonly<Record<string, Effort>> = {
	[Effort.Minimal]: Effort.Minimal,
	[Effort.Low]: Effort.Low,
	[Effort.Medium]: Effort.Medium,
	[Effort.High]: Effort.High,
	[Effort.XHigh]: Effort.XHigh,
	[Effort.Max]: Effort.Max,
	[Effort.Persistent]: Effort.Persistent,
};

const THINKING_LEVEL_BY_SELECTOR: Readonly<Record<string, ThinkingLevel>> = {
	[ThinkingLevel.Inherit]: ThinkingLevel.Inherit,
	[ThinkingLevel.Off]: ThinkingLevel.Off,
	[ThinkingLevel.Minimal]: ThinkingLevel.Minimal,
	[ThinkingLevel.Low]: ThinkingLevel.Low,
	[ThinkingLevel.Medium]: ThinkingLevel.Medium,
	[ThinkingLevel.High]: ThinkingLevel.High,
	[ThinkingLevel.XHigh]: ThinkingLevel.XHigh,
	[ThinkingLevel.Max]: ThinkingLevel.Max,
	[ThinkingLevel.Persistent]: ThinkingLevel.Persistent,
};

function getOwnSelector<T>(selectors: Readonly<Record<string, T>>, value: string | null | undefined): T | undefined {
	if (value === undefined || value === null) return undefined;
	if (Object.hasOwn(selectors, value)) return selectors[value];
	// Accept unambiguous abbreviations (`xhi` → xhigh, `med` → medium) so every
	// selector surface (`--thinking`, `:suffix`, role values) parses alike.
	// Two-character minimum keeps single letters (`m`) from guessing.
	if (value.length < 2) return undefined;
	const matches = Object.keys(selectors).filter(selector => selector.startsWith(value));
	return matches.length === 1 ? selectors[matches[0]] : undefined;
}

/**
 * Parses a provider-facing effort value. Accepts unambiguous abbreviations.
 */
export function parseEffort(value: string | null | undefined): Effort | undefined {
	return getOwnSelector(EFFORT_BY_SELECTOR, value);
}

/**
 * Parses an agent-local thinking selector. Accepts unambiguous abbreviations.
 */
export function parseThinkingLevel(value: string | null | undefined): ThinkingLevel | undefined {
	return getOwnSelector(THINKING_LEVEL_BY_SELECTOR, value);
}

/**
 * Returns display metadata for a thinking selector.
 */
export function getThinkingLevelMetadata(level: ThinkingLevel): ThinkingLevelMetadata {
	return THINKING_LEVEL_METADATA[level];
}

/**
 * Converts an agent-local selector into the effort sent to providers.
 */
export function toReasoningEffort(level: ThinkingLevel | undefined): Effort | undefined {
	if (level === undefined || level === ThinkingLevel.Off || level === ThinkingLevel.Inherit) {
		return undefined;
	}
	return level;
}

/**
 * True when a selector explicitly requests provider-side reasoning disablement.
 */
export function shouldDisableReasoning(level: ThinkingLevel | undefined): boolean {
	return level === ThinkingLevel.Off;
}

/**
 * Whether `model` takes effort per message, so changing it mid-conversation keeps the cached prefix:
 * Anthropic per-message `output_config`, or OpenAI `configuration_update` items (standard reasoning mode only).
 * Only these models honor a request's `minimizeEffort`.
 */
export function takesPerMessageEffort(model: Model): boolean {
	const { compat } = model;
	if (compat === undefined) return false;
	if ("supportsPerMessageEffort" in compat && compat.supportsPerMessageEffort === true) return true;
	return (
		"supportsConfigurationUpdate" in compat &&
		compat.supportsConfigurationUpdate === true &&
		model.reasoningMode !== "pro"
	);
}

/** Whether `model` can run with thinking off; the others think at their lowest effort instead. */
export function canTurnThinkingOff(model: Model | undefined): boolean {
	const thinking = model?.thinking;
	return !thinking?.requiresEffort || thinking.suppressWhenOff === true;
}

/**
 * Resolves a selector against the current model while preserving explicit "off",
 * which becomes the lowest effort on a model that cannot turn thinking off.
 */
export function resolveThinkingLevelForModel(
	model: Model | undefined,
	level: ThinkingLevel | undefined,
): ResolvedThinkingLevel | undefined {
	if (level === undefined || level === ThinkingLevel.Inherit) {
		return undefined;
	}
	if (level === ThinkingLevel.Off) {
		if (!model || canTurnThinkingOff(model)) return ThinkingLevel.Off;
		return getSupportedEfforts(model)[0] ?? ThinkingLevel.Off;
	}
	return clampThinkingLevelForModel(model, level);
}

/**
 * Level applied to `model` when the user has not picked one for it (carried,
 * global default, auto), including models awaiting capability discovery.
 */
export function automaticThinkingLevel<T extends ConfiguredThinkingLevel | undefined>(
	model: Model | undefined,
	fallback: T,
): T | Effort | undefined {
	return fallback === Effort.Persistent ? clampThinkingLevelForModel(model, fallback) : fallback;
}

/**
 * Sentinel selector for the coding-agent "auto" thinking mode. Kept entirely
 * inside the coding-agent layer: it is never an {@link Effort} or
 * {@link ThinkingLevel}, so provider mapping/clamping keeps seeing concrete
 * efforts. The session resolves `auto` to a concrete effort each turn.
 */
export const AUTO_THINKING = "auto" as const;

/** Maps the session-level `auto` sentinel to `undefined`; concrete levels pass through. */
export function concreteThinkingLevel(level: ConfiguredThinkingLevel | undefined): ThinkingLevel | undefined {
	return level === AUTO_THINKING ? undefined : level;
}

/**
 * Selector a new session on `model` starts with when neither the launch nor a
 * restored session pins one: the default role's explicit selector, then the
 * model's own default level (unless the user opted into `auto` or `persistent`), then the
 * configured default. Shared by session startup and the next launch's prepaint.
 */
export function newSessionThinkingLevel(
	model: Model | undefined,
	roleLevel: ConfiguredThinkingLevel | undefined,
	configuredDefault: ConfiguredThinkingLevel | undefined,
): ConfiguredThinkingLevel | undefined {
	if (roleLevel !== undefined) return roleLevel;
	if (configuredDefault === AUTO_THINKING || configuredDefault === Effort.Persistent) {
		return automaticThinkingLevel(model, configuredDefault);
	}
	return model?.thinking?.defaultLevel ?? configuredDefault;
}

/**
 * Concrete level `selector` runs at on `model`: clamped to its ladder, or the
 * provisional effort while `auto` awaits its first per-turn classification.
 */
export function resolveConfiguredThinkingLevel(
	model: Model | undefined,
	selector: ConfiguredThinkingLevel | undefined,
): ResolvedThinkingLevel | undefined {
	return selector === AUTO_THINKING
		? resolveProvisionalAutoLevel(model)
		: resolveThinkingLevelForModel(model, selector);
}

/**
 * True when a prewalk hand-off from `current`/`currentLevel` to
 * `target`/`targetLevel` would change nothing observable: same model and
 * upstream route, same auto/fixed mode, and the same model-clamped effort.
 * Prewalk arms and switches only when this is false.
 *
 * An effort-only delta on the same routed model is a legitimate cheapening hand-off
 * — on a reasoning model the effort is the bulk of the cost — so it is NOT a
 * no-op and must still switch. A `targetLevel` of `undefined` means the prewalk
 * pattern carried no explicit `:level` suffix (no effort change requested),
 * which on the same model is a no-op.
 *
 * `auto` mode is compared before efforts: `auto` and a fixed selector that both
 * resolve to `undefined` effort (e.g. `:inherit`) are NOT interchangeable —
 * applying the fixed selector clears per-turn classification, so switching
 * auto↔fixed is always a real change even when the clamped efforts match.
 *
 * Efforts are otherwise compared AFTER model clamping, so a target the model
 * cannot honor (e.g. `:xhigh` on a model capped at `high`) — which
 * `setThinkingLevel` would clamp straight back to the active effort — is
 * recognized as a no-op instead of triggering an ephemeral reset and the
 * plan/checklist nudges for nothing.
 */
export function prewalkWouldBeNoop(
	current: Model | undefined,
	currentLevel: ConfiguredThinkingLevel | undefined,
	target: Model,
	targetLevel: ConfiguredThinkingLevel | undefined,
): boolean {
	if (!routedModelsAreEqual(current, target)) return false;
	if (targetLevel === undefined) return true;
	if ((targetLevel === AUTO_THINKING) !== (currentLevel === AUTO_THINKING)) return false;
	return (
		resolveThinkingLevelForModel(target, concreteThinkingLevel(targetLevel)) ===
		resolveThinkingLevelForModel(target, concreteThinkingLevel(currentLevel))
	);
}

/** Metadata used to render the `auto` selector value alongside concrete levels. */
export interface ConfiguredThinkingLevelMetadata {
	value: ConfiguredThinkingLevel;
	label: string;
	description: string;
}

const AUTO_THINKING_METADATA: ConfiguredThinkingLevelMetadata = {
	value: AUTO_THINKING,
	label: "auto",
	description: "Auto-detect per prompt",
};

/**
 * Parses a configured thinking selector, accepting `auto` in addition to every
 * value {@link parseThinkingLevel} accepts. {@link parseThinkingLevel} itself
 * stays strict so model-suffix parsing (`model:high`) keeps rejecting `auto`.
 */
export function parseConfiguredThinkingLevel(value: string | null | undefined): ConfiguredThinkingLevel | undefined {
	if (value === AUTO_THINKING) return AUTO_THINKING;
	return parseThinkingLevel(value);
}

/** Returns display metadata for a configured selector, including `auto`. */
export function getConfiguredThinkingLevelMetadata(level: ConfiguredThinkingLevel): ConfiguredThinkingLevelMetadata {
	return level === AUTO_THINKING ? AUTO_THINKING_METADATA : getThinkingLevelMetadata(level);
}

/** The level a selector names: `:inherit` names none, like a selector without a suffix. */
export function namedThinkingLevel(level: ConfiguredThinkingLevel | undefined): ConfiguredThinkingLevel | undefined {
	return level === ThinkingLevel.Inherit ? undefined : level;
}

/**
 * Parses a `--thinking` CLI value. Accepts every {@link parseConfiguredThinkingLevel}
 * selector (`off`, `auto`, `minimal`..`max`, `persistent`) but rejects
 * `inherit`: an explicit `inherit` on the command line would suppress the
 * settings/scoped-model fallback during startup resolution only to resolve back
 * to the provider default, which is never what the user means.
 */
export function parseCliThinkingLevel(value: string | null | undefined): ConfiguredThinkingLevel | undefined {
	return namedThinkingLevel(parseConfiguredThinkingLevel(value));
}

/**
 * Resolves an auto-classified effort against the active model's supported
 * range. Unlike {@link clampThinkingLevelForModel}, `auto` never resolves below
 * {@link Effort.Low}: the eligible pool is the model's supported efforts at or
 * above Low (falling back to the full supported set only when the model maxes
 * out below Low). Within that pool the request snaps to the highest level not
 * exceeding it, or the pool minimum when the request is below the pool.
 * `ceiling` bounds the pool from above, so a policy ceiling survives the model
 * clamp: a sparse ladder such as `["max"]` must not snap an `xhigh` request up
 * to `max`. The Low floor is resolved against the model's own ladder *before*
 * the ceiling applies — a ceiling that hides every tier at or above Low means
 * there is nothing legal to pick (`undefined`), not a licence to fall through
 * to a sub-Low tier the model happens to expose.
 *
 * Returns `undefined` for reasoning-capable models without a controllable
 * effort surface (`thinking.efforts` empty — e.g. devin-agent models, where
 * Cascade selects effort by routing to sibling model ids). Matches
 * {@link clampThinkingLevelForModel}: with no effort to pick, `auto` must not
 * forward a concrete effort that would then trip {@link requireSupportedEffort}
 * downstream.
 */
export function clampAutoThinkingEffort(
	model: Model | undefined,
	effort: Effort,
	ceiling: Effort = Effort.Max,
): Effort | undefined {
	const supported = model ? getSupportedStandardEfforts(model) : STANDARD_EFFORTS;
	if (supported.length === 0) return undefined;
	const lowIndex = THINKING_EFFORTS.indexOf(Effort.Low);
	const ceilingIndex = THINKING_EFFORTS.indexOf(ceiling);
	const atOrAboveLow = supported.filter(level => THINKING_EFFORTS.indexOf(level) >= lowIndex);
	const floored = atOrAboveLow.length > 0 ? atOrAboveLow : supported;
	const pool = floored.filter(level => THINKING_EFFORTS.indexOf(level) <= ceilingIndex);
	if (pool.length === 0) return undefined;
	const requestedIndex = THINKING_EFFORTS.indexOf(effort);
	let chosen = pool[0];
	for (const candidate of pool) {
		if (THINKING_EFFORTS.indexOf(candidate) > requestedIndex) break;
		chosen = candidate;
	}
	return chosen;
}

/** Coarse per-spawn effort selectors accepted by the task tool. */
export const TASK_EFFORTS = ["lo", "med", "hi"] as const;

/** Coarse task-spawn effort: the lowest, middle, or highest thinking level the target model supports. */
export type TaskEffort = (typeof TASK_EFFORTS)[number];

/**
 * Maps a coarse task effort onto the model's supported thinking range:
 * `lo` = lowest supported depth, `hi` = highest (high, xhigh, or max, never
 * the opt-in persistent mode), `med` = the middle (lower of the two middles for
 * an even-sized range). Without a model, maps over the full canonical range.
 * Returns `undefined` when the model has no controllable effort surface, so
 * callers fall back to their default selector (e.g. `auto`). Throws when the
 * configured ceiling is below the model's lowest supported effort.
 */
export function resolveTaskEffortLevel(
	model: Model | undefined,
	effort: TaskEffort,
	maxEffort?: Effort,
): Effort | undefined {
	const supported = model ? getSupportedStandardEfforts(model) : STANDARD_EFFORTS;
	if (supported.length === 0) return undefined;
	let resolved: Effort;
	switch (effort) {
		case "lo":
			resolved = supported[0];
			break;
		case "med":
			resolved = supported[(supported.length - 1) >> 1];
			break;
		case "hi":
			resolved = supported[supported.length - 1];
			break;
	}
	if (maxEffort === undefined) return resolved;
	if (model) assertModelSupportsEffortCeiling(model, maxEffort);
	const effectiveCeiling = model ? resolveEffortCeilingForModel(model, maxEffort) : maxEffort;
	const maxIndex = THINKING_EFFORTS.indexOf(effectiveCeiling ?? maxEffort);
	// Without a model the full canonical range always holds `maxEffort` itself.
	const ceiling = supported.findLast(candidate => THINKING_EFFORTS.indexOf(candidate) <= maxIndex) ?? maxEffort;
	return THINKING_EFFORTS.indexOf(resolved) > THINKING_EFFORTS.indexOf(ceiling) ? ceiling : resolved;
}

/**
 * Effort ceiling of a task spawn: one level for every model, or limits giving each model its own
 * (`task.maxEffort` lowered by `task.maxEffortByModel`, capped at the parent's effort).
 * Plain data, so the main thread's mirror of a subagent can apply it too.
 */
export type TaskEffortCeiling =
	| Effort
	| {
			readonly max?: Effort;
			/** Lowers `max` on the models a pattern matches. */
			readonly byModel?: readonly ModelPatternEntry<Effort>[];
			/** See {@link capEffortCeilingAtParent}. */
			readonly parent?: Effort;
	  };

/**
 * Per-session effort ceiling: one level for every model, or limits or a resolver giving
 * each model its own, so model swaps and retry fallbacks re-clamp to the ceiling of the model they land on.
 */
export type ThinkingLevelCeiling = TaskEffortCeiling | ((model: Model | undefined) => Effort | undefined);

function lowerEffort(a: Effort | undefined, b: Effort | undefined): Effort | undefined {
	if (a === undefined || b === undefined) return a ?? b;
	return THINKING_EFFORTS.indexOf(a) < THINKING_EFFORTS.indexOf(b) ? a : b;
}

/** The effort ceiling `ceiling` imposes on `model`. */
export function effortCeilingFor(
	ceiling: ThinkingLevelCeiling | undefined,
	model: Model | undefined,
): Effort | undefined {
	if (typeof ceiling === "function") return ceiling(model);
	if (typeof ceiling !== "object") return ceiling;
	const { max, byModel, parent } = ceiling;
	const own = model && byModel ? lowerEffort(matchModelPattern(byModel, `${model.provider}/${model.id}`), max) : max;
	if (parent === undefined) return own;
	const floor = model && minimumSupportedEffort(model);
	const cap =
		floor !== undefined && THINKING_EFFORTS.indexOf(floor) > THINKING_EFFORTS.indexOf(parent) ? floor : parent;
	return lowerEffort(own, cap);
}

/**
 * `ceiling` further capped at `parent`, the spawning session's effective effort, so a subagent never thinks
 * harder than the agent that spawned it. On a model whose lowest effort is above `parent` the cap is that floor:
 * unlike a `task.maxEffort` breach, the child runs as low as its model allows instead of failing or skipping it.
 */
export function capEffortCeilingAtParent(ceiling: TaskEffortCeiling | undefined, parent: Effort): TaskEffortCeiling {
	return typeof ceiling === "object" ? { ...ceiling, parent } : { max: ceiling, parent };
}

/**
 * Clamps a concrete thinking selector to a per-session effort ceiling (e.g. a
 * task spawn's `task.maxEffort`). Unset/`inherit`/`off` and an unset ceiling
 * retain their existing meaning. The level and ceiling are mapped through the
 * model's effort aliases before comparison, so a `medium` cap on a low/high/max
 * host lands at its `high` alias rather than stepping down to `low`. Levels
 * above the effective ceiling snap to the highest model-supported effort at or
 * below it. A model whose floor exceeds the ceiling has nothing valid to snap
 * to; the requested level is returned unchanged and the caller must reject or
 * skip such models (see {@link modelSupportsEffortCeiling}).
 */
export function clampThinkingLevelToCeiling(
	model: Model | undefined,
	level: Effort | undefined,
	ceiling: Effort | undefined,
): Effort | undefined;

export function clampThinkingLevelToCeiling(
	model: Model | undefined,
	level: ThinkingLevel | undefined,
	ceiling: Effort | undefined,
): ThinkingLevel | undefined;

export function clampThinkingLevelToCeiling(
	model: Model | undefined,
	level: ThinkingLevel | undefined,
	ceiling: Effort | undefined,
): ThinkingLevel | undefined {
	if (ceiling === undefined || level === undefined || level === ThinkingLevel.Off || level === ThinkingLevel.Inherit) {
		return level;
	}
	if (level === Effort.Persistent) {
		level = clampThinkingLevelForModel(model, level);
		if (level === undefined) return undefined;
	}
	const mappedLevel = model ? (resolveThinkingLevelForModel(model, level) ?? level) : level;
	if (mappedLevel === ThinkingLevel.Off) return mappedLevel;
	const effectiveCeiling = model ? resolveEffortCeilingForModel(model, ceiling) : ceiling;
	const maxIndex = THINKING_EFFORTS.indexOf(effectiveCeiling ?? ceiling);
	if (THINKING_EFFORTS.indexOf(mappedLevel) <= maxIndex) return mappedLevel;
	const supported = model ? getSupportedEfforts(model) : THINKING_EFFORTS;
	return supported.findLast(candidate => THINKING_EFFORTS.indexOf(candidate) <= maxIndex) ?? mappedLevel;
}

/**
 * Maps `level` onto `model`'s supported ladder, clamps it to `ceiling`, and
 * re-clamps the mapped result. Returns undefined when the level cannot resolve
 * on the model (`inherit`, or a model without an effort surface).
 */
export function resolveThinkingLevelForModelWithinCeiling(
	model: Model | undefined,
	level: ThinkingLevel | undefined,
	ceiling: Effort | undefined,
): ResolvedThinkingLevel | undefined;

export function resolveThinkingLevelForModelWithinCeiling(
	model: Model | undefined,
	level: ConfiguredThinkingLevel | undefined,
	ceiling: Effort | undefined,
): ResolvedThinkingLevel | typeof AUTO_THINKING | undefined;

export function resolveThinkingLevelForModelWithinCeiling(
	model: Model | undefined,
	level: ConfiguredThinkingLevel | undefined,
	ceiling: Effort | undefined,
): ResolvedThinkingLevel | typeof AUTO_THINKING | undefined {
	if (level === undefined || level === AUTO_THINKING) return level;
	const clamped = clampThinkingLevelToCeiling(model, level, ceiling);
	const resolved = resolveThinkingLevelForModel(model, clamped);
	if (resolved === undefined || resolved === ThinkingLevel.Off) return resolved;
	return clampThinkingLevelToCeiling(model, resolved, ceiling);
}

/** `level` lowered to `effort` where it names a higher one; `auto`, `off` and an unset level stay. */
export function loweredThinkingLevel<T extends ConfiguredThinkingLevel | undefined>(
	level: T,
	effort: Effort,
): T | Effort {
	const index = THINKING_EFFORTS.findIndex(candidate => candidate === level);
	return index > THINKING_EFFORTS.indexOf(effort) ? effort : level;
}

/** `ceiling` for a change the user makes: raised to the level they set themselves when that one is above it. */
export function raisedEffortCeiling(
	ceiling: Effort | undefined,
	userLevel: ConfiguredThinkingLevel | undefined,
): Effort | undefined {
	if (ceiling === undefined) return undefined;
	return (
		THINKING_EFFORTS.find(
			effort => effort === userLevel && THINKING_EFFORTS.indexOf(effort) > THINKING_EFFORTS.indexOf(ceiling),
		) ?? ceiling
	);
}

/**
 * Selector a switch to `model` without its own level applies: the `requested` one, or `modelDefault` when
 * nothing was asked for. Persistent effort ends on a model without it.
 */
export function carriedThinkingLevel(
	model: Model | undefined,
	requested: ConfiguredThinkingLevel | undefined,
	modelDefault: ThinkingLevel | undefined,
): ConfiguredThinkingLevel | undefined {
	return automaticThinkingLevel(
		model,
		requested === undefined || requested === ThinkingLevel.Inherit ? modelDefault : requested,
	);
}

/** The level `level` runs at on `model` in a task `chillax` caps at `chillaxCeiling`; unchanged without one. */
export function chillaxedThinkingLevel(
	model: Model | undefined,
	level: ResolvedThinkingLevel | undefined,
	chillaxCeiling: Effort | undefined,
): ResolvedThinkingLevel | undefined {
	if (chillaxCeiling === undefined) return level;
	// A model whose lowest effort is above the ceiling runs at that one.
	return resolveThinkingLevelForModel(model, loweredThinkingLevel(level, chillaxCeiling));
}

/** What {@link carriedThinkingLevel} runs at on `model`, for previewing a model pick; `auto` stays `auto`. */
export function previewCarriedThinkingLevel(
	model: Model,
	requested: ConfiguredThinkingLevel | undefined,
	ceiling: Effort | undefined,
	chillaxCeiling: Effort | undefined,
): ConfiguredThinkingLevel | undefined {
	const carried = carriedThinkingLevel(model, requested, model.thinking?.defaultLevel);
	if (carried === AUTO_THINKING) return carried;
	const level = resolveThinkingLevelForModelWithinCeiling(model, carried, ceiling);
	return chillaxedThinkingLevel(model, level, chillaxCeiling);
}

/**
 * True when `model` can honor a thinking-effort ceiling: it either has no
 * controllable effort surface (nothing to cap) or supports at least one effort
 * at or below the ceiling. Retry-fallback candidate filtering uses this to
 * skip models whose floor would force the session above the ceiling.
 */
export function modelSupportsEffortCeiling(model: Model, ceiling: Effort): boolean {
	const supported = getSupportedEfforts(model);
	if (supported.length === 0) return true;
	return resolveEffortCeilingForModel(model, ceiling) !== undefined;
}

/** Throws when `model` has no supported effort at or below `task.maxEffort`, so a capped spawn fails instead of running at its floor. */
export function assertModelSupportsEffortCeiling(
	model: Model,
	maxEffort: Effort,
	setting: "task.maxEffort" | "task.maxEffortByModel" = "task.maxEffort",
): void {
	if (modelSupportsEffortCeiling(model, maxEffort)) return;
	throw new RangeError(
		`${model.provider}/${model.id} has no supported thinking effort at or below ${setting}=${maxEffort}`,
	);
}

/**
 * {@link assertModelSupportsEffortCeiling} for a task ceiling resolved per model; the error names
 * `task.maxEffortByModel` when a per-model entry, not the global `task.maxEffort`, set the cap.
 */
export function assertModelFitsTaskEffortCeiling(model: Model, ceiling: ThinkingLevelCeiling | undefined): void {
	const maxEffort = effortCeilingFor(ceiling, model);
	if (!maxEffort) return;
	const setting = maxEffort === effortCeilingFor(ceiling, undefined) ? "task.maxEffort" : "task.maxEffortByModel";
	assertModelSupportsEffortCeiling(model, maxEffort, setting);
}

/**
 * The provisional concrete level shown while `auto` is configured but before a
 * turn has been classified, and the fallback when classification fails. Prefers
 * the model's `defaultLevel`, otherwise High, clamped into the auto range.
 *
 * Deliberately stays below {@link Effort.Max}: the placeholder must not bill the
 * top tier for a turn nobody classified, so XHigh is passed as a hard ceiling
 * rather than only capping the preferred level — otherwise a sparse `["max"]`
 * ladder would snap straight back up. A model whose ladder offers nothing at or
 * below XHigh therefore has no provisional level, and `auto` leaves the current
 * one in place. Classification itself may still resolve Max on models that
 * expose the tier when the user opts in. Returns `undefined` for non-reasoning
 * models.
 */
export function resolveProvisionalAutoLevel(model: Model | undefined): Effort | undefined {
	if (!model?.reasoning) return undefined;
	const preferred = model.thinking?.defaultLevel ?? Effort.High;
	return clampAutoThinkingEffort(model, preferred === Effort.Max ? Effort.XHigh : preferred, Effort.XHigh);
}
