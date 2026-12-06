/**
 * SubQ publishes its key-scoped roster at `GET /v1/models`. Rows carry only
 * ids and display names, so the family prefix decides the wire: Savant models
 * are OpenAI-compatible chat at `/v1`, while Snap models answer typed
 * decisions at `/v1/systemone` and use the SubQ image envelope.
 */
import type { Api, FetchImpl, ModelSpec } from "../types";
import { fetchOpenAICompatibleModels } from "./openai-compatible";

export const SUBQ_API_BASE_URL = "https://api.subq.ai/v1";
export const SUBQ_SYSTEMONE_BASE_URL = "https://api.subq.ai";

// https://docs.subq.ai/using-the-api/models
const SNAP_CONTEXT_WINDOW = 393_216;
const SAVANT_CONTEXT_WINDOW = 4_000_000;
const SAVANT_MAX_TOKENS = 128_000;

const SNAP_COST = { input: 0.04, output: 0, cacheRead: 0, cacheWrite: 0 };
const SAVANT_COST = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0 };

export interface SubqModelDiscoveryOptions {
	apiKey: string;
	signal?: AbortSignal;
	fetch?: FetchImpl;
}

/** Fetch and classify the SubQ roster; `null` when the endpoint could not be read. */
export async function fetchSubqModels(options: SubqModelDiscoveryOptions): Promise<ModelSpec<Api>[] | null> {
	return fetchOpenAICompatibleModels<Api>({
		api: "openai-completions",
		provider: "subq",
		baseUrl: SUBQ_API_BASE_URL,
		apiKey: options.apiKey,
		signal: options.signal,
		fetch: options.fetch,
		mapModel: (entry, defaults) => {
			const id = defaults.id;
			if (id.startsWith("subq-snap-")) {
				return {
					...defaults,
					api: "subq-systemone",
					baseUrl: SUBQ_SYSTEMONE_BASE_URL,
					reasoning: false,
					input: ["text", "image"],
					supportsTools: false,
					cost: SNAP_COST,
					contextWindow: SNAP_CONTEXT_WINDOW,
					maxTokens: null,
				};
			}
			if (id.startsWith("subq-savant-")) {
				return {
					...defaults,
					api: "openai-completions",
					baseUrl: SUBQ_API_BASE_URL,
					reasoning: true,
					input: ["text", "image"],
					supportsTools: true,
					cost: SAVANT_COST,
					contextWindow: SAVANT_CONTEXT_WINDOW,
					maxTokens: SAVANT_MAX_TOKENS,
				};
			}
			// A future SubQ family has no metadata on this endpoint. Keep the
			// generic chat row so it remains selectable instead of guessing a
			// capability or a price.
			return { ...defaults, name: typeof entry.name === "string" ? entry.name : id };
		},
	});
}
