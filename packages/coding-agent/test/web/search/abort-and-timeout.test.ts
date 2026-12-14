/**
 * Regression coverage for issue #1221: `web_search` froze when an upstream
 * provider stalled because Bun's WinHTTP fetch could ignore `AbortSignal`,
 * and `executeSearch` masked the eventual `AbortError` as a normal provider
 * failure.
 *
 * The fix has two halves: a hard-timeout safety net wrapped around every
 * provider's outbound fetch (via the shared `withHardTimeout` helper), and
 * an abort re-throw in the provider-fallback loop so the session sees a real
 * cancellation instead of "all providers failed". The provider wiring is
 * spot-checked on anthropic (LLM-backed) and brave (pure search API); the
 * helper itself is exercised directly.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage, FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	cfgProvidersWebSearchTimeoutSeconds,
	cfgRetryFallbackChains,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { runSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search";
import * as provider from "@oh-my-pi/pi-coding-agent/web/search/provider";
import { searchAnthropic } from "@oh-my-pi/pi-coding-agent/web/search/providers/anthropic";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import { searchBrave } from "@oh-my-pi/pi-coding-agent/web/search/providers/brave";
import { withHardTimeout } from "@oh-my-pi/pi-coding-agent/web/search/providers/utils";
import {
	type SearchProviderId,
	SearchProviderError,
	type SearchResponse,
} from "@oh-my-pi/pi-coding-agent/web/search/types";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const openAuthStorages: AuthStorage[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	for (const authStorage of openAuthStorages.splice(0)) authStorage.close();
});

function authStorage(): AuthStorage {
	const storage = createInMemoryAuthStorage();
	openAuthStorages.push(storage);
	return storage;
}

/** A fetch answering `body` that records the signal it was handed. */
function signalCapture(body: unknown) {
	const seen: { signal?: AbortSignal | null } = {};
	const fetch: FetchImpl = async (_input, init) => {
		seen.signal = init?.signal;
		return Response.json(body);
	};
	return { fetch, seen };
}

describe("withHardTimeout", () => {
	it("aborts on the hard timeout with or without an open caller signal", async () => {
		const caller = new AbortController();
		const bare = withHardTimeout(undefined, 10);
		const composed = withHardTimeout(caller.signal, 10);
		await Bun.sleep(40);
		expect(bare.aborted).toBe(true);
		expect(composed.aborted).toBe(true);
		expect(caller.signal.aborted).toBe(false);
	});

	it("forwards a caller signal's abort to the composed signal", () => {
		const caller = new AbortController();
		const signal = withHardTimeout(caller.signal, 60_000);
		caller.abort(new Error("user-cancel"));
		expect(signal.aborted).toBe(true);
	});
});

describe("provider hard-timeout wiring", () => {
	it("hands Anthropic's fetch a composed signal, with or without a caller signal", async () => {
		const storage = authStorage();
		storage.keys.setRuntime("anthropic", "sk-test");
		const modelRegistry = new ModelRegistry(storage);
		const context = {
			authStorage: storage,
			modelRegistry,
			model: modelRegistry.find("anthropic", "claude-sonnet-4-5")!,
		};
		const body = { content: [{ type: "text", text: "ok" }], usage: {} };

		// Without the wrapper, fetch would get no signal at all on a stalled WinHTTP connection.
		const bare = signalCapture(body);
		await searchAnthropic({ query: "ping", systemPrompt: "", fetch: bare.fetch, ...context });
		expect(bare.seen.signal).toBeInstanceOf(AbortSignal);
		expect(bare.seen.signal?.aborted).toBe(false);

		// A composed signal, not the raw caller one, guarantees the hard timeout fires.
		const caller = new AbortController();
		const composed = signalCapture(body);
		await searchAnthropic({
			query: "ping",
			systemPrompt: "",
			signal: caller.signal,
			fetch: composed.fetch,
			...context,
		});
		expect(composed.seen.signal).toBeInstanceOf(AbortSignal);
		expect(composed.seen.signal).not.toBe(caller.signal);
	});

	it("reaches non-Anthropic providers: Brave's fetch gets a composed signal", async () => {
		const storage = authStorage();
		storage.keys.setRuntime("brave", "brave-test-key");
		const { fetch, seen } = signalCapture({ web: { results: [] } });
		await searchBrave({ query: "ping", fetch, authStorage: storage });
		expect(seen.signal).toBeInstanceOf(AbortSignal);
		expect(seen.signal?.aborted).toBe(false);
	});
});

