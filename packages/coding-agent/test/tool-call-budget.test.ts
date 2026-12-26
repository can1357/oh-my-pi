import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import {
	type Api,
	type AssistantMessage,
	clearCustomApis,
	type Model,
	type ModelSpec,
	registerCustomApi,
} from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { runCli } from "@oh-my-pi/pi-coding-agent/cli";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import { createToolCommandHandler } from "@oh-my-pi/pi-coding-agent/exec/tool-command-host";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { EVAL_MCP_BRIDGE_NAME } from "@oh-my-pi/pi-coding-agent/mcp/eval-namespaces";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { RpcPromptResults } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgSessionMaxToolCalls } from "@oh-my-pi/pi-coding-agent/session/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	countRecordedToolCalls,
	TOOL_CALL_BUDGET_MESSAGE_TYPE,
	TOOL_CALL_BUDGET_NOTICE_SOURCE,
	ToolCallBudget,
	ToolCallBudgetError,
} from "@oh-my-pi/pi-coding-agent/session/tool-call-budget";
import { cfgTaskMaxToolCalls } from "@oh-my-pi/pi-coding-agent/task/settings";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import type { ToolCommandState } from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Type } from "@sinclair/typebox";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { rejectionOf } from "./helpers/rejection";

const budgetModelSpec = {
	id: "tool-budget-model",
	name: "Tool Budget Model",
	reasoning: false,
	input: ["text" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 4096,
	maxTokens: 1024,
};

function createBudgetModel(api: string): Model<Api> {
	return buildModel({
		...budgetModelSpec,
		api,
		provider: "llama.cpp",
		baseUrl: "http://127.0.0.1:8080/v1",
	} as ModelSpec<Api>) as Model<Api>;
}

function toolCallResponse(
	calls: Array<{ id: string; name: string; arguments?: Record<string, unknown> }>,
): AssistantMessage {
	const message = createAssistantMessage("");
	message.content = calls.map(call => ({
		type: "toolCall" as const,
		id: call.id,
		name: call.name,
		arguments: call.arguments ?? {},
	}));
	message.stopReason = "toolUse";
	return message;
}

function streamOf(message: AssistantMessage): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		stream.push({ type: "start", partial: message });
		for (let i = 0; i < message.content.length; i++) {
			const block = message.content[i];
			if (block?.type === "toolCall") {
				stream.push({ type: "toolcall_end", contentIndex: i, toolCall: block, partial: message });
			}
		}
		stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message });
	});
	return stream;
}

const PROBE_PARAMS = Type.Object({ n: Type.Optional(Type.Number()) });

function makeProbeTool(name: string, onRun: (args: Record<string, unknown>) => void, extra: Partial<Tool> = {}): Tool {
	return {
		name,
		label: name,
		description: `Probe tool ${name}`,
		parameters: PROBE_PARAMS,
		execute: async (_id, params) => {
			const record = (params ?? {}) as Record<string, unknown>;
			onRun(record);
			return { content: [{ type: "text", text: `${name}:${String(record.n ?? 0)}` }], details: {} };
		},
		...extra,
	} as Tool;
}

function makeCustomProbeTool(
	name: string,
	onRun: (args: Record<string, unknown>) => void,
): CustomTool<typeof PROBE_PARAMS> {
	return {
		name,
		label: name,
		description: `Probe tool ${name}`,
		parameters: PROBE_PARAMS,
		execute: async (_id, params) => {
			const record = (params ?? {}) as Record<string, unknown>;
			onRun(record);
			return { content: [{ type: "text", text: `${name}:${String(record.n ?? 0)}` }], details: {} };
		},
	};
}

afterEach(() => {
	clearOmpExtensionCliRoots();
});

