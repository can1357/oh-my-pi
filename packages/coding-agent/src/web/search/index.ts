/**
 * Unified Web Search Tool
 *
 * Single tool supporting Anthropic, Perplexity, Exa, Brave, DeepSeek, Jina, Kimi, Gemini, Codex, Tavily, Kagi, Z.AI, SearXNG, and Synthetic
 * providers with provider-specific parameters exposed conditionally.
 */

import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { type Api, type AssistantMessage, type AuthStorage, type Model, tokenUsage } from "@oh-my-pi/pi-ai";
import type { FileTouchingTool } from "../../tools/earlier-calls";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { formatAge, formatCount, prompt, truncate } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../../config/auxiliary-model-policy";
import { ModelRegistry, getDisabledProviderIdsFromSettings } from "../../config/model-registry";
import { type RoleChainCandidate, resolveModelRoleValue, resolveRoleChain } from "../../config/model-resolver";
import { getRoleInfo, roleCandidatePool } from "../../config/model-roles";
import { settings, type Settings } from "../../config/settings";
import type { CustomTool, CustomToolContext } from "../../extensibility/custom-tools/types";
import webSearchSystemPrompt from "../../prompts/system/web-search.md" with { type: "text" };
import webSearchDescription from "../../prompts/tools/web-search.md" with { type: "text" };
import { journalCompletion, type ModelUsageLedger } from "../../session/model-usage-journal";
import { resolveConfiguredModelTarget } from "../../session/role-models";
import { discoverSessionAuthStorage as discoverAuthStorage } from "../../session/auth-broker-config";
import type { ToolSession } from "../../tools";
import { throwIfAborted } from "../../tools/tool-errors";
import { truncateForPrompt } from "../../tools/approval";
import { rankSnippets, type SnippetRankingCall } from "./passages";
import {
	formatSearchProviderFailure,
	formatSearchProviderFailures,
	getGroundedSearchProvider,
	getSearchProvider,
	type SearchParams,
	type SearchProvider,
	type SearchProviderFailure,
} from "./provider";
import { linkFullExcerpts, sessionSpillSaver } from "./excerpts";
import { geminiModelAvailable, vertexApiKey } from "./providers/gemini-availability";
import { rankXAIProviders, targetsX, xaiModelChain, xSearchAvailable } from "./providers/xai";
import { applyQueryConstraints, parseSearchQuery, scopeConstraints } from "./query";
import {
	DEFAULT_WEB_SEARCH_TIMEOUT_SECONDS,
	MAX_WEB_SEARCH_TIMEOUT_SECONDS,
	getSearchProviderLabel,
	SearchProviderError,
	SNIPPET_CHARS,
	type SearchFailureDetail,
	type SearchResponse,
	type SearchResultDetails,
} from "./types";

import {
	cfgProvidersWebKeyless,
	cfgProvidersWebSearchProviderChoice,
	cfgProvidersWebSearchTimeoutSeconds,
} from "../../session/settings";

/** Web search tool parameters schema */
export const webSearchSchema = type({
	query: "string",
	recency: "'day' | 'week' | 'month' | 'year'?",
	limit: "number?",
	max_tokens: "number?",
	temperature: "number?",
	num_search_results: "number?",
});

/**
 * Tool arguments. `provider` is advertised only while `providers.webSearchProviderChoice`
 * is on (see {@link WebSearchTool.parameters}), and honored only then: it names one
 * search family of the configured `web` chain.
 */
export type SearchToolParams = typeof webSearchSchema.infer & { provider?: string };

/** One-shot CLI search parameters. */
export interface SearchQueryParams extends SearchToolParams {
	/** Catalog selector for one-shot CLI searches; wins over `provider`. */
	model?: string;
}

/**
 * The search family a `web` chain entry belongs to, as the `provider` argument names it:
 * the engine id for `web/<engine>` (`hosted` for the session-model placeholder), else the
 * chat model's grounding (`xai`, `anthropic`, …), which groups its credential transports.
 */
function searchFamilyOf(model: Model<Api>): string | undefined {
	return modelKind(model) === "search" ? model.id : model.webSearch;
}

/** Distinct search families of the `web` chain `auto` walks, in chain order. */
function webChainFamilies(activeSettings: Settings, modelRegistry: ModelRegistry, authStorage: AuthStorage): string[] {
	const chain = resolveRoleChain("web", activeSettings, webCandidatePool(activeSettings, modelRegistry, authStorage));
	const families = new Set<string>();
	for (const candidate of chain) {
		const family = searchFamilyOf(candidate.model);
		if (family) families.add(family);
	}
	return [...families];
}

