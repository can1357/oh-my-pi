import { describe, expect, test, vi } from "bun:test";
import { type Api, Effort, type Model, type ModelSpec } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { DEFAULT_MODEL_PER_PROVIDER } from "@oh-my-pi/pi-catalog/provider-models";
import type { ThinkingConfig } from "@oh-my-pi/pi-catalog/types";
import { logger } from "@oh-my-pi/pi-utils";
import { OAuthRefreshUnavailableError } from "@oh-my-pi/pi-ai/error";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import { parseModelString } from "@oh-my-pi/pi-coding-agent/config/model-selector";
import {
	expandRoleAlias,
	extractExplicitThinkingSelector,
	filterAvailableModelsByEnabledPatterns,
	type ModelLookupRegistry,
	parseModelPattern,
	pickDefaultAvailableModel,
	resolveAgentAdvisorRolePattern,
	resolveAgentAdvisorSelection,
	resolveAgentModelPatterns,
	resolveAgentModelSelection,
	resolveAgentPrewalkPattern,
	resolveAllowedModels,
	resolveCliModel,
	resolveConfiguredModelPatterns,
	resolveExplicitModelRole,
	resolveExactModelIdentity,
	resolveModelFromString,
	resolveModelOverride,
	resolveModelOverrideWithAuthFallback,
	resolveModelRoleValue,
	resolveModelScope,
	resolveRoleChain,
	resolveSessionModelSelector,
	scopeAllowList,
	rolePriorityDefaults,
	resolveProviderModelReference,
	formatModelStringWithRouting,
} from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { DEFAULT_MODEL_ROLE_ALIAS, LEGACY_MODEL_ROLE_ALIAS_PREFIX } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { kNoAuth, ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";

type Level = ConfiguredThinkingLevel | undefined;
type Roles = Record<string, string | string[]>;

const MIN_HIGH = [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High];
const LOW_XHIGH = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh];

/** Minimal model: resolution reads provider, id, api and thinking metadata; the rest is filler. */
function mk(provider: string, id: string, spec: Partial<ModelSpec<Api>> = {}): Model<Api> {
	return buildModel({
		id,
		name: id,
		api: "anthropic-messages",
		provider,
		baseUrl: `https://${provider}.example.com`,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
		...spec,
	});
}

const think = (mode: ThinkingConfig["mode"], efforts: Effort[], extra: Partial<ThinkingConfig> = {}) => ({
	reasoning: true,
	thinking: { mode, efforts, ...extra },
});

const sonnet = mk("anthropic", "claude-sonnet-4-5", think("budget", MIN_HIGH));
const gpt4o = mk("openai", "gpt-4o");
const mockModels = [sonnet, gpt4o];
const glm47 = mk("openrouter", "z-ai/glm-4.7", { api: "openai-completions", ...think("budget", MIN_HIGH) });
const openRouterModels = [
	mk("openrouter", "qwen/qwen3-coder:exacto", think("budget", MIN_HIGH)),
	mk("openrouter", "openai/gpt-4o:extended"),
	glm47,
	mk("openrouter", "deepseek/deepseek-v4-pro", { api: "openai-completions", reasoning: true }),
];
const maxSuffixModels = [
	mk("nanogpt", "coding-router", think("effort", LOW_XHIGH)),
	mk("nanogpt", "coding-router:max"),
	mk("nanogpt", "coding-router:low", think("effort", LOW_XHIGH)),
];
// The longer sibling embeds a thinking-tier token (`-highspeed` contains `high`).
const kimiSiblings = ["kimi-for-coding", "kimi-for-coding-highspeed"].map(id =>
	mk("kimi-code", id, think("effort", MIN_HIGH)),
);
const autoSuffixModels = [mk("example", "runtime:auto")];
const codexModels = ["gpt-5.3-codex", "gpt-5.3-codex-spark"].map(id =>
	mk("openai-codex", id, think("effort", LOW_XHIGH)),
);
const opus47 = mk("anthropic", "claude-opus-4-7", think("anthropic-adaptive", [...LOW_XHIGH, Effort.Max]));
const gpt55Models = [
	mk("openai", "gpt-5.5", { api: "openai-responses", ...think("effort", LOW_XHIGH) }),
	mk("openai-codex", "gpt-5.5", { api: "openai-codex-responses", ...think("effort", LOW_XHIGH) }),
];
const allModels = [
	...mockModels,
	...openRouterModels,
	mk("kimi-code", "kimi-k2.5"),
	mk("openrouter", "moonshotai/kimi-k2.5"),
	...codexModels,
];

const SONNET = "anthropic/claude-sonnet-4-5";
const QWEN_ID = "qwen/qwen3-coder:exacto";
const QWEN = `openrouter/${QWEN_ID}`;
const GLM_CEREBRAS = "openrouter/z-ai/glm-4.7@cerebras";
const RUNTIME = "runtime-provider/runtime-model";
const PROFILE_ARN = "arn:aws:bedrock:us-east-2:1234567890:application-inference-profile/company-opus-48";

const opus = (provider: string, id: string) => mk(provider, id, think("budget", [...MIN_HIGH, Effort.XHigh]));
const bedrock = (spec: Partial<ModelSpec<Api>> = {}) =>
	mk("amazon-bedrock", DEFAULT_MODEL_PER_PROVIDER["amazon-bedrock"], {
		api: "bedrock-converse-stream",
		reasoning: true,
		...spec,
	});
const route = (model: Model<Api> | undefined) => model && formatModelStringWithRouting(model);
const lookup = (models: Model<Api>[]): ModelLookupRegistry => ({ getAvailable: () => models });
const registryOf = (all: Model<Api>[], available = all) => ({ getAll: () => all, getAvailable: () => available });
const cli = (cliModel: string, options: Partial<Parameters<typeof resolveCliModel>[0]> = {}) =>
	resolveCliModel({ cliModel, modelRegistry: registryOf(allModels), ...options });
const roles = (modelRoles: Roles) => Settings.isolated({ modelRoles });
const literalIds =
	(...ids: string[]) =>
	(provider: string | undefined, id: string) =>
		ids.includes(provider === undefined ? id : `${provider}/${id}`);

describe("pickDefaultAvailableModel", () => {
	const anthropicDefault = opus("anthropic", DEFAULT_MODEL_PER_PROVIDER.anthropic);

	test("does not auto-select Apple Foundation Models but retains explicit selection", () => {
		const apple = mk("apple", "on-device", {
			api: "apple-foundation-models",
			baseUrl: "local://apple-foundation-models",
		});
		expect(pickDefaultAvailableModel([apple])).toBeUndefined();
		expect(pickDefaultAvailableModel([apple, anthropicDefault])).toBe(anthropicDefault);
		expect(pickDefaultAvailableModel([apple, anthropicDefault], () => true)).toBe(anthropicDefault);
		expect(parseModelPattern("apple/on-device", [apple]).model).toBe(apple);
	});

	test("prefers Codex OAuth for the shared GPT default but keeps earlier provider defaults ahead", () => {
		const shared = ["openai", "github-copilot", "openai-codex"].map(provider =>
			mk(provider, DEFAULT_MODEL_PER_PROVIDER[provider], think("effort", LOW_XHIGH)),
		);
		expect(pickDefaultAvailableModel(shared)?.provider).toBe("openai-codex");
		expect(pickDefaultAvailableModel([anthropicDefault, ...shared])).toBe(anthropicDefault);
	});

	test("uses the Zhipu Coding Plan login-validated model before newer z.ai defaults", () => {
		const zhipu = (id: string) => mk("zhipu-coding-plan", id, { api: "openai-completions", reasoning: true });
		const models = [zhipu("glm-5.1"), zhipu("glm-5.2"), mk("zai", "glm-5.2", { reasoning: true })];
		expect(route(pickDefaultAvailableModel(models))).toBe("zhipu-coding-plan/glm-5.1");
	});

	test("prefers SuperGrok over paid xAI when both defaults are present", () => {
		const paid = getBundledModel("xai", DEFAULT_MODEL_PER_PROVIDER.xai);
		const oauth = getBundledModel("xai-oauth", DEFAULT_MODEL_PER_PROVIDER["xai-oauth"]);
		if (!paid || !oauth) throw new Error("Expected bundled xAI provider defaults");
		expect(pickDefaultAvailableModel([paid, oauth])?.provider).toBe("xai-oauth");
		expect(pickDefaultAvailableModel([paid])?.provider).toBe("xai");
	});

	test("prefers a concretely-authed provider over a sentinel-only ambient provider (issue #9967)", () => {
		// A stray ~/.aws profile makes Bedrock ambiently available ahead of a real Anthropic login.
		const models = [bedrock(), anthropicDefault];
		expect(pickDefaultAvailableModel(models)?.provider).toBe("amazon-bedrock");
		expect(pickDefaultAvailableModel(models, provider => provider === "anthropic")).toBe(anthropicDefault);
		// The sentinel-only provider still wins when it is the only option.
		expect(pickDefaultAvailableModel([bedrock()], () => false)?.provider).toBe("amazon-bedrock");
	});

	test("checks concrete auth once per provider", () => {
		const checked: string[] = [];
		const models = [bedrock(), bedrock({ id: "us.anthropic.claude-sonnet-4-6" }), anthropicDefault];
		const picked = pickDefaultAvailableModel(models, provider => {
			checked.push(provider);
			return provider === "anthropic";
		});
		expect(picked).toBe(anthropicDefault);
		expect(checked).toEqual(["amazon-bedrock", "anthropic"]);
	});
});

