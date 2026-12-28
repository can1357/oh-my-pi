import { afterAll, afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import type { AuthStorage, FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { type KagiSearchRequest, searchWithKagi } from "@oh-my-pi/pi-coding-agent/web/kagi";
import { KagiProvider, searchKagi } from "@oh-my-pi/pi-coding-agent/web/search/providers/kagi";
import { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { mockFetch } from "../helpers/fetch-mock";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const providerAuthStorage = createInMemoryAuthStorage();
providerAuthStorage.keys.setRuntime("kagi", "test-kagi-key");
const modelRegistry = new ModelRegistry(providerAuthStorage, undefined, { cacheDbPath: ":memory:" });
const kagiModel = modelRegistry.find("web", "kagi");
if (!kagiModel) throw new Error("Expected bundled web/kagi model");

afterAll(() => {
	providerAuthStorage.close();
});

let token: string | undefined = "test-kagi-key";
const auth = {
	keys: {
		get: async () => token,
		resolver: () => async () => token,
		source: () => (token ? { kind: "env", concrete: true } : undefined),
	},
} as unknown as AuthStorage;

afterEach(() => {
	token = "test-kagi-key";
	vi.restoreAllMocks();
	setSystemTime();
});

const json = (body: unknown, status = 200) => mockFetch(() => Response.json(body, { status }));
const read = (data: unknown, meta?: { trace: string }) => searchWithKagi("test", { fetch: json({ data, meta }) }, auth);

describe("Kagi errors", () => {
	it("maps auth failures to a compact provider-tagged error", async () => {
		const fetch = json({ error: [{ code: 401, message: "Invalid API key or access denied." }] }, 401);
		const failure: unknown = await searchKagi({ query: "test", authStorage: auth, fetch }).catch(error => error);
		expect(failure).toBeInstanceOf(SearchProviderError);
		expect(failure).toMatchObject({ provider: "kagi", status: 401, message: "kagi: 401 unauthorized" });
	});

	it.each([
		[503, "service unavailable", "Kagi API error (503): service unavailable"],
		[502, "", "Kagi API error (502)"],
		[200, "<html>not json</html>", "Kagi API returned an invalid response: invalid JSON"],
		[200, '["unexpected"]', "Kagi API returned an invalid response: expected an object envelope"],
		[200, '{"errors":[{"code":429,"message":"quota exceeded"}]}', "Kagi API error (429): quota exceeded"],
	])("maps HTTP %s envelope %p to a specific error", async (status, body, expected) => {
		const fetch = mockFetch(() => new Response(body, { status }));
		await expect(searchWithKagi("test", { fetch }, auth)).rejects.toThrow(expected);
	});

	it("applies the configured timeout at the provider fetch boundary", async () => {
		const deadline = new AbortController().signal;
		const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline);
		const fetch = mockFetch((_, init) => {
			expect(init?.signal).toBe(deadline);
			return Response.json({ data: {} });
		});
		await new KagiProvider().search({
			query: "test",
			systemPrompt: "",
			authStorage: providerAuthStorage,
			model: kagiModel,
			modelRegistry,
			timeoutMs: 180_000,
			fetch,
		});
		expect(timer).toHaveBeenCalledWith(180_000);
	});
});

describe("Kagi result parsing", () => {
	it("categorizes results and extracts related questions and the direct answer", async () => {
		const item = (title: string) => ({ title, url: `https://example.com/${title}` });
		const date = "2025-06-01T00:00:00Z";
		const result = await read(
			{
				search: [{ ...item("Article"), snippet: "Example snippet", time: date }],
				video: [item("Video")],
				news: [item("News")],
				related_search: [{ ...item("Related"), props: { question: "related query" } }],
				direct_answer: [{ ...item("Answer"), snippet: "Direct answer text." }],
			},
			{ trace: "req-success" },
		);
		expect(result).toMatchObject({
			requestId: "req-success",
			answer: "Direct answer text.",
			relatedQuestions: ["related query"],
			sources: [
				{ ...item("Article"), snippet: "Example snippet", publishedDate: date },
				{ ...item("Video"), title: "[Video] Video" },
				{ ...item("News"), title: "[News] News" },
			],
		});
	});

	it("accepts alias fields, drops malformed entries and leaves an absent answer undefined", async () => {
		const url = "https://example.com/alias";
		const result = await read({
			search: [null, { title: "Missing URL" }, { href: url, name: "Alias", description: "Alias description" }],
			related_search: { invalid: true },
		});
		expect(result.sources).toEqual([{ title: "Alias", url, snippet: "Alias description", publishedDate: undefined }]);
		expect(result.relatedQuestions).toEqual([]);
		expect(result.answer).toBeUndefined();
	});

	it("returns empty results for an empty data object", async () => {
		expect(await read({})).toMatchObject({ sources: [], relatedQuestions: [] });
	});
});

function captureRequest(assert: (body: KagiSearchRequest, headers: Headers) => void) {
	const request = vi.fn<FetchImpl>(async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		expect(url).toBe("https://kagi.com/api/v1/search");
		assert(JSON.parse(String(init?.body)) as KagiSearchRequest, new Headers(init?.headers));
		return Response.json({ data: {} });
	});
	return request;
}

it.each([
	["day", "2026-05-24"],
	["week", "2026-05-18"],
	["month", "2026-04-25"],
	["year", "2025-05-25"],
] as const)("maps recency %s to filters.after %s and authenticates with Bearer", async (recency, expected) => {
	setSystemTime(new Date("2026-05-25T00:00:00Z"));
	const fetch = captureRequest((body, headers) => {
		expect(body.filters?.after).toBe(expected);
		expect(headers.get("authorization")).toBe("Bearer test-kagi-key");
	});
	await searchWithKagi("test", { recency, fetch }, auth);
	expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
	["x domain:kagi.com until:2025", "x site:kagi.com before:2025-01-01"],
	["plain kagi query", "plain kagi query"],
])("sends canonical upstream query %p", async (query, expected) => {
	const fetch = captureRequest(body => expect(body.query).toBe(expected));
	await searchKagi({ query, authStorage: auth, fetch });
	expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([true, false])("availability reflects credential presence (%p)", available => {
	token = available ? "test-kagi-key" : undefined;
	expect(new KagiProvider().isAvailable(auth)).toBe(available);
});
