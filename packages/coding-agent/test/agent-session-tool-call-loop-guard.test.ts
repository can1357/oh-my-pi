import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { type CustomMessage, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { cfgModelToolCallLoopGuardThreshold } from "@oh-my-pi/pi-coding-agent/session/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { toolCallResponse, useSessionHarness } from "./helpers/agent-session-8";

describe("AgentSession tool-call loop guard", () => {
	// The session a cell's bridge calls reach: each test sets it once its session exists.
	let current: AgentSession | undefined;
	const harness = useSessionHarness();
	beforeAll(() => harness.authStorage.keys.setRuntime("openai", "openai-test-key"));
	afterEach(() => {
		vi.restoreAllMocks();
	});

	function mockTool(name: string, output: string): AgentTool {
		return {
			name,
			label: name,
			description: `Mock ${name}`,
			parameters: type({ "command?": "string", "path?": "string", "sessions?": "string[]", "timeout?": "number" }),
			execute: async () => ({ content: [{ type: "text", text: output }] }),
		};
	}

	/** Runs one prompt whose model makes `calls` in turn, then answers; returns the mock and the loop redirects. */
	async function run(tool: AgentTool, calls: [string, Record<string, unknown>][], exemptTools?: string[]) {
		const mock = createMockModel({
			provider: "openai",
			responses: [
				...calls.map(([name, args], i) => toolCallResponse(name, args, `tc-${i}`)),
				{ content: ["Done."] },
			],
		});
		const { session, settings } = harness.create({
			mock,
			model: mock,
			tools: [tool],
			agent: { convertToLlm },
			settings: {
				"todo.enabled": false,
				"model.toolCallLoopGuard.enabled": true,
				"model.toolCallLoopGuard.threshold": 2,
				...(exemptTools && { "model.toolCallLoopGuard.exemptTools": exemptTools }),
			},
		});
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);
		await session.prompt("go");
		await session.waitForIdle();
		const redirects = session.agent.state.messages.filter(
			(message): message is CustomMessage =>
				message.role === "custom" && message.customType === "tool-call-loop-redirect",
		);
		return { mock, session, redirects };
	}

	it("injects a hidden redirect before the next model call", async () => {
		const bash = mockTool("bash", "1263 passed, 4 skipped");
		const call: [string, Record<string, unknown>] = ["bash", { command: "pytest -q" }];
		const { mock, redirects } = await run(bash, [call, call], ["wait"]);

		expect(mock.calls).toHaveLength(3);
		const lastContext = JSON.stringify(mock.calls[2]!.context.messages);
		expect(lastContext).toContain("tool_call_loop_detected");
		expect(lastContext).toContain("1263 passed, 4 skipped");
		expect(redirects).toHaveLength(1);
		expect(redirects[0]!.display).toBe(false);
	});

	it.each([
		{
			scenario: "exempt tool command",
			command: "mcp__peers_wait --json {}",
			exempt: "mcp__peers_wait",
			redirects: 0,
		},
		{ scenario: "other tool command", command: "mcp__other_tool --json {}", exempt: "mcp__peers_wait", redirects: 1 },
		{ scenario: "reserved shell command", command: "grep -r toolCommands", exempt: "grep", redirects: 1 },
		{ scenario: "transport exemption", command: "git status", exempt: "bash", redirects: 0 },
	])("applies loop exemptions to $scenario", async ({ command, exempt, redirects }) => {
		const call: [string, Record<string, unknown>] = ["bash", { command }];
		const result = await run(mockTool("bash", "No new results"), [call, call], [exempt]);

		expect(result.mock.calls).toHaveLength(3);
		expect(result.session.agent.state.messages.filter(message => message.role === "toolResult")).toHaveLength(2);
		expect(result.redirects).toHaveLength(redirects);
	});

	it.each([
		{ scenario: "still-running poll", result: "Still running", noop: false, redirects: 0 },
		{
			scenario: "empty poll with no turn in flight",
			result: "No turns in flight to wait for.",
			noop: true,
			redirects: 2,
		},
	])(
		"exempts repeated vibe_wait calls by default unless the poll is noop (issue #15011): $scenario",
		async ({ result, noop, redirects }) => {
			const call: [string, Record<string, unknown>] = ["vibe_wait", { sessions: ["worker"], timeout: 600 }];
			const tool: AgentTool = {
				...mockTool("vibe_wait", result),
				execute: async () => ({ content: [{ type: "text", text: result }], useless: true, noop }),
			};
			const outcome = await run(tool, [call, call, call]);

			expect(outcome.mock.calls).toHaveLength(4);
			expect(outcome.redirects).toHaveLength(redirects);
		},
	);

	it("counts repeated empty wait calls toward the loop guard despite the wait exemption", async () => {
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		AgentRegistry.resetGlobalForTests();
		try {
			const waitSession = {
				cwd: process.cwd(),
				settings: Settings.isolated({ "launch.enabled": false }),
				agentRegistry: AgentRegistry.global(),
				asyncJobManager: manager,
				getAgentId: () => "Main",
			} as unknown as ToolSession;
			const call: [string, Record<string, unknown>] = ["wait", {}];
			const wait = new WaitTool(waitSession) as unknown as AgentTool;
			const outcome = await run(wait, [call, call, call]);

			expect(outcome.mock.calls).toHaveLength(4);
			expect(outcome.redirects).toHaveLength(2);
			expect(outcome.redirects[0]!.details).toMatchObject({ kind: "repeated_tool_call", toolName: "wait" });
		} finally {
			await manager.dispose();
			AgentRegistry.resetGlobalForTests();
		}
	});

	it("redirects a streak of varied calls to tools that do not exist (issue #10876)", async () => {
		const { mock, redirects } = await run(
			mockTool("write", "written"),
			[
				["wri", { path: "a.txt" }],
				["ed", { path: "b.txt" }],
			],
			[],
		);

		expect(mock.calls).toHaveLength(3);
		expect(redirects).toHaveLength(1);
		expect(redirects[0]!.details).toMatchObject({ kind: "unresolved_tool_call", toolName: "ed", count: 2 });
		expect(JSON.stringify(redirects[0]!.content)).toContain("tools that do not exist");
	});

	// Cell-loop rows. Each row is one cell: its `run_cell` tool runs `steps` through the eval bridge on each of its
	// `turns`, then the model answers. A step is a bridged call, or `{ threshold }` to change the threshold mid-cell.
	type Call = [string, Record<string, unknown>];
	type CellCase = {
		scenario: string;
		steps: (Call | { threshold: number })[];
		threshold: number;
		turns?: number;
		exempt?: string[];
		tools?: AgentTool[];
		tolerant?: boolean; // a refused bridged call is recorded and the cell carries on
		background?: boolean | "live"; // the steps run after the model turn ends; "live": before the run's next request
		prompts?: number; // user prompts, each running the cell
		idle?: boolean; // the cell runs while no model turn is running
		models: number;
		marker?: boolean;
		text?: string;
		redirects?: number;
		refusals?: number;
		omit?: string; // no recorded refusal contains this
		executions?: number; // runs of the cell's tool
		absent?: string[]; // cell data neither the last request nor the session log holds
	};

	const lookupTool: AgentTool = {
		name: "lookup",
		label: "Lookup",
		description: "Mock lookup tool that answers an unknown task with an error result",
		parameters: type({ "op?": "string", "task?": "string" }),
		execute: async () => ({
			content: [{ type: "text" as const, text: 'Errors: Task "no such task" not found' }],
			isError: true,
		}),
	};
	const echoTool: AgentTool = {
		name: "echo",
		label: "Echo",
		description: "Mock echo tool that accepts any value",
		parameters: type({ "value?": "unknown" }),
		execute: async () => ({ content: [{ type: "text" as const, text: "echoed" }] }),
	};
	const emptyPoll: AgentTool = {
		...mockTool("vibe_wait", "No turns in flight to wait for."),
		execute: async () => ({
			content: [{ type: "text", text: "No turns in flight to wait for." }],
			useless: true,
			noop: true,
		}),
	};
	const times = (n: number, step: Call): Call[] => Array.from({ length: n }, () => step);
	const lookupCall: Call = ["lookup", { op: "done", task: "no such task" }];
	const cyclic = (id?: number) => {
		const value: Record<string, unknown> = Object.create(null);
		value.self = value;
		if (id !== undefined) value.id = id;
		return value;
	};

	const cellCases: CellCase[] = [
		{
			scenario: "redirects a call that a cell repeats through the eval bridge",
			steps: times(5, lookupCall),
			threshold: 5,
			exempt: ["wait"],
			models: 2,
			marker: true,
			text: "lookup",
			redirects: 1,
			absent: ["no such task"],
		},
		{
			scenario: "counts an empty vibe_wait poll a cell makes, though vibe_wait is exempt by default (issue #18871)",
			steps: times(3, ["vibe_wait", { sessions: ["worker"], timeout: 600 }]),
			tools: [emptyPoll],
			threshold: 2,
			models: 2,
			marker: true,
		},
		{
			scenario: "redirects a cell loop whose repeats span model turns",
			steps: times(2, lookupCall),
			turns: 2,
			threshold: 3,
			exempt: ["wait"],
			models: 3,
			marker: true,
			redirects: 1,
		},
		{
			scenario: "keeps cyclic cell arguments with different other keys apart in the loop guard",
			steps: [0, 1, 2].map(id => ["echo", { value: cyclic(id) }] as Call),
			// Accepts what validation refuses, so the calls succeed and only their arguments can tell them apart.
			tools: [{ ...echoTool, lenientArgValidation: true }],
			threshold: 3,
			models: 2,
			marker: false,
			executions: 3,
		},
		{
			scenario: "redirects a cell whose calls name tools that do not exist as a streak of unresolved calls",
			steps: [
				["wri", { path: "a.txt" }],
				["ed", { path: "a.txt" }],
				["pach", { path: "a.txt" }],
			],
			tools: [],
			tolerant: true,
			threshold: 3,
			models: 2,
			text: "tools that do not exist",
			absent: ["pach", "a.txt"],
		},
		{
			scenario: "counts a cell call that names no tool",
			steps: times(3, ["nosuch", { op: "done" }]),
			tools: [],
			tolerant: true,
			threshold: 3,
			models: 2,
			marker: true,
		},
		{
			scenario: "does not redirect a repeat a cell made outside a model turn",
			steps: times(5, lookupCall),
			threshold: 5,
			idle: true,
			models: 1,
			redirects: 0,
		},
		{
			scenario: "applies a threshold changed mid-turn to the cell's next call",
			steps: [lookupCall, lookupCall, { threshold: 2 }, lookupCall, lookupCall],
			threshold: 5,
			exempt: ["wait"],
			models: 2,
			marker: true,
		},
		{
			scenario: "redirects a cell repeat made after its model turn ended",
			steps: times(5, lookupCall),
			threshold: 3,
			exempt: ["wait"],
			background: true,
			models: 2,
			redirects: 1,
		},
		{
			scenario: "delivers a repeat a cell reaches after its turn ended to the live run's next request",
			steps: times(5, lookupCall),
			threshold: 3,
			exempt: ["wait"],
			background: "live",
			models: 2,
			marker: true,
			redirects: 1,
			absent: ["no such task"],
		},
		{
			scenario: "redirects one failing call that a cell repeats over different item ids",
			steps: [
				...[1, 2, 3].map(id => ["echo", { value: `item ${id}` }] as Call),
				...[1, 2, 3].map(id => ["lookup", { op: "done", task: `item ${id}` }] as Call),
			],
			tools: [lookupTool, echoTool],
			threshold: 3,
			exempt: ["wait"],
			models: 2,
			marker: true,
			text: "`lookup` call pattern repeated",
			redirects: 1,
		},
		{
			scenario: "does not count the calls of an interrupted cell",
			steps: times(3, ["echo", {}]),
			tools: [
				{
					...echoTool,
					execute: async () => {
						throw new ToolAbortError();
					},
				},
			],
			tolerant: true,
			threshold: 3,
			models: 2,
			marker: false,
			redirects: 0,
			refusals: 3,
		},
		{
			scenario: "does not carry a cell's streak into the next prompt",
			steps: [lookupCall],
			prompts: 2,
			threshold: 2,
			exempt: ["wait"],
			models: 4,
			marker: false,
			redirects: 0,
		},
		{
			scenario: "reports a cyclic cell argument as the tool's refusal and still counts the repeats",
			steps: times(3, ["echo", { value: cyclic() }]),
			tools: [echoTool],
			tolerant: true,
			threshold: 3,
			models: 2,
			marker: true,
			refusals: 3,
			omit: "cyclic",
		},
		{
			scenario: "runs a cell call whose arguments are not JSON once, without failing it",
			steps: times(3, ["echo", { value: 5n }]),
			tools: [echoTool],
			threshold: 3,
			models: 2,
			marker: true,
			executions: 3,
		},
	];

	async function runCell(row: CellCase) {
		let executions = 0;
		const tools = (row.tools ?? [lookupTool]).map(tool => ({
			...tool,
			execute: (...args: Parameters<AgentTool["execute"]>) => {
				executions++;
				return tool.execute(...args);
			},
		}));
		const cellSession = {
			getToolByName: (name: string) => tools.find(tool => tool.name === name),
			recordCellToolCall: (...args: Parameters<AgentSession["recordCellToolCall"]>) =>
				current!.recordCellToolCall(...args),
		} as unknown as ToolSession;
		const refusals: string[] = [];
		const bridge = async () => {
			for (const step of row.steps) {
				if (!Array.isArray(step)) {
					cfgModelToolCallLoopGuardThreshold.set(current!.settings, step.threshold);
					continue;
				}
				const options = { session: cellSession, ...(!row.idle && { parentToolCallId: "tc-cell" }) };
				const call = callSessionTool(step[0], step[1], options);
				if (row.tolerant)
					await call.catch(error => refusals.push(error instanceof Error ? error.message : String(error)));
				else await call;
			}
		};
		let release!: () => void;
		const gate = new Promise<void>(resolve => {
			release = resolve;
		});
		let background: Promise<void> | undefined;
		const cellTool: AgentTool = {
			name: "run_cell",
			label: "Run cell",
			description: `Mock cell tool for: ${row.scenario}`,
			parameters: type({ "code?": "string" }),
			execute: async () => {
				if (row.background) background = gate.then(bridge);
				else await bridge();
				return { content: [{ type: "text" as const, text: "cell done" }] };
			},
		};
		const turns = row.idle ? 0 : (row.turns ?? 1);
		const prompts = row.prompts ?? 1;
		const mock = createMockModel({
			provider: "openai",
			responses: Array.from({ length: prompts }, () => [
				...Array.from({ length: turns }, () => toolCallResponse("run_cell", { code: "loop" }, "tc-cell")),
				{ content: ["Done."] },
			]).flat(),
		});
		if (row.background === "live") {
			// The session's turn-end work has finished and the next request is not yet built.
			const setOnTurnEnd = Agent.prototype.setOnTurnEnd;
			vi.spyOn(Agent.prototype, "setOnTurnEnd").mockImplementation(function (this: Agent, onTurnEnd) {
				setOnTurnEnd.call(this, async (...args) => {
					await onTurnEnd?.(...args);
					release();
					await background;
				});
			});
		}
		const { session, settings } = harness.create({
			mock,
			model: mock,
			tools: [cellTool],
			agent: { convertToLlm },
			settings: {
				"todo.enabled": false,
				"model.toolCallLoopGuard.enabled": true,
				...(row.exempt && { "model.toolCallLoopGuard.exemptTools": row.exempt }),
			},
		});
		current = session;
		cfgModelToolCallLoopGuardThreshold.set(session.settings, row.threshold);
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);
		if (row.idle) await bridge();
		for (let i = 0; i < prompts; i++) {
			await session.prompt(row.idle ? "hello" : "run the cell");
			await session.waitForIdle();
		}
		if (row.background) {
			release();
			await background;
		}
		const redirects = session.agent.state.messages.filter(
			(message): message is CustomMessage =>
				message.role === "custom" && message.customType === "tool-call-loop-redirect",
		);
		const entries = session.sessionManager.getEntries();
		return { mock, redirects, entries, refusals, executions };
	}

	it("does not carry a cell's streak into a new session", async () => {
		const mock = createMockModel({ provider: "openai", responses: [] });
		const { session } = harness.create({
			mock,
			model: mock,
			tools: [],
			settings: { "model.toolCallLoopGuard.enabled": true, "model.toolCallLoopGuard.threshold": 2 },
		});
		const cellSession = {
			getToolByName: () => lookupTool,
			recordCellToolCall: (...args: Parameters<AgentSession["recordCellToolCall"]>) =>
				session.recordCellToolCall(...args),
		} as unknown as ToolSession;
		const call = () => callSessionTool(...lookupCall, { session: cellSession, parentToolCallId: "tc-cell" });

		await call();
		await session.newSession();
		await call();

		expect(session.agent.state.messages).toHaveLength(0);
	});

	it.each(cellCases)("$scenario", async row => {
		const { mock, redirects, entries, refusals, executions } = await runCell(row);

		expect(mock.calls).toHaveLength(row.models);
		const lastContext = JSON.stringify(mock.calls[row.models - 1]!.context.messages);
		if (row.marker) expect(lastContext).toContain("tool_call_loop_detected");
		if (row.marker === false) expect(lastContext).not.toContain("tool_call_loop_detected");
		if (row.text) expect(lastContext).toContain(row.text);
		if (row.redirects !== undefined) {
			expect(redirects).toHaveLength(row.redirects);
			const persisted = entries.filter(
				entry => entry.type === "custom_message" && entry.customType === "tool-call-loop-redirect",
			);
			expect(persisted).toHaveLength(row.redirects);
		}
		if (row.background === "live") expect(lastContext.split("tool_call_loop_detected")).toHaveLength(2);
		for (const data of row.absent ?? []) {
			expect(lastContext).not.toContain(data);
			expect(JSON.stringify(entries)).not.toContain(data);
		}
		if (row.refusals !== undefined) expect(refusals).toHaveLength(row.refusals);
		if (row.omit) expect(refusals.every(message => !message.includes(row.omit!))).toBe(true);
		if (row.executions !== undefined) expect(executions).toBe(row.executions);
	});
});
