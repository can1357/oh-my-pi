import { SETTING_TABS, type SettingsDisplayEntry, type SettingsHost } from "./settings-defs";
import { isSettingsInitialized, Settings, settings } from "./settings";
import { orderedSettings } from "./all-settings";
import { type AnySetting, lookup } from "./registry";
import { cfgPlanAutosave, cfgPlanEnabled } from "../plan-mode/settings";
import {
	cfgDefaultThinkingLevel,
	cfgRetryUsageAwareFallback,
	normalizeProviderMaxInFlightRequests,
	validateProviderMaxInFlightRequests,
} from "../session/settings";
import { cfgAutolearnEnabled } from "../autolearn/settings";
import { cfgMemoryBackend } from "../memory-backend/settings";
import { cfgCogneeApiKey, cfgCogneeApiUrl, cfgCogneeDataset, cfgCogneeScoping } from "../cognee/settings";
import { cfgComposerPredictions, cfgDisplayUsageEnabled, cfgTuiVimMode, usageItems } from "../modes/settings";
import { showsUsage } from "../modes/view-model/overlays/usage-row";
import { cfgAdvisorEnabled } from "../advisor/settings";
import { cfgContextFilesExtra } from "../session/context-settings";
import { cfgTaskPerCallModelAllow } from "../task/settings";
import { cfgToolsRestrictedFolders } from "../tools/settings";
import { cfgAuthUnpausedProviders } from "./model-settings";
import { cfgSpotlightExperimentEnabled } from "../spotlight/settings";
import { cfgLspLocalBinaries, cfgLspProjectConfig, cfgLspWorkspaceDiagnostics } from "../lsp/settings";
import { nativeRendering } from "@oh-my-pi/pi-tui";
import { terminalCapabilities } from "@oh-my-pi/pi-tui/driver/session";

/** Condition over the global settings; hidden (false) until they are initialized. */
function whenSettings(test: (settings: Settings) => boolean): () => boolean {
	return () => isSettingsInitialized() && test(Settings.instance);
}