/**
 * Whether `--offline` lets a web-role model run: only hosted search on the
 * session model's own provider. Search-only catalog entries use the synthetic
 * "web" provider; their backend is not the session's model endpoint.
 */
function offlineEligible(model: Model<Api>, sessionModel: Model<Api> | undefined): boolean {
	return !!sessionModel && model.provider === sessionModel.provider && modelKind(model) !== "search";
}

/** Error result for a search that never reached a provider. */
function searchError(message: string): {
	content: Array<{ type: "text"; text: string }>;
	details: SearchResultDetails;
} {
	return {
		content: [{ type: "text" as const, text: `Error: ${message}` }],
		details: { response: { provider: "none", sources: [] }, error: message },
	};
}

/**
 * Format response for LLM consumption. `notes` lead the output (e.g. relaxed-constraint warnings); `snippets` replace
 * sources' snippets by index (Spotlight passages), the others cut to {@link SNIPPET_CHARS}.
 */
function formatForLLM(
	response: SearchResponse,
	notes: readonly string[] = [],
	snippets?: readonly (string | undefined)[],
): string {
	const parts: string[] = [];
	for (const note of notes) {
		parts.push(`Note: ${note}`);
	}

	if (response.answer) {
		parts.push(response.answer);
		if (response.sources.length > 0) {
			parts.push("\n## Sources");
			parts.push(formatCount("source", response.sources.length));
		}
	}

	for (const [i, src] of response.sources.entries()) {
		const age = formatAge(src.ageSeconds) || src.publishedDate;
		const agePart = age ? ` (${age})` : "";
		parts.push(`[${i + 1}] ${src.title}${agePart}\n    ${src.url}`);
		const passages = snippets?.[i];
		if (passages) {
			parts.push(`    ${passages}`);
			continue;
		}
		if (src.snippet) {
			parts.push(`    ${truncate(src.snippet, SNIPPET_CHARS)}`);
		}
	}

	if (response.citations && response.citations.length > 0) {
		parts.push("\n## Citations");
		parts.push(formatCount("citation", response.citations.length));
		for (const [i, citation] of response.citations.entries()) {
			const title = citation.title || citation.url;
			parts.push(`[${i + 1}] ${title}\n    ${citation.url}`);
			if (citation.citedText) {
				parts.push(`    ${truncate(citation.citedText, 240)}`);
			}
		}
	}

	if (response.relatedQuestions && response.relatedQuestions.length > 0) {
		parts.push("\n## Related");
		parts.push(formatCount("question", response.relatedQuestions.length));
		for (const q of response.relatedQuestions) {
			parts.push(`- ${q}`);
		}
	}

	if (response.searchQueries && response.searchQueries.length > 0) {
		parts.push(`Search queries: ${response.searchQueries.length}`);
		for (const query of response.searchQueries.slice(0, 3)) {
			parts.push(`- ${truncate(query, 120)}`);
		}
	}

	return parts.join("\n");
}

/** Longest failure reason a fallback note quotes, the cap source snippets get; provider errors can carry whole response bodies. */
const MAX_FALLBACK_REASON_CHARS = 240;

/** Failed candidates as tool details record them and the fallback note quotes them: reason flattened and capped. */
function failureDetails(failures: readonly SearchProviderFailure[]): SearchFailureDetail[] {
	return failures.map(({ provider, error }): SearchFailureDetail => {
		const reason = formatSearchProviderFailure(error, provider).replace(/\s+/g, " ").trim().replace(/\.$/, "");
		return {
			provider: provider.id,
			label: provider.label,
			reason: truncate(reason, MAX_FALLBACK_REASON_CHARS),
			...(error instanceof SearchProviderError && error.status !== undefined ? { status: error.status } : {}),
		};
	});
}

/**
 * Note naming the candidates that failed before `served` answered. Without it a
 * fallback engine's results read as the preferred provider's, e.g. web pages
 * standing in for an X search.
 */
function fallbackNotes(failed: readonly SearchFailureDetail[], served: { label: string }): string[] {
	if (failed.length === 0) return [];
	return [`answered by ${served.label} after ${failed.map(f => `${f.label} failed (${f.reason})`).join(" and ")}`];
}

/** How long an engine that answered HTTP 429 is skipped by the automatic chain. */
const RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000;
/**
 * Engines (`provider/id`) that answered HTTP 429, with when the automatic chain may
 * try them again. A keyless engine's free tier (Parallel, Exa) rate-limits for minutes,
 * so retrying it on every call only adds the 429's latency before the fallback answers.
 */
