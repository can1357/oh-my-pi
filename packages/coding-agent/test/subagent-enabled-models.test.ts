import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel, getBundledModels, getUpstreamPin } from "@oh-my-pi/pi-catalog/models";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ModelRegistry } from "../src/config/model-registry";
import {
	enabledModelScope,
	formatModelStringWithRouting,
	normalizeModelPatternList,
	parseModelPattern,
	resolveModelOverrideWithAuthFallback,
} from "../src/config/model-resolver";
import { cfgEnabledModels } from "../src/config/model-settings";
import { Settings } from "../src/config/settings";
import * as sdkModule from "../src/sdk";
import type { AgentSession } from "../src/session/agent-session";
import type { AuthStorage } from "../src/session/auth-storage";
import { installRetryFallbackRole } from "../src/session/retry-fallback-chains";
import { cfgRetryFallbackChains } from "../src/session/settings";
import { SessionMaintenance, type SessionMaintenanceHost } from "../src/session/session-maintenance";
import { TurnRecovery, type TurnRecoveryHost } from "../src/session/turn-recovery";
import * as discovery from "../src/task/discovery";
import { runSubprocess } from "../src/task/executor";
import { cfgTaskAgentModelOverrides, cfgTaskAgentPrewalk } from "../src/task/settings";
import { resolveEffectiveSubagentPolicy } from "../src/task/structured-subagent";
import type { ToolSession } from "../src/tools";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { createSessionDefaults } from "./helpers/session-defaults";

let tempDir: string;
let authStorage: AuthStorage;
let registry: ModelRegistry;
let settings: Settings;

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "subagent-enabled-models-"));
	authStorage = createInMemoryAuthStorage();
	registry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
	registerModels("scope-test", ["forbidden", "allowed"]);
	settings = Settings.isolated({ enabledModels: ["scope-test/allowed"] });
});

function registerModels(provider: string, ids: string[]): void {
	registry.registerProvider(provider, {
		baseUrl: "https://example.test/v1",
		api: "openai-completions",
		apiKey: `${provider}-key`,
		models: ids.map(id => ({
			id,
			name: id,
			reasoning: false,
			input: ["text" as const],
			contextWindow: 8192,
			maxTokens: 1024,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		})),
	});
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const provider of ["scope-test", "scope-disc", "late-provider", "openrouter"])
		registry.unregisterProvider(provider);
	authStorage.close();
	await fs.rm(tempDir, { recursive: true, force: true });
});

function session(agentModel: string[] = ["scope-test/allowed"]): ToolSession {
	vi.spyOn(discovery, "discoverAgents").mockResolvedValue({
		agents: [
			{
				name: "worker",
				description: "Test worker",
				systemPrompt: "Inspect the target.",
				source: "bundled",
				model: agentModel,
			},
		],
		projectAgentsDir: null,
	});
	return {
		cwd: tempDir,
		hasUI: false,
		settings,
		modelRegistry: registry,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getActiveModelString: () => "scope-test/allowed",
	};
}

test.each(["request", "settings override", "frontmatter"] as const)(
	"rejects a forbidden %s selection before spawning",
	async source => {
		const toolSession = session(source === "frontmatter" ? ["scope-test/forbidden"] : undefined);
		if (source === "settings override") {
			cfgTaskAgentModelOverrides.override(settings, { worker: "scope-test/forbidden" });
		}
		await expect(
			resolveEffectiveSubagentPolicy({
				session: toolSession,
				invocationKind: "task",
				assignment: "Inspect the target.",
				agent: "worker",
				model: source === "request" ? "scope-test/forbidden" : undefined,
			}),
		).rejects.toMatchObject({ kind: "preflight" });
	},
);

