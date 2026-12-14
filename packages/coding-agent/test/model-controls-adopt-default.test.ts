import { expect, test } from "bun:test";
import { type Api, type Model, type ModelSpec } from "@oh-my-pi/pi-ai";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { ThinkingConfig } from "@oh-my-pi/pi-catalog/types";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ModelControls, type ModelControlsHost } from "@oh-my-pi/pi-coding-agent/session/model-controls";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

function mk(provider: string, id: string, spec: Partial<ModelSpec<Api>> = {}): Model<Api> {
	return buildModel({
		id,
		name: id,
		api: "openai-completions",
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

const budget = (efforts: Effort[]): Partial<ModelSpec<Api>> => ({
	reasoning: true,
	thinking: { mode: "budget", efforts } satisfies ThinkingConfig,
});

function harness(options: {
	available: Model<Api>[];
	catalog: Model<Api>[];
	settings: Settings;
	authenticated: (model: Model<Api>) => boolean;
	initialModel?: Model<Api>;
	scopedModels?: Array<{ model: Model<Api> }>;
}): { controls: ModelControls; current: () => Model<Api> | undefined } {
	let current: Model<Api> | undefined = options.initialModel;
	const host: ModelControlsHost = {
		agent: {
			setThinkingLevel: () => {},
			setDisableReasoning: () => {},
		} as unknown as ModelControlsHost["agent"],
		settings: options.settings,
		modelRegistry: {
			getAvailable: () => options.available,
			getAll: () => options.catalog,
			hasConfiguredAuth: options.authenticated,
			hasConcreteAuth: (provider: string) =>
				options.available.some(model => model.provider === provider && options.authenticated(model)),
			refreshSelectedModelMetadata: async (model: Model<Api>) => model,
			clearSuppressedSelector: () => {},
			getApiKeyForProvider: async () => "test-key",
		} as unknown as ModelRegistry,
		sessionManager: {
			appendModelChange: () => "",
			appendThinkingLevelChange: () => "",
		} as unknown as SessionManager,
		providerSessionState: new Map(),
		model: () => current,
		sessionId: () => "test-session",
		promptGeneration: () => 0,
		resolveActiveEditMode: () => "none",
		syncAfterModelChange: async () => {},
		setModelWithProviderSessionReset: async (model: Model<Api>) => {
			current = model;
		},
		clearActiveRetryFallback: () => {},
		clearInheritedProviderPromptCacheKey: () => {},
		magicKeywordEnabled: () => false,
		emit: () => {},
		emitSessionEvent: async () => {},
	};
	return {
		controls: new ModelControls(host, { scopedModels: options.scopedModels }),
		current: () => current,
	};
}

test("adoptDefaultModel falls back to a credentialed model when the default role's provider is unavailable", async () => {
	const unavailable = mk("unauthed", "a");
	const usable = mk("usable", "b");
	const settings = Settings.isolated({ modelRoles: { default: "unauthed/a" } });
	const { controls } = harness({
		available: [usable],
		catalog: [unavailable, usable],
		settings,
		authenticated: model => model.provider === "usable",
	});

	expect((await controls.adoptDefaultModel())?.provider).toBe("usable");
});

test("adoptDefaultModel keeps the thinking level of the role selected during adoption", async () => {
	const base = mk("openrouter", "vendor/model", budget([Effort.Low, Effort.Medium, Effort.High]));
	const settings = Settings.isolated({
		modelRoles: { default: "openrouter/vendor/model:nitro:high" },
		disabledModels: ["openrouter/*", "!openrouter/vendor/model:nitro"],
	});
	const { controls, current } = harness({
		available: [base],
		catalog: [base],
		settings,
		authenticated: () => true,
	});

	expect(await controls.adoptDefaultModel()).toBeDefined();
	const adopted = current();
	if (!adopted) throw new Error("expected an adopted model");
	expect(formatModelStringWithRouting(adopted)).toBe("openrouter/vendor/model:nitro");
	expect(controls.thinkingLevel).toBe(ThinkingLevel.High);
});

test("cycleModel keeps an explicit scope when every entry is denied", async () => {
	const a = mk("prov", "a");
	const b = mk("prov", "b");
	const c = mk("prov", "c");
	const d = mk("prov", "d");
	const settings = Settings.isolated({ disabledModels: ["prov/a", "prov/d"] });
	const { controls, current } = harness({
		available: [a, b, c, d],
		catalog: [a, b, c, d],
		settings,
		authenticated: () => true,
		initialModel: b,
		scopedModels: [{ model: a }, { model: d }],
	});

	expect(await controls.cycleModel()).toBeUndefined();
	expect(current()).toBe(b);
});

test("cycleModel skips denied entries in an explicit scoped list", async () => {
	const a = mk("prov", "a");
	const b = mk("prov", "b");
	const c = mk("prov", "c");
	const settings = Settings.isolated({ disabledModels: ["prov/b"] });
	const { controls, current } = harness({
		available: [a, b, c],
		catalog: [a, b, c],
		settings,
		authenticated: () => true,
		initialModel: a,
		scopedModels: [{ model: a }, { model: b }, { model: c }],
	});

	const cycled = await controls.cycleModel();
	if (!cycled) throw new Error("expected a scoped cycle result");
	expect(cycled.model).toBe(c);
	expect(current()).toBe(c);
});
