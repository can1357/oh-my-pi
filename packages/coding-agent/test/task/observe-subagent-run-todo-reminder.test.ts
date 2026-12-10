import { afterEach, expect, it } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { observeSubagentRun } from "@oh-my-pi/pi-coding-agent/task/executor";
import { TodoTool } from "@oh-my-pi/pi-coding-agent/tools";
import { createTestSession, disposeTestSessions, harnessDir } from "../helpers/t-agent-session-7";

afterEach(async () => {
	await disposeTestSessions();
});

// Regression: the run monitor reads the session's real event order around a todo reminder. If the
// reminder's own message ever surfaced as loop input, the reply would close before its `todo` call
// and the closing line would replace the report again.
it("keeps a run's report when a real todo reminder's reply only marks the todo done", async () => {
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": true,
		"todo.reminders": true,
	});
	const todo = new TodoTool({
		cwd: harnessDir().path(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getTodoPhases: () => harness.session.getTodoPhases(),
		setTodoPhases: phases => harness.session.setTodoPhases(phases),
		settings,
	}) as unknown as AgentTool;
	const harness = createTestSession({ settings, tools: [todo], config: { toolRegistry: new Map([["todo", todo]]) } });
	const { session } = harness;
	session.setTodoPhases([{ name: "Work", tasks: [{ content: "Check line 42", status: "pending" }] }]);
	harness.mock.push({ content: ["Line 42 is fine."] });
	harness.mock.push({
		content: [
			"Marking it done.",
			{ type: "toolCall", name: "todo", arguments: { op: "done", task: "Check line 42" } },
		],
	});
	harness.mock.push({ content: ["Todo marked done; the answer above stands."] });
	const observed = observeSubagentRun(session, {
		id: "T",
		agent: { name: "task", source: "bundled" },
		assignment: "check line 42",
	});
	const ended = Promise.withResolvers<void>();
	session.subscribe(event => {
		if (event.type === "agent_end") ended.resolve();
	});

	await session.prompt("check line 42");
	await ended.promise;
	await session.waitForIdle();
	expect(observed.report()).toBe("Line 42 is fine.\n\nTodo marked done; the answer above stands.");
	observed.end("completed");
});
