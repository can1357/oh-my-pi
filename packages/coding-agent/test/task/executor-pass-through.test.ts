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
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { parseAgentFields } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import type { ToolPathWithSource } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools";
import type { CustomTool, CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import type { PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import type { CreateAgentSessionOptions, CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { cfgCompaction } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { LOADER_TOOL } from "../fixtures/lazy-loader-mcp";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { AgentIdOwnedError, AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { FileSessionStorage, isSessionLeaseHeld } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import * as labelModule from "@oh-my-pi/pi-coding-agent/task/label";
import { SubagentWorkerPool, setSubagentWorkerPoolForTests } from "@oh-my-pi/pi-coding-agent/thread/subagent-worker";
import {
	SessionObserverRegistry,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { FakeChatServer } from "../helpers/fake-chat-server";
import { reservedToken, whenReleased, within } from "../helpers/launch-reservation";
import { cfgTierAnthropic, cfgTierGoogle, cfgTierOpenai } from "@oh-my-pi/pi-coding-agent/session/settings";
import {
	createMCPProxyTools,
	type ExecutorOptions,
	followMCPTools,
	runSubprocess,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import { __resetDirsFromEnvForTests, removeSyncWithRetries, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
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

/**
 * One entry of a directory tree: a file as its text when its bytes are UTF-8 text, else as their length and SHA-256;
 * a symlink as its target; a directory as itself. Equal entries are equal bytes.
 */
type TreeEntry = { text: string } | { bytes: number; sha256: string } | { symlink: string } | { directory: true };

function fileEntry(bytes: Buffer): TreeEntry {
	const text = bytes.toString("utf8");
	if (!text.includes("\0") && Buffer.from(text, "utf8").equals(bytes)) return { text };
	return { bytes: bytes.length, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
}

/**
 * Every entry under `dir` whose first path segment relative to `dir` passes `include`, as a {@link TreeEntry} by that
 * relative path.
 */
async function treeEntries(
	dir: string,
	include: (topName: string) => boolean = () => true,
): Promise<Record<string, TreeEntry>> {
	const entries: Record<string, TreeEntry> = {};
	for (const entry of await fs.promises.readdir(dir, { recursive: true, withFileTypes: true })) {
		const file = path.join(entry.parentPath, entry.name);
		const relative = path.relative(dir, file);
		if (!include(relative.split(path.sep)[0] ?? relative)) continue;
		if (entry.isSymbolicLink()) entries[relative] = { symlink: await fs.promises.readlink(file) };
		else if (entry.isDirectory()) entries[relative] = { directory: true };
		else entries[relative] = fileEntry(await fs.promises.readFile(file));
	}
	return entries;
}

/** Every entry named `<id>` or `<id>.<anything>` in `dir`, and everything under such a directory. */
function filesKeyedBy(dir: string, id: string): Promise<Record<string, TreeEntry>> {
	return treeEntries(dir, name => name === id || name.startsWith(`${id}.`));
}

/** Which file sits at `file`: its inode and modification time in nanoseconds, as strings; `null` when nothing is. */
async function fileIdentity(file: string): Promise<{ ino: string; mtimeNs: string } | null> {
	try {
		const stat = await fs.promises.stat(file, { bigint: true });
		return { ino: stat.ino.toString(), mtimeNs: stat.mtimeNs.toString() };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

/**
 * Who holds the ownership lease of session `sessionId`, whose lock files live in `dir` (see `tryAcquireSessionLease`;
 * a plain-token id names its lock file): whether it is held, every lock file there, and the session's lock file as
 * bytes and identity (`null` where the platform keeps no lock file).
 */
async function leaseOf(dir: string, sessionId: string) {
	const lockFile = path.join(dir, sessionId);
	const identity = await fileIdentity(lockFile);
	let lockFiles: string[] = [];
	try {
		lockFiles = (await fs.promises.readdir(dir)).sort();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return {
		held: isSessionLeaseHeld(sessionId),
		lockFiles,
		lockFile: identity && { contents: fileEntry(await fs.promises.readFile(lockFile)), ...identity },
	};
}

/**
 * The MCP view `scope` names on `manager`: whether it is open (opening a view that is open changes nothing; one that
 * is not opens seeded), the tools it shows as `server:tool`, and its grants, read by closing the view and opening it
 * again with them, as a park and its revive do.
 */
function mcpViewOf(manager: MCPManager, scope: string) {
	const open = !manager.openToolScope(scope);
	const tools = manager.getTools(scope).map(tool => `${tool.mcpServerName ?? ""}:${tool.mcpToolName ?? ""}`);
	const grants = manager.closeToolScope(scope);
	manager.openToolScope(scope, null);
	manager.grantToolScope(scope, grants);
	return { open, tools, grants };
}

/** Every field of `ref`: its live session by reference, every other field by value. */
function recordOf(ref: AgentRef | undefined) {
	if (!ref) return undefined;
	const { session, ...fields } = ref;
	return { session, fields: structuredClone(fields) };
}

/** A frame a bus sent under an agent id. */
interface FrameUnderId {
	bus: string;
	channel: string;
	status: unknown;
	description: unknown;
}

/**
 * Records every frame each of `buses` sends from now on, on every channel, and returns a reader of the frames whose
 * `id` or `progress.id` is a given id.
 */
function recordFrames(buses: Record<string, EventBus>): (id: string) => FrameUnderId[] {
	const sent = Object.entries(buses).map(([bus, eventBus]) => ({ bus, emit: vi.spyOn(eventBus, "emit") }));
	return id =>
		sent.flatMap(({ bus, emit }) =>
			emit.mock.calls.flatMap(([channel, data]): FrameUnderId[] => {
				if (typeof data !== "object" || data === null) return [];
				const frame = data as {
					id?: unknown;
					status?: unknown;
					description?: unknown;
					progress?: { id?: unknown; status?: unknown; description?: unknown };
				};
				if (frame.id !== id && frame.progress?.id !== id) return [];
				return [
					{
						bus,
						channel,
						status: frame.status ?? frame.progress?.status,
						description: frame.description ?? frame.progress?.description,
					},
				];
			}),
		);
}

describe("runSubprocess refused for an id a live agent owns", () => {
	const OWNER_ID = "SameIdOwner";
	/** The id of the owner's session, in its transcript's header: its lease, its MCP view. */
	const OWNER_SESSION_ID = "owner-session";
	const LAZY_LOADER_FIXTURE = path.join(import.meta.dir, "..", "fixtures", "lazy-loader-mcp.ts");
	const MOCK_API_SOURCE = "test/executor-pass-through-refused-launch";
	const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE", "PI_TEST_SESSION_OWNERS_DIR"] as const;
	let savedEnv: Record<string, string | undefined> = {};
	let scratch: string;
	/** Where this test's session ownership leases keep their lock files. */
	let ownersDir: string;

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
		scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-refused-launch-"));
		const home = path.join(scratch, "home");
		await fs.promises.mkdir(home, { recursive: true });
		restoreEnvValue("HOME", home);
		vi.spyOn(os, "homedir").mockReturnValue(home);
		setAgentDir(path.join(home, ".omp", "agent"));
		ownersDir = path.join(scratch, "session-owners");
		restoreEnvValue("PI_TEST_SESSION_OWNERS_DIR", ownersDir);
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		registerMockApi(MOCK_API_SOURCE);
	}, 15_000);

	afterEach(async () => {
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		unregisterCustomApis(MOCK_API_SOURCE);
		vi.restoreAllMocks();
		for (const key of ENV_KEYS) restoreEnvValue(key, savedEnv[key]);
		__resetDirsFromEnvForTests();
		// The refused launch opened agent.db and models.db under the scratch home.
		AgentStorage.close();
		closeModelCache();
		await removeWithRetries(scratch);
	}, 15_000);

	/** The work dir (under the scratch home: project discovery stops at os.homedir()) and artifacts dir of a launch. */
	async function launchDirs(): Promise<{ cwd: string; artifactsDir: string }> {
		const cwd = path.join(scratch, "home", "work");
		const artifactsDir = path.join(scratch, "artifacts");
		await fs.promises.mkdir(cwd, { recursive: true });
		await fs.promises.mkdir(artifactsDir, { recursive: true });
		return { cwd, artifactsDir };
	}

	/** Models whose `mock/mock-model` answers each request through `handler`, and whose task labels resolve at once. */
	function stubModels(
		authStorage: AuthStorage,
		handler: () => MockResponse = () => ({ content: ["The launch's reply."] }),
	): ModelRegistry {
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const mock = createMockModel({ handler });
		const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
		vi.spyOn(labelModule, "generateTaskLabel").mockResolvedValue("The launch's label");
		return modelRegistry;
	}

	/** A one-shot launch of `id` in `cwd`, on `model` (the stub `mock/mock-model` by default). */
	function launchOnce(args: {
		id: string;
		cwd: string;
		artifactsDir: string;
		authStorage: AuthStorage;
		modelRegistry: ModelRegistry;
		model?: string;
		systemPrompt?: string;
		task?: string;
		signal?: AbortSignal;
		launchReservation?: string;
		cleanupGraceMs?: number;
		onCleanupDeferred?: (completion: Promise<void>) => void;
		eventBus?: EventBus;
		subagentEventBus?: EventBus;
	}): Promise<SingleResult> {
		const model = args.model ?? "mock/mock-model";
		return runSubprocess({
			cwd: args.cwd,
			artifactsDir: args.artifactsDir,
			agent: { ...taskAgent, systemPrompt: args.systemPrompt ?? "test", tools: ["read"] },
			task: args.task ?? "The launch's task",
			index: 0,
			id: args.id,
			modelOverride: model,
			authStorage: args.authStorage,
			modelRegistry: args.modelRegistry,
			settings: Settings.isolated({
				"async.enabled": false,
				"compaction.enabled": false,
				"retry.enabled": false,
				"todo.enabled": false,
				"todo.reminders": false,
				"advisor.enabled": false,
				"task.completionProbe": false,
				modelRoles: { default: model },
			}),
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
			keepAlive: false,
			signal: args.signal,
			launchReservation: args.launchReservation,
			cleanupGraceMs: args.cleanupGraceMs,
			onCleanupDeferred: args.onCleanupDeferred,
			eventBus: args.eventBus,
			subagentEventBus: args.subagentEventBus,
		});
	}

	/**
	 * A pool that places every run in one real subagent worker (the plain entry, every thread service), installed for
	 * the test; `end` uninstalls and disposes it.
	 */
	function workerPool(): { pool: SubagentWorkerPool; end: () => void } {
		const pool = new SubagentWorkerPool({
			maxWorkers: () => 1,
			idleMs: 600_000,
			hostsOnMain: false,
			worker: { initTimeoutMs: 60_000 },
		});
		setSubagentWorkerPoolForTests(pool);
		return {
			pool,
			end: () => {
				setSubagentWorkerPoolForTests(undefined);
				pool.dispose();
			},
		};
	}

	it("a refused same-id launch leaves the owner's files and record as they were", async () => {
		// Under the scratch home: project discovery walks up from cwd and stops at os.homedir().
		const cwd = path.join(scratch, "home", "work");
		const artifactsDir = path.join(scratch, "artifacts");
		await fs.promises.mkdir(cwd, { recursive: true });
		await fs.promises.mkdir(artifactsDir, { recursive: true });
		const sessionFile = path.join(artifactsDir, `${OWNER_ID}.jsonl`);
		// The owner's transcript, output and structured sidecar, each with known bytes.
		const header = { type: "session", version: 3, id: OWNER_SESSION_ID, timestamp: "2026-01-01T00:00:00.000Z", cwd };
		await Bun.write(sessionFile, `${JSON.stringify(header)}\n`);
		await Bun.write(path.join(artifactsDir, `${OWNER_ID}.md`), "The owner's report.\n");
		await Bun.write(path.join(artifactsDir, `${OWNER_ID}.json`), '{\n  "owner": true\n}\n');
		// The owner is live: a session is attached, and it runs a follow-up turn.
		const registry = AgentRegistry.global();
		const owner = registry.register({
			id: OWNER_ID,
			displayName: "task",
			kind: "sub",
			session: fakeSession().session,
			sessionFile,
			status: "running",
			history: { agent: "task", outputPath: path.join(artifactsDir, `${OWNER_ID}.md`) },
		});
		// The owner's observer row, built from the owner's own frames: its turn started, then reported progress.
		const eventBus = new EventBus();
		const subagentEventBus = new EventBus();
		const observers = new SessionObserverRegistry();
		observers.subscribeToEventBus(eventBus, subagentEventBus);
		subagentEventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id: OWNER_ID,
			agent: "task",
			agentSource: "bundled",
			description: "The owner's label",
			status: "started",
			sessionFile,
			parentToolCallId: "owner-call",
			index: 0,
		} satisfies SubagentLifecyclePayload);
		subagentEventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
			index: 0,
			agent: "task",
			agentSource: "bundled",
			task: "The owner's task",
			parentToolCallId: "owner-call",
			assignment: "The owner's assignment",
			progress: {
				index: 0,
				id: OWNER_ID,
				agent: "task",
				agentSource: "bundled",
				status: "running",
				task: "The owner's task",
				assignment: "The owner's assignment",
				description: "The owner's label",
				recentTools: [],
				recentOutput: [],
				toolCount: 0,
				requests: 1,
				tokens: 10,
				cost: 0,
				durationMs: 5,
			},
			sessionFile,
		} satisfies SubagentProgressPayload);

		// The owner's MCP view, which its own call below grants a tool no other view shows.
		const mcpManager = new MCPManager(cwd);
		const ownerMcpView = followMCPTools(mcpManager, { scope: OWNER_SESSION_ID });
		// A background job the owner started, still running.
		const jobs = new AsyncJobManager({});
		const ownerJobDone = Promise.withResolvers<string>();
		const ownerJob = jobs.register("bash", "The owner's job", () => ownerJobDone.promise, { ownerId: OWNER_ID });
		const authStorage = createInMemoryAuthStorage();
		let releaseOwnerLease: (() => void) | null = null;
		let stopRegistryEvents: (() => void) | undefined;
		try {
			// The owner holds its session's ownership lease, as a session that has written its transcript does.
			releaseOwnerLease = new FileSessionStorage().claimSession(OWNER_SESSION_ID, sessionFile);
			if (!releaseOwnerLease) throw new Error("The owner could not take its session lease.");
			const alpha: MCPStdioServerConfig = { type: "stdio", command: process.execPath, args: [LAZY_LOADER_FIXTURE] };
			await mcpManager.connectServers({ alpha }, {}, undefined, 0);
			const loader = createMCPProxyTools(mcpManager, OWNER_SESSION_ID).find(
				tool => tool.mcpToolName === LOADER_TOOL,
			);
			if (!loader?.execute) throw new Error(`The MCP fixture offers no ${LOADER_TOOL}.`);
			await loader.execute("owner-load", {}, undefined, {} as CustomToolContext);
			authStorage.keys.setRuntime("mock", "test-key");
			const modelRegistry = new ModelRegistry(authStorage);
			const mock = createMockModel({ handler: () => ({ content: ["The refused launch's reply."] }) });
			const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
			vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
			// The label resolves at once, so a label frame sent before the refusal is among the frames recorded.
			vi.spyOn(labelModule, "generateTaskLabel").mockResolvedValue("The refused launch's label");

			const before = {
				files: await filesKeyedBy(artifactsDir, OWNER_ID),
				record: recordOf(owner),
				observerRow: structuredClone(observers.getSession(OWNER_ID)),
				lease: await leaseOf(ownersDir, OWNER_SESSION_ID),
				mcpView: mcpViewOf(mcpManager, OWNER_SESSION_ID),
				ownerJob: jobs.getJob(ownerJob)?.status,
			};
			const registryEvents: string[] = [];
			stopRegistryEvents = registry.onChange(event => {
				if (event.ref.id === OWNER_ID) registryEvents.push(event.type);
			});
			const framesUnder = recordFrames({ event: eventBus, subagent: subagentEventBus });

			const result = await runSubprocess({
				cwd,
				artifactsDir,
				agent: { ...taskAgent, tools: ["read"] },
				task: "The refused launch's task",
				assignment: "The refused launch's assignment",
				index: 1,
				id: OWNER_ID,
				parentToolCallId: "refused-call",
				modelOverride: "mock/mock-model",
				authStorage,
				modelRegistry,
				settings: Settings.isolated({
					"async.enabled": false,
					"compaction.enabled": false,
					"retry.enabled": false,
					"todo.enabled": false,
					"todo.reminders": false,
					"advisor.enabled": false,
					modelRoles: { default: "mock/mock-model" },
				}),
				enableLsp: false,
				enableMCP: true,
				mcpManager,
				asyncJobManager: jobs,
				enableIrc: false,
				eventBus,
				subagentEventBus,
			});

			expect(result.exitCode).toBe(1);
			expect(result.error).toContain(`Agent "${OWNER_ID}" is already owned by another session generation.`);
			// Each resource keyed by the id, after the refused launch, against the same resource before it.
			expect({
				outputPath: result.outputPath,
				files: await filesKeyedBy(artifactsDir, OWNER_ID),
				record: recordOf(registry.get(OWNER_ID)),
				registryEvents,
				frames: framesUnder(OWNER_ID),
				observerRow: observers.getSession(OWNER_ID),
				lease: await leaseOf(ownersDir, OWNER_SESSION_ID),
				mcpView: mcpViewOf(mcpManager, OWNER_SESSION_ID),
				ownerJob: jobs.getJob(ownerJob)?.status,
			}).toEqual({ outputPath: undefined, ...before, registryEvents: [], frames: [] });
			// Once the owner lets its lease go, the lease is free: the refused launch holds no claim on it.
			releaseOwnerLease();
			expect(isSessionLeaseHeld(OWNER_SESSION_ID)).toBe(false);
		} finally {
			stopRegistryEvents?.();
			releaseOwnerLease?.();
			ownerJobDone.resolve("done");
			await jobs.dispose({ timeoutMs: 5_000 });
			ownerMcpView.dispose();
			await mcpManager.disconnectAll();
			observers.dispose();
			authStorage.close();
		}
	}, 60_000);

	it("a refused same-id launch for an owner whose transcript is elsewhere writes none under the id and takes no lease", async () => {
		// Under the scratch home: project discovery walks up from cwd and stops at os.homedir().
		const cwd = path.join(scratch, "home", "work");
		const artifactsDir = path.join(scratch, "artifacts");
		// The owner's transcript is in another directory: the launch's artifacts directory has no `<id>.jsonl`.
		const ownerDir = path.join(scratch, "owner");
		const ownerSessionFile = path.join(ownerDir, `${OWNER_ID}.jsonl`);
		await fs.promises.mkdir(cwd, { recursive: true });
		await fs.promises.mkdir(artifactsDir, { recursive: true });
		await fs.promises.mkdir(ownerDir, { recursive: true });
		const header = { type: "session", version: 3, id: OWNER_SESSION_ID, timestamp: "2026-01-01T00:00:00.000Z", cwd };
		await Bun.write(ownerSessionFile, `${JSON.stringify(header)}\n`);
		// The owner is live: a session is attached, and it runs a follow-up turn.
		const registry = AgentRegistry.global();
		const owner = registry.register({
			id: OWNER_ID,
			displayName: "task",
			kind: "sub",
			session: fakeSession().session,
			sessionFile: ownerSessionFile,
			status: "running",
			history: { agent: "task" },
		});
		// The owner's observer row, built from the owner's own frame: its turn started.
		const eventBus = new EventBus();
		const subagentEventBus = new EventBus();
		const observers = new SessionObserverRegistry();
		observers.subscribeToEventBus(eventBus, subagentEventBus);
		subagentEventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id: OWNER_ID,
			agent: "task",
			agentSource: "bundled",
			description: "The owner's label",
			status: "started",
			sessionFile: ownerSessionFile,
			parentToolCallId: "owner-call",
			index: 0,
		} satisfies SubagentLifecyclePayload);
		// A background job the owner started, still running.
		const jobs = new AsyncJobManager({});
		const ownerJobDone = Promise.withResolvers<string>();
		const ownerJob = jobs.register("bash", "The owner's job", () => ownerJobDone.promise, { ownerId: OWNER_ID });
		const authStorage = createInMemoryAuthStorage();
		let releaseOwnerLease: (() => void) | null = null;
		let stopRegistryEvents: (() => void) | undefined;
		try {
			// The owner holds its session's ownership lease, as a session that has written its transcript does.
			releaseOwnerLease = new FileSessionStorage().claimSession(OWNER_SESSION_ID, ownerSessionFile);
			if (!releaseOwnerLease) throw new Error("The owner could not take its session lease.");
			authStorage.keys.setRuntime("mock", "test-key");
			const modelRegistry = new ModelRegistry(authStorage);
			const mock = createMockModel({ handler: () => ({ content: ["The refused launch's reply."] }) });
			const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
			vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
			// The label resolves at once, so a label frame sent before the refusal is among the frames recorded.
			vi.spyOn(labelModule, "generateTaskLabel").mockResolvedValue("The refused launch's label");

			const before = {
				files: await filesKeyedBy(artifactsDir, OWNER_ID),
				ownerFiles: await filesKeyedBy(ownerDir, OWNER_ID),
				record: recordOf(owner),
				observerRow: structuredClone(observers.getSession(OWNER_ID)),
				// Every lock file a lease ever took stays: a lease the launch took for a new session adds one.
				lease: await leaseOf(ownersDir, OWNER_SESSION_ID),
				ownerJob: jobs.getJob(ownerJob)?.status,
			};
			expect(before.files).toEqual({});
			const registryEvents: string[] = [];
			stopRegistryEvents = registry.onChange(event => {
				if (event.ref.id === OWNER_ID) registryEvents.push(event.type);
			});
			const framesUnder = recordFrames({ event: eventBus, subagent: subagentEventBus });

			const result = await runSubprocess({
				cwd,
				artifactsDir,
				agent: { ...taskAgent, tools: ["read"] },
				task: "The refused launch's task",
				assignment: "The refused launch's assignment",
				index: 1,
				id: OWNER_ID,
				parentToolCallId: "refused-call",
				modelOverride: "mock/mock-model",
				authStorage,
				modelRegistry,
				settings: Settings.isolated({
					"async.enabled": false,
					"compaction.enabled": false,
					"retry.enabled": false,
					"todo.enabled": false,
					"todo.reminders": false,
					"advisor.enabled": false,
					modelRoles: { default: "mock/mock-model" },
				}),
				enableLsp: false,
				enableMCP: false,
				asyncJobManager: jobs,
				enableIrc: false,
				eventBus,
				subagentEventBus,
			});

			expect(result.exitCode).toBe(1);
			expect(result.error).toContain(`Agent "${OWNER_ID}" is already owned by another session generation.`);
			// Each resource keyed by the id, after the refused launch, against the same resource before it.
			expect({
				outputPath: result.outputPath,
				files: await filesKeyedBy(artifactsDir, OWNER_ID),
				ownerFiles: await filesKeyedBy(ownerDir, OWNER_ID),
				record: recordOf(registry.get(OWNER_ID)),
				registryEvents,
				frames: framesUnder(OWNER_ID),
				observerRow: observers.getSession(OWNER_ID),
				lease: await leaseOf(ownersDir, OWNER_SESSION_ID),
				ownerJob: jobs.getJob(ownerJob)?.status,
			}).toEqual({ outputPath: undefined, ...before, registryEvents: [], frames: [] });
		} finally {
			stopRegistryEvents?.();
			releaseOwnerLease?.();
			ownerJobDone.resolve("done");
			await jobs.dispose({ timeoutMs: 5_000 });
			observers.dispose();
			authStorage.close();
		}
	}, 60_000);

	it("a second launch of an id whose first launch is still on its way to registering it writes nothing under the id", async () => {
		// Under the scratch home: project discovery walks up from cwd and stops at os.homedir().
		const cwd = path.join(scratch, "home", "work");
		const artifactsDir = path.join(scratch, "artifacts");
		await fs.promises.mkdir(cwd, { recursive: true });
		await fs.promises.mkdir(artifactsDir, { recursive: true });
		const sessionFile = path.join(artifactsDir, `${OWNER_ID}.jsonl`);
		const registry = AgentRegistry.global();
		const authStorage = createInMemoryAuthStorage();
		const firstAtRegistration = Promise.withResolvers<string | undefined>();
		const releaseFirst = Promise.withResolvers<void>();
		let first: Promise<SingleResult> | undefined;
		try {
			authStorage.keys.setRuntime("mock", "test-key");
			const modelRegistry = new ModelRegistry(authStorage);
			const mock = createMockModel({ handler: () => ({ content: ["The launch's reply."] }) });
			const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
			vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);
			vi.spyOn(labelModule, "generateTaskLabel").mockResolvedValue("The launch's label");
			// The first launch stops inside session creation, past the executor's id check and before its session
			// registers the id; every later session is created as usual.
			const createAgentSession = sdkModule.createAgentSession;
			let sessions = 0;
			vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
				if (sessions++ === 0) {
					firstAtRegistration.resolve(options?.sessionManager?.getSessionId());
					await releaseFirst.promise;
				}
				return createAgentSession(options);
			});
			const launch = (task: string) =>
				runSubprocess({
					cwd,
					artifactsDir,
					agent: { ...taskAgent, tools: ["read"] },
					task,
					index: 0,
					id: OWNER_ID,
					modelOverride: "mock/mock-model",
					authStorage,
					modelRegistry,
					settings: Settings.isolated({
						"async.enabled": false,
						"compaction.enabled": false,
						"retry.enabled": false,
						"todo.enabled": false,
						"todo.reminders": false,
						"advisor.enabled": false,
						modelRoles: { default: "mock/mock-model" },
					}),
					enableLsp: false,
					enableMCP: false,
					enableIrc: false,
					keepAlive: false,
				});
			first = launch("The first launch's task");
			const firstSessionId = await firstAtRegistration.promise;
			if (!firstSessionId) throw new Error("The first launch reached session creation without a session.");
			// What the first launch has made so far: its transcript, and its session's lease with the lock file.
			const firstLaunchLeft = async () => ({
				artifacts: await treeEntries(artifactsDir),
				// The bytes do not tell a transcript written again with the same bytes from the first launch's.
				transcript: await fileIdentity(sessionFile),
				lease: await leaseOf(ownersDir, firstSessionId),
				record: recordOf(registry.get(OWNER_ID)),
			});
			const before = await firstLaunchLeft();

			const second = await launch("The second launch's task");

			expect({
				second: {
					exitCode: second.exitCode,
					refused: second.error?.includes(`Agent "${OWNER_ID}" is already owned by another session generation.`),
				},
				...(await firstLaunchLeft()),
			}).toEqual({ second: { exitCode: 1, refused: true }, ...before });
		} finally {
			releaseFirst.resolve();
			await first;
			authStorage.close();
		}
	}, 60_000);

	it("a launch given a token no reservation holds is refused and writes nothing under the id", async () => {
		const { cwd, artifactsDir } = await launchDirs();
		const registry = AgentRegistry.global();
		const authStorage = createInMemoryAuthStorage();
		try {
			const modelRegistry = stubModels(authStorage);
			const before = { files: await filesKeyedBy(artifactsDir, OWNER_ID), lease: await leaseOf(ownersDir, "none") };

			const launched = await launchOnce({
				id: OWNER_ID,
				cwd,
				artifactsDir,
				authStorage,
				modelRegistry,
				launchReservation: "no-such-reservation",
			});

			expect({
				exitCode: launched.exitCode,
				refused: launched.error?.includes(`Agent "${OWNER_ID}" is already owned by another session generation.`),
				files: await filesKeyedBy(artifactsDir, OWNER_ID),
				lease: await leaseOf(ownersDir, "none"),
				record: registry.get(OWNER_ID),
			}).toEqual({ exitCode: 1, refused: true, ...before, record: undefined });
			// The refused launch left no reservation of the id behind.
			const reservation = registry.reserveLaunch(OWNER_ID);
			expect(reservation).toBeString();
			if (reservation) registry.releaseLaunch(OWNER_ID, reservation);
		} finally {
			authStorage.close();
		}
	}, 60_000);

	it("a launch whose id another agent takes while it creates its session writes no output under the id", async () => {
		// Regression: the id was free when the launch reserved it, but another agent took it during session creation
		// (a revive or a `register`, which do not read launch reservations). The refused launch then writes `<id>.md`
		// and reports its path, so the owner's `agent://<id>` serves the refused launch's output.
		const { cwd, artifactsDir } = await launchDirs();
		const id = "TakenMidLaunch";
		const registry = AgentRegistry.global();
		const ownerHistory = { agent: "task", modelRole: "smol" };
		const authStorage = createInMemoryAuthStorage();
		let owner: AgentRef | undefined;
		let sessionCreations = 0;
		try {
			const modelRegistry = stubModels(authStorage);
			vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async () => {
				sessionCreations++;
				// Another agent takes the id first; the SDK's claim of it for this fresh spawn then fails.
				owner = registry.register({
					id,
					displayName: "task",
					kind: "sub",
					session: null,
					status: "idle",
					history: structuredClone(ownerHistory),
				});
				throw new AgentIdOwnedError(id);
			});

			const refused = await launchOnce({ id, cwd, artifactsDir, authStorage, modelRegistry });

			expect({
				sessionCreations,
				exitCode: refused.exitCode,
				error: refused.error,
				outputPath: refused.outputPath,
				written: [`${id}.md`, `${id}.json`].filter(name => fs.existsSync(path.join(artifactsDir, name))),
				ownerHoldsId: owner !== undefined && registry.get(id) === owner,
				ownerHistory: owner?.history,
			}).toEqual({
				sessionCreations: 1,
				exitCode: 1,
				error: expect.stringContaining(`Agent "${id}" is already owned by another session generation`),
				outputPath: undefined,
				written: [],
				ownerHoldsId: true,
				ownerHistory,
			});
		} finally {
			authStorage.close();
		}
	}, 15_000);

	it("a launch refused for a parked owner that can still be revived writes nothing under the id and lets its reservation go", async () => {
		// Regression: a parked owner with no session lets the launch's reservation through, so only the free-id check
		// refuses the launch. Without it, the refused launch leaves a new session's transcript `<id>.jsonl`, and that
		// session's lease file, in its artifacts directory: a transcript under the owner's id that belongs to no agent.
		const { cwd, artifactsDir } = await launchDirs();
		// The owner keeps its files in another directory (another parent spawned it): the launch's artifacts
		// directory has nothing under the id.
		const ownerDir = path.join(scratch, "owner");
		await fs.promises.mkdir(ownerDir, { recursive: true });
		const sessionFile = path.join(ownerDir, `${OWNER_ID}.jsonl`);
		const outputPath = path.join(ownerDir, `${OWNER_ID}.md`);
		// The owner's transcript, output and structured sidecar, each with known bytes.
		const header = { type: "session", version: 3, id: OWNER_SESSION_ID, timestamp: "2026-01-01T00:00:00.000Z", cwd };
		await Bun.write(sessionFile, `${JSON.stringify(header)}\n`);
		await Bun.write(outputPath, "The owner's report.\n");
		await Bun.write(path.join(ownerDir, `${OWNER_ID}.json`), '{\n  "owner": true\n}\n');
		const registry = AgentRegistry.global();
		const lifecycle = AgentLifecycleManager.global();
		const eventBus = new EventBus();
		const subagentEventBus = new EventBus();
		const observers = new SessionObserverRegistry();
		observers.subscribeToEventBus(eventBus, subagentEventBus);
		const authStorage = createInMemoryAuthStorage();
		let releaseOwnerLease: (() => void) | null = null;
		let ownerRegistered = false;
		let stopRegistryEvents: (() => void) | undefined;
		try {
			// The owner's session holds its transcript's lease until the park disposes it, as a live session does.
			const releaseLease = new FileSessionStorage().claimSession(OWNER_SESSION_ID, sessionFile);
			if (!releaseLease) throw new Error("The owner could not take its session lease.");
			releaseOwnerLease = releaseLease;
			const ownerSession = fakeSession({ extra: { dispose: async () => releaseLease() } });
			// The session a revive of the owner brings back, and the record each revive was asked to revive.
			const revived = fakeSession();
			const revivedFrom: AgentRef[] = [];
			let reviverDropped = 0;
			// The owner finished its run and stays alive: idle, adopted with its reviver, then parked.
			const owner = registry.register({
				id: OWNER_ID,
				displayName: "task",
				kind: "sub",
				session: ownerSession.session,
				sessionFile,
				status: "idle",
				history: { agent: "task", outputPath },
			});
			ownerRegistered = true;
			lifecycle.adopt(
				OWNER_ID,
				{
					idleTtlMs: 0,
					revive: async expected => {
						revivedFrom.push(expected);
						return revived.session;
					},
					onReviverDropped: () => {
						reviverDropped++;
					},
				},
				owner,
			);
			// The owner's observer row, built from its own frames: its run started, then completed.
			for (const status of ["started", "completed"] as const) {
				subagentEventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
					id: OWNER_ID,
					agent: "task",
					agentSource: "bundled",
					description: "The owner's label",
					status,
					sessionFile,
					parentToolCallId: "owner-call",
					index: 0,
				} satisfies SubagentLifecyclePayload);
			}
			await lifecycle.park(OWNER_ID);
			const modelRegistry = stubModels(authStorage);
			/** Each resource keyed by the id, and whether the owner can still be revived as the park left it. */
			const ownerState = async () => ({
				files: await filesKeyedBy(artifactsDir, OWNER_ID),
				ownerFiles: await filesKeyedBy(ownerDir, OWNER_ID),
				record: recordOf(registry.get(OWNER_ID)),
				observerRow: structuredClone(observers.getSession(OWNER_ID)),
				// Every lock file a lease ever took stays: a lease the launch took for a new session adds one.
				lease: await leaseOf(ownersDir, OWNER_SESSION_ID),
				adopted: lifecycle.has(OWNER_ID, owner),
				revives: revivedFrom.length,
				reviverDropped,
			});
			const before = await ownerState();
			// Parked with no session and still adopted with its reviver.
			expect({
				files: before.files,
				session: before.record?.session,
				status: before.record?.fields.status,
				adopted: before.adopted,
			}).toEqual({ files: {}, session: null, status: "parked", adopted: true });
			const reserve = vi.spyOn(registry, "reserveLaunch");
			const registryEvents: string[] = [];
			stopRegistryEvents = registry.onChange(event => {
				if (event.ref.id === OWNER_ID) registryEvents.push(event.type);
			});
			const framesUnder = recordFrames({ event: eventBus, subagent: subagentEventBus });

			const refused = await launchOnce({
				id: OWNER_ID,
				cwd,
				artifactsDir,
				authStorage,
				modelRegistry,
				eventBus,
				subagentEventBus,
			});

			expect({ exitCode: refused.exitCode, error: refused.error }).toEqual({
				exitCode: 1,
				error: expect.stringContaining(`Agent "${OWNER_ID}" is already owned by another session generation.`),
			});
			// Each resource keyed by the id, after the refused launch, against the same resource before it.
			expect({
				outputPath: refused.outputPath,
				...(await ownerState()),
				registryEvents,
				frames: framesUnder(OWNER_ID),
			}).toEqual({ outputPath: undefined, ...before, registryEvents: [], frames: [] });
			// The launch let its reservation go: its token holds nothing, and the id can be reserved again.
			const token = reservedToken(reserve);
			const heldAfter = token && registry.reserveLaunch(OWNER_ID, token);
			const again = registry.reserveLaunch(OWNER_ID);
			if (again) registry.releaseLaunch(OWNER_ID, again);
			expect({ token: typeof token, heldAfter, again: typeof again }).toEqual({
				token: "string",
				heldAfter: undefined,
				again: "string",
			});
			// The owner can still be revived: its reviver brings it back on the same record.
			const live = await lifecycle.ensureLive(OWNER_ID);
			expect({
				live: live === revived.session,
				revivedFrom: revivedFrom.map(ref => ref === owner),
				current: registry.get(OWNER_ID) === owner,
				status: owner.status,
			}).toEqual({ live: true, revivedFrom: [true], current: true, status: "idle" });
		} finally {
			stopRegistryEvents?.();
			if (ownerRegistered) await lifecycle.release(OWNER_ID);
			releaseOwnerLease?.();
			observers.dispose();
			authStorage.close();
		}
	}, 60_000);

	const releaseRows: ReadonlyArray<{
		name: string;
		agentId: string;
		/** The model's answers to the first launch, from its first request on; later requests get one line. */
		makeHandler?: () => () => MockResponse;
		/** What the first launch's session creation does instead, before the session registers the id. */
		firstSession?: (abort: AbortController) => Promise<CreateAgentSessionResult>;
		expectFirst: (first: SingleResult, heldAtModelRequest: boolean | undefined) => void;
	}> = [
		{
			name: "success",
			agentId: "ReleaseSuccess",
			expectFirst: (first, heldAtModelRequest) => {
				// The id is registered by the time the model is asked, and the reservation is still held then.
				expect({ exitCode: first.exitCode, error: first.error, heldAtModelRequest }).toEqual({
					exitCode: 0,
					error: undefined,
					heldAtModelRequest: true,
				});
			},
		},
		{
			name: "failure after registration",
			agentId: "ReleaseFailure",
			makeHandler: () => {
				let modelCalls = 0;
				return () =>
					modelCalls++ === 0
						? { throw: "provider error after registration" }
						: { content: ["The launch's reply."] };
			},
			expectFirst: (first, heldAtModelRequest) => {
				expect(first.exitCode).toBe(1);
				expect(Boolean(first.aborted)).toBe(false);
				expect(first.error).toContain("provider error after registration");
				expect(heldAtModelRequest).toBe(true);
			},
		},
		{
			name: "an abort before registration",
			agentId: "ReleaseAbort",
			// The caller aborts while session creation is still under way; it never settles.
			firstSession: abort => {
				abort.abort("caller cancelled");
				return Promise.withResolvers<never>().promise;
			},
			expectFirst: (first, heldAtModelRequest) => {
				expect({ exitCode: first.exitCode, aborted: Boolean(first.aborted), heldAtModelRequest }).toEqual({
					exitCode: 1,
					aborted: true,
					heldAtModelRequest: undefined,
				});
			},
		},
		{
			name: "a throw before registration",
			agentId: "ReleaseThrow",
			firstSession: async () => {
				throw new Error("session startup failed before registration");
			},
			expectFirst: (first, heldAtModelRequest) => {
				expect(first.exitCode).toBe(1);
				expect(first.error).toContain("session startup failed before registration");
				expect(heldAtModelRequest).toBeUndefined();
			},
		},
	];

	for (const row of releaseRows) {
		it(`releases its id reservation after ${row.name}`, async () => {
			const { cwd, artifactsDir } = await launchDirs();
			const id = row.agentId;
			const registry = AgentRegistry.global();
			const authStorage = createInMemoryAuthStorage();
			const abort = new AbortController();
			let registered: string[] = [];
			let stopRegistryEvents: (() => void) | undefined;
			try {
				const reserve = vi.spyOn(registry, "reserveLaunch");
				let heldAtModelRequest: boolean | undefined;
				const answer = row.makeHandler?.() ?? (() => ({ content: ["The launch's reply."] }));
				const modelRegistry = stubModels(authStorage, () => {
					const token = reservedToken(reserve);
					heldAtModelRequest ??=
						token !== undefined && registry.get(id) !== undefined && registry.reserveLaunch(id, token) === token;
					return answer();
				});
				const firstSession = row.firstSession;
				if (firstSession) {
					const createAgentSession = sdkModule.createAgentSession;
					let sessions = 0;
					vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options =>
						sessions++ === 0 ? firstSession(abort) : createAgentSession(options),
					);
				}
				stopRegistryEvents = registry.onChange(event => {
					if (event.type === "registered" && event.ref.id === id) registered.push(event.ref.id);
				});
				const launch = (signal?: AbortSignal) =>
					launchOnce({ id, cwd, artifactsDir, authStorage, modelRegistry, signal });

				const first = await launch(abort.signal);
				row.expectFirst(first, heldAtModelRequest);
				const token = reservedToken(reserve);
				expect(token).toBeString();
				// The reservation is gone once the run has ended.
				expect({ held: token && registry.reserveLaunch(id, token), record: registry.get(id) }).toEqual({
					held: undefined,
					record: undefined,
				});

				registered = [];
				const second = await launch();
				expect({
					exitCode: second.exitCode,
					error: second.error,
					output: second.output.trim(),
					registered,
				}).toEqual({ exitCode: 0, error: undefined, output: "The launch's reply.", registered: [id] });
			} finally {
				stopRegistryEvents?.();
				authStorage.close();
			}
		}, 60_000);
	}

	it("holds its id reservation until a one-shot run's deferred session disposal settles", async () => {
		const { cwd, artifactsDir } = await launchDirs();
		const id = "DeferredDisposal";
		const registry = AgentRegistry.global();
		const authStorage = createInMemoryAuthStorage();
		const disposal = Promise.withResolvers<void>();
		try {
			const modelRegistry = stubModels(authStorage);
			// The first launch's session takes until the test lets it go to dispose: past the run's cleanup grace.
			const createAgentSession = sdkModule.createAgentSession;
			let sessions = 0;
			vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async options => {
				const created = await createAgentSession(options);
				if (sessions++ === 0) {
					const dispose = created.session.dispose.bind(created.session);
					vi.spyOn(created.session, "dispose").mockImplementation(async disposeOptions => {
						await disposal.promise;
						await dispose(disposeOptions);
					});
				}
				return created;
			});
			const reserve = vi.spyOn(registry, "reserveLaunch");
			const released = whenReleased(registry, id, () => reservedToken(reserve));
			let deferred: Promise<void> | undefined;
			const first = await launchOnce({
				id,
				cwd,
				artifactsDir,
				authStorage,
				modelRegistry,
				cleanupGraceMs: 200,
				onCleanupDeferred: completion => {
					deferred = completion;
				},
			});
			const token = reservedToken(reserve);
			if (!deferred || !token) throw new Error("The first run did not reserve its id and defer its disposal.");

			const second = await launchOnce({ id, cwd, artifactsDir, authStorage, modelRegistry });
			const heldWhileDisposing = registry.reserveLaunch(id, token);
			disposal.resolve();
			await within(released, 10_000, "The release of the first run's reservation");

			expect({
				first: first.exitCode,
				second: {
					exitCode: second.exitCode,
					refused: second.error?.includes(`Agent "${id}" is already owned by another session generation.`),
				},
				heldWhileDisposing,
				heldAfterDisposal: registry.reserveLaunch(id, token),
			}).toEqual({
				first: 0,
				second: { exitCode: 1, refused: true },
				heldWhileDisposing: token,
				heldAfterDisposal: undefined,
			});
			const reservation = registry.reserveLaunch(id);
			expect(reservation).toBeString();
			if (reservation) registry.releaseLaunch(id, reservation);
		} finally {
			disposal.resolve();
			authStorage.close();
		}
	}, 60_000);

	it("releases a worker-homed launch's id reservation when its worker ends while the launch holds it", async () => {
		const { cwd, artifactsDir } = await launchDirs();
		const id = "WorkerEndsMidLaunch";
		const registry = AgentRegistry.global();
		const server = new FakeChatServer();
		const { pool, end } = workerPool();
		const authStorage = createInMemoryAuthStorage();
		try {
			const modelRegistry = new ModelRegistry(
				authStorage,
				await server.writeModelsYml(path.join(scratch, "home", ".omp", "agent")),
			);
			await modelRegistry.refresh();
			const reserve = vi.spyOn(registry, "reserveLaunch");
			const running = launchOnce({
				id,
				cwd,
				artifactsDir,
				authStorage,
				modelRegistry,
				model: FakeChatServer.MODEL,
				systemPrompt: server.marker,
				task: server.holdTask,
			});
			await within(server.held(), 60_000, "The worker launch's model request");
			// The worker reserved the id on main.
			const token = reservedToken(reserve);
			const heldMidRun = token && registry.reserveLaunch(id, token);
			const [worker] = pool.workers();
			if (!worker) throw new Error("The pool placed the launch on the main thread.");
			worker.terminate("worker ended during its launch");
			const result = await running;

			expect({
				exitCode: result.exitCode,
				heldMidRun,
				heldAfterExit: token && registry.reserveLaunch(id, token),
			}).toEqual({ exitCode: 1, heldMidRun: token, heldAfterExit: undefined });
			expect(token).toBeString();
		} finally {
			end();
			server.stop();
			authStorage.close();
		}
	}, 120_000);

	it("releases a worker-homed launch's id reservation when the launch ends on its worker", async () => {
		const { cwd, artifactsDir } = await launchDirs();
		const id = "EndsOnWorker";
		const registry = AgentRegistry.global();
		const server = new FakeChatServer();
		const { pool, end } = workerPool();
		const authStorage = createInMemoryAuthStorage();
		try {
			const modelRegistry = new ModelRegistry(
				authStorage,
				await server.writeModelsYml(path.join(scratch, "home", ".omp", "agent")),
			);
			await modelRegistry.refresh();
			const reserve = vi.spyOn(registry, "reserveLaunch");

			const result = await launchOnce({
				id,
				cwd,
				artifactsDir,
				authStorage,
				modelRegistry,
				model: FakeChatServer.MODEL,
				systemPrompt: server.marker,
				task: "ping",
			});

			const token = reservedToken(reserve);
			expect({
				onWorker: pool.workers().length,
				exitCode: result.exitCode,
				output: result.output.trim(),
				held: token && registry.reserveLaunch(id, token),
				record: registry.get(id),
			}).toEqual({ onWorker: 1, exitCode: 0, output: "pong", held: undefined, record: undefined });
			expect(token).toBeString();
			const reservation = registry.reserveLaunch(id);
			expect(reservation).toBeString();
			if (reservation) registry.releaseLaunch(id, reservation);
		} finally {
			end();
			server.stop();
			authStorage.close();
		}
	}, 120_000);
});
