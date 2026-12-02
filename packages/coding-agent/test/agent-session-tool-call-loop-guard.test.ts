import { beforeAll, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { type CustomMessage, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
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

	it("injects a cyclic redirect for 2- and 4-turn alternating loops under default maxCycleLength", async () => {
		const bash = mockTool("bash", "still pending");
		const { mock, redirects } = await run(
			bash,
			[
				["bash", { command: "sleep 30" }],
				["bash", { command: "gh pr checks" }],
				["bash", { command: "sleep 30" }],
				["bash", { command: "gh pr checks" }],
			],
			["wait"],
		);

		expect(mock.calls).toHaveLength(5);
		expect(redirects).toHaveLength(1);
		expect(redirects[0]!.details).toMatchObject({
			kind: "repeated_tool_call",
			toolName: "bash",
			count: 2,
			cycle: { length: 2 },
		});
		expect(String(redirects[0]!.content)).toContain("2-turn tool-call cycle");
		expect(String(redirects[0]!.content)).toContain("sleep 30");
		expect(String(redirects[0]!.content)).toContain("gh pr checks");

		// Default maxCycleLength (4) also catches a 4-command repeating loop (issue #21283)
		const cycle4 = await run(
			bash,
			[
				["bash", { command: "grep -n a src/a.ts" }],
				["bash", { command: "grep -n b src/b.ts" }],
				["bash", { command: "grep -n c src/c.ts" }],
				["bash", { command: "grep -n d src/d.ts" }],
				["bash", { command: "grep -n a src/a.ts" }],
				["bash", { command: "grep -n b src/b.ts" }],
				["bash", { command: "grep -n c src/c.ts" }],
				["bash", { command: "grep -n d src/d.ts" }],
			],
			["wait"],
		);
		expect(cycle4.mock.calls).toHaveLength(9);
		expect(cycle4.redirects).toHaveLength(1);
		expect(cycle4.redirects[0]!.details).toMatchObject({
			kind: "repeated_tool_call",
			toolName: "bash",
			count: 2,
			cycle: { length: 4 },
		});
		expect(String(cycle4.redirects[0]!.content)).toContain("4-turn tool-call cycle");
	});
});
