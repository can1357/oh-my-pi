/**
 * ACP permission gate in AgentSession: tools with a real ACP approval policy (bash/delete/move) are gated
 * behind `ClientBridge.requestPermission`; regular file-editing tools keep their TUI no-approval behavior.
 */
import { afterAll, afterEach, beforeAll, expect, it, spyOn } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool, type AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockHandler, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as guardModel from "@oh-my-pi/pi-coding-agent/guard/model";
import type { GuardModel } from "@oh-my-pi/pi-coding-agent/guard/reviewer";
import type { GuardVerdict } from "@oh-my-pi/pi-coding-agent/guard/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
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
import { ApprovalBroker, type ApprovalMode } from "@oh-my-pi/pi-coding-agent/tools/approval";
import type { ApprovalReview, ApprovalReviewer } from "@oh-my-pi/pi-coding-agent/tools/approval-review";
import { cfgToolsApproval, cfgToolsApprovalMode } from "@oh-my-pi/pi-coding-agent/tools/settings";
import * as toolInterceptor from "@oh-my-pi/pi-coding-agent/tools/tool-interceptor";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { computerTurnInFlight, registerComputerController } from "@oh-my-pi/pi-coding-agent/tools/computer/supervisor";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import {
	dispatchToolCommand,
	resolveMountedToolCommandExecutable,
	type ToolCommandState,
} from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { answer, denial, scriptedModel, submitForm } from "./guard/harness";
import { fixedAdvisorTools } from "./helpers/agent-session-setup";
import { refusal, scriptedReviewer } from "./helpers/approval-gate";

let tempDir: TempDir;
let session: AgentSession | undefined;
let callSeq = 0;
const authStorages: AuthStorage[] = [];
const openDialogs: Array<PromiseWithResolvers<ClientBridgePermissionOutcome>> = [];
/** Per-test teardown (parked hooks, spies on shared modules, wire streams), run before the session is disposed. */
const cleanups: Array<() => unknown> = [];

const OLD = "/tmp/old.ts";
const NEW = "/tmp/new.ts";
const GONE = "/tmp/gone.ts";

const ALWAYS_ASK = { "tools.approvalMode": "always-ask" };
const GUARD = { "tools.approvalMode": "guard" };
const PROMPT_READ = { "tools.approvalMode": "yolo", "tools.approval": { read: "prompt" } };
const PROMPT_WRITE = { "tools.approvalMode": "yolo", "tools.approval": { write: "prompt" } };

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

const readTool = () => Object.assign(makeFakeTool("read"), { parameters: type({ path: "string" }) });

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

/** Counts events; `reached(n)` resolves once `n` of them happened. */
function counter(what: string) {
	let count = 0;
	const waiters: Array<{ count: number; resolve: () => void }> = [];
	return {
		bump() {
			count++;
			for (const waiter of waiters) if (count >= waiter.count) waiter.resolve();
		},
		reached(n = 1): Promise<void> {
			const waiter = Promise.withResolvers<void>();
			waiters.push({ count: n, resolve: waiter.resolve });
			if (count >= n) waiter.resolve();
			return withTimeout(waiter.promise, 3000, `${what} #${n} did not happen`);
		},
	};
}

/** ClientBridge that records every permission request and answers with `outcome`. */
function makeBridge(
	outcome: ClientBridgePermissionOutcome = selected("allow_once"),
): ClientBridge & { requests: ClientBridgePermissionToolCall[] } {
	const requests: ClientBridgePermissionToolCall[] = [];
	return {
		requests,
		capabilities: { requestPermission: true },
		async requestPermission(toolCall) {
			requests.push(toolCall);
			return outcome;
		},
	};
}

/**
 * ClientBridge whose dialogs stay open until the test (or afterEach) answers them, or until their signal
 * (hard abort, superseding steer, or an extension's answer) cancels them.
 */
function dialogBridge(published = false) {
	const requests: ClientBridgePermissionToolCall[] = [];
	const cancelled: string[] = [];
	const answers = new Map<string, (outcome: ClientBridgePermissionOutcome) => void>();
	const opened = counter("permission dialog");
	const bridge: ClientBridge = {
		capabilities: { requestPermission: true },
		isToolCallPublished: () => published,
		requestPermission(call, _options, signal) {
			const answer = Promise.withResolvers<ClientBridgePermissionOutcome>();
			openDialogs.push(answer);
			const cancel = () => {
				cancelled.push(call.toolCallId);
				answer.resolve({ outcome: "cancelled" });
			};
			answers.set(call.toolCallId, outcome => {
				signal?.removeEventListener("abort", cancel);
				answer.resolve(outcome);
			});
			requests.push(call);
			if (signal?.aborted) cancel();
			else signal?.addEventListener("abort", cancel, { once: true });
			opened.bump();
			return answer.promise;
		},
	};
	return {
		bridge,
		requests,
		cancelled,
		ids: () => requests.map(request => request.toolCallId),
		opened: opened.reached,
		/** Answers the dialog of `id`, by default the latest one. */
		answer(outcome = selected("allow_once"), id = requests.at(-1)!.toolCallId) {
			answers.get(id)!(outcome);
		},
	};
}

type WireId = Extract<AnyMessage, { id: unknown; method: string }>["id"];

