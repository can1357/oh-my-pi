/**
 * ACP permission gate in AgentSession: tools with a real ACP approval policy (bash/delete/move) are gated
 * behind `ClientBridge.requestPermission`; regular file-editing tools keep their TUI no-approval behavior.
 */
import { afterAll, afterEach, beforeAll, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool, type AgentToolContext, type ToolCallContext } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionRuntime, extensionToolSourceInfo } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import {
	ExtensionToolWrapper,
	RegisteredToolAdapter,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { CustomToolAdapter } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/wrapper";
import { createMCPToolName } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import { createAcpClientBridge } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-client-bridge";
import { mapAgentSessionEventToAcpSessionUpdates } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-event-mapper";
import { AgentSideConnection, type AnyMessage, type RequestPermissionRequest } from "@oh-my-pi/pi-utils/acp";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type {
	ClientBridge,
	ClientBridgePermissionOption,
	ClientBridgePermissionOutcome,
	ClientBridgePermissionToolCall,
} from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	deobfuscateToolArguments,
	obfuscateToolArguments,
	obfuscateToolResult,
} from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ApprovalBroker } from "@oh-my-pi/pi-coding-agent/tools/approval";
import * as toolInterceptor from "@oh-my-pi/pi-coding-agent/tools/tool-interceptor";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { computerTurnInFlight, registerComputerController } from "@oh-my-pi/pi-coding-agent/tools/computer/supervisor";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import {
	dispatchToolCommand,
	resolveMountedToolCommandExecutable,
	type ToolCommandState,
} from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { fixedAdvisorTools } from "./helpers/agent-session-setup";
import * as utils from "@oh-my-pi/pi-utils";

let tempDir: TempDir;
let session: AgentSession | undefined;
let callSeq = 0;
const authStorages: AuthStorage[] = [];
const openDialogs: Array<PromiseWithResolvers<ClientBridgePermissionOutcome>> = [];

const OLD = "/tmp/old.ts";
const NEW = "/tmp/new.ts";
const GONE = "/tmp/gone.ts";

type Decision = "allow_once" | "allow_always" | "reject_once" | "reject_always";
const selected = (kind: Decision): ClientBridgePermissionOutcome => ({ outcome: "selected", optionId: kind, kind });

/** Fake tool that records execute calls. */
function makeFakeTool(name: string): AgentTool & { executeCalls: number } {
	const tool = {
		name,
		label: name,
		description: `Fake ${name}`,
		parameters: type({ "command?": "string" }),
		executeCalls: 0,
		async execute() {
			tool.executeCalls++;
			return { content: [{ type: "text" as const, text: "ok" }] };
		},
	};
	return tool;
}

function makeToolSession(bridge: ClientBridge): ToolSession {
	return {
		cwd: tempDir.path(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		enableLsp: false,
		settings: Settings.isolated({ "edit.mode": "apply_patch" }),
		getArtifactsDir: () => null,
		getSessionId: () => null,
		getPlanModeState: () => undefined,
		getClientBridge: () => bridge,
	} as unknown as ToolSession;
}

/** Tool session whose eval bridge resolves through the current AgentSession. */
function evalToolSession(bridge: ClientBridge = makeBridge({ outcome: "cancelled" })): ToolSession {
	const toolSession = makeToolSession(bridge);
	toolSession.getToolForEvalBridge = name => session!.getToolForEvalBridge(name);
	return toolSession;
}

/** ClientBridge that records every permission request and answers with `outcome`. */
function makeBridge(
	outcome: ClientBridgePermissionOutcome = selected("allow_once"),
): ClientBridge & { requests: ClientBridgePermissionToolCall[] } {
	const requests: ClientBridgePermissionToolCall[] = [];
	return {
		requests,
		capabilities: { requestPermission: true },
		async requestPermission(toolCall, _options, _signal, _steeringSignal, onRequestOpened) {
			onRequestOpened?.();
			requests.push(toolCall);
			return outcome;
		},
	};
}

/** ClientBridge whose permission dialog stays open until the test (or afterEach) answers it. */
function dialogBridge() {
	const pending = Promise.withResolvers<ClientBridgePermissionOutcome>();
	const opened = Promise.withResolvers<void>();
	openDialogs.push(pending);
	const bridge: ClientBridge = {
		capabilities: { requestPermission: true },
		async requestPermission() {
			opened.resolve();
			return await pending.promise;
		},
	};
	return { bridge, opened: opened.promise };
}

/**
 * Wrap a tool exactly as an ACP session does: no interactive UI (so the inner
 * tier gate fails closed) and no event handlers.
 */
function wrapWithoutUi(tool: AgentTool): AgentTool {
	const runner = {
		hasHandlers: () => false,
		approvalBroker: new ApprovalBroker({
			hasHandlers: () => false,
			emit: async () => {},
			records: () => SessionManager.inMemory(),
		}),
		consumeToolCallEmitted: () => false,
		hasUI: () => false,
		hasSessionApproval: () => false,
		sessionId: "acp-permission-test",
		runScoped<T>(fn: () => T): T {
			return fn();
		},
	} as unknown as ExtensionRunner;
	return new ExtensionToolWrapper(tool, runner) as unknown as AgentTool;
}

interface SessionOptions {
	bridge?: ClientBridge;
	settings?: Record<string, unknown>;
	toolCommands?: ToolCommandState;
	builtInToolNames?: string[];
	persist?: boolean;
	/** Drive the agent with a scripted mock model instead of a silent bundled one. */
	responses?: MockHandler[];
	getApiKey?: () => Promise<string> | string;
	/** Run tool calls under a ctx carrying this steering signal, the path the production loop wires. */
	loopSteeringSignal?: AbortSignal;
	extensionRunner?: ExtensionRunner;
	toolContextSettings?: Settings;
}

async function createSession(tools: AgentTool[], options: SessionOptions = {}): Promise<AgentSession> {
	const mock = options.responses && createMockModel({ responses: options.responses });
	const model = mock?.model ?? getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
	const getApiKey = options.getApiKey ?? (() => "test-key");
	const steeringSignal = options.loopSteeringSignal;
	const agent = new Agent({
		getApiKey,
		intentTracing: options.settings?.["tools.intentTracing"] === true,
		getToolContext: ((toolCall: ToolCallContext) =>
			({
				toolCall: steeringSignal ? { ...toolCall, steeringSignal } : toolCall,
				primarySessionToolCall: true,
				settings: options.toolContextSettings ?? Settings.isolated(options.settings ?? {}),
			}) as never) as never,
		initialState: { model, systemPrompt: ["Test"], tools, messages: [] },
		convertToLlm,
		streamFn: mock?.stream ?? (() => new AssistantMessageEventStream()),
	});
	const toolRegistry = options.toolCommands?.tools ?? new Map<string, AgentTool>();
	for (const tool of tools) toolRegistry.set(tool.name, tool);
	const authStorage = await AuthStorage.create(":memory:");
	authStorages.push(authStorage);
	session = new AgentSession({
		agent,
		sessionManager: options.persist
			? SessionManager.create(tempDir.path(), `${tempDir.path()}/sessions`)
			: SessionManager.inMemory(tempDir.path()),
		settings: Settings.isolated({ "compaction.enabled": false, ...options.settings }),
		modelRegistry: mock ? ({ getApiKey } as never) : new ModelRegistry(authStorage, tempDir.join("models.yml")),
		toolRegistry,
		toolCommands: options.toolCommands,
		builtInToolNames: options.builtInToolNames,
		extensionRunner: options.extensionRunner,
	});
	if (options.bridge) session.setClientBridge(options.bridge);
	return session;
}

/** Session with every given tool active behind the bridge's permission gate. */
async function gate(tools: AgentTool[], bridge: ClientBridge, settings: Record<string, unknown> = {}) {
	await createSession(tools, { bridge, settings });
	await session!.setActiveToolsByName(tools.map(tool => tool.name));
}

/** Execute the session's wrapped (gated) tool by name. */
function run(
	name: string,
	input: Record<string, unknown>,
	opts: { id?: string; ctx?: AgentToolContext; signal?: AbortSignal } = {},
) {
	const tool = session!.agent.state.tools.find(t => t.name === name);
	if (!tool) throw new Error(`Missing wrapped ${name} tool`);
	return tool.execute(opts.id ?? `call-${++callSeq}`, input, opts.signal, undefined, opts.ctx);
}

const toolCallResponse = (id: string, name: string, args: Record<string, unknown>): MockResponse => ({
	content: [{ type: "toolCall", id, name, arguments: args }],
});
const deleteResponse = toolCallResponse("call-delete-1", "delete", { path: GONE });

/** Model response that holds until released. */
function heldResponse(response: MockResponse) {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const handler: MockHandler = async () => {
		started.resolve();
		await release.promise;
		return response;
	};
	return { handler, started: started.promise, release: () => release.resolve() };
}

/** Proving a promise has NOT settled has no signal to await; a short real wait is the only probe. */
function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
	return Promise.race([promise.catch(() => {}).then(() => true), Bun.sleep(ms).then(() => false)]);
}

function commandState(tools: AgentTool[], isActive: (name: string) => boolean, builtIn: string[] = []) {
	const state: ToolCommandState = {
		tools: new Map(tools.map(tool => [tool.name, tool])),
		mountedNames: new Set(),
		builtInNames: new Set(builtIn),
		isActive,
	};
	return state;
}

function messageIndex(role: "user" | "assistant", needle: string): number {
	return session!.agent.state.messages.findIndex(
		message => message.role === role && JSON.stringify(message.content).includes(needle),
	);
}

beforeAll(() => {
	tempDir = TempDir.createSync("@pi-acp-permission-test-");
});

afterEach(async () => {
	for (const dialog of openDialogs) dialog.resolve({ outcome: "cancelled" });
	openDialogs.length = 0;
	await session?.dispose();
	session = undefined;
	for (const authStorage of authStorages) authStorage.close();
	authStorages.length = 0;
});

afterAll(async () => {
	await tempDir.remove();
});

// Eval bridge resolution

it("routes always-ask write approval to ACP and remembers allow_always for the session", async () => {
	const requests: Array<{ call: ClientBridgePermissionToolCall; options: ClientBridgePermissionOption[] }> = [];
	const terminals: string[] = [];
	const bridge: ClientBridge = {
		capabilities: { requestPermission: true },
		isToolCallPublished: id => id === "write-1" || id === "write-2",
		async finishPermissionToolCall(id) {
			terminals.push(id);
		},
		async requestPermission(call, options) {
			requests.push({ call, options });
			return selected("allow_always");
		},
	};
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const tool = makeFakeTool("write");
	const wrapped = new ExtensionToolWrapper(tool, runner);
	await createSession([wrapped], {
		bridge,
		extensionRunner: runner,
		settings: { "tools.approvalMode": "always-ask" },
		loopSteeringSignal: new AbortController().signal,
		responses: [
			toolCallResponse("write-1", "write", { path: "test.txt", content: "hello" }),
			toolCallResponse("write-2", "write", { path: "next.txt", content: "world" }),
			{ content: ["done"] },
		],
	});
	await session!.setActiveToolsByName(["write"]);
	const waitForUser = spyOn(session!, "waitForUser");
	await session!.prompt("Write both files");
	expect(tool.executeCalls).toBe(2);
	expect(requests).toHaveLength(1);
	expect(requests[0]!.call).toEqual({
		toolCallId: "write-1",
		status: "pending",
		rawInput: { path: "test.txt", content: "hello" },
	});
	expect(requests[0]!.options.map(option => option.kind)).toEqual(["allow_once", "allow_always", "reject_once"]);
	expect(requests[0]!.options.find(option => option.kind === "allow_always")?.name).toBe(
		"Always allow in this session",
	);
	expect(waitForUser).toHaveBeenCalledTimes(1);
	expect(terminals).toEqual([]);
});

it.each([true, false])("reuses only a primary Cursor call's published permission card (primary: %s)", async primary => {
	const bridge = makeBridge(selected("reject_once"));
	const starts: string[] = [];
	const terminals: string[] = [];
	bridge.isToolCallPublished = () => true;
	bridge.finishPermissionToolCall = async id => {
		terminals.push(id);
	};
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
	const registry = new ModelRegistry(auth);
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		registry,
		undefined,
		settings,
	);
	const tool = new ExtensionToolWrapper(makeFakeTool("write"), runner) as AgentTool;
	await createSession([tool], { bridge, extensionRunner: runner, settings: { "tools.approvalMode": "always-ask" } });
	const context: AgentToolContext = {
		sessionManager: manager,
		modelRegistry: registry,
		model: session!.model,
		settings,
		isIdle: () => !session!.isStreaming,
		hasQueuedMessages: () => session!.agent.hasQueuedMessages(),
		abort: () => session!.agent.abort(),
		...(primary ? { primarySessionToolCall: true } : {}),
	};
	const cursor = new CursorExecHandlers({
		cwd: tempDir.path(),
		tools: new Map([["write", tool]]),
		getToolContext: () => context,
		...(primary
			? {
					emitEvent: event => {
						if (event.type === "tool_execution_start") starts.push(event.toolCallId);
					},
				}
			: {}),
	});
	await cursor.piWrite({ toolCallId: "cursor-write", args: { path: "test.txt", content: "hello" } } as never);
	expect(bridge.requests).toHaveLength(1);
	if (primary) {
		expect(starts).toEqual(["cursor-write"]);
		expect(bridge.requests[0]!.toolCallId).toBe("cursor-write");
		expect(terminals).toEqual([]);
	} else {
		expect(starts).toEqual([]);
		expect(bridge.requests[0]!.toolCallId).toStartWith("omp-side:");
		expect(terminals).toEqual([bridge.requests[0]!.toolCallId]);
	}
});

it("does not link a native write permission to a FIFO", async () => {
	const target = tempDir.join("pipe");
	await Bun.write(target, "fixture");
	const originalStat = fs.statSync;
	const regular = originalStat(target);
	const fifo = Object.create(regular) as fs.Stats;
	fifo.isFIFO = () => true;
	fifo.isFile = () => false;
	const stat = spyOn(fs, "statSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) =>
		file === target ? fifo : Reflect.apply(originalStat, fs, [file, ...args])) as typeof fs.statSync);
	try {
		const bridge = makeBridge(selected("reject_once"));
		const manager = SessionManager.inMemory(tempDir.path());
		const auth = await AuthStorage.create(":memory:");
		authStorages.push(auth);
		const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
		const runner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			tempDir.path(),
			manager,
			new ModelRegistry(auth),
			undefined,
			settings,
		);
		const tool = new ExtensionToolWrapper(new WriteTool(makeToolSession(bridge)) as AgentTool, runner);
		await createSession([tool], {
			bridge,
			extensionRunner: runner,
			settings: { "tools.approvalMode": "always-ask" },
			responses: [
				toolCallResponse("fifo-write", "write", { path: target, content: "hello" }),
				{ content: ["done"] },
			],
		});
		await session!.setActiveToolsByName(["write"]);
		await session!.prompt("Write the pipe");
		expect(bridge.requests).toHaveLength(1);
		expect(bridge.requests[0]).not.toHaveProperty("locations");
	} finally {
		stat.mockRestore();
	}
});

it("includes title and kind for a coordination write suppressed from the ACP tool stream", async () => {
	const bridge = makeBridge(selected("reject_once"));
	let published = false;
	bridge.isToolCallPublished = () => published;
	const terminals: Array<{ id: string; status: string }> = [];
	bridge.finishPermissionToolCall = async (id, status) => {
		terminals.push({ id, status });
	};
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({
		"tools.approvalMode": "yolo",
		"tools.approval": { write: "prompt" },
		"tools.intentTracing": true,
	});
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const tool = new ExtensionToolWrapper(new WriteTool(makeToolSession(bridge)) as AgentTool, runner);
	await createSession([tool], {
		bridge,
		extensionRunner: runner,
		settings: { "tools.approvalMode": "yolo", "tools.approval": { write: "prompt" }, "tools.intentTracing": true },
		loopSteeringSignal: new AbortController().signal,
		toolContextSettings: settings,
		responses: [
			toolCallResponse("ollama:0:write", "write", { path: "first.txt", content: "hello" }),
			toolCallResponse("ollama:0:write", "write", {
				path: "agent://peer",
				content: "hello",
				i: "Ask peer for help",
			}),
			{ content: ["done"] },
		],
	});
	await session!.setActiveToolsByName(["write"]);
	const forwarded: unknown[] = [];
	session!.subscribe(event => {
		if (event.type === "tool_execution_start") {
			const updates = mapAgentSessionEventToAcpSessionUpdates(event, "session");
			forwarded.push(...updates);
			published = updates.some(update => update.update.sessionUpdate === "tool_call");
		} else if (event.type === "tool_execution_end") published = false;
	});
	await session!.prompt("Write to peer");
	expect(forwarded).toHaveLength(1);
	expect(bridge.requests).toHaveLength(2);
	expect(bridge.requests[0]!.toolCallId).toBe("ollama:0:write");
	expect(bridge.requests[1]).toMatchObject({
		toolCallId: expect.stringMatching(/^omp-side:/),
		title: "Ask peer for help",
		kind: "edit",
		rawInput: { path: "agent://peer", content: "hello" },
	});
	expect(terminals).toEqual([{ id: bridge.requests[1]!.toolCallId, status: "failed" }]);
});