describe("parseModelPattern", () => {
	test.each<[string, Model<Api>[], string | undefined, Level]>([
		["claude-sonnet-4-5", allModels, SONNET, undefined],
		["sonnet", allModels, SONNET, undefined],
		["nonexistent", allModels, undefined, undefined],
		// max is a real level once the literal pattern misses; literal ids ending in a level suffix win.
		["gpt-5.3-codex:max", allModels, "openai-codex/gpt-5.3-codex", Effort.Max],
		["nanogpt/coding-router:max", maxSuffixModels, "nanogpt/coding-router:max", undefined],
		["router:low", maxSuffixModels, "nanogpt/coding-router:low", undefined],
		["example/runtime:auto", autoSuffixModels, "example/runtime:auto", undefined],
		// #5151: the suffix is stripped before fuzzy matching, never absorbed into the longer sibling id.
		["kimi-code/kimi-for-coding:high", kimiSiblings, "kimi-code/kimi-for-coding", Effort.High],
		["kimi-for-coding:high", kimiSiblings, "kimi-code/kimi-for-coding", Effort.High],
		["kimi-code/kimi-for-coding-highspeed:high", kimiSiblings, "kimi-code/kimi-for-coding-highspeed", Effort.High],
		// OpenRouter ids containing colons.
		[QWEN_ID, allModels, QWEN, undefined],
		[QWEN, allModels, QWEN, undefined],
		["qwen/qwen3-coder:exacto:high", allModels, QWEN, Effort.High],
		[`${QWEN}:high`, allModels, QWEN, Effort.High],
		["openai/gpt-4o:extended", allModels, "openrouter/openai/gpt-4o:extended", undefined],
		// Route suffixes absent from the catalog clone the base; max stays a thinking level, never a route.
		["openrouter/z-ai/glm-4.7-20251222:nitro", allModels, "openrouter/z-ai/glm-4.7-20251222:nitro", undefined],
		["openrouter/z-ai/glm-4.7-20251222:nitro:high", allModels, "openrouter/z-ai/glm-4.7-20251222:nitro", Effort.High],
		["openrouter/z-ai/glm-4.7:max", allModels, "openrouter/z-ai/glm-4.7", Effort.Max],
	])("%s", (pattern, models, expected, thinkingLevel) => {
		const result = parseModelPattern(pattern, models);
		expect(route(result.model)).toBe(expected);
		expect(result).toMatchObject({
			thinkingLevel,
			explicitThinkingLevel: thinkingLevel !== undefined,
			warning: undefined,
		});
	});

	test("accepts every thinking level suffix", () => {
		const levels: ConfiguredThinkingLevel[] = ["off", ...MIN_HIGH, Effort.XHigh, Effort.Max, Effort.Persistent];
		for (const level of levels) {
			expect(parseModelPattern(`sonnet:${level}`, allModels)).toMatchObject({
				model: sonnet,
				thinkingLevel: level,
				warning: undefined,
			});
		}
	});

	test.each([
		["sonnet:random", sonnet.id],
		["sonnet:", sonnet.id],
		["qwen/qwen3-coder:exacto:random", QWEN_ID],
		["qwen/qwen3-coder:exacto:high:random", QWEN_ID],
	])("%s warns about the invalid level and keeps the base model", (pattern, id) => {
		const result = parseModelPattern(pattern, allModels);
		expect(result.model?.id).toBe(id);
		expect(result).toMatchObject({ thinkingLevel: undefined, explicitThinkingLevel: false });
		expect(result.warning).toContain("Invalid thinking level");
		expect(result.warning).toContain(`"${pattern.slice(pattern.lastIndexOf(":") + 1)}"`);
	});

	test.each<[string[], string]>([
		[[], "kimi-code/kimi-k2.5"],
		[["openrouter/moonshotai/kimi-k2.5"], "openrouter/moonshotai/kimi-k2.5"],
	])("prefers first-party providers unless usage order %j says otherwise", (usageOrder, expected) => {
		expect(route(parseModelPattern("k2.5", allModels, { usageOrder }).model)).toBe(expected);
	});

	describe("provider-qualified selectors never shadow onto another provider's raw ids", () => {
		const anthropicOpus5 = opus("anthropic", "claude-opus-5");
		const openRouterOpus5 = opus("openrouter", "anthropic/claude-opus-5");
		// First-party ids spell revisions with dashes; aggregator flat ids use dots.
		const anthropicFable = opus("anthropic", "claude-fable-5-1");
		const openRouterFable = opus("openrouter", "anthropic/claude-fable-5.1");
		// A models.yml provider carries no bundled catalog, so its literal slash id is never locked out.
		const proxyOpus5 = opus("my-proxy", "anthropic/claude-opus-5");
		const openRouterGemini = mk("openrouter", "google/gemini-openrouter-only");

		test.each<[string, Model<Api>[], string | undefined]>([
			// Bundled anthropic carries the id but is absent (disabled, no creds): fail closed, case-insensitively.
			["anthropic/claude-opus-5", [openRouterOpus5], undefined],
			["Anthropic/Claude-Opus-5", [openRouterOpus5], undefined],
			["anthropic/claude-opus-5", [anthropicOpus5, openRouterOpus5], "anthropic/claude-opus-5"],
			["openrouter/anthropic/claude-opus-5", [openRouterOpus5], "openrouter/anthropic/claude-opus-5"],
			["anthropic/claude-fable-5.1", [openRouterFable], undefined],
			[
				"openrouter/anthropic/claude-fable-5-1",
				[anthropicFable, openRouterFable],
				"openrouter/anthropic/claude-fable-5.1",
			],
			["anthropic/claude-opus-5", [proxyOpus5], "my-proxy/anthropic/claude-opus-5"],
			["my-proxy/anthropic/claude-opus-5", [proxyOpus5], "my-proxy/anthropic/claude-opus-5"],
			// A catalog provider missing from the pool, even one with no bundled rows, still locks its prefix.
			["google/gemini-openrouter", [openRouterGemini], undefined],
			["google/gemini-openrouter-only", [openRouterGemini], "openrouter/google/gemini-openrouter-only"],
			["ollama/llama3", [mk("custom-gateway", "ollama/llama3-latest")], undefined],
			// @slug on a non-aggregator model is never silent routing.
			["gpt-4o@cerebras", allModels, undefined],
		])("%s", (pattern, models, expected) => {
			expect(route(parseModelPattern(pattern, models).model)).toBe(expected);
		});

		test("the dotted revision spelling resolves to the first-party provider", () => {
			const result = parseModelPattern("anthropic/claude-fable-5.1:high", [openRouterFable, anthropicFable]);
			expect(result.model).toBe(anthropicFable);
			expect(result.thinkingLevel).toBe(Effort.High);
		});

		test("resolveModelFromString and resolveCliModel apply the same lock", () => {
			expect(resolveModelFromString("anthropic/claude-opus-5", [openRouterOpus5])).toBeUndefined();
			const locked = cli("anthropic/claude-opus-5", { modelRegistry: registryOf([openRouterOpus5], []) });
			expect(locked.model).toBeUndefined();
			expect(locked.error).toBeTruthy();
			const proxied = cli("anthropic/claude-opus-5", { modelRegistry: registryOf([proxyOpus5]) });
			expect(proxied).toMatchObject({ model: proxyOpus5, error: undefined });
		});

		test("a registry provider with no models yet still locks its prefix", () => {
			// `proxy` is a discovery provider whose cache is still empty.
			const routedProxy = mk("custom-gateway", "proxy/foo-latest");
			const modelRegistry = {
				...registryOf([routedProxy]),
				hasProvider: (provider: string) => provider === "proxy",
			};
			expect(cli("proxy/foo", { modelRegistry }).model).toBeUndefined();
			expect(cli("proxy/foo-latest", { modelRegistry }).model).toBe(routedProxy);
		});

		test("ambiguous provider references stay unresolved on cold and indexed catalogs", () => {
			const duplicate = mk("proxy", "model-4-1");
			const distinct = mk("other", duplicate.id);
			const models = [duplicate, distinct, mk("PROXY", duplicate.id), duplicate];
			const lookup = (selector: string) => resolveProviderModelReference("Proxy", selector, models);
			for (let pass = 0; pass < 3; pass++) {
				expect(lookup("model-4-1")).toBeUndefined();
				expect(lookup("MODEL-4-1")).toBeUndefined();
				expect(lookup("model-4.1")).toBeUndefined();
				expect(resolveProviderModelReference("other", duplicate.id, models)).toBe(distinct);
			}
		});

		test("a refreshed pool picks replacement rows and uses the new order to break substring ties", () => {
			const anchor = mk("proxy", "unrelated");
			const left = mk("proxy", "shared-left");
			const right = mk("proxy", "shared-right");
			const initial = [anchor, left, right];
			expect(parseModelPattern("proxy/shared-left", initial).model).toBe(left);
			expect(parseModelPattern("shared", initial).model).toBe(left);

			const replacement = mk("proxy", left.id, { contextWindow: 16384 });
			const refreshed = [anchor, replacement, right];
			expect(parseModelPattern("proxy/shared-left", refreshed).model).toBe(replacement);
			expect(parseModelPattern("shared", refreshed).model).toBe(replacement);
			expect(parseModelPattern("shared", [anchor, right, replacement]).model).toBe(right);
		});

		test("ids differing only by case on one provider each resolve their exact selector (#17580)", () => {
			const bundled = opus("xiaomi", "mimo-v2.6-pro");
			const custom = opus("xiaomi", "MiMo-V2.6-Pro");
			expect(resolveModelRoleValue("xiaomi/MiMo-V2.6-Pro", [bundled, custom]).model).toBe(custom);
			expect(resolveModelRoleValue("xiaomi/mimo-v2.6-pro:high", [bundled, custom]).model).toBe(bundled);
			// A spelling matching neither id exactly stays ambiguous and fails closed.
			expect(resolveModelRoleValue("xiaomi/MIMO-V2.6-PRO", [bundled, custom]).model).toBeUndefined();
		});
	});
});

describe("role priorities and chains", () => {
	const rc = (provider: string, id: string) => mk(provider, id, { api: "openai-completions" });
	const exa = rc("web", "exa");
	const parallel = rc("web", "parallel");
	const chainOf = (role: string, settings: Settings, models: Model<Api>[]) =>
		resolveRoleChain(role, settings, models).map(candidate => [route(candidate.model), candidate.explicit]);

	test("role priority defaults accept arbitrary role names safely", () => {
		expect(rolePriorityDefaults("not-a-built-in-role")).toEqual([]);
		expect(rolePriorityDefaults("__proto__")).toEqual([]);
		expect(rolePriorityDefaults("memory")).toEqual(rolePriorityDefaults("smol"));
	});

	test("built-in smol priorities match `*-mini` ids but not gemini or minimax ids", () => {
		const settings = Settings.isolated({});
		const large = [
			rc("custom", "google/gemini-3.1-pro-preview"),
			rc("google", "gemini-2.5-pro"),
			rc("minimax", "MiniMax-M2"),
		];
		expect(resolveModelRoleValue("@smol", large, { settings }).model).toBeUndefined();
		const withMini = [...large, rc("openai", "o4-mini")];
		expect(resolveModelRoleValue("@smol", withMini, { settings }).model?.id).toBe("o4-mini");
	});

	test("appends non-explicit web defaults after a configured primary", () => {
		expect(chainOf("web", roles({ web: "web/exa" }), [exa, parallel, rc("web", "duckduckgo")])).toEqual([
			["web/exa", true],
			["web/parallel", false],
			["web/duckduckgo", false],
		]);
	});

	test.each<[Roles, Model<Api>[], (string | undefined)[]]>([
		[{ web: "web/exa-pro" }, [exa, parallel], ["web/exa-pro", undefined]],
		[{ web: "web/exa" }, [exa], [undefined]],
		[{ web: "web/exa-pro,web/exa" }, [exa], ["web/exa-pro"]],
		[{ web: "missing,web/exa-pro,web/exa" }, [exa], ["web/exa-pro"]],
		[{ web: "@search", search: "web/exa-pro" }, [parallel], ["web/exa-pro"]],
	])("marks only the candidate replacing an unresolved configured selector (%j)", (modelRoles, models, expected) => {
		expect(resolveRoleChain("web", roles(modelRoles), models).map(candidate => candidate.replaces)).toEqual(expected);
	});

	test("a default primary is explicit when a fallback names it or the role key is present but empty", () => {
		for (const settings of [
			Settings.isolated({ "retry.fallbackChains": { web: ["web/parallel"] } }),
			roles({ web: "" }),
		]) {
			expect(chainOf("web", settings, [parallel])).toEqual([["web/parallel", true]]);
		}
	});

	test("an explicitly empty retry chain disables role-default fallbacks", () => {
		const settings = Settings.isolated({ modelRoles: { web: "web/exa" }, "retry.fallbackChains": { web: [] } });
		expect(chainOf("web", settings, [exa, parallel])).toEqual([["web/exa", true]]);
	});

	test("deduplicates by routed identity while retaining distinct upstream routes", () => {
		const settings = Settings.isolated({
			modelRoles: { routed: GLM_CEREBRAS },
			"retry.fallbackChains": { routed: ["openrouter/z-ai/glm-4.7@openai", GLM_CEREBRAS] },
		});
		expect(chainOf("routed", settings, openRouterModels)).toEqual([
			[GLM_CEREBRAS, true],
			["openrouter/z-ai/glm-4.7@openai", true],
		]);
	});

	test("judge defaults follow the @tiny/@smol/@default roles instead of matching Vertex `@default` ids", () => {
		const models = [rc("google-vertex", "claude-opus-4-8@default"), rc("local", "qwen-small"), rc("local", "big")];
		const settings = roles({ tiny: "local/qwen-small", default: "local/big" });
		expect(resolveRoleChain("judge", settings, models).map(candidate => route(candidate.model))).toEqual([
			"local/qwen-small",
			"local/big",
		]);
	});

	test("memory inherits configured tiny without kind roles inheriting configured default", () => {
		const tiny = rc("local", "tiny-model");
		const defaultModel = rc("local", "default-model");
		const settings = roles({ default: "local/default-model", tiny: "local/tiny-model" });
		expect(resolveRoleChain("memory", settings, [defaultModel, tiny])[0]?.model).toBe(tiny);
		const image = rc("openai", "gpt-image-2");
		expect(resolveRoleChain("image", settings, [defaultModel, image])[0]?.model).toBe(image);
	});
});

