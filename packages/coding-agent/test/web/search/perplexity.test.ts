import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage, FetchImpl } from "@oh-my-pi/pi-ai";
import {
	PerplexityProvider,
	type PerplexitySearchParams,
	searchPerplexity,
} from "@oh-my-pi/pi-coding-agent/web/search/providers/perplexity";
import { getAvailableAuthMethods } from "@oh-my-pi/pi-coding-agent/web/search/providers/perplexity-auth";

const API_URL = "https://api.perplexity.ai/chat/completions";
const RESPONSES_URL = "https://api.perplexity.ai/v1/responses";
const ASK_URL = "https://www.perplexity.ai/rest/sse/perplexity_ask";
const ENV_KEYS = [
	"PERPLEXITY_API_KEY",
	"PPLX_API_KEY",
	"OPENROUTER_API_KEY",
	"PERPLEXITY_COOKIES",
	"PI_PERPLEXITY_RESPONSES",
	"PI_PERPLEXITY_API_MODEL",
	"PI_PERPLEXITY_MODEL",
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));

beforeEach(() => {
	for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
});

type Kind = "env" | "oauth";

/** Auth storage with an optional OAuth bearer, stored keys, and credential origins per provider. */
function auth(
	opts: { oauth?: string; keys?: Record<string, string>; sources?: Record<string, Kind> } = {},
): AuthStorage {
	return {
		oauth: { access: async () => (opts.oauth ? { accessToken: opts.oauth } : undefined) },
		keys: {
			get: async (provider: string) => opts.keys?.[provider],
			source: (provider: string) => {
				const kind = opts.sources?.[provider];
				return kind ? { kind, concrete: true } : undefined;
			},
		},
		limits: { rotate: async () => ({ switched: false }) },
	} as unknown as AuthStorage;
}

// API-key path only: env-backed (not OAuth) keys, so the direct api-key config must be emitted.
function apiKeyAuth(): AuthStorage {
	const keys: Record<string, string> = {};
	if (process.env.PERPLEXITY_API_KEY) keys.perplexity = process.env.PERPLEXITY_API_KEY;
	if (process.env.OPENROUTER_API_KEY) keys.openrouter = process.env.OPENROUTER_API_KEY;
	return auth({ keys, sources: Object.fromEntries(Object.keys(keys).map(provider => [provider, "env" as const])) });
}
// OAuth bearer with no `.`-delimited exp claim: treated as non-expiring.
const oauthAuth = auth({ oauth: "test-oauth-token", sources: { perplexity: "oauth" } });
const anonymousAuth = auth();

function sse(events: unknown[], done = true): Response {
	const body = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : "");
	return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

interface Seen {
	urls: string[];
	body?: Record<string, unknown>;
	headers?: Headers;
}

/** A fetch routing exact URLs to responders (anything else is a 500), recording requests. */
function route(routes: Record<string, () => Response | Promise<Response>>): { fetch: FetchImpl; seen: Seen } {
	const seen: Seen = { urls: [] };
	const fetch: FetchImpl = async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		seen.urls.push(url);
		const respond = routes[url];
		if (!respond) return new Response("not mocked", { status: 500 });
		if (init?.body) seen.body = JSON.parse(init.body as string);
		seen.headers = new Headers(init?.headers);
		return respond();
	};
	return { fetch, seen };
}

function chatEvents(extra: Record<string, unknown> = {}) {
	return [
		{
			id: "req-1",
			model: "sonar-pro",
			choices: [{ index: 0, delta: { role: "assistant", content: "answer" }, finish_reason: null }],
		},
		{
			id: "req-1",
			model: "sonar-pro",
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
			search_results: [{ title: "T", url: "https://example.com", snippet: "s" }],
			...extra,
		},
		{
			id: "req-1",
			model: "sonar-pro",
			choices: [],
			usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
		},
	];
}

/** The ask endpoint's final event: an answer plus web results. */
function askEvent(
	overrides: Record<string, unknown> = {},
	answer = "OAuth answer",
	webResults: unknown[] = [{ name: "T", url: "https://example.com", snippet: "s" }],
) {
	return {
		final: true,
		display_model: "turbo",
		uuid: "req-oauth",
		blocks: [
			{ intended_usage: "ask_text", markdown_block: { answer } },
			...(webResults.length
				? [{ intended_usage: "web_results", web_result_block: { web_results: webResults } }]
				: []),
		],
		...overrides,
	};
}

