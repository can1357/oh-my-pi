import { describe, expect, it } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { Model, ModelKind } from "@oh-my-pi/pi-catalog/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	expandDefaultRetryFallbackChains,
	findRetryFallbackCandidates,
	type RetryFallbackResolutionContext,
	parseRetryFallbackSelector,
	resolveRetryFallbackChainKey,
	validateRetryFallbackChains,
} from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { resolveProviderModelReference } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";

function createContext(
	chains: RetryFallbackResolutionContext["chains"],
	roles: Record<string, string> = {},
	modelLookup = bundledLookup,
): RetryFallbackResolutionContext {
	return { chains, getModelRole: role => roles[role], modelLookup };
}

function lookup(models: Model[]): NonNullable<RetryFallbackResolutionContext["modelLookup"]> {
	return {
		find: (provider, id) => resolveProviderModelReference(provider, id, models),
		hasProvider: provider => models.some(model => model.provider === provider),
	};
}

const bundledLookup = lookup(
	[
		getBundledModel("google", "gemini-3.5-flash"),
		getBundledModel("google-vertex", "gemini-3.5-flash"),
		getBundledModel("openrouter", "google/gemini-3.5-flash"),
		getBundledModel("openai", "gpt-4o-mini"),
		getBundledModel("xai-oauth", "grok-4.7"),
	].filter(model => model !== undefined),
);

