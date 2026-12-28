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
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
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
	normalizeModelPatternList,
	pickDefaultAvailableModel,
	type ResolvedModelRoleValue,
	resolveImplicitDefaultRole,
	resolveModelOverride,
	resolveModelRoleValue,
} from "../config/model-resolver";
import { isKindRole } from "../config/model-roles";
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
	automaticThinkingLevel,
	clampAutoThinkingEffort,
	clampThinkingLevelToCeiling,
	canTurnThinkingOff,
	effortCeilingFor,
	modelSupportsEffortCeiling,
	resolveProvisionalAutoLevel,
	resolveThinkingLevelForModel,
	shouldDisableReasoning,
	takesPerMessageEffort,
	type ThinkingLevelCeiling,
	toReasoningEffort,
} from "../thinking/levels";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import type { AgentSessionEvent } from "./agent-session-events";
import type { AgentKindModelChange, TemporaryModelOptions } from "./agent-session-handle";
import type {
	ModelCycleResult,
	ResolvedRoleModel,
	RoleModelChainCycleResult,
	RoleModelCycle,
	RoleModelCycleResult,
} from "./agent-session-types";
import { expandRetryFallbackWildcard, isRetryFallbackWildcardKey } from "./retry-fallback-chains";
import { formatRoleModelValue, resolveRoleModelFull } from "./role-models";
import {
	EPHEMERAL_MODEL_CHANGE_ROLE,
	modelRoleOf,
	PREWALK_MODEL_CHANGE_ROLE,
	TEMPORARY_MODEL_CHANGE_ROLE,
} from "./session-entries";
import type { SessionManager } from "./session-manager";

import { cfgDefaultThinkingLevel, cfgProvidersFireworksTier, cfgRetryFallbackChains, cfgTiers } from "./settings";
import { cfgDisabledProviders, cfgEnabledModels } from "../config/model-settings";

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
		// Keep the recorded role when the session manually stepped onto another model
		// in that role's chain, so role cycling (Ctrl+P) moves on from this role.
		if (!isModelInRoleChain(settings, availableModels, models[currentIndex].role, currentModel)) {
			currentIndex = -1;
		}
	}
	if (currentIndex === -1) {
		currentIndex = models.findIndex(entry => routedModelsAreEqual(entry.model, currentModel));
	}
	if (currentIndex === -1) currentIndex = 0;
	return { models, currentIndex };
}

/**
 * Resolve all usable models listed under a single role: first every candidate in
 * `modelRoles.<role>` (supporting ordered comma-separated lists), then every
 * entry in `retry.fallbackChains.<role>` (the list shown under the role in
 * `/models` -> Roles). Exact-model and `provider/*` chain keys are ignored.
 */
function resolveRoleModelChain(
	settings: Settings,
	availableModels: Model[],
	role: string,
	implicitDefaultPrimary?: Model,
): ResolvedRoleModel[] {
	const disabled = disabledProviderIds(settings);
	const pool = disabled.size === 0 ? availableModels : availableModels.filter(m => !disabled.has(m.provider));
	if (pool.length === 0) return [];

	const matchPreferences = getModelMatchPreferences(settings);
	const configuredRole = settings.getModelRole(role);
	const fallbackChain = cfgRetryFallbackChains.get(settings)[role] ?? [];
	const resolvedEntries: ResolvedModelRoleValue[] =
		!configuredRole && role === "default" && implicitDefaultPrimary
			? [resolveImplicitDefaultRole(implicitDefaultPrimary, pool, matchPreferences)]
			: [];

	for (const raw of [...(configuredRole ? normalizeModelPatternList(configuredRole) : []), ...fallbackChain]) {
		const entry = raw.trim();
		if (!entry) continue;
		if (isRetryFallbackWildcardKey(entry)) {
			const expanded = expandRetryFallbackWildcard(
				entry,
				(resolvedEntries.find(r => r.model)?.model ?? implicitDefaultPrimary)?.id,
				provider => pool.some(m => m.provider === provider),
				(provider, id) => pool.some(m => m.provider === provider && m.id === id),
			);
			const matched = expanded && pool.find(m => m.provider === expanded.provider && m.id === expanded.id);
			if (matched) {
				resolvedEntries.push({
					model: matched,
					thinkingLevel: undefined,
					explicitThinkingLevel: false,
					warning: undefined,
				});
			}
			continue;
		}
		resolvedEntries.push(resolveModelRoleValue(entry, pool, { settings, matchPreferences }));
	}

	// Symmetric deduplication: when the same routed model appears both bare and with an
	// explicit thinking suffix (in either order), drop the bare entry so cycling cannot
	// trap or land on an ambiguous no-op slot.
	const routesWithExplicitThinking = new Set<string>();
	for (const resolved of resolvedEntries) {
		if (resolved.model && resolved.explicitThinkingLevel) {
			routesWithExplicitThinking.add(formatModelStringWithRouting(resolved.model));
		}
	}

	const models: ResolvedRoleModel[] = [];
	const seen = new Set<string>();
	for (const resolved of resolvedEntries) {
		if (!resolved.model) continue;
		const routeKey = formatModelStringWithRouting(resolved.model);
		if (!resolved.explicitThinkingLevel && routesWithExplicitThinking.has(routeKey)) continue;
		const key = `${routeKey}:${resolved.explicitThinkingLevel ? (resolved.thinkingLevel ?? "") : ""}`;
		if (seen.has(key)) continue;
		seen.add(key);
		models.push({
			role,
			model: resolved.model,
			thinkingLevel: resolved.thinkingLevel,
			explicitThinkingLevel: resolved.explicitThinkingLevel,
		});
	}
	return models;
}

