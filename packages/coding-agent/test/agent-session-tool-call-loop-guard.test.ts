import { beforeAll, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { type CustomMessage, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { cfgModelToolCallLoopGuardThreshold } from "@oh-my-pi/pi-coding-agent/session/settings";
import { toolCallResponse, useSessionHarness } from "./helpers/agent-session-8";

describe("AgentSession tool-call loop guard", () => {
	// The session a cell's bridge calls reach: each test sets it once its session exists.
	let current: AgentSession | undefined;
	const harness = useSessionHarness();
	beforeAll(() => harness.authStorage.keys.setRuntime("openai", "openai-test-key"));

	function mockTool(name: string, output: string): AgentTool {
		return {
			name,
			label: name,
			description: `Mock ${name}`,
			parameters: type({ "command?": "string", "path?": "string", "sessions?": "string[]", "timeout?": "number" }),
			execute: async () => ({ content: [{ type: "text", text: output }] }),
		};
	}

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

	/** The tool session a cell's bridge calls run in; its recordCellToolCall is wired to the session as sdk.ts wires it. */
	function cellSessionFor(session: () => AgentSession, tools: readonly AgentTool[] = [lookupTool]): ToolSession {
		return {
			getToolByName: (name: string) => tools.find(tool => tool.name === name),
			recordCellToolCall: (
				call: ToolCall,
				result: AgentToolResult | undefined,
				modelStarted: boolean,
				unresolved: boolean,
			) => session().recordCellToolCall(call, result, modelStarted, unresolved),
		} as unknown as ToolSession;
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

	it("redirects a call that a cell repeats through the eval bridge", async () => {
		const cellSession = cellSessionFor(() => current!);
		const cellTool: AgentTool = {
			name: "run_cell",
			label: "Run cell",
			description: "Mock cell tool whose script calls lookup through the eval bridge",
			parameters: type({ "code?": "string" }),
			execute: async () => {
				// A cell that loops over one failing call. Each bridged call reports to the loop guard through the eval bridge.
				for (let index = 0; index < 5; index++) {
					await callSessionTool("lookup", { op: "done", task: "no such task" }, { session: cellSession, parentToolCallId: "tc-cell" });
				}
				return { content: [{ type: "text" as const, text: "5 calls failed" }] };
			},
		};
		const mock = createMockModel({
			provider: "openai",
			responses: [toolCallResponse("run_cell", { code: "loop" }, "tc-cell"), { content: ["Stopped repeating."] }],
		});
		const { session, settings } = harness.create({
			mock,
			model: mock,
			tools: [cellTool],
			agent: { convertToLlm },
			settings: {
				"todo.enabled": false,
				"model.toolCallLoopGuard.enabled": true,
				"model.toolCallLoopGuard.threshold": 5,
				"model.toolCallLoopGuard.exemptTools": ["wait"],
			},
		});
		current = session;
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);

		await session.prompt("run the cell");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		const lastContext = JSON.stringify(mock.calls[1]!.context.messages);
		expect(lastContext).toContain("tool_call_loop_detected");
		expect(lastContext).toContain("lookup");
		const redirects = session.agent.state.messages.filter(
			(message): message is CustomMessage =>
				message.role === "custom" && message.customType === "tool-call-loop-redirect",
		);
		expect(redirects).toHaveLength(1);
	});

	it("does not redirect a repeat a cell made outside a model turn", async () => {
		const cellSession = cellSessionFor(() => current!);
		const mock = createMockModel({ provider: "openai", responses: [{ content: ["Done."] }] });
		const { session, settings } = harness.create({
			mock,
			model: mock,
			tools: [],
			settings: {
				"todo.enabled": false,
				"model.toolCallLoopGuard.enabled": true,
				"model.toolCallLoopGuard.threshold": 5,
			},
		});
		current = session;
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);

		// A cell that runs while the session is idle, as a user `$` cell does: no model turn is running.
		for (let index = 0; index < 5; index++) {
			await callSessionTool("lookup", { op: "done", task: "no such task" }, { session: cellSession });
		}
		await session.prompt("hello");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(1);
		expect(
			session.agent.state.messages.filter(
				message => message.role === "custom" && message.customType === "tool-call-loop-redirect",
			),
		).toHaveLength(0);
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

	it("counts an empty vibe_wait poll a cell makes, though vibe_wait is exempt by default (issue #18871)", async () => {
		const emptyPoll = "No turns in flight to wait for.";
		const pollTool: AgentTool = {
			...mockTool("vibe_wait", emptyPoll),
			execute: async () => ({ content: [{ type: "text", text: emptyPoll }], useless: true, noop: true }),
		};
		const cellSession = cellSessionFor(() => current!, [pollTool]);
		const cellTool: AgentTool = {
			name: "run_cell",
			label: "Run cell",
			description: "Mock cell tool that polls vibe_wait three times",
			parameters: type({ "code?": "string" }),
			execute: async () => {
				for (let index = 0; index < 3; index++) {
					await callSessionTool(
						"vibe_wait",
						{ sessions: ["worker"], timeout: 600 },
						{ session: cellSession, parentToolCallId: "tc-cell" },
					);
				}
				return { content: [{ type: "text" as const, text: "3 polls" }] };
			},
		};
		const mock = createMockModel({
			provider: "openai",
			responses: [toolCallResponse("run_cell", { code: "poll" }, "tc-cell"), { content: ["Stopped polling."] }],
		});
		const { session, settings } = harness.create({
			mock,
			model: mock,
			tools: [cellTool],
			agent: { convertToLlm },
			settings: {
				"todo.enabled": false,
				"model.toolCallLoopGuard.enabled": true,
				"model.toolCallLoopGuard.threshold": 2,
			},
		});
		current = session;
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);

		await session.prompt("poll the worker");
		await session.waitForIdle();

		// The second empty poll reaches the threshold, so the cell's streak is redirected at the turn's end.
		expect(mock.calls).toHaveLength(2);
		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("tool_call_loop_detected");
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

	it("redirects a cell loop whose repeats span model turns", async () => {
		const cellSession = cellSessionFor(() => current!);
		const cellTool: AgentTool = {
			name: "run_cell",
			label: "Run cell",
			description: "Mock cell tool that calls lookup twice",
			parameters: type({ "code?": "string" }),
			execute: async () => {
				for (let index = 0; index < 2; index++) {
					await callSessionTool("lookup", { op: "done", task: "no such task" }, { session: cellSession, parentToolCallId: "tc-cell" });
				}
				return { content: [{ type: "text" as const, text: "2 calls failed" }] };
			},
		};
		const mock = createMockModel({
			provider: "openai",
			responses: [
				toolCallResponse("run_cell", { code: "one" }, "tc-1"),
				toolCallResponse("run_cell", { code: "two" }, "tc-2"),
				{ content: ["Stopped repeating."] },
			],
		});
		const { session, settings } = harness.create({
			mock,
			model: mock,
			tools: [cellTool],
			agent: { convertToLlm },
			settings: {
				"todo.enabled": false,
				"model.toolCallLoopGuard.enabled": true,
				"model.toolCallLoopGuard.threshold": 3,
				"model.toolCallLoopGuard.exemptTools": ["wait"],
			},
		});
		current = session;
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);

		await session.prompt("run the cells");
		await session.waitForIdle();

		// Two lookups in each of two turns: the loop only reaches the threshold when the count carries across turns.
		expect(mock.calls).toHaveLength(3);
		expect(JSON.stringify(mock.calls[2]!.context.messages)).toContain("tool_call_loop_detected");
		expect(
			session.agent.state.messages.filter(
				message => message.role === "custom" && message.customType === "tool-call-loop-redirect",
			),
		).toHaveLength(1);
	});

	it("applies a threshold changed mid-turn to the cell's next call", async () => {
		const cellSession = cellSessionFor(() => current!);
		const cellTool: AgentTool = {
			name: "run_cell",
			label: "Run cell",
			description: "Mock cell tool that lowers the threshold between two lookups",
			parameters: type({ "code?": "string" }),
			execute: async () => {
				for (let index = 0; index < 2; index++) {
					await callSessionTool("lookup", { op: "done", task: "no such task" }, { session: cellSession, parentToolCallId: "tc-cell" });
				}
				cfgModelToolCallLoopGuardThreshold.set(current!.settings, 2);
				for (let index = 0; index < 2; index++) {
					await callSessionTool("lookup", { op: "done", task: "no such task" }, { session: cellSession, parentToolCallId: "tc-cell" });
				}
				return { content: [{ type: "text" as const, text: "4 calls failed" }] };
			},
		};
		const mock = createMockModel({
			provider: "openai",
			responses: [toolCallResponse("run_cell", { code: "loop" }, "tc-cell"), { content: ["Stopped repeating."] }],
		});
		// Set rather than passed in `settings`: a harness override would shadow the mid-turn change.
		const { session, settings } = harness.create({
			mock,
			model: mock,
			tools: [cellTool],
			agent: { convertToLlm },
			settings: {
				"todo.enabled": false,
				"model.toolCallLoopGuard.enabled": true,
				"model.toolCallLoopGuard.exemptTools": ["wait"],
			},
		});
		current = session;
		cfgModelToolCallLoopGuardThreshold.set(session.settings, 5);
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);

		await session.prompt("run the cell");
		await session.waitForIdle();

		// Threshold 5 would not trip on four calls; the mid-turn change to 2 must trip the cell's guard on call four.
		expect(mock.calls).toHaveLength(2);
		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("tool_call_loop_detected");
	});

	it("redirects a cell repeat made after its model turn ended", async () => {
		const cellSession = cellSessionFor(() => current!);
		let release!: () => void;
		const gate = new Promise<void>(resolve => {
			release = resolve;
		});
		let background: Promise<void> | undefined;
		const cellTool: AgentTool = {
			name: "run_cell",
			label: "Run cell",
			description: "Mock cell tool that keeps calling lookup after it returns",
			parameters: type({ "code?": "string" }),
			execute: async () => {
				background = (async () => {
					await gate;
					for (let index = 0; index < 5; index++) {
						await callSessionTool(
							"lookup",
							{ op: "done", task: "no such task" },
							{ session: cellSession, parentToolCallId: "tc-cell" },
						);
					}
				})();
				return { content: [{ type: "text" as const, text: "started" }] };
			},
		};
		const mock = createMockModel({
			provider: "openai",
			responses: [toolCallResponse("run_cell", { code: "loop" }, "tc-cell"), { content: ["Started."] }],
		});
		const { session, settings } = harness.create({
			mock,
			model: mock,
			tools: [cellTool],
			agent: { convertToLlm },
			settings: {
				"todo.enabled": false,
				"model.toolCallLoopGuard.enabled": true,
				"model.toolCallLoopGuard.threshold": 3,
				"model.toolCallLoopGuard.exemptTools": ["wait"],
			},
		});
		current = session;
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);

		await session.prompt("run the cell");
		await session.waitForIdle();
		release();
		await background;

		// Five repeats after the turn ended, threshold 3: one redirect for the streak, not one per call past the threshold.
		expect(
			session.agent.state.messages.filter(
				message => message.role === "custom" && message.customType === "tool-call-loop-redirect",
			),
		).toHaveLength(1);
	});

	it("reports a cyclic cell argument as the tool's refusal and still counts the repeats", async () => {
		const errors: string[] = [];
		const echo: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Mock echo tool that accepts any value",
			parameters: type({ "value?": "unknown" }),
			execute: async () => ({ content: [{ type: "text" as const, text: "echoed" }] }),
		};
		const cellSession = cellSessionFor(() => current!, [echo]);
		const cellTool: AgentTool = {
			name: "run_cell",
			label: "Run cell",
			description: "Mock cell tool that passes a cyclic object to echo",
			parameters: type({ "code?": "string" }),
			execute: async () => {
				// A null prototype makes `String` throw, the failure that used to replace the refusal.
				const cyclic: Record<string, unknown> = Object.create(null);
				cyclic.self = cyclic;
				for (let index = 0; index < 3; index++) {
					try {
						await callSessionTool("echo", { value: cyclic }, { session: cellSession, parentToolCallId: "tc-cell" });
					} catch (error) {
						errors.push(error instanceof Error ? error.message : String(error));
					}
				}
				return { content: [{ type: "text" as const, text: "3 attempts" }] };
			},
		};
		const mock = createMockModel({
			provider: "openai",
			responses: [toolCallResponse("run_cell", { code: "loop" }, "tc-cell"), { content: ["Done."] }],
		});
		const { session, settings } = harness.create({
			mock,
			model: mock,
			tools: [cellTool],
			agent: { convertToLlm },
			settings: {
				"todo.enabled": false,
				"model.toolCallLoopGuard.enabled": true,
				"model.toolCallLoopGuard.threshold": 3,
			},
		});
		current = session;
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);

		await session.prompt("run the cell");
		await session.waitForIdle();

		// The bridge's own refusal reaches the cell; the recording failure must not replace it.
		expect(errors).toHaveLength(3);
		expect(errors.every(message => !message.includes("cyclic"))).toBe(true);
		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("tool_call_loop_detected");
	});

	it("keeps cyclic cell arguments with different other keys apart in the loop guard", async () => {
		const echo: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Mock echo tool that accepts any value",
			parameters: type({ "value?": "unknown" }),
			execute: async () => ({ content: [{ type: "text" as const, text: "echoed" }] }),
		};
		const cellSession = cellSessionFor(() => current!, [echo]);
		const cellTool: AgentTool = {
			name: "run_cell",
			label: "Run cell",
			description: "Mock cell tool that passes cyclic objects with different ids to echo",
			parameters: type({ "code?": "string" }),
			execute: async () => {
				for (let index = 0; index < 3; index++) {
					const cyclic: Record<string, unknown> = Object.create(null);
					cyclic.self = cyclic;
					cyclic.id = index;
					try {
						await callSessionTool("echo", { value: cyclic }, { session: cellSession, parentToolCallId: "tc-cell" });
					} catch {
						// The refusal is the expected outcome; the guard's count is what this test reads.
					}
				}
				return { content: [{ type: "text" as const, text: "3 attempts" }] };
			},
		};
		const mock = createMockModel({
			provider: "openai",
			responses: [toolCallResponse("run_cell", { code: "loop" }, "tc-cell"), { content: ["Done."] }],
		});
		const { session, settings } = harness.create({
			mock,
			model: mock,
			tools: [cellTool],
			agent: { convertToLlm },
			settings: {
				"todo.enabled": false,
				"model.toolCallLoopGuard.enabled": true,
				"model.toolCallLoopGuard.threshold": 3,
			},
		});
		current = session;
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);

		await session.prompt("run the cell");
		await session.waitForIdle();

		// Three different calls are not a repeat: the guard must not redirect a loop the model never made.
		expect(JSON.stringify(mock.calls[1]!.context.messages)).not.toContain("tool_call_loop_detected");
	});

	it("redirects a cell whose calls name tools that do not exist as a streak of unresolved calls", async () => {
		const cellSession = cellSessionFor(() => current!, []);
		const cellTool: AgentTool = {
			name: "run_cell",
			label: "Run cell",
			description: "Mock cell tool that calls tools that do not exist",
			parameters: type({ "code?": "string" }),
			execute: async () => {
				for (const name of ["wri", "ed", "pach"]) {
					try {
						await callSessionTool(name, { path: "a.txt" }, { session: cellSession, parentToolCallId: "tc-cell" });
					} catch {
						// Each refusal is the expected outcome; the guard's count is what this test reads.
					}
				}
				return { content: [{ type: "text" as const, text: "3 attempts" }] };
			},
		};
		const mock = createMockModel({
			provider: "openai",
			responses: [toolCallResponse("run_cell", { code: "loop" }, "tc-cell"), { content: ["Done."] }],
		});
		const { session, settings } = harness.create({
			mock,
			model: mock,
			tools: [cellTool],
			agent: { convertToLlm },
			settings: {
				"todo.enabled": false,
				"model.toolCallLoopGuard.enabled": true,
				"model.toolCallLoopGuard.threshold": 3,
			},
		});
		current = session;
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);

		await session.prompt("run the cell");
		await session.waitForIdle();

		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("tools that do not exist");
	});

	it("runs a cell call whose arguments are not JSON once, without failing it", async () => {
		let executions = 0;
		const echo: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Mock echo tool that accepts any value",
			parameters: type({ "value?": "unknown" }),
			execute: async () => {
				executions++;
				return { content: [{ type: "text" as const, text: "echoed" }] };
			},
		};
		const cellSession = cellSessionFor(() => current!, [echo]);
		const cellTool: AgentTool = {
			name: "run_cell",
			label: "Run cell",
			description: "Mock cell tool that passes a BigInt to echo",
			parameters: type({ "code?": "string" }),
			execute: async () => {
				for (let index = 0; index < 3; index++) {
					await callSessionTool("echo", { value: 5n }, { session: cellSession, parentToolCallId: "tc-cell" });
				}
				return { content: [{ type: "text" as const, text: "3 echoes" }] };
			},
		};
		const mock = createMockModel({
			provider: "openai",
			responses: [toolCallResponse("run_cell", { code: "loop" }, "tc-cell"), { content: ["Done."] }],
		});
		const { session, settings } = harness.create({
			mock,
			model: mock,
			tools: [cellTool],
			agent: { convertToLlm },
			settings: {
				"todo.enabled": false,
				"model.toolCallLoopGuard.enabled": true,
				"model.toolCallLoopGuard.threshold": 3,
			},
		});
		current = session;
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);

		await session.prompt("run the cell");
		await session.waitForIdle();

		expect(executions).toBe(3);
		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("tool_call_loop_detected");
	});

	it("counts a cell call that names no tool", async () => {
		const cellSession = cellSessionFor(() => current!, []);
		const cellTool: AgentTool = {
			name: "run_cell",
			label: "Run cell",
			description: "Mock cell tool that calls a tool name that does not exist",
			parameters: type({ "code?": "string" }),
			execute: async () => {
				for (let index = 0; index < 3; index++) {
					try {
						await callSessionTool("nosuch", { op: "done" }, { session: cellSession, parentToolCallId: "tc-cell" });
					} catch {
						// The bridge reports the unknown tool to the script; the loop guard still counts the attempt.
					}
				}
				return { content: [{ type: "text" as const, text: "3 misses" }] };
			},
		};
		const mock = createMockModel({
			provider: "openai",
			responses: [toolCallResponse("run_cell", { code: "loop" }, "tc-cell"), { content: ["Done."] }],
		});
		const { session, settings } = harness.create({
			mock,
			model: mock,
			tools: [cellTool],
			agent: { convertToLlm },
			settings: {
				"todo.enabled": false,
				"model.toolCallLoopGuard.enabled": true,
				"model.toolCallLoopGuard.threshold": 3,
			},
		});
		current = session;
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);

		await session.prompt("run the cell");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		expect(JSON.stringify(mock.calls[1]!.context.messages)).toContain("tool_call_loop_detected");
	});
});