const rateLimitedUntil = new Map<string, number>();

function hasRenderableSearchContent(response: SearchResponse): boolean {
	if (response.answer?.trim()) return true;
	if (response.sources.length > 0) return true;
	if (response.citations?.length) return true;
	if (response.relatedQuestions?.some(question => question.trim())) return true;
	if (response.searchQueries?.some(query => query.trim())) return true;
	return false;
}

interface ExecuteSearchOptions {
	authStorage: AuthStorage;
	modelRegistry?: ModelRegistry;
	sessionId?: string;
	/** The session's active model; `web/hosted` searches through it. */
	sessionModel?: Model<Api>;
	settings?: Settings;
	signal?: AbortSignal;
	/**
	 * One-shot CLI catalog selector (`omp q --model`); wins over `params.provider`. Kept out of the
	 * tool arguments so a model-issued call cannot smuggle it in through an undeclared field.
	 */
	model?: string;
	/** Session journal each provider response's usage is billed to; unjournaled when omitted. */
	usageLedger?: Partial<ModelUsageLedger>;
	/** The agent's call whose long snippets Spotlight may show as passages; heads only when omitted. */
	spotlight?: SnippetRankingCall;
}

/**
 * A provider response's token usage as an assistant message for the session's usage journal, or
 * `undefined` when the provider reported neither input nor output tokens. Search usage carries no
 * cache breakdown and no billed amount, so the cost is the catalog price of the reported tokens:
 * per-search fees are not in it, and a search-only engine without token rates prices at zero.
 */
function searchUsageMessage(
	model: Model<Api>,
	response: SearchResponse,
	duration: number,
): AssistantMessage | undefined {
	const reported = response.usage;
	if (!reported || (reported.inputTokens === undefined && reported.outputTokens === undefined)) return undefined;
	const usage = tokenUsage(reported.inputTokens, reported.outputTokens);
	// A provider's total can count token classes (reasoning, cached input) the split leaves out.
	if (reported.totalTokens !== undefined && reported.totalTokens > usage.totalTokens) {
		usage.totalTokens = reported.totalTokens;
	}
	calculateCost(model, usage);
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: response.provider,
		model: response.model ?? model.id,
		usage,
		stopReason: "stop",
		timestamp: Date.now(),
		duration,
	};
}

function isHostedPlaceholder(model: Model<Api>): boolean {
	return model.provider === "web" && model.id === "hosted";
}

/**
 * Expand the `web/hosted` placeholder into models on the session's own
 * provider, which bill the credential the session already uses: first the
 * session model's cheaper `webSearchModel` swap, then the session model itself.
 * A swap the host does not expose is skipped; a failing swap falls through to
 * the session model. Left unexpanded when neither can search.
 *
 * The registry gives a disabled provider's model no credential, but GOOGLE_CLOUD_API_KEY does not come
 * from the registry, so a session model on a disabled `google` that would search on it is dropped here.
 */
function expandHostedCandidate(
	candidate: RoleChainCandidate,
	sessionModel: Model<Api> | undefined,
	pool: Model<Api>[],
	activeSettings: Settings,
	authStorage: AuthStorage,
): RoleChainCandidate[] {
	if (!isHostedPlaceholder(candidate.model) || !sessionModel) return [candidate];
	const swap = resolveConfiguredModelTarget(sessionModel.webSearchModel, sessionModel, pool);
	const distinctSwap = swap?.provider === sessionModel.provider && swap.id === sessionModel.id ? undefined : swap;
	const disabled = getDisabledProviderIdsFromSettings(activeSettings);
	const models = [distinctSwap, sessionModel].filter(
		(model): model is Model<Api> =>
			!!model?.webSearch && !(disabled.has(model.provider) && vertexApiKey(authStorage, model) !== undefined),
	);
	if (models.length === 0) return [candidate];
	return models.map(model => ({ ...candidate, model }));
}

/**
 * Move the chain's xAI-grounded candidates to the front, keeping their order,
 * or prepend {@link xaiModelChain} when the chain has none. Unchanged without
 * xAI credentials.
 */
function preferXAI(
	chain: RoleChainCandidate[],
	modelRegistry: ModelRegistry,
	activeSettings: Settings,
): RoleChainCandidate[] {
	const xai = chain.filter(candidate => candidate.model.webSearch === "xai");
	if (xai.length > 0) return [...xai, ...chain.filter(candidate => candidate.model.webSearch !== "xai")];
	return [...xaiModelChain(modelRegistry, activeSettings).map(model => ({ model, explicit: false })), ...chain];
}