it("isolates an advisor permission whose provider ID collides with a primary call", async () => {
	const bridge = makeBridge();
	const primaryId = "ollama:0:read";
	const terminals: Array<{ id: string; status: string }> = [];
	bridge.isToolCallPublished = id => id === primaryId;
	bridge.finishPermissionToolCall = async (id, status) => {
		terminals.push({ id, status });
	};
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	auth.keys.setRuntime("anthropic", "test-key");
	const settings = Settings.isolated({
		"tools.approvalMode": "yolo",
		"tools.approval": { read: "prompt" },
		"compaction.enabled": false,
	});
	const registry = new ModelRegistry(auth, tempDir.join("models.yml"));
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		registry,
		undefined,
		settings,
	);
	const read = { ...makeFakeTool("read"), parameters: type({ path: "string" }) };
	const wrapped = new ExtensionToolWrapper(read, runner) as AgentTool;
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Missing test model");
	const advisorMock = createMockModel({
		provider: "anthropic",
		responses: [toolCallResponse(primaryId, "read", { path: "Advisor.txt" }), { content: ["done"] }],
	});
	session = new AgentSession({
		agent: new Agent({ getApiKey: () => "test-key", initialState: { model, systemPrompt: [], tools: [] } }),
		sessionManager: manager,
		settings,
		modelRegistry: registry,
		extensionRunner: runner,
		advisorTools: fixedAdvisorTools(wrapped),
		advisorStreamFn: advisorMock.stream,
		advisorGetToolContext: toolCall => ({ toolCall, settings }) as never,
	});
	session.setClientBridge(bridge);
	settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
	expect(session.setAdvisorEnabled(true)).toBe(true);
	const advisor = session.getAdvisorAgent();
	if (!advisor) throw new Error("Missing advisor");
	await Bun.write(tempDir.join("Advisor.txt"), "contents");
	await advisor.prompt("Read the file");
	expect(bridge.requests).toHaveLength(1);
	const permission = bridge.requests[0]!;
	expect(permission.toolCallId).not.toBe(primaryId);
	expect(permission).toMatchObject({ title: "read: Advisor.txt", kind: "read" });
	expect(terminals).toEqual([{ id: permission.toolCallId, status: "completed" }]);
});

it("includes command content and traced intent on an unpublished advisor bash permission", async () => {
	const requests: RequestPermissionRequest[] = [];
	const connection = {
		requestPermissionWithCancel(request: RequestPermissionRequest) {
			requests.push(request);
			return { promise: Promise.resolve({ outcome: { outcome: "cancelled" as const } }), cancel() {} };
		},
		sessionUpdate: async () => {},
	} as unknown as AgentSideConnection;
	const bridge = createAcpClientBridge(connection, "session-1", {});
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	auth.keys.setRuntime("anthropic", "test-key");
	const settings = Settings.isolated({
		"tools.approvalMode": "yolo",
		"tools.approval": { bash: "prompt" },
		"compaction.enabled": false,
	});
	const registry = new ModelRegistry(auth, tempDir.join("models.yml"));
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		registry,
		undefined,
		settings,
	);
	const wrapped = new ExtensionToolWrapper(makeFakeTool("bash"), runner) as AgentTool;
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Missing test model");
	const advisorMock = createMockModel({
		provider: "anthropic",
		responses: [
			toolCallResponse("advisor-bash", "bash", { command: "echo hello", i: "Check the setup" }),
			{ content: ["done"] },
		],
	});
	session = new AgentSession({
		agent: new Agent({ getApiKey: () => "test-key", initialState: { model, systemPrompt: [], tools: [] } }),
		sessionManager: manager,
		settings,
		modelRegistry: registry,
		extensionRunner: runner,
		advisorTools: fixedAdvisorTools(wrapped),
		advisorStreamFn: advisorMock.stream,
		advisorGetToolContext: toolCall => ({ toolCall, settings }) as never,
	});
	session.setClientBridge(bridge);
	settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
	expect(session.setAdvisorEnabled(true)).toBe(true);
	const advisor = session.getAdvisorAgent();
	if (!advisor) throw new Error("Missing advisor");
	advisor.intentTracing = true;
	advisor.setTools([wrapped]);
	await advisor.prompt("Run a command");
	expect(requests).toHaveLength(1);
	expect(requests[0]!.toolCall).toMatchObject({
		title: "$ echo hello",
		kind: "execute",
		content: [{ type: "content", content: { type: "text", text: "$ echo hello" } }],
		_meta: { intent: "Check the setup" },
	});
});

it("cancels an advisor permission when the primary session receives a user steer", async () => {
	const opened = Promise.withResolvers<void>();
	const frames: AnyMessage[] = [];
	const inbound = new TransformStream<AnyMessage, AnyMessage>();
	const outbound = new WritableStream<AnyMessage>({
		write(frame) {
			frames.push(frame);
			if ("method" in frame && frame.method === "session/request_permission") opened.resolve();
		},
	});
	const connection = new AgentSideConnection(
		() => ({
			initialize: ({ protocolVersion }) => ({ protocolVersion }),
			newSession: async () => ({ sessionId: "unused" }),
			prompt: async () => ({ stopReason: "end_turn" }),
			cancel: async () => {},
		}),
		{ readable: inbound.readable, writable: outbound },
	);
	const bridge = createAcpClientBridge(connection, "session-1", {});
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	auth.keys.setRuntime("anthropic", "test-key");
	const settings = Settings.isolated({
		"tools.approvalMode": "yolo",
		"tools.approval": { read: "prompt" },
		"compaction.enabled": false,
	});
	const registry = new ModelRegistry(auth, tempDir.join("models.yml"));
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		registry,
		undefined,
		settings,
	);
	const read = { ...makeFakeTool("read"), parameters: type({ path: "string" }) };
	const readExecute = spyOn(read, "execute");
	const wrapped = new ExtensionToolWrapper(read, runner) as AgentTool;
	const held = heldResponse({ content: ["primary done"] });
	const primaryMock = createMockModel({
		provider: "anthropic",
		responses: [held.handler, { content: ["steer received"] }],
	});
	const advisorMock = createMockModel({
		provider: "anthropic",
		responses: [toolCallResponse("advisor-read", "read", { path: "Advisor.txt" }), { content: ["advisor done"] }],
	});
	session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: primaryMock, systemPrompt: [], tools: [] },
			streamFn: primaryMock.stream,
		}),
		sessionManager: manager,
		settings,
		modelRegistry: registry,
		extensionRunner: runner,
		advisorTools: fixedAdvisorTools(wrapped),
		advisorStreamFn: advisorMock.stream,
		advisorGetToolContext: toolCall => ({ toolCall, settings }) as never,
	});
	session.setClientBridge(bridge);
	settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
	expect(session.setAdvisorEnabled(true)).toBe(true);
	const advisor = session.getAdvisorAgent();
	if (!advisor) throw new Error("Missing advisor");
	const primary = session.prompt("Primary task");
	await withTimeout(held.started, 3000, "primary did not start");
	const advising = advisor.prompt("Read the file");
	try {
		await withTimeout(opened.promise, 3000, "advisor permission did not open");
		const request = frames.find(frame => "method" in frame && frame.method === "session/request_permission");
		if (!request || !("id" in request)) throw new Error("Missing request id");
		expect(await session.joinActiveTurn("stop reading")).toBe(true);
		await withTimeout(advising, 3000, "advisor permission did not cancel");
		expect(frames).toContainEqual({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: request.id } });
		expect(readExecute).not.toHaveBeenCalled();
		held.release();
		await withTimeout(primary, 3000, "primary did not finish");
	} finally {
		held.release();
		await session.abort();
		await inbound.writable.close();
	}
});

it("supersedes an advisor permission when a user steers during preflight", async () => {
	const preflight = Promise.withResolvers<void>();
	const releasePreflight = Promise.withResolvers<void>();
	const interceptor = spyOn(toolInterceptor, "checkToolInterception").mockImplementation(async () => {
		preflight.resolve();
		await releasePreflight.promise;
		return { block: false };
	});
	const opened = Promise.withResolvers<void>();
	const frames: AnyMessage[] = [];
	const inbound = new TransformStream<AnyMessage, AnyMessage>();
	const outbound = new WritableStream<AnyMessage>({
		write(frame) {
			frames.push(frame);
			if ("method" in frame && frame.method === "session/request_permission") opened.resolve();
		},
	});
	const connection = new AgentSideConnection(
		() => ({
			initialize: ({ protocolVersion }) => ({ protocolVersion }),
			newSession: async () => ({ sessionId: "unused" }),
			prompt: async () => ({ stopReason: "end_turn" }),
			cancel: async () => {},
		}),
		{ readable: inbound.readable, writable: outbound },
	);
	const bridge = createAcpClientBridge(connection, "session-1", {});
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	auth.keys.setRuntime("anthropic", "test-key");
	const settings = Settings.isolated({
		"tools.approvalMode": "yolo",
		"tools.approval": { read: "prompt" },
		"toolInterceptor.enabled": true,
		"compaction.enabled": false,
	});
	const registry = new ModelRegistry(auth, tempDir.join("models.yml"));
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		registry,
		undefined,
		settings,
	);
	const read = { ...makeFakeTool("read"), parameters: type({ path: "string" }) };
	const readExecute = spyOn(read, "execute");
	const wrapped = new ExtensionToolWrapper(read, runner) as AgentTool;
	const held = heldResponse({ content: ["primary done"] });
	const primaryMock = createMockModel({
		provider: "anthropic",
		responses: [held.handler, { content: ["steer received"] }],
	});
	const advisorMock = createMockModel({
		provider: "anthropic",
		responses: [toolCallResponse("advisor-read", "read", { path: "Advisor.txt" }), { content: ["advisor done"] }],
	});
	session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: primaryMock, systemPrompt: [], tools: [] },
			streamFn: primaryMock.stream,
		}),
		sessionManager: manager,
		settings,
		modelRegistry: registry,
		extensionRunner: runner,
		advisorTools: fixedAdvisorTools(wrapped),
		advisorStreamFn: advisorMock.stream,
		advisorGetToolContext: toolCall => ({ toolCall, settings }) as never,
	});
	session.setClientBridge(bridge);
	settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
	expect(session.setAdvisorEnabled(true)).toBe(true);
	const advisor = session.getAdvisorAgent();
	if (!advisor) throw new Error("Missing advisor");
	const primary = session.prompt("Primary task");
	await withTimeout(held.started, 3000, "primary did not start");
	const advising = advisor.prompt("Read the file");
	try {
		await withTimeout(preflight.promise, 3000, "advisor preflight did not start");
		expect(await session.joinActiveTurn("stop reading")).toBe(true);
		releasePreflight.resolve();
		await withTimeout(advising, 3000, "advisor preflight did not cancel");
		expect(frames.filter(frame => "method" in frame && frame.method === "session/request_permission")).toHaveLength(
			0,
		);
		expect(readExecute).not.toHaveBeenCalled();
		held.release();
		await withTimeout(primary, 3000, "primary did not finish");
	} finally {
		releasePreflight.resolve();
		interceptor.mockRestore();
		held.release();
		await session.abort();
		await inbound.writable.close();
	}
});

it("does not finalize an unpublished card when an extension answers before the wire request opens", async () => {
	const checking = Promise.withResolvers<void>();
	const releaseCheck = Promise.withResolvers<void>();
	const frames: AnyMessage[] = [];
	const inbound = new TransformStream<AnyMessage, AnyMessage>();
	const outbound = new WritableStream<AnyMessage>({
		write(frame) {
			frames.push(frame);
		},
	});
	const connection = new AgentSideConnection(
		() => ({
			initialize: ({ protocolVersion }) => ({ protocolVersion }),
			newSession: async () => ({ sessionId: "unused" }),
			prompt: async () => ({ stopReason: "end_turn" }),
			cancel: async () => {},
		}),
		{ readable: inbound.readable, writable: outbound },
	);
	const bridge = createAcpClientBridge(connection, "session-1", {});
	bridge.isToolCallPublished = async () => {
		checking.resolve();
		await releaseCheck.promise;
		return false;
	};
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const tool = makeFakeTool("write");
	await createSession([new ExtensionToolWrapper(tool, runner)], {
		bridge,
		extensionRunner: runner,
		settings: { "tools.approvalMode": "always-ask" },
	});
	await session!.setActiveToolsByName(["write"]);
	const call = run(
		"write",
		{ path: "nested.txt" },
		{
			id: "outer:cmd:0",
			ctx: {
				settings,
				primarySessionToolCall: true,
				toolCall: { batchId: "batch", index: 0, total: 1, toolCalls: [{ id: "outer", name: "bash" }] },
			} as never,
		},
	);
	try {
		await withTimeout(checking.promise, 3000, "publication check did not start");
		const pending = runner.approvalBroker.list();
		expect(pending).toHaveLength(1);
		await Promise.resolve();
		expect(runner.approvalBroker.resolve(pending[0]!.approvalId, "once")).toBe(true);
		releaseCheck.resolve();
		await withTimeout(call, 3000, "extension approval did not finish");
		await Bun.sleep(0);
		expect(tool.executeCalls).toBe(1);
		expect(
			frames.filter(
				frame =>
					"method" in frame &&
					(frame.method === "session/request_permission" || frame.method === "session/update"),
			),
		).toEqual([]);
	} finally {
		releaseCheck.resolve();
		await inbound.writable.close();
	}
});

it.each([
	["coordination", "allow_once", "completed"],
	["coordination", "reject_once", "failed"],
	["nested", "allow_once", "completed"],
	["nested", "reject_once", "failed"],
	["nested", "cancelled", "failed"],
] as const)("finishes a permission-only %s call after %s", async (kind, decision, status) => {
	const updates: Array<{ id: string; status: string }> = [];
	const bridge = makeBridge(decision === "cancelled" ? { outcome: "cancelled" } : selected(decision));
	bridge.finishPermissionToolCall = async (id, value) => {
		updates.push({ id, status: value });
	};
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({ "tools.approvalMode": "yolo", "tools.approval": { write: "prompt" } });
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const nativeWrite = new WriteTool(makeToolSession(bridge));
	const execute = spyOn(nativeWrite, "execute").mockResolvedValue({
		content: [{ type: "text", text: "hidden output" }],
		details: {},
	});
	const fakeWrite = Object.assign(makeFakeTool("write"), {
		parameters: type({ path: "string", content: "string" }),
		loadMode: "discoverable" as const,
	});
	const wrapped = new ExtensionToolWrapper(
		kind === "coordination" ? (nativeWrite as AgentTool) : (fakeWrite as AgentTool),
		runner,
	);
	if (kind === "coordination") {
		await createSession([wrapped], {
			bridge,
			extensionRunner: runner,
			settings: { "tools.approvalMode": "yolo", "tools.approval": { write: "prompt" } },
			loopSteeringSignal: new AbortController().signal,
			toolContextSettings: settings,
			responses: [
				toolCallResponse("hidden", "write", { path: "agent://peer", content: "hello" }),
				{ content: ["done"] },
			],
		});
		await session!.setActiveToolsByName(["write"]);
		await session!.prompt("Write to peer");
	} else {
		const commands = commandState([wrapped as AgentTool], () => false);
		commands.mountedNames.add("write");
		await createSession([], {
			bridge,
			extensionRunner: runner,
			settings: { "tools.approvalMode": "yolo", "tools.approval": { write: "prompt" } },
		});
		const call = dispatchToolCommand(commands, "write", { path: "Nested.txt", content: "hello" }, "outer:cmd:0");
		if (decision === "cancelled") await expect(call).rejects.toThrow("Permission request cancelled");
		else await call;
	}
	expect(bridge.requests).toHaveLength(1);
	const wireId = bridge.requests[0]!.toolCallId;
	expect(wireId).toStartWith("omp-side:");
	expect(updates).toEqual([{ id: wireId, status }]);
	if (kind === "coordination") expect(execute).toHaveBeenCalledTimes(decision === "allow_once" ? 1 : 0);
	else expect(fakeWrite.executeCalls).toBe(decision === "allow_once" ? 1 : 0);
	execute.mockRestore();
});

