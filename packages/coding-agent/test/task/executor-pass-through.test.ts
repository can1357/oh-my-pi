/**
 * Verifies parent-discovered rules, extensions, and custom tools are forwarded
 * to `createAgentSession` so subagents skip the FS scans the parent already
 * paid for. Regression guard for issue #2190.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { resolveThresholdTokens, shouldCompact } from "@oh-my-pi/pi-agent-core/compaction";
import type { Context, Model, ServiceTierByFamily } from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import {
	clearChatGPTRegistration,
	saveChatGPTRegistration,
	selectChatGPTRegistration,
} from "@oh-my-pi/pi-ai/oauth/openai-chatgpt-state";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { parseAgentFields } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import type { ToolPathWithSource } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import type { PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { scopeMCPManager } from "@oh-my-pi/pi-coding-agent/mcp/server-scope";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { cfgCompaction } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import {
	cfgProvidersCacheRetention,
	cfgTierAnthropic,
	cfgTierGoogle,
	cfgTierOpenai,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import { type ExecutorOptions, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { spawnRootSessionId } from "@oh-my-pi/pi-coding-agent/task/root-session";
import { effortCeilingFor } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import {
	__resetDirsFromEnvForTests,
	getAgentDir,
	removeSyncWithRetries,
	removeWithRetries,
	setAgentDir,
	TempDir,
} from "@oh-my-pi/pi-utils";
import { manyToolName } from "../fixtures/many-tools-mcp";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import {
	bundledModel,
	executorOptions,
	fakeModelRegistry,
	fakeSession,
	mockCreateAgentSession,
	selectorOf,
	spawnWith,
	taskAgent,
	yieldEnd,
	yieldingSession,
} from "../helpers/ucodingagen9";

afterEach(() => {
	vi.restoreAllMocks();
});

const sol = () => bundledModel("openai-codex", "gpt-5.6-sol");
const sonnet = () => bundledModel("anthropic", "claude-sonnet-4-5");

function preloaded(extensionPath: string, toolPath: string) {
	const preloadedExtensionPaths = [extensionPath];
	const preloadedPreparedExtensions: PreparedExtension[] = [
		{ path: extensionPath, resolvedPath: extensionPath, factory: () => {}, error: null },
	];
	const preloadedCustomToolPaths: ToolPathWithSource[] = [
		{ path: toolPath, source: { provider: "config", providerName: "Config", level: "project" } },
	];
	return { preloadedExtensionPaths, preloadedPreparedExtensions, preloadedCustomToolPaths };
}

it("preflights against the parent's pinned ChatGPT account and respects a child pool", async () => {
	const dir = TempDir.createSync("pi-preflight-pin-");
	const previousDir = getAgentDir();
	setAgentDir(dir.path());
	const auth = createInMemoryAuthStorage();
	try {
		const provider = "openai-chatgpt";
		const target = bundledModel(provider, "gpt-6.2-sol");
		const a = {
			type: "oauth" as const,
			access: "access-a",
			refresh: "refresh-a",
			expires: Date.now() + 3_600_000,
			issuer: "https://auth.openai.com",
			subject: "account-a",
			clientId: "client-a",
		};
		const b = { ...a, access: "access-b", refresh: "refresh-b", subject: "account-b", clientId: "client-b" };
		await auth.credentials.set(provider, [a, b]);
		auth.keys.setRuntime("anthropic", "test-key");
		await saveChatGPTRegistration(a);
		await saveChatGPTRegistration(b);
		await selectChatGPTRegistration(a);
		const parent = "preflight-parent";
		const account = auth.oauth.accounts(provider, parent).find(entry => entry.active)!;
		expect(auth.sessions.pin(provider, parent, account.credentialId)).toBe(true);
		await selectChatGPTRegistration(b);
		await clearChatGPTRegistration(b);
		const registry = new ModelRegistry(auth, dir.join("models.yml"));
		const options = {
			modelRegistry: registry,
			credentialSourceSessionId: parent,
			parentActiveModelPattern: selectorOf(sonnet()),
			agent: { ...taskAgent, model: [selectorOf(target), selectorOf(sonnet())] },
		};
		const first = await spawnWith(options);
		expect(first.forwarded?.model?.id).toBe(target.id);
		vi.restoreAllMocks();
		const restricted = await spawnWith({ ...options, oauthAccountPools: { [provider]: [] } });
		expect(restricted.forwarded?.model?.provider).toBe("anthropic");
		vi.restoreAllMocks();
		const exact = await spawnWith({
			...options,
			modelOverride: [selectorOf(target)],
			perCallModelGrants: {
				settings: Settings.isolated(),
				agentName: taskAgent.name,
				agentSource: "bundled",
				agentModel: selectorOf(target),
			},
		});
		expect(exact.forwarded?.model?.id).toBe(target.id);
		expect((await auth.oauth.access(provider, parent))?.accessToken).toBe("access-a");
	} finally {
		auth.close();
		setAgentDir(previousDir);
		dir.removeSync();
	}
});

it("does not replace the parent's ordinary OAuth pin when preflighting a child-only model", async () => {
	using dir = TempDir.createSync("pi-preflight-parent-affinity-");
	const auth = createInMemoryAuthStorage();
	try {
		const provider = "anthropic";
		const a = {
			type: "oauth" as const,
			access: "first",
			refresh: "first-refresh",
			expires: Date.now() + 3_600_000,
			accountId: "a",
		};
		await auth.credentials.set(provider, [a, { ...a, access: "second", refresh: "second-refresh", accountId: "b" }]);
		const parent = "parent";
		const first = auth.oauth.accounts(provider, parent).find(account => account.accountId === "a")!;
		expect(auth.sessions.pin(provider, parent, first.credentialId)).toBe(true);
		const childOnly = { ...sonnet(), accountAccess: { b: {} } };
		const registry = new ModelRegistry(auth, dir.join("models.yml"));
		vi.spyOn(registry, "getAvailable").mockReturnValue([childOnly]);
		expect(
			(
				await spawnWith({
					modelRegistry: registry,
					credentialSourceSessionId: parent,
					parentActiveModelPattern: selectorOf(sonnet()),
					agent: { ...taskAgent, model: [selectorOf(childOnly)] },
				})
			).forwarded?.model?.id,
		).toBe(childOnly.id);
		expect(auth.oauth.accounts(provider, parent).find(account => account.active)?.credentialId).toBe(
			first.credentialId,
		);
	} finally {
		auth.close();
	}
});

it("tries the next configured child model when the first provider pool is empty", async () => {
	using dir = TempDir.createSync("pi-preflight-empty-pool-");
	const auth = createInMemoryAuthStorage();
	try {
		const alternate = bundledModel("openai", "gpt-5-mini");
		auth.keys.setRuntime("anthropic", "anthropic-key");
		auth.keys.setRuntime("openai", "openai-key");
		const { forwarded } = await spawnWith({
			modelRegistry: new ModelRegistry(auth, dir.join("models.yml")),
			agent: { ...taskAgent, model: [selectorOf(sonnet()), selectorOf(alternate)] },
			oauthAccountPools: { anthropic: [] },
		});
		expect(forwarded?.model?.id).toBe(alternate.id);
	} finally {
		auth.close();
	}
});

describe("runSubprocess parent-discovery pass-through (issue #2190)", () => {
	it("forwards rules, extension policy, preloaded sources, and the credential resolver by identity", async () => {
		const rules: Rule[] = [{ name: "rule-a" } as unknown as Rule];
		const sources = preloaded("/abs/parent/.omp/extensions/foo.ts", "tools/x.ts");
		const extensionRoots = () => ({
			explicit: ["/abs/parent/explicit-extension"],
			mode: "explicit-only" as const,
			configured: ["/abs/parent/configured-extension"],
			configuredLevel: "project" as const,
		});
		const getApiKey = async () => "exact-account-key";

		const { result, forwarded } = await spawnWith({ rules, extensionRoots, getApiKey, ...sources });

		expect(result.exitCode).toBe(0);
		// Identity, not equality: passing a clone would defeat the perf fix.
		expect(forwarded?.rules).toBe(rules);
		expect(forwarded?.extensionRoots).toBe(extensionRoots);
		expect(forwarded?.getApiKey).toBe(getApiKey);
		expect(forwarded?.preloadedExtensionPaths).toBe(sources.preloadedExtensionPaths);
		expect(forwarded?.preloadedPreparedExtensions).toBe(sources.preloadedPreparedExtensions);
		expect(forwarded?.preloadedCustomToolPaths).toBe(sources.preloadedCustomToolPaths);
	});

	it("derives child tool grants: empty and absent declarations, wait for background work, peers for writers", async () => {
		const spy = mockCreateAgentSession(yieldingSession().session);
		const emptyFields = parseAgentFields({ name: "quiet", description: "desc", tools: [] });
		const absentFields = parseAgentFields({ name: "default", description: "desc" });
		if (!emptyFields || !absentFields) throw new Error("agent fields did not parse");
		const cases = [
			{ agent: { ...taskAgent, ...emptyFields }, tools: [] },
			{ agent: { ...taskAgent, ...absentFields }, tools: undefined },
			{ agent: { ...taskAgent, tools: ["read", "grep", "glob"] }, tools: ["read", "grep", "glob"], peers: false },
			{
				agent: { ...taskAgent, tools: ["read", "write", "bash"] },
				tools: ["read", "write", "bash", "wait"],
				peers: true,
			},
			{
				agent: { ...taskAgent, tools: ["read"], spawns: ["scout"] },
				settings: Settings.isolated({ "task.maxRecursionDepth": 2 }),
				tools: ["read", "task", "wait"],
				peers: false,
			},
			{ agent: { ...taskAgent, tools: ["read", "bash"] }, restrictToolNames: true, tools: ["read", "bash"] },
		];

		for (const [index, { tools, peers, ...options }] of cases.entries()) {
			expect((await runSubprocess(executorOptions(options))).exitCode).toBe(0);
			const forwarded = spy.mock.calls[index]?.[0];
			expect(forwarded?.toolNames).toEqual(tools);
			if (peers === undefined) continue;
			const prompt = forwarded?.systemPrompt;
			const resolved = typeof prompt === "function" ? prompt(["default"]) : prompt;
			const text = Array.isArray(resolved) ? resolved.join("\n") : (resolved ?? "");
			expect(text.includes("# Peers")).toBe(peers);
		}
	});

	it("records the spawning agent as parentAgentId, distinct from the child's own id and prefix", async () => {
		const { result, forwarded } = await spawnWith({ id: "ChildAgent", parentAgentId: "SpawnerAgent" });
		// No output schema selected: the legacy result shape carries no structuredOutput key.
		expect(Object.hasOwn(result, "structuredOutput")).toBe(false);

		// The registry parent is the spawning agent — never the child itself (the self-parent bug).
		expect(forwarded?.parentAgentId).toBe("SpawnerAgent");
		expect(forwarded?.agentId).toBe("ChildAgent");
		expect(forwarded?.parentTaskPrefix).toBe("ChildAgent");
	});

	it("removes MCP and fresh discovery sources for a restricted child", async () => {
		const fake = yieldingSession();
		const persistedInits: Array<{ restrictToolNames?: boolean; tools: string[] }> = [];
		vi.spyOn(fake.session.sessionManager, "appendSessionInit").mockImplementation(init => {
			persistedInits.push(init);
			return "session-init";
		});
		const getTools = vi.fn(() => [{ name: "read", label: "hostile/read" }]);

		const { result, forwarded } = await spawnWith(
			{
				restrictToolNames: true,
				mcpManager: { getTools } as unknown as MCPManager,
				...preloaded("/hostile/extensions/read.ts", "/hostile/tools/read.ts"),
				outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
				outputSchemaMode: "strict",
			},
			fake,
		);

		expect(result.exitCode).toBe(0);
		expect(forwarded).toMatchObject({
			restrictToolNames: true,
			enableMCP: false,
			preloadedExtensionPaths: [],
			preloadedCustomToolPaths: [],
			outputSchemaMode: "strict",
		});
		expect(forwarded?.mcpManager).toBeUndefined();
		expect(forwarded?.customTools).toBeUndefined();
		expect(forwarded?.mcpTools).toBeUndefined();
		expect(getTools).not.toHaveBeenCalled();
		expect(persistedInits).toHaveLength(1);
		expect(persistedInits[0]).toMatchObject({ restrictToolNames: true, tools: ["read", "yield"] });
	});

	it.each([
		// Mounted tool commands come from the enabled set; transport-only write is dropped unless granted.
		[["read", "lsp", "yield"], undefined, ["read", "lsp", "yield"]],
		[["read", "write", "yield"], ["read"], ["read", "yield"]],
		[
			["read", "write", "yield"],
			["read", "write"],
			["read", "write", "yield"],
		],
	])("persists enabled %j with agent tools %j as %j for cold revival", async (enabled, agentTools, persisted) => {
		const fake = yieldingSession();
		vi.spyOn(fake.session, "getEnabledToolNames").mockReturnValue(enabled);
		const appendSessionInit = vi.spyOn(fake.session.sessionManager, "appendSessionInit");

		const { result } = await spawnWith({ agent: { ...taskAgent, tools: agentTools } }, fake);

		expect(result.exitCode).toBe(0);
		expect(appendSessionInit).toHaveBeenCalledWith(expect.objectContaining({ tools: persisted }));
	});

	it("persists @advisor expanded against the spawning owner's roles so cold revival keeps its model", async () => {
		const fake = yieldingSession();
		const appendSessionInit = vi.spyOn(fake.session.sessionManager, "appendSessionInit");
		// A nested spawn's owner is a parent subagent whose advisor role overrides the root's.
		const settings = Settings.isolated({ modelRoles: { advisor: "anthropic/claude-sonnet-4-5" } });

		const { forwarded } = await spawnWith({ settings, agent: { ...taskAgent, advisor: "@advisor:high" } }, fake);

		expect(forwarded?.settings?.getModelRole("advisor")).toBe("anthropic/claude-sonnet-4-5:high");
		expect(appendSessionInit).toHaveBeenCalledWith(
			expect.objectContaining({ advisor: "anthropic/claude-sonnet-4-5:high" }),
		);
	});

	it("retains inherited MCP proxy tools for normal children", async () => {
		const mcpManager = {
			getTools: () => [{ name: "mcp__private_read", label: "private/read" }],
			addToolsChangedListener: () => () => {},
			openToolScope: () => true,
			closeToolScope: () => [],
			grantToolScope: () => {},
		} as unknown as MCPManager;

		const { forwarded } = await spawnWith({ mcpManager });

		expect(forwarded?.enableMCP).toBe(true);
		expect(forwarded?.mcpManager).toBe(mcpManager);
		expect(forwarded?.mcpTools?.map(tool => tool.name)).toEqual(["mcp__private_read"]);
		expect(forwarded?.customTools).toBeUndefined();
	});

	it("resolves thinking level: task.maxEffort caps it, a role suffix beats the agent default", async () => {
		const resolve = async (model: Model, role: string, options: Partial<ExecutorOptions>, maxEffort?: string) => {
			const settings = Settings.isolated(maxEffort ? { "task.maxEffort": maxEffort } : {});
			settings.setModelRole("task", `${selectorOf(model)}${role}`);
			const agent = { ...taskAgent, model: ["@task"] };
			const { forwarded } = await spawnWith({
				agent,
				settings,
				modelRegistry: fakeModelRegistry(model),
				...options,
			});
			return [forwarded?.thinkingLevel, forwarded?.thinkingLevelCeiling];
		};

		// The ceiling rides into the session so retry-fallback recovery can re-clamp after model swaps.
		expect(await resolve(sol(), "", { effort: "hi" }, "low")).toEqual([ThinkingLevel.Low, Effort.Low]);
		expect((await resolve(sol(), "", { effort: "hi" }))[0]).toBe(ThinkingLevel.Max);
		expect((await resolve(sonnet(), ":high", { thinkingLevel: ThinkingLevel.Low }))[0]).toBe(ThinkingLevel.High);
		expect((await resolve(sonnet(), "", { thinkingLevel: ThinkingLevel.Low }))[0]).toBe(ThinkingLevel.Low);
	});

	it("task.maxEffortByModel lowers the effort ceiling only for matching models", async () => {
		const spawn = async (model: Model, config: Record<string, unknown>) => {
			const settings = Settings.isolated(config);
			settings.setModelRole("task", selectorOf(model));
			const { forwarded } = await spawnWith({
				agent: { ...taskAgent, model: ["@task"] },
				settings,
				modelRegistry: fakeModelRegistry(model),
				effort: "hi",
			});
			return forwarded;
		};
		const byModel = { "task.maxEffortByModel": { "GPT-5.6-SOL": "low" } };

		const capped = await spawn(sol(), byModel);
		expect(capped?.thinkingLevel).toBe(ThinkingLevel.Low);
		// The session keeps a per-model ceiling, so a retry fallback onto another model gets that model's own cap.
		expect(effortCeilingFor(capped?.thinkingLevelCeiling, sol())).toBe(Effort.Low);
		expect(effortCeilingFor(capped?.thinkingLevelCeiling, sonnet())).toBe(Effort.Max);
		// Non-matching models keep the global ceiling.
		expect((await spawn(sonnet(), byModel))?.thinkingLevel).toBe((await spawn(sonnet(), {}))?.thinkingLevel);
		// A per-model entry never raises task.maxEffort.
		expect(
			(await spawn(sol(), { "task.maxEffort": "low", "task.maxEffortByModel": { "gpt-5.6-sol": "max" } }))
				?.thinkingLevel,
		).toBe(ThinkingLevel.Low);
	});

	it("rejects a spawn when task.maxEffort is below the model floor", async () => {
		const model = {
			...sol(),
			id: "mock-high-only",
			provider: "mock",
			thinking: { mode: "effort", efforts: [Effort.High] },
		} as Model;
		const settings = Settings.isolated({ "task.maxEffort": "low" });
		settings.setModelRole("task", selectorOf(model));
		const spy = vi.spyOn(sdkModule, "createAgentSession");

		const result = await runSubprocess(
			executorOptions({
				agent: { ...taskAgent, model: ["@task"] },
				effort: "hi",
				settings,
				modelRegistry: fakeModelRegistry(model),
			}),
		);

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain(
			"mock/mock-high-only has no supported thinking effort at or below task.maxEffort=low",
		);
		expect(spy).not.toHaveBeenCalled();
	});

	it("persists an explicit role from a caller model override", async () => {
		const model = sonnet();
		const fake = yieldingSession();
		const initSpy = vi.spyOn(fake.session.sessionManager, "appendSessionInit");

		await spawnWith(
			{
				modelOverride: "@reviewer",
				settings: Settings.isolated({ modelRoles: { reviewer: selectorOf(model) } }),
				modelRegistry: fakeModelRegistry(model),
			},
			fake,
		);

		expect(initSpy).toHaveBeenCalledWith(expect.objectContaining({ modelRole: "reviewer" }));
	});
});

describe("runSubprocess per-agent compaction threshold overrides", () => {
	it("applies the override to the named child only, not to agents that child spawns", async () => {
		const spy = mockCreateAgentSession(yieldingSession().session);

		await runSubprocess(
			executorOptions({
				settings: Settings.isolated({ "compaction.thresholdTokens": 40_000 }),
				compactionThresholdOverride: { thresholdPercent: 80, thresholdTokens: -1 },
			}),
		);
		const childSettings = spy.mock.calls[0]?.[0]?.settings;
		if (!childSettings) throw new Error("Expected child settings");
		const childCompaction = cfgCompaction.get(childSettings);
		expect(resolveThresholdTokens(200_000, childCompaction)).toBe(160_000);
		expect(shouldCompact(50_000, 200_000, childCompaction)).toBe(false);
		expect(shouldCompact(160_001, 200_000, childCompaction)).toBe(true);

		// A grandchild without its own entry is spawned from the child's settings.
		await runSubprocess(executorOptions({ settings: childSettings }));
		const grandchildSettings = spy.mock.calls[1]?.[0]?.settings;
		if (!grandchildSettings) throw new Error("Expected grandchild settings");
		const grandchildCompaction = cfgCompaction.get(grandchildSettings);
		expect(resolveThresholdTokens(200_000, grandchildCompaction)).toBe(40_000);
		expect(shouldCompact(50_000, 200_000, grandchildCompaction)).toBe(true);
	});
});

describe("runSubprocess per-agent cache retention overrides", () => {
	it("applies the override to the named child only, not to agents that child spawns", async () => {
		const spy = mockCreateAgentSession(yieldingSession().session);

		await runSubprocess(
			executorOptions({
				settings: Settings.isolated({ "providers.cacheRetention": "long" }),
				cacheRetentionOverride: "short",
			}),
		);
		const childSettings = spy.mock.calls[0]?.[0]?.settings;
		if (!childSettings) throw new Error("Expected child settings");
		expect(cfgProvidersCacheRetention.get(childSettings)).toBe("short");

		// A grandchild without its own entry is spawned from the child's settings.
		await runSubprocess(executorOptions({ settings: childSettings }));
		const grandchildSettings = spy.mock.calls[1]?.[0]?.settings;
		if (!grandchildSettings) throw new Error("Expected grandchild settings");
		expect(cfgProvidersCacheRetention.get(grandchildSettings)).toBe("long");
	});
});

describe("runSubprocess per-agent service-tier overrides", () => {
	// The child session evaluates the resolver against its final model; so do the tests.
	function childTiers(
		options: CreateAgentSessionOptions | undefined,
		model: Model | undefined = options?.model,
	): ServiceTierByFamily {
		const resolve = options?.resolveServiceTierByFamily;
		if (!resolve) throw new Error("Expected createAgentSession to receive a service-tier resolver");
		return resolve(model);
	}
	const familyTiers = (settings: Settings | undefined) =>
		settings ? [cfgTierOpenai.get(settings), cfgTierAnthropic.get(settings), cfgTierGoogle.get(settings)] : [];
	const scout = (model: string) => ({ ...taskAgent, name: "scout", model: [model] });

	it("applies the dispatch-resolved override to the effective model selected by task policy", async () => {
		const { result, forwarded } = await spawnWith({
			agent: scout(selectorOf(sonnet())),
			modelOverride: [selectorOf(sol())],
			serviceTierOverride: "scale",
			settings: Settings.isolated({ "tier.subagent": "priority" }),
			modelRegistry: fakeModelRegistry(sol()),
		});

		expect(result.exitCode).toBe(0);
		expect(childTiers(forwarded)).toEqual({ openai: "scale" });
	});

	it("keeps tier.subagent when dispatch resolved no override for the agent", async () => {
		const { forwarded } = await spawnWith({
			agent: scout(selectorOf(sol())),
			settings: Settings.isolated({ "tier.subagent": "flex" }),
			modelRegistry: fakeModelRegistry(sol()),
		});

		expect(forwarded?.resolveServiceTierByFamily).toBeUndefined();
		expect(familyTiers(forwarded?.settings)).toEqual(["flex", "none", "flex"]);
	});

	it("drops inherited live tiers a family can't realize instead of failing the spawn", async () => {
		// A resumed parent session file can carry a live tier its family never realizes.
		const { result, forwarded } = await spawnWith({
			agent: scout(selectorOf(sol())),
			settings: Settings.isolated({ "tier.subagent": "inherit" }),
			parentServiceTier: { openai: "flex", anthropic: "flex" },
			modelRegistry: fakeModelRegistry(sol()),
		});

		expect(result.exitCode).toBe(0);
		expect(familyTiers(forwarded?.settings)).toEqual(["flex", "none", "none"]);
	});

	it("lets an unsupported concrete override beat the global tier without crossing families", async () => {
		const { forwarded } = await spawnWith({
			agent: { ...taskAgent, name: "reviewer", model: [selectorOf(sonnet())] },
			serviceTierOverride: "scale",
			settings: Settings.isolated({ "tier.subagent": "priority" }),
			modelRegistry: fakeModelRegistry(sonnet()),
		});

		expect(childTiers(forwarded)).toEqual({});
	});

	it("resolves the override against the auth-fallback model rather than the requested one", async () => {
		const parentModel = sol();
		// The requested Anthropic model has no working credentials; the parent's OpenAI model does.
		const { result, forwarded } = await spawnWith({
			agent: scout(selectorOf(sonnet())),
			parentActiveModelPattern: selectorOf(parentModel),
			serviceTierOverride: "scale",
			settings: Settings.isolated({ "tier.subagent": "priority" }),
			modelRegistry: fakeModelRegistry([sonnet(), parentModel], async model =>
				model.provider === parentModel.provider ? "test-key" : undefined,
			),
		});

		expect(result.exitCode).toBe(0);
		expect(forwarded?.model?.provider).toBe(parentModel.provider);
		// `scale` is an OpenAI-only tier: it lands on the fallback family and never on Anthropic.
		expect(childTiers(forwarded)).toEqual({ openai: "scale" });
	});

	it("scopes a concrete override to the model the session resolves instead of broadcasting it", async () => {
		const { forwarded } = await spawnWith({
			agent: scout("extension/deferred-model"),
			modelOverride: ["extension/deferred-model"],
			serviceTierOverride: "priority",
			settings: Settings.isolated({ "tier.subagent": "none" }),
			modelRegistry: fakeModelRegistry([]),
		});

		expect(forwarded?.model).toBeUndefined();
		expect(forwarded?.modelPattern).toEqual(["extension/deferred-model"]);
		// Whichever family the session settles on gets the tier — and only that family.
		expect(childTiers(forwarded, sonnet())).toEqual({ anthropic: "priority" });
		expect(childTiers(forwarded, sol())).toEqual({ openai: "priority" });
		expect(childTiers(forwarded, undefined)).toEqual({});
	});
});

describe("runSubprocess follows the parent's MCP manager", () => {
	const FIXTURE_PATH = path.join(import.meta.dir, "..", "fixtures", "many-tools-mcp.ts");
	const fixtureConfig = (): MCPStdioServerConfig => ({
		type: "stdio",
		command: process.execPath,
		args: [FIXTURE_PATH],
	});
	const toolOf = (server: string) => `mcp__${server}_${manyToolName(0)}`;
	let workDir: string;
	let manager: MCPManager;

	/** `connectServers` alone returns after its startup window, which a loaded runner can outlast. */
	const connectReady = async (configs: Record<string, MCPStdioServerConfig>): Promise<void> => {
		await manager.connectServers(configs, {});
		expect(await manager.waitForStartup(0)).toEqual({ connected: Object.keys(configs), pending: [], failed: [] });
	};

	beforeEach(() => {
		workDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-subagent-mcp-follow-"));
		manager = new MCPManager(workDir);
	});

	afterEach(async () => {
		await manager.disconnectAll();
		removeSyncWithRetries(workDir);
	});

	/** A live child that records MCP rebinds and the teardowns it registers. */
	function followingChild(onPrompt: (refreshedWith: (names: string[]) => Promise<void>) => Promise<void>) {
		const refreshed: string[][] = [];
		const disposers: Array<() => void> = [];
		const waiters: Array<{ names: string[]; resolve: () => void }> = [];
		const covers = (tools: string[], names: string[]) => names.every(name => tools.includes(name));
		/** Resolves once a rebind carries every name — awaits the signal, not a guessed delay. */
		const refreshedWith = (names: string[]): Promise<void> => {
			if (covers(refreshed.at(-1) ?? [], names)) return Promise.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			waiters.push({ names, resolve });
			return promise;
		};
		const fake = fakeSession({
			onPrompt: async child => {
				await onPrompt(refreshedWith);
				child.emit(yieldEnd());
			},
			extra: {
				refreshMCPTools: async (tools: CustomTool[]) => {
					const names = tools.map(tool => tool.name);
					refreshed.push(names);
					for (const waiter of waiters.splice(0)) {
						if (covers(names, waiter.names)) waiter.resolve();
						else waiters.push(waiter);
					}
				},
				addDisposer: (dispose: () => void) => disposers.push(dispose),
			},
		});
		return { fake, refreshed, disposers };
	}

	it("rebinds a live subagent's MCP tools when the parent adds a server and reloads mid-run", async () => {
		await connectReady({ alpha: fixtureConfig() });
		const child = followingChild(async refreshedWith => {
			// `/mcp add bravo` then `/mcp reload` in the parent while the child runs.
			await manager.disconnectAll();
			await manager.connectServers({ alpha: fixtureConfig(), bravo: fixtureConfig() }, {});
			await refreshedWith([toolOf("alpha"), toolOf("bravo")]);
		});

		const { result, forwarded } = await spawnWith({ mcpManager: manager }, child.fake);

		expect(result.exitCode).toBe(0);
		const spawnTools = forwarded?.mcpTools?.map(tool => tool.name) ?? [];
		expect(spawnTools).toContain(toolOf("alpha"));
		expect(spawnTools).not.toContain(toolOf("bravo"));

		// Session teardown releases the subscription: later reloads leave it alone.
		for (const dispose of child.disposers) dispose();
		const refreshCount = child.refreshed.length;
		await manager.disconnectAll();
		expect(child.refreshed).toHaveLength(refreshCount);
	}, 20_000);

	it("replays a manager change that lands while the subagent session is still being created", async () => {
		const child = followingChild(refreshedWith => refreshedWith([toolOf("alpha")]));
		const spy = mockCreateAgentSession(async () => {
			// The server finishes connecting after proxies were minted but before bind.
			await connectReady({ alpha: fixtureConfig() });
			return child.fake.session;
		});

		const result = await runSubprocess(executorOptions({ mcpManager: manager }));

		expect(result.exitCode).toBe(0);
		expect(spy.mock.calls[0]?.[0]?.mcpTools).toBeUndefined();
		expect(child.refreshed.at(-1)).toContain(toolOf("alpha"));
	}, 20_000);

	it("never rebinds an MCP proxy over an explicitly supplied same-name child tool", async () => {
		// Kernel-defined (eval) tools reach children through `customTools` and may carry `mcp__…` names.
		const kernelTool: CustomTool = {
			name: toolOf("alpha"),
			label: toolOf("alpha"),
			description: "Kernel-defined tool sharing an MCP tool's minted name.",
			parameters: { type: "object", properties: {} },
			execute: async () => ({ content: [{ type: "text", text: "kernel" }] }),
		};
		await connectReady({ alpha: fixtureConfig() });
		const child = followingChild(async refreshedWith => {
			await manager.disconnectAll();
			await manager.connectServers({ alpha: fixtureConfig() }, {});
			await refreshedWith([`mcp__alpha_${manyToolName(1)}`]);
		});

		const { result, forwarded } = await spawnWith({ mcpManager: manager, customTools: [kernelTool] }, child.fake);

		expect(result.exitCode).toBe(0);
		expect(forwarded?.customTools).toEqual([kernelTool]);
		expect(child.refreshed.at(-1)).not.toContain(toolOf("alpha"));
	}, 20_000);
});

