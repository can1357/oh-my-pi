/**
 * Offline circuit breaker: once a `web_search` call finds every backend unable to reach the network
 * (a DNS lookup or route failed), the session's later calls return at once until the window ends,
 * instead of waiting through the same failures. Other sessions, explicitly selected engines, refused
 * connects and failures from servers that answered are unaffected.
 *
 * Backends are the real scraper and SearXNG providers; only `fetch` and the headless browser the
 * scrapers fall back to are stubbed.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import * as browseModule from "@oh-my-pi/pi-coding-agent/web/browse";
import { type SearchQueryParams, WebSearchTool, webSearchCustomTool } from "@oh-my-pi/pi-coding-agent/web/search";
import { cfgSearxngEndpoint } from "@oh-my-pi/pi-coding-agent/web/settings";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";
import { asGlobalFetch } from "../../helpers/fetch-mock";
import { toolSession } from "../../helpers/tcodingagen12";

const openAuthStorages: AuthStorage[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	for (const authStorage of openAuthStorages.splice(0)) authStorage.close();
});

/** A machine whose DNS resolves nothing: Bun's `fetch` rejects so for every host. */
function offline(host: string): never {
	throw Object.assign(new TypeError(`getaddrinfo ENOTFOUND ${host}`), {
		code: "ENOTFOUND",
		syscall: "getaddrinfo",
		hostname: host,
	});
}

/**
 * Stands in for the network: each `fetch` gets `respond(host)`, which throws to fail the request, and the
 * scrapers' headless-browser fallback fails as Chrome does for a host that does not resolve. Returns the
 * hosts contacted so far, browser loads included.
 */
function stubNetwork(respond: (host: string) => Response): string[] {
	const contacted: string[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async input => {
			const { hostname } = new URL(input instanceof Request ? input.url : input);
			contacted.push(hostname);
			return respond(hostname);
		}),
	);
	vi.spyOn(browseModule, "browse").mockImplementation(async url => {
		contacted.push(new URL(url).hostname);
		return { status: 0, url, headers: [], error: `net::ERR_NAME_NOT_RESOLVED at ${url}` };
	});
	return contacted;
}

/**
 * Settings whose web role tries exactly `chain`, in order, with SearXNG at `searxngEndpoint`;
 * `newSession()` builds a `web_search` tool with its own conversation state.
 */
async function searchSetup(chain: readonly string[], searxngEndpoint?: string) {
	const config = await Settings.init({ inMemory: true });
	config.setModelRole("web", chain[0]!);
	cfgRetryFallbackChains.set(config, { web: chain.slice(1) });
	if (searxngEndpoint) cfgSearxngEndpoint.set(config, searxngEndpoint);
	const authStorage = createInMemoryAuthStorage();
	openAuthStorages.push(authStorage);
	const modelRegistry = new ModelRegistry(authStorage, undefined, { settings: config });
	const newSession = () => new WebSearchTool(toolSession({ authStorage, modelRegistry, settings: config }));
	return { modelRegistry, newSession };
}