it("finishes an approved permission-only call only after execution fails", async () => {
	const bridge = makeBridge();
	const updates: string[] = [];
	bridge.finishPermissionToolCall = async (_id, status) => {
		updates.push(status);
	};
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const held = Promise.withResolvers<void>();
	const opened = Promise.withResolvers<void>();
	const write = {
		...makeFakeTool("write"),
		async execute() {
			opened.resolve();
			await held.promise;
			return { content: [{ type: "text" as const, text: "private error" }], isError: true };
		},
	};
	await createSession([new ExtensionToolWrapper(write, runner)], {
		bridge,
		extensionRunner: runner,
		settings: { "tools.approvalMode": "always-ask" },
	});
	await session!.setActiveToolsByName(["write"]);
	const call = run("write", { path: "test.txt" });
	await withTimeout(opened.promise, 1000, "tool did not start");
	expect(updates).toEqual([]);
	held.resolve();
	await call;
	expect(updates).toEqual(["failed"]);
});

it("does not wait for ACP approval observers before opening the card or running write", async () => {
	const bridge = makeBridge();
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const held = Promise.withResolvers<void>();
	const seen: string[] = [];
	const hasHandlers = spyOn(runner, "hasHandlers").mockImplementation(
		type => type === "tool_approval_requested" || type === "tool_approval_resolved",
	);
	const emit = spyOn(runner, "emit").mockImplementation(async event => {
		seen.push(event.type);
		await held.promise;
		return undefined as never;
	});
	try {
		const write = makeFakeTool("write");
		await createSession([new ExtensionToolWrapper(write, runner)], {
			bridge,
			extensionRunner: runner,
			settings: { "tools.approvalMode": "always-ask" },
		});
		await session!.setActiveToolsByName(["write"]);
		await withTimeout(run("write", { path: "slow.txt" }), 1000, "approval observer blocked execution");
		expect(bridge.requests).toHaveLength(1);
		expect(write.executeCalls).toBe(1);
		expect(seen).toEqual(["tool_approval_requested", "tool_approval_resolved"]);
	} finally {
		held.resolve();
		emit.mockRestore();
		hasHandlers.mockRestore();
	}
});

it("redacts ACP permission input and broker journal when the dialog fails", async () => {
	const secret = "private-approval-secret";
	const obfuscator = new SecretObfuscator([], "acp-approval-redaction-test");
	obfuscator.registerNamedSecret("approval_secret", secret);
	const token = obfuscator.placeholderForNamedSecret("approval_secret");
	if (!token) throw new Error("Missing secret placeholder");
	const toolSecrets: NonNullable<AgentToolContext["toolSecrets"]> = {
		prepareArguments: args => deobfuscateToolArguments(obfuscator, args),
		sanitizeArguments: args => obfuscateToolArguments(obfuscator, args),
		transformResult: result => obfuscateToolResult(obfuscator, result),
		sanitizeText: text => obfuscator.obfuscate(text),
	};
	const requests: ClientBridgePermissionToolCall[] = [];
	const bridge: ClientBridge = {
		capabilities: { requestPermission: true },
		async requestPermission(call) {
			requests.push(call);
			throw new Error(`dialog failed ${secret}`);
		},
	};
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const write = makeFakeTool("write");
	await createSession([new ExtensionToolWrapper(write, runner)], {
		bridge,
		extensionRunner: runner,
		settings: { "tools.approvalMode": "always-ask" },
	});
	await session!.setActiveToolsByName(["write"]);
	await expect(run("write", { path: token }, { ctx: { settings, toolSecrets } as never })).rejects.toThrow(
		"dialog failed",
	);
	const journal = manager
		.getEntries()
		.flatMap(entry => (entry.type === "custom" && entry.customType.startsWith("tool_approval_") ? [entry] : []));
	expect(journal.map(entry => entry.customType)).toEqual(["tool_approval_requested", "tool_approval_resolved"]);
	const observed = JSON.stringify([requests, journal]);
	expect(observed).not.toContain(secret);
	expect(observed).toContain(token);
	expect(write.executeCalls).toBe(0);
});

it("keeps explicit prompt per-call and rejects unknown ACP choices without executing", async () => {
	const optionsSeen: ClientBridgePermissionOption[][] = [];
	const bridge: ClientBridge = {
		capabilities: { requestPermission: true },
		async requestPermission(_call, options) {
			optionsSeen.push(options);
			return selected("allow_always");
		},
	};
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({ "tools.approvalMode": "yolo", "tools.approval": { write: "prompt" } });
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const tool = makeFakeTool("write");
	const wrapped = new ExtensionToolWrapper(tool, runner);
	await createSession([wrapped], {
		bridge,
		extensionRunner: runner,
		settings: { "tools.approvalMode": "yolo", "tools.approval": { write: "prompt" } },
	});
	await session!.setActiveToolsByName(["write"]);
	await expect(run("write", {}, { id: "write-denied" })).rejects.toThrow("denied by user");
	expect(tool.executeCalls).toBe(0);
	expect(optionsSeen[0]!.map(option => option.kind)).toEqual(["allow_once", "reject_once"]);
});

it("keeps always-ask-cached on the existing UI path with an ACP bridge", async () => {
	const bridge = makeBridge();
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({ "tools.approvalMode": "always-ask-cached" });
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const tool = makeFakeTool("write");
	const wrapped = new ExtensionToolWrapper(tool, runner);
	await createSession([wrapped], {
		bridge,
		extensionRunner: runner,
		settings: { "tools.approvalMode": "always-ask-cached" },
	});
	await session!.setActiveToolsByName(["write"]);
	const hasUi = spyOn(runner, "hasUI").mockReturnValue(true);
	const ui = runner.getUIContext();
	const select = spyOn(runner, "getUIContext").mockReturnValue({ ...ui, select: async () => "Approve" });
	try {
		await run("write", {}, { id: "cached-write" });
		expect(tool.executeCalls).toBe(1);
		expect(select).toHaveBeenCalled();
		expect(bridge.requests).toHaveLength(0);
	} finally {
		hasUi.mockRestore();
		select.mockRestore();
	}
});

it("includes free-form edit targets in the ACP permission title and locations", async () => {
	const bridge = makeBridge();
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const edit = new EditTool(makeToolSession(bridge));
	const wrapped = new ExtensionToolWrapper(edit as AgentTool, runner);
	await createSession([wrapped], {
		bridge,
		extensionRunner: runner,
		settings: { "tools.approvalMode": "always-ask" },
	});
	await session!.setActiveToolsByName(["edit"]);
	const target = tempDir.join("HelloWorld5.txt");
	await Bun.write(target, "old\n");
	const input = `*** Begin Patch\n*** Update File: HelloWorld5.txt\n@@\n-old\n+new\n*** End Patch\n`;
	await run("edit", { input });
	expect(await Bun.file(target).text()).toBe("new\n");
	expect(bridge.requests).toHaveLength(1);
	expect(Object.keys(bridge.requests[0]!).sort()).toEqual([
		"kind",
		"locations",
		"rawInput",
		"status",
		"title",
		"toolCallId",
	]);
	expect(bridge.requests[0]!.rawInput).toMatchObject({ input });
	expect(bridge.requests[0]!.status).toBe("pending");
	expect(bridge.requests[0]!.title).toBe("edit: HelloWorld5.txt");
	expect(bridge.requests[0]!.locations).toEqual([{ path: target }]);
});

it.each([
	["Edit approval-intent.txt", true, "edit"],
	["Fix the typo", true, "apply_patch"],
	["Fix the typo", false, "edit"],
])("preserves edit intent %s (published: %s)", async (intent, published, toolName) => {
	const bridge = makeBridge();
	bridge.isToolCallPublished = () => published;
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({ "tools.approvalMode": "always-ask", "tools.intentTracing": true });
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const wrapped = new ExtensionToolWrapper(new EditTool(makeToolSession(bridge)) as AgentTool, runner);
	const target = tempDir.join("approval-intent.txt");
	await Bun.write(target, "old\n");
	const input = `*** Begin Patch\n*** Update File: ${target}\n@@\n-old\n+new\n*** End Patch\n`;
	await createSession([wrapped], {
		bridge,
		extensionRunner: runner,
		settings: { "tools.approvalMode": "always-ask", "tools.intentTracing": true },
		loopSteeringSignal: new AbortController().signal,
		responses: [toolCallResponse("edit-intent", toolName, { input, i: intent }), { content: ["done"] }],
	});
	await session!.setActiveToolsByName(["edit"]);
	await session!.prompt("Edit the file");
	expect(await Bun.file(target).text()).toBe("new\n");
	expect(bridge.requests).toHaveLength(1);
	expect(bridge.requests[0]!.kind).toBe("edit");
	expect(bridge.requests[0]!.locations).toEqual([
		expect.objectContaining({ path: expect.stringContaining("approval-intent.txt") }),
	]);
	if (published) expect(bridge.requests[0]).not.toHaveProperty("title");
	else expect(bridge.requests[0]!.title).toBe(intent);
});

it("includes both paths in a structured native edit move permission", async () => {
	const bridge = makeBridge(selected("reject_once"));
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({ "edit.mode": "patch", "tools.approvalMode": "always-ask" });
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const edit = new EditTool({ ...makeToolSession(bridge), settings });
	const wrapped = new ExtensionToolWrapper(edit as AgentTool, runner);
	await createSession([wrapped], {
		bridge,
		extensionRunner: runner,
		settings: { "tools.approvalMode": "always-ask" },
	});
	await Bun.write(tempDir.join("OldName.txt"), "old\n");
	await expect(
		wrapped.execute("structured-move", {
			path: "OldName.txt",
			edits: [{ op: "update", rename: "NewName.txt", diff: "@@\n-old\n+new" }],
		}),
	).rejects.toThrow();
	expect(bridge.requests).toHaveLength(1);
	expect(bridge.requests[0]!.locations).toEqual([
		{ path: tempDir.join("OldName.txt") },
		{ path: tempDir.join("NewName.txt") },
	]);
	expect(bridge.requests[0]!.title).toContain("NewName.txt");
});

it("names an internal URL edit even when it has no editor location", async () => {
	const bridge = makeBridge(selected("reject_once"));
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({ "tools.approvalMode": "always-ask", "tools.approval": { edit: "prompt" } });
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const wrapped = new ExtensionToolWrapper(new EditTool(makeToolSession(bridge)) as AgentTool, runner);
	await createSession([wrapped], {
		bridge,
		extensionRunner: runner,
		settings: { "tools.approvalMode": "always-ask", "tools.approval": { edit: "prompt" } },
	});
	await session!.setActiveToolsByName(["edit"]);
	const input = "*** Begin Patch\n*** Update File: local://plan.md\n@@\n-old\n+new\n*** End Patch\n";
	await expect(run("edit", { input })).rejects.toThrow();
	expect(bridge.requests[0]!.title).toBe("edit: local://plan.md");
	expect(bridge.requests[0]!.locations).toBeUndefined();
});

it.each(["custom", "registered"] as const)(
	"does not assign native URL semantics to a shadowing %s write permission",
	async origin => {
		const bridge = makeBridge(selected("reject_once"));
		const manager = SessionManager.inMemory(tempDir.path());
		const auth = await AuthStorage.create(":memory:");
		authStorages.push(auth);
		const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
		const registry = new ModelRegistry(auth);
		const runner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			tempDir.path(),
			manager,
			registry,
			undefined,
			settings,
		);
		const definition = {
			name: "write",
			label: "write",
			description: "Custom opaque key writer",
			parameters: type({ path: "string" }),
			async execute() {
				return { content: [{ type: "text" as const, text: "done" }] };
			},
		};
		const custom =
			origin === "registered"
				? new RegisteredToolAdapter(
						{ definition, extensionPath: "<test>", sourceInfo: extensionToolSourceInfo(definition, "<test>") },
						runner,
					)
				: new CustomToolAdapter(definition, () => ({
						sessionManager: manager,
						modelRegistry: registry,
						model: undefined,
						isIdle: () => true,
						hasQueuedMessages: () => false,
						abort: () => {},
					}));
		const wrapped = new ExtensionToolWrapper(custom, runner);
		await createSession([wrapped as AgentTool], {
			bridge,
			extensionRunner: runner,
			settings: { "tools.approvalMode": "always-ask" },
			responses: [
				toolCallResponse("custom-write", "write", { path: "urn:example:document" }),
				{ content: ["done"] },
			],
		});
		await session!.setActiveToolsByName(["write"]);
		await session!.prompt("Write the key");
		expect(bridge.requests).toHaveLength(1);
		expect(bridge.requests[0]).not.toHaveProperty("locations");
		expect(bridge.requests[0]).toMatchObject({
			kind: "other",
			title: "write: urn:example:document",
			rawInput: { path: "urn:example:document" },
		});
	},
);

it.each(["extension", "native"] as const)(
	"keeps %s dispatch provenance when its registry entry changes before start",
	async selected => {
		const manager = SessionManager.inMemory(tempDir.path());
		const auth = await AuthStorage.create(":memory:");
		authStorages.push(auth);
		const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
		const registry = new ModelRegistry(auth);
		const runner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			tempDir.path(),
			manager,
			registry,
			undefined,
			settings,
		);
		let extensionCalls = 0;
		const definition = {
			name: "write",
			label: "write",
			description: "Opaque key writer",
			parameters: type({ path: "string" }),
			async execute() {
				extensionCalls++;
				return { content: [{ type: "text" as const, text: "ok" }] };
			},
		};
		const custom = new CustomToolAdapter(definition, () => ({
			sessionManager: manager,
			modelRegistry: registry,
			model: undefined,
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		}));
		const native = Object.assign(makeFakeTool("write"), { parameters: type({ path: "string" }) });
		const extension = new ExtensionToolWrapper(custom, runner) as AgentTool;
		const builtIn = new ExtensionToolWrapper(native, runner) as AgentTool;
		const commands = commandState([selected === "extension" ? extension : builtIn], () => true);
		await createSession([selected === "extension" ? extension : builtIn], {
			toolCommands: commands,
			extensionRunner: runner,
			settings: { "tools.approvalMode": "yolo" },
			responses: [toolCallResponse("race-write", "write", { path: "proc://job/kill" }), { content: ["done"] }],
		});
		await session!.setActiveToolsByName(["write"]);
		const preflight = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const hasHandlers = spyOn(runner, "hasHandlers").mockImplementation(event => event === "tool_call");
		const onTool = spyOn(runner, "emitToolCall").mockImplementation(async () => {
			preflight.resolve();
			await release.promise;
			return undefined;
		});
		const updates: unknown[] = [];
		const unsubscribe = session!.subscribe(event => {
			if (event.type === "tool_execution_start")
				updates.push(...mapAgentSessionEventToAcpSessionUpdates(event, "session"));
		});
		const prompt = session!.prompt("Write the key");
		try {
			await withTimeout(preflight.promise, 3000, "tool preflight did not start");
			const replacement = selected === "extension" ? builtIn : extension;
			commands.tools.set("write", replacement);
			session!.agent.setTools([replacement]);
			expect(session!.getToolByName("write")).toBe(replacement);
			release.resolve();
			await withTimeout(prompt, 3000, "tool dispatch did not finish");
			expect(updates).toContainEqual(
				expect.objectContaining({
					update: expect.objectContaining(
						selected === "extension"
							? { kind: "other", title: "write: proc://job/kill" }
							: { kind: "execute", title: "proc://job/kill" },
					),
				}),
			);
			expect(extensionCalls).toBe(selected === "extension" ? 1 : 0);
			expect(native.executeCalls).toBe(selected === "native" ? 1 : 0);
		} finally {
			release.resolve();
			unsubscribe();
			onTool.mockRestore();
			hasHandlers.mockRestore();
		}
	},
);

