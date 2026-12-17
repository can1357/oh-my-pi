import { apiRouteFor } from "../compat/behavior";
import { seedModels } from "../compat/providers";
import { fetchOpenAICompatibleModels, type OpenAICompatibleModelRecord } from "../discovery/openai-compatible";
import type { ModelManagerOptions } from "../model-manager";
import type { Api, ModelSpec } from "../types";
import { normalizeStencilCloudOrigin, STENCIL_PROVIDER } from "../wire/stencil-cloud";
import { createReferenceResolver } from "./bundled-references";
import { resolveModelCacheProviderId } from "./cache-provider-id";
import type { ModelManagerConfig } from "./descriptor-types";

const bundledReferences = createReferenceResolver<Api>(new Map());

/**
 * One `GET /v1/models` row on the wire `api-routes provider="stencil"` assigns it. Cloud reports the
 * name, context window and capabilities; the output budget and thinking ladder come from the
 * vendor's bundled row for the same bare id. Rows Cloud does not stream (Spotlight's ranker) or
 * marks unavailable are skipped.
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
	const contextWindow =
		(typeof entry.contextWindow === "number" && entry.contextWindow > 0 ? entry.contextWindow : null) ??
		reference?.contextWindow ??
		null;
	// A vendor's own output budget can exceed the window Cloud admits (DeepSeek's 384K against 128K).
	const maxTokens =
		reference?.maxTokens != null && contextWindow !== null
			? Math.min(reference.maxTokens, contextWindow)
			: (reference?.maxTokens ?? null);
	return {
		...defaults,
		name: typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : defaults.name,
		api,
		// The Anthropic client appends `/v1/messages`; the OpenAI clients append their route to `/v1`.
		baseUrl: api === "anthropic-messages" ? origin : `${origin}/v1`,
		reasoning,
		...(reasoning && reference?.thinking && { thinking: reference.thinking }),
		input: capabilities.includes("vision") ? ["text", "image"] : ["text"],
		supportsTools: capabilities.includes("tools"),
		contextWindow,
		maxTokens,
	};
}

/** Stencil Cloud (omp pass): the `/v1/models` roster plus the authored `/v1/systemone` judges, on one origin. */
export function stencilModelManagerOptions(config?: ModelManagerConfig): ModelManagerOptions<Api> {
	const origin = normalizeStencilCloudOrigin(config?.baseUrl);
	const judges = seedModels(STENCIL_PROVIDER).map(seed => ({ ...seed, baseUrl: origin }));
	return {
		providerId: STENCIL_PROVIDER,
		staticModels: judges,
		cacheProviderId: resolveModelCacheProviderId(STENCIL_PROVIDER, { baseUrl: origin }),
		dynamicModelsAuthoritative: true,
		dynamicInputAuthoritative: true,
		dynamicReasoningAuthoritative: true,
		fetchDynamicModels: async () => {
			const discovered = await fetchOpenAICompatibleModels<Api>({
				api: "openai-completions",
				provider: STENCIL_PROVIDER,
				baseUrl: `${origin}/v1`,
				apiKey: config?.apiKey,
				fetch: config?.fetch,
				mapModel: (entry, defaults) => mapStencilModel(entry, defaults, origin),
			});
			// The authoritative snapshot would prune the judges, so they ride along.
			return discovered && [...discovered, ...judges];
		},
	};
}