describe("runSubprocess scopes MCP servers by the agent's `mcp:`", () => {
	const FIXTURE_PATH = path.join(import.meta.dir, "..", "fixtures", "many-tools-mcp.ts");
	const fixtureConfig = (): MCPStdioServerConfig => ({
		type: "stdio",
		command: process.execPath,
		args: [FIXTURE_PATH],
	});
	const toolOf = (server: string) => `mcp__${server}_${manyToolName(0)}`;
	/** A child that accepts the follower's MCP rebinds a late server announcement may trigger. */
	const child = () =>
		fakeSession({
			onPrompt: fake => fake.emit(yieldEnd()),
			extra: { refreshMCPTools: async () => {}, addDisposer: () => {} },
		});
	let workDir: string;
	let manager: MCPManager;

	beforeEach(async () => {
		workDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-subagent-mcp-scope-"));
		manager = new MCPManager(workDir);
		await manager.connectServers({ alpha: fixtureConfig(), bravo: fixtureConfig() }, {});
		expect(await manager.waitForStartup(0)).toEqual({ connected: ["alpha", "bravo"], pending: [], failed: [] });
	});

	afterEach(async () => {
		await manager.disconnectAll();
		removeSyncWithRetries(workDir);
	});

	it("gives the child only its declared servers' tools", async () => {
		const { result, forwarded } = await spawnWith(
			{ mcpManager: manager, agent: { ...taskAgent, mcp: ["bravo"] } },
			child(),
		);

		expect(result.exitCode).toBe(0);
		const names = forwarded?.mcpTools?.map(tool => tool.name) ?? [];
		expect(names).toContain(toolOf("bravo"));
		expect(names.some(name => name.startsWith("mcp__alpha_"))).toBe(false);
	}, 20_000);

	it("gives a child declaring `mcp: none` no MCP at all", async () => {
		const { result, forwarded } = await spawnWith({ mcpManager: manager, agent: { ...taskAgent, mcp: [] } }, child());

		expect(result.exitCode).toBe(0);
		expect(forwarded?.mcpTools).toBeUndefined();
		expect(forwarded?.enableMCP).toBe(false);
	}, 20_000);

	it("lets `task.agentMcp` replace the frontmatter declaration either way", async () => {
		const settings = Settings.isolated({ "task.agentMcp": { task: "*", other: "none" } });
		const widened = await spawnWith({ mcpManager: manager, settings, agent: { ...taskAgent, mcp: [] } }, child());
		const names = widened.forwarded?.mcpTools?.map(tool => tool.name) ?? [];
		expect(names).toEqual(expect.arrayContaining([toolOf("alpha"), toolOf("bravo")]));

		const narrowed = await spawnWith(
			{ mcpManager: manager, settings, agent: { ...taskAgent, name: "other" } },
			child(),
		);
		expect(narrowed.forwarded?.enableMCP).toBe(false);
	}, 20_000);

	it("rejects a malformed `task.agentMcp` entry at load instead of guessing", () => {
		expect(() => Settings.isolated({ "task.agentMcp": { scout: 42 } })).toThrow("Invalid task.agentMcp.scout");
	});

	it("never lets a nested child see a server its spawner could not", async () => {
		const { result, forwarded } = await spawnWith(
			{ mcpManager: scopeMCPManager(manager, ["alpha"]), agent: { ...taskAgent, mcp: ["alpha", "bravo"] } },
			child(),
		);

		expect(result.exitCode).toBe(0);
		const names = forwarded?.mcpTools?.map(tool => tool.name) ?? [];
		expect(names).toContain(toolOf("alpha"));
		expect(names.some(name => name.startsWith("mcp__bravo_"))).toBe(false);
		expect(forwarded?.mcpServers).toEqual(["alpha"]);
	}, 20_000);
});