/** Whether `model` is a usable member of `role`'s configured chain (primary candidates or role fallback chain). */
function isModelInRoleChain(
	settings: Settings,
	availableModels: Model[],
	role: string,
	model: Model,
	implicitDefaultPrimary?: Model,
): boolean {
	return resolveRoleModelChain(settings, availableModels, role, implicitDefaultPrimary).some(entry =>
		routedModelsAreEqual(entry.model, model),
	);
}

/**
 * Resolve the active role's model chain cycle for a session running `currentModel`
 * (at `currentThinkingLevel`) whose newest non-ephemeral model change used `lastRole`.
 *
 * Returns `undefined` when there is no active model, no available models, or the
 * active model belongs to no role (e.g. a temporary pick via Alt+P or a model
 * absent from every configured role).
 */
function resolveRoleModelChainCycle(
	settings: Settings,
	availableModels: Model[],
	currentModel: Model | undefined,
	lastRole: string | undefined,
	roleOrder: readonly string[],
	currentThinkingLevel?: ConfiguredThinkingLevel,
	implicitDefaultPrimary?: Model,
): (RoleModelCycle & { role: string }) | undefined {
	if (availableModels.length === 0 || !currentModel || lastRole === TEMPORARY_MODEL_CHANGE_ROLE) return undefined;

	const defaultPrimary = implicitDefaultPrimary ?? currentModel;
	const matchRole = (role: string): (RoleModelCycle & { role: string }) | undefined => {
		const models = resolveRoleModelChain(settings, availableModels, role, defaultPrimary);
		const exactIndex =
			currentThinkingLevel !== undefined
				? models.findIndex(
						entry =>
							routedModelsAreEqual(entry.model, currentModel) &&
							entry.explicitThinkingLevel &&
							entry.thinkingLevel === currentThinkingLevel,
					)
				: -1;
		const currentIndex =
			exactIndex !== -1 ? exactIndex : models.findIndex(entry => routedModelsAreEqual(entry.model, currentModel));
		return currentIndex !== -1 ? { role, models, currentIndex } : undefined;
	};

	const recordedRole = modelRoleOf(lastRole);
	if (recordedRole) {
		const recorded = matchRole(recordedRole);
		if (recorded) return recorded;
	}

	let fallbackMatch: (RoleModelCycle & { role: string }) | undefined;
	for (const role of new Set(["default", ...roleOrder, ...Object.keys(settings.getModelRoles())])) {
		if (isKindRole(role) || modelRoleOf(role) === undefined) continue;
		if (
			role === "default" &&
			!settings.getModelRole("default") &&
			!cfgRetryFallbackChains.get(settings).default?.length
		) {
			continue;
		}
		const resolved = matchRole(role);
		if (!resolved) continue;
		if (resolved.currentIndex === 0) return resolved;
		fallbackMatch ??= resolved;
	}
	return fallbackMatch;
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
	retryFallbackPrimary?(): Model | undefined;
	/** Called before a thinking change lands; the next model call decides whether the inherited prompt-cache key still fits. */
	notePromptShapeChanging(): void;
	magicKeywordEnabled(keyword: MagicKeywordId): boolean;
	emit(event: AgentSessionEvent): void;
	emitSessionEvent(event: AgentSessionEvent): Promise<void>;
}