/** The anonymous ask endpoint's final event, carrying `payload` as its FINAL step's answer. */
function anonymousEvent(payload: Record<string, unknown>) {
	return {
		final: true,
		display_model: "turbo",
		uuid: "req-anon",
		text: JSON.stringify([{ step_type: "FINAL", content: { answer: JSON.stringify(payload) }, uuid: "" }]),
	};
}

describe("Perplexity API-key request shape", () => {
	beforeEach(() => {
		process.env.PERPLEXITY_API_KEY = "test-key";
	});

	async function apiSearch(params: Partial<PerplexitySearchParams> = {}, extra?: Record<string, unknown>) {
		const { fetch, seen } = route({ [API_URL]: () => sse(chatEvents(extra)) });
		const response = await searchPerplexity({ query: "quic vs tcp", authStorage: apiKeyAuth(), fetch, ...params });
		return { response, body: seen.body };
	}

	it("requests comprehensive defaults: 20 results, high context, related questions", async () => {
		const { body, response } = await apiSearch();
		expect(body?.num_search_results).toBe(20);
		expect(body?.web_search_options).toMatchObject({ search_type: "pro", search_context_size: "high" });
		expect(body?.return_related_questions).toBe(true);
		expect(response.relatedQuestions).toBeUndefined();
	});

	it("honors a configured direct API model and a caller-supplied result count", async () => {
		process.env.PI_PERPLEXITY_API_MODEL = "sonar-deep-research";
		const { body } = await apiSearch({ num_search_results: 5 });
		expect(body?.model).toBe("sonar-deep-research");
		expect(body?.num_search_results).toBe(5);
	});

	it("maps site:/-site:/after: directives onto native filters and strips them from the query", async () => {
		const { body } = await apiSearch({ query: "rust site:docs.rs -site:reddit.com after:2024-06-01" });
		expect(body?.search_domain_filter).toEqual(["docs.rs", "-reddit.com"]);
		expect(body?.search_after_date_filter).toBe("6/1/2024");
		expect((body!.messages as { content: string }[]).at(-1)?.content).toBe("rust");
	});

	it("parses related_questions into relatedQuestions, preserving order and dropping blanks", async () => {
		const { response } = await apiSearch(
			{},
			{ related_questions: ["How does QUIC handle loss?", "  ", "What is 0-RTT?"] },
		);
		expect(response.relatedQuestions).toEqual(["How does QUIC handle loss?", "What is 0-RTT?"]);
	});

	it("never bills an OpenRouter key when the direct Perplexity call fails", async () => {
		process.env.OPENROUTER_API_KEY = "openrouter-test-key";
		const { fetch, seen } = route({ [API_URL]: () => new Response("direct failed", { status: 400 }) });
		await expect(
			searchPerplexity({ query: "q", authStorage: apiKeyAuth(), fetch, explicit: true }),
		).rejects.toThrow();
		expect(seen.urls).toEqual([API_URL]);
	});

	it("rejects with the classified upstream error instead of a generic 401 when the only method fails", async () => {
		const { fetch } = route({
			[API_URL]: () => Response.json({ error: { message: "credits exhausted" } }, { status: 402 }),
		});
		await expect(searchPerplexity({ query: "q", authStorage: apiKeyAuth(), fetch })).rejects.toThrow(
			/credits exhausted/,
		);
	});

	it("streams the Responses API and captures Perplexity search result events", async () => {
		process.env.PI_PERPLEXITY_RESPONSES = "1";
		const message = { id: "msg-1", type: "message", role: "assistant" };
		const { fetch, seen } = route({
			[RESPONSES_URL]: () =>
				sse([
					{ type: "response.created", response: { id: "resp-1", status: "in_progress" } },
					{
						type: "response.reasoning.search_results",
						results: [{ title: "Responses source", url: "https://example.org", snippet: "rs" }],
					},
					{
						type: "response.output_item.added",
						output_index: 0,
						item: { ...message, content: [], status: "in_progress" },
					},
					{
						type: "response.output_text.delta",
						output_index: 0,
						item_id: "msg-1",
						content_index: 0,
						delta: "answer",
					},
					{
						type: "response.output_item.done",
						output_index: 0,
						item: {
							...message,
							status: "completed",
							content: [{ type: "output_text", text: "answer", annotations: [] }],
						},
					},
					{
						type: "response.completed",
						response: {
							id: "resp-1",
							model: "sonar-pro",
							status: "completed",
							output: [],
							usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
						},
					},
				]),
		});
		const response = await searchPerplexity({ query: "q", authStorage: apiKeyAuth(), fetch });
		expect(seen.body).toMatchObject({ num_search_results: 20, max_output_tokens: 8192 });
		expect(response).toMatchObject({
			answer: "answer",
			requestId: "resp-1",
			sources: [{ title: "Responses source", url: "https://example.org", snippet: "rs" }],
		});
	});
});