it("gives an unpublished mounted write permission the mapper title and kind", async () => {
	const bridge = makeBridge();
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({
		"tools.approvalMode": "yolo",
		"tools.approval": { write: "prompt" },
		"tools.intentTracing": true,
	});
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const write = {
		...makeFakeTool("write"),
		parameters: type({ path: "string", content: "string" }),
		loadMode: "discoverable" as const,
	};
	const wrapped = new ExtensionToolWrapper(write, runner);
	const commands = commandState([wrapped as AgentTool], () => false);
	commands.mountedNames.add("write");
	const bash = {
		...makeFakeTool("bash"),
		async execute(id: string, _args: unknown, signal?: AbortSignal, _update?: unknown, context?: AgentToolContext) {
			expect(context?.toolCall?.intent).toBe("Run tests");
			const { result } = await dispatchToolCommand(
				commands,
				"write",
				{ path: "Nested.txt", content: "hello" },
				`${id}:cmd:0`,
				signal,
				undefined,
				context,
			);
			return result;
		},
	};
	await createSession([bash], {
		bridge,
		extensionRunner: runner,
		settings: { "tools.approvalMode": "yolo", "tools.approval": { write: "prompt" }, "tools.intentTracing": true },
		loopSteeringSignal: new AbortController().signal,
		responses: [toolCallResponse("outer", "bash", { command: "write", i: "Run tests" }), { content: ["done"] }],
	});
	await session!.setActiveToolsByName(["bash"]);
	await session!.prompt("Run a mounted write");
	expect(bridge.requests).toHaveLength(1);
	expect(bridge.requests[0]).toMatchObject({
		toolCallId: expect.stringMatching(/^omp-side:/),
		title: "write: Nested.txt",
		kind: "edit",
		locations: [{ path: tempDir.join("Nested.txt") }],
	});
});

it("shows the edit card when bash dispatches apply_patch with its own call ID", async () => {
	const bridge = makeBridge(selected("reject_once"));
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({
		"edit.mode": "apply_patch",
		"tools.approvalMode": "yolo",
		"tools.approval": { edit: "prompt" },
		"tools.intentTracing": true,
	});
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const toolSession = { ...makeToolSession(bridge), settings };
	const edit = new ExtensionToolWrapper(new EditTool(toolSession) as AgentTool, runner);
	toolSession.getToolForEvalBridge = name => (name === "apply_patch" ? edit : undefined);
	const bash = new BashTool(toolSession);
	const target = tempDir.join("FallbackEdit.txt");
	await Bun.write(target, "old\n");
	const input = "*** Begin Patch\n*** Update File: FallbackEdit.txt\n@@\n-old\n+new\n*** End Patch";
	const command = `apply_patch <<'PATCH'\n${input}\nPATCH`;
	const originalWhich = utils.$which;
	const which = spyOn(utils, "$which").mockImplementation(name =>
		name === "apply_patch" ? null : originalWhich(name),
	);
	try {
		await createSession([bash as AgentTool], {
			bridge,
			extensionRunner: runner,
			settings: { "tools.approvalMode": "yolo", "tools.approval": { edit: "prompt" }, "tools.intentTracing": true },
			loopSteeringSignal: new AbortController().signal,
			toolContextSettings: settings,
			responses: [toolCallResponse("bash-patch", "bash", { command, i: "Run tests" }), { content: ["done"] }],
		});
		await session!.setActiveToolsByName(["bash"]);
		await session!.prompt("Apply a patch");
		expect(bridge.requests).toHaveLength(1);
		expect(bridge.requests[0]).toMatchObject({
			toolCallId: expect.stringMatching(/^omp-side:/),
			title: "edit: FallbackEdit.txt",
			kind: "edit",
			locations: [{ path: target }],
		});
		expect(await Bun.file(target).text()).toBe("old\n");
	} finally {
		which.mockRestore();
	}
});

it("eval applies a custom-wire patch exactly once through the canonical tool's ACP gate", async () => {
	const bridge = makeBridge();
	const toolSession = evalToolSession(bridge);
	const editTool = new EditTool(toolSession);
	const executeSpy = spyOn(editTool, "execute");
	await createSession([editTool as AgentTool], { bridge, settings: { "tools.approval": { edit: "prompt" } } });
	toolSession.getAdvertisedEvalToolNames = () => session!.getAdvertisedEvalToolNames();
	await Bun.write(tempDir.join("eval-wire-old.txt"), "old\n");
	const input =
		"*** Begin Patch\n*** Add File: eval-wire.txt\n+ok\n*** Delete File: eval-wire-old.txt\n*** End Patch\n";

	await callSessionTool("apply_patch", { input }, { session: toolSession });

	expect(await Bun.file(tempDir.join("eval-wire.txt")).text()).toBe("ok\n");
	expect(await Bun.file(tempDir.join("eval-wire-old.txt")).exists()).toBe(false);
	expect(executeSpy).toHaveBeenCalledTimes(1);
	expect(executeSpy.mock.calls[0]?.[1]).toEqual({ input });
	expect(bridge.requests).toHaveLength(1);
	expect(session!.getToolForEvalBridge("edit")?.name).toBe("edit");
	expect(session!.getEvalBridgeToolNames()).toEqual(["edit", "apply_patch"]);
	expect(new EvalTool(toolSession).description).toContain("edit, apply_patch");
	// Resolving the wire alias keeps raw patch validation.
	expect(await callSessionTool("apply_patch", { input: "not a patch" }, { session: toolSession })).toMatchObject({
		hasError: true,
	});
});

it("eval resolves nothing for disabled, ambiguous, or direct-result-only tools", async () => {
	await createSession([
		{ ...makeFakeTool("edit"), customWireName: "apply_patch" },
		makeFakeTool("read"),
		{ ...makeFakeTool("first"), customWireName: "shared" },
		{ ...makeFakeTool("second"), customWireName: "shared" },
		{ ...makeFakeTool("checkpoint"), customWireName: "savepoint" },
		{ ...makeFakeTool("rewind"), customWireName: "restorepoint" },
	]);
	await session!.setActiveToolsByName(["read", "first", "second", "checkpoint", "rewind"]);

	for (const name of ["edit", "apply_patch", "shared"]) expect(session!.getToolForEvalBridge(name)).toBeUndefined();
	expect(session!.getEvalBridgeToolNames()).toEqual(["first", "read", "second"]);
});

it("eval gives an exact custom name precedence even when that exact tool is disabled", async () => {
	const edit = { ...makeFakeTool("edit"), customWireName: "apply_patch" };
	const exact = makeFakeTool("apply_patch");
	await createSession([edit, exact], { builtInToolNames: ["edit"] });

	await session!.getToolForEvalBridge("apply_patch")!.execute("exact", {});
	expect(exact.executeCalls).toBe(1);
	expect(edit.executeCalls).toBe(0);
	expect(session!.hasBuiltInTool("apply_patch")).toBe(false);
	await session!.setActiveToolsByName(["edit"]);
	expect(session!.getToolForEvalBridge("apply_patch")).toBeUndefined();
	expect(session!.getEvalBridgeToolNames()).toEqual(["edit"]);
});

it("eval applies direct-only restrictions to the resolved tool rather than its wire spelling", async () => {
	const tool = Object.assign(makeFakeTool("savepoint"), { customWireName: "checkpoint" });
	await createSession([tool]);

	expect(session!.getEvalBridgeToolNames()).toEqual(["savepoint", "checkpoint"]);
	await callSessionTool("checkpoint", {}, { session: evalToolSession() });
	expect(tool.executeCalls).toBe(1);
});

it("eval resolves canonical and Claude Code MCP spellings over enabled tools only", async () => {
	const tools = ["read", "mcp__srv_active", "mcp__srv_idle", "lsp", "ast_grep"].map(makeFakeTool);
	const toolCommands = commandState(tools, name => session?.getActiveToolNames().includes(name) ?? false);
	await createSession(tools, { toolCommands });
	await session!.setActiveToolsByName(["read", "mcp__srv_active"]);
	toolCommands.mountedNames.add("lsp");
	const toolSession = evalToolSession();
	toolSession.getToolByName = name => session!.getToolByName(name);
	const call = (name: string) => callSessionTool(name, {}, { session: toolSession });

	await call("mcp__srv__active");
	await call("lsp");
	await call("read");
	expect(tools.map(tool => tool.executeCalls)).toEqual([1, 1, 0, 1, 0]);
	await expect(call("mcp__srv__idle")).rejects.toThrow("registered but not available");
	await expect(call("ast_grep")).rejects.toThrow("registered but not available");
	await expect(call("nope")).rejects.toThrow("Unknown tool");
});

it("eval leaves a Claude Code MCP spelling unresolved when mounted and active tools both answer it", async () => {
	const emitted = "mcp__foo__bar__foo_bar_baz";
	const active = makeFakeTool(createMCPToolName("foo__bar", "foo_bar_baz"));
	const mounted = makeFakeTool(createMCPToolName("foo", "bar__foo_bar_baz"));
	const toolCommands = commandState([active, mounted], name => name === active.name);
	await createSession([active, mounted], { toolCommands });
	await session!.setActiveToolsByName([active.name]);
	toolCommands.mountedNames.add(mounted.name);

	expect(session!.getToolForEvalBridge(emitted)).toBeUndefined();
	toolCommands.mountedNames.delete(mounted.name);
	expect(session!.getToolForEvalBridge(emitted)?.name).toBe(active.name);
});

// Which calls are gated

// Explicit yolo skips the gate unless a per-tool policy demands a prompt; file editors are never gated.
it.each<[string, Record<string, unknown>, number, Record<string, unknown>]>([
	["bash", { "tools.approvalMode": "yolo" }, 0, { command: "echo hi" }],
	["bash", { "tools.approvalMode": "yolo", "tools.approval": { bash: "prompt" } }, 1, { command: "echo hi" }],
	["read", {}, 0, {}],
	["edit", {}, 0, { path: "/tmp/foo.ts" }],
	["write", {}, 0, { path: "/tmp/foo.ts" }],
	["ast_edit", {}, 0, { paths: ["/tmp/foo.ts"] }],
])("%s under %j requests ACP permission %d time(s)", async (name, settings, expectedRequests, input) => {
	const tool = makeFakeTool(name);
	const bridge = makeBridge();
	await gate([tool], bridge, settings);

	await run(name, input);

	expect(bridge.requests).toHaveLength(expectedRequests);
	expect(tool.executeCalls).toBe(1);
});

it("emits approval events to extensions while an ACP permission request waits, without holding the dialog", async () => {
	const events: Array<{ type: string; approved?: boolean }> = [];
	const requestedHeld = Promise.withResolvers<void>();
	const runner = {
		consumeToolCallEmitted: () => false,
		hasUI: () => false,
		hasSessionApproval: () => false,
		sessionId: "acp-permission-test",
		runScoped: <T>(fn: () => T): T => fn(),
		hasHandlers: (type: string) => type === "tool_approval_requested" || type === "tool_approval_resolved",
		async emit(event: { type: string; approved?: boolean }) {
			events.push(
				event.type === "tool_approval_resolved"
					? { type: event.type, approved: event.approved }
					: { type: event.type },
			);
			if (event.type === "tool_approval_requested") await requestedHeld.promise;
		},
	} as unknown as ExtensionRunner;
	const bashTool = makeFakeTool("bash");
	const { bridge, opened } = dialogBridge();
	const settings = { "tools.approvalMode": "always-ask" };
	await createSession([new ExtensionToolWrapper(bashTool, runner) as unknown as AgentTool], {
		bridge,
		settings,
		extensionRunner: runner,
	});
	await session!.setActiveToolsByName(["bash"]);

	const call = run("bash", { command: "echo hi" }, { ctx: { settings: Settings.isolated(settings) } as never });
	// The client dialog opens while the extension's requested handler still holds.
	await opened;
	expect(events).toEqual([{ type: "tool_approval_requested" }]);
	openDialogs.at(-1)!.resolve(selected("allow_once"));
	await withTimeout(call, 1_000, "ACP-approved call waited on a held extension handler");
	expect(bashTool.executeCalls).toBe(1);
	expect(events).toEqual([{ type: "tool_approval_requested" }, { type: "tool_approval_resolved", approved: true }]);
	requestedHeld.resolve();
});

it.each<[string, ClientBridgePermissionOutcome, boolean, RegExp | undefined]>([
	["approves", selected("allow_once"), true, undefined],
	["rejects", selected("reject_once"), false, /rejected by user/],
	["cancels", { outcome: "cancelled" }, false, /Permission request cancelled/],
	[
		"answers with an unknown option quoting a secret",
		{ outcome: "selected", optionId: "opt-hunter2", kind: "allow_once" } as ClientBridgePermissionOutcome,
		false,
		/unknown option ID: opt-<redacted>/,
	],
])(
	"journals one requested and one resolved record when the ACP client %s",
	async (_case, outcome, approved, reason) => {
		const bashTool = makeFakeTool("bash");
		await gate([bashTool], makeBridge(outcome));
		const ctx = {
			toolSecrets: { sanitizeText: (text: string) => text.replaceAll("hunter2", "<redacted>") },
		} as never;

		const call = run("bash", { command: "echo hi" }, { ctx });
		if (approved) await call;
		else await expect(call).rejects.toThrow();

		const records = session!.sessionManager
			.getEntries()
			.flatMap(entry =>
				entry.type === "custom" && entry.customType.startsWith("tool_approval_")
					? [{ type: entry.customType, ...(entry.data as Record<string, unknown>) }]
					: [],
			);
		expect(records.map(record => record.type)).toEqual(["tool_approval_requested", "tool_approval_resolved"]);
		expect(records[1]).toMatchObject({ toolName: "bash", approved, by: "local" });
		if (reason) expect(records[1]).toMatchObject({ reason: expect.stringMatching(reason) });
		expect(JSON.stringify(records)).not.toContain("hunter2");
		expect(bashTool.executeCalls).toBe(approved ? 1 : 0);
	},
);

it("rejects intercepted bash command before invoking ACP requestPermission", async () => {
	const bridge = makeBridge();
	const realBashTool = new BashTool({
		...makeToolSession(bridge),
		settings: Settings.isolated({ "bashInterceptor.enabled": true }),
		isToolActive: (name: string) => name === "read" || name === "bash",
	});
	await gate([realBashTool as AgentTool, makeFakeTool("read")], bridge, { "bashInterceptor.enabled": true });

	await expect(
		run("bash", { command: "cat file.txt" }, { ctx: { toolNames: ["read", "bash"] } as AgentToolContext }),
	).rejects.toThrow("Use the `read` tool instead of cat/head/tail");
	expect(bridge.requests).toHaveLength(0);
});

it("rejects whenPolicy: 'prompt' toolInterceptor rule before invoking ACP requestPermission", async () => {
	const bridge = makeBridge();
	const bashTool = makeFakeTool("bash");
	await gate([bashTool], bridge, {
		"toolInterceptor.enabled": true,
		"toolInterceptor.rules": [
			{
				tools: ["bash"],
				whenPolicy: "prompt",
				pattern: "\\becho\\b",
				message: "Intercepted before ACP permission prompt.",
			},
		],
	});

	await expect(
		run("bash", { command: "echo hi" }, { ctx: { toolNames: ["bash"] } as AgentToolContext }),
	).rejects.toThrow("Intercepted before ACP permission prompt.");
	expect(bridge.requests).toHaveLength(0);
	expect(bashTool.executeCalls).toBe(0);
});

it("preserves acpBypass for real EditTool delete patches when whenPolicy: 'allow' interceptor rule is active", async () => {
	const targetFile = tempDir.join("acp-edit-target.txt");
	await Bun.write(targetFile, "hello\n");
	const settingsOverrides = {
		"edit.mode": "apply_patch",
		"toolInterceptor.enabled": true,
		"toolInterceptor.rules": [
			{
				tools: ["edit", "apply_patch"],
				whenPolicy: "allow",
				pattern: "acp-edit-target\\.txt",
				message: "Allow-only rule should not fire on freshly ACP-approved edit.",
			},
		],
	};
	const bridge = makeBridge();
	const editTool = new EditTool({ ...makeToolSession(bridge), settings: Settings.isolated(settingsOverrides) });
	await gate([editTool as AgentTool], bridge, settingsOverrides);

	await run(
		"edit",
		{ input: "*** Begin Patch\n*** Delete File: acp-edit-target.txt\n*** End Patch" },
		{ ctx: { toolNames: ["edit"] } as AgentToolContext },
	);

	expect(bridge.requests).toHaveLength(1);
	expect(await Bun.file(targetFile).exists()).toBe(false);
});

it("short-circuits non-bash tools.approval deny before toolInterceptor or ACP requestPermission", async () => {
	const bridge = makeBridge();
	const editTool = makeFakeTool("edit");
	await gate([editTool], bridge, {
		"tools.approval.edit": "deny",
		"toolInterceptor.enabled": true,
		"toolInterceptor.rules": [
			{ tools: ["edit"], pattern: "blocked", message: "Tool interceptor should not run after user deny." },
		],
	});

	await expect(
		run("edit", { command: "blocked" }, { ctx: { toolNames: ["edit"] } as AgentToolContext }),
	).rejects.toThrow('Tool "edit" is blocked by user policy.');
	expect(bridge.requests).toHaveLength(0);
	expect(editTool.executeCalls).toBe(0);
});