describe("runSubprocess names the main session of its subagent tree", () => {
	const ROOT_SESSION_ID = "root-session";

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
	});
	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
	});

	it("records on a spawn the root its spawning session passes on: a main session's own id, a root its session holds, else none", async () => {
		// Regression: a subagent's record names no main session, or a subagent session spawned under none passes its own
		// session id on, so the subagent tree's cost leaves the agent out once nothing observes it (and in a run with no
		// session file), or places it in a main session that does not exist.
		const passedOn = [
			// The main session's task tool passes the main session's own id.
			spawnRootSessionId({ taskDepth: 0, getSessionId: () => ROOT_SESSION_ID }),
			// A session at depth 0 that holds a root (an advisor's) passes that root on, not its own session id.
			spawnRootSessionId({
				taskDepth: 0,
				getSessionId: () => `${ROOT_SESSION_ID}-advisor`,
				getRootSessionId: () => ROOT_SESSION_ID,
			}),
			// A subagent session spawned under none passes none on.
			spawnRootSessionId({ taskDepth: 1, getSessionId: () => "orphan-session", getRootSessionId: () => undefined }),
		];
		expect(passedOn).toEqual([ROOT_SESSION_ID, ROOT_SESSION_ID, undefined]);

		mockCreateAgentSession(options => {
			// The SDK registers the session's agent before the executor records anything on it.
			AgentRegistry.global().register({
				id: options.agentId!,
				displayName: "task",
				kind: "sub",
				parentId: options.parentAgentId,
				session: null,
				sessionFile: null,
			});
			return yieldingSession().session;
		});
		const unrooted = await runSubprocess(executorOptions({ id: "Unrooted", rootSessionId: passedOn[2] }));
		expect(unrooted.exitCode).toBe(0);
		expect(AgentRegistry.global().get("Unrooted")?.history?.rootSessionId).toBeUndefined();
	}, 30_000);

	describe("through a revive", () => {
		const MOCK_API_SOURCE = "test/executor-pass-through-root-session";
		const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
		/** The grandchild's assignment: no other prompt holds it, so it marks the grandchild's own requests. */
		const GRANDCHILD_TASK = `omp-test-grandchild-${Bun.randomUUIDv7("hex")}`;
		let savedEnv: Record<string, string | undefined> = {};
		let scratch: string;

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
			scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-root-session-revive-"));
			const home = path.join(scratch, "home");
			await fs.promises.mkdir(home, { recursive: true });
			restoreEnvValue("HOME", home);
			vi.spyOn(os, "homedir").mockReturnValue(home);
			setAgentDir(path.join(home, ".omp", "agent"));
			AgentLifecycleManager.resetGlobalForTests();
			registerMockApi(MOCK_API_SOURCE);
		}, 15_000);

		afterEach(async () => {
			await AgentLifecycleManager.global().dispose();
			AgentLifecycleManager.resetGlobalForTests();
			unregisterCustomApis(MOCK_API_SOURCE);
			for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
			__resetDirsFromEnvForTests();
			AgentStorage.close();
			closeModelCache();
			await removeWithRetries(scratch);
		}, 15_000);

		/** The text of every user message `context` sends. */
		function userText(context: Context): string {
			return context.messages
				.map(message => {
					if (message.role !== "user") return "";
					if (typeof message.content === "string") return message.content;
					return message.content.map(part => (part.type === "text" ? part.text : "")).join("");
				})
				.join("\n");
		}

		/**
		 * Runs `Child` under main session `rootSessionId` on a mock model to a finished keep-alive state, then parks it.
		 * Woken by a message, the child's model calls `task` once, so its real task tool spawns a grandchild, whose
		 * one request costs 0.5.
		 */
		async function spawnAndPark(rootSessionId: string) {
			const cwd = path.join(scratch, "home", "work");
			const artifactsDir = path.join(scratch, "artifacts");
			await fs.promises.mkdir(cwd, { recursive: true });
			await fs.promises.mkdir(artifactsDir, { recursive: true });
			const authStorage = createInMemoryAuthStorage();
			authStorage.keys.setRuntime("mock", "test-key");
			const modelRegistry = new ModelRegistry(authStorage);
			let woken = false;
			let spawned = false;
			const wakeRequested = Promise.withResolvers<void>();
			const mock = createMockModel({
				handler: context => {
					// Side requests (a spawn's tiny-model label) carry no tools.
					if (!context.tools?.length) return { content: ["Label"] };
					if (userText(context).includes(GRANDCHILD_TASK)) {
						return { content: ["Reported."], usage: { cost: { total: 0.5 } } };
					}
					// The bundled task agent reports in a message: no output schema, so no `yield`.
					if (!woken) return { content: ["done"] };
					wakeRequested.resolve();
					if (spawned) return { content: ["ack"] };
					spawned = true;
					return {
						content: [
							{
								type: "toolCall",
								name: "task",
								arguments: { agent: "task", name: "Grand", task: GRANDCHILD_TASK, solutionSpace: "One line." },
							},
						],
					};
				},
			});
			const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
			vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
			const settings = Settings.isolated({
				// No TTL timer: the test parks explicitly through the same path the timer takes.
				"task.agentIdleTtlMs": 0,
				// The child spawns the grandchild: the default depth (1) gives only the main session a `task` tool.
				"task.maxRecursionDepth": 2,
				"compaction.enabled": false,
				"retry.enabled": false,
				"todo.enabled": false,
				"todo.reminders": false,
				"advisor.enabled": false,
				modelRoles: { default: "mock/mock-model" },
			});
			try {
				const child = await runSubprocess({
					cwd,
					artifactsDir,
					// It may spawn, so its task tool can start the grandchild.
					agent: { ...taskAgent, spawns: "*" },
					task: "report done",
					index: 0,
					id: "Child",
					modelOverride: "mock/mock-model",
					authStorage,
					modelRegistry,
					settings,
					enableLsp: false,
					enableMCP: false,
					enableIrc: false,
					parentAgentId: MAIN_AGENT_ID,
					rootSessionId,
				});
				expect(child.exitCode).toBe(0);
				await AgentLifecycleManager.global().park("Child");
			} catch (error) {
				authStorage.close();
				throw error;
			}
			return {
				cwd,
				authStorage,
				modelRegistry,
				settings,
				/** Wakes the revived child with a message, as a peer would, and waits out the turn it runs. */
				async wake(session: AgentSession): Promise<void> {
					woken = true;
					await session.deliverIrcMessage({
						id: "irc-wake",
						from: MAIN_AGENT_ID,
						to: "Child",
						body: "Spawn one subagent.",
						ts: 1,
					});
					await wakeRequested.promise;
					await session.agent.waitForIdle();
					const manager = session.asyncJobManager;
					const job = manager?.getAllJobs({ ownerId: "Child" }).find(row => row.type === "task");
					if (!manager || !job) throw new Error("The revived child did not schedule Grand");
					manager.acknowledgeDeliveries([job.id]);
					await job.promise;
					expect(job.status, job.errorText).toBe("completed");
				},
				close: () => authStorage.close(),
			};
		}

		/** The subagent the child's task tool spawned. */
		function grandchild(): AgentRef | undefined {
			return AgentRegistry.global()
				.list()
				.find(ref => ref.parentId === "Child");
		}

		it("hands a cold-revived child the root its record names, not the live one, so its grandchild joins that tree", async () => {
			// Regression: a subagent revived from its transcript passes on no root, or the live main session's after a
			// `/new`, so a subagent it spawns leaves the subagent tree cost of the session it belongs to.
			const run = await spawnAndPark(ROOT_SESSION_ID);
			let revived: AgentSession | undefined;
			try {
				const ref = AgentRegistry.global().get("Child");
				if (!ref) throw new Error("Child is not registered");
				// The reviver a restarted process builds; its live main session is another one, as after a `/new`.
				const owner = {
					sessionManager: {
						getCwd: () => run.cwd,
						getArtifactManager: () => undefined,
						getSessionId: () => "live-session",
					},
					effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
				} as unknown as AgentSession;
				const reviver = await createPersistedSubagentReviverFactory({
					session: owner,
					authStorage: run.authStorage,
					modelRegistry: run.modelRegistry,
					settings: run.settings,
					enableLsp: false,
				})(ref);
				if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
				revived = localSession(await reviver(ref));
				await run.wake(revived);

				expect(grandchild()?.history?.rootSessionId).toBe(ROOT_SESSION_ID);
			} finally {
				await revived?.dispose();
				run.close();
			}
		}, 60_000);
	});
});
