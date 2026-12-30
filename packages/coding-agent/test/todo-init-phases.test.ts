import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TodoTool } from "@oh-my-pi/pi-coding-agent/tools";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";

function createSession(initialPhases: TodoPhase[] = []): ToolSession {
	let phases = initialPhases;
	return {
		cwd: "/tmp/test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		getTodoPhases: () => phases,
		setTodoPhases: next => {
			phases = next;
		},
	};
}

describe("todo init phase names", () => {
	it("repeats a phase name", async () => {
		const session = createSession();
		const tool = new TodoTool(session);
		const result = await tool.execute("call-1", {
			op: "init",
			list: [
				{ phase: "Admission", items: ["Admit the ticket"] },
				{ phase: "Implement", items: ["Add the fixture"] },
				{ phase: "Implement", items: ["Show it RED"] },
				{ phase: "Implement", items: ["Widen the condition"] },
				{ phase: "Verify", items: ["Run the checks"] },
			],
		});

		expect(result.isError).toBeUndefined();
		expect(result.details?.phases.map(phase => [phase.name, phase.tasks.map(task => task.content)])).toEqual([
			["Admission", ["Admit the ticket"]],
			["Implement", ["Add the fixture", "Show it RED", "Widen the condition"]],
			["Verify", ["Run the checks"]],
		]);
		expect(session.getTodoPhases?.().map(phase => phase.name)).toEqual(["Admission", "Implement", "Verify"]);
	});

	it("reports a repeated task once with the remedy and keeps the old plan", async () => {
		const session = createSession([{ name: "Existing", tasks: [{ content: "Keep", status: "in_progress" }] }]);
		const tool = new TodoTool(session);
		const result = await tool.execute("call-2", {
			op: "init",
			list: [{ phase: "Build", items: ["Same", "Same", "Same"] }],
		});

		expect(result.isError).toBe(true);
		const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
		expect(text.match(/Duplicate task "Same"/g)?.length).toBe(1);
		expect(text).toContain("retry init");
		expect(session.getTodoPhases?.()).toEqual([
			{ name: "Existing", tasks: [{ content: "Keep", status: "in_progress" }] },
		]);
	});
});
