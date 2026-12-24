import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { searchPublicWeb } from "@oh-my-pi/pi-coding-agent/web/search/providers/public";
import { SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const authStorage = createInMemoryAuthStorage();
const modelRegistry = new ModelRegistry(authStorage);

const publicModel = modelRegistry.find("web", "public")!;

afterAll(() => authStorage.close());
afterEach(() => vi.restoreAllMocks());

function makeParams(query: string, fetch: FetchImpl): SearchParams {
	return {
		query,
		authStorage,
		model: publicModel,
		modelRegistry,
		systemPrompt: "Public web search test prompt",
		fetch,
	};
}

function ddgResult(url: string, title: string, snippet?: string): string {
	return `<div class="result results_links results_links_deep web-result">
		<a class="result__a" href="${url}">${title}</a>
		${snippet ? `<a class="result__snippet" href="${url}">${snippet}</a>` : ""}
	</div>`;
}

function googleResult(url: string, title: string, snippet?: string): string {
	return `<div class="MjjYud"><div class="tF2Cxc">
		<a href="${url}"><h3>${title}</h3></a>
		${snippet ? `<div data-sncf="1"><div class="VwiC3b">${snippet}</div></div>` : ""}
	</div></div>`;
}

const ENGINE_HOSTS = {
	duckduckgo: "duckduckgo.com",
	google: "google.com",
	startpage: "startpage.com",
	ecosia: "ecosia.org",
	mojeek: "mojeek.de",
} as const;
type Engine = keyof typeof ENGINE_HOSTS;
type Answer = (init?: RequestInit) => Response | Promise<Response>;

/** Routes each engine's request to its answer (`rest` for engines not named), recording which engines were asked. */
function engines(answers: Partial<Record<Engine, Answer>>, rest: Answer, seen?: Set<string>): FetchImpl {
	return async (input, init) => {
		const url = String(input);
		for (const engine in ENGINE_HOSTS) {
			if (!url.includes(ENGINE_HOSTS[engine as Engine])) continue;
			seen?.add(engine);
			return (answers[engine as Engine] ?? rest)(init);
		}
		throw new Error(`Unexpected fetch in public web test: ${url}`);
	};
}

const html = (body: string) => () => new Response(body, { status: 200 });
const empty = html("");
const unavailable = () => new Response("fixture unavailable", { status: 503 });
const hang = () => Promise.withResolvers<Response>().promise;
const GOOGLE_CHALLENGE = `<html><body>Our systems have detected unusual traffic from your computer network.</body></html>`;
const DDG_CHALLENGE = `<html><body><div class="anomaly-modal"></div></body></html>`;
const ALPHA = { title: "Alpha", url: "https://a.example/one", snippet: "alpha snippet" };
const alphaPage = html(ddgResult(ALPHA.url, ALPHA.title, ALPHA.snippet));

describe("Public Web aggregate provider", () => {
	it("consolidates engines: dedups URL variants, ranks by consensus, keeps the best snippet", async () => {
		const seen = new Set<string>();
		const fetchMock = engines(
			{
				duckduckgo: html(
					ddgResult("https://example.com/shared", "Shared result", "short") +
						ddgResult(ALPHA.url, ALPHA.title, ALPHA.snippet),
				),
				google: html(
					googleResult(
						"https://www.example.com/shared/",
						"Shared (google)",
						"a much longer consolidated snippet",
					) + googleResult("https://c.example/three", "Gamma", "gamma snippet"),
				),
			},
			empty,
			seen,
		);

		const response = await searchPublicWeb(makeParams("consensus ranking", fetchMock));
		expect(seen).toEqual(new Set(Object.keys(ENGINE_HOSTS)));
		expect(response.provider).toBe("public");
		expect(response.sources).toEqual([
			// Two-engine consensus outranks single-engine results; www/trailing-slash variants merge. Google merges
			// first (higher tiebreak priority), so its title/url win the equal-rank tie; the longer snippet wins regardless.
			{
				title: "Shared (google)",
				url: "https://www.example.com/shared/",
				snippet: "a much longer consolidated snippet",
			},
			{ title: "Gamma", url: "https://c.example/three", snippet: "gamma snippet" },
			ALPHA,
		]);
	});

	it("tolerates individual engine failures and returns the surviving results", async () => {
		const fetchMock = engines({ duckduckgo: alphaPage, google: html(GOOGLE_CHALLENGE) }, empty);
		expect((await searchPublicWeb(makeParams("partial failure", fetchMock))).sources).toEqual([ALPHA]);
	});

	it("returns at the soft deadline with delivered results and aborts stragglers", async () => {
		let stragglerAborted = false;
		// Every other public engine hangs until the aggregate cancels its stragglers at the deadline.
		const straggler: Answer = init => {
			const { promise, reject } = Promise.withResolvers<Response>();
			init?.signal?.addEventListener("abort", () => {
				stragglerAborted = true;
				reject(new Error("aborted"));
			});
			return promise;
		};
		const response = await searchPublicWeb(
			makeParams("deadline race", engines({ duckduckgo: alphaPage }, straggler)),
			{
				softMs: 50,
			},
		);
		expect(response.sources).toEqual([ALPHA]);
		expect(stragglerAborted).toBe(true);
	});

	it("waits past the soft deadline for the first success instead of returning empty", async () => {
		const slowAlpha: Answer = async () => {
			await Bun.sleep(60);
			return alphaPage();
		};
		const fetchMock = engines({ duckduckgo: slowAlpha, google: html(GOOGLE_CHALLENGE) }, unavailable);
		const response = await searchPublicWeb(makeParams("slow first success", fetchMock), { softMs: 10 });
		expect(response.sources).toEqual([ALPHA]);
	});

	it("returns whatever it has at the hard deadline even with zero successes", async () => {
		// Every other public engine ignores abort; only the hard cap can end the wait.
		const fetchMock = engines({ duckduckgo: html(DDG_CHALLENGE) }, hang);
		const response = await searchPublicWeb(makeParams("hard cap", fetchMock), { softMs: 10, hardMs: 40 });
		expect(response.provider).toBe("public");
		expect(response.sources).toEqual([]);
	});

	it("fails with an aggregated provider-tagged error when every engine fails", async () => {
		const fetchMock = engines({ duckduckgo: html(DDG_CHALLENGE), google: html(GOOGLE_CHALLENGE) }, unavailable);
		const error = await searchPublicWeb(makeParams("all blocked", fetchMock)).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(SearchProviderError);
		expect(error).toMatchObject({ provider: "public", status: 503 });
		expect(String(error)).toContain("duckduckgo:");
		expect(String(error)).toContain("google:");
	});

	it("leaves no live deadline timer behind once the fan-out settles", async () => {
		// A one-shot search (omp q) exits with its last top-level work, so a
		// deadline timer still armed after the result keeps the process alive.
		const pendingSleeps = new Set<Promise<unknown>>();
		const realSleep = Bun.sleep;
		vi.spyOn(Bun, "sleep").mockImplementation(((duration: number | Date) => {
			const sleep = realSleep(duration);
			pendingSleeps.add(sleep);
			void sleep.then(
				() => pendingSleeps.delete(sleep),
				() => pendingSleeps.delete(sleep),
			);
			return sleep;
		}) as typeof Bun.sleep);
		const armedTimers = new Set<unknown>();
		const realSetTimeout = globalThis.setTimeout;
		const realClearTimeout = globalThis.clearTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			handler: (...args: unknown[]) => void,
			timeout?: number,
			...args: unknown[]
		) => {
			const timer = realSetTimeout(
				(...callArgs: unknown[]) => {
					armedTimers.delete(timer);
					handler(...callArgs);
				},
				timeout,
				...args,
			);
			armedTimers.add(timer);
			return timer;
		}) as typeof setTimeout);
		vi.spyOn(globalThis, "clearTimeout").mockImplementation(((timer: Timer) => {
			armedTimers.delete(timer);
			realClearTimeout(timer);
		}) as typeof clearTimeout);
		const response = await searchPublicWeb(makeParams("leaves no timers", engines({ duckduckgo: alphaPage }, empty)));
		expect(response.sources).toEqual([ALPHA]);
		expect(pendingSleeps.size).toBe(0);
		expect(armedTimers.size).toBe(0);
	});
});