describe("resolveModelRoleValue", () => {
	test.each<[string, Roles, Model<Api>[], string, Level]>([
		// Role aliases expand before the thinking suffix parses; role resolution clamps to the model ladder.
		["@smol:high", { smol: QWEN }, allModels, QWEN, Effort.High],
		["@smol:max", { smol: "openai-codex/gpt-5.3-codex" }, allModels, "openai-codex/gpt-5.3-codex", Effort.XHigh],
		["@default", { default: QWEN }, allModels, QWEN, undefined],
		// #10853: a custom role referencing another custom role expands without the retry fallback path.
		["@fast_worker", { task: QWEN, fast_worker: "@task" }, allModels, QWEN, undefined],
		["@advisor", { default: QWEN, smol: "@default", slow: "@smol" }, allModels, QWEN, undefined],
		// The outer advisor level overrides the inherited slow effort and keeps a literal suffix id.
		[
			"@advisor:high",
			{ slow: "nanogpt/coding-router:max" },
			[maxSuffixModels[0]],
			"nanogpt/coding-router",
			Effort.High,
		],
		[
			"@advisor:high",
			{ slow: "nanogpt/coding-router:max" },
			maxSuffixModels,
			"nanogpt/coding-router:max",
			Effort.High,
		],
		// Direct comma chains split before parsing thinking; later entries apply when earlier ones miss.
		[`${SONNET}:off,openai/gpt-4o:off`, {}, allModels, SONNET, "off"],
		["anthropic/missing:off,openai/gpt-4o:off", {}, allModels, "openai/gpt-4o", "off"],
		// Exact codex ids never substring-match codex-spark.
		["openai-codex/gpt-5.3-codex:xhigh", {}, allModels, "openai-codex/gpt-5.3-codex", Effort.XHigh],
		["gpt-5.3-codex:xhigh", {}, allModels, "openai-codex/gpt-5.3-codex", Effort.XHigh],
		[`${SONNET}:xhigh`, {}, allModels, SONNET, Effort.High],
		["anthropic/claude-opus-4-7:max", {}, [opus47], "anthropic/claude-opus-4-7", Effort.Max],
		[`${SONNET}:auto`, {}, allModels, SONNET, "auto"],
	])("%s with roles %j", (value, modelRoles, models, expected, thinkingLevel) => {
		const result = resolveModelRoleValue(value, models, { settings: roles(modelRoles) });
		expect(route(result.model)).toBe(expected);
		expect(result).toMatchObject({
			thinkingLevel,
			explicitThinkingLevel: thinkingLevel !== undefined,
			warning: undefined,
		});
	});
});

describe("agent prewalk and advisor selection", () => {
	// Settings override wins; "on" keeps the agent's custom target; a blank override falls through.
	test.each<[string | undefined, boolean | string | undefined, string | undefined]>([
		[undefined, true, "@smol"],
		[undefined, "@very-smol", "@very-smol"],
		[undefined, false, undefined],
		[undefined, undefined, undefined],
		["off", true, undefined],
		["off", "@very-smol", undefined],
		["on", false, "@smol"],
		["openai/gpt-4o", false, "openai/gpt-4o"],
		["on", "@very-smol", "@very-smol"],
		["on", undefined, "@smol"],
		["  ", true, "@smol"],
		["", false, undefined],
	])("prewalk: override %p, agent %p → %p", (settingsOverride, agentPrewalk, expected) => {
		expect(resolveAgentPrewalkPattern({ settingsOverride, agentPrewalk })).toBe(expected);
	});

	test.each<[string | undefined, boolean | string | undefined, { model?: string } | undefined]>([
		[undefined, true, {}],
		[undefined, "moonshot/k3", { model: "moonshot/k3" }],
		[undefined, false, undefined],
		[undefined, undefined, undefined],
		["off", true, undefined],
		["off", "moonshot/k3", undefined],
		["on", false, {}],
		["openai/gpt-4o", false, { model: "openai/gpt-4o" }],
		["on", "moonshot/k3", { model: "moonshot/k3" }],
		["on", undefined, {}],
		["  ", true, {}],
		["", false, undefined],
	])("advisor: override %p, agent %p → %j", (settingsOverride, agentAdvisor, expected) => {
		expect(resolveAgentAdvisorSelection({ settingsOverride, agentAdvisor })).toEqual(expected);
	});

	test("a self-referential @advisor resolves to the owner's advisor role inside the spawned session", () => {
		const owner = roles({ advisor: "anthropic/claude-haiku-4-5" });
		const child = roles({
			...owner.getModelRoles(),
			advisor: resolveAgentAdvisorRolePattern("@advisor:high", owner),
		});
		expect(resolveConfiguredModelPatterns("@advisor", child)).toEqual(["anthropic/claude-haiku-4-5:high"]);
	});
});

describe("resolveAgentModelPatterns", () => {
	test("pairs the first non-empty source's role with its patterns, skipping aliases with no patterns", () => {
		const settings = roles({ empty: "", override: "openai/gpt-4o", definition: SONNET });
		const select = (requestModel: string, settingsOverride: string) =>
			resolveAgentModelSelection({ requestModel, settingsOverride, agentModel: ["@definition"], settings });

		expect(select("", "@override")).toEqual({ patterns: ["openai/gpt-4o"], role: "override" });
		expect(select("@empty", ",,")).toEqual({ patterns: [SONNET], role: "definition" });
		// An explicit selector carries no role identity, even when a role names the same model.
		expect(select("openai/gpt-4o", "@override")).toEqual({ patterns: ["openai/gpt-4o"], role: undefined });
	});

	test.each<[string, string | undefined, Roles, string[]]>([
		// @task unset falls back to the active session model; a configured task role wins over it.
		["@task", "openai/gpt-4o", { default: SONNET }, ["openai/gpt-4o"]],
		["@task", "openai/gpt-4o", { default: "openai/gpt-4o", task: `${SONNET}:high` }, [`${SONNET}:high`]],
		["@task", undefined, { task: [SONNET, "zai/glm-5.2:high"] }, [SONNET, "zai/glm-5.2:high"]],
		// Unconfigured roles inherit default / smol / slow before priority defaults.
		["@smol", undefined, { default: "local/llama" }, ["local/llama"]],
		["@slow", undefined, { default: "local/llama" }, ["local/llama"]],
		["@tiny", undefined, { default: "local/default", smol: "baseten/custom-smol:max" }, ["baseten/custom-smol:max"]],
		[
			"@advisor",
			undefined,
			{ default: "local/default", slow: "baseten/custom-slow:max" },
			["baseten/custom-slow:max"],
		],
		["@smol", undefined, { default: "@slow", slow: SONNET }, [SONNET]],
	])("%s (active model %s) with roles %j → %j", (agentModel, activeModelPattern, modelRoles, expected) => {
		const settings = roles(modelRoles);
		expect(resolveAgentModelPatterns({ agentModel, settings, activeModelPattern })).toEqual(expected);
	});

	test("unconfigured roles keep their built-in chains through default fallbacks and alias cycles", () => {
		const builtin = (agentModel: string) => resolveAgentModelPatterns({ agentModel, settings: Settings.isolated() });
		const patterns = (agentModel: string, modelRoles: Roles) =>
			resolveAgentModelPatterns({ agentModel, settings: roles(modelRoles) });
		// Advisor stays on its built-in chain instead of inheriting default.
		expect(patterns("@advisor", { default: "local/default" })).toEqual(builtin("@advisor"));
		// default: @tiny would cycle tiny → smol → default → tiny; the cycle breaks onto the built-in chain.
		const smolChain = builtin("@smol");
		expect(smolChain.length).toBeGreaterThan(0);
		expect(patterns("@tiny", { default: "@tiny" })).toEqual(smolChain);
		expect(patterns("@smol", { default: "@tiny" })).toEqual(smolChain);
		expect(patterns("@tiny", { smol: "@tiny:high" })).toEqual(smolChain.map(pattern => `${pattern}:high`));
	});

	test("a Claude-only login's advisor differs from the default main model", () => {
		const settings = Settings.isolated();
		const models = getBundledModels("anthropic");
		const advisor = resolveModelRoleValue("@advisor", models, { settings }).model;
		expect(advisor).toBeDefined();
		expect(advisor?.id).not.toBe(DEFAULT_MODEL_PER_PROVIDER.anthropic);
	});

	test("slow priority falls forward to Opus 4.8 before older Opus aliases", () => {
		const settings = Settings.isolated();
		const patterns = resolveAgentModelPatterns({ agentModel: "@slow", settings });
		for (const [provider, older, newer] of [
			["github-copilot", "claude-opus-4.7", "claude-opus-4.8"],
			["anthropic", "claude-opus-4-7", "claude-opus-4-8"],
		]) {
			const resolved = resolveModelOverride(
				patterns,
				lookup([opus(provider, older), opus(provider, newer)]),
				settings,
			);
			expect(route(resolved.model)).toBe(`${provider}/${newer}`);
		}
	});
});

describe("resolveModelFromString", () => {
	test.each<[string, Model<Api>[], string]>([
		[`${QWEN}:high`, allModels, QWEN],
		[QWEN, allModels, QWEN],
		// max is a selector alias only after the literal lookup misses.
		["nanogpt/coding-router:max", [maxSuffixModels[0]], "nanogpt/coding-router"],
		["nanogpt/coding-router:max", maxSuffixModels, "nanogpt/coding-router:max"],
		["example/runtime:auto", autoSuffixModels, "example/runtime:auto"],
	])("%s", (selector, models, expected) => {
		expect(route(resolveModelFromString(selector, models))).toBe(expected);
	});
});

describe("resolveModelOverride", () => {
	const registry = lookup(allModels);
	const exact = (pattern: string) => resolveModelOverride([pattern], registry, undefined, { exactOnly: true });

	test("resolves :persistent per model for roles, per-call grants and scopes", async () => {
		const astra = getBundledModel("openai-codex", "gpt-6.3-astra")!;
		const supported = `openai-codex/${astra.id}:persistent`;
		expect(resolveModelRoleValue(supported, [astra]).thinkingLevel).toBe(Effort.Persistent);
		expect(exact(`${SONNET}:persistent`)).toMatchObject({
			model: sonnet,
			thinkingLevel: undefined,
			explicitThinkingLevel: true,
		});
		const scope = await resolveModelScope([supported, `${SONNET}:persistent`], lookup([astra, sonnet]));
		expect(scope.map(row => row.thinkingLevel)).toEqual([Effort.Persistent, undefined]);
	});

	test("exactOnly keeps an @upstream pin and accepts OpenRouter route variants of catalog models", () => {
		expect(exact("openrouter/z-ai/glm-4.7@cerebras:high")).toMatchObject({ thinkingLevel: Effort.High });
		expect(route(exact("openrouter/z-ai/glm-4.7@cerebras:high").model)).toBe(GLM_CEREBRAS);
		expect(route(exact("openrouter/z-ai/glm-4.7").model)).toBe("openrouter/z-ai/glm-4.7");
		const nitro = exact("openrouter/z-ai/glm-4.7:nitro:high");
		expect(route(nitro.model)).toBe("openrouter/z-ai/glm-4.7:nitro");
		expect(nitro.thinkingLevel).toBe(Effort.High);
		expect(resolveExactModelIdentity("openrouter/z-ai/glm-4.7:nitro", registry)?.id).toBe("z-ai/glm-4.7:nitro");
		expect(exact("openrouter/z-ai/no-such-model:nitro").model).toBeUndefined();
	});

	test.each<[string, string, Level]>([
		["sonnet:off", SONNET, "off"],
		[`${QWEN}:high`, QWEN, Effort.High],
	])("%s keeps explicit thinking metadata", (pattern, expected, thinkingLevel) => {
		const result = resolveModelOverride([pattern], registry);
		expect(route(result.model)).toBe(expected);
		expect(result).toMatchObject({ thinkingLevel, explicitThinkingLevel: true });
	});
});

