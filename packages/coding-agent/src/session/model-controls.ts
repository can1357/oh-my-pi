import { type Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model, ProviderSessionState, ServiceTier, ServiceTierByFamily, ServiceTierFamily } from "@oh-my-pi/pi-ai";
import {
	Effort,
	anthropicForcesFastMode,
	realizesPriorityServiceTier,
	resolveModelServiceTier,
	serviceTierFamily,
	shouldSendServiceTier,
} from "@oh-my-pi/pi-ai";
import {
	clearAnthropicFastModeFallback,
	isAnthropicFastModeFallbackDisabled,
} from "@oh-my-pi/pi-ai/providers/anthropic-state";
import { isFireworksFastModelId } from "@oh-my-pi/pi-catalog/fireworks-model-id";
import { getSupportedEfforts, minimumSupportedEffort } from "@oh-my-pi/pi-catalog/model-thinking";
import { modelsAreEqual, routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { logger } from "@oh-my-pi/pi-utils";
import { classifyDifficulty } from "../auto-thinking/classifier";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import {
	disabledProviderIds,
	filterAvailableModelsByEnabledPatterns,
	findScopedModelIndex,
	formatModelStringWithRouting,
	getModelMatchPreferences,
	type ModelLookupRegistry,
	pickDefaultAvailableModel,
	type ResolvedModelRoleValue,
	resolveImplicitDefaultRole,
	resolveModelOverride,
	resolveModelRoleValue,
	resolveRoutedModelSelector,
	selectorThinkingLevel,
} from "../config/model-resolver";
import {
	type FastServiceTier,
	MODEL_SPEED_TIERS,
	type ModelSpeed,
	modelSpeedError,
	realizesServiceTierSetting,
	serviceTierSettingToTier,
	supportedModelSpeeds,
} from "../config/service-tier";
import type { Settings } from "../config/settings";
import { containsMagicKeyword } from "./magic-keywords";
import type { ModelRoleLookup } from "../modes/view-model/overlays/model-browser";
import type { MagicKeywordId } from "../modes/magic-keywords";
import {
	AUTO_THINKING,
	carriedThinkingLevel,
	concreteThinkingLevel,
	clampAutoThinkingEffort,
	clampThinkingLevelToCeiling,
	canTurnThinkingOff,
	effortCeilingFor,
	parseConfiguredThinkingLevel,
	modelSupportsEffortCeiling,
	chillaxedThinkingLevel,
	loweredThinkingLevel,
	previewCarriedThinkingLevel,
	resolveProvisionalAutoLevel,
	parseThinkingLevel,
	automaticThinkingLevel,
	raisedEffortCeiling,
	resolveThinkingLevelForModel,
	resolveThinkingLevelForModelWithinCeiling,
	shouldDisableReasoning,
	takesPerMessageEffort,
	type ThinkingLevelCeiling,
	toReasoningEffort,
} from "../thinking/levels";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import type { AgentSessionEvent } from "./agent-session-events";
import type { AgentKindModelChange, TemporaryModelOptions } from "./agent-session-handle";
import type { ModelCycleResult, ResolvedRoleModel, RoleModelCycle, RoleModelCycleResult } from "./agent-session-types";
import { formatRoleModelValue, resolveRoleModelFull } from "./role-models";
import { EPHEMERAL_MODEL_CHANGE_ROLE, PREWALK_MODEL_CHANGE_ROLE, TEMPORARY_MODEL_CHANGE_ROLE } from "./session-entries";
import type { AgentStorageApi } from "./agent-storage";
import type { SessionContext } from "./session-context";
import type { SessionManager } from "./session-manager";

import { cfgDefaultThinkingLevel, cfgProvidersFireworksTier, cfgTiers } from "./settings";
import { cfgDisabledProviders, cfgEnabledModels } from "../config/model-settings";

/** The model a session resumes on and the effort ceiling it resumes under. */
export interface ResumedThinkingTarget {
	model: Model | undefined;
	ceiling: ThinkingLevelCeiling | undefined;
	/** The session starts on a retry fallback, which the user's own level does not raise above the ceiling. */
	onRetryFallback: boolean;
	modelRegistry: Pick<ModelRegistry, "find">;
	sessionManager: Pick<SessionManager, "getBranchView">;
}

/** Thinking selectors a resumed session starts from; see {@link ModelControls.restoreThinkingLevel}. */
export interface SavedThinkingSelection {
	level: ConfiguredThinkingLevel | undefined;
	requested: ConfiguredThinkingLevel | undefined;
	userLevel: ConfiguredThinkingLevel | undefined;
}

/**
 * What a session with a saved level restores: that level on the model it ran on, the requested one on any other,
 * held to the effort ceiling as a live switch to that model would.
 */
export function savedThinkingSelection(context: SessionContext, target: ResumedThinkingTarget): SavedThinkingSelection {
	const { model, ceiling, onRetryFallback, modelRegistry, sessionManager } = target;
	const saved =
		parseConfiguredThinkingLevel(context.configuredThinkingLevel) ?? parseThinkingLevel(context.thinkingLevel);
	const requested = parseConfiguredThinkingLevel(context.requestedThinkingLevel) ?? saved;
	const savedOn = context.thinkingLevelModel;
	const sameModel = (model && formatModelStringWithRouting(model)) === savedOn;
	if (ceiling === undefined) {
		return { level: sameModel ? saved : requested, requested, userLevel: savedUserLevel(sessionManager) };
	}

	const savedModel =
		sameModel || savedOn === undefined ? model : resolveRoutedModelSelector(modelRegistry, savedOn)?.model;
	const savedLevel = concreteThinkingLevel(saved);
	// Above what the ceiling allows on the model it ran on, only a change of the user's can have put it there.
	const raised =
		savedModel &&
		clampThinkingLevelToCeiling(savedModel, savedLevel, effortCeilingFor(ceiling, savedModel)) !== savedLevel
			? savedLevel
			: undefined;
	const userLevel = savedUserLevel(sessionManager, raised);
	if (sameModel || requested === AUTO_THINKING) return { level: sameModel ? saved : requested, requested, userLevel };
	const own = effortCeilingFor(ceiling, model);
	const limit = onRetryFallback ? own : raisedEffortCeiling(own, userLevel);
	return { level: clampThinkingLevelToCeiling(model, requested, limit) ?? requested, requested, userLevel };
}

/**
 * The level the user last set themselves, if any, as the latest entry carries it. For an entry written before it did,
 * their last pick or a higher `raised`, the level that ran above the effort ceiling.
 */
export function savedUserLevel(
	sessionManager: Pick<SessionManager, "getBranchView">,
	raised?: ThinkingLevel,
): ConfiguredThinkingLevel | undefined {
	const branch = sessionManager.getBranchView();
	const latest = branch.findLast(entry => entry.type === "thinking_level_change");
	if (latest?.userThinkingLevel !== undefined) return parseConfiguredThinkingLevel(latest.userThinkingLevel);
	const entry = branch.findLast(candidate => candidate.type === "thinking_level_change" && candidate.picked === true);
	const picked =
		entry?.type === "thinking_level_change"
			? parseConfiguredThinkingLevel(entry.requestedThinkingLevel ?? entry.configured ?? entry.thinkingLevel)
			: undefined;
	return raisedEffortCeiling(toReasoningEffort(concreteThinkingLevel(picked)), raised) ?? raised ?? picked;
}

/**
 * Role-model cycle in `roleOrder` for a session running `currentModel` whose
 * newest recorded model change used `lastRole`; see {@link ModelControls.getRoleModelCycle}.
 */
export function resolveRoleModelCycle(
	settings: Settings,
	availableModels: Model[],
	currentModel: Model | undefined,
	lastRole: string | undefined,
	roleOrder: readonly string[],
): RoleModelCycle | undefined {
	if (availableModels.length === 0 || !currentModel) return undefined;
	const matchPreferences = getModelMatchPreferences(settings);
	const models: ResolvedRoleModel[] = [];
	for (const role of roleOrder) {
		const configuredRole = settings.getModelRole(role);
		const resolved =
			role === "default" && !configuredRole
				? resolveImplicitDefaultRole(currentModel, availableModels, matchPreferences)
				: resolveModelRoleValue(configuredRole, availableModels, { settings, matchPreferences });
		if (!resolved.model) continue;
		models.push({
			role,
			model: resolved.model,
			thinkingLevel: resolved.thinkingLevel,
			requestedThinkingLevel: resolved.requestedThinkingLevel,
			explicitThinkingLevel: resolved.explicitThinkingLevel,
		});
	}
	if (models.length === 0) return undefined;

	// Trust the recorded role only while its resolved model still IS the
	// active model. A model switch through another surface (alt+m, retry
	// fallback, /model) or a role re-configuration leaves the recorded role
	// pointing at a model the session no longer runs; cycling from that
	// stale slot lands on the wrong neighbor and reads as a skipped entry.
	let currentIndex = lastRole ? models.findIndex(entry => entry.role === lastRole) : -1;
	if (currentIndex !== -1 && !routedModelsAreEqual(models[currentIndex].model, currentModel)) {
		currentIndex = -1;
	}
	if (currentIndex === -1) {
		currentIndex = models.findIndex(entry => routedModelsAreEqual(entry.model, currentModel));
	}
	if (currentIndex === -1) currentIndex = 0;
	return { models, currentIndex };
}

/**
 * Effective wire service tier for a request to `model` under the per-family
 * `tiers`. Fireworks models take the Priority serving path only when the
 * Providers › Fireworks Tier setting is `"priority"` (and never for `-fast`
 * variants, whose Fast serving path is mutually exclusive with Priority).
 * The same setting covers Fireworks Nexus models that have a Priority lane.
 */
export function serviceTierForModel(
	settings: Settings,
	model: Model,
	tiers: ServiceTierByFamily,
): ServiceTier | undefined {
	if (model.provider === "fireworks" || model.provider === "fireworks-nexus") {
		return cfgProvidersFireworksTier.get(settings) === "priority" &&
			!isFireworksFastModelId(model.id) &&
			shouldSendServiceTier("priority", model)
			? "priority"
			: undefined;
	}
	return resolveModelServiceTier(tiers, model);
}

/** {@link SessionEfforts} key of a level chosen while the session has no model; the first model takes it over. */
const NO_MODEL = "";

/**
 * Starts the {@link SessionEfforts} key of a launch level whose model was missing. The selector that names the model
 * follows as written: only the registry of a later switch tells which model it is.
 */
const MISSING_PRIMARY = "?";

/** Thinking selectors the user chose in a session, by routed model selector. */
export type SessionEfforts = Readonly<Record<string, ConfiguredThinkingLevel>>;

/** A level the user named at launch, and the models it is their choice for. */
export interface LaunchChoice {
	level: ConfiguredThinkingLevel;
	/** The model a transcript starts on, or the first it gets. */
	startingModel: boolean;
	/** Selector of the primary a startup retry fallback stands in for. */
	primary: string | undefined;
}

/** What {@link thinkingLevelForSwitch} decides from. */
export interface SwitchEffortState {
	current: Model | undefined;
	/** Selector asked for on `current`, before clamping. */
	requested: ConfiguredThinkingLevel;
	efforts: SessionEfforts;
	storage: Pick<AgentStorageApi, "getModelEffort"> | null | undefined;
	settings: Settings;
	modelRegistry(): ModelLookupRegistry;
}

/** Whether `selector`, a role's value, names `model` among the models available now. */
function selectorNamesModel(selector: string, model: Model, state: SwitchEffortState): boolean {
	const { settings } = state;
	// Matching the one model is cheap and rules out nearly every other; only then look for a better match.
	const options = { settings, matchPreferences: getModelMatchPreferences(settings) };
	if (!resolveModelRoleValue(selector, [model], options).model) return false;
	const named = resolveModelOverride([selector], state.modelRegistry(), settings).model;
	return named === undefined || routedModelsAreEqual(named, model);
}

/** The user's last choice for `model` in this session. */
function sessionLevelFor(model: Model, state: SwitchEffortState): ConfiguredThinkingLevel | undefined {
	const { efforts } = state;
	const key = formatModelStringWithRouting(model);
	if (Object.hasOwn(efforts, key)) return efforts[key];
	for (const missing in efforts) {
		if (missing.startsWith(MISSING_PRIMARY) && selectorNamesModel(missing.slice(1), model, state)) {
			return efforts[missing];
		}
	}
	return undefined;
}

/** The user's last choice for `model`: this session's before any other's. */
function rememberedLevelFor(model: Model, state: SwitchEffortState): ConfiguredThinkingLevel | undefined {
	return (
		sessionLevelFor(model, state) ??
		parseConfiguredThinkingLevel(state.storage?.getModelEffort(formatModelStringWithRouting(model)))
	);
}

/**
 * Selector the user's switch to `model` starts with when it names no level: the user's last choice for
 * that model (this session's before any other's), else the selector asked for on the current model, or
 * for the session while it has none. Unclamped; picking the current model again keeps its selector.
 */
export function thinkingLevelForSwitch(model: Model, state: SwitchEffortState): ConfiguredThinkingLevel {
	const { current, requested, efforts } = state;
	if (routedModelsAreEqual(current, model)) return requested;
	if (Object.hasOwn(efforts, NO_MODEL)) return efforts[NO_MODEL];
	return rememberedLevelFor(model, state) ?? requested;
}

/**
 * Level of the user's own that a switch to `model` without one may run at above the session's effort ceiling: their
 * choice for that model when {@link thinkingLevelForSwitch} starts at it, else `userLevel`, the one they set last.
 */
export function userLevelForSwitch(
	model: Model,
	state: SwitchEffortState,
	userLevel: ConfiguredThinkingLevel | undefined,
): ConfiguredThinkingLevel | undefined {
	if (routedModelsAreEqual(state.current, model)) return userLevel;
	return state.efforts[NO_MODEL] ?? rememberedLevelFor(model, state) ?? userLevel;
}

/** Capabilities borrowed from the owning AgentSession. */
export interface ModelControlsHost {
	agent: Agent;
	settings: Settings;
	modelRegistry: ModelRegistry;
	sessionManager: SessionManager;
	providerSessionState: Map<string, ProviderSessionState>;
	assertDispatchModel?: (model: Model) => void;
	model(): Model | undefined;
	sessionId(): string;
	promptGeneration(): number;
	/** Makes the new model's request head current after a switch (see `SessionTools.reconcileHead`). */
	reconcileHead(): Promise<void>;
	setModelWithProviderSessionReset(model: Model, selection?: "explicit" | "automatic"): Promise<void>;
	clearActiveRetryFallback(): void;
	/** The user settled the requested level, so a return from an active retry fallback keeps it. */
	notePickedThinkingLevel(): void;
	/** Whether a retry fallback or prewalk handoff runs the active model at a request made for another one. */
	runsForAnotherModel(): boolean;
	/** Whether auto-prewalk moved the running task, so the next one returns to the level this one started on. */
	taskMoved(): boolean;
	/** `chillax` lowered the pinned effort to `effort`: one asked for before a prewalk handoff drops with it. */
	lowerRequestBeforeHandoff(effort: Effort): void;
	/** Called before a thinking change lands; the next model call decides whether the inherited prompt-cache key still fits. */
	notePromptShapeChanging(): void;
	magicKeywordEnabled(keyword: MagicKeywordId): boolean;
	emit(event: AgentSessionEvent): void;
	emitSessionEvent(event: AgentSessionEvent): Promise<void>;
}

/** What the first `chillax` found on a model. */
interface LoweredEffort {
	/** The model's {@link SessionEfforts} entry then, or when plan mode last began. */
	own: ConfiguredThinkingLevel | undefined;
	/** Whether the model still runs at what `chillax` left: false once an entry, an extension or an agent set a level. */
	held: boolean;
	/** {@link held} when plan mode last began, for the return from it. */
	heldBeforePlan: boolean;
}

/** Thinking state a failed session switch rolls back to. */
export interface ThinkingSnapshot {
	level: ThinkingLevel | undefined;
	selected: ThinkingLevel | undefined;
	auto: boolean;
	resolved: Effort | undefined;
	requested: ConfiguredThinkingLevel;
	chillaxCeiling: Effort | undefined;
	userLevel: ConfiguredThinkingLevel | undefined;
	sessionEfforts: SessionEfforts;
	loweredEfforts: ReadonlyMap<string, LoweredEffort>;
}

/** Owns model selection, thinking effort, role cycling, and service tiers. */
export class ModelControls {
	readonly #host: ModelControlsHost;
	#scopedModels: Array<{ model: Model; thinkingLevel?: ConfiguredThinkingLevel }>;
	/** What runs: the selected level, or auto's resolution, under {@link #chillaxCeiling}. */
	#thinkingLevel: ThinkingLevel | undefined;
	/** The concrete level in effect once {@link #chillaxCeiling} ends; unused while auto is on. */
	#selectedLevel: ThinkingLevel | undefined;
	/**
	 * Highest effort anything runs at until the next task, set by `chillax`. Every level passes it on its way to the
	 * agent, whichever move applies it, so no move needs to know about it. Only an effort the user picks ends it early.
	 */
	#chillaxCeiling: Effort | undefined;
	/** Hard per-session effort ceiling (e.g. a task spawn's `task.maxEffort` cap); recovery paths re-clamp to it. */
	readonly thinkingLevelCeiling: ThinkingLevelCeiling | undefined;
	#autoThinking = false;
	#autoResolvedLevel: Effort | undefined;
	/**
	 * Selector asked for, `auto` included, before the active model's effort ladder or a retry fallback
	 * changed what runs. A model switch without its own level starts from this one; `inherit` when none was asked for.
	 */
	#requestedLevel: ConfiguredThinkingLevel = ThinkingLevel.Inherit;
	/** Level the user last set themselves: the session's effort ceiling does not hold their own switches below it. */
	#userLevel: ConfiguredThinkingLevel | undefined;
	/** `#requestedLevel` as the session journal last had it; a switch changes the request before it lands. */
	#recordedRequest: ConfiguredThinkingLevel = ThinkingLevel.Inherit;
	/** `#userLevel` as the session journal last had it; a switch can change it alone. */
	#recordedUserLevel: ConfiguredThinkingLevel | undefined;
	/** Replaced, never mutated, so mirrors can compare it. */
	#sessionEfforts: SessionEfforts = {};
	/** The models `chillax` was said on since their last pick, by {@link #sessionEfforts} key. Replaced, never mutated. */
	#loweredEfforts: ReadonlyMap<string, LoweredEffort> = new Map();
	#serviceTierByFamily: ServiceTierByFamily;
	/** Families whose latest turn ran without its tier because the serving account does not offer it. */
	#withheldTierFamilies = new Set<ServiceTierFamily>();

	constructor(
		host: ModelControlsHost,
		options: {
			scopedModels?: Array<{ model: Model; thinkingLevel?: ConfiguredThinkingLevel }>;
			thinkingLevel?: ConfiguredThinkingLevel;
			/** Level the user set themselves in the resumed transcript, if any. */
			userThinkingLevel?: ConfiguredThinkingLevel;
			thinkingLevelCeiling?: ThinkingLevelCeiling;
			serviceTierByFamily?: ServiceTierByFamily;
			/** Selector asked for (`inherit`: none) when it differs from what the session starts at; default `thinkingLevel`. */
			requestedThinkingLevel?: ConfiguredThinkingLevel;
			launchChoice?: LaunchChoice;
		},
	) {
		this.#host = host;
		this.#scopedModels = options.scopedModels ?? [];
		this.#serviceTierByFamily = options.serviceTierByFamily ?? {};
		this.thinkingLevelCeiling = options.thinkingLevelCeiling;
		this.restoreThinkingLevel(
			options.thinkingLevel,
			options.requestedThinkingLevel ?? options.thinkingLevel,
			options.userThinkingLevel,
		);
		this.resetSessionEfforts(options.launchChoice);
	}

	get #model(): Model | undefined {
		return this.#host.model();
	}

	/** Effective metadata-clamped thinking level applied to the agent. */
	get thinkingLevel(): ThinkingLevel | undefined {
		return this.#thinkingLevel;
	}

	/** Per-session effort ceiling on `model` for automatic and agent-originated changes; the user's own may exceed it. */
	thinkingLevelCeilingFor(model: Model | undefined): Effort | undefined {
		return effortCeilingFor(this.thinkingLevelCeiling, model);
	}

	/** Configured selector, preserving `auto` while classification is active. */
	configuredThinkingLevel(): ConfiguredThinkingLevel | undefined {
		return this.#autoThinking ? AUTO_THINKING : this.#thinkingLevel;
	}

	/** {@link configuredThinkingLevel} without what `chillax` lowers for the running task only. */
	selectedThinkingLevel(): ConfiguredThinkingLevel | undefined {
		return this.#autoThinking ? AUTO_THINKING : this.#selectedLevel;
	}

	/** Whether per-turn automatic thinking classification is enabled. */
	get isAutoThinking(): boolean {
		return this.#autoThinking;
	}

	/** Last concrete effort selected by automatic classification. */
	get autoResolvedThinkingLevel(): Effort | undefined {
		return this.#autoResolvedLevel;
	}

	/** Models explicitly scoped to the session's cycle command, minus currently disabled providers. */
	get scopedModels(): ReadonlyArray<{ model: Model; thinkingLevel?: ConfiguredThinkingLevel }> {
		const disabledProviders = cfgDisabledProviders.get(this.#host.settings);
		if (disabledProviders.length === 0) return this.#scopedModels;
		return this.#scopedModels.filter(scoped => !disabledProviders.includes(scoped.model.provider));
	}

	/**
	 * Replace the Ctrl+P cycle scope. Startup resolves the scope before background
	 * provider discovery runs; the CLI re-pushes the fuller list here once discovery
	 * completes so a newly-discovered `enabledModels` model joins the cycle and the
	 * scoped `/models` picker (issue #9220).
	 */
	setScopedModels(scopedModels: Array<{ model: Model; thinkingLevel?: ConfiguredThinkingLevel }>): void {
		this.#scopedModels = scopedModels;
	}

	/** Live per-provider-family service-tier selection. */
	get serviceTierByFamily(): ServiceTierByFamily {
		return this.#serviceTierByFamily;
	}

	/** Selector the next model starts from when it is selected without a level; `inherit` when none was asked for. */
	get requestedThinkingLevel(): ConfiguredThinkingLevel {
		return this.#requestedLevel;
	}

	/** Selectors the user chose in this session; see {@link thinkingLevelForSwitch}. */
	get sessionEfforts(): SessionEfforts {
		return this.#sessionEfforts;
	}

	/** Whether {@link requestedThinkingLevel} is the user's own choice for the active model in this session. */
	get requestedLevelChosen(): boolean {
		const model = this.#model;
		const chosen = model ? sessionLevelFor(model, this.#switchEffortState) : this.#sessionEfforts[NO_MODEL];
		return chosen === this.#requestedLevel;
	}

	get #switchEffortState(): SwitchEffortState {
		return {
			current: this.#model,
			requested: this.#requestedLevel,
			efforts: this.#sessionEfforts,
			storage: this.#host.settings.getStorage(),
			settings: this.#host.settings,
			modelRegistry: () => this.#host.modelRegistry,
		};
	}

	/** Drops the choices of the transcript this session left; `launch` is the user's launch choice, where it still counts. */
	resetSessionEfforts(launch?: LaunchChoice): void {
		this.#loweredEfforts = new Map();
		this.#sessionEfforts =
			launch?.primary === undefined ? {} : { [`${MISSING_PRIMARY}${launch.primary}`]: launch.level };
		if (launch?.startingModel) this.#noteChoice(launch.level);
	}

	/**
	 * Records the user's choice for the active model in this session, or for the first model it gets.
	 * Returns the active model's key, or undefined without a choice or a model.
	 */
	#noteChoice(level: ConfiguredThinkingLevel | undefined): string | undefined {
		const model = this.#model;
		if (level === undefined || level === ThinkingLevel.Inherit) return undefined;
		const key = model ? formatModelStringWithRouting(model) : NO_MODEL;
		if (this.#loweredEfforts.has(key)) {
			const lowered = new Map(this.#loweredEfforts);
			lowered.delete(key);
			this.#loweredEfforts = lowered;
		}
		this.#setSessionEffort(key, level);
		return model && key;
	}

	#setSessionEffort(key: string, level: ConfiguredThinkingLevel | undefined): void {
		const { [key]: previous, ...others } = this.#sessionEfforts;
		if (previous === level) return;
		this.#sessionEfforts = level === undefined ? others : { ...this.#sessionEfforts, [key]: level };
	}

	/**
	 * Lowers the user's choice for the active model to `floor` for switches back in this session; later sessions keep
	 * the choice. Where the request was not what `model` `ranAt` by itself, its own choice counts, and `auto` or off
	 * stays: on a retry fallback, a prewalk target, or a role or scope entry that names `auto` or off. Said again while
	 * the model runs at the `floor` the first one left, it changes nothing: that level tells nothing about the choice.
	 */
	#noteLowered(model: Model, floor: Effort, ranAt: ConfiguredThinkingLevel | undefined): void {
		const key = formatModelStringWithRouting(model);
		const first = this.#loweredEfforts.get(key);
		if (first?.held && ranAt === floor) return;
		this.#loweredEfforts = new Map(this.#loweredEfforts).set(key, {
			own: first ? first.own : this.#sessionEfforts[key],
			held: true,
			heldBeforePlan: first?.heldBeforePlan ?? false,
		});
		const ownCounts = ranAt === AUTO_THINKING || ranAt === ThinkingLevel.Off || this.#host.runsForAnotherModel();
		const chosen = ownCounts ? this.rememberedLevel(model) : undefined;
		const level = loweredThinkingLevel(chosen ?? this.#requestedLevel, floor);
		if (toReasoningEffort(concreteThinkingLevel(level)) !== undefined) this.#setSessionEffort(key, level);
	}

	/** Plan mode captured the selection it returns to; `chillax` from here on ends with {@link restorePrePlanEffort}. */
	beginPlanEfforts(): void {
		const lowered = new Map<string, LoweredEffort>();
		for (const [key, { held }] of this.#loweredEfforts) {
			lowered.set(key, { own: this.#sessionEfforts[key], held, heldBeforePlan: held });
		}
		this.#loweredEfforts = lowered;
	}

	/** Leaving plan mode returns to `model`: gives it back the choice `chillax` lowered while planning. */
	restorePrePlanEffort(model: Model): void {
		const key = formatModelStringWithRouting(model);
		const lowered = this.#loweredEfforts.get(key);
		if (!lowered) return;
		this.#loweredEfforts = new Map(this.#loweredEfforts).set(key, { ...lowered, held: lowered.heldBeforePlan });
		this.#setSessionEffort(key, lowered.own);
	}

	/** Whether the active model still counts as running at what an earlier `chillax` left, for {@link resumeLowered}. */
	get loweredHeld(): boolean {
		const model = this.#model;
		return model !== undefined && this.#loweredEfforts.get(formatModelStringWithRouting(model))?.held === true;
	}

	/** An automatic move returned the active model to a level that was {@link loweredHeld} before it. */
	resumeLowered(): void {
		const key = this.#model && formatModelStringWithRouting(this.#model);
		const lowered = key && this.#loweredEfforts.get(key);
		if (lowered) this.#loweredEfforts = new Map(this.#loweredEfforts).set(key, { ...lowered, held: true });
	}

	/**
	 * {@link #releaseLowered} for a retry fallback or an automatic move to `level`, which the session returns from. Only
	 * the lowest level ends the hold: at any other the next `chillax` decides anew by itself, and a return still holds.
	 */
	#releaseLoweredAtFloor(level: ConfiguredThinkingLevel | undefined): void {
		if (this.#model && level === minimumSupportedEffort(this.#model)) this.#releaseLowered();
	}

	/** Something other than a pick or a return sets the active model's level: the next `chillax` decides anew. */
	#releaseLowered(): void {
		const key = this.#model && formatModelStringWithRouting(this.#model);
		const lowered = key && this.#loweredEfforts.get(key);
		if (lowered) this.#loweredEfforts = new Map(this.#loweredEfforts).set(key, { ...lowered, held: false });
	}

	/** Makes `model` the active one; a session's first model takes over the level chosen before it. */
	async #publishModel(model: Model, selection?: "explicit" | "automatic"): Promise<void> {
		await this.#host.setModelWithProviderSessionReset(model, selection);
		const { [NO_MODEL]: chosen, ...efforts } = this.#sessionEfforts;
		const active = this.#model;
		if (chosen === undefined || !active) return;
		// A level the user picked for the model while the switch settled is the newer choice.
		this.#sessionEfforts = { [formatModelStringWithRouting(active)]: chosen, ...efforts };
	}

	/**
	 * {@link thinkingLevelForSwitch} for this session. With `startFrom` the switch leaves a detour such as plan
	 * mode: a model without a remembered effort starts there instead of at the detour's level.
	 */
	#levelForSwitch(model: Model, startFrom?: ConfiguredThinkingLevel): ConfiguredThinkingLevel {
		const state = this.#switchEffortState;
		return thinkingLevelForSwitch(
			model,
			startFrom === undefined ? state : { ...state, current: undefined, requested: startFrom },
		);
	}

	/**
	 * Requests what a switch to `model` without a level starts at. One the user chose for it is their own again when
	 * they make the switch; from another agent or an extension it does not raise the effort ceiling for the switches
	 * after it.
	 */
	#startSwitch(
		model: Model,
		{ startFrom, userSwitch = true }: { startFrom?: ConfiguredThinkingLevel; userSwitch?: boolean } = {},
	): void {
		const userLevel = userSwitch
			? userLevelForSwitch(model, this.#switchEffortState, this.#userLevel)
			: this.#userLevel;
		this.#requestedLevel = this.#levelForSwitch(model, startFrom);
		this.#userLevel = userLevel;
	}

	/** The user's last choice for `model`, in this session or an earlier one. */
	rememberedLevel(model: Model): ConfiguredThinkingLevel | undefined {
		return rememberedLevelFor(model, this.#switchEffortState);
	}

	/**
	 * Level selecting `model` without one runs it at: the running level (auto's resolved effort) when it is
	 * already active, else the selector {@link thinkingLevelForSwitch} starts it with, as `model` supports it.
	 */
	thinkingLevelOn(model: Model): ConfiguredThinkingLevel | undefined {
		if (routedModelsAreEqual(this.#model, model)) return this.#autoResolvedLevel ?? this.configuredThinkingLevel();
		return previewCarriedThinkingLevel(
			model,
			this.#levelForSwitch(model),
			raisedEffortCeiling(
				this.thinkingLevelCeilingFor(model),
				userLevelForSwitch(model, this.#switchEffortState, this.#userLevel),
			),
			this.#chillaxCeiling,
		);
	}

	/** Level the user last set themselves, which their own model switches may run at above the effort ceiling. */
	get userThinkingLevel(): ConfiguredThinkingLevel | undefined {
		return this.#userLevel;
	}

	/**
	 * Restores thinking state from a transcript without persisting a new entry. `requested` differs from
	 * `level` when a retry fallback or a shorter effort ladder decides what runs now. A saved concrete level is restored
	 * as it is, so one the user set above the effort ceiling survives a revive; `auto` still starts within the ceiling.
	 * `userLevel` is the level the user set themselves, if any.
	 */
	restoreThinkingLevel(
		level: ConfiguredThinkingLevel | undefined,
		requested: ConfiguredThinkingLevel | undefined,
		userLevel: ConfiguredThinkingLevel | undefined,
	): void {
		this.#chillaxCeiling = undefined;
		this.#requestedLevel = requested ?? ThinkingLevel.Inherit;
		this.#userLevel = userLevel;
		this.#recordedRequest = this.#requestedLevel;
		this.#recordedUserLevel = userLevel;
		this.#autoThinking = level === AUTO_THINKING;
		this.#autoResolvedLevel = undefined;
		this.#thinkingLevel =
			level === AUTO_THINKING
				? clampThinkingLevelToCeiling(
						this.#model,
						resolveProvisionalAutoLevel(this.#model),
						this.thinkingLevelCeilingFor(this.#model),
					)
				: resolveThinkingLevelForModel(this.#model, level);
		this.#selectedLevel = this.#thinkingLevel;
		this.#applyThinkingLevelToAgent(this.#thinkingLevel);
	}

	/** The exact thinking state, for {@link restoreThinkingSnapshot}. */
	thinkingSnapshot(): ThinkingSnapshot {
		return {
			level: this.#thinkingLevel,
			selected: this.#selectedLevel,
			auto: this.#autoThinking,
			resolved: this.#autoResolvedLevel,
			requested: this.#requestedLevel,
			chillaxCeiling: this.#chillaxCeiling,
			userLevel: this.#userLevel,
			sessionEfforts: this.#sessionEfforts,
			loweredEfforts: this.#loweredEfforts,
		};
	}

	/** Restores an exact thinking snapshot after a failed session switch. */
	restoreThinkingSnapshot(snapshot: ThinkingSnapshot): void {
		this.#thinkingLevel = snapshot.level;
		this.#selectedLevel = snapshot.selected;
		this.#autoThinking = snapshot.auto;
		this.#autoResolvedLevel = snapshot.resolved;
		this.#requestedLevel = snapshot.requested;
		this.#recordedRequest = snapshot.requested;
		this.#recordedUserLevel = snapshot.userLevel;
		this.#sessionEfforts = snapshot.sessionEfforts;
		this.#loweredEfforts = snapshot.loweredEfforts;
		this.#chillaxCeiling = snapshot.chillaxCeiling;
		this.#userLevel = snapshot.userLevel;
		this.#applyThinkingLevelToAgent(snapshot.level);
	}

	/** Restores service tiers without persisting a duplicate transcript entry. */
	restoreServiceTiers(tiers: ServiceTierByFamily): void {
		this.#serviceTierByFamily = tiers;
	}
	resolveRoleModel(role: string): Model | undefined {
		return resolveRoleModelFull(this.#host.settings, role, this.#host.modelRegistry.getAvailable(), this.#model)
			.model;
	}

	resolveRoleModelWithThinking(role: string): ResolvedModelRoleValue {
		return resolveRoleModelFull(this.#host.settings, role, this.#host.modelRegistry.getAvailable(), this.#model);
	}

	async setModel(
		model: Model,
		role: string = "default",
		options?: {
			selector?: string;
			/** Level saved with `role` when persisting; without one, the level it names stays. */
			thinkingLevel?: ConfiguredThinkingLevel;
			persist?: boolean;
			/** Not a pick of the user's: start at the selector asked for, not the one remembered for the model. */
			keepRequestedLevel?: boolean;
			/** See {@link TemporaryModelOptions.startFromThinkingLevel}. */
			startFromThinkingLevel?: ConfiguredThinkingLevel;
			/** False when the user did not make the switch (an extension did): it stays within the effort ceiling. */
			userSwitch?: boolean;
		},
	): Promise<{ switched: boolean }> {
		if (!this.#host.modelRegistry.hasConfiguredAuth(model)) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}

		const targetModel = await this.#host.modelRegistry.refreshSelectedModelMetadata(model);

		this.#host.modelRegistry.clearSuppressedSelector(formatModelStringWithRouting(targetModel));
		this.#host.clearActiveRetryFallback();
		const reselected = routedModelsAreEqual(this.#model, targetModel);
		// Requested before the model is published: a level the user picks while the switch settles replaces it.
		const startFrom = options?.startFromThinkingLevel;
		if (!options?.keepRequestedLevel) {
			this.#startSwitch(targetModel, { startFrom, userSwitch: options?.userSwitch });
		}
		await this.#publishModel(targetModel);
		this.#host.sessionManager.appendModelChange(formatModelStringWithRouting(targetModel), role);
		if (options?.persist) {
			this.#host.settings.setModelRole(
				role,
				formatRoleModelValue(
					this.#host.settings,
					this.#host.modelRegistry,
					role,
					targetModel,
					options.selector,
					options.thinkingLevel,
				),
			);
		}
		this.#host.settings.getStorage()?.recordModelUsage(`${targetModel.provider}/${targetModel.id}`);

		if (startFrom !== undefined || !reselected || !this.#keepRunningLevel(options)) {
			this.#reapplyThinkingLevel(targetModel.thinking?.defaultLevel, undefined, options);
		}
		await this.#host.reconcileHead();
		return { switched: true };
	}

	/**
	 * Set model temporarily (for this session only).
	 * Validates that a credential source is configured (synchronously, without
	 * refreshing OAuth or running command-backed key programs), saves to session
	 * log but NOT to settings.
	 * @throws Error if no API key available for the model
	 */
	async setModelTemporary(
		model: Model,
		thinkingLevel?: ConfiguredThinkingLevel,
		options?: TemporaryModelOptions & { prewalk?: boolean; metadataResolved?: boolean },
		selection: "explicit" | "automatic" | "agent" = "explicit",
		isCurrent?: () => boolean,
	): Promise<boolean> {
		if (!this.#host.modelRegistry.hasConfiguredAuth(model)) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}

		// A caller that loaded the metadata ahead of time (auto-prewalk, while its judge ran) skips the second probe.
		const targetModel = options?.metadataResolved
			? model
			: await this.#host.modelRegistry.refreshSelectedModelMetadata(model);
		if (isCurrent?.() === false) return false;
		const speed = options?.speed;
		if (speed) {
			const error = modelSpeedError(targetModel, speed);
			if (error) throw new Error(error);
		}

		this.#host.modelRegistry.clearSuppressedSelector(formatModelStringWithRouting(targetModel));
		this.#host.clearActiveRetryFallback();
		const reselected = routedModelsAreEqual(this.#model, targetModel);
		// Prewalk and context promotion move the session themselves, so its level goes with them, and a return to a
		// captured selection brings its own. As in `setModel`, a level picked while the switch settles replaces this one.
		if (
			thinkingLevel === undefined &&
			options?.requestedThinkingLevel === undefined &&
			selection !== "automatic" &&
			!options?.ephemeral
		) {
			this.#startSwitch(targetModel, {
				startFrom: options?.startFromThinkingLevel,
				userSwitch: selection === "explicit",
			});
		}
		await this.#publishModel(targetModel, selection === "automatic" ? "automatic" : "explicit");
		// Identity, not object equality: the agent's resolver and metadata rebinds swap in refitted rows of the
		// same model. Only a different model means another selection replaced this one during reconciliation.
		const landed = routedModelsAreEqual(this.#model, targetModel);
		if (landed) {
			this.#host.sessionManager.appendModelChange(
				formatModelStringWithRouting(targetModel),
				options?.prewalk
					? PREWALK_MODEL_CHANGE_ROLE
					: options?.ephemeral
						? EPHEMERAL_MODEL_CHANGE_ROLE
						: TEMPORARY_MODEL_CHANGE_ROLE,
			);
			this.#host.settings.getStorage()?.recordModelUsage(`${targetModel.provider}/${targetModel.id}`);
		}

		// A user selection during the switch owns effort, even on the same model.
		if (isCurrent?.() === false || !landed) {
			this.#reapplyThinkingLevel();
		} else {
			const requested = options?.requestedThinkingLevel;
			if (thinkingLevel !== undefined) {
				// Another agent or an automatic move is no pick, and neither is a level with a request of its own: that
				// one comes from a captured selection or a role.
				if (selection !== "explicit") {
					this.setThinkingLevelWithinCeiling(thinkingLevel, requested, { automatic: selection === "automatic" });
				} else if (requested !== undefined) {
					if (options?.fromRole) this.#releaseLowered();
					this.setThinkingLevel(thinkingLevel, false, requested);
				} else if (options?.fromRole) this.applyEntryThinkingLevel(thinkingLevel);
				else this.#startPickedLevel(thinkingLevel, false);
			} else if (
				requested !== undefined ||
				options?.startFromThinkingLevel !== undefined ||
				!reselected ||
				!this.#keepRunningLevel({ userSwitch: selection === "explicit" })
			) {
				this.#reapplyThinkingLevel(targetModel.thinking?.defaultLevel, requested, {
					userSwitch: selection === "explicit",
				});
			}
			if (speed) this.setModelSpeed(speed);
		}
		await this.#host.reconcileHead();
		return isCurrent?.() !== false && landed;
	}

	/** Select the first usable configured model for an authorized agent kind. */
	async selectAgentModel(change: AgentKindModelChange, isCurrent: () => boolean): Promise<void> {
		const { settings, modelRegistry, assertDispatchModel } = this.#host;
		const offline = cfgOffline.get(settings);
		const provider = this.#model?.provider;
		const disabled = disabledProviderIds(settings);
		const models = modelRegistry.getAvailable().filter(model => {
			if (disabled.has(model.provider) || (offline && model.provider !== provider)) return false;
			const ceiling = this.thinkingLevelCeilingFor(model);
			return ceiling === undefined || modelSupportsEffortCeiling(model, ceiling);
		});
		const lookup = { getAvailable: () => models };
		let refused: unknown;
		for (const pattern of change.patterns) {
			const selection = resolveModelOverride([pattern], lookup, settings);
			if (!selection.model) continue;
			try {
				assertDispatchModel?.(selection.model);
			} catch (error) {
				refused ??= error;
				continue;
			}
			const level = change.thinkingLevel ?? selectorThinkingLevel(selection) ?? change.defaultThinkingLevel;
			if (!(await this.setModelTemporary(selection.model, level, undefined, "agent", isCurrent))) {
				throw new Error("Agent model change was superseded.");
			}
			return;
		}
		if (refused) throw refused;
		throw new Error(`Agent kind "${change.kind}" has no available model for this session.`);
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(direction: "forward" | "backward" = "forward"): Promise<ModelCycleResult | undefined> {
		if (this.scopedModels.length > 0) {
			return this.#cycleScopedModel(direction);
		}
		return this.#cycleAvailableModel(direction);
	}

	/**
	 * Resolve the configured role models in the given order plus the index of
	 * the currently active one. Roles that have no configured model, or whose
	 * configured model is not currently available, are skipped. The `default`
	 * role falls back to the active model when no explicit assignment exists.
	 *
	 * Returns `undefined` only when there is no current model or no available
	 * models at all; an empty `models` array is never returned (callers should
	 * still guard on `models.length`).
	 */
	getRoleModelCycle(roleOrder: readonly string[]): RoleModelCycle | undefined {
		const availableModels = this.#host.modelRegistry.getAvailable();
		if (availableModels.length === 0 || !this.#model) return undefined;
		return resolveRoleModelCycle(
			this.#host.settings,
			availableModels,
			this.#model,
			this.#host.sessionManager.getLastModelChangeRole(),
			roleOrder,
		);
	}

	/**
	 * Apply a resolved role model as the active model without changing global
	 * settings. Shared with role cycling and the plan-approval model slider. The
	 * role's level is not one the user names, so `chillax` keeps capping it.
	 */
	async applyRoleModel(entry: ResolvedRoleModel, startFromThinkingLevel?: ConfiguredThinkingLevel): Promise<void> {
		const level = selectorThinkingLevel(entry);
		await this.setModel(entry.model, entry.role, { startFromThinkingLevel, keepRequestedLevel: level !== undefined });
		if (level !== undefined) this.applyEntryThinkingLevel(level);
	}

	/**
	 * Cycle through configured role models in a fixed order.
	 * Skips missing roles and changes only the active session model.
	 * @param roleOrder - Order of roles to cycle through (e.g., ["slow", "default", "smol"])
	 * @param direction - "forward" (default) or "backward"
	 */
	async cycleRoleModels(
		roleOrder: readonly string[],
		direction: "forward" | "backward" = "forward",
	): Promise<RoleModelCycleResult | undefined> {
		const cycle = this.getRoleModelCycle(roleOrder);
		if (!cycle || cycle.models.length <= 1) return undefined;

		const step = direction === "backward" ? -1 : 1;
		const next = cycle.models[(cycle.currentIndex + step + cycle.models.length) % cycle.models.length];

		await this.applyRoleModel(next);

		return { model: next.model, thinkingLevel: this.thinkingLevel, role: next.role };
	}

	async #getScopedModelsWithApiKey(): Promise<Array<{ model: Model; thinkingLevel?: ConfiguredThinkingLevel }>> {
		const apiKeysByProvider = new Map<string, string | undefined>();
		const result: Array<{ model: Model; thinkingLevel?: ConfiguredThinkingLevel }> = [];

		for (const scoped of this.scopedModels) {
			const provider = scoped.model.provider;
			let apiKey: string | undefined;
			if (apiKeysByProvider.has(provider)) {
				apiKey = apiKeysByProvider.get(provider);
			} else {
				apiKey = await this.#host.modelRegistry.getApiKeyForProvider(provider, this.#host.sessionId());
				apiKeysByProvider.set(provider, apiKey);
			}

			if (apiKey) {
				result.push(scoped);
			}
		}

		return result;
	}

	async #cycleScopedModel(direction: "forward" | "backward"): Promise<ModelCycleResult | undefined> {
		const scopedModels = await this.#getScopedModelsWithApiKey();
		if (scopedModels.length <= 1) return undefined;

		let currentIndex = findScopedModelIndex(scopedModels, this.#model);

		if (currentIndex === -1) currentIndex = 0;
		const len = scopedModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const next = scopedModels[nextIndex];

		// Apply model
		this.#host.modelRegistry.clearSuppressedSelector(formatModelStringWithRouting(next.model));
		this.#host.clearActiveRetryFallback();
		const scopedLevel = next.thinkingLevel;
		if (scopedLevel === undefined) this.#startSwitch(next.model);
		await this.#publishModel(next.model);
		this.#host.sessionManager.appendModelChange(formatModelStringWithRouting(next.model));
		this.#host.settings.getStorage()?.recordModelUsage(`${next.model.provider}/${next.model.id}`);

		// Apply the scope entry's own `:level`, over auto too; an entry without one switches like any other pick.
		if (scopedLevel === undefined) this.#reapplyThinkingLevel(next.model.thinking?.defaultLevel);
		else this.applyEntryThinkingLevel(scopedLevel);
		await this.#host.reconcileHead();

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	async #cycleAvailableModel(direction: "forward" | "backward"): Promise<ModelCycleResult | undefined> {
		const availableModels = this.#host.modelRegistry.getAvailable();
		if (availableModels.length <= 1) return undefined;

		const currentModel = this.#model;
		let currentIndex = availableModels.findIndex(m => modelsAreEqual(m, currentModel));

		if (currentIndex === -1) currentIndex = 0;
		const len = availableModels.length;
		const nextIndex = direction === "forward" ? (currentIndex + 1) % len : (currentIndex - 1 + len) % len;
		const nextModel = availableModels[nextIndex];

		const apiKey = await this.#host.modelRegistry.getApiKey(nextModel, this.#host.sessionId());
		if (!apiKey) {
			throw new Error(`No API key for ${nextModel.provider}/${nextModel.id}`);
		}

		this.#host.modelRegistry.clearSuppressedSelector(formatModelStringWithRouting(nextModel));
		this.#host.clearActiveRetryFallback();
		this.#startSwitch(nextModel);
		await this.#publishModel(nextModel);
		this.#host.sessionManager.appendModelChange(formatModelStringWithRouting(nextModel));
		this.#host.settings.getStorage()?.recordModelUsage(`${nextModel.provider}/${nextModel.id}`);
		this.#reapplyThinkingLevel();
		await this.#host.reconcileHead();

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	/**
	 * Get all available models with valid API keys, filtered by `enabledModels` when configured.
	 * `roleLookup` resolves role aliases in the patterns (default: the current roles).
	 * See {@link filterAvailableModelsByEnabledPatterns} for supported pattern forms and limitations.
	 */
	getAvailableModels(roleLookup?: ModelRoleLookup): Model[] {
		const all = this.#host.modelRegistry.getAvailable();
		const patterns = cfgEnabledModels.get(this.#host.settings);
		if (!patterns || patterns.length === 0) return all;
		return filterAvailableModelsByEnabledPatterns(all, patterns, this.#host.settings, roleLookup);
	}

	/**
	 * The `default` role resolved within `candidates`; without one, `preferred.scoped` (the cycling
	 * scope's first entry, as startup takes it) at its own level while still a candidate, else the
	 * first credentialed model, of `preferred.provider` when it has one.
	 */
	resolveDefaultSelection(
		candidates: Model[],
		preferred: { provider?: string; scoped?: { model: Model; thinkingLevel?: ConfiguredThinkingLevel } } = {},
	): ResolvedModelRoleValue {
		const role = resolveModelRoleValue(this.#host.settings.getModelRole("default"), candidates, {
			settings: this.#host.settings,
			matchPreferences: getModelMatchPreferences(this.#host.settings),
		});
		if (role.model) return role;
		const scoped = preferred.scoped;
		if (scoped && candidates.some(candidate => routedModelsAreEqual(candidate, scoped.model))) {
			return {
				model: scoped.model,
				thinkingLevel: scoped.thinkingLevel,
				explicitThinkingLevel: scoped.thinkingLevel !== undefined,
				warning: role.warning,
			};
		}
		const preferredProvider = preferred.provider;
		const preferredModels = preferredProvider
			? candidates.filter(candidate => candidate.provider === preferredProvider)
			: [];
		const pool = preferredModels.length > 0 ? preferredModels : candidates;
		const model = pickDefaultAvailableModel(
			pool.filter(candidate => this.#host.modelRegistry.hasConfiguredAuth(candidate)),
			provider => this.#host.modelRegistry.hasConcreteAuth(provider),
		);
		return { model, explicitThinkingLevel: false, warning: role.warning };
	}

	/**
	 * Adopt a default model when the session has none: the configured `default`
	 * role resolved within the `enabledModels` scope, else the first credentialed
	 * available model — preferring `preferredProvider`'s models so a fresh sign-in
	 * lands on the provider just authenticated rather than an ambient one (an
	 * `amazon-bedrock`/`google-vertex` transport self-resolving stray credentials,
	 * issue #9967). No-op when a model is already selected or nothing usable is
	 * available. Applies session-only (never persists), at a level named at launch, else the model's scope
	 * entry's, else the role's, else the one the session asks for.
	 */
	async adoptDefaultModel(preferredProvider?: string): Promise<Model | undefined> {
		if (this.#model) return undefined;
		const role = this.resolveDefaultSelection(this.getAvailableModels(), { provider: preferredProvider });
		const pick = role.model;
		if (!pick) return undefined;
		try {
			// As at launch, a level the user named outranks the scope entry's, and that one the role's.
			const chosen = Object.hasOwn(this.#sessionEfforts, NO_MODEL);
			const level =
				this.scopedModels.find(entry => routedModelsAreEqual(entry.model, pick))?.thinkingLevel ??
				selectorThinkingLevel(role);
			await this.setModel(pick, "default", { keepRequestedLevel: true });
			if (!chosen && level !== undefined) this.applyEntryThinkingLevel(level);
			return pick;
		} catch (error) {
			logger.warn("Default model adoption failed after sign-in", { error: String(error) });
			return undefined;
		}
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	#applyThinkingLevelToAgent(level: ThinkingLevel | undefined): void {
		this.#host.agent.setThinkingLevel(toReasoningEffort(level));
		this.#host.agent.setDisableReasoning(shouldDisableReasoning(level));
	}

	/**
	 * Set the thinking level. `auto` enables per-turn classification. Entering
	 * auto writes its provisional level plus `configured: "auto"` immediately,
	 * giving external readers an authoritative selection receipt before the next
	 * user turn. Later classifications persist only changed concrete resolutions.
	 * Later model switches start from `requested`; it differs from `level` when returning to a captured selection
	 * and on a retry fallback. For changes the user makes: the session's effort ceiling limits only `auto` here, see
	 * {@link setThinkingLevelWithinCeiling}.
	 */
	setThinkingLevel(
		level: ConfiguredThinkingLevel | undefined,
		persist: boolean = false,
		requested?: ConfiguredThinkingLevel,
	): void {
		if (requested === undefined) this.#releaseLowered();
		if (level !== undefined) this.#userLevel = level;
		this.#setLevel(level, requested ?? level, { persist });
	}

	/**
	 * {@link setThinkingLevel} for an automatic or agent-originated change (prewalk, `agent://` writes): held to the
	 * session's effort ceiling and never a pick. Without a `requested` the level is the agent's own, so later switches
	 * start within the ceiling too; persistent effort ends on a model without it. `automatic`: the session moves itself.
	 */
	setThinkingLevelWithinCeiling(
		level: ConfiguredThinkingLevel | undefined,
		requested?: ConfiguredThinkingLevel,
		{ automatic = false }: { automatic?: boolean } = {},
	): void {
		const model = this.#model;
		const ceiling = this.thinkingLevelCeilingFor(model);
		const own = automaticThinkingLevel(model, level);
		const capped = resolveThinkingLevelForModelWithinCeiling(model, level, ceiling);
		if (requested === undefined) {
			if (automatic) this.#releaseLoweredAtFloor(capped);
			else this.#releaseLowered();
		}
		const recorded = this.#setLevel(
			capped,
			requested ?? (own === AUTO_THINKING ? own : clampThinkingLevelToCeiling(undefined, own, ceiling)),
		);
		// Without an entry on this model, a resume would take the switch for the user's and run it at their own level.
		if (!recorded && this.#withinUserCeiling(this.#requestedLevel) !== capped) this.recordThinkingLevel();
	}

	/** A role or scope entry sets only what runs here, not the request made for later switches. */
	applyEntryThinkingLevel(level: ConfiguredThinkingLevel): void {
		this.#releaseLowered();
		this.#setLevel(this.#withinUserCeiling(level), this.#requestedLevel);
	}

	/**
	 * What a retry fallback or the return from one runs at: up to the ceiling, or to the level the user set above it.
	 * `entryNamed`: the chain entry names the level.
	 */
	setRecoveryThinkingLevel(
		level: ConfiguredThinkingLevel | undefined,
		requested: ConfiguredThinkingLevel | undefined,
		{ entryNamed = false }: { entryNamed?: boolean } = {},
	): void {
		if (entryNamed) this.#releaseLoweredAtFloor(level);
		this.#setLevel(this.#withinUserCeiling(level), requested);
	}

	/** `level` on the active model, held to the effort ceiling or to the level the user set above it. */
	#withinUserCeiling(level: ConfiguredThinkingLevel | undefined): ConfiguredThinkingLevel | undefined {
		const model = this.#model;
		const ceiling = raisedEffortCeiling(this.thinkingLevelCeilingFor(model), this.#userLevel);
		return resolveThinkingLevelForModelWithinCeiling(model, level, ceiling);
	}

	/** Remembers the level just picked for the active model, in this session and for later ones. */
	#rememberChoice(): void {
		// The request, not the pick as typed: persistent effort has already ended on a model without it.
		const level = this.#requestedLevel;
		const key = this.#noteChoice(level);
		if (key !== undefined) this.#host.settings.getStorage()?.rememberModelEffort(key, level);
	}

	/**
	 * `picked`: the user settled `requested`, so it is recorded as theirs even when nothing changes.
	 * @returns Whether the change was recorded.
	 */
	#setLevel(
		level: ConfiguredThinkingLevel | undefined,
		requested: ConfiguredThinkingLevel | undefined,
		{ persist = false, picked = false }: { persist?: boolean; picked?: boolean } = {},
	): boolean {
		this.#requestedLevel = requested ?? ThinkingLevel.Inherit;
		if (picked) this.#notePick();
		// The level can become the user's without changing what runs or was asked for.
		const requestChanged =
			this.#requestedLevel !== this.#recordedRequest || this.#userLevel !== this.#recordedUserLevel;
		const recorded = this.#applyLevel(level, { persist, requestChanged, picked });
		if (picked && !recorded && !this.#pickRecorded()) this.recordThinkingLevel(true);
		return recorded;
	}

	/** The request is now the user's own, on the model in use and on an active retry fallback's return. */
	#notePick(): void {
		this.#userLevel = this.#requestedLevel;
		this.#host.notePickedThinkingLevel();
	}

	/** Whether the latest recorded level is already the user's, so picking it again adds no entry. */
	#pickRecorded(): boolean {
		const latest = this.#host.sessionManager
			.getBranchView()
			.findLast(entry => entry.type === "thinking_level_change");
		return latest?.picked === true;
	}

	/**
	 * {@link setThinkingLevel} for a level the user or the session's owner names: it also ends what `chillax` lowered.
	 * Picking auto while it is on and not lowered keeps the effort the running turn was classified at. A model switch
	 * that names a level uses {@link #startPickedLevel} instead: that effort belongs to the selection it replaces.
	 */
	pickThinkingLevel(level: ConfiguredThinkingLevel | undefined, persist: boolean = false): void {
		const keepsAuto = level === AUTO_THINKING && this.#autoThinking && this.#chillaxCeiling === undefined;
		if (!keepsAuto) {
			this.#startPickedLevel(level, persist);
			return;
		}
		this.#requestedLevel = AUTO_THINKING;
		this.#notePick();
		this.#rememberChoice();
		if (persist) cfgDefaultThinkingLevel.set(this.#host.settings, AUTO_THINKING);
		if (this.#recordedRequest !== AUTO_THINKING || !this.#pickRecorded()) this.recordThinkingLevel(true);
	}

	/**
	 * Runs a picked level from its start: `auto` at the active model's provisional level until it is classified.
	 * Persistent effort picked for a model without it ends there, on a retry fallback too: the pick is for that model.
	 */
	#startPickedLevel(level: ConfiguredThinkingLevel | undefined, persist: boolean): void {
		this.#chillaxCeiling = undefined;
		this.#setLevel(level, automaticThinkingLevel(this.#model, level), { persist, picked: true });
		this.#rememberChoice();
	}

	/**
	 * Records what runs and the selected level, which `chillax` may cap for the running task only, with the requested
	 * selector when it differs and the user's own level, so a resume restores the last three. `picked` marks the
	 * request as settled by the user.
	 */
	recordThinkingLevel(picked: boolean = false): void {
		this.#recordedRequest = this.#requestedLevel;
		this.#recordedUserLevel = this.#userLevel;
		this.#host.sessionManager.appendThinkingLevelChange(this.#thinkingLevel, this.selectedThinkingLevel(), {
			requested: this.#requestedLevel,
			picked,
			userLevel: this.#userLevel ?? null,
		});
	}

	/**
	 * Callers hold a concrete `level` to the effort ceiling where it applies; `auto` is always held to it here.
	 * `requestChanged` records a new request or level of the user's even when the running level stays the same.
	 * @returns Whether the level was recorded.
	 */
	#applyLevel(
		level: ConfiguredThinkingLevel | undefined,
		{ persist, requestChanged, picked }: { persist: boolean; requestChanged: boolean; picked: boolean },
	): boolean {
		if (level === AUTO_THINKING) {
			const provisional = chillaxedThinkingLevel(
				this.#model,
				resolveThinkingLevelForModelWithinCeiling(
					this.#model,
					resolveProvisionalAutoLevel(this.#model),
					this.thinkingLevelCeilingFor(this.#model),
				),
				this.#chillaxCeiling,
			);
			const wasAuto = this.#autoThinking;
			const previousLevel = this.#thinkingLevel;
			const previousResolution = this.#autoResolvedLevel;
			if (!wasAuto) this.#host.notePromptShapeChanging();
			this.#autoThinking = true;
			// `chillax` settles auto itself: nothing is left to classify until the next task.
			this.#autoResolvedLevel = this.#chillaxCeiling === undefined ? undefined : toReasoningEffort(provisional);
			this.#thinkingLevel = provisional;
			this.#applyThinkingLevelToAgent(provisional);
			if (persist) {
				cfgDefaultThinkingLevel.set(this.#host.settings, AUTO_THINKING);
			}
			const isChanging = !wasAuto || previousLevel !== provisional;
			const settled = this.#autoResolvedLevel !== undefined && this.#autoResolvedLevel !== previousResolution;
			const recorded = isChanging || requestChanged;
			if (recorded) this.recordThinkingLevel(picked);
			if (isChanging || settled) {
				this.#host.emit({
					type: "thinking_level_changed",
					thinkingLevel: provisional,
					configured: AUTO_THINKING,
					...(this.#autoResolvedLevel !== undefined && { resolved: this.#autoResolvedLevel }),
				});
			}
			return recorded;
		}

		const wasAuto = this.#autoThinking;
		if (wasAuto) this.#host.notePromptShapeChanging();
		this.#autoThinking = false;
		this.#autoResolvedLevel = undefined;
		const model = this.#model;
		const selectedLevel = resolveThinkingLevelForModel(model, level);
		const effectiveLevel = chillaxedThinkingLevel(model, selectedLevel, this.#chillaxCeiling);
		// Leaving auto must persist even when the resolved effort is unchanged (e.g.
		// auto resolved to medium, then the user pins medium): otherwise the latest
		// session entry keeps `configured: "auto"` and resume re-enables auto.
		const isChanging = wasAuto || effectiveLevel !== this.#thinkingLevel;
		if (isChanging) this.#host.notePromptShapeChanging();

		// Under `chillax` the selected level can change while what runs does not.
		const selectionChanged = selectedLevel !== this.#selectedLevel;
		this.#selectedLevel = selectedLevel;
		this.#thinkingLevel = effectiveLevel;
		this.#applyThinkingLevelToAgent(effectiveLevel);

		const recorded = isChanging || selectionChanged || requestChanged;
		if (recorded) this.recordThinkingLevel(picked);
		if (isChanging) {
			if (persist && effectiveLevel !== undefined && effectiveLevel !== ThinkingLevel.Off) {
				cfgDefaultThinkingLevel.set(this.#host.settings, effectiveLevel);
			}
			this.#host.emit({ type: "thinking_level_changed", thinkingLevel: effectiveLevel });
		}
		return recorded;
	}

	/**
	 * Apply the requested selector after a model change. Preserves `auto` (re-clamping the
	 * provisional level to the new model); otherwise carries the level asked for, clamped to the
	 * nearest effort the new model supports. The request itself survives a shorter ladder, so the
	 * next model starts from it again; only persistent effort ends on a model without it.
	 * `fallback` (the new model's own default) applies only when no level is set. A switch the user made may keep the
	 * level they set above the effort ceiling; any other stays within it.
	 */
	#reapplyThinkingLevel(
		fallback?: ThinkingLevel,
		requested: ConfiguredThinkingLevel = this.#requestedLevel,
		{ userSwitch = true }: { userSwitch?: boolean } = {},
	): void {
		const level = carriedThinkingLevel(this.#model, requested, fallback);
		if (userSwitch) this.#setLevel(this.#withinUserCeiling(level), level);
		else this.setThinkingLevelWithinCeiling(level, level);
	}

	/**
	 * Selecting the active model again without a level keeps what it runs at, a retry fallback's own level
	 * included. False when it runs at none.
	 */
	#keepRunningLevel({ userSwitch = true }: { userSwitch?: boolean } = {}): boolean {
		const running = this.selectedThinkingLevel();
		if (running === undefined) return false;
		if (userSwitch) this.#setLevel(running, this.#requestedLevel);
		else this.setThinkingLevelWithinCeiling(running, this.#requestedLevel);
		return true;
	}

	/**
	 * All selectable effort selectors for the active model, in cycle order. A
	 * session effort ceiling does not hide levels from an explicit user selection.
	 */
	getAvailableEffortSelectors(): ConfiguredThinkingLevel[] {
		if (!this.#model?.reasoning) return [];
		const efforts = this.getAvailableThinkingLevels();
		return canTurnThinkingOff(this.#model)
			? [ThinkingLevel.Off, AUTO_THINKING, ...efforts]
			: [AUTO_THINKING, ...efforts];
	}

	/**
	 * Cycle through off, auto, and the model's explicit selectors.
	 * @returns New selector, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(): ConfiguredThinkingLevel | undefined {
		const levels = this.getAvailableEffortSelectors();
		if (levels.length === 0) return undefined;
		const configured = this.configuredThinkingLevel();
		const currentLevel = configured === ThinkingLevel.Inherit ? ThinkingLevel.Off : configured;
		const currentIndex = currentLevel ? levels.indexOf(currentLevel) : -1;
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];
		if (!nextLevel) return undefined;

		this.pickThinkingLevel(nextLevel);
		return nextLevel;
	}

	/** Timeout (ms) for per-turn auto-thinking classification before falling back. */
	static readonly #AUTO_THINKING_TIMEOUT_MS = 4000;

	/**
	 * Classify the current user turn and set the effective thinking level for it.
	 * `solutionSpace` is a delegator's open-endedness description (task-spawned turns
	 * only); when non-blank it is classified instead of `promptText`.
	 * Bounded by a timeout + abort; on failure it preserves the last classified
	 * level, or uses the provisional concrete level before the first resolution.
	 * Never throws into the turn, and never clears `#autoThinking`.
	 */
	async applyAutoThinkingLevel(promptText: string, generation: number, solutionSpace?: string): Promise<void> {
		this.endChillax();
		const model = this.#model;
		if (!model?.reasoning) return;
		// Models with reasoning but no controllable effort surface (devin-agent
		// Cascade routes effort via sibling model ids, not a wire param) have
		// nothing to pick — skip classification rather than discard its result.
		if (minimumSupportedEffort(model) === undefined) return;

		let resolved: Effort | undefined;
		if (this.#host.magicKeywordEnabled("ultrathink") && containsMagicKeyword(promptText, "ultrathink")) {
			// The user explicitly asked for maximum thinking; bypass the classifier
			// (and the `providers.autoThinkingMaxEffort` ceiling) and jump straight
			// to the highest supported level for this model.
			resolved = clampAutoThinkingEffort(model, Effort.Max);
		} else {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), ModelControls.#AUTO_THINKING_TIMEOUT_MS);
			const usageOwner = {
				sessionId: this.#host.sessionManager.getSessionId(),
				parentId: this.#host.sessionManager.getLeafId(),
			};
			try {
				resolved = await classifyDifficulty(
					{ request: promptText, solutionSpace },
					{
						settings: this.#host.settings,
						registry: this.#host.modelRegistry,
						model,
						sessionId: this.#host.sessionId(),
						signal: controller.signal,
						metadataResolver: provider => this.#host.agent.metadataForProvider(provider),
						onUsage: usage => {
							const entryId = this.#host.sessionManager.appendModelUsage(usage, usageOwner);
							if (entryId) usageOwner.parentId = entryId;
						},
						telemetry: this.#host.agent.telemetry,
					},
				);
			} catch (error) {
				logger.debug("auto-thinking: classification failed; using fallback level", {
					error: error instanceof Error ? error.message : String(error),
				});
			} finally {
				clearTimeout(timer);
			}
		}

		// Drop the result if the turn was aborted/superseded while classifying, or if another model was
		// selected meanwhile: the classifier chose from this model's levels.
		if (this.#host.promptGeneration() !== generation || !this.#autoThinking || !modelsAreEqual(this.#model, model)) {
			return;
		}

		const effort = clampThinkingLevelToCeiling(
			model,
			resolved ?? this.#autoResolvedLevel ?? resolveProvisionalAutoLevel(model),
			this.thinkingLevelCeilingFor(model),
		);
		// `chillax` steered in while classifying settled the turn.
		if (effort === undefined || this.#chillaxCeiling !== undefined) return;
		this.#resolveAutoThinkingLevel(effort);
	}

	/**
	 * Apply a `chillax` keyword in `promptText`: until the next task, nothing runs above the model's lowest
	 * supported level, from the next request on. Only models that take per-message effort qualify: they switch
	 * effort between steps without rewriting the cached prefix, so a steer relaxes the running turn. It never
	 * raises effort, and off stays off.
	 *
	 * A pinned effort also stays lowered after the task, whatever a retry fallback made of it meanwhile, and when the
	 * session switches away and back; only in this session, so later ones still start at the user's pick. Auto stays
	 * the request, and a task auto-prewalk moved returns to the level it started on, so for those it ends with the task.
	 * @returns Whether the keyword applied, so auto classification must not run for the turn.
	 */
	applyChillax(promptText: string): boolean {
		if (!this.#host.magicKeywordEnabled("chillax") || !containsMagicKeyword(promptText, "chillax")) return false;
		const model = this.#model;
		if (!model?.reasoning || !takesPerMessageEffort(model)) return false;
		const floor = minimumSupportedEffort(model);
		if (floor === undefined) return false;

		this.#chillaxCeiling = loweredThinkingLevel(this.#chillaxCeiling ?? floor, floor);
		const ranAt = this.selectedThinkingLevel();
		let level = ranAt;
		let requested = this.#requestedLevel;
		let settled = false;
		if (requested !== AUTO_THINKING && !this.#host.taskMoved()) {
			this.#host.lowerRequestBeforeHandoff(floor);
			// Auto here is a retry fallback's or a handoff's own level, not what the user asked for.
			const lowered = level === AUTO_THINKING ? floor : loweredThinkingLevel(level, floor);
			// With nothing asked for, the level that ran is what gets lowered.
			if (requested !== ThinkingLevel.Inherit) requested = loweredThinkingLevel(requested, floor);
			else if (lowered !== level) requested = floor;
			level = lowered;
			// A pinned effort is now the user's own, also where it already ran at the lowest one; off stays as it was.
			settled = toReasoningEffort(requested) !== undefined;
		}
		this.#setLevel(level, requested, { picked: settled });
		if (settled) this.#noteLowered(model, floor, ranAt);
		return true;
	}

	/** What `chillax` caps the running task at. */
	get chillaxCeiling(): Effort | undefined {
		return this.#chillaxCeiling;
	}

	/** Keep the running task's {@link chillaxCeiling} in a transcript started in the middle of it. */
	continueChillax(ceiling: Effort): void {
		this.#chillaxCeiling = ceiling;
		this.#setLevel(this.selectedThinkingLevel(), this.#requestedLevel);
	}

	/** A new task starts: the selected level, or auto, runs again where `chillax` lowered it for the last one only. */
	endChillax(): void {
		if (this.#chillaxCeiling === undefined) return;
		this.#chillaxCeiling = undefined;
		this.#setLevel(this.selectedThinkingLevel(), this.#requestedLevel);
	}

	/**
	 * Settle auto on the level a starting run thinks at when no classification
	 * resolved it (IRC wakes, resumed runs, agent-originated and synthetic turns),
	 * so readers stop showing auto as pending while the agent runs at a concrete
	 * level. The next user turn still reclassifies.
	 */
	settleAutoThinkingLevel(): void {
		if (!this.#autoThinking || this.#autoResolvedLevel !== undefined) return;
		const effort = toReasoningEffort(this.#thinkingLevel);
		if (effort !== undefined) this.#resolveAutoThinkingLevel(effort);
	}

	/** Publish `effort` as the turn's auto resolution; the transcript records only a changed level. */
	#resolveAutoThinkingLevel(effort: Effort): void {
		const shouldPersistResolution = this.#thinkingLevel !== effort;
		this.#autoResolvedLevel = effort;
		this.#thinkingLevel = effort;
		this.#applyThinkingLevelToAgent(effort);
		if (shouldPersistResolution) {
			this.recordThinkingLevel();
		}
		this.#host.emit({
			type: "thinking_level_changed",
			thinkingLevel: effort,
			configured: AUTO_THINKING,
			resolved: effort,
		});
	}

	/**
	 * True when the active model's family has selected `priority` or `ultrafast`.
	 * Returns false when there is no model or service-tier family, e.g. Fireworks
	 * (which has its own Providers › Fireworks Tier toggle).
	 *
	 * For "is a fast tier actually applied to the next request?" use
	 * {@link isFastModeActive} instead.
	 */
	isFastModeEnabled(): boolean {
		const model = this.#model;
		if (!model) return false;
		const family = serviceTierFamily(model);
		const tier = family ? this.#serviceTierByFamily[family] : undefined;
		if (model.provider === "stencil" && !shouldSendServiceTier(tier, model)) return false;
		return tier === "priority" || tier === "ultrafast";
	}

	/**
	 * True when `setFastMode(true)` can select `priority` for the active model and
	 * that tier reaches its requests, by the same rule as the `:fast` speed suffix.
	 * Turning Fast off does not depend on it.
	 */
	isFastModeSupported(): boolean {
		return this.#model !== undefined && realizesServiceTierSetting("priority", this.#model);
	}

	/** True when the active model's OpenAI family is set to `ultrafast`. */
	isUltrafastModeEnabled(): boolean {
		const model = this.#model;
		return (
			model !== undefined &&
			serviceTierFamily(model) === "openai" &&
			this.#serviceTierByFamily.openai === "ultrafast" &&
			(model.provider !== "stencil" || shouldSendServiceTier("ultrafast", model))
		);
	}

	/**
	 * True when a fast tier is actually realized on the wire for the currently
	 * selected model: `priority` (OpenAI/Google `service_tier`, direct Anthropic
	 * fast mode, or Fireworks priority), or `ultrafast` where the model offers
	 * it. Returns false for tiers the active model can't realize and when no
	 * model is selected.
	 */
	isFastModeActive(): boolean {
		const model = this.#model;
		if (!model) return false;
		// A fast-mode SKU sends Fast whatever the tier, so only the endpoint's fallback latch turns it off.
		if (!anthropicForcesFastMode(model)) {
			if (!this.#realizedFastTier(model, this.#serviceTierByFamily)) return false;
			const family = serviceTierFamily(model);
			if (family && this.#withheldTierFamilies.has(family)) return false;
		}
		return !isAnthropicFastModeFallbackDisabled(this.#host.providerSessionState, model);
	}

	/**
	 * The fast tier a fresh session on `model` would realize from `tier.*` settings,
	 * ignoring live session toggles. Feeds the next launch's startup status prepaint.
	 */
	configuredFastTier(model: Model): FastServiceTier | undefined {
		return this.#realizedFastTier(model, cfgTiers.get(this.#host.settings));
	}

	#realizedFastTier(model: Model, tiers: ServiceTierByFamily): FastServiceTier | undefined {
		const tier = serviceTierForModel(this.#host.settings, model, tiers);
		if (tier === "ultrafast") return shouldSendServiceTier(tier, model) ? tier : undefined;
		return realizesPriorityServiceTier(tier, model) ? "priority" : undefined;
	}

	/**
	 * Effective wire service-tier for a request to `model`. Fireworks models take
	 * the Priority serving path only when the Providers › Fireworks Tier setting
	 * is `"priority"` (and never for `-fast` variants, whose Fast serving path is
	 * mutually exclusive with Priority). Every other model resolves the live
	 * per-family tier map down to the entry for its family.
	 */
	effectiveServiceTier(model: Model | undefined = this.#model): ServiceTier | undefined {
		return model ? serviceTierForModel(this.#host.settings, model, this.#serviceTierByFamily) : undefined;
	}

	/** The live per-family tier map, or `null` when empty (for session persistence). */
	serviceTierEntry(): ServiceTierByFamily | null {
		return Object.keys(this.#serviceTierByFamily).length > 0 ? this.#serviceTierByFamily : null;
	}

	/**
	 * Record whether the latest turn on `model` ran without its service tier
	 * because the account that served it does not offer one. Returns whether
	 * that is a change, so the session announces each transition once.
	 */
	noteServiceTierWithheld(model: Model, withheld: boolean): boolean {
		const family = serviceTierFamily(model);
		if (!family || this.#withheldTierFamilies.has(family) === withheld) return false;
		if (withheld) this.#withheldTierFamilies.add(family);
		else this.#withheldTierFamilies.delete(family);
		return true;
	}

	/**
	 * Forget the provider refusals recorded for `tier` on `model`, so turning a
	 * fast tier on again probes every credential afresh instead of waiting out
	 * a cooldown the user may have just fixed (usage credits enabled, plan
	 * upgraded).
	 */
	#rearmServiceTier(model: Model, tier: ServiceTier): void {
		void this.#host.modelRegistry.authStorage.limits.rearmServiceTier(model.provider, tier, model.id).catch(error => {
			logger.debug("Service tier re-arm failed", { provider: model.provider, tier, error: String(error) });
		});
	}

	/** Set one family's tier (or clear it with `undefined`); persists the change. */
	setServiceTierFamily(family: ServiceTierFamily, tier: ServiceTier | undefined): void {
		this.#withheldTierFamilies.delete(family);
		if (this.#serviceTierByFamily[family] === tier) return;
		const next: ServiceTierByFamily = { ...this.#serviceTierByFamily };
		if (tier) next[family] = tier;
		else delete next[family];
		this.#applyServiceTierByFamily(next);
	}

	/** Replace the whole per-family tier map; persists + re-arms Anthropic fast mode. */
	#applyServiceTierByFamily(next: ServiceTierByFamily): void {
		// Re-arming Anthropic priority clears the per-session fast-mode auto-disable
		// so the next request actually carries `speed: "fast"` again.
		if (next.anthropic === "priority" && this.#serviceTierByFamily.anthropic !== "priority") {
			clearAnthropicFastModeFallback(this.#host.providerSessionState);
		}
		this.#serviceTierByFamily = next;
		this.#host.sessionManager.appendServiceTierChange(this.serviceTierEntry());
	}

	/**
	 * Sets the active model family's tier to `priority`, or clears its fast tier
	 * (`priority` or `ultrafast`) when disabling.
	 * Returns `false` when the model has no service-tier family, or when enabling
	 * would not change its requests ({@link isFastModeSupported}), so callers can
	 * report that fast mode is unavailable instead of claiming success.
	 */
	setFastMode(enabled: boolean): boolean {
		const model = this.#model;
		const family = model ? serviceTierFamily(model) : undefined;
		if (!model || !family) return false;
		if (!enabled) {
			const tier = this.#serviceTierByFamily[family];
			if (tier === "priority" || tier === "ultrafast") this.setServiceTierFamily(family, undefined);
			return true;
		}
		if (!this.isFastModeSupported()) return false;
		if (family === "anthropic" && this.#serviceTierByFamily.anthropic === "priority") {
			clearAnthropicFastModeFallback(this.#host.providerSessionState);
		}
		this.#rearmServiceTier(model, "priority");
		this.setServiceTierFamily(family, "priority");
		return true;
	}

	/**
	 * Sets the OpenAI family to `ultrafast`. Enabling requires the active model
	 * to realize the tier (first-party OpenAI, or a Codex model whose discovery
	 * advertises it) or at least the `priority` fallback the selection resolves
	 * to on a model without Ultrafast; otherwise the tier is left unchanged and
	 * `false` is returned. Disabling clears only an `ultrafast` selection.
	 */
	setUltrafastMode(enabled: boolean): boolean {
		const model = this.#model;
		if (!enabled) {
			if (this.#serviceTierByFamily.openai === "ultrafast") this.setServiceTierFamily("openai", undefined);
			return true;
		}
		if (!model || !realizesServiceTierSetting("ultrafast", model)) return false;
		this.#rearmServiceTier(model, shouldSendServiceTier("ultrafast", model) ? "ultrafast" : "priority");
		this.setServiceTierFamily("openai", "ultrafast");
		return true;
	}

	/**
	 * Set the active model family's tier from a `:<speed>` suffix (`/model opus:fast`); `std` clears it.
	 * Returns false, leaving tiers unchanged, when the model cannot run the speed.
	 */
	setModelSpeed(speed: ModelSpeed): boolean {
		const model = this.#model;
		const family = model ? serviceTierFamily(model) : undefined;
		if (!model || !family || !supportedModelSpeeds(model).includes(speed)) return false;
		if (speed === "fast") return this.setFastMode(true);
		if (speed === "ultrafast") return this.setUltrafastMode(true);
		this.setServiceTierFamily(family, serviceTierSettingToTier(MODEL_SPEED_TIERS[speed]));
		return true;
	}

	toggleFastMode(): boolean {
		if (!this.setFastMode(!this.isFastModeEnabled())) return false;
		return this.isFastModeEnabled();
	}

	/**
	 * Get available thinking levels for current model.
	 */
	getAvailableThinkingLevels(): ReadonlyArray<Effort> {
		if (!this.#model) return [];
		return getSupportedEfforts(this.#model);
	}
}
