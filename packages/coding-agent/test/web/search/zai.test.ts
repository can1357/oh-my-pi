import { afterAll, describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { searchZai, ZaiProvider } from "@oh-my-pi/pi-coding-agent/web/search/providers/zai";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const authStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("zai", "zai-test-key");
const modelRegistry = new ModelRegistry(authStorage, undefined, { cacheDbPath: ":memory:" });
const zaiModel = modelRegistry.find("web", "zai")!;

afterAll(() => {
	authStorage.close();
});

interface CapturedRequest {
	headers: Headers;
	body: { id?: number; method?: string; params?: { arguments?: { query?: unknown } } };
}

/** A Streamable HTTP MCP server that answers `tools/call` with `content`, recording requests. */
function mcpServer(content: unknown[]) {
	const requests: CapturedRequest[] = [];
	const fetch: FetchImpl = async (_input, init) => {
		const request: CapturedRequest = { headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) };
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
});