test.each([
	["the enabled scope", undefined, undefined],
	["the requested model", "late-provider/ready", "ready"],
] as const)(
	"defers to execution while %s may still be registered by an extension",
	async (_label, requested, expected) => {
		// An unrelated model is already available; the scoped target registers later, during child setup.
		cfgEnabledModels.override(settings, ["late-provider/ready"]);
		const policy = await resolveEffectiveSubagentPolicy({
			session: session(),
			invocationKind: "task",
			assignment: "Inspect the target.",
			agent: "worker",
			model: requested,
		});
		registerModels("late-provider", ["ready"]);
		const result = await resolveModelOverrideWithAuthFallback(
			normalizeModelPatternList(policy.modelOverride),
			policy.parentActiveModelPattern,
			registry,
			settings,
		);
		// The frontmatter model stays outside the late scope, so execution surfaces no model rather than running it.
		expect(result.model?.id).toBe(expected);
	},
);

test.each([
	["background refresh", "isBackgroundRefreshPending"],
	["catalog discovery", "isDiscoveryPending"],
] as const)(
	"defers preflight while %s may add a model matching both the selection and the scope",
	async (_label, pending) => {
		registerModels("scope-disc", ["preferred-old", "target"]);
		cfgEnabledModels.override(settings, ["scope-disc/preferred-*"]);
		vi.spyOn(registry, pending).mockReturnValue(true);
		const policy = await resolveEffectiveSubagentPolicy({
			session: session(),
			invocationKind: "task",
			assignment: "Inspect the target.",
			agent: "worker",
			model: "target",
		});
		registry.unregisterProvider("scope-disc");
		registerModels("scope-disc", ["preferred-old", "target", "preferred-target"]);
		const result = await resolveModelOverrideWithAuthFallback(
			normalizeModelPatternList(policy.modelOverride),
			policy.parentActiveModelPattern,
			registry,
			settings,
		);
		expect(result.model?.id).toBe("preferred-target");
	},
);

test("defers preflight for a bare selector a child extension may still resolve inside the scope", async () => {
	registerModels("late-provider", ["bar"]);
	registerModels("scope-disc", ["foo"]);
	cfgEnabledModels.override(settings, ["late-provider/*"]);
	const policy = await resolveEffectiveSubagentPolicy({
		session: session(),
		invocationKind: "task",
		assignment: "Inspect the target.",
		agent: "worker",
		model: "foo",
	});
	registry.unregisterProvider("late-provider");
	registerModels("late-provider", ["bar", "foo"]);
	const result = await resolveModelOverrideWithAuthFallback(
		normalizeModelPatternList(policy.modelOverride),
		policy.parentActiveModelPattern,
		registry,
		settings,
	);
	expect(result.model && `${result.model.provider}/${result.model.id}`).toBe("late-provider/foo");
});

test("reports a direct catalog refresh as pending discovery until it settles", async () => {
	const refresh = registry.refresh("offline");
	expect(registry.isDiscoveryPending()).toBe(true);
	await refresh;
	expect(registry.isDiscoveryPending()).toBe(false);
});

test.each([
	["a pinned entry admits only its upstream", "openrouter/z-ai/glm-4.7@cerebras", [true, false]],
	["an unpinned entry admits every upstream", "openrouter/z-ai/glm-4.7", [true, true]],
] as const)("checks routes against the enabledModels scope: %s", (_label, entry, expected) => {
	const row = getBundledModel("openrouter", "z-ai/glm-4.7");
	if (!row) throw new Error("Expected the bundled OpenRouter GLM 4.7 model");
	const inScope = enabledModelScope(Settings.isolated({ enabledModels: [entry] }), [row]);
	const routes = ["cerebras", "sambanova"].map(
		upstream => parseModelPattern(`openrouter/z-ai/glm-4.7@${upstream}`, [row]).model!,
	);
	expect(routes.map(route => inScope?.(route))).toEqual([...expected]);
});

