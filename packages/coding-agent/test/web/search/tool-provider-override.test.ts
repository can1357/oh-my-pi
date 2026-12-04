/**
 * `web_search` exposes a per-request `provider` override: an explicit provider
 * is terminal, so it bypasses the configured web chain and fails instead of
 * falling back to another engine. `providers.webSearchExclude` and
 * `providers.webKeyless` outrank the override: a barred engine is refused,
 * never queried, including inside the Public Web fan-out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	cfgProvidersWebKeyless,
	cfgProvidersWebSearchExclude,
	cfgRetryFallbackChains,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import {
	runSearchQuery,
	type SearchToolParams,
	webSearchSchema,
	WebSearchTool,
} from "@oh-my-pi/pi-coding-agent/web/search";
import * as provider from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchParams } from "@oh-my-pi/pi-coding-agent/web/search/providers/base";
import type { SearchResponse } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

/** The real engine loader, captured before any test replaces it. */
const loadSearchProvider = provider.getSearchProvider;

describe("web_search provider parameter", () => {
	let settings: Settings;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let attempted: string[];

	/** Records the attempted `provider/id`, then answers with one source. */
	const recordAndAnswer = async (params: SearchParams): Promise<SearchResponse> => {
		attempted.push(`${params.model.provider}/${params.model.id}`);
		return {
			provider: "brave",
			sources: [{ title: params.model.id, url: `https://example.com/${params.model.id}` }],
		};
	};

	function engine(available = true, keyless = false): provider.SearchProvider {
		return {
			id: "brave",
			label: "Engine",
			isAvailable: () => available,
			isExplicitlyAvailable: () => available,
			isKeyless: () => keyless,
			search: recordAndAnswer,
		};
	}

	beforeEach(async () => {
		settings = await Settings.init({ inMemory: true });
		authStorage = createInMemoryAuthStorage();
		for (const paid of ["kagi", "brave"]) authStorage.keys.setRuntime(paid, `test-${paid}-key`);
		modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
		attempted = [];
		settings.setModelRole("web", "web/brave");
		cfgRetryFallbackChains.set(settings, { web: ["web/kagi"] });
		vi.spyOn(provider, "getSearchProvider").mockResolvedValue(engine());
		vi.spyOn(provider, "getGroundedSearchProvider").mockResolvedValue(engine());
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
		authStorage.close();
	});

	const run = (query: { query: string; provider?: "auto" | "kagi" | "mojeek" | "brave" | "public" }) =>
		runSearchQuery(query, { authStorage, modelRegistry, settings });

	it("advertises the optional provider choice and rejects unknown engines", () => {
		const advertised = webSearchSchema.toJsonSchema() as {
			properties: { provider?: { enum?: string[] } };
			required?: string[];
		};
		expect(advertised.properties.provider?.enum).toContain("public");
		expect(advertised.properties.provider?.enum).toContain("auto");
		expect(advertised.required ?? []).not.toContain("provider");
		expect(webSearchSchema({ query: "q", provider: "not-a-provider" }) instanceof type.errors).toBe(true);
	});

	it("queries only the requested provider, ahead of the configured chain", async () => {
		const result = await run({ query: "anything", provider: "kagi" });
		expect(attempted).toEqual(["web/kagi"]);
		expect(result.details.error).toBeUndefined();
	});

	it("reaches an engine the configured chain does not list", async () => {
		await run({ query: "anything", provider: "mojeek" });
		expect(attempted).toEqual(["web/mojeek"]);
	});

	it("fails instead of falling back when the requested provider is unavailable", async () => {
		vi.spyOn(provider, "getSearchProvider").mockImplementation(async id =>
			id === "kagi" ? engine(false) : engine(),
		);
		const result = await run({ query: "anything", provider: "kagi" });
		expect(attempted).toEqual([]);
		expect(result.details.error).toContain("unavailable");
	});

	it("refuses an excluded provider instead of querying it", async () => {
		cfgProvidersWebSearchExclude.set(settings, ["mojeek"]);
		const result = await new WebSearchTool({
			authStorage,
			modelRegistry,
			settings,
		} as unknown as ToolSession).execute("call", { query: "anything", provider: "mojeek" });
		expect(attempted).toEqual([]);
		expect(result.details?.error).toContain("providers.webSearchExclude");
		expect(result.content.map(part => (part.type === "text" ? part.text : "")).join("")).toStartWith("Error:");
	});

	it("walks the configured chain for auto, skipping an excluded engine", async () => {
		cfgProvidersWebSearchExclude.set(settings, ["brave"]);
		await run({ query: "anything", provider: "auto" });
		expect(attempted).toEqual(["web/kagi"]);
	});

	it("ignores a model selector smuggled into tool arguments", async () => {
		cfgProvidersWebSearchExclude.set(settings, ["mojeek"]);
		const smuggled = { query: "anything", model: "web/mojeek" } as SearchToolParams;
		await new WebSearchTool({ authStorage, modelRegistry, settings } as unknown as ToolSession).execute(
			"call",
			smuggled,
		);
		expect(attempted).toEqual(["web/brave"]);
	});

	it("refuses an excluded engine named by a one-shot CLI selector", async () => {
		cfgProvidersWebSearchExclude.set(settings, ["mojeek"]);
		const result = await runSearchQuery(
			{ query: "anything", model: "web/mojeek" },
			{ authStorage, modelRegistry, settings },
		);
		expect(attempted).toEqual([]);
		expect(result.details.error).toContain("providers.webSearchExclude");
	});

	it.each(["xai", "xai-oauth"])(
		"grounds a forced provider on the %s session transport under --offline",
		async sessionProvider => {
			for (const xai of ["xai", "xai-oauth"]) authStorage.keys.setRuntime(xai, `test-${xai}-key`);
			const offline = Settings.isolated({ "models.offline": true });
			offline.setModelRole("web", "web/brave");
			cfgRetryFallbackChains.set(offline, { web: ["web/kagi"] });
			const registry = new ModelRegistry(authStorage, undefined, { settings: offline });
			const sessionModel = registry.find(sessionProvider, "grok-4.6")!;
			const result = await runSearchQuery(
				{ query: "anything", provider: "xai" },
				{ authStorage, modelRegistry: registry, settings: offline, sessionModel },
			);
			expect(result.details.error).toBeUndefined();
			expect(attempted).toEqual([`${sessionProvider}/grok-4.6`]);
		},
	);

	it("keeps a keyless provider behind providers.webKeyless", async () => {
		cfgProvidersWebKeyless.set(settings, false);
		vi.spyOn(provider, "getSearchProvider").mockResolvedValue(engine(true, true));
		const result = await run({ query: "anything", provider: "public" });
		expect(attempted).toEqual([]);
		expect(result.details.error).toContain("providers.webKeyless is off");
	});

	it("keeps an excluded engine out of the Public Web fan-out", async () => {
		cfgProvidersWebSearchExclude.set(settings, ["mojeek"]);
		const fannedOut: string[] = [];
		vi.spyOn(provider, "getSearchProvider").mockImplementation(async id => {
			if (id === "public") return loadSearchProvider(id);
			fannedOut.push(id);
			return engine();
		});
		const result = await run({ query: "anything", provider: "public" });
		expect(result.details.error).toBeUndefined();
		expect(fannedOut.toSorted()).toEqual(["duckduckgo", "ecosia", "google", "startpage"]);
	});
});
