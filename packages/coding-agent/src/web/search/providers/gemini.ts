/**
 * Google Gemini Web Search Provider
 *
 * Uses Gemini's Google Search grounding via the Gemini Developer API, or via
 * the Interactions API's per-user quota method for Google AI Ultra plan models
 * (`google-interactions`); auth uses the selected model's registry resolver.
 */
import { type Api, type AuthStorage, type FetchImpl, type Model, withAuth } from "@oh-my-pi/pi-ai";
import {
	GOOGLE_INTERACTIONS_BASE_URL,
	GOOGLE_INTERACTIONS_PATH,
	interactionRefusal,
	isRetryableInteractionResponse,
} from "@oh-my-pi/pi-ai/providers/google-interactions";
import { resolveVertexEndpointHost } from "@oh-my-pi/pi-catalog/hosts";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { clampThinkingLevelForModel, resolveWireModelId } from "@oh-my-pi/pi-catalog/model-thinking";
import { parseCloudflareCredential } from "@oh-my-pi/pi-catalog/wire/cloudflare";
import { type ConfiguredThinkingLevel } from "../../../utils/render-utils";
import { concreteThinkingLevel, toReasoningEffort } from "../../../thinking/levels";
import {
	$env,
	fetchWithRetry,
	readSseJson,
	readSseJsonOrText,
	USER_AGENT,
	wrapFetchForExtraCa,
} from "@oh-my-pi/pi-utils";

import type { SearchCitation, SearchResponse, SearchSource, SearchUsage } from "../types";
import type { ModelRegistry } from "../../../config/model-registry";
import { SearchProviderError } from "../../../web/search/types";
import { formatQuery, GOOGLE_QUERY_SYNTAX, parseSearchQuery, type StructuredQuery } from "../query";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { classifyProviderHttpError, withHardTimeout } from "./utils";

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1000;
const RATE_LIMIT_BUDGET_MS = 5 * 60 * 1000;

interface GeminiDeveloperEndpoint {
	url: string;
	isCloudflareGateway: boolean;
}

function resolveGeminiDeveloperEndpoint(baseUrl: string): GeminiDeveloperEndpoint {
	const url = baseUrl.trim().replace(/\/+$/, "");
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new SearchProviderError("gemini", `Gemini model base URL must be a valid absolute URL: ${baseUrl}`, 400);
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
		throw new SearchProviderError("gemini", "Gemini model base URL must use HTTP or HTTPS", 400);
	}
	return {
		url,
		isCloudflareGateway: parsed.hostname === "gateway.ai.cloudflare.com",
	};
}

/** Vertex AI express-mode base URL: the endpoint google-vertex.ts sends a GOOGLE_CLOUD_API_KEY to. */
const VERTEX_EXPRESS_BASE_URL = `https://${resolveVertexEndpointHost("global")}/v1beta1/publishers/google`;

/**
 * The GOOGLE_CLOUD_API_KEY that stands in for a missing Developer API key on the `google` provider.
 * Vertex keys only work on the Vertex endpoint, so the search sends them there, not to generativelanguage.
 */
function vertexApiKey(authStorage: AuthStorage, model: Model<Api>): string | undefined {
	if (model.api !== "google-generative-ai" || model.provider !== "google") return undefined;
	if (authStorage.keys.source("google") !== undefined) return undefined;
	return $env.GOOGLE_CLOUD_API_KEY || undefined;
}

interface GeminiToolParams {
	google_search?: Record<string, unknown>;
	code_execution?: Record<string, unknown>;
	url_context?: Record<string, unknown>;
}

export interface GeminiSearchParams extends GeminiToolParams {
	query: string;
	/** Pre-parsed structured query; falls back to parsing `query` when omitted. */
	parsedQuery?: StructuredQuery;
	system_prompt?: string;
	num_results?: number;
	/** Maximum output tokens. */
	max_output_tokens?: number;
	/** Sampling temperature (0–1). Lower = more focused/factual. */
	temperature?: number;
	signal?: AbortSignal;
	timeoutMs?: number;
	authStorage: AuthStorage;
	model: Model<Api>;
	thinkingLevel?: ConfiguredThinkingLevel;
	modelRegistry: ModelRegistry;
	sessionId?: string;
	fetch?: FetchImpl;
}

export function buildGeminiRequestTools(params: GeminiToolParams): Array<Record<string, Record<string, unknown>>> {
	const tools: Array<Record<string, Record<string, unknown>>> = [{ googleSearch: params.google_search ?? {} }];
	if (params.code_execution !== undefined) {
		tools.push({ codeExecution: params.code_execution });
	}
	if (params.url_context !== undefined) {
		tools.push({ urlContext: params.url_context });
	}
	return tools;
}

