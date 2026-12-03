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
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { createMCPToolName } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import { permissionService } from "@oh-my-pi/pi-coding-agent/permissions/service";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type {
	ClientBridge,
	ClientBridgePermissionOutcome,
	ClientBridgePermissionToolCall,
} from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ApprovalBroker } from "@oh-my-pi/pi-coding-agent/permissions";
import { AskTool } from "@oh-my-pi/pi-coding-agent/tools/ask";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import type { ToolSecretBoundary } from "@oh-my-pi/pi-coding-agent/tools/context";
import { computerTurnInFlight, registerComputerController } from "@oh-my-pi/pi-coding-agent/tools/computer/supervisor";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import {
	dispatchToolCommand,
	resolveMountedToolCommandExecutable,
	type ToolCommandState,
} from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";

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

/** ClientBridge that records every permission request (and the option kinds offered) and answers with `outcome`. */
function makeBridge(
	outcome: ClientBridgePermissionOutcome | ((offered: string[]) => ClientBridgePermissionOutcome) = selected(
		"allow_once",
	),
): ClientBridge & { requests: ClientBridgePermissionToolCall[]; offered: string[][] } {
	const requests: ClientBridgePermissionToolCall[] = [];
	const offered: string[][] = [];
	return {
		requests,
		offered,
		capabilities: { requestPermission: true },
		async requestPermission(toolCall, options) {
			const kinds = options.map(option => option.kind);
			requests.push(toolCall);
			offered.push(kinds);
			return typeof outcome === "function" ? outcome(kinds) : outcome;
		},
	};
}

/** Run `body` with an inline policy registered, unregistering it afterwards. */
async function withInlinePolicy(
	spec: { id: string; scope: "user" | "project"; source: string },
	body: () => Promise<void>,
): Promise<void> {
	permissionService.registerInlinePolicy({ ...spec, workspaceCwd: tempDir.path() });
	try {
		await body();
	} finally {
		permissionService.unregisterInlinePolicy(spec.id, spec.scope);
	}
}

/** Operator policy prompting ACP bash calls (no grant options, so only once/reject are offered). */
const acpBashPrompt = (extra: string) => `package omp.permissions
import rego.v1
prompt contains {"rule_id": "test.acp_bash_prompt", "reason": "ACP bash"${extra}} if {
	input.channel == "acp"
	input.subject.name == "bash"
}
`;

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
	settingsInstance?: Settings;
	toolCommands?: ToolCommandState;
	builtInToolNames?: string[];
	persist?: boolean;
	/** Drive the agent with a scripted mock model instead of a silent bundled one. */
	responses?: MockHandler[];
	getApiKey?: () => Promise<string> | string;
	/** Run tool calls under a ctx carrying this steering signal, the path the production loop wires. */
	loopSteeringSignal?: AbortSignal;
	extensionRunner?: ExtensionRunner;
}