describe("resolveModelOverrideWithAuthFallback exact candidates", () => {
	test.each([
		{
			name: "a later credentialed exact model",
			candidate: "openai/gpt-4o:high",
			credentialed: true,
			selectsLater: true,
		},
		{ name: "a fuzzy near miss", candidate: "openai/gpt-4", credentialed: true, selectsLater: false },
		{
			name: "a later model without credentials",
			candidate: "openai/gpt-4o:high",
			credentialed: false,
			selectsLater: false,
		},
	])("walks $name without falling back to the parent", async ({ candidate, credentialed, selectsLater }) => {
		const [primary, later] = mockModels;
		const parent = { ...primary, id: "parent" };
		const getApiKey = vi.fn(async (model: Model, _sessionId?: string) =>
			model === parent || (model === later && credentialed) ? "test-key" : undefined,
		);
		const resolved = await resolveModelOverrideWithAuthFallback(
			["anthropic/claude-sonnet-4-5", candidate],
			"anthropic/parent",
			{ getAvailable: () => [primary, later, parent], getApiKey },
			undefined,
			"spawn-id",
			{ exactOnly: true },
		);
		expect(resolved.model).toBe(selectsLater ? later : primary);
		expect(resolved.authFallbackUsed).toBe(false);
		expect(resolved.thinkingLevel).toBe(selectsLater ? Effort.High : undefined);
		expect(getApiKey.mock.calls.every(([model, sessionId]) => model !== parent && sessionId === "spawn-id")).toBe(
			true,
		);
	});

	/**
	 * A real in-memory credential store: `anthropic` holds only `oauth`, `openai` an API key. Credential
	 * errors come from the auth cascade itself, never from the test.
	 */
	const withCredentialStore = async (
		oauth: { access: string; refresh: string; expires: number; accountId: string },
		run: (registry: ModelRegistry, auth: AuthStorage) => Promise<void>,
	): Promise<void> => {
		const envKeys = ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"] as const;
		const savedEnv = envKeys.map(key => [key, process.env[key]] as const);
		for (const key of envKeys) delete process.env[key];
		const auth = await AuthStorage.create(":memory:");
		try {
			await auth.credentials.set("anthropic", [{ type: "oauth", ...oauth }]);
			await auth.credentials.set("openai", [{ type: "api_key", key: "sk-openai" }]);
			const registry = new ModelRegistry(auth, undefined, {
				settings: Settings.isolated(),
				ignoreLocalModelConfig: true,
				cacheDbPath: ":memory:",
			});
			await run(registry, auth);
		} finally {
			vi.restoreAllMocks();
			auth.close();
			for (const [key, value] of savedEnv) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	};
	const liveOAuth = {
		access: "live-access",
		refresh: "refresh-1",
		expires: Date.now() + 3_600_000,
		accountId: "acc-a",
	};
	const expiredOAuth = { ...liveOAuth, access: "expired-access", expires: Date.now() - 60_000 };
	/** A host key callback on the request path, which surfaces a transient OAuth refresh failure. */
	const requestKey = (registry: ModelRegistry) => async (model: Model) =>
		(await registry.getApiKeyWithCredentialForProvider(model.provider, "spawn-id", { modelId: model.id }))?.apiKey;

	test("treats a pool with no account for a candidate as a miss, not a failure", async () => {
		await withCredentialStore(liveOAuth, async (registry, auth) => {
			const [primary, later] = mockModels;
			// The spawn's session may use only an anthropic account the store does not hold.
			auth.sessions.restrict("anthropic", "spawn-id", ["account:acc-b"]);
			await expect(registry.getApiKey(primary, "spawn-id")).rejects.toThrow("restricted to its OAuth account pool");
			const resolved = await resolveModelOverrideWithAuthFallback(
				["anthropic/claude-sonnet-4-5", "openai/gpt-4o"],
				undefined,
				{ getAvailable: () => [primary, later], getApiKey: registry.getApiKey.bind(registry) },
				undefined,
				"spawn-id",
				{ exactOnly: true },
			);
			expect(resolved.model).toBe(later);
		});
	});

	test("skips a candidate whose OAuth refresh is unavailable for a later credentialed one", async () => {
		await withCredentialStore(expiredOAuth, async registry => {
			const [primary, later] = mockModels;
			vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(new Error("fetch failed: ECONNRESET"));
			const getApiKey = requestKey(registry);
			await expect(getApiKey(primary)).rejects.toThrow(OAuthRefreshUnavailableError);
			const resolved = await resolveModelOverrideWithAuthFallback(
				["anthropic/claude-sonnet-4-5", "openai/gpt-4o"],
				undefined,
				{ getAvailable: () => [primary, later], getApiKey: registry.getApiKey.bind(registry) },
				undefined,
				"spawn-id",
				{ exactOnly: true, getApiKey },
			);
			expect(resolved.model).toBe(later);
		});
	});

	test("leaves a transient OAuth refresh failure on the primary to the session's retries", async () => {
		await withCredentialStore(expiredOAuth, async registry => {
			const [primary, parent] = mockModels;
			vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(new Error("fetch failed: ECONNRESET"));
			const resolved = await resolveModelOverrideWithAuthFallback(
				["anthropic/claude-sonnet-4-5"],
				undefined,
				{ getAvailable: () => [primary, parent], getApiKey: registry.getApiKey.bind(registry) },
				undefined,
				"spawn-id",
				{ exactOnly: true, getApiKey: requestKey(registry) },
			);
			expect(resolved).toMatchObject({ model: primary, authFallbackUsed: false });
		});
	});

	test("probes a later upstream pin of the same aggregator model", async () => {
		const groq = "openrouter/z-ai/glm-4.7@groq";
		const hostKey = vi.fn((model: Model) => (route(model) === groq ? "host-key" : undefined));
		const resolved = await resolveModelOverrideWithAuthFallback(
			[GLM_CEREBRAS, groq],
			undefined,
			{
				getAvailable: () => [getBundledModel("openrouter", "z-ai/glm-4.7")!],
				getApiKey: async () => "registry-key",
			},
			undefined,
			"spawn-id",
			{ exactOnly: true, getApiKey: hostKey },
		);
		expect(route(resolved.model)).toBe(groq);
	});

	test.each([
		{ name: "no key", primaryKey: undefined },
		{ name: "a resolver that yields no key", primaryKey: async () => undefined },
	])("skips a candidate whose host callback returns $name", async ({ primaryKey }) => {
		const [primary, later] = mockModels;
		const resolved = await resolveModelOverrideWithAuthFallback(
			["anthropic/claude-sonnet-4-5", "openai/gpt-4o"],
			undefined,
			{ getAvailable: () => [primary, later], getApiKey: async () => "registry-key" },
			undefined,
			"spawn-id",
			{ exactOnly: true, getApiKey: model => (model === later ? async () => "host-key" : primaryKey) },
		);
		expect(resolved.model).toBe(later);
	});

	test.each([
		{ name: "a later candidate with a working key", patterns: ["anthropic/claude-sonnet-4-5", "openai/gpt-4o"] },
		{ name: "its own model when it is the only one", patterns: ["anthropic/claude-sonnet-4-5"] },
	])("runs a candidate whose host key resolver fails on $name", async ({ patterns }) => {
		const [primary, later] = mockModels;
		const brokerDown = async (): Promise<string> => {
			throw new Error("broker 503");
		};
		const resolved = await resolveModelOverrideWithAuthFallback(
			[...patterns],
			undefined,
			{ getAvailable: () => [primary, later], getApiKey: async () => "registry-key" },
			undefined,
			"spawn-id",
			{ exactOnly: true, getApiKey: model => (model === later ? "host-key" : brokerDown) },
		);
		expect(resolved.model).toBe(patterns.length > 1 ? later : primary);
	});

	test("stops the walk when the spawn is canceled while a host key resolver runs", async () => {
		const [primary, later] = mockModels;
		const controller = new AbortController();
		const laterKey = vi.fn(() => "host-key");
		const canceled = async (): Promise<string> => {
			controller.abort();
			throw new Error("request aborted");
		};
		await expect(
			resolveModelOverrideWithAuthFallback(
				["anthropic/claude-sonnet-4-5", "openai/gpt-4o"],
				undefined,
				{ getAvailable: () => [primary, later], getApiKey: async () => "registry-key" },
				undefined,
				"spawn-id",
				{
					exactOnly: true,
					getApiKey: model => (model === later ? laterKey() : canceled),
					signal: controller.signal,
				},
			),
		).rejects.toThrow();
		expect(laterKey).not.toHaveBeenCalled();
	});

	test("skips a candidate the child's account pool refuses even when the host callback has a key for it", async () => {
		await withCredentialStore(liveOAuth, async (registry, auth) => {
			const [primary, later] = mockModels;
			// The child's prompt asks this registry before the host callback, so it would reject the first candidate.
			auth.sessions.restrict("anthropic", "spawn-id", ["account:acc-b"]);
			const resolved = await resolveModelOverrideWithAuthFallback(
				["anthropic/claude-sonnet-4-5", "openai/gpt-4o"],
				undefined,
				{ getAvailable: () => [primary, later], getApiKey: registry.getApiKey.bind(registry) },
				undefined,
				"spawn-id",
				{ exactOnly: true, getApiKey: () => "host-key" },
			);
			expect(resolved.model).toBe(later);
		});
	});
});

describe("resolveModelOverrideWithAuthFallback", () => {
	// A subagent model without working credentials falls back to the parent session's active model.
	const parent = mk("deepseek", "deepseek-v4-pro", { api: "openai-completions" });
	const task = mk("opencode-zen", "qwen3.6-plus-free", { api: "openai-completions" });
	const shared = mk("deepseek", "shared-id", { api: "openai-completions" });
	const PARENT = "deepseek/deepseek-v4-pro";
	const TASK = "opencode-zen/qwen3.6-plus-free";
	const KEY = "sk-test";
	const registry = (
		keys: Record<string, string>,
		models = [parent, task],
	): Pick<ModelRegistry, "getAvailable" | "getApiKey"> => ({
		getAvailable: () => models,
		getApiKey: async (model: Model<Api>) => keys[model.provider],
	});

	test.each<[string, string | undefined, Record<string, string>, string, boolean]>([
		["falls back to the parent", PARENT, { deepseek: KEY }, PARENT, true],
		["keeps an authenticated subagent model", PARENT, { deepseek: KEY, "opencode-zen": KEY }, TASK, false],
		["keeps the primary when the parent lacks auth too", PARENT, {}, TASK, false],
		["keeps the primary without a parent model", undefined, { deepseek: KEY }, TASK, false],
		// #1008: keyless providers (Ollama, llama.cpp) return kNoAuth and are never rerouted to the parent.
		["treats keyless providers as authenticated", PARENT, { deepseek: KEY, "opencode-zen": kNoAuth }, TASK, false],
	])("%s", async (_, parentModel, keys, expected, authFallbackUsed) => {
		const result = await resolveModelOverrideWithAuthFallback(["qwen3.6-plus-free"], parentModel, registry(keys));
		expect(route(result.model)).toBe(expected);
		expect(result.authFallbackUsed).toBe(authFallbackUsed);
	});

	test("tries configured authenticated fallbacks before the parent and never falls back to the same model", async () => {
		const chainRegistry = registry({ deepseek: KEY }, [task, shared, parent]);
		const chained = await resolveModelOverrideWithAuthFallback(
			[TASK, "deepseek/shared-id:high"],
			PARENT,
			chainRegistry,
		);
		expect(chained).toMatchObject({ model: shared, thinkingLevel: Effort.High, authFallbackUsed: false });
		const SHARED = "deepseek/shared-id";
		const same = await resolveModelOverrideWithAuthFallback([SHARED], SHARED, registry({}, [shared]));
		expect(same).toMatchObject({ model: shared, authFallbackUsed: false });
	});

	test("forwards sessionId to getApiKey for the primary and the fallback model", async () => {
		// Session-sticky OAuth credentials only resolve with a session id.
		const run = async (authed: string, sessionId: string) => {
			const seen: string[] = [];
			const result = await resolveModelOverrideWithAuthFallback(
				["qwen3.6-plus-free"],
				PARENT,
				{
					getAvailable: () => [parent, task],
					getApiKey: async (model: Model<Api>, sid?: string) => {
						seen.push(`${model.provider}:${sid}`);
						return sid && model.provider === authed ? KEY : undefined;
					},
				},
				undefined,
				sessionId,
			);
			return [seen, route(result.model), result.authFallbackUsed];
		};
		expect(await run("opencode-zen", "s1")).toEqual([["opencode-zen:s1"], TASK, false]);
		expect(await run("deepseek", "s2")).toEqual([["opencode-zen:s2", "deepseek:s2"], PARENT, true]);
	});

	test("preserves the requested model warning when auth falls back", async () => {
		const result = await resolveModelOverrideWithAuthFallback(
			["qwen3.6-plus-free:invalid"],
			PARENT,
			registry({ deepseek: KEY }),
		);
		expect(result.authFallbackUsed).toBe(true);
		expect(result.warning).toBe(
			'Invalid thinking level "invalid" in pattern "qwen3.6-plus-free:invalid". Using default instead.',
		);
	});

	test("skips an authenticated model from a disabled provider", async () => {
		const result = await resolveModelOverrideWithAuthFallback(
			[TASK, PARENT],
			undefined,
			registry({ "opencode-zen": KEY, deepseek: KEY }),
			Settings.isolated({ disabledProviders: ["opencode-zen"] }),
		);
		expect(result.model).toBe(parent);
	});
});

describe("resolveExactModelIdentity", () => {
	test("never treats a level-shaped suffix as thinking", () => {
		const base = mk("mock", "router");
		const literal = mk("mock", "router:low");
		expect(resolveExactModelIdentity("mock/router", lookup([literal]))).toBeUndefined();
		expect(resolveExactModelIdentity("mock/router:low", lookup([base]))).toBeUndefined();
		expect(resolveExactModelIdentity("mock/router:low", lookup([base, literal]))).toBe(literal);
	});

	test("restores canonical aggregator routing exactly", () => {
		expect(route(resolveExactModelIdentity(GLM_CEREBRAS, lookup(allModels)))).toBe(GLM_CEREBRAS);
		expect(resolveExactModelIdentity("openrouter/z-ai/glm-4.7@cerebras:high", lookup(allModels))).toBeUndefined();
	});
});

describe("resolveSessionModelSelector", () => {
	const restore = (models: Model<Api>[], selector: string, authenticated = true) =>
		resolveSessionModelSelector(
			{
				find: (provider: string, id: string) => resolveProviderModelReference(provider, id, models),
				hasConfiguredAuth: () => authenticated,
			} as unknown as ModelRegistry,
			selector,
		);
	const CEREBRAS = { openRouterRouting: { only: ["cerebras"] } };

	test.each<[string, string, Level]>([
		["openrouter/z-ai/glm-4.7", "openrouter/z-ai/glm-4.7", undefined],
		[GLM_CEREBRAS, GLM_CEREBRAS, undefined],
		["openrouter/z-ai/glm-4.7@cerebras:high", GLM_CEREBRAS, Effort.High],
	])("restores saved selector %s without losing routing or thinking", (selector, expected, thinking) => {
		const restored = restore(allModels, selector);
		expect(route(restored?.model)).toBe(expected);
		expect(restored?.thinkingLevel).toBe(thinking);
	});

	test("restores a tiny-kind model but not a web-search runner as the session chat model", () => {
		// web/exa is kind `search` on api `web-search`: mapOptionsForApi throws on that api at the next turn.
		const exa = getBundledModel("web", "exa");
		if (!exa) throw new Error("web/exa is missing from the bundled catalog");
		expect(restore([exa], "web/exa")).toBeUndefined();
		const tiny = { ...glm47, kind: "tiny" as const };
		expect(restore([tiny], `openrouter/${tiny.id}`)?.model.id).toBe(tiny.id);
	});

	test("restores the wire model and pin separately for an OpenRouter colon variant", async () => {
		const auth = await AuthStorage.create(":memory:");
		try {
			auth.keys.setRuntime("openrouter", "test-key");
			const registry = new ModelRegistry(auth, undefined, {
				settings: Settings.isolated(),
				ignoreLocalModelConfig: true,
				cacheDbPath: ":memory:",
			});
			const selected = parseModelPattern(
				"openrouter/qwen/qwen3-coder@cerebras:exacto",
				registry.getProviderModels("openrouter"),
			);
			const restored = resolveSessionModelSelector(registry, `${route(selected.model)}:high`);
			expect(restored?.model.id).toBe(QWEN_ID);
			expect(restored?.model.compat).toMatchObject(CEREBRAS);
			expect(restored?.thinkingLevel).toBe(Effort.High);
		} finally {
			auth.close();
		}
	});

	test("preserves configured gateway caching and order when restoring the same pin", () => {
		const routing = {
			only: ["anthropic"],
			order: ["anthropic"],
			caching: "auto" as const,
			cacheTtl: "1h" as const,
			cacheAnchorItems: 2,
		};
		const model = mk("vercel-ai-gateway", glm47.id, {
			api: "openai-completions",
			compat: { vercelGatewayRouting: routing },
		});
		const restored = restore([model], `vercel-ai-gateway/${model.id}@anthropic`);
		expect(restored?.model.compat).toMatchObject({ vercelGatewayRouting: routing });
	});

	test.each<[string, boolean, Level]>([
		// A literal thinking suffix before a saved pin is never stripped.
		["openrouter/test/model:max@cerebras:high", true, Effort.High],
		// A legacy pin before :max restores when only the literal :max ID exists.
		["openrouter/test/model@cerebras:max", false, undefined],
	])("keeps the literal :max id for %s", (selector, withBase, thinkingLevel) => {
		const literal = { ...glm47, id: "test/model:max" };
		const restored = restore(withBase ? [{ ...glm47, id: "test/model" }, literal] : [literal], selector);
		expect(restored?.model.id).toBe(literal.id);
		expect(restored?.model.compat).toMatchObject(CEREBRAS);
		expect(restored?.thinkingLevel).toBe(thinkingLevel);
	});

	test.each([
		[":free", ""],
		["-20260101", ""],
		[":free", "@cerebras"],
	])("round-trips a variant of a literal OpenRouter @ ID (%s%s)", (variant, pin) => {
		const literal = { ...glm47, id: `${glm47.id}@preview` };
		const models = [glm47, literal];
		const wireId = `${literal.id}${variant}`;
		const selector = `openrouter/${wireId}${pin}`;
		const selected = parseModelPattern(selector, models).model;
		expect(selected?.id).toBe(wireId);
		expect(route(selected)).toBe(selector);
		const restored = restore(models, selector)?.model;
		expect(restored?.id).toBe(wireId);
		expect(route(restored)).toBe(selector);
	});

	test("prefers registered literal @ IDs and full spelling aliases over a route", () => {
		const base = { ...openRouterModels[0], id: "test/model-5-1:exacto" };
		const literal = { ...base, id: `${base.id}@cerebras` };
		const models = [base, literal];
		expect(restore(models, `openrouter/${literal.id}`)).toEqual({ model: literal });
		expect(restore(models, "openrouter/test/model-5.1:exacto@cerebras")).toEqual({ model: literal });
		expect(restore(models, `openrouter/${literal.id}:high`)).toEqual({ model: literal, thinkingLevel: Effort.High });
	});

	test("rejects routed restores without configured auth or on hosts without routing support", () => {
		expect(restore(allModels, "openrouter/z-ai/glm-4.7@cerebras:high", false)).toBeUndefined();
		expect(restore(allModels, `${SONNET}@cerebras:high`)).toBeUndefined();
	});
});

describe("resolveCliModel", () => {
	test.each<[string, string | undefined, string, Level]>([
		["openai/gpt-4o", undefined, "openai/gpt-4o", undefined],
		["sonnet:high", undefined, SONNET, Effort.High],
		["sonnet:persistent", undefined, SONNET, undefined],
		[`${SONNET}:persistent`, undefined, SONNET, undefined],
		// Exact flat ids beat provider inference; route suffixes clone a cataloged base model.
		["openai/gpt-4o:extended", undefined, "openrouter/openai/gpt-4o:extended", undefined],
		["openrouter/z-ai/glm-4.7-20251222:nitro", undefined, "openrouter/z-ai/glm-4.7-20251222:nitro", undefined],
		["z-ai/glm-4.7-20251222:nitro", "openrouter", "openrouter/z-ai/glm-4.7-20251222:nitro", undefined],
		// Provider-prefixed ids resolve exactly while bare selectors keep fuzzy matching.
		["openai-codex/gpt-5.3-codex-spark", undefined, "openai-codex/gpt-5.3-codex-spark", undefined],
		["spark", undefined, "openai-codex/gpt-5.3-codex-spark", undefined],
	])("--model %s (--provider %s) → %s", (cliModel, cliProvider, expected, thinkingLevel) => {
		const result = cli(cliModel, { cliProvider });
		expect(result.error).toBeUndefined();
		expect(route(result.model)).toBe(expected);
		expect(result.thinkingLevel).toBe(thinkingLevel);
	});

	test.each<[string, string | undefined]>([
		["not-a-model", undefined],
		// An invalid :suffix is not stripped as a thinking level (fail fast).
		["gpt-4o:extended", "openai"],
		// Provider-prefixed near misses never fuzzy-match a sibling.
		["openrouter/qwen", undefined],
		["anthropic/claude-sonnet-5", undefined],
		["openai-codex/gpt-5.3-spark", undefined],
	])("--model %s (--provider %s) is not found", (cliModel, cliProvider) => {
		const result = cli(cliModel, { cliProvider });
		expect(result.model).toBeUndefined();
		expect(result.error).toContain("not found");
	});

	test("suggests a close sibling for a near miss within a provider, and nothing otherwise", () => {
		const scoped = cli("4o", { cliProvider: "openai" });
		expect(scoped.model).toBeUndefined();
		expect(scoped.error).toContain("not found");
		expect(scoped.error).toContain("Did you mean openai/gpt-4o");
		expect(cli("openai/4o").error).toContain("openai/gpt-4o");
		expect(cli("openai/4o:high").error).toContain("Did you mean openai/gpt-4o");
		expect(cli("openai/zzzz").error).not.toContain("Did you mean");
	});

	test("returns a clear error when there are no models", () => {
		const result = cli("gpt-4o", { cliProvider: "openai", modelRegistry: registryOf([]) });
		expect(result.model).toBeUndefined();
		expect(result.error).toContain("No models available");
	});

	test("prefers an authenticated provider for an unqualified exact model id", () => {
		const availableModels = gpt55Models.filter(model => model.provider === "openai-codex");
		const result = cli("gpt-5.5", { modelRegistry: registryOf(gpt55Models), availableModels });
		expect(result.error).toBeUndefined();
		expect(route(result.model)).toBe("openai-codex/gpt-5.5");
	});

	test("ranks an exact bare id carried by several authenticated providers like modelRoles", () => {
		// Registry order and the built-in provider priority both favor Codex.
		const modelRegistry = registryOf([...gpt55Models].reverse());
		const preferences = { providerOrder: ["openai"] };
		expect(cli("gpt-5.5", { modelRegistry, preferences }).model?.provider).toBe("openai");
		expect(cli("gpt-5.5:high", { modelRegistry, preferences })).toMatchObject({
			model: { provider: "openai" },
			thinkingLevel: Effort.High,
		});
		// Recent use outranks modelProviderOrder, as for roles; this registry lists plain OpenAI first.
		const recent = cli("gpt-5.5", {
			modelRegistry: registryOf(gpt55Models),
			preferences: { usageOrder: ["openai-codex/gpt-5.5"], providerOrder: ["openai"] },
		});
		expect(recent.model?.provider).toBe("openai-codex");
	});

	test("prefers an authenticated provider for flat slashful ids whose prefix is a provider slug", () => {
		// "openai" is a real provider slug, but it does not carry this flat aggregator id.
		const authenticated = mk("openrouter", "openai/gpt-oss-120b");
		const catalog = [...allModels, mk("fireworks", "openai/gpt-oss-120b"), authenticated];
		const result = cli("openai/gpt-oss-120b", {
			modelRegistry: registryOf(catalog, [authenticated]),
			availableModels: [authenticated],
		});
		expect(result).toMatchObject({ model: authenticated, error: undefined });
	});

	test("prefers decomposed provider+id over a flat id match when ambiguous", () => {
		// vercel-ai-gateway carries id "zai/glm-5"; zai carries "glm-5".
		const zai = mk("zai", "glm-5");
		const result = cli("zai/glm-5", { modelRegistry: registryOf([mk("vercel-ai-gateway", "zai/glm-5"), zai]) });
		expect(result).toMatchObject({ model: zai, error: undefined });
	});

	test("accepts Bedrock inference profile ARNs and preserves thinking suffixes", () => {
		const modelRegistry = registryOf([bedrock()]);
		const base = cli(PROFILE_ARN, { cliProvider: "amazon-bedrock", modelRegistry });
		expect(base).toMatchObject({ error: undefined, thinkingLevel: undefined });
		expect(base.model).toMatchObject({
			provider: "amazon-bedrock",
			api: "bedrock-converse-stream",
			id: PROFILE_ARN,
			name: "Bedrock inference profile",
			reasoning: false,
			thinking: undefined,
			contextWindow: null,
			maxTokens: null,
		});
		expect(cli(`${PROFILE_ARN}:off`, { cliProvider: "amazon-bedrock", modelRegistry })).toMatchObject({
			error: undefined,
			model: { id: PROFILE_ARN },
			thinkingLevel: "off",
		});
	});

	test("an ARN model inherits provider-scoped overrides but not the template's prompt-cache checkpoints", () => {
		const overrides = {
			transport: "pi-native",
			headers: { "X-Custom-Header": "custom-value" },
			guardrailIdentifier: "arn:aws:bedrock:eu-west-2:123456789012:guardrail/abcd1234",
			guardrailVersion: "1",
			guardrailTrace: "enabled",
		} as const;
		const template = bedrock(overrides);
		const result = cli(PROFILE_ARN, { cliProvider: "amazon-bedrock", modelRegistry: registryOf([template]) });
		expect(result).toMatchObject({ error: undefined, model: { id: PROFILE_ARN, ...overrides } });
		// The template's Opus-4.8 id derives explicit checkpoints; the synthesized ARN model must not borrow them.
		expect(template.compat).toMatchObject({ promptCacheMode: "explicit" });
		expect(result.model?.compat).toMatchObject({ promptCacheMode: "none" });
	});

	describe("configured roles", () => {
		const fableRoles = { default: "openai/gpt-4o", fable: `${SONNET}:high` };

		test.each<[string, Roles, string | undefined, object]>([
			["task", { task: "openai/gpt-4o" }, "openai/gpt-4o", {}],
			[
				"task:high",
				{ task: SONNET },
				SONNET,
				{ thinkingLevel: Effort.High, configuredPatterns: [`${SONNET}:high`] },
			],
			// Fallback selectors are preserved for deferred resolution; the matched index is reported.
			["task", { task: `${GLM_CEREBRAS},${SONNET}` }, GLM_CEREBRAS, { configuredPatterns: [GLM_CEREBRAS, SONNET] }],
			[
				"task",
				{ task: `${RUNTIME},${SONNET}` },
				SONNET,
				{ configuredPatternIndex: 1, configuredPatterns: [RUNTIME, SONNET] },
			],
			// Unresolved roles never fuzzy-match.
			[
				"sonnet",
				{ sonnet: RUNTIME },
				undefined,
				{
					configuredPatterns: [RUNTIME],
					error: expect.stringContaining('Model "sonnet" not found'),
				},
			],
			["@fable", fableRoles, SONNET, { thinkingLevel: Effort.High }],
			[DEFAULT_MODEL_ROLE_ALIAS, fableRoles, "openai/gpt-4o", {}],
			[`${DEFAULT_MODEL_ROLE_ALIAS}:high`, { default: SONNET }, SONNET, { thinkingLevel: Effort.High }],
			// `xhi` → xhigh by unique prefix, then clamped to the model ladder.
			[`${DEFAULT_MODEL_ROLE_ALIAS}:xhi`, { default: SONNET }, SONNET, { thinkingLevel: Effort.High }],
		])("%s with roles %j", (cliModel, modelRoles, expected, partial) => {
			const result = cli(cliModel, { settings: roles(modelRoles) });
			expect(route(result.model)).toBe(expected);
			expect(result).toMatchObject({ error: undefined, ...partial });
		});

		test("legacy role aliases resolve exactly like canonical ones", () => {
			const settings = roles(fableRoles);
			expect(cli(`${LEGACY_MODEL_ROLE_ALIAS_PREFIX}fable`, { settings })).toEqual(cli("@fable", { settings }));
		});

		test("prefers an exact model name over a same-named configured role", () => {
			const model = mk("openai", "task");
			const options = { modelRegistry: registryOf([...allModels, model]), settings: roles({ task: SONNET }) };
			expect(cli("task", options)).toMatchObject({ model, error: undefined });
			expect(cli("task:high", options)).toMatchObject({ model, error: undefined, thinkingLevel: Effort.High });
		});

		test("a configured role beats an unauthenticated catalog id collision that still resolves alone (#6508)", () => {
			// The bundled `cursor/default` id collides with the reserved `default` role selector.
			const modelRegistry = registryOf([...allModels, mk("cursor", "default")], allModels);
			const withRole = cli("default", { modelRegistry, settings: roles({ default: "openai/gpt-4o" }) });
			expect(withRole.error).toBeUndefined();
			expect(route(withRole.model)).toBe("openai/gpt-4o");
			expect(route(cli("default", { modelRegistry, settings: roles({}) }).model)).toBe("cursor/default");
		});
	});

	describe("issue #13079: disabledProviders gates an explicit pin", () => {
		const modelRegistry = registryOf(gpt55Models);
		const settings = Settings.isolated({ disabledProviders: ["openai-codex"] });

		test.each<[string, string | undefined]>([
			["openai-codex/gpt-5.5", undefined],
			["gpt-5.5", "openai-codex"],
		])("refuses %s (--provider %s) and names the disabled provider", (cliModel, cliProvider) => {
			const result = cli(cliModel, { cliProvider, modelRegistry, settings });
			expect(result.model).toBeUndefined();
			expect(result.disabledProvider).toBe("openai-codex");
			expect(result.error).toContain("openai-codex");
		});

		test("falls through to an enabled provider carrying the same id", () => {
			const availableModels = gpt55Models.filter(model => model.provider === "openai-codex");
			const result = cli("gpt-5.5", { modelRegistry, availableModels, settings });
			expect(result).toMatchObject({ error: undefined, model: { provider: "openai" } });
			expect(result.disabledProvider).toBeUndefined();
		});

		test("refuses a configured role whose only candidate is disabled", () => {
			const result = cli("task", {
				modelRegistry,
				settings: Settings.isolated({
					disabledProviders: ["openai-codex"],
					modelRoles: { task: "openai-codex/gpt-5.5" },
				}),
			});
			expect(result).toMatchObject({ model: undefined, disabledProvider: "openai-codex" });
			expect(result.configuredPatterns).toBeUndefined();
		});
	});
});

describe("resolveModelScope", () => {
	test("does not coalesce explicit provider/id patterns to Codex (regression for enabledModels)", async () => {
		const scoped = await resolveModelScope(["openai/gpt-5.5"], lookup(gpt55Models));
		expect(scoped.map(entry => route(entry.model))).toEqual(["openai/gpt-5.5"]);
	});

	test("keeps non-chat runners out of the scope without reporting them as unmatched (#14016)", async () => {
		const judge = mk("openrouter", "~typesafe/jev-latest", { api: "openai-completions", kind: "judge" });
		const search = mk("web", "exa", { api: "openai-completions", kind: "search" });
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const scoped = await resolveModelScope(
				["openrouter/~typesafe/jev-latest", "web/*", "openai/gpt-5.5", "nonexistent-model"],
				{ getAvailable: kind => (kind === "all" ? [...gpt55Models, judge, search] : gpt55Models) },
			);
			expect(scoped.map(entry => route(entry.model))).toEqual(["openai/gpt-5.5"]);
			expect(warn.mock.calls.map(call => call[0])).toEqual(['No models match pattern "nonexistent-model"']);
		} finally {
			warn.mockRestore();
		}
	});

	test("resolves role aliases in --models scope to the role's model with its thinking level", async () => {
		const settings = roles({ fable: `${SONNET}:high` });
		const scoped = await resolveModelScope(["@fable", "openai/gpt-4o"], lookup(allModels), undefined, settings);
		expect(scoped.map(entry => [route(entry.model), entry.thinkingLevel, entry.explicitThinkingLevel])).toEqual([
			[SONNET, Effort.High, true],
			["openai/gpt-4o", undefined, false],
		]);
	});

	test.each<[string, Model<Api>[], [string, Level][]]>([
		// Scoped levels clamp per model: max on an xhigh-ceiling ladder resolves to xhigh.
		[
			"openai-codex/*:max",
			codexModels,
			codexModels.map(model => [formatModelStringWithRouting(model), Effort.XHigh]),
		],
		["anthropic/*:max", [opus47], [["anthropic/claude-opus-4-7", Effort.Max]]],
		// A literal :max id wins over the thinking selector.
		["nanogpt/*:max", maxSuffixModels, [["nanogpt/coding-router:max", undefined]]],
	])("applies glob %s with max as a level only when no literal max id matches", async (pattern, models, expected) => {
		const scoped = await resolveModelScope([pattern], lookup(models));
		expect(scoped.map(entry => [route(entry.model), entry.thinkingLevel])).toEqual(expected);
		expect(scoped.map(entry => entry.explicitThinkingLevel)).toEqual(
			expected.map(([, level]) => level !== undefined),
		);
	});
});