describe("ToolCallBudget", () => {
	it("admits calls up to session.maxToolCalls, refuses at cap, and honors dynamic cap updates", () => {
		const settings = Settings.isolated({ "session.maxToolCalls": 2 });
		const budget = new ToolCallBudget(settings, 0);

		expect(budget.admit()).toBeUndefined();
		expect(budget.admit()).toBeUndefined();
		expect(budget.used).toBe(2);

		const refusal = budget.admit();
		expect(refusal?.used).toBe(2);
		expect(refusal?.cap).toBe(2);
		expect(refusal?.source).toBe("session");
		expect(refusal?.message).toContain("Tool-call budget reached");
		expect(budget.used).toBe(2);

		cfgSessionMaxToolCalls.override(settings, 4);
		expect(budget.check()).toBeUndefined();
		expect(budget.admit()).toBeUndefined();
		expect(budget.used).toBe(3);
	});

	it("applies task.maxToolCalls to subagents only and enforces the stricter of session/task caps", () => {
		const defaultSettings = Settings.isolated({});
		const mainBudget = new ToolCallBudget(defaultSettings, 0, { isSubagent: false });
		const subBudget = new ToolCallBudget(defaultSettings, 0, { isSubagent: true });
		expect(mainBudget.capped).toBe(false);
		expect(subBudget.cap).toBe(300);

		const stricterTask = Settings.isolated({ "session.maxToolCalls": 20, "task.maxToolCalls": 5 });
		const subTaskWins = new ToolCallBudget(stricterTask, 5, { isSubagent: true });
		expect(subTaskWins.check()?.source).toBe("task");
		expect(subTaskWins.check()?.cap).toBe(5);

		const stricterSession = Settings.isolated({ "session.maxToolCalls": 4, "task.maxToolCalls": 10 });
		const subSessionWins = new ToolCallBudget(stricterSession, 4, { isSubagent: true });
		expect(subSessionWins.check()?.source).toBe("session");
		expect(subSessionWins.check()?.cap).toBe(4);

		const disabledTask = Settings.isolated({ "task.maxToolCalls": 0 });
		const subUncapped = new ToolCallBudget(disabledTask, 500, { isSubagent: true });
		expect(subUncapped.capped).toBe(false);
		expect(subUncapped.check()).toBeUndefined();
	});

	it("reconstructs recorded tool calls across direct, chained bash, eval bridged, synthetic, and budget-refused entries", () => {
		const sessionManager = SessionManager.inMemory("/tmp/test");
		const now = Date.now();
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "c1",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: now,
		});
		// Synthetic aborted result must not count.
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "c2",
			toolName: "read",
			content: [{ type: "text", text: "aborted" }],
			details: { __synthetic: true },
			isError: true,
			timestamp: now,
		});
		// Budget-refused error result must not count.
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "c3",
			toolName: "read",
			content: [{ type: "text", text: "Tool-call budget reached: this session used 2 of its 2 tool-call cap" }],
			isError: true,
			timestamp: now,
		});
		// Bash with 3 execute dispatches (1 covered by bash, 1 extra executed, 1 budgetBlocked) + 1 help => +2 total.
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "c4",
			toolName: "bash",
			content: [{ type: "text", text: "ok" }],
			details: {
				toolCommands: [
					{ tool: "github", mode: "help", exitCode: 0 },
					{ tool: "github", mode: "execute", exitCode: 0 },
					{ tool: "github", mode: "execute", exitCode: 0 },
					{ tool: "github", mode: "execute", exitCode: 1, budgetBlocked: true },
				],
			},
			isError: false,
			timestamp: now,
		});
		// Eval with 4 bridged calls => 1 (eval) + 4 (bridged) = 5 total.
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "c5",
			toolName: "eval",
			content: [{ type: "text", text: "done" }],
			details: {
				cells: [{ index: 0, code: "", output: "", status: "complete", bridgedToolCalls: 4 }],
			},
			isError: false,
			timestamp: now,
		});

		expect(countRecordedToolCalls(sessionManager.getEntries())).toBe(1 + 2 + 5);

		// A persisted partial-state exhaustion entry acts as an authoritative lower bound.
		sessionManager.appendCustomMessageEntry(
			TOOL_CALL_BUDGET_MESSAGE_TYPE,
			"Tool-call budget reached",
			true,
			{ used: 12, cap: 12, source: "session" },
			"agent",
			now,
			true,
		);
		expect(countRecordedToolCalls(sessionManager.getEntries())).toBe(12);
	});

	it("excludes inherited parent transcript entries on a cost-reset /tan fork", async () => {
		using dir = TempDir.createSync("omp-tool-budget-tan-");
		const parent = SessionManager.create(dir.path(), dir.path());
		const now = Date.now();
		parent.appendMessage({ role: "user", content: "parent work", timestamp: now });
		parent.appendMessage(createAssistantMessage("parent reply"));
		for (let i = 0; i < 4; i++) {
			parent.appendMessage({
				role: "toolResult",
				toolCallId: `p${i}`,
				toolName: "read",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: now,
			});
		}
		parent.appendCustomMessageEntry(
			TOOL_CALL_BUDGET_MESSAGE_TYPE,
			"Tool-call budget reached",
			true,
			{ used: 4, cap: 4, source: "session" },
			"agent",
			now,
			true,
		);
		await parent.flush();
		const parentFile = parent.getSessionFile()!;

		const tanClone = await SessionManager.forkFrom(parentFile, dir.path(), dir.path(), undefined, {
			resetInheritedCost: true,
			trigger: "tan",
		});
		expect(tanClone).toBeDefined();
		expect(countRecordedToolCalls(tanClone!.getEntries(), tanClone!.getHeader()?.inheritedThroughEntryId)).toBe(0);

		tanClone!.appendMessage({
			role: "toolResult",
			toolCallId: "child1",
			toolName: "read",
			content: [{ type: "text", text: "ok" }],
			isError: false,
			timestamp: now + 1,
		});
		expect(countRecordedToolCalls(tanClone!.getEntries(), tanClone!.getHeader()?.inheritedThroughEntryId)).toBe(1);
		await tanClone!.close();
		await parent.close();
	});
});

