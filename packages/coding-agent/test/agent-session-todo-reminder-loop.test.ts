import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { TextContent } from "@oh-my-pi/pi-ai";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { cfgTodoEnabled, cfgTodoReminders } from "@oh-my-pi/pi-coding-agent/tools/settings";
import {
	createTodoSession,
	disposeTestSessions,
	emitTextStop,
	emitToolRoundTrip,
	type TodoTestSession,
} from "./helpers/t-agent-session-7";

/**
 * Regression coverage for issue #2590: a todo reminder scheduled `agent.continue()`, so a text-only
 * acknowledgement triggered another `agent_end` and escalated 1/3 → 2/3 → 3/3 with no user input.
 * A reminder MUST NOT escalate inside a self-continuation chain unless the agent produced a
 * tool-level result between the prior reminder and the next stop.
 */
describe("AgentSession todo reminder self-continuation suppression", () => {
	let session: AgentSession;
	let reminders: number[];
	let harness: TodoTestSession;

	beforeEach(() => {
		harness = createTodoSession(["Slice 81", "Slice 82"]);
		({ session, reminders } = harness);
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await disposeTestSessions();
	});

	function reminderEntry() {
		return harness.sessionManager.getBranch().find(entry => {
			if (entry.type !== "message" || entry.message.role !== "developer") return false;
			const { content } = entry.message;
			return (
				Array.isArray(content) &&
				content.some(
					(item): item is TextContent =>
						item.type === "text" && item.text.includes("You stopped with 2 incomplete todo item(s):"),
				)
			);
		});
	}

	async function stop(text?: string) {
		emitTextStop(session, text);
		await session.waitForIdle();
	}

	it.each([
		"paused at your instruction",
		"~~What should I do next?~~",
		"**What's next?**\n\nI'll continue with slice 82.",
		"Which configuration should this use? Use the existing default; the todo items still need work.",
		"Which configuration should this use?\nUse the existing default; the remaining todo items still need work.",
		"Let me continue with slice 82.",
		// A one-line paragraph after a question may be its answer.
		"Do you need to update anything?\n\nNo, the configuration remains compatible.",
		"Finally, answer validation is complete.",
		"Finished slice 81.\n\n**What's left?**\n- Slice 82\n- Slice 83",
		"Final answer: I summarized the work completed so far, but the todo items remain open.",
		"Tail note: the interface includes foo?: string, but the todo items remain open.",
	])("reminds, records it in the transcript, and continues when no request is left open: %s", async text => {
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		await stop(text);
		expect(reminders).toEqual([1]);
		expect(reminderEntry()?.type).toBe("message");
		expect(continueSpy).toHaveBeenCalledTimes(1);
	});

	it.each([
		"I need your feedback before continuing. Which trade-off should I optimize for?",
		"**What should I do next?**",
		"*What should I do next?*",
		"***What should I do next?***",
		"我遇到一个需要你决定的问题：是否应该继续删除旧的配置文件？",
		// Unanswered choice prompts.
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
		// A recommendation closing a question round leaves the decision open (#17253).
		"Which approach?\n\nI recommend the second.",
		"❓ **Q1** - **Baseline**: Should the audit use each repo's current `miniprogram` branch?\n\n➡️ Recommended: accept. This keeps the current implementation separate from unmerged work.",
		"❓ **Q5** - **回滚**：是否保留旧接口？\n\n➡️ 保留。\n\n---\n\n❓ **Q6** - **上线文档**：是否按生产零停机、可灰度、可回滚编写？\n\n➡️ 推荐接受。",
		"❓ **Q2** - **Transport**: Which transport should the bridge use?\n\n- stdio\n- HTTP\n\n➡️ stdio",
		// A closing status paragraph after a permission request does not answer it (#15986).
		"This is implementation scope, so I did not start it myself. If you confirm, I'll hand these tickets to subagents.\n\nRepository unchanged, no commits.",
		"Revert them or keep them in the working tree? Separately, tell me whether to commit the docs.",
		"The migration is staged. Once you allow it, I'll run the backfill.",
		"Blocked on credentials. Then message me, I'll continue from step 1.",
		// A question one sentence from the end, followed by an imperative the detector has no lexicon for.
		"Три агента остановлены, правки не проверены. Откатить их или оставить в рабочей копии? Отдельно скажите, коммитить ли документацию.",
		"Откатить их или оставить в рабочей копии?\nОтдельно скажите, коммитить ли документацию.",
	])("does not remind or continue when the stop hands a decision to the user: %s", async text => {
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		await stop(text);
		expect(reminders).toEqual([]);
		expect(reminderEntry()).toBeUndefined();
		expect(continueSpy).not.toHaveBeenCalled();
	});

	it.each([
		["todo is not in the active roster", () => session.setActiveToolsByName([])],
		[
			"the goal is budget-limited",
			() =>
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
						createdAt: Date.now(),
						updatedAt: Date.now(),
					},
				}),
		],
	])("stays silent while %s", async (_label, setup) => {
		await setup();
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		await stop();
		expect(reminders).toEqual([]);
		expect(reminderEntry()).toBeUndefined();
		expect(continueSpy).not.toHaveBeenCalled();
	});

	it("stays silent after the agent pauses its goal, until the next prompt starts a new cycle", async () => {
		session.setGoalModeState({
			enabled: true,
			mode: "active",
			goal: {
				id: "goal-1",
				objective: "explore the UI",
				status: "active",
				tokensUsed: 0,
				timeUsedSeconds: 0,
				createdAt: Date.now(),
				updatedAt: Date.now(),
			},
		});
		await session.goalRuntime.pauseGoal();
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
		await stop();
		expect(reminders).toEqual([]);
		expect(continueSpy).not.toHaveBeenCalled();

		// The goal stays parked, but a new prompt is ordinary work: reminders apply again.
		vi.spyOn(session.agent, "prompt").mockResolvedValue();
		await session.prompt("unrelated task");
		await stop();
		expect(reminders).toEqual([1]);
		expect(continueSpy).toHaveBeenCalledTimes(1);
	});

	it.each(["roster", "todo.reminders", "todo.enabled"] as const)(
		"waits for progress across disabling and re-enabling %s",
		async control => {
			const toggle = async (on: boolean) => {
				if (control === "roster") await session.setActiveToolsByName(on ? ["todo"] : []);
				else (control === "todo.enabled" ? cfgTodoEnabled : cfgTodoReminders).override(session.settings, on);
			};
			const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();
			await stop();
			expect(reminders).toEqual([1]);

			await toggle(false);
			await stop();
			await toggle(true);
			expect(session.getActiveToolNames()).toContain("todo");
			await stop();
			expect(reminders).toEqual([1]);
			expect(continueSpy).toHaveBeenCalledTimes(1);

			emitToolRoundTrip(session, "todo", { details: { phases: session.getTodoPhases() } });
			await stop();
			expect(reminders).toEqual([1, 2]);
			expect(continueSpy).toHaveBeenCalledTimes(2);
		},
	);

	it("fires exactly one reminder per user pause when the agent only acknowledges", async () => {
		vi.spyOn(session.agent, "continue").mockImplementation(async () => emitTextStop(session));
		await stop();
		expect(reminders).toEqual([1]);
	});

	it("re-escalates after the agent makes tool-level progress between stops", async () => {
		let continues = 0;
		vi.spyOn(session.agent, "continue").mockImplementation(async () => {
			// The first continuation does real work; later ones are bare acks that must not escalate.
			if (++continues === 1) emitToolRoundTrip(session, "todo", { details: { phases: session.getTodoPhases() } });
			emitTextStop(session);
		});
		await stop();
		expect(reminders).toEqual([1, 2]);
	});
});
