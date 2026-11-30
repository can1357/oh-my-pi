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
import type { Model, ServiceTierByFamily } from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { parseAgentFields } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import type { ToolPathWithSource } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import type { PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { cfgCompaction } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { cfgTierAnthropic, cfgTierGoogle, cfgTierOpenai } from "@oh-my-pi/pi-coding-agent/session/settings";
import { type ExecutorOptions, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import * as labelModule from "@oh-my-pi/pi-coding-agent/task/label";
import {
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { manyToolName } from "../fixtures/many-tools-mcp";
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
			openToolScope: () => {},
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

describe("runSubprocess spawn label", () => {
	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
	});

	it("holds a label that resolves before the agent registers for the first progress frame after started", async () => {
		// Regression: a label that resolves before the session registers the agent sends a progress frame ahead of
		// the registration and `started`, for an agent no registry holds yet, so the TUI makes the agent's row and
		// drops it at once.
		const id = "label-before-session";
		const label = vi.spyOn(labelModule, "generateTaskLabel").mockResolvedValue("Trace the stale cursor");
		// The agent's registration and its frames, in the order each happened.
		const sequence: string[] = [];
		const registry = AgentRegistry.global();
		const unsubscribe = registry.onChange(event => {
			if (event.type === "registered" && event.ref.id === id) sequence.push("registered");
		});
		const eventBus = new EventBus();
		eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data => {
			sequence.push(`lifecycle:${(data as SubagentLifecyclePayload).status}`);
		});
		eventBus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, data => {
			sequence.push(`progress:${(data as SubagentProgressPayload).progress.description ?? ""}`);
		});
		const { session } = yieldingSession();
		mockCreateAgentSession(async () => {
			// The label resolves first; then the session registers the agent, as `createAgentSession` does.
			await label.mock.results[0]?.value;
			registry.register({ id, displayName: "task", kind: "sub", session: null, status: "running" });
			return session;
		});

		try {
			const result = await runSubprocess(
				executorOptions({
					id,
					assignment: "Trace the stale cursor in the sync engine, then fix it.",
					settings: Settings.isolated({ "advisor.enabled": false }),
					eventBus,
				}),
			);
			expect(result.exitCode).toBe(0);
		} finally {
			unsubscribe();
		}

		expect(label).toHaveBeenCalledTimes(1);
		// Nothing reaches the TUI before the agent registers, and no progress frame before `started`.
		expect(sequence.slice(0, sequence.indexOf("registered") + 1)).toEqual(["registered"]);
		const started = sequence.indexOf("lifecycle:started");
		expect(started).toBeGreaterThan(0);
		expect(sequence.slice(0, started).filter(entry => entry.startsWith("progress:"))).toEqual([]);
		// The label rides the first progress frame after `started`.
		expect(sequence.slice(started).find(entry => entry.startsWith("progress:"))).toBe(
			"progress:Trace the stale cursor",
		);
	}, 15_000);
});

describe("runSubprocess run summary", () => {
	/** The launches' artifacts directory: a run with one writes its output to `<dir>/<id>.md`. */
	let artifactsDir: string;

	beforeEach(() => {
		artifactsDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-subagent-run-summary-"));
	}, 10_000);

	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
		removeSyncWithRetries(artifactsDir);
	}, 10_000);

	/**
	 * Route `createAgentSession` to `session` after claiming the agent's id in the global registry as the SDK does
	 * before it builds the session (a fresh spawn's `expectedAgentRef: null` takes only an id no generation holds),
	 * throwing the SDK's error when the claim fails; `session` is not attached to the claimed ref.
	 */
	function mockClaimingCreateAgentSession(session: AgentSession) {
		return mockCreateAgentSession(options => {
			const registry = AgentRegistry.global();
			const id = options.agentId ?? "";
			const input = { id, displayName: "task", kind: "sub" as const, session: null, status: "running" as const };
			const claimed =
				options.expectedAgentRef === undefined
					? registry.register(input)
					: registry.registerIfAvailable(input, options.expectedAgentRef);
			if (!claimed) throw new Error(`Agent "${id}" is already owned by another session generation.`);
			return session;
		});
	}

	it("leaves the history of the generation that owns the id unchanged when the SDK refuses a same-id launch", async () => {
		// Regression: a launch the SDK refuses, because another generation already owns its id, still writes its
		// description, model role and usage onto that generation's record as the run ends.
		const id = "same-id-owner";
		const registry = AgentRegistry.global();
		// An idle generation is no dead corpse: the SDK reclaims nothing and refuses the launch.
		const owner = registry.register({
			id,
			displayName: "task",
			kind: "sub",
			session: null,
			status: "idle",
			history: {
				description: "Index the repository",
				outcome: "Indexed 412 symbols",
				modelRole: "smol",
				resolvedModel: "openai/gpt-5-mini",
				resolvedModelIsFallback: false,
				metrics: { tokens: 12_000, requests: 3, tools: 7, cost: 0.25, durationMs: 4_000 },
			},
		});
		const before = structuredClone(owner.history);
		mockClaimingCreateAgentSession(yieldingSession().session);

		const result = await runSubprocess(
			executorOptions({
				id,
				description: "Rewrite the parser",
				modelRole: "slow",
				settings: Settings.isolated({ "advisor.enabled": false }),
			}),
		);

		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("already owned by another session generation");
		expect(registry.get(id)).toBe(owner);
		expect(owner.history).toEqual(before);
	}, 15_000);

	it("leaves the output path of the generation that owns the id unchanged when the SDK refuses a same-id launch", async () => {
		// Regression: a launch the SDK refuses, because another generation already owns its id, still records the
		// output file it wrote as that generation's `outputPath`, which the Agent Hub then shows as the owner's output.
		const id = "same-id-output";
		const registry = AgentRegistry.global();
		const owner = registry.register({
			id,
			displayName: "task",
			kind: "sub",
			session: null,
			status: "idle",
			history: { description: "Index the repository", outputPath: path.join(os.tmpdir(), "owner", `${id}.md`) },
		});
		const before = structuredClone(owner.history);
		mockClaimingCreateAgentSession(yieldingSession().session);

		const result = await runSubprocess(
			executorOptions({
				id,
				artifactsDir,
				settings: Settings.isolated({ "advisor.enabled": false }),
			}),
		);

		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("already owned by another session generation");
		// The refused launch wrote an output file of its own, which the owner's record must not name.
		expect(result.outputPath).toBe(path.join(artifactsDir, `${id}.md`));
		expect(registry.get(id)).toBe(owner);
		expect(owner.history).toEqual(before);
	}, 15_000);

	it("writes the run's summary and output path onto the generation its launch acquired", async () => {
		// Regression: a launch that took its id leaves its own record no description, model role, usage or output path.
		const id = "fresh-launch";
		mockClaimingCreateAgentSession(yieldingSession().session);

		const result = await runSubprocess(
			executorOptions({
				id,
				description: "Rewrite the parser",
				modelRole: "slow",
				artifactsDir,
				settings: Settings.isolated({ "advisor.enabled": false }),
			}),
		);

		expect(result.exitCode).toBe(0);
		expect(AgentRegistry.global().get(id)?.history).toMatchObject({
			description: "Rewrite the parser",
			modelRole: "slow",
			metrics: { requests: 0, tools: 0 },
			outputPath: path.join(artifactsDir, `${id}.md`),
		});
	}, 15_000);
});