/** Owns model selection, thinking effort, role cycling, and service tiers. */
export class ModelControls {
	readonly #host: ModelControlsHost;
	#scopedModels: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>;
	#thinkingLevel: ThinkingLevel | undefined;
	/** Hard per-session effort ceiling (e.g. a task spawn's `task.maxEffort` cap); recovery paths re-clamp to it. */
	readonly #thinkingLevelCeiling: ThinkingLevelCeiling | undefined;
	#autoThinking = false;
	#autoResolvedLevel: Effort | undefined;
	#serviceTierByFamily: ServiceTierByFamily;
	/** Families whose latest turn ran without its tier because the serving account does not offer it. */
	#withheldTierFamilies = new Set<ServiceTierFamily>();
	/** Starting model pinned while cycling an unconfigured `default` role so wrapping returns to it. */
	#implicitDefaultPrimary: Model | undefined;

	constructor(
		host: ModelControlsHost,
		options: {
			scopedModels?: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>;
			thinkingLevel?: ConfiguredThinkingLevel;
			thinkingLevelCeiling?: ThinkingLevelCeiling;
			serviceTierByFamily?: ServiceTierByFamily;
		},
	) {
		this.#host = host;
		this.#scopedModels = options.scopedModels ?? [];
		this.#serviceTierByFamily = options.serviceTierByFamily ?? {};
		this.#thinkingLevelCeiling = options.thinkingLevelCeiling;
		this.restoreThinkingLevel(options.thinkingLevel);
	}