test("admits a Bedrock inference profile that an amazon-bedrock wildcard scope synthesizes", () => {
	const rows = getBundledModels("amazon-bedrock");
	const profile = parseModelPattern(
		"amazon-bedrock/arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-5",
		rows,
	).model;
	if (!profile) throw new Error("Expected the inference profile to resolve");
	const inScope = enabledModelScope(Settings.isolated({ enabledModels: ["amazon-bedrock/*"] }), rows);
	expect(inScope?.(profile)).toBe(true);
	expect(enabledModelScope(Settings.isolated({ enabledModels: ["anthropic/*"] }), rows)?.(profile)).toBe(false);
});

test.each([
	["a wildcard scope", ["openrouter/z-ai/*"], "openrouter/z-ai/glm-4.7:nitro", "nitro"],
	[
		"a pinned entry on its upstream",
		["openrouter/z-ai/glm-4.7@cerebras"],
		"openrouter/z-ai/glm-4.7:nitro@cerebras",
		"nitro",
	],
	[
		"a pinned entry on another upstream",
		["openrouter/z-ai/glm-4.7@cerebras"],
		"openrouter/z-ai/glm-4.7:nitro@sambanova",
		undefined,
	],
] as const)(
	"resolves an exact OpenRouter route variant inside %s",
	async (_label, enabledModels, selector, expected) => {
		const row = getBundledModel("openrouter", "z-ai/glm-4.7");
		if (!row) throw new Error("Expected the bundled OpenRouter GLM 4.7 model");
		const result = await resolveModelOverrideWithAuthFallback(
			[selector],
			undefined,
			{ getAvailable: () => [row], getApiKey: async () => "openrouter-key" },
			Settings.isolated({ enabledModels: [...enabledModels] }),
			undefined,
			{ exactOnly: true },
		);
		expect(result.model?.id.split(":")[1]).toBe(expected);
	},
);

test("keeps a pinned enabledModels route when an offline child is limited to its parent's provider", async () => {
	const row = getBundledModel("openrouter", "z-ai/glm-4.7");
	if (!row) throw new Error("Expected the bundled OpenRouter GLM 4.7 model");
	const lookup = { getAvailable: () => [row], getApiKey: async () => "openrouter-key" };
	const pinned = Settings.isolated({ enabledModels: ["openrouter/z-ai/glm-4.7@cerebras"] });
	const resolve = (allowedProvider?: string) =>
		resolveModelOverrideWithAuthFallback(
			["openrouter/z-ai/glm-4.7@sambanova"],
			undefined,
			lookup,
			pinned,
			undefined,
			{
				allowedProvider,
			},
		);
	const limited = await resolve("openrouter");
	expect(limited.model?.compat).toEqual((await resolve()).model?.compat);
	expect(limited.model && getUpstreamPin(limited.model)).not.toBe("sambanova");
});

test("does not dispatch an exact per-call route outside a pinned enabledModels entry", async () => {
	const row = getBundledModel("openrouter", "z-ai/glm-4.7");
	if (!row) throw new Error("Expected the bundled OpenRouter GLM 4.7 model");
	const lookup = { getAvailable: () => [row], getApiKey: async () => "openrouter-key" };
	const resolve = (enabledModels: string[]) =>
		resolveModelOverrideWithAuthFallback(
			["openrouter/z-ai/glm-4.7@sambanova"],
			undefined,
			lookup,
			Settings.isolated({ enabledModels }),
			undefined,
			{ exactOnly: true },
		);
	expect((await resolve(["openrouter/z-ai/glm-4.7@cerebras"])).model).toBeUndefined();
	const allowed = (await resolve(["openrouter/z-ai/glm-4.7@sambanova"])).model;
	expect(allowed && getUpstreamPin(allowed)).toBe("sambanova");
});

