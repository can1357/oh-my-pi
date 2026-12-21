import { type Api, type AuthStorage, type Model, withAuth } from "@oh-my-pi/pi-ai";
import { asRecord } from "@oh-my-pi/pi-utils";
import { formatQuery, GOOGLE_QUERY_SYNTAX, parseSearchQuery } from "../query";
import type { SearchCitation, SearchResponse, SearchSource, SearchUsage } from "../types";
import { SearchProviderError } from "../types";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { classifyProviderHttpError, normalizeHttpUrl, normalizeSearchText, withHardTimeout } from "./utils";

const DEFAULT_NUM_RESULTS = 10;

/**
 * Mistral's built-in `web_search` tool. It runs only on the Conversations API
 * (`POST /v1/conversations`); Chat Completions cannot return the
 * `tool_reference` chunks that carry the sources.
 * https://docs.mistral.ai/studio/agents/agent-tools/websearch
 */
function buildRequestBody(params: SearchParams): Record<string, unknown> {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const completionArgs: Record<string, unknown> = {};
	if (params.maxOutputTokens !== undefined) completionArgs.max_tokens = params.maxOutputTokens;
	if (params.temperature !== undefined) completionArgs.temperature = params.temperature;
	return {
		model: params.model.requestModelId ?? params.model.id,
		inputs: parsed.hasDirectives ? formatQuery(parsed, GOOGLE_QUERY_SYNTAX) : params.query,
		instructions: params.systemPrompt,
		tools: [{ type: "web_search" }],
		store: false,
		...(Object.keys(completionArgs).length > 0 ? { completion_args: completionArgs } : {}),
	};
}

function parseUsage(value: unknown, searchRequests: number): SearchUsage | undefined {
	const usage = asRecord(value);
	const parsed: SearchUsage = {};
	if (typeof usage?.prompt_tokens === "number") parsed.inputTokens = usage.prompt_tokens;
	if (typeof usage?.completion_tokens === "number") parsed.outputTokens = usage.completion_tokens;
	if (typeof usage?.total_tokens === "number") parsed.totalTokens = usage.total_tokens;
	const connectors = asRecord(usage?.connectors);
	const counted = typeof connectors?.web_search === "number" ? connectors.web_search : searchRequests;
	if (counted > 0) parsed.searchRequests = counted;
	return Object.keys(parsed).length > 0 ? parsed : undefined;
}

/** Map a Conversations API response: text chunks form the answer, `tool_reference` chunks the sources. */
export function parseMistralConversation(payload: unknown, limit: number): SearchResponse {
	const response = asRecord(payload);
	if (!response || !Array.isArray(response.outputs)) {
		throw new SearchProviderError("mistral", "Mistral returned an invalid conversation response", 502);
	}
	const answerParts: string[] = [];
	const sources: SearchSource[] = [];
	const citations: SearchCitation[] = [];
	const seen = new Set<string>();
	let searchRequests = 0;
	let model: string | undefined;
	for (const rawEntry of response.outputs) {
		const entry = asRecord(rawEntry);
		if (!entry) continue;
		if (entry.type === "tool.execution" && entry.name === "web_search") searchRequests++;
		if (entry.type !== "message.output") continue;
		model ??= normalizeSearchText(entry.model);
		if (typeof entry.content === "string") {
			answerParts.push(entry.content);
			continue;
		}
		if (!Array.isArray(entry.content)) continue;
		for (const rawChunk of entry.content) {
			const chunk = asRecord(rawChunk);
			if (chunk?.type === "text" && typeof chunk.text === "string") {
				answerParts.push(chunk.text);
			} else if (chunk?.type === "tool_reference") {
				const url = normalizeHttpUrl(chunk.url);
				if (!url || seen.has(url)) continue;
				seen.add(url);
				const title = normalizeSearchText(chunk.title) ?? url;
				const snippet = normalizeSearchText(chunk.description);
				citations.push({ title, url, ...(snippet ? { citedText: snippet } : {}) });
				if (sources.length < limit) sources.push({ title, url, ...(snippet ? { snippet } : {}) });
			}
		}
	}
	return {
		provider: "mistral",
		answer: answerParts.join("").trim() || undefined,
		sources,
		citations: citations.length > 0 ? citations : undefined,
		usage: parseUsage(response.usage, searchRequests),
		model,
		requestId: normalizeSearchText(response.conversation_id),
		authMode: "api_key",
	};
}

/** Run one Mistral Conversations request with the built-in `web_search` tool. */
export async function searchMistral(params: SearchParams): Promise<SearchResponse> {
	const limit = params.numSearchResults ?? params.limit ?? DEFAULT_NUM_RESULTS;
	const keyOrResolver = params.modelRegistry.resolver(params.model, params.sessionId);
	return withAuth(
		keyOrResolver,
		async apiKey => {
			const configuredHeaders = await params.modelRegistry.resolveModelHeaders(params.model, params.signal);
			const response = await (params.fetch ?? fetch)(`${params.model.baseUrl.replace(/\/+$/, "")}/conversations`, {
				method: "POST",
				headers: {
					...configuredHeaders,
					Authorization: `Bearer ${apiKey}`,
					"Content-Type": "application/json",
					Accept: "application/json",
				},
				body: JSON.stringify(buildRequestBody(params)),
				signal: withHardTimeout(params.signal, params.timeoutMs),
			});
			if (!response.ok) {
				const errorText = await response.text();
				throw (
					classifyProviderHttpError("mistral", response.status, errorText) ??
					new SearchProviderError(
						"mistral",
						`Mistral web search error (${response.status}): ${errorText}`,
						response.status,
					)
				);
			}
			let payload: unknown;
			try {
				payload = await response.json();
			} catch {
				throw new SearchProviderError("mistral", "Mistral returned invalid JSON", 502);
			}
			return parseMistralConversation(payload, limit);
		},
		{
			signal: params.signal,
			missingKeyMessage: `Mistral credentials not found for selected provider "${params.model.provider}".`,
		},
	);
}

/** Grounding for Mistral models: the Conversations API's built-in `web_search` tool. */
export class MistralGroundedProvider extends SearchProvider {
	readonly id = "mistral";
	readonly label = "Mistral";

	isAvailable(authStorage: AuthStorage, model?: Model<Api>): boolean {
		return authStorage.keys.source(model?.provider ?? "mistral") !== undefined;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchMistral(params);
	}
}