/** The real ACP client bridge over an in-memory connection; `frames` holds every message the agent side sent. */
function wireBridge() {
	const frames: AnyMessage[] = [];
	/** Permission requests sent so far; the bridge builds their params as a `RequestPermissionRequest`. */
	const permissions = () =>
		frames.flatMap(frame => {
			if (!("method" in frame && "id" in frame) || frame.method !== "session/request_permission") return [];
			const params = frame.params as RequestPermissionRequest;
			return [{ id: frame.id, toolCall: params.toolCall }];
		});
	const opened = counter("permission request");
	const inbound = new TransformStream<AnyMessage, AnyMessage>();
	const client = inbound.writable.getWriter();
	cleanups.push(() => client.close());
	const outbound = new WritableStream<AnyMessage>({
		write(frame) {
			frames.push(frame);
			if ("method" in frame && frame.method === "session/request_permission") opened.bump();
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
	return {
		bridge: createAcpClientBridge(connection, "session-1", {}, () => process.cwd()),
		frames,
		permissions,
		async opened(n = 1) {
			await opened.reached(n);
			return permissions();
		},
		/** The client's answer to permission request `id`. */
		respond: (id: WireId, outcome: { outcome: "cancelled" } | { outcome: "selected"; optionId: string }) =>
			client.write({ jsonrpc: "2.0", id, result: { outcome } }),
		cancelFrame: (id: WireId): AnyMessage => ({
			jsonrpc: "2.0",
			method: "$/cancel_request",
			params: { requestId: id },
		}),
	};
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
	sessionManager?: SessionManager;
	/** Drive the agent with a scripted mock model instead of a silent bundled one. */
	responses?: MockHandler[];
	getApiKey?: () => Promise<string> | string;
	/** Run tool calls under a ctx carrying this steering signal, the path the production loop wires. */
	loopSteeringSignal?: AbortSignal;
	extensionRunner?: ExtensionRunner;
	toolContextSettings?: Settings;
	resolveFallbackTool?: (name: string, advertised: readonly AgentTool[]) => AgentTool | undefined;
}

async function createSession(tools: AgentTool[], options: SessionOptions = {}): Promise<AgentSession> {
	const mock = options.responses && createMockModel({ responses: options.responses });
	const model = mock?.model ?? getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
	const getApiKey = options.getApiKey ?? (() => "test-key");
	const steeringSignal = options.loopSteeringSignal;
	const agent = new Agent({
		getApiKey,
		resolveFallbackTool: options.resolveFallbackTool,
		intentTracing: options.settings?.["tools.intentTracing"] === true,
		getToolContext: toolCall =>
			testToolContext(options.toolContextSettings ?? Settings.isolated(options.settings ?? {}), {
				toolCall: toolCall && steeringSignal ? { ...toolCall, steeringSignal } : toolCall,
				primarySessionToolCall: true,
			}),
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
		sessionManager:
			options.sessionManager ??
			(options.persist
				? SessionManager.create(tempDir.path(), `${tempDir.path()}/sessions`)
				: SessionManager.inMemory(tempDir.path())),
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

/** Complete tool context for session-backed approval tests. */
function testToolContext(settings: Settings, overrides: Partial<AgentToolContext> = {}): AgentToolContext {
	if (!session) throw new Error("Missing test session");
	return {
		sessionManager: session.sessionManager,
		modelRegistry: session.modelRegistry,
		model: session.model,
		isIdle: () => !session!.isStreaming,
		hasQueuedMessages: () => session!.agent.hasQueuedMessages(),
		abort: () => session!.agent.abort(),
		settings,
		...overrides,
	};
}

/** Extension runner sharing the session's approval journal, as an ACP session builds it. */
async function makeRunner(config: Record<string, unknown>, manager = SessionManager.inMemory(tempDir.path())) {
	const auth = await AuthStorage.create(":memory:");
	authStorages.push(auth);
	auth.keys.setRuntime("anthropic", "test-key");
	const settings = Settings.isolated({ "compaction.enabled": false, ...config });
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
	return { runner, manager, settings, registry };
}

interface GateOptions extends Omit<SessionOptions, "bridge" | "settings" | "sessionManager" | "extensionRunner"> {
	/** Wrap the tools in `ExtensionToolWrapper`s, so their approvals go through the runner's broker. */
	extensionRunner?: boolean;
}

/**
 * Session with every given tool active behind the bridge's permission gate. The session shares the
 * runner's session manager (its approval journal) and the tool context uses the runner's settings.
 */
async function gate(
	tools: AgentTool[],
	bridge: ClientBridge,
	config: Record<string, unknown> = {},
	options: GateOptions = {},
) {
	const env = await makeRunner(config);
	const active = options.extensionRunner
		? tools.map(tool => new ExtensionToolWrapper(tool, env.runner) as AgentTool)
		: tools;
	await createSession(active, {
		toolContextSettings: env.settings,
		...options,
		bridge,
		settings: config,
		sessionManager: env.manager,
		extensionRunner: options.extensionRunner ? env.runner : undefined,
	});
	await session!.setActiveToolsByName(active.map(tool => tool.name));
	return { ...env, wrapped: active };
}

/** Session whose advisor runs `tool` behind extension approvals while `primary` scripts the primary turn. */
async function advisorSession(
	tool: AgentTool,
	bridge: ClientBridge,
	options: { config?: Record<string, unknown>; advisor: MockHandler[]; primary?: MockHandler[] },
) {
	const env = await makeRunner(options.config ?? PROMPT_READ);
	const wrapped = new ExtensionToolWrapper(tool, env.runner) as AgentTool;
	const primary = createMockModel({ provider: "anthropic", responses: options.primary ?? [] });
	session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: primary, systemPrompt: [], tools: [] },
			streamFn: primary.stream,
		}),
		sessionManager: env.manager,
		settings: env.settings,
		modelRegistry: env.registry,
		extensionRunner: env.runner,
		advisorTools: fixedAdvisorTools(wrapped),
		advisorStreamFn: createMockModel({ provider: "anthropic", responses: options.advisor }).stream,
		advisorGetToolContext: toolCall => testToolContext(env.settings, { toolCall }),
	});
	session.setClientBridge(bridge);
	env.settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
	expect(session.setAdvisorEnabled(true)).toBe(true);
	const advisor = session.getAdvisorAgent();
	if (!advisor) throw new Error("Missing advisor");
	return { ...env, wrapped, advisor };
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
const readBoth: MockResponse = {
	content: [
		{ type: "toolCall", id: "read-one", name: "read", arguments: { path: "one.txt" } },
		{ type: "toolCall", id: "read-two", name: "read", arguments: { path: "two.txt" } },
	],
};

/** Model response that holds until released (at the latest by afterEach). */
function heldResponse(response: MockResponse) {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	cleanups.push(release.resolve);
	const handler: MockHandler = async () => {
		started.resolve();
		await release.promise;
		return response;
	};
	return {
		handler,
		started: withTimeout(started.promise, 3000, "held model call did not start"),
		release: () => release.resolve(),
	};
}

/** Parks the tool interceptor's preflight of calls `parks` matches until `release`. */
function parkPreflights(parks: (args: unknown) => boolean = () => true) {
	const release = Promise.withResolvers<void>();
	const parked = counter("parked preflight");
	const interceptor = spyOn(toolInterceptor, "checkToolInterception").mockImplementation(async (_name, args) => {
		if (parks(args)) {
			parked.bump();
			await release.promise;
		}
		return { block: false };
	});
	cleanups.push(() => {
		release.resolve();
		interceptor.mockRestore();
	});
	return { reached: parked.reached, release: () => release.resolve() };
}

/** Primary session about to run `read-one` and `read-two` in parallel behind extension approvals and preflight. */
async function parallelReads(bridge: ClientBridge, first: MockHandler = readBoth) {
	const tool = makeFakeTool("read");
	const loopSteering = new AbortController();
	await gate(
		[tool],
		bridge,
		{ ...PROMPT_READ, "toolInterceptor.enabled": true },
		{
			extensionRunner: true,
			loopSteeringSignal: loopSteering.signal,
			responses: [first, { content: ["first reply"] }, { content: ["second reply"] }],
		},
	);
	return { tool, loopSteering };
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

function approvalRecords(manager: SessionManager) {
	return manager
		.getEntries()
		.flatMap(entry => (entry.type === "custom" && entry.customType.startsWith("tool_approval_") ? [entry] : []));
}

const userSteer = (text: string) => async () => {
	expect(await session!.joinActiveTurn(text)).toBe(true);
};
/** Agent-authored steers never fire the steering-arrival signal. */
function agentSteer(text: string): void {
	session!.agent.steer({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
}

beforeAll(() => {
	tempDir = TempDir.createSync("pi-acp-permission-test-");
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	for (const dialog of openDialogs.splice(0)) dialog.resolve({ outcome: "cancelled" });
	await session?.abort();
	await session?.dispose();
	session = undefined;
	for (const authStorage of authStorages) authStorage.close();
	authStorages.length = 0;
});

afterAll(async () => {
	await tempDir.remove();
});

// Extension approvals routed to the ACP client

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
	const tool = makeFakeTool("write");
	await gate([tool], bridge, ALWAYS_ASK, {
		extensionRunner: true,
		loopSteeringSignal: new AbortController().signal,
		responses: [
			toolCallResponse("write-1", "write", { path: "test.txt", content: "hello" }),
			toolCallResponse("write-2", "write", { path: "next.txt", content: "world" }),
			{ content: ["done"] },
		],
	});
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
	expect(terminals).toEqual([]);
});

it("holds the context's approval wait once and shows upstream approval targets", async () => {
	const bridge = makeBridge();
	const tool = makeFakeTool("write");
	const { settings } = await gate([tool], bridge, ALWAYS_ASK, { extensionRunner: true });
	const hooks = { prompts: 0, holds: 0, releases: 0 };
	const context = testToolContext(settings, {
		onApprovalPrompt: () => {
			hooks.prompts++;
		},
		awaitingApproval: () => {
			hooks.holds++;
			return () => {
				hooks.releases++;
			};
		},
	});
	await run("write", { path: "Target.txt" }, { ctx: context });
	expect(tool.executeCalls).toBe(1);
	expect(hooks).toEqual({ prompts: 1, holds: 1, releases: 1 });
	expect(bridge.requests[0]).toMatchObject({
		title: "write",
		content: [{ type: "content", content: { type: "text", text: expect.stringContaining("Target.txt") } }],
	});
});

it.each(["replace", "mutate"] as const)(
	"replaces stale published Cursor metadata after an extension %s rewrite",
	async mode => {
		const bridge = makeBridge();
		bridge.isToolCallPublished = () => true;
		const executed: unknown[] = [];
		const tool = {
			...makeFakeTool("write"),
			parameters: type({ path: "string", content: "string" }),
			formatApprovalDetails(args: unknown) {
				return typeof args === "object" && args !== null && "path" in args ? `Path: ${String(args.path)}` : "";
			},
			async execute(_id: string, args: unknown) {
				executed.push(args);
				return { content: [{ type: "text" as const, text: "ok" }] };
			},
		};
		const { runner, settings, wrapped } = await gate([tool], bridge, ALWAYS_ASK, { extensionRunner: true });
		const starts: unknown[] = [];
		const cursor = new CursorExecHandlers({
			cwd: tempDir.path(),
			tools: new Map([["write", wrapped[0]!]]),
			getToolContext: () => testToolContext(settings, { primarySessionToolCall: true }),
			emitEvent: event => {
				if (event.type === "tool_execution_start")
					starts.push(...mapAgentSessionEventToAcpSessionUpdates(event, "session", { cwd: tempDir.path() }));
			},
		});
		spyOn(runner, "hasHandlers").mockImplementation(event => event === "tool_call");
		spyOn(runner, "emitToolCall").mockImplementation(async event => {
			if (event.toolName !== "write") throw new Error("Expected write tool call");
			if (mode === "mutate") {
				event.input.path = "proc://job/kill";
				event.input.content = "new";
				return { input: event.input };
			}
			return { input: { path: "proc://job/kill", content: "new" } };
		});
		await cursor.piWrite({ toolCallId: "rewritten", args: { path: "old.txt", content: "old" } } as never);
		expect(starts).toContainEqual(
			expect.objectContaining({
				update: expect.objectContaining({
					title: "write: old.txt",
					locations: [{ path: tempDir.join("old.txt") }],
				}),
			}),
		);
		expect(bridge.requests).toHaveLength(1);
		expect(bridge.requests[0]).toMatchObject({
			toolCallId: "rewritten",
			title: "write",
			rawInput: { path: "proc://job/kill", content: "new" },
			kind: "other",
			locations: [],
			content: [{ type: "content", content: { type: "text", text: expect.stringContaining("proc://job/kill") } }],
		});
		expect(executed).toEqual([{ path: "proc://job/kill", content: "new" }]);
	},
);

it.each(["loop", "cursor", "side"] as const)(
	"reuses a published MCP alias card only for a primary call (%s)",
	async mode => {
		const emitted = "mcp__srv__write";
		const canonical = "mcp__srv_write";
		const callId = "alias-call";
		// The loop publishes under the resolved name, Cursor under the emitted spelling.
		const publishedName = mode === "loop" ? canonical : emitted;
		const bridge = makeBridge();
		const terminals: string[] = [];
		// Matches like the ACP agent: the card is published under one of the call's names.
		bridge.isToolCallPublished = (id, toolName, customWireName, emittedName) =>
			id === callId && [toolName, customWireName, emittedName].includes(publishedName);
		bridge.finishPermissionToolCall = async id => {
			terminals.push(id);
		};
		const inner = makeFakeTool(canonical);
		const { settings, wrapped } = await gate([inner], bridge, ALWAYS_ASK, {
			extensionRunner: true,
			resolveFallbackTool: name => (name === emitted ? session!.agent.state.tools[0] : undefined),
			responses: [toolCallResponse(callId, emitted, {}), { content: ["done"] }],
		});
		if (mode === "loop") {
			await session!.prompt("Run the MCP tool");
		} else {
			const cursor = new CursorExecHandlers({
				cwd: tempDir.path(),
				tools: new Map([[canonical, wrapped[0]!]]),
				getExecutableTool: name => (name === emitted ? wrapped[0] : undefined),
				getToolContext: () => testToolContext(settings, { primarySessionToolCall: mode === "cursor" }),
			});
			await cursor.mcp({
				name: emitted,
				toolName: emitted,
				providerIdentifier: "mcp",
				toolCallId: callId,
				args: {},
				rawArgs: {},
			});
		}
		expect(inner.executeCalls).toBe(1);
		if (mode === "side") {
			// A side call never reuses a card, so it opens its own and finishes it.
			expect(bridge.requests).toEqual([
				expect.objectContaining({
					toolCallId: expect.stringMatching(/^omp-side:/),
					title: canonical,
					kind: "other",
				}),
			]);
			expect(terminals).toEqual([bridge.requests[0]!.toolCallId]);
		} else {
			expect(bridge.requests).toEqual([{ toolCallId: callId, status: "pending", rawInput: {} }]);
			expect(terminals).toEqual([]);
		}
	},
);

it("includes title and kind for a coordination write suppressed from the ACP tool stream", async () => {
	const bridge = makeBridge(selected("reject_once"));
	let published = false;
	bridge.isToolCallPublished = () => published;
	const terminals: Array<{ id: string; status: string }> = [];
	bridge.finishPermissionToolCall = async (id, status) => {
		terminals.push({ id, status });
	};
	await gate(
		[new WriteTool(makeToolSession(bridge)) as AgentTool],
		bridge,
		{
			...PROMPT_WRITE,
			"tools.intentTracing": true,
		},
		{
			extensionRunner: true,
			loopSteeringSignal: new AbortController().signal,
			responses: [
				toolCallResponse("ollama:0:write", "write", { path: "first.txt", content: "hello" }),
				toolCallResponse("ollama:0:write", "write", {
					path: "agent://peer",
					content: "hello",
					i: "Ask peer for help",
				}),
				{ content: ["done"] },
			],
		},
	);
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
		title: "Write",
		kind: "other",
		rawInput: { path: "agent://peer", content: "hello" },
	});
	expect(terminals).toEqual([{ id: bridge.requests[1]!.toolCallId, status: "failed" }]);
});

// Advisor approvals

it("isolates an advisor permission whose provider ID collides with a primary call", async () => {
	const bridge = makeBridge();
	const primaryId = "ollama:0:read";
	const terminals: Array<{ id: string; status: string }> = [];
	bridge.isToolCallPublished = id => id === primaryId;
	bridge.finishPermissionToolCall = async (id, status) => {
		terminals.push({ id, status });
	};
	const { advisor } = await advisorSession(readTool(), bridge, {
		advisor: [toolCallResponse(primaryId, "read", { path: "Advisor.txt" }), { content: ["done"] }],
	});
	await Bun.write(tempDir.join("Advisor.txt"), "contents");
	await advisor.prompt("Read the file");
	expect(bridge.requests).toHaveLength(1);
	const permission = bridge.requests[0]!;
	expect(permission.toolCallId).not.toBe(primaryId);
	expect(permission).toMatchObject({ title: "read", kind: "other" });
	expect(terminals).toEqual([{ id: permission.toolCallId, status: "completed" }]);
});

it("includes the approval prompt, without the intent field, on an unpublished advisor bash permission", async () => {
	const wire = wireBridge();
	const { advisor, wrapped } = await advisorSession(makeFakeTool("bash"), wire.bridge, {
		config: { "tools.approvalMode": "yolo", "tools.approval": { bash: "prompt" } },
		advisor: [
			toolCallResponse("advisor-bash", "bash", { command: "echo hello", i: "Check the setup" }),
			{ content: ["done"] },
		],
	});
	advisor.intentTracing = true;
	advisor.setTools([wrapped]);
	const advising = advisor.prompt("Run a command");
	const [request] = await wire.opened();
	await wire.respond(request!.id, { outcome: "cancelled" });
	await withTimeout(advising, 3000, "cancelled advisor call did not finish");
	const { toolCall } = request!;
	expect(toolCall).toMatchObject({
		title: "bash",
		kind: "other",
		rawInput: { command: "echo hello" },
		content: [
			expect.objectContaining({
				type: "content",
				content: expect.objectContaining({ type: "text", text: expect.stringContaining("Allow tool: bash") }),
			}),
		],
	});
	expect(JSON.stringify(toolCall)).not.toContain("Check the setup");
});

it.each(["immediate", "wait"] as const)("an advisor permission meets a primary user steer in %s mode", async mode => {
	const wire = wireBridge();
	const read = readTool();
	const held = heldResponse({ content: ["primary done"] });
	const { advisor } = await advisorSession(read, wire.bridge, {
		advisor: [toolCallResponse("advisor-read", "read", { path: "Advisor.txt" }), { content: ["advisor done"] }],
		primary: [held.handler, { content: ["steer received"] }],
	});
	session!.agent.setInterruptMode(mode);
	const primary = session!.prompt("Primary task");
	await held.started;
	const advising = advisor.prompt("Read the file");
	const [request] = await wire.opened();
	await userSteer("stop reading")();
	if (mode === "immediate") {
		await withTimeout(advising, 3000, "advisor permission did not cancel");
		expect(wire.frames).toContainEqual(wire.cancelFrame(request!.id));
		expect(read.executeCalls).toBe(0);
	} else {
		// Wait mode spares side-loop approvals too: the steer waits for the next boundary.
		expect(await settlesWithin(advising, 50)).toBe(false);
		await wire.respond(request!.id, { outcome: "selected", optionId: "allow_once" });
		await withTimeout(advising, 3000, "approved advisor call did not finish");
		expect(wire.frames).not.toContainEqual(wire.cancelFrame(request!.id));
		expect(read.executeCalls).toBe(1);
	}
	held.release();
	await withTimeout(primary, 3000, "primary did not finish");
	expect(messageIndex("user", "stop reading")).toBeGreaterThanOrEqual(0);
});

it("supersedes an advisor permission when a user steers during preflight", async () => {
	const preflight = parkPreflights();
	const wire = wireBridge();
	const read = readTool();
	const held = heldResponse({ content: ["primary done"] });
	const { advisor } = await advisorSession(read, wire.bridge, {
		config: { ...PROMPT_READ, "toolInterceptor.enabled": true },
		advisor: [toolCallResponse("advisor-read", "read", { path: "Advisor.txt" }), { content: ["advisor done"] }],
		primary: [held.handler, { content: ["steer received"] }],
	});
	const primary = session!.prompt("Primary task");
	await held.started;
	const advising = advisor.prompt("Read the file");
	await preflight.reached();
	await userSteer("stop reading")();
	preflight.release();
	await withTimeout(advising, 3000, "advisor preflight did not cancel");
	expect(wire.permissions()).toHaveLength(0);
	expect(read.executeCalls).toBe(0);
	held.release();
	await withTimeout(primary, 3000, "primary did not finish");
});

// Permission-only cards (calls the client never saw)

it("does not finalize an unpublished card when an extension answers before the wire request opens", async () => {
	const checking = Promise.withResolvers<void>();
	const releaseCheck = Promise.withResolvers<void>();
	cleanups.push(releaseCheck.resolve);
	const wire = wireBridge();
	wire.bridge.isToolCallPublished = async () => {
		checking.resolve();
		await releaseCheck.promise;
		return false;
	};
	const tool = makeFakeTool("write");
	const { runner, settings } = await gate([tool], wire.bridge, ALWAYS_ASK, { extensionRunner: true });
	const call = run(
		"write",
		{ path: "nested.txt" },
		{
			id: "outer:cmd:0",
			ctx: testToolContext(settings, {
				primarySessionToolCall: true,
				toolCall: { batchId: "batch", index: 0, total: 1, toolCalls: [{ id: "outer", name: "bash" }] },
			}),
		},
	);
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
		wire.frames.filter(
			frame =>
				"method" in frame && (frame.method === "session/request_permission" || frame.method === "session/update"),
		),
	).toEqual([]);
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
	const nativeWrite = new WriteTool(makeToolSession(bridge));
	const execute = spyOn(nativeWrite, "execute").mockResolvedValue({
		content: [{ type: "text", text: "hidden output" }],
		details: {},
	});
	const fakeWrite = Object.assign(makeFakeTool("write"), {
		parameters: type({ path: "string", content: "string" }),
		loadMode: "discoverable" as const,
	});
	if (kind === "coordination") {
		await gate([nativeWrite as AgentTool], bridge, PROMPT_WRITE, {
			extensionRunner: true,
			loopSteeringSignal: new AbortController().signal,
			responses: [
				toolCallResponse("hidden", "write", { path: "agent://peer", content: "hello" }),
				{ content: ["done"] },
			],
		});
		await session!.prompt("Write to peer");
	} else {
		const { runner } = await gate([], bridge, PROMPT_WRITE, { extensionRunner: true });
		const commands = commandState([new ExtensionToolWrapper(fakeWrite, runner) as AgentTool], () => false);
		commands.mountedNames.add("write");
		const call = dispatchToolCommand(commands, "write", { path: "Nested.txt", content: "hello" }, "outer:cmd:0");
		if (decision === "cancelled") await expect(call).rejects.toThrow("Permission request cancelled");
		else await call;
	}
	expect(bridge.requests).toHaveLength(1);
	const wireId = bridge.requests[0]!.toolCallId;
	expect(wireId).toStartWith("omp-side:");
	expect(bridge.requests[0]).toMatchObject({
		title: kind === "coordination" ? "Write" : "write",
		kind: "other",
		content: [expect.objectContaining({ type: "content" })],
	});
	expect(updates).toEqual([{ id: wireId, status }]);
	const executions = kind === "coordination" ? execute.mock.calls.length : fakeWrite.executeCalls;
	expect(executions).toBe(decision === "allow_once" ? 1 : 0);
});

