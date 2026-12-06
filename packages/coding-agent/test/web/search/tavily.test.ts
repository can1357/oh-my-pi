import { afterAll, describe, expect, it, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { buildRequestBody, searchTavily } from "@oh-my-pi/pi-coding-agent/web/search/providers/tavily";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const catalogAuthStorage = createInMemoryAuthStorage();
const modelRegistry = new ModelRegistry(catalogAuthStorage);
const tavilyModel = modelRegistry.find("web", "tavily")!;

afterAll(() => {
	catalogAuthStorage.close();
});

describe("Tavily buildRequestBody", () => {
	it("always sends query, count, depth and answer mode, and no topic or time_range by default", () => {
		const body = buildRequestBody({ query: "q", num_results: 7 });
		expect(body).toMatchObject({
			query: "q",
			max_results: 7,
			search_depth: "basic",
			include_answer: "advanced",
			include_raw_content: false,
		});
		// No topic: Tavily uses its default general index.
		expect(body).not.toHaveProperty("topic");
		expect(body).not.toHaveProperty("time_range");
	});

	it("sends fast depth and no answer mode in fast mode", () => {
		const body = buildRequestBody({ query: "q", num_results: 3, mode: "fast" });
		expect(body).toMatchObject({ query: "q", max_results: 3, search_depth: "fast", include_raw_content: false });
		expect(body).not.toHaveProperty("include_answer");
	});

	it("prefers explicit start_date/end_date over time_range", () => {
		const body = buildRequestBody({ query: "q", recency: "week", start_date: "2026-01-01", end_date: "2026-02-01" });
		expect(body).toMatchObject({ start_date: "2026-01-01", end_date: "2026-02-01" });
		expect(body).not.toHaveProperty("time_range");
	});
});

describe("Tavily searchTavily request shape (integration)", () => {
	const authStorage = {
		keys: {
			get: async () => "test-key",
			resolver: vi.fn(() => async () => "test-key"),
			source: () => ({ kind: "env", concrete: true }),
		},
	} as unknown as AuthStorage;

	/** Search `query` against a fetch answering each request with `respond(callIndex)`; returns sent bodies. */
	async function search(query: string, respond: (call: number) => unknown, recency?: "week") {
		const bodies: Record<string, unknown>[] = [];
		const fetch: FetchImpl = async (input, init) => {
			if (String(input) !== "https://api.tavily.com/search") return new Response("not mocked", { status: 500 });
			bodies.push(JSON.parse(init?.body as string));
			return Response.json(respond(bodies.length));
		};
		const response = await searchTavily({
			query,
			recency,
			authStorage,
			systemPrompt: "Tavily test prompt",
			model: tavilyModel,
			modelRegistry,
			fetch,
		});
		return { response, bodies };
	}

	const post = { title: "Bun v1.3.12", url: "https://bun.com/blog/bun-v1.3.12", content: "release notes" };

	it("sends recency as time_range, never topic=news", async () => {
		const { response, bodies } = await search(
			"Bun runtime latest release notes",
			() => ({
				answer: "test answer",
				results: [{ ...post, published_date: "2026-04-09" }],
				request_id: "req-123",
			}),
			"week",
		);
		expect(bodies[0]).not.toHaveProperty("topic");
		expect(bodies[0]).toMatchObject({ time_range: "week", query: "Bun runtime latest release notes" });
		expect(response).toMatchObject({ provider: "tavily", answer: "test answer", sources: [{ url: post.url }] });
	});

	it("maps site: directives to include/exclude_domains and strips them from the query", async () => {
		const { bodies } = await search("pricing site:tavily.com -site:reddit.com", () => ({ results: [post] }));
		expect(bodies[0]).toMatchObject({
			include_domains: ["tavily.com"],
			exclude_domains: ["reddit.com"],
			query: "pricing",
		});
	});

	it("maps after:/before: to start_date/end_date and retries without them on empty results", async () => {
		const { response, bodies } = await search('"llm agents" after:2026-01-01 before:2026-06-01', call => ({
			answer: "",
			results: call === 1 ? [] : [post],
		}));
		expect(bodies).toHaveLength(2);
		expect(bodies[0]).toMatchObject({ start_date: "2026-01-01", end_date: "2026-06-01", query: '"llm agents"' });
		expect(bodies[1]).not.toHaveProperty("start_date");
		expect(bodies[1]).not.toHaveProperty("end_date");
		expect(response.sources).toHaveLength(1);
	});

	it("ignores malformed response fields while preserving valid results", async () => {
		const { response } = await search("robust parsing", () => ({
			answer: 42,
			results: [
				null,
				{ title: 7, url: "https://example.com/valid", content: 99, published_date: false },
				{ title: "Missing URL" },
			],
			request_id: 123,
		}));
		expect(response.answer).toBeUndefined();
		expect(response.requestId).toBeUndefined();
		expect(response.sources).toEqual([{ title: "https://example.com/valid", url: "https://example.com/valid" }]);
	});
});