describe("retry fallback selector resolution", () => {
	it("chooses exact model, longest wildcard, role and default in order", () => {
		const selector = "openrouter/google/gemini-3.5-flash";
		const priority = ["default", "task", "openrouter/*", "openrouter/google/*", selector];
		const chains = Object.fromEntries(priority.map(key => [key, ["openai/gpt-4o-mini"]]));
		const context = createContext(chains, { task: selector });
		for (const key of priority.toReversed()) {
			expect(resolveRetryFallbackChainKey(context, selector, undefined, "task")).toBe(key);
			delete chains[key];
		}
	});

	it("matches keys and entries by catalog identity across dotted and dashed spellings", () => {
		const sonnet = getBundledModel("anthropic", "claude-sonnet-5-5");
		const models = [sonnet, getBundledModel("openai", "gpt-4o-mini")].filter(model => model !== undefined);
		expect(models).toHaveLength(2);
		const modelLookup = lookup(models);
		const live = "anthropic/claude-sonnet-5-5";

		// The registry accepts the dotted key, so it must outrank the provider wildcard.
		const keyed = createContext(
			{ "anthropic/*": ["openai/gpt-4o-mini:high"], "anthropic/claude-sonnet-5.5": ["openai/gpt-4o-mini"] },
			{},
			modelLookup,
		);
		const key = resolveRetryFallbackChainKey(keyed, live, sonnet);
		expect(key).toBe("anthropic/claude-sonnet-5.5");
		expect(findRetryFallbackCandidates(keyed, key!, live, sonnet).map(candidate => candidate.raw)).toEqual([
			"openai/gpt-4o-mini",
		]);

		// A dotted entry naming the live model is the live model: never a candidate for itself.
		const listed = createContext({ default: ["anthropic/claude-sonnet-5.5", "openai/gpt-4o-mini"] }, {}, modelLookup);
		expect(
			findRetryFallbackCandidates(listed, "default", live, sonnet, { allowMissingPrimary: true }).map(
				candidate => candidate.raw,
			),
		).toEqual(["openai/gpt-4o-mini"]);
	});

	it("keeps effort-routed wire ids distinct from their logical model", () => {
		const mythos = buildModel({
			id: "claude-mythos-9",
			name: "claude-mythos-9",
			api: "devin-agent",
			provider: "devin",
			baseUrl: "https://server.codeium.com",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 64_000,
			requestModelId: "claude-mythos-9-medium",
			thinking: {
				mode: "effort",
				efforts: [Effort.Medium, Effort.High],
				effortRouting: { [Effort.Medium]: "claude-mythos-9-medium", [Effort.High]: "claude-mythos-9-high" },
				requiresEffort: true,
			},
		});
		const modelLookup = lookup([mythos]);

		// An effort-downgrade chain keeps its lower tier as a fallback.
		const downgrade = createContext(
			{ default: ["devin/claude-mythos-9-high", "devin/claude-mythos-9-medium"] },
			{},
			modelLookup,
		);
		expect(
			findRetryFallbackCandidates(downgrade, "default", "devin/claude-mythos-9-high", mythos).map(
				candidate => candidate.raw,
			),
		).toEqual(["devin/claude-mythos-9-medium"]);

		// A key naming the high tier does not capture medium-effort turns.
		const tierKey = createContext(
			{ "devin/claude-mythos-9-high": ["openai/gpt-4o-mini"], "devin/*": ["openai/gpt-4o-mini:high"] },
			{},
			modelLookup,
		);
		expect(resolveRetryFallbackChainKey(tierKey, "devin/claude-mythos-9:medium", mythos)).toBe("devin/*");
	});

	it("does not let a later shared-assignment role steal the default chain", () => {
		const selector = "openrouter/google/gemini-3.5-flash";
		const context = createContext(
			{
				vision: ["openai/gpt-4o-mini"],
				default: ["google/gemini-3.5-flash"],
			},
			{ default: selector, vision: selector },
		);
		expect(resolveRetryFallbackChainKey(context, selector)).toBe("default");
		expect(resolveRetryFallbackChainKey(context, selector, undefined, "default")).toBe("default");
		expect(resolveRetryFallbackChainKey(context, selector, undefined, "vision")).toBe("vision");
	});

	it("uses a hinted role chain when its unqualified primary cannot resolve", () => {
		const context = createContext({ task: ["openai/gpt-4o-mini"] });
		const chainKey = resolveRetryFallbackChainKey(context, "missing-model:high", undefined, "task");
		expect(chainKey).toBe("task");
		if (!chainKey) throw new Error("Expected hinted role fallback chain");
		expect(
			findRetryFallbackCandidates(context, chainKey, "missing-model:high", undefined, {
				allowMissingPrimary: true,
			}),
		).toEqual([
			{
				raw: "openai/gpt-4o-mini",
				provider: "openai",
				id: "gpt-4o-mini",
				thinkingLevel: undefined,
			},
		]);
	});

	it("stops a role chain when its primary assignment is removed at runtime", () => {
		const context = createContext({
			slow: ["google/gemini-3.5-flash", "openai/gpt-4o-mini"],
		});
		expect(findRetryFallbackCandidates(context, "slow", "google/gemini-3.5-flash")).toEqual([]);
	});

	it("expands wildcard candidates from the current selector", () => {
		const selector = "openrouter/google/gemini-3.5-flash";
		const context = createContext({ "openrouter/google/*": ["google-vertex/*"] });
		const candidates = findRetryFallbackCandidates(context, "openrouter/google/*", selector);
		expect(candidates).toEqual([
			{
				raw: "google-vertex/gemini-3.5-flash",
				provider: "google-vertex",
				id: "gemini-3.5-flash",
				thinkingLevel: undefined,
			},
		]);
	});

	it("keeps fixed and automatic effort distinct from inherited effort", () => {
		const entries = ["openai/gpt-4o-mini:low", "openai/gpt-4o-mini:auto", "google/gemini-3.5-flash"];
		const context = createContext({ default: entries });
		const expected = [ThinkingLevel.Low, "auto", undefined] as const;
		expect(entries.map(entry => parseRetryFallbackSelector(entry, context.modelLookup)?.thinkingLevel)).toEqual([
			...expected,
		]);
		const candidates = findRetryFallbackCandidates(context, "default", "xai-oauth/grok-4.7:high");
		expect(candidates.map(candidate => candidate.raw)).toEqual(entries);
		expect(candidates.map(candidate => candidate.thinkingLevel)).toEqual([...expected]);
	});

	it("matches an auto-keyed primary at any effort without demoting it behind a fixed effort", () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model claude-sonnet-4-5");
		const auto = "anthropic/claude-sonnet-4-5:auto";
		const low = "anthropic/claude-sonnet-4-5:low";
		const context = createContext({
			[auto]: ["openai/gpt-4o-mini"],
			[low]: ["google/gemini-3.5-flash"],
		});
		expect(resolveRetryFallbackChainKey(context, auto, model)).toBe(auto);
		expect(resolveRetryFallbackChainKey(context, low, model)).toBe(low);
		expect(resolveRetryFallbackChainKey(context, "anthropic/claude-sonnet-4-5:high", model)).toBe(auto);
	});

	it("inherits the default chain only for chat roles and preserves explicit empty kind chains", () => {
		const defaultChain = ["openai/gpt-4o-mini"];
		const expanded = expandDefaultRetryFallbackChains(
			{ default: defaultChain, slow: ["google/gemini-3.5-flash"], judge: [] },
			["default", "task", "slow", "judge", "image", "web"],
		);
		expect(expanded.task).toBe(defaultChain);
		expect(expanded.slow).toEqual(["google/gemini-3.5-flash"]);
		expect(expanded.judge).toEqual([]);
		expect(expanded.image).toBeUndefined();
		expect(expanded.web).toBeUndefined();
	});

	const gemini = getBundledModel("google", "gemini-3.5-flash");
	const base = "google/gemini-3.5-flash";
	const low = `${base}:low`;
	const high = `${base}:high`;
	const max = `${base}:max`;
	const alias = `${base}:hi`;
	it.each([
		["exact effort beats first different effort", [max, low], low, undefined, low],
		["exact effort beats later different effort", [low, max], low, undefined, low],
		["bare key matches any effort", [base], low, undefined, base],
		["explicit effort beats bare key", [base, low], low, undefined, low],
		["different effort is not adopted", [max], low, undefined, undefined],
		["different effort falls back to default", [max, "default"], low, undefined, "default"],
		["different effort falls back to hinted role", [max, "smol"], low, "smol", "smol"],
		["alias matches canonical effort", [alias], high, undefined, alias],
		["unsupported effort clamps to active effort", [max], high, undefined, max],
		["exact effort beats a clamped match", [max, high], high, undefined, high],
	] as const)("%s", (_name, keys, live, hint, expected) => {
		const context = createContext(Object.fromEntries(keys.map(key => [key, ["openai/gpt-4o-mini"]])));
		expect(resolveRetryFallbackChainKey(context, live, gemini, hint)).toBe(expected);
	});

	it("uses the default chain when the live model matches no role primary (#12421)", () => {
		const live = "openrouter/google/gemini-3.5-flash";
		const context = createContext(
			{
				default: ["openai/gpt-4o-mini", "google/gemini-3.5-flash"],
				slow: ["openai/gpt-4o-mini"],
			},
			{ default: "google/gemini-3.5-flash", slow: "openai/gpt-4o-mini" },
		);
		expect(resolveRetryFallbackChainKey(context, live)).toBe("default");
		// The effective chain leads with `default`'s primary, then the configured entries.
		expect(findRetryFallbackCandidates(context, "default", live).map(candidate => candidate.raw)).toEqual([
			"google/gemini-3.5-flash",
			"openai/gpt-4o-mini",
		]);
	});

	it("keeps a role's chain when the live effort differs from the role's explicit effort (#13789)", () => {
		const model = getBundledModel("xai-oauth", "grok-4.7");
		const high = "xai-oauth/grok-4.7:high";
		const xhigh = "xai-oauth/grok-4.7:xhigh";

		// A spawn `effort` or `/thinking` moved the session off the role's effort.
		const roleOnly = createContext({ task: ["openai/gpt-4o-mini"] }, { task: high });
		expect(resolveRetryFallbackChainKey(roleOnly, xhigh, model)).toBe("task");
		expect(findRetryFallbackCandidates(roleOnly, "task", xhigh, model).map(candidate => candidate.raw)).toEqual([
			"openai/gpt-4o-mini",
		]);

		// A role assigned the live effort still outranks one assigned another effort.
		const exactRole = createContext(
			{ task: ["openai/gpt-4o-mini"], slow: ["openai/gpt-4o-mini:high"] },
			{ task: high, slow: xhigh },
		);
		expect(resolveRetryFallbackChainKey(exactRole, xhigh, model)).toBe("slow");

		// Model-selector keys stay effort-exact.
		const modelKey = createContext({ [high]: ["openai/gpt-4o-mini"] });
		expect(resolveRetryFallbackChainKey(modelKey, xhigh, model)).toBeUndefined();
	});

	it("does not adopt a model-kind role's chain for a chat session on the same model", () => {
		const model = getBundledModel("google", "gemini-3.8-flash");
		const webModel = getBundledModel("web", "parallel");
		if (!model || !webModel) throw new Error("Expected bundled Gemini and web-search test models");
		const live = "google/gemini-3.8-flash:medium";
		const models = [model, webModel];
		const roleModels: Record<string, string> = {
			web: "google/gemini-3.8-flash:minimal",
			task: live,
		};
		const withWebChain = (chains: RetryFallbackResolutionContext["chains"]) =>
			createContext(chains, roleModels, lookup(models));

		// `web` owns the live model at a different effort; its chain is search providers.
		const webOnly = withWebChain({ web: ["web/parallel"] });
		expect(resolveRetryFallbackChainKey(webOnly, live, model)).toBeUndefined();

		// A matching chat role or `default` is still found past the kind role.
		const withTask = withWebChain({ web: ["web/parallel"], task: ["google/gemini-3.5-flash"] });
		expect(resolveRetryFallbackChainKey(withTask, live, model)).toBe("task");
		const withDefault = withWebChain({ web: ["web/parallel"], default: ["google/gemini-3.5-flash"] });
		expect(resolveRetryFallbackChainKey(withDefault, live, model)).toBe("default");

		// A web-search caller names its role explicitly and keeps its own chain.
		expect(resolveRetryFallbackChainKey(webOnly, live, model, "web")).toBe("web");
	});
});

