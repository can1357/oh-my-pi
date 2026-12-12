import { afterAll, describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { searchZai, ZaiProvider } from "@oh-my-pi/pi-coding-agent/web/search/providers/zai";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";
import { withEnv } from "../../helpers/Ucodingagen4";

const authStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("zai", "zai-test-key");
const modelRegistry = new ModelRegistry(authStorage);
const zaiModel = modelRegistry.find("web", "zai")!;

afterAll(() => {
	authStorage.close();
});

const ZAI_URL = "https://api.z.ai/api/mcp/web_search_prime/mcp";
const GATEWAY = "https://gateway.example/zai/mcp";

interface CapturedRequest {
	url: string;
	headers: Headers;
	body: { id?: number; method?: string; params?: { arguments?: { query?: unknown } } };
}

/** A Streamable HTTP MCP server that answers `tools/call` with `content`, recording requests. */
function mcpServer(content: unknown[]) {
	const requests: CapturedRequest[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const request: CapturedRequest = {
			url: String(input),
			headers: new Headers(init?.headers),
			body: JSON.parse(String(init?.body)),
		};
		requests.push(request);
		const { method, id } = request.body;
		if (method === "initialize") {
			const result = {
				protocolVersion: "2025-03-26",
				capabilities: { tools: {} },
				serverInfo: { name: "zai-web-search", version: "test" },
			};
			return Response.json({ jsonrpc: "2.0", id, result }, { headers: { "Mcp-Session-Id": "zai-session-1" } });
		}
		if (method === "notifications/initialized") return new Response(null, { status: 202 });
		return Response.json({ jsonrpc: "2.0", id, result: { content } });
	};
	return { fetch, requests };
}

/** An MCP server whose `tools/call` finds nothing. */
function noResults() {
	return mcpServer([{ type: "text", text: JSON.stringify({ search_result: [] }) }]);
}

describe("Z.AI web search provider", () => {
	it("initializes a Streamable HTTP MCP session and parses doubly encoded results", async () => {
		const results = [
			{
				title: "Z.AI search result",
				content: "Search result content",
				link: "https://example.com/zai",
				media: "Example",
			},
		];
		const { fetch, requests } = mcpServer([
			{ type: "text", text: JSON.stringify(JSON.stringify(results)) },
			{ type: "text", text: "Plain prose answer." },
		]);
		const response = await searchZai({ query: "omp z.ai search", authStorage, fetch, sessionId: "session-zai-test" });

		expect(requests.map(request => request.body.method)).toEqual([
			"initialize",
			"notifications/initialized",
			"tools/call",
		]);
		expect(requests[0]?.headers.get("Authorization")).toBe("Bearer zai-test-key");
		expect(requests.slice(1).map(request => request.headers.get("Mcp-Session-Id"))).toEqual([
			"zai-session-1",
			"zai-session-1",
		]);
		expect(response.sources).toEqual([
			{
				title: "Z.AI search result",
				url: "https://example.com/zai",
				snippet: "Search result content",
				author: "Example",
			},
		]);
		expect(response.answer).toBe("Plain prose answer.");
	});

	it("rewrites directive queries into Bing-flavored operator syntax, dropping date bounds", async () => {
		const { fetch, requests } = mcpServer([{ type: "text", text: JSON.stringify({ search_result: [] }) }]);
		await new ZaiProvider().search({
			query: 'pytest "fixture scope" site:docs.pytest.org -inurl:changelog filetype:html after:2024-01-01',
			systemPrompt: "",
			authStorage,
			model: zaiModel,
			modelRegistry,
			fetch,
		});
		const toolCall = requests.find(request => request.body.method === "tools/call");
		expect(toolCall?.body.params?.arguments?.query).toBe(
			'pytest "fixture scope" site:docs.pytest.org -inurl:changelog filetype:html',
		);
	});

	it("sends a search to ZAI_SEARCH_BASE_URL with ZAI_SEARCH_API_KEY, never a Z.AI credential", async () => {
		const loggedIn = createInMemoryAuthStorage();
		try {
			await loggedIn.credentials.set("zai", {
				type: "oauth",
				access: "zai-oauth-access",
				refresh: "zai-oauth-refresh",
				expires: Date.now() + 3_600_000,
			});
			const cases: [string | undefined, string | undefined, string | null][] = [
				// Without the override, the stored login is what Z.AI gets.
				[undefined, undefined, "Bearer zai-oauth-access"],
				[`  ${GATEWAY}  `, "  gateway-token  ", "Bearer gateway-token"],
				[GATEWAY, undefined, null],
			];
			for (const [baseUrl, gatewayKey, authorization] of cases) {
				const { fetch, requests } = noResults();
				await withEnv(
					{ ZAI_SEARCH_BASE_URL: baseUrl, ZAI_SEARCH_API_KEY: gatewayKey, ZAI_API_KEY: "zai-env-key" },
					() => searchZai({ query: "gateway", authStorage: loggedIn, fetch }),
				);
				const url = baseUrl ? GATEWAY : ZAI_URL;
				expect(requests.map(request => [request.url, request.headers.get("Authorization")])).toEqual([
					[url, authorization],
					[url, authorization],
					[url, authorization],
				]);
			}
		} finally {
			loggedIn.close();
		}
	});

	it("keeps a search on the endpoint it started with when ZAI_SEARCH_BASE_URL changes mid-search", async () => {
		const server = noResults();
		const fetch: FetchImpl = async (input, init) => {
			const response = await server.fetch(input, init);
			process.env.ZAI_SEARCH_BASE_URL = "https://other.example/mcp";
			return response;
		};
		await withEnv({ ZAI_SEARCH_BASE_URL: GATEWAY }, () => searchZai({ query: "pinned", authStorage, fetch }));
		expect(server.requests.map(request => request.url)).toEqual([GATEWAY, GATEWAY, GATEWAY]);
	});

	it("uses Z.AI's endpoint and credential when ZAI_SEARCH_BASE_URL is unset or blank", async () => {
		for (const value of [undefined, "   "]) {
			const { fetch, requests } = noResults();
			await withEnv({ ZAI_SEARCH_BASE_URL: value }, () => searchZai({ query: "default", authStorage, fetch }));
			expect(requests.map(request => [request.url, request.headers.get("Authorization")])).toEqual([
				[ZAI_URL, "Bearer zai-test-key"],
				[ZAI_URL, "Bearer zai-test-key"],
				[ZAI_URL, "Bearer zai-test-key"],
			]);
		}
	});

	it("is available without Z.AI credentials once ZAI_SEARCH_BASE_URL is set", async () => {
		const noCredentials = createInMemoryAuthStorage();
		try {
			const provider = new ZaiProvider();
			await withEnv({ ZAI_SEARCH_BASE_URL: undefined, ZAI_API_KEY: undefined }, () =>
				expect(provider.isAvailable(noCredentials)).toBe(false),
			);
			await withEnv({ ZAI_SEARCH_BASE_URL: GATEWAY, ZAI_API_KEY: undefined }, () =>
				expect(provider.isAvailable(noCredentials)).toBe(true),
			);
		} finally {
			noCredentials.close();
		}
	});
});
