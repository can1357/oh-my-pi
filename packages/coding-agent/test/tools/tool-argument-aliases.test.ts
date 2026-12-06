import { describe, expect, it } from "bun:test";
import { validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import type { ToolCall } from "@oh-my-pi/pi-ai/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { TodoTool } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";

function session(overrides: Partial<ToolSession> = {}): ToolSession {
	return {
		cwd: "/tmp/test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		...overrides,
	};
}

/** The arguments the agent loop hands `tool.execute` for a model's call. */
function validated(tool: Tool, args: Record<string, unknown>): Record<string, unknown> {
	return validateAgentToolArguments(tool, { type: "toolCall", id: "call", name: tool.name, arguments: args });
}

describe("built-in tools take other harnesses' argument names", () => {
	it("write runs a file_path call as path", () => {
		expect(validated(new WriteTool(session()), { file_path: "notes.md", content: "hi" })).toEqual({
			path: "notes.md",
			content: "hi",
		});
	});

	it("bash runs a cmd call as command", () => {
		const args = validated(new BashTool(session()), { cmd: "echo hi" });
		expect(args.command).toBe("echo hi");
		expect(args).not.toHaveProperty("cmd");
	});

	it("replace-mode edit maps old_text/new_text onto old_string/new_string", () => {
		expect(validated(new EditTool(session(), "replace"), { path: "a.ts", old_text: "a", new_text: "b" })).toEqual({
			path: "a.ts",
			old_string: "a",
			new_string: "b",
		});
	});
});

/**
 * A todo tool over an in-memory list, typed as the session registers it: its
 * `execute` takes whatever validation hands it, which for a lenient tool need
 * not satisfy the tool's own schema.
 */
function todoFixture(initial: TodoPhase[] = []): { tool: Tool; state: { phases: TodoPhase[] } } {
	const state = { phases: initial };
	const tool = new TodoTool(
		session({
			getTodoPhases: () => state.phases,
			setTodoPhases: next => {
				state.phases = next;
			},
		}),
	);
	return { tool, state };
}

describe("todo with JSON-encoded items", () => {
	it.each([
		["with an op", { op: "append", phase: "Fixes", items: '["one","two"]' }],
		// Validation fails on the missing `op`; the tool infers it from the decoded items.
		["without an op", { phase: "Fixes", items: '["one","two"]' }],
	])("appends the decoded items %s", async (_label, args) => {
		const { tool, state } = todoFixture();
		const result = await tool.execute("call", validated(tool, args));
		expect(result.isError).toBeFalsy();
		expect(state.phases.map(phase => [phase.name, phase.tasks.map(task => task.content)])).toEqual([
			["Fixes", ["one", "two"]],
		]);
	});

	it("appends the items of a call whose arguments arrive serialized twice", async () => {
		const { tool, state } = todoFixture();
		// No `op`, and the arguments are one JSON string, which `ToolCall`'s object type cannot express;
		// `items` inside it is JSON-encoded again, so the decoded object still needs its own repair.
		const doubleSerialized = JSON.stringify({
			phase: "Fixes",
			items: '["one","two"]',
		}) as unknown as ToolCall["arguments"];
		const args = validateAgentToolArguments(tool, {
			type: "toolCall",
			id: "call",
			name: tool.name,
			arguments: doubleSerialized,
		});
		const result = await tool.execute("call", args);
		expect(result.isError).toBeFalsy();
		expect(state.phases.map(phase => [phase.name, phase.tasks.map(task => task.content)])).toEqual([
			["Fixes", ["one", "two"]],
		]);
	});

	it("leaves the list unchanged when items is not one complete JSON array", async () => {
		const { tool, state } = todoFixture([{ name: "Fixes", tasks: [{ content: "zero", status: "pending" }] }]);
		// Without an `op` the call skips validation; decoding only the first array would append a partial list.
		const result = await tool.execute("call", validated(tool, { phase: "Fixes", items: '["one"] ["two"]' }));
		expect(result.isError).toBe(true);
		expect(state.phases.map(phase => [phase.name, phase.tasks.map(task => task.content)])).toEqual([
			["Fixes", ["zero"]],
		]);
	});
});