describe("retry fallback route validation", () => {
	it("accepts upstream-pinned keys and entries without credentials or the full catalog but warns for unknown models", () => {
		const model = getBundledModel("openrouter", "qwen/qwen3-coder");
		if (!model) throw new Error("Expected bundled OpenRouter test model");
		const models = [model];
		const registry = {
			find: (provider: string, id: string) => resolveProviderModelReference(provider, id, models),
			hasProvider: (provider: string) => provider === "openrouter",
			getProviderModels: (provider: string) => models.filter(candidate => candidate.provider === provider),
			getAll: (): Model[] => {
				throw new Error("Route validation must not compose the full catalog");
			},
		};
		const pinned = "openrouter/qwen/qwen3-coder:exacto@cerebras";
		const unknown = "openrouter/unknown-model:exacto@cerebras";
		const settings = Settings.isolated({
			"retry.fallbackChains": {
				[pinned]: [],
				[unknown]: [],
				default: [pinned, "openrouter/qwen/qwen3-coder:high@cerebras", unknown],
			},
		});
		const warnings: string[] = [];

		validateRetryFallbackChains(settings, registry, warning => warnings.push(warning));

		expect(warnings).toEqual([
			`retry.fallbackChains key references unknown model: ${unknown}`,
			`Fallback chain for role 'default' references unknown model: ${unknown}`,
		]);
	});
});