describe("Perplexity OAuth request shape", () => {
	async function askSearch(params: Partial<PerplexitySearchParams> = {}, event = askEvent()) {
		const { fetch, seen } = route({ [ASK_URL]: () => sse([event], false) });
		const response = await searchPerplexity({ query: "quic vs tcp", authStorage: oauthAuth, fetch, ...params });
		return { response, seen, params: seen.body?.params as Record<string, unknown> };
	}

	it("sends the bare query, never the API-style system prompt, to the ask endpoint", async () => {
		const { response, seen, params } = await askSearch({ system_prompt: "Research assistant with web search." });
		// The consumer ask endpoint has no system slot; prepending the prompt makes the model refuse.
		expect(seen.body?.query_str).toBe("quic vs tcp");
		expect(params).toMatchObject({ query_str: "quic vs tcp", model_preference: "experimental" });
		// The ask endpoint authenticates via the next-auth session cookie; a bearer header is
		// ignored and silently downgrades to the anonymous `turbo` model.
		expect(seen.headers?.get("cookie")).toBe("__Secure-next-auth.session-token=test-oauth-token");
		expect(seen.headers?.has("authorization")).toBe(false);
		// Streams sometimes report only the generic `turbo` alias; keep the requested model.
		expect(response).toMatchObject({ authMode: "oauth", answer: "OAuth answer", model: "experimental" });
	});

	it("accepts a subscription model preference and reports it when the stream returns turbo", async () => {
		const { response, params } = await askSearch({ subscription_model: "pplx_reasoning" });
		expect(params.model_preference).toBe("pplx_reasoning");
		expect(response.model).toBe("pplx_reasoning");
	});

	it("prefers the concrete user-selected model over the generic display alias", async () => {
		const { response } = await askSearch({}, askEvent({ user_selected_model: "pplx_pro_upgraded" }));
		expect(response.model).toBe("pplx_pro_upgraded");
	});

	it("deduplicates equivalent subscription source URLs", async () => {
		const results = [
			{ name: "First", url: "https://EXAMPLE.com/path/" },
			{ name: "Duplicate", url: "https://example.com/path" },
		];
		const { response } = await askSearch({}, askEvent({}, "OAuth answer", results));
		expect(response.sources).toHaveLength(1);
	});

	it("fails a source-less signed-out answer so the chain advances past a stale session", async () => {
		// A session cookie the service no longer honors degrades to the signup wall: HTTP 200, no web_results.
		await expect(askSearch({}, askEvent({}, "Sign up and repeat your request.", []))).rejects.toThrow(
			/stored session is signed out/,
		);
	});

	it("maps directives onto ask-endpoint native filters and rewrites query_str", async () => {
		const { seen, params } = await askSearch({
			query: "rust site:docs.rs -site:reddit.com after:2024-06-01",
			search_recency_filter: "month",
		});
		expect(seen.body?.query_str).toBe("rust");
		expect(params).toMatchObject({
			query_str: "rust",
			search_domain_filter: ["docs.rs", "-reddit.com"],
			search_after_date_filter: "6/1/2024",
			// Absolute date bounds take precedence over recency.
			search_recency_filter: null,
		});
	});
});

describe("Perplexity OAuth transport failure (issue #5315)", () => {
	// Mirrors production: an active OAuth session makes keys.get("perplexity") return the OAuth JWT itself.
	const oauthOriginAuth = auth({
		oauth: "oauth-session-jwt",
		keys: { perplexity: "oauth-session-jwt" },
		sources: { perplexity: "oauth" },
	});

	it("does not emit a direct api-key config from the OAuth session token", async () => {
		const methods = await getAvailableAuthMethods(oauthOriginAuth, undefined, undefined);
		expect(methods.some(m => m.type === "oauth")).toBe(true);
		// The JWT sent as a Bearer to api.perplexity.ai is what got rejected with 401.
		expect(methods.some(m => m.type === "api_key")).toBe(false);
	});

	it("retries the ask endpoint once on transport failure and never falls through to /chat/completions", async () => {
		let askCalls = 0;
		const { fetch, seen } = route({
			[ASK_URL]: () => {
				if (++askCalls === 1) throw new TypeError("socket connection closed before an HTTP response");
				return sse([askEvent({ display_model: "pplx_pro" })], false);
			},
			[API_URL]: () => Response.json({ error: { message: "Unauthorized" } }, { status: 401 }),
		});
		const response = await searchPerplexity({
			query: "OpenAI official website",
			authStorage: oauthOriginAuth,
			fetch,
		});
		expect(seen.urls).toEqual([ASK_URL, ASK_URL]);
		expect(response).toMatchObject({ authMode: "oauth", answer: "OAuth answer" });
	});

	it("does not retry once an HTTP response is received", async () => {
		const { fetch, seen } = route({ [ASK_URL]: () => new Response("nope", { status: 401 }) });
		await expect(searchPerplexity({ query: "q", authStorage: oauthOriginAuth, fetch })).rejects.toThrow();
		expect(seen.urls).toEqual([ASK_URL]);
	});
});