describe("parseModelString", () => {
	test("extracts every strict thinking level suffix", () => {
		const levels: ConfiguredThinkingLevel[] = ["off", ...MIN_HIGH, Effort.XHigh];
		for (const thinkingLevel of levels) {
			expect(parseModelString(`${SONNET}:${thinkingLevel}`)).toEqual({
				provider: "anthropic",
				id: "claude-sonnet-4-5",
				thinkingLevel,
			});
		}
	});

	type Parsed = { provider: string; id: string; thinkingLevel?: Level } | undefined;
	test.each<[string, Parameters<typeof parseModelString>[1], Parsed]>([
		[SONNET, undefined, { provider: "anthropic", id: "claude-sonnet-4-5" }],
		["claude-sonnet-4-5", undefined, undefined],
		["", undefined, undefined],
		["sonnet:high", undefined, undefined],
		["/claude-sonnet-4-5", undefined, undefined],
		// Invalid, inherited-key and empty suffixes stay part of the id; only the last colon carries a level.
		[QWEN, undefined, { provider: "openrouter", id: QWEN_ID }],
		[`${QWEN}:high`, undefined, { provider: "openrouter", id: QWEN_ID, thinkingLevel: Effort.High }],
		[`${SONNET}:constructor`, undefined, { provider: "anthropic", id: "claude-sonnet-4-5:constructor" }],
		[`${SONNET}:`, undefined, { provider: "anthropic", id: "claude-sonnet-4-5:" }],
		// :max and :auto split only when the caller opts in, and never for proven literal ids.
		[`${SONNET}:max`, undefined, { provider: "anthropic", id: "claude-sonnet-4-5:max" }],
		[
			"deepseek/deepseek-v4-pro:max",
			{ allowMaxSuffix: true },
			{ provider: "deepseek", id: "deepseek-v4-pro", thinkingLevel: Effort.Max },
		],
		[
			"nanogpt/coding-router:max",
			{ allowMaxSuffix: true, isLiteralModelId: literalIds("nanogpt/coding-router:max") },
			{ provider: "nanogpt", id: "coding-router:max" },
		],
		["example/runtime:auto", undefined, { provider: "example", id: "runtime:auto" }],
		["openai/gpt-5:auto", { allowAutoAlias: true }, { provider: "openai", id: "gpt-5", thinkingLevel: "auto" }],
		[
			"example/runtime:auto",
			{ allowAutoAlias: true, isLiteralModelId: literalIds("example/runtime:auto") },
			{ provider: "example", id: "runtime:auto" },
		],
	])("%s with options %j", (selector, options, expected) => {
		expect(parseModelString(selector, options)).toEqual(expected);
	});
});