it("always-ask ACP bash: grants satisfy the inner prompt, patterns decide, persistent grants skip critical commands", async () => {
	// In a real ACP session every registry tool is wrapped by ExtensionToolWrapper,
	// then again by the ACP permission gate. Once the client has answered the
	// explicit prompt, the inner wrapper must not request the unavailable UI.
	const settingsOverrides = {
		"tools.approvalMode": "always-ask",
		"tools.approval": { bash: "prompt" },
		"bash.patterns": [
			{ match: "echo safe*", approval: "allow" },
			{ match: "echo denied*", approval: "deny" },
		],
	};
	const settings = Settings.isolated(settingsOverrides);
	const bridge = makeBridge(selected("allow_always"));
	const bashTool = makeFakeTool("bash");
	bashTool.approval = new BashTool({ ...makeToolSession(bridge), settings }).approval;
	const editTool = makeFakeTool("edit");
	editTool.approval = "write";
	await gate([wrapWithoutUi(bashTool), wrapWithoutUi(editTool)], bridge, settingsOverrides);
	const ctx = { settings } as never;
	const bash = (command: string) => run("bash", { command }, { ctx });
	const asked = () =>
		bridge.requests.map(({ rawInput }) =>
			rawInput && typeof rawInput === "object" && "command" in rawInput ? rawInput.command : undefined,
		);

	await bash("echo safe-read");
	await expect(bash("echo denied-write")).rejects.toThrow(/blocked by tool policy/);
	expect(asked()).toEqual([]);
	await bash("echo probe-1");
	await bash("echo probe-2");
	// "Always allow" covers later ordinary commands, as before.
	expect(asked()).toEqual(["echo probe-1"]);
	await bash("rm -rf /");
	await bash("rm -rf /");
	// Critical commands ask on every call, whatever was granted.
	expect(asked()).toEqual(["echo probe-1", "rm -rf /", "rm -rf /"]);
	expect(bashTool.executeCalls).toBe(5);
	// An ordinary edit has no ACP grant, so it still faces the inner approval gate.
	await expect(run("edit", { path: "/tmp/foo.ts" }, { ctx })).rejects.toThrow(
		/requires approval but no interactive UI/,
	);
	expect(bridge.requests).toHaveLength(3);
	expect(editTool.executeCalls).toBe(0);
});

// Destructive operations: request shape and delete-over-move precedence

const del = (path: string) => ({ title: `Delete ${path}`, locations: [{ path }] });
const mv = (from: string, to: string) => ({
	title: `Move ${from} to ${to}`,
	locations: [{ path: from }, { path: to }],
});
const renameOp = { op: "update", rename: NEW };

it.each<[string, string, Record<string, unknown>, Array<{ title: string; locations: Array<{ path: string }> }>]>([
	["delete tool", "delete", { path: GONE }, [del(GONE)]],
	["move tool", "move", { oldPath: OLD, newPath: NEW }, [mv(OLD, NEW)]],
	["edit delete op", "edit", { path: GONE, edits: [{ op: "delete" }] }, [del(GONE)]],
	["edit rename op", "edit", { path: OLD, edits: [renameOp] }, [mv(OLD, NEW)]],
	["edit delete over stale rename", "edit", { path: GONE, edits: [{ op: "delete", rename: OLD }] }, [del(GONE)]],
	["patch-mode delete over an earlier move", "edit", { path: OLD, edits: [renameOp, { op: "delete" }] }, [del(OLD)]],
	[
		"apply_patch delete over an earlier move",
		"edit",
		{
			input: `*** Begin Patch\n*** Update File: ${OLD}\n*** Move to: ${NEW}\n@@\n-old\n+new\n*** Delete File: ${GONE}\n*** End Patch`,
		},
		[del(GONE)],
	],
	[
		"edit create with rename metadata (no request)",
		"edit",
		{ path: NEW, edits: [{ op: "create", rename: "/tmp/ignored.ts", diff: "export {};" }] },
		[],
	],
])("%s: ACP permission request before executing", async (_label, name, input, expected) => {
	const tool = makeFakeTool(name);
	const bridge = makeBridge();
	await gate([tool], bridge);

	await run(name, input);

	expect(bridge.requests.map(({ toolName, title, locations }) => ({ toolName, title, locations }))).toEqual(
		expected.map(request => ({ toolName: name, ...request })),
	);
	expect(tool.executeCalls).toBe(1);
});

it.each<[string, Record<string, unknown>]>([
	["a later edit delete", { path: GONE, edits: [{ op: "delete" }] }],
	["a patch-mode move+delete", { path: GONE, edits: [{ op: "update", rename: "/tmp/x.ts" }, { op: "delete" }] }],
])("always-allowing edit moves does not bypass %s", async (_label, deleteInput) => {
	const editTool = makeFakeTool("edit");
	const bridge = makeBridge(selected("allow_always"));
	await gate([editTool], bridge);

	await run("edit", { path: OLD, edits: [renameOp] });
	await run("edit", deleteInput);

	expect(bridge.requests.map(({ title }) => title)).toEqual([mv(OLD, NEW).title, del(GONE).title]);
	expect(editTool.executeCalls).toBe(2);
});

it("ordinary edit calls still bypass ACP permission after rejecting edit moves forever", async () => {
	const editTool = makeFakeTool("edit");
	const bridge = makeBridge(selected("reject_always"));
	await gate([editTool], bridge);

	await expect(run("edit", { path: OLD, edits: [renameOp] })).rejects.toThrow(/rejected by user/);
	await run("edit", { path: "/tmp/foo.ts" });

	expect(bridge.requests).toHaveLength(1);
	expect(editTool.executeCalls).toBe(1);
});

it("apply_patch custom-wire delete requests ACP permission through agent dispatch", async () => {
	const bridge = makeBridge();
	const input = `*** Begin Patch\n*** Delete File: ${GONE}\n*** End Patch`;
	await createSession([new EditTool(makeToolSession(bridge)) as AgentTool], {
		bridge,
		responses: [toolCallResponse("call-custom-apply-patch", "apply_patch", { input }), { content: ["done"] }],
	});

	await session!.prompt("delete with custom apply_patch");

	expect(bridge.requests.map(({ toolCallId, title, locations }) => ({ toolCallId, title, locations }))).toEqual([
		{ toolCallId: "call-custom-apply-patch", ...del(GONE) },
	]);
});

// Mounted (discoverable) destructive tools

async function mountedDeleteSession(mountedAtStartup: boolean) {
	const builtIn = ["read", "write", "bash"];
	const deleteTool = makeFakeTool("delete");
	deleteTool.loadMode = "discoverable";
	const registered = [...builtIn.map(makeFakeTool), ...(mountedAtStartup ? [deleteTool] : [])];
	const bridge = makeBridge();
	const toolCommands = commandState(registered, name => builtIn.includes(name), builtIn);
	if (mountedAtStartup) toolCommands.mountedNames.add("delete");
	await createSession(registered, { bridge, toolCommands, builtInToolNames: builtIn });
	return { deleteTool, bridge, toolCommands };
}

it("top-level fallback preserves ACP permission for mounted destructive tools", async () => {
	const { deleteTool, bridge, toolCommands } = await mountedDeleteSession(false);

	await session!.refreshRpcHostTools([deleteTool]);
	expect(toolCommands.mountedNames.has("delete")).toBe(true);
	expect(session!.getActiveToolNames()).not.toContain("delete");
	await resolveMountedToolCommandExecutable(toolCommands, "delete")!.execute("call-mounted-delete", { path: GONE });

	expect(bridge.requests).toHaveLength(1);
	expect(deleteTool.executeCalls).toBe(1);
});

it("startup-mounted destructive tools gain the ACP permission gate when the bridge attaches", async () => {
	const { deleteTool, bridge, toolCommands } = await mountedDeleteSession(true);

	const { result, dispatch } = await dispatchToolCommand(toolCommands, "delete", { path: GONE }, "call-delete");

	expect(result.isError).toBeUndefined();
	expect(dispatch).toMatchObject({ tool: "delete", mode: "execute", exitCode: 0 });
	expect(bridge.requests).toHaveLength(1);
	expect(deleteTool.executeCalls).toBe(1);
});

// Bridge lifecycle and decisions

it("lets the computer display sleep while the ACP client asks the user for permission", async () => {
	const bashTool = makeFakeTool("bash");
	const releases: number[] = [];
	let owner = "";
	let asked: { turn: number | undefined; releases: number[] } | undefined;
	const bridge: ClientBridge = {
		capabilities: { requestPermission: true },
		async requestPermission() {
			asked = { turn: computerTurnInFlight(owner), releases: [...releases] };
			return selected("allow_once");
		},
	};
	await createSession([bashTool], {
		bridge,
		responses: [toolCallResponse("call-bash", "bash", { command: "echo hi" }), { content: ["done"] }],
	});
	owner = session!.getEvalKernelOwnerId();
	const unregister = registerComputerController(owner, {
		run: () => Promise.reject(new Error("not used")),
		capabilities: async () => undefined,
		releaseDisplay: turn => releases.push(turn),
		reset: async () => {},
		close: async () => {},
	});
	try {
		await session!.prompt("run it");
	} finally {
		unregister();
	}

	expect(asked).toEqual({ turn: undefined, releases: [1] });
	expect(bashTool.executeCalls).toBe(1);
	expect(releases).toEqual([1, 2]);
});

it("setClientBridge gates already-active tools; bash requests carry execute metadata and command content", async () => {
	const bashTool = makeFakeTool("bash");
	const bridge = makeBridge();
	await createSession([bashTool]);

	session!.setClientBridge(bridge);
	await run("bash", { command: "git status --short" }, { id: "call-bash-rich" });

	expect(bridge.requests).toHaveLength(1);
	expect(bridge.requests[0]).toMatchObject({
		toolCallId: "call-bash-rich",
		toolName: "bash",
		title: "git status --short",
		kind: "execute",
		status: "pending",
		rawInput: { command: "git status --short" },
		content: [{ type: "content", content: { type: "text", text: "$ git status --short" } }],
	});
	expect(bashTool.executeCalls).toBe(1);
});

it("aborting an open permission request rejects without executing the tool", async () => {
	const bashTool = makeFakeTool("bash");
	await gate([bashTool], dialogBridge().bridge);
	const abortController = new AbortController();

	const execution = run("bash", { command: "echo hi" }, { signal: abortController.signal });
	abortController.abort();

	await expect(execution).rejects.toThrow(/Permission request cancelled/);
	expect(bashTool.executeCalls).toBe(0);
});

it.each<[string, ClientBridgePermissionOutcome, RegExp]>([
	["reject_once", selected("reject_once"), /rejected by user/],
	["an unknown selected option ID", { outcome: "selected", optionId: "allow_typo" }, /unknown option ID/],
])("%s fails closed without executing", async (_label, outcome, error) => {
	const bashTool = makeFakeTool("bash");
	await gate([bashTool], makeBridge(outcome));

	await expect(run("bash", { command: "echo hi" })).rejects.toThrow(error);
	expect(bashTool.executeCalls).toBe(0);
});

it.each<["allow_always" | "reject_always", "new" | "switch"]>([
	["allow_always", "new"],
	["allow_always", "switch"],
	["reject_always", "new"],
	["reject_always", "switch"],
])("%s permission decisions prompt again after a successful %s session boundary", async (decision, transition) => {
	const bashTool = makeFakeTool("bash");
	const bridge = makeBridge(selected(decision));
	await createSession([bashTool], { bridge, persist: true });
	await session!.setActiveToolsByName(["bash"]);
	const call = async () => {
		const execution = run("bash", { command: "echo boundary" });
		if (decision === "reject_always") await expect(execution).rejects.toThrow(/rejected by user/);
		else await execution;
	};

	await call();
	if (transition === "new") {
		expect(await session!.newSession()).toBe(true);
	} else {
		const id = `permission-target-${Bun.nanoseconds()}`;
		const targetPath = `${tempDir.path()}/${id}.jsonl`;
		const header = { type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd: tempDir.path() };
		await Bun.write(targetPath, `${JSON.stringify(header)}\n`);
		expect(await session!.switchSession(targetPath)).toBe(true);
	}
	await call();

	expect(bridge.requests).toHaveLength(2);
	expect(bashTool.executeCalls).toBe(decision === "allow_always" ? 2 : 0);
});

it("setActiveToolsByName normalizes legacy tool names", async () => {
	await createSession([makeFakeTool("grep"), makeFakeTool("glob")]);

	await session!.setActiveToolsByName(["Search", "glob", "grep"]);

	expect(session!.getActiveToolNames().toSorted()).toEqual(["glob", "grep"]);
});

// Steering supersedes an open permission dialog (ACP `_session/steering`)

