/**
 * Custom model/provider config file handle and validation.
 */

import type { FluentType } from "@oh-my-pi/omptype";
import type { Api, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { AXES } from "@oh-my-pi/pi-catalog/compat/axes";
import { type ModelKind, servedKinds } from "@oh-my-pi/pi-catalog/types";
import { isRecord, once, sanitizeText } from "@oh-my-pi/pi-utils";
import { ConfigFile } from "./config-file";
import type { ModelsConfig, ProviderAuthMode, ProviderDiscovery } from "./models-config-schema";
import {
	getModelsConfigSchema,
	getModelsConfigSchemaBundle,
	reasoningDisableModes,
	supportedInputModalities,
} from "./models-config-schema-bundle";
import { closestValue } from "./closest-value";
import {
	closestEndpointType,
	impliedEndpointType,
	PROVIDER_ENDPOINT_TYPES,
	resolveProviderApi,
} from "./provider-endpoint-type";

export type ProviderValidationMode = "models-config" | "runtime-register";

export interface ProviderValidationModel {
	id: string;
	api?: Api;
	kind?: ModelKind;
	contextWindow?: number;
	supportsTools?: boolean;
	maxTokens?: number;
}

export interface ProviderValidationConfig {
	name?: string;
	baseUrl?: string;
	headers?: Record<string, string>;
	apiKey?: string;
	api?: Api;
	type?: string;
	auth?: ProviderAuthMode;
	oauthConfigured?: boolean;
	discovery?: ProviderDiscovery;
	compat?: ModelSpec<Api>["compat"];
	remoteCompaction?: unknown;
	disableStrictTools?: boolean;
	guardrailIdentifier?: string;
	requestMetadata?: Record<string, string>;
	modelOverrides?: Record<string, { api?: Api; kind?: ModelKind }>;
	models: ProviderValidationModel[];
}

const KIND_LIST = new Intl.ListFormat("en", { type: "disjunction" });

/**
 * Drop the input modalities the catalog cannot honour and report each one.
 * A modality the catalog does not know (a `video` entry written against a
 * future-capable model) must not take the whole file down: the file loads
 * without it and the operator learns what was ignored. Non-string entries are
 * left alone so the schema still rejects a genuinely malformed list. The
 * accepted set is the catalog axis, the same list the schema enumerates.
 */
function normalizeModelInputModalities(
	model: Record<string, unknown>,
	owner: string,
	supportedModalities: ReadonlySet<string>,
	allowedLabel: string,
	report: (message: string) => void,
): void {
	const input = model.input;
	if (!Array.isArray(input)) return;
	const supported = input.filter(entry => typeof entry !== "string" || supportedModalities.has(entry)) as unknown[];
	if (supported.length === input.length) return;
	for (const entry of input) {
		if (typeof entry !== "string" || supportedModalities.has(entry)) continue;
		report(`${owner}: input modality "${entry}" is not supported yet (allowed: ${allowedLabel}) — ignoring`);
	}
	// An empty list would leave the model with no input modality at all: drop
	// the key so the catalog's own default applies.
	if (supported.length > 0) model.input = supported;
	else delete model.input;
}

/**
 * Replace a string-valued key outside its vocabulary with its closest value,
 * or drop it when nothing is close, and report either. Older or hand-written
 * files may carry a spelling the current release does not know (`type` and
 * `reasoningDisableMode` were unchecked before); this keeps the file loading
 * and its intent intact. Non-string values stay for the schema to reject.
 */
function coerceToVocabulary(
	record: Record<string, unknown>,
	key: string,
	owner: string,
	allowed: readonly string[],
	closest: (value: string) => string | undefined,
	report: (message: string) => void,
): void {
	const value = record[key];
	if (typeof value !== "string" || allowed.includes(value)) return;
	const mapped = closest(value);
	if (mapped !== undefined) {
		report(`${owner}: ${key} "${value}" is not a known value — using "${mapped}"`);
		record[key] = mapped;
		return;
	}
	report(`${owner}: ${key} "${value}" is not supported (allowed: ${allowed.join(", ")}) — ignoring`);
	delete record[key];
}

/** Apply {@link coerceToVocabulary} to `reasoningDisableMode` in a compat block and its `whenThinking` override. */
function normalizeCompat(compat: unknown, owner: string, report: (message: string) => void): void {
	if (!isRecord(compat)) return;
	const modes = reasoningDisableModes();
	const closestMode = (value: string) => closestValue(value, modes);
	coerceToVocabulary(compat, "reasoningDisableMode", `${owner} compat`, modes, closestMode, report);
	if (isRecord(compat.whenThinking)) {
		const owned = `${owner} compat.whenThinking`;
		coerceToVocabulary(compat.whenThinking, "reasoningDisableMode", owned, modes, closestMode, report);
	}
}

/**
 * Normalize a parsed models.yml before schema validation: values the catalog
 * cannot express (input modalities, issue #16342) are dropped, and unknown
 * endpoint types and reasoning disable modes map to their closest value, each
 * with a warning instead of failing the file.
 */
export function normalizeModelsConfig(value: unknown, report: (message: string) => void): unknown {
	if (!isRecord(value)) return value;
	const providers = value.providers;
	if (!isRecord(providers)) return value;
	const modalities = supportedInputModalities();
	const supportedModalities = new Set(modalities);
	const allowedLabel = modalities.join(", ");
	for (const providerName in providers) {
		const providerConfig = providers[providerName];
		if (!isRecord(providerConfig)) continue;
		const providerOwner = `provider "${providerName}"`;
		if (typeof providerConfig.name === "string") {
			const label = sanitizeText(providerConfig.name).replace(/\s+/g, " ").trim();
			if (label) providerConfig.name = label;
			else delete providerConfig.name;
		}
		coerceToVocabulary(providerConfig, "type", providerOwner, PROVIDER_ENDPOINT_TYPES, closestEndpointType, report);
		normalizeCompat(providerConfig.compat, providerOwner, report);
		const models = providerConfig.models;
		if (Array.isArray(models)) {
			for (const model of models) {
				if (!isRecord(model)) continue;
				const id = typeof model.id === "string" ? model.id : "<unnamed>";
				normalizeModelInputModalities(
					model,
					`provider "${providerName}", model "${id}"`,
					supportedModalities,
					allowedLabel,
					report,
				);
				normalizeCompat(model.compat, `provider "${providerName}", model "${id}"`, report);
			}
		}
		const overrides = providerConfig.modelOverrides;
		if (isRecord(overrides)) {
			for (const modelId in overrides) {
				const override = overrides[modelId];
				if (!isRecord(override)) continue;
				normalizeModelInputModalities(
					override,
					`provider "${providerName}", model override "${modelId}"`,
					supportedModalities,
					allowedLabel,
					report,
				);
				normalizeCompat(override.compat, `provider "${providerName}", model override "${modelId}"`, report);
			}
		}
	}
	return value;
}

export function validateProviderConfiguration(
	providerName: string,
	config: ProviderValidationConfig,
	mode: ProviderValidationMode,
): void {
	// The order main has always used, so a caller with several errors sees the same first one.
	validateEndpointType(providerName, config);
	if (config.models.length === 0) validateProviderHasSettings(providerName, config, mode);
	else validateDeclaredModelsRoute(providerName, config, mode);
	validateDiscoveryApi(providerName, config, mode);
	for (const modelDef of config.models) validateDeclaredModel(providerName, config, modelDef, mode);
	for (const [modelId, override] of Object.entries(config.modelOverrides ?? {})) {
		validateModelOverride(providerName, config, modelId, override);
	}
}

/** The checks on a provider's own fields: they hold whatever its declared models say. */
function validateProviderFields(providerName: string, config: ProviderValidationConfig, mode: ProviderValidationMode) {
	validateEndpointType(providerName, config);
	if (config.models.length === 0) validateProviderHasSettings(providerName, config, mode);
	validateDiscoveryApi(providerName, config, mode);
}

function validateEndpointType(providerName: string, config: ProviderValidationConfig) {
	if (config.type === undefined || !config.discovery) return;
	const implied = impliedEndpointType(config.discovery.type);
	if (implied !== undefined && implied !== config.type) {
		throw new Error(
			`Provider ${providerName}: "type: ${config.type}" conflicts with "discovery.type: ${config.discovery.type}", which implies type "${implied}". Remove "type" or set it to "${implied}".`,
		);
	}
}

/**
 * Whether a provider entry carries any routing-relevant setting besides its
 * display `name`: a label alone routes nothing. Validation, discovery and the
 * registry's configured-provider set all share this predicate, so a
 * label-only entry — also with empty `models`/`modelOverrides` or only dropped
 * models — passes validation yet never disables implicit local discovery.
 */
export function hasProviderRoutingSettings(config: {
	apiKey?: string;
	auth?: ProviderAuthMode;
	authHeader?: boolean;
	baseUrl?: string;
	compat?: unknown;
	disableStrictTools?: boolean;
	discovery?: ProviderDiscovery;
	guardrailIdentifier?: string;
	headers?: Record<string, string>;
	modelOverrides?: Record<string, unknown>;
	models?: readonly unknown[];
	requestMetadata?: Record<string, string>;
	remoteCompaction?: unknown;
	/** Present in the signature because entry literals carry it; the label itself is not a setting. */
	name?: string;
	transport?: unknown;
}): boolean {
	return Boolean(
		config.baseUrl ||
		config.headers ||
		config.compat ||
		config.apiKey ||
		config.auth === "none" ||
		config.authHeader !== undefined ||
		config.disableStrictTools ||
		config.guardrailIdentifier ||
		config.requestMetadata ||
		config.remoteCompaction ||
		config.transport !== undefined ||
		(config.modelOverrides && Object.keys(config.modelOverrides).length > 0) ||
		config.discovery ||
		(config.models && config.models.length > 0),
	);
}

function validateProviderHasSettings(
	providerName: string,
	config: ProviderValidationConfig,
	mode: ProviderValidationMode,
) {
	if (mode !== "models-config") return;
	// Validation sees neither `authHeader` nor `transport`, so an unnamed entry with only those still fails as before.
	if (!config.name && !hasProviderRoutingSettings(config)) {
		throw new Error(
			`Provider ${providerName}: must specify "name", "baseUrl", "headers", "apiKey", "auth: none", "compat", "disableStrictTools", "guardrailIdentifier", "requestMetadata", "remoteCompaction", "modelOverrides", "discovery", or "models"`,
		);
	}
}

function validateDiscoveryApi(providerName: string, config: ProviderValidationConfig, mode: ProviderValidationMode) {
	if (mode !== "models-config" || !config.discovery || config.discovery.type === "proxy") return;
	if (resolveProviderApi(config)) return;
	throw new Error(
		`Provider ${providerName}: "api" or "type" is required when discovery is enabled at provider level.`,
	);
}

/** What a provider must give its declared models before any of them can be served: an address and a key. */
function validateDeclaredModelsRoute(
	providerName: string,
	config: ProviderValidationConfig,
	mode: ProviderValidationMode,
) {
	if (!config.baseUrl) {
		throw new Error(`Provider ${providerName}: "baseUrl" is required when defining custom models.`);
	}
	const requiresAuth =
		mode === "runtime-register"
			? !config.apiKey && !config.oauthConfigured
			: !config.apiKey && (config.auth ?? "apiKey") !== "none" && (config.auth ?? "apiKey") !== "oauth";
	if (requiresAuth) {
		throw new Error(
			mode === "runtime-register"
				? `Provider ${providerName}: "apiKey" or "oauth" is required when defining models.`
				: `Provider ${providerName}: "apiKey" is required when defining custom models unless auth is "none" or "oauth".`,
		);
	}
}

// Runners dispatch on `api`, so an explicit `kind` must be one its api serves. An
// omitted `kind` follows the api.
function checkKind(providerName: string, subject: string, kind: ModelKind, api: Api) {
	const served = servedKinds(api);
	if (served === undefined || served.includes(kind)) return;
	throw new Error(
		`Provider ${providerName}, ${subject}: kind "${kind}" does not match api "${api}", which serves kind ${KIND_LIST.format(served.map(k => `"${k}"`))}.`,
	);
}

function validateDeclaredModel(
	providerName: string,
	config: ProviderValidationConfig,
	modelDef: ProviderValidationModel,
	mode: ProviderValidationMode,
) {
	const providerApi = resolveProviderApi(config);
	if (!providerApi && !modelDef.api) {
		throw new Error(
			mode === "runtime-register"
				? `Provider ${providerName}, model ${modelDef.id}: no "api" specified.`
				: `Provider ${providerName}, model ${modelDef.id}: no "api" specified. Set at provider or model level.`,
		);
	}
	if (!modelDef.id) {
		throw new Error(`Provider ${providerName}: model missing "id"`);
	}
	const api = modelDef.api ?? providerApi;
	if (modelDef.kind !== undefined && api !== undefined) {
		checkKind(providerName, `model ${modelDef.id}`, modelDef.kind, api);
	}
	if (mode === "models-config") {
		if (modelDef.contextWindow !== undefined && modelDef.contextWindow <= 0) {
			throw new Error(`Provider ${providerName}, model ${modelDef.id}: invalid contextWindow`);
		}
		if (modelDef.maxTokens !== undefined && modelDef.maxTokens <= 0) {
			throw new Error(`Provider ${providerName}, model ${modelDef.id}: invalid maxTokens`);
		}
	}
}

/** Matches `id` against a `modelOverrides` key whose `*` stands for any run of characters, `/` included. */
export function matchesModelOverrideKey(key: string, id: string): boolean {
	const parts = key.split("*");
	const head = parts[0];
	const tail = parts[parts.length - 1];
	if (id.length < head.length + tail.length || !id.startsWith(head) || !id.endsWith(tail)) return false;
	const end = id.length - tail.length;
	let pos = head.length;
	for (let i = 1; i < parts.length - 1; i++) {
		const at = id.indexOf(parts[i], pos);
		if (at < 0 || at + parts[i].length > end) return false;
		pos = at + parts[i].length;
	}
	return true;
}

// Only an api this file names is known here. Built-in, discovered, and `kind-apis`
// rows get their api later, so `applyModelOverride` checks their kind against it.
// An exact key layers over its matching wildcard keys, so the last of those to
// set `api` supplies it when the key itself does not.
function validateModelOverride(
	providerName: string,
	config: ProviderValidationConfig,
	modelId: string,
	override: { api?: Api; kind?: ModelKind },
) {
	if (override.kind === undefined) return;
	let api = override.api;
	if (api === undefined && !modelId.includes("*")) {
		for (const [key, layer] of Object.entries(config.modelOverrides ?? {})) {
			if (layer.api !== undefined && key.includes("*") && matchesModelOverrideKey(key, modelId)) api = layer.api;
		}
	}
	if (api === undefined) {
		const declared = config.models.find(model => model.id === modelId);
		if (declared) api = declared.api ?? resolveProviderApi(config);
	}
	if (api !== undefined) checkKind(providerName, `modelOverrides.${modelId}`, override.kind, api);
}

type ModelsConfigProvider = NonNullable<ModelsConfig["providers"]>[string];

/** Keep labels separate from routing and never retain the credentials in the display snapshot. */
export function configuredProviderNames(
	config: ModelsConfig | null | undefined,
): ReadonlyMap<string, string> | undefined {
	let names: Map<string, string> | undefined;
	for (const id in config?.providers) {
		const label = config.providers[id].name;
		if (label) (names ??= new Map()).set(id, label);
	}
	return names;
}

function providerValidationConfig(providerConfig: ModelsConfigProvider): ProviderValidationConfig {
	return {
		name: providerConfig.name,
		baseUrl: providerConfig.baseUrl,
		headers: providerConfig.headers,
		apiKey: providerConfig.apiKey,
		api: providerConfig.api as Api | undefined,
		type: providerConfig.type,
		auth: (providerConfig.auth ?? "apiKey") as ProviderAuthMode,
		discovery: providerConfig.discovery as ProviderDiscovery | undefined,
		compat: providerConfig.compat,
		remoteCompaction: providerConfig.remoteCompaction,
		disableStrictTools: providerConfig.disableStrictTools,
		guardrailIdentifier: providerConfig.guardrailIdentifier,
		requestMetadata: providerConfig.requestMetadata,
		modelOverrides: providerConfig.modelOverrides,
		models: (providerConfig.models ?? []) as ProviderValidationModel[],
	};
}

function validationError(check: () => void): string | undefined {
	try {
		check();
		return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/**
 * Drop each entry of a parsed models config that fails validation, in place,
 * and return one message per dropped entry. An entry is the smallest part an
 * error belongs to: one declared model, one model override, a provider's
 * declared models together when it gives them no address or key, and the
 * provider itself only when its own fields are invalid. A provider whose own
 * fields are valid keeps its `baseUrl`, key and headers, scoped as the entries
 * that remain scope them, and no other provider is touched, so an error never
 * moves a provider off the address its valid fields set.
 */
export function dropInvalidModelsConfigEntries(config: ModelsConfig): string[] {
	const dropped: string[] = [];
	const providers = config.providers ?? {};
	for (const providerName of Object.keys(providers)) {
		const providerConfig = providers[providerName];
		const fieldsError = validationError(() =>
			validateProviderFields(providerName, providerValidationConfig(providerConfig), "models-config"),
		);
		if (fieldsError) {
			dropped.push(`${fieldsError} The provider entry was skipped.`);
			delete providers[providerName];
			continue;
		}
		if (providerConfig.models && providerConfig.models.length > 0) {
			const routeError = validationError(() =>
				validateDeclaredModelsRoute(providerName, providerValidationConfig(providerConfig), "models-config"),
			);
			if (routeError) {
				dropped.push(`${routeError} Its declared models were skipped.`);
				providerConfig.models = [];
			} else {
				const validation = providerValidationConfig(providerConfig);
				providerConfig.models = providerConfig.models.filter(model => {
					const modelError = validationError(() =>
						validateDeclaredModel(providerName, validation, model as ProviderValidationModel, "models-config"),
					);
					if (modelError) dropped.push(`${modelError} The model was skipped.`);
					return modelError === undefined;
				});
			}
		}
		const overrides = providerConfig.modelOverrides;
		if (overrides) {
			const validation = providerValidationConfig(providerConfig);
			for (const modelId of Object.keys(overrides)) {
				const overrideError = validationError(() =>
					validateModelOverride(providerName, validation, modelId, overrides[modelId]),
				);
				if (!overrideError) continue;
				dropped.push(`${overrideError} The override was skipped.`);
				delete overrides[modelId];
			}
		}
		// An entry its dropped models leave with nothing to set is not configured at all.
		const remaining = providerValidationConfig(providerConfig);
		if (validationError(() => validateProviderFields(providerName, remaining, "models-config"))) {
			delete providers[providerName];
		}
	}
	return dropped;
}

function isObjectSchema(
	schema: FluentType<unknown>,
): schema is FluentType<unknown> & FluentType<Record<string, unknown>, unknown> {
	return schema.ir.k === "object";
}

// The file schema validates a curated subset of the runtime compatibility fields.
const getRuntimeCompatKeys = once(
	() =>
		new Set(
			Object.values(AXES)
				.filter(axis => axis.set === "wire")
				.map(axis => axis.key),
		),
);

/** Unknown keys are diagnostic only: keep newer-release configuration intact. */
export function getUnknownCompatKeys(config: ModelsConfig): string[] {
	const unknownKeys: string[] = [];
	const { ApiCompatSchema } = getModelsConfigSchemaBundle();
	const visit = <Input>(
		value: unknown,
		schema: FluentType<Record<string, unknown>, Input>,
		path: string,
		level: "compat" | "whenThinking" | "nested",
	): void => {
		if (!isRecord(value)) return;
		const keys = schema.keyof();
		const properties = schema.props;
		for (const [key, entry] of Object.entries(value)) {
			const keyPath = `${path}.${key}`;
			if (!keys.allows(key) && !(level !== "nested" && key !== "whenThinking" && getRuntimeCompatKeys().has(key))) {
				unknownKeys.push(keyPath);
				continue;
			}
			if (!isRecord(entry)) continue;
			const property = properties.find(property => property.key === key);
			// Open records (extraBody) have no declared properties to recurse into.
			if (property && isObjectSchema(property.value)) {
				visit(
					entry,
					property.value,
					keyPath,
					level === "compat" && key === "whenThinking" ? "whenThinking" : "nested",
				);
			}
		}
	};
	for (const [name, provider] of Object.entries(config.providers ?? {})) {
		const path = `providers.${name}`;
		visit(provider.compat, ApiCompatSchema, `${path}.compat`, "compat");
		for (const [index, model] of (provider.models ?? []).entries()) {
			visit(model.compat, ApiCompatSchema, `${path}.models.${index}.compat`, "compat");
		}
		for (const [id, override] of Object.entries(provider.modelOverrides ?? {})) {
			visit(override.compat, ApiCompatSchema, `${path}.modelOverrides.${id}.compat`, "compat");
		}
	}
	return unknownKeys;
}

/** Stage name of the error that reports the entries a load of models.yml skipped. */
export const SKIPPED_MODELS_CONFIG_ENTRIES_STAGE = "Validate(models)";

const skippedEntriesByConfig = new WeakMap<ModelsConfig, readonly string[]>();

/** The entries the load that produced `config` skipped, one message each; empty when it loaded whole. */
export function skippedModelsConfigEntries(config: ModelsConfig): readonly string[] {
	return skippedEntriesByConfig.get(config) ?? [];
}

export const ModelsConfigFile = new ConfigFile<ModelsConfig>("models", {
	kind: "deferred",
	resolve: getModelsConfigSchema,
})
	.withNormalization("models", normalizeModelsConfig)
	.withValidation("models", config => {
		const skipped = dropInvalidModelsConfigEntries(config);
		if (skipped.length > 0) skippedEntriesByConfig.set(config, skipped);
	});
