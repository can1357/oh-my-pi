import { beforeAll, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type CustomMessage, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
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

	/** Runs one prompt whose model makes `calls` in turn, then answers; returns the mock, notices, and loop redirects. */
	async function run(
		tool: AgentTool | AgentTool[],
		calls: [string, Record<string, unknown>][],
		exemptTools?: string[],
		threshold = 2,
	) {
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
			tools: Array.isArray(tool) ? tool : [tool],
			agent: { convertToLlm },
			settings: {
				"todo.enabled": false,
				"model.toolCallLoopGuard.enabled": true,
				"model.toolCallLoopGuard.threshold": threshold,
				...(exemptTools && { "model.toolCallLoopGuard.exemptTools": exemptTools }),
			},
		});
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.level === "warning" && event.source === "tool-call-loop") {
				notices.push(event.message);
			}
		});
		await session.prompt("go");
		await session.waitForIdle();
		const redirects = session.agent.state.messages.filter(
			(message): message is CustomMessage =>
				message.role === "custom" && message.customType === "tool-call-loop-redirect",
		);
		const lastAssistant = [...session.agent.state.messages].reverse().find(message => message.role === "assistant");
		return { mock, session, redirects, notices, lastAssistant };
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

	it("aborts the run with a warning after two ignored consecutive redirects", async () => {
		const bash = mockTool("bash", "same output");
		const call: [string, Record<string, unknown>] = ["bash", { command: "pytest -q" }];
		const { mock, redirects, notices, lastAssistant } = await run(bash, [call, call, call, call, call], ["wait"]);

		// Turn 2 & 3 inject redirects; turn 4 ignores both and aborts before turn 5 ever runs.
		expect(mock.calls).toHaveLength(4);
		expect(redirects).toHaveLength(2);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("ignored loop redirects");
		expect(lastAssistant).toMatchObject({
			stopReason: "aborted",
			errorMessage: expect.stringContaining("ignored loop redirects"),
		});
	});

	it("detects, redirects, and hard-stops a 4-turn repeating read cycle", async () => {
		const readParams = type({ "path?": "string" });
		const readTool: AgentTool<typeof readParams> = {
			name: "read",
			label: "read",
			description: "Mock read",
			parameters: readParams,
			execute: async (_id, params) => ({
				content: [{ type: "text", text: `contents of ${params.path ?? ""}` }],
			}),
		};
		const cycle: [string, Record<string, unknown>][] = [
			["read", { path: "flags.ts:760-795" }],
			["read", { path: "flags.ts:1020-1035" }],
			["read", { path: "flags.ts:883-900" }],
			["read", { path: "flags.ts:899-925" }],
		];
		const repeated = [...cycle, ...cycle, ...cycle, ...cycle]; // 16 calls queued
		const { mock, redirects, notices, lastAssistant } = await run(readTool, repeated, ["wait"], 3);

		// Turn 12 (3 full cycles) -> redirect 1; turn 13 -> redirect 2; turn 14 -> hard abort.
		expect(mock.calls).toHaveLength(14);
		expect(redirects).toHaveLength(2);
		expect(redirects[0]!.details).toMatchObject({
			kind: "repeated_tool_call",
			toolName: "read",
			cycleLength: 4,
			count: 3,
		});
		expect(String(redirects[0]!.content)).toContain("4-turn tool-call cycle");
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("4-turn tool-call cycle");
		expect(lastAssistant).toMatchObject({
			stopReason: "aborted",
			errorMessage: expect.stringContaining("4-turn tool-call cycle"),
		});
	});

	it("resets consecutive redirect count on recovery but enforces the per-prompt redirect ceiling", async () => {
		const bash = mockTool("bash", "same");
		const call = (cmd: string): [string, Record<string, unknown>] => ["bash", { command: cmd }];
		const calls: [string, Record<string, unknown>][] = [
			call("a"),
			call("a"),
			call("a"), // 2 redirects (prompt total: 2)
			call("break-1"), // breaks loop -> resets consecutive count
			call("c"),
			call("c"),
			call("c"), // 2 redirects (prompt total: 4)
			call("break-2"), // breaks loop -> resets consecutive count
			call("e"),
			call("e"), // 1 redirect (prompt total: 5)
			call("e"), // 6th detection hits per-prompt ceiling -> abort
			call("never-runs"),
		];
		const { mock, redirects, notices, lastAssistant } = await run(bash, calls, ["wait"]);

		expect(mock.calls).toHaveLength(11);
		expect(redirects).toHaveLength(5);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("loop-redirect limit");
		expect(lastAssistant).toMatchObject({
			stopReason: "aborted",
			errorMessage: expect.stringContaining("loop-redirect limit"),
		});
	});

	it("does not let interleaved idle waits reset consecutive redirects", async () => {
		const bash = mockTool("bash", "still failing");
		const idleWait: AgentTool = {
			name: "wait",
			label: "wait",
			description: "Mock idle wait",
			parameters: type({ "timeout?": "number" }),
			execute: async () => ({ content: [{ type: "text", text: "Wait limit reached." }], useless: true }),
		};
		const a: [string, Record<string, unknown>] = ["bash", { command: "pytest" }];
		const w: [string, Record<string, unknown>] = ["wait", {}];
		const { mock, redirects, lastAssistant } = await run([bash, idleWait], [a, a, w, a, w, a, a], ["wait"]);

		// Turn 2 (redir 1), turn 3 (idle wait, transparent), turn 4 (redir 2), turn 5 (idle wait), turn 6 (abort).
		expect(mock.calls).toHaveLength(6);
		expect(redirects).toHaveLength(2);
		expect(lastAssistant).toMatchObject({ stopReason: "aborted" });
	});

	it("resets escalation state on the next user prompt after a hard stop", async () => {
		const bash = mockTool("bash", "same");
		const mock = createMockModel({
			provider: "openai",
			responses: [
				toolCallResponse("bash", { command: "pytest" }, "p1-1"),
				toolCallResponse("bash", { command: "pytest" }, "p1-2"),
				toolCallResponse("bash", { command: "pytest" }, "p1-3"),
				toolCallResponse("bash", { command: "pytest" }, "p1-4"),
				toolCallResponse("bash", { command: "pytest" }, "p2-1"),
				{ content: ["Recovered on next prompt."] },
			],
		});
		const { session, settings } = harness.create({
			mock,
			model: mock,
			tools: [bash],
			agent: { convertToLlm },
			settings: {
				"todo.enabled": false,
				"model.toolCallLoopGuard.enabled": true,
				"model.toolCallLoopGuard.threshold": 2,
			},
		});
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);
		await session.prompt("first");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(4);
		const firstLast = [...session.agent.state.messages].reverse().find(m => m.role === "assistant");
		expect(firstLast).toMatchObject({ stopReason: "aborted" });

		await session.prompt("second");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(6);
		const secondLast = [...session.agent.state.messages].reverse().find(m => m.role === "assistant");
		expect(secondLast).toMatchObject({ stopReason: "stop" });
	});
});