const CONDITIONS: Record<string, () => boolean> = {
	macOS: () => process.platform === "darwin",
	hasImageProtocol: () => terminalCapabilities().images !== null,
	nativeRendering: () => nativeRendering(),
	advisorEnabled: whenSettings(s => cfgAdvisorEnabled.get(s) === true),
	vimModeEnabled: whenSettings(s => cfgTuiVimMode.get(s) === true),
	composerPredictionsEnabled: whenSettings(s => cfgComposerPredictions.get(s) === true),
	usageLinesShown: whenSettings(s => cfgDisplayUsageEnabled.get(s) === true),
	requestUsageShown: whenSettings(s => showsUsage(usageItems(s), "request")),
	hindsightActive: whenSettings(s => cfgMemoryBackend.get(s) === "hindsight"),
	mnemopiActive: whenSettings(s => cfgMemoryBackend.get(s) === "mnemopi"),
	cogneeActive: whenSettings(
		s => cfgMemoryBackend.get(s) === "cognee" && cfgMemoryBackend.get(s.grantAuthority()) === "cognee",
	),
	cogneeApiUrlActive: whenSettings(
		s =>
			cfgMemoryBackend.get(s) === "cognee" &&
			cfgMemoryBackend.get(s.grantAuthority()) === "cognee" &&
			cfgCogneeApiUrl.provenance(s) !== "project",
	),
	cogneeApiKeyActive: whenSettings(
		s =>
			cfgMemoryBackend.get(s) === "cognee" &&
			cfgMemoryBackend.get(s.grantAuthority()) === "cognee" &&
			cfgCogneeApiKey.provenance(s) !== "project",
	),
	cogneeDatasetActive: whenSettings(
		s =>
			cfgMemoryBackend.get(s) === "cognee" &&
			cfgMemoryBackend.get(s.grantAuthority()) === "cognee" &&
			cfgCogneeDataset.provenance(s) !== "project",
	),
	cogneeScopingActive: whenSettings(
		s =>
			cfgMemoryBackend.get(s) === "cognee" &&
			cfgMemoryBackend.get(s.grantAuthority()) === "cognee" &&
			cfgCogneeScoping.provenance(s) !== "project",
	),
	autolearnActive: whenSettings(s => cfgAutolearnEnabled.get(s) === true),
	autoThinkingActive: whenSettings(s => cfgDefaultThinkingLevel.get(s) === "auto"),
	usageAwareFallbackEnabled: whenSettings(s => cfgRetryUsageAwareFallback.get(s) === true),
	planModeEnabled: whenSettings(s => cfgPlanEnabled.get(s)),
	planAutosaveEnabled: whenSettings(s => cfgPlanEnabled.get(s) && cfgPlanAutosave.get(s)),
	// These editors write the global layer; hide them so a project-supplied list is never promoted to global.
	contextFilesExtraNotProject: whenSettings(s => cfgContextFilesExtra.provenance(s) !== "project"),
	restrictedFoldersNotProject: whenSettings(s => cfgToolsRestrictedFolders.provenance(s) !== "project"),
	perCallModelAllowNotProject: whenSettings(s => cfgTaskPerCallModelAllow.provenance(s) !== "project"),
	unpausedProvidersNotProject: whenSettings(s => cfgAuthUnpausedProviders.provenance(s) !== "project"),
	lspProjectConfigNotProject: whenSettings(s => cfgLspProjectConfig.provenance(s) !== "project"),
	lspLocalBinariesNotProject: whenSettings(s => cfgLspLocalBinaries.provenance(s) !== "project"),
	lspWorkspaceDiagnosticsNotProject: whenSettings(s => cfgLspWorkspaceDiagnostics.provenance(s) !== "project"),
	// Off, nothing calls Spotlight, so the panel does not show it as a choice either.
	spotlightEnabled: whenSettings(s => cfgSpotlightExperimentEnabled.get(s)),
};

/** Resolves a {@link SubmenuOption.condition} name; an unknown name holds. */
function optionCondition(name: string): boolean {
	return CONDITIONS[name]?.() ?? true;
}

/** Description suffix telling the panel user that an environment variable is in play. */
function envNote(setting: AnySetting): string {
	if (!setting.envName || setting.envValue() === undefined) return "";
	return setting.envFallback
		? ` Unset, it falls back to $${setting.envName}.`
		: ` $${setting.envName} overrides this setting while it is set.`;
}

/**
 * Adapt the application schema and settings store to the terminal overlay. The panel shows and
 * edits the value of the settings layers, never an environment-supplied one (so an env credential
 * is never pre-filled or written to config); descriptions note an active environment variable.
 */
export function createSettingsHost(): SettingsHost {
	const entries: SettingsDisplayEntry[] = [];
	for (const tab of SETTING_TABS) {
		for (const setting of orderedSettings()) {
			const ui = setting.ui;
			if (ui?.tab !== tab) continue;
			const note = envNote(setting);
			entries.push({
				path: setting.id,
				type: setting.type,
				defaultValue: setting.default,
				ui: note ? { ...ui, description: `${ui.description}${note}` } : ui,
				enumValues: setting.enumValues,
				credential: setting.isCredential,
				condition: ui.condition ? CONDITIONS[ui.condition] : undefined,
				optionCondition,
			});
		}
	}
	const resolve = (path: string): AnySetting => {
		const setting = lookup(path);
		if (!setting) throw new Error(`Unknown setting: ${path}`);
		return setting;
	};
	return {
		entries,
		get: path => lookup(path)?.layered(settings),
		set: (path, value) => resolve(path).set(settings, value),
		unset: path => resolve(path).unset(settings),
		normalizeProviderLimits: normalizeProviderMaxInFlightRequests,
		validateProviderLimits: validateProviderMaxInFlightRequests,
	};
}