interface GeminiSearchResult {
	answer: string;
	sources: SearchSource[];
	citations: SearchCitation[];
	searchQueries: string[];
	model: string;
	usage?: SearchUsage;
}

/** Gemini API response types */
interface GeminiGroundingChunk {
	web?: {
		uri?: string;
		title?: string;
	};
}

interface GeminiGroundingSupport {
	segment?: {
		startIndex?: number;
		endIndex?: number;
		text?: string;
	};
	groundingChunkIndices?: number[];
	confidenceScores?: number[];
}

interface GeminiGroundingMetadata {
	groundingChunks?: GeminiGroundingChunk[];
	groundingSupports?: GeminiGroundingSupport[];
	webSearchQueries?: string[];
}

interface GeminiModelResponse {
	candidates?: Array<{
		content?: {
			role: string;
			parts?: Array<{ text?: string }>;
		};
		finishReason?: string;
		groundingMetadata?: GeminiGroundingMetadata;
	}>;
	usageMetadata?: {
		promptTokenCount?: number;
		candidatesTokenCount?: number;
		totalTokenCount?: number;
	};
	modelVersion?: string;
}

async function parseGeminiSearchStream(
	body: ReadableStream<Uint8Array>,
	fallbackModel: string,
): Promise<GeminiSearchResult> {
	const answerParts: string[] = [];
	const sources: SearchSource[] = [];
	const citations: SearchCitation[] = [];
	const searchQueries: string[] = [];
	const seenUrls = new Set<string>();
	let model = fallbackModel;
	let usage: SearchUsage | undefined;

	for await (const responseData of readSseJsonOrText<GeminiModelResponse>(body)) {
		// A malformed frame must not discard grounded results from later events.
		if (!responseData || typeof responseData !== "object") continue;

		const candidate = responseData.candidates?.[0];
		if (candidate?.content?.parts) {
			for (const part of candidate.content.parts) {
				if (part.text) answerParts.push(part.text);
			}
		}

		const groundingMetadata = candidate?.groundingMetadata;
		if (groundingMetadata) {
			if (groundingMetadata.groundingChunks) {
				for (const grChunk of groundingMetadata.groundingChunks) {
					if (grChunk.web?.uri) {
						const sourceUrl = grChunk.web.uri;
						if (!seenUrls.has(sourceUrl)) {
							seenUrls.add(sourceUrl);
							sources.push({
								title: grChunk.web.title ?? sourceUrl,
								url: sourceUrl,
							});
						}
					}
				}
			}

			if (groundingMetadata.groundingSupports && groundingMetadata.groundingChunks) {
				for (const support of groundingMetadata.groundingSupports) {
					const citedText = support.segment?.text;
					const chunkIndices = support.groundingChunkIndices ?? [];

					for (const idx of chunkIndices) {
						const grChunk = groundingMetadata.groundingChunks[idx];
						if (grChunk?.web?.uri) {
							citations.push({
								url: grChunk.web.uri,
								title: grChunk.web.title ?? grChunk.web.uri,
								citedText,
							});
						}
					}
				}
			}

			if (groundingMetadata.webSearchQueries) {
				for (const q of groundingMetadata.webSearchQueries) {
					if (!searchQueries.includes(q)) searchQueries.push(q);
				}
			}
		}

		if (responseData.usageMetadata) {
			usage = {
				inputTokens: responseData.usageMetadata.promptTokenCount ?? 0,
				outputTokens: responseData.usageMetadata.candidatesTokenCount ?? 0,
				totalTokens: responseData.usageMetadata.totalTokenCount ?? 0,
			};
		}

		if (responseData.modelVersion) model = responseData.modelVersion;
	}

	return {
		answer: answerParts.join(""),
		sources,
		citations,
		searchQueries,
		model,
		usage,
	};
}

function isGroundingRedirectUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		return (
			parsed.hostname === "vertexaisearch.cloud.google.com" && parsed.pathname.includes("/grounding-api-redirect")
		);
	} catch {
		return false;
	}
}

