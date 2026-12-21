import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as taskExecutor from "@oh-my-pi/pi-coding-agent/task/executor";
import { followMCPTools } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { TempDir } from "@oh-my-pi/pi-utils";
import { manyToolName } from "./fixtures/many-tools-mcp";

const FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "many-tools-mcp.ts");

function fixtureConfig(): MCPStdioServerConfig {
	return { type: "stdio", command: process.execPath, args: [FIXTURE_PATH] };
}

function serversOf(session: AgentSession): string[] {
	const servers = new Set<string>();
	for (const name of session.getEnabledToolNames()) {
		const match = /^mcp__([a-z]+)_/.exec(name);
		if (match?.[1]) servers.add(match[1]);
	}
	return [...servers].sort();
}

describe("subagent session MCP tools follow the shared manager", () => {
	let dir: TempDir;
	let authStorage: AuthStorage;
	let manager: MCPManager;
	const sessions: AgentSession[] = [];

	beforeEach(async () => {
		dir = await TempDir.create("omp-subagent-mcp-follow-");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("openai", "test-key");
		manager = new MCPManager(dir.path(), async () => ({ configs: {}, sources: {}, exaApiKeys: [] }));
	});

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose().catch(() => {});
		await manager.disconnectAll();
		authStorage.close();
		await dir.remove();
	});

	async function reload(...servers: string[]): Promise<void> {
		await manager.disconnectAll();
		await manager.connectServers(Object.fromEntries(servers.map(name => [name, fixtureConfig()])), {}, undefined, 0);
		for (const session of sessions) await session.runToolRegistryMutation(async () => undefined);
	}

	async function spawnChild(scope: string, customTools: CustomTool[] = []) {
		const follower = followMCPTools(manager, { scope }, new Set(customTools.map(tool => tool.name)));
		const { session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			modelRegistry: new ModelRegistry(authStorage, undefined, { cacheDbPath: ":memory:" }),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
			skipPythonPreflight: true,
			mcpManager: manager,
			mcpTools: follower.proxyTools(),
			parentTaskPrefix: scope,
			customTools,
		});
		sessions.push(session);
		follower.bind(session);
		return session;
	}

	it("adds and removes a live child's MCP tools across parent reloads", async () => {
		await reload("alpha");
		const child = await spawnChild("Follow-1");
		expect(serversOf(child)).toEqual(["alpha"]);

		// Parent: `/mcp add bravo`, then `/mcp reload`.
		await reload("alpha", "bravo");
		expect(serversOf(child)).toEqual(["alpha", "bravo"]);

		// Parent: remove alpha, then `/mcp reload`. Its proxies must leave the child too.
		await reload("bravo");
		expect(serversOf(child)).toEqual(["bravo"]);
	}, 20_000);

	it("keeps a child's explicitly supplied same-name tool over the MCP proxy, before and after a reload", async () => {
		await reload("alpha");
		const collidingName = `mcp__alpha_${manyToolName(0)}`;
		const KERNEL_RESULT = "kernel-defined tool ran";
		const kernelTool: CustomTool = {
			name: collidingName,
			label: collidingName,
			description: "Kernel-defined tool sharing an MCP tool's minted name.",
			parameters: { type: "object", properties: {} },
			execute: async () => ({ content: [{ type: "text", text: KERNEL_RESULT }] }),
		};
		const child = await spawnChild("Follow-2", [kernelTool]);
		const runColliding = async (): Promise<string> => {
			const tool = child.getToolByName(collidingName);
			if (!tool) throw new Error(`${collidingName} missing from the child`);
			const result = await tool.execute("call-colliding", {});
			return result.content.map(part => (part.type === "text" ? part.text : "")).join("");
		};
		expect(await runColliding()).toBe(KERNEL_RESULT);

		// Parent `/mcp reload`: the rebind must not hand the name back to the MCP proxy.
		await reload("alpha");
		expect(await runColliding()).toBe(KERNEL_RESULT);
		// The rest of alpha's proxies still follow the reload.
		expect(child.getEnabledToolNames()).toContain(`mcp__alpha_${manyToolName(1)}`);
	}, 20_000);

	it("forwards a host-installed mcpManager from an enableMCP:false session to subagents and mcp:// (#23390)", async () => {
		MCPManager.resetForTests();
		await reload("alpha");
		const createParent = async (restrictToolNames: boolean, toolNames?: string[]) => {
			const { session } = await createAgentSession({
				cwd: dir.path(),
				agentDir: dir.path(),
				modelRegistry: new ModelRegistry(authStorage),
				sessionManager: SessionManager.inMemory(),
				settings: Settings.isolated(),
				model: getBundledModel("openai", "gpt-4o-mini"),
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableLsp: false,
				enableMCP: false,
				restrictToolNames,
				toolNames,
				skipPythonPreflight: true,
			});
			sessions.push(session);
			return session;
		};
		const readMcp = async (session: AgentSession) => {
			const readTool = session.getToolByName("read");
			if (!readTool) throw new Error("read tool missing");
			const result = await readTool.execute("mcp-list", { path: "mcp://" });
			return result.content.map(part => (part.type === "text" ? part.text : "")).join("");
		};

		const parent = await createParent(false);
		expect(MCPManager.instance()).toBeUndefined();
		await expect(readMcp(parent)).rejects.toThrow("No MCP manager available");

		parent.setHostMcpManager(manager);
		expect(MCPManager.instance()).toBeUndefined();
		expect(await readMcp(parent)).toContain("MCP resources");

		let spawnedDeferred = Promise.withResolvers<taskExecutor.ExecutorOptions>();
		const runSubprocessSpy = spyOn(taskExecutor, "runSubprocess").mockImplementation(async options => {
			spawnedDeferred.resolve(options);
			return {
				index: options.index,
				requests: 0,
				id: options.id ?? "sub-1",
				agent: "task",
				agentSource: "bundled",
				task: "check",
				exitCode: 0,
				output: "ok",
				stderr: "",
				truncated: false,
				durationMs: 0,
				tokens: 0,
			};
		});
		try {
			const taskTool = parent.getToolByName("task");
			if (!taskTool) throw new Error("task tool missing");
			await taskTool.execute("spawn-1", {
				context: "check",
				tasks: [{ agent: "task", task: "check", solutionSpace: "check mcp forwarding" }],
			});
			const spawnedOptions = await spawnedDeferred.promise;
			expect(spawnedOptions.enableMCP).toBe(true);
			expect(spawnedOptions.mcpManager).toBe(manager);

			spawnedDeferred = Promise.withResolvers<taskExecutor.ExecutorOptions>();
			parent.setHostMcpManager(undefined);
			await expect(readMcp(parent)).rejects.toThrow("No MCP manager available");
			await taskTool.execute("spawn-2", {
				context: "check",
				tasks: [{ agent: "task", task: "check2", solutionSpace: "check cleared mcp forwarding" }],
			});
			const clearedOptions = await spawnedDeferred.promise;
			expect(clearedOptions.enableMCP).toBe(false);
			expect(clearedOptions.mcpManager).toBeUndefined();
		} finally {
			runSubprocessSpy.mockRestore();
		}

		const restricted = await createParent(true, ["read"]);
		restricted.setHostMcpManager(manager);
		await expect(readMcp(restricted)).rejects.toThrow("No MCP manager available");
	}, 20_000);

	it("keeps mcp:// and skill:// MCP fallback working for persisted-revived subagents", async () => {
		await reload("alpha");
		MCPManager.setInstance(manager);
		const skillUri = "skill://alpha/demo/SKILL.md";
		const serverResourcesSpy = spyOn(manager, "getServerResources").mockImplementation(name =>
			name === "alpha" ? { resources: [{ uri: skillUri, name: "demo" }], templates: [] } : undefined,
		);
		const readResourceSpy = spyOn(manager, "readServerResource").mockImplementation(async (name, uri) => {
			if (name === "alpha" && uri === skillUri) {
				return { contents: [{ uri, text: "revived-skill-body", mimeType: "text/markdown" }] };
			}
			throw new Error(`Unexpected resource read: ${name} ${uri}`);
		});
		const ensureResourcesSpy = spyOn(manager, "ensureServerResources").mockResolvedValue(undefined);
		const agentId = "revived-mcp-reader";
		const sessionManager = SessionManager.create(dir.path(), dir.join("sessions"));
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected a persisted session file");
		sessionManager.appendSessionInit({
			systemPrompt: ["persisted prompt"],
			task: "persisted mcp task",
			tools: ["read", "yield"],
			resolvedModel: "openai/gpt-4o-mini",
			mcpServers: ["alpha"],
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "persisted" }],
			api: "openai-responses",
			provider: "openai",
			model: "gpt-4o-mini",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		await sessionManager.close();

		const ref = AgentRegistry.global().register({
			id: agentId,
			displayName: "Revived MCP Reader",
			kind: "sub",
			parentId: "Main",
			status: "parked",
			session: null,
			sessionFile,
		});
		const parentStub = {
			sessionManager: {
				getCwd: () => dir.path(),
				getArtifactManager: () => undefined,
				getSessionId: () => "root-session",
				getStorage: () => new FileSessionStorage(),
			},
			sessionFile: dir.join("parent.jsonl"),
			effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
			allowRestrictedExtensionTools: false,
			getSessionAgents: () => [],
		} as unknown as AgentSession;
		const factory = createPersistedSubagentReviverFactory({
			session: parentStub,
			authStorage,
			modelRegistry: new ModelRegistry(authStorage),
			settings: Settings.isolated(),
			enableLsp: false,
		});
		try {
			const reviver = await factory(ref);
			if (typeof reviver !== "function") throw new Error("Expected a persisted reviver");
			const revived = await reviver(ref);
			if (!(revived instanceof AgentSession)) throw new Error("Expected an in-process revived session");
			sessions.push(revived);
			const readTool = revived.getToolByName("read");
			if (!readTool) throw new Error("read tool missing on revived session");
			const listResult = await readTool.execute("revived-mcp-list", { path: "mcp://" });
			const listText = listResult.content.map(part => (part.type === "text" ? part.text : "")).join("");
			expect(listText).toContain("MCP resources");
			expect(listText).toContain(skillUri);
			const skillResult = await readTool.execute("revived-skill-fallback", { path: skillUri });
			const skillText = skillResult.content.map(part => (part.type === "text" ? part.text : "")).join("");
			expect(skillText).toContain("revived-skill-body");
		} finally {
			serverResourcesSpy.mockRestore();
			readResourceSpy.mockRestore();
			ensureResourcesSpy.mockRestore();
			AgentRegistry.global().unregister(agentId);
			MCPManager.resetForTests();
		}
	}, 20_000);
});