describe("retry fallback chain lint", () => {
	const sonnet = getBundledModel("anthropic", "claude-sonnet-5-5");
	const mini = getBundledModel("openai", "gpt-4o-mini");
	if (!sonnet || !mini) throw new Error("Expected bundled Anthropic and OpenAI test models");
	const flash = "amr/deepseek-v4.1-flash";
	const ultra = "commandcode/deepseek-v4.1-flash-ultrafast";
	const vibe = "mistral-vibe/devstral-3";
	const glm = "opencode-go/glm-5";
	const mythos = buildModel({
		id: "claude-mythos-9",
		name: "claude-mythos-9",
		api: "devin-agent",
		provider: "devin",
		baseUrl: "https://server.codeium.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
		requestModelId: "claude-mythos-9-medium",
		thinking: {
			mode: "effort",
			efforts: [Effort.Medium, Effort.High],
			effortRouting: { [Effort.Medium]: "claude-mythos-9-medium", [Effort.High]: "claude-mythos-9-high" },
			requiresEffort: true,
		},
	});
	const models: Model[] = [
		sonnet,
		mini,
		mythos,
		{ ...mini, id: "test-judge", name: "Test Judge", kind: "judge" },
		...[flash, ultra, vibe, glm].map(selector => {
			const [provider, id] = selector.split("/");
			return { ...sonnet, provider, id, name: id };
		}),
	];
	const registry = {
		getAll: (kind: ModelKind | "all" = "chat") =>
			kind === "all" ? models : models.filter(model => (model.kind ?? "chat") === kind),
		find: (provider: string, id: string) => resolveProviderModelReference(provider, id, models),
		hasProvider: (provider: string) => models.some(model => model.provider === provider),
		getProviderModels: (provider: string) => models.filter(model => model.provider === provider),
	};

	function lint(
		chains: Record<string, string[]>,
		modelRoles: Record<string, string>,
		{ enabled = true, pending }: { enabled?: boolean; pending?: string } = {},
	): string[] {
		const warnings: string[] = [];
		validateRetryFallbackChains(
			Settings.isolated({ "retry.fallbackChains": chains, "retry.fallbackChainLint": enabled, modelRoles }),
			registry,
			warning => warnings.push(warning),
			{ isDiscoveryPending: provider => provider === pending },
		);
		return warnings;
	}

	// The operator's shape: a suffixless model key owns the role's primary, the role chain repeats
	// that primary, and `default` lists one entry twice.
	const operatorChains = {
		[flash]: [vibe, ultra],
		default: [`${flash}:max`, `${flash}:max`, glm],
		m_flash: [ultra, vibe, glm, `${flash}:max`, `${ultra}:max`],
	};
	const operatorRoles = { default: vibe, m_flash: `${flash}:max` };
	const operatorWarnings = [
		`Fallback chain for role 'default' repeats a model already in its walk, redundant if this chain is used: ${flash}:max`,
		`Fallback chain for role 'm_flash' is not walked when its primary ${flash}:max fails in a session: model key '${flash}' owns that model`,
		`Fallback chain for role 'm_flash' repeats a model already in its walk, redundant if this chain is used: ${flash}:max`,
	];

	it("reports a shadowed role chain and repeated entries only when enabled", () => {
		expect(lint(operatorChains, operatorRoles)).toEqual(operatorWarnings);
		expect(lint(operatorChains, operatorRoles, { enabled: false })).toEqual([]);
	});

	it("names exact, wildcard and empty model keys that own a role's primary, but not for kind roles", () => {
		const roles = { task: `${flash}:max`, judge: flash };
		expect(lint({ [`${flash}:max`]: [vibe], task: [glm] }, roles)).toEqual([
			`Fallback chain for role 'task' is not walked when its primary ${flash}:max fails in a session: model key '${flash}:max' owns that model`,
		]);
		expect(lint({ "amr/*": [vibe], task: [glm] }, roles)).toEqual([
			`Fallback chain for role 'task' is not walked when its primary ${flash}:max fails in a session: wildcard key 'amr/*' owns that model`,
		]);
		expect(lint({ [flash]: [], task: [glm] }, roles)).toEqual([
			`Fallback chain for role 'task' is not walked when its primary ${flash}:max fails in a session: model key '${flash}' owns that model, and its empty chain disables fallback`,
		]);
		// A role's empty chain disables fallback only while no model key owns its primary.
		expect(lint({ [flash]: [vibe], task: [] }, roles)).toEqual([
			`Fallback chain for role 'task' is not walked when its primary ${flash}:max fails in a session: model key '${flash}' owns that model, so the role's empty chain does not disable fallback`,
		]);
		expect(lint({ [flash]: [], task: [] }, roles)).toEqual([]);
		// A key at another explicit effort does not own the primary, so the role chain still runs.
		expect(lint({ [`${flash}:low`]: [vibe], task: [glm] }, roles)).toEqual([]);
		expect(lint({ [flash]: [vibe], judge: ["openai/test-judge"] }, roles)).toEqual([]);
	});

	it("matches a role assigned an effort-tier id as the session reports its logical model", () => {
		// The session runs `devin/claude-mythos-9:high`, which a key naming the wire id does not capture.
		expect(
			lint({ "devin/claude-mythos-9-high": [glm], task: [vibe] }, { task: "devin/claude-mythos-9-high" }),
		).toEqual([]);
		expect(lint({ "devin/claude-mythos-9": [glm], task: [vibe] }, { task: "devin/claude-mythos-9-high" })).toEqual([
			"Fallback chain for role 'task' is not walked when its primary devin/claude-mythos-9:high fails in a session: model key 'devin/claude-mythos-9' owns that model",
		]);
	});

	it("takes the effort-specific key an effort-tier id implies over an empty provider wildcard", () => {
		expect(
			lint(
				{ "devin/claude-mythos-9:high": [glm], "devin/*": [], task: [vibe] },
				{ task: "devin/claude-mythos-9-high" },
			),
		).toEqual([
			"Fallback chain for role 'task' is not walked when its primary devin/claude-mythos-9:high fails in a session: model key 'devin/claude-mythos-9:high' owns that model",
		]);
	});

	it("resolves a role alias like session startup", () => {
		expect(
			lint(
				{ "anthropic/claude-sonnet-5-5": ["openai/gpt-4o-mini"], default: [glm] },
				{ default: "@slow", slow: "anthropic/claude-sonnet-5-5" },
			),
		).toEqual([
			"Fallback chain for role 'default' is not walked when its primary anthropic/claude-sonnet-5-5 fails in a session: model key 'anthropic/claude-sonnet-5-5' owns that model",
		]);
	});

	it("skips a role assigned an ordered list, whose starting model depends on credentials", () => {
		expect(
			lint(
				{ "anthropic/*": ["openai/gpt-4o-mini"], default: [glm] },
				{ default: "anthropic/claude-sonnet-5-5,openai/gpt-4o-mini" },
			),
		).toEqual([]);
	});

	it("counts catalog respellings as repeats but not other efforts or other chains", () => {
		expect(lint({ default: ["anthropic/claude-sonnet-5-5", "anthropic/claude-sonnet-5.5"] }, {})).toEqual([
			"Fallback chain for role 'default' repeats a model already in its walk, redundant if this chain is used: anthropic/claude-sonnet-5.5",
		]);
		expect(
			lint({ task: [`${ultra}:high`, `${ultra}:low`, flash], default: [`${ultra}:high`] }, { task: `${flash}:max` }),
		).toEqual([]);
	});

	it("defers both checks while a selector's provider discovery is pending", () => {
		expect(lint(operatorChains, operatorRoles, { pending: "amr" })).toEqual([]);
		expect(lint(operatorChains, operatorRoles)).toEqual(operatorWarnings);
	});
});