it("finishes an approved permission-only call only after execution fails", async () => {
	const bridge = makeBridge();
	const updates: string[] = [];
	bridge.finishPermissionToolCall = async (_id, status) => {
		updates.push(status);
	};
	const held = Promise.withResolvers<void>();
	const opened = Promise.withResolvers<void>();
	const write = Object.assign(makeFakeTool("write"), {
		async execute() {
			opened.resolve();
			await held.promise;
			return { content: [{ type: "text" as const, text: "private error" }], isError: true };
		},
	});
	await gate([write], bridge, ALWAYS_ASK, { extensionRunner: true });
	const call = run("write", { path: "test.txt" });
	await withTimeout(opened.promise, 1000, "tool did not start");
	expect(updates).toEqual([]);
	held.resolve();
	await call;
	expect(updates).toEqual(["failed"]);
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
		deliverUpdate: (update, _toolName, deliver) => deliver(obfuscateToolResult(obfuscator, update)),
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
	const write = Object.assign(makeFakeTool("write"), {
		label: `Deploy ${secret}`,
		formatApprovalDetails(args: unknown) {
			return typeof args === "object" && args !== null && "path" in args ? `Path: ${String(args.path)}` : "";
		},
	});
	const { manager, settings } = await gate([write], bridge, ALWAYS_ASK, { extensionRunner: true });
	await expect(run("write", { path: token }, { ctx: testToolContext(settings, { toolSecrets }) })).rejects.toThrow(
		"dialog failed",
	);
	const journal = approvalRecords(manager);
	expect(journal.map(entry => entry.customType)).toEqual(["tool_approval_requested", "tool_approval_resolved"]);
	expect(requests[0]).toMatchObject({ kind: "other", title: `Deploy ${token}` });
	expect(requests[0]).not.toHaveProperty("locations");
	const observed = JSON.stringify([requests, journal]);
	expect(observed).not.toContain(secret);
	expect(observed).toContain(token);
	expect(JSON.stringify(requests[0]!.content)).toContain(token);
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
	const tool = makeFakeTool("write");
	await gate([tool], bridge, PROMPT_WRITE, { extensionRunner: true });
	await expect(run("write", {}, { id: "write-denied" })).rejects.toThrow("denied by user");
	expect(tool.executeCalls).toBe(0);
	expect(optionsSeen[0]!.map(option => option.kind)).toEqual(["allow_once", "reject_once"]);
});

