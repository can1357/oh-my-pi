import { beforeAll, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { type CustomMessage, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { toolCallResponse, useSessionHarness } from "./helpers/agent-session-8";

describe("AgentSession tool-call loop guard", () => {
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
	function cellSessionFor(session: () => AgentSession): ToolSession {
		return {
			getToolByName: (name: string) => (name === lookupTool.name ? lookupTool : undefined),
			recordCellToolCall: (call: ToolCall, result: AgentToolResult | undefined) =>
				session().recordCellToolCall(call, result),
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
		let current: AgentSession | undefined;
		const cellSession = cellSessionFor(() => current!);
		const cellTool: AgentTool = {
			name: "run_cell",
			label: "Run cell",
			description: "Mock cell tool whose script calls lookup through the eval bridge",
			parameters: type({ "code?": "string" }),
			execute: async () => {
				// A cell that loops over one failing call. Each bridged call reports to the loop guard through the eval bridge.
				for (let index = 0; index < 5; index++) {
					await callSessionTool("lookup", { op: "done", task: "no such task" }, { session: cellSession });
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
		let current: AgentSession | undefined;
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

	it("exempts repeated vibe_wait calls by default (issue #15011)", async () => {
		const call: [string, Record<string, unknown>] = ["vibe_wait", { sessions: ["worker"], timeout: 600 }];
		const { mock, redirects } = await run(mockTool("vibe_wait", "Still running"), [call, call, call]);

		expect(mock.calls).toHaveLength(4);
		expect(redirects).toHaveLength(0);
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
});