	get #model(): Model | undefined {
		return this.#host.model();
	}

	/** Effective metadata-clamped thinking level applied to the agent. */
	get thinkingLevel(): ThinkingLevel | undefined {
		return this.#thinkingLevel;
	}

	/** Hard per-session effort ceiling on `model`; every thinking-level change is clamped to the active model's. */
	thinkingLevelCeilingFor(model: Model | undefined): Effort | undefined {
		return effortCeilingFor(this.#thinkingLevelCeiling, model);
	}

	/** Configured selector, preserving `auto` while classification is active. */
	configuredThinkingLevel(): ConfiguredThinkingLevel | undefined {
		return this.#autoThinking ? AUTO_THINKING : this.#thinkingLevel;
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
	get scopedModels(): ReadonlyArray<{ model: Model; thinkingLevel?: ThinkingLevel }> {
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
	setScopedModels(scopedModels: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>): void {
		this.#scopedModels = scopedModels;
	}

	/** Live per-provider-family service-tier selection. */
	get serviceTierByFamily(): ServiceTierByFamily {
		return this.#serviceTierByFamily;
	}

	/**
	 * Restores thinking state from a transcript without persisting a new entry.
	 * A saved concrete level is restored as-is so an explicit user override
	 * survives a revive; `auto` still clamps its provisional level to the ceiling.
	 */
	restoreThinkingLevel(level: ConfiguredThinkingLevel | undefined): void {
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
		this.#applyThinkingLevelToAgent(this.#thinkingLevel);
	}

	/** Restores an exact thinking snapshot after a failed session switch. */
	restoreThinkingSnapshot(level: ThinkingLevel | undefined, auto: boolean, resolved: Effort | undefined): void {
		this.#thinkingLevel = level;
		this.#autoThinking = auto;
		this.#autoResolvedLevel = resolved;
		this.#applyThinkingLevelToAgent(level);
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
			thinkingLevel?: ThinkingLevel;
			persist?: boolean;
			preserveImplicitDefaultPrimary?: boolean;
		},
	): Promise<{ switched: boolean }> {
		if (!this.#host.modelRegistry.hasConfiguredAuth(model)) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}

		const targetModel = await this.#host.modelRegistry.refreshSelectedModelMetadata(model);

		if (!options?.preserveImplicitDefaultPrimary) this.#implicitDefaultPrimary = undefined;
		this.#host.modelRegistry.clearSuppressedSelector(formatModelStringWithRouting(targetModel));
		this.#host.clearActiveRetryFallback();
		await this.#host.setModelWithProviderSessionReset(targetModel);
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

		this.#reapplyThinkingLevel(targetModel.thinking?.defaultLevel);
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

		this.#implicitDefaultPrimary = undefined;
		this.#host.modelRegistry.clearSuppressedSelector(formatModelStringWithRouting(targetModel));
		this.#host.clearActiveRetryFallback();
		await this.#host.setModelWithProviderSessionReset(
			targetModel,
			selection === "automatic" ? "automatic" : "explicit",
		);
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

		const applyCeiling = selection !== "explicit";
		// A user selection during the switch owns effort, even on the same model.
		if (isCurrent?.() === false || !landed) {
			this.#reapplyThinkingLevel(undefined, applyCeiling);
		} else {
			if (thinkingLevel !== undefined) {
				if (applyCeiling) this.setThinkingLevelWithinCeiling(thinkingLevel);
				else this.setThinkingLevel(thinkingLevel);
			} else {
				this.#reapplyThinkingLevel(targetModel.thinking?.defaultLevel, applyCeiling);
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
			const level =
				change.thinkingLevel ??
				(selection.explicitThinkingLevel ? selection.thinkingLevel : change.defaultThinkingLevel);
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
	 * settings. Shared with role cycling and the plan-approval model slider.
	 */
	async applyRoleModel(
		entry: ResolvedRoleModel,
		options?: { preserveImplicitDefaultPrimary?: boolean },
	): Promise<void> {
		await this.setModel(entry.model, entry.role, options);
		if (entry.explicitThinkingLevel && entry.thinkingLevel !== undefined) {
			this.setThinkingLevel(entry.thinkingLevel);
		}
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
		if (!cycle || cycle.models.length === 0) return undefined;

		const step = direction === "backward" ? -1 : 1;
		const next =
			this.#nextRoleAfterUnavailablePrimary(cycle.models, roleOrder, step) ??
			(cycle.models.length > 1
				? cycle.models[(cycle.currentIndex + step + cycle.models.length) % cycle.models.length]
				: undefined);
		if (!next) return undefined;

		await this.applyRoleModel(next);

		return { model: next.model, thinkingLevel: this.thinkingLevel, role: next.role };
	}

	/**
	 * When the recorded role's primary is unavailable (omitted from `models`) while the
	 * session runs one of its backups, advance from that role's slot in `roleOrder`.
	 */
	#nextRoleAfterUnavailablePrimary(
		models: readonly ResolvedRoleModel[],
		roleOrder: readonly string[],
		step: 1 | -1,
	): ResolvedRoleModel | undefined {
		const lastRole = this.#host.sessionManager.getLastModelChangeRole({ skipEphemeral: true });
		const orderIndex = lastRole ? roleOrder.indexOf(lastRole) : -1;
		if (orderIndex === -1 || !this.#model || models.some(entry => entry.role === lastRole)) return undefined;
		const available = this.#host.modelRegistry.getAvailable();
		if (!isModelInRoleChain(this.#host.settings, available, lastRole!, this.#model, this.#implicitDefaultPrimary)) {
			return undefined;
		}
		for (let offset = 1; offset < roleOrder.length; offset++) {
			const candidateRole = roleOrder[(orderIndex + step * offset + roleOrder.length) % roleOrder.length];
			const match = models.find(entry => entry.role === candidateRole);
			if (match) return match;
		}
		return undefined;
	}

	/**
	 * Step through the active role's configured models (its `modelRoles.<role>`
	 * candidates followed by `retry.fallbackChains.<role>`) in order, wrapping
	 * around. Changes only this session and preserves the active role.
	 *
	 * Returns `undefined` when the active model belongs to no role (e.g. a
	 * temporary `Alt+P` pick), or `{ changed: false }` when the role has only
	 * one usable model.
	 */
	async cycleRoleChainModels(
		roleOrder: readonly string[],
		direction: "forward" | "backward" = "forward",
	): Promise<RoleModelChainCycleResult | undefined> {
		const availableModels = this.#host.modelRegistry.getAvailable();
		if (availableModels.length === 0 || !this.#model) return undefined;
		const implicitDefaultPrimary = this.#implicitDefaultPrimary ?? this.#host.retryFallbackPrimary?.();
		const cycle = resolveRoleModelChainCycle(
			this.#host.settings,
			availableModels,
			this.#model,
			this.#host.sessionManager.getLastModelChangeRole({ skipEphemeral: true }),
			roleOrder,
			this.configuredThinkingLevel(),
			implicitDefaultPrimary,
		);
		if (!cycle) return undefined;
		if (cycle.models.length <= 1) {
			return {
				model: cycle.models[0]!.model,
				thinkingLevel: this.thinkingLevel,
				role: cycle.role,
				models: cycle.models,
				index: 0,
				changed: false,
			};
		}

		const isUnconfiguredDefault = cycle.role === "default" && !this.#host.settings.getModelRole("default");
		if (isUnconfiguredDefault) {
			this.#implicitDefaultPrimary = implicitDefaultPrimary ?? this.#model;
		}

		const step = direction === "backward" ? -1 : 1;
		const nextIndex = (cycle.currentIndex + step + cycle.models.length) % cycle.models.length;
		const next = cycle.models[nextIndex]!;

		await this.applyRoleModel(next, { preserveImplicitDefaultPrimary: isUnconfiguredDefault });

		return {
			model: next.model,
			thinkingLevel: this.thinkingLevel,
			role: next.role,
			models: cycle.models,
			index: nextIndex,
			changed: true,
		};
	}

	async #getScopedModelsWithApiKey(): Promise<Array<{ model: Model; thinkingLevel?: ThinkingLevel }>> {
		const apiKeysByProvider = new Map<string, string | undefined>();
		const result: Array<{ model: Model; thinkingLevel?: ThinkingLevel }> = [];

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
		await this.#host.setModelWithProviderSessionReset(next.model);
		this.#host.sessionManager.appendModelChange(formatModelStringWithRouting(next.model));
		this.#host.settings.getStorage()?.recordModelUsage(`${next.model.provider}/${next.model.id}`);

		// Apply the scoped model's configured thinking level, preserving auto.
		this.setThinkingLevel(this.#autoThinking ? AUTO_THINKING : next.thinkingLevel);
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
		await this.#host.setModelWithProviderSessionReset(nextModel);
		this.#host.sessionManager.appendModelChange(formatModelStringWithRouting(nextModel));
		this.#host.settings.getStorage()?.recordModelUsage(`${nextModel.provider}/${nextModel.id}`);
		// Re-apply the current thinking level (or auto) for the newly selected model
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
		preferred: { provider?: string; scoped?: { model: Model; thinkingLevel?: ThinkingLevel } } = {},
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
	 * available. Applies session-only (never persists).
	 */
	async adoptDefaultModel(preferredProvider?: string): Promise<Model | undefined> {
		if (this.#model) return undefined;
		const role = this.resolveDefaultSelection(this.getAvailableModels(), { provider: preferredProvider });
		const pick = role.model;
		if (!pick) return undefined;
		try {
			await this.setModel(pick, "default");
			if (role.explicitThinkingLevel && role.thinkingLevel !== undefined) {
				this.setThinkingLevel(role.thinkingLevel);
			}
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
	 * Set the thinking level from an explicit user selection. The session effort
	 * ceiling constrains automatic and agent-originated choices, never the user's;
	 * only the active model's supported levels apply. Selecting `auto` still lets
	 * per-turn classification respect the ceiling: entering auto writes its
	 * provisional level plus `configured: "auto"` immediately, giving external
	 * readers an authoritative selection receipt before the next user turn;
	 * later classifications persist only changed concrete resolutions.
	 */
	setThinkingLevel(level: ConfiguredThinkingLevel | undefined, persist: boolean = false): void {
		this.#setThinkingLevel(level, persist, false);
	}

	/**
	 * Set the thinking level for an agent-originated or automatic change (task
	 * `effort` hints, `agent://` writes, prewalk, retry fallback). Clamped to the
	 * session effort ceiling.
	 */
	setThinkingLevelWithinCeiling(level: ConfiguredThinkingLevel | undefined): void {
		this.#setThinkingLevel(level, false, true);
	}

	#setThinkingLevel(level: ConfiguredThinkingLevel | undefined, persist: boolean, applyCeiling: boolean): void {
		if (level === AUTO_THINKING) {
			const provisional = clampThinkingLevelToCeiling(
				this.#model,
				resolveProvisionalAutoLevel(this.#model),
				this.thinkingLevelCeilingFor(this.#model),
			);
			const wasAuto = this.#autoThinking;
			const previousLevel = this.#thinkingLevel;
			if (!wasAuto) this.#host.notePromptShapeChanging();
			this.#autoThinking = true;
			this.#autoResolvedLevel = undefined;
			this.#thinkingLevel = provisional;
			this.#applyThinkingLevelToAgent(provisional);
			if (persist) {
				cfgDefaultThinkingLevel.set(this.#host.settings, AUTO_THINKING);
			}
			const isChanging = !wasAuto || previousLevel !== provisional;
			if (isChanging) {
				this.#host.sessionManager.appendThinkingLevelChange(provisional, AUTO_THINKING);
				this.#host.emit({ type: "thinking_level_changed", thinkingLevel: provisional, configured: AUTO_THINKING });
			}
			return;
		}

		const wasAuto = this.#autoThinking;
		if (wasAuto) this.#host.notePromptShapeChanging();
		this.#autoThinking = false;
		this.#autoResolvedLevel = undefined;
		const model = this.#model;
		const ceiling = applyCeiling ? this.thinkingLevelCeilingFor(model) : undefined;
		const resolved = resolveThinkingLevelForModel(model, clampThinkingLevelToCeiling(model, level, ceiling));
		const effectiveLevel =
			resolved === ThinkingLevel.Off ? resolved : clampThinkingLevelToCeiling(model, resolved, ceiling);
		// Leaving auto must persist even when the resolved effort is unchanged (e.g.
		// auto resolved to medium, then the user pins medium): otherwise the latest
		// session entry keeps `configured: "auto"` and resume re-enables auto.
		const isChanging = wasAuto || effectiveLevel !== this.#thinkingLevel;
		if (isChanging) this.#host.notePromptShapeChanging();

		this.#thinkingLevel = effectiveLevel;
		this.#applyThinkingLevelToAgent(effectiveLevel);

		if (isChanging) {
			this.#host.sessionManager.appendThinkingLevelChange(effectiveLevel, effectiveLevel);
			if (persist && effectiveLevel !== undefined && effectiveLevel !== ThinkingLevel.Off) {
				cfgDefaultThinkingLevel.set(this.#host.settings, effectiveLevel);
			}
			this.#host.emit({ type: "thinking_level_changed", thinkingLevel: effectiveLevel });
		}
	}

	/**
	 * Re-apply the active thinking selection after a model change. Preserves `auto`
	 * (re-clamping the provisional level to the new model); otherwise carries the
	 * current level, clamped to the nearest effort the new model supports.
	 * `fallback` (the new model's own default) applies only when no level is set;
	 * `applyCeiling` keeps automatic model switches within the session effort ceiling.
	 */
	#reapplyThinkingLevel(fallback?: ThinkingLevel, applyCeiling: boolean = false): void {
		const level = this.#autoThinking
			? AUTO_THINKING
			: automaticThinkingLevel(this.#model, this.#thinkingLevel ?? fallback);
		if (applyCeiling) this.setThinkingLevelWithinCeiling(level);
		else this.setThinkingLevel(level);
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

		this.setThinkingLevel(nextLevel);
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
		if (effort === undefined) return;
		this.#resolveAutoThinkingLevel(effort);
	}

	/**
	 * Apply a `chillax` keyword in `promptText`: drop effort to the model's
	 * lowest supported level from the next request on. Only models that take
	 * per-message effort qualify — they switch effort between steps without
	 * rewriting the cached prefix, so a steer relaxes the running turn. In auto
	 * mode the floor is this turn's resolution (later prompts reclassify); a
	 * pinned level is re-pinned lower, never raised, and off stays off.
	 * @returns Whether the keyword applied, so auto classification must not run for the turn.
	 */
	applyChillax(promptText: string): boolean {
		if (!this.#host.magicKeywordEnabled("chillax") || !containsMagicKeyword(promptText, "chillax")) return false;
		const model = this.#model;
		if (!model?.reasoning || !takesPerMessageEffort(model)) return false;
		const floor = minimumSupportedEffort(model);
		if (floor === undefined) return false;
		if (this.#autoThinking) {
			this.#resolveAutoThinkingLevel(floor);
			return true;
		}
		const current = toReasoningEffort(this.#thinkingLevel);
		if (current !== undefined && THINKING_EFFORTS.indexOf(floor) < THINKING_EFFORTS.indexOf(current)) {
			this.setThinkingLevel(floor);
		}
		return true;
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
			this.#host.sessionManager.appendThinkingLevelChange(effort, AUTO_THINKING);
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
