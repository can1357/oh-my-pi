import { getCustomApi, type Model } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import { installAntigravityHooks, registerAntigravityProvider } from "../../antigravity";
import { importLegacyAccounts } from "../../antigravity/accounts";
import { imageModel } from "../../antigravity/catalog";
import { provider } from "../../antigravity/cli";
import { api } from "../../antigravity/stream";
import type { ModelRegistry } from "../../config/model-registry";
import { modelSelectorProviderHint, resolveConfiguredModelPatterns } from "../../config/model-resolver";
import { MAX_THINKING_SUFFIX_OPTIONS, splitThinkingSuffix } from "../../config/model-selector";
import { cfgDisabledProviders, cfgEnabledModels } from "../../config/model-settings";
import type { Settings } from "../../config/settings";
import type { EventBus } from "../../utils/event-bus";
import { loadExtensionFromFactory } from "./loader";
import type { ExtensionRunner } from "./runner";
import type { LoadExtensionsResult } from "./types";

export const builtinProviderSource = `<builtin:${provider}>`;

export async function registerCliProviders(
	registry: ModelRegistry,
	{ extensions, runtime }: Pick<LoadExtensionsResult, "extensions" | "runtime">,
	strategy: "online" | "online-if-uncached" | false,
	pattern?: string,
): Promise<void> {
	const sources = extensions.map(extension => extension.path);
	registry.syncExtensionSources(sources);
	registry.clearSourceRegistrations(new Set(sources));
	const pending = runtime.pendingProviderRegistrations;
	for (const { name, config, sourceId } of pending) registry.registerProvider(name, config, sourceId);
	runtime.pendingProviderRegistrations = [];

	const builtin = !pending.some(entry => entry.name === provider);
	const filter = pattern?.toLowerCase();
	const discover =
		builtin &&
		strategy !== false &&
		(filter === provider ||
			filter?.startsWith(`${provider}/`) ||
			(registry.authStorage.credentials.hasOAuth(provider) &&
				(!filter || !registry.getProviderModels(filter).length)));
	// Register after discovery on a cold CLI so login and usage still have the provider without launching agy.
	if (discover) ensureBuiltinProvider(registry, provider);
	if (strategy) await registry.refreshRuntimeProviders(strategy);
	if (builtin && !discover) ensureBuiltinProvider(registry, provider);
}

/** The registry can be shared by a session, its children and the login picker. */
export function ensureBuiltinProvider(registry: ModelRegistry, providerId: string): void {
	if (providerId !== provider || registry.getDiscoveryProviderId(provider) || registry.hasProvider(provider)) return;
	void importLegacyAccounts(registry.authStorage).catch(error => {
		logger.warn("Could not import legacy Antigravity accounts", { error: String(error) });
	});
	registerAntigravityProvider({
		registerProvider: (name, config) => registry.registerProvider(name, config, builtinProviderSource),
	});
}

/** Cold selectors need the catalog before the SDK can resolve the selected model. */
export function registerSessionBuiltinProviders(
	registry: ModelRegistry,
	settings: Settings,
	selectedProvider: string | undefined,
	patterns: string | string[] | undefined,
	restore: readonly string[],
	parentFallback: string | undefined,
	registrations: LoadExtensionsResult["runtime"]["pendingProviderRegistrations"],
): void {
	if (cfgDisabledProviders.get(settings).includes(provider) || registrations.some(entry => entry.name === provider))
		return;
	const namesProvider = (selector: string) => modelSelectorProviderHint(selector) === provider;
	if (
		selectedProvider === provider ||
		registry.authStorage.credentials.hasOAuth(provider) ||
		Object.values(settings.getModelRoles()).some(role =>
			resolveConfiguredModelPatterns(role, settings).some(namesProvider),
		) ||
		restore.some(namesProvider) ||
		(parentFallback && namesProvider(parentFallback)) ||
		resolveConfiguredModelPatterns(patterns, settings).some(selector => {
			if (namesProvider(selector)) return true;
			// --model also accepts bare role names with an optional thinking suffix.
			if (selector.includes("/")) return false;
			const { base } = splitThinkingSuffix(selector, -1, MAX_THINKING_SUFFIX_OPTIONS);
			const role = settings.getModelRole(base);
			return role && resolveConfiguredModelPatterns(role, settings).some(namesProvider);
		})
	) {
		ensureBuiltinProvider(registry, provider);
	}
}

/** Only a skipped, higher-priority default can justify discovery before the first UI frame. */
export function pendingBuiltinDefault(registry: ModelRegistry, settings: Settings, matchedIndex: number | undefined) {
	if (
		matchedIndex === 0 ||
		!registry.getDiscoveryProviderId(provider) ||
		cfgDisabledProviders.get(settings).includes(provider)
	)
		return;
	const scope = cfgEnabledModels.get(settings);
	if (
		scope.length &&
		scope.every(selector => {
			const hint = modelSelectorProviderHint(selector);
			return hint && hint !== provider;
		})
	)
		return;
	const patterns = resolveConfiguredModelPatterns(settings.getModelRole("default"), settings);
	for (let i = 0; i < (matchedIndex ?? patterns.length); i++) {
		if (modelSelectorProviderHint(patterns[i]!) === provider)
			return registry.refreshDiscoverableProviders([provider], "online-if-uncached");
	}
}

/** A previously bundled chat row can still carry the image runner's API. */
export function bindBuiltinChatModel(registry: ModelRegistry, selected: Model): Model {
	if (
		selected.provider !== provider ||
		selected.api !== "antigravity-acp" ||
		selected.kind === "image" ||
		selected.baseUrl !== "local://agy-cli" ||
		!registry.getDiscoveryProviderId(provider) ||
		!registry.find(provider, imageModel) ||
		getCustomApi(api)?.sourceId !== builtinProviderSource
	)
		return selected;
	const current = registry.find(provider, selected.id);
	return current?.api === api ? current : { ...selected, api };
}

/** A model switch or side request can be the first use, after the runner was initialized. */
export function createBuiltinHookLoader(result: LoadExtensionsResult, cwd: string, eventBus: EventBus) {
	let pending: Promise<void> | undefined;
	let loaded = false;
	return (model: Model | undefined, runner?: ExtensionRunner) => {
		if (
			loaded ||
			model?.provider !== provider ||
			model.api !== api ||
			getCustomApi(api)?.sourceId !== builtinProviderSource
		)
			return;
		return (pending ??= loadExtensionFromFactory(
			installAntigravityHooks,
			cwd,
			eventBus,
			result.runtime,
			builtinProviderSource,
		).then(async extension => {
			if (runner) await runner.addExtensions([extension]);
			else result.extensions.push(extension);
			loaded = true;
		}));
	};
}