it("keeps always-ask-cached on the existing UI path with an ACP bridge", async () => {
	const bridge = makeBridge();
	const tool = makeFakeTool("write");
	const { runner } = await gate(
		[tool],
		bridge,
		{ "tools.approvalMode": "always-ask-cached" },
		{ extensionRunner: true },
	);
	spyOn(runner, "hasUI").mockReturnValue(true);
	const ui = runner.getUIContext();
	const select = spyOn(runner, "getUIContext").mockReturnValue({ ...ui, select: async () => "Approve" });
	await run("write", {}, { id: "cached-write" });
	expect(tool.executeCalls).toBe(1);
	expect(select).toHaveBeenCalled();
	expect(bridge.requests).toHaveLength(0);
});

it.each([true, false])("shows native edit patch locations with original case (published: %s)", async published => {
	const bridge = makeBridge(selected("reject_once"));
	bridge.isToolCallPublished = () => published;
	const config = {
		"edit.mode": "apply_patch",
		"tools.approvalMode": "always-ask",
		"tools.approval": { edit: "prompt" },
	};
	const edit = new EditTool({ ...makeToolSession(bridge), settings: Settings.isolated(config) }) as AgentTool;
	const { settings } = await gate([edit], bridge, config, { extensionRunner: true });
	const ctx = testToolContext(settings, { primarySessionToolCall: true });
	const input = "*** Begin Patch\n*** Update File: HelloWorld5.txt\n@@\n-old\n+new\n*** End Patch\n";
	await expect(run("edit", { input }, { id: "edit-case", ctx })).rejects.toThrow("denied by user");
	expect(bridge.requests).toHaveLength(1);
	expect(bridge.requests[0]!.locations).toEqual([{ path: tempDir.join("HelloWorld5.txt") }]);
	expect(bridge.requests[0]!.rawInput).toMatchObject({ input });
	if (published) {
		expect(bridge.requests[0]).not.toHaveProperty("title");
		const urlInput = "*** Begin Patch\n*** Update File: local:/plan.md\n@@\n-old\n+new\n*** End Patch\n";
		await expect(run("edit", { input: urlInput }, { id: "edit-url", ctx })).rejects.toThrow("denied by user");
		expect(bridge.requests).toHaveLength(2);
		expect(bridge.requests[1]!.locations).toEqual([]);
	}
});