describe("web_search offline circuit breaker", () => {
	it("pauses a session's searches once every backend failed its DNS lookup", async () => {
		const contacted = stubNetwork(offline);
		const { newSession } = await searchSetup(["web/mojeek", "web/ecosia"]);
		const tool = newSession();

		const first = await tool.execute("call-1", { query: "first" });
		expect(first.details?.failures).toHaveLength(2);
		const reached = contacted.length;

		const second = await tool.execute("call-2", { query: "second" });
		expect(contacted).toHaveLength(reached);
		expect(second.details?.error).toMatch(/\b5 minutes\b/);
		expect(second.content[0]).toEqual({ type: "text", text: `Error: ${second.details?.error}` });

		// Another session over the same backends still searches.
		await newSession().execute("call-3", { query: "other session" });
		expect(contacted).toHaveLength(2 * reached);
	});

	it("names the time left and searches again once the window has passed", async () => {
		const contacted = stubNetwork(offline);
		const { newSession } = await searchSetup(["web/mojeek", "web/ecosia"]);
		const tool = newSession();
		const trippedAt = Date.now();
		const now = vi.spyOn(Date, "now").mockReturnValue(trippedAt);
		await tool.execute("call-1", { query: "first" });
		const reached = contacted.length;

		now.mockReturnValue(trippedAt + 4.5 * 60_000);
		const paused = await tool.execute("call-2", { query: "within the window" });
		expect(paused.details?.error).toMatch(/\b1 minute\b/);
		expect(contacted).toHaveLength(reached);

		now.mockReturnValue(trippedAt + 5 * 60_000);
		const probe = await tool.execute("call-3", { query: "after the window" });
		expect(contacted).toHaveLength(2 * reached);
		expect(probe.details?.failures).toHaveLength(2);
	});

	it("keeps searching a local backend that refused the connection", async () => {
		let listening = false;
		stubNetwork(() => {
			if (!listening) {
				throw Object.assign(
					new TypeError("ECONNREFUSED: Unable to connect. Is the computer able to access the url?"),
					{
						code: "ECONNREFUSED",
					},
				);
			}
			return Response.json({ results: [{ url: "https://example.com/result", title: "Result" }] });
		});
		const { newSession } = await searchSetup(["web/searxng"], "http://localhost:8888");
		const tool = newSession();

		const refused = await tool.execute("call-1", { query: "first" });
		expect(refused.details?.failures).toHaveLength(1);

		// The instance starts: the next search reaches it.
		listening = true;
		const second = await tool.execute("call-2", { query: "second" });
		expect(second.details?.response.provider).toBe("searxng");
	});

	it("keeps searching when a backend reached its server", async () => {
		const contacted = stubNetwork(host =>
			host === "html.duckduckgo.com" ? new Response("upstream", { status: 500 }) : offline(host),
		);
		const { newSession } = await searchSetup(["web/mojeek", "web/duckduckgo"]);
		const tool = newSession();

		await tool.execute("call-1", { query: "first" });
		const reached = contacted.length;
		const second = await tool.execute("call-2", { query: "second" });
		expect(contacted).toHaveLength(2 * reached);
		expect(second.details?.failures).toHaveLength(2);
	});

	it("runs an explicitly selected engine while the session is paused", async () => {
		const contacted = stubNetwork(host =>
			host === "localhost"
				? Response.json({ results: [{ url: "https://example.com/result", title: "Result" }] })
				: offline(host),
		);
		const { newSession } = await searchSetup(["web/mojeek", "web/ecosia"], "http://localhost:8888");
		const tool = newSession();
		await tool.execute("call-1", { query: "first" });
		const reached = contacted.length;
		await tool.execute("call-2", { query: "automatic chain" });
		expect(contacted).toHaveLength(reached);

		// `model` picks one engine, as `omp q --model` does; the tool schema passes the argument through.
		const explicit: SearchQueryParams = { query: "explicit engine", model: "web/searxng" };
		const result = await tool.execute("call-3", explicit);
		expect(result.details?.response.provider).toBe("searxng");
	});

	it.each([
		{ engines: "all of its engines failed their DNS lookups", respond: offline, paused: true },
		{
			engines: "one of its engines reached its server",
			respond: (host: string) =>
				host === "html.duckduckgo.com" ? new Response("upstream", { status: 500 }) : offline(host),
			paused: false,
		},
	])("through the public-web aggregate, pauses=$paused when $engines", async ({ respond, paused }) => {
		const contacted = stubNetwork(respond);
		const { newSession } = await searchSetup(["web/public"]);
		const tool = newSession();

		const first = await tool.execute("call-1", { query: "first" });
		expect(first.details?.failures).toHaveLength(1);
		const reached = contacted.length;
		await tool.execute("call-2", { query: "second" });
		expect(contacted).toHaveLength(paused ? reached : 2 * reached);
	});

	it("keeps the pause per session on the custom-tool path", async () => {
		const contacted = stubNetwork(offline);
		const { modelRegistry } = await searchSetup(["web/mojeek", "web/ecosia"]);
		const context: CustomToolContext = {
			sessionManager: SessionManager.inMemory(),
			modelRegistry,
			model: undefined,
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};

		const first = await webSearchCustomTool.execute("call-1", { query: "first" }, undefined, context);
		expect(first.details?.failures).toHaveLength(2);
		const reached = contacted.length;
		await webSearchCustomTool.execute("call-2", { query: "second" }, undefined, context);
		expect(contacted).toHaveLength(reached);

		// Another session over the same backends still searches.
		const otherSession = { ...context, sessionManager: SessionManager.inMemory() };
		await webSearchCustomTool.execute("call-3", { query: "other session" }, undefined, otherSession);
		expect(contacted).toHaveLength(2 * reached);
	});
});
