import { installAntigravityHooks, registerAntigravityProvider } from "../../antigravity";
import { provider } from "../../antigravity/cli";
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

/** One-shot CLI commands discover providers without binding any session hooks. */
export async function addBuiltinExtensions(
	result: Pick<LoadExtensionsResult, "extensions" | "runtime">,
	cwd: string,
	eventBus: EventBus,
) {
	if (
		result.extensions.some(extension => extension.path === builtinProviderSource) ||
		result.runtime.pendingProviderRegistrations.some(entry => entry.name === provider)
	)
		return;
	result.extensions.push(
		await loadExtensionFromFactory(registerAntigravityProvider, cwd, eventBus, result.runtime, builtinProviderSource),
	);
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