async function resolveGroundingRedirect(
	proxyUrl: string,
	fetchImpl: FetchImpl | undefined,
	signal: AbortSignal | undefined,
): Promise<string> {
	try {
		const response = await (fetchImpl ?? fetch)(proxyUrl, {
			method: "HEAD",
			redirect: "manual",
			signal: withHardTimeout(signal, 5000),
		});
		const location = response.headers.get("location");
		if (!location) return proxyUrl;
		const resolved = new URL(location, proxyUrl);
		return resolved.protocol === "http:" || resolved.protocol === "https:" ? resolved.toString() : proxyUrl;
	} catch {
		return proxyUrl;
	}
}

async function finalizeGeminiSearchResult(
	result: GeminiSearchResult,
	fetchImpl: FetchImpl | undefined,
	signal: AbortSignal | undefined,
): Promise<GeminiSearchResult> {
	if (!result.answer && result.sources.length === 0) {
		throw new SearchProviderError("gemini", "Gemini API returned an empty grounded response", 502);
	}

	const redirectUrls = new Set<string>();
	for (const source of result.sources) {
		if (isGroundingRedirectUrl(source.url)) redirectUrls.add(source.url);
	}
	for (const citation of result.citations) {
		if (isGroundingRedirectUrl(citation.url)) redirectUrls.add(citation.url);
	}
	if (redirectUrls.size === 0) return result;

	signal?.throwIfAborted();
	const resolvedEntries = await Promise.all(
		[...redirectUrls].map(async url => [url, await resolveGroundingRedirect(url, fetchImpl, signal)] as const),
	);
	signal?.throwIfAborted();
	const resolvedUrls = new Map(resolvedEntries);
	for (const source of result.sources) {
		source.url = resolvedUrls.get(source.url) ?? source.url;
	}
	for (const citation of result.citations) {
		citation.url = resolvedUrls.get(citation.url) ?? citation.url;
	}

	const seenUrls = new Set<string>();
	let writeIndex = 0;
	for (const source of result.sources) {
		if (seenUrls.has(source.url)) continue;
		seenUrls.add(source.url);
		result.sources[writeIndex++] = source;
	}
	result.sources.length = writeIndex;
	return result;
}

async function callGeminiDeveloperSearch(
	apiKey: string,
	endpoint: GeminiDeveloperEndpoint,
	configuredHeaders: Record<string, string> | undefined,
	model: string,
	query: string,
	systemPrompt: string | undefined,
	maxOutputTokens: number | undefined,
	temperature: number | undefined,
	toolParams: GeminiToolParams,
	fetchImpl: FetchImpl | undefined,
	signal: AbortSignal | undefined,
	timeoutMs: number | undefined,
): Promise<GeminiSearchResult> {
	const normalizedSystemPrompt = systemPrompt?.toWellFormed();
	const requestBody: Record<string, unknown> = {
		contents: [
			{
				role: "user",
				parts: [{ text: query }],
			},
		],
		tools: buildGeminiRequestTools(toolParams),
		...(normalizedSystemPrompt && {
			systemInstruction: {
				parts: [{ text: normalizedSystemPrompt }],
			},
		}),
	};

	if (maxOutputTokens !== undefined || temperature !== undefined) {
		const generationConfig: Record<string, number> = {};
		if (maxOutputTokens !== undefined) {
			generationConfig.maxOutputTokens = maxOutputTokens;
		}
		if (temperature !== undefined) {
			generationConfig.temperature = temperature;
		}
		requestBody.generationConfig = generationConfig;
	}

	const response = await fetchWithRetry(() => `${endpoint.url}/models/${model}:streamGenerateContent?alt=sse`, {
		method: "POST",
		headers: {
			...configuredHeaders,
			...(endpoint.isCloudflareGateway
				? { "cf-aig-authorization": `Bearer ${apiKey}` }
				: { "x-goog-api-key": apiKey }),
			"Content-Type": "application/json",
			Accept: "text/event-stream",
		},
		body: JSON.stringify(requestBody),
		signal: withHardTimeout(signal, timeoutMs),
		fetch: fetchImpl,
		maxAttempts: MAX_RETRIES + 1,
		defaultDelayMs: attempt => BASE_DELAY_MS * 2 ** attempt,
		maxDelayMs: RATE_LIMIT_BUDGET_MS,
	});

	if (!response.ok) {
		const rawErrorText = await response.text();
		const errorText = apiKey ? rawErrorText.split(apiKey).join("[redacted]") : rawErrorText;
		const classified = classifyProviderHttpError("gemini", response.status, errorText);
		if (classified) throw classified;
		throw new SearchProviderError(
			"gemini",
			`Gemini Developer API error (${response.status}): ${errorText}`,
			response.status,
		);
	}

	if (!response.body) {
		throw new SearchProviderError("gemini", "Gemini API returned no response body", 500);
	}

	return finalizeGeminiSearchResult(await parseGeminiSearchStream(response.body, model), fetchImpl, signal);
}