function isHackerNewsEngine(model: Model<Api>): boolean {
	return model.provider === "web" && model.id === "hackernews";
}

/**
 * Move the chain's `web/hackernews` candidate to the front, or prepend the
 * pool's as an automatic candidate when the chain has none.
 */
function preferHackerNews(chain: RoleChainCandidate[], pool: Model<Api>[]): RoleChainCandidate[] {
	const listed = chain.filter(candidate => isHackerNewsEngine(candidate.model));
	if (listed.length > 0) return [...listed, ...chain.filter(candidate => !isHackerNewsEngine(candidate.model))];
	const model = pool.find(isHackerNewsEngine);
	return model ? [{ model, explicit: false }, ...chain] : chain;
}

/**
 * The web role's candidates: the registry's available models, plus the google models that Gemini web
 * search takes on GOOGLE_CLOUD_API_KEY alone. The registry lists `google` only with a Developer API key
 * (model-registry.ts, #createProviderAvailabilityCheck), so without this the Vertex endpoint is never reached.
 * A provider the disabledProviders setting lists stays out, as the registry keeps it out.
 */
function webCandidatePool(activeSettings: Settings, modelRegistry: ModelRegistry, authStorage: AuthStorage): Model[] {
	const pool = roleCandidatePool("web", activeSettings, modelRegistry);
	const accepts = getRoleInfo("web", activeSettings).accepts;
	const disabled = getDisabledProviderIdsFromSettings(activeSettings);
	const listed = new Set(pool.map(model => `${model.provider}/${model.id}`));
	const vertex: Model[] = [];
	for (const model of modelRegistry.getProviderModels("google")) {
		if (disabled.has(model.provider) || listed.has(`${model.provider}/${model.id}`) || !accepts(model)) continue;
		if (geminiModelAvailable(authStorage, model)) vertex.push(model);
	}
	return vertex.length > 0 ? [...pool, ...vertex] : pool;
}