test.each([
	["inside", ["scope-test/allowed", "scope-test/forbidden"], "forbidden"],
	["outside", ["scope-test/allowed"], undefined],
] as const)("arms a subagent prewalk target only when it is %s enabledModels", async (_label, scope, expected) => {
	let prewalkTarget: string | undefined;
	vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
		prewalkTarget = options?.prewalk?.target.id;
		return { session: yieldingChild(), extensionsResult: {}, setToolUIContext: () => {} } as never;
	});
	cfgEnabledModels.override(settings, [...scope]);
	cfgTaskAgentPrewalk.override(settings, { worker: "scope-test/forbidden" });
	await runSubprocess({
		cwd: tempDir,
		agent: { name: "worker", description: "Test worker", systemPrompt: "Inspect the target.", source: "bundled" },
		task: "Inspect the target.",
		index: 0,
		id: "scope-prewalk",
		modelOverride: ["scope-test/allowed"],
		settings,
		modelRegistry: registry,
		enableLsp: false,
	});
	expect(prewalkTarget).toBe(expected);
});

test("arms an unpinned subagent prewalk selector on the upstream a pinned enabledModels entry allows", async () => {
	registerModels("openrouter", ["z-ai/glm-4.7", "z-ai/glm-5"]);
	let prewalkTarget: string | undefined;
	vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
		prewalkTarget = options?.prewalk && formatModelStringWithRouting(options.prewalk.target);
		return { session: yieldingChild(), extensionsResult: {}, setToolUIContext: () => {} } as never;
	});
	cfgEnabledModels.override(settings, ["openrouter/z-ai/glm-4.7@cerebras", "openrouter/z-ai/glm-5@cerebras"]);
	cfgTaskAgentPrewalk.override(settings, { worker: "openrouter/z-ai/glm-5" });
	await runSubprocess({
		cwd: tempDir,
		agent: { name: "worker", description: "Test worker", systemPrompt: "Inspect the target.", source: "bundled" },
		task: "Inspect the target.",
		index: 0,
		id: "pinned-prewalk",
		modelOverride: ["openrouter/z-ai/glm-4.7"],
		settings,
		modelRegistry: registry,
		enableLsp: false,
	});
	expect(prewalkTarget).toBe("openrouter/z-ai/glm-5@cerebras");
});

test.each([
	[
		"the upstream a pinned entry allows",
		["openrouter/z-ai/glm-4.7@cerebras", "openrouter/z-ai/glm-5@cerebras"],
		"openrouter/z-ai/glm-5@cerebras",
	],
	["no target outside the scope", ["openrouter/z-ai/glm-4.7@cerebras"], undefined],
] as const)("promotes a scoped subagent's context onto %s", async (_label, enabledModels, expected) => {
	const glm = getBundledModel("openrouter", "z-ai/glm-4.7");
	const target = getBundledModel("openrouter", "z-ai/glm-5");
	if (!glm || !target) throw new Error("Expected bundled OpenRouter GLM models");
	const current = parseModelPattern("openrouter/z-ai/glm-4.7@cerebras", [glm]).model!;
	const source = { ...current, contextWindow: 4000, contextPromotionTarget: "openrouter/z-ai/glm-5" };
	const wide = { ...target, contextWindow: 1_000_000 };
	const maintenance = new SessionMaintenance({
		settings: Settings.isolated({ enabledModels: [...enabledModels] }),
		model: () => source,
		messages: () => [],
		sessionManager: { getBranch: () => [] },
		modelRegistry: {
			getAvailable: () => [glm, wide],
			fitContextWindow: (model: Model<Api>) => model,
			getApiKey: async () => "openrouter-key",
		},
		sessionId: () => "promotion",
		modelFallbackScopedToEnabledModels: () => true,
	} as unknown as SessionMaintenanceHost);
	const promoted = await maintenance.resolveContextPromotionTarget(source, 4000);
	expect(promoted && formatModelStringWithRouting(promoted)).toBe(expected);
});