/** One Interactions SSE event, narrowed to the fields grounded search reads. */
interface InteractionSearchEvent {
	event_type?: string;
	index?: number;
	delta?: {
		type?: string;
		text?: string;
		arguments?: { queries?: unknown };
		annotations?: InteractionAnnotation[];
	};
	interaction?: {
		model?: string;
		usage?: {
			total_input_tokens?: number;
			total_output_tokens?: number;
			total_tokens?: number;
			grounding_tool_count?: { type?: string; count?: number }[];
		};
	};
	error?: { message?: string; code?: string | number };
}

/** A `url_citation` on a `model_output` step; offsets are UTF-8 byte positions in that step's text. */
interface InteractionAnnotation {
	type?: string;
	url?: string;
	title?: string;
	start_index?: number;
	end_index?: number;
}

/** One grounded search on the per-user quota method. */
interface InteractionsSearchRequest {
	apiKey: string;
	headers: Record<string, string> | undefined;
	baseUrl: string;
	model: string;
	query: string;
	systemPrompt: string | undefined;
	maxOutputTokens: number | undefined;
	thinkingLevel: Effort | undefined;
	tools: GeminiToolParams;
	fetch: FetchImpl | undefined;
	signal: AbortSignal | undefined;
	timeoutMs: number | undefined;
}

/** Interactions tool list: `google_search` always, plus the requested code execution and URL context tools. */
function buildInteractionsSearchTools(params: GeminiToolParams): Record<string, unknown>[] {
	const tools: Record<string, unknown>[] = [{ ...params.google_search, type: "google_search" }];
	if (params.code_execution !== undefined) tools.push({ ...params.code_execution, type: "code_execution" });
	if (params.url_context !== undefined) tools.push({ ...params.url_context, type: "url_context" });
	return tools;
}

/**
 * Fold an Interactions stream into a search result: `model_output` text is the
 * answer, `google_search_call` arguments are the issued queries, and
 * `url_citation` annotations are both the sources and the cited spans.
 */
async function parseInteractionsSearchStream(
	body: ReadableStream<Uint8Array>,
	fallbackModel: string,
	signal: AbortSignal | undefined,
): Promise<GeminiSearchResult> {
	const texts = new Map<number, string>();
	const annotations: { step: number; annotation: InteractionAnnotation }[] = [];
	const searchQueries: string[] = [];
	let model = fallbackModel;
	let usage: SearchUsage | undefined;
	let completed = false;
	for await (const event of readSseJson<InteractionSearchEvent>(body, signal)) {
		if (event.event_type === "error") {
			const code = event.error?.code;
			throw new SearchProviderError(
				"gemini",
				`Gemini stream error${code === undefined ? "" : ` (${code})`}: ${event.error?.message ?? "unknown error"}`,
				typeof code === "number" ? code : 502,
			);
		}
		if (event.event_type === "interaction.completed") {
			completed = true;
			model = event.interaction?.model || model;
			const wire = event.interaction?.usage;
			if (wire) {
				const searches = wire.grounding_tool_count?.find(tool => tool.type === "google_search")?.count;
				usage = {
					inputTokens: wire.total_input_tokens ?? 0,
					outputTokens: wire.total_output_tokens ?? 0,
					totalTokens: wire.total_tokens ?? 0,
					...(searches === undefined ? {} : { searchRequests: searches }),
				};
			}
			continue;
		}
		const delta = event.delta;
		if (event.event_type !== "step.delta" || !delta) continue;
		const step = event.index ?? 0;
		if (delta.type === "text" && delta.text) {
			texts.set(step, (texts.get(step) ?? "") + delta.text);
		} else if (delta.type === "google_search_call" && Array.isArray(delta.arguments?.queries)) {
			for (const query of delta.arguments.queries) {
				if (typeof query === "string" && !searchQueries.includes(query)) searchQueries.push(query);
			}
		} else if (delta.type === "text_annotation_delta" && delta.annotations) {
			for (const annotation of delta.annotations) annotations.push({ step, annotation });
		}
	}
	if (!completed) {
		throw new SearchProviderError("gemini", "Gemini stream ended before the interaction completed", 502);
	}

	const sources: SearchSource[] = [];
	const citations: SearchCitation[] = [];
	const seenUrls = new Set<string>();
	const stepBytes = new Map<number, Uint8Array>();
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();
	for (const { step, annotation } of annotations) {
		const { url } = annotation;
		if (annotation.type !== "url_citation" || !url) continue;
		const title = annotation.title || url;
		if (!seenUrls.has(url)) {
			seenUrls.add(url);
			sources.push({ title, url });
		}
		let citedText: string | undefined;
		if (annotation.start_index !== undefined && annotation.end_index !== undefined) {
			let bytes = stepBytes.get(step);
			if (!bytes) {
				bytes = encoder.encode(texts.get(step) ?? "");
				stepBytes.set(step, bytes);
			}
			citedText = decoder.decode(bytes.subarray(annotation.start_index, annotation.end_index)) || undefined;
		}
		citations.push({ url, title, citedText });
	}
	return { answer: [...texts.values()].join(""), sources, citations, searchQueries, model, usage };
}