/** Execute web search */
async function executeSearch(
	toolCallId: string,
	params: SearchToolParams,
	options: ExecuteSearchOptions,
): Promise<{ content: Array<{ type: "text"; text: string }>; details: SearchResultDetails }> {
	const { authStorage, sessionId, signal } = options;
	// The session's own settings (an ACP session's project, a subagent overlay) win over the process global.
	const activeSettings = options.settings ?? settings;
	const modelRegistry =
		options.modelRegistry ?? new ModelRegistry(authStorage, undefined, { settings: activeSettings });
	using _temporaryRegistry = options.modelRegistry ? undefined : modelRegistry;
	const pool = webCandidatePool(activeSettings, modelRegistry, authStorage);
	const selector = options.model || undefined;
	// A CLI `model` selector wins over `provider`. The argument is honored only while the user opted
	// in; otherwise (or for `auto`) the whole configured chain runs.
	const family =
		!selector &&
		params.provider !== undefined &&
		params.provider !== "auto" &&
		cfgProvidersWebSearchProviderChoice.get(activeSettings)
			? params.provider
			: undefined;
	// A pinned request names its backend; the X/HN chain reorders do not apply.
	const pinned = selector !== undefined || family !== undefined;
	const offline = cfgOffline.get(activeSettings);
	let candidates: RoleChainCandidate[];
	if (selector) {
		const resolved = resolveModelRoleValue(selector, pool, { settings: activeSettings });
		candidates = resolved.model
			? [{ model: resolved.model, explicit: true, thinkingLevel: resolved.thinkingLevel }]
			: [];
	} else {
		candidates = resolveRoleChain("web", activeSettings, pool);
		if (family !== undefined) {
			// The chain is the allowlist: a family pin narrows it, falling back only within the family.
			candidates = candidates.filter(candidate => searchFamilyOf(candidate.model) === family);
			if (candidates.length === 0) {
				return searchError(
					`${getSearchProviderLabel(family)} is not in the configured web search chain (modelRoles.web / retry.fallbackChains.web). Omit the provider argument to use the configured chain.`,
				);
			}
		}
	}
	const parsedQuery = parseSearchQuery(params.query);
	let expanded = rankXAIProviders(
		candidates.flatMap(candidate =>
			expandHostedCandidate(candidate, options.sessionModel, pool, activeSettings, authStorage),
		),
		candidate => candidate.model,
		activeSettings,
	);
	// Only xAI reaches X posts; X-only queries try it first even when the role prefers another engine.
	if (!pinned && targetsX(parsedQuery)) expanded = preferXAI(expanded, modelRegistry, activeSettings);
	// General engines index HN threads sparsely and late; a query whose every
	// `site:` is Hacker News (with or without a path) tries the HN Search API first.
	const hnOnly =
		parsedQuery.sites.length > 0 && parsedQuery.sites.every(site => site.split("/", 1)[0] === "news.ycombinator.com");
	if (!pinned && hnOnly) expanded = preferHackerNews(expanded, pool);

	let timeoutMs = DEFAULT_WEB_SEARCH_TIMEOUT_SECONDS * 1_000;
	try {
		const configuredSeconds = cfgProvidersWebSearchTimeoutSeconds.get(activeSettings);
		if (Number.isFinite(configuredSeconds) && configuredSeconds > 0) {
			timeoutMs = Math.ceil(Math.min(configuredSeconds, MAX_WEB_SEARCH_TIMEOUT_SECONDS) * 1_000);
		}
	} catch {
		// Preserve the default for one-shot callers that do not initialize Settings.
	}

	// Only a one-shot CLI selector reaches a keyless service once the user turned them off; a
	// model-chosen `provider` stays behind the gate.
	const keylessAllowed = selector !== undefined || cfgProvidersWebKeyless.get(activeSettings);
	let keylessSkipped = false;
	const failures: SearchProviderFailure[] = [];
	let availableProviderCount = 0;
	let lastProvider: { id: string; label: string } | undefined;
	let failedResponseProvider: SearchResponse["provider"] = "none";
	const scope = parsedQuery.hasConstraints ? scopeConstraints(parsedQuery) : undefined;
	/**
	 * Engines that answered, but with nothing inside the query's scope directives. Also in
	 * `failures`, so an engine that answers later names them in its fallback note.
	 */
	const scopeMisses: { provider: SearchProvider; error: SearchProviderError }[] = [];
	// The tool result holds the text; this is the only place a search's tokens reach session totals.
	const journal = journalCompletion(options.usageLedger, { purpose: "web-search", usageOnly: true });
	for (const candidate of expanded) {
		if (offline && !offlineEligible(candidate.model, options.sessionModel)) continue;
		let provider: SearchProvider | undefined;
		const candidateMeta = { id: candidate.model.id, label: candidate.model.name };
		lastProvider = candidateMeta;
		const engineKey = `${candidate.model.provider}/${candidate.model.id}`;
		const cooldownEnds = rateLimitedUntil.get(engineKey);
		// Only a one-shot CLI selector retries an engine inside its rate-limit cooldown.
		if (cooldownEnds !== undefined && selector === undefined) {
			if (cooldownEnds > Date.now()) {
				const minutes = RATE_LIMIT_COOLDOWN_MS / 60_000;
				failures.push({
					provider: candidateMeta,
					error: new Error(`skipped: rate-limited (429) within the last ${minutes} minutes`),
				});
				continue;
			}
			rateLimitedUntil.delete(engineKey);
		}
		try {
			const model = candidate.model;
			if (isHostedPlaceholder(model)) {
				if (!candidate.explicit) continue;
				throw new Error("The session model has no web search grounding.");
			}
			if (modelKind(model) === "search") {
				provider = await getSearchProvider(model.id);
			} else if (model.webSearch) {
				provider = await getGroundedSearchProvider(model.webSearch);
			} else {
				throw new Error(`Model ${model.provider}/${model.id} does not support web search`);
			}
			if (!keylessAllowed && (await provider.isKeyless(authStorage, model))) {
				keylessSkipped = true;
				continue;
			}
			lastProvider = provider;
			// An extension may own the request for its provider's grounded models: it can search wherever that provider
			// has a credential, whatever api the grounding backend itself serves. Standalone engines (`web/*`) keep their
			// own backend checks.
			const extensionSearch = modelRegistry.getProviderWebSearch(model.provider);
			const available =
				extensionSearch && modelKind(model) !== "search"
					? authStorage.keys.source(model.provider) !== undefined
					: candidate.explicit
						? await provider.isExplicitlyAvailable(authStorage, model)
						: await provider.isAvailable(authStorage, model);
			if (!available && !candidate.explicit) continue;
			if (!available && candidate.explicit) {
				throw new SearchProviderError(
					provider.id,
					`${provider.label} web search is unavailable. Configure its credentials or select the automatic provider chain.`,
				);
			}
			availableProviderCount++;
			lastProvider = provider;

			const sentAt = Date.now();
			const searchParams: SearchParams = {
				query: params.query,
				parsedQuery,
				limit: params.limit,
				recency: params.recency,
				systemPrompt: webSearchSystemPrompt,
				maxOutputTokens: params.max_tokens,
				numSearchResults: params.num_search_results,
				temperature: params.temperature,
				signal,
				timeoutMs,
				authStorage,
				model,
				thinkingLevel: candidate.thinkingLevel,
				modelRegistry,
				explicit: candidate.explicit,
				keylessAllowed,
				sessionId,
			};
			const response = await (extensionSearch ? extensionSearch(searchParams) : provider.search(searchParams));
			// Before any rejection below: a response a later check discards was still billed.
			const billed = searchUsageMessage(model, response, Date.now() - sentAt);
			if (billed) journal?.(billed);

			// A host that silently drops the hosted search tool still answers from the
			// model's weights; without sources that answer is not a search result.
			if (modelKind(model) !== "search" && response.sources.length === 0 && !response.citations?.length) {
				throw new SearchProviderError(
					provider.id,
					`${provider.label} returned no sources; ${model.provider}/${model.id} may not support hosted web search.`,
					204,
				);
			}

			// Constraint pass over whatever the provider returned: enforce the
			// directives the provider could not (or only partially) honor natively.
			// Scope directives (site:/inurl:/exclusions) hold even when nothing is
			// left, and also filter citations; intitle:/filetype:/date relax when they
			// would wipe out every result. Answer text cannot be filtered, so it is
			// flagged when sources it may draw on were removed.
			let finalResponse = response;
			const constraintNotes: string[] = [];
			if (parsedQuery.hasConstraints && (response.sources.length > 0 || response.citations?.length)) {
				const filtered = applyQueryConstraints(response.sources, parsedQuery);
				const citations = scope ? response.citations?.filter(scope.matches) : response.citations;
				if (filtered.sources.length !== response.sources.length || citations !== response.citations) {
					finalResponse = {
						...response,
						sources: filtered.sources,
						...(citations === undefined ? {} : { citations }),
					};
				}
				for (const label of filtered.dropped) {
					constraintNotes.push(`no results matched \`${label}\`; the constraint was relaxed`);
				}
				if (scope) {
					if (filtered.sources.length === 0 && !citations?.length) {
						const miss = {
							provider,
							error: new SearchProviderError(provider.id, `no results inside \`${scope.label}\``, 204),
						};
						failures.push(miss);
						scopeMisses.push(miss);
						continue;
					}
					const offScope =
						response.sources.filter(source => !scope.matches(source)).length +
						(response.citations?.length ?? 0) -
						(citations?.length ?? 0);
					if (response.answer?.trim() && offScope > 0) {
						constraintNotes.push(
							`removed ${formatCount("source", offScope)} outside \`${scope.label}\`; the answer text is unfiltered and may draw on them`,
						);
					}
				}
			}
			if (modelKind(model) !== "search" && finalResponse.answer?.trim()) {
				constraintNotes.unshift(
					`synthesized answer by ${model.provider}/${model.id} hosted search, not a result list; check claims against the cited sources`,
				);
			}

			if (!hasRenderableSearchContent(finalResponse)) {
				throw new SearchProviderError(provider.id, `${provider.label} returned no renderable search content.`, 204);
			}

			const failed = failureDetails(failures);
			const notes = [...fallbackNotes(failed, provider), ...constraintNotes];
			const render = (snippets?: readonly (string | undefined)[]) => formatForLLM(finalResponse, notes, snippets);
			const ranked = await rankSnippets(
				options.spotlight,
				toolCallId,
				params,
				finalResponse.sources,
				render,
				signal,
			);

			return {
				content: [{ type: "text" as const, text: ranked?.text ?? render() }],
				details: {
					response: finalResponse,
					...(failed.length > 0 ? { failures: failed } : {}),
					...(ranked ? { spotlight: ranked.spotlight } : {}),
				},
			};
		} catch (error) {
			// Surface user-initiated cancellation immediately so the session sees
			// a clean abort instead of a generic "all providers failed" message.
			// Without this, an AbortError from `fetch()` is treated as a provider
			// failure and the loop falls through to the next provider (or to the
			// summary error), masking the cancellation.
			throwIfAborted(signal);
			failedResponseProvider = provider?.id ?? "none";
			failures.push({ provider: provider ?? candidateMeta, error });
			if (error instanceof SearchProviderError && error.status === 429) {
				rateLimitedUntil.set(engineKey, Date.now() + RATE_LIMIT_COOLDOWN_MS);
			}
		}
	}

	if (scope && scopeMisses.length > 0) {
		// Engines answered, just not inside the requested scope: an empty result, not an error.
		const searched = scopeMisses.map(miss => miss.provider.label).join(", ");
		const failed = failureDetails(failures.filter(failure => !scopeMisses.some(miss => miss === failure)));
		const text = [
			...fallbackNotes(failed, { label: searched }).map(note => `Note: ${note}`),
			`No results from ${searched} matched \`${scope.label}\`.`,
		].join("\n");
		const response: SearchResponse = { provider: scopeMisses[0]!.provider.id, sources: [] };
		return {
			content: [{ type: "text" as const, text }],
			details: failed.length > 0 ? { response, failures: failed } : { response },
		};
	}

	if (availableProviderCount === 0 && failures.length === 0) {
		const message = offline
			? "No web search backend is available on the active model's provider under --offline."
			: selector
				? `No web search model matches selector "${selector}".`
				: keylessSkipped
					? family !== undefined
						? `${getSearchProviderLabel(family)} web search would reach a third-party service you hold no credential for, and providers.webKeyless is off. Configure its credential, turn providers.webKeyless on, or omit the provider argument to use the configured chain.`
						: "No configured web search service is available, and providers.webKeyless is off. Configure a search credential or turn providers.webKeyless on."
					: family !== undefined
						? `${getSearchProviderLabel(family)} web search is unavailable. Configure its credentials or omit the provider argument to use the configured chain.`
						: "No web search model configured.";
		return searchError(message);
	}

	const lastFailure = failures[failures.length - 1];
	const baseMessage = lastFailure
		? formatSearchProviderFailure(lastFailure.error, lastFailure.provider)
		: `Unknown error from ${lastProvider?.label ?? "web search provider"}`;
	const message =
		failures.length > 1 ? `All web search providers failed: ${formatSearchProviderFailures(failures)}` : baseMessage;

	return {
		content: [{ type: "text" as const, text: `Error: ${message}` }],
		details: {
			response: { provider: failedResponseProvider, sources: [] },
			error: message,
			failures: failureDetails(failures),
		},
	};
}

