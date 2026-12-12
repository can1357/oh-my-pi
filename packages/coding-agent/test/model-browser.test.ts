import { afterEach, describe, expect, onTestFinished, setSystemTime, spyOn, test, vi } from "bun:test";
import { Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as authRules from "@oh-my-pi/pi-catalog/compat/auth";
import * as catalog from "@oh-my-pi/pi-catalog/compat/providers";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import {
	createModelMentionSource,
	getModelMentionSuggestions,
} from "@oh-my-pi/pi-coding-agent/autocomplete/model-mention";
import { parseMentionQuery } from "@oh-my-pi/pi-coding-agent/autocomplete/mentions/parse";
import { ModelsMentionSource } from "@oh-my-pi/pi-coding-agent/autocomplete/mentions/sources/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildBrowserItems,
	buildSearchAffinity,
	type RoleAssignments,
	rankModelItems,
	resolveRoleAssignments,
	sortModelItems,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/model-browser";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { createModelBrowserSource } from "../src/modes/model-browser-source";
import { ModelBrowser, modelPreview } from "../src/ui/overlays/pickers/model-browser";
import { isSeparator, ModelBrowserState } from "../src/ui/overlays/pickers/model-browser-state";
import { printRows } from "../src/ui/print-rows";
import { mountLayer } from "./helpers/layer-terminal";

const FREE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const LIST_PRICE = { input: 1.25, output: 10, cacheRead: 0, cacheWrite: 0 };

/** A model whose provider is the selector text before the first `/`. */
function makeModel(selector: string, overrides?: Partial<ModelSpec>): Model {
	const slash = selector.indexOf("/");
	const id = selector.slice(slash + 1);
	return buildModel({
		id,
		name: id,
		api: "ollama-chat",
		provider: selector.slice(0, slash),
		baseUrl: "https://example.com",
		reasoning: false,
		input: ["text"],
		cost: { ...FREE },
		contextWindow: 128_000,
		maxTokens: 1024,
		...overrides,
	});
}

/** A model with an explicit per-M cost, built after construction so invalid rates survive. */
function priced(selector: string, input: number, output: number): Model {
	const model = makeModel(selector);
	model.cost.input = input;
	model.cost.output = output;
	return model;
}

/** The browser's painted rows at `width`, trailing blank rows dropped. */
function renderLines(browser: ModelBrowserState, width: number): string[] {
	const term = mountLayer(() => ModelBrowser({ browser }), { columns: width, rows: 24 });
	try {
		const lines = term.lines();
		while (lines.at(-1) === "") lines.pop();
		return lines;
	} finally {
		term.dispose();
	}
}

/** The browser's first list row at `width`: the first painted row below the search input. */
function firstRow(browser: ModelBrowserState, width: number): string {
	const lines = renderLines(browser, width);
	const search = lines.findIndex(line => line.includes(currentTheme().symbols.symbol("icon.search")));
	return lines.slice(search + 1).find(line => line.trim() !== "") ?? "";
}

/** The rendered row naming `needle`. */
function rowFor(browser: ModelBrowserState, needle: string, width = 120): string | undefined {
	return renderLines(browser, width).find(line => line.includes(needle));
}

/** The detail line (last painted row) of the browser showing only `models`. */
function detailLine(models: Model[], width = 160): string {
	return renderLines(makeBrowser(models), width).at(-1) as string;
}

/** Model rows the browser shows (separators excluded). */
function visibleCount(browser: ModelBrowserState): number {
	return browser.visible.filter(row => !isSeparator(row)).length;
}

/** Model rows left after typing `free`. */
function freeCount(browser: ModelBrowserState): number {
	browser.setQuery("free");
	return visibleCount(browser);
}

/** The selected model's preview as text. */
function previewText(browser: ModelBrowserState, mode: "compact" | "full" = "compact"): string {
	const item = browser.selected();
	if (!item) return "";
	return Bun.stripANSI(printRows(() => modelPreview(browser, item, mode, undefined), 160).join("\n"));
}

/** Headless ranking of `models` for `query`, as selectors. */
function rank(query: string, models: Model[], mruOrder: string[] = [], providerOrder: string[] = []): string[] {
	return rankModelItems(query, buildBrowserItems(models), {
		roles: {},
		mruOrder,
		affinity: buildSearchAffinity(providerOrder, {}, mruOrder),
	}).map(item => item.selector);
}

/** Browser preloaded with `models`, MRU-sorted like the hub does on sync. */
function makeBrowser(
	models: Model[],
	mruOrder: string[] = [],
	options: { roles?: RoleAssignments; providerOrder?: string[] } = {},
): ModelBrowserState {
	const browser = new ModelBrowserState(
		createModelBrowserSource(Settings.isolated({ modelProviderOrder: options.providerOrder ?? [] })),
	);
	const items = buildBrowserItems(models);
	sortModelItems(items, { mruOrder });
	browser.setRoles(options.roles ?? {});
	browser.setMruOrder(mruOrder);
	browser.setItems(items);
	return browser;
}

describe("resolveRoleAssignments", () => {
	test("rejects models of the wrong kind and shows configured smol/slow for unconfigured tiny/advisor roles", () => {
		// The priority heads would otherwise be auto-selected for tiny and advisor.
		const models = ["chat", "image", "custom-smol", "custom-slow", "gemini-3.8-flash", "gpt-5.6-sol"].map(id =>
			makeModel(`demo/${id}`, id === "image" ? { kind: "image" } : undefined),
		);
		const [, image, smol, slow] = models;
		const settings = Settings.isolated({
			modelRoles: { default: "demo/image", image: "demo/image", smol: "demo/custom-smol", slow: "demo/custom-slow" },
		});
		const roles = resolveRoleAssignments(createModelBrowserSource(settings), models, models);
		expect(roles.default).toBeUndefined();
		expect(roles.image?.model).toBe(image);
		expect([roles.smol?.model, roles.slow?.model]).toEqual([smol, slow]);
		expect(roles.tiny).toMatchObject({ model: smol, autoSelected: true });
		expect(roles.advisor).toMatchObject({ model: slow, autoSelected: true });
	});
});

describe("createModelMentionSource", () => {
	function mentionSource(settings: Settings, available: () => Model[], scoped: Model[] = []) {
		return createModelMentionSource({
			source: createModelBrowserSource(settings),
			registry: {
				getError: () => undefined,
				getAvailable: () => [...available()],
				getAll: () => [...available()],
				retryUnavailableDiscovery: () => undefined,
			},
			scopedModels: () => scoped,
		});
	}

	test("refreshes candidates when role settings or availability change between queries", () => {
		const available = [makeModel("a/example-2"), makeModel("b/example-2")];
		const settings = Settings.isolated({ modelRoles: { default: "b/example-2" } });
		const candidates = mentionSource(settings, () => available);
		const selectors = () => candidates("example").map(item => item.selector);

		expect(selectors()).toEqual(["b/example-2", "a/example-2"]);
		settings.setModelRole("default", "a/example-2");
		expect(selectors()).toEqual(["a/example-2", "b/example-2"]);
		available.push(makeModel("c/example-3"));
		expect(selectors()).toContain("c/example-3");
	});

	test("completes speeds after an effort and efforts after a speed, keeping the typed modifier", () => {
		const gpt = makeModel("openai/gpt-x", {
			reasoning: true,
			thinking: { mode: "budget", efforts: [Effort.Low, Effort.High] },
		});
		const candidates = mentionSource(Settings.isolated(), () => [gpt, makeModel("ollama/local")]);
		const values = (text: string) => {
			const completion = getModelMentionSuggestions(text, candidates);
			return completion.kind === "matched" ? completion.suggestions.items.map(item => item.value) : [];
		};
		expect(values("^openai/gpt-x:high:")).toEqual([
			"openai/gpt-x:high:fast",
			"openai/gpt-x:high:ultrafast",
			"openai/gpt-x:high:slow",
			"openai/gpt-x:high:std",
		]);
		expect(values("^openai/gpt-x:fast:")).toEqual(["openai/gpt-x:low:fast", "openai/gpt-x:high:fast"]);
		expect(values("^openai/gpt-x:s")).toEqual(["openai/gpt-x:slow", "openai/gpt-x:std"]);
		// A model with no service-tier knob offers no speeds.
		expect(values("^ollama/local:f")).toEqual(["ollama/local"]);
	});

	test("the palette's model source completes efforts and speeds after either one", () => {
		const gpt = makeModel("openai/gpt-x", {
			reasoning: true,
			thinking: { mode: "budget", efforts: [Effort.Low, Effort.High] },
		});
		const models = new ModelsMentionSource({
			source: createModelBrowserSource(Settings.isolated()),
			registry: {
				getError: () => undefined,
				getAvailable: () => [gpt],
				getAll: () => [gpt],
				retryUnavailableDiscovery: () => undefined,
			},
			scopedModels: () => [],
		});
		const values = (text: string) => models.querySync(parseMentionQuery(text)!).items.map(item => item.value);
		expect(values("^gpt-x:high:u")).toEqual(["openai/gpt-x:high:ultrafast"]);
		expect(values("^gpt-x:fast:h")).toEqual(["openai/gpt-x:high:fast"]);
	});

	test("hides an effort row whose selector names an available model outside the picker scope", () => {
		const glm = makeModel("a/glm", {
			reasoning: true,
			thinking: { mode: "budget", efforts: [Effort.Low, Effort.High, Effort.Max] },
		});
		const candidates = mentionSource(Settings.isolated(), () => [glm, makeModel("a/glm:max")], [glm]);
		const completion = getModelMentionSuggestions("^a/glm:", candidates);
		expect(completion.kind === "matched" && completion.suggestions.items.map(item => item.value)).toEqual([
			"a/glm:low",
			"a/glm:high",
		]);
	});

	test("offers configured roles as `@role` rows for `@` queries, never for concrete-model queries", () => {
		const settings = Settings.isolated({
			modelRoles: { swe: "a/glm:xhigh", terra: "a/glm:high" },
		});
		const candidates = mentionSource(settings, () => [makeModel("a/glm")]);
		const values = (text: string) => {
			const completion = getModelMentionSuggestions(text, candidates);
			return completion.kind === "matched" ? completion.suggestions.items.map(item => item.value) : [];
		};
		// `@` query: matching roles lead, narrowed by the typed prefix.
		expect(values("^@")).toEqual(["@swe", "@terra", "a/glm"]);
		expect(values("^@sw")).toEqual(["@swe"]);
		// No `@`: the role never crowds out concrete model matching.
		expect(values("^swe")).toEqual([]);
		expect(values("^glm")).toEqual(["a/glm"]);
	});

	test("omits unconfigured roles and roles hidden from the picker", () => {
		const settings = Settings.isolated({
			modelRoles: { swe: "a/glm" },
			modelTags: { swe: { name: "SWE", hidden: true } },
		});
		const candidates = mentionSource(settings, () => [makeModel("a/glm")]);
		const completion = getModelMentionSuggestions("^@", candidates);
		const values = completion.kind === "matched" ? completion.suggestions.items.map(item => item.value) : [];
		// Hidden configured roles stay out; unconfigured built-ins (slow, smol) never appear.
		expect(values).toEqual(["a/glm"]);
	});

	test("the palette's model source inserts `^@role` for role rows under the `^` trigger, bare model under `@`", () => {
		// Role name deliberately unrelated to the target's id and display name, so neither row can
		// appear through ordinary model search — only the role-matching path can produce them.
		const swe = makeModel("cliproxy/zz-unrelated", {
			name: "ZZZ",
			reasoning: true,
			thinking: { mode: "budget", efforts: [Effort.Low, Effort.High, Effort.XHigh] },
		});
		const settings = Settings.isolated({
			modelRoles: { swe: "cliproxy/zz-unrelated:xhigh", terra: "cliproxy/zz-unrelated:high" },
		});
		const models = new ModelsMentionSource({
			source: createModelBrowserSource(settings),
			registry: {
				getError: () => undefined,
				getAvailable: () => [swe],
				getAll: () => [swe],
				retryUnavailableDiscovery: () => undefined,
			},
			scopedModels: () => [swe],
		});
		const rows = (text: string) =>
			models.querySync(parseMentionQuery(text)!).items.map(item => [item.value, item.insertText]);
		// `^@swe` (or a prefix) offers the role mention itself; `@swe` keeps the legacy bare-model row.
		expect(rows("^@swe")).toContainEqual(["@swe", "^@swe"]);
		expect(rows("^@sw")).toContainEqual(["@swe", "^@swe"]);
		expect(rows("@swe")).toContainEqual(["cliproxy/zz-unrelated", "^cliproxy/zz-unrelated"]);
		// Two roles sharing one target model each get their own row: they mean different efforts.
		expect(rows("^@")).toContainEqual(["@swe", "^@swe"]);
		expect(rows("^@")).toContainEqual(["@terra", "^@terra"]);
		// A typed modifier suffix survives acceptance instead of reverting to the configured effort.
		expect(rows("^@swe:high")).toContainEqual(["@swe:high", "^@swe:high"]);
	});

	test("role rows complete modifier fragments canonically instead of inserting them verbatim", () => {
		// A role row accepted mid-fragment must insert a mention the registry can resolve:
		// `:h` completes to `:high` on the target model, a garbage fragment falls back to the
		// bare role, and a fully typed valid modifier survives in canonical form. Verbatim
		// fragment insertion leaves literal text that never authorizes delegation.
		const swe = makeModel("cliproxy/zz-unrelated", {
			name: "ZZZ",
			reasoning: true,
			thinking: { mode: "budget", efforts: [Effort.Low, Effort.High, Effort.XHigh] },
		});
		const settings = Settings.isolated({
			modelRoles: { swe: "cliproxy/zz-unrelated:xhigh" },
		});
		const models = new ModelsMentionSource({
			source: createModelBrowserSource(settings),
			registry: {
				getError: () => undefined,
				getAvailable: () => [swe],
				getAll: () => [swe],
				retryUnavailableDiscovery: () => undefined,
			},
			scopedModels: () => [swe],
		});
		const rows = (text: string) => models.querySync(parseMentionQuery(text)!).items.map(item => item.insertText);
		expect(rows("^@swe:h")).toContainEqual("^@swe:high");
		expect(rows("^@swe:h")).not.toContainEqual("^@swe:h");
		expect(rows("^@swe:xyz")).toContainEqual("^@swe");
		expect(rows("^@swe:xyz")).not.toContainEqual("^@swe:xyz");
		expect(rows("^@swe:high")).toContainEqual("^@swe:high");
	});

	test("role completions preserve explicit auto and give each completion its own picker id", () => {
		// `:auto` clears the chain-configured effort, so a completion that drops it silently
		// re-inherits what the user explicitly cleared; and rows sharing one picker id lose
		// all but the first completion to arbitration dedup.
		const swe = makeModel("cliproxy/zz-unrelated", {
			name: "ZZZ",
			reasoning: true,
			thinking: { mode: "budget", efforts: [Effort.Low, Effort.High, Effort.XHigh] },
		});
		const settings = Settings.isolated({
			modelRoles: { swe: "cliproxy/zz-unrelated:xhigh" },
		});
		const models = new ModelsMentionSource({
			source: createModelBrowserSource(settings),
			registry: {
				getError: () => undefined,
				getAvailable: () => [swe],
				getAll: () => [swe],
				retryUnavailableDiscovery: () => undefined,
			},
			scopedModels: () => [swe],
		});
		const rows = (text: string) => models.querySync(parseMentionQuery(text)!).items.map(item => item.insertText);
		expect(rows("^@swe:auto")).toContainEqual("^@swe:auto");
		expect(rows("^@swe:auto")).not.toContainEqual("^@swe");
		expect(rows("^@swe:au")).toContainEqual("^@swe:auto");
		// Every generated completion row survives arbitration: unique picker ids.
		const items = models.querySync(parseMentionQuery("^@swe:")!).items;
		const ids = items.map(item => item.pickerItem?.id);
		expect(new Set(ids).size).toBe(ids.length);
		expect(ids.length).toBeGreaterThan(1);
	});

	test("suffix completions are suppressed when a literal model shadows their resolved spelling", () => {
		// Resolution drops `:auto` from the registered canonical and composes untyped
		// positions from the chain: `@swe:auto:fast` over `swe: "openai/g:xhigh"` registers
		// `openai/g:fast`, and `@swe:fast` registers `openai/g:xhigh:fast`. A literal model
		// id spelling either one exact-binds ahead of the base model, so completions that
		// collide insert a mention resolving to the wrong model — or one validation
		// refuses outright — and must not be offered.
		const base = makeModel("openai/g", {
			name: "G",
			reasoning: true,
			thinking: { mode: "budget", efforts: [Effort.Low, Effort.High, Effort.Max] },
		});
		const fastLiteral = makeModel("openai/g:fast", { name: "G fast literal" });
		const models = new ModelsMentionSource({
			source: createModelBrowserSource(Settings.isolated({ modelRoles: { swe: "openai/g:xhigh" } })),
			registry: {
				getError: () => undefined,
				getAvailable: () => [base, fastLiteral],
				getAll: () => [base, fastLiteral],
				retryUnavailableDiscovery: () => undefined,
			},
			scopedModels: () => [base],
		});
		const rows = (text: string) => models.querySync(parseMentionQuery(text)!).items.map(item => item.insertText);
		// `:auto` clears the inherited effort, so the resolved canonical is `openai/g:fast`
		// — the literal — and the row is suppressed…
		expect(rows("^@swe:auto:f")).not.toContainEqual("^@swe:auto:fast");
		// …while the inherited-effort composition resolves to `openai/g:xhigh:fast`, which
		// no literal shadows, so the plain speed completion survives.
		expect(rows("^@swe:fast")).toContainEqual("^@swe:fast");
		// Non-colliding effort rows complete as before.
		expect(rows("^@swe:hi")).toContainEqual("^@swe:high");
		// Rows for one role target differentiate by insertion in both label and picker label.
		const items = models.querySync(parseMentionQuery("^@swe:")!).items;
		const labels = items.map(item => item.label);
		expect(new Set(labels).size).toBe(labels.length);
	});
});

describe("ModelBrowser search ranking", () => {
	afterEach(() => vi.restoreAllMocks());
	test("the picker uses an opted-in display name without changing the model selector", () => {
		const model = makeModel("example/example-v4", { name: "Example Four" });
		spyOn(catalog, "providerEntry").mockImplementation(key =>
			key === "example" ? { id: "example", defaultModel: model.id, useModelNamesInPicker: true } : undefined,
		);
		const browser = makeBrowser([model]);
		expect(browser.selected()?.selector).toBe("example/example-v4");
		const row = firstRow(browser, 120);
		expect(row).toContain("Example Four");
		expect(row).not.toContain(model.id);
	});

	test("searching a connected account name finds its model rather than the same ID on another provider", () => {
		const name = "Example Cloud subscription";
		spyOn(authRules, "providerConnectedName").mockImplementation(key => (key === "example-cloud" ? name : undefined));
		const browser = makeBrowser([makeModel("example-key/example-v4"), makeModel("example-cloud/example-v4")]);
		browser.setQuery(name);
		expect(browser.visible.flatMap(row => (isSeparator(row) ? [] : [row.selector]))).toEqual([
			"example-cloud/example-v4",
		]);
	});

	test("headless candidates preserve picker relevance and affinity ordering", () => {
		const models = [makeModel("a/example-2"), makeModel("b/example-2"), makeModel("a/other")];
		const mruOrder = ["b/example-2", "a/example-2"];
		const browser = makeBrowser(models, mruOrder, { providerOrder: ["a"] });
		browser.setQuery("example");
		const ranked = rank("example", models, mruOrder, ["a"]);
		expect(ranked).toEqual(["b/example-2", "a/example-2"]);
		expect(browser.selected()?.selector).toBe(ranked[0]);
		expect(ranked.length).toBe(visibleCount(browser));
	});

	test("orders same-provider -latest models alphabetically regardless of input order", () => {
		// Regression: the comparator answered "first wins" for two `-latest` ids.
		const expected = ["demo/alpha-latest", "demo/beta-latest"];
		for (const models of [expected, expected.toReversed()].map(order => order.map(id => makeModel(id)))) {
			const sorted = buildBrowserItems(models);
			sortModelItems(sorted);
			expect(sorted.map(item => item.selector)).toEqual(expected);
			expect(rank("latest", models)).toEqual(expected);
		}
	});

	test("provider/model queries scope by provider prefix, then filter by model id", () => {
		const models = ["openai/gpt-6-sol", "ollama-cloud/deepseek-v4", "ollama/qwen3.8:27b", "ollama/gemma-4"]
			.concat("openrouter/openai/gpt-6-sol")
			.map(selector => makeModel(selector));
		const mru = ["openai/gpt-6-sol", "ollama-cloud/deepseek-v4"];
		// Regression: "ol/" collapsed to "ol", so recent "...-sol" models outranked ollama.
		const prefixed = rank("ol/", models, mru);
		expect(prefixed.slice(0, 3).sort()).toEqual(["ollama-cloud/deepseek-v4", "ollama/gemma-4", "ollama/qwen3.8:27b"]);
		expect(prefixed[3]).toBe("openai/gpt-6-sol");
		// An exact provider outranks a recently used provider it prefixes.
		const exact = rank("ollama/", models, mru);
		expect(exact.slice(0, 2).sort()).toEqual(["ollama/gemma-4", "ollama/qwen3.8:27b"]);
		expect(exact[2]).toBe("ollama-cloud/deepseek-v4");
		expect(rank("ol/qw", models, mru)).toEqual(["ollama/qwen3.8:27b"]);
		// A model id containing a slash stays reachable after the scoped rows.
		expect(rank("openai/gpt-6", models, mru)).toEqual(["openai/gpt-6-sol", "openrouter/openai/gpt-6-sol"]);
	});

	const KILO = "kilo/liquid/lfm-2.5-2.6b:free";
	const OLLAMA = "ollama/lfm2:2.6b";
	const NANO = "nvidia/nemotron-3-nano";
	const [GLIMMER, SPARK] = ["fireworks/muse-glimmer-30b", "meta/muse-spark-1.3-contributor"];
	const paid = (selector: string) =>
		makeModel(selector, { cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } });

	type SearchOptions = { mru?: string[]; roles?: Record<string, string>; providerOrder?: string[] };
	/** Browser over `specs` after typing `query`; `roles` maps role names to selectors in `specs`. */
	function search(specs: (string | Model)[], query: string, options: SearchOptions = {}) {
		const models = specs.map(spec => (typeof spec === "string" ? makeModel(spec) : spec));
		const roles: RoleAssignments = {};
		for (const name in options.roles) {
			const model = models.find(candidate => `${candidate.provider}/${candidate.id}` === options.roles![name])!;
			roles[name] = { model, thinkingLevel: ThinkingLevel.Inherit, autoSelected: false };
		}
		const browser = makeBrowser(models, options.mru, { roles, providerOrder: options.providerOrder });
		browser.setQuery(query);
		return browser;
	}
	const top = (specs: (string | Model)[], query: string, options?: SearchOptions) =>
		search(specs, query, options).selected()?.selector;

	test("an exact query match outranks the MRU model, and MRU breaks ties between equally good matches", () => {
		// Regression: with gpt-5.6-sol as MRU, typing "gpt-5.5" kept the MRU pinned on top.
		const codex = ["gpt-5.6-sol", "gpt-5.6-luna", "gpt-5.5", "gpt-5.4"].map(id => `openai-codex/${id}`);
		expect(top(codex, "gpt-5.5", { mru: codex.slice(0, 2) })).toBe("openai-codex/gpt-5.5");
		expect(top(["g0i/gpt-5.5", "zenmux/gpt-5.5"], "gpt-5.5", { mru: ["zenmux/gpt-5.5"] })).toBe("zenmux/gpt-5.5");
	});

	test("role providers, recently used providers, and explicit provider order outrank punctuation-biased fuzzy scores", () => {
		expect(top([KILO, OLLAMA], "lfm", { roles: { slow: OLLAMA } })).toBe(OLLAMA);
		expect(top([KILO, OLLAMA], "lfm", { mru: ["ollama/qwen2.5:7b"] })).toBe(OLLAMA);
		expect(top([KILO, OLLAMA], "lfm", { mru: ["kilo/qwen2.5:7b"], providerOrder: ["ollama"] })).toBe(OLLAMA);
	});

	test("a recently used model outranks a role-provider peer but not a role-assigned model", () => {
		// Regression: a `glm` role on fireworks made "muse" select fireworks over the model actually used.
		const glm = "fireworks/glm-5.2";
		expect(top([glm, GLIMMER, SPARK], "muse", { mru: [SPARK], roles: { glm } })).toBe(SPARK);
		expect(top([GLIMMER, SPARK], "muse", { mru: [SPARK], roles: { fast: GLIMMER } })).toBe(GLIMMER);
	});

	test("typing free matches zero-cost models, ranks literal :free ids first, and composes with other tokens", () => {
		// Regression: the cost column renders "free", but the haystack was only "provider/id".
		const zeroCost = search([NANO, paid("anthropic/claude-sonnet-4-5")], "free");
		expect([zeroCost.selected()?.selector, visibleCount(zeroCost)]).toEqual([NANO, 1]);
		const literal = search([NANO, KILO], "free");
		expect([literal.selected()?.selector, visibleCount(literal)]).toEqual([KILO, 2]);
		const kimi = search(["nvidia/moonshotai/kimi-k3", paid("moonshot/moonshotai/kimi-k3")], "kimi k3 free");
		expect([kimi.selected()?.selector, visibleCount(kimi)]).toEqual(["nvidia/moonshotai/kimi-k3", 1]);
	});
});