function yieldingChild(): AgentSession {
	const listeners: Array<(event: { type: string; [key: string]: unknown }) => void> = [];
	return {
		...createSessionDefaults(),
		agent: { state: { systemPrompt: ["test"] } },
		state: { messages: [] },
		extensionRunner: undefined,
		sessionManager: { appendSessionInit: () => {} },
		getActiveToolNames: () => ["yield"],
		getEnabledToolNames: () => ["yield"],
		subscribe: (listener: (event: { type: string; [key: string]: unknown }) => void) => {
			listeners.push(listener);
			return () => {};
		},
		prompt: async () => {
			for (const listener of listeners) {
				listener({
					type: "tool_execution_end",
					toolCallId: "tool-yield",
					toolName: "yield",
					result: { content: [{ type: "text", text: "Result submitted." }], details: { status: "success" } },
					isError: false,
				});
			}
		},
	} as unknown as AgentSession;
}

test.each<[string, string[], Record<string, string[]>, string[] | undefined]>([
	["a later ordered candidate", ["scope-test/allowed", "scope-test/forbidden"], {}, undefined],
	["an inherited default chain entry", ["scope-test/allowed"], { default: ["scope-test/forbidden"] }, []],
])("keeps %s outside enabledModels out of the child retry chain", async (_label, modelOverride, chains, expected) => {
	let childChain: unknown;
	vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
		childChain = options?.settings ? cfgRetryFallbackChains.get(options.settings)["subagent:scope-retry"] : undefined;
		return { session: yieldingChild(), extensionsResult: {}, setToolUIContext: () => {} } as never;
	});
	cfgRetryFallbackChains.override(settings, chains);
	await runSubprocess({
		cwd: tempDir,
		agent: { name: "worker", description: "Test worker", systemPrompt: "Inspect the target.", source: "bundled" },
		task: "Inspect the target.",
		index: 0,
		id: "scope-retry",
		modelOverride,
		settings,
		modelRegistry: registry,
		enableLsp: false,
	});
	expect(childChain).toEqual(expected);
});

test.each<[string, string[], Record<string, string[]>]>([
	["an ordered candidate", ["openrouter/z-ai/glm-4.7", "openrouter/z-ai/glm-5"], {}],
	["an inherited default chain entry", ["openrouter/z-ai/glm-4.7"], { default: ["openrouter/z-ai/glm-5"] }],
])("writes %s onto the upstream a pinned enabledModels entry allows", async (_label, modelOverride, chains) => {
	registerModels("openrouter", ["z-ai/glm-4.7", "z-ai/glm-5"]);
	let childChain: unknown;
	vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
		childChain = options?.settings
			? cfgRetryFallbackChains.get(options.settings)["subagent:pinned-retry"]
			: undefined;
		return { session: yieldingChild(), extensionsResult: {}, setToolUIContext: () => {} } as never;
	});
	cfgEnabledModels.override(settings, ["openrouter/z-ai/glm-4.7@cerebras", "openrouter/z-ai/glm-5@cerebras"]);
	cfgRetryFallbackChains.override(settings, chains);
	await runSubprocess({
		cwd: tempDir,
		agent: { name: "worker", description: "Test worker", systemPrompt: "Inspect the target.", source: "bundled" },
		task: "Inspect the target.",
		index: 0,
		id: "pinned-retry",
		modelOverride,
		settings,
		modelRegistry: registry,
		enableLsp: false,
	});
	expect(childChain).toEqual(["openrouter/z-ai/glm-5@cerebras"]);
});

test("keeps a dated OpenRouter route variant of an admitted model in a scoped retry chain", () => {
	registerModels("openrouter", ["z-ai/glm-4.7", "z-ai/glm-5"]);
	cfgEnabledModels.override(settings, ["openrouter/z-ai/*"]);
	installRetryFallbackRole(settings, "subagent:dated-switch", {
		primary: "openrouter/z-ai/glm-4.7",
		chain: ["openrouter/z-ai/glm-5-20251222:nitro"],
	});
	const current = registry.find("openrouter", "z-ai/glm-4.7");
	const recovery = new TurnRecovery({
		model: () => current,
		thinkingLevel: () => undefined,
		sessionManager: { getSessionId: () => "dated-switch" },
		settings,
		modelRegistry: registry,
		configWarnings: [],
		modelFallbackScopedToEnabledModels: () => true,
	} as unknown as TurnRecoveryHost);
	const candidates = recovery.findRetryFallbackCandidates("subagent:dated-switch", "openrouter/z-ai/glm-4.7", current);
	expect(candidates.map(candidate => candidate.raw)).toEqual(["openrouter/z-ai/glm-5-20251222:nitro"]);
});