export interface RunSearchQueryOptions {
	authStorage?: AuthStorage;
	modelRegistry?: ModelRegistry;
	sessionId?: string;
	sessionModel?: Model<Api>;
	settings?: Settings;
	signal?: AbortSignal;
}

/**
 * Execute a web search query for CLI/testing workflows.
 *
 * `authStorage` may be omitted; in that case we discover one via the standard
 * factory (`discoverAuthStorage`), which honours `OMP_AUTH_BROKER_URL` and
 * otherwise opens the local SQLite credential store.
 */
export async function runSearchQuery(
	params: SearchQueryParams,
	options: RunSearchQueryOptions = {},
): Promise<{ content: Array<{ type: "text"; text: string }>; details: SearchResultDetails }> {
	const createdAuthStorage = options.authStorage || options.modelRegistry ? undefined : await discoverAuthStorage();
	const authStorage = options.authStorage ?? options.modelRegistry?.authStorage ?? createdAuthStorage;
	if (!authStorage) {
		throw new Error("Failed to initialize authentication storage");
	}
	try {
		const { model, ...toolParams } = params;
		return await executeSearch("cli-web-search", toolParams, {
			authStorage,
			modelRegistry: options.modelRegistry,
			model,
			sessionId: options.sessionId,
			sessionModel: options.sessionModel,
			settings: options.settings,
			signal: options.signal,
		});
	} finally {
		createdAuthStorage?.close();
	}
}