describe("ModelBrowser perf display", () => {
	const intel = () => currentTheme().symbols.symbol("icon.intelligence");
	function perfBrowser(metadata?: Partial<ModelSpec>, measured = true): ModelBrowserState {
		const browser = makeBrowser([makeModel("openai/gpt-5", metadata)]);
		if (measured) browser.setPerfStats(new Map([["openai/gpt-5", { samples: 12, tps: 118.4, ttftMs: 930 }]]));
		return browser;
	}

	test("row perf column scales with width while the detail line always shows measured perf", () => {
		const browser = perfBrowser();
		expect(firstRow(browser, 70)).not.toContain("t/s");
		expect(firstRow(browser, 80)).toContain("118t/s");
		expect(firstRow(browser, 120)).toContain("0.9s 118t/s");
		expect(renderLines(browser, 70).at(-1)).toContain("~118t/s · 0.9s ttft");
	});

	test("catalog metrics fill in when unmeasured, measured TPS wins, and bare models render no metrics", () => {
		const metrics = { int: 45.2, tps: 82.5 };
		const estimated = perfBrowser(metrics, false);
		expect(firstRow(estimated, 120)).toContain(`${intel()} 45`);
		expect(firstRow(estimated, 120)).toContain("~83t/s");
		expect(renderLines(estimated, 120).at(-1)).toContain(`${intel()} 45 · ~83t/s`);

		const measured = firstRow(perfBrowser(metrics), 120);
		expect(measured).toContain("118t/s");
		expect(measured).not.toContain("~83t/s");

		const bare = firstRow(perfBrowser(undefined, false), 120);
		expect(bare).not.toContain("t/s");
		expect(bare).not.toContain(intel());
	});

	test("narrow rows drop cost, then context, before truncating the model name", () => {
		// Set after construction: the catalog would otherwise infer gpt-5's window.
		const model = priced("openai/gpt-5-codex-mini", 100, 0.001);
		model.contextWindow = 128_000;
		const browser = makeBrowser([model]);
		const wide = firstRow(browser, 100);
		expect(wide).toContain("gpt-5-codex-mini");
		expect(wide).toContain("128k");
		expect(wide).toContain("$100/0.001");
		const narrow = firstRow(browser, 34);
		expect(narrow).toContain("gpt-5-codex-mini");
		expect(narrow).toContain("128k");
		expect(narrow).not.toContain("$100");
		const tiny = firstRow(browser, 16);
		expect(tiny).toContain("gpt-5");
		expect(tiny).not.toContain("128k");
	});
});