async function callGeminiInteractionsSearch(request: InteractionsSearchRequest): Promise<GeminiSearchResult> {
	const systemPrompt = request.systemPrompt?.toWellFormed();
	// `generation_config` has no sampling temperature and rejects unknown fields,
	// so a requested temperature is not sent.
	const body = {
		model: request.model,
		store: false,
		stream: true,
		...(systemPrompt ? { system_instruction: systemPrompt } : {}),
		tools: buildInteractionsSearchTools(request.tools),
		generation_config: {
			...(request.thinkingLevel ? { thinking_level: request.thinkingLevel } : {}),
			...(request.maxOutputTokens !== undefined ? { max_output_tokens: request.maxOutputTokens } : {}),
		},
		input: [{ type: "user_input", content: [{ type: "text", text: request.query.toWellFormed() }] }],
	};
	const response = await fetchWithRetry(`${request.baseUrl}${GOOGLE_INTERACTIONS_PATH}`, {
		method: "POST",
		headers: {
			...request.headers,
			// Google attributes plan traffic by this exact `omp/<semver>`; no header override may replace it.
			"User-Agent": USER_AGENT,
			Authorization: `Bearer ${request.apiKey}`,
			"Content-Type": "application/json",
			Accept: "text/event-stream",
		},
		body: JSON.stringify(body),
		signal: withHardTimeout(request.signal, request.timeoutMs),
		fetch: request.fetch,
		maxAttempts: MAX_RETRIES + 1,
		defaultDelayMs: attempt => BASE_DELAY_MS * 2 ** attempt,
		maxDelayMs: RATE_LIMIT_BUDGET_MS,
		shouldRetryResponse: isRetryableInteractionResponse,
	});
	if (!response.ok) {
		const refusal = await interactionRefusal(response, await response.text(), request.model);
		throw new SearchProviderError("gemini", refusal.message, response.status);
	}
	if (!response.body) {
		throw new SearchProviderError("gemini", "Gemini API returned no response body", 500);
	}
	return finalizeGeminiSearchResult(
		await parseInteractionsSearchStream(response.body, request.model, request.signal),
		request.fetch,
		request.signal,
	);
}

/**
 * Executes a web search using Google Gemini with Google Search grounding.
 */