/** Description without the X operators, for hosts without a model registry. */
const plainDescription = prompt.render(webSearchDescription);

/**
 * Description rendered on first read with a model registry, then reused for
 * the process: re-checking xAI auth per read would rewrite the tool
 * description, and invalidate the prompt cache, whenever auth changes.
 */
let registryDescription: string | undefined;

/** Approval prompt rows for a search: the query it would send to a provider. */
function formatSearchApprovalDetails(args: unknown): string[] {
	const query = (args as Partial<SearchToolParams> | null | undefined)?.query;
	return [`Query: ${typeof query === "string" ? truncateForPrompt(query) : "(missing)"}`];
}

/**
 * Web search tool implementation.
 *
 * Supports the configured web model role chain with automatic fallback.
 */
export class WebSearchTool implements AgentTool<typeof webSearchSchema, SearchResultDetails>, FileTouchingTool {
	readonly name = "web_search";
	readonly approval = "read" as const;
	readonly formatApprovalDetails = formatSearchApprovalDetails;
	/** Touches no file: later edits need not wait for the search. */
	touchedFiles(): readonly string[] {
		return [];
	}
	readonly label = "Web Search";
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly summary = "Search the web for up-to-date information";

	#session: ToolSession;
	/** Schema with the `provider` enum, built at the first read with the opt-in on, then kept stable for the prompt cache. */
	#providerChoiceSchema: typeof webSearchSchema | undefined;

