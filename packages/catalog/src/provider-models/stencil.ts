import * as logger from "@oh-my-pi/pi-utils/logger";
import { apiRouteFor } from "../compat/behavior";
import { providerBaseUrl, providerEntry, seedModels } from "../compat/providers";
import {
	DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS,
	fetchOpenAICompatibleModels,
	type OpenAICompatibleModelRecord,
	withOpenAICompatibleDiscoveryTimeout,
} from "../discovery/openai-compatible";
import type { ModelManagerOptions } from "../model-manager";
import { getBundledModels } from "../models";
import {
	type Api,
	KIND_API_KINDS,
	type KindApiKind,
	type Model,
	type ModelSpec,
	type RemoteCompactionConfig,
} from "../types";
import { discoveryFetch, isRecord } from "../utils";
import { normalizeStencilCloudOrigin, STENCIL_PROVIDER, stencilModelBaseUrl } from "../wire/stencil-cloud";
import { createReferenceResolver, toModelSpec } from "./bundled-references";
import { resolveModelCacheProviderId } from "./cache-provider-id";
import type { ModelManagerConfig } from "./descriptor-types";

const bundledReferences = createReferenceResolver<Api>(new Map());

function bundledAtOrigin(model: Model, origin: string): ModelSpec {
	const spec = toModelSpec(model);
	spec.baseUrl = stencilModelBaseUrl(model.api, origin);
	return spec;
}

