/**
 * A todo failure remains actionable until its own retry succeeds. Later,
 * unrelated mutations must not discard it or replay its old list snapshot.
 */
import { describe, expect, it } from "bun:test";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { isSessionSettled } from "@oh-my-pi/pi-coding-agent/session/session-settle";
import { TodoTool } from "@oh-my-pi/pi-coding-agent/tools";
import { nestedChain } from "../../ai/test/helpers/deep-nesting";
import { messageTexts, toolCallResponse, useSessionHarness } from "./helpers/agent-session-8";

const REMINDER_MARKER = "todo failed, so todo progress is not visible to the user.";

interface Case {
	name: string;
	/** `[call id, todo args]` turns of the first prompt, which then ends with a text answer. */
	calls: Array<[string, Record<string, unknown>]>;
	/** Task contents per phase after the run; completed tasks carry a `✓` suffix. */
	phases: string[][];
	/** Call whose diagnostic is the one reminder delivered with the next prompt; omitted = no reminder. */
	remindedOf?: string;
	/** Calls whose diagnostics must not appear in that reminder. */
	notRemindedOf?: string[];
	/** Text that must not appear in that reminder (stale list snapshot). */
	notInReminder?: string;
}

const missingItems: [string, Record<string, unknown>] = ["todo-fail", { op: "append", phase: "Build" }];
const duplicate: [string, Record<string, unknown>] = [
	"todo-duplicate",
	{ op: "append", phase: "Ship", items: ["Write code"] },
];
const retry: [string, Record<string, unknown>] = ["todo-retry", { op: "append", phase: "Build", items: ["Add tests"] }];

const cases: Case[] = [
	{
		name: "drops the reminder only after its append retry succeeds",
		calls: [missingItems, retry],
		phases: [["Write code", "Add tests"], ["Release"]],
	},
	// A tool call's arguments are any JSON, as deep as JSON.parse reads; matching a retry to its failure walks them.
	// `done` keeps an undeclared key (`init` and `append` refuse one), so the deep value reaches the match.
	{
		name: "drops the reminder after a retry whose arguments nest past JSON.stringify's reach",
		calls: [
			["todo-fail", { note: nestedChain(), op: "done", task: "Missing task" }],
			["todo-retry", { note: nestedChain(), op: "done", task: "Write code" }],
		],
		phases: [["Write code ✓"], ["Release"]],
	},
	{
		name: "settles after a terminal todo error and delivers the reminder with the next prompt",
		calls: [missingItems],
		phases: [["Write code"], ["Release"]],
		remindedOf: "todo-fail",
	},
	{
		name: "preserves an uncorrected failure across a view",
		calls: [missingItems, ["todo-view", { op: "view" }]],
		phases: [["Write code"], ["Release"]],
		remindedOf: "todo-fail",
	},
	{
		name: "preserves an uncorrected failure after an unrelated mutation without a stale list",
		calls: [missingItems, ["todo-unrelated", { op: "done", task: "Release" }]],
		phases: [["Write code"], ["Release ✓"]],
		remindedOf: "todo-fail",
		notInReminder: "Release",
	},
	{
		name: "keeps only the failed operation that has not been retried",
		calls: [missingItems, duplicate, retry],
		phases: [["Write code", "Add tests"], ["Release"]],
		remindedOf: "todo-duplicate",
		notRemindedOf: ["todo-fail"],
	},
	{
		name: "clears every exact retry failure before considering an older failure of the same op",
		calls: [
			missingItems,
			duplicate,
			["todo-duplicate-again", duplicate[1]],
			["todo-remove", { op: "rm", task: "Write code" }],
			["todo-exact-retry", duplicate[1]],
		],
		phases: [[], ["Release", "Write code"]],
		remindedOf: "todo-fail",
		notRemindedOf: ["todo-duplicate"],
	},
	{
		name: "drops reminders when retries correct other invalid arguments",
		calls: [
			missingItems,
			["todo-placeholder", { op: "done", task: "task-1" }],
			retry,
			["todo-task-retry", { op: "done", task: "Release" }],
		],
		phases: [["Write code", "Add tests"], ["Release ✓"]],
	},
];

describe("AgentSession todo-error reminder", () => {
	const harness = useSessionHarness();

	it.each(cases)("$name", async ({ calls, phases, remindedOf, notRemindedOf = [], notInReminder }) => {
		const firstRun: MockResponse[] = calls.map(([id, args]) => toolCallResponse("todo", args, id));
		const settings = { "todo.reminders": false, "tools.commands": false };
		const todo = new TodoTool({
			cwd: harness.cwd,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(settings),
			getTodoPhases: () => session.getTodoPhases(),
			setTodoPhases: next => session.setTodoPhases(next),
		});
		const { session, mock, agent } = harness.create({
			mock: { responses: [...firstRun, { content: ["Gave up"] }, { content: ["Next answer"] }] },
			settings,
			tools: [todo],
			agent: { convertToLlm },
		});
		session.setTodoPhases([
			{ name: "Build", tasks: [{ content: "Write code", status: "in_progress" }] },
			{ name: "Ship", tasks: [{ content: "Release", status: "pending" }] },
		]);

		await session.prompt("Plan more work");
		await session.waitForIdle();
		expect({ settled: isSessionSettled(session), queued: session.queuedMessageCount }).toEqual({
			settled: true,
			queued: 0,
		});
		await session.prompt("Next request");
		await session.waitForIdle();

		expect(
			session
				.getTodoPhases()
				.map(phase => phase.tasks.map(task => (task.status === "completed" ? `${task.content} ✓` : task.content))),
		).toEqual(phases);
		const reminders = mock.calls
			.at(-1)!
			.context.messages.filter(message => message.role === "developer")
			.flatMap(message => messageTexts([message]))
			.filter(text => text.includes(REMINDER_MARKER));
		/** First line of the call's failed tool result: its diagnostic (the todo snapshot after it may be stale). */
		const diagnostic = (toolCallId: string) => {
			const result = agent.state.messages.find(
				message => message.role === "toolResult" && message.toolCallId === toolCallId,
			);
			if (result?.role !== "toolResult" || !result.isError) throw new Error(`Expected ${toolCallId} to fail`);
			const line = result.content.find(part => part.type === "text")?.text.split("\n", 1)[0];
			if (!line?.trim()) throw new Error(`Expected a diagnostic for ${toolCallId}`);
			return line;
		};
		if (!remindedOf) {
			expect(reminders).toEqual([]);
			return;
		}
		expect(reminders).toHaveLength(1);
		expect(reminders[0]).toContain(diagnostic(remindedOf));
		for (const id of notRemindedOf) expect(reminders[0]).not.toContain(diagnostic(id));
		if (notInReminder) expect(reminders[0]).not.toContain(notInReminder);
	});
});