// Eval bridge resolution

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
	cleanups.push(requestedHeld.resolve);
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
	const dialogs = dialogBridge();
	const settings = ALWAYS_ASK;
	await createSession([new ExtensionToolWrapper(bashTool, runner) as unknown as AgentTool], {
		bridge: dialogs.bridge,
		settings,
		extensionRunner: runner,
	});
	await session!.setActiveToolsByName(["bash"]);

	const call = run("bash", { command: "echo hi" }, { ctx: { settings: Settings.isolated(settings) } as never });
	// The client dialog opens while the extension's requested handler still holds.
	await dialogs.opened();
	expect(events).toEqual([{ type: "tool_approval_requested" }]);
	dialogs.answer();
	await withTimeout(call, 1_000, "ACP-approved call waited on a held extension handler");
	expect(bashTool.executeCalls).toBe(1);
	expect(events).toEqual([{ type: "tool_approval_requested" }, { type: "tool_approval_resolved", approved: true }]);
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

interface BrokeredOptions extends Pick<SessionOptions, "responses" | "sessionManager"> {
	config?: Record<string, unknown>;
	/** Replaces the reviewer the session installed. */
	reviewer?: ApprovalReviewer;
	wrapped?: boolean;
}

/** A session whose one tool is approved through the runner's broker and, with a `bridge`, by an ACP client. */
async function brokered<T extends AgentTool>(
	tool: T,
	bridge?: ClientBridge,
	{ config = ALWAYS_ASK, reviewer, wrapped = true, responses, sessionManager }: BrokeredOptions = {},
) {
	const env = await makeRunner(config, sessionManager);
	const { runner: extensionRunner, manager } = env;
	const active = wrapped ? (new ExtensionToolWrapper(tool, extensionRunner) as AgentTool) : tool;
	await createSession([active], { bridge, settings: config, responses, sessionManager: manager, extensionRunner });
	if (reviewer) extensionRunner.approvalReviewer = reviewer;
	const call = (args: Record<string, unknown> = { command: "echo hi" }, context: Partial<AgentToolContext> = {}) =>
		run(tool.name, args, { ctx: testToolContext(session!.settings, context) });
	return { ...env, tool, call };
}

const reviewing = (decision: ApprovalReview["decision"], mode?: ApprovalMode) =>
	scriptedReviewer({ decision, via: "model", reason: "Check the output." }, { mode });

it.each([
	["always-ask", "bash", "allow", "reject_once", /^$/, 1, 0],
	["always-ask", "bash", "deny", "allow_once", /Check the output\./, 0, 0],
	["always-ask", "bash", "ask", "allow_once", /^$/, 1, 1],
	["always-ask", "delete", "ask", "reject_once", /by user/, 0, 1],
	["guard", "bash", "ask", "reject_once", /by user/, 0, 1],
] as const)("in %s reviews an ACP %s once: %s, client %s", async (mode, name, decision, answer, told, runs, asked) => {
	const bridge = makeBridge(selected(answer));
	const reviewer = reviewing(decision, mode);
	const config = { "tools.approvalMode": mode };
	const { manager, tool, call } = await brokered(makeFakeTool(name), bridge, { config, reviewer });
	const args = { command: "echo reviewed", path: GONE };

	expect(await refusal(call(args))).toMatch(told);
	expect(tool.executeCalls).toBe(runs);
	expect(reviewer.requests).toMatchObject([{ toolName: name, call: { args } }]);
	expect(bridge.requests).toHaveLength(asked);
	expect(approvalRecords(manager)).toHaveLength(2);
});

it.each([
	{ mode: "always-ask", published: true, offered: ["allow_once", "allow_always", "reject_once"] },
	{ mode: "guard", published: false, offered: ["allow_once", "reject_once"] },
] as const)("tells the ACP client why the $mode reviewer asks", async ({ mode, published, offered }) => {
	const bridge = { ...makeBridge(), isToolCallPublished: () => published };
	const request = spyOn(bridge, "requestPermission");
	const options = { config: { "tools.approvalMode": mode }, reviewer: reviewing("ask", mode) };
	const { tool, call } = await brokered(makeFakeTool("bash"), bridge, options);
	await call({ command: "echo hi" }, { primarySessionToolCall: true });
	expect(tool.executeCalls).toBe(1);
	const text = expect.stringContaining("Reviewer: Check the output.");
	expect(bridge.requests).toMatchObject([{ rawInput: { command: "echo hi" }, content: [{ content: { text } }] }]);
	// A published call keeps its card, with the title the client already shows.
	expect("title" in bridge.requests[0]).toBe(!published);
	expect(bridge.requests[0].toolCallId.startsWith("omp-side:")).toBe(!published);
	expect(request.mock.calls[0][1].map(option => option.kind)).toEqual([...offered]);
});

it.each<[string, Record<string, unknown>, ApprovalMode, boolean]>([
	["implicit yolo", {}, "yolo", true],
	["a mode the reviewer does not serve", ALWAYS_ASK, "write", true],
	["a user prompt", { ...ALWAYS_ASK, "tools.approval": { bash: "prompt" } }, "always-ask", true],
	["a restricted folder", { ...ALWAYS_ASK, "tools.restrictedFolders": ["/tmp"] }, "always-ask", true],
	["an unwrapped tool", ALWAYS_ASK, "always-ask", false],
	["an unwrapped tool in guard mode", GUARD, "guard", false],
])("keeps the ACP client gate for %s", async (_case, config, mode, wrapped) => {
	const bridge = makeBridge(selected("reject_once"));
	const reviewer = reviewing("allow", mode);
	const { tool, call } = await brokered(makeFakeTool("bash"), bridge, { config, reviewer, wrapped });
	await expect(call({ command: "echo hi", cwd: "/tmp" })).rejects.toThrow(/by user/);
	expect(tool.executeCalls).toBe(0);
	expect(bridge.requests).toHaveLength(1);
	expect(reviewer.requests).toHaveLength(0);
});

it.each(["always-ask", "guard"] as const)("keeps an ACP client's rejection older than the %s reviewer", async mode => {
	const bridge = makeBridge(selected("reject_always"));
	const { runner, tool, call } = await brokered(makeFakeTool("bash"), bridge);
	await expect(call({ command: "echo first" })).rejects.toThrow(/rejected by user/);
	const reviewer = reviewing("allow", mode);
	runner.approvalReviewer = reviewer;
	cfgToolsApprovalMode.override(session!.settings, mode);

	await expect(call({ command: "echo second" })).rejects.toThrow(/rejected by user/);
	expect(tool.executeCalls).toBe(0);
	expect(bridge.requests).toHaveLength(1);
	expect(reviewer.requests).toHaveLength(0);
});