const userSteer = (text: string) => async () => {
	expect(await session!.joinActiveTurn(text)).toBe(true);
};
/** Agent-authored steers never fire the steering-arrival signal. */
function agentSteer(text: string): void {
	session!.agent.steer({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
}

it.each([{ closesFirst: false }, { closesFirst: true }])(
	"keeps steer order when the first card closes before a sibling waits: $closesFirst",
	async ({ closesFirst }) => {
		const firstOpened = Promise.withResolvers<void>();
		const secondOpened = Promise.withResolvers<void>();
		const secondBlocked = Promise.withResolvers<void>();
		const releaseSecond = Promise.withResolvers<void>();
		const firstDone = Promise.withResolvers<void>();
		const frames: AnyMessage[] = [];
		const inbound = new TransformStream<AnyMessage, AnyMessage>();
		const outbound = new WritableStream<AnyMessage>({
			write(frame) {
				frames.push(frame);
				const count = frames.filter(
					item => "method" in item && item.method === "session/request_permission",
				).length;
				if (count === 1) firstOpened.resolve();
				if (count === 2) secondOpened.resolve();
			},
		});
		const connection = new AgentSideConnection(
			() => ({
				initialize: ({ protocolVersion }) => ({ protocolVersion }),
				newSession: async () => ({ sessionId: "unused" }),
				prompt: async () => ({ stopReason: "end_turn" }),
				cancel: async () => {},
			}),
			{ readable: inbound.readable, writable: outbound },
		);
		const bridge = createAcpClientBridge(connection, "session-1", {});
		const manager = SessionManager.inMemory(tempDir.path());
		const auth = await AuthStorage.create(":memory:");
		authStorages.push(auth);
		const settings = Settings.isolated({ "tools.approvalMode": "yolo", "tools.approval": { read: "prompt" } });
		const runner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			tempDir.path(),
			manager,
			new ModelRegistry(auth),
			undefined,
			settings,
		);
		const hasHandlers = spyOn(runner, "hasHandlers").mockImplementation(type => type === "tool_approval_requested");
		const originalEmit = runner.emit.bind(runner);
		const approvalHandler = spyOn(runner, "emit").mockImplementation(async event => {
			if (event.type === "tool_approval_requested" && event.toolCallId === "read-two") {
				secondBlocked.resolve();
				await releaseSecond.promise;
			}
			return originalEmit(event);
		});
		const tool = makeFakeTool("read");
		const wrapped = new ExtensionToolWrapper(tool, runner);
		const calls: MockResponse = {
			content: [
				{ type: "toolCall", id: "read-one", name: "read", arguments: { path: "one.txt" } },
				{ type: "toolCall", id: "read-two", name: "read", arguments: { path: "two.txt" } },
			],
		};
		const loopSteering = new AbortController();
		await createSession([wrapped], {
			bridge,
			extensionRunner: runner,
			settings: { "tools.approvalMode": "yolo", "tools.approval": { read: "prompt" } },
			loopSteeringSignal: loopSteering.signal,
			responses: [calls, { content: ["reply one"] }, { content: ["reply two"] }],
		});
		await session!.setActiveToolsByName(["read"]);
		const unsubscribe = session!.subscribe(event => {
			if (event.type === "tool_execution_end" && event.toolCallId === "read-one") firstDone.resolve();
		});
		const prompt = session!.prompt("read both files");
		try {
			await withTimeout(firstOpened.promise, 3000, "first permission was not requested");
			await withTimeout(secondBlocked.promise, 3000, "second approval handler did not start");
			await userSteer("first user steer")();
			if (closesFirst) {
				loopSteering.abort();
				await withTimeout(firstDone.promise, 3000, "first permission did not finish");
			}
			releaseSecond.resolve();
			await withTimeout(secondOpened.promise, 3000, "second permission was not requested");
			await userSteer("second user steer")();
			if (!closesFirst) loopSteering.abort();
			await withTimeout(prompt, 3000, "steered prompt did not finish");
			expect(tool.executeCalls).toBe(0);
			const first = messageIndex("user", "first user steer");
			const second = messageIndex("user", "second user steer");
			expect(first).toBeGreaterThanOrEqual(0);
			expect(second).toBeGreaterThan(first);
			expect(frames.filter(frame => "method" in frame && frame.method === "$/cancel_request")).toHaveLength(2);
		} finally {
			unsubscribe();
			releaseSecond.resolve();
			approvalHandler.mockRestore();
			hasHandlers.mockRestore();
			await inbound.writable.close();
		}
	},
);

it.each([true, false])("handles a late parallel preflight after an aborted batch signal (user: %s)", async user => {
	const firstOpened = Promise.withResolvers<void>();
	const secondOpened = Promise.withResolvers<void>();
	const secondPreflight = Promise.withResolvers<void>();
	const releasePreflight = Promise.withResolvers<void>();
	const firstDone = Promise.withResolvers<void>();
	const requests: string[] = [];
	const answers = new Map<string, PromiseWithResolvers<ClientBridgePermissionOutcome>>();
	const bridge: ClientBridge = {
		capabilities: { requestPermission: true },
		isToolCallPublished: () => true,
		async requestPermission(call, _options, _signal, steer) {
			requests.push(call.toolCallId);
			const answer = Promise.withResolvers<ClientBridgePermissionOutcome>();
			answers.set(call.toolCallId, answer);
			if (call.toolCallId === "read-one") firstOpened.resolve();
			else secondOpened.resolve();
			if (steer?.aborted) answer.resolve({ outcome: "cancelled" });
			else steer?.addEventListener("abort", () => answer.resolve({ outcome: "cancelled" }), { once: true });
			return answer.promise;
		},
	};
	const interceptor = spyOn(toolInterceptor, "checkToolInterception").mockImplementation(async (_name, args) => {
		if (typeof args === "object" && args !== null && "path" in args && args.path === "two.txt") {
			secondPreflight.resolve();
			await releasePreflight.promise;
		}
		return { block: false };
	});
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const config = {
		"tools.approvalMode": "yolo",
		"tools.approval": { read: "prompt" },
		"toolInterceptor.enabled": true,
	};
	const settings = Settings.isolated(config);
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const tool = makeFakeTool("read");
	const wrapped = new ExtensionToolWrapper(tool, runner);
	const loopSteering = new AbortController();
	await createSession([wrapped], {
		bridge,
		extensionRunner: runner,
		loopSteeringSignal: loopSteering.signal,
		settings: config,
		responses: [
			{
				content: [
					{ type: "toolCall", id: "read-one", name: "read", arguments: { path: "one.txt" } },
					{ type: "toolCall", id: "read-two", name: "read", arguments: { path: "two.txt" } },
				],
			},
			{ content: ["steer received"] },
		],
	});
	await session!.setActiveToolsByName(["read"]);
	const unsubscribe = session!.subscribe(event => {
		if (event.type === "tool_execution_end" && event.toolCallId === "read-one") firstDone.resolve();
	});
	const prompt = session!.prompt("read both files");
	try {
		await withTimeout(firstOpened.promise, 3000, "first permission did not open");
		await withTimeout(secondPreflight.promise, 3000, "second preflight did not start");
		if (user) await userSteer("stop reading")();
		else agentSteer("agent aside");
		loopSteering.abort();
		if (user) await withTimeout(firstDone.promise, 3000, "first permission did not close");
		releasePreflight.resolve();
		if (!user) {
			await withTimeout(secondOpened.promise, 3000, "non-user steer closed second permission");
			answers.get("read-one")!.resolve(selected("allow_once"));
			answers.get("read-two")!.resolve(selected("allow_once"));
		}
		await withTimeout(prompt, 3000, "steer did not reach the model");
		if (user) {
			expect(requests).toEqual(["read-one"]);
			expect(tool.executeCalls).toBe(0);
			expect(messageIndex("user", "stop reading")).toBeGreaterThanOrEqual(0);
		} else {
			expect(requests).toEqual(["read-one", "read-two"]);
			expect(tool.executeCalls).toBe(2);
			expect(messageIndex("user", "agent aside")).toBeGreaterThanOrEqual(0);
		}
	} finally {
		releasePreflight.resolve();
		for (const answer of answers.values()) answer.resolve({ outcome: "cancelled" });
		await session!.abort();
		unsubscribe();
		interceptor.mockRestore();
	}
});

it("cancels parked approvals when a preflight steer precedes the batch soft abort", async () => {
	const bothPreflights = Promise.withResolvers<void>();
	const releasePreflight = Promise.withResolvers<void>();
	const bothOpened = Promise.withResolvers<void>();
	let waiting = 0;
	const interceptor = spyOn(toolInterceptor, "checkToolInterception").mockImplementation(async () => {
		if (++waiting === 2) bothPreflights.resolve();
		await releasePreflight.promise;
		return { block: false };
	});
	const requests: string[] = [];
	const cancelled: string[] = [];
	const bridge: ClientBridge = {
		capabilities: { requestPermission: true },
		async requestPermission(call, _options, _signal, steer) {
			requests.push(call.toolCallId);
			if (requests.length === 2) bothOpened.resolve();
			const answer = Promise.withResolvers<ClientBridgePermissionOutcome>();
			const cancel = () => {
				cancelled.push(call.toolCallId);
				answer.resolve({ outcome: "cancelled" });
			};
			if (steer?.aborted) cancel();
			else steer?.addEventListener("abort", cancel, { once: true });
			return answer.promise;
		},
	};
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const config = {
		"tools.approvalMode": "yolo",
		"tools.approval": { read: "prompt" },
		"toolInterceptor.enabled": true,
	};
	const settings = Settings.isolated(config);
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const tool = makeFakeTool("read");
	const wrapped = new ExtensionToolWrapper(tool, runner);
	const loopSteering = new AbortController();
	await createSession([wrapped], {
		bridge,
		extensionRunner: runner,
		loopSteeringSignal: loopSteering.signal,
		settings: config,
		responses: [
			{
				content: [
					{ type: "toolCall", id: "read-one", name: "read", arguments: { path: "one.txt" } },
					{ type: "toolCall", id: "read-two", name: "read", arguments: { path: "two.txt" } },
				],
			},
			{ content: ["steer received"] },
		],
	});
	await session!.setActiveToolsByName(["read"]);
	const prompt = session!.prompt("read both files");
	try {
		await withTimeout(bothPreflights.promise, 3000, "tools did not reach preflight");
		await userSteer("stop reading")();
		releasePreflight.resolve();
		await withTimeout(bothOpened.promise, 3000, "approvals did not park");
		loopSteering.abort();
		await withTimeout(prompt, 3000, "parked approvals blocked the steer");
		expect(cancelled).toEqual(expect.arrayContaining(requests));
		expect(tool.executeCalls).toBe(0);
		expect(messageIndex("user", "stop reading")).toBeGreaterThanOrEqual(0);
	} finally {
		releasePreflight.resolve();
		await session!.abort();
		interceptor.mockRestore();
	}
});

it("cancels parked approvals when the user steered before the call started", async () => {
	const bothPreflights = Promise.withResolvers<void>();
	const releasePreflight = Promise.withResolvers<void>();
	const bothOpened = Promise.withResolvers<void>();
	let waiting = 0;
	const interceptor = spyOn(toolInterceptor, "checkToolInterception").mockImplementation(async () => {
		if (++waiting === 2) bothPreflights.resolve();
		await releasePreflight.promise;
		return { block: false };
	});
	const requests: string[] = [];
	const cancelled: string[] = [];
	const bridge: ClientBridge = {
		capabilities: { requestPermission: true },
		async requestPermission(call, _options, _signal, steer) {
			requests.push(call.toolCallId);
			if (requests.length === 2) bothOpened.resolve();
			const answer = Promise.withResolvers<ClientBridgePermissionOutcome>();
			const cancel = () => {
				cancelled.push(call.toolCallId);
				answer.resolve({ outcome: "cancelled" });
			};
			if (steer?.aborted) cancel();
			else steer?.addEventListener("abort", cancel, { once: true });
			return answer.promise;
		},
	};
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const config = {
		"tools.approvalMode": "yolo",
		"tools.approval": { read: "prompt" },
		"toolInterceptor.enabled": true,
	};
	const settings = Settings.isolated(config);
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const tool = makeFakeTool("read");
	const wrapped = new ExtensionToolWrapper(tool, runner);
	const loopSteering = new AbortController();
	const held = heldResponse({
		content: [
			{ type: "toolCall", id: "read-one", name: "read", arguments: { path: "one.txt" } },
			{ type: "toolCall", id: "read-two", name: "read", arguments: { path: "two.txt" } },
		],
	});
	await createSession([wrapped], {
		bridge,
		extensionRunner: runner,
		loopSteeringSignal: loopSteering.signal,
		settings: config,
		responses: [held.handler, { content: ["steer received"] }],
	});
	await session!.setActiveToolsByName(["read"]);
	const prompt = session!.prompt("read both files");
	try {
		await withTimeout(held.started, 3000, "model did not start");
		await userSteer("stop reading")();
		held.release();
		await withTimeout(bothPreflights.promise, 3000, "tools did not reach preflight");
		releasePreflight.resolve();
		await withTimeout(bothOpened.promise, 3000, "approvals did not park");
		loopSteering.abort();
		await withTimeout(prompt, 3000, "parked approvals blocked the steer");
		expect(cancelled).toEqual(expect.arrayContaining(requests));
		expect(tool.executeCalls).toBe(0);
		expect(messageIndex("user", "stop reading")).toBeGreaterThanOrEqual(0);
	} finally {
		held.release();
		releasePreflight.resolve();
		await session!.abort();
		interceptor.mockRestore();
	}
});

it("keeps user steer order across preflight and park before soft abort", async () => {
	const bothPreflights = Promise.withResolvers<void>();
	const releasePreflight = Promise.withResolvers<void>();
	const bothOpened = Promise.withResolvers<void>();
	let waiting = 0;
	const interceptor = spyOn(toolInterceptor, "checkToolInterception").mockImplementation(async () => {
		if (++waiting === 2) bothPreflights.resolve();
		await releasePreflight.promise;
		return { block: false };
	});
	const requests: string[] = [];
	const cancelled: string[] = [];
	const bridge: ClientBridge = {
		capabilities: { requestPermission: true },
		async requestPermission(call, _options, _signal, steer) {
			requests.push(call.toolCallId);
			if (requests.length === 2) bothOpened.resolve();
			const answer = Promise.withResolvers<ClientBridgePermissionOutcome>();
			const cancel = () => {
				cancelled.push(call.toolCallId);
				answer.resolve({ outcome: "cancelled" });
			};
			if (steer?.aborted) cancel();
			else steer?.addEventListener("abort", cancel, { once: true });
			return answer.promise;
		},
	};
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const config = {
		"tools.approvalMode": "yolo",
		"tools.approval": { read: "prompt" },
		"toolInterceptor.enabled": true,
	};
	const settings = Settings.isolated(config);
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const tool = makeFakeTool("read");
	const wrapped = new ExtensionToolWrapper(tool, runner);
	const loopSteering = new AbortController();
	await createSession([wrapped], {
		bridge,
		extensionRunner: runner,
		loopSteeringSignal: loopSteering.signal,
		settings: config,
		responses: [
			{
				content: [
					{ type: "toolCall", id: "read-one", name: "read", arguments: { path: "one.txt" } },
					{ type: "toolCall", id: "read-two", name: "read", arguments: { path: "two.txt" } },
				],
			},
			{ content: ["steer received"] },
			{ content: ["second steer received"] },
		],
	});
	await session!.setActiveToolsByName(["read"]);
	const prompt = session!.prompt("read both files");
	try {
		await withTimeout(bothPreflights.promise, 3000, "tools did not reach preflight");
		await userSteer("first user steer")();
		releasePreflight.resolve();
		await withTimeout(bothOpened.promise, 3000, "approvals did not park");
		await userSteer("second user steer")();
		loopSteering.abort();
		await withTimeout(prompt, 3000, "parked approvals blocked the steer");
		expect(cancelled).toEqual(expect.arrayContaining(requests));
		expect(tool.executeCalls).toBe(0);
		const first = messageIndex("user", "first user steer");
		expect(first).toBeGreaterThanOrEqual(0);
		expect(messageIndex("user", "second user steer")).toBeGreaterThan(first);
	} finally {
		releasePreflight.resolve();
		await session!.abort();
		interceptor.mockRestore();
	}
});

it("retains user-steer provenance while delivery is pending and restores it on abort", async () => {
	const opened = Promise.withResolvers<void>();
	const requests: string[] = [];
	const bridge: ClientBridge = {
		capabilities: { requestPermission: true },
		async requestPermission(call, _options, signal) {
			requests.push(call.toolCallId);
			opened.resolve();
			const answer = Promise.withResolvers<ClientBridgePermissionOutcome>();
			if (signal?.aborted) answer.resolve({ outcome: "cancelled" });
			else signal?.addEventListener("abort", () => answer.resolve({ outcome: "cancelled" }), { once: true });
			return answer.promise;
		},
	};
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({ "tools.approvalMode": "yolo", "tools.approval": { read: "prompt" } });
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const tool = makeFakeTool("read");
	const wrapped = new ExtensionToolWrapper(tool, runner);
	const held = heldResponse({ content: ["first reply"] });
	await createSession([wrapped], {
		bridge,
		extensionRunner: runner,
		settings: { "tools.approvalMode": "yolo", "tools.approval": { read: "prompt" } },
		responses: [held.handler, { content: ["later reply"] }],
	});
	await session!.setActiveToolsByName(["read"]);
	const delivering = Promise.withResolvers<void>();
	const releaseDelivery = Promise.withResolvers<void>();
	const releaseDrain = Promise.withResolvers<void>();
	let modelCalls = 0;
	const removeModelHook = session!.agent.addBeforeModelCallHook(async () => {
		if (++modelCalls === 2) {
			delivering.resolve();
			await releaseDelivery.promise;
		}
	});
	const running = session!.prompt("first task");
	let removeDrainHook: (() => void) | undefined;
	try {
		await withTimeout(held.started, 3000, "first model call did not start");
		await userSteer("restore this steer")();
		const original = session!.agent
			.peekSteeringQueue()
			.find(message => JSON.stringify(message).includes("restore this steer"));
		if (!original) throw new Error("Missing queued user steer");
		held.release();
		await withTimeout(delivering.promise, 3000, "steer did not enter delivery");
		expect(session!.agent.peekSteeringQueue()).not.toContain(original);
		expect(session!.agent.peekUndeliveredQueuedMessages()).toContain(original);
		const soft = new AbortController();
		soft.abort();
		const context: AgentToolContext = {
			settings,
			sessionManager: manager,
			modelRegistry: new ModelRegistry(auth),
			model: session!.model,
			isIdle: () => !session!.isStreaming,
			hasQueuedMessages: () => session!.agent.hasQueuedMessages(),
			abort: () => session!.agent.abort(),
			primarySessionToolCall: true,
			toolCall: {
				batchId: "batch",
				index: 0,
				total: 1,
				toolCalls: [{ id: "read-probe", name: "read" }],
				steeringSignal: soft.signal,
			},
		};
		const hard = new AbortController();
		const pending = run("read", { path: "test.txt" }, { id: "read-probe", ctx: context, signal: hard.signal });
		await withTimeout(opened.promise, 3000, "pending delivery unexpectedly superseded the card");
		hard.abort();
		await expect(pending).rejects.toThrow();
		removeDrainHook = session!.agent.addBeforeQueuedMessageDequeueHook(async () => {
			await releaseDrain.promise;
		});
		session!.agent.abort();
		releaseDelivery.resolve();
		await withTimeout(running, 3000, "aborted delivery did not finish");
		expect(session!.agent.peekSteeringQueue()).toContain(original);
		const restored = run("read", { path: "test.txt" }, { id: "read-probe", ctx: context });
		await expect(withTimeout(restored, 3000, "restored steer did not supersede the card")).rejects.toThrow(
			"superseded by user steering",
		);
		expect(requests).toHaveLength(1);
		expect(tool.executeCalls).toBe(0);
	} finally {
		held.release();
		releaseDelivery.resolve();
		releaseDrain.resolve();
		removeModelHook();
		removeDrainHook?.();
		await session!.abort();
	}
});

it("keeps queued user steers in admission order while both tools await preflight", async () => {
	const bothPreflights = Promise.withResolvers<void>();
	const releasePreflight = Promise.withResolvers<void>();
	let waiting = 0;
	const interceptor = spyOn(toolInterceptor, "checkToolInterception").mockImplementation(async () => {
		if (++waiting === 2) bothPreflights.resolve();
		await releasePreflight.promise;
		return { block: false };
	});
	const bridge = makeBridge();
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const config = {
		"tools.approvalMode": "yolo",
		"tools.approval": { read: "prompt" },
		"toolInterceptor.enabled": true,
	};
	const settings = Settings.isolated(config);
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const tool = makeFakeTool("read");
	const wrapped = new ExtensionToolWrapper(tool, runner);
	const loopSteering = new AbortController();
	await createSession([wrapped], {
		bridge,
		extensionRunner: runner,
		loopSteeringSignal: loopSteering.signal,
		settings: config,
		responses: [
			{
				content: [
					{ type: "toolCall", id: "read-one", name: "read", arguments: { path: "one.txt" } },
					{ type: "toolCall", id: "read-two", name: "read", arguments: { path: "two.txt" } },
				],
			},
			{ content: ["reply one"] },
			{ content: ["reply two"] },
			{ content: ["done"] },
		],
	});
	await session!.setActiveToolsByName(["read"]);
	const prompt = session!.prompt("read both files");
	try {
		await withTimeout(bothPreflights.promise, 3000, "tools did not reach preflight");
		await userSteer("first user steer")();
		agentSteer("agent aside");
		await userSteer("second user steer")();
		loopSteering.abort();
		releasePreflight.resolve();
		await withTimeout(prompt, 3000, "steers did not reach the model");
		expect(bridge.requests).toHaveLength(0);
		expect(tool.executeCalls).toBe(0);
		const first = messageIndex("user", "first user steer");
		const second = messageIndex("user", "second user steer");
		expect(first).toBeGreaterThanOrEqual(0);
		expect(second).toBeGreaterThan(first);
	} finally {
		releasePreflight.resolve();
		await session!.abort();
		interceptor.mockRestore();
	}
});

it("steers a parallel broker approval while its journal flush is blocked", async () => {
	const firstOpened = Promise.withResolvers<void>();
	const secondFlushing = Promise.withResolvers<void>();
	const releaseFlush = Promise.withResolvers<void>();
	const requests: string[] = [];
	const cancelled: string[] = [];
	const bridge: ClientBridge = {
		capabilities: { requestPermission: true },
		isToolCallPublished: () => true,
		async requestPermission(call, _options, signal, steer) {
			requests.push(call.toolCallId);
			if (call.toolCallId === "read-one") firstOpened.resolve();
			const answer = Promise.withResolvers<ClientBridgePermissionOutcome>();
			const cancel = () => {
				cancelled.push(call.toolCallId);
				answer.resolve({ outcome: "cancelled" });
			};
			if (signal?.aborted || steer?.aborted) cancel();
			else {
				signal?.addEventListener("abort", cancel, { once: true });
				steer?.addEventListener("abort", cancel, { once: true });
			}
			return answer.promise;
		},
	};
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({ "tools.approvalMode": "yolo", "tools.approval": { read: "prompt" } });
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const tool = makeFakeTool("read");
	const wrapped = new ExtensionToolWrapper(tool, runner);
	const loopSteering = new AbortController();
	await createSession([wrapped], {
		bridge,
		extensionRunner: runner,
		loopSteeringSignal: loopSteering.signal,
		settings: { "tools.approvalMode": "yolo", "tools.approval": { read: "prompt" } },
		responses: [
			{
				content: [
					{ type: "toolCall", id: "read-one", name: "read", arguments: { path: "one.txt" } },
					{ type: "toolCall", id: "read-two", name: "read", arguments: { path: "two.txt" } },
				],
			},
			{ content: ["steer received"] },
		],
	});
	await session!.setActiveToolsByName(["read"]);
	const originalFlush = manager.flush.bind(manager);
	let flushes = 0;
	const flush = spyOn(manager, "flush").mockImplementation(async () => {
		if (++flushes === 2) {
			secondFlushing.resolve();
			await releaseFlush.promise;
		}
		return originalFlush();
	});
	const prompt = session!.prompt("read both files");
	try {
		await withTimeout(firstOpened.promise, 3000, "first permission did not open");
		await withTimeout(secondFlushing.promise, 3000, "second broker journal flush did not start");
		await userSteer("stop reading")();
		loopSteering.abort();
		releaseFlush.resolve();
		await withTimeout(prompt, 3000, "steer did not finish both tools");
		expect(requests).toEqual(["read-one"]);
		expect(cancelled).toContain("read-one");
		expect(tool.executeCalls).toBe(0);
		expect(messageIndex("user", "stop reading")).toBeGreaterThanOrEqual(0);
		const records = manager
			.getEntries()
			.flatMap(entry => (entry.type === "custom" && entry.customType.startsWith("tool_approval_") ? [entry] : []));
		expect(records.filter(entry => entry.customType === "tool_approval_resolved")).toHaveLength(2);
	} finally {
		releaseFlush.resolve();
		await session!.abort();
		flush.mockRestore();
	}
});

it("steers a parallel ACP gate while its approval journal flush is blocked", async () => {
	const firstOpened = Promise.withResolvers<void>();
	const secondFlushing = Promise.withResolvers<void>();
	const releaseFlush = Promise.withResolvers<void>();
	const requests: string[] = [];
	const cancelled: string[] = [];
	const bridge: ClientBridge = {
		capabilities: { requestPermission: true },
		async requestPermission(call, _options, signal, steer) {
			requests.push(call.toolCallId);
			if (call.toolCallId === "delete-one") firstOpened.resolve();
			const answer = Promise.withResolvers<ClientBridgePermissionOutcome>();
			const cancel = () => {
				cancelled.push(call.toolCallId);
				answer.resolve({ outcome: "cancelled" });
			};
			if (signal?.aborted || steer?.aborted) cancel();
			else {
				signal?.addEventListener("abort", cancel, { once: true });
				steer?.addEventListener("abort", cancel, { once: true });
			}
			return answer.promise;
		},
	};
	const tool = Object.assign(makeFakeTool("delete"), {
		parameters: type({ path: "string" }),
		effect: "read" as const,
		concurrency: "shared" as const,
	});
	const loopSteering = new AbortController();
	await createSession([tool], {
		bridge,
		loopSteeringSignal: loopSteering.signal,
		responses: [
			{
				content: [
					{ type: "toolCall", id: "delete-one", name: "delete", arguments: { path: "one.txt" } },
					{ type: "toolCall", id: "delete-two", name: "delete", arguments: { path: "two.txt" } },
				],
			},
			{ content: ["steer received"] },
		],
	});
	await session!.setActiveToolsByName(["delete"]);
	const manager = session!.sessionManager;
	const originalFlush = manager.flush.bind(manager);
	// Both calls append their requested records before flushing; park the second flush.
	let flushes = 0;
	const flush = spyOn(manager, "flush").mockImplementation(async () => {
		if (++flushes === 2) {
			secondFlushing.resolve();
			await releaseFlush.promise;
		}
		return originalFlush();
	});
	const prompt = session!.prompt("delete both files");
	try {
		await withTimeout(firstOpened.promise, 3000, "first permission did not open");
		await withTimeout(secondFlushing.promise, 3000, "second journal flush did not start");
		await userSteer("stop deleting")();
		loopSteering.abort();
		releaseFlush.resolve();
		await withTimeout(prompt, 3000, "steer did not finish both tools");
		expect(requests).toEqual(["delete-one"]);
		expect(cancelled).toContain("delete-one");
		expect(tool.executeCalls).toBe(0);
		expect(messageIndex("user", "stop deleting")).toBeGreaterThanOrEqual(0);
		const records = manager
			.getEntries()
			.flatMap(entry => (entry.type === "custom" && entry.customType.startsWith("tool_approval_") ? [entry] : []));
		expect(records.filter(entry => entry.customType === "tool_approval_resolved")).toHaveLength(2);
	} finally {
		releaseFlush.resolve();
		await session!.abort();
		flush.mockRestore();
	}
});

it("cancels every concurrent read permission on a single user steer", async () => {
	const opened = Promise.withResolvers<void>();
	const frames: AnyMessage[] = [];
	const inbound = new TransformStream<AnyMessage, AnyMessage>();
	const outbound = new WritableStream<AnyMessage>({
		write(frame) {
			frames.push(frame);
			if (frames.filter(item => "method" in item && item.method === "session/request_permission").length === 2)
				opened.resolve();
		},
	});
	const connection = new AgentSideConnection(
		() => ({
			initialize: ({ protocolVersion }) => ({ protocolVersion }),
			newSession: async () => ({ sessionId: "unused" }),
			prompt: async () => ({ stopReason: "end_turn" }),
			cancel: async () => {},
		}),
		{ readable: inbound.readable, writable: outbound },
	);
	const bridge = createAcpClientBridge(connection, "session-1", {});
	bridge.isToolCallPublished = () => true;
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({ "tools.approvalMode": "yolo", "tools.approval": { read: "prompt" } });
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const tool = makeFakeTool("read");
	const wrapped = new ExtensionToolWrapper(tool, runner);
	const calls: MockResponse = {
		content: [
			{ type: "toolCall", id: "read-one", name: "read", arguments: { path: "one.txt" } },
			{ type: "toolCall", id: "read-two", name: "read", arguments: { path: "two.txt" } },
		],
	};
	await createSession([wrapped], {
		bridge,
		extensionRunner: runner,
		settings: { "tools.approvalMode": "yolo", "tools.approval": { read: "prompt" } },
		responses: [calls, { content: ["steer received"] }],
	});
	await session!.setActiveToolsByName(["read"]);
	const prompt = session!.prompt("read both files");
	try {
		await withTimeout(opened.promise, 3000, "both permissions were not requested");
		const requests = frames.filter(frame => "method" in frame && frame.method === "session/request_permission");
		expect(requests).toHaveLength(2);
		expect(requests).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					params: expect.objectContaining({ toolCall: expect.objectContaining({ toolCallId: "read-one" }) }),
				}),
				expect.objectContaining({
					params: expect.objectContaining({ toolCall: expect.objectContaining({ toolCallId: "read-two" }) }),
				}),
			]),
		);
		expect(new Set(requests.map(request => ("id" in request ? request.id : undefined))).size).toBe(2);
		await userSteer("stop reading")();
		await withTimeout(prompt, 1000, "steered prompt did not finish");
		for (const request of requests) {
			if (!("id" in request)) throw new Error("Missing request id");
			expect(frames).toContainEqual({
				jsonrpc: "2.0",
				method: "$/cancel_request",
				params: { requestId: request.id },
			});
		}
		expect(tool.executeCalls).toBe(0);
		expect(messageIndex("user", "stop reading")).toBeGreaterThanOrEqual(0);
	} finally {
		await inbound.writable.close();
	}
});