describe("role alias helpers", () => {
	test("resolveExplicitModelRole extracts aliases before expansion but never infers one from a model selector", () => {
		const settings = roles({ reviewer: "openai/gpt-4o" });
		expect(resolveExplicitModelRole("@task", settings)).toBe("task");
		expect(resolveExplicitModelRole("pi/reviewer:high", settings)).toBe("reviewer");
		expect(resolveExplicitModelRole("@reviewer:xhigh", settings)).toBe("reviewer");
		expect(resolveExplicitModelRole("*:low", settings)).toBe("default");
		for (const selector of ["openai/gpt-4o", "openai/gpt-4o:high", "openai/gpt-4o:max"]) {
			expect(resolveExplicitModelRole(selector, settings)).toBeUndefined();
		}
		expect(resolveExplicitModelRole(["openai/gpt-4o", "@reviewer:high"], settings)).toBe("reviewer");
	});

	test("expandRoleAlias expands @vision only when the vision role is configured", () => {
		expect(expandRoleAlias("@vision", roles({ vision: "openai/gpt-4o" }))).toBe("openai/gpt-4o");
		expect(expandRoleAlias("@vision", roles({ default: SONNET }))).toBe("@vision");
	});

	test.each<[string, Roles | undefined, string[] | undefined, Level]>([
		// Literal :max / :auto model ids carry no selector; otherwise the suffix is explicit.
		["nanogpt/coding-router:max", undefined, ["nanogpt/coding-router:max"], undefined],
		["nanogpt/coding-router:max", undefined, [], Effort.Max],
		["nanogpt/coding-router:auto", undefined, ["nanogpt/coding-router:auto"], undefined],
		["openai/gpt-5:auto", undefined, [], "auto"],
		["p/a:max", undefined, [], Effort.Max],
		["a:max", undefined, [], Effort.Max],
		["p/a:max", undefined, ["other/a:max"], Effort.Max],
		["p/a:max", undefined, ["p/a:max"], undefined],
		["p/a:auto", undefined, ["p/a:auto"], undefined],
		["a:max", undefined, ["a:max"], undefined],
		["a:auto", undefined, ["a:auto"], undefined],
		["a:auto", undefined, ["a"], "auto"],
		["p/a:off", undefined, undefined, "off"],
		["a:off", undefined, undefined, "off"],
		// A strict outer suffix wins over literal :max detection.
		["a:max:off", undefined, ["a:max"], "off"],
		// Role aliases carry their own suffix before expansion.
		["@smol:max", { smol: "nanogpt/coding-router:max" }, ["nanogpt/coding-router:max"], Effort.Max],
		["@smol:max", { smol: "p/a" }, [], Effort.Max],
	])(
		"extractExplicitThinkingSelector(%s, roles %j, literal ids %j) → %p",
		(selector, modelRoles, literals, expected) => {
			const options = literals && { isLiteralModelId: literalIds(...literals) };
			expect(extractExplicitThinkingSelector(selector, modelRoles && roles(modelRoles), options)).toBe(expected);
		},
	);
});

