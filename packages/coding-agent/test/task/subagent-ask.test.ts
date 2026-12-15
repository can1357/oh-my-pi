import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { parseAgentFields } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import type {
	ExtensionFormDialogResult,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { USER_AWAIT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-awaits";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { AskTool } from "@oh-my-pi/pi-coding-agent/tools/ask";
import { createUiAskDialogHost } from "@oh-my-pi/pi-coding-agent/tools/ask-host";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { executorOptions, mockCreateAgentSession, taskAgent, yieldingSession } from "../helpers/ucodingagen9";

const mockModel: Model<Api> = buildModel({
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200000,
	maxTokens: 8192,
});

function createUI(formDialog: ExtensionUIContext["formDialog"]): ExtensionUIContext {
	return {
		select: async () => undefined,
		confirm: async () => false,
		input: async () => undefined,
		editor: async () => undefined,
		formDialog,
		notify: () => {},
		setStatus: () => {},
		setWidget: () => {},
		setTitle: () => {},
		custom: async () => undefined as never,
		setEditorText: () => {},
		getEditorText: () => "",
		getAllThemes: async () => [],
		getTheme: async () => undefined,
		setTheme: async () => ({ success: false, error: "unsupported" }),
		setFooter: () => {},
		setHeader: () => {},
		getToolsExpanded: () => false,
		setToolsExpanded: () => {},
		onTerminalInput: () => () => {},
		theme: {} as ExtensionUIContext["theme"],
	} as unknown as ExtensionUIContext;
}

describe("subagent ask bridge and explicit opt-in", () => {
	let tempDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeEach(async () => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		tempDir = path.join(os.tmpdir(), `omp-subagent-ask-${Snowflake.next()}`);
		await fs.mkdir(tempDir, { recursive: true });
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir, "models.yml"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		authStorage.close();
		removeSyncWithRetries(tempDir);
	});

	it("parses ask boolean from agent frontmatter", () => {
		expect(parseAgentFields({ name: "helper", description: "d", ask: true })?.ask).toBe(true);
		expect(parseAgentFields({ name: "helper", description: "d", ask: "false" })?.ask).toBe(false);
		expect(parseAgentFields({ name: "helper", description: "d" })?.ask).toBeUndefined();
	});

	it("gives opted-in child session AskTool while keeping hasUI false and forwarding sourceAgentId", async () => {
		let seenOpts: ExtensionUIDialogOptions | undefined;
		const shown = Promise.withResolvers<void>();
		const deferred = Promise.withResolvers<ExtensionFormDialogResult | undefined>();

		const rootResult = await sdkModule.createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			model: mockModel,
			hasUI: true,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated({ "ask.notify": "off" }),
		});
		expect(rootResult.session.rootAskHost?.isAvailable()).toBe(false);
		const rawUi = createUI(async (_html, opts) => {
			seenOpts = opts;
			shown.resolve();
			return deferred.promise;
		});
		rootResult.setToolUIContext(rawUi, true);
		expect(rootResult.session.rootAskHost?.isAvailable()).toBe(true);

		const childResult = await sdkModule.createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			model: mockModel,
			hasUI: false,
			rootAskHost: rootResult.session.rootAskHost,
			askEnabled: true,
			taskDepth: 1,
			parentTaskPrefix: "Reviewer-1",
			agentId: "Reviewer-1",
			parentAgentId: MAIN_AGENT_ID,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated({ "ask.notify": "off" }),
		});

		expect(childResult.session.getEnabledToolNames()).toContain("ask");
		const childAsk = childResult.session.getToolByName("ask") as AskTool | undefined;
		expect(childAsk).toBeDefined();
		// Headless subagent keeps no-op UI on extensionRunner and denies prompt-tier approvals.
		expect(childResult.session.extensionRunner?.getUIContext()?.formDialog).toBeUndefined();
		expect(await childResult.session.extensionRunner?.getUIContext()?.confirm("Approve?", "run")).toBe(false);

		const abort = vi.fn();
		const callPromise = childAsk!.execute(
			"child-ask-1",
			{ html: '<form><input name="choice" value="ok"></form>', title: "Confirm Fix" },
			undefined,
			undefined,
			{ hasUI: false, abort } as unknown as AgentToolContext,
		);

		await shown.promise;

		expect(seenOpts?.sourceAgentId).toBe("Reviewer-1");
		expect(seenOpts?.title).toBe("Confirm Fix");
		// Main's await registry must not be blocked on @user; the subagent's own await registry holds USER_AWAIT_ID.
		expect(AgentRegistry.global().awaits.blocksOn("Reviewer-1", USER_AWAIT_ID, 0)).toBe(true);
		expect(AgentRegistry.global().awaits.blocksOn(MAIN_AGENT_ID, USER_AWAIT_ID, 0)).toBe(false);

		// Dismissing returns a non-aborting cancelled result instead of calling abort().
		deferred.resolve(undefined);
		const result = await callPromise;
		expect(abort).not.toHaveBeenCalled();
		expect(result.details).toEqual({ answers: [], cancelled: true });
		expect(AgentRegistry.global().awaits.blocksOn("Reviewer-1", USER_AWAIT_ID, 0)).toBe(false);

		await childResult.session.dispose();
		await rootResult.session.dispose();
	});

	it("withholds AskTool when not opted in or when rootAskHost is unavailable", async () => {
		const rawUi = createUI(async () => ({ data: { a: "1" } }));
		const rootAskHost = createUiAskDialogHost(() => rawUi, Settings.isolated({ "ask.notify": "off" }));

		const unoptedChild = await sdkModule.createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			model: mockModel,
			hasUI: false,
			rootAskHost,
			askEnabled: false,
			taskDepth: 1,
			parentTaskPrefix: "Worker-1",
			agentId: "Worker-1",
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated({ "ask.notify": "off" }),
		});
		expect(unoptedChild.session.getEnabledToolNames()).not.toContain("ask");
		await unoptedChild.session.dispose();

		const headlessRootHost = createUiAskDialogHost(() => undefined, Settings.isolated({ "ask.notify": "off" }));
		const optedUnderHeadless = await sdkModule.createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			model: mockModel,
			hasUI: false,
			rootAskHost: headlessRootHost,
			askEnabled: true,
			taskDepth: 1,
			parentTaskPrefix: "Worker-2",
			agentId: "Worker-2",
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated({ "ask.notify": "off" }),
		});
		expect(optedUnderHeadless.session.getEnabledToolNames()).not.toContain("ask");
		await optedUnderHeadless.session.dispose();
	});

	it("persists ask: true into session_init and restores AskTool on cold revival", async () => {
		const subManager = SessionManager.create(tempDir, path.join(tempDir, "sessions"));
		const sessionFile = subManager.getSessionFile();
		if (!sessionFile) throw new Error("expected persisted session file");
		subManager.appendSessionInit({
			systemPrompt: ["Subagent prompt"],
			task: "Review",
			tools: ["read", "ask"],
			agent: "reviewer",
			ask: true,
		});
		subManager.appendMessage({ role: "user", content: "Review", timestamp: 1 });
		subManager.appendMessage({
			role: "assistant",
			api: mockModel.api,
			provider: mockModel.provider,
			model: mockModel.id,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			content: [{ type: "text", text: "Done" }],
			timestamp: 2,
		});
		await subManager.flush();
		await subManager.close();

		const rawUi = createUI(async () => ({ data: { ok: "yes" } }));
		const rootAskHost = createUiAskDialogHost(() => rawUi, Settings.isolated({ "ask.notify": "off" }));
		const rootSession = await sdkModule.createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			model: mockModel,
			hasUI: true,
			rootAskHost,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated({ "ask.notify": "off" }),
		});
		const factory = createPersistedSubagentReviverFactory({
			session: rootSession.session,
			authStorage,
			modelRegistry,
			settings: rootSession.session.settings,
			enableLsp: false,
			eventBus: new EventBus(),
		});
		const ref = AgentRegistry.global().register({
			id: "ReviveAsk-1",
			displayName: "ReviveAsk-1",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			status: "parked",
			session: null,
			sessionFile,
		});
		const reviver = await factory(ref);
		if (!reviver || typeof reviver !== "function") throw new Error("expected persisted reviver");
		const revived = await reviver(ref);
		if (!(revived instanceof AgentSession)) throw new Error("expected in-process AgentSession");
		expect(revived.getEnabledToolNames()).toContain("ask");
		expect(revived.getEnabledToolNames()).toContain("read");
		await revived.dispose();
		await rootSession.session.dispose();
	});

	it("TaskTool forwards per-task ask override and rootAskHost to runSubprocess", async () => {
		const rawUi = createUI(async () => ({ data: { ok: "yes" } }));
		const rootAskHost = createUiAskDialogHost(() => rawUi, Settings.isolated({ "ask.notify": "off" }));
		const agent: AgentDefinition = {
			name: "custom",
			description: "Custom agent",
			systemPrompt: "Sys",
			tools: ["read"],
			source: "user",
		};
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
		const seenExecutorOptions: executorModule.ExecutorOptions[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			seenExecutorOptions.push(options);
			return {
				index: 0,
				id: options.id ?? "custom-1",
				agent: "custom",
				agentSource: "user",
				task: options.task,
				assignment: options.task,
				exitCode: 0,
				output: "ok",
				stderr: "",
				truncated: false,
				durationMs: 1,
				tokens: 0,
				requests: 1,
			};
		});

		const session = {
			cwd: tempDir,
			hasUI: true,
			rootAskHost,
			settings: Settings.isolated({ "task.batch": false, "task.isolation.enabled": false }),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getActiveModel: () => mockModel,
			getActiveModelString: () => "anthropic/claude-sonnet-4-5",
			authStorage,
			modelRegistry,
		} as unknown as ToolSession;

		const taskTool = await TaskTool.create(session);
		await taskTool.execute("t-1", {
			agent: "custom",
			name: "Helper",
			task: "Do work",
			solutionSpace: "one change",
			ask: true,
		});
		expect(seenExecutorOptions).toHaveLength(1);
		expect(seenExecutorOptions[0]?.ask).toBe(true);
		expect(seenExecutorOptions[0]?.rootAskHost).toBe(rootAskHost);
	});

	it("TaskTool forwards batch-mode tasks[].ask overrides to runSubprocess", async () => {
		const rawUi = createUI(async () => ({ data: { ok: "yes" } }));
		const rootAskHost = createUiAskDialogHost(() => rawUi, Settings.isolated({ "ask.notify": "off" }));
		const agent: AgentDefinition = {
			name: "custom",
			description: "Custom agent",
			systemPrompt: "Sys",
			tools: ["read"],
			source: "user",
		};
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [agent], projectAgentsDir: null });
		const seenExecutorOptions: executorModule.ExecutorOptions[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			seenExecutorOptions.push(options);
			return {
				index: options.index,
				id: options.id ?? `custom-${options.index}`,
				agent: "custom",
				agentSource: "user",
				task: options.task,
				assignment: options.task,
				exitCode: 0,
				output: "ok",
				stderr: "",
				truncated: false,
				durationMs: 1,
				tokens: 0,
				requests: 1,
			};
		});

		const session = {
			cwd: tempDir,
			hasUI: true,
			rootAskHost,
			settings: Settings.isolated({ "task.batch": true, "task.isolation.enabled": false }),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getActiveModel: () => mockModel,
			getActiveModelString: () => "anthropic/claude-sonnet-4-5",
			authStorage,
			modelRegistry,
		} as unknown as ToolSession;

		const taskTool = await TaskTool.create(session);
		await taskTool.execute("t-batch", {
			context: "Batch context",
			tasks: [
				{ agent: "custom", name: "AskYes", task: "Task 1", solutionSpace: "one change", ask: true },
				{ agent: "custom", name: "AskNo", task: "Task 2", solutionSpace: "one change", ask: false },
			],
		});
		expect(seenExecutorOptions).toHaveLength(2);
		expect(seenExecutorOptions.find(o => o.id === "AskYes")?.ask).toBe(true);
		expect(seenExecutorOptions.find(o => o.id === "AskNo")?.ask).toBe(false);
	});

	it("runSubprocess enforces allowAsk precedence and restrictToolNames", async () => {
		const spy = mockCreateAgentSession(yieldingSession().session);
		const rootAskHost = createUiAskDialogHost(() => undefined, Settings.isolated({ "ask.notify": "off" }));
		const cases = [
			{
				name: "options.ask=false overrides agent.ask=true and agent.tools=['ask']",
				agent: { ...taskAgent, tools: ["read", "ask"], ask: true },
				ask: false,
				expectedTools: ["read"],
				expectedAskEnabled: false,
			},
			{
				name: "agent.ask=false overrides agent.tools=['ask']",
				agent: { ...taskAgent, tools: ["read", "ask"], ask: false },
				ask: undefined,
				expectedTools: ["read"],
				expectedAskEnabled: false,
			},
			{
				name: "agent.ask=false is a hard deny even when options.ask=true",
				agent: { ...taskAgent, tools: ["read"], ask: false },
				ask: true,
				expectedTools: ["read"],
				expectedAskEnabled: false,
			},
			{
				name: "restrictToolNames=true prevents injecting ask even when allowAsk=true",
				agent: { ...taskAgent, tools: ["read"], ask: true },
				ask: undefined,
				restrictToolNames: true,
				expectedTools: ["read"],
				expectedAskEnabled: false,
			},
			{
				name: "restrictToolNames=true still strips ask when allowAsk=false",
				agent: { ...taskAgent, tools: ["read", "ask"], ask: false },
				ask: false,
				restrictToolNames: true,
				expectedTools: ["read"],
				expectedAskEnabled: false,
			},
			{
				name: "options.ask=true injects ask when agent.ask is unset and restrictToolNames is false",
				agent: { ...taskAgent, tools: ["read"] },
				ask: true,
				expectedTools: ["read", "ask"],
				expectedAskEnabled: true,
			},
			{
				name: "restrictToolNames=true with omitted tools denies askEnabled and rootAskHost",
				agent: { ...taskAgent, tools: undefined, ask: true },
				restrictToolNames: true,
				expectedTools: undefined,
				expectedAskEnabled: false,
			},
		];

		for (const [index, testCase] of cases.entries()) {
			const result = await executorModule.runSubprocess(
				executorOptions({
					agent: testCase.agent,
					ask: testCase.ask,
					restrictToolNames: testCase.restrictToolNames,
					rootAskHost,
				}),
			);
			expect(result.exitCode, testCase.name).toBe(0);
			const forwarded = spy.mock.calls[index]?.[0];
			expect(forwarded?.toolNames, testCase.name).toEqual(testCase.expectedTools);
			expect(forwarded?.askEnabled, testCase.name).toBe(testCase.expectedAskEnabled);
			expect(forwarded?.rootAskHost, testCase.name).toBe(testCase.expectedAskEnabled ? rootAskHost : undefined);
		}
	});

	it("denies rootAskHost to unopted-in subagent so it cannot escalate to ask via task({ ask: true })", async () => {
		const rawUi = createUI(async () => ({ data: { ok: "yes" } }));
		const rootAskHost = createUiAskDialogHost(() => rawUi, Settings.isolated({ "ask.notify": "off" }));
		const childAgent: AgentDefinition = {
			name: "custom",
			description: "Custom agent",
			systemPrompt: "Sys",
			tools: ["read"],
			source: "user",
		};
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [childAgent], projectAgentsDir: null });

		const unoptedSubagent = await sdkModule.createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry,
			model: mockModel,
			hasUI: false,
			rootAskHost,
			askEnabled: false,
			taskDepth: 1,
			parentTaskPrefix: "ParentSub-1",
			agentId: "ParentSub-1",
			parentAgentId: MAIN_AGENT_ID,
			spawns: "*",
			toolNames: ["read", "task"],
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			sessionManager: SessionManager.inMemory(tempDir),
			settings: Settings.isolated({ "ask.notify": "off", "task.batch": false, "task.isolation.enabled": false }),
		});

		expect(unoptedSubagent.session.rootAskHost).toBeUndefined();
		expect(unoptedSubagent.session.getEnabledToolNames()).not.toContain("ask");
		const seenExecutorOptions: executorModule.ExecutorOptions[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			seenExecutorOptions.push(options);
			return {
				index: 0,
				id: options.id ?? "custom-1",
				agent: "custom",
				agentSource: "user",
				task: options.task,
				assignment: options.task,
				exitCode: 0,
				output: "ok",
				stderr: "",
				truncated: false,
				durationMs: 1,
				tokens: 0,
				requests: 1,
			};
		});

		const taskTool = await TaskTool.create({
			cwd: tempDir,
			hasUI: false,
			rootAskHost: unoptedSubagent.session.rootAskHost,
			settings: unoptedSubagent.session.settings,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getActiveModel: () => mockModel,
			getActiveModelString: () => "anthropic/claude-sonnet-4-5",
			authStorage,
			modelRegistry,
		} as unknown as ToolSession);
		await taskTool.execute("t-escalate", {
			agent: "custom",
			name: "Grandchild",
			task: "Try escalating",
			solutionSpace: "one change",
			ask: true,
		});

		expect(seenExecutorOptions).toHaveLength(1);
		expect(seenExecutorOptions[0]?.rootAskHost).toBeUndefined();
		await unoptedSubagent.session.dispose();
		expect(JSON.stringify(taskTool.parameters.toJsonSchema())).not.toContain('"ask"');
		expect(taskTool.description).not.toContain("- `ask`:");

		const uiRootTaskTool = await TaskTool.create({
			cwd: tempDir,
			hasUI: true,
			rootAskHost: createUiAskDialogHost(
				() => createUI(async () => undefined),
				Settings.isolated({ "ask.notify": "off" }),
			),
			settings: Settings.isolated({ "ask.notify": "off", "task.batch": false, "task.isolation.enabled": false }),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getActiveModel: () => mockModel,
			getActiveModelString: () => "anthropic/claude-sonnet-4-5",
			authStorage,
			modelRegistry,
		} as unknown as ToolSession);
		expect(JSON.stringify(uiRootTaskTool.parameters.toJsonSchema())).toContain('"ask":{"type":"boolean"}');
		expect(uiRootTaskTool.description).toContain("- `ask`:");
	});
});