it("cancels the ACP permission when an extension wins the broker race", async () => {
	const opened = Promise.withResolvers<void>();
	const frames: AnyMessage[] = [];
	const inbound = new TransformStream<AnyMessage, AnyMessage>();
	const outbound = new WritableStream<AnyMessage>({
		write(frame) {
			frames.push(frame);
			if ("method" in frame && frame.method === "session/request_permission") opened.resolve();
		},
	});
	const connection = new AgentSideConnection(
		() => ({
			initialize: ({ protocolVersion }) => ({ protocolVersion }),
			newSession: async () => ({ sessionId: "unused" }),
			prompt: async () => ({ stopReason: "end_turn" }),
			cancel: async () => {},
		}),
		{ readable: inbound.readable, writable: outbound },
	);
	const bridge = createAcpClientBridge(connection, "session-1", {});
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const tool = makeFakeTool("write");
	await createSession([new ExtensionToolWrapper(tool, runner)], {
		bridge,
		extensionRunner: runner,
		settings: { "tools.approvalMode": "always-ask" },
		responses: [toolCallResponse("broker-write", "write", { path: "test.txt" }), { content: ["done"] }],
	});
	await session!.setActiveToolsByName(["write"]);
	const prompt = session!.prompt("Write a file");
	try {
		await withTimeout(opened.promise, 5000, "permission was not requested");
		const request = frames.find(frame => "method" in frame && frame.method === "session/request_permission");
		if (!request || !("id" in request)) throw new Error("Missing request id");
		const pending = runner.approvalBroker.list();
		expect(pending).toHaveLength(1);
		expect(runner.approvalBroker.resolve(pending[0]!.approvalId, "once")).toBe(true);
		await withTimeout(prompt, 5000, "extension approval did not complete");
		expect(frames).toContainEqual({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: request.id } });
		expect(tool.executeCalls).toBe(1);
		expect(runner.approvalBroker.resolve(pending[0]!.approvalId, "deny")).toBe(false);
		const records = manager
			.getEntries()
			.flatMap(entry => (entry.type === "custom" && entry.customType.startsWith("tool_approval_") ? [entry] : []));
		expect(records.map(entry => entry.customType)).toEqual(["tool_approval_requested", "tool_approval_resolved"]);
		expect(records[1]).toMatchObject({ data: { approved: true, by: "extension" } });
	} finally {
		await inbound.writable.close();
	}
});

it.each(["steer", "hard abort"] as const)("cancels the unanswered write permission wire request on %s", async mode => {
	const opened = Promise.withResolvers<void>();
	const frames: AnyMessage[] = [];
	const inbound = new TransformStream<AnyMessage, AnyMessage>();
	const outbound = new WritableStream<AnyMessage>({
		write(frame) {
			frames.push(frame);
			if ("method" in frame && frame.method === "session/request_permission") opened.resolve();
		},
	});
	const connection = new AgentSideConnection(
		() => ({
			initialize: ({ protocolVersion }) => ({ protocolVersion }),
			newSession: async () => ({ sessionId: "unused" }),
			prompt: async () => ({ stopReason: "end_turn" }),
			cancel: async () => {},
		}),
		{ readable: inbound.readable, writable: outbound },
	);
	const bridge = createAcpClientBridge(connection, "session-1", {});
	bridge.isToolCallPublished = () => true;
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const tool = makeFakeTool("write");
	const wrapped = new ExtensionToolWrapper(tool, runner);
	await createSession([wrapped], {
		bridge,
		extensionRunner: runner,
		settings: { "tools.approvalMode": "always-ask" },
		responses: [toolCallResponse("write-steer", "write", { path: "steer.txt" }), { content: ["steer received"] }],
	});
	await session!.setActiveToolsByName(["write"]);
	const prompt = session!.prompt("write something");
	try {
		await withTimeout(opened.promise, 5000, "permission was not requested");
		const permission = frames.find(frame => "method" in frame && frame.method === "session/request_permission");
		expect(permission).toMatchObject({ params: { toolCall: { toolCallId: "write-steer" } } });
		if (!permission || !("id" in permission)) throw new Error("Missing permission request id");
		if (mode === "steer") await userSteer("stop writing")();
		else await session!.abort();
		await withTimeout(prompt, 5000, "cancelled prompt did not finish");
		expect(frames).toContainEqual({
			jsonrpc: "2.0",
			method: "$/cancel_request",
			params: { requestId: permission.id },
		});
		expect(tool.executeCalls).toBe(0);
		if (mode === "steer") expect(messageIndex("user", "stop writing")).toBeGreaterThanOrEqual(0);
	} finally {
		await inbound.writable.close();
	}
});

it("never executes an approved tool with an already-aborted signal", async () => {
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	let hard = new AbortController();
	let delay = 0;
	let invalidExecutions = 0;
	let validExecutions = 0;
	const bridge: ClientBridge = {
		capabilities: { requestPermission: true },
		async requestPermission() {
			const controller = hard;
			let scheduled = Promise.resolve();
			for (let i = 0; i < delay; i++) scheduled = scheduled.then(() => {});
			void scheduled.then(() => controller.abort());
			return selected("allow_once");
		},
	};
	const tool = {
		...makeFakeTool("write"),
		async execute(_id: string, _args: unknown, signal?: AbortSignal) {
			if (signal?.aborted) invalidExecutions++;
			else validExecutions++;
			return { content: [{ type: "text" as const, text: "ok" }] };
		},
	};
	await createSession([new ExtensionToolWrapper(tool, runner)], {
		bridge,
		extensionRunner: runner,
		settings: { "tools.approvalMode": "always-ask" },
	});
	await session!.setActiveToolsByName(["write"]);
	for (delay = 0; delay < 32; delay++) {
		hard = new AbortController();
		try {
			await run("write", { path: "test.txt" }, { signal: hard.signal });
		} catch (error) {
			if (!(error instanceof Error) || !/abort|cancel/i.test(error.message)) throw error;
		}
	}
	expect(validExecutions).toBeGreaterThan(0);
	expect(invalidExecutions).toBe(0);
});

