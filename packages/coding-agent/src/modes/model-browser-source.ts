import { type Model, resolveModelServiceTier, type ServiceTier, shouldSendServiceTier } from "@oh-my-pi/pi-ai";
import { findActiveModelPreset, getModelPresetNames, sessionModelPresetInEffect } from "../config/model-presets";
import { resolveModelRoleValue, rolePriorityDefaults } from "../config/model-resolver";
import { isCustomMediaRole, type MediaRoleRegistry } from "../config/media-roles";
import { getCustomRoleInfo, getKnownRoleIds, getRoleInfo, isMediaJobRole } from "../config/model-roles";
import type { Settings } from "../config/settings";
import { describeModelCompactionPoint } from "../session/model-compaction-threshold";
import {
	cfgCycleOrder,
	cfgDisabledProviders,
	cfgModelProviderOrder,
	cfgModelRoleStorage,
} from "../config/model-settings";
import { cfgDefaultThinkingLevel, cfgRetryFallbackChains, cfgTiers } from "../session/settings";
import type { ModelHubSource } from "./view-model/overlays/model-hub";

/**
 * Supply live model-overlay preferences and runtime resolution from the host.
 * @param settings - Settings backing preferences, roles, and model perf
 * @param sessionServiceTier - The live session's effective tier for a model
 *   (`/fast`, `/ultrafast`, `/slow`, resumed tiers). Omit only where no session
 *   exists; the configured `tier.*` settings stand in then.
 * @param registry - Catalog that tells a media role apart from a custom chat role of the same name. Omit only where
 *   no role is shown.
 */
export function createModelBrowserSource(
	settings: Settings,
	sessionServiceTier?: (model: Model) => ServiceTier | undefined,
	registry?: MediaRoleRegistry,
): ModelHubSource {
	let customRoles: { revision: number; catalog: Model[]; roles: Map<string, boolean> } | undefined;
	const isCustom = (role: string): boolean => {
		if (!registry || !isMediaJobRole(role)) return false;
		const { revision } = settings;
		const catalog = registry.getAll("all");
		if (customRoles?.revision !== revision || customRoles.catalog !== catalog) {
			customRoles = { revision, catalog, roles: new Map() };
		}
		let custom = customRoles.roles.get(role);
		if (custom === undefined) customRoles.roles.set(role, (custom = isCustomMediaRole(role, settings, registry)));
		return custom;
	};
	return {
		get revision() {
			return settings.revision;
		},
		preferences: settings,
		get defaultThinkingLevel() {
			return cfgDefaultThinkingLevel.get(settings);
		},
		get modelProviderOrder() {
			return cfgModelProviderOrder.get(settings);
		},
		get knownRoleIds() {
			return getKnownRoleIds(settings);
		},
		get mruOrder() {
			return settings.getStorage()?.getModelUsageOrder() ?? [];
		},
		get modelPerf() {
			return settings.getStorage()?.getModelPerf() ?? new Map();
		},
		serviceTierFor: model => {
			const tier = sessionServiceTier
				? sessionServiceTier(model)
				: resolveModelServiceTier(cfgTiers.get(settings), model);
			// Label only a tier the request carries as `service_tier`: that is what the
			// provider echoes back as the served tier, which keys the perf row.
			return shouldSendServiceTier(tier, model) ? tier : undefined;
		},
		get disabledProviders() {
			return cfgDisabledProviders.get(settings);
		},
		get fallbackChains() {
			return cfgRetryFallbackChains.get(settings);
		},
		get modelRoleStorage() {
			// A session on a preset keeps role edits to itself (no persisted scope to pick).
			const storage = cfgModelRoleStorage.get(settings);
			return storage === "session" || sessionModelPresetInEffect(settings) ? "session" : storage;
		},
		get cycleOrder() {
			return cfgCycleOrder.get(settings);
		},
		getModelRole: role => settings.getModelRole(role),
		getProjectModelRole: role => settings.getProjectModelRole(role),
		getGlobalModelRole: role => settings.getGlobalModelRole(role),
		getModelRoleSource: role => settings.getModelRoleSource(role),
		getRoleInfo: role => (isCustom(role) ? getCustomRoleInfo(role, settings) : getRoleInfo(role, settings)),
		defaultRoleChain: role => rolePriorityDefaults(role),
		resolveRoleValue: (value, models, roleLookup) => resolveModelRoleValue(value, models, { settings, roleLookup }),
		getModelPresets: () => ({ names: getModelPresetNames(settings), active: findActiveModelPreset(settings) }),
		compactionPointFor: model => describeModelCompactionPoint(settings, model),
	};
}