describe("session.maxToolCalls / task.maxToolCalls settings and --max-tool-calls CLI", () => {
	it("reject invalid configured values", () => {
		for (const value of [-1, 0, 1.5, Number.NaN, "10"]) {
			expect(() => Settings.isolated({ "session.maxToolCalls": value })).toThrow("Invalid session.maxToolCalls");
		}
		for (const value of [-1, 1.5, Number.NaN, "10"]) {
			expect(() => Settings.isolated({ "task.maxToolCalls": value })).toThrow("Invalid task.maxToolCalls");
		}
		expect(cfgTaskMaxToolCalls.get(Settings.isolated({ "task.maxToolCalls": 0 }))).toBe(0);
	});

	it("parses positive integers for --max-tool-calls and rejects non-positive or non-integer values", () => {
		const parsed = parseArgs(["--max-tool-calls", "150", "--print", "hello"]);
		expect(parsed.maxToolCalls).toBe(150);

		for (const value of ["-1", "0", "1.5", "1e2", "Infinity", "NaN", "abc", ""]) {
			expect(() => parseArgs(["--max-tool-calls", value])).toThrow("Invalid --max-tool-calls value");
		}
	});

	it("reports an invalid --max-tool-calls value as CLI exit status 2", async () => {
		const previousExitCode = process.exitCode;
		let observedExitCode: string | number | null | undefined;
		const captured: string[] = [];
		vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
			captured.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
			return true;
		});
		try {
			await runCli(["--max-tool-calls", "0", "--print", "hello"]);
			observedExitCode = process.exitCode;
		} finally {
			vi.restoreAllMocks();
			process.exitCode = previousExitCode ?? 0;
		}
		expect(observedExitCode).toBe(2);
		expect(captured.join("")).toContain("Invalid --max-tool-calls value");
	});

	it("overrides session.maxToolCalls from --max-tool-calls in runRootCommand", async () => {
		using tempDir = TempDir.createSync("omp-tool-budget-cli-");
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		const settings = Settings.isolated({
			"marketplace.autoUpdate": "off",
			"session.maxToolCalls": 10,
		});
		const argv = ["--max-tool-calls", "25", "--print", "hello"];
		const parsed = parseArgs(argv);
		parsed.noExtensions = true;
		parsed.noSkills = true;
		parsed.noRules = true;
		parsed.noTools = true;
		parsed.noLsp = true;
		parsed.sessionDir = tempDir.path();
		let sessionSettings: Settings | undefined;
		try {
			await runRootCommand(parsed, argv, {
				discoverAuthStorage: async () => authStorage,
				settings,
				createAgentSession: async options => {
					sessionSettings = options?.settings;
					throw new Error("stop after session options");
				},
			});
		} catch (error) {
			if (!(error instanceof Error) || error.message !== "stop after session options") throw error;
		} finally {
			authStorage.close();
		}
		expect(sessionSettings && cfgSessionMaxToolCalls.get(sessionSettings)).toBe(25);
	});
});

