/**
 * The check the auth broker and gateway run on an extension's provider before they register any of it. They keep
 * credentials for other hosts, so a provider that would later break the catalog must not stop them. Sessions do not
 * run it.
 */
import { isBuiltinApi } from "@oh-my-pi/pi-ai/api-registry";
import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { withRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { getBundledModelSlice } from "@oh-my-pi/pi-catalog/models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import {
	buildCustomModelOverlay,
	type CustomModelDefinitionLike,
	type CustomModelOverlay,
	finalizeCustomModel,
	replaceModelDefinition,
} from "./custom-models";
import { type ProviderConfigInput, ruleDirectives } from "./model-registry";
import { type ProviderValidationModel, validateProviderConfiguration } from "./models-config";
import { resolveProviderApi, resolveProviderEndpointType } from "./provider-endpoint-type";

/** What a provider's accepted registrations leave in force for the next one from the same extension. */
interface DeclaredProvider {
	sourceId: string;
	rules: Readonly<Record<string, unknown>> | undefined;
	overlays: readonly CustomModelOverlay[];
}

/**
 * Checks one registration and remembers it when it passes. Returns whether it takes the provider over from another
 * extension.
 *
 * @throws When the config is invalid or one of the provider's models cannot be built. Nothing is registered then.
 */
export type ProviderCheck = (name: string, config: ProviderConfigInput, sourceId: string) => boolean;

/** A check for one run over the queued registrations, in their order. */
export function createProviderCheck(): ProviderCheck {
	const declared = new Map<string, DeclaredProvider>();
	return (name, config, sourceId) => {
		checkFields(name, config);
		const current = declared.get(name);
		const takeover = current !== undefined && current.sourceId !== sourceId;
		// A registration without models or rules keeps the earlier ones, unless another extension takes over.
		const previous = takeover ? undefined : current;
		const rules = ruleDirectives(name, config);
		const overlays = declaredModelOverlays(name, config);
		const next: DeclaredProvider = {
			sourceId,
			rules: rules ?? previous?.rules,
			overlays: overlays.length > 0 ? overlays : (previous?.overlays ?? []),
		};
		if (rules || overlays.length > 0) checkModelsBuild(name, next, declared);
		declared.set(name, next);
		return takeover;
	};
}

/** Extensions may be untyped, so fields the catalog reads as strings are checked too. */
function checkFields(name: string, config: ProviderConfigInput): void {
	const provider = `Provider ${name}`;
	if (config.streamSimple) {
		if (!config.api) throw new Error(`${provider}: "api" is required when registering streamSimple.`);
		if (isBuiltinApi(config.api)) throw new Error(`${provider}: "${config.api}" is a built-in api.`);
	}
	validateProviderConfiguration(
		name,
		{
			baseUrl: config.baseUrl,
			headers: config.headers,
			apiKey: config.apiKey,
			api: config.api,
			type: config.type,
			oauthConfigured: Boolean(config.oauth),
			models: (config.models ?? []) as ProviderValidationModel[],
		},
		"runtime-register",
	);
	checkString(provider, "baseUrl", config.baseUrl || undefined);
	checkString(provider, "apiKey", config.apiKey ?? undefined);
	checkHeaders(provider, config.headers);
	for (const model of config.models || []) {
		const owner = `${provider}, model ${model.id}`;
		checkString(owner, "id", model.id);
		checkString(owner, "name", model.name ?? undefined);
		checkString(owner, "baseUrl", model.baseUrl || undefined);
		// The catalog reads a null selector as a name, unlike the null fields above.
		checkString(owner, "contextPromotionTarget", model.contextPromotionTarget);
		checkString(owner, "compactionModel", model.compactionModel);
		checkHeaders(owner, model.headers);
	}
}

function checkHeaders(owner: string, headers: Record<string, string> | undefined): void {
	for (const key in headers) checkString(owner, `headers.${key}`, headers[key]);
}

function checkString(owner: string, field: string, value: unknown): void {
	if (value !== undefined && typeof value !== "string") throw new Error(`${owner}: "${field}" must be a string`);
}

function declaredModelOverlays(name: string, config: ProviderConfigInput): CustomModelOverlay[] {
	// An empty value of any type declares none.
	if (!config.models?.length) return [];
	return config.models.map(model => {
		const overlay = buildCustomModelOverlay(
			name,
			config.baseUrl!,
			resolveProviderApi(config),
			config.headers,
			config.apiKey,
			config.authHeader,
			config.compat,
			undefined,
			config.remoteCompaction,
			model as CustomModelDefinitionLike,
			resolveProviderEndpointType(name, config),
		);
		if (!overlay) throw new Error(`Provider ${name}, model ${model.id}: no "api" specified.`);
		return overlay;
	});
}

/**
 * Builds every known model the registration affects, as the catalog will: the provider's bundled and declared models,
 * and the declared models of accepted providers whose endpoint type is this provider and so resolve its rules.
 */
function checkModelsBuild(
	name: string,
	{ rules, overlays }: DeclaredProvider,
	declared: ReadonlyMap<string, DeclaredProvider>,
): void {
	withRuntimeProviderRule(name, rules, () => {
		if (rules) {
			checkRulePrices(name);
			for (const [other, { overlays: dependents }] of declared) {
				if (other !== name && dependents[0]?.providerType === name) {
					buildDeclaredModels(dependents, getBundledModelSlice(other));
				}
			}
		}
		const bundled = getBundledModelSlice(name);
		const rows = rules ? bundled.map(model => buildModel(toModelSpec(model))) : bundled;
		// One registration's models share an endpoint type. The broker installs no rules, so apply that type's here.
		const type = overlays[0]?.providerType ?? name;
		if (type === name) buildDeclaredModels(overlays, rows);
		else withRuntimeProviderRule(type, declared.get(type)?.rules, () => buildDeclaredModels(overlays, rows));
	});
}

/**
 * Builds a free and a priced row under the provider's rule. Cached and discovered rows, which are not known yet,
 * resolve it too, and whether its price cards conflict can depend on the row's own price.
 */
function checkRulePrices(provider: string): void {
	for (const rate of [0, 1]) {
		buildModel({
			id: "rule-check",
			name: "rule-check",
			api: "openai-completions",
			provider,
			baseUrl: "",
			input: ["text"],
			cost: { input: rate, output: rate, cacheRead: rate, cacheWrite: rate },
			contextWindow: null,
			maxTokens: null,
		});
	}
}

function buildDeclaredModels(overlays: readonly CustomModelOverlay[], bundled: readonly Model<Api>[]): void {
	if (overlays.length === 0) return;
	const built = new Map(bundled.map(model => [model.id, model]));
	for (const overlay of overlays) {
		const existing = built.get(overlay.id) ?? finalizeCustomModel(overlay, { useDefaults: true });
		// Any definition can replace a row of its id: a bundled one, a repeated one, or one discovered later.
		built.set(overlay.id, replaceModelDefinition(existing, overlay));
	}
}
