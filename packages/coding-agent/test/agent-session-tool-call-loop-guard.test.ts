import { beforeAll, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { type CustomMessage, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { stubTool, toolCallResponse, useSessionHarness } from "./helpers/agent-session-8";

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
	function run(tool: AgentTool, calls: [string, Record<string, unknown>][], exemptTools?: string[]) {
		return runResponses(
			tool,
			calls.map(([name, args], i) => toolCallResponse(name, args, `tc-${i}`)),
			exemptTools,
		);
	}

	async function runResponses(tool: AgentTool, responses: MockResponse[], exemptTools?: string[]) {
		const mock = createMockModel({
			provider: "openai",
			responses: [...responses, { content: ["Done."] }],
		});
		const { session, settings } = harness.create({
			mock,
			model: mock,
			tools: [tool],
			agent: { convertToLlm },
			settings: {
				"todo.enabled": false,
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
			scenario: "two alternating batches of Git checks",
			batches: [
				["git status", "ls .git/modules"],
				["git -C worktree status", "ls .git/worktrees"],
			],
			result: "Git metadata unavailable",
		},
		{
			scenario: "three alternating batches of source reads",
			batches: [
				["sed -n '1,40p' cache.cpp", "sed -n '50,80p' cache.h"],
				["sed -n '80,120p' cache.cpp", "sed -n '90,120p' cache.h"],
				["sed -n '150,190p' cache.cpp", "sed -n '140,170p' cache.h"],
			],
			result: "unchanged source",
		},
		{
			scenario: "four alternating Git checks",
			batches: [["git status"], ["git diff --stat"], ["git worktree list"], ["git branch --show-current"]],
			result: "unchanged repository",
		},
	])("sends a redirect when the model repeats $scenario", async ({ batches, result }) => {
		const responses: MockResponse[] = [...batches, ...batches].map(commands => ({
			content: commands.map(command => ({ type: "toolCall", name: "bash", arguments: { command } })),
		}));
		const { mock, redirects } = await runResponses(mockTool("bash", result), responses);

		expect(mock.calls).toHaveLength(responses.length + 1);
		expect(JSON.stringify(mock.calls[responses.length - 1]!.context.messages)).not.toContain(
			"tool_call_loop_detected",
		);
		expect(JSON.stringify(mock.calls[responses.length]!.context.messages)).toContain(
			"Stop repeating this sequence of tool calls.",
		);
		expect(redirects).toHaveLength(1);
		expect(redirects[0]?.details).toEqual({ kind: "tool_call_cycle", period: batches.length });
	});

	it("lets a repeated fingerprint continue when the surrounding model output differs", async () => {
		const commands = ["git status", "git diff --stat", "git status", "git worktree list"];
		const calls: [string, Record<string, unknown>][] = commands.map(command => ["bash", { command }]);
		const { mock, redirects } = await run(mockTool("bash", "unchanged"), calls);

		expect(mock.calls).toHaveLength(calls.length + 1);
		expect(redirects).toHaveLength(0);
	});

	it("counts a cycle only after both the model's text and calls repeat", async () => {
		const first = toolCallResponse("bash", { command: "git status" }, "status-0");
		const second = toolCallResponse("bash", { command: "git worktree list" }, "worktrees-0");
		const responses: MockResponse[] = [first, { content: ["I'll try checking the worktrees.", ...second.content!] }];
		for (const copy of [1, 2]) {
			responses.push(
				toolCallResponse("bash", { command: "git status" }, `status-${copy}`),
				toolCallResponse("bash", { command: "git worktree list" }, `worktrees-${copy}`),
			);
		}
		const { mock, redirects } = await runResponses(mockTool("bash", "unchanged"), responses);

		expect(JSON.stringify(mock.calls[4]!.context.messages)).not.toContain("tool_call_loop_detected");
		expect(JSON.stringify(mock.calls[6]!.context.messages)).toContain("tool_call_loop_detected");
		expect(redirects).toHaveLength(1);
	});

	it("does not carry cycle history over after a provider error ends the request", async () => {
		const { mock, session } = await runResponses(mockTool("bash", "unchanged"), [
			toolCallResponse("bash", { command: "git status" }, "first-status"),
			toolCallResponse("bash", { command: "git worktree list" }, "first-worktrees"),
			{ stopReason: "error", errorMessage: "Mock provider failed" },
			toolCallResponse("bash", { command: "git status" }, "next-status"),
			toolCallResponse("bash", { command: "git worktree list" }, "next-worktrees"),
		]);
		expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });

		await session.prompt("start a separate request");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(6);
		expect(JSON.stringify(mock.calls.at(-1)!.context.messages)).not.toContain("tool_call_loop_detected");
		expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});

	it("releases cycle history when a new session interrupts a request", async () => {
		const thirdTurn = Promise.withResolvers<void>();
		const mock = createMockModel({
			provider: "openai",
			responses: [
				toolCallResponse("first", {}, "old-first"),
				toolCallResponse("second", {}, "old-second"),
				async (_context, options) => {
					const signal = options!.signal!;
					const stopped = Promise.withResolvers<void>();
					signal.addEventListener("abort", () => stopped.resolve(), { once: true });
					thirdTurn.resolve();
					if (!signal.aborted) await stopped.promise;
					return { content: ["Aborted."] };
				},
				toolCallResponse("first", {}, "new-first"),
				toolCallResponse("second", {}, "new-second"),
				{ content: ["Done."] },
			],
		});
		const { session, settings } = harness.create({
			mock,
			model: mock,
			tools: [stubTool("first"), stubTool("second")],
			agent: { convertToLlm },
			settings: { "todo.enabled": false, "model.toolCallLoopGuard.threshold": 2 },
		});
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);
		const running = session.prompt("first request");
		await thirdTurn.promise;
		expect(await session.newSession()).toBe(true);
		await running;
		expect(mock.calls).toHaveLength(3);

		await session.prompt("second request");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(6);
		expect(JSON.stringify(mock.calls.at(-1)!.context.messages)).not.toContain("tool_call_loop_detected");
	});

	it("gives a queued user follow-up its own cycle redirect", async () => {
		const providerStarted = Promise.withResolvers<void>();
		const deliverFirstTurn = Promise.withResolvers<void>();
		const cycle = (label: string) =>
			["first", "second", "first", "second"].map((tool, index) => toolCallResponse(tool, {}, `${label}-${index}`));
		const first = cycle("initial");
		const mock = createMockModel({
			provider: "openai",
			responses: [
				async () => {
					providerStarted.resolve();
					await deliverFirstTurn.promise;
					return first[0]!;
				},
				...first.slice(1),
				{ content: ["Done with initial task."] },
				...cycle("follow-up"),
				{ content: ["Done with follow-up."] },
			],
		});
		const { session, settings } = harness.create({
			mock,
			model: mock,
			tools: [stubTool("first"), stubTool("second")],
			agent: { convertToLlm },
			settings: { "todo.enabled": false, "model.toolCallLoopGuard.threshold": 2 },
		});
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);
		let runs = 0;
		const unsubscribe = session.subscribe(event => {
			if (event.type === "agent_start") runs++;
		});

		try {
			const running = session.prompt("initial task");
			await providerStarted.promise;
			try {
				await session.followUp("queued follow-up");
			} finally {
				deliverFirstTurn.resolve();
			}
			await running;
			await session.waitForIdle();

			expect(runs).toBe(1);
			expect(mock.calls).toHaveLength(10);
			const redirects = session.sessionManager
				.getEntries()
				.flatMap(entry =>
					entry.type === "custom_message" && entry.customType === "tool-call-loop-redirect" ? [entry.details] : [],
				);
			expect(redirects).toEqual([
				{ kind: "tool_call_cycle", period: 2 },
				{ kind: "tool_call_cycle", period: 2 },
			]);
			expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		} finally {
			unsubscribe();
		}
	});

	it("keeps cycle history across paused commentary", async () => {
		const pause: MockResponse = {
			content: ["Still checking."],
			stopReason: "stop",
			stopDetails: { type: "pause_turn" },
		};
		const commands = ["git status", "git worktree list", "git status", "git worktree list", "git status"];
		const responses = commands.flatMap((command, index) => [
			toolCallResponse("bash", { command }, `pause-tools-${index}`),
			pause,
		]);
		const { mock, redirects } = await runResponses(mockTool("bash", "unchanged"), responses);

		expect(mock.calls).toHaveLength(responses.length + 1);
		expect(redirects.map(redirect => redirect.details)).toEqual([{ kind: "tool_call_cycle", period: 2 }]);
		expect(JSON.stringify(mock.calls[responses.length - 1]!.context.messages)).toContain("tool_call_loop_detected");
	});

	it.each([{ split: true }, { split: false }])(
		"honors changing commentary in a cycle (separate pause: $split)",
		async ({ split }) => {
			const responses = Array.from({ length: 8 }, (_, index) => {
				const text = `Checking item ${index}.`;
				const command = index % 2 === 0 ? "git status" : "git worktree list";
				const call = toolCallResponse("bash", { command }, `commentary-tool-${index}`);
				const pause: MockResponse = { content: [text], stopDetails: { type: "pause_turn" } };
				return split ? [pause, call] : [{ content: [text, ...call.content!] }];
			}).flat();
			const { mock, session, redirects } = await runResponses(mockTool("bash", "unchanged"), responses);

			expect(mock.calls).toHaveLength(responses.length + 1);
			expect(redirects).toHaveLength(0);
			expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		},
	);

	it("escalates a confirmed multi-turn cycle even when it ends on an identical-call streak", async () => {
		const commands = ["git status", "git status", "git worktree list", "git worktree list"];
		const calls: [string, Record<string, unknown>][] = Array.from({ length: 16 }, (_, index) => [
			"bash",
			{ command: commands[index % commands.length] },
		]);
		const { mock, session, redirects } = await run(mockTool("bash", "unchanged"), calls);

		expect(mock.calls).toHaveLength(calls.length);
		expect(redirects.map(redirect => redirect.details)).toContainEqual({ kind: "tool_call_cycle", period: 4 });
		expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
	});

	it("warns for a different ring and stops when that ring repeats", async () => {
		const first = ["a", "b", "c", "d"];
		const second = ["a", "c", "b", "d"];
		const blocks = [first, second, second];
		const calls: [string, Record<string, unknown>][] = blocks.flatMap(block =>
			[...block, ...block].map(command => ["bash", { command }]),
		);
		const { mock, session, redirects } = await run(mockTool("bash", "unchanged"), calls);

		expect(mock.calls).toHaveLength(calls.length);
		expect(redirects.map(redirect => redirect.details)).toEqual([
			{ kind: "tool_call_cycle", period: 4 },
			{ kind: "tool_call_cycle", period: 4 },
		]);
		expect(session.agent.state.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorFromAgentLoop: true,
		});
	});

	it.each([{ resultsChange: false }, { resultsChange: true }])(
		"stops continued cycles after a redirect (tool results change: $resultsChange)",
		async ({ resultsChange }) => {
			const status: [string, Record<string, unknown>] = ["bash", { command: "git status" }];
			const worktrees: [string, Record<string, unknown>] = ["bash", { command: "git worktree list" }];
			const calls = [status, worktrees, status, worktrees, status, worktrees, status, worktrees];
			let resultNumber = 0;
			const tool: AgentTool = {
				...mockTool("bash", ""),
				execute: async () => ({
					content: [{ type: "text", text: resultsChange ? `Observed result ${++resultNumber}` : "unchanged" }],
				}),
			};
			const { mock, session, redirects } = await run(tool, calls);

			expect(mock.calls).toHaveLength(calls.length);
			expect(JSON.stringify(mock.calls[4]!.context.messages)).toContain("tool_call_loop_detected");
			expect(redirects).toHaveLength(1);
			expect(session.agent.state.messages.at(-1)).toMatchObject({
				role: "assistant",
				stopReason: "error",
				errorFromAgentLoop: true,
				errorMessage: expect.stringContaining("continued after a loop redirect"),
			});

			await session.prompt("new request");
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(calls.length + 1);
			expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		},
	);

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