describe("ModelBrowser native model metadata", () => {
	test("detail line badges upstream flags and appends the flattened provider blurb", () => {
		const flagged = makeModel("fixture/swe-2", {
			description: "Fast\tagentic\ncoder",
			isNew: true,
			isBeta: true,
			isRecommended: true,
		});
		const detail = detailLine([flagged]);
		expect(detail).toContain("swe-2 · new · beta · recommended · 128k ctx · 1k out · free per M");
		expect(detail).toMatch(/free per M · Fast {2,}agentic coder$/);
		expect(detailLine([makeModel("openai/gpt-5")])).toContain("gpt-5 · 128k ctx · 1k out · free per M");
	});

	test("labels declared pricing states instead of calling the zero rate card free", () => {
		// Published rates win over any declared state.
		const metered = makeModel("openai/metered", {
			cost: { ...LIST_PRICE, cacheRead: 0.125 },
			pricingStatus: "unknown",
		});
		expect(detailLine([metered])).toContain("$1.25/10 per M");
		expect(detailLine([makeModel("subscription/included", { pricingStatus: "included" })])).toContain(" · included");
		expect(detailLine([makeModel("fixture/unpriced", { pricingStatus: "unknown" })])).toContain(" · pricing unknown");

		const browser = makeBrowser([makeModel("cursor/default", { pricingStatus: "variable" })]);
		expect(firstRow(browser, 160)).toContain("varies");
		const missing = makeModel("fixture/missing");
		Object.assign(missing, { cost: undefined });
		expect(detailLine([missing])).toContain("free per M");
		expect(freeCount(makeBrowser([missing]))).toBe(1);
		expect(renderLines(browser, 160).at(-1)).toContain("price varies");
		// A router priced per request is not free, so the `free` filter skips it.
		expect(freeCount(browser)).toBe(0);
	});

	test("shows unpriced Cursor snapshots as unknown and keeps them out of free search", () => {
		const cursor = { api: "cursor-agent", baseUrl: "https://api2.cursor.sh" } satisfies Partial<ModelSpec>;
		const unpriced = makeModel("cursor/gpt-6-astra", cursor);
		delete unpriced.pricingStatus; // A cached row saved before the catalog declared this state.
		const browser = makeBrowser([unpriced]);
		expect(firstRow(browser, 160)).toContain("unknown");
		expect(renderLines(browser, 160).at(-1)).toContain("pricing unknown");
		const fullPreview = previewText(browser, "full");
		expect(fullPreview).toContain("pricing unknown");
		expect(fullPreview).not.toContain("per M");
		expect(freeCount(browser)).toBe(0);

		const metered = makeModel("cursor/deepseek-v41-flash-1017-high", cursor);
		expect(firstRow(makeBrowser([metered]), 160)).toContain("$0.3/1.2");
	});

	test("shows the rate card in force, not the one current when the row was built", () => {
		const rate = (effectiveFrom: number, scale: number) => ({
			effectiveFrom,
			input: 2 * scale,
			output: 10 * scale,
			cacheRead: 0.1 * scale,
			cacheWrite: 0,
		});
		const repriced = makeModel("google/dated-list-price", {
			cost: {
				input: 2,
				output: 10,
				cacheRead: 0.1,
				cacheWrite: 0,
				timeBased: {
					offPeakMultiplier: 1,
					peakWindows: [],
					effectiveRates: [rate(-8_640_000_000_000_000, 1), rate(Date.parse("2026-01-01T00:00:00Z"), 2)],
				},
			},
		});
		expect(detailLine([repriced])).toContain("$4/20 per M");
	});

	test.each([
		[0, 0, "free", true],
		[0, 2, "$0/2", false],
		[Number.NaN, 2, "$?/2", false],
		[-1, 0, "$?/0", false],
		[-1, Number.POSITIVE_INFINITY, "$?/?", false],
		[0, -1, "$0/?", false],
		[-1, -2, "$?/?", false],
		[100, 0.001, "$100/0.001", false],
		[0.0000001, 0.001, "$0.0000001/0.001", false],
	] as const)("rates %p/%p render as %p (free filter: %p)", (input, output, cell, free) => {
		const model = priced("fixture/rate", input, output);
		const browser = makeBrowser([model]);
		const rows = renderLines(browser, 100);
		expect(rows.find(line => line.includes("fixture/rate"))).toContain(cell);
		expect(rows.every(line => Bun.stringWidth(line) <= 100)).toBe(true);
		expect(detailLine([model])).toContain(`${cell} per M`);
		expect(freeCount(browser)).toBe(free ? 1 : 0);
	});
});

