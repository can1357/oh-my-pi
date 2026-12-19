import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { AuthStorage, type FetchImpl, type Model, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { hasCodexSearch, searchCodex } from "@oh-my-pi/pi-coding-agent/web/search/providers/codex";
import { TempDir } from "@oh-my-pi/pi-utils";

type CapturedRequest = {
	url: string;
	headers: RequestInit["headers"];
	body: Record<string, unknown> | null;
	signal?: AbortSignal | null;
};

function codexModel(id: string, baseUrl = "https://chatgpt.com/backend-api"): Model<"openai-codex-responses"> {
	return buildModel({
		id,
		name: id,
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 32_000,
	});
}

const selectedCodexModel = codexModel("gpt-5.4");
const proxyCodexModel = {
	...selectedCodexModel,
	baseUrl: "https://proxy.example/backend-api",
	headers: { "X-Proxy-Tenant": "tenant-1" },
};

const SEARCH_CALL = { type: "response.web_search_call.completed", item_id: "ws_test" };
const ARTICLE = { title: "Example Article", url: "https://example.com/article" };

function sse(...events: object[]): string {
	return events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
}

function message(text: string, annotations: object[] = []) {
	return {
		type: "response.output_item.done",
		item: { type: "message", content: [{ type: "output_text", text, annotations }] },
	};
}

function completion(model: string) {
	return { type: "response.completed", response: { id: "resp_codex_test", model } };
}

function makeSseResponse(model: string): string {
	return sse(SEARCH_CALL, message("Codex answer", [{ type: "url_citation", ...ARTICLE }]), completion(model));
}

describe("searchCodex model selection", () => {
	const residencyPayload = Buffer.from(
		JSON.stringify({
			"https://api.openai.com/auth": {
				chatgpt_account_id: "acct-test",
				chatgpt_data_residency: "us",
			},
		}),
	).toString("base64url");
	const residencyToken = `header.${residencyPayload}.signature`;
	let oauthAuthStorage: AuthStorage;
	let emailOnlyAuthStorage: AuthStorage;
	let proxyAuthStorage: AuthStorage;
	let oauthOnlyAuthStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let proxyModelRegistry: ModelRegistry;
	let oauthModelRegistry: ModelRegistry;
	let tempDir: TempDir;
	let capturedRequest: CapturedRequest | null = null;

	function createAuthStorage(): AuthStorage {
		return new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	}

	// Isolate credentials from keys supplied by the host models.yml.
	function modelsYmlPath(): string {
		return tempDir.join("models.yml");
	}

	beforeEach(() => {
		tempDir = TempDir.createSync();
		oauthAuthStorage = createAuthStorage();
		vi.spyOn(oauthAuthStorage.oauth, "access").mockResolvedValue({
			accessToken: residencyToken,
			accountId: "acct-test",
		});
		emailOnlyAuthStorage = createAuthStorage();
		vi.spyOn(emailOnlyAuthStorage.oauth, "access").mockResolvedValue({
			accessToken: "email-only-access-token",
			email: "user@example.com",
		});
		proxyAuthStorage = createAuthStorage();
		proxyAuthStorage.keys.setRuntime("openai-codex", "test-proxy-key");
		oauthOnlyAuthStorage = createAuthStorage();
		oauthOnlyAuthStorage.keys.setRuntime("openai-codex", "official-oauth-token");
		vi.spyOn(oauthOnlyAuthStorage.keys, "source").mockReturnValue({ kind: "oauth", concrete: true });
		modelRegistry = new ModelRegistry(oauthAuthStorage, modelsYmlPath(), { cacheDbPath: ":memory:" });
		proxyModelRegistry = new ModelRegistry(proxyAuthStorage, modelsYmlPath(), { cacheDbPath: ":memory:" });
		oauthModelRegistry = new ModelRegistry(oauthOnlyAuthStorage, modelsYmlPath(), { cacheDbPath: ":memory:" });
	});

	function makeSearchParams(
		query: string,
		fetch?: FetchImpl,
		model: Model<"openai-codex-responses"> = selectedCodexModel,
	): SearchParams {
		return {
			query,
			systemPrompt: "Codex test system prompt",
			authStorage: oauthAuthStorage,
			model,
			modelRegistry,
			...(fetch ? { fetch } : {}),
		};
	}

	function mockCodexFetch(responseModel = selectedCodexModel.id, responseBody?: string): FetchImpl {
		capturedRequest = null;
		return (url, init) => {
			capturedRequest = {
				url: typeof url === "string" ? url : url.toString(),
				headers: init?.headers,
				body: init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : null,
				signal: init?.signal,
			};
			return Promise.resolve(
				new Response(responseBody ?? makeSseResponse(responseModel), {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				}),
			);
		};
	}

	afterEach(async () => {
		vi.restoreAllMocks();
		capturedRequest = null;
		oauthAuthStorage.close();
		emailOnlyAuthStorage.close();
		proxyAuthStorage.close();
		oauthOnlyAuthStorage.close();
		await tempDir.remove();
	});

	it("sends the selected Codex model id on the wire", async () => {
		const model = codexModel("gpt-5.6-luna");
		const result = await searchCodex(makeSearchParams("selected codex model", mockCodexFetch(model.id), model));

		expect(capturedRequest).not.toBeNull();
		expect(capturedRequest?.url).toBe("https://chatgpt.com/backend-api/codex/responses");
		expect(new Headers(capturedRequest?.headers).get("x-openai-internal-codex-residency")).toBe("us");
		expect(capturedRequest?.body?.model).toBe("gpt-5.6-luna");
		expect(result.model).toBe("gpt-5.6-luna");
		expect(result.sources).toEqual([ARTICLE]);
	});

	it("uses email-only OAuth credentials without an account header", async () => {
		const result = await searchCodex({
			...makeSearchParams("email-only Codex search", mockCodexFetch()),
			authStorage: emailOnlyAuthStorage,
			modelRegistry: new ModelRegistry(emailOnlyAuthStorage, modelsYmlPath(), { cacheDbPath: ":memory:" }),
		});

		const headers = new Headers(capturedRequest?.headers);
		expect(headers.get("authorization")).toBe("Bearer email-only-access-token");
		expect(headers.has("chatgpt-account-id")).toBe(false);
		expect(result.answer).toBe("Codex answer");
	});

	it("searches with an OPENAI_CODEX_OAUTH_TOKEN env bearer and no stored OAuth row", async () => {
		// hasCodexSearch admits the provider from keys.source(), which is env-aware,
		// but the official-backend path seeds from oauth.access, which only reads
		// stored `type: "oauth"` rows. With only the env var set, the provider was
		// advertised and then every search failed with "No Codex OAuth credentials".
		// Nothing is stored here on purpose — that is the setup from the issue.
		const envAuthStorage = createAuthStorage();
		const previous = process.env.OPENAI_CODEX_OAUTH_TOKEN;
		process.env.OPENAI_CODEX_OAUTH_TOKEN = "env-bearer-token";
		try {
			const result = await searchCodex({
				...makeSearchParams("env bearer codex search", mockCodexFetch(), selectedCodexModel),
				authStorage: envAuthStorage,
				modelRegistry: new ModelRegistry(envAuthStorage, modelsYmlPath(), { cacheDbPath: ":memory:" }),
			});

			expect(await hasCodexSearch(envAuthStorage)).toBe(true);
			const headers = new Headers(capturedRequest?.headers);
			expect(headers.get("authorization")).toBe("Bearer env-bearer-token");
			expect(result.answer).toBe("Codex answer");
		} finally {
			if (previous === undefined) delete process.env.OPENAI_CODEX_OAUTH_TOKEN;
			else process.env.OPENAI_CODEX_OAUTH_TOKEN = previous;
			envAuthStorage.close();
		}
	});

	it("applies the configured request timeout to Codex search", async () => {
		const timeoutSignal = new AbortController().signal;
		const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeoutSignal);

		await searchCodex({
			...makeSearchParams("slow codex search", mockCodexFetch()),
			timeoutMs: 180_000,
		});

		expect(timeoutSpy).toHaveBeenCalledWith(180_000);
		expect(capturedRequest?.signal).toBe(timeoutSignal);
	});

	function sentUserText(): string | undefined {
		const input = capturedRequest?.body?.input as Array<Record<string, unknown>> | undefined;
		const userItem = input?.find(item => item.role === "user");
		const content = userItem?.content as Array<Record<string, unknown>> | undefined;
		return content?.[0]?.text as string | undefined;
	}

	it("re-emits directive queries with normalized Google-style operators", async () => {
		await searchCodex(
			makeSearchParams('bun runtime site:bun.sh -site:reddit.com after:2024-01-01 "exact phrase"', mockCodexFetch()),
		);

		expect(capturedRequest).not.toBeNull();
		expect(sentUserText()).toBe('bun runtime "exact phrase" site:bun.sh -site:reddit.com after:2024-01-01');
		// Tool config stays untouched: the ChatGPT backend's filter support is
		// unverified, so no `filters` field is added to the web_search tool.
		expect(capturedRequest?.body?.tools).toEqual([{ type: "web_search", search_context_size: "high" }]);
	});

	it("uses configured Codex endpoint, API key, and headers without OAuth", async () => {
		const result = await searchCodex({
			...makeSearchParams("proxy codex model", mockCodexFetch("gpt-5.4"), proxyCodexModel),
			authStorage: proxyAuthStorage,
			modelRegistry: proxyModelRegistry,
		});

		expect(await hasCodexSearch(proxyAuthStorage)).toBe(true);
		expect(capturedRequest?.url).toBe("https://proxy.example/backend-api/codex/responses");
		const headers = new Headers(capturedRequest?.headers);
		expect(headers.get("authorization")).toBe("Bearer test-proxy-key");
		expect(headers.get("x-proxy-tenant")).toBe("tenant-1");
		expect(headers.has("chatgpt-account-id")).toBe(false);
		expect(headers.has("x-openai-internal-codex-residency")).toBe(false);
		expect(result.answer).toBe("Codex answer");
	});

	it.each([false, true])(
		"refuses official OAuth on a configured endpoint (different registry storage: %s)",
		async mismatch => {
			const fetch = vi.fn<FetchImpl>();
			await expect(
				searchCodex({
					...makeSearchParams("unsafe proxy", fetch, proxyCodexModel),
					authStorage: mismatch ? proxyAuthStorage : oauthOnlyAuthStorage,
					modelRegistry: oauthModelRegistry,
				}),
			).rejects.toThrow("Refusing to send official Codex OAuth credentials");
			expect(fetch).not.toHaveBeenCalled();
		},
	);

	it("prefers a command-backed proxy key over stored OAuth on a custom endpoint", async () => {
		vi.spyOn(oauthModelRegistry, "hasCommandBackedApiKey").mockReturnValue(true);
		vi.spyOn(oauthModelRegistry, "resolver").mockReturnValue(async () => "command-proxy-key");

		const result = await searchCodex({
			...makeSearchParams("command proxy key", mockCodexFetch("gpt-5.4"), proxyCodexModel),
			authStorage: oauthOnlyAuthStorage,
			modelRegistry: oauthModelRegistry,
		});

		const headers = new Headers(capturedRequest?.headers);
		expect(headers.get("authorization")).toBe("Bearer command-proxy-key");
		expect(headers.has("chatgpt-account-id")).toBe(false);
		expect(result.answer).toBe("Codex answer");
	});

	it.each([
		{ level: undefined, reasoning: undefined },
		{ level: ThinkingLevel.Off, reasoning: undefined },
		{ level: ThinkingLevel.XHigh, reasoning: { effort: "xhigh" } },
		// Below the model's `low…max` ladder: clamps up to its lowest tier, as chat does.
		{ level: ThinkingLevel.Minimal, reasoning: { effort: "low" } },
	])("maps the web role's $level thinking level to reasoning $reasoning (#19793)", async ({ level, reasoning }) => {
		await searchCodex({
			...makeSearchParams("role effort", mockCodexFetch(), codexModel("gpt-5.6-luna")),
			thinkingLevel: level,
		});

		expect(capturedRequest?.body?.reasoning).toEqual(reasoning);
	});

	it("keeps hosted web_search top-level for selected Responses-Lite catalog models (#7666)", async () => {
		const solModel = codexModel("gpt-5.6-sol");
		const result = await searchCodex(makeSearchParams("Sol web search", mockCodexFetch("gpt-5.6-sol"), solModel));

		expect(capturedRequest).not.toBeNull();
		const headers = new Headers(capturedRequest?.headers);
		expect(headers.get("x-openai-internal-codex-responses-lite")).toBeNull();
		expect(capturedRequest?.body).toEqual(
			expect.objectContaining({
				model: "gpt-5.6-sol",
				tools: [{ type: "web_search", search_context_size: "high" }],
				tool_choice: { type: "web_search" },
				instructions: "Codex test system prompt",
				input: [
					{
						type: "message",
						role: "user",
						content: [{ type: "input_text", text: "Sol web search" }],
					},
				],
			}),
		);
		expect(result.model).toBe("gpt-5.6-sol");
	});

	function searchEvents(...events: object[]) {
		return searchCodex(makeSearchParams("Codex web search", mockCodexFetch(selectedCodexModel.id, sse(...events))));
	}

	it("requests and merges action sources with offset citation metadata", async () => {
		const answer = "The Responses API supports hosted web search.";
		const url = `${ARTICLE.url}?utm_source=openai`;
		const result = await searchEvents(
			{ type: "response.created", response: { id: "resp_created_id", model: selectedCodexModel.id } },
			{
				type: "response.output_item.done",
				item: { type: "web_search_call", action: { sources: [{ url, title: "Search result title" }] } },
			},
			message(answer, [{ type: "url_citation", url, title: ARTICLE.title, start_index: 26, end_index: 43 }]),
		);
		expect(capturedRequest?.body?.include).toEqual(["web_search_call.action.sources"]);
		expect(result.requestId).toBe("resp_created_id");
		expect(result.sources).toEqual([{ title: "Search result title", url: ARTICLE.url, snippet: answer }]);
	});

	const functionUrl = "https://en.wikipedia.org/wiki/Function_(mathematics)";
	it.each([
		{ text: `See [Function](${functionUrl}) for details.`, sources: [{ title: "Function", url: functionUrl }] },
		{
			text: `Read ${ARTICLE.url}. Then compare https://example.com/faq), and keep ${functionUrl}.`,
			sources: [ARTICLE.url, "https://example.com/faq", functionUrl].map(url => ({ title: url, url })),
		},
	] satisfies { text: string; sources: { title: string; url: string }[] }[])(
		"extracts citations without annotations: $text",
		async ({ text, sources }) => {
			const result = await searchEvents(SEARCH_CALL, message(text));
			expect(result.sources).toEqual(sources);
		},
	);

	const delta = (text: string) => ({ type: "response.output_text.delta", delta: text });
	it.each([
		{
			streamed: "OpenAI Responses API defaults store to false.",
			answer: "OpenAI Responses API defaults store to false.",
		},
		{ streamed: "[Attached image]", answer: undefined },
	])("retains non-placeholder streamed answers and citations: $streamed", async ({ streamed, answer }) => {
		const result = await searchEvents(
			SEARCH_CALL,
			delta(streamed),
			message("(See attached image.)", [{ type: "url_citation", ...ARTICLE }]),
		);
		expect(result.answer).toBe(answer);
		expect(result.sources).toEqual([ARTICLE]);
	});

	it("advances the chain for image placeholders without sources", async () => {
		await expect(searchEvents(SEARCH_CALL, delta("[Attached image]"), message("See image above."))).rejects.toThrow(
			/image-only response/,
		);
	});

	it("fails a selected Responses-Lite model that answers without web search (#6988)", async () => {
		const model = codexModel("gpt-5.6-terra");
		const fetch = mockCodexFetch(model.id, sse(message("An answer without web search"), completion(model.id)));
		await expect(searchCodex(makeSearchParams("no search performed", fetch, model))).rejects.toThrow(
			/without running web search/,
		);
	});

	it.each([
		{
			event: { type: "error", error: { code: "unsupported_region", message: "Web search is unavailable." } },
			expected: "Codex error (unsupported_region): Web search is unavailable.",
		},
		{
			event: {
				type: "response.failed",
				response: { error: { code: "model_snapshot_unavailable", message: "Model snapshot unavailable." } },
			},
			expected: "Codex request failed (model_snapshot_unavailable): Model snapshot unavailable.",
		},
	])("preserves the $event.type error code and message (#7200)", async ({ event, expected }) => {
		await expect(searchEvents(event)).rejects.toThrow(expected);
	});

	it("classifies rate-limit failures delivered inside a successful SSE response", async () => {
		await expect(
			searchEvents({
				type: "response.failed",
				response: { error: { code: "rate_limit_exceeded", message: "Too many requests" } },
			}),
		).rejects.toMatchObject({ status: 429 });
	});
});
