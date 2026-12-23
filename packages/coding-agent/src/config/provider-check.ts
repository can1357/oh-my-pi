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
		if (rules || overlays.length > 0) checkModelsBuild(name, next);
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

/** Builds the provider's bundled and declared models under its rules, as the catalog will. */
function checkModelsBuild(name: string, { rules, overlays }: DeclaredProvider): void {
	withRuntimeProviderRule(name, rules, () => {
		const built = new Map<string, Model<Api>>();
		for (const model of getBundledModelSlice(name)) {
			built.set(model.id, rules ? buildModel(toModelSpec(model)) : model);
		}
		for (const overlay of overlays) {
			const existing = built.get(overlay.id) ?? finalizeCustomModel(overlay, { useDefaults: true });
			// Any definition can replace a row of its id: a bundled one, a repeated one, or one discovered later.
			built.set(overlay.id, replaceModelDefinition(existing, overlay));
		}
	});
}
