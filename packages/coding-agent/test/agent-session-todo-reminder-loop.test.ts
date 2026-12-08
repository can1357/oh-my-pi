import { afterAll, afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, TextContent, ToolCall } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TodoTool, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { cfgTodoEnabled, cfgTodoReminders } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

/**
 * Regression coverage for the stop-time todo reminder. It used to append its
 * `<system-reminder>` and schedule `agent.continue()`, so a final answer that
 * left todos open started another turn with no user input. The contract now:
 * the reminder is context for the next user turn and MUST NOT start or extend a
 * turn after the final response.
 */
const sharedAuthStorage = createInMemoryAuthStorage();
sharedAuthStorage.keys.setRuntime("anthropic", "test-key");
const sharedModelRegistry = new ModelRegistry(sharedAuthStorage);

afterAll(() => {
	sharedAuthStorage.close();
});

describe("AgentSession stop-time todo reminder", () => {
	let tempDir: TempDir;
	let session: AgentSession;
	let sessionManager: SessionManager;
	let reminderAttempts: number[];
	let agentStarts: number;
	let continueSpy: Mock<typeof Agent.prototype.continue>;

	function textOnlyAssistantMessage(text = "paused at your instruction"): AssistantMessage {
		return {
			role: "assistant",
			content: [{ type: "text", text }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			usage: {
				input: 100,
				output: 20,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 120,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};
	}

	function emitTextOnlyStop(text?: string): void {
		const msg = textOnlyAssistantMessage(text);
		session.agent.emitExternalEvent({ type: "message_end", message: msg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [msg] });
	}

	function emitToolResult(toolName: string, details: Record<string, unknown> = {}): void {
		const toolCallId = `call_${toolName}_${Date.now()}_${Math.random()}`;
		const toolCall: ToolCall = { type: "toolCall", id: toolCallId, name: toolName, arguments: {} };
		const assistantMsg: AssistantMessage = {
			role: "assistant",
			content: [toolCall],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "toolUse",
			usage: {
				input: 50,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 60,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		};
		session.agent.emitExternalEvent({ type: "message_end", message: assistantMsg });
		const content: TextContent[] = [{ type: "text", text: "ok" }];
		session.agent.emitExternalEvent({
			type: "message_end",
			message: {
				role: "toolResult",
				toolCallId,
				toolName,
				content,
				isError: false,
				details,
				timestamp: Date.now(),
			},
		});
	}

	function todoReminderTranscriptEntry() {
		return sessionManager.getBranch().find(entry => {
			if (entry.type !== "message" || entry.message.role !== "developer") return false;
			const { content } = entry.message;
			if (!Array.isArray(content)) return false;
			return content.some(
				(item): item is TextContent =>
					item.type === "text" && item.text.includes("You stopped with 2 incomplete todo item(s):"),
			);
		});
	}

	/** The reminder is model context for the next user turn, never a new run. */
	function expectNoContinuation(): void {
		expect(continueSpy).not.toHaveBeenCalled();
		expect(agentStarts).toBe(0);
	}

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-todo-reminder-loop-");
		sessionManager = SessionManager.inMemory(tempDir.path());

		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic model to exist");

		const settings = Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": true,
			"todo.reminders": true,
			"todo.remindersMax": 3,
		});
		const toolSession: ToolSession = {
			cwd: tempDir.path(),
			hasUI: false,
			getSessionFile: () => sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			settings,
		};
		const todoTool = new TodoTool(toolSession);

		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [todoTool],
				messages: [],
			},
		});

		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry: sharedModelRegistry,
			toolRegistry: new Map([["todo", todoTool as AgentTool]]),
		});

		reminderAttempts = [];
		agentStarts = 0;
		session.subscribe((event: AgentSessionEvent) => {
			if (event.type === "todo_reminder") reminderAttempts.push(event.attempt);
			if (event.type === "agent_start") agentStarts++;
		});
		continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();

		session.setTodoPhases([
			{
				name: "Pending review",
				tasks: [
					{ content: "Slice 81", status: "pending" },
					{ content: "Slice 82", status: "pending" },
				],
			},
		]);
	});

	afterEach(async () => {
		await session.dispose();
		try {
			await tempDir.remove();
		} catch {}
		vi.restoreAllMocks();
	});

	it("does not start a turn after a final answer that leaves todos unfinished", async () => {
		emitTextOnlyStop("Finished slice 81. Slice 82 is still open.");
		await session.waitForIdle();

		expect(reminderAttempts).toEqual([1]);
		expect(todoReminderTranscriptEntry()).toBeDefined();
		expectNoContinuation();
	});

	it("stays silent when todo is not in the active roster", async () => {
		await session.setActiveToolsByName([]);
		expect(session.getActiveToolNames()).not.toContain("todo");

		emitTextOnlyStop();
		await session.waitForIdle();

		expect(reminderAttempts).toEqual([]);
		expect(todoReminderTranscriptEntry()).toBeUndefined();
		expectNoContinuation();
	});

	it("stays silent while the goal is budget-limited", async () => {
		const now = Date.now();
		session.setGoalModeState({
			enabled: true,
			mode: "active",
			goal: {
				id: "goal-1",
				objective: "explore the UI",
				status: "budget-limited",
				tokenBudget: 100_000,
				tokensUsed: 156_977,
				timeUsedSeconds: 98,
				createdAt: now,
				updatedAt: now,
			},
		});

		emitTextOnlyStop("budget reached; summary of progress");
		await session.waitForIdle();

		expect(reminderAttempts).toEqual([]);
		expect(todoReminderTranscriptEntry()).toBeUndefined();
		expectNoContinuation();
	});

	it.each(["roster", "todo.reminders", "todo.enabled"] as const)(
		"waits for progress across disabling and re-enabling %s",
		async control => {
			emitTextOnlyStop();
			await session.waitForIdle();
			expect(reminderAttempts).toEqual([1]);

			if (control === "roster") await session.setActiveToolsByName([]);
			else (control === "todo.enabled" ? cfgTodoEnabled : cfgTodoReminders).override(session.settings, false);
			emitTextOnlyStop();
			await session.waitForIdle();
			expect(reminderAttempts).toEqual([1]);

			if (control === "roster") await session.setActiveToolsByName(["todo"]);
			else (control === "todo.enabled" ? cfgTodoEnabled : cfgTodoReminders).override(session.settings, true);
			expect(session.getActiveToolNames()).toContain("todo");
			emitTextOnlyStop();
			await session.waitForIdle();
			expect(reminderAttempts).toEqual([1]);

			emitToolResult("todo", { phases: session.getTodoPhases() });
			emitTextOnlyStop();
			await session.waitForIdle();
			expect(reminderAttempts).toEqual([1, 2]);
			expectNoContinuation();
		},
	);

	it("does not remind when the assistant yields with a user-facing question", async () => {
		emitTextOnlyStop("I need your feedback before continuing. Which trade-off should I optimize for?");
		await session.waitForIdle();

		expect(reminderAttempts).toEqual([]);
		expect(todoReminderTranscriptEntry()).toBeUndefined();
		expectNoContinuation();
	});

	it.each(["**What should I do next?**", "*What should I do next?*", "***What should I do next?***"])(
		"does not remind when the assistant emphasizes its own question: %s",
		async text => {
			emitTextOnlyStop(text);
			await session.waitForIdle();

			expect(reminderAttempts).toEqual([]);
			expect(todoReminderTranscriptEntry()).toBeUndefined();
			expectNoContinuation();
		},
	);

	it("still reminds when the assistant strikes through its own question", async () => {
		emitTextOnlyStop("~~What should I do next?~~");
		await session.waitForIdle();

		expect(reminderAttempts).toEqual([1]);
		expect(todoReminderTranscriptEntry()).toBeDefined();
		expectNoContinuation();
	});

	it("does not remind when the assistant yields with a non-English (Chinese) question", async () => {
		emitTextOnlyStop("我遇到一个需要你决定的问题：是否应该继续删除旧的配置文件？");
		await session.waitForIdle();

		expect(reminderAttempts).toEqual([]);
		expect(todoReminderTranscriptEntry()).toBeUndefined();
		expectNoContinuation();
	});

	it.each([
		"Go with A?",
		[
			"Next question, which decides the sandbox: **do your prototypes need network access?**",
			"",
			"1. **Fully offline.** Inline CSS and JS only.",
			"2. **Read-only CDN access.** Load scripts, styles, fonts and images over HTTPS.",
			"3. **Unrestricted.** Anything the page asks for.",
			"",
			"I'd recommend 2. Offline mode would break mocks that use CDN assets.",
		].join("\n"),
		"Which approach?\n1. MCP tool\n2. Markdown fence\n\nI recommend the MCP tool.",
	])("does not remind on an unanswered choice prompt: %s", async text => {
		emitTextOnlyStop(text);
		await session.waitForIdle();

		expect(reminderAttempts).toEqual([]);
		expect(todoReminderTranscriptEntry()).toBeUndefined();
		expectNoContinuation();
	});

	it.each([
		// A closing status paragraph after a permission request does not answer it (#15986).
		"This is implementation scope, so I did not start it myself. If you confirm, I'll hand these tickets to subagents.\n\nRepository unchanged, no commits.",
		"Revert them or keep them in the working tree? Separately, tell me whether to commit the docs.",
		"The migration is staged. Once you allow it, I'll run the backfill.",
		"Blocked on credentials. Then message me, I'll continue from step 1.",
		// Non-English: a question one sentence from the end, followed by an imperative the
		// detector has no lexicon for.
		"Три агента остановлены, правки не проверены. Откатить их или оставить в рабочей копии? Отдельно скажите, коммитить ли документацию.",
		"Откатить их или оставить в рабочей копии?\nОтдельно скажите, коммитить ли документацию.",
	])("does not remind when the closing paragraph hands a decision to the user: %s", async text => {
		emitTextOnlyStop(text);
		await session.waitForIdle();

		expect(reminderAttempts).toEqual([]);
		expect(todoReminderTranscriptEntry()).toBeUndefined();
		expectNoContinuation();
	});

	it.each([
		"**What's next?**\n\nI'll continue with slice 82.",
		"Which configuration should this use? Use the existing default; the todo items still need work.",
		"Let me continue with slice 82.",
		// A one-line paragraph after a question may be its answer.
		"Do you need to update anything?\n\nNo, the configuration remains compatible.",
		"Finally, answer validation is complete.",
	])("still reminds when no request is left open: %s", async text => {
		emitTextOnlyStop(text);
		await session.waitForIdle();

		expect(reminderAttempts).toEqual([1]);
		expect(todoReminderTranscriptEntry()).toBeDefined();
		expectNoContinuation();
	});

	it("still reminds unfinished work after a question-headed status list", async () => {
		emitTextOnlyStop("Finished slice 81.\n\n**What's left?**\n- Slice 82\n- Slice 83");
		await session.waitForIdle();

		expect(reminderAttempts).toEqual([1]);
		expect(todoReminderTranscriptEntry()).toBeDefined();
		expectNoContinuation();
	});

	it("still reminds when the assistant answers its own prompt-shaped question", async () => {
		emitTextOnlyStop(
			"Which configuration should this use?\nUse the existing default; the remaining todo items still need work.",
		);
		await session.waitForIdle();

		expect(reminderAttempts).toEqual([1]);
		expect(todoReminderTranscriptEntry()).toBeDefined();
		expectNoContinuation();
	});

	it("still reminds when ordinary prose contains answer", async () => {
		emitTextOnlyStop("Final answer: I summarized the work completed so far, but the todo items remain open.");
		await session.waitForIdle();

		expect(reminderAttempts).toEqual([1]);
		expect(todoReminderTranscriptEntry()).toBeDefined();
		expectNoContinuation();
	});

	it("still reminds when TypeScript optional syntax appears in the assistant tail", async () => {
		emitTextOnlyStop("Tail note: the interface includes foo?: string, but the todo items remain open.");
		await session.waitForIdle();

		expect(reminderAttempts).toEqual([1]);
		expect(todoReminderTranscriptEntry()).toBeDefined();
		expectNoContinuation();
	});

	it("does not re-escalate on repeated stops without tool-level progress", async () => {
		emitTextOnlyStop();
		await session.waitForIdle();
		emitTextOnlyStop("paused at your instruction");
		await session.waitForIdle();

		expect(reminderAttempts).toEqual([1]);
		expectNoContinuation();
	});

	it("re-escalates after the agent makes tool-level progress between stops", async () => {
		emitTextOnlyStop();
		await session.waitForIdle();
		expect(reminderAttempts).toEqual([1]);

		emitToolResult("todo", { phases: session.getTodoPhases() });
		emitTextOnlyStop();
		await session.waitForIdle();

		expect(reminderAttempts).toEqual([1, 2]);
		expectNoContinuation();
	});
});
