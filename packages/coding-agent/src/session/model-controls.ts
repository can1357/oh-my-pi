import { type Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model, ProviderSessionState, ServiceTier, ServiceTierByFamily, ServiceTierFamily } from "@oh-my-pi/pi-ai";
import {
	Effort,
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
	pickDefaultAvailableModel,
	type ResolvedModelRoleValue,
	resolveImplicitDefaultRole,
	resolveModelOverride,
	resolveModelRoleValue,
} from "../config/model-resolver";
import {
	type FastServiceTier,
	MODEL_SPEED_TIERS,
	type ModelSpeed,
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
import type { AgentKindModelChange } from "./agent-session-handle";
import type { ModelCycleResult, ResolvedRoleModel, RoleModelCycle, RoleModelCycleResult } from "./agent-session-types";
import { formatRoleModelValue, resolveRoleModelFull } from "./role-models";
import { resolveSessionThinking } from "./session-context";
import { EPHEMERAL_MODEL_CHANGE_ROLE, PREWALK_MODEL_CHANGE_ROLE, TEMPORARY_MODEL_CHANGE_ROLE } from "./session-entries";
import type { SessionManager } from "./session-manager";

import { cfgDefaultThinkingLevel, cfgProvidersFireworksTier, cfgTiers } from "./settings";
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
 */
export function serviceTierForModel(
	settings: Settings,
	model: Model,
	tiers: ServiceTierByFamily,
): ServiceTier | undefined {
	if (model.provider === "fireworks") {
		return cfgProvidersFireworksTier.get(settings) === "priority" && !isFireworksFastModelId(model.id)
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
	clearInheritedProviderPromptCacheKey(): void;
	magicKeywordEnabled(keyword: MagicKeywordId): boolean;
	emit(event: AgentSessionEvent): void;
	emitSessionEvent(event: AgentSessionEvent): Promise<void>;
}

interface ThinkingSnapshot {
	level: ThinkingLevel | undefined;
	auto: boolean;
	autoFromRetryFallback: boolean;
	autoResolvedLevel: Effort | undefined;
	restoredSelectorPending: boolean;
}

/** Owns model selection, thinking effort, role cycling, and service tiers. */
export class ModelControls {
	readonly #host: ModelControlsHost;
	#scopedModels: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>;
	#thinkingLevel: ThinkingLevel | undefined;
	/** Hard per-session effort ceiling (e.g. a task spawn's `task.maxEffort` cap); recovery paths re-clamp to it. */
	readonly #thinkingLevelCeiling: ThinkingLevelCeiling | undefined;
	#autoThinking = false;
	#autoThinkingFromRetryFallback = false;
	#autoResolvedLevel: Effort | undefined;
	#restoredSelectorPending = false;
	#serviceTierByFamily: ServiceTierByFamily;
	/** Families whose latest turn ran without its tier because the serving account does not offer it. */
	#withheldTierFamilies = new Set<ServiceTierFamily>();

	constructor(
		host: ModelControlsHost,
		options: {
			scopedModels?: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>;
			thinkingLevel?: ConfiguredThinkingLevel;
			thinkingLevelFromRestoredSelector?: boolean;
			thinkingLevelCeiling?: ThinkingLevelCeiling;
			serviceTierByFamily?: ServiceTierByFamily;
		},
	) {
		this.#host = host;
		this.#scopedModels = options.scopedModels ?? [];
		this.#serviceTierByFamily = options.serviceTierByFamily ?? {};
		this.#thinkingLevelCeiling = options.thinkingLevelCeiling;
		this.restoreThinkingLevel(options.thinkingLevel, options.thinkingLevelFromRestoredSelector);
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

	/** Restores thinking state from a transcript without persisting a new entry. */
	restoreThinkingLevel(level: ConfiguredThinkingLevel | undefined, fromRestoredSelector = false): void {
		this.#restoredSelectorPending = fromRestoredSelector;
		this.#autoThinking = level === AUTO_THINKING;
		this.#autoThinkingFromRetryFallback = false;
		this.#autoResolvedLevel = undefined;
		this.#thinkingLevel =
			level === AUTO_THINKING
				? clampThinkingLevelToCeiling(
						this.#model,
						resolveProvisionalAutoLevel(this.#model),
						this.thinkingLevelCeilingFor(this.#model),
					)
				: resolveThinkingLevelForModel(
						this.#model,
						clampThinkingLevelToCeiling(this.#model, level, this.thinkingLevelCeilingFor(this.#model)),
					);
		this.#applyThinkingLevelToAgent(this.#thinkingLevel);
	}

	snapshotThinking(): ThinkingSnapshot {
		return {
			level: this.#thinkingLevel,
			auto: this.#autoThinking,
			autoFromRetryFallback: this.#autoThinkingFromRetryFallback,
			autoResolvedLevel: this.#autoResolvedLevel,
			restoredSelectorPending: this.#restoredSelectorPending,
		};
	}

	/** Restores an exact thinking snapshot after a failed session switch. */
	restoreThinkingSnapshot(snapshot: ThinkingSnapshot): void {
		this.#thinkingLevel = snapshot.level;
		this.#autoThinking = snapshot.auto;
		this.#autoResolvedLevel = snapshot.autoResolvedLevel;
		this.#autoThinkingFromRetryFallback = snapshot.autoFromRetryFallback;
		this.#restoredSelectorPending = snapshot.restoredSelectorPending;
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
			thinkingLevel?: ThinkingLevel;
			persist?: boolean;
		},
	): Promise<{ switched: boolean }> {
		return this.#setModel(model, role, options, true);
	}

	async #setModel(
		model: Model,
		role: string,
		options:
			| {
					selector?: string;
					thinkingLevel?: ThinkingLevel;
					persist?: boolean;
			  }
			| undefined,
		recordRestoredSelector: boolean,
	): Promise<{ switched: boolean }> {
		if (!this.#host.modelRegistry.hasConfiguredAuth(model)) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}

		const targetModel = await this.#host.modelRegistry.refreshSelectedModelMetadata(model);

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

		this.#reapplyThinkingLevel(
			targetModel.thinking?.defaultLevel,
			recordRestoredSelector && this.#restoredSelectorPending,
		);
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
		options?: { ephemeral?: boolean; prewalk?: boolean; metadataResolved?: boolean },
		selection: "explicit" | "automatic" = "explicit",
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

		this.#host.modelRegistry.clearSuppressedSelector(formatModelStringWithRouting(targetModel));
		this.#host.clearActiveRetryFallback();
		await this.#host.setModelWithProviderSessionReset(targetModel, selection);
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

		// Apply explicit thinking level if given; otherwise prefer the model's
		// configured defaultLevel; otherwise re-clamp the current level (or auto).
		// A user selection during the switch owns effort, even on the same model.
		if (isCurrent?.() === false || !landed) {
			this.#reapplyThinkingLevel();
		} else if (thinkingLevel !== undefined) {
			// An explicit selector is a saved choice even when the new model resolves it
			// to the effort already in effect (notably while adopting a fallback's effort).
			// A restorable automatic switch (a prewalk suffix) must keep the level too:
			// its model entry carries no suffix, so only a receipt preserves the effort.
			const recordUnchanged = selection === "explicit" || (this.#restoredSelectorPending && !options?.ephemeral);
			this.setThinkingLevel(thinkingLevel, false, { recordUnchanged });
		} else {
			// A restorable model-only switch (`temporary` or `prewalk`) replaces the
			// restored selector in the log even when it was not a user pick; an
			// ephemeral hop does not. Save the effort that selector supplied, not an
			// unsaved default or a fallback's effort.
			const recordUnchanged = this.#restoredSelectorPending && !options?.ephemeral;
			this.#reapplyThinkingLevel(targetModel.thinking?.defaultLevel, recordUnchanged);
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
			if (!(await this.setModelTemporary(selection.model, level, undefined, "explicit", isCurrent))) {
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
	async applyRoleModel(entry: ResolvedRoleModel): Promise<void> {
		const hasExplicitThinking = entry.explicitThinkingLevel && entry.thinkingLevel !== undefined;
		await this.#setModel(entry.model, entry.role, undefined, !hasExplicitThinking);
		if (hasExplicitThinking) {
			this.setThinkingLevel(entry.thinkingLevel, false, { recordUnchanged: true });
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
		if (!cycle || cycle.models.length <= 1) return undefined;

		const step = direction === "backward" ? -1 : 1;
		const next = cycle.models[(cycle.currentIndex + step + cycle.models.length) % cycle.models.length];

		await this.applyRoleModel(next);

		return { model: next.model, thinkingLevel: this.thinkingLevel, role: next.role };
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

		// Apply the scoped model's configured thinking level, preserving auto. A
		// scoped level is a configured choice for that model, so record it even when
		// it matches the effort a fallback hop left in effect; when auto is carried
		// from a restored selector, persist it before the suffix-less model_change hides it.
		this.setThinkingLevel(this.#autoThinking ? AUTO_THINKING : next.thinkingLevel, false, {
			recordUnchanged: this.#autoThinking ? this.#restoredSelectorPending : next.thinkingLevel !== undefined,
		});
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
		// Re-apply the current thinking level (or auto) for the newly selected model.
		// A durable suffix-less model_change replaces a restored selector in the log,
		// so persist the effort that selector supplied.
		this.#reapplyThinkingLevel(undefined, this.#restoredSelectorPending);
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
		const candidates = this.getAvailableModels();
		const role = resolveModelRoleValue(this.#host.settings.getModelRole("default"), candidates, {
			settings: this.#host.settings,
			matchPreferences: getModelMatchPreferences(this.#host.settings),
		});
		const preferred = preferredProvider
			? candidates.filter(candidate => candidate.provider === preferredProvider)
			: [];
		const pool = preferred.length > 0 ? preferred : candidates;
		const pick =
			role.model ??
			pickDefaultAvailableModel(
				pool.filter(candidate => this.#host.modelRegistry.hasConfiguredAuth(candidate)),
				provider => this.#host.modelRegistry.hasConcreteAuth(provider),
			);
		if (!pick) return undefined;
		try {
			await this.setModel(pick, "default");
			if (role.model && role.explicitThinkingLevel && role.thinkingLevel !== undefined) {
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
	 * Whether resume would already restore this selection from a saved entry.
	 * The level in effect can come from a retry-fallback hop or an unsaved
	 * default instead, in which case {@link resolveSessionThinking} reports a
	 * different (or no) saved selection and an explicit pick of the same level
	 * still needs its own receipt.
	 */
	#hasSavedThinkingSelection(
		thinkingLevel: ThinkingLevel | undefined,
		configured: ConfiguredThinkingLevel | undefined,
	): boolean {
		const resolved = resolveSessionThinking(this.#host.sessionManager.getBranchView());
		const recordedLevel = thinkingLevel ?? ThinkingLevel.Inherit;
		return (
			resolved.hasSavedThinkingEntry &&
			resolved.thinkingLevel === recordedLevel &&
			resolved.configuredThinkingLevel === (configured ?? recordedLevel)
		);
	}

	#recordThinkingLevel(
		level: ThinkingLevel | undefined,
		configured: ConfiguredThinkingLevel | undefined,
		retryFallback = false,
	): void {
		this.#host.sessionManager.appendThinkingLevelChange(level, configured, { retryFallback });
		// A fallback hop's entry is not a saved choice (see resolveSessionThinking), so
		// the restored selector still owns the next durable model-only switch.
		if (!retryFallback) this.#restoredSelectorPending = false;
	}

	/**
	 * Set the thinking level. `auto` enables per-turn classification. Entering
	 * auto writes its provisional level plus `configured: "auto"` immediately,
	 * giving external readers an authoritative selection receipt before the next
	 * user turn. Later classifications persist only changed concrete resolutions.
	 * `recordUnchanged` marks an explicit pick: it writes that receipt even when
	 * the level is already in effect, unless a saved entry already restores the
	 * same selection on resume.
	 */
	setThinkingLevel(
		level: ConfiguredThinkingLevel | undefined,
		persist: boolean = false,
		options?: { retryFallback?: boolean; recordUnchanged?: boolean },
	): void {
		if (level === AUTO_THINKING) {
			const provisional = clampThinkingLevelToCeiling(
				this.#model,
				resolveProvisionalAutoLevel(this.#model),
				this.thinkingLevelCeilingFor(this.#model),
			);
			const wasAuto = this.#autoThinking;
			const previousLevel = this.#thinkingLevel;
			this.#autoThinking = true;
			this.#autoThinkingFromRetryFallback = options?.retryFallback === true;
			this.#autoResolvedLevel = undefined;
			this.#thinkingLevel = provisional;
			if (!wasAuto) {
				this.#host.clearInheritedProviderPromptCacheKey();
			}
			this.#applyThinkingLevelToAgent(provisional);
			if (persist) {
				cfgDefaultThinkingLevel.set(this.#host.settings, AUTO_THINKING);
			}
			const isChanging = !wasAuto || previousLevel !== provisional;
			if (
				isChanging ||
				(options?.recordUnchanged === true && !this.#hasSavedThinkingSelection(provisional, AUTO_THINKING))
			) {
				this.#recordThinkingLevel(provisional, AUTO_THINKING, options?.retryFallback);
			}
			if (isChanging) {
				this.#host.emit({ type: "thinking_level_changed", thinkingLevel: provisional, configured: AUTO_THINKING });
			}
			return;
		}

		const wasAuto = this.#autoThinking;
		this.#autoThinking = false;
		this.#autoThinkingFromRetryFallback = false;
		this.#autoResolvedLevel = undefined;
		const model = this.#model;
		const ceiling = this.thinkingLevelCeilingFor(model);
		const resolved = resolveThinkingLevelForModel(model, clampThinkingLevelToCeiling(model, level, ceiling));
		const effectiveLevel =
			resolved === ThinkingLevel.Off ? resolved : clampThinkingLevelToCeiling(model, resolved, ceiling);
		// Leaving auto must persist even when the resolved effort is unchanged (e.g.
		// auto resolved to medium, then the user pins medium): otherwise the latest
		// session entry keeps `configured: "auto"` and resume re-enables auto.
		const isChanging = wasAuto || effectiveLevel !== this.#thinkingLevel;

		this.#thinkingLevel = effectiveLevel;
		this.#applyThinkingLevelToAgent(effectiveLevel);

		if (isChanging) {
			this.#host.clearInheritedProviderPromptCacheKey();
		}
		if (
			isChanging ||
			(options?.recordUnchanged === true && !this.#hasSavedThinkingSelection(effectiveLevel, effectiveLevel))
		) {
			this.#recordThinkingLevel(effectiveLevel, effectiveLevel, options?.retryFallback);
		}
		if (isChanging) {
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
	 * `fallback` (the new model's own default) applies only when no level is set.
	 */
	#reapplyThinkingLevel(fallback?: ThinkingLevel, recordUnchanged = false): void {
		this.setThinkingLevel(
			this.#autoThinking ? AUTO_THINKING : automaticThinkingLevel(this.#model, this.#thinkingLevel ?? fallback),
			false,
			recordUnchanged ? { recordUnchanged } : undefined,
		);
	}

	/** All selectable effort selectors for the active model, in cycle order. */
	getAvailableEffortSelectors(): ConfiguredThinkingLevel[] {
		if (!this.#model?.reasoning) return [];
		const efforts = this.getAvailableThinkingLevels();
		const ceiling = this.thinkingLevelCeilingFor(this.#model);
		const selectable =
			ceiling === undefined
				? efforts
				: efforts.filter(level => THINKING_EFFORTS.indexOf(level) <= THINKING_EFFORTS.indexOf(ceiling));
		return [ThinkingLevel.Off, AUTO_THINKING, ...selectable];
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
			this.#recordThinkingLevel(effort, AUTO_THINKING, this.#autoThinkingFromRetryFallback);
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
		const family = this.#model ? serviceTierFamily(this.#model) : undefined;
		const tier = family ? this.#serviceTierByFamily[family] : undefined;
		return tier === "priority" || tier === "ultrafast";
	}

	/** True when the active model's OpenAI family is set to `ultrafast`. */
	isUltrafastModeEnabled(): boolean {
		const model = this.#model;
		return (
			model !== undefined &&
			serviceTierFamily(model) === "openai" &&
			this.#serviceTierByFamily.openai === "ultrafast"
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
		if (!model || !this.#realizedFastTier(model, this.#serviceTierByFamily)) return false;
		const family = serviceTierFamily(model);
		if (family && this.#withheldTierFamilies.has(family)) return false;
		return (
			model.provider !== "anthropic" || !isAnthropicFastModeFallbackDisabled(this.#host.providerSessionState, model)
		);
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
	 * Returns `false` when the model has no service-tier family, or when it is an
	 * OpenAI-family model that cannot take `priority` (a Codex model whose
	 * discovered tier list omits it), so callers can report that fast mode is
	 * unavailable instead of claiming success.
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
		if (family === "openai" && !shouldSendServiceTier("priority", model)) return false;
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
		if (!model || serviceTierFamily(model) !== "openai") return false;
		const realizesUltrafast = shouldSendServiceTier("ultrafast", model);
		if (!realizesUltrafast && !realizesPriorityServiceTier("priority", model)) return false;
		this.#rearmServiceTier(model, realizesUltrafast ? "ultrafast" : "priority");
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