describe("retry fallback kind-role validation", () => {
	const chatModel = getBundledModel("openai", "gpt-4o-mini");
	if (!chatModel) throw new Error("Expected bundled OpenAI test model");
	const judgeModel: Model = { ...chatModel, id: "test-judge", name: "Test Judge", kind: "judge" };
	const imageModel: Model = { ...chatModel, id: "test-image", name: "Test Image", kind: "image" };
	const models = [chatModel, judgeModel, imageModel];
	const registry = {
		getAll: (kind: ModelKind | "all" = "chat") =>
			kind === "all" ? models : models.filter(model => (model.kind ?? "chat") === kind),
		find: (provider: string, id: string) => models.find(model => model.provider === provider && model.id === id),
		hasProvider: (provider: string) => models.some(model => model.provider === provider),
		getProviderModels: (provider: string) => models.filter(model => model.provider === provider),
	};

	function warningsFor(chains: Record<string, string[]>, modelRoles: Record<string, string> = {}, pending = false) {
		const warnings: string[] = [];
		validateRetryFallbackChains(
			Settings.isolated({ "retry.fallbackChains": chains, modelRoles }),
			registry,
			warning => warnings.push(warning),
			{ isDiscoveryPending: provider => pending && provider === "litellm" },
		);
		return warnings;
	}

	it("accepts aliases and fuzzy kind selectors without provider credentials", () => {
		expect(
			warningsFor({ judge: ["@judge", "test-judge"] }, { judge: `${judgeModel.provider}/${judgeModel.id}` }),
		).toEqual([]);
	});

	it("warns for wrong-kind or unknown selectors but defers pending discovery", () => {
		const wrong = `${imageModel.provider}/${imageModel.id}`;
		const missing = `${chatModel.provider}/missing-judge`;
		expect(warningsFor({ judge: [wrong, missing, "litellm/pending-judge"] }, {}, true)).toEqual([
			expect.stringContaining(wrong),
			expect.stringContaining(missing),
		]);
	});

	it("validates provider-qualified kind-role entries without composing the full catalog", () => {
		let fullCatalogReads = 0;
		const countingRegistry = {
			...registry,
			getAll: (kind: ModelKind | "all" = "chat") => {
				fullCatalogReads++;
				return registry.getAll(kind);
			},
		};
		const warnings: string[] = [];

		validateRetryFallbackChains(
			Settings.isolated({ "retry.fallbackChains": { judge: [`${judgeModel.provider}/${judgeModel.id}`] } }),
			countingRegistry,
			warning => warnings.push(warning),
		);
		expect(warnings).toEqual([]);
		expect(fullCatalogReads).toBe(0);

		// A provider-less pattern has no provider slice to check; it must still resolve.
		validateRetryFallbackChains(
			Settings.isolated({ "retry.fallbackChains": { judge: ["test-judge"] } }),
			countingRegistry,
			warning => warnings.push(warning),
		);
		expect(warnings).toEqual([]);
		expect(fullCatalogReads).toBe(1);
	});
});