test("switches a scoped session onto the allowed upstream of an unpinned retry selector", () => {
	registerModels("openrouter", ["z-ai/glm-4.7", "z-ai/glm-5"]);
	cfgEnabledModels.override(settings, ["openrouter/z-ai/glm-4.7@cerebras", "openrouter/z-ai/glm-5@cerebras"]);
	installRetryFallbackRole(settings, "subagent:pinned-switch", {
		primary: "openrouter/z-ai/glm-4.7@cerebras",
		chain: ["openrouter/z-ai/glm-5"],
	});
	const current = parseModelPattern("openrouter/z-ai/glm-4.7@cerebras", registry.getAvailable()).model;
	const recovery = new TurnRecovery({
		model: () => current,
		thinkingLevel: () => undefined,
		sessionManager: { getSessionId: () => "pinned-switch" },
		settings,
		modelRegistry: registry,
		configWarnings: [],
		modelFallbackScopedToEnabledModels: () => true,
	} as unknown as TurnRecoveryHost);
	const candidates = recovery.findRetryFallbackCandidates(
		"subagent:pinned-switch",
		"openrouter/z-ai/glm-4.7@cerebras",
		current,
	);
	expect(candidates.map(candidate => candidate.raw)).toEqual(["openrouter/z-ai/glm-5"]);
});

test("keeps an inherited entry the registry cannot resolve yet in the child retry chain", async () => {
	let childChain: unknown;
	vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
		childChain = options?.settings ? cfgRetryFallbackChains.get(options.settings)["subagent:late-retry"] : undefined;
		return { session: yieldingChild(), extensionsResult: {}, setToolUIContext: () => {} } as never;
	});
	cfgEnabledModels.override(settings, ["scope-test/allowed", "late-provider/ready"]);
	cfgRetryFallbackChains.override(settings, { default: ["late-provider/ready", "scope-test/forbidden"] });
	await runSubprocess({
		cwd: tempDir,
		agent: { name: "worker", description: "Test worker", systemPrompt: "Inspect the target.", source: "bundled" },
		task: "Inspect the target.",
		index: 0,
		id: "late-retry",
		modelOverride: ["scope-test/allowed"],
		settings,
		modelRegistry: registry,
		enableLsp: false,
	});
	expect(childChain).toEqual(["late-provider/ready"]);
});

test.each([
	["a subagent session", true, ["late-provider/ready"]],
	["a main session", false, ["late-provider/ready", "late-provider/outside"]],
] as const)("checks late-registered retry fallbacks against enabledModels in %s", (_label, scoped, expected) => {
	cfgEnabledModels.override(settings, ["scope-test/allowed", "late-provider/ready"]);
	installRetryFallbackRole(settings, "subagent:late-switch", {
		primary: "scope-test/allowed",
		chain: ["late-provider/ready", "late-provider/outside"],
	});
	const current = registry.find("scope-test", "allowed");
	const recovery = new TurnRecovery({
		model: () => current,
		thinkingLevel: () => undefined,
		sessionManager: { getSessionId: () => "late-switch" },
		settings,
		modelRegistry: registry,
		configWarnings: [],
		modelFallbackScopedToEnabledModels: () => scoped,
	} as unknown as TurnRecoveryHost);
	// The child registers both chain models only after the chain was installed.
	registerModels("late-provider", ["ready", "outside"]);
	const candidates = recovery.findRetryFallbackCandidates("subagent:late-switch", "scope-test/allowed", current);
	expect(candidates.map(candidate => candidate.raw)).toEqual([...expected]);
});