/** A Factory Droid row: upstream list price as `cost`, the base Standard Credits rate as the badge. */
function droid(id: string, credits: number, overrides?: Partial<ModelSpec>): Model {
	return makeModel(`factory-droid/${id}`, { cost: { ...LIST_PRICE }, factoryDroidCredits: credits, ...overrides });
}

describe("Factory Droid credits", () => {
	test("shows list price with the credit badge; zero list prices and credit-only rows due a charge are not free", () => {
		const browser = makeBrowser([
			droid("claude-opus-5", 2),
			droid("preview-credit-model", 2, { cost: { ...FREE } }),
			// Credit-only rows are classified by the credit rate due now, not the base.
			droid("charged-now", 0, {
				cost: { ...FREE },
				factoryDroidCreditCards: [{ effectiveFrom: Date.now() - 86_400_000, input: 0.5 }],
			}),
		]);
		expect(rowFor(browser, "claude-opus-5")).toContain("$1.25/10 2×");
		for (const [id, badge] of [
			["preview-credit-model", "2×"],
			["charged-now", "0.5×"],
		]) {
			expect(rowFor(browser, id)).toContain(badge);
			expect(rowFor(browser, id)).not.toContain("free");
		}
		expect(freeCount(browser)).toBe(0);
	});

	test("shows the dated credit rate due now and names the next one in the detail, never cutting other facts", () => {
		const upcoming = droid("gpt-5.6-sol", 2, {
			reasoning: true,
			input: ["text", "image"],
			factoryDroidCreditCards: [
				{ effectiveFrom: Date.now() - 86_400_000, input: 1.6 },
				{ effectiveFrom: Date.parse("2099-11-22T00:00:00Z"), input: 2 },
			],
		});
		for (const width of [80, 120]) {
			const rows = renderLines(makeBrowser([upcoming]), width);
			const row = rows.find(line => line.includes("gpt-5.6-sol"));
			expect(row).toContain("$1.25/10 1.6×");
			expect(row).not.toContain("from 2099-11-22");
			expect(rows.some(line => line.includes("reasoning · vision"))).toBe(true);
		}
		expect(renderLines(makeBrowser([upcoming]), 160).some(line => line.includes("· 2× from 2099-11-22"))).toBe(true);
	});

	const startsAt = Date.parse("2026-08-22T00:00:00Z");
	const endsAt = Date.parse("2026-11-22T00:00:00Z");
	const promoted = droid("gpt-5.6-sol", 2, {
		factoryDroidCreditCards: [
			{ effectiveFrom: startsAt, input: 1.6 },
			{ effectiveFrom: endsAt, input: 2 },
		],
	});
	const text = (value: unknown) => JSON.stringify(value);
	const at = (time: number) => setSystemTime(new Date(time));

	test("an open browser drops the discount from rows, picker and preview once the next card takes over", () => {
		try {
			at(endsAt - 1000);
			const browser = makeBrowser([promoted]);
			const catalogue = buildBrowserItems([promoted]);
			expect(rowFor(browser, "gpt-5.6-sol")).toContain("1.6×");
			expect(text(browser.view())).toContain("1.6×");
			expect(text(browser.pickerItems(catalogue))).toContain("1.6×");
			expect(previewText(browser)).toContain("2× from 2026-11-22");

			at(endsAt);
			// A refresh that re-tracks the same items first must not swallow the passed card date.
			expect(text(browser.pickerItems([...catalogue]))).not.toContain("1.6×");
			expect(rowFor(browser, "gpt-5.6-sol")).toContain("$1.25/10 2×");
			expect(text(browser.view())).not.toContain("1.6×");
			expect(previewText(browser)).not.toContain("× from ");
		} finally {
			setSystemTime();
		}
	});

	test("a row hidden while its discounted card takes effect shows the discount when it comes back", () => {
		try {
			at(startsAt - 1000);
			const browser = makeBrowser([]);
			const items = buildBrowserItems([promoted, droid("claude-opus-5", 2)]);
			const without = items.filter(item => item.model !== promoted);
			browser.setItems(items);
			expect(renderLines(browser, 120).join("\n")).toContain("$1.25/10 2×");
			expect(text(browser.view())).toContain("$1.25/10 2×");
			expect(text(browser.pickerItems(items))).toContain("$1.25·10 2×");

			// `@role` mode and scope hops hide the row, then restore the same item objects.
			browser.setItems(without);
			expect(text(browser.view())).not.toContain("gpt-5.6-sol");
			browser.pickerItems(without);
			at(startsAt);
			browser.setItems(items);
			expect(renderLines(browser, 120).join("\n")).toContain("$1.25/10 1.6×");
			expect(text(browser.view())).toContain("1.6×");
			expect(text(browser.pickerItems(items))).toContain("1.6×");
		} finally {
			setSystemTime();
		}
	});

	test("an open `free` search follows credit-only models across cards that charge or free them", () => {
		// Ids without an `e`, so only the `free` search word can match the query.
		const charged = () =>
			droid("kilo", 0, { cost: { ...FREE }, factoryDroidCreditCards: [{ effectiveFrom: startsAt, input: 0.5 }] });
		const freed = () =>
			droid("mango", 0.5, { cost: { ...FREE }, factoryDroidCreditCards: [{ effectiveFrom: endsAt, input: 0 }] });
		const search = (models: Model[]) => {
			const browser = makeBrowser(models);
			browser.setQuery("free");
			return () => renderLines(browser, 120).join("\n");
		};
		try {
			at(startsAt - 1000);
			const both = search([charged(), freed()]);
			expect(both()).toContain("factory-droid/kilo");
			expect(both()).not.toContain("factory-droid/mango");
			at(startsAt);
			expect(both()).not.toContain("factory-droid/kilo");
			at(endsAt);
			expect(both()).toContain("factory-droid/mango");

			// The only dated card belongs to a row the query never showed.
			at(endsAt - 1000);
			const hidden = search([freed()]);
			expect(hidden()).not.toContain("factory-droid/mango");
			at(endsAt);
			expect(hidden()).toContain("factory-droid/mango");
		} finally {
			setSystemTime();
		}
	});
});