	constructor(session: ToolSession) {
		this.#session = session;
	}

	/**
	 * Adds `provider` while `providers.webSearchProviderChoice` is on: `auto` plus the search
	 * families of the `web` chain `auto` walks, so the model only chooses among engines the
	 * user configured.
	 */
	get parameters(): typeof webSearchSchema {
		const activeSettings = this.#session.settings ?? settings;
		const modelRegistry = this.#session.modelRegistry;
		if (!modelRegistry || !cfgProvidersWebSearchProviderChoice.get(activeSettings)) return webSearchSchema;
		if (!this.#providerChoiceSchema) {
			const families = webChainFamilies(
				activeSettings,
				modelRegistry,
				this.#session.authStorage ?? modelRegistry.authStorage,
			);
			// No usable chain yet (models still loading): offer nothing, and look again next read.
			if (families.length === 0) return webSearchSchema;
			// Same inferred shape at the call sites: `SearchToolParams` already carries `provider?: string`.
			this.#providerChoiceSchema = webSearchSchema.merge({
				"provider?": type
					.enumerated("auto", ...families)
					.describe(
						"search engine for this request, from the user's configured web chain; omit or auto walks the whole chain with fallback. A named engine never falls back to another: report its failure, and retry without provider only when another engine is acceptable",
					),
			}) as unknown as typeof webSearchSchema;
		}
		return this.#providerChoiceSchema;
	}

	/** Advertises X search operators when xAI credentials existed at the process's first read. */
	get description(): string {
		const modelRegistry = this.#session.modelRegistry;
		if (!modelRegistry) return plainDescription;
		registryDescription ??= prompt.render(webSearchDescription, { xSearch: xSearchAvailable(modelRegistry) });
		return registryDescription;
	}

	async execute(
		_toolCallId: string,
		params: SearchToolParams,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<SearchResultDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<SearchResultDetails>> {
		const authStorage = this.#session.authStorage ?? (await discoverAuthStorage());
		const sessionId = this.#session.getSessionId?.() ?? undefined;
		const result = await executeSearch(_toolCallId, params, {
			authStorage,
			modelRegistry: this.#session.modelRegistry,
			spotlight: { tool: this, session: this.#session, context },
			sessionId,
			sessionModel: this.#session.getActiveModel?.(),
			settings: this.#session.settings,
			signal,
			usageLedger: this.#session.sessionManager,
		});
		return linkFullExcerpts(
			result,
			sessionSpillSaver(this.#session),
			context?.toolSecrets?.sanitizeText ?? this.#session.obfuscate,
		);
	}
}

/** Web search tool as CustomTool for consumers embedding the custom-tool API. */
export const webSearchCustomTool: CustomTool<typeof webSearchSchema, SearchResultDetails> = {
	name: "web_search",
	label: "Web Search",
	description: plainDescription,
	parameters: webSearchSchema,

	approval: "read",
	formatApprovalDetails: formatSearchApprovalDetails,
	async execute(
		toolCallId: string,
		params: SearchToolParams,
		_onUpdate,
		ctx: CustomToolContext,
		signal?: AbortSignal,
	) {
		const authStorage = ctx.modelRegistry?.authStorage ?? (await discoverAuthStorage());
		const sessionId = ctx.sessionManager.getSessionId();
		return executeSearch(toolCallId, params, {
			authStorage,
			modelRegistry: ctx.modelRegistry,
			sessionId,
			sessionModel: ctx.model,
			signal,
		});
	},
};

export function getSearchTools(): CustomTool<typeof webSearchSchema, SearchResultDetails>[] {
	return [webSearchCustomTool];
}

export { getSearchProvider } from "./provider";
export type { SearchProviderId as SearchProvider, SearchResponse } from "./types";