describe("provider routing selector (@upstream)", () => {
	const openRouterOnly = (model: Model<Api> | undefined): string[] | undefined =>
		(model?.compat as { openRouterRouting?: { only?: string[] } } | undefined)?.openRouterRouting?.only;
	const vertex = (id: string, provider = "google-vertex") => mk(provider, id, { reasoning: true });

	const opus48 = vertex("claude-opus-4-8@default");

	test.each<[string, string, string[] | undefined, Level]>([
		[GLM_CEREBRAS, "z-ai/glm-4.7", ["cerebras"], undefined],
		["z-ai/glm-4.7@cerebras", "z-ai/glm-4.7", ["cerebras"], undefined],
		[`${GLM_CEREBRAS}:high`, "z-ai/glm-4.7", ["cerebras"], Effort.High],
		// Tiered slugs carry a path segment.
		[
			"openrouter/z-ai/glm-4.7@google-ai-studio/priority:high",
			"z-ai/glm-4.7",
			["google-ai-studio/priority"],
			Effort.High,
		],
		// A slug that also matches model tokens is still the upstream.
		["openrouter/deepseek/deepseek-v4-pro@deepseek:high", "deepseek/deepseek-v4-pro", ["deepseek"], Effort.High],
		// Vertex ids legitimately contain `@`, and google-vertex is no aggregator.
		["claude-opus-4-8@default", opus48.id, undefined, undefined],
		["google-vertex/claude-opus-4-8@default", opus48.id, undefined, undefined],
	])("%s", (pattern, id, only, thinkingLevel) => {
		const result = parseModelPattern(pattern, [...allModels, opus48]);
		expect(result.model?.id).toBe(id);
		expect(openRouterOnly(result.model)).toEqual(only);
		expect(result.upstream).toBe(only?.[0]);
		expect(result.thinkingLevel).toBe(thinkingLevel);
	});

	test("routes Vercel AI Gateway models via vercelGatewayRouting", () => {
		const gateway = mk("vercel-ai-gateway", "zai/glm-4.7", { api: "openai-completions", reasoning: true });
		const result = parseModelPattern("vercel-ai-gateway/zai/glm-4.7@cerebras", [gateway]);
		expect(result.model?.id).toBe("zai/glm-4.7");
		expect(result.model?.compat).toMatchObject({ vercelGatewayRouting: { only: ["cerebras"] } });
		expect(openRouterOnly(result.model)).toBeUndefined();
	});

	test("resolves a Vertex id written without the catalog's declared @revision only", () => {
		expect(parseModelPattern("google-vertex/claude-opus-4-8", [opus48]).model).toBe(opus48);
		// `@bar` is part of a literal id, not a declared revision.
		expect(parseModelPattern("google-vertex/foo", [vertex("foo@bar")]).model).toBeUndefined();
		// Other providers declare no revision suffix.
		expect(
			parseModelPattern("custom/claude-opus-4-8", [vertex("claude-opus-4-8@default", "custom")]).model,
		).toBeUndefined();
	});

	test("unpinning respects the policy provider, catalog order and live rule changes on the same pool", () => {
		const provider = "test-revision-suffix";
		const pool = ["FOO@PIN", "foo@pin"].map(id => ({ ...sonnet, provider: "gateway", providerType: provider, id }));
		const find = (id: string) => resolveProviderModelReference("gateway", id, pool);
		expect(find("foo")).toBeUndefined();
		try {
			setRuntimeProviderRule(provider, { "selector-revision-suffix": "@pin" });
			expect(find("foo")).toBe(pool[0]);
			expect(find("Foo@pin")).toBeUndefined(); // ambiguous raw id
			expect(find("foo@pin")).toBe(pool[1]); // exact case still wins
		} finally {
			setRuntimeProviderRule(provider, undefined);
		}
		expect(find("foo")).toBeUndefined();
	});

	test("resolveCliModel keeps @upstream in the selector, also through a role alias, and carries compat", () => {
		const direct = cli(GLM_CEREBRAS);
		expect(direct.model?.id).toBe("z-ai/glm-4.7");
		expect(direct.selector).toBe(GLM_CEREBRAS);
		expect(openRouterOnly(direct.model)).toEqual(["cerebras"]);
		const viaRole = cli("@smol", { settings: roles({ smol: GLM_CEREBRAS }) });
		expect(viaRole.selector).toBe(GLM_CEREBRAS);
	});

	test.each(["@smol", "pi/smol"])("%s resolves an authenticated exact role before composing the catalog", cliModel => {
		const registry = {
			getAvailable: () => allModels,
			getProviderModels: (provider: string) => allModels.filter(model => model.provider === provider),
			getAll: (): never => {
				throw new Error("composed full catalog");
			},
		};
		const settings = roles({ smol: "openrouter/z-ai/glm-4.7:high" });
		const expected = cli(cliModel, {
			settings,
			modelRegistry: { ...registry, getProviderModels: undefined, getAll: () => allModels },
		});
		expect(expected).toMatchObject({ configuredRole: "smol", thinkingLevel: Effort.High });
		expect(cli(cliModel, { settings, modelRegistry: registry })).toEqual(expected);
	});

	test("resolveCliModel routes an aggregator id the first-party provider also bundles", () => {
		// The raw id is provider-locked to bundled `google`; the explicit `openrouter/` prefix unlocks it.
		const mirrored = mk("openrouter", "google/gemini-2.5-pro", { api: "openai-completions", reasoning: true });
		const selector = "openrouter/google/gemini-2.5-pro@google-ai-studio/priority";
		const result = cli(selector, { modelRegistry: registryOf([...allModels, mirrored]) });
		expect(result).toMatchObject({ error: undefined, selector, model: { provider: "openrouter" } });
		expect(openRouterOnly(result.model)).toEqual(["google-ai-studio/priority"]);
	});
});

