import { isOfficialAnthropicApiUrl } from "@oh-my-pi/pi-catalog/compat/anthropic";
import { isCatalogEndpointUrl } from "@oh-my-pi/pi-catalog/compat/catalog-endpoint";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { $env } from "@oh-my-pi/pi-utils";
import type { Api, Model, ProviderSessionState } from "../types";
import { isAnthropicMessagesModel } from "./transform-messages";
import { isFoundryEnabled } from "../utils/foundry";

/** Root key for Anthropic's per-session provider state. */
export const ANTHROPIC_PROVIDER_SESSION_STATE_KEY = "anthropic-messages";
/** Caller-map anchor for session-scoped opaque injected clients. */
export const ANTHROPIC_OPAQUE_CLIENT_ANCHOR_KEY = "anthropic-opaque-clients";

export function usesAdvertisedMessagesRoot(model: Pick<Model<Api>, "advertisedChatApis">): boolean {
	return model.advertisedChatApis?.includes("anthropic-messages") ?? false;
}

/** Normalize an Anthropic base URL, removing `/v1` unless it is part of the request root. */
export function normalizeAnthropicBaseUrl(baseUrl?: string, preserveV1 = false): string | undefined {
	const trimmed = baseUrl?.trim();
	if (!trimmed) return undefined;
	const withoutTrailingSlashes = trimmed.replace(/\/+$/, "");
	return !preserveV1 && withoutTrailingSlashes.endsWith("/v1")
		? withoutTrailingSlashes.slice(0, -3)
		: withoutTrailingSlashes;
}

/** Resolve the endpoint for a first-party Anthropic model without loading its provider implementation. */
export function resolveDirectAnthropicBaseUrl(model: Model<Api>): string {
	const preserveV1 = isAnthropicMessagesModel(model) && usesAdvertisedMessagesRoot(model);
	if (isFoundryEnabled()) {
		const foundryBaseUrl = normalizeAnthropicBaseUrl($env.FOUNDRY_BASE_URL, preserveV1);
		if (foundryBaseUrl) return foundryBaseUrl;
	}
	const configured = normalizeAnthropicBaseUrl(model.baseUrl, preserveV1);
	if (configured && !isOfficialAnthropicApiUrl(configured)) return configured;
	return normalizeAnthropicBaseUrl($env.ANTHROPIC_BASE_URL, preserveV1) ?? configured ?? "https://api.anthropic.com";
}

/**
 * Whether a request to `model` reaches the official endpoint its compat was built for. `compat.officialEndpoint`
 * classifies the configured `baseUrl`, but a first-party Anthropic model is rerouted at request time by
 * `ANTHROPIC_BASE_URL` or Foundry's `FOUNDRY_BASE_URL` without rebuilding compat.
 */
export function reachesOfficialEndpoint(model: Model<Api>): boolean {
	const compat = model.compat;
	if (!compat || !("officialEndpoint" in compat) || !compat.officialEndpoint) return false;
	if (model.provider !== "anthropic" || model.api !== "anthropic-messages") return true;
	return isOfficialAnthropicApiUrl(resolveDirectAnthropicBaseUrl(model));
}

/**
 * Whether the catalog's host request budgets (inline image bytes, official image count) apply to a request to
 * `model`: it reaches the official endpoint ({@link reachesOfficialEndpoint}), or its rules set
 * `catalog-endpoint-budgets` (a provider's hosted API) and it reaches the provider's own catalog endpoint
 * (unset `baseUrl`, or an `endpoint-hosts` host). A custom gateway keeps its own limits.
 */
export function reachesBudgetedHost(model: Model<Api>): boolean {
	if (resolveCatalogPolicy(model).catalogEndpointBudgets === true) {
		return !model.baseUrl || isCatalogEndpointUrl(model, model.baseUrl);
	}
	return reachesOfficialEndpoint(model);
}

/** Build the endpoint-and-model-scoped Anthropic session-state key. */
export function anthropicProviderSessionStateKey(baseUrl: string, modelId: string): string {
	return `${ANTHROPIC_PROVIDER_SESSION_STATE_KEY}:${baseUrl}\u0000${modelId}`;
}

/** Re-arm fast mode across materialized Anthropic session-state entries. */
export function clearAnthropicFastModeFallback(
	providerSessionState: Map<string, ProviderSessionState> | undefined,
): void {
	if (!providerSessionState) return;
	const prefix = `${ANTHROPIC_PROVIDER_SESSION_STATE_KEY}:`;
	for (const [key, value] of providerSessionState) {
		if (key !== ANTHROPIC_PROVIDER_SESSION_STATE_KEY && !key.startsWith(prefix)) continue;
		Object.assign(value, { fastModeDisabled: false });
	}
	const anchor = providerSessionState.get(ANTHROPIC_OPAQUE_CLIENT_ANCHOR_KEY);
	if (anchor && "fastModeRearmGeneration" in anchor && typeof anchor.fastModeRearmGeneration === "number") {
		anchor.fastModeRearmGeneration++;
	}
}

/**
 * Forget what Anthropic sessions in `providerSessionState` learned about the
 * credential: its message threads (another account's continue would only earn
 * a `thread_not_found` 404; also re-arms chains a refusal disabled, since that
 * refusal may have been the old account's organization setting) and the
 * `anthropic-beta` values it was refused (a sibling account may accept them).
 */
export function resetAnthropicAccountState(providerSessionState: Map<string, ProviderSessionState>): void {
	const prefix = `${ANTHROPIC_PROVIDER_SESSION_STATE_KEY}:`;
	for (const [key, value] of providerSessionState) {
		if (!key.startsWith(prefix)) continue;
		if ("threads" in value && value.threads instanceof Map) value.threads.clear();
		if ("rejectedBetas" in value && value.rejectedBetas instanceof Set) value.rejectedBetas.clear();
	}
}

/** Inspect a model's fast-mode fallback without materializing state, keyed by the endpoint the encoder uses. */
export function isAnthropicFastModeFallbackDisabled(
	providerSessionState: Map<string, ProviderSessionState> | undefined,
	model: Model<Api>,
): boolean {
	if (!providerSessionState || !isAnthropicMessagesModel(model)) return false;
	const baseUrl = model.compat.firstPartyProvider
		? resolveDirectAnthropicBaseUrl(model)
		: (normalizeAnthropicBaseUrl(model.baseUrl, usesAdvertisedMessagesRoot(model)) ?? "https://api.anthropic.com");
	const key = anthropicProviderSessionStateKey(baseUrl, model.id);
	const state = providerSessionState.get(key);
	return state !== undefined && "fastModeDisabled" in state && state.fastModeDisabled === true;
}