describe("Perplexity anonymous fallback", () => {
	it("uses the browser ask endpoint without credential headers when no key is configured", async () => {
		const payload = {
			answer: "Anonymous answer",
			web_results: [{ name: "Example", url: "https://example.com", snippet: "s" }],
			chunks: ["Anonymous ", "answer"],
			structured_answer: [{ type: "markdown", text: "Anonymous answer", chunks: ["Anonymous ", "answer"] }],
		};
		const { fetch, seen } = route({ [ASK_URL]: () => sse([anonymousEvent(payload)], false) });
		const response = await searchPerplexity({
			query: "anonymous search",
			authStorage: anonymousAuth,
			fetch,
			explicit: true,
		});
		expect(seen.headers?.has("authorization")).toBe(false);
		expect(seen.headers?.has("cookie")).toBe(false);
		expect(seen.headers?.get("user-agent")).toContain("Mozilla/5.0");
		expect(seen.body?.params).toMatchObject({
			model_preference: "experimental",
			send_back_text_in_streaming_api: true,
			source: "default",
		});
		expect(response).toMatchObject({ authMode: "anonymous", answer: "Anonymous answer" });
		expect(response.sources).toEqual([{ title: "Example", url: "https://example.com", snippet: "s" }]);
	});

	it("classifies the source-less anonymous signup wall as a provider failure (issue #12756)", async () => {
		// Anonymous quota exhausted: HTTP 200, a (localized) signup-wall answer, no web_results.
		const { fetch } = route({
			[ASK_URL]: () => sse([anonymousEvent({ answer: "Sign up and repeat your request." })]),
		});
		await expect(
			searchPerplexity({ query: "Zen Browser version", authStorage: anonymousAuth, fetch, explicit: true }),
		).rejects.toThrow(/anonymous ask returned no sources \(likely signup wall or exhausted anonymous quota\)/);
	});

	it("rejects an automatic authless request before using the anonymous transport", async () => {
		const fetch = vi.fn<FetchImpl>();
		await expect(searchPerplexity({ query: "automatic search", authStorage: anonymousAuth, fetch })).rejects.toThrow(
			"No authentication method available.",
		);
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("Perplexity auto-chain admission (issue #3251)", () => {
	it("keeps Perplexity out of the auto chain when only OpenRouter auth is configured", () => {
		// Auto chain MUST skip Perplexity rather than silently billing OpenRouter's `perplexity/sonar-pro`.
		const openrouterOnly = auth({ sources: { openrouter: "env" } });
		const provider = new PerplexityProvider();
		expect(provider.isAvailable(openrouterOnly)).toBe(false);
		expect(provider.isExplicitlyAvailable(openrouterOnly)).toBe(true);
		expect(provider.isAvailable(auth({ sources: { perplexity: "env" } }))).toBe(true);
	});
});

describe("Perplexity authentication order", () => {
	it("prefers cookies over OAuth in search", async () => {
		process.env.PERPLEXITY_COOKIES = "user-browser-cookies";
		const { fetch, seen } = route({ [ASK_URL]: () => sse([askEvent()], false) });
		const response = await searchPerplexity({ query: "cookies precedence test", authStorage: oauthAuth, fetch });
		expect(seen.headers?.get("cookie")).toBe("user-browser-cookies");
		expect(response.authMode).toBe("oauth");
	});

	it("prefers OAuth over API key in getAvailableAuthMethods (for token command)", async () => {
		const both = auth({ oauth: "oauth-token", keys: { perplexity: "api-key" }, sources: { perplexity: "oauth" } });
		const printable = (await getAvailableAuthMethods(both, undefined, undefined)).find(
			m => m.type === "oauth" || m.type === "api_key",
		);
		expect(printable?.type === "oauth" ? printable.access.accessToken : printable?.type).toBe("oauth-token");
	});
});
