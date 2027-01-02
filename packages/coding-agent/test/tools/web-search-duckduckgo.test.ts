import { afterAll, describe, expect, it } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { searchDuckDuckGo } from "@oh-my-pi/pi-coding-agent/web/search/providers/duckduckgo";
import { applyQueryConstraints, parseSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search/query";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const sharedAuthStorage = createInMemoryAuthStorage();
const modelRegistry = new ModelRegistry(sharedAuthStorage);
const duckDuckGoModel = modelRegistry.find("web", "duckduckgo")!;

afterAll(() => sharedAuthStorage.close());

function duckResult(index: number): string {
	return `<div class="result results_links"><a class="result__a" href="https://example.com/${index}">Result ${index}</a><a class="result__snippet">Snippet ${index}</a></div>`;
}

function duckPage(indices: readonly number[], continuation = false): string {
	const results = indices.map(duckResult).join("\n");
	if (!continuation) return results;
	return `${results}
		<div class="nav-link">
			<form action="/html/" method="post">
				<input type="submit" class="btn btn--alt" value="Next" />
				<input type="hidden" name="q" value="open source software" />
				<input value="10" type="hidden" name="s" />
				<input type="hidden" name="nextParams" value="" />
				<input type="hidden" name="v" value="l" />
				<input type="hidden" name="o" value="json" />
				<input type="hidden" name="dc" value="11" />
				<input type="hidden" name="api" value="d.js" />
				<input value="test-vqd" name="vqd" type="hidden" />
				<input name="kl" value="us-en" type="hidden" />
			</form>
		</div>`;
}

function makeParams(query: string, fetch: FetchImpl): SearchParams {
	return {
		query,
		authStorage: sharedAuthStorage,
		model: duckDuckGoModel,
		modelRegistry,
		systemPrompt: "DuckDuckGo search test prompt",
		fetch,
	};
}

describe("DuckDuckGo web search pagination", () => {
	it("submits the returned continuation form to satisfy a 20-result limit", async () => {
		const requests: URLSearchParams[] = [];
		const fetchMock: FetchImpl = async (_input, init) => {
			expect(init?.method).toBe("POST");
			const body = new URLSearchParams(String(init?.body));
			requests.push(body);
			const html =
				requests.length === 1
					? duckPage([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], true)
					: duckPage([9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
			return new Response(html, { status: 200 });
		};

		const response = await searchDuckDuckGo({ ...makeParams("open source software", fetchMock), limit: 20 });

		expect(requests).toHaveLength(2);
		expect(Object.fromEntries(requests[0])).toEqual({ q: "open source software", kl: "us-en", b: "" });
		expect(Object.fromEntries(requests[1])).toEqual({
			q: "open source software",
			s: "10",
			nextParams: "",
			v: "l",
			o: "json",
			dc: "11",
			api: "d.js",
			vqd: "test-vqd",
			kl: "us-en",
		});
		expect(response.provider).toBe("duckduckgo");
		expect(response.sources).toHaveLength(20);
		expect(response.sources[0]?.url).toBe("https://example.com/0");
		expect(response.sources.at(-1)?.url).toBe("https://example.com/19");
	});
});

/** One result block in the shape DuckDuckGo's no-JS HTML page renders live. */
function resultBlock(
	url: string,
	title: string,
	snippet: string,
	timestamp?: string,
	snippetTag: "a" | "span" = "a",
): string {
	return `
		<div class="result results_links results_links_deep web-result ">
			<div class="links_main links_deep result__body">
				<h2 class="result__title">
					<a rel="nofollow" class="result__a" href="${url}">${title}</a>
				</h2>
				<div class="result__extras">
					<div class="result__extras__url">
						<span class="result__icon">
							<a rel="nofollow" href="${url}"><img class="result__icon__img" width="16" height="16" alt="" src="//external-content.duckduckgo.com/ip3/example.ico" name="i15" /></a>
						</span>
						<a class="result__url" href="${url}">${url}</a>
						${timestamp ? `<span>&nbsp; &nbsp; ${timestamp}</span>` : ""}
					</div>
				</div>
				<${snippetTag} class="result__snippet" href="${url}">${snippet}</${snippetTag}>
				<div class="clear"></div>
			</div>
		</div>`;
}

/** Searches `query` against one results page holding `blocks`. */
function searchPage(blocks: string[], query: string, limit?: number) {
	const html = `<!DOCTYPE html><html><body><div id="links" class="results">${blocks.join("")}<div class="nav-link"></div></div></body></html>`;
	return searchDuckDuckGo({ ...makeParams(query, async () => new Response(html, { status: 200 })), limit });
}

describe("DuckDuckGo web search provider", () => {
	it.each(["https://duckduckgo.com", "//duckduckgo.com"])(
		"excludes %s advertising redirects before applying the result limit",
		async origin => {
			const response = await searchPage(
				[
					resultBlock(
						`${origin}/y.js?ad_domain=advertiser.example&amp;ad_type=txad`,
						"Advertisement",
						"Sponsored",
					),
					resultBlock(
						"//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fguide",
						"Organic guide",
						"Useful source",
					),
				],
				"guide",
				1,
			);
			expect(response.sources.map(({ title, url }) => ({ title, url }))).toEqual([
				{ title: "Organic guide", url: "https://example.com/guide" },
			]);
		},
	);

	it("extracts result timestamps so after:/before: bounds can be enforced, never from a date-leading snippet", async () => {
		const query = "weather after:2026-07-01 before:2026-07-15";
		const response = await searchPage(
			[
				resultBlock(
					"https://example.com/in-range",
					"In range",
					"Within the window.",
					"2026-07-10T09:00:00.0000000",
				),
				resultBlock(
					"https://example.com/too-new",
					"Too new",
					"After the window ends.",
					"2026-07-30T09:00:00.0000000",
				),
				resultBlock("https://example.com/undated", "Undated", "No timestamp, cannot prove violation."),
				resultBlock("https://example.com/undated-span", "Undated span result", "2020-01-02", undefined, "span"),
			],
			query,
		);
		expect(response.provider).toBe("duckduckgo");
		const [inRange, , undated, span] = response.sources;
		expect(inRange.publishedDate).toBe("2026-07-10T09:00:00.0000000");
		expect(inRange.ageSeconds).toBeGreaterThan(0);
		for (const source of [undated, span]) {
			expect(source.publishedDate).toBeUndefined();
			expect(source.ageSeconds).toBeUndefined();
		}
		const { sources } = applyQueryConstraints(response.sources, parseSearchQuery(query));
		expect(sources.map(source => source.url)).toEqual([
			"https://example.com/in-range",
			"https://example.com/undated",
			"https://example.com/undated-span",
		]);
	});

	it("decodes entities once and keeps double-encoded markup encoded", async () => {
		const response = await searchPage(
			[
				resultBlock(
					"https://example.com/tag",
					"Tag &amp;lt;tag&amp;gt; and &amp;#39;ok&amp;#39;",
					"Snippet &amp;lt;b&amp;gt;ok&amp;lt;/b&amp;gt;",
				),
			],
			"tag",
		);
		expect(response.sources[0]?.title).toBe("Tag &lt;tag&gt; and &#39;ok&#39;");
		expect(response.sources[0]?.snippet).toBe("Snippet &lt;b&gt;ok&lt;/b&gt;");
	});
});