function isPriceLeg(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Cloud's `listPrice` ($/M) as a cost; `undefined` unless every leg is a non-negative number. */
function listPriceCost(entry: OpenAICompatibleModelRecord): ModelSpec<Api>["cost"] | undefined {
	const price = entry.listPrice;
	if (typeof price !== "object" || price === null) return undefined;
	if (!("input" in price && "output" in price && "cacheRead" in price && "cacheWrite" in price)) return undefined;
	const { input, output, cacheRead, cacheWrite } = price;
	return isPriceLeg(input) && isPriceLeg(output) && isPriceLeg(cacheRead) && isPriceLeg(cacheWrite)
		? { input, output, cacheRead, cacheWrite }
		: undefined;
}

/**
 * Cloud's `compaction` capability as the row's provider-native compaction: a Messages row declares Cloud's
 * endpoint for Anthropic's on-demand beta, a Responses row takes both OpenAI lanes (`compaction_trigger`
 * streams and `/v1/responses/compact`). Any other row is explicitly off, so a roster that drops the
 * capability revokes it: discovery merges keep the fields a fresh row omits.
 */
function remoteCompactionFor(api: Api, capabilities: readonly unknown[]): RemoteCompactionConfig {
	if (capabilities.includes("compaction")) {
		if (api === "anthropic-messages") return { api: "anthropic-messages", enabled: true };
		if (api === "openai-responses") return { enabled: true, v2StreamingEnabled: true };
	}
	return { enabled: false };
}

/**
 * One `GET /v1/models` row on the wire `api-routes provider="stencil"` assigns it. Cloud reports the
 * name, context window, capabilities (`compaction`: see {@link remoteCompactionFor}) and pool tier.
 * Only pass rows show a struck-through list price; the output budget and thinking ladder come from the
 * vendor's bundled row for the same bare id.
 * Rows Cloud does not stream (Spotlight's ranker) or marks unavailable are skipped.
 */
export function mapStencilModel(
	entry: OpenAICompatibleModelRecord,
	defaults: ModelSpec<Api>,
	origin: string,
): ModelSpec<Api> | null {
	const capabilities = Array.isArray(entry.capabilities) ? entry.capabilities : [];
	if (entry.available === false || !capabilities.includes("streaming")) return null;
	const api = apiRouteFor(STENCIL_PROVIDER, defaults.id)?.api ?? "openai-completions";
	const reference = bundledReferences(defaults.id.slice(defaults.id.indexOf("/") + 1));
	const reasoning = capabilities.includes("reasoning");
	const free = entry.poolTier === "free";
	const contextWindow =
		(typeof entry.contextWindow === "number" && entry.contextWindow > 0 ? entry.contextWindow : null) ??
		reference?.contextWindow ??
		null;
	// A vendor's own output budget can exceed the window Cloud admits.
	const maxTokens =
		reference?.maxTokens != null && contextWindow !== null
			? Math.min(reference.maxTokens, contextWindow)
			: (reference?.maxTokens ?? null);
	const input: ModelSpec<Api>["input"] = ["text"];
	if (capabilities.includes("vision")) input.push("image");
	if (capabilities.includes("audio")) input.push("audio");
	return {
		...defaults,
		name: typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : defaults.name,
		api,
		// An absent or zero list price does not mean the row is outside the pass.
		pricingStatus: free ? "free" : "included",
		cost: free ? defaults.cost : (listPriceCost(entry) ?? defaults.cost),
		baseUrl: stencilModelBaseUrl(api, origin),
		reasoning,
		...(reasoning && reference?.thinking && { thinking: reference.thinking }),
		input,
		supportsTools: capabilities.includes("tools"),
		...(capabilities.includes("steering") && { supportsDoses: true }),
		// An explicit empty list revokes tiers on refresh, including during catalog merges.
		serviceTiers: [
			...(capabilities.includes("fast") ? ["priority"] : []),
			...(capabilities.includes("ultrafast") ? ["ultrafast"] : []),
		],
		contextWindow,
		maxTokens,
		remoteCompaction: remoteCompactionFor(api, capabilities),
	};
}

/** Rows per `GET /v1/media/models` page: the most Cloud returns. */
const MEDIA_PAGE_SIZE = "200";

/** One `GET /v1/media/models` row as a runner of `kind` on `api`; `null` when the row is not of that kind. */
function mapStencilMediaModel(entry: unknown, kind: KindApiKind, api: Api, origin: string): ModelSpec<Api> | null {
	if (!isRecord(entry) || typeof entry.id !== "string" || !entry.id || entry.kind !== kind) return null;
	return {
		id: entry.id,
		name: typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : entry.id,
		api,
		provider: STENCIL_PROVIDER,
		baseUrl: stencilModelBaseUrl(api, origin),
		kind,
		// Cloud prices each request (per image, second or character); ModelCost has no such axis.
		pricingStatus: "included",
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
		supportsTools: false,
		input: kind === "tts" ? ["text"] : ["text", "image"],
		contextWindow: null,
		maxTokens: null,
	};
}

/** Whether a refused media listing says the deployment has media switched off, i.e. has no media models. */
async function isMediaDisabled(response: Response): Promise<boolean> {
	if (response.status !== 503) return false;
	const body: unknown = await response.json().catch(() => undefined);
	return isRecord(body) && isRecord(body.error) && body.error.type === "product_unavailable";
}

/**
 * Every media model of `kind` the login can run, page by page. Best effort: a deployment without the
 * route, or a failing page, ends the listing with the rows read so far, so the chat roster never
 * depends on it.
 */
async function fetchStencilMediaModels(
	kind: KindApiKind,
	api: Api,
	origin: string,
	config: ModelManagerConfig | undefined,
): Promise<ModelSpec<Api>[]> {
	const models: ModelSpec<Api>[] = [];
	const endpoint = `${origin}/v1/media/models`;
	const headers: Record<string, string> = { Accept: "application/json" };
	if (config?.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
	const fetchImpl = discoveryFetch(config?.fetch);
	try {
		await withOpenAICompatibleDiscoveryTimeout(DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS, async signal => {
			const seen = new Set<string>();
			let cursor: string | undefined;
			do {
				const query = new URLSearchParams({ kind, limit: MEDIA_PAGE_SIZE });
				if (cursor !== undefined) {
					if (seen.has(cursor)) throw new Error("next_cursor repeats");
					seen.add(cursor);
					query.set("cursor", cursor);
				}
				const response = await fetchImpl(`${endpoint}?${query}`, { headers, signal });
				if (!response.ok) {
					if (await isMediaDisabled(response)) return;
					throw new Error(`HTTP ${response.status}`);
				}
				const page: unknown = await response.json();
				if (!isRecord(page) || !Array.isArray(page.data)) throw new Error("no model list");
				for (const entry of page.data) {
					const model = mapStencilMediaModel(entry, kind, api, origin);
					if (model) models.push(model);
				}
				cursor = typeof page.next_cursor === "string" && page.next_cursor ? page.next_cursor : undefined;
			} while (cursor !== undefined);
		});
	} catch (error) {
		logger.warn("Stencil Cloud media model discovery incomplete; keeping the other models", {
			endpoint,
			kind,
			listed: models.length,
			error: error instanceof Error ? error.message : String(error),
		});
	}
	return models;
}

/**
 * Stencil Cloud: the `/v1/models` roster, the image models, `/v1/systemone` judges for pass accounts, and
 * the `/v1/media/models` rows of every kind the provider's `kind-apis` names a wire for.
 */
export function stencilModelManagerOptions(config?: ModelManagerConfig): ModelManagerOptions<Api> {
	const origin = normalizeStencilCloudOrigin(config?.baseUrl);
	const kindApis = providerEntry(STENCIL_PROVIDER)?.kindApis;
	return {
		providerId: STENCIL_PROVIDER,
		...(origin !== providerBaseUrl(STENCIL_PROVIDER) && {
			staticModels: getBundledModels(STENCIL_PROVIDER).map(model => bundledAtOrigin(model, origin)),
		}),
		cacheProviderId: resolveModelCacheProviderId(STENCIL_PROVIDER, { baseUrl: origin, apiKey: config?.apiKey }),
		dynamicModelsAuthoritative: true,
		dynamicInputAuthoritative: true,
		dynamicReasoningAuthoritative: true,
		fetchDynamicModels: async () => {
			const [discovered, ...media] = await Promise.all([
				fetchOpenAICompatibleModels<Api>({
					api: "openai-completions",
					provider: STENCIL_PROVIDER,
					baseUrl: `${origin}/v1`,
					apiKey: config?.apiKey,
					fetch: config?.fetch,
					mapModel: (entry, defaults) => mapStencilModel(entry, defaults, origin),
				}),
				...KIND_API_KINDS.map(kind => {
					const api = kindApis?.[kind];
					return api ? fetchStencilMediaModels(kind, api, origin, config) : [];
				}),
			]);
			// An empty roster stays empty, so the manager retries it soon instead of caching it as complete.
			if (!discovered?.length) return discovered;
			// Chat discovery lists neither System One nor the image models. System One requires a pass; images
			// also run on credits, which the roster doesn't reveal, so Cloud decides per request.
			const hasPass = discovered.some(model => model.pricingStatus === "included");
			for (const seed of seedModels(STENCIL_PROVIDER)) {
				if (seed.api === "openai-images" || (hasPass && seed.api === "stencil-systemone")) {
					discovered.push({ ...seed, baseUrl: stencilModelBaseUrl(seed.api, origin) });
				}
			}
			// The curated rows win an id both listings carry.
			const listed = new Set(discovered.map(model => model.id));
			for (const model of media.flat()) {
				if (listed.has(model.id)) continue;
				listed.add(model.id);
				discovered.push(model);
			}
			return discovered;
		},
	};
}
