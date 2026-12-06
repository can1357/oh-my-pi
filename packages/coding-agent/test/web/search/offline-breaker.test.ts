/**
 * Offline circuit breaker: once a `web_search` call finds every backend unable to reach
 * the network, later calls in that session return at once instead of waiting through the
 * same DNS/connect failures; other sessions and server-side failures are unaffected.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { WebSearchTool } from "@oh-my-pi/pi-coding-agent/web/search";
import * as provider from "@oh-my-pi/pi-coding-agent/web/search/provider";
import { type SearchProviderId, SearchProviderError } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";
import { toolSession } from "../../helpers/tcodingagen12";

const openAuthStorages: AuthStorage[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	for (const authStorage of openAuthStorages.splice(0)) authStorage.close();
});

/** Bun's shape for a DNS lookup that cannot complete. */
const dnsFailure = (host: string) =>
	Object.assign(new Error(`getaddrinfo EAI_AGAIN ${host}`), { code: "EAI_AGAIN", hostname: host });

/** A scraper-style provider error re-describing a refused connect, which it keeps as `cause`. */
const refusedConnect = (id: SearchProviderId) =>
	new SearchProviderError(id, `${id} search failed: Unable to connect`, 503, {
		cause: Object.assign(new TypeError("Unable to connect. Is the computer able to access the url?"), {
			code: "ConnectionRefused",
		}),
	});

const serverError = (id: SearchProviderId) => new SearchProviderError(id, `${id} API error (500): upstream`, 500);

/**
 * `web/brave` with `web/jina` as its fallback, each failing with `errors[id]` and counting its calls.
 * Returns a factory for tool sessions that share the registry but not their conversation state.
 */
async function failingChain(errors: Record<"brave" | "jina", () => Error>) {
	const config = await Settings.init({ inMemory: true });
	config.setModelRole("web", "web/brave");
	cfgRetryFallbackChains.set(config, { web: ["web/jina"] });
	const authStorage = createInMemoryAuthStorage();
	openAuthStorages.push(authStorage);
	const modelRegistry = new ModelRegistry(authStorage, undefined, { settings: config });
	const calls = { brave: 0, jina: 0 };
	vi.spyOn(provider, "getSearchProvider").mockImplementation(async requested => {
		if (requested !== "brave" && requested !== "jina") throw new Error(`Unexpected provider: ${requested}`);
		return {
			id: requested,
			label: requested,
			isAvailable: () => true,
			isExplicitlyAvailable: () => true,
			isKeyless: () => false,
			search: async () => {
				calls[requested]++;
				throw errors[requested]();
			},
		};
	});
	const newSession = () => new WebSearchTool(toolSession({ authStorage, modelRegistry, settings: config }));
	return { calls, newSession };
}

describe("web_search offline circuit breaker", () => {
	it("stops a session's searches after every backend failed to reach the network", async () => {
		const { calls, newSession } = await failingChain({
			brave: () => dnsFailure("api.search.brave.com"),
			jina: () => refusedConnect("jina"),
		});
		const tool = newSession();

		const first = await tool.execute("call-1", { query: "first" });
		expect(first.details?.error).toStartWith("All web search providers failed:");
		expect(first.details?.error).toContain("EAI_AGAIN");
		expect(calls).toEqual({ brave: 1, jina: 1 });

		const second = await tool.execute("call-2", { query: "second" });
		expect(calls).toEqual({ brave: 1, jina: 1 });
		expect(second.details?.error).toContain("network is offline");
		expect(second.details?.error).toContain("Do not call web_search again");
		expect(second.content[0]).toEqual({ type: "text", text: `Error: ${second.details?.error}` });

		// Another session over the same backends still searches.
		await newSession().execute("call-3", { query: "other session" });
		expect(calls).toEqual({ brave: 2, jina: 2 });
	});

	it("probes the backends again once the cool-down has passed", async () => {
		const { calls, newSession } = await failingChain({
			brave: () => dnsFailure("api.search.brave.com"),
			jina: () => dnsFailure("s.jina.ai"),
		});
		const tool = newSession();
		const trippedAt = Date.now();
		const now = vi.spyOn(Date, "now").mockReturnValue(trippedAt);
		await tool.execute("call-1", { query: "first" });

		now.mockReturnValue(trippedAt + 4 * 60 * 1000);
		await tool.execute("call-2", { query: "within cool-down" });
		expect(calls).toEqual({ brave: 1, jina: 1 });

		now.mockReturnValue(trippedAt + 5 * 60 * 1000);
		const probe = await tool.execute("call-3", { query: "after cool-down" });
		expect(calls).toEqual({ brave: 2, jina: 2 });
		expect(probe.details?.error).toStartWith("All web search providers failed:");
	});

	it.each<[string, Record<"brave" | "jina", () => Error>]>([
		["every backend answered HTTP 500", { brave: () => serverError("brave"), jina: () => serverError("jina") }],
		[
			"one backend reached its server",
			{ brave: () => dnsFailure("api.search.brave.com"), jina: () => serverError("jina") },
		],
		[
			"a backend answered 401",
			{
				brave: () => dnsFailure("api.search.brave.com"),
				jina: () => new SearchProviderError("jina", "jina: 401 unauthorized", 401),
			},
		],
	])("keeps searching when %s", async (_name, errors) => {
		const { calls, newSession } = await failingChain(errors);
		const tool = newSession();

		await tool.execute("call-1", { query: "first" });
		const second = await tool.execute("call-2", { query: "second" });
		expect(calls).toEqual({ brave: 2, jina: 2 });
		expect(second.details?.error).toStartWith("All web search providers failed:");
	});
});