test("skips a forbidden ordered candidate at execution after shared preflight", async () => {
	const policy = await resolveEffectiveSubagentPolicy({
		session: session(),
		invocationKind: "eval",
		assignment: "Inspect the target.",
		agent: "worker",
		model: ["scope-test/forbidden", "scope-test/allowed"],
	});
	const result = await resolveModelOverrideWithAuthFallback(
		normalizeModelPatternList(policy.modelOverride),
		policy.parentActiveModelPattern,
		registry,
		settings,
	);
	expect(result.model?.id).toBe("allowed");
});

test("inherits the allowed live parent rather than the forbidden configured default", async () => {
	settings.setModelRole("default", "scope-test/forbidden");
	const policy = await resolveEffectiveSubagentPolicy({
		session: session(["*"]),
		invocationKind: "task",
		assignment: "Inspect the target.",
		agent: "worker",
	});
	const result = await resolveModelOverrideWithAuthFallback(
		normalizeModelPatternList(policy.modelOverride),
		policy.parentActiveModelPattern,
		registry,
		settings,
	);
	expect(result.model?.id).toBe("allowed");
});

test("an empty internal selector still uses allowed agent frontmatter", async () => {
	const policy = await resolveEffectiveSubagentPolicy({
		session: session(),
		invocationKind: "task",
		assignment: "Inspect the target.",
		agent: "worker",
		model: "",
	});
	const result = await resolveModelOverrideWithAuthFallback(
		normalizeModelPatternList(policy.modelOverride),
		policy.parentActiveModelPattern,
		registry,
		settings,
	);
	expect(result.model?.id).toBe("allowed");
});

test("does not use an authenticated parent outside the scope as auth fallback", async () => {
	vi.spyOn(registry, "getApiKey").mockImplementation(async model =>
		model.id === "allowed" ? undefined : "parent-key",
	);
	const result = await resolveModelOverrideWithAuthFallback(
		["scope-test/allowed"],
		"scope-test/forbidden",
		registry,
		settings,
	);
	expect(result.model?.id).toBe("allowed");
	expect(result.authFallbackUsed).toBe(false);
});

test("an unmatched enabledModels scope cannot recover through the global catalog", async () => {
	cfgEnabledModels.override(settings, ["scope-test/missing"]);
	const result = await resolveModelOverrideWithAuthFallback(
		["scope-test/forbidden"],
		"scope-test/allowed",
		registry,
		settings,
	);
	expect(result.model).toBeUndefined();
});

test("an offline child does not substitute its parent for a selector the scope excludes", async () => {
	const result = await resolveModelOverrideWithAuthFallback(
		["forbidden"],
		"scope-test/allowed",
		registry,
		settings,
		undefined,
		{
			allowedProvider: "scope-test",
		},
	);
	expect(result.model).toBeUndefined();
	expect(result.authFallbackUsed).toBe(false);
	const missing = await resolveModelOverrideWithAuthFallback(
		["missing"],
		"scope-test/allowed",
		registry,
		settings,
		undefined,
		{
			allowedProvider: "scope-test",
		},
	);
	expect(missing.model?.id).toBe("allowed");
	expect(missing.authFallbackUsed).toBe(true);
});

test("an empty enabledModels list keeps unrestricted selection", async () => {
	cfgEnabledModels.override(settings, []);
	const policy = await resolveEffectiveSubagentPolicy({
		session: session(),
		invocationKind: "task",
		assignment: "Inspect the target.",
		agent: "worker",
		model: "scope-test/forbidden",
	});
	const result = await resolveModelOverrideWithAuthFallback(
		normalizeModelPatternList(policy.modelOverride),
		undefined,
		registry,
		settings,
	);
	expect(result.model?.id).toBe("forbidden");
});