describe("executeSearch abort propagation", () => {
	function fakeProvider(
		id: SearchProviderId,
		search: (params: SearchParams) => Promise<SearchResponse>,
	): provider.SearchProvider {
		return {
			id,
			label: id,
			isAvailable: () => true,
			isExplicitlyAvailable: () => true,
			isKeyless: () => false,
			search,
		};
	}

	const answering = (id: SearchProviderId, title = "Fallback result") =>
		vi.fn(async (): Promise<SearchResponse> => ({
			provider: id,
			sources: [{ title, url: "https://example.com/fallback" }],
		}));

	const failing = (id: SearchProviderId, message: string, status?: number) => async (): Promise<SearchResponse> => {
		throw status === undefined ? new Error(message) : new SearchProviderError(id, message, status);
	};

	/** The web role on the first provider, falling back through the rest; `getSearchProvider` resolves to them. */
	async function chain(providers: provider.SearchProvider[], timeoutSeconds?: number) {
		const config = await Settings.init({ inMemory: true });
		config.setModelRole("web", `web/${providers[0]!.id}`);
		cfgRetryFallbackChains.set(config, { web: providers.slice(1).map(candidate => `web/${candidate.id}`) });
		if (timeoutSeconds !== undefined) cfgProvidersWebSearchTimeoutSeconds.set(config, timeoutSeconds);
		const storage = authStorage();
		const modelRegistry = new ModelRegistry(storage, undefined, { settings: config });
		const getProvider = vi.spyOn(provider, "getSearchProvider").mockImplementation(async id => {
			const match = providers.find(candidate => candidate.id === id);
			if (!match) throw new Error(`Unexpected provider: ${id}`);
			return match;
		});
		return { authStorage: storage, modelRegistry, getProvider };
	}

	it.each([
		{ seconds: 180, timeoutMs: 180_000 },
		// Capped at five minutes.
		{ seconds: 600, timeoutMs: 300_000 },
		// A non-positive setting falls back to the default.
		{ seconds: 0, timeoutMs: 60_000 },
	])("passes a $seconds s provider-request timeout as $timeoutMs ms", async ({ seconds, timeoutMs }) => {
		let seen: number | undefined;
		const search = async (params: SearchParams): Promise<SearchResponse> => {
			seen = params.timeoutMs;
			return { provider: "brave", sources: [{ title: "Result", url: "https://example.com/r" }] };
		};
		const result = await runSearchQuery({ query: "anything" }, await chain([fakeProvider("brave", search)], seconds));
		expect(result.details.response.provider).toBe("brave");
		expect(seen).toBe(timeoutMs);
	});

	it("surfaces caller cancellation instead of falling through to the next role candidate", async () => {
		const fallbackSearch = vi.fn();
		const context = await chain([
			fakeProvider("brave", async () => {
				throw new DOMException("aborted", "AbortError");
			}),
			fakeProvider("exa", fallbackSearch),
		]);
		const ac = new AbortController();
		ac.abort();
		await expect(runSearchQuery({ query: "anything" }, { ...context, signal: ac.signal })).rejects.toBeInstanceOf(
			ToolAbortError,
		);
		expect(fallbackSearch).not.toHaveBeenCalled();
	});

	it("still reports provider failures when the caller has not aborted", async () => {
		const result = await runSearchQuery(
			{ query: "anything" },
			await chain([fakeProvider("brave", failing("brave", "upstream 500"))]),
		);
		expect(result.content[0]?.text).toContain("upstream 500");
		expect(result.details.error).toContain("upstream 500");
	});

	it("falls through when the configured role candidate returns no renderable content", async () => {
		const emptySearch = vi.fn(async (): Promise<SearchResponse> => ({ provider: "searxng", sources: [] }));
		const fallbackSearch = answering("brave");
		const context = await chain([fakeProvider("searxng", emptySearch), fakeProvider("brave", fallbackSearch)]);
		const result = await runSearchQuery({ query: "anything" }, context);
		expect(emptySearch).toHaveBeenCalledTimes(1);
		expect(fallbackSearch).toHaveBeenCalledTimes(1);
		expect(result.content[0]?.text).toContain("Fallback result");
		expect(result.details.response.provider).toBe("brave");
		expect(result.content[0]?.text).toContain("searxng returned no results");
	});

	it("stops loading the role chain after the preferred candidate succeeds", async () => {
		const fallbackSearch = vi.fn();
		const context = await chain([
			fakeProvider("exa", answering("exa", "Preferred result")),
			fakeProvider("duckduckgo", fallbackSearch),
		]);
		const result = await runSearchQuery({ query: "anything" }, context);
		expect(result.details.response.provider).toBe("exa");
		expect(context.getProvider.mock.calls).toEqual([["exa"]]);
		expect(fallbackSearch).not.toHaveBeenCalled();
		expect(result.content[0]?.text).not.toContain("Note: answered by");
		expect(Object.hasOwn(result.details, "failures")).toBe(false);
	});

	it("advances through retry.fallbackChains.web after the preferred candidate fails", async () => {
		const fallbackSearch = answering("brave");
		const context = await chain([
			fakeProvider("exa", failing("exa", "Preferred provider failed.", 500)),
			fakeProvider("brave", fallbackSearch),
		]);
		const result = await runSearchQuery({ query: "anything" }, context);
		expect(result.details.response.provider).toBe("brave");
		expect(context.getProvider).toHaveBeenCalledTimes(2);
		expect(fallbackSearch).toHaveBeenCalledTimes(1);
		expect(result.content[0]?.text).toStartWith(
			"Note: answered by brave after exa failed (Preferred provider failed)\n",
		);
		expect(result.details.failures).toEqual([
			{ provider: "exa", label: "exa", reason: "Preferred provider failed", status: 500 },
		]);
	});

	it("records every provider in details.failures when all of them fail", async () => {
		const context = await chain([
			fakeProvider("exa", failing("exa", "Exa refused.", 204)),
			fakeProvider("brave", failing("brave", "upstream 500")),
		]);
		const result = await runSearchQuery({ query: "anything" }, context);
		expect(result.details.error).toContain("All web search providers failed");
		expect(result.details.failures).toEqual([
			{ provider: "exa", label: "exa", reason: "Exa refused", status: 204 },
			{ provider: "brave", label: "brave", reason: "upstream 500" },
		]);
	});

	it("flattens and caps a long multi-line failure reason in the fallback note", async () => {
		const htmlPage = `<html>\n<head><title>502 Bad Gateway</title></head>\n<body>${"x".repeat(2_000)}</body>\n</html>`;
		const context = await chain([
			fakeProvider("searxng", failing("searxng", `SearXNG API error (502): ${htmlPage}`, 502)),
			fakeProvider("brave", answering("brave")),
		]);
		const result = await runSearchQuery({ query: "anything" }, context);
		const [note = ""] = (result.content[0]?.text ?? "").split("\n");
		expect(note).toStartWith(
			"Note: answered by brave after searxng failed (SearXNG API error (502): <html> <head><title>502 Bad Gateway",
		);
		expect(note).toEndWith("…)");
		expect(note.length).toBeLessThan(320);
	});

	it("treats a request model override as a single explicit candidate", async () => {
		const fallbackSearch = answering("brave", "Hidden fallback");
		const context = await chain([
			fakeProvider("exa", failing("exa", "Explicit Exa search failed.", 400)),
			fakeProvider("brave", fallbackSearch),
		]);
		const result = await runSearchQuery({ query: "anything", model: "web/exa" }, context);
		expect(result.details.error).toContain("Explicit Exa search failed.");
		expect(result.details.response.provider).toBe("exa");
		expect(context.getProvider).toHaveBeenCalledTimes(1);
		expect(fallbackSearch).not.toHaveBeenCalled();
	});
});
