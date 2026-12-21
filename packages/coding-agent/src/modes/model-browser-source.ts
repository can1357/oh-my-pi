import { type Model, resolveModelServiceTier, type ServiceTier, shouldSendServiceTier } from "@oh-my-pi/pi-ai";
import { findActiveModelPreset, getModelPresetNames, sessionModelPresetInEffect } from "../config/model-presets";
import { resolveModelRoleValue, rolePriorityDefaults } from "../config/model-resolver";
import { getKnownRoleIds, getRoleInfo } from "../config/model-roles";
import type { Settings } from "../config/settings";
import { describeModelCompactionPoint } from "../session/model-compaction-threshold";
import {
	cfgCycleOrder,
	cfgDisabledProviders,
	cfgModelProviderOrder,
	cfgModelRoleStorage,
} from "../config/model-settings";
import { cfgDefaultThinkingLevel, cfgRetryFallbackChains, cfgTiers } from "../session/settings";
import { getPerCallModelAdvertisement } from "../task/model-approval";
import {
	cfgTaskMaxEffort,
	cfgTaskMaxEffortByModel,
	cfgTaskPerCallModelAllow,
	perCallModelEnabled,
	taskEffortCeiling,
} from "../task/settings";
import { effortCeilingFor } from "../thinking/levels";
import type { ModelHubSource } from "./view-model/overlays/model-hub";

/**
 * Supply live model-overlay preferences and runtime resolution from the host.
 * @param settings - Settings backing preferences, roles, and model perf
 * @param sessionServiceTier - The live session's effective tier for a model
 *   (`/fast`, `/ultrafast`, `/slow`, resumed tiers). Omit only where no session
 *   exists; the configured `tier.*` settings stand in then.
 */
export function createModelBrowserSource(
	settings: Settings,
	sessionServiceTier?: (model: Model) => ServiceTier | undefined,
): ModelHubSource {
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
		getRoleInfo: role => getRoleInfo(role, settings),
		defaultRoleChain: role => rolePriorityDefaults(role),
		resolveRoleValue: (value, models, roleLookup) => resolveModelRoleValue(value, models, { settings, roleLookup }),
		getModelPresets: () => ({ names: getModelPresetNames(settings), active: findActiveModelPreset(settings) }),
		compactionPointFor: model => describeModelCompactionPoint(settings, model),
		// Grants come from the operator's layers: project settings can only narrow them.
		taskModels: {
			get perCallModel() {
				return perCallModelEnabled(settings, "task")
					? "on"
					: perCallModelEnabled(settings, "eval")
						? "eval"
						: "off";
			},
			get allow() {
				return cfgTaskPerCallModelAllow.get(settings.grantAuthority());
			},
			get liveAllow() {
				return cfgTaskPerCallModelAllow.get(settings);
			},
			get allowShadowedBy() {
				// Runtime and `--config` layers rank above project and Global, so the live provenance names them.
				const provenance = settings.getProvenance(cfgTaskPerCallModelAllow);
				return provenance === "overlay" || provenance === "runtime" ? provenance : undefined;
			},
			get maxEffortByModel() {
				return cfgTaskMaxEffortByModel.get(settings);
			},
			capShadowedBy: key => {
				// Dispatch matches keys case-insensitively, so any spelling of `key` set above Global can win.
				const needle = key.toLowerCase();
				for (const candidate of Object.keys(cfgTaskMaxEffortByModel.get(settings))) {
					if (candidate.toLowerCase() !== needle) continue;
					const provenance = settings.getEntryProvenance(cfgTaskMaxEffortByModel, candidate);
					if (provenance === "project" || provenance === "overlay" || provenance === "runtime") return provenance;
				}
				return undefined;
			},
			get maxEffort() {
				return cfgTaskMaxEffort.get(settings);
			},
			effortCeiling: model => effortCeilingFor(taskEffortCeiling(settings), model),
			grantingRoles: registry => getPerCallModelAdvertisement(settings, undefined, registry).roles,
		},
	};
}
