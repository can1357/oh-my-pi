import { isOfficialAnthropicApiUrl } from "@oh-my-pi/pi-catalog/compat/anthropic";
import { isCatalogEndpointUrl } from "@oh-my-pi/pi-catalog/compat/catalog-endpoint";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { $env } from "@oh-my-pi/pi-utils";
import type { Api, Model, ProviderSessionState } from "../types";
import { isFoundryEnabled } from "../utils/foundry";

/** Root key for Anthropic's per-session provider state. */
export const ANTHROPIC_PROVIDER_SESSION_STATE_KEY = "anthropic-messages";
/** Caller-map anchor for session-scoped opaque injected clients. */
export const ANTHROPIC_OPAQUE_CLIENT_ANCHOR_KEY = "anthropic-opaque-clients";

/** Normalize an Anthropic base URL to its origin path without `/v1`. */
export function normalizeAnthropicBaseUrl(baseUrl?: string): string | undefined {
	const trimmed = baseUrl?.trim();
	if (!trimmed) return undefined;
	const withoutTrailingSlashes = trimmed.replace(/\/+$/, "");
	return withoutTrailingSlashes.endsWith("/v1") ? withoutTrailingSlashes.slice(0, -3) : withoutTrailingSlashes;
}

/** Resolve the endpoint for a first-party Anthropic model without loading its provider implementation. */
export function resolveDirectAnthropicBaseUrl(model: Model<Api>): string {
	if (isFoundryEnabled()) {
		const foundryBaseUrl = normalizeAnthropicBaseUrl($env.FOUNDRY_BASE_URL);
		if (foundryBaseUrl) return foundryBaseUrl;
	}
	const configured = normalizeAnthropicBaseUrl(model.baseUrl);
	if (configured && !isOfficialAnthropicApiUrl(configured)) return configured;
	return normalizeAnthropicBaseUrl($env.ANTHROPIC_BASE_URL) ?? configured ?? "https://api.anthropic.com";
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
 * `catalog-endpoint-budgets` (Factory Droid's hosted API) and it reaches the provider's own catalog endpoint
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
 * Forget every Anthropic message thread in `providerSessionState`: a thread
 * belongs to the credential that created it, so another account's continue
 * would only earn a `thread_not_found` 404. Also re-arms chains a refusal
 * disabled, since that refusal may have been the old account's organization
 * setting.
 */
export function resetAnthropicThreads(providerSessionState: Map<string, ProviderSessionState>): void {
	const prefix = `${ANTHROPIC_PROVIDER_SESSION_STATE_KEY}:`;
	for (const [key, value] of providerSessionState) {
		if (!key.startsWith(prefix)) continue;
		if ("threads" in value && value.threads instanceof Map) value.threads.clear();
	}
}

/**
 * Forget account-scoped `anthropic-beta` rejections (and the resumption opt-out they set):
 * beta entitlements belong to the credential/workspace, so a rotated account must re-probe them.
 */
export function resetAnthropicRejectedBetas(providerSessionState: Map<string, ProviderSessionState>): void {
	const prefix = `${ANTHROPIC_PROVIDER_SESSION_STATE_KEY}:`;
	for (const [key, value] of providerSessionState) {
		if (key !== ANTHROPIC_PROVIDER_SESSION_STATE_KEY && !key.startsWith(prefix)) continue;
		if ("rejectedBetas" in value && value.rejectedBetas instanceof Set) value.rejectedBetas.clear();
		if ("resumptionDisabled" in value) Object.assign(value, { resumptionDisabled: false });
	}
}

/** Inspect the direct model's fast-mode fallback without materializing state. */
export function isAnthropicFastModeFallbackDisabled(
	providerSessionState: Map<string, ProviderSessionState> | undefined,
	model: Model<Api>,
): boolean {
	if (!providerSessionState || model.provider !== "anthropic" || model.api !== "anthropic-messages") return false;
	const baseUrl = resolveDirectAnthropicBaseUrl(model);
	const key = anthropicProviderSessionStateKey(baseUrl, model.id);
	const state = providerSessionState.get(key);
	return state !== undefined && "fastModeDisabled" in state && state.fastModeDisabled === true;
}