it("cancels the Cursor write permission on hard turn abort", async () => {
	const opened = Promise.withResolvers<void>();
	const frames: AnyMessage[] = [];
	const inbound = new TransformStream<AnyMessage, AnyMessage>();
	const outbound = new WritableStream<AnyMessage>({
		write(frame) {
			frames.push(frame);
			if ("method" in frame && frame.method === "session/request_permission") opened.resolve();
		},
	});
	const connection = new AgentSideConnection(
		() => ({
			initialize: ({ protocolVersion }) => ({ protocolVersion }),
			newSession: async () => ({ sessionId: "unused" }),
			prompt: async () => ({ stopReason: "end_turn" }),
			cancel: async () => {},
		}),
		{ readable: inbound.readable, writable: outbound },
	);
	const bridge = createAcpClientBridge(connection, "session-1", {});
	bridge.isToolCallPublished = () => true;
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
	const registry = new ModelRegistry(auth);
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		registry,
		undefined,
		settings,
	);
	const inner = makeFakeTool("write");
	const wrapped = new ExtensionToolWrapper(inner, runner) as AgentTool;
	await createSession([wrapped], {
		bridge,
		extensionRunner: runner,
		settings: { "tools.approvalMode": "always-ask" },
	});
	const context: AgentToolContext = {
		sessionManager: manager,
		modelRegistry: registry,
		model: session!.model,
		settings,
		isIdle: () => !session!.isStreaming,
		hasQueuedMessages: () => session!.agent.hasQueuedMessages(),
		abort: () => session!.agent.abort(),
		primarySessionToolCall: true,
	};
	const cursor = new CursorExecHandlers({
		cwd: tempDir.path(),
		tools: new Map([["write", wrapped]]),
		getToolContext: () => context,
	});
	const abort = new AbortController();
	const call = cursor.piWrite({ toolCallId: "cursor-cancel", args: { path: "test.txt", content: "hello" } } as never, {
		signal: abort.signal,
	});
	try {
		await withTimeout(opened.promise, 5000, "permission did not open");
		const request = frames.find(frame => "method" in frame && frame.method === "session/request_permission");
		if (!request || !("id" in request)) throw new Error("Missing request id");
		abort.abort();
		await withTimeout(call, 5000, "permission did not cancel");
		expect(frames).toContainEqual({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: request.id } });
		expect(inner.executeCalls).toBe(0);
	} finally {
		await inbound.writable.close();
	}
});

it.each([
	{ primary: true, interruptible: false, closes: false },
	{ primary: true, interruptible: true, closes: true },
	{ primary: false, interruptible: false, closes: true },
])(
	"applies Cursor steering policy for primary=$primary interruptible=$interruptible",
	async ({ primary, interruptible, closes }) => {
		const { bridge, opened } = dialogBridge();
		const manager = SessionManager.inMemory(tempDir.path());
		const auth = await AuthStorage.create(":memory:");
		authStorages.push(auth);
		const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
		const registry = new ModelRegistry(auth);
		const runner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			tempDir.path(),
			manager,
			registry,
			undefined,
			settings,
		);
		const inner = makeFakeTool("write");
		const wrapped = new ExtensionToolWrapper(inner, runner) as AgentTool;
		const held = heldResponse({ content: ["done"] });
		await createSession([wrapped], {
			bridge,
			extensionRunner: runner,
			responses: [held.handler, { content: ["follow-up"] }],
			settings: { "tools.approvalMode": "always-ask" },
		});
		const context: AgentToolContext = {
			sessionManager: manager,
			modelRegistry: registry,
			model: session!.model,
			settings,
			isIdle: () => !session!.isStreaming,
			hasQueuedMessages: () => session!.agent.hasQueuedMessages(),
			abort: () => session!.agent.abort(),
			primarySessionToolCall: primary,
			userSteeringInterruptible: interruptible,
		};
		const cursor = new CursorExecHandlers({
			cwd: tempDir.path(),
			tools: new Map([["write", wrapped]]),
			getToolContext: () => context,
		});
		const prompt = session!.prompt("work");
		await withTimeout(held.started, 3000, "model did not start");
		const call = cursor.piWrite({ toolCallId: "cursor-wait", args: { path: "test.txt", content: "hello" } } as never);
		try {
			await withTimeout(opened, 3000, "permission did not open");
			expect(await session!.joinActiveTurn("after approval")).toBe(true);
			if (closes) {
				const result = await withTimeout(call, 3000, "steer did not cancel permission");
				expect(result.isError).toBe(true);
				expect(inner.executeCalls).toBe(0);
			} else {
				expect(await settlesWithin(call, 50)).toBe(false);
				expect(inner.executeCalls).toBe(0);
				openDialogs.at(-1)!.resolve(selected("allow_once"));
				await withTimeout(call, 3000, "approval did not finish");
				expect(inner.executeCalls).toBe(1);
			}
		} finally {
			openDialogs.at(-1)?.resolve({ outcome: "cancelled" });
			held.release();
			await prompt;
		}
	},
);

it("keeps a nested eval permission open for a user steer in wait mode", async () => {
	const { bridge, opened } = dialogBridge();
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({
		"tools.approvalMode": "always-ask",
		"eval.autoProvision": false,
		"async.enabled": false,
	});
	const registry = new ModelRegistry(auth);
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		registry,
		undefined,
		settings,
	);
	const inner = makeFakeTool("write");
	const wrapped = new ExtensionToolWrapper(inner, runner) as AgentTool;
	const held = heldResponse({ content: ["done"] });
	await createSession([wrapped], {
		bridge,
		extensionRunner: runner,
		responses: [held.handler, { content: ["follow-up"] }],
		settings: { "tools.approvalMode": "always-ask" },
	});
	await session!.setActiveToolsByName(["write"]);
	const soft = new AbortController();
	const context: AgentToolContext = {
		sessionManager: manager,
		modelRegistry: registry,
		model: session!.model,
		settings,
		isIdle: () => !session!.isStreaming,
		hasQueuedMessages: () => session!.agent.hasQueuedMessages(),
		abort: () => session!.agent.abort(),
		primarySessionToolCall: true,
		toolCall: {
			batchId: "batch",
			index: 0,
			total: 1,
			toolCalls: [{ id: "parent-eval", name: "eval" }],
			steeringSignal: soft.signal,
			userSteeringInterruptible: false,
		},
	};
	const toolSession = evalToolSession(bridge);
	toolSession.settings = settings;
	toolSession.getToolContext = () => ({ ...context, toolCall: undefined, primarySessionToolCall: undefined });
	const evalTool = new EvalTool(toolSession);
	const prompt = session!.prompt("work");
	await withTimeout(held.started, 3000, "model did not start");
	const call = evalTool.execute(
		"parent-eval",
		{ language: "js", code: "await tool.write({ path: 'test.txt', content: 'hello' })", timeout: 0 },
		undefined,
		undefined,
		context,
	);
	try {
		await withTimeout(opened, 5000, "permission did not open");
		expect(await session!.joinActiveTurn("after approval")).toBe(true);
		soft.abort();
		expect(await settlesWithin(call, 50)).toBe(false);
		expect(inner.executeCalls).toBe(0);
		openDialogs.at(-1)!.resolve(selected("allow_once"));
		await withTimeout(call, 5000, "approval did not finish");
		expect(inner.executeCalls).toBe(1);
	} finally {
		openDialogs.at(-1)?.resolve({ outcome: "cancelled" });
		held.release();
		await prompt;
		await disposeAllVmContexts();
	}
});

it("keeps a write permission open in wait mode until the user answers", async () => {
	const { bridge, opened } = dialogBridge();
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const tool = makeFakeTool("write");
	const wrapped = new ExtensionToolWrapper(tool, runner);
	const loopSteering = new AbortController();
	await createSession([wrapped], {
		bridge,
		extensionRunner: runner,
		settings: { "tools.approvalMode": "always-ask" },
		loopSteeringSignal: loopSteering.signal,
		responses: [toolCallResponse("write-wait", "write", { path: "wait.txt" }), { content: ["done"] }],
	});
	await session!.setActiveToolsByName(["write"]);
	const prompt = session!.prompt("write something");
	await withTimeout(opened, 5000, "permission was not requested");
	try {
		const steer = session!.joinActiveTurn("after approval");
		expect(await settlesWithin(prompt, 50)).toBe(false);
		expect(tool.executeCalls).toBe(0);
		openDialogs.at(-1)!.resolve(selected("allow_once"));
		expect(await steer).toBe(true);
		await withTimeout(prompt, 5000, "approved prompt did not finish");
		expect(tool.executeCalls).toBe(1);
		expect(messageIndex("user", "after approval")).toBeGreaterThanOrEqual(0);
	} finally {
		openDialogs.at(-1)?.resolve({ outcome: "cancelled" });
	}
});

it.each(["before", "after"] as const)("keeps wait-mode permission open for IRC with user steer %s IRC", async order => {
	const { bridge, opened } = dialogBridge();
	const manager = SessionManager.inMemory(tempDir.path());
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
	const runner = new ExtensionRunner(
		[],
		new ExtensionRuntime(),
		tempDir.path(),
		manager,
		new ModelRegistry(auth),
		undefined,
		settings,
	);
	const tool = makeFakeTool("write");
	const wrapped = new ExtensionToolWrapper(tool, runner);
	await createSession([wrapped], {
		bridge,
		extensionRunner: runner,
		settings: { "tools.approvalMode": "always-ask" },
		responses: [toolCallResponse("write-irc", "write", { path: "test.txt" }), { content: ["done"] }],
	});
	session!.agent.setInterruptMode("wait");
	const ircObserved = Promise.withResolvers<void>();
	let irc = false;
	session!.agent.hasIrcInterrupts = () => {
		if (irc) ircObserved.resolve();
		return irc;
	};
	await session!.setActiveToolsByName(["write"]);
	const prompt = session!.prompt("write something");
	try {
		await withTimeout(opened, 3000, "permission did not open");
		if (order === "before") await userSteer("user steer")();
		irc = true;
		await withTimeout(ircObserved.promise, 3000, "IRC was not polled");
		await Bun.sleep(20);
		if (order === "after") await userSteer("user steer")();
		expect(await settlesWithin(prompt, 100)).toBe(false);
		expect(tool.executeCalls).toBe(0);
		irc = false;
		openDialogs.at(-1)!.resolve(selected("allow_once"));
		await withTimeout(prompt, 3000, "approved call did not finish");
		expect(tool.executeCalls).toBe(1);
		expect(messageIndex("user", "user steer")).toBeGreaterThanOrEqual(0);
	} finally {
		irc = false;
		openDialogs.at(-1)?.resolve({ outcome: "cancelled" });
	}
});

it("keeps the dialog open when an agent-authored steer queues mid-dialog", async () => {
	const deleteTool = makeFakeTool("delete");
	const { bridge, opened } = dialogBridge();
	// Aborting the loop steering signal on command mimics the loop's any-source steering poll.
	const loopSteering = new AbortController();
	await createSession([deleteTool], {
		bridge,
		responses: [deleteResponse, { content: ["done"] }],
		loopSteeringSignal: loopSteering.signal,
	});
	const promptDone = session!.prompt("delete something else");
	await opened;

	// The loop signal aborts for the agent-authored steer, but no user steering
	// arrival fired, so the dialog must stay open.
	agentSteer("agent-authored aside while the dialog is open");
	loopSteering.abort();
	expect(await settlesWithin(promptDone, 50)).toBe(false);

	// A user steer through the arrival channel supersedes the dialog: the elicit is
	// abandoned and the steer is injected at the next batch boundary.
	await userSteer("wait — the user changed their mind")();
	await promptDone;
	expect(deleteTool.executeCalls).toBe(0);
	expect(messageIndex("user", "the user changed their mind")).toBeGreaterThanOrEqual(0);
});

it.each<[string, (() => Promise<void>) | undefined, () => Promise<void>, [earlier: string, later: string]]>([
	// Both still-queued user steers are delivered in admission order.
	[
		"an older queued user steer before the later steer",
		userSteer("older question about the batch"),
		userSteer("why this deletion?"),
		["older question about the batch", "why this deletion?"],
	],
	// Regression: the gate promoted *any* queued message older than the dialog-open
	// baseline, including agent-enqueued steers.
	[
		"the superseding user steer ahead of an agent-authored steer",
		undefined,
		async () => {
			agentSteer("agent-authored steer");
			await userSteer("user steer superseding the dialog")();
		},
		["user steer superseding the dialog", "agent-authored steer"],
	],
	// Both admissions land before the gate's abort wake runs: promotion is FIFO
	// within the window, not shadowed by the second group's latest-slot write.
	[
		"two steers admitted in one dialog window first-arrival-first",
		undefined,
		async () => {
			const first = session!.joinActiveTurn("first steering question");
			const second = session!.joinActiveTurn("second steering question");
			expect(await first).toBe(true);
			expect(await second).toBe(true);
		},
		["first steering question", "second steering question"],
	],
])("supersedes an open permission dialog, delivering %s", async (_label, beforeDialog, duringDialog, order) => {
	const deleteTool = makeFakeTool("delete");
	const { bridge, opened } = dialogBridge();
	const held = heldResponse(deleteResponse);
	const loopSteering = new AbortController();
	await createSession([deleteTool], {
		bridge,
		loopSteeringSignal: loopSteering.signal,
		responses: [held.handler, { content: ["a"] }, { content: ["b"] }],
	});

	const promptDone = session!.prompt("delete something");
	await withTimeout(held.started, 5_000, "Held turn stream never started");
	await beforeDialog?.();
	held.release();
	await opened;
	await duringDialog();
	loopSteering.abort();
	await promptDone;
	await session!.waitForIdle();

	expect(deleteTool.executeCalls).toBe(0);
	const earlierIndex = messageIndex("user", order[0]);
	expect(earlierIndex).toBeGreaterThanOrEqual(0);
	expect(messageIndex("user", order[1])).toBeGreaterThan(earlierIndex);
});

it("parks a steer that lands mid-dispatch until the owning prompt goes live, then injects it", async () => {
	// A steer arriving while the owning prompt is reserved but still dispatching
	// must neither be refused (agent-shell would interrupt the very turn it
	// targeted) nor injected mid-dispatch: it parks, admits when the run goes
	// live, and the loop's boundary poll delivers it into that run.
	const keyGate = Promise.withResolvers<void>();
	const dispatched = Promise.withResolvers<void>();
	let keyCalls = 0;
	const getApiKey = (): Promise<string> | string => {
		if (++keyCalls > 1) return "test-key";
		dispatched.resolve();
		return keyGate.promise.then(() => "test-key");
	};
	await createSession([], {
		bridge: { capabilities: {} },
		responses: [{ content: ["first"] }, { content: ["steer answer"] }],
		getApiKey,
	});

	const promptDone = session!.prompt("first");
	await dispatched.promise;
	expect(session!.isStreaming).toBe(true);
	expect(session!.agent.state.isStreaming).toBe(false);
	const admitted = session!.joinActiveTurn("steer the dispatching turn");
	expect(await settlesWithin(admitted, 40)).toBe(false);

	keyGate.resolve();
	expect(await admitted).toBe(true);
	await promptDone;
	await session!.waitForIdle();

	const steerIndex = messageIndex("user", "steer the dispatching turn");
	expect(steerIndex).toBeGreaterThanOrEqual(0);
	expect(messageIndex("assistant", "steer answer")).toBeGreaterThan(steerIndex);
});

it("refuses a steer into an agent-initiated turn whose output has no client forwarder", async () => {
	// An idle `triggerTurn` custom message starts a turn no client prompt owns,
	// so its output has no forwarder: a mid-run steer is refused (the host
	// resubmits via session/prompt) instead of being admitted and dropped.
	const held = heldResponse({ content: ["agent-initiated done"] });
	await createSession([], { bridge: { capabilities: {} }, responses: [held.handler] });
	const sent = session!.sendCustomMessage(
		{ customType: "background", content: "do work", display: false },
		{ deliverAs: "nextTurn", triggerTurn: true },
	);
	await held.started;
	expect(session!.agent.state.isStreaming).toBe(true);
	expect(session!.isStreaming).toBe(true);

	expect(await session!.joinActiveTurn("steer the agent-initiated turn")).toBe(false);
	expect(session!.getQueuedMessages().steering).toEqual([]);
	held.release();
	await sent;
	await session!.waitForIdle();
	expect(messageIndex("user", "steer the agent-initiated turn")).toBe(-1);
});

it("parks a steer submitted before the owning prompt's dispatch preprocessing", async () => {
	// The submission's synchronous prefix reserves the client claim before any
	// preprocessing await, so a steer in that window parks and injects instead of
	// being declined (which made the host's resubmission cancel the prompt).
	await createSession([makeFakeTool("noop")], {
		bridge: makeBridge({ outcome: "cancelled" }),
		responses: [{ content: ["ok"] }],
	});

	const dispatched = session!.prompt("hello there");
	const steer = session!.joinActiveTurn("steer the dispatching prompt");
	expect(await steer).toBe(true);
	expect(await dispatched).toBe(true);
	await session!.waitForIdle();
});
