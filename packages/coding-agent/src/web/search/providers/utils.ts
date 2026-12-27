import type { Api, Model } from "@oh-my-pi/pi-ai";
import { mapOpenAIReasoningEffort } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import { type ConfiguredThinkingLevel } from "../../../utils/render-utils";
import { concreteThinkingLevel, toReasoningEffort } from "../../../thinking/levels";
import { readBoundedBody } from "@oh-my-pi/pi-utils/bounded-json";
import { debug } from "@oh-my-pi/pi-utils/logger";
import type { AgentStorageApi } from "../../../session/agent-storage";
import { DEFAULT_WEB_SEARCH_TIMEOUT_SECONDS, SearchProviderError } from "../../../web/search/types";
import { SEARCH_PROVIDER_LABELS, type SearchProviderId, type SearchSource } from "../types";
import { decodeBody } from "../../response-body";
import { formatQuery, type QuerySyntax, type StructuredQuery } from "../query";
import { dateToAgeSeconds } from "../utils";

/**
 * Search for an API credential by checking an env-derived key first,
 * then falling back to agent.db stored credentials for the given providers.
 *
 * The caller MUST supply an open {@link AgentStorage} handle so the helper
 * never reaches out to global filesystem state; both the unified web_search
 * chain and one-shot CLI calls open storage exactly once and thread it
 * through every provider.
 *
 * @param storage - Open agent storage handle
 * @param envKey - Pre-resolved environment variable value (or null)
 * @param storageProviders - Provider names to look up in AgentStorage
 */
export async function findCredential(
	storage: AgentStorageApi | null | undefined,
	envKey: string | null | undefined,
	...storageProviders: string[]
): Promise<string | null> {
	if (envKey) return envKey;
	if (!storage) return null;

	try {
		for (const provider of storageProviders) {
			const records = await storage.listAuthCredentials(provider);
			for (const record of records) {
				const credential = record.credential;
				if (credential.type === "api_key" && credential.key.trim().length > 0) {
					return credential.key;
				}
				if (credential.type === "oauth" && credential.access.trim().length > 0) {
					return credential.access;
				}
			}
		}
	} catch {
		debug("Could not read stored credentials for web provider", { providers: storageProviders });
		return null;
	}

	return null;
}

/**
 * The 60-second default tolerates legitimate slow LLM-mediated responses
 * (Anthropic web_search_20250305, Perplexity, Gemini, Codex) while bounding
 * Windows stalls when Bun's `AbortSignal` fails to propagate. Callers may
 * configure a longer provider deadline, capped at five minutes by the
 * dispatcher; pure search APIs typically settle far faster.
 */
export const SEARCH_HARD_TIMEOUT_MS = DEFAULT_WEB_SEARCH_TIMEOUT_SECONDS * 1_000;

/**
 * Compose a caller-supplied {@link AbortSignal} with a hard timeout so an
 * outbound `fetch()` is guaranteed to settle within `ms` even when the
 * runtime fails to propagate cancellation to the underlying transport.
 *
 * Bun's WinHTTP backend on Windows is known to ignore `AbortSignal` once a
 * TCP/TLS connection stalls (oven-sh/bun#15275, oven-sh/bun#18536); without
 * this safety net a stalled web-search request freezes the entire session
 * because the user's Esc is never delivered to the native layer.
 *
 * @param signal - Caller cancellation signal, if any.
 * @param ms - Hard timeout in milliseconds. Defaults to {@link SEARCH_HARD_TIMEOUT_MS}.
 */