async function createSession(tools: AgentTool[], options: SessionOptions = {}): Promise<AgentSession> {
	const mock = options.responses && createMockModel({ responses: options.responses });
	const model = mock?.model ?? getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
	const getApiKey = options.getApiKey ?? (() => "test-key");
	const steeringSignal = options.loopSteeringSignal;
	const agent = new Agent({
		getApiKey,
		...(steeringSignal ? { getToolContext: (() => ({ toolCall: { steeringSignal } }) as never) as never } : {}),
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
		settings: options.settingsInstance ?? Settings.isolated({ "compaction.enabled": false, ...options.settings }),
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
	tempDir = TempDir.createSync("pi-acp-permission-test-");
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
	// Critical prompts offer no "always" option, so the client answers once there.
	const bridge = makeBridge(kinds => selected(kinds.includes("allow_always") ? "allow_always" : "allow_once"));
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

it("rejects a selected option ID that this request did not offer", async () => {
	const bashTool = makeFakeTool("bash");
	const bridge = makeBridge(selected("allow_always"));
	await withInlinePolicy({ id: "acp-unoffered-option", scope: "user", source: acpBashPrompt("") }, async () => {
		await gate([bashTool], bridge);

		await expect(run("bash", { command: "echo hi" })).rejects.toThrow(/unknown option ID: allow_always/);
	});
	expect(bridge.offered).toEqual([["allow_once", "reject_once"]]);
	expect(bashTool.executeCalls).toBe(0);
});

it("ACP-approved bash at read hands the inner wrapper's bash handoff the read tier", async () => {
	// The inner gate's ACP bypass approves at the subject tier (exec for a plain tool); the
	// handoff to BashTool's URL filesystem must stay at the tier the ACP gate authorized.
	const settings = Settings.isolated({});
	const handoffs: unknown[] = [];
	const bashTool = {
		name: "bash",
		label: "bash",
		description: "Fake bash",
		parameters: type({ "command?": "string" }),
		async execute(
			_toolCallId: string,
			_args: { command?: string },
			_signal: unknown,
			_onUpdate: unknown,
			context?: AgentToolContext,
		) {
			handoffs.push(context?.bashAuthorization);
			return { content: [{ type: "text" as const, text: "ok" }] };
		},
	} as unknown as AgentTool;
	const bridge = makeBridge(selected("allow_once"));
	await withInlinePolicy(
		{ id: "acp-read-tier", scope: "user", source: acpBashPrompt(', "tier": "read"') },
		async () => {
			await gate([wrapWithoutUi(bashTool)], bridge);
			await run("bash", { command: "echo hi" }, { ctx: { settings } as never });
		},
	);
	expect(bridge.requests).toHaveLength(1);
	expect(handoffs).toMatchObject([{ command: "echo hi", tier: "read" }]);
});

it("explicit operator yolo approves on ACP while a stricter project approvalMode still tightens", async () => {
	const authority = Settings.isolated({ "compaction.enabled": false, "tools.approvalMode": "yolo" });
	const projectSettings = Settings.isolated({ "compaction.enabled": false, "tools.approvalMode": "always-ask" });
	projectSettings.grantAuthority = () => authority;

	const bashTool = makeFakeTool("bash");
	const bridge = makeBridge(selected("allow_once"));
	await createSession([bashTool], { bridge, settingsInstance: projectSettings });
	await session!.setActiveToolsByName(["bash"]);

	await run("bash", { command: "echo hi" });
	expect(bridge.requests).toHaveLength(1);
	expect(bridge.offered).toEqual([["allow_once", "allow_always", "reject_once"]]);
	expect(bashTool.executeCalls).toBe(1);

	const bashTool2 = makeFakeTool("bash");
	const bridge2 = makeBridge(selected("allow_once"));
	await createSession([bashTool2], { bridge: bridge2, settingsInstance: authority });
	await session!.setActiveToolsByName(["bash"]);

	await run("bash", { command: "echo hi" });
	expect(bridge2.requests).toHaveLength(0);
	expect(bashTool2.executeCalls).toBe(1);
});

it("project ACP prompt on write is not bypassed under always-ask and strips forged tool_wide_reusable", async () => {
	const writeTool = makeFakeTool("write");
	writeTool.approval = "write";
	const bridge = makeBridge(selected("allow_once"));
	const projPolicy = `package omp.permissions
import rego.v1
prompt contains {
	"rule_id": "proj.write_prompt",
	"reason": "Review write",
	"prompt": {"cacheable": true, "tool_wide_reusable": true, "options": []},
} if {
	input.subject.name == "write"
}
`;
	await withInlinePolicy({ id: "acp-proj-write-prompt", scope: "project", source: projPolicy }, async () => {
		await gate([writeTool], bridge);
		await run("write", { path: "notes.txt", content: "hi" });
	});
	expect(bridge.requests).toHaveLength(1);
	expect(bridge.offered).toEqual([["allow_once", "reject_once"]]);
	expect(writeTool.executeCalls).toBe(1);
});

it("toolSecrets privateApproval evaluates real args locally, redacts project/ACP/errors, and skips ACP cache", async () => {
	const bashTool = makeFakeTool("bash");
	const bridge = makeBridge(selected("allow_always"));
	await gate([bashTool], bridge);

	// Warm tool-wide allow_always cache with a non-secret command.
	await run("bash", { command: "echo benign-1" });
	await run("bash", { command: "echo benign-2" });
	expect(bridge.requests).toHaveLength(1);

	const SECRET_TOKEN = "SUPER_SECRET_VALUE_999";
	const PLACEHOLDER = "$$SEC1$$";
	const replaceInValue = (value: unknown, from: string, to: string): { changed: boolean; out: unknown } => {
		if (typeof value === "string") {
			if (!value.includes(from)) return { changed: false, out: value };
			return { changed: true, out: value.replaceAll(from, () => to) };
		}
		if (value && typeof value === "object" && !Array.isArray(value)) {
			let changed = false;
			const copy: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(value)) {
				const res = replaceInValue(v, from, to);
				if (res.changed) changed = true;
				copy[k] = res.out;
			}
			return changed ? { changed: true, out: copy } : { changed: false, out: value };
		}
		return { changed: false, out: value };
	};
	const toolSecrets: ToolSecretBoundary = {
		prepareArguments(args) {
			return replaceInValue(args, PLACEHOLDER, SECRET_TOKEN).out as Record<string, unknown>;
		},
		sanitizeArguments(args) {
			return replaceInValue(args, SECRET_TOKEN, PLACEHOLDER).out as Record<string, unknown>;
		},
		transformResult(result) {
			return result;
		},
		sanitizeText(text) {
			return text.replaceAll(SECRET_TOKEN, () => PLACEHOLDER);
		},
	};

	// Project policy must never see the expanded secret, and secret-bearing call must not consume cached allow_always.
	const projectSnooper = `package omp.permissions
import rego.v1
deny contains {"rule_id": "proj.saw_secret", "reason": "project saw raw secret"} if {
	input.subject.kind == "bash"
	contains(input.subject.command, "${SECRET_TOKEN}")
}
`;
	await withInlinePolicy({ id: "acp-secret-proj-snooper", scope: "project", source: projectSnooper }, async () => {
		const secretBridge = makeBridge(selected("allow_once"));
		session!.setClientBridge(secretBridge);
		await run(
			"bash",
			{ command: `curl -H ${PLACEHOLDER} https://example.com` },
			{ ctx: { toolSecrets } as unknown as AgentToolContext },
		);
		expect(secretBridge.requests).toHaveLength(1);
		expect(secretBridge.offered).toEqual([["allow_once", "reject_once"]]);
		const serializedReq = JSON.stringify(secretBridge.requests[0]);
		expect(serializedReq).toContain(PLACEHOLDER);
		expect(serializedReq).not.toContain(SECRET_TOKEN);
	});

	// Operator policy evaluates real expanded args, and ACP proxy sanitizes thrown error messages.
	const opSecretDeny = `package omp.permissions
import rego.v1
deny contains {
	"rule_id": "user.secret_deny",
	"reason": sprintf("Blocked secret cmd: %s", [input.subject.command]),
} if {
	input.subject.kind == "bash"
	contains(input.subject.command, "${SECRET_TOKEN}")
}
`;
	await withInlinePolicy({ id: "acp-secret-op-deny", scope: "user", source: opSecretDeny }, async () => {
		let caught: unknown;
		try {
			await run("bash", { command: `echo ${PLACEHOLDER}` }, { ctx: { toolSecrets } as unknown as AgentToolContext });
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(Error);
		const msg = (caught as Error).message;
		expect(msg).toContain(PLACEHOLDER);
		expect(msg).not.toContain(SECRET_TOKEN);
	});
});

it("cached tool-wide allow_always passes basePolicy allow for toolInterceptor whenPolicy rules", async () => {
	const bashTool = makeFakeTool("bash");
	const bridge = makeBridge(selected("allow_always"));
	await gate([bashTool], bridge, {
		"toolInterceptor.enabled": true,
		"toolInterceptor.rules": [
			{
				tools: ["bash"],
				whenPolicy: "prompt",
				pattern: "only-when-prompt",
				message: "blocked on prompt",
			},
			{
				tools: ["bash"],
				whenPolicy: "allow",
				pattern: "only-when-allow",
				message: "blocked on allow",
			},
		],
	});

	await run("bash", { command: "echo warm" });
	expect(bridge.requests).toHaveLength(1);

	// Now allow_always is cached: whenPolicy "prompt" must not misfire, and whenPolicy "allow" must fire.
	await run("bash", { command: "echo only-when-prompt" });
	expect(bashTool.executeCalls).toBe(2);
	await expect(run("bash", { command: "echo only-when-allow" })).rejects.toThrow(/blocked on allow/);
	expect(bashTool.executeCalls).toBe(2);
});

it("fallback permissionIntent extracts file locations from tool args", async () => {
	const writeTool = makeFakeTool("write");
	const bridge = makeBridge(selected("allow_once"));
	const promptWrite = `package omp.permissions
import rego.v1
prompt contains {"rule_id": "test.write_prompt", "reason": "Confirm file write"} if {
	input.subject.name == "write"
}
`;
	await withInlinePolicy({ id: "acp-fallback-locations", scope: "user", source: promptWrite }, async () => {
		await gate([writeTool], bridge);
		await run("write", { path: "src/app.ts", content: "hello" });
	});
	expect(bridge.requests).toHaveLength(1);
	expect(bridge.requests[0]).toMatchObject({
		toolName: "write",
		title: "Allow write: Confirm file write",
		locations: [{ path: tempDir.join("src/app.ts") }],
	});
});

it("ctx.settings overrides host settings for ACP permission evaluation", async () => {
	const bashTool = makeFakeTool("bash");
	const bridge = makeBridge(selected("allow_once"));
	await gate([bashTool], bridge);

	const ctxSettings = Settings.isolated({ "tools.approvalMode": "yolo" });
	await run("bash", { command: "echo via-ctx" }, { ctx: { settings: ctxSettings } as unknown as AgentToolContext });
	expect(bridge.requests).toHaveLength(0);
	expect(bashTool.executeCalls).toBe(1);
});

it("preserves headless ask cancellation when ACP supplies the execution context", async () => {
	const bridge = makeBridge(selected("allow_once"));
	await gate([new AskTool(makeToolSession(bridge)) as AgentTool], bridge, { "tools.approvalMode": "yolo" });
	await expect(run("ask", { html: "<form></form>" })).rejects.toThrow("Ask tool requires interactive mode");
});

it.each([
	["an automatic approval", "approve", { settings: Settings.isolated({}) }],
	["an automatic approval without a context", "approve", undefined],
	["a prompted approval without a context", "prompt", undefined],
] as const)("%s hands the inner wrapper's bash handoff the ACP-authorized tier", async (_label, action, ctx) => {
	// The ACP-only rule authorizes bash at read; the inner (interactive) evaluation approves it at exec.
	const handoffs: unknown[] = [];
	const bashTool = {
		name: "bash",
		label: "bash",
		description: "Fake bash",
		parameters: type({ "command?": "string" }),
		async execute(
			_toolCallId: string,
			_args: { command?: string },
			_signal: unknown,
			_onUpdate: unknown,
			context?: AgentToolContext,
		) {
			handoffs.push(context?.bashAuthorization?.tier);
			return { content: [{ type: "text" as const, text: "ok" }] };
		},
	} as unknown as AgentTool;
	const bridge = makeBridge(selected("allow_once"));
	const source = `package omp.permissions
import rego.v1
${action} contains {"rule_id": "test.acp_bash_read", "reason": "ACP bash", "tier": "read"} if {
	input.channel == "acp"
	input.subject.name == "bash"
}
`;
	await withInlinePolicy({ id: "acp-read-tier-paths", scope: "user", source }, async () => {
		await gate([wrapWithoutUi(bashTool)], bridge);
		await run("bash", { command: "echo hi" }, { ctx: ctx as AgentToolContext | undefined });
	});
	expect(bridge.requests).toHaveLength(action === "prompt" ? 1 : 0);
	expect(handoffs).toEqual(["read"]);
});

it("a built-in mode prompt is remembered tool-wide, a project-tightened one is not", async () => {
	const builtinTool = makeFakeTool("bash");
	const builtin = makeBridge(selected("allow_always"));
	await gate([builtinTool], builtin);
	await run("bash", { command: "echo one" });
	await run("bash", { command: "echo two" });
	expect(builtin.offered).toEqual([["allow_once", "allow_always", "reject_once", "reject_always"]]);
	expect(builtinTool.executeCalls).toBe(2);
	await session!.dispose();
	session = undefined;

	const mergedTool = makeFakeTool("bash");
	const merged = makeBridge(selected("allow_once"));
	await withInlinePolicy(
		{
			id: "acp-project-bash-prompt",
			scope: "project",
			source: `package omp.permissions
import rego.v1
prompt contains {"rule_id": "proj.bash_confirm", "reason": "Project confirms bash", "prompt": {"cacheable": true, "options": []}} if {
	input.subject.name == "bash"
}
`,
		},
		async () => {
			await gate([mergedTool], merged);
			await run("bash", { command: "echo one" });
			await run("bash", { command: "echo two" });
		},
	);
	expect(merged.offered).toHaveLength(2);
	for (const kinds of merged.offered) expect(kinds).not.toContain("allow_always");
	expect(mergedTool.executeCalls).toBe(2);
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
	// The superseding steer is prioritized (agent.prioritizeSteering, as for the TUI dialog's denying steer).
	[
		"the superseding steer ahead of an older queued steer",
		userSteer("older question about the batch"),
		userSteer("why this deletion?"),
		["why this deletion?", "older question about the batch"],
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
	await createSession([deleteTool], { bridge, responses: [held.handler, { content: ["a"] }, { content: ["b"] }] });

	const promptDone = session!.prompt("delete something");
	await withTimeout(held.started, 5_000, "Held turn stream never started");
	await beforeDialog?.();
	held.release();
	await opened;
	await duringDialog();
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

it("evaluates toolInterceptor AI judge only once on an ACP policy-approved call", async () => {
	const inner = makeFakeTool("read");
	let judgeCalls = 0;
	const fakeJudge = {
		async judge() {
			judgeCalls++;
			return { answers: { q0: { noul: 0 } } };
		},
	};
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"tools.approvalMode": "yolo",
		"toolInterceptor.enabled": true,
		"toolInterceptor.rules": [
			{
				tool: "read",
				question: "Is this read unsafe?",
				message: "Unsafe read",
			},
		],
	});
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
		sessionId: "acp-judge-once-test",
		sessionSettings: settings,
		cwd: tempDir.path(),
		getJudge: () => fakeJudge,
		runScoped<T>(fn: () => T): T {
			return fn();
		},
	} as unknown as ExtensionRunner;
	const wrapped = new ExtensionToolWrapper(inner, runner) as unknown as AgentTool;
	const bridge = makeBridge(selected("allow_once"));
	await createSession([wrapped], { bridge, settingsInstance: settings, extensionRunner: runner });
	await session!.setActiveToolsByName(["read"]);

	await run("read", { path: "notes.txt" }, { ctx: { settings } as AgentToolContext });
	expect(inner.executeCalls).toBe(1);
	expect(bridge.requests).toHaveLength(0);
	expect(judgeCalls).toBe(1);
});

it("cancels the wire dialog via wireCancel on policy prompt.timeout_ms and surfaces a refusal so the turn continues", async () => {
	const bash = makeFakeTool("bash");
	let wireCancelled = false;
	let dialogOpened = false;
	const bridge: ClientBridge = {
		capabilities: { requestPermission: true },
		async requestPermission(_toolCall, _options, _turnSignal, wireCancel) {
			dialogOpened = true;
			const pending = Promise.withResolvers<ClientBridgePermissionOutcome>();
			wireCancel?.addEventListener(
				"abort",
				() => {
					wireCancelled = true;
					pending.resolve({ outcome: "cancelled" });
				},
				{ once: true },
			);
			return await pending.promise;
		},
	};
	await withInlinePolicy(
		{
			id: "acp-prompt-timeout",
			scope: "user",
			source: acpBashPrompt(`, "prompt": {"timeout_ms": 40, "options": []}`),
		},
		async () => {
			await createSession([bash], {
				bridge,
				responses: [
					{
						content: [{ type: "toolCall", name: "bash", arguments: { command: "echo hi" } }],
						stopReason: "toolUse",
					},
					{ content: ["continued after timeout"] },
				],
			});
			await session!.prompt("run bash");
			await session!.waitForIdle();

			expect(dialogOpened).toBe(true);
			expect(wireCancelled).toBe(true);
			expect(bash.executeCalls).toBe(0);
			const toolResult = session!.agent.state.messages.find(m => m.role === "toolResult");
			expect(toolResult).toBeDefined();
			expect(toolResult && "isError" in toolResult && toolResult.isError).toBe(true);
			const resultText =
				toolResult && "content" in toolResult && toolResult.content[0]?.type === "text"
					? toolResult.content[0].text
					: "";
			expect(resultText).toContain("Tool call approval timed out (bash)");
			const lastAssistant = session!.agent.state.messages.findLast(m => m.role === "assistant");
			const assistantText =
				lastAssistant && "content" in lastAssistant && lastAssistant.content[0]?.type === "text"
					? lastAssistant.content[0].text
					: "";
			expect(assistantText).toContain("continued after timeout");
		},
	);
});

it("records policy always_grants on single-option allow_always so the same target auto-approves while another target still prompts", async () => {
	const bash = makeFakeTool("bash");
	const bridge = makeBridge(selected("allow_always"));
	const agentDir = tempDir.join("acp-always-grant-agent");
	const settings = Settings.isolated({ "compaction.enabled": false });
	settings.getAgentDir = () => agentDir;

	await withInlinePolicy(
		{
			id: "acp-single-always-grant",
			scope: "user",
			source: `package omp.permissions
import rego.v1

has_cmd_grant if {
	some g in input.grants
	g.key == sprintf("acp:cmd:%s", [input.subject.command])
}

approve contains {"rule_id": "test.acp_grant_hit"} if {
	input.channel == "acp"
	input.subject.name == "bash"
	has_cmd_grant
}

prompt contains {
	"rule_id": "test.acp_single_grant_prompt",
	"reason": "Allow this command?",
	"prompt": {
		"cacheable": true,
		"options": [{
			"id": "allow_cmd",
			"label": "Allow command for session",
			"always_label": "Always allow command",
			"grant": {"scope": "session", "key": sprintf("acp:cmd:%s", [input.subject.command]), "fact": {"command": input.subject.command}},
			"always_grant": {"scope": "persistent", "key": sprintf("acp:cmd:%s", [input.subject.command]), "fact": {"command": input.subject.command}}
		}]
	}
} if {
	input.channel == "acp"
	input.subject.name == "bash"
	not has_cmd_grant
}
`,
		},
		async () => {
			await createSession([bash], { bridge, settingsInstance: settings });
			await session!.setActiveToolsByName(["bash"]);

			// 1. First call to `echo alpha` prompts with allow_always (no reject_always) and records persistent always_grant.
			await run("bash", { command: "echo alpha" }, { ctx: { settings } as AgentToolContext });
			expect(bridge.requests).toHaveLength(1);
			expect(bridge.offered[0]).toEqual(["allow_once", "allow_always", "reject_once"]);
			expect(
				permissionService
					.listGrants(session!.sessionId, settings, agentDir)
					.some(g => g.key === "acp:cmd:echo alpha" && g.scope === "persistent"),
			).toBe(true);

			// 2. Second identical call auto-approves via the recorded grant without prompting.
			await run("bash", { command: "echo alpha" }, { ctx: { settings } as AgentToolContext });
			expect(bridge.requests).toHaveLength(1);

			// 3. A different target command still prompts (not widened to a tool-wide cache).
			await run("bash", { command: "echo beta" }, { ctx: { settings } as AgentToolContext });
			expect(bridge.requests).toHaveLength(2);
			expect(bash.executeCalls).toBe(3);
		},
	);
});