describe("serviceTierFor", () => {
	test("labels the live session tier rather than the configured setting", async () => {
		// The setting asks for ultrafast, but `/ultrafast` and `/slow` act on the session's per-family map.
		const settings = Settings.isolated({ "tier.openai": "ultrafast" });
		const astra = makeModel("openai/gpt-6-astra");
		const auth = await AuthStorage.create(":memory:");
		const session = new AgentSession({
			agent: new Agent({ initialState: { model: astra, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			modelRegistry: new ModelRegistry(auth),
			settings,
		});
		onTestFinished(async () => {
			await session.dispose();
			auth.close();
		});
		const browser = new ModelBrowserState(
			createModelBrowserSource(settings, model => session.effectiveServiceTier(model)),
		);
		browser.setItems(buildBrowserItems([astra]));
		browser.setPerfStats(
			new Map([
				["openai/gpt-6-astra", { samples: 4, tps: 25, ttftMs: null }],
				["openai/gpt-6-astra@ultrafast", { samples: 2, tps: 300, ttftMs: null }],
			]),
		);
		const row = () => firstRow(browser, 120);

		expect(row()).toContain("25t/s");
		expect(row()).not.toContain("ultrafast");
		expect(session.setUltrafastMode(true)).toBe(true);
		expect(row()).toContain("300t/s ultrafast");
		session.setUltrafastMode(false);
		expect(row()).toContain("25t/s");
		expect(row()).not.toContain("ultrafast");
	});

	test("without a session, returns the configured tier only when the request would carry it", () => {
		const tierFor = (settings: Record<string, string>, model: Model) =>
			createModelBrowserSource(Settings.isolated(settings)).serviceTierFor?.(model);
		const openai = { "tier.openai": "ultrafast" };
		const firstParty = makeModel("openai/gpt-6-astra");
		const anthropic = makeModel("anthropic/claude-opus-5-5", { api: "anthropic-messages", reasoning: true });
		const codex = (serviceTiers?: string[]) =>
			makeModel("openai-codex/gpt-6-astra", { api: "openai-codex-responses", reasoning: true, serviceTiers });

		expect(tierFor(openai, firstParty)).toBe("ultrafast");
		// Codex sends Ultrafast only when discovery advertises it; the selection degrades to Fast otherwise.
		expect(tierFor(openai, codex())).toBe("priority");
		expect(tierFor(openai, codex(["priority"]))).toBe("priority");
		expect(tierFor(openai, codex(["ultrafast"]))).toBe("ultrafast");
		expect(tierFor(openai, anthropic)).toBeUndefined();
		// Anthropic realizes priority through fast mode, so no served tier is ever recorded for it.
		expect(tierFor({ "tier.anthropic": "priority" }, anthropic)).toBeUndefined();
		expect(tierFor({ "tier.anthropic": "priority" }, firstParty)).toBeUndefined();
	});
});