export function withHardTimeout(signal: AbortSignal | undefined, ms: number = SEARCH_HARD_TIMEOUT_MS): AbortSignal {
	const timeout = AbortSignal.timeout(ms);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Deadlines for {@link fanOutWithDeadlines}. */
export interface FanOutDeadlines {
	/** Past this point the fan-out returns as soon as one task has succeeded. */
	softMs: number;
	/** Past this point the fan-out returns whatever it has, even nothing. */
	hardMs: number;
}

/** What a deadline-bounded fan-out collected when it resolved. */
export interface FanOutOutcome<T> {
	/** Result per task index; `undefined` for a task that failed or was still running. */
	results: (T | undefined)[];
	/** Failed tasks in settlement order. A task in neither list was still running when the race resolved. */
	failures: { index: number; error: unknown }[];
}

/**
 * Run `tasks` in parallel and return at the earliest of three exits: every
 * task settled; the soft deadline elapsed with at least one success in hand;
 * the hard deadline elapsed regardless. If the soft deadline fires before any
 * task has succeeded, the fan-out keeps waiting (up to the hard cap) for the
 * first success, so a slow field degrades to fewer answers rather than none.
 * Each task gets `signal` composed with a straggler signal that aborts once
 * the race resolves; failures are collected, never thrown.
 */
export async function fanOutWithDeadlines<T>(
	tasks: readonly ((signal: AbortSignal) => Promise<T>)[],
	signal: AbortSignal,
	deadlines: FanOutDeadlines,
): Promise<FanOutOutcome<T>> {
	const straggler = new AbortController();
	const taskSignal = AbortSignal.any([signal, straggler.signal]);
	// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
	const results: (T | undefined)[] = new Array(tasks.length);
	const failures: FanOutOutcome<T>["failures"] = [];
	const firstSuccess = Promise.withResolvers<void>();
	const all = Promise.all(
		tasks.map(async (task, index) => {
			try {
				results[index] = await task(taskSignal);
				firstSuccess.resolve();
			} catch (error) {
				failures.push({ index, error });
			}
		}),
	);

	await Promise.race([all, Bun.sleep(deadlines.softMs)]);
	if (!results.some(result => result !== undefined) && failures.length < tasks.length) {
		await Promise.race([all, firstSuccess.promise, Bun.sleep(Math.max(0, deadlines.hardMs - deadlines.softMs))]);
	}
	straggler.abort();
	// Snapshot: stragglers settling after the abort must not change what the caller sees.
	return { results: [...results], failures: [...failures] };
}

/**
 * Wire `reasoning.effort` for an OpenAI-style hosted-search request (Codex,
 * OpenAI Responses) from the web role's thinking level. Clamps to the model's
 * ladder and applies its effort map, as chat requests do. `undefined` — omit
 * the field and keep the server default — when the level is unset, `auto`,
 * `off`, or `inherit`, or the model does not reason.
 */
export function searchReasoningEffort(
	model: Model<Api>,
	thinkingLevel: ConfiguredThinkingLevel | undefined,
): string | undefined {
	const effort = clampThinkingLevelForModel(model, toReasoningEffort(concreteThinkingLevel(thinkingLevel)));
	if (effort === undefined) return undefined;
	const compat = model.compat && "reasoningEffortMap" in model.compat ? model.compat : undefined;
	return mapOpenAIReasoningEffort(model, compat, effort);
}

/**
 * Map a provider's raw source list to the unified SearchSource shape,
 * clamped to the requested result count and annotated with ageSeconds.
 */
export function toSearchSources(
	sources: ReadonlyArray<{
		title: string;
		url: string;
		snippet?: string;
		publishedDate?: string;
	}>,
	numResults: number,
): SearchSource[] {
	return sources.slice(0, numResults).map(source => ({
		title: source.title,
		url: source.url,
		snippet: source.snippet,
		publishedDate: source.publishedDate,
		ageSeconds: dateToAgeSeconds(source.publishedDate),
	}));
}

/** Parsed scraper results as sources: first occurrence of each URL, at most `numResults`. */
export function uniqueResultSources(
	results: Iterable<{ title: string; url: string; snippet?: string }>,
	numResults: number,
): SearchSource[] {
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	for (const result of results) {
		if (seen.has(result.url)) continue;
		seen.add(result.url);
		sources.push({ title: result.title, url: result.url, snippet: result.snippet });
		if (sources.length >= numResults) break;
	}
	return sources;
}

/**
 * The error to throw when a scraper page load fails: provider errors and caller aborts pass through,
 * the hard timeout becomes a 504, anything else a 503 naming `label` (e.g. "Mojeek search").
 */
export function scraperFetchError(
	provider: SearchProviderId,
	label: string,
	error: unknown,
	signal: AbortSignal,
	callerSignal: AbortSignal | undefined,
): unknown {
	if (error instanceof SearchProviderError || callerSignal?.aborted) return error;
	if (signal.aborted) return new SearchProviderError(provider, `${label} timed out.`, 504);
	const message = error instanceof Error ? error.message : String(error);
	return new SearchProviderError(provider, `${label} failed: ${message}`, 503);
}

/**
 * Quota/auth signals across providers. Telemetry on 15.1.7/15.1.8 showed users
 * hitting credit-exhaustion and 401/402/403 responses that were surfaced as
 * raw HTTP error text. Map those into compact, provider-tagged messages so
 * the orchestrator can chain-advance cleanly and the final summary stays
 * legible when every provider rejects the request.
 *
 * Returns `null` when the response does not match a known quota/auth signal,
 * leaving the caller to throw its provider-specific fallback error.
 */
const CREDIT_BODY_PATTERN = /credits?\s*(?:exhausted|exceeded)|quota|insufficient/i;

export function classifyProviderHttpError(
	provider: SearchProviderId,
	status: number,
	body: string,
): SearchProviderError | null {
	if (CREDIT_BODY_PATTERN.test(body)) {
		return new SearchProviderError(provider, `${provider}: credits exhausted`, status);
	}
	if (status === 402) {
		return new SearchProviderError(provider, `${provider}: 402 credits exhausted`, status);
	}
	if (status === 401) {
		return new SearchProviderError(provider, `${provider}: 401 unauthorized`, status);
	}
	if (status === 403) {
		return new SearchProviderError(provider, `${provider}: 403 forbidden`, status);
	}
	return null;
}

/**
 * Collapse runs of whitespace in a loosely-typed provider field, returning
 * `undefined` for missing/non-string/blank values. Shared so tab/newline
 * folding cannot drift between providers.
 */
export function normalizeSearchText(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = value.replace(/\s+/g, " ").trim();
	return text.length > 0 ? text : undefined;
}

/**
 * Bare, deduplicated hosts from `site:` values (`github.com/anthropics` → `github.com`)
 * for provider domain filters; path parts are enforced by the central lenient post-filter.
 */
export function siteHosts(sites: readonly string[]): string[] {
	const hosts = new Set<string>();
	for (const site of sites) {
		const host = site.split("/", 1)[0];
		if (host) hosts.add(host);
	}
	return [...hosts];
}

/**
 * Query text for search APIs that take only plain terms in `syntax`. A query without
 * directives passes through verbatim; otherwise its terms are rendered, and a
 * directives-only query falls back to its constraint values (site hosts, `intitle:`
 * words, …) as keywords, never the operators themselves.
 *
 * @throws {SearchProviderError} 400 when nothing searchable remains (a date-only query).
 */
export function keywordQuery(provider: SearchProviderId, parsed: StructuredQuery, syntax: QuerySyntax): string {
	const query = parsed.hasDirectives ? formatQuery({ ...parsed, raw: "" }, syntax) : parsed.raw.trim();
	if (query) return query;
	throw new SearchProviderError(
		provider,
		`${SEARCH_PROVIDER_LABELS[provider]} needs search terms; date-only queries are not supported`,
		400,
	);
}

/**
 * Read a provider response body up to a byte cap, truncating or throwing when
 * the limit is exceeded. Shared so streaming-cap fixes land in one place.
 */
export async function readLimitedText(
	response: Response,
	provider: SearchProviderId,
	maxBytes: number,
	truncate = false,
): Promise<string> {
	const body = await readBoundedBody(response, maxBytes);
	if (!body) return "";
	if (body.truncated && !truncate) {
		throw new SearchProviderError(provider, `${SEARCH_PROVIDER_LABELS[provider]} API response exceeded 2 MiB`, 500);
	}
	return decodeBody(body.bytes, response.headers.get("content-type") ?? "");
}

/**
 * Parse a provider-supplied result URL, keeping only absolute http(s) URLs.
 * Returns the normalized string, or `undefined` for anything else.
 */
export function normalizeHttpUrl(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : undefined;
	} catch {
		return undefined;
	}
}
