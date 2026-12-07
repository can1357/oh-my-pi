import { type Api, type AuthStorage, type Model, withAuth } from "@oh-my-pi/pi-ai";
import { asRecord } from "@oh-my-pi/pi-utils";
import { formatQuery, GOOGLE_QUERY_SYNTAX, parseSearchQuery } from "../query";
import type { SearchResponse, SearchSource, SearchUsage } from "../types";
import { SearchProviderError } from "../types";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import {
	classifyProviderHttpError,
	normalizeHttpUrl,
	normalizeSearchText,
	searchReasoningEffort,
	withHardTimeout,
} from "./utils";

const DEFAULT_NUM_RESULTS = 10;

/**
 * Groq's server-side `browser_search` tool on the GPT-OSS models
 * (https://console.groq.com/docs/tool-use/built-in-tools/browser-search).
 * Groq runs the search loop itself and returns what it read in
 * `message.executed_tools`.
 */
function buildRequestBody(params: SearchParams): Record<string, unknown> {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const query = parsed.hasDirectives ? formatQuery(parsed, GOOGLE_QUERY_SYNTAX) : params.query;
	const body: Record<string, unknown> = {
		model: params.model.requestModelId ?? params.model.id,
		messages: [
			...(params.systemPrompt ? [{ role: "system", content: params.systemPrompt }] : []),
			{ role: "user", content: query },
		],
		tools: [{ type: "browser_search" }],
		tool_choice: "required",
		stream: false,
		// Groq recommends `low` for browser search: higher efforts browse longer for little gain.
		reasoning_effort: searchReasoningEffort(params.model, params.thinkingLevel) ?? "low",
	};
	if (params.maxOutputTokens !== undefined) body.max_completion_tokens = params.maxOutputTokens;
	if (params.temperature !== undefined) body.temperature = params.temperature;
	return body;
}

/** Search hits and opened pages from `executed_tools`, first occurrence of each URL. */
function executedToolSources(executedTools: unknown[]): SearchSource[] {
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	const add = (raw: unknown) => {
		const result = asRecord(raw);
		const url = normalizeHttpUrl(result?.url);
		if (!url || seen.has(url)) return;
		seen.add(url);
		const snippet = normalizeSearchText(result?.content);
		sources.push({ title: normalizeSearchText(result?.title) ?? url, url, ...(snippet ? { snippet } : {}) });
	};
	for (const rawTool of executedTools) {
		const tool = asRecord(rawTool);
		const results = asRecord(tool?.search_results)?.results;
		if (Array.isArray(results)) results.forEach(add);
		if (Array.isArray(tool?.browser_results)) tool.browser_results.forEach(add);
	}
	return sources;
}

/** Map a Groq chat completion that ran `browser_search`. */
export function parseGroqBrowserSearch(payload: unknown, limit: number): SearchResponse {
	const response = asRecord(payload);
	const choices = response?.choices;
	const message = Array.isArray(choices) ? asRecord(asRecord(choices[0])?.message) : null;
	if (!message) throw new SearchProviderError("groq", "Groq returned an invalid chat completion", 502);
	const executedTools = Array.isArray(message.executed_tools) ? message.executed_tools : [];
	const searches = executedTools.filter(tool => /search/.test(String(asRecord(tool)?.type ?? ""))).length;
	const usage = asRecord(response?.usage);
	const parsedUsage: SearchUsage = {};
	if (typeof usage?.prompt_tokens === "number") parsedUsage.inputTokens = usage.prompt_tokens;
	if (typeof usage?.completion_tokens === "number") parsedUsage.outputTokens = usage.completion_tokens;
	if (typeof usage?.total_tokens === "number") parsedUsage.totalTokens = usage.total_tokens;
	if (searches > 0) parsedUsage.searchRequests = searches;
	return {
		provider: "groq",
		answer: typeof message.content === "string" ? message.content.trim() || undefined : undefined,
		sources: executedToolSources(executedTools).slice(0, limit),
		usage: Object.keys(parsedUsage).length > 0 ? parsedUsage : undefined,
		model: normalizeSearchText(response?.model),
		requestId: normalizeSearchText(response?.id),
		authMode: "api_key",
	};
}

/** Run one Groq chat completion with the built-in `browser_search` tool. */
export async function searchGroq(params: SearchParams): Promise<SearchResponse> {
	const limit = params.numSearchResults ?? params.limit ?? DEFAULT_NUM_RESULTS;
	const keyOrResolver = params.modelRegistry.resolver(params.model, params.sessionId);
	return withAuth(
		keyOrResolver,
		async apiKey => {
			const configuredHeaders = await params.modelRegistry.resolveModelHeaders(params.model, params.signal);
			const response = await (params.fetch ?? fetch)(
				`${params.model.baseUrl.replace(/\/+$/, "")}/chat/completions`,
				{
					method: "POST",
					headers: {
						...configuredHeaders,
						Authorization: `Bearer ${apiKey}`,
						"Content-Type": "application/json",
					},
					body: JSON.stringify(buildRequestBody(params)),
					signal: withHardTimeout(params.signal, params.timeoutMs),
				},
			);
			if (!response.ok) {
				const errorText = await response.text();
				throw (
					classifyProviderHttpError("groq", response.status, errorText) ??
					new SearchProviderError(
						"groq",
						`Groq browser search error (${response.status}): ${errorText}`,
						response.status,
					)
				);
			}
			let payload: unknown;
			try {
				payload = await response.json();
			} catch {
				throw new SearchProviderError("groq", "Groq returned invalid JSON", 502);
			}
			return parseGroqBrowserSearch(payload, limit);
		},
		{
			signal: params.signal,
			missingKeyMessage: `Groq credentials not found for selected provider "${params.model.provider}".`,
		},
	);
}

/** Grounding for Groq's GPT-OSS models: the server-side `browser_search` tool. */
export class GroqGroundedProvider extends SearchProvider {
	readonly id = "groq";
	readonly label = "Groq";

	isAvailable(authStorage: AuthStorage, model?: Model<Api>): boolean {
		return authStorage.keys.source(model?.provider ?? "groq") !== undefined;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchGroq(params);
	}
}