export async function searchGemini(params: GeminiSearchParams): Promise<SearchResponse> {
	// Clamp like chat does so an unsupported level (`:xhigh` on a high-capped
	// family) lands on the nearest routed tier instead of the default wire id.
	const effort = clampThinkingLevelForModel(
		params.model,
		toReasoningEffort(concreteThinkingLevel(params.thinkingLevel)),
	);
	const selectedModel = resolveWireModelId(params.model, effort);
	// Gemini's googleSearch grounding forwards the query to Google Search, which
	// understands the classic operator set natively. Normalize directive aliases
	// (domain: → site:, since: → after:, …) to canonical Google forms; leave
	// directive-free queries byte-identical.
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const searchQuery = parsed.hasDirectives ? formatQuery(parsed, GOOGLE_QUERY_SYNTAX) : params.query;
	const vertexKey = vertexApiKey(params.authStorage, params.model);
	let result: GeminiSearchResult;

	if (vertexKey) {
		const configuredHeaders = await params.modelRegistry.resolveModelHeaders(params.model, params.signal);
		result = await callGeminiDeveloperSearch(
			vertexKey,
			{ url: VERTEX_EXPRESS_BASE_URL, isCloudflareGateway: false },
			configuredHeaders,
			selectedModel,
			searchQuery,
			params.system_prompt,
			params.max_output_tokens,
			params.temperature,
			{
				google_search: params.google_search,
				code_execution: params.code_execution,
				url_context: params.url_context,
			},
			params.fetch ?? wrapFetchForExtraCa(fetch),
			params.signal,
			params.timeoutMs,
		);
	} else if (params.model.api === "google-generative-ai") {
		const endpoint = resolveGeminiDeveloperEndpoint(params.model.baseUrl);
		const keyOrResolver = params.modelRegistry.resolver(params.model, params.sessionId);
		result = await withAuth(
			keyOrResolver,
			async storedApiKey => {
				const configuredHeaders = await params.modelRegistry.resolveModelHeaders(params.model, params.signal);
				const apiKey = endpoint.isCloudflareGateway ? parseCloudflareCredential(storedApiKey)?.token : storedApiKey;
				if (!apiKey) {
					throw new SearchProviderError("gemini", "Selected Gemini credential is empty", 401);
				}
				return callGeminiDeveloperSearch(
					apiKey,
					endpoint,
					configuredHeaders,
					selectedModel,
					searchQuery,
					params.system_prompt,
					params.max_output_tokens,
					params.temperature,
					{
						google_search: params.google_search,
						code_execution: params.code_execution,
						url_context: params.url_context,
					},
					params.fetch ?? wrapFetchForExtraCa(fetch),
					params.signal,
					params.timeoutMs,
				);
			},
			{
				signal: params.signal,
				missingKeyMessage: `No Gemini credentials found for selected provider "${params.model.provider}".`,
			},
		);
	} else if (params.model.api === "google-interactions") {
		const model = params.model;
		const baseUrl = (model.baseUrl.trim() || GOOGLE_INTERACTIONS_BASE_URL).replace(/\/+$/, "");
		result = await withAuth(
			params.modelRegistry.resolver(model, params.sessionId),
			async apiKey => {
				if (!apiKey) {
					throw new SearchProviderError("gemini", "Selected Gemini credential is empty", 401);
				}
				return callGeminiInteractionsSearch({
					apiKey,
					headers: await params.modelRegistry.resolveModelHeaders(model, params.signal),
					baseUrl,
					model: selectedModel,
					query: searchQuery,
					systemPrompt: params.system_prompt,
					maxOutputTokens: params.max_output_tokens,
					thinkingLevel: effort,
					tools: {
						google_search: params.google_search,
						code_execution: params.code_execution,
						url_context: params.url_context,
					},
					fetch: params.fetch ?? wrapFetchForExtraCa(fetch),
					signal: params.signal,
					timeoutMs: params.timeoutMs,
				});
			},
			{
				signal: params.signal,
				missingKeyMessage: `No Gemini credentials found for selected provider "${model.provider}".`,
			},
		);
	} else {
		throw new SearchProviderError(
			"gemini",
			`Selected model ${params.model.provider}/${params.model.id} does not use a Gemini grounding transport`,
			400,
		);
	}

	let sources = result.sources;

	if (params.num_results && sources.length > params.num_results) {
		sources = sources.slice(0, params.num_results);
	}

	return {
		provider: "gemini",
		answer: result.answer || undefined,
		sources,
		citations: result.citations.length > 0 ? result.citations : undefined,
		searchQueries: result.searchQueries.length > 0 ? result.searchQueries : undefined,
		usage: result.usage,
		model: result.model,
	};
}

/** Search provider for Google Gemini web search. */
export class GeminiProvider extends SearchProvider {
	readonly id = "gemini";
	readonly label = "Gemini";

	isAvailable(authStorage: AuthStorage, model?: Model<Api>): boolean {
		if (model) {
			if (model.api === "google-generative-ai" || model.api === "google-interactions") {
				return (
					authStorage.keys.source(model.provider) !== undefined || vertexApiKey(authStorage, model) !== undefined
				);
			}
			return false;
		}
		return authStorage.keys.source("google") !== undefined || !!$env.GOOGLE_CLOUD_API_KEY;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchGemini({
			query: params.query,
			parsedQuery: params.parsedQuery,
			system_prompt: params.systemPrompt,
			num_results: params.numSearchResults ?? params.limit,
			max_output_tokens: params.maxOutputTokens,
			temperature: params.temperature,
			google_search: params.googleSearch,
			code_execution: params.codeExecution,
			url_context: params.urlContext,
			signal: params.signal,
			timeoutMs: params.timeoutMs,
			authStorage: params.authStorage,
			model: params.model,
			thinkingLevel: params.thinkingLevel,
			modelRegistry: params.modelRegistry,
			sessionId: params.sessionId,
			fetch: params.fetch,
		});
	}
}