describe("tool-call budget in bridges and chained bash tool commands", () => {
	it("counts eval-bridged session tool and MCP namespace calls and throws ToolCallBudgetError at cap", async () => {
		const settings = Settings.isolated({ "session.maxToolCalls": 2 });
		const budget = new ToolCallBudget(settings, 0);
		const runs: string[] = [];
		const readProbe = makeProbeTool("probe_read", args => runs.push(`read:${args.n ?? 0}`));
		const mcpProbe = makeProbeTool("mcp_demo_search", args => runs.push(`mcp:${args.n ?? 0}`), {
			mcpServerName: "demo",
			mcpToolName: "search",
		} as Partial<Tool>);
		const toolRegistry = new Map<string, Tool>([
			[readProbe.name, readProbe],
			[mcpProbe.name, mcpProbe],
		]);
		const session = {
			cwd: "/tmp/test",
			hasUI: false,
			settings,
			toolCallBudget: budget,
			toolRegistry,
			getToolByName: (name: string) => toolRegistry.get(name),
			isToolActive: () => true,
		} as unknown as ToolSession;

		await callSessionTool("probe_read", { n: 1 }, { session, parentToolCallId: "eval-1" });
		await callSessionTool(
			EVAL_MCP_BRIDGE_NAME,
			{ tool: "mcp_demo_search", label: "demo.search", args: { n: 2 } },
			{ session, parentToolCallId: "eval-1" },
		);

		const refused = await rejectionOf(
			callSessionTool("probe_read", { n: 3 }, { session, parentToolCallId: "eval-1" }),
		);
		expect(refused).toBeInstanceOf(ToolCallBudgetError);
		expect(runs).toEqual(["read:1", "mcp:2"]);
		expect(budget.used).toBe(2);
		expect(budget.takeBridgedCalls("eval-1")).toBe(2);
	});

	it("allows one mounted bash tool command under cap 1 and blocks additional chained executions past cap", async () => {
		const settings = Settings.isolated({ "session.maxToolCalls": 2 });
		const budget = new ToolCallBudget(settings, 0);
		// Enclosing bash tool call took slot 1.
		expect(budget.admit()).toBeUndefined();

		const runs: number[] = [];
		const tool = makeProbeTool("demo_cmd", args => runs.push(Number(args.n ?? 0)));
		const toolCommands: ToolCommandState = {
			tools: new Map([[tool.name, tool]]),
			mountedNames: new Set([tool.name]),
			builtInNames: new Set(["bash"]),
			isActive: () => false,
		};
		const session = {
			cwd: "/tmp/test",
			hasUI: false,
			settings,
			toolCallBudget: budget,
			toolCommands,
		} as unknown as ToolSession;

		const dispatches: Array<{ mode: string; exitCode: number; budgetBlocked?: true }> = [];
		const handle = createToolCommandHandler({
			session,
			toolCallId: "bash-1",
			onDispatch: d => dispatches.push({ mode: d.mode, exitCode: d.exitCode, budgetBlocked: d.budgetBlocked }),
		});

		// --help never consumes an execution slot.
		const helpRes = await handle({ name: "demo_cmd", argv: ["--help"], cwd: "/tmp/test", stdin: "" });
		expect(helpRes.exitCode).toBe(0);
		// First executed command is covered by the enclosing bash slot.
		const first = await handle({ name: "demo_cmd", argv: ["--n", "1"], cwd: "/tmp/test", stdin: "" });
		expect(first.exitCode).toBe(0);
		// Second executed command consumes slot 2.
		const second = await handle({ name: "demo_cmd", argv: ["--n", "2"], cwd: "/tmp/test", stdin: "" });
		expect(second.exitCode).toBe(0);
		// Third executed command exceeds cap 2 and is blocked without running.
		const third = await handle({ name: "demo_cmd", argv: ["--n", "3"], cwd: "/tmp/test", stdin: "" });
		expect(third.exitCode).toBe(1);
		expect(third.stderr).toContain("Tool-call budget reached");

		expect(runs).toEqual([1, 2]);
		expect(budget.used).toBe(2);
		expect(dispatches.map(d => d.budgetBlocked)).toEqual([undefined, undefined, undefined, true]);
	});
});