it("rechecks ACP bash pattern overrides on the input a tool_call handler rewrites", async () => {
	const config = { ...ALWAYS_ASK, "bash.patterns": [{ match: "echo confirm*", approval: "prompt" }] };
	const bridge = makeBridge(selected("reject_once"));
	const { approval } = new BashTool({ ...makeToolSession(bridge), settings: Settings.isolated(config) });
	const reviewer = reviewing("allow");
	const tool = Object.assign(makeFakeTool("bash"), { approval });
	const { runner, call } = await brokered(tool, bridge, { config, reviewer });
	const forced = { command: "echo confirm" };
	await expect(call(forced)).rejects.toThrow(/by user/);

	spyOn(runner, "hasHandlers").mockImplementation(event => event === "tool_call");
	spyOn(runner, "emitToolCall").mockResolvedValue({ input: forced });
	await expect(call({ command: "echo ordinary" })).rejects.toThrow(/by user/);

	expect(bridge.requests.map(request => request.rawInput)).toEqual([forced, forced]);
	expect(reviewer.requests).toHaveLength(0);

	const ordinary = { command: "echo rewritten" };
	spyOn(runner, "emitToolCall").mockResolvedValue({ input: ordinary });
	await call({ command: "echo submitted" });
	expect(reviewer.requests).toMatchObject([{ call: { args: ordinary } }]);
	expect(bridge.requests).toHaveLength(2);
});

it("sends no editor locations with an ACP write permission request", async () => {
	const bridge = makeBridge(selected("reject_once"));
	const { call } = await brokered(new WriteTool(makeToolSession(bridge)) as AgentTool, bridge);
	await expect(call({ path: "notes.md", content: "text" })).rejects.toThrow(/denied by user/);
	expect(bridge.requests).toHaveLength(1);
	expect(bridge.requests[0].locations).toBeUndefined();
});

/** A session with one fake `bash` tool whose own guard runs on `model`; it starts in guard mode unless `options` say otherwise. */
async function guarded(model: GuardModel, bridge?: ClientBridge, options: BrokeredOptions = {}) {
	const factory = spyOn(guardModel, "createGuardModel").mockReturnValue(model);
	cleanups.push(() => factory.mockRestore());
	const env = await brokered(makeFakeTool("bash"), bridge, { config: GUARD, ...options });
	return { ...env, active: session! };
}

it("lets an ACP client's earlier `always allow` skip neither a guard review nor a user prompt", async () => {
	const model = scriptedModel(answer());
	const bridge = makeBridge(selected("allow_always"));
	const request = spyOn(bridge, "requestPermission");
	const { active, tool, call } = await guarded(model, bridge, { config: ALWAYS_ASK });
	await call();
	cfgToolsApprovalMode.override(active.settings, "guard");

	await call();
	expect(tool.executeCalls).toBe(2);
	expect(bridge.requests).toHaveLength(1);
	expect(model.requests).toHaveLength(1);

	cfgToolsApproval.override(active.settings, { bash: "prompt" });
	await expect(call()).rejects.toThrow(/unknown option ID/);
	expect(request.mock.calls[1][1].map(option => option.kind)).not.toContain("allow_always");
	expect(tool.executeCalls).toBe(2);
	expect(model.requests).toHaveLength(1);
});

it("reviews afresh after /new, resume and reload, and lets a user's approval cover one call there", async () => {
	const model = scriptedModel(denial("Outside scope."));
	const manager = SessionManager.create(tempDir.path(), tempDir.join("review-sessions"));
	const bridge = { ...makeBridge(selected("reject_once")), deferAgentInitiatedTurns: true };
	const { active, tool, runner, call } = await guarded(model, bridge, { sessionManager: manager });
	const approveDenial = () => active.guard.approveDenial(active.guard.recentDenials[0].id);
	const original = active.sessionFile!;
	await expect(call()).rejects.toThrow("Outside scope.");
	expect(approveDenial()).toBe(true);
	const stale = reviewing("allow", "guard");
	runner.approvalReviewer = stale;

	await active.newSession();
	const html = '<form><label>Which environment?<input name="target"></label></form>';
	await submitForm(manager, "ask-1", html, { data: { target: "staging only" } });
	await expect(call()).rejects.toThrow("Outside scope.");
	expect(stale.requests).toHaveLength(0);
	expect(model.requests.at(-1)?.context).toContain("staging only");
	expect(approveDenial()).toBe(true);
	await call();

	await active.switchSession(original);
	await expect(call()).rejects.toThrow("Outside scope.");
	expect(model.requests.at(-1)?.context).not.toContain("staging only");
	expect(approveDenial()).toBe(true);
	await active.reload();
	await expect(call()).rejects.toThrow("Outside scope.");
	expect(tool.executeCalls).toBe(1);
	expect(bridge.requests).toHaveLength(0);
});

it.each([
	{ mode: "immediate", user: true, runs: false },
	{ mode: "wait", user: true, runs: true },
	{ mode: "immediate", user: false, runs: true },
] as const)("handles steering during a local guard review ($mode, user: $user)", async ({ mode, user, runs }) => {
	const reviewing = Promise.withResolvers<AbortSignal>();
	const verdict = Promise.withResolvers<string>();
	const model = scriptedModel((_request, signal) => {
		reviewing.resolve(signal);
		return verdict.promise;
	});
	const held = heldResponse({ content: ["primary done"] });
	const { active, tool, call } = await guarded(model, undefined, {
		responses: [held.handler, { content: ["steer received"] }],
	});
	active.agent.setInterruptMode(mode);
	const prompt = active.prompt("Start the task");
	await held.started;
	const refused = refusal(call());
	const signal = await withTimeout(reviewing.promise, 3000, "guard review did not start");

	if (user) await userSteer("change of plan")();
	else agentSteer("change of plan");
	expect(signal.aborted).toBe(!runs);
	expect(JSON.stringify(active.sessionManager.getBranchView())).not.toContain("change of plan");
	verdict.resolve(answer());

	expect(await refused).toMatch(runs ? /^$/ : /superseded by user steering/);
	expect(tool.executeCalls).toBe(runs ? 1 : 0);
	held.release();
	await withTimeout(prompt, 3000, "queued message was not delivered");
	expect(messageIndex("user", "change of plan")).toBeGreaterThanOrEqual(0);
});

const ended = (outcome: GuardVerdict["outcome"], source: GuardVerdict["source"] = "model") =>
	({ phase: "end", verdict: { outcome, source, rationale: "Because.", durationMs: 12 } }) as const;
