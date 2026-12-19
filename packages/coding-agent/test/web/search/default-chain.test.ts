import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgProvidersWebKeyless, cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { type RunSearchQueryOptions, runSearchQuery } from "@oh-my-pi/pi-coding-agent/web/search";
import * as provider from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import type { SearchResponse } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

/** The real engine loader, captured before any test replaces it. */
const loadSearchProvider = provider.getSearchProvider;

describe("default web chain", () => {
	let settings: Settings;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let attempted: string[];

	/** Records each attempted `provider/id` and fails so the chain keeps walking. */
	const recordAndFail = async (params: SearchParams): Promise<SearchResponse> => {
		attempted.push(`${params.model.provider}/${params.model.id}`);
		throw new Error("try next");
	};

	function grounded(search: (params: SearchParams) => Promise<SearchResponse>): provider.SearchProvider {
		return {
			id: "anthropic",
			label: "Grounded",
			isAvailable: () => true,
			isExplicitlyAvailable: () => true,
			isKeyless: () => false,
			search,
		};
	}

	beforeEach(async () => {
		settings = await Settings.init({ inMemory: true });
		authStorage = createInMemoryAuthStorage();
		// Paid credentials the chain must never spend unless the session already runs on them.
		for (const paid of [
			"openai",
			"openai-codex",
			"anthropic",
			"xai",
			"perplexity",
			"tavily",
			"kagi",
			"brave",
			"zai",
		]) {
			authStorage.keys.setRuntime(paid, `test-${paid}-key`);
		}
		modelRegistry = new ModelRegistry(authStorage, undefined, { settings, cacheDbPath: ":memory:" });
		attempted = [];
		vi.spyOn(provider, "getGroundedSearchProvider").mockResolvedValue(grounded(recordAndFail));
		vi.spyOn(provider, "getSearchProvider").mockResolvedValue(grounded(recordAndFail));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
		authStorage.close();
	});

	const sessionModel = (host: string, id: string) => modelRegistry.find(host, id)!;
	const sonnet = () => sessionModel("anthropic", "claude-sonnet-4-5");

	function run(query: { query: string; model?: string }, extra: RunSearchQueryOptions = {}) {
		return runSearchQuery(query, { authStorage, modelRegistry, ...extra });
	}

	it("offline skips foreign search engines but still tries hosted search on the session provider", async () => {
		await run(
			{ query: "anything" },
			{ sessionModel: sonnet(), settings: Settings.isolated({ "models.offline": true }) },
		);
		expect(attempted).toEqual(["anthropic/claude-haiku-4-5", "anthropic/claude-sonnet-4-5"]);
	});

	it.each([
		["anthropic", "claude-sonnet-4-5", "claude-haiku-4-5"],
		["openai", "gpt-6.1-sol", "gpt-6-luna"],
		["openai-codex", "gpt-6.1-sol", "gpt-6-luna"],
	])("keeps hosted search and its fallback on the session's %s provider", async (host, sessionId, searchId) => {
		await run({ query: "anything" }, { sessionModel: sessionModel(host, sessionId) });
		// The cheaper same-provider swap runs first; its failure falls back to the session model as-is.
		expect(attempted.slice(0, 3)).toEqual(["web/parallel", `${host}/${searchId}`, `${host}/${sessionId}`]);
		expect(attempted.filter(selector => !selector.startsWith("web/"))).toEqual([
			`${host}/${searchId}`,
			`${host}/${sessionId}`,
		]);
		for (const paid of ["web/perplexity", "web/tavily", "web/kagi", "web/brave", "web/zai"])
			expect(attempted).not.toContain(paid);
	});

	it("runs hosted search on a healthcare configuration itself so it reaches the clinical index", async () => {
		await run({ query: "anything" }, { sessionModel: sessionModel("openai", "gpt-6.2-sol-healthcare") });
		expect(attempted.filter(selector => !selector.startsWith("web/"))).toEqual(["openai/gpt-6.2-sol-healthcare"]);
	});

	it("advances past a failing self-targeted hosted model without retrying its registry instance", async () => {
		await run({ query: "anything" }, { sessionModel: { ...sessionModel("openai-codex", "gpt-6-luna") } });
		expect(attempted.slice(0, 3)).toEqual(["web/parallel", "openai-codex/gpt-6-luna", "web/exa"]);
		expect(attempted.filter(selector => !selector.startsWith("web/"))).toEqual(["openai-codex/gpt-6-luna"]);
	});

	it("uses the session model as-is when its host does not expose the swap target", async () => {
		await run(
			{ query: "anything", model: "web/hosted" },
			{ sessionModel: { ...sonnet(), webSearchModel: "not-exposed-here" } },
		);
		expect(attempted).toEqual(["anthropic/claude-sonnet-4-5"]);
	});

	it("skips web/hosted when the session model has no search grounding", async () => {
		const realtime = sessionModel("openai", "gpt-realtime-2.1");
		expect(realtime.webSearch).toBeUndefined();
		await run({ query: "anything" }, { sessionModel: realtime });
		expect(attempted.every(selector => selector.startsWith("web/"))).toBe(true);
		expect(attempted).not.toContain("web/hosted");
	});

	it("walks the session's web role, not the process-global one (#11296)", async () => {
		// An ACP session opened for another project carries that project's settings; the global stays default.
		const session = Settings.isolated({
			modelRoles: { web: "web/tavily" },
			"retry.fallbackChains": { web: ["web/exa"] },
		});
		await run({ query: "anything" }, { settings: session });
		expect(attempted).toEqual(["web/tavily", "web/exa"]);
	});

	it("rejects a grounded answer without sources so a tool-dropping host cannot pass off a plain reply", async () => {
		vi.spyOn(provider, "getGroundedSearchProvider").mockResolvedValue(
			grounded(async () => ({ provider: "anthropic", answer: "from weights", sources: [] })),
		);
		const result = await run({ query: "anything", model: "web/hosted" }, { sessionModel: sonnet() });
		expect(result.details.error).toContain("returned no sources");
	});

	it("labels a hosted answer as synthesized and drops citations outside a site: scope", async () => {
		const forum = { title: "Forum", url: "https://forums.example.com/t/1" };
		vi.spyOn(provider, "getGroundedSearchProvider").mockResolvedValue(
			grounded(async () => ({
				provider: "anthropic",
				answer: "ARR was $6.3M",
				sources: [forum],
				citations: [forum, { title: "Press", url: "https://press.other.com/release" }],
			})),
		);
		const result = await run(
			{ query: "arr site:forums.example.com", model: "web/hosted" },
			{ sessionModel: sonnet() },
		);
		const text = result.content[0]?.text ?? "";
		expect(text).toStartWith("Note: synthesized answer by anthropic/");
		expect(text).toContain("removed 1 source outside `site:forums.example.com`");
		expect(result.details.response.citations?.map(citation => citation.url)).toEqual([forum.url]);
	});

	it("fails an explicit web/hosted selection outside a session instead of substituting another engine", async () => {
		const result = await run({ query: "anything", model: "web/hosted" });
		expect(attempted).toEqual([]);
		expect(result.details.error).toContain("no web search grounding");
	});

	describe("with providers.webKeyless off", () => {
		/** Credentials and endpoints that would make a keyless-capable engine count as configured. */
		const ENGINE_ENV = [
			"PARALLEL_API_KEY",
			// A Stencil credential (or a Tern pane that may hold one) carries Parallel through Stencil Cloud.
			"STENCIL_API_KEY",
			"TERN_PANE",
			"TERN_PANE_SOCKET",
			"EXA_API_KEY",
			"FIRECRAWL_API_KEY",
			"FIRECRAWL_BASE_URL",
			"FIRECRAWL_API_URL",
			"SEARXNG_ENDPOINT",
		];
		const savedEnv = new Map(ENGINE_ENV.map(name => [name, process.env[name]]));

		beforeEach(() => {
			for (const name of ENGINE_ENV) delete process.env[name];
			cfgProvidersWebKeyless.set(settings, false);
			// Real engines, so their own keyless detection runs; searches record and fail.
			vi.spyOn(provider, "getSearchProvider").mockImplementation(async id => {
				const engine = await loadSearchProvider(id);
				vi.spyOn(engine, "search").mockImplementation(recordAndFail);
				return engine;
			});
		});

		afterEach(() => {
			for (const [name, value] of savedEnv) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
		});

		it("reaches only engines on the user's credential and hosted search", async () => {
			authStorage.keys.setRuntime("parallel", "test-parallel-key");
			await run({ query: "anything" }, { sessionModel: sonnet() });
			// Keyless Exa, Firecrawl, and the scraped engines in the default chain never run.
			expect(attempted).toEqual(["web/parallel", "anthropic/claude-haiku-4-5", "anthropic/claude-sonnet-4-5"]);
		});

		it("skips keyless engines the web role lists and says why nothing ran", async () => {
			settings.setModelRole("web", "web/exa");
			cfgRetryFallbackChains.set(settings, { web: ["web/duckduckgo"] });
			const result = await run({ query: "anything" });
			expect(attempted).toEqual([]);
			expect(result.details.error).toContain("providers.webKeyless is off");
		});

		it("still runs a keyless engine the request names", async () => {
			await run({ query: "anything", model: "web/duckduckgo" });
			expect(attempted).toEqual(["web/duckduckgo"]);
		});
	});
});