describe("filterAvailableModelsByEnabledPatterns", () => {
	const filter = filterAvailableModelsByEnabledPatterns;
	const routes = (models: Model<Api>[]) => models.map(model => route(model));

	test.each<[string, Model<Api>[], string[], string[]]>([
		["returns all models when patterns is empty", mockModels, [], [SONNET, "openai/gpt-4o"]],
		["filters by exact provider/modelId", mockModels, [SONNET], [SONNET]],
		["matches a bare model id across providers", mockModels, ["claude-sonnet-4-5"], [SONNET]],
		["strips a :thinkingLevel suffix before matching", mockModels, [`${SONNET}:high`], [SONNET]],
		["preserves colon-bearing OpenRouter ids", openRouterModels, [QWEN], [QWEN]],
		["matches a bare slashful id without provider prefix", openRouterModels, [QWEN_ID], [QWEN]],
		["evaluates globs against provider/modelId", mockModels, ["anthropic/*"], [SONNET]],
		[
			"provider wildcard matches nested ids of one provider",
			openRouterModels,
			["openrouter/*"],
			[QWEN, "openrouter/openai/gpt-4o:extended", "openrouter/z-ai/glm-4.7", "openrouter/deepseek/deepseek-v4-pro"],
		],
		["provider wildcard does not match other providers", mockModels, ["openai/*"], ["openai/gpt-4o"]],
		[
			"provider-shaped glob still matches a gateway's bare slashful id",
			openRouterModels,
			["openai/*"],
			["openrouter/openai/gpt-4o:extended"],
		],
		["evaluates globs against the bare model id", mockModels, ["claude-*"], [SONNET]],
		["preserves literal :max in globs", maxSuffixModels, ["nanogpt/*:max"], ["nanogpt/coding-router:max"]],
		["combines glob and exact patterns", mockModels, ["anthropic/*", "openai/gpt-4o"], [SONNET, "openai/gpt-4o"]],
		["returns nothing when no pattern matches", mockModels, ["nonexistent-model"], []],
		["does not coalesce explicit provider/id to Codex", gpt55Models, ["openai/gpt-5.5"], ["openai/gpt-5.5"]],
	])("%s", (_, models, patterns, expected) => {
		expect(routes(filter(models, patterns))).toEqual(expected);
	});

	test("resolves role aliases to the role's model when settings are provided", () => {
		expect(routes(filter(mockModels, ["@fable"], roles({ fable: `${SONNET}:high` })))).toEqual([SONNET]);
	});

	test("uses settings provider order for ordinary selectors in scopes and allow-lists", async () => {
		const settings = Settings.isolated({ modelProviderOrder: ["openai", "openai-codex"] });
		const scoped = await resolveModelScope(["gpt-5.5"], lookup(gpt55Models), undefined, settings);
		expect(scoped.map(entry => entry.model.provider)).toEqual(["openai"]);
		expect(filter(gpt55Models, ["gpt-5.5"], settings).map(model => model.provider)).toEqual(["openai"]);
	});

	test("keeps abbreviated Ollama tags usable after building CLI and enabledModels scopes", async () => {
		const model = { ...sonnet, provider: "ollama", id: "qwen3:30b-a3b" };
		const scoped = await resolveModelScope(["qwen3:30b"], lookup([model]));
		for (const allowed of [scopeAllowList(scoped), filter([model], ["qwen3:30b"])]) {
			expect([...allowed]).toEqual([model]);
			expect(parseModelPattern("qwen3:30b", allowed).model).toBe(model);
			expect(parseModelPattern("qwen3:30b:high", allowed)).toMatchObject({
				model,
				thinkingLevel: Effort.High,
				explicitThinkingLevel: true,
				warning: undefined,
			});
		}
	});

	describe("upstream pins on OpenRouter ids", () => {
		const base = { ...glm47, id: "qwen/qwen3-coder" };
		const free = { ...base, id: `${base.id}:free` };
		const selector = `openrouter/${glm47.id}`;
		const pinnedGlm = buildModel({
			...glm47,
			api: "openai-completions",
			compat: { openRouterRouting: { only: ["cerebras"], order: ["cerebras"] } },
		});
		const routeIn = (scope: Model<Api>[], pattern: string) => route(resolveModelRoleValue(pattern, scope).model);

		test("keeps distinct upstream pins on the free wire ID in CLI scopes and enabled-model lists", async () => {
			const cerebras = `openrouter/${free.id}@cerebras`;
			const sambanova = `openrouter/${free.id}@sambanova`;
			const patterns = [cerebras, sambanova, cerebras, `openrouter/${base.id}`];
			const registry = lookup([free, base]);
			const scoped = await resolveModelScope(patterns, registry);
			for (const models of [
				scoped.map(entry => entry.model),
				await resolveAllowedModels(registry, Settings.isolated({ enabledModels: patterns })),
				filter([free, base], patterns),
			]) {
				expect(routes(models)).toEqual([cerebras, sambanova, `openrouter/${base.id}`]);
			}
		});

		test.each(["", "openrouter/"])("falls through a conflicting free pin with provider prefix %j", prefix => {
			const allowedFree = `openrouter/${free.id}@cerebras`;
			const allowed = filter([base, free], [`openrouter/${base.id}@sambanova`, allowedFree]);
			const resolved = resolveModelRoleValue(`${prefix}${free.id}@sambanova,${allowedFree}`, allowed);
			expect(route(resolved.model)).toBe(allowedFree);
			expect(resolved.matchedPatternIndex).toBe(1);
		});

		test("prefers an allowed exact pin over the bare model with the same ID", () => {
			const allowed = scopeAllowList([{ model: glm47 }, { model: pinnedGlm }]);
			const exactPin = resolveModelRoleValue(`${selector}@cerebras:high`, allowed);
			expect(exactPin.model?.compat).toMatchObject({
				openRouterRouting: { only: ["cerebras"], order: ["cerebras"] },
			});
			expect(exactPin.thinkingLevel).toBe(Effort.High);
			expect(routeIn(allowed, `${selector}@sambanova`)).toBe(`${selector}@sambanova`);
		});

		test("an allow-list listing a model unpinned and pinned resolves each selector to its own route", () => {
			const scope = filter([glm47], [`${selector}@cerebras`, selector]);
			expect(routeIn(scope, selector)).toBe(selector);
			expect(routeIn(scope, glm47.id)).toBe(selector);
			expect(routeIn(scope, `${selector}@cerebras`)).toBe(`${selector}@cerebras`);
			expect(routeIn(scope, `${selector}@groq`)).toBe(`${selector}@groq`);
		});

		test("an allow-list keeps its pin while the open catalog re-pins the same selector", () => {
			const scope = filter([glm47, pinnedGlm], [`${selector}@cerebras`]);
			expect(routeIn(scope, `${selector}@sambanova`)).toBeUndefined();
			expect(routeIn([pinnedGlm], `${selector}@sambanova`)).toBe(`${selector}@sambanova`);
		});

		test("a scope constrains pins but not OpenRouter wire variants", () => {
			const open = filter([glm47], [selector]);
			expect(routeIn(open, `${selector}:free`)).toBe(`${selector}:free`);
			expect(routeIn(open, `${selector}:free@cerebras`)).toBe(`${selector}:free@cerebras`);
			const pinned = filter([glm47], [`${selector}@cerebras`]);
			expect(routeIn(pinned, `${selector}:free`)).toBe(`${selector}:free@cerebras`);
			expect(routeIn(pinned, `${selector}:free@sambanova`)).toBeUndefined();
		});
	});

	test("an allow-list keeps a literal `@` ID whose selector carries an invalid suffix", () => {
		const scope = filter([mk("google-vertex", "claude-opus-4-8@default")], ["google-vertex/claude-opus-4-8@default"]);
		const resolved = resolveModelRoleValue("google-vertex/claude-opus-4-8@default:bogus", scope);
		expect(resolved.model?.id).toBe("claude-opus-4-8@default");
		expect(resolved.warning).toContain('Invalid thinking level "bogus"');
	});

	test("keeps synthetic Bedrock inference profiles in allow-lists and provider-wide scopes", async () => {
		const template = bedrock();
		const synthetic = (models: Model<Api>[]) => models.map(model => [route(model), model.reasoning]);
		const expected = [[`amazon-bedrock/${PROFILE_ARN}`, false]];
		expect(synthetic(filter([template], [`amazon-bedrock/${PROFILE_ARN}`]))).toEqual(expected);
		const enabled = Settings.isolated({ enabledModels: [PROFILE_ARN] });
		expect(synthetic(await resolveAllowedModels(lookup([template]), enabled))).toEqual(expected);
		// A provider-wide scope resolves unlisted profiles and strips a :max thinking suffix.
		const scope = filter([template], ["amazon-bedrock/*"]);
		expect(resolveModelRoleValue(`amazon-bedrock/${PROFILE_ARN}`, scope).model?.id).toBe(PROFILE_ARN);
		const haiku = "arn:aws:bedrock:us-east-2:123456789012:inference-profile/global.anthropic.claude-haiku-5-5";
		expect(resolveModelRoleValue(`amazon-bedrock/${haiku}:max`, scope).model?.id).toBe(haiku);
	});
});

describe("effort-tier variant aliases", () => {
	const google = { api: "google-generative-ai" } as const;
	const variantModels = [
		mk("google", "gemini-3.5-flash", {
			...google,
			requestModelId: "gemini-3.5-flash-extra-low",
			...think("google-level", MIN_HIGH, {
				effortRouting: {
					off: "gemini-3.5-flash-extra-low",
					[Effort.Minimal]: "gemini-3-flash-agent",
					[Effort.Low]: "gemini-3.5-flash-extra-low",
					[Effort.Medium]: "gemini-3.5-flash-extra-low",
					[Effort.High]: "gemini-3.5-flash-low",
				},
				suppressWhenOff: true,
			}),
		}),
		// Live legacy model whose id is also a recycled alias of the family: exact matches keep winning.
		mk("google", "gemini-3-flash", { ...google, ...think("google-level", MIN_HIGH) }),
		// Auto-derived pair target on a provider without a hand table.
		mk("venice", "kimi-k2", { api: "openai-completions", ...think("budget", MIN_HIGH) }),
	];

	test.each<[string, Level]>([
		// Retired tier ids keep their routed effort; the default wire id shared by several levels sets none.
		["google/gemini-3.5-flash-low", Effort.High],
		["google/gemini-3.5-flash-extra-low", undefined],
		["google/gemini-3.5-flash-low:high", Effort.High],
	])("%s resolves to the collapsed family", (pattern, thinkingLevel) => {
		expect(parseModelPattern(pattern, variantModels)).toMatchObject({
			model: { id: "gemini-3.5-flash" },
			thinkingLevel,
			explicitThinkingLevel: thinkingLevel !== undefined,
		});
	});

	test("live models beat recycled aliases and consumed X-thinking twins resolve via the grammar fallback", () => {
		expect(parseModelPattern("google/gemini-3-flash", variantModels).model?.id).toBe("gemini-3-flash");
		expect(parseModelPattern("venice/kimi-k2-thinking", variantModels).model?.id).toBe("kimi-k2");
		expect(parseModelPattern("kimi-k2-thinking", variantModels).model?.id).toBe("kimi-k2");
	});
});

describe("Devin selector parity", () => {
	/** Collapsed Devin family; its request model id is the first effort route. */
	const devin = (
		id: string,
		efforts?: Effort[],
		effortRouting?: Partial<Record<Effort, string>>,
		defaultLevel?: Effort,
	) =>
		mk("devin", id, {
			api: "devin-agent",
			reasoning: true,
			supportsTools: true,
			...(efforts &&
				effortRouting && {
					requestModelId: Object.values(effortRouting)[0],
					thinking: { mode: "effort", efforts, effortRouting, defaultLevel, requiresEffort: true },
				}),
		});
	const devinModels = [
		devin("claude-opus-5", [...LOW_XHIGH, Effort.Max], {
			[Effort.Low]: "claude-opus-5-low",
			[Effort.XHigh]: "claude-opus-5-xhigh",
		}),
		// Fuzzy-match decoy: `opus` must not land here.
		devin("claude-opus-4-6"),
		devin(
			"swe-1-7-lightning",
			[Effort.Medium, Effort.Max],
			{ [Effort.Medium]: "swe-1-7-lightning-medium", [Effort.Max]: "swe-1-7-lightning" },
			Effort.Medium,
		),
		devin(
			"gemini-3-7-flash",
			MIN_HIGH,
			{ [Effort.Medium]: "gemini-3-7-flash-medium", [Effort.High]: "gemini-3-7-flash-high" },
			Effort.Medium,
		),
		// Live-catalog-only family collapsed at discovery: no hand-table alias covers its wire ids.
		devin("claude-mythos-9", [Effort.Medium, Effort.High], {
			[Effort.Medium]: "claude-mythos-9-medium",
			[Effort.High]: "claude-mythos-9-high",
		}),
	];

	test("bare retired tier ids, native aliases and dotted spellings resolve to the logical id", () => {
		expect(route(parseModelPattern("claude-opus-5-xhigh", devinModels).model)).toBe("devin/claude-opus-5");
		// Provider-scoped native aliases beat fuzzy id matches.
		expect(parseModelPattern("devin/opus", devinModels).model?.id).toBe("claude-opus-5");
		expect(parseModelPattern("devin/swe", devinModels).model?.id).toBe("swe-1-7-lightning");
		expect(parseModelPattern("devin/gemini", devinModels).model?.id).toBe("gemini-3-7-flash");
		expect(parseModelPattern("devin/opus:high", devinModels)).toMatchObject({
			model: { id: "claude-opus-5" },
			thinkingLevel: Effort.High,
		});
		expect(parseModelPattern("devin/gemini-3.7-flash", devinModels).model?.id).toBe("gemini-3-7-flash");
		expect(parseModelPattern("devin/swe-1.7-lightning", devinModels).model?.id).toBe("swe-1-7-lightning");
	});

	test("raw effort-route wire ids resolve to their collapsed model, provider-scoped, unless a live raw model exists", () => {
		expect(resolveProviderModelReference("devin", "claude-mythos-9-high", devinModels)?.id).toBe("claude-mythos-9");
		expect(resolveProviderModelReference("devin", "gemini-3-7-flash-high", devinModels)?.id).toBe("gemini-3-7-flash");
		expect(resolveProviderModelReference("openai", "claude-mythos-9-high", devinModels)).toBeUndefined();
		const withRaw = [...devinModels, devin("claude-mythos-9-high")];
		expect(resolveProviderModelReference("devin", "claude-mythos-9-high", withRaw)?.id).toBe("claude-mythos-9-high");
	});
});
