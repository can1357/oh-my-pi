import { beforeAll, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { type CustomMessage, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { formatWallTimeNotice } from "@oh-my-pi/pi-coding-agent/tools/details/bash";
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

	/**
	 * A `bash` stand-in answering each command with `output(command)`. With
	 * `wallTimeMs`, each run also reports a duration the way bash does: in its
	 * details and as the `[took …s]` notice ending its text.
	 */
	function shellTool(output: (command: string) => string, wallTimeMs?: () => number): AgentTool {
		return {
			...mockTool("bash", ""),
			execute: async (_toolCallId, params) => {
				const text = output(type({ command: "string" }).assert(params).command);
				if (!wallTimeMs) return { content: [{ type: "text", text }] };
				const ms = wallTimeMs();
				return {
					content: [{ type: "text", text: `${text}\n\n${formatWallTimeNotice(ms)}` }],
					details: { wallTimeMs: ms, wallTimeNoticeEmitted: true },
				};
			},
		};
	}

	/** `bash` calls cycling through `commands` for `turns` turns. */
	function cycleCalls(commands: readonly string[], turns: number): [string, Record<string, unknown>][] {
		return Array.from({ length: turns }, (_, i) => ["bash", { command: commands[i % commands.length]! }]);
	}

	/** Runs one prompt whose model makes `calls` in turn, then answers; returns the mock and the loop redirects. */
	async function run(
		tool: AgentTool,
		calls: [string, Record<string, unknown>][],
		exemptTools?: string[],
		guardSettings: Record<string, unknown> = {},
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
			tools: [tool],
			agent: { convertToLlm },
			settings: {
				"todo.enabled": false,
				"model.toolCallLoopGuard.enabled": true,
				"model.toolCallLoopGuard.threshold": 2,
				...(exemptTools && { "model.toolCallLoopGuard.exemptTools": exemptTools }),
				...guardSettings,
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

	it("redirects an A/B cycle whose calls keep returning the same results, however long each run took", async () => {
		const outputs: Record<string, string> = {
			"cargo test collapse_groups | tail -8": "test collapse_groups ... FAILED",
			"cargo test collapse_groups | tail -6": "test result: FAILED. 0 passed; 1 failed",
		};
		const commands = Object.keys(outputs);
		let runs = 0;
		const { mock, session, redirects } = await run(
			// Each `cargo test` run takes seconds, so each result ends with a different `[took …s]` notice.
			shellTool(
				command => outputs[command]!,
				() => 4_000 + 37 * ++runs,
			),
			cycleCalls(commands, 4),
		);

		expect(mock.calls).toHaveLength(5);
		expect(JSON.stringify(mock.calls[4]!.context.messages)).toContain("tool_call_loop_detected");
		expect(redirects).toHaveLength(1);
		expect(redirects[0]!.details).toMatchObject({
			kind: "tool_call_cycle",
			count: 4,
			stalled: true,
			cycle: commands.map(command => ({ argumentsSummary: JSON.stringify({ command }) })),
		});
		expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
	});

	it.each([
		{ scenario: "a repeated failing call", commands: ['grep -n "createRemoved" src/index.ts'], modelCalls: 5 },
		{
			scenario: "an A/B cycle",
			commands: ["sed -n '10,12p' src/code_map.rs", "grep -n '' src/code_map.rs | sed -n '9,12p'"],
			modelCalls: 7,
		},
	])("stops the run once $scenario has ignored stopAfter redirects", async ({ commands, modelCalls }) => {
		const { mock, session, redirects } = await run(
			shellTool(command => `${command}: (no output)\n\nCommand exited with code 1`),
			cycleCalls(commands, 20),
			undefined,
			{ "model.toolCallLoopGuard.stopAfter": 3 },
		);

		// Redirects at the threshold and the next two stalled turns; the turn after the third stops the run.
		expect(redirects).toHaveLength(3);
		expect(mock.calls).toHaveLength(modelCalls);
		const last = session.getLastAssistantMessage();
		expect(last?.stopReason).toBe("aborted");
		expect(last?.errorMessage).toContain("Stopped a tool-call loop");
	});

	it.each([
		{ scenario: "a repeated tail", commands: ["tail -n 1 build.log"] },
		{ scenario: "a sleep/tail cycle", commands: ["sleep 5", "tail -n 1 build.log"] },
	])("never stops or cycle-redirects polling of a growing log: $scenario", async ({ commands }) => {
		let lines = 0;
		const { mock, session, redirects } = await run(
			shellTool(command => (command.startsWith("tail") ? `[${++lines}/400] Compiling unit_${lines}.rs` : "")),
			cycleCalls(commands, 16),
			undefined,
			{ "model.toolCallLoopGuard.stopAfter": 1 },
		);

		expect(mock.calls).toHaveLength(17);
		expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
		for (const redirect of redirects) {
			expect(redirect.details).toMatchObject({ kind: "repeated_tool_call", stalled: false });
		}
	});

	it.each([
		{ scenario: "a repeated `gh pr checks` poll", commands: ["sleep 60 && gh pr checks 123"] },
		{
			scenario: "a `gh pr checks` / `gh run list` rotation",
			commands: ["sleep 60 && gh pr checks 123", "gh run list --branch fix -L 1"],
		},
	])("never stops a CI poll whose output stays the same at default settings: $scenario", async ({ commands }) => {
		const pending: Record<string, string> = {
			"sleep 60 && gh pr checks 123": "ci/test\tpending\t0\thttps://github.com/o/r/actions/runs/1",
			"gh run list --branch fix -L 1": "in_progress\tCI\tfix\tpush\t1\t1m",
		};
		let runs = 0;
		const { mock, session, redirects } = await run(
			// Every poll prints the same pending checks; only its `[took …s]` notice differs.
			shellTool(
				command => pending[command]!,
				() => 60_000 + 37 * ++runs,
			),
			cycleCalls(commands, 20),
		);

		// The repeated results mark the poll stalled, but `stopAfter` defaults to 0, so it only gets redirects.
		expect(mock.calls).toHaveLength(21);
		expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
		expect(redirects.length).toBeGreaterThan(0);
		for (const redirect of redirects) {
			expect(redirect.details).toMatchObject({ stalled: true });
		}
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
});
