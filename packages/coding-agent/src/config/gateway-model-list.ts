/**
 * The model list of a built-in provider at a LiteLLM model gateway (`gateway: litellm` in
 * models config): the chat models the gateway lists for that provider, read from each entry's
 * own `mode`. The registry swaps it in for the provider's own list request
 * (`ModelRegistry#atGateway`); caching, merging and authority stay the provider's manager's.
 */
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import {
	isGatewayChatId,
	isGatewayChatMode,
	isGatewayNamespace,
	isLikelyOpenAIResponsesId,
} from "@oh-my-pi/pi-catalog/compat/behavior";
import { providerOwnsModelId } from "@oh-my-pi/pi-catalog/compat/catalog-endpoint";
import {
	DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS,
	withOpenAICompatibleDiscoveryTimeout,
} from "@oh-my-pi/pi-catalog/discovery/openai-compatible";
import { ListingRoster } from "@oh-my-pi/pi-catalog/discovery/own-prefix";
import { getBundledModel, type getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { type OwnFields, withEndpointDescription } from "@oh-my-pi/pi-catalog/provider-models/advertised-reasoning";
import { listRequestCredentials } from "@oh-my-pi/pi-catalog/provider-models/list-credentials";
import { isRecord } from "@oh-my-pi/pi-utils";
import { gatewayProviderApi } from "./models-config";
import { resolveConfigValue } from "./resolve-config-value";

type GeneratedProvider = Parameters<typeof getBundledModels>[0];

export interface GatewayModelListRequest {
	/** `anthropic`, `openai` or `google`. */
	providerId: string;
	/** The gateway's address, the provider's configured `baseUrl`. */
	baseUrl: string;
	/** The provider's configured `apiKey` (a literal, an env name or a `!command`), resolved per request. */
	keyReference: string;
	fetch: FetchImpl;
	signal?: AbortSignal;
}

/**
 * Asks the gateway for its list with the configured key and returns the provider's chat rows:
 * `null` when the gateway did not answer with a list (a non-2xx answer, a body without a `data`
 * array, a network error or timeout, or a key that resolves to nothing), `[]` for an empty list.
 * One request, no retry.
 */
export async function fetchGatewayModelList(request: GatewayModelListRequest): Promise<ModelSpec<Api>[] | null> {
	const { providerId, keyReference, signal } = request;
	const api = gatewayProviderApi(providerId);
	if (api === undefined) return null;
	const key = await resolveConfigValue(keyReference);
	if (!key) return null;
	const baseUrl = request.baseUrl.trim().replace(/\/+$/, "");
	// Anthropic's list is under `/v1`, as its own manager asks it; the others' at the address itself.
	const listUrl =
		providerId === "anthropic"
			? `${baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`}/models`
			: `${baseUrl}/models`;
	// No `anthropic-version`: without it the gateway answers with each entry's `mode`.
	const headers: Record<string, string> = {
		Accept: "application/json",
		...listRequestCredentials(providerId === "anthropic" ? "x-api-key" : "bearer", key).headers,
	};
	let entries: unknown[];
	try {
		const payload = await withOpenAICompatibleDiscoveryTimeout(
			DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS,
			async deadline => {
				const response = await request.fetch(listUrl, {
					method: "GET",
					headers,
					signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
				});
				return response.ok ? ((await response.json()) as unknown) : null;
			},
		);
		if (!isRecord(payload) || !Array.isArray(payload.data)) return null;
		entries = payload.data;
	} catch {
		return null;
	}
	const roster = new ListingRoster<Api>(providerId, "last", true, request.baseUrl);
	for (const entry of entries) {
		if (!isRecord(entry) || typeof entry.id !== "string" || entry.id.length === 0) continue;
		roster.add(entry.id, (id, listedId) =>
			ownsGatewayListing(providerId, listedId) && isGatewayChatListing(providerId, id, entry.mode)
				? gatewayRow(entry, { id, api, providerId, baseUrl: request.baseUrl })
				: null,
		);
	}
	return roster.rows().sort((left, right) => left.id.localeCompare(right.id));
}

/**
 * Whether the gateway lists `listedId` for `providerId`. A namespaced entry counts only under the
 * provider's own id (`openai/…`) or a namespace its `gateway-namespace` rule names (`vertex_ai/…`
 * for Google); another namespace (`team-a/…`) never does. A bare entry counts when the provider's
 * catalog lists the id or its family.
 */
function ownsGatewayListing(providerId: string, listedId: string): boolean {
	const slash = listedId.indexOf("/");
	if (slash < 0) return providerOwnsModelId(providerId, listedId);
	const namespace = listedId.slice(0, slash);
	return namespace === providerId || isGatewayNamespace(providerId, namespace);
}

/**
 * Whether an entry is a chat model of the provider's gateway API, by its own `mode` only: a mode the
 * provider's `gateway-chat-modes` rule names (`"chat"` for Anthropic and Google, `"responses"` for
 * OpenAI), or, for OpenAI, `"chat"` for an id OpenAI's Responses rule admits (a bundled OpenAI
 * model, a name the Responses rule recognises, or an exact `gateway-chat-ids` id such as
 * `chat-latest`). A missing or other mode (`"embedding"`, `"realtime"`) is not chat.
 */
function isGatewayChatListing(providerId: string, id: string, mode: unknown): boolean {
	if (isGatewayChatMode(providerId, mode)) return true;
	if (providerId !== "openai" || mode !== "chat") return false;
	const trimmed = id.trim();
	return (
		trimmed !== "" &&
		(getBundledModel("openai", trimmed) !== undefined ||
			isLikelyOpenAIResponsesId(trimmed) ||
			isGatewayChatId("openai", trimmed))
	);
}

/**
 * One chat row: a bundled id takes its catalog name, reasoning, input, cost and limits; another id
 * is named by its id and takes no reasoning, text input, no price and no limits. The context window
 * comes from `max_input_tokens`, else `context_length`, the output limit from `max_output_tokens`,
 * each only when it is a positive number; a limit the entry leaves out stays the catalog's, also for
 * a Google `vertex_ai/…` id, which the catalog names without its prefix.
 */
function gatewayRow(
	entry: Record<string, unknown>,
	row: { id: string; api: Api; providerId: string; baseUrl: string },
): ModelSpec<Api> {
	// Google's `vertex_ai/…` entries keep their listed id; the catalog names the model without it.
	const catalogId =
		row.providerId === "google" && row.id.startsWith("vertex_ai/") ? row.id.slice("vertex_ai/".length) : row.id;
	const bundled = getBundledModel(row.providerId as GeneratedProvider, catalogId) as Model<Api> | undefined;
	const spec: ModelSpec<Api> = {
		id: row.id,
		name: bundled?.name ?? row.id,
		api: row.api,
		provider: row.providerId,
		baseUrl: row.baseUrl,
		reasoning: bundled?.reasoning,
		input: bundled ? [...bundled.input] : ["text"],
		cost: bundled ? { ...bundled.cost } : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: bundled?.contextWindow ?? null,
		maxTokens: bundled?.maxTokens ?? null,
	};
	const own: OwnFields = {};
	const contextWindow = positiveLimit(entry.max_input_tokens) ?? positiveLimit(entry.context_length);
	const maxTokens = positiveLimit(entry.max_output_tokens);
	if (contextWindow !== undefined) own.contextWindow = contextWindow;
	if (maxTokens !== undefined) own.maxTokens = maxTokens;
	// Only these two limits describe the row: the entry itself is never read for anything else.
	return withEndpointDescription({}, spec, own);
}

function positiveLimit(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}