describe("tool-call budget in a running session", () => {
	const sessions: AgentSession[] = [];
	const tempDirs: TempDir[] = [];
	const authStorages: AuthStorage[] = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		clearCustomApis();
		for (const session of sessions.splice(0)) await session.dispose();
		for (const storage of authStorages.splice(0)) storage.close();
		for (const dir of tempDirs.splice(0)) dir.removeSync();
	});

	const api = "test-tool-call-budget";

	function scriptedProvider(...responses: AssistantMessage[]): () => number {
		let calls = 0;
		registerCustomApi(api, () => streamOf(responses[Math.min(calls++, responses.length - 1)]));
		return () => calls;
	}

	function sessionDirectory(): TempDir {
		const dir = TempDir.createSync("omp-tool-budget-session-");
		tempDirs.push(dir);
		return dir;
	}

	async function prompt(session: AgentSession, text = "go") {
		await session.prompt(text);
		await session.waitForIdle();
	}

	async function createSession(
		values: Record<string, unknown>,
		extra: Partial<CreateAgentSessionOptions> = {},
	): Promise<AgentSession> {
		const tempDir = sessionDirectory();
		const authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorages.push(authStorage);
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
			settings: Settings.isolated({ "compaction.enabled": false, ...values }),
			model: createBudgetModel(api),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			...extra,
		});
		sessions.push(session);
		return session;
	}

	function budgetNotices(session: AgentSession): Extract<AgentSessionEvent, { type: "notice" }>[] {
		const notices: Extract<AgentSessionEvent, { type: "notice" }>[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.source === TOOL_CALL_BUDGET_NOTICE_SOURCE) notices.push(event);
		});
		return notices;
	}

	it("stops the turn once cumulative tool calls reach session.maxToolCalls and persists a partial-state entry", async () => {
		const executed: number[] = [];
		const provider = scriptedProvider(
			toolCallResponse([{ id: "c1", name: "probe", arguments: { n: 1 } }]),
			toolCallResponse([{ id: "c2", name: "probe", arguments: { n: 2 } }]),
			createAssistantMessage("Should never run"),
		);
		const session = await createSession(
			{ "session.maxToolCalls": 2 },
			{ toolNames: ["probe"], customTools: [makeCustomProbeTool("probe", args => executed.push(Number(args.n)))] },
		);
		const notices = budgetNotices(session);

		await prompt(session);

		expect(executed).toEqual([1, 2]);
		expect(provider()).toBe(2);
		expect(session.toolCallBudget.used).toBe(2);
		expect(session.toolCallBudgetRefusal).toMatchObject({ used: 2, cap: 2, source: "session" });
		expect(notices.map(n => n.level)).toEqual(["error"]);

		const partialEntries = session.sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom_message" && entry.customType === TOOL_CALL_BUDGET_MESSAGE_TYPE);
		expect(partialEntries).toHaveLength(1);
		expect(partialEntries[0]?.type === "custom_message" && partialEntries[0].excludeFromContext).toBe(true);
		expect(partialEntries[0]?.type === "custom_message" && partialEntries[0].display).toBe(true);
	});

	it("caps batched tool calls in one turn without executing calls past the budget", async () => {
		const executed: number[] = [];
		const provider = scriptedProvider(
			toolCallResponse([
				{ id: "b1", name: "probe", arguments: { n: 1 } },
				{ id: "b2", name: "probe", arguments: { n: 2 } },
				{ id: "b3", name: "probe", arguments: { n: 3 } },
				{ id: "b4", name: "probe", arguments: { n: 4 } },
			]),
			createAssistantMessage("Should never run"),
		);
		const session = await createSession(
			{ "session.maxToolCalls": 2 },
			{ toolNames: ["probe"], customTools: [makeCustomProbeTool("probe", args => executed.push(Number(args.n)))] },
		);
		const notices = budgetNotices(session);

		await prompt(session);

		expect(executed).toEqual([1, 2]);
		expect(provider()).toBe(1);
		expect(session.toolCallBudget.used).toBe(2);
		expect(notices).toHaveLength(1);
		const toolResults = session.sessionManager
			.getEntries()
			.filter(entry => entry.type === "message" && entry.message.role === "toolResult");
		expect(toolResults).toHaveLength(4);
		// Blocked calls produce error results carrying the budget message and are skipped on resume recount.
		expect(countRecordedToolCalls(session.sessionManager.getEntries())).toBe(2);
	});

	it("counts bridged calls inside a live JS eval tool and persists bridgedToolCalls for resume", async () => {
		const executed: number[] = [];
		const code = `
			for (const n of [1, 2, 3, 4]) {
				await tool.probe({ n });
			}
		`;
		const provider = scriptedProvider(
			toolCallResponse([{ id: "e1", name: "eval", arguments: { language: "js", code } }]),
			createAssistantMessage("Should never run"),
		);
		const session = await createSession(
			{ "session.maxToolCalls": 3 },
			{
				toolNames: ["eval", "probe"],
				customTools: [makeCustomProbeTool("probe", args => executed.push(Number(args.n)))],
			},
		);

		await prompt(session);

		// 1 eval call + 2 bridged probe calls = 3 (cap); the 3rd bridged call throws ToolCallBudgetError.
		expect(executed).toEqual([1, 2]);
		expect(provider()).toBe(1);
		expect(session.toolCallBudget.used).toBe(3);
		expect(session.toolCallBudgetRefusal).toMatchObject({ used: 3, cap: 3, source: "session" });
		expect(countRecordedToolCalls(session.sessionManager.getEntries())).toBe(3);
	});

	it("hands prompts back unsent once capped and resumes cleanly after raising session.maxToolCalls", async () => {
		const executed: number[] = [];
		const provider = scriptedProvider(
			toolCallResponse([{ id: "c1", name: "probe", arguments: { n: 1 } }]),
			createAssistantMessage("Resumed answer"),
		);
		const session = await createSession(
			{ "session.maxToolCalls": 1 },
			{ toolNames: ["probe"], customTools: [makeCustomProbeTool("probe", args => executed.push(Number(args.n)))] },
		);
		const dropped: { text: string; reason?: string }[] = [];
		session.setPromptDropped(p => dropped.push({ text: p.text, reason: p.reason }));

		await prompt(session, "first");
		expect(provider()).toBe(1);

		await prompt(session, "blocked follow-up");
		expect(provider()).toBe(1);
		expect(dropped).toEqual([{ text: "blocked follow-up", reason: session.toolCallBudgetRefusal?.message }]);
		// Pre-prompt refusal does not duplicate the persisted partial-state record.
		const partialEntries = session.sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom_message" && entry.customType === TOOL_CALL_BUDGET_MESSAGE_TYPE);
		expect(partialEntries).toHaveLength(1);

		cfgSessionMaxToolCalls.override(session.settings, 5);
		await prompt(session, "after raising cap");
		expect(provider()).toBe(2);
		expect(session.getLastAssistantMessage()?.content).toEqual([{ type: "text", text: "Resumed answer" }]);
	});

	it("enforces task.maxToolCalls on subagent sessions while leaving top-level sessions uncapped", async () => {
		const executed: number[] = [];
		const provider = scriptedProvider(
			toolCallResponse([{ id: "s1", name: "probe", arguments: { n: 1 } }]),
			toolCallResponse([{ id: "s2", name: "probe", arguments: { n: 2 } }]),
			createAssistantMessage("Done"),
		);
		const subSession = await createSession(
			{ "task.maxToolCalls": 1 },
			{
				taskDepth: 1,
				parentTaskPrefix: "worker-1",
				toolNames: ["probe"],
				customTools: [makeCustomProbeTool("probe", args => executed.push(Number(args.n)))],
			},
		);

		await prompt(subSession, "worker task");

		expect(executed).toEqual([1]);
		expect(provider()).toBe(1);
		expect(subSession.toolCallBudgetRefusal).toMatchObject({ used: 1, cap: 1, source: "task" });
		expect(subSession.toolCallBudgetRefusal?.message).toContain("task.maxToolCalls");
	});

	it("starts a /tan clone with a fresh budget even when the parent history exceeds task.maxToolCalls", async () => {
		const executed: number[] = [];
		const provider = scriptedProvider(
			toolCallResponse([{ id: "t1", name: "probe", arguments: { n: 1 } }]),
			createAssistantMessage("Tan done"),
		);
		const tempDir = sessionDirectory();
		const parent = SessionManager.create(tempDir.path(), tempDir.path());
		const now = Date.now();
		parent.appendMessage({ role: "user", content: "long parent", timestamp: now });
		parent.appendMessage(createAssistantMessage("parent reply"));
		for (let i = 0; i < 3; i++) {
			parent.appendMessage({
				role: "toolResult",
				toolCallId: `parent-${i}`,
				toolName: "probe",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: now,
			});
		}
		parent.appendCustomMessageEntry(
			TOOL_CALL_BUDGET_MESSAGE_TYPE,
			"Tool-call budget reached",
			true,
			{ used: 3, cap: 3, source: "session" },
			"agent",
			now,
			true,
		);
		await parent.flush();
		const tanManager = await SessionManager.forkFrom(
			parent.getSessionFile()!,
			tempDir.path(),
			tempDir.path(),
			undefined,
			{
				resetInheritedCost: true,
				trigger: "tan",
			},
		);
		await parent.close();

		const tanSession = await createSession(
			{ "task.maxToolCalls": 2 },
			{
				sessionManager: tanManager!,
				taskDepth: 1,
				parentTaskPrefix: "tan-1",
				toolNames: ["probe"],
				customTools: [makeCustomProbeTool("probe", args => executed.push(Number(args.n)))],
			},
		);

		expect(tanSession.toolCallBudget.used).toBe(0);
		await prompt(tanSession, "tangent task");
		expect(executed).toEqual([1]);
		expect(provider()).toBe(2);
		expect(tanSession.toolCallBudget.used).toBe(1);
		expect(tanSession.toolCallBudgetRefusal).toBeUndefined();
	});

	it("counts extension-blocked tool calls identically live and on resume recount", async () => {
		const tempDir = sessionDirectory();
		const extPath = path.join(tempDir.path(), "block-probe.js");
		await Bun.write(
			extPath,
			`export default function (pi) {
				pi.on("tool_call", async event => {
					if (event.toolName === "probe") return { block: true, reason: "blocked by policy" };
				});
			}\n`,
		);
		const executed: number[] = [];
		const provider = scriptedProvider(
			toolCallResponse([{ id: "ext1", name: "probe", arguments: { n: 1 } }]),
			toolCallResponse([{ id: "ext2", name: "probe", arguments: { n: 2 } }]),
			createAssistantMessage("Should never run"),
		);
		const session = await createSession(
			{ "session.maxToolCalls": 1 },
			{
				additionalExtensionPaths: [extPath],
				toolNames: ["probe"],
				customTools: [makeCustomProbeTool("probe", args => executed.push(Number(args.n)))],
			},
		);
		await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });

		await prompt(session, "loop on blocked call");

		expect(executed).toEqual([]);
		expect(provider()).toBe(1);
		expect(session.toolCallBudget.used).toBe(1);
		expect(countRecordedToolCalls(session.sessionManager.getEntries())).toBe(1);
		expect(session.toolCallBudgetRefusal).toMatchObject({ used: 1, cap: 1, source: "session" });
	});

	it("counts invalid-argument tool calls that bypass beforeToolCall and applies a cap enabled mid-session", async () => {
		const provider = scriptedProvider(
			toolCallResponse([{ id: "bad1", name: "probe", arguments: { n: "not-a-number" as unknown as number } }]),
			createAssistantMessage("After invalid"),
			createAssistantMessage("Should never run"),
		);
		const session = await createSession(
			{},
			{
				toolNames: ["probe"],
				customTools: [makeCustomProbeTool("probe", () => {})],
			},
		);

		await prompt(session, "first");
		expect(provider()).toBe(2);
		expect(session.toolCallBudget.used).toBe(1);

		cfgSessionMaxToolCalls.override(session.settings, 1);
		await prompt(session, "second");
		expect(provider()).toBe(2);
		expect(session.toolCallBudgetRefusal).toMatchObject({ used: 1, cap: 1, source: "session" });
	});

	it("keeps spent budget on fork, resets on newSession, and reseeds from saved history on switchSession", async () => {
		const executed: number[] = [];
		const provider = scriptedProvider(
			toolCallResponse([{ id: "c1", name: "probe", arguments: { n: 1 } }]),
			createAssistantMessage("After reset"),
		);
		const tempDir = sessionDirectory();
		const session = await createSession(
			{ "session.maxToolCalls": 1 },
			{
				sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
				toolNames: ["probe"],
				customTools: [makeCustomProbeTool("probe", args => executed.push(Number(args.n)))],
			},
		);
		session.modelRegistry.registerProvider("llama.cpp", {
			api,
			baseUrl: "http://127.0.0.1:8080/v1",
			apiKey: "test-key",
			models: [budgetModelSpec],
		});

		await prompt(session, "first");
		const savedFile = session.sessionManager.getSessionFile();
		expect(provider()).toBe(1);

		const firstMessage = session.sessionManager.getEntries().find(entry => entry.type === "message");
		expect(firstMessage && (await session.fork(firstMessage.id))).toBe(true);
		await prompt(session, "after fork");
		expect(provider()).toBe(1);

		expect(await session.newSession()).toBe(true);
		expect(session.toolCallBudget.used).toBe(0);
		await prompt(session, "new session work");
		expect(provider()).toBe(2);

		expect(savedFile && (await session.switchSession(savedFile))).toBe(true);
		expect(session.toolCallBudget.used).toBe(1);
		await prompt(session, "switched back");
		expect(provider()).toBe(2);
	});

	describe("print and RPC modes", () => {
		function captureOutput(): { stdout: string[]; stderr: string[] } {
			const stdout: string[] = [];
			const stderr: string[] = [];
			vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
				stdout.push(String(args[0]));
				const cb = args[args.length - 1];
				if (typeof cb === "function") (cb as (err?: Error | null) => void)(null);
				return true;
			});
			vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
				stderr.push(String(chunk));
				return true;
			});
			return { stdout, stderr };
		}

		it.each(["text", "json"] as const)("exits 1 and reports tool-call budget stop in %s print mode", async mode => {
			scriptedProvider(toolCallResponse([{ id: "p1", name: "probe", arguments: { n: 1 } }]));
			const session = await createSession(
				{ "session.maxToolCalls": 1 },
				{ toolNames: ["probe"], customTools: [makeCustomProbeTool("probe", () => {})] },
			);
			const output = captureOutput();

			expect(await runPrintMode(session, { mode, initialMessage: "go" })).toBe(1);
			if (mode === "text") {
				expect(output.stderr.join("")).toContain("Tool-call budget reached");
				expect(output.stdout.join("")).toBe("");
			} else {
				const notices = output.stdout
					.join("")
					.split("\n")
					.filter(line => line.startsWith("{"))
					.map(line => JSON.parse(line) as { type: string; source?: string; level?: string; message?: string })
					.filter(event => event.type === "notice" && event.source === TOOL_CALL_BUDGET_NOTICE_SOURCE);
				expect(notices.map(n => n.level)).toEqual(["error"]);
				expect(notices[0]?.message).toContain("Tool-call budget reached");
			}
		});

		it("reports a tool-call budget stop as an RPC error prompt_result rather than completed", async () => {
			scriptedProvider(toolCallResponse([{ id: "r1", name: "probe", arguments: { n: 1 } }]));
			const session = await createSession(
				{ "session.maxToolCalls": 1 },
				{ toolNames: ["probe"], customTools: [makeCustomProbeTool("probe", () => {})] },
			);
			const firstFrame = Promise.withResolvers<RpcPromptResultFrame>();
			const frames: RpcPromptResultFrame[] = [];
			const results = new RpcPromptResults(
				session,
				frame => {
					frames.push(frame);
					firstFrame.resolve(frame);
				},
				undefined,
				{
					costCapRefusal: () => session.costCapRefusal,
					toolCallBudgetRefusal: () => session.toolCallBudgetRefusal,
				},
			);
			session.subscribe(event => results.observe(event));

			const ticket = results.begin("req-1");
			await prompt(session, "go");
			results.settle(ticket);
			const reported = await firstFrame.promise;

			expect(frames).toHaveLength(1);
			expect(reported.status).toBe("error");
			expect(reported.error?.retryable).toBe(false);
			expect(reported.error?.message).toContain("Tool-call budget reached");
		});
	});
});
