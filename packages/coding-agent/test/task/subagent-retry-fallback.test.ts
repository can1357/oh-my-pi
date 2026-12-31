import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { RetryFallbackRole } from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { cfgRetryFallbackChains, type RetrySettings } from "@oh-my-pi/pi-coding-agent/session/settings";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { type ExecutorOptions, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { __resetDirsFromEnvForTests, logger, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import {
	executorOptions,
	fakeModelRegistry,
	fakeSession,
	mockCreateAgentSession,
	taskAgent,
	yieldEnd,
} from "../helpers/ucodingagen9";

function model(provider: string, id: string): Model<Api> {
	return buildModel({
		provider,
		id,
		name: id,
		api: "openai-completions",
		baseUrl: provider === "openrouter" ? "https://openrouter.ai/api/v1" : `https://${provider}.example.test`,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	});
}

const PRIMARY = "primary/bad-runtime-model";
const FALLBACK = "fallback/working-model";

/**
 * Fake session that runs a turn on its primary, applies a retry fallback, and yields.
 *
 * `servingModel` mirrors the real session contract: it names the model that produced
 * output and holds the previous one while a fallback is armed but unproven.
 * - `"served"` settles a real turn on the fallback, which moves attribution.
 * - `"unproven"` errors on its first request, producing none of the run's work.
 */
function fallbackSession(
	fallback: "served" | "unproven" | "none" = "served",
	beforeYield?: () => Promise<void>,
): AgentSession {
	const fake = fakeSession({
		tools: ["yield"],
		extra: { model: model("primary", "bad-runtime-model"), servingModel: { selector: PRIMARY, isFallback: false } },
		onPrompt: async handle => {
			await beforeYield?.();
			if (fallback !== "none") {
				Object.assign(handle.session, { model: model("fallback", "working-model") });
				handle.emit({
					type: "retry_fallback_applied",
					from: PRIMARY,
					to: FALLBACK,
					role: "subagent:ordered-chain",
				});
				if (fallback === "served") {
					Object.assign(handle.session, { servingModel: { selector: FALLBACK, isFallback: true } });
					handle.emit({ type: "retry_fallback_succeeded", model: FALLBACK, role: "subagent:ordered-chain" });
				}
			}
			handle.emit(yieldEnd());
		},
	});
	return fake.session;
}

/** Spawn `id` against `models` and capture what the child session was created with. */
async function spawnChild(
	id: string,
	models: Model[],
	overrides: Partial<ExecutorOptions>,
	session: (options: CreateAgentSessionOptions) => AgentSession = () => fallbackSession(),
) {
	let options: CreateAgentSessionOptions | undefined;
	mockCreateAgentSession(created => {
		options = created;
		return session(created);
	});
	const result = await runSubprocess(
		executorOptions({ id, task: "work", modelRegistry: fakeModelRegistry(models), ...overrides }),
	);
	const settings = options?.settings;
	return {
		result,
		options,
		chains: (settings ? cfgRetryFallbackChains.get(settings) : undefined) as Record<string, unknown[]> | undefined,
		role: settings?.getModelRoles()[`subagent:${id}`],
	};
}

const settingsWith = (overrides: Record<string, unknown>, defaultRole?: string) => {
	const settings = Settings.isolated(overrides);
	if (defaultRole) settings.setModelRole("default", defaultRole);
	return settings;
};

describe("subagent runtime model resolution", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each([
		{ level: undefined, collide: false },
		{ level: ThinkingLevel.High, collide: false },
		{ level: undefined, collide: true },
	])(
		"keeps literal suffix attribution distinct from thinking ($level, collide: $collide)",
		async ({ level, collide }) => {
			const snapshots: AgentProgress[] = [];
			const selector = level ? `custom/coding-router:max:${level}` : "custom/coding-router:max";
			const { result } = await spawnChild(
				"literal-model",
				[model("custom", "coding-router:max")],
				{
					modelOverride: selector,
					settings: settingsWith({}, "custom/coding-router:max"),
					onProgress: progress => snapshots.push({ ...progress }),
				},
				options => {
					if (!options.model) throw new Error("Expected resolved model");
					let activeModel = options.model;
					let activeLevel: ThinkingLevel | undefined = level;
					const recovery = new TurnRecovery({
						model: () => activeModel,
						thinkingLevel: () => activeLevel,
						sessionManager: { getSessionId: () => "literal-model" },
						settings: Settings.isolated({}),
						modelRegistry: {},
						configWarnings: [],
					} as unknown as TurnRecoveryHost);
					const session = fallbackSession("none", async () => {
						if (collide) {
							// Same concatenated selector, different identity and reasoning.
							activeModel = model("custom", "coding-router");
							activeLevel = ThinkingLevel.Max;
						}
						await recovery.onAssistantSettledSuccessfully({
							role: "assistant",
							content: [{ type: "text", text: "literal model produced this answer" }],
							stopReason: "stop",
						} as AssistantMessage);
						// A newly armed model must not steal the settled answer's identity.
						activeModel = model("custom", "unserved-candidate");
					});
					Object.defineProperty(session, "servingModel", { get: () => recovery.servingModel });
					expect(recovery.servingModel?.modelIdentity).toBe("custom/coding-router:max");
					expect(recovery.servingModel?.thinkingLevel).toBe(level);
					return session;
				},
			);
			const identity = collide ? "custom/coding-router" : "custom/coding-router:max";
			const thinking = collide ? ThinkingLevel.Max : level;
			const latest = snapshots.findLast(progress => progress.resolvedModel !== undefined);
			expect(latest?.resolvedModelIdentity).toBe(identity);
			expect(latest?.resolvedThinkingLevel).toBe(thinking);
			expect(result.resolvedModel).toBe(selector);
			expect(result.resolvedModelIdentity).toBe(identity);
			expect(result.resolvedThinkingLevel).toBe(thinking);
			expect(result.resolvedModelIsFallback).toBeFalsy();
		},
	);

	it("keeps a subagent fallback reachable when default uses the same primary model", async () => {
		const primary = model("primary", "bad-runtime-model");
		const fallback = model("fallback", "working-model");
		let candidates: string[] = [];
		await spawnChild(
			"shared-primary",
			[primary, fallback],
			{
				modelOverride: [PRIMARY, FALLBACK],
				settings: Settings.isolated({ modelRoles: { default: PRIMARY }, "retry.fallbackChains": { default: [] } }),
			},
			options => {
				const recovery = new TurnRecovery({
					model: () => primary,
					thinkingLevel: () => undefined,
					sessionManager: options.sessionManager,
					settings: options.settings,
					modelRegistry: {
						find: (provider: string, id: string) =>
							[primary, fallback].find(m => m.provider === provider && m.id === id),
						hasProvider: () => true,
						getAvailable: () => [primary, fallback],
					},
					configWarnings: [],
				} as unknown as TurnRecoveryHost);
				return fallbackSession("none", async () => {
					candidates = recovery
						.retryFallbackChainKeys(PRIMARY)
						.flatMap(role => recovery.findRetryFallbackCandidates(role, PRIMARY).map(candidate => candidate.raw));
				});
			},
		);
		expect(candidates).toEqual([FALLBACK]);
	});

	it("passes ordered subagent candidates as a child retry fallback chain", async () => {
		const { result, chains } = await spawnChild(
			"ordered-chain",
			[model("primary", "bad-runtime-model"), model("fallback", "working-model")],
			{
				modelOverride: [PRIMARY, FALLBACK],
				settings: settingsWith({ "retry.fallbackChains": { default: ["global/inherited-model"] } }, PRIMARY),
			},
		);

		expect(Object.keys(chains ?? {})[0]).toBe("subagent:ordered-chain");
		expect(chains?.["subagent:ordered-chain"]).toEqual([FALLBACK]);
		expect(chains?.default).toEqual(["global/inherited-model"]);
		expect(result.modelOverride).toEqual([PRIMARY, FALLBACK]);
		expect(result.resolvedModel).toBe(FALLBACK);
		expect(result.resolvedModelIsFallback).toBe(true);
	});

	it("persists the installed subagent fallback role for cold revival", async () => {
		let persisted: RetryFallbackRole | undefined;
		await spawnChild(
			"persisted-fallback-role",
			[model("primary", "bad-runtime-model"), model("fallback", "working-model")],
			{ modelOverride: [PRIMARY, FALLBACK] },
			() => {
				const session = fallbackSession("none");
				vi.spyOn(session.sessionManager, "appendSessionInit").mockImplementation(init => {
					persisted = init.retryFallback;
					return "session-init";
				});
				return session;
			},
		);
		expect(persisted).toEqual({ primary: PRIMARY, chain: [FALLBACK] });
	});

	it("does not attribute the run to a fallback that never served a turn", async () => {
		// Crediting the run to a candidate that errored on its first request would report
		// 0 tokens of its output as the whole run, to the Agent Hub row and the parent model.
		const { result } = await spawnChild(
			"unproven-fallback",
			[model("primary", "bad-runtime-model"), model("fallback", "working-model")],
			{ modelOverride: [PRIMARY], settings: settingsWith({}, PRIMARY) },
			() => fallbackSession("unproven"),
		);

		expect(result.resolvedModel).toBe(PRIMARY);
		expect(result.resolvedModelIsFallback).toBeFalsy();
	});

	const local = model("lm-studio", "local-reviewer");
	const sol = model("openai-codex", "gpt-5.6-sol");

	it("inherits an explicitly configured default fallback chain for a single subagent model", async () => {
		const { chains, role } = await spawnChild("single", [local, sol], {
			modelOverride: "lm-studio/local-reviewer",
			settings: Settings.isolated({
				modelRoles: { "existing-local-role": "lm-studio/local-reviewer" },
				"retry.fallbackChains": {
					default: ["openai-codex/gpt-5.6-sol"],
					"existing-local-role": ["other-provider/other-model"],
				},
			}),
		});

		expect(role).toBe("lm-studio/local-reviewer");
		expect(Object.keys(chains ?? {})[0]).toBe("subagent:single");
		expect(chains).toMatchObject({
			"subagent:single": ["openai-codex/gpt-5.6-sol"],
			default: ["openai-codex/gpt-5.6-sol"],
			"existing-local-role": ["other-provider/other-model"],
		});
	});

	it.each([
		{
			name: "the aliased role's chain, not the default chain",
			smolChain: ["fast/composer"],
			expected: ["fast/composer"],
		},
		{
			name: "the default chain when the aliased role configures none",
			smolChain: undefined,
			expected: ["slow/opus-backup"],
		},
	])("inherits $name for a role-alias subagent model", async ({ smolChain, expected }) => {
		// Direct executor callers may still pass an unexpanded agent role alias.
		const { chains, role } = await spawnChild("alias", [model("fast", "hy3"), model("slow", "opus")], {
			agent: { ...taskAgent, name: "scout", model: ["@smol"] },
			settings: Settings.isolated({
				modelRoles: { default: "slow/opus", smol: "fast/hy3" },
				"retry.fallbackChains": { default: ["slow/opus-backup"], ...(smolChain ? { smol: smolChain } : {}) },
			}),
		});

		expect(role).toBe("fast/hy3");
		expect(chains?.["subagent:alias"]).toEqual([...expected]);
		expect(chains?.default).toEqual(["slow/opus-backup"]);
	});

	it("inherits the aliased role's chain when the spawn path pre-expands the alias", async () => {
		// structured-subagent resolves `@task` to a concrete selector and carries the role in `modelRole`;
		// re-deriving the role from the expanded patterns yields nothing.
		const { chains } = await spawnChild(
			"pre-expanded",
			[model("task-provider", "sonnet"), model("default-provider", "opus")],
			{
				agent: { ...taskAgent, model: ["@task"] },
				modelOverride: ["task-provider/sonnet"],
				modelRole: "task",
				settings: Settings.isolated({
					modelRoles: { default: "default-provider/opus", task: "task-provider/sonnet" },
					"retry.fallbackChains": {
						default: ["task-provider/sonnet", "default-provider/sol"],
						task: ["task-provider/sonnet"],
					},
				}),
			},
		);

		expect(chains?.["subagent:pre-expanded"]).toEqual(["task-provider/sonnet"]);
	});

	it.each([
		{
			policy: { disabledProviders: ["fallback"] },
			excluded: [[FALLBACK, "disabled-provider"]],
		},
		{
			policy: { "models.offline": true },
			excluded: [
				[FALLBACK, "offline-provider"],
				["missing/model", "unresolved-model"],
			],
		},
	])("explains why $policy excludes selectors from the child chain", async ({ policy, excluded }) => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const backup = "primary/backup";
		const { chains } = await spawnChild(
			"filtered-chain",
			[model("primary", "bad-runtime-model"), model("primary", "backup"), model("fallback", "working-model")],
			{
				modelOverride: [PRIMARY],
				modelRole: "task",
				parentActiveProvider: "primary",
				settings: Settings.isolated({
					modelRoles: { task: PRIMARY },
					"retry.fallbackChains": { task: [FALLBACK, "missing/model", backup] },
					...policy,
				}),
			},
		);
		expect(chains?.["subagent:filtered-chain"]).toEqual(
			policy["models.offline"] ? [backup] : ["missing/model", backup],
		);
		for (const [selector, reason] of excluded) {
			expect(warn).toHaveBeenCalledWith("Subagent retry fallback entry excluded", {
				id: "filtered-chain",
				role: "task",
				selector,
				reason,
			});
		}
	});

	it("does not inherit the default chain when multiple requested models collapse to one candidate", async () => {
		const { chains, role } = await spawnChild("collapsed", [local, sol], {
			modelOverride: ["missing/provider", "lm-studio/local-reviewer"],
			settings: settingsWith(
				{ "retry.fallbackChains": { default: ["openai-codex/gpt-5.6-sol"] } },
				"openai-codex/gpt-5.6-sol",
			),
		});

		expect(role).toBeUndefined();
		expect(chains).toEqual({ default: ["openai-codex/gpt-5.6-sol"] });
	});

	it("keeps a single local subagent model pinned without a configured fallback chain", async () => {
		const { role } = await spawnChild("pinned", [local, sol], {
			modelOverride: "lm-studio/local-reviewer",
			parentActiveModelPattern: "openai-codex/gpt-5.6-sol",
		});

		expect(role).toBeUndefined();
	});

	it("leaves malformed default fallback entries for child validation", async () => {
		const { chains, role } = await spawnChild("malformed", [local], {
			modelOverride: "lm-studio/local-reviewer",
			settings: Settings.isolated({ "retry.fallbackChains": { default: [123] } as never }),
		});

		expect(chains).toEqual({ default: [123] });
		expect(role).toBeUndefined();
	});

	it("preserves upstream routing selectors in the child retry fallback chain", async () => {
		const { chains } = await spawnChild("routed", [model("openrouter", "z-ai/glm-4.7")], {
			modelOverride: ["openrouter/z-ai/glm-4.7@cerebras", "openrouter/z-ai/glm-4.7@fireworks"],
		});

		expect(chains?.["subagent:routed"]).toEqual(["openrouter/z-ai/glm-4.7@fireworks"]);
	});

	it("defers unresolved explicit subagent model selectors instead of picking an available default", async () => {
		const { options } = await spawnChild("deferred", [model("zai", "glm-5.2")], {
			modelOverride: ["openai-codex/gpt-5.5:auto"],
			parentActiveModelPattern: "openai-codex/gpt-5.5",
			settings: Settings.isolated({ "retry.fallbackChains": { default: ["openai-codex/gpt-5.6-sol"] } }),
		});

		expect(options?.model).toBeUndefined();
		expect(options).toMatchObject({
			modelPattern: ["openai-codex/gpt-5.5:auto"],
			modelPatternParentFallback: "openai-codex/gpt-5.5",
			modelPatternFallbackRole: "subagent:deferred",
			modelPatternDefaultFallbackChain: ["openai-codex/gpt-5.6-sol"],
		});
	});
});

