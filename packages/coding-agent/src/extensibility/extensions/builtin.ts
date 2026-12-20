import type { Model } from "@oh-my-pi/pi-ai";
import { installAntigravityHooks, registerAntigravityProvider } from "../../antigravity";
import { provider } from "../../antigravity/cli";
import { api } from "../../antigravity/stream";
import type { ModelRegistry } from "../../config/model-registry";
import { modelSelectorProviderHint, resolveConfiguredModelPatterns } from "../../config/model-resolver";
import { MAX_THINKING_SUFFIX_OPTIONS, splitThinkingSuffix } from "../../config/model-selector";
import { cfgDisabledProviders } from "../../config/model-settings";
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
	if (providerId !== provider || registry.getDiscoveryProviderId(provider)) return;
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
): void {
	if (cfgDisabledProviders.get(settings).includes(provider)) return;
	const namesProvider = (selector: string) => modelSelectorProviderHint(selector) === provider;
	if (
		selectedProvider === provider ||
		registry.authStorage.credentials.hasOAuth(provider) ||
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

/** A cold UI defers general discovery until after the first frame. */
export async function resolveBuiltinStartupModel(
	registry: ModelRegistry,
	selected: Model | undefined,
	defaultProvider: string | undefined,
): Promise<Model | undefined> {
	if ((selected?.provider ?? defaultProvider) !== provider || !registry.getDiscoveryProviderId(provider)) {
		return selected;
	}
	if (selected) {
		// A previous catalog can still supply a chat row carrying the image runner's API.
		if (selected.api !== "antigravity-acp" || selected.kind === "image" || selected.baseUrl !== "local://agy-cli")
			return selected;
		const current = registry.find(provider, selected.id);
		return current?.api === api ? current : { ...selected, api };
	}
	await registry.refreshDiscoverableProviders([provider], "online-if-uncached");
	return undefined;
}

/** A model switch or side request can be the first use, after the runner was initialized. */
export function createBuiltinHookLoader(result: LoadExtensionsResult, cwd: string, eventBus: EventBus) {
	let pending: Promise<void> | undefined;
	let loaded = false;
	return (providerId: string | undefined, runner?: ExtensionRunner) => {
		if (providerId !== provider || loaded) return;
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
