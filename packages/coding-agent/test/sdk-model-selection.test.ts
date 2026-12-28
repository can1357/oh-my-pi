import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Api, Effort, type FetchImpl, type Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { DEFAULT_MODEL_PER_PROVIDER } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import { type Args, parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { applyModelPreset, defaultSessionModelPreset } from "@oh-my-pi/pi-coding-agent/config/model-presets";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	formatModelStringWithRouting,
	getModelMatchPreferences,
	resolveModelScope,
	type ScopedModel,
} from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import {
	cfgDisabledProviders,
	cfgEnabledModels,
	cfgModelPreset,
	cfgModelRoleStorage,
} from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildSessionOptions as buildCliSessionOptions,
	rebuildScopedModels,
	resolveScopedModels,
} from "@oh-my-pi/pi-coding-agent/main";
import {
	type CreateAgentSessionOptions,
	createAgentSession,
	type ExtensionFactory,
	loadSessionExtensions,
} from "@oh-my-pi/pi-coding-agent/sdk";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { RpcModelPicker } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-model-picker";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	cfgCompactionModelThresholds,
	cfgCompactionModelThresholdsEnabled,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import {
	getRetryFallbackRole,
	installRetryFallbackRole,
} from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { getRestorableSessionModels } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { EPHEMERAL_MODEL_CHANGE_ROLE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { getBundledAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

const RUNTIME = "runtime-provider/runtime-model";
const RUNTIME_FALLBACK = "runtime-provider/runtime-fallback-model";
const SONNET = "anthropic/claude-sonnet-4-5";
const MISSING = "missing-provider/missing-model";
const RESTORE_FAILED = `Could not restore model ${MISSING}`;
const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const modelKey = (model?: { provider: string; id: string }) => model && `${model.provider}/${model.id}`;
const scopeIds = (scope?: ReadonlyArray<{ model: { provider: string; id: string } }>) =>
	scope?.map(scoped => modelKey(scoped.model));

const inlineModel = (id: string, reasoning = false) => ({
	id,
	name: id,
	reasoning,
	input: ["text" as const],
	cost: zeroCost,
	contextWindow: 128_000,
	maxTokens: 8192,
});

const cachedModel = (provider: string, id: string, baseUrl: string) =>
	buildModel({
		id,
		name: id,
		api: "openai-responses",
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: zeroCost,
		contextWindow: 128_000,
		maxTokens: 16_384,
	});

function sonnet() {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected bundled anthropic/claude-sonnet-4-5");
	return model;
}

/** Isolated settings with model roles assigned through `setModelRole`, in order. */
function withRoles(roles: Readonly<Record<string, string | undefined>>, values: Record<string, unknown> = {}) {
	const settings = Settings.isolated(values);
	for (const role in roles) {
		const selector = roles[role];
		if (selector) settings.setModelRole(role, selector);
	}
	return settings;
}

/** Hides ambient env credentials so only runtime keys count. */
function hideEnvAuth(authStorage: AuthStorage) {
	const source = authStorage.keys.source.bind(authStorage.keys);
	vi.spyOn(authStorage.keys, "source").mockImplementation((provider, options) => {
		const auth = source(provider, options);
		return auth?.kind === "env" ? undefined : auth;
	});
}

type UsageState = "healthy" | "reserve" | "depleted";
const usage = (state: UsageState, credentialId = 1) => ({
	state,
	accounts: [
		{
			credentialId,
			credentialType: "oauth" as const,
			state,
			...(state === "reserve" ? { remainingFraction: 0.05 } : {}),
		},
	],
});
const usageSettings = (policy: string, task?: string) =>
	withRoles(task ? { task } : {}, { "retry.usageAwareFallback": true, "retry.usageReservePolicy": policy });

describe("createAgentSession deferred model pattern resolution", () => {
	let tempDir: string;
	let fixtureDir: string;
	let fixtureAuthStorage: AuthStorage;
	let fixtureModelRegistry: ModelRegistry;
	const authStoragesToClose: AuthStorage[] = [];
	const sessions: AgentSession[] = [];

	beforeAll(() => {
		fixtureDir = path.join(os.tmpdir(), `pi-sdk-model-selection-fixture-${Snowflake.next()}`);
		fs.mkdirSync(fixtureDir, { recursive: true });
		fixtureAuthStorage = createInMemoryAuthStorage();
		fixtureModelRegistry = new ModelRegistry(fixtureAuthStorage, path.join(fixtureDir, "models.yml"));
	});

	beforeEach(() => {
		tempDir = path.join(os.tmpdir(), `pi-sdk-model-selection-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
	});

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		vi.restoreAllMocks();
		for (const authStorage of authStoragesToClose.splice(0)) authStorage.close();
		// Sessions without explicit settings run `Settings.init({ agentDir: tempDir })`, which
		// opens `<tempDir>/agent.db` process-wide; release it so Windows can delete tempDir.
		resetSettingsForTest();
		AgentStorage.close();
		if (tempDir && fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	afterAll(() => {
		fixtureAuthStorage.close();
		removeSyncWithRetries(fixtureDir);
	});

	const providerExtension: ExtensionFactory = pi => {
		pi.registerProvider("runtime-provider", {
			baseUrl: "https://runtime.example.com/v1",
			apiKey: "RUNTIME_KEY",
			api: "openai-completions",
			models: [inlineModel("runtime-model"), inlineModel("runtime-fallback-model", true)],
		});
	};

	const dynamicOnlyProviderConfig: ProviderConfigInput = {
		baseUrl: "https://runtime.example.com/v1",
		apiKey: "RUNTIME_KEY",
		api: "openai-completions",
		fetchDynamicModels: async () => [inlineModel("cached-runtime-model")],
	};

	const dynamicOnlyProviderExtension: ExtensionFactory = pi => {
		pi.registerProvider("runtime-provider", dynamicOnlyProviderConfig);
	};

	const modelsPath = () => path.join(tempDir, "models.yml");

	function auth(...keyedProviders: readonly string[]) {
		const authStorage = createInMemoryAuthStorage();
		authStoragesToClose.push(authStorage);
		for (const provider of keyedProviders) authStorage.keys.setRuntime(provider, "test-key");
		return authStorage;
	}

	function authed(
		keyedProviders: readonly string[] = [],
		registryOptions?: { settings?: Settings; fetch?: FetchImpl },
	) {
		const authStorage = auth(...keyedProviders);
		return { authStorage, modelRegistry: new ModelRegistry(authStorage, modelsPath(), registryOptions) };
	}

	/** Starts a bare session (disposed after the test); `base` sits under the bare defaults, `overrides` over them. */
	async function start(overrides: CreateAgentSessionOptions = {}, base: CreateAgentSessionOptions = {}) {
		const result = await createAgentSession({
			sessionManager: SessionManager.inMemory(),
			...base,
			...bareSessionOptions(),
			cwd: tempDir,
			agentDir: tempDir,
			extensions: [],
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
			...overrides,
		});
		sessions.push(result.session);
		return result;
	}

	// One empty registry is reused for model-only cases: a fresh AuthStorage runs the full
	// SQLite schema setup, and each session registers the same inline provider itself.
	const deferred = (modelPattern: string | string[], extra: CreateAgentSessionOptions = {}) =>
		start({
			authStorage: fixtureAuthStorage,
			modelRegistry: fixtureModelRegistry,
			extensions: [providerExtension],
			modelPattern,
			...extra,
		});

	function cliOptions(
		args: string[] | Args,
		modelRegistry: ModelRegistry,
		settings: Settings,
		scoped: ScopedModel[] = [],
	) {
		vi.spyOn(process, "exit").mockImplementation(code => {
			throw new Error(`buildSessionOptions unexpectedly exited with ${code}`);
		});
		const parsed = Array.isArray(args) ? parseArgs(args) : args;
		return buildCliSessionOptions(parsed, scoped, SessionManager.inMemory(), modelRegistry, settings);
	}

	const writeCache = (cacheId: string, models: Model<Api>[], staticModels?: Model<Api>[]) =>
		writeModelCache(cacheId, Date.now(), models, true, "", path.join(tempDir, "models.db"), staticModels);

	/** Writes models.yml with `openai-models-list` providers; the fetch serves one model per provider. */
	async function discoveryProviders(providers: Record<string, [baseUrl: string, modelId: string]>, write = true) {
		const calls: Record<string, number> = {};
		if (write) {
			const entries = Object.entries(providers).map(([name, [baseUrl]]) => [
				name,
				{ baseUrl, api: "openai-completions", auth: "none", discovery: { type: "openai-models-list" } },
			]);
			await Bun.write(modelsPath(), JSON.stringify({ providers: Object.fromEntries(entries) }));
		}
		const fetch: FetchImpl = async input => {
			for (const name in providers) {
				const [baseUrl, id] = providers[name];
				if (String(input) !== `${baseUrl}/v1/models`) continue;
				calls[name] = (calls[name] ?? 0) + 1;
				return Response.json({ data: [{ id, context_length: 65_536 }] });
			}
			throw new Error(`Unexpected URL: ${input}`);
		};
		return { fetch, calls };
	}

	/** A session file saving `models` as default-role changes (plus an optional smol change and user turn). */
	async function writeSession(models: string[], { smol, message = false }: { smol?: string; message?: boolean } = {}) {
		const file = path.join(tempDir, `saved-${Snowflake.next()}.jsonl`);
		const timestamp = "2026-06-01T00:00:00.000Z";
		const entries: object[] = [
			{ type: "session", version: 3, id: `saved-${Snowflake.next()}`, timestamp, cwd: tempDir },
		];
		let parentId: string | null = null;
		const append = (entry: Record<string, unknown>) => {
			const id = `entry-${entries.length}`;
			entries.push({ ...entry, id, parentId, timestamp });
			parentId = id;
		};
		for (const model of models) append({ type: "model_change", model, role: "default" });
		if (smol) append({ type: "model_change", model: smol, role: "smol" });
		if (message) {
			append({
				type: "message",
				message: { role: "user", content: "Remember ZEBRA-42.", timestamp: Date.parse(timestamp) },
			});
		}
		await Bun.write(file, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
		return file;
	}

	const openSaved = async (models: string[], options?: { smol?: string }) =>
		SessionManager.open(await writeSession(models, options), path.join(tempDir, "sessions"));

	const codexOverride =
		"providers:\n  openai-codex:\n    modelOverrides:\n      gpt-5.6-sol:\n        contextWindow: 123456\n";
	test.each([
		{ name: "resolves an explicit deferred pattern after extensions register", pattern: RUNTIME, model: RUNTIME },
		{ name: "resolves a deferred role alias", pattern: "@smol", roles: { smol: RUNTIME }, model: RUNTIME },
		{
			name: "resolves a deferred bare configured role name",
			pattern: "task",
			roles: { task: RUNTIME },
			model: RUNTIME,
		},
		{
			name: "reports an unresolved explicit pattern instead of falling back",
			pattern: MISSING,
			message: `Model "${MISSING}" not found`,
		},
		{
			name: "runs a subagent on its parent's model when its pattern matches nothing",
			pattern: MISSING,
			parent: RUNTIME,
			model: RUNTIME,
			message: `Model "${MISSING}" not found. Using parent model ${RUNTIME}`,
		},
		{
			name: "never resolves a disabled provider, even as the parent fallback",
			pattern: RUNTIME,
			parent: RUNTIME_FALLBACK,
			values: { disabledProviders: ["runtime-provider"] },
			message: `Model "${RUNTIME}" not found`,
		},
		{
			name: "uses the configured default fallback before an arbitrary authenticated model",
			keyed: ["runtime-provider"],
			roles: { default: `${MISSING}:low` },
			values: { "retry.modelFallback": true, "retry.fallbackChains": { default: [RUNTIME_FALLBACK] } },
			model: RUNTIME_FALLBACK,
			thinking: Effort.Low,
		},
		{
			name: "does not apply default role thinking override when modelPattern is explicit",
			pattern: RUNTIME_FALLBACK,
			roles: { smol: RUNTIME_FALLBACK, default: "@smol:high" },
			values: { defaultThinkingLevel: Effort.Low },
			model: RUNTIME_FALLBACK,
			thinking: Effort.Low,
		},
		{
			// The extension model has no explicit ladder; the inferred fallback tops out at xhigh.
			name: "clamps a max default thinking level to the model's ladder ceiling",
			pattern: RUNTIME_FALLBACK,
			values: { defaultThinkingLevel: "max" },
			model: RUNTIME_FALLBACK,
			thinking: Effort.XHigh,
		},
		{
			// Regression: the startup fallback picked the first anthropic model in catalog order.
			name: "prefers the provider default over catalog order in the startup fallback",
			keyed: ["anthropic"],
			values: { enabledModels: ["anthropic/*"] },
			model: `anthropic/${DEFAULT_MODEL_PER_PROVIDER.anthropic}`,
		},
		{
			// Regression: devin/swe-1-6 reasons without an effort ladder, so `high` must resolve away.
			name: "resolves the default thinking level against the startup fallback model",
			keyed: ["devin"],
			values: { enabledModels: ["devin/swe-1-6"], defaultThinkingLevel: Effort.High },
			model: "devin/swe-1-6",
			thinking: undefined,
		},
		{
			name: "caps premium Codex context before a new session starts",
			keyed: ["openai-codex"],
			pattern: "openai-codex/gpt-5.6-sol",
			values: { extendedContext: false },
			model: "openai-codex/gpt-5.6-sol",
			contextWindow: 272_000,
		},
		{
			name: "loads model overrides from the supplied agent directory",
			keyed: ["openai-codex"],
			pattern: "openai-codex/gpt-5.6-sol",
			values: { extendedContext: true },
			modelsYml: codexOverride,
			model: "openai-codex/gpt-5.6-sol",
			contextWindow: 123_456,
		},
		{
			name: "restores role model max selector from extension provider after startup resume",
			keyed: ["anthropic"],
			saved: SONNET,
			smol: `${RUNTIME_FALLBACK}:max`,
			model: RUNTIME_FALLBACK,
			thinking: Effort.XHigh,
		},
		{
			// The saved default lacks credentials; the last active role resolves only once extensions register.
			name: "restores extension role model when saved default cannot be restored before extensions load",
			keyed: ["anthropic"],
			saved: "anthropic/not-available",
			smol: RUNTIME,
			roles: { default: SONNET },
			model: RUNTIME,
		},
		{
			name: "names the provider's near ids when a deferred provider-qualified pattern stays unresolved",
			pattern: "runtime-provider/runtime-modl",
			messageParts: ['Model "runtime-provider/runtime-modl" not found', `Did you mean ${RUNTIME}`],
		},
		{
			name: "reports a deferred pattern with a thinking suffix whose base stays unresolved",
			pattern: "runtime-provider/runtime-modl:high",
			messageParts: ['Model "runtime-provider/runtime-modl:high" not found', `Did you mean ${RUNTIME}`],
		},
		{
			name: "uses auth fallback when a deferred subagent pattern resolves without working credentials",
			keyed: ["anthropic"],
			pattern: RUNTIME,
			parent: SONNET,
			anthropicAuthOnly: true,
			model: SONNET,
		},
	])("$name", async row => {
		const { pattern, parent, keyed = [], roles = {}, values, saved, smol, modelsYml, model, message } = row;
		if (modelsYml) await Bun.write(modelsPath(), modelsYml);
		const env = authed(keyed);
		if (row.anthropicAuthOnly) {
			vi.spyOn(env.modelRegistry, "getApiKey").mockImplementation(async requested =>
				requested.provider === "anthropic" ? "test-key" : undefined,
			);
		}
		const { session, modelFallbackMessage } = await start({
			...env,
			extensions: [providerExtension],
			settings: withRoles(roles, values),
			modelPattern: pattern,
			modelPatternParentFallback: parent,
			...(saved ? { sessionManager: await openSaved([saved], { smol }) } : {}),
		});
		expect(modelKey(session.model)).toBe(model);
		if (row.messageParts) for (const part of row.messageParts) expect(modelFallbackMessage).toContain(part);
		else expect(modelFallbackMessage).toBe(message);
		if ("thinking" in row) expect(session.thinkingLevel).toBe(row.thinking);
		if (row.contextWindow) expect(session.model?.contextWindow).toBe(row.contextWindow);
	});

	test("lets a child task spawn a model agent inherited from its parent", async () => {
		const bundledTask = getBundledAgent("task");
		if (!bundledTask) throw new Error("Expected bundled task agent");
		const modelAgent: AgentDefinition = { ...bundledTask, name: "m1", model: [RUNTIME] };
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [bundledTask], projectAgentsDir: null });
		const dispatched: executorModule.ExecutorOptions[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			dispatched.push(options);
			return {
				index: options.index,
				id: options.id,
				agent: options.agent.name,
				agentSource: options.agent.source,
				task: options.task,
				exitCode: 0,
				output: "done",
				stderr: "",
				truncated: false,
				durationMs: 1,
				tokens: 0,
				requests: 1,
			};
		});
		const { session } = await deferred(RUNTIME, {
			settings: Settings.isolated(),
			toolNames: ["task"],
			inheritedSessionAgents: [modelAgent],
		});
		const taskTool = session.getToolByName("task");
		if (!taskTool) throw new Error("Expected child task tool");
		await taskTool.execute("nested-model-agent-call", {
			agent: "m1",
			task: "Inspect the target with the tagged model.",
		});
		await session.asyncJobManager?.waitForAll();
		expect(dispatched[0]?.modelOverride).toEqual([RUNTIME]);
	});

	async function startPrewalk(
		prewalkInto: string | undefined,
		{
			model = RUNTIME,
			roles = {},
			extension = providerExtension,
			keyed = [],
			...extra
		}: {
			model?: string;
			roles?: Readonly<Record<string, string | undefined>>;
			extension?: ExtensionFactory;
			keyed?: readonly string[];
			hasUI?: boolean;
			onPrewalkWarning?: (warning: string) => void;
		} = {},
	) {
		const env = authed(keyed);
		const settings = withRoles(roles);
		const prewalk = prewalkInto ? ["--prewalk-into", prewalkInto] : ["--prewalk"];
		const cli = await cliOptions(["--model", model, ...prewalk], env.modelRegistry, settings);
		const { session } = await start({ ...env, settings, hasUI: false, extensions: [extension], ...extra }, cli);
		return session;
	}

	test.each([
		{ name: "an extension-registered target", into: `${RUNTIME_FALLBACK}:low`, model: RUNTIME, thinking: Effort.Low },
		{
			name: "the default smol role from an extension",
			roles: { smol: `${RUNTIME_FALLBACK}:low` },
			thinking: Effort.Low,
		},
		{
			name: "an earlier extension role target over a later bundled fallback",
			into: "@default",
			roles: { default: `${RUNTIME_FALLBACK}:low,${SONNET}` },
			keyed: ["anthropic"],
			thinking: Effort.Low,
		},
		{
			name: "a bundled fallback when the earlier extension target is absent",
			into: "@default",
			startup: "anthropic/claude-opus-4-5",
			roles: { default: `runtime-provider/missing,${SONNET}` },
			keyed: ["anthropic"],
			noExtension: true,
			model: "anthropic/claude-opus-4-5",
			target: SONNET,
		},
	])(
		"resolves the prewalk target to $name",
		async ({ into, startup, roles, keyed, noExtension, model, target, thinking }) => {
			const session = await startPrewalk(into, {
				model: startup,
				roles,
				keyed,
				extension: noExtension ? () => {} : undefined,
			});
			if (model) expect(modelKey(session.model)).toBe(model);
			expect(modelKey(session.getPrewalkState()?.target)).toBe(target ?? RUNTIME_FALLBACK);
			if (thinking) expect(session.getPrewalkState()?.thinkingLevel).toBe(thinking);
		},
	);

	test("fetches a mixed-case cold extension provider without probing unrelated providers", async () => {
		const unrelatedFetch = vi.fn(async () => []);
		const session = await startPrewalk("Runtime-Provider/cached-runtime-model", {
			model: SONNET,
			keyed: ["anthropic"],
			hasUI: true,
			extension: pi => {
				pi.registerProvider("runtime-provider", dynamicOnlyProviderConfig);
				pi.registerProvider("unrelated-provider", {
					...dynamicOnlyProviderConfig,
					fetchDynamicModels: unrelatedFetch,
				});
			},
		});
		expect(session.getPrewalkState()?.target.id).toBe("cached-runtime-model");
		expect(unrelatedFetch).not.toHaveBeenCalled();
	});

	test("warns and continues when an extension prewalk target never registers", async () => {
		const writes = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const warnings: string[] = [];
		const session = await startPrewalk(MISSING, { onPrewalkWarning: warning => warnings.push(warning) });
		expect(session.getPrewalkState()).toBeUndefined();
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain(MISSING);
		expect(writes).not.toHaveBeenCalled();
	});

	test("resolves explicit dynamic-only modelPattern from fresh runtime cache", async () => {
		const authStorage = auth();
		const primer = new ModelRegistry(authStorage, modelsPath());
		primer.registerProvider("runtime-provider", dynamicOnlyProviderConfig, "ext://runtime");
		await primer.refreshRuntimeProviders("online");
		const { session, modelFallbackMessage } = await start({
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, modelsPath()),
			extensions: [dynamicOnlyProviderExtension],
			modelPattern: "runtime-provider/cached-runtime-model",
		});
		expect(modelKey(session.model)).toBe("runtime-provider/cached-runtime-model");
		expect(modelFallbackMessage).toBeUndefined();
	});

	test("defers online runtime discovery until the UI starts it after first paint", async () => {
		const env = authed(["anthropic"]);
		let fetches = 0;
		const extension: ExtensionFactory = pi => {
			pi.registerProvider("deferred-runtime-provider", {
				...dynamicOnlyProviderConfig,
				fetchDynamicModels: async () => {
					fetches += 1;
					return [inlineModel("deferred-runtime-model")];
				},
			});
		};
		const result = await start({ ...env, model: sonnet(), extensions: [extension], hasUI: true });
		expect(fetches).toBe(0);
		expect(result.startBackgroundModelDiscovery).toBeDefined();
		await result.startBackgroundModelDiscovery?.();
		expect(fetches).toBe(1);
		expect(env.modelRegistry.find("deferred-runtime-provider", "deferred-runtime-model")).toBeDefined();
	});

	test("preserves an explicit model when a reused registry already finished discovery", async () => {
		const env = authed(["anthropic"]);
		env.modelRegistry.refreshInBackground("offline");
		await env.modelRegistry.awaitInitialBackgroundRefresh();
		const catalogModel = env.modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!catalogModel) throw new Error("missing bundled registry model");
		const model = buildModel({
			id: catalogModel.id,
			name: "Explicit Claude endpoint",
			api: catalogModel.api,
			provider: catalogModel.provider,
			baseUrl: "https://explicit-sdk-endpoint.example/v1",
			reasoning: catalogModel.reasoning,
			input: [...catalogModel.input],
			cost: catalogModel.cost,
			contextWindow: 321_000,
			maxTokens: 12_345,
		});
		const { session } = await start({ ...env, model });
		// Flush a reconciler armed against the already-settled refresh; an
		// incorrect explicit-model opt-in would replace the model here.
		await Promise.resolve();
		expect(session.model?.baseUrl).toBe("https://explicit-sdk-endpoint.example/v1");
		expect(session.model?.contextWindow).toBe(321_000);
		expect(session.model?.maxTokens).toBe(12_345);
	});

	test("hydrates credential-scoped model caches before fallback validation", async () => {
		const authStorage = auth("openai");
		const providers = [
			["opencode-go", "https://opencode.ai/zen/go/v1"],
			["opencode-zen", "https://opencode.ai/zen/v1"],
			["github-copilot", "https://api.githubcopilot.com"],
		] as const;
		for (const [provider, baseUrl] of providers) {
			const apiKey = `${provider}-test-key`;
			authStorage.keys.setRuntime(provider, apiKey);
			writeCache(resolveModelCacheProviderId(provider, { apiKey }), [
				cachedModel(provider, "discovered-only-model", baseUrl),
			]);
		}
		const { session } = await start({
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, modelsPath()),
			settings: Settings.isolated({
				"retry.fallbackChains": { default: providers.map(([provider]) => `${provider}/discovered-only-model`) },
			}),
			modelPattern: "openai/gpt-4o-mini",
		});
		expect(session.configWarnings.filter(warning => warning.includes("discovered-only-model"))).toEqual([]);
	});

	test("rehydrates credential-scoped caches after credentials change", async () => {
		const provider = "opencode-go";
		const { authStorage, modelRegistry } = authed();
		for (const [apiKey, id] of [
			["first-key", "first-credential-model"],
			["second-key", "second-credential-model"],
		]) {
			authStorage.keys.setRuntime(provider, apiKey);
			writeCache(resolveModelCacheProviderId(provider, { apiKey }), [
				cachedModel(provider, id, "https://opencode.ai/zen/go/v1"),
			]);
			await modelRegistry.hydrateCredentialScopedModelCaches();
			expect(modelRegistry.find(provider, id)).toBeDefined();
		}
	});

	test("advances past a disabled first selector to an enabled discovery-backed model", async () => {
		// The disabled model sits in the static catalog; matching it must not short-circuit the
		// deferred discovery refresh that makes the second selector reachable.
		const { fetch, calls } = await discoveryProviders({ gateway: ["http://127.0.0.1:9995", "dynamic-model"] });
		const { session, modelFallbackMessage } = await start({
			...authed([], { fetch }),
			settings: Settings.isolated({ disabledProviders: ["anthropic"] }),
			modelPattern: [SONNET, "gateway/dynamic-model"],
		});
		expect(calls.gateway).toBeGreaterThan(0);
		expect(modelKey(session.model)).toBe("gateway/dynamic-model");
		expect(modelFallbackMessage).toBeUndefined();
	});

	test.each([
		{
			// `low` differs from the model's default (`high`): the suffix must survive deferral.
			name: "a suffixed extension model",
			arg: `${RUNTIME_FALLBACK}:low`,
			model: RUNTIME_FALLBACK,
			thinking: Effort.Low,
		},
		{
			name: "a suffixed bare role",
			arg: "task:high",
			roles: { task: RUNTIME_FALLBACK },
			model: RUNTIME_FALLBACK,
			thinking: Effort.High,
		},
		{
			name: "a bare role chain whose first candidate an extension registers",
			arg: "task",
			roles: { task: `${RUNTIME},${SONNET}` },
			model: RUNTIME,
		},
		{
			name: "a bare role chain, preferring authenticated providers",
			arg: "task",
			roles: { task: `${MISSING},gpt-4o-mini` },
			values: { modelProviderOrder: ["aimlapi", "openai"] },
			keyed: "openai",
			noExtension: true,
			model: "openai/gpt-4o-mini",
		},
		{
			// `low` differs from the fallback model's default (`high`): the suffix is inherited.
			name: "a suffixed role whose primary is unavailable, via its fallback chain",
			arg: "slow:low",
			roles: { slow: MISSING },
			values: { "retry.fallbackChains": { slow: ["missing-provider/missing-fallback", RUNTIME_FALLBACK] } },
			keyed: "runtime-provider",
			model: RUNTIME_FALLBACK,
			thinking: Effort.Low,
		},
	])(
		"defers CLI --model resolution for $name",
		async ({ arg, roles, values, keyed, noExtension, model, thinking }) => {
			const env = authed(keyed ? [keyed] : []);
			const settings = withRoles(roles ?? {}, values);
			const cli = await cliOptions(["--model", arg], env.modelRegistry, settings);
			expect(cli.model).toBeUndefined();
			expect(cli.modelPattern).toBe(arg);
			const { session, modelFallbackMessage } = await start(
				{ ...env, settings, extensions: noExtension ? [] : [providerExtension] },
				cli,
			);
			expect(modelKey(session.model)).toBe(model);
			if (thinking) expect(session.thinkingLevel).toBe(thinking);
			expect(modelFallbackMessage).toBeUndefined();
		},
	);

	const OPUS = "anthropic/claude-opus-5-6";
	test("a return from a startup fallback starts at the model's remembered effort, a new session does not", async () => {
		const storage = await AgentStorage.open(path.join(tempDir, "efforts.db"));
		storage.rememberModelEffort(OPUS, Effort.High);
		const env = authed(["openai"]);
		hideEnvAuth(env.authStorage);
		const settings = withRoles(
			{ default: `${MISSING}:xhigh,${OPUS}` },
			{ "compaction.enabled": false, "retry.fallbackChains": { default: ["openai/gpt-5.5:low"] } },
		);
		settings.getStorage = () => storage;
		const { session } = await start({ ...env, settings });
		expect(modelKey(session.model)).toBe("openai/gpt-5.5");

		env.authStorage.keys.setRuntime("anthropic", "test-key");
		session.agent.streamFn = createMockModel({ responses: [{ content: ["ok"] }] }).stream;
		await session.prompt("Return");
		await session.waitForIdle();
		expect([modelKey(session.model), session.configuredThinkingLevel()]).toEqual([OPUS, Effort.High]);

		const { session: fresh } = await start({ ...env, settings });
		expect([modelKey(fresh.model), fresh.configuredThinkingLevel()]).toEqual([OPUS, Effort.Medium]);
	});

	test("a level picked again on a startup fallback holds on return and is remembered for the fallback only", async () => {
		const FALLBACK = "openai/gpt-5.5";
		const storage = await AgentStorage.open(path.join(tempDir, "efforts.db"));
		storage.rememberModelEffort(OPUS, Effort.High);
		const env = authed(["openai"]);
		hideEnvAuth(env.authStorage);
		const settings = withRoles(
			{ default: `${MISSING}:low,${OPUS}` },
			{ "compaction.enabled": false, "retry.fallbackChains": { default: [`${FALLBACK}:low`] } },
		);
		settings.getStorage = () => storage;
		const { session } = await start({ ...env, settings });
		expect([modelKey(session.model), session.configuredThinkingLevel()]).toEqual([FALLBACK, Effort.Low]);
		session.pickThinkingLevel(Effort.Low);

		env.authStorage.keys.setRuntime("anthropic", "test-key");
		session.agent.streamFn = createMockModel({ responses: [{ content: ["ok"] }] }).stream;
		await session.prompt("Return");
		await session.waitForIdle();

		expect([modelKey(session.model), session.configuredThinkingLevel()]).toEqual([OPUS, Effort.Low]);
		expect([storage.getModelEffort(FALLBACK), storage.getModelEffort(OPUS)]).toEqual([Effort.Low, Effort.High]);
	});

	const pick = (selector: string) => {
		const slash = selector.indexOf("/");
		return getBundledModel(selector.slice(0, slash), selector.slice(slash + 1)) as Model<Api>;
	};

	test.each([
		{
			name: "--thinking over the unavailable primary's suffix",
			primary: `${MISSING}:low`,
			chain: "openai/gpt-5.5",
			thinkingLevel: Effort.High,
			starts: Effort.High,
			carries: Effort.High,
		},
		{
			name: "the configured default over the fallback entry's suffix",
			primary: MISSING,
			chain: "openai/gpt-5.5:low",
			starts: Effort.Low,
			carries: Effort.High,
		},
		{
			name: "the primary's suffix over the fallback entry's",
			primary: `${MISSING}:xhigh`,
			chain: "openai/gpt-5.5:low",
			starts: Effort.Low,
			carries: Effort.XHigh,
		},
		{
			name: "the role's suffix over its fallback entry's for --model",
			primary: `${MISSING}:xhigh`,
			chain: "openai/gpt-5.5:low",
			modelPattern: "default",
			starts: Effort.Low,
			carries: Effort.XHigh,
		},
		{
			name: "the level of a list's first entry",
			primary: `${MISSING}:xhigh,${MISSING}-too:low`,
			chain: "openai/gpt-5.5:low",
			starts: Effort.Low,
			carries: Effort.XHigh,
		},
		{
			name: "the configured default over the fallback model's own default",
			primary: MISSING,
			chain: "zai/glm-5.3:low",
			starts: Effort.Low,
			carries: Effort.High,
		},
	])("a model switch after a startup fallback carries $name", async options => {
		const { primary, chain, thinkingLevel, modelPattern, starts, carries } = options;
		const { session } = await start({
			...authed(["openai", "anthropic", "zai"]),
			settings: withRoles(
				{ default: primary },
				{ "retry.fallbackChains": { default: [chain] }, defaultThinkingLevel: Effort.High },
			),
			thinkingLevel,
			modelPattern,
		});
		expect(modelKey(session.model)).toBe(chain.split(":")[0]);
		expect(session.configuredThinkingLevel()).toBe(starts);

		await session.setModelTemporary(pick(OPUS));
		expect(session.configuredThinkingLevel()).toBe(carries);
	});

	test.each([
		{ role: `${MISSING}:xhigh,${MISSING}-too:low`, key: `${MISSING}:xhigh` },
		{ role: "@slow", key: "missing-provider/*" },
	])("a startup fallback of default role $role walks its own chain, not the one keyed $key", async ({ role, key }) => {
		const { session } = await start({
			...authed(["openai", "anthropic"]),
			settings: withRoles(
				{ default: role, slow: `${MISSING}:xhigh` },
				{ "retry.fallbackChains": { [key]: [OPUS], default: ["openai/gpt-5.5:low"] } },
			),
		});
		expect([modelKey(session.model), session.configuredThinkingLevel(), session.requestedThinkingLevel()]).toEqual([
			"openai/gpt-5.5",
			Effort.Low,
			Effort.XHigh,
		]);
	});

	test.each([
		{ entry: `${OPUS}:medium`, returns: Effort.Medium, carries: Effort.Medium },
		// The level its model cannot run stays the request.
		{ entry: "anthropic/claude-sonnet-4-6:max", returns: Effort.High, carries: Effort.XHigh },
		// Without a level: the model's own default, as in a new session, or the configured `auto`.
		{ entry: OPUS, returns: Effort.Medium, carries: Effort.Medium },
		{ entry: OPUS, defaultLevel: "auto", returns: "auto", carries: "auto" },
		// A level from the launch or picked on the fallback wins over the entry's.
		{ entry: `${OPUS}:medium`, launch: Effort.High, starts: Effort.High, returns: Effort.High, carries: Effort.High },
		{ entry: `${OPUS}:medium`, picked: Effort.High, returns: Effort.High, carries: Effort.High },
		{ entry: OPUS, picked: Effort.High, returns: Effort.High, carries: Effort.High },
		// Also when it is the level the session already runs at and asks for.
		{ first: Effort.Low, entry: `${OPUS}:medium`, picked: Effort.Low, returns: Effort.Low, carries: Effort.Low },
	])(
		"returns from a startup fallback to listed entry $entry at $returns (launch $launch, picked $picked, default $defaultLevel)",
		async row => {
			const { first = Effort.XHigh, entry, defaultLevel = Effort.Low, launch, starts = Effort.Low } = row;
			const { picked, returns, carries } = row;
			const env = authed(["openai"]);
			hideEnvAuth(env.authStorage);
			const { session } = await start({
				...env,
				settings: withRoles(
					{ default: `${MISSING}:${first},${entry}` },
					{
						"compaction.enabled": false,
						"retry.fallbackChains": { default: ["openai/gpt-5.5:low"] },
						defaultThinkingLevel: defaultLevel,
					},
				),
				thinkingLevel: launch,
			});
			expect([modelKey(session.model), session.configuredThinkingLevel()]).toEqual(["openai/gpt-5.5", starts]);
			if (picked) session.pickThinkingLevel(picked);

			env.authStorage.keys.setRuntime("anthropic", "test-key");
			session.agent.streamFn = createMockModel({ responses: [{ content: ["ok"] }] }).stream;
			await session.prompt("Return");
			await session.waitForIdle();
			expect([modelKey(session.model), session.configuredThinkingLevel()]).toEqual([entry.split(":")[0], returns]);

			await session.setModelTemporary(pick("openai/gpt-5.5"));
			expect(session.configuredThinkingLevel()).toBe(carries);
		},
	);

	/** An environment signed in to openai only; `login` signs in to anthropic as another process would. */
	async function sharedLogins() {
		const dbPath = path.join(tempDir, "shared-auth.db");
		const authStorage = await AuthStorage.create(dbPath);
		authStoragesToClose.push(authStorage);
		authStorage.keys.setRuntime("openai", "test-key");
		hideEnvAuth(authStorage);
		const login = async () => {
			const other = await AuthStorage.create(dbPath);
			try {
				await other.credentials.set("anthropic", { type: "api_key", key: "test-key" });
			} finally {
				other.close();
			}
		};
		return { env: { authStorage, modelRegistry: new ModelRegistry(authStorage, modelsPath()) }, login };
	}

	test.each([
		{ names: "the role's level", role: `${OPUS}:high`, returns: Effort.High },
		{ names: "the scope entry's level", role: OPUS, scope: `${OPUS}:high`, returns: Effort.High },
		{
			names: "the scope entry's level over the role's",
			role: `${OPUS}:medium`,
			scope: `${OPUS}:high`,
			returns: Effort.High,
		},
		{ names: "the remembered effort when neither names one", role: OPUS, scope: OPUS, returns: Effort.Low },
		{
			names: "the role's level when the scope entry ends in :inherit",
			role: `${OPUS}:high`,
			scope: `${OPUS}:inherit`,
			returns: Effort.High,
		},
		{ names: "the remembered effort when the role ends in :inherit", role: `${OPUS}:inherit`, returns: Effort.Low },
	])("a return from a startup fallback uses $names when another process signed in", async row => {
		const { role, scope, returns } = row;
		const { env, login } = await sharedLogins();
		const storage = await AgentStorage.open(path.join(tempDir, "efforts.db"));
		storage.rememberModelEffort(OPUS, Effort.Low);
		const settings = withRoles(
			{ default: role },
			{
				"compaction.enabled": false,
				"retry.fallbackChains": { default: ["openai/gpt-5.5"] },
				...(scope ? { enabledModels: [scope, "openai/gpt-5.5:low"] } : {}),
			},
		);
		settings.getStorage = () => storage;
		const parsed = parseArgs([]);
		const scopedModels = await resolveScopedModels(parsed, env.modelRegistry, settings);
		const cli = await cliOptions(parsed, env.modelRegistry, settings, scopedModels);
		const { session } = await start({ ...env, settings }, cli);
		session.setScopedModelsRefresher(async () => {
			await rebuildScopedModels(session, parsed, env.modelRegistry, settings);
		});
		expect(modelKey(session.model)).toBe("openai/gpt-5.5");

		await login();
		session.agent.streamFn = createMockModel({ responses: [{ content: ["ok"] }] }).stream;
		await session.prompt("Return");
		await session.waitForIdle();
		expect([modelKey(session.model), session.configuredThinkingLevel()]).toEqual([OPUS, returns]);
	});

	test("a startup fallback whose catalog row changed still returns on the next prompt", async () => {
		const env = authed(["stencil"]);
		hideEnvAuth(env.authStorage);
		const registerStencil = (contextWindow: number) =>
			env.modelRegistry.registerProvider("stencil", {
				baseUrl: "https://pass.example.test/v1",
				apiKey: "test-key",
				api: "openai-completions",
				models: [{ ...inlineModel("vendor/chat"), contextWindow }],
			});
		registerStencil(128_000);
		const { session } = await start({
			...env,
			settings: withRoles(
				{ default: `${OPUS}:high` },
				{ "compaction.enabled": false, "retry.fallbackChains": { default: ["stencil/vendor/chat"] } },
			),
		});
		expect([modelKey(session.model), session.model?.contextWindow]).toEqual(["stencil/vendor/chat", 128_000]);

		// Another part of omp refreshes the registry: the session keeps the old row until its scope refresh.
		registerStencil(64_000);
		expect(session.model?.contextWindow).toBe(128_000);
		env.authStorage.keys.setRuntime("anthropic", "test-key");
		session.agent.streamFn = createMockModel({ responses: [{ content: ["ok"] }] }).stream;
		await session.prompt("Return");
		await session.waitForIdle();
		expect([modelKey(session.model), session.configuredThinkingLevel()]).toEqual([OPUS, Effort.High]);
	});

	test.each([undefined, "default"])(
		"a startup fallback reads the id of an unavailable model that ends in :max as no level (--model %s)",
		async modelPattern => {
			const env = authed(["openai", "anthropic"]);
			hideEnvAuth(env.authStorage);
			const literal = "nanogpt/nanogpt/coding-router:max";
			const { session } = await start({
				...env,
				settings: withRoles(
					{ default: literal },
					{
						"retry.fallbackChains": { default: ["openai/gpt-5.5:low"] },
						defaultThinkingLevel: Effort.High,
					},
				),
				modelPattern,
			});
			expect([modelKey(session.model), session.configuredThinkingLevel()]).toEqual(["openai/gpt-5.5", Effort.Low]);
			await session.setModelTemporary(pick(OPUS));
			expect(session.configuredThinkingLevel()).toBe(Effort.High);
		},
	);

	test.each([undefined, "default"])(
		"a model switch after a startup fallback carries the level of a role naming a bare id (--model %s)",
		async modelPattern => {
			const env = authed(["openai"]);
			hideEnvAuth(env.authStorage);
			const { session } = await start({
				...env,
				settings: withRoles(
					{ default: "claude-opus-5-6:xhigh" },
					{ "retry.fallbackChains": { default: ["openai/gpt-5.5:low"] } },
				),
				modelPattern,
			});
			expect([modelKey(session.model), session.configuredThinkingLevel()]).toEqual(["openai/gpt-5.5", Effort.Low]);

			env.authStorage.keys.setRuntime("anthropic", "test-key");
			await session.setModelTemporary(pick(OPUS));
			expect(session.configuredThinkingLevel()).toBe(Effort.XHigh);
		},
	);

	test.each([
		{ role: "claude-opus-5-6:xhigh", chain: "openai/gpt-5.5", starts: Effort.XHigh, returns: Effort.XHigh },
		{ role: "claude-opus-5-6:xhigh", chain: "openai/gpt-5.5:low", starts: Effort.Low, returns: Effort.XHigh },
		// Without a role level, the fallback model's own default decides only what the fallback runs at.
		{ role: "openai/gpt-5.5", chain: OPUS, starts: Effort.Medium, returns: Effort.XHigh },
		{ role: OPUS, chain: "zai/glm-5.3", starts: Effort.Max, returns: Effort.Medium },
		// The fallback cannot authenticate, so a subagent starts on its parent's model and level.
		{
			role: `${OPUS}:xhigh`,
			chain: "openai/gpt-5.5",
			parent: "anthropic/claude-sonnet-4-6:low",
			starts: Effort.Low,
			returns: Effort.XHigh,
		},
	])(
		"returns from a startup usage fallback to $role at $returns (chain $chain, starts at $starts)",
		async ({ role, chain, parent, starts, returns }) => {
			const env = authed(["openai", "anthropic", "zai"]);
			const primary = role.startsWith("openai/") ? "openai/gpt-5.5" : OPUS;
			let state: UsageState = "depleted";
			vi.spyOn(env.authStorage.health, "model").mockImplementation(async provider =>
				usage(primary.startsWith(`${provider}/`) ? state : "healthy"),
			);
			if (parent) {
				vi.spyOn(env.modelRegistry, "getApiKey").mockImplementation(async requested =>
					requested.provider === "anthropic" ? "test-key" : undefined,
				);
			}
			const { session } = await start({
				...env,
				settings: withRoles(
					{ task: role },
					{
						"compaction.enabled": false,
						"retry.usageAwareFallback": true,
						"retry.fallbackChains": { task: [chain] },
						defaultThinkingLevel: Effort.XHigh,
					},
				),
				modelPattern: "task",
				modelPatternParentFallback: parent,
				hasUI: false,
			});
			expect([modelKey(session.model), session.configuredThinkingLevel()]).toEqual([
				(parent ?? chain).split(":")[0],
				starts,
			]);

			state = "healthy";
			session.agent.streamFn = createMockModel({ responses: [{ content: ["ok"] }] }).stream;
			await session.prompt("Return");
			await session.waitForIdle();
			expect([modelKey(session.model), session.configuredThinkingLevel()]).toEqual([primary, returns]);
		},
	);

	test("a session given a running and a requested level runs at the first and carries the second", async () => {
		const { session } = await start({
			...authed(["anthropic"]),
			settings: Settings.isolated(),
			model: pick("anthropic/claude-sonnet-4-6"),
			thinkingLevel: Effort.High,
			requestedThinkingLevel: Effort.Max,
		});
		expect(session.configuredThinkingLevel()).toBe(Effort.High);

		await session.setModelTemporary(pick(OPUS));
		expect(session.configuredThinkingLevel()).toBe(Effort.Max);
	});

	test.each([
		{ first: "anthropic/claude-sonnet-4-6", asked: Effort.XHigh, starts: Effort.High },
		{ first: "openai/gpt-4o", asked: Effort.Max, starts: undefined },
	])("a session started on $first at $asked carries $asked to the next model", async ({ first, asked, starts }) => {
		const { session } = await start({
			...authed(["openai", "anthropic"]),
			settings: Settings.isolated(),
			model: pick(first),
			thinkingLevel: asked,
		});
		expect(session.configuredThinkingLevel()).toBe(starts);

		await session.setModelTemporary(pick(OPUS));
		expect(session.configuredThinkingLevel()).toBe(asked);
	});

	const ASTRA = "openai-codex/gpt-6.3-astra";

	test("persistent effort from --thinking ends on a launch model without it, also after /new", async () => {
		const flags = ["--model", "anthropic/claude-sonnet-4-6", "--thinking", "persistent"];
		const { session } = await launch(flags, { modelRoleStorage: "session" });
		session.modelRegistry.authStorage.keys.setRuntime("openai-codex", "test-key");
		const ran = session.configuredThinkingLevel();
		expect(ran).not.toBe(Effort.Persistent);
		await session.setModelTemporary(pick(ASTRA));
		expect(session.configuredThinkingLevel()).toBe(ran);

		expect(await session.newSession()).toBe(true);
		expect(modelKey(session.model)).toBe("anthropic/claude-sonnet-4-6");
		await session.setModelTemporary(pick(ASTRA));
		expect(session.configuredThinkingLevel()).toBe(ran);
	});

	test("persistent effort from a preset ends on a default model without it", async () => {
		const { session } = await launch([], {
			modelPreset: "deep",
			modelPresets: { deep: { modelRoles: { default: HIGH_ONLY }, defaultThinkingLevel: "persistent" } },
		});
		session.modelRegistry.authStorage.keys.setRuntime("openai-codex", "test-key");
		expect(modelKey(session.model)).toBe(HIGH_ONLY);
		await session.setModelTemporary(pick(ASTRA));
		expect(session.configuredThinkingLevel()).not.toBe(Effort.Persistent);
	});

	test.each(["startup", "switch"])("persistent effort ends when a %s resumes on a model without it", async via => {
		const env = authed(["anthropic", "openai-codex"]);
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
		const options = { ...env, settings: Settings.isolated() };
		await start({ ...options, sessionManager, model: pick(ASTRA), thinkingLevel: Effort.Persistent });
		await sessionManager.ensureOnDisk();
		await sessionManager.flush();
		const file = sessionManager.getSessionFile()!;

		const { session } = await start({
			...options,
			sessionManager:
				via === "startup"
					? await SessionManager.open(file, path.join(tempDir, "sessions"))
					: SessionManager.create(tempDir, path.join(tempDir, "sessions")),
			model: pick(HIGH_ONLY),
		});
		if (via === "switch") await session.switchSession(file, { keepModel: true });
		expect(modelKey(session.model)).toBe(HIGH_ONLY);
		await session.setModelTemporary(pick(ASTRA));
		expect(session.configuredThinkingLevel()).not.toBe(Effort.Persistent);
	});

	test.each([
		{ primary: ASTRA, ends: false },
		{ primary: "anthropic/claude-sonnet-4-6", ends: true },
	])("persistent effort from --thinking survives a startup fallback, ending on $primary: $ends", async row => {
		const { primary, ends } = row;
		const env = authed(["openai"]);
		hideEnvAuth(env.authStorage);
		const { session } = await start({
			...env,
			settings: withRoles(
				{ default: primary },
				{ "compaction.enabled": false, "retry.fallbackChains": { default: ["openai/gpt-5.5"] } },
			),
			thinkingLevel: Effort.Persistent,
		});
		expect(modelKey(session.model)).toBe("openai/gpt-5.5");

		env.authStorage.keys.setRuntime("anthropic", "test-key");
		env.authStorage.keys.setRuntime("openai-codex", "test-key");
		session.agent.streamFn = createMockModel({ responses: [{ content: ["ok"] }] }).stream;
		await session.prompt("Return");
		await session.waitForIdle();
		expect(modelKey(session.model)).toBe(primary);

		await session.setModelTemporary(pick(ASTRA));
		expect(session.configuredThinkingLevel() === Effort.Persistent).toBe(!ends);
	});

	test.each([
		{ first: OPUS, detour: "anthropic/claude-sonnet-4-6", resumed: Effort.High },
		// Startup itself lands on the shorter ladder.
		{ first: "anthropic/claude-sonnet-4-6", detour: undefined, resumed: Effort.High },
	])("a session from $first resumed after $detour carries the level asked for", async ({ first, detour, resumed }) => {
		const env = authed(["anthropic"]);
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
		const { session } = await start({
			...env,
			settings: Settings.isolated(),
			sessionManager,
			model: pick(first),
			thinkingLevel: Effort.Max,
		});
		if (detour) await session.setModelTemporary(pick(detour));
		await sessionManager.ensureOnDisk();
		await sessionManager.flush();

		const reopened = await SessionManager.open(sessionManager.getSessionFile()!, path.join(tempDir, "sessions"));
		const { session: next } = await start({ ...env, settings: Settings.isolated(), sessionManager: reopened });
		expect(modelKey(next.model)).toBe("anthropic/claude-sonnet-4-6");
		expect(next.configuredThinkingLevel()).toBe(resumed);

		await next.setModelTemporary(pick(OPUS));
		expect(next.configuredThinkingLevel()).toBe(Effort.Max);
	});

	test("uses a default fallback whose provider authenticates only through a cross-provider env alias", async () => {
		const fallback = `xai-oauth/${DEFAULT_MODEL_PER_PROVIDER["xai-oauth"]}`;
		const saved = { XAI_API_KEY: Bun.env.XAI_API_KEY, XAI_OAUTH_TOKEN: Bun.env.XAI_OAUTH_TOKEN };
		// XAI_API_KEY authenticates `xai-oauth` requests through an alias, but
		// default availability ignores that alias and offers `xai` instead.
		Bun.env.XAI_API_KEY = "xai-env-key";
		delete Bun.env.XAI_OAUTH_TOKEN;
		try {
			const { session, modelFallbackMessage } = await start({
				...authed(),
				settings: withRoles(
					{ default: MISSING },
					{ "retry.modelFallback": true, "retry.fallbackChains": { default: [fallback] } },
				),
			});
			expect(modelKey(session.model)).toBe(fallback);
			expect(modelFallbackMessage).toBeUndefined();
		} finally {
			for (const key in saved) {
				const value = saved[key as keyof typeof saved];
				if (value === undefined) delete Bun.env[key];
				else Bun.env[key] = value;
			}
		}
	});

	test.each([
		{ name: "remaining modelPattern array candidates", pattern: [RUNTIME, RUNTIME_FALLBACK] as string[] },
		{ name: "comma-delimited modelPattern candidates", pattern: `${RUNTIME},${RUNTIME_FALLBACK}` },
		{ name: "a bare role's chain", pattern: "task", roles: { task: `${RUNTIME},${RUNTIME_FALLBACK}` } },
		{
			name: "the inherited default chain for a singleton pattern",
			pattern: RUNTIME,
			roles: { default: RUNTIME_FALLBACK },
			values: { "retry.fallbackChains": { default: [RUNTIME_FALLBACK] } },
			inherited: [RUNTIME_FALLBACK] as string[],
		},
	])("installs a deferred subagent fallback chain from $name", async ({ pattern, roles = {}, values, inherited }) => {
		const role = "subagent:deferred";
		const { session, modelFallbackMessage } = await deferred(pattern, {
			settings: withRoles(roles, values),
			modelPatternFallbackRole: role,
			modelPatternDefaultFallbackChain: inherited,
		});
		expect(modelKey(session.model)).toBe(RUNTIME);
		expect(session.settings.getModelRole(role)).toBe(RUNTIME);
		expect(cfgRetryFallbackChains.get(session.settings)[role]).toEqual([RUNTIME_FALLBACK]);
		expect(modelFallbackMessage).toBeUndefined();
	});

	function mockUsage(primary: UsageState, others: UsageState = "healthy") {
		return vi
			.spyOn(fixtureAuthStorage.health, "model")
			.mockImplementation(async (_provider, options) =>
				options.modelId === "runtime-model" ? usage(primary) : usage(others, 2),
			);
	}

	test.each([
		["depleted", "runtime-model"],
		["reserve", "runtime-m"],
	] as const)("resolves the source selector when skipping a %s startup model", async (state, pattern) => {
		mockUsage(state);
		const { session, modelFallbackMessage } = await deferred("task", {
			settings: usageSettings("confirm", `${pattern},${RUNTIME_FALLBACK}`),
			modelPatternFallbackRole: "subagent:usage-aware",
			hasUI: false,
		});
		expect(modelKey(session.model)).toBe(RUNTIME_FALLBACK);
		expect(modelFallbackMessage).toContain(`${RUNTIME} -> ${RUNTIME_FALLBACK}`);
		expect(modelFallbackMessage).toMatch(/preflight/i);
		expect(modelFallbackMessage).toMatch(/no request.*source model/i);
		// A pattern list carries no chain back to the skipped model.
		expect(modelFallbackMessage).not.toMatch(/returns to it/);
	});

	test("returns to the resolved model when a role's bare selector was depleted at startup", async () => {
		mockUsage("depleted");
		const settings = withRoles(
			{ task: "runtime-model" },
			{ "retry.usageAwareFallback": true, "retry.fallbackChains": { task: [RUNTIME_FALLBACK] } },
		);
		const { session } = await deferred("task", { settings, hasUI: false });
		expect(modelKey(session.model)).toBe(RUNTIME_FALLBACK);
		expect(session.preferredModel).toEqual({ selector: RUNTIME, returns: true, resetsAt: undefined });
	});

	test("returns to a skipped role primary, with its own reset, after an earlier selector also ran out", async () => {
		const reset = Date.UTC(2100, 0, 1);
		mockUsage("depleted").mockImplementation(async (_provider, options) => {
			if (options.modelId === "runtime-fallback-model") return usage("healthy");
			const depleted = usage("depleted");
			const resetsAt = options.modelId === "runtime-model" ? reset : reset + 60_000;
			return { ...depleted, accounts: depleted.accounts.map(account => ({ ...account, resetsAt })) };
		});
		const settings = withRoles(
			{ task: RUNTIME },
			{ "retry.usageAwareFallback": true, "retry.fallbackChains": { task: [RUNTIME_FALLBACK] } },
		);
		const earlier: ExtensionFactory = pi => {
			pi.registerProvider("earlier", {
				baseUrl: "https://earlier.example.com/v1",
				apiKey: "RUNTIME_KEY",
				api: "openai-completions",
				models: [inlineModel("first")],
			});
		};
		const { session, modelFallbackMessage } = await deferred("earlier/first,task", {
			settings,
			hasUI: false,
			extensions: [providerExtension, earlier],
		});
		expect(modelKey(session.model)).toBe(RUNTIME_FALLBACK);
		expect(session.preferredModel).toEqual({ selector: RUNTIME, returns: true, resetsAt: reset });
		expect(modelFallbackMessage).toContain(`Fallback: ${RUNTIME} ->`);
	});

	test("rejects a depleted terminal fallback after startup skips the primary", async () => {
		const usageHealth = mockUsage("depleted", "depleted");
		const { session, modelFallbackMessage } = await deferred("task", {
			settings: usageSettings("confirm", `${RUNTIME},${RUNTIME_FALLBACK}`),
			modelPatternFallbackRole: "subagent:usage-aware-terminal",
			hasUI: false,
		});
		expect(usageHealth).toHaveBeenCalledTimes(2);
		expect(session.model).toBeUndefined();
		expect(modelFallbackMessage).toContain("not found");
	});

	test("defers ACP reserve fallback until prompt-time capabilities are configured", async () => {
		mockUsage("reserve");
		const { session } = await deferred("task", {
			settings: usageSettings("confirm", `${RUNTIME},${RUNTIME_FALLBACK}`),
			modelPatternFallbackRole: "subagent:usage-aware-acp",
			hasUI: false,
			deferUsageReserveConfirmation: true,
		});
		expect(modelKey(session.model)).toBe(RUNTIME);
	});

	test("enforces fail-closed reserve policy without requiring a fallback candidate", async () => {
		mockUsage("reserve");
		await expect(deferred(RUNTIME, { settings: usageSettings("fail-closed"), hasUI: false })).rejects.toThrow(
			"reserve policy is fail-closed",
		);
	});

	test("keeps an explicitly empty inherited chain empty for a deferred singleton sharing the default model", async () => {
		const role = "subagent:deferred-empty";
		const empty = { keys: [role], candidates: [] };
		const ownerSettings = () =>
			withRoles({ default: RUNTIME }, { "retry.fallbackChains": { default: [RUNTIME_FALLBACK] } });
		// Live chain lookup on the primary: the persisted role must win over `default`, which shares the model.
		const chainFor = (session: AgentSession) => {
			const recovery = new TurnRecovery({
				model: () => session.model,
				thinkingLevel: () => undefined,
				sessionManager: session.sessionManager,
				settings: session.settings,
				modelRegistry: session.modelRegistry,
				configWarnings: [],
			} as unknown as TurnRecoveryHost);
			const keys = recovery.retryFallbackChainKeys(RUNTIME);
			const candidates = keys.flatMap(key =>
				recovery.findRetryFallbackCandidates(key, RUNTIME).map(candidate => candidate.raw),
			);
			return { keys, candidates };
		};
		const sessionManager = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		const { session } = await deferred(RUNTIME, {
			settings: ownerSettings(),
			sessionManager,
			modelPatternFallbackRole: role,
			modelPatternDefaultFallbackChain: [],
		});
		expect(chainFor(session)).toEqual(empty);

		// A runtime fallback answers; resume must still restore the primary as the default.
		sessionManager.appendModelChange(RUNTIME_FALLBACK, EPHEMERAL_MODEL_CHANGE_ROLE, {
			fallback: { from: RUNTIME, trigger: "request-error" },
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "done" }],
			api: "openai-completions",
			provider: "runtime-provider",
			model: "runtime-fallback-model",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { ...zeroCost, total: 0 } },
			stopReason: "stop",
			timestamp: Date.now(),
		});
		const context = sessionManager.buildSessionContext();
		expect(getRestorableSessionModels(context.models, sessionManager.getLastModelChangeRole())).toEqual([RUNTIME]);

		// Switching back to the primary is temporary too; the role's empty chain must still own it.
		sessionManager.appendModelChange(RUNTIME, EPHEMERAL_MODEL_CHANGE_ROLE);
		expect(chainFor(session)).toEqual(empty);
		const retryFallback = getRetryFallbackRole(session.settings, role);
		if (!retryFallback) throw new Error("Expected the deferred role's retry fallback");
		sessions.splice(sessions.indexOf(session), 1);
		await session.dispose();

		// Cold revival reopens the transcript and reinstalls the persisted role before resuming.
		const reviveSettings = ownerSettings();
		installRetryFallbackRole(reviveSettings, role, retryFallback);
		const { session: revived } = await deferred(RUNTIME, {
			settings: reviveSettings,
			sessionManager: await SessionManager.open(sessionFile, undefined, undefined, { throwIfMissing: true }),
		});
		expect(modelKey(revived.model)).toBe(RUNTIME);
		expect(chainFor(revived)).toEqual(empty);
	});

	test.each(["pending", "failed"])(
		"selects the settings default model without waiting for %s usage prefetch or validating auth",
		async prefetchState => {
			const defaultModel = sonnet();
			const env = authed(["anthropic"]);
			const getApiKey = vi
				.spyOn(env.modelRegistry, "getApiKey")
				.mockRejectedValue(new Error("settings default model should not validate auth during startup"));
			const prefetch = vi
				.spyOn(env.authStorage.keys, "prefetchUsage")
				.mockImplementation(() =>
					prefetchState === "pending"
						? Promise.withResolvers<void>().promise
						: Promise.reject(new Error("Usage prefetch unavailable")),
				);
			const { session } = await start({ ...env, settings: withRoles({ default: SONNET }) });
			expect(modelKey(session.model)).toBe(SONNET);
			expect(getApiKey).not.toHaveBeenCalled();
			expect(prefetch).toHaveBeenCalledWith("anthropic", session.sessionId, {
				baseUrl: defaultModel.baseUrl,
				modelId: defaultModel.id,
				accountIds: undefined,
			});
		},
	);

	test.each(["no native judge", "cached-only native judge"] as const)(
		"publishes the first interactive auto-find roster with %s",
		async fixture => {
			const cachedJudge = fixture === "cached-only native judge";
			const authStorage = auth();
			hideEnvAuth(authStorage);
			authStorage.keys.setRuntime("anthropic", "fixture-chat-key");
			const judgeId = "cached-startup-judge";
			const settings = Settings.isolated({
				"find.enabled": "auto",
				modelRoles: cachedJudge ? { judge: `opencode-go/${judgeId}` } : {},
			});
			if (cachedJudge) {
				const bundledJudge = getBundledModel("opencode-go", "jev-1.13-free");
				if (!bundledJudge) throw new Error("Expected a native judge cache reference");
				const apiKey = "fixture-judge-key";
				authStorage.keys.setRuntime("opencode-go", apiKey);
				writeCache(
					resolveModelCacheProviderId("opencode-go", { apiKey }),
					[{ ...bundledJudge, id: judgeId }],
					[bundledJudge],
				);
			}
			const modelRegistry = new ModelRegistry(authStorage, modelsPath(), { settings });
			expect(modelRegistry.find("opencode-go", judgeId)).toBeUndefined();
			const eventBus = new EventBus();
			const preloadedExtensions = await loadSessionExtensions(
				{ disableExtensionDiscovery: true },
				tempDir,
				settings,
				eventBus,
			);
			const hydrate = modelRegistry.createStartupModelCacheHydrator();
			let offlineReadsFinished = false;
			const { session, hydrateDeferredModelCaches } = await start({
				authStorage,
				modelRegistry,
				settings,
				model: sonnet(),
				eventBus,
				preloadedExtensions,
				hasUI: true,
				deferStartupModelCacheHydration: true,
				deferRetryFallbackValidation: true,
				hydrateStartupModelCaches: async providers => {
					await hydrate(providers);
					if (!providers) offlineReadsFinished = true;
				},
				toolNames: ["grep", "find"],
			});
			expect(session.getEnabledToolNames().includes("find")).toBe(cachedJudge);
			expect(session.getFindHintVisible()).toBe(cachedJudge);
			expect(offlineReadsFinished).toBe(cachedJudge);
			if (cachedJudge) {
				expect(modelRegistry.find("opencode-go", judgeId)?.api).toBe("typesafe");
				expect(hydrateDeferredModelCaches).toBeUndefined();
			} else {
				if (!hydrateDeferredModelCaches) throw new Error("Expected the host's offline catalog callback");
				await hydrateDeferredModelCaches();
				expect(offlineReadsFinished).toBe(true);
				expect(session.getFindHintVisible()).toBe(false);
			}
		},
	);

	test.each([
		"thinking",
		"routing",
		"unrelated available roster",
		"literal shadow",
		"standard cache shadow",
		"disabled shadow",
	] as const)("preserves default model precedence at startup with %s", async selection => {
		const authStorage = auth();
		hideEnvAuth(authStorage);
		const provider = `startup-${selection.replaceAll(" ", "-")}`;
		const id = "reasoner";
		const aliasTarget = "startup-alias-target";
		const routes = selection === "routing" || selection === "literal shadow";
		const literal =
			selection === "literal shadow" || selection === "standard cache shadow" || selection === "disabled shadow";
		if (selection === "unrelated available roster") authStorage.keys.setRuntime("openrouter", "test-key");
		const selector = `${provider}/${id}${routes ? "@test-upstream" : ""}:high`;
		const model = { id, name: "Startup Reasoner", reasoning: true, contextWindow: 128_000, maxTokens: 16_384 };
		await Bun.write(
			modelsPath(),
			JSON.stringify({
				providers: {
					[provider]: {
						baseUrl: `http://127.0.0.1:8998${routes ? "/openrouter.ai" : ""}/v1`,
						api: "openai-completions",
						auth: "none",
						models: [model, { ...model, id: aliasTarget }],
					},
				},
			}),
		);
		const settings = Settings.isolated({
			disabledProviders: selection === "disabled shadow" ? ["opencode-go"] : [],
			modelRoles: { default: `@startupTest, ${provider}/${aliasTarget}`, startupTest: selector },
		});
		if (literal || selection === "thinking") {
			// A cached unkeyed roster by itself is not a competing model.
			const cacheProvider = selection === "standard cache shadow" ? "openai" : literal ? "opencode-go" : "cursor";
			const apiKey = literal ? "test-key" : undefined;
			if (apiKey) authStorage.keys.setRuntime(cacheProvider, apiKey);
			const cached = buildModel({
				...model,
				id: literal ? selector : "unrelated-public-model",
				provider: cacheProvider,
				api: literal ? "openai-responses" : "cursor-agent",
				baseUrl: literal ? "https://opencode.ai/zen/go/v1" : "https://api2.cursor.sh",
				input: ["text"],
				cost: zeroCost,
			});
			writeCache(
				selection === "standard cache shadow"
					? cacheProvider
					: resolveModelCacheProviderId(cacheProvider, { apiKey }),
				[cached],
			);
		}
		const modelRegistry = new ModelRegistry(authStorage, modelsPath(), { settings });
		const hydrate = modelRegistry.createStartupModelCacheHydrator();
		const broad = vi.spyOn(modelRegistry, "getAvailable");
		let broadReadsAtSelection: number | undefined;
		const events: string[] = [];
		vi.spyOn(authStorage.keys, "prefetchUsage").mockImplementation(async () => {
			broadReadsAtSelection ??= broad.mock.calls.length;
			events.push("selected");
		});
		const { session } = await start({
			authStorage,
			modelRegistry,
			settings,
			hydrateStartupModelCaches: providers => {
				if (!providers) events.push("hydrate-all");
				return hydrate(providers);
			},
		});
		if (selection === "literal shadow" || selection === "standard cache shadow") {
			expect(session.model?.provider).toBe(selection === "standard cache shadow" ? "openai" : "opencode-go");
			expect(session.model?.id).toBe(selector);
			expect(events[0]).toBe("hydrate-all");
		} else {
			expect(session.model && formatModelStringWithRouting(session.model)).toBe(
				`${provider}/${id}${routes ? "@test-upstream" : ""}`,
			);
			expect(session.configuredThinkingLevel()).toBe(Effort.High);
			expect(events[0]).toBe(selection === "unrelated available roster" ? "hydrate-all" : "selected");
			if (selection === "unrelated available roster") expect(broadReadsAtSelection).toBe(0);
		}
	});

	test.each(["default role", "discovered default role", "default retry chain"] as const)(
		"honors enabledModels pins when selecting from the %s",
		async source => {
			const discovery = source === "discovered default role";
			const retry = source === "default retry chain";
			const id = discovery ? "test/sdk-discovered-routing" : "z-ai/glm-4.7";
			const selectors = [`openrouter/${id}@sambanova`, `openrouter/${id}@cerebras`];
			const { fetch, calls } = await discoveryProviders({ openrouter: ["http://127.0.0.1:9995", id] }, discovery);
			const { session, modelFallbackMessage } = await start({
				...authed(["openrouter"], { fetch }),
				settings: Settings.isolated({
					enabledModels: [selectors[1]],
					modelRoles: { default: retry ? MISSING : selectors.join(",") },
					"retry.modelFallback": retry,
					"retry.fallbackChains": retry ? { default: selectors } : {},
				}),
			});
			if (discovery) expect(calls.openrouter).toBeGreaterThan(0);
			expect(session.model && formatModelStringWithRouting(session.model)).toBe(selectors[1]);
			expect(modelFallbackMessage).toBeUndefined();
		},
	);

	test.each([
		// Not in the catalog at all.
		["anthropic/claude-sonnet-9-9", "not found"],
		// In the catalog, but its provider has no credentials here.
		["google/gemini-2.5-pro", "is unavailable (no credentials, or not in enabledModels)"],
	] as const)(
		"names a configured default %s that does not resolve instead of switching silently",
		async (configured, reason) => {
			const { session, modelFallbackMessage } = await start({
				...authed(["anthropic"]),
				settings: withRoles({ default: configured }),
			});
			expect(session.model).toBeDefined();
			expect(modelFallbackMessage).toContain(`Default model ${configured} ${reason}`);
			expect(modelFallbackMessage).toContain(`${modelKey(session.model)}`);
		},
	);

	test("refreshes cached llama.cpp vision metadata for the startup default model", async () => {
		writeCache("llama.cpp", [cachedModel("llama.cpp", "vision-model", "http://127.0.0.1:8080")]);
		const fetch: FetchImpl = async input => {
			const url = String(input);
			if (url === "http://127.0.0.1:8080/models") {
				return Response.json({ data: [{ id: "vision-model", object: "model", meta: { n_ctx: 239104 } }] });
			}
			if (url === "http://127.0.0.1:8080/props") {
				return Response.json({
					default_generation_settings: { n_ctx: 239104, params: { max_tokens: -1, n_predict: -1 } },
					modalities: { vision: true },
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};
		const env = authed([], { fetch });
		expect(env.modelRegistry.find("llama.cpp", "vision-model")?.input).toEqual(["text"]);
		const { session } = await start({ ...env, settings: withRoles({ default: "llama.cpp/vision-model" }) });
		expect(session.model?.input).toEqual(["text", "image"]);
		expect(env.modelRegistry.find("llama.cpp", "vision-model")?.input).toEqual(["text", "image"]);
	});

	test("restores the saved session model without resolving auth over the network", async () => {
		// Regression: restore probed saved-model candidates with async `getApiKey`, which refreshes
		// OAuth tokens via the broker and hung resume ~10s when it was unreachable. Selection must use
		// the synchronous `hasConfiguredAuth` probe; a rejecting getApiKey stands in for the broker.
		const env = authed(["anthropic"]);
		const getApiKey = vi
			.spyOn(env.modelRegistry, "getApiKey")
			.mockRejectedValue(new Error("startup model restore must not resolve auth over the network"));
		const { session } = await start({
			...env,
			sessionManager: await openSaved([SONNET]),
			settings: Settings.isolated({ modelRoles: { default: `${SONNET}:high` } }),
		});
		expect(modelKey(session.model)).toBe(SONNET);
		expect(session.configuredThinkingLevel()).toBe(Effort.High);
		expect(getApiKey).not.toHaveBeenCalled();
	});

	test.each(["resume", "provider default", "raw default selector"] as const)(
		"hydrates a cached-only model for %s",
		async selection => {
			const provider = "opencode-go";
			const apiKey = "cached-startup-key";
			const id = selection === "raw default selector" ? "retired-vendor/cache-only-default" : "cache-only-model";
			const authStorage = auth();
			authStorage.keys.setRuntime(provider, apiKey);
			writeCache(resolveModelCacheProviderId(provider, { apiKey }), [
				cachedModel(provider, id, "https://opencode.ai/zen/go/v1"),
			]);
			const selector = selection === "raw default selector" ? id : `${provider}/${id}`;
			const settings = Settings.isolated(selection === "resume" ? {} : { modelRoles: { default: selector } });
			const modelRegistry = new ModelRegistry(authStorage, modelsPath(), { settings });
			expect(modelRegistry.find(provider, id)).toBeUndefined();
			const sessionManager = SessionManager.inMemory();
			if (selection === "resume") sessionManager.appendModelChange(selector);
			const { session, modelFallbackMessage } = await start({
				authStorage,
				modelRegistry,
				settings,
				sessionManager,
			});
			expect(modelKey(session.model)).toBe(`${provider}/${id}`);
			expect(modelFallbackMessage).toBeUndefined();
		},
	);

	/** A transcript saved on an unavailable model, with the settings default available. */
	function resumeOptions() {
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendModelChange(MISSING);
		return {
			...authed(["anthropic"]),
			sessionManager,
			settings: Settings.isolated({ modelRoles: { default: SONNET } }),
		};
	}

	/** Hosts that must not silently replace an unavailable saved model. */
	const strictHosts: Array<[string, () => CreateAgentSessionOptions]> = [
		["headless", () => ({})],
		["tool-UI-only", () => ({ hasUI: true, allowSessionModelFallback: false })],
		[
			"retry-fallback-disabled UI",
			() => ({
				hasUI: true,
				settings: Settings.isolated({ modelRoles: { default: SONNET }, retry: { modelFallback: false } }),
			}),
		],
	];

	test.each([...strictHosts, ["headless (no settings default)", () => ({ settings: Settings.isolated() })]] as Array<
		[string, () => CreateAgentSessionOptions]
	>)("rejects a %s resume instead of substituting another model", async (_host, host) => {
		await expect(start({ ...resumeOptions(), ...host() })).rejects.toThrow(RESTORE_FAILED);
	});

	test.each([
		{
			name: "keeps the fallback warning and settings default for interactive resume",
			hasUI: true,
			parts: [RESTORE_FAILED],
		},
		{
			name: "keeps the restore failure when the settings default is also stale on interactive resume",
			hasUI: true,
			staleDefault: true,
			parts: [RESTORE_FAILED, "Default model anthropic/claude-sonnet-9-9 not found"],
		},
		{ name: "honors an explicit model instead of the unavailable saved model", explicitModel: true },
		{ name: "honors an explicit modelPattern instead of the unavailable saved model", modelPattern: SONNET },
	])("$name", async ({ hasUI, staleDefault, parts, explicitModel, modelPattern }) => {
		const { session, modelFallbackMessage } = await start({
			...resumeOptions(),
			hasUI,
			modelPattern,
			...(explicitModel ? { model: sonnet() } : {}),
			...(staleDefault
				? { settings: Settings.isolated({ modelRoles: { default: "anthropic/claude-sonnet-9-9" } }) }
				: {}),
		});
		if (staleDefault) expect(session.model).toBeDefined();
		else expect(modelKey(session.model)).toBe(SONNET);
		if (parts) for (const part of parts) expect(modelFallbackMessage).toContain(part);
		else expect(modelFallbackMessage).toBeUndefined();
	});

	test.each([
		{ name: "drops the level a retry-fallback hop applied", userPick: undefined, expected: Effort.High },
		{ name: "keeps a level the user picked during the fallback", userPick: Effort.Low, expected: Effort.Low },
	])("resumes the primary after a retry fallback and $name", async ({ userPick, expected }) => {
		const transcript = () => {
			const sessionManager = SessionManager.inMemory();
			sessionManager.appendModelChange(SONNET);
			sessionManager.appendThinkingLevelChange(Effort.High);
			// A `:xhigh` chain entry: the hop records the fallback model, then the entry's level.
			sessionManager.appendModelChange("openai-codex/gpt-5.6-sol", EPHEMERAL_MODEL_CHANGE_ROLE, {
				fallback: { from: SONNET, trigger: "request-error" },
			});
			sessionManager.appendThinkingLevelChange(Effort.XHigh, Effort.XHigh);
			if (userPick) sessionManager.appendThinkingLevelChange(userPick, userPick);
			sessionManager.appendMessage({ role: "user", content: "continue", timestamp: Date.now() });
			return sessionManager;
		};
		// Bare resume, and a subagent revival that re-supplies its role selector.
		for (const modelPattern of [undefined, `${SONNET}:high`]) {
			const { session } = await start({
				...resumeOptions(),
				sessionManager: transcript(),
				settings: Settings.isolated({ modelRoles: { default: `${SONNET}:high` } }),
				...(modelPattern ? { modelPattern } : {}),
			});
			expect(modelKey(session.model)).toBe(SONNET);
			expect(session.configuredThinkingLevel()).toBe(expected);
		}
	});

	test("restores an extension-discovered session model before rejecting headless resume", async () => {
		const options = resumeOptions();
		options.sessionManager.appendModelChange("runtime-provider/cached-runtime-model");
		const discoveryStarted = Promise.withResolvers<void>();
		const finishDiscovery = Promise.withResolvers<void>();
		const extension: ExtensionFactory = pi => {
			pi.registerProvider("runtime-provider", {
				...dynamicOnlyProviderConfig,
				fetchDynamicModels: async context => {
					discoveryStarted.resolve();
					await finishDiscovery.promise;
					return dynamicOnlyProviderConfig.fetchDynamicModels!(context);
				},
			});
		};
		const startup = start({ ...options, extensions: [extension] });
		await discoveryStarted.promise;
		finishDiscovery.resolve();
		const { session, modelFallbackMessage } = await startup;
		expect(modelKey(session.model)).toBe("runtime-provider/cached-runtime-model");
		expect(modelFallbackMessage).toBeUndefined();
	});

	/** A fresh persisted session on the settings default, ready to switch at runtime. */
	const switchOptions = () => ({
		...resumeOptions(),
		sessionManager: SessionManager.create(tempDir, path.join(tempDir, "sessions")),
	});
	const unavailableTarget = () => writeSession([MISSING], { message: true });

	test.each(strictHosts)(
		"keeps a %s session when switching to one whose saved model is unavailable",
		async (_host, host) => {
			const { session } = await start({ ...switchOptions(), ...host() });
			const previousFile = session.sessionFile;
			await expect(session.switchSession(await unavailableTarget())).rejects.toThrow(RESTORE_FAILED);
			expect(session.sessionFile).toBe(previousFile);
			expect(session.messages).toEqual([]);
			expect(session.model?.id).toBe("claude-sonnet-4-5");
		},
	);

	test("switches a UI session to an unavailable saved model with a restore warning", async () => {
		const { session } = await start({ ...switchOptions(), hasUI: true });
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push(`${event.level}: ${event.message}`);
		});
		const target = await unavailableTarget();
		await expect(session.switchSession(target)).resolves.toBe(true);
		expect(session.sessionFile).toBe(target);
		expect(session.model?.id).toBe("claude-sonnet-4-5");
		const warning = `${RESTORE_FAILED}. Using ${SONNET}`;
		expect(notices).toEqual([`warning: ${warning}`]);

		// A host that re-renders after switching takes the warning itself.
		const reported: string[] = [];
		await session.switchSession(await unavailableTarget(), { onModelFallback: message => reported.push(message) });
		expect(reported).toEqual([warning]);
		expect(notices).toHaveLength(1);

		// With no available replacement, session storage must not reuse or advertise the outgoing model.
		cfgModelRoleStorage.override(session.settings, "session");
		cfgEnabledModels.override(session.settings, [MISSING]);
		await session.switchSession(await unavailableTarget(), { onModelFallback: message => reported.push(message) });
		expect(session.model).toBeUndefined();
		expect(reported).toEqual([warning, RESTORE_FAILED]);
	});

	test("restores an extension-discovered model when switching before discovery ran", async () => {
		// UI startup defers runtime discovery until after the first paint, so
		// `/resume` can run before the provider's models exist in the registry.
		const { session } = await start({ ...switchOptions(), hasUI: true, extensions: [dynamicOnlyProviderExtension] });
		const target = await writeSession(["runtime-provider/cached-runtime-model"], { message: true });
		await expect(session.switchSession(target)).resolves.toBe(true);
		expect(modelKey(session.model)).toBe("runtime-provider/cached-runtime-model");
	});

	test("binds an explicit switch model and restores it on the next switch", async () => {
		const { session } = await start(switchOptions());
		const settingsDefault = session.modelRegistry.find("anthropic", "claude-sonnet-4-5");
		const explicit = session.modelRegistry.find("anthropic", "claude-sonnet-4-6");
		if (!settingsDefault || !explicit) throw new Error("Expected bundled anthropic Sonnet models");
		const target = await unavailableTarget();
		await expect(session.switchSession(target, { model: explicit })).resolves.toBe(true);
		expect(session.model?.id).toBe("claude-sonnet-4-6");

		// The target recorded the explicit model, so a later switch restores it.
		await session.newSession();
		await session.setModel(settingsDefault);
		await expect(session.switchSession(target)).resolves.toBe(true);
		expect(session.model?.id).toBe("claude-sonnet-4-6");
	});

	test("keeps the current model for a replica switch that mirrors another host's model", async () => {
		const { session } = await start(switchOptions());
		const target = await unavailableTarget();
		await expect(session.switchSession(target, { keepModel: true })).resolves.toBe(true);
		expect(session.sessionFile).toBe(target);
		expect(session.model?.id).toBe("claude-sonnet-4-5");
	});

	test("restores a discovery-backed session model instead of falling back to the default role", async () => {
		// Regression: `omp --resume` probed saved models only against the static+cached catalog, so a
		// not-yet-fetched discovery provider's model silently downgraded to modelRoles.default. The
		// unrelated discovery provider must never be fetched by the scoped resume refresh.
		const { fetch, calls } = await discoveryProviders({
			gateway: ["http://127.0.0.1:9994", "dynamic-model"],
			"other-gateway": ["http://127.0.0.1:9993", "other-model"],
		});
		const { session } = await start({
			...authed(["anthropic"], { fetch }),
			sessionManager: await openSaved(["gateway/dynamic-model"]),
			settings: Settings.isolated({ modelRoles: { default: SONNET } }),
		});
		expect(calls.gateway).toBeGreaterThan(0);
		expect(calls["other-gateway"]).toBeUndefined();
		expect(modelKey(session.model)).toBe("gateway/dynamic-model");
	});

	test("keeps the default-model fallback inside path-scoped enabledModels", async () => {
		const agentDir = path.join(tempDir, "agent");
		const privatePath = path.join(tempDir, "private");
		const cwd = path.join(privatePath, "sub");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });
		await Bun.write(
			path.join(agentDir, "config.yml"),
			YAML.stringify({
				enabledModels: [{ path: privatePath, models: ["openai-codex"] }],
				disabledProviders: [{ path: privatePath, providers: ["github-copilot"] }],
				modelRoles: { default: "github-copilot/gpt-5.5" },
			}),
		);
		const settings = await Settings.init({ cwd, agentDir });
		expect(cfgEnabledModels.get(settings)).toEqual(["openai-codex"]);
		expect(cfgDisabledProviders.get(settings)).toEqual(["github-copilot"]);

		// Only anthropic has credentials, and the path allows only openai-codex: nothing is usable.
		const { session, modelFallbackMessage } = await start({
			...authed(["anthropic"]),
			cwd,
			agentDir,
			settings,
			workspaceTree: { rootPath: cwd, rendered: ".\n", truncated: false, totalLines: 1, agentsMdFiles: [] },
		});
		expect(session.model).toBeUndefined();
		expect(modelFallbackMessage).toBeDefined();
	});

	test("a subagent with its own compaction override does not inherit a model's compaction-point opt-in", async () => {
		const root = Settings.isolated({
			extendedContext: false,
			"compaction.modelThresholds": { "openai/gpt-5.6-terra": 400_000 },
		});
		const env = authed(["openai"], { settings: root });
		const child = executorModule.createSubagentSettings(
			root,
			executorModule.compactionThresholdSettings({ thresholdPercent: 80, thresholdTokens: -1 }),
		);
		const open = async (settings: Settings) =>
			(await start({ ...env, settings, modelPattern: "openai/gpt-5.6-terra" })).session;
		const parent = await open(root);
		const subagent = await open(child);
		expect(parent.model?.contextWindow).toBe(1_050_000);
		expect(subagent.model?.contextWindow).toBe(272_000);
		// Re-selecting the shared catalog row keeps the subagent on its own tier.
		const row = env.modelRegistry.find("openai", "gpt-5.6-terra");
		if (!row) throw new Error("Expected bundled gpt-5.6-terra");
		await subagent.setModel(row, "default", { persist: false });
		expect(subagent.model?.contextWindow).toBe(272_000);
	});

	test("a compaction point edit switches the bound window before the next prompt can start", async () => {
		const settings = Settings.isolated();
		const { session } = await start({ authStorage: auth("openai"), settings, modelPattern: "openai/gpt-5.6-terra" });
		expect(session.model?.contextWindow).toBe(272_000);
		// Setting listeners run one microtask after the write; no catalog rebuild
		// may be awaited before the bound row carries the new tier.
		cfgCompactionModelThresholds.set(settings, { "openai/gpt-5.6-terra": 400_000 });
		await Promise.resolve();
		expect(session.model?.contextWindow).toBe(1_050_000);
		cfgCompactionModelThresholdsEnabled.set(settings, false);
		await Promise.resolve();
		expect(session.model?.contextWindow).toBe(272_000);
	});

	test("resolves the default role to an extension model in enabledModels instead of silently substituting an in-scope provider (issue #6694)", async () => {
		const env = authed(["anthropic"]);
		const enabledModels = [RUNTIME, SONNET];
		const settings = withRoles({ default: RUNTIME }, { enabledModels });
		// main.ts resolves the scope BEFORE extensions register providers, so only the
		// configured provider survives into the startup scope.
		const scopedModels = await resolveModelScope(
			enabledModels,
			env.modelRegistry,
			getModelMatchPreferences(settings),
			settings,
		);
		expect(scopeIds(scopedModels)).toEqual([SONNET]);
		const cli = await cliOptions([], env.modelRegistry, settings, scopedModels);
		const { session } = await start({ ...env, settings, extensions: [providerExtension] }, cli);
		// Once extensions register, the in-scope extension default must win.
		expect(modelKey(session.model)).toBe(RUNTIME);
	});

	test("adds extension models named by enabledModels to the session scope without waiting for background discovery (issue #6694)", async () => {
		const env = authed(["anthropic"]);
		const settings = Settings.isolated({ enabledModels: ["runtime-provider/*", SONNET] });
		const parsed = parseArgs([]);
		// main.ts snapshots the scope before extensions register their providers.
		const scopedModels = await resolveScopedModels(parsed, env.modelRegistry, settings);
		expect(scopeIds(scopedModels)).toEqual([SONNET]);
		const cli = await cliOptions(parsed, env.modelRegistry, settings, scopedModels);
		const { session } = await start({ ...env, settings, extensions: [providerExtension] }, cli);
		// The provider is registered now, but /models and the Ctrl+P cycle still hold the snapshot.
		expect(scopeIds(session.scopedModels)).toEqual([SONNET]);

		// A slow catalog refresh is still in flight; the extension models must not wait for it.
		vi.spyOn(env.modelRegistry, "awaitBackgroundRefresh").mockReturnValue(Promise.withResolvers<void>().promise);
		const rebuilt = await rebuildScopedModels(session, parsed, env.modelRegistry, settings);
		const expected = [RUNTIME, RUNTIME_FALLBACK, SONNET];
		expect(scopeIds(session.scopedModels)).toEqual(expected);
		// main.ts announces the startup scope from the returned list.
		expect(scopeIds(rebuilt)).toEqual(expected);
	});

	test.each(["--models", "enabledModels"] as const)(
		"honors %s at startup without pinning a settings-derived model and effort across /new",
		async source => {
			const env = authed(["openai", "anthropic"]);
			const opus = "anthropic/claude-opus-4-5";
			const explicit = source === "--models";
			const settings = Settings.isolated({
				modelRoleStorage: "session",
				enabledModels: explicit ? [] : [SONNET, opus],
				modelPresets: {
					first: { modelRoles: { default: `${SONNET}:high` } },
					next: { modelRoles: { default: `${opus}:low` } },
				},
			});
			cfgModelPreset.set(settings, "first");
			settings.setSessionModelPreset(defaultSessionModelPreset(settings));
			const pinned = "openai/gpt-4o-mini";
			const parsed = parseArgs(explicit ? ["--models", pinned] : []);
			const scopedModels = await resolveScopedModels(parsed, env.modelRegistry, settings);
			expect(scopeIds(scopedModels)).toEqual(explicit ? [pinned] : [SONNET, opus]);
			const cli = await cliOptions(parsed, env.modelRegistry, settings, scopedModels);
			// An explicit CLI scope must not let the out-of-scope default escape it (#6694).
			expect(modelKey(cli.model)).toBe(explicit ? pinned : SONNET);
			const { session } = await start({ ...env, settings }, cli);
			expect(modelKey(session.model)).toBe(explicit ? pinned : SONNET);
			if (!explicit) expect(session.thinkingLevel).toBe(Effort.High);

			cfgModelPreset.set(settings, "next");
			expect(await session.newSession()).toBe(true);
			expect(modelKey(session.model)).toBe(explicit ? pinned : opus);
			if (explicit) return;
			expect(session.thinkingLevel).toBe(Effort.Low);

			cfgEnabledModels.override(settings, [MISSING]);
			expect(await session.newSession()).toBe(true);
			expect(session.model).toBeUndefined();
		},
	);

	const GPT = "openai/gpt-5.6";
	test.each<{ name: string; flags: string[]; launch?: string; enabledModels?: string[]; back: Effort }>([
		{ name: "--thinking", flags: ["--model", GPT, "--thinking", "xhigh"], back: Effort.XHigh },
		{ name: "a --model suffix", flags: ["--model", `${GPT}:xhigh`], back: Effort.XHigh },
		{ name: "a suffix typed after a role", flags: ["--model", "@smol:xhigh"], back: Effort.XHigh },
		{ name: "a role's own level", flags: ["--model", "@smol"], back: Effort.Low },
		{
			name: "a suffix on a model an extension registers",
			flags: ["--model", `${RUNTIME_FALLBACK}:high`],
			launch: RUNTIME_FALLBACK,
			back: Effort.High,
		},
		{
			name: "a suffix on a model an extension registers, over the first scope entry's level",
			flags: ["--model", `${RUNTIME_FALLBACK}:high`],
			launch: RUNTIME_FALLBACK,
			enabledModels: [`${OPUS}:medium`],
			back: Effort.High,
		},
	])("returning to the launch model in the same session: $name", async ({ flags, launch = GPT, back, ...row }) => {
		const env = authed(["openai", "anthropic"]);
		const settings = withRoles({ smol: `${GPT}:medium` }, { enabledModels: row.enabledModels ?? [] });
		const storage = await AgentStorage.open(path.join(tempDir, "efforts.db"));
		storage.rememberModelEffort(launch, Effort.Low);
		settings.getStorage = () => storage;
		const parsed = parseArgs([...flags]);
		const scopedModels = await resolveScopedModels(parsed, env.modelRegistry, settings);
		const cli = await cliOptions(parsed, env.modelRegistry, settings, scopedModels);
		const { session } = await start({ ...env, settings, extensions: [providerExtension] }, cli);
		const launched = session.model!;
		expect(modelKey(launched)).toBe(launch);
		expect(storage.getModelEffort(launch)).toBe(Effort.Low);

		await session.setModelTemporary(sonnet());
		await session.setModelTemporary(launched);
		expect(session.configuredThinkingLevel()).toBe(back);
	});

	test.each<{ first: string; signIn: boolean; flags: string[]; enabledModels?: string[] }>([
		{ first: "the user picks", signIn: false, flags: ["--model", MISSING, "--thinking", "xhigh"] },
		{ first: "a sign-in brings", signIn: true, flags: ["--model", MISSING, "--thinking", "xhigh"] },
		{ first: "the user picks", signIn: false, flags: ["--model", `${MISSING}:xhigh`] },
		{ first: "a sign-in brings", signIn: true, flags: ["--model", `${MISSING}:xhigh`] },
		{
			first: "the user picks from a scope with its own level",
			signIn: false,
			flags: ["--model", `${MISSING}:xhigh`],
			enabledModels: [`${OPUS}:medium`, GPT],
		},
	])(
		"a level named at launch without a model is the session's choice for the first one $first: $flags",
		async ({ signIn, flags, enabledModels = [] }) => {
			const env = authed(["openai", "anthropic"]);
			const settings = withRoles({ default: `${OPUS}:medium` }, { enabledModels });
			const storage = await AgentStorage.open(path.join(tempDir, "efforts.db"));
			storage.rememberModelEffort(OPUS, Effort.Low);
			settings.getStorage = () => storage;
			const parsed = parseArgs([...flags]);
			const scopedModels = await resolveScopedModels(parsed, env.modelRegistry, settings);
			const cli = await cliOptions(parsed, env.modelRegistry, settings, scopedModels);
			const { session } = await start({ ...env, settings }, cli);
			expect(session.model).toBeUndefined();
			const opus = pick(OPUS);
			expect(session.thinkingLevelOn(opus)).toBe(Effort.XHigh);

			if (signIn) {
				vi.spyOn(env.modelRegistry, "refreshProvider").mockResolvedValue(undefined);
				await session.refreshAfterLogin("anthropic");
			} else {
				await session.setModelTemporary(opus);
			}
			expect([modelKey(session.model), session.configuredThinkingLevel()]).toEqual([OPUS, Effort.XHigh]);

			await session.setModelTemporary(pick(GPT), Effort.Medium);
			await session.setModelTemporary(opus);
			expect(session.configuredThinkingLevel()).toBe(Effort.XHigh);
			expect(storage.getModelEffort(OPUS)).toBe(Effort.Low);
		},
	);

	test.each([
		{ flags: ["--model", `${SONNET}:low`], model: SONNET, thinking: Effort.Low },
		// No default role: like startup, a fresh transcript takes the scope's first entry at its own level.
		{ flags: ["--models", `${SONNET}:low,openai/gpt-4o-mini`], model: SONNET, thinking: Effort.Low },
		{ flags: ["--models", `${SONNET}:auto,openai/gpt-4o-mini`], model: SONNET, thinking: "auto" },
		{ flags: ["--models", `${OPUS},openai/gpt-4o-mini`], model: OPUS, thinking: Effort.Medium },
	])("with session storage, /new after a preset switch starts on the launch selection again: $flags", async row => {
		const env = authed(["openai", "anthropic"]);
		const settings = Settings.isolated({
			modelRoleStorage: "session",
			modelPresets: { next: { modelRoles: { default: "openai/gpt-4o-mini" } } },
		});
		const parsed = parseArgs([...row.flags]);
		const scopedModels = await resolveScopedModels(parsed, env.modelRegistry, settings);
		const cli = await cliOptions(parsed, env.modelRegistry, settings, scopedModels);
		const { session } = await start({ ...env, settings }, cli);
		expect(modelKey(session.model)).toBe(row.model);

		expect((await applyModelPreset(settings, session, "next")).kind).toBe("switched");
		expect(modelKey(session.model)).toBe("openai/gpt-4o-mini");
		expect(await session.newSession()).toBe(true);
		expect(modelKey(session.model)).toBe(row.model);
		expect<string | undefined>(session.configuredThinkingLevel()).toBe(row.thinking);
	});

	test.each([
		{ entry: "anthropic/claude-sonnet-4-6", there: Effort.High, back: Effort.Max },
		{ entry: "anthropic/claude-sonnet-4-6:low", there: Effort.Low, back: Effort.Max },
	])("cycling scoped models through $entry runs it at $there and the next one at $back", async row => {
		const env = authed(["anthropic"]);
		const settings = Settings.isolated({ enabledModels: [OPUS, row.entry], defaultThinkingLevel: Effort.High });
		const parsed = parseArgs([]);
		const scopedModels = await resolveScopedModels(parsed, env.modelRegistry, settings);
		const cli = await cliOptions(parsed, env.modelRegistry, settings, scopedModels);
		const { session } = await start({ ...env, settings }, cli);
		expect(modelKey(session.model)).toBe(OPUS);
		session.pickThinkingLevel(Effort.Max);

		await session.cycleModel();
		expect([modelKey(session.model), session.configuredThinkingLevel()]).toEqual([
			"anthropic/claude-sonnet-4-6",
			row.there,
		]);
		await session.cycleModel();
		expect([modelKey(session.model), session.configuredThinkingLevel()]).toEqual([OPUS, row.back]);
	});

	const HIGH_ONLY = "anthropic/claude-sonnet-4-6";
	const levels = (session: AgentSession) => [modelKey(session.model), session.configuredThinkingLevel()];

	/** A session started as the CLI starts one with `flags`. */
	async function launch(
		flags: string[],
		values: Record<string, unknown> = {},
		roles: Record<string, string> = {},
		overrides: CreateAgentSessionOptions = {},
	) {
		const env = authed(["anthropic", "openai"]);
		const settings = overrides.settings ?? withRoles(roles, values);
		const parsed = parseArgs(flags);
		const scopedModels = await resolveScopedModels(parsed, env.modelRegistry, settings);
		const cli = await cliOptions(parsed, env.modelRegistry, settings, scopedModels);
		return { settings, ...(await start({ ...env, settings, ...overrides }, cli)) };
	}

	test.each<{ name: string; flags: string[]; roles: Record<string, string> }>([
		{ name: "the default role", flags: [], roles: { default: `${HIGH_ONLY}:max` } },
		{ name: "a scoped default role", flags: ["--models", HIGH_ONLY], roles: { default: `${HIGH_ONLY}:max` } },
		{ name: "a --models entry", flags: ["--models", `${HIGH_ONLY}:max`], roles: {} },
		{ name: "a --model role", flags: ["--model", "@slow"], roles: { slow: `${HIGH_ONLY}:max` } },
	])("a level named by $name at startup reaches the next model as written", async ({ flags, roles }) => {
		const { session } = await launch(flags, {}, roles);
		expect(levels(session)).toEqual([HIGH_ONLY, Effort.High]);

		await session.setModelTemporary(pick(OPUS));
		expect(session.configuredThinkingLevel()).toBe(Effort.Max);
	});

	test("a level named by the default role reaches the next model as written after /new", async () => {
		const { session } = await launch([], { modelRoleStorage: "session" }, { default: `${HIGH_ONLY}:max` });
		expect(await session.newSession()).toBe(true);
		expect(levels(session)).toEqual([HIGH_ONLY, Effort.High]);

		await session.setModelTemporary(pick(OPUS));
		expect(session.configuredThinkingLevel()).toBe(Effort.Max);
	});

	test("a role's own level does not replace the request for a bare role", async () => {
		const { session } = await launch([], {}, { default: OPUS, smol: `${HIGH_ONLY}:low` });
		session.pickThinkingLevel(Effort.XHigh);
		await session.cycleRoleModels(["default", "smol"]);
		expect(levels(session)).toEqual([HIGH_ONLY, Effort.Low]);
		await session.cycleRoleModels(["default", "smol"]);
		expect(levels(session)).toEqual([OPUS, Effort.XHigh]);
	});

	test("Ctrl+P through --models opus,sonnet:low,gpt-5.5 keeps xhigh for both bare entries", async () => {
		const { session } = await launch(["--models", "opus,sonnet:low,gpt-5.5"]);
		session.pickThinkingLevel(Effort.XHigh);
		const opus = modelKey(session.model);
		expect(opus).toContain("opus");
		expect(session.configuredThinkingLevel()).toBe(Effort.XHigh);
		await session.cycleModel();
		expect(modelKey(session.model)).toContain("sonnet");
		expect(session.configuredThinkingLevel()).toBe(Effort.Low);
		await session.cycleModel();
		expect(levels(session)).toEqual(["openai/gpt-5.5", Effort.XHigh]);
		await session.cycleModel();
		expect(levels(session)).toEqual([opus, Effort.XHigh]);
	});

	test.each([
		{ name: "a role's level does not replace the one the user chose", flags: [], forked: Effort.High, back: "high" },
		{
			name: "a level named at the parent's launch stays the user's choice",
			flags: ["--model", GPT, "--thinking", "xhigh"],
			forked: Effort.XHigh,
			back: "xhigh",
		},
	])("in a /fork pane child, $name", async ({ flags, forked, back }) => {
		const storage = await AgentStorage.open(path.join(tempDir, "efforts.db"));
		storage.rememberModelEffort(GPT, Effort.High);
		const roles = { default: GPT, smol: `${GPT}:low` };
		const sessionDir = path.join(tempDir, "sessions");
		const sessionManager = SessionManager.create(tempDir, sessionDir);
		const settings = withRoles(roles);
		settings.getStorage = () => storage;
		const parent = await launch([...flags], {}, roles, { sessionManager, settings });
		if (flags.length === 0) {
			parent.session.pickThinkingLevel(Effort.High);
			await parent.session.cycleRoleModels(["default", "smol"]);
		}
		expect<unknown[]>(levels(parent.session)).toEqual([GPT, flags.length ? forked : "low"]);
		expect(parent.session.requestedThinkingLevel()).toBe(forked);

		let command: readonly string[] = [];
		const ctx = {
			session: parent.session,
			sessionManager,
			settings: parent.settings,
			showStatus: () => {},
			showError: (message: string) => {
				throw new Error(message);
			},
		} as unknown as InteractiveModeContext;
		const controller = new CommandController(ctx, {
			environment: () => ({ TMUX: "server,1,0", TMUX_PANE: "%1" }),
			launchTerminal: async request => {
				command = request.command;
				return { multiplexer: request.multiplexer, placement: request.placement };
			},
			resolveCliEntryCmd: () => ["omp-entry"],
			getActiveProfile: () => undefined,
			argv: () => [...flags],
		});
		await controller.handleForkCommand("pane");
		const childFlags = command.slice(command.indexOf("omp-entry") + 1);

		const childSettings = withRoles(roles);
		childSettings.getStorage = () => storage;
		const child = await launch(childFlags, {}, roles, {
			settings: childSettings,
			sessionManager: await SessionManager.forkFrom(parseArgs(childFlags).fork!, tempDir, sessionDir, undefined, {
				suppressBreadcrumb: true,
			}),
		});
		expect<Record<string, unknown>>(child.session.sessionEfforts).toEqual({ [GPT]: forked });
		expect(storage.getModelEffort(GPT)).toBe(Effort.High);
		expect<unknown[]>(levels(child.session)).toEqual([GPT, forked]);
		await child.session.setModelTemporary(pick(OPUS));
		await child.session.setModelTemporary(pick(GPT));
		expect<unknown[]>(levels(child.session)).toEqual([GPT, back]);
	});

	test("the RPC picker lists a quick role at its level as written", async () => {
		const { session } = await launch([], {}, { default: OPUS, smol: `${HIGH_ONLY}:max` });
		expect(new RpcModelPicker(session).query("@smol", 5).rows).toMatchObject([
			{ role: "smol", thinkingLevel: "max" },
		]);
	});

	describe("which level a launch starts at, and whether it is the user's choice", () => {
		const LISTED = `${MISSING},${SONNET}`;
		const scope = { enabledModels: [`${SONNET}:low`, OPUS] };
		interface Row {
			name: string;
			flags: string[];
			values?: Record<string, unknown>;
			roles?: Record<string, string>;
			model?: string;
			level: string;
			chosen?: boolean;
		}
		const rows: Row[] = [
			{ name: "--model x:level", flags: ["--model", `${SONNET}:low`], level: "low", chosen: true },
			{ name: "an inherited fork request", flags: ["--model", SONNET, "--fork-thinking", "low"], level: "low" },
			{
				name: "--thinking over --model x:level",
				flags: ["--model", `${SONNET}:low`, "--thinking", "medium"],
				level: "medium",
				chosen: true,
			},
			{ name: "--model without a level", flags: ["--model", SONNET], level: "high" },
			{ name: "--model x, scope entry with a level", flags: ["--model", SONNET], values: scope, level: "low" },
			{
				name: "a deferred --model x:level",
				flags: ["--model", `${RUNTIME_FALLBACK}:low`],
				model: RUNTIME_FALLBACK,
				level: "low",
				chosen: true,
			},
			{ name: "a role of one model", flags: ["--model", "@slow"], roles: { slow: `${SONNET}:low` }, level: "low" },
			{
				name: "a role list whose first model is missing",
				flags: ["--model", "slow"],
				roles: { slow: `${LISTED}:low` },
				level: "low",
			},
			{
				name: "a level typed after such a role",
				flags: ["--model", "@slow:low"],
				roles: { slow: LISTED },
				level: "low",
				chosen: true,
			},
			{
				name: "such a role list, scope entry with a level",
				flags: ["--model", "slow"],
				roles: { slow: LISTED },
				values: scope,
				level: "low",
			},
			{
				name: "such a role list with a level, over the scope entry's",
				flags: ["--model", "slow"],
				roles: { slow: `${LISTED}:medium` },
				values: scope,
				level: "medium",
			},
			{ name: "--models x:level", flags: ["--models", `${SONNET}:low,${OPUS}`], level: "low" },
			{ name: "--models x", flags: ["--models", `${SONNET},${OPUS}`], level: "high" },
			{
				name: "a deferred --models x:level",
				flags: ["--models", `${RUNTIME_FALLBACK}:low`],
				model: RUNTIME_FALLBACK,
				level: "low",
			},
			{ name: "enabledModels x:level", flags: [], values: scope, level: "low" },
			{
				name: "the scope entry of a default role model an extension registers",
				flags: [],
				roles: { default: RUNTIME_FALLBACK },
				values: { enabledModels: [`${RUNTIME_FALLBACK}:low`, SONNET] },
				model: RUNTIME_FALLBACK,
				level: "low",
			},
			{
				name: "a scope glob for a --model an extension registers",
				flags: ["--model", RUNTIME_FALLBACK],
				values: { enabledModels: ["runtime-provider/*:low", SONNET] },
				model: RUNTIME_FALLBACK,
				level: "low",
			},
			{
				name: "a --models entry for a --model an extension registers",
				flags: ["--model", RUNTIME_FALLBACK, "--models", `${SONNET},${RUNTIME_FALLBACK}:low`],
				model: RUNTIME_FALLBACK,
				level: "low",
			},
			{ name: "the default role's level", flags: [], roles: { default: `${SONNET}:low` }, level: "low" },
			{
				name: "the scope entry's level over the default role's",
				flags: [],
				roles: { default: `${SONNET}:medium` },
				values: scope,
				level: "low",
			},
			{
				name: "the default role's level when the scope entry ends in :inherit",
				flags: [],
				roles: { default: `${SONNET}:low` },
				values: { enabledModels: [`${SONNET}:inherit`] },
				level: "low",
			},
			{
				name: "such a role and entry for a model an extension registers",
				flags: [],
				roles: { default: `${RUNTIME_FALLBACK}:low` },
				values: { enabledModels: [`${RUNTIME_FALLBACK}:inherit`, SONNET] },
				model: RUNTIME_FALLBACK,
				level: "low",
			},
			{
				name: "the default for a role ending in :inherit",
				flags: [],
				roles: { default: `${SONNET}:inherit` },
				level: "high",
			},
			{
				name: "the scope entry's level under --model x:inherit",
				flags: ["--model", `${SONNET}:inherit`],
				values: scope,
				level: "low",
			},
			{
				name: "a role's own level under --model @role:inherit",
				flags: ["--model", "@slow:inherit"],
				roles: { slow: `${SONNET}:low` },
				level: "low",
			},
			{
				name: "the default under a deferred --model x:inherit",
				flags: ["--model", `${RUNTIME_FALLBACK}:inherit`],
				model: RUNTIME_FALLBACK,
				level: "high",
			},
			{
				name: "the scope entry picked for a missing default role",
				flags: [],
				roles: { default: MISSING },
				values: { enabledModels: [`${SONNET}:low`] },
				level: "low",
			},
			{
				name: "a startup retry fallback's own level",
				flags: ["--model", "slow"],
				roles: { slow: `${MISSING}:medium` },
				values: { "retry.fallbackChains": { slow: [`${SONNET}:low`] } },
				level: "low",
			},
			{
				name: "the scope entry of the default role's retry fallback, over the role's level",
				flags: [],
				roles: { default: `${MISSING}:medium` },
				values: { "retry.fallbackChains": { default: [SONNET] }, enabledModels: [`${SONNET}:low`] },
				level: "low",
			},
			{
				name: "the default role's retry fallback's own level, over its scope entry's",
				flags: [],
				roles: { default: `${MISSING}:medium` },
				values: { "retry.fallbackChains": { default: [`${SONNET}:high`] }, enabledModels: [`${SONNET}:low`] },
				level: "high",
			},
		];
		test.each([
			{ name: "a listed model", selector: "claude-sonnet-4-5:low", runs: SONNET, listed: true },
			{ name: "a model an extension registers", selector: "runtime-fallback-model:low", runs: RUNTIME_FALLBACK },
			{ name: "no other model", selector: "unlisted-model:low", runs: undefined },
		])("the id of an absent model ending in a level, matching $name, is not the user's choice", async row => {
			const router = {
				baseUrl: "https://router.example.com/v1",
				apiKey: "ROUTER_KEY",
				api: "openai-completions" as const,
				models: [inlineModel(row.selector, true)],
			};
			if (row.listed) await Bun.write(modelsPath(), JSON.stringify({ providers: { router } }));
			const { session } = await launch(
				["--model", row.selector],
				{ disabledProviders: ["router"] },
				{},
				{
					extensions: row.listed ? [] : [providerExtension, pi => pi.registerProvider("router", router)],
				},
			);
			expect(session.model && modelKey(session.model)).toBe(row.runs);
			expect(session.sessionEfforts).toEqual({});
			await session.setModelTemporary(pick(OPUS));
			expect(session.sessionEfforts).toEqual({});
		});

		test("the default role's level stays the one asked for while its retry fallback runs at its scope entry's", async () => {
			const { session } = await launch(
				[],
				{ "retry.fallbackChains": { default: [SONNET] }, enabledModels: [`${SONNET}:low`] },
				{ default: `${MISSING}:medium` },
			);
			expect(session.requestedThinkingLevel()).toBe(Effort.Medium);
		});

		test.each([
			{ name: "--thinking", flags: ["--thinking", "high"], back: "high" },
			{ name: "a level typed for the unavailable role", flags: ["--model", "@slow:high"], back: "low" },
		])("switching back to a startup retry fallback after $name runs it at $back", async ({ flags, back }) => {
			const storage = await AgentStorage.open(path.join(tempDir, "efforts.db"));
			storage.rememberModelEffort(SONNET, Effort.Low);
			const settings = withRoles(
				{ default: MISSING, slow: MISSING },
				{ "retry.fallbackChains": { default: [SONNET], slow: [SONNET] } },
			);
			settings.getStorage = () => storage;
			const { session } = await launch([...flags], {}, {}, { settings });
			expect<unknown[]>(levels(session)).toEqual([SONNET, "high"]);

			await session.setModelTemporary(pick(OPUS), Effort.Medium);
			await session.setModelTemporary(pick(SONNET));
			expect<unknown[]>(levels(session)).toEqual([SONNET, back]);
			// A fallback does not write a preference for its missing primary or itself.
			expect(storage.getModelEffort(SONNET)).toBe(Effort.Low);
		});

		test.each([
			{ name: "a level typed after its role", flags: ["--model", "@slow:low"], returns: "by itself" },
			{ name: "a level typed after its role", flags: ["--model", "@slow:low"], returns: "by the user's pick" },
			{ name: "--thinking", flags: ["--model", "@slow", "--thinking", "low"], returns: "by itself" },
			{
				name: "a level typed after its role, which spells the id in another case,",
				flags: ["--model", "@slow:low"],
				slow: "Missing-Provider/Missing-Model",
				returns: "by itself",
			},
			{
				name: "a level typed after its role, which spells the id in another case,",
				flags: ["--model", "@slow:low"],
				slow: "Missing-Provider/Missing-Model",
				returns: "by the user's pick",
			},
			{
				name: "a level typed after its role, which names no provider,",
				flags: ["--model", "@slow:low"],
				slow: MISSING.split("/")[1],
				returns: "by the user's pick",
			},
		])("$name stays the choice for a primary that was missing at launch and returns $returns", async row => {
			const storage = await AgentStorage.open(path.join(tempDir, "efforts.db"));
			storage.rememberModelEffort(MISSING, Effort.High);
			const { session, settings } = await launch(
				[...row.flags],
				{ "compaction.enabled": false, "retry.fallbackChains": { slow: [SONNET] } },
				{ slow: row.slow ?? MISSING },
			);
			settings.getStorage = () => storage;
			expect<unknown[]>(levels(session)).toEqual([SONNET, "low"]);

			const [provider, id] = MISSING.split("/");
			session.modelRegistry.registerProvider(provider, {
				baseUrl: "https://missing.example.com/v1",
				apiKey: "MISSING_KEY",
				api: "openai-completions",
				models: [inlineModel(id, true)],
			});
			const primary = session.modelRegistry.find(provider, id)!;
			if (row.returns === "by itself") {
				session.agent.streamFn = createMockModel({ responses: [{ content: ["ok"] }] }).stream;
				await session.prompt("Return");
				await session.waitForIdle();
				expect<unknown[]>(levels(session)).toEqual([MISSING, "low"]);
			}
			await session.setModelTemporary(pick(OPUS), Effort.Medium);
			await session.setModelTemporary(primary);
			expect<unknown[]>(levels(session)).toEqual([MISSING, "low"]);
			expect(session.requestedLevelChosen).toBe(true);
			expect(storage.getModelEffort(MISSING)).toBe(Effort.High);
			expect(storage.getModelEffort(SONNET)).toBeUndefined();
		});

		test("/new with session storage keeps a level typed for a missing role model off its retry fallback", async () => {
			const { session } = await launch(
				["--model", "@slow:low"],
				{ modelRoleStorage: "session", "retry.fallbackChains": { slow: [SONNET] } },
				{ slow: MISSING },
			);
			expect(await session.newSession()).toBe(true);
			expect(modelKey(session.model)).toBe(SONNET);
			expect(Object.hasOwn(session.sessionEfforts, SONNET)).toBe(false);
		});

		test.each([
			{ name: "its model", slow: `${SONNET}:medium` },
			{ name: "its retry fallback", slow: `${MISSING}:medium` },
		])("a role's own level in a --model list is not the user's choice when $name starts", async ({ slow }) => {
			const { session } = await launch(
				["--model", "nowhere/none,slow"],
				{ "retry.fallbackChains": { slow: [SONNET] } },
				{ slow },
			);
			expect<unknown[]>(levels(session)).toEqual([SONNET, "medium"]);
			expect(session.sessionEfforts).toEqual({});
		});

		test.each(rows)("$name", async ({ flags, values = {}, roles = {}, model = SONNET, level, chosen = false }) => {
			const storage = await AgentStorage.open(path.join(tempDir, "efforts.db"));
			const settings = withRoles(roles, { defaultThinkingLevel: Effort.High, ...values });
			settings.getStorage = () => storage;
			const { session } = await launch(flags, {}, roles, { settings, extensions: [providerExtension] });
			expect(storage.getModelEffort(model)).toBeUndefined();
			expect<unknown[]>(levels(session)).toEqual([model, level]);
			expect<Record<string, unknown>>(session.sessionEfforts).toEqual(chosen ? { [model]: level } : {});
		});

		test.each([
			{ name: "a typed level wins", flags: ["--model", `${RUNTIME_FALLBACK}:low`], level: "low", chosen: true },
			{ name: "--thinking wins", flags: ["--thinking", "low"], level: "low", chosen: true },
			{
				name: "the saved level wins without one",
				flags: ["--model", RUNTIME_FALLBACK],
				level: "medium",
				chosen: false,
			},
			{ name: "a scope entry's level does not count", flags: [], level: "medium", chosen: false },
		])("resuming: $name", async ({ flags, level, chosen }) => {
			const sessionManager = SessionManager.inMemory();
			sessionManager.appendModelChange(RUNTIME_FALLBACK);
			sessionManager.appendThinkingLevelChange(Effort.Medium, Effort.Medium);
			sessionManager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
			const { session } = await launch(
				["--continue", ...flags],
				{ enabledModels: [`${SONNET}:high`] },
				{},
				{
					extensions: [providerExtension],
					sessionManager,
				},
			);
			expect<unknown[]>(levels(session)).toEqual([RUNTIME_FALLBACK, level]);
			expect<Record<string, unknown>>(session.sessionEfforts).toEqual(chosen ? { [RUNTIME_FALLBACK]: level } : {});
		});

		test.each([
			{ chain: SONNET, runs: "low" },
			{ chain: `${SONNET}:high`, runs: "high" },
		])("resuming on a role's retry fallback $chain keeps the level typed after the role", async ({ chain, runs }) => {
			const sessionManager = SessionManager.inMemory();
			sessionManager.appendModelChange(SONNET);
			sessionManager.appendThinkingLevelChange(Effort.Medium, Effort.Medium);
			sessionManager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
			const { session } = await launch(
				["--continue", "--model", "@slow:low"],
				{ "retry.fallbackChains": { slow: [chain] } },
				{ slow: MISSING },
				{ sessionManager },
			);
			expect<unknown[]>(levels(session)).toEqual([SONNET, runs]);
			expect(session.requestedThinkingLevel()).toBe(Effort.Low);
		});

		test.each([
			{ name: "its scope entry's level over the role's", entry: ":low", flags: [], level: "low" },
			{
				name: "the role's level when its scope entry ends in :inherit",
				entry: ":inherit",
				flags: [],
				level: "high",
			},
			{
				name: "--thinking over its scope entry's level",
				entry: ":low",
				flags: ["--thinking", "medium"],
				level: "medium",
			},
		])("a default model a sign-in brings starts at $name", async ({ entry, flags, level }) => {
			const env = authed();
			hideEnvAuth(env.authStorage);
			const settings = withRoles(
				{ default: `${SONNET}:high` },
				{ enabledModels: [`${SONNET}${entry}`], defaultThinkingLevel: Effort.Medium },
			);
			const parsed = parseArgs([...flags]);
			const scopedModels = await resolveScopedModels(parsed, env.modelRegistry, settings);
			const cli = await cliOptions(parsed, env.modelRegistry, settings, scopedModels);
			const { session } = await start({ ...env, settings }, cli);
			expect(session.model).toBeUndefined();
			session.setScopedModelsRefresher(async () => {
				await rebuildScopedModels(session, parsed, env.modelRegistry, settings);
			});

			env.authStorage.keys.setRuntime("anthropic", "test-key");
			vi.spyOn(env.modelRegistry, "refreshProvider").mockResolvedValue(undefined);
			await session.refreshAfterLogin("anthropic");
			expect<unknown[]>(levels(session)).toEqual([SONNET, level]);
		});

		test.each<Row>([
			{
				name: "a typed level on a model an extension registers",
				flags: ["--model", `${RUNTIME_FALLBACK}:low`],
				model: RUNTIME_FALLBACK,
				level: "low",
				chosen: true,
			},
			{ name: "the launch model's scope entry", flags: ["--model", SONNET], values: scope, level: "low" },
			{
				name: "the default role model's scope entry",
				flags: [],
				roles: { default: OPUS },
				values: { enabledModels: [SONNET, `${OPUS}:low`] },
				model: OPUS,
				level: "low",
			},
		])("/new with session storage starts again at the level of $name", async row => {
			const { flags, values = {}, roles = {}, model = SONNET, level, chosen = false } = row;
			const { session } = await launch(
				flags,
				{ modelRoleStorage: "session", defaultThinkingLevel: Effort.High, ...values },
				roles,
				{ extensions: [providerExtension] },
			);
			session.setThinkingLevel(Effort.Medium);
			expect(await session.newSession()).toBe(true);
			expect<unknown[]>(levels(session)).toEqual([model, level]);
			expect<Record<string, unknown>>(session.sessionEfforts).toEqual(chosen ? { [model]: level } : {});
		});

		test.each([
			{ edit: "edited", target: `${SONNET}:medium`, level: "medium" },
			{ edit: "removed", target: SONNET, level: "high" },
			{ edit: "changed to :inherit", target: `${SONNET}:inherit`, level: "high" },
		])("/new follows a scope entry's level $edit while the session runs", async ({ target, level }) => {
			const env = authed(["anthropic"]);
			const settings = withRoles(
				{ default: `${SONNET}:high` },
				{ enabledModels: [`${SONNET}:low`, OPUS], modelRoleStorage: "session" },
			);
			const parsed = parseArgs([]);
			const scopedModels = await resolveScopedModels(parsed, env.modelRegistry, settings);
			const cli = await cliOptions(parsed, env.modelRegistry, settings, scopedModels);
			const { session } = await start({ ...env, settings }, cli);
			session.setScopedModelsRefresher(async () => {
				await rebuildScopedModels(session, parsed, env.modelRegistry, settings);
			});
			expect<unknown[]>(levels(session)).toEqual([SONNET, "low"]);

			cfgEnabledModels.override(settings, [target, OPUS]);
			expect(await session.newSession()).toBe(true);
			expect<unknown[]>(levels(session)).toEqual([SONNET, level]);
		});

		test.each([
			{ selector: "ollama/phi3:mini", level: Effort.High, took: undefined },
			{ selector: "ollama/phi3:medium", level: Effort.Medium, took: ":medium" },
			{ selector: `${MISSING}:xhigh`, level: Effort.XHigh, took: ":xhigh" },
			{ selector: `${MISSING}:auto`, level: "auto", took: ":auto" },
			// `:inherit` names no level, so the configured default stays the request.
			{ selector: `${MISSING}:inherit`, model: SONNET, level: "auto", took: undefined },
			{ selector: MISSING, flags: ["--thinking", "xhigh"], level: Effort.XHigh, took: "--thinking xhigh" },
		])(
			"an unresolved --model $selector $flags starts the first model picked at $level",
			async ({ selector, flags = [], model = OPUS, level, took }) => {
				const storage = await AgentStorage.open(path.join(tempDir, "efforts.db"));
				storage.rememberModelEffort(OPUS, Effort.High);
				const { session, settings, modelFallbackMessage } = await launch(
					["--model", selector, ...flags],
					{ defaultThinkingLevel: "auto" },
					{},
					{ hasUI: true },
				);
				settings.getStorage = () => storage;
				expect(session.model).toBeUndefined();
				expect(modelFallbackMessage).toContain(`Model "${selector}" not found`);
				if (took) expect(modelFallbackMessage).toContain(`Took "${took}" as the effort`);
				else expect(modelFallbackMessage).not.toContain("effort");

				await session.setModelTemporary(pick(model));
				expect<unknown[]>(levels(session)).toEqual([model, level]);
			},
		);
	});

	test.each([
		{ run: "print", hasUI: false },
		{ run: "rpc-ui", hasUI: true },
	])("a $run run that cannot find --model reports only that", async ({ hasUI }) => {
		for (const flags of [
			["--model", `${MISSING}:high`],
			["--model", MISSING, "--thinking", "high"],
		]) {
			const { modelFallbackMessage } = await launch(flags, {}, {}, { hasUI, allowSessionModelFallback: false });
			expect(modelFallbackMessage).toBe(`Model "${flags[1]}" not found`);
		}
	});

	test("a level named by a preset's default role reaches the next model as written", async () => {
		const { session, settings } = await launch(
			[],
			{ modelPresets: { next: { modelRoles: { default: `${HIGH_ONLY}:max` } } } },
			{ default: `${OPUS}:low` },
		);
		expect((await applyModelPreset(settings, session, "next")).kind).toBe("switched");
		expect(levels(session)).toEqual([HIGH_ONLY, Effort.High]);

		await session.setModelTemporary(pick(OPUS));
		expect(session.configuredThinkingLevel()).toBe(Effort.Max);
	});
});