describe("subagent runtime fallback on a real provider error", () => {
	const MOCK_API_SOURCE = "test/subagent-retry-fallback";
	const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
	const OVERLOADED = "overloaded_error: provider returned error 503";
	let savedEnv: Record<string, string | undefined> = {};
	let root: string;

	function restoreEnvValue(key: string, value: string | undefined): void {
		if (value === undefined) {
			delete process.env[key];
			delete Bun.env[key];
			return;
		}
		process.env[key] = value;
		Bun.env[key] = value;
	}

	beforeEach(async () => {
		savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-empty-fallback-chain-"));
		// Project discovery walks up from cwd to os.homedir(); keep both inside the fake HOME.
		const home = path.join(root, "home");
		await fs.mkdir(path.join(home, "work"), { recursive: true });
		restoreEnvValue("HOME", home);
		vi.spyOn(os, "homedir").mockReturnValue(home);
		setAgentDir(path.join(home, ".omp", "agent"));
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		registerMockApi(MOCK_API_SOURCE);
	});

	afterEach(async () => {
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		unregisterCustomApis(MOCK_API_SOURCE);
		vi.restoreAllMocks();
		for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
		__resetDirsFromEnvForTests();
		// The child opened agent.db and models.db under root; Windows cannot delete open files.
		AgentStorage.close();
		closeModelCache();
		await removeWithRetries(root);
	});

	/**
	 * Spawns a real `pinned-worker` child whose role shares the `default` model. The primary
	 * fails every request with a retryable error; `default`'s chain names a fallback that yields.
	 */
	async function runPinnedWorker(
		id: string,
		roleChain: readonly string[] | undefined,
		options?: { failure: string; suppressed: string; fallbackOn: RetrySettings["fallbackOn"] },
	) {
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("primary", "test-key");
		authStorage.keys.setRuntime("fallback", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const primary = createMockModel({
			provider: "primary",
			id: "bad-runtime-model",
			handler: () => ({ throw: options?.failure ?? OVERLOADED }),
		});
		const fallback = createMockModel({
			provider: "fallback",
			id: "working-model",
			handler: context =>
				context.messages.at(-1)?.role === "toolResult"
					? { content: ["ok"] }
					: { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "recovered" } }] },
		});
		const cooling = createMockModel({
			provider: "primary",
			id: "cooling-model",
			handler: () => ({ throw: OVERLOADED }),
		});
		const mocks = [primary, cooling, fallback];
		const find = modelRegistry.find.bind(modelRegistry);
		vi.spyOn(modelRegistry, "find").mockImplementation(
			(provider, modelId) => mocks.find(m => m.provider === provider && m.id === modelId) ?? find(provider, modelId),
		);
		const hasProvider = modelRegistry.hasProvider.bind(modelRegistry);
		vi.spyOn(modelRegistry, "hasProvider").mockImplementation(
			provider => mocks.some(m => m.provider === provider) || hasProvider(provider),
		);
		const available = modelRegistry.getAvailable.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [...mocks, ...available(kind)]);
		if (options) modelRegistry.suppressSelector(options.suppressed, Date.now() + 300_000);
		try {
			const result = await runSubprocess({
				cwd: path.join(root, "home", "work"),
				agent: { ...taskAgent, name: "pinned-worker", tools: ["read"], model: ["@pinned-worker"] },
				task: "work",
				index: 0,
				id,
				modelOverride: [PRIMARY],
				modelRole: "pinned-worker",
				authStorage,
				modelRegistry,
				settings: Settings.isolated({
					"task.agentIdleTtlMs": 0,
					"compaction.enabled": false,
					"retry.baseDelayMs": 1,
					"retry.maxRetries": 2,
					...(options && { "retry.fallbackOn": options.fallbackOn, "retry.usageAwareFallback": true }),
					"todo.enabled": false,
					"todo.reminders": false,
					"advisor.enabled": false,
					modelRoles: { default: PRIMARY, "pinned-worker": PRIMARY },
					"retry.fallbackChains": { default: [FALLBACK], ...(roleChain ? { "pinned-worker": roleChain } : {}) },
				}),
				enableLsp: false,
				enableMCP: false,
				enableIrc: false,
			});
			return {
				result,
				primaryRequests: primary.calls.length,
				coolingRequests: cooling.calls.length,
				fallbackRequests: fallback.calls.length,
			};
		} finally {
			authStorage.close();
		}
	}

	it("surfaces the primary's error without a fallback request when the role chain is explicitly empty", async () => {
		const { result, primaryRequests, fallbackRequests } = await runPinnedWorker("EmptyRoleChain", []);
		expect(primaryRequests).toBeGreaterThan(0);
		expect(fallbackRequests).toBe(0);
		expect(result.exitCode).not.toBe(0);
		expect(result.resolvedModelIsFallback).toBeFalsy();
		expect(result.error).toContain(OVERLOADED);
	});

	const coolingSelector = "primary/cooling-model";
	it.each([
		{ outcome: "uses the later model", chain: [coolingSelector, FALLBACK], serves: true },
		{ outcome: "returns the original error when the chain ends", chain: [coolingSelector], serves: false },
	])("$outcome after an empty-balance 402 and a sibling's cooldown", async ({ chain, serves }) => {
		const info = vi.spyOn(logger, "info").mockImplementation(() => {});
		const failure =
			"402 Your OpenCode Go limit is used up. Use balance is on, but the workspace balance is empty. (type=invalid_request_error)";
		const { result, primaryRequests, coolingRequests } = await runPinnedWorker("GoBalance", chain, {
			failure,
			suppressed: coolingSelector,
			fallbackOn: "usage-limit",
		});
		expect(primaryRequests).toBe(1);
		expect(coolingRequests).toBe(0);
		if (serves) {
			expect(result.exitCode).toBe(0);
			expect(result.resolvedModel).toBe(FALLBACK);
		} else {
			expect(result.exitCode).not.toBe(0);
			expect(result.error).toContain(failure);
		}
		expect(info).toHaveBeenCalledWith("retry_fallback_skipped", {
			role: "subagent:GoBalance",
			from: PRIMARY,
			candidate: coolingSelector,
			reason: "cooldown",
		});
	});

	it("recovers on the inherited default fallback when the role has no chain", async () => {
		const { result, fallbackRequests } = await runPinnedWorker("UnsetRoleChain", undefined);
		expect(fallbackRequests).toBeGreaterThan(0);
		expect(result.exitCode).toBe(0);
		expect(result.resolvedModel).toBe(FALLBACK);
		expect(result.resolvedModelIsFallback).toBe(true);
	});
});