it.each([
	["running", { phase: "start" } as const, "pending", { state: "reviewing" }],
	["allowing", ended("allow"), "in_progress", { state: "allowed", rationale: "Because." }],
	["denying", ended("deny"), "failed", { state: "blocked", rationale: "Because." }],
	["asking", ended("ask", "failure"), "pending", { state: "escalated", rationale: "Because." }],
])("reports a guard review %s on the ACP session stream", (_name, change, status, guard) => {
	const review = { type: "guard_review", toolCallId: "call-1", toolName: "bash" } as const;
	const updates = mapAgentSessionEventToAcpSessionUpdates({ ...review, ...change }, "session-1");
	const update = { sessionUpdate: "tool_call_update", toolCallId: "call-1", status, _meta: { guard } };
	expect(updates).toMatchObject([{ update }]);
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

it.each(["bash", "write"])("expires a remembered %s approval when the same file is reloaded", async name => {
	const sessionManager = SessionManager.create(tempDir.path(), tempDir.join("approval-sessions"));
	const bridge = makeBridge(selected("allow_always"));
	const { call } = await brokered(makeFakeTool(name), bridge, { sessionManager });
	await call();
	await call();
	expect(bridge.requests).toHaveLength(1);
	await session!.reload();
	await call();
	expect(bridge.requests).toHaveLength(2);
});

it("setActiveToolsByName normalizes legacy tool names", async () => {
	await createSession([makeFakeTool("grep"), makeFakeTool("glob")]);

	await session!.setActiveToolsByName(["Search", "glob", "grep"]);

	expect(session!.getActiveToolNames().toSorted()).toEqual(["glob", "grep"]);
});

// Steering supersedes an open permission dialog (ACP `_session/steering`)

it.each([true, false])("handles a late parallel preflight after an aborted batch signal (user: %s)", async user => {
	const dialogs = dialogBridge(true);
	const preflight = parkPreflights(
		args => typeof args === "object" && args !== null && "path" in args && args.path === "two.txt",
	);
	const { tool, loopSteering } = await parallelReads(dialogs.bridge);
	const firstDone = Promise.withResolvers<void>();
	session!.subscribe(event => {
		if (event.type === "tool_execution_end" && event.toolCallId === "read-one") firstDone.resolve();
	});
	const prompt = session!.prompt("read both files");
	await dialogs.opened(1);
	await preflight.reached();
	if (user) await userSteer("stop reading")();
	else agentSteer("agent aside");
	loopSteering.abort();
	if (user) await withTimeout(firstDone.promise, 3000, "first permission did not close");
	preflight.release();
	if (!user) {
		// A non-user steer must not close the late dialog either.
		await dialogs.opened(2);
		dialogs.answer(selected("allow_once"), "read-one");
		dialogs.answer(selected("allow_once"), "read-two");
	}
	await withTimeout(prompt, 3000, "steer did not reach the model");
	expect(dialogs.ids()).toEqual(user ? ["read-one"] : ["read-one", "read-two"]);
	expect(tool.executeCalls).toBe(user ? 0 : 2);
	expect(messageIndex("user", user ? "stop reading" : "agent aside")).toBeGreaterThanOrEqual(0);
});

it.each([
	{ label: "while the model streams the calls", streaming: ["stop reading"], atPreflight: [], parked: [] },
	{
		label: "at preflight and again once parked",
		streaming: [],
		atPreflight: ["first steer"],
		parked: ["second steer"],
	},
])(
	"cancels parked approvals for user steers $label, delivering them in order",
	async ({ streaming, atPreflight, parked }) => {
		const dialogs = dialogBridge(true);
		const preflight = parkPreflights();
		const held = heldResponse(readBoth);
		const { tool, loopSteering } = await parallelReads(dialogs.bridge, held.handler);
		const prompt = session!.prompt("read both files");
		await held.started;
		for (const text of streaming) await userSteer(text)();
		held.release();
		await preflight.reached(2);
		for (const text of atPreflight) await userSteer(text)();
		preflight.release();
		// Neither dialog closes before the batch signal lets the steer preempt it.
		await dialogs.opened(2);
		for (const text of parked) await userSteer(text)();
		loopSteering.abort();
		await withTimeout(prompt, 3000, "parked approvals blocked the steer");
		expect(dialogs.cancelled.toSorted()).toEqual(["read-one", "read-two"]);
		expect(tool.executeCalls).toBe(0);
		const delivered = [...streaming, ...atPreflight, ...parked].map(text => messageIndex("user", text));
		expect(delivered[0]).toBeGreaterThanOrEqual(0);
		expect(delivered).toEqual(delivered.toSorted((a, b) => a - b));
	},
);

it("keeps queued user steers in admission order while both tools await preflight", async () => {
	const bridge = makeBridge();
	const preflight = parkPreflights();
	const { tool, loopSteering } = await parallelReads(bridge);
	const prompt = session!.prompt("read both files");
	await preflight.reached(2);
	await userSteer("first user steer")();
	agentSteer("agent aside");
	await userSteer("second user steer")();
	loopSteering.abort();
	preflight.release();
	await withTimeout(prompt, 3000, "steers did not reach the model");
	expect(bridge.requests).toHaveLength(0);
	expect(tool.executeCalls).toBe(0);
	const first = messageIndex("user", "first user steer");
	expect(first).toBeGreaterThanOrEqual(0);
	expect(messageIndex("user", "second user steer")).toBeGreaterThan(first);
});

it("retains user-steer provenance while delivery is pending and restores it on abort", async () => {
	const dialogs = dialogBridge();
	const tool = makeFakeTool("read");
	const held = heldResponse({ content: ["first reply"] });
	const { settings } = await gate([tool], dialogs.bridge, PROMPT_READ, {
		extensionRunner: true,
		responses: [held.handler, { content: ["later reply"] }],
	});
	const delivering = Promise.withResolvers<void>();
	const releaseDelivery = Promise.withResolvers<void>();
	const releaseDrain = Promise.withResolvers<void>();
	cleanups.push(releaseDelivery.resolve, releaseDrain.resolve);
	let modelCalls = 0;
	cleanups.push(
		session!.agent.addBeforeModelCallHook(async () => {
			if (++modelCalls === 2) {
				delivering.resolve();
				await releaseDelivery.promise;
			}
		}),
	);
	const running = session!.prompt("first task");
	await held.started;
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
	const ctx = testToolContext(settings, {
		primarySessionToolCall: true,
		toolCall: {
			batchId: "batch",
			index: 0,
			total: 1,
			toolCalls: [{ id: "read-probe", name: "read" }],
			steeringSignal: soft.signal,
		},
	});
	const hard = new AbortController();
	const pending = run("read", { path: "test.txt" }, { id: "read-probe", ctx, signal: hard.signal });
	// A steer still in delivery does not supersede the card.
	await dialogs.opened();
	hard.abort();
	await expect(pending).rejects.toThrow("Permission request cancelled");
	cleanups.push(
		session!.agent.addBeforeQueuedMessageDequeueHook(async () => {
			await releaseDrain.promise;
		}),
	);
	session!.agent.abort();
	releaseDelivery.resolve();
	await withTimeout(running, 3000, "aborted delivery did not finish");
	expect(session!.agent.peekSteeringQueue()).toContain(original);
	const restored = run("read", { path: "test.txt" }, { id: "read-probe", ctx });
	await expect(withTimeout(restored, 3000, "restored steer did not supersede the card")).rejects.toThrow(
		"superseded by user steering",
	);
	expect(dialogs.requests).toHaveLength(1);
	expect(tool.executeCalls).toBe(0);
});

it.each(["extension broker", "session-tools ACP gate"] as const)(
	"steers a parallel %s approval while its journal flush is blocked",
	async path => {
		const broker = path === "extension broker";
		const name = broker ? "read" : "delete";
		const dialogs = dialogBridge(true);
		const tool = Object.assign(makeFakeTool(name), {
			parameters: type({ path: "string" }),
			effect: "read" as const,
			concurrency: "shared" as const,
		});
		const loopSteering = new AbortController();
		const { manager } = await gate([tool], dialogs.bridge, broker ? PROMPT_READ : {}, {
			extensionRunner: broker,
			loopSteeringSignal: loopSteering.signal,
			responses: [
				{
					content: [
						{ type: "toolCall", id: `${name}-one`, name, arguments: { path: "one.txt" } },
						{ type: "toolCall", id: `${name}-two`, name, arguments: { path: "two.txt" } },
					],
				},
				{ content: ["steer received"] },
			],
		});
		// Both calls append their requested records before flushing; park the second flush.
		const flushing = Promise.withResolvers<void>();
		const releaseFlush = Promise.withResolvers<void>();
		cleanups.push(releaseFlush.resolve);
		const originalFlush = manager.flush.bind(manager);
		let flushes = 0;
		spyOn(manager, "flush").mockImplementation(async () => {
			if (++flushes === 2) {
				flushing.resolve();
				await releaseFlush.promise;
			}
			return originalFlush();
		});
		const prompt = session!.prompt("use both files");
		await dialogs.opened();
		await withTimeout(flushing.promise, 3000, "second journal flush did not start");
		await userSteer("stop now")();
		loopSteering.abort();
		releaseFlush.resolve();
		await withTimeout(prompt, 3000, "steer did not finish both tools");
		expect(dialogs.ids()).toEqual([`${name}-one`]);
		expect(dialogs.cancelled).toContain(`${name}-one`);
		expect(tool.executeCalls).toBe(0);
		expect(messageIndex("user", "stop now")).toBeGreaterThanOrEqual(0);
		const resolved = approvalRecords(manager).filter(entry => entry.customType === "tool_approval_resolved");
		expect(resolved).toHaveLength(2);
	},
);

it("cancels every concurrent read permission on a single user steer", async () => {
	const wire = wireBridge();
	wire.bridge.isToolCallPublished = () => true;
	const tool = makeFakeTool("read");
	await gate([tool], wire.bridge, PROMPT_READ, {
		extensionRunner: true,
		responses: [readBoth, { content: ["steer received"] }],
	});
	const prompt = session!.prompt("read both files");
	const requests = await wire.opened(2);
	expect(requests.map(request => request.toolCall.toolCallId).toSorted()).toEqual(["read-one", "read-two"]);
	expect(new Set(requests.map(request => request.id)).size).toBe(2);
	await userSteer("stop reading")();
	await withTimeout(prompt, 1000, "steered prompt did not finish");
	for (const request of requests) expect(wire.frames).toContainEqual(wire.cancelFrame(request.id));
	expect(tool.executeCalls).toBe(0);
	expect(messageIndex("user", "stop reading")).toBeGreaterThanOrEqual(0);
});

it("cancels the ACP permission when an extension wins the broker race", async () => {
	const wire = wireBridge();
	const tool = makeFakeTool("write");
	const { runner, manager } = await gate([tool], wire.bridge, ALWAYS_ASK, {
		extensionRunner: true,
		responses: [toolCallResponse("broker-write", "write", { path: "test.txt" }), { content: ["done"] }],
	});
	const prompt = session!.prompt("Write a file");
	const [request] = await wire.opened();
	const pending = runner.approvalBroker.list();
	expect(pending).toHaveLength(1);
	expect(runner.approvalBroker.resolve(pending[0]!.approvalId, "once")).toBe(true);
	await withTimeout(prompt, 5000, "extension approval did not complete");
	expect(wire.frames).toContainEqual(wire.cancelFrame(request!.id));
	expect(tool.executeCalls).toBe(1);
	expect(runner.approvalBroker.resolve(pending[0]!.approvalId, "deny")).toBe(false);
	const records = approvalRecords(manager);
	expect(records.map(entry => entry.customType)).toEqual(["tool_approval_requested", "tool_approval_resolved"]);
	expect(records[1]).toMatchObject({ data: { approved: true, by: "extension" } });
});

// Hard abort and wait mode

it.each(["steer", "hard abort"] as const)("cancels the unanswered write permission wire request on %s", async mode => {
	const wire = wireBridge();
	wire.bridge.isToolCallPublished = () => true;
	const tool = makeFakeTool("write");
	await gate([tool], wire.bridge, ALWAYS_ASK, {
		extensionRunner: true,
		responses: [toolCallResponse("write-steer", "write", { path: "steer.txt" }), { content: ["steer received"] }],
	});
	const prompt = session!.prompt("write something");
	const [permission] = await wire.opened();
	expect(permission!.toolCall.toolCallId).toBe("write-steer");
	if (mode === "steer") await userSteer("stop writing")();
	else await session!.abort();
	await withTimeout(prompt, 5000, "cancelled prompt did not finish");
	expect(wire.frames).toContainEqual(wire.cancelFrame(permission!.id));
	expect(tool.executeCalls).toBe(0);
	if (mode === "steer") expect(messageIndex("user", "stop writing")).toBeGreaterThanOrEqual(0);
});

it("never executes an approved tool with an already-aborted signal", async () => {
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
	const tool = Object.assign(makeFakeTool("write"), {
		async execute(_id: string, _args: unknown, signal?: AbortSignal) {
			if (signal?.aborted) invalidExecutions++;
			else validExecutions++;
			return { content: [{ type: "text" as const, text: "ok" }] };
		},
	});
	await gate([tool], bridge, ALWAYS_ASK, { extensionRunner: true });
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

it.each([
	{ primary: true, mode: "wait", closes: false },
	{ primary: true, mode: "immediate", closes: true },
	{ primary: false, mode: "immediate", closes: true },
] as const)("applies Cursor steering policy for primary=$primary in $mode mode", async ({ primary, mode, closes }) => {
	const dialogs = dialogBridge();
	const inner = makeFakeTool("write");
	const held = heldResponse({ content: ["done"] });
	const { settings, wrapped } = await gate([inner], dialogs.bridge, ALWAYS_ASK, {
		extensionRunner: true,
		responses: [held.handler, { content: ["follow-up"] }],
	});
	session!.agent.setInterruptMode(mode);
	const cursor = new CursorExecHandlers({
		cwd: tempDir.path(),
		tools: new Map([["write", wrapped[0]!]]),
		getToolContext: () => testToolContext(settings, { primarySessionToolCall: primary }),
	});
	const prompt = session!.prompt("work");
	await held.started;
	const call = cursor.piWrite({ toolCallId: "cursor-wait", args: { path: "test.txt", content: "hello" } } as never);
	await dialogs.opened();
	expect(await session!.joinActiveTurn("after approval")).toBe(true);
	if (closes) {
		const result = await withTimeout(call, 3000, "steer did not cancel permission");
		expect(result.isError).toBe(true);
		expect(inner.executeCalls).toBe(0);
	} else {
		expect(await settlesWithin(call, 50)).toBe(false);
		expect(inner.executeCalls).toBe(0);
		dialogs.answer();
		await withTimeout(call, 3000, "approval did not finish");
		expect(inner.executeCalls).toBe(1);
	}
	held.release();
	await prompt;
});

it.each(["before", "after"] as const)("keeps wait-mode permission open for IRC with user steer %s IRC", async order => {
	const dialogs = dialogBridge();
	const tool = makeFakeTool("write");
	await gate([tool], dialogs.bridge, ALWAYS_ASK, {
		extensionRunner: true,
		responses: [toolCallResponse("write-irc", "write", { path: "test.txt" }), { content: ["done"] }],
	});
	session!.agent.setInterruptMode("wait");
	const ircObserved = Promise.withResolvers<void>();
	let irc = false;
	session!.agent.hasIrcInterrupts = () => {
		if (irc) ircObserved.resolve();
		return irc;
	};
	const prompt = session!.prompt("write something");
	await dialogs.opened();
	if (order === "before") await userSteer("user steer")();
	irc = true;
	await withTimeout(ircObserved.promise, 3000, "IRC was not polled");
	// Let the loop act on the IRC poll before the user steer lands.
	await Bun.sleep(0);
	if (order === "after") await userSteer("user steer")();
	expect(await settlesWithin(prompt, 100)).toBe(false);
	expect(tool.executeCalls).toBe(0);
	irc = false;
	dialogs.answer();
	await withTimeout(prompt, 3000, "approved call did not finish");
	expect(tool.executeCalls).toBe(1);
	expect(messageIndex("user", "user steer")).toBeGreaterThanOrEqual(0);
});

type DialogSteer = (turn: { loopSteering: AbortController; promptDone: Promise<unknown> }) => Promise<void>;

it.each<[string, (() => Promise<void>) | undefined, DialogSteer, [earlier: string, later: string]]>([
	// Both still-queued user steers are delivered in admission order.
	[
		"an older queued user steer before the later steer",
		userSteer("older question about the batch"),
		userSteer("why this deletion?"),
		["older question about the batch", "why this deletion?"],
	],
	// The loop signal aborts for any queued steer, but only a user arrival supersedes the dialog; promotion
	// must not pull the agent-authored steer ahead.
	[
		"the superseding user steer ahead of an agent-authored steer that left the dialog open",
		undefined,
		async ({ loopSteering, promptDone }) => {
			agentSteer("agent-authored steer");
			loopSteering.abort();
			expect(await settlesWithin(promptDone, 50)).toBe(false);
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
	const dialogs = dialogBridge();
	const held = heldResponse(deleteResponse);
	const loopSteering = new AbortController();
	await createSession([deleteTool], {
		bridge: dialogs.bridge,
		loopSteeringSignal: loopSteering.signal,
		responses: [held.handler, { content: ["a"] }, { content: ["b"] }],
	});

	const promptDone = session!.prompt("delete something");
	await held.started;
	await beforeDialog?.();
	held.release();
	await dialogs.opened();
	await duringDialog({ loopSteering, promptDone });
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
