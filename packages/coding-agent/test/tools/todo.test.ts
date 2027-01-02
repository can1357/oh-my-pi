import { afterAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { validateToolArguments } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import {
	markdownToPhases,
	nextActionableTask,
	resolveTodoMarkdownPath,
	TodoTool,
} from "@oh-my-pi/pi-coding-agent/tools";
import {
	selectCollapsedTodos,
	TODO_STRIKE_FRAME_MS,
	TODO_STRIKE_HOLD_FRAMES,
	TODO_STRIKE_TOTAL_FRAMES,
	type TodoItem,
	type TodoPhase,
	type TodoStatus,
	type TodoToolDetails,
	todoMatchesAnyDescription,
} from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { ToolBlock, ToolCall, type ToolCallResult } from "../../src/ui/transcript/tool-block";
import { toolCall } from "../helpers/tool-text";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

type TodoResult = AgentToolResult<TodoToolDetails>;

function setup(initial: TodoPhase[] = []) {
	let phases = initial;
	const session: ToolSession = {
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
	const tool = new TodoTool(session);
	const run = (args: Record<string, unknown>) => tool.execute("call", args as never);
	return { session, tool, run };
}

/** A tool whose list was initialized from `{ phase: items }`. */
async function init(list: Record<string, string[]>) {
	const ctx = setup();
	await ctx.run({ op: "init", list: Object.entries(list).map(([phase, items]) => ({ phase, items })) });
	return ctx;
}

const text = (result: TodoResult) => result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
const statuses = (result: TodoResult) => result.details?.phases.flatMap(phase => phase.tasks.map(task => task.status));
const layout = (phases: TodoPhase[] | undefined) =>
	phases?.map(phase => [phase.name, phase.tasks.map(task => task.content)]);
const pending = (content: string): TodoItem => ({ content, status: "pending" });

const DARK = loadThemeSync("dark");

/** A todo call's transcript card on a 120-column terminal (clock at 0; `tick` advances the strike). */
function todoCard(call: ToolCall): TestTerminal {
	return createTestTerminal(() => ({ main: ToolBlock({ call }) }), { columns: 120, rows: 80, theme: DARK, now: 0 });
}

function rows(call: ToolCall): string {
	const term = todoCard(call);
	try {
		return term.rows().join("\n");
	} finally {
		term.dispose();
	}
}

/** The card's rows (escapes kept) for a result, `args` the call's (undefined: a rebuilt transcript without them). */
const resultRows = (result: ToolCallResult, expanded: boolean, args?: unknown) =>
	rows(toolCall({ name: "todo", args, result, expanded }));
/** The card's rows (escapes kept) while the call's args still stream. */
const callRows = (args: unknown) => rows(new ToolCall({ id: "call-1", name: "todo", args }));

describe("resolveTodoMarkdownPath", () => {
	const cwd = path.resolve("tmp", "todo-workspace");

	it.each([
		["", "TODO.md"],
		['"my todos.md"', "my todos.md"],
	])("resolves %j under cwd", (input, file) => {
		expect(resolveTodoMarkdownPath(input, cwd)).toBe(path.join(cwd, file));
	});

	it("rejects internal URL schemes", () => {
		expect(() => resolveTodoMarkdownPath("agent://todo", cwd)).toThrow("internal scheme");
	});
});

describe("nextActionableTask", () => {
	it.each([
		["prefers in-progress across phases", "pending", "in_progress", "second"],
		["falls back to the first pending task", "completed", "pending", "second"],
		["picks the first pending task in order", "pending", "pending", "first"],
	] as const)("%s", (_label, first, second, expected) => {
		const phases: TodoPhase[] = [
			{ name: "A", tasks: [{ content: "first", status: first }] },
			{ name: "B", tasks: [{ content: "second", status: second }] },
		];
		expect(nextActionableTask(phases)?.content).toBe(expected);
	});
});

describe("markdownToPhases (/todo edit)", () => {
	it("rejects the retired [!] checklist marker", () => {
		const { phases, errors } = markdownToPhases("# Work\n- [!] a\n- [ ] b\n");
		expect(errors).toEqual(['Line 2: unknown status marker "[!]" (use [ ], [x], [/], [-])']);
		expect(phases[0]?.tasks.map(task => task.content)).toEqual(["b"]);
	});

	it("parses checklist items with backslash-escaped brackets (#9188)", () => {
		const { phases, errors } = markdownToPhases("# Todos\n* \\[x] first\n- \\[ \\] second\n  \n  + \\[/\\] third");
		expect(errors).toEqual([]);
		expect(phases[0]?.tasks).toEqual([
			{ content: "first", status: "completed" },
			{ content: "second", status: "pending" },
			{ content: "third", status: "in_progress" },
		]);
	});
});

describe("TodoTool operations", () => {
	it("auto-starts the first task and promotes the next on done", async () => {
		const { run } = setup();
		const initial = await run({ op: "init", list: [{ phase: "Execution", items: ["status", "diagnostics"] }] });
		expect(statuses(initial)).toEqual(["in_progress", "pending"]);
		expect(text(initial)).toContain("Remaining items (2):");
		expect(text(initial)).toContain("status [in_progress] (Execution)");
		expect(text(initial)).toContain("diagnostics [pending] (Execution)");

		const done = await run({ op: "done", task: "status" });
		expect(statuses(done)).toEqual(["completed", "in_progress"]);
		expect(done.details?.completedTasks).toEqual([{ phase: "Execution", content: "status" }]);
		expect(text(done)).toContain("Remaining items (1):");
		expect(text(done)).toContain("diagnostics [in_progress] (Execution)");
		expect(text(await run({ op: "done", task: "diagnostics" }))).toContain("Remaining items: none.");
	});

	it("quiet mutations return only the changed tasks and the counter, and errors keep the full list", async () => {
		const names = Array.from({ length: 6 }, (_, i) => `step ${i + 1}`);
		const { run } = await init({ Execution: names });

		const done = await run({ op: "done", task: "step 1", quiet: true });
		expect(text(done)).toBe(
			[
				"  - step 1 [completed] (Execution)",
				"  - step 2 [in_progress] (Execution)",
				"Overall: 1/6 done, 5 open.",
			].join("\n"),
		);
		expect(statuses(done)).toEqual(["completed", "in_progress", "pending", "pending", "pending", "pending"]);

		const rm = await run({ op: "rm", task: "step 6", quiet: true });
		expect(text(rm)).toBe(["  - removed: step 6 (Execution)", "Overall: 1/5 done, 4 open."].join("\n"));

		const failed = await run({ op: "done", task: "missing", quiet: true });
		expect(failed.isError).toBe(true);
		expect(text(failed)).toContain("Errors:");
		expect(text(failed)).toContain("Overall: 1/5 done, 4 open.");
		expect(text(failed)).toContain("    - [X] step 1");
		expect(text(await run({ op: "view", quiet: true }))).toContain("    - [X] step 1");
	});

	it("quiet rm of one of two identical tasks reports the removal", async () => {
		const dup: TodoItem = { content: "dup", status: "completed" };
		const { run } = setup([{ name: "Work", tasks: [{ ...dup }, { ...dup }] }]);

		const rm = await run({ op: "rm", task: "dup", quiet: true });
		expect(text(rm)).toBe(["  - removed: dup (Work)", "Overall: 1/1 done, 0 open."].join("\n"));
	});

	it.each([
		["flat items", { op: "init", items: [{ phase: "Investigate", items: ["find usage"] }, "write issue"] }],
		[
			"nested list items",
			{ op: "init", list: [{ phase: "Investigate", items: [{ task: "find usage" }, "write issue"] }] },
		],
	])("rejects non-string init task entries in %s", async (_label, args) => {
		const { session, tool } = setup();
		const params = validateToolArguments(tool, { type: "toolCall", id: "call-1", name: "todo", arguments: args });
		const result = await tool.execute("call-1", tool.parameters.assert(params));
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("must be plain strings");
		expect(session.getTodoPhases?.()).toEqual([]);
	});

	it("starts a task out of order, demoting the current one across phases", async () => {
		const { run } = await init({ A: ["a1", "a2"], B: ["b1"] });
		const result = await run({ op: "start", task: "b1" });
		expect(statuses(result)).toEqual(["pending", "pending", "in_progress"]);
		expect(result.details?.op).toBe("start");
	});

	it("applies done and rm to every task in an array across phases", async () => {
		const { run } = await init({ A: ["a1", "a2"], B: ["b1", "b2"] });
		const done = await run({ op: "done", task: ["a1", "b1"] });
		expect(done.isError).toBeUndefined();
		expect(done.details?.completedTasks).toEqual([
			{ phase: "A", content: "a1" },
			{ phase: "B", content: "b1" },
		]);
		expect(statuses(done)).toEqual(["completed", "in_progress", "completed", "pending"]);

		const removed = await run({ op: "rm", task: ["a2", "b2"] });
		expect(layout(removed.details?.phases)).toEqual([
			["A", ["a1"]],
			["B", ["b1"]],
		]);
	});

	it("splits a flattened task string like a path list, preferring verbatim content", async () => {
		const { run } = await init({ A: ["Fix foo, bar", "a1", "a2", "a3"] });
		expect(statuses(await run({ op: "done", task: "Fix foo, bar" }))).toEqual([
			"completed",
			"in_progress",
			"pending",
			"pending",
		]);
		expect(text(await run({ op: "done", task: "a2; nope" }))).toContain('Errors: Task "nope" not found');
		expect(statuses(await run({ op: "done", task: " a1  a2 " }))).toEqual([
			"completed",
			"completed",
			"completed",
			"in_progress",
		]);
		expect(statuses(await run({ op: "drop", task: '"a3",' }))).toEqual([
			"completed",
			"completed",
			"completed",
			"abandoned",
		]);
	});

	it("rejects a task array with a missing entry, or more than one task to start, without changing state", async () => {
		const { run } = await init({ A: ["a1", "a2", "a3"] });
		const before: TodoStatus[] = ["in_progress", "pending", "pending"];
		const missing = await run({ op: "done", task: ["a2", "nope"] });
		expect(missing.isError).toBe(true);
		expect(text(missing)).toContain('Task "nope" not found');
		expect(statuses(missing)).toEqual(before);

		const start = await run({ op: "start", task: ["a2", "a3"] });
		expect(start.isError).toBe(true);
		expect(statuses(start)).toEqual(before);
	});

	it("answers a numeric index miss with the label format and a capped list of open tasks", async () => {
		const { run } = await init({ A: ["a1", "a2", "a3", "a4", "a5", "a6", "a7"] });
		await run({ op: "done", task: "a1" });
		const miss = await run({ op: "done", task: "1" });
		expect(miss.isError).toBe(true);
		expect(text(miss)).toContain(
			'Task "1" not found; Tasks are referenced by their exact text, not by index or ID (task-1). Open tasks: "a2", "a3", "a4", "a5", "a6" (+1 more; use view)',
		);
	});

	it("appends to the active phase unless an explicit phase overrides it", async () => {
		const { session, run } = await init({ A: ["a1", "a2"], B: ["b1"] });
		const first = await run({ op: "append", items: ["a3"] });
		expect(first.isError).toBeUndefined();
		expect(layout(first.details?.phases)).toEqual([
			["A", ["a1", "a2", "a3"]],
			["B", ["b1"]],
		]);

		await run({ op: "start", task: "b1" });
		const second = await run({ op: "append", items: ["b2"] });
		expect(second.details?.phases[1]?.tasks).toEqual([
			{ content: "b1", status: "in_progress" },
			{ content: "b2", status: "pending" },
		]);

		await run({ op: "append", phase: "A", items: ["a4"] });
		expect(layout(session.getTodoPhases?.())).toEqual([
			["A", ["a1", "a2", "a3", "a4"]],
			["B", ["b1", "b2"]],
		]);
	});

	it("treats an empty phase on append like an omitted one", async () => {
		const { run } = await init({ A: ["a1"], B: ["b1"] });
		await run({ op: "start", task: "b1" });
		const result = await run({ op: "append", phase: "", items: ["b2"] });
		expect(result.isError).toBeUndefined();
		expect(layout(result.details?.phases)).toEqual([
			["A", ["a1"]],
			["B", ["b1", "b2"]],
		]);
	});

	it("uses the first pending phase when no task is active, skipping closed phases", async () => {
		const { run } = setup([
			{ name: "Done", tasks: [{ content: "wait", status: "completed" }] },
			{ name: "Next", tasks: [pending("next")] },
			{ name: "Later", tasks: [pending("later")] },
		]);
		const result = await run({ op: "append", items: ["new"] });
		expect(result.details?.phases).toEqual([
			{ name: "Done", tasks: [{ content: "wait", status: "completed" }] },
			{ name: "Next", tasks: [{ content: "next", status: "in_progress" }, pending("new")] },
			{ name: "Later", tasks: [pending("later")] },
		]);
	});

	it("appends to the last phase after completion without reopening completed work", async () => {
		const { run } = await init({ A: ["a1"], B: ["b1"] });
		await run({ op: "done", task: ["a1", "b1"] });
		const result = await run({ op: "append", items: ["b2"] });
		expect(result.details?.phases).toEqual([
			{ name: "A", tasks: [{ content: "a1", status: "completed" }] },
			{
				name: "B",
				tasks: [
					{ content: "b1", status: "completed" },
					{ content: "b2", status: "in_progress" },
				],
			},
		]);
	});

	it("creates a Tasks phase for an empty list that subsequent phaseless appends reuse", async () => {
		const { session, run } = setup();
		expect((await run({ op: "append", items: ["first"] })).isError).toBeUndefined();
		expect((await run({ op: "append", items: ["second"] })).isError).toBeUndefined();
		expect(session.getTodoPhases?.()).toEqual([
			{ name: "Tasks", tasks: [{ content: "first", status: "in_progress" }, pending("second")] },
		]);
	});

	it("creates a phase when append targets a missing phase", async () => {
		const { run } = await init({ Work: ["First"] });
		const result = await run({ op: "append", phase: "Cleanup", items: ["Remove dead code"] });
		expect(layout(result.details?.phases)).toEqual([
			["Work", ["First"]],
			["Cleanup", ["Remove dead code"]],
		]);
	});

	it.each<[string, TodoStatus[]]>([
		["done", ["completed", "completed", "in_progress"]],
		["drop", ["abandoned", "abandoned", "in_progress"]],
	])("%s closes every task in a phase", async (op, expected) => {
		const { run } = await init({ Work: ["First", "Second"], Later: ["Third"] });
		expect(statuses(await run({ op, phase: "Work" }))).toEqual(expected);
	});

	it("refuses done and rm that name no task, and reads items as the tasks", async () => {
		const { run } = await init({ Work: ["First", "Second", "Third"] });
		expect((await run({ op: "rm" })).isError).toBe(true);
		expect((await run({ op: "done" })).isError).toBe(true);
		expect(statuses(await run({ op: "done", items: ["Second"] }))).toEqual(["in_progress", "completed", "pending"]);
	});

	it("view echoes state without mutating it, and reports an empty list", async () => {
		const { session, run } = setup([{ name: "Work", tasks: [pending("First"), pending("Second")] }]);
		const result = await run({ op: "view" });
		expect(statuses(result)).toEqual(["pending", "pending"]);
		expect(session.getTodoPhases?.()?.[0]?.tasks.map(task => task.status)).toEqual(["pending", "pending"]);
		expect(text(result)).toContain("First");
		expect(text(result)).toContain("Second");

		const empty = await setup().run({ op: "view" });
		expect(empty.isError).toBeUndefined();
		expect(text(empty)).toContain("Todo list is empty.");
	});
});

describe("TodoTool lenient argument shapes", () => {
	it("names an empty init phase Tasks so append can target it", async () => {
		for (const args of [
			{ op: "init", phase: "", items: ["First"] },
			{ op: "init", list: [{ phase: "", items: ["First"] }] },
		]) {
			const { run } = setup();
			await run(args);
			const appended = await run({ op: "append", phase: "Tasks", items: ["Second"] });
			expect(appended.isError).toBeUndefined();
			expect(layout(appended.details?.phases)).toEqual([["Tasks", ["First", "Second"]]]);
		}
	});

	const work: TodoPhase[] = [{ name: "Work", tasks: [{ content: "First", status: "in_progress" }] }];
	const stale: TodoPhase[] = [{ name: "Old", tasks: [pending("Stale")] }];
	it.each<[Record<string, unknown>, TodoPhase[], "init" | "append", (string | string[])[][]]>([
		[{ op: "init", items: ["A", "B"] }, [], "init", [["Tasks", ["A", "B"]]]],
		// A model JSON-encoded the whole operation into `op` instead of sending its fields.
		[{ op: '{"op":"append","phase":"Work","items":["Second"]}' }, work, "append", [["Work", ["First", "Second"]]]],
		[{ op: "init", phase: "Cleanup", items: ["A"] }, [], "init", [["Cleanup", ["A"]]]],
		// #17346: an empty placeholder list falls back to flat items; a non-empty one wins over them.
		[{ op: "init", list: [], items: ["A"] }, stale, "init", [["Tasks", ["A"]]]],
		[{ op: "init", list: [{ phase: "W", items: ["L"] }], items: ["I"] }, [], "init", [["W", ["L"]]]],
		// Missing op: inferred for unambiguous shapes.
		[{ list: [{ phase: "Fixes", items: ["A"] }] }, [], "init", [["Fixes", ["A"]]]],
		[{ phase: "Work", items: ["Second"] }, work, "append", [["Work", ["First", "Second"]]]],
		// An empty list is a filled-in unused param.
		[{ op: "append", phase: "Work", items: ["Second"], list: [] }, work, "append", [["Work", ["First", "Second"]]]],
		[{ items: ["Only"] }, [], "init", [["Tasks", ["Only"]]]],
	])("accepts %j", async (args, initial, op, expected) => {
		const result = await setup(initial).run(args);
		expect(result.isError).toBeUndefined();
		expect(result.details?.op).toBe(op);
		expect(layout(result.details?.phases)).toEqual(expected);
	});

	it.each([
		[{ op: "init" }, ["Missing list for init operation"]],
		[{ op: "init", tasks: ["a", "b"] }, ['unknown field "tasks"', 'list: [{"phase"']],
		[
			{
				op: "init",
				list: [
					{ phase: "", items: ["A"] },
					{ phase: "Tasks", items: ["B"] },
				],
			},
			['Duplicate phase "Tasks"'],
		],
		[{ task: "Something" }, ["Invalid todo arguments", "op"]],
		[{ items: ["Second"] }, []], // ambiguous with existing todos: replace or append
		[{ op: "append", phase: "Work", items: [] }, ["Missing items for append operation"]],
		[{ op: "append", items: ['{"phase":"Verify","items":["A"]}'] }, ["append wants items"]],
		// Applying `items` alone would silently drop the tasks in `list`.
		[
			{ op: "append", items: ["B"], list: [{ phase: "Verify", items: ["A"] }] },
			["list is only for init", "append wants items"],
		],
	] as const)("errors on %j without changing state", async (args, messages) => {
		const { session, run } = setup(work);
		const result = await run(args);
		expect(result.isError).toBe(true);
		for (const message of messages) expect(text(result)).toContain(message);
		expect(session.getTodoPhases?.()).toEqual(work);
	});

	it("keeps op required and tolerates stray empty items at the schema boundary, deferring to execute", () => {
		const { tool } = setup();
		expect(tool.parameters({ list: [{ phase: "Fixes", items: ["One"] }] }) instanceof type.errors).toBe(true);
		expect(tool.parameters({ op: "view", items: [] }) instanceof type.errors).toBe(false);
		expect(tool.lenientArgValidation).toBe(true);
	});
});

describe("todoMatchesAnyDescription", () => {
	it.each([
		["  Sonnet  #1: AGENTS Audit  ", ["sonnet #1: agents audit"], true],
		["Sonnet #2: shallow bug scan of diff", ["Sonnet #2"], true],
		["Sonnet #3", ["Sonnet #3: git blame / history check"], true],
		["Fix", ["Fix the auth module bug"], false],
		["Fix the auth module bug", ["Fix"], false],
		["", ["Sonnet #1"], false],
		["Sonnet #1", [""], false],
		["Sonnet #1", [], false],
		["Sonnet #2: shallow bug scan", ["unrelated agent task", "Sonnet #2", "Sonnet #3"], true],
		["Sonnet #2: shallow bug scan", ["Reviewer1AgentsAdherence", "git blame"], false],
		["Audit integration site in renderTodoList", ["Audit integration site in #renderTodoList"], true],
		["Audit AGENTS.md compliance", ["Audit AGENTS md compliance"], true],
	])("%j vs %j → %p", (todo, descriptions, expected) => {
		expect(todoMatchesAnyDescription(todo, descriptions)).toBe(expected);
	});
});

describe("todo result card", () => {
	it("renders completed tasks as checked before revealing strikethrough", async () => {
		const { run } = await init({ Execution: ["finish"] });
		const result = await run({ op: "done", task: "finish" });
		const term = todoCard(toolCall({ name: "todo", args: { op: "done", task: "finish" }, result, expanded: true }));
		try {
			expect(Bun.stripANSI(term.rows().join("\n"))).toContain("finish");
			expect(term.rows().join("\n")).not.toContain("\x1b[9m");
			term.tick(TODO_STRIKE_FRAME_MS * (TODO_STRIKE_HOLD_FRAMES + 1));
			expect(Bun.stripANSI(term.rows().join("\n"))).toContain("finish");
			expect(term.rows().join("\n")).toContain("\x1b[9m");
		} finally {
			term.dispose();
		}
	});

	/** `done a1` keeps the active task inside Alpha (auto-promotes a2), leaving Beta and Gamma untouched. */
	async function threePhaseAfterDone() {
		const { run } = await init({ Alpha: ["a1", "a2"], Beta: ["b1", "b2"], Gamma: ["c1", "c2"] });
		return run({ op: "done", task: "a1" });
	}
	const doneArgs = { op: "done", task: "a1" };

	it("collapses untouched phases to a summary while expanding the active phase (#5873)", async () => {
		const rendered = Bun.stripANSI(resultRows(await threePhaseAfterDone(), false, doneArgs));
		for (const shown of ["a1", "a2", "I. Alpha  1/2", "II. Beta", "III. Gamma", "0/2"]) {
			expect(rendered).toContain(shown);
		}
		for (const hidden of ["b1", "b2", "c1", "c2"]) expect(rendered).not.toContain(hidden);
	});

	it("derives the active phase from in_progress/completed signals when call args are unavailable", async () => {
		const rendered = Bun.stripANSI(resultRows(await threePhaseAfterDone(), false));
		expect(rendered).toContain("a2");
		expect(rendered).not.toContain("b1");
		expect(rendered).not.toContain("c1");
	});

	it("shows every phase fully without blank separators when expanded", async () => {
		const rendered = Bun.stripANSI(resultRows(await threePhaseAfterDone(), true, doneArgs));
		for (const task of ["b1", "b2", "c1", "c2"]) expect(rendered).toContain(task);
		const lines = rendered.split("\n").filter(line => line.trim() !== "");
		const inner = lines.slice(1, -1).map(line => line.replace(/^│/, "").replace(/│\s*$/, "").trim());
		expect(inner.every(line => line.length > 0)).toBe(true);
	});

	it("sweeps the just-completed row's strike in the collapsed view", async () => {
		const term = todoCard(toolCall({ name: "todo", args: doneArgs, result: await threePhaseAfterDone() }));
		const strikeSpan = (): string => /\x1b\[9m(.*?)\x1b\[29m/.exec(term.rows().join("\n"))?.[1] ?? "";
		try {
			expect(strikeSpan()).toBe("");
			term.tick(TODO_STRIKE_FRAME_MS * TODO_STRIKE_TOTAL_FRAMES);
			expect(strikeSpan()).toBe("a1");
		} finally {
			term.dispose();
		}
	});
});

describe("selectCollapsedTodos walking viewport (#5873)", () => {
	const mk = (n: number, inProgress: number[] = []): TodoItem[] =>
		Array.from({ length: n }, (_, i) => ({
			content: `Task ${i + 1}`,
			status: inProgress.includes(i + 1) ? "in_progress" : "pending",
		}));
	const names = (...ns: number[]) => ns.map(n => `Task ${n}`);
	const first = (n: number) => mk(n).map(task => task.content);
	const upTo = (n: number) => (task: TodoItem) => Number(task.content.slice(5)) <= n;
	const only =
		(...ns: number[]) =>
		(task: TodoItem) =>
			ns.includes(Number(task.content.slice(5)));
	const done = (content: string, status: TodoStatus = "completed"): TodoItem => ({ content, status });
	const cur: TodoItem = { content: "cur", status: "in_progress" };
	const next = pending("next");

	it.each<[string, TodoItem[], string[], string, ((task: TodoItem) => boolean)?, number?]>([
		["starts at the in-progress task", mk(14, [6]), names(6, 7, 8, 9, 10, 11, 12, 13), "… 6 more todos", only(), 8],
		["leads with the last closed task", [done("a"), done("b", "abandoned"), cur, next], ["b", "cur", "next"], ""],
		["keeps an out-of-order completion as the lead", [cur, next, done("early")], ["early", "cur", "next"], ""],
		["adds the closed lead on top of the open cap", [done("closed"), ...mk(5, [1])], ["closed", ...first(5)], ""],
		["puts matched todos first in todo order", mk(14), names(3, 9, 4, 5, 6), "… 9 more todos", only(3, 9)],
		["caps active todos and counts hidden actives", mk(10), first(5), "… 2 more active todos", upTo(7)],
		["keeps a summary when actives fill the cap (#5878)", mk(7), first(5), "… 2 more todos", upTo(5)],
		["keeps a summary when one active overflows", mk(8), first(5), "… 1 more active todo", upTo(6)],
		["shows a lone hidden pending todo instead of a summary", mk(6, [1]), first(6), ""],
		["shows a lone hidden active todo instead of a summary", mk(6), first(6), "", () => true],
		["returns the whole open set when it fits", mk(3, [2]), first(3), ""],
		["falls back to closed tasks without open work", [done("a"), done("b")], ["a", "b"], ""],
	])("%s", (_label, tasks, expected, summary, matched = () => false, cap = 5) => {
		const selection = selectCollapsedTodos(tasks, matched, cap);
		expect(selection.items.map(task => task.content)).toEqual(expected);
		expect(selection.summary).toBe(summary);
	});
});

describe("todo call card", () => {
	const legacy = {
		ops: [
			{ op: "init", items: ["a", "b", "c"] },
			{ op: "done", task: "a" },
			{ op: "append", phase: "Cleanup", items: ["d"] },
		],
	};
	// #2005: the renderer runs on every streaming delta; malformed partial args must not crash it.
	it.each([
		[{ op: 1 }, []],
		[{ op: "append", phase: "Work", items: "Second" }, []],
		[{ ops: '[{"op":"init"' }, []],
		[{ op: "init", items: ["a", "b", "c"] }, ["init", "3 items"]],
		[legacy, ["init", "3 items", "done", "append", "Cleanup", "1 item"]],
	])("renders %j without throwing", (args, expected) => {
		const rendered = Bun.stripANSI(callRows(args));
		for (const fragment of expected) expect(rendered).toContain(fragment);
	});
});

describe("todo card sanitization", () => {
	// Mirrored provider snapshots and streaming args are interpolated into terminal output;
	// control sequences and tabs (which punch holes in bordered output) must not survive.
	const ESC = "\u001b[2J";
	const BEL = "\u0007";
	const cardRows = (phases: TodoPhase[], summary = "1/1 tasks completed") =>
		resultRows(
			{
				content: [{ type: "text", text: summary }],
				details: { phases, storage: "session" },
				isError: false,
			} as unknown as ToolCallResult,
			true,
		);
	const one = (name: string, content: string, status: TodoStatus = "pending"): TodoPhase => ({
		name,
		tasks: [{ content, status }],
	});

	it.each<[string, () => string, string[], string[]]>([
		["a task label", () => cardRows([one("Exec", `clear${ESC}screen${BEL}bell`)]), [ESC, BEL], ["clear", "screen"]],
		["a completed label", () => cardRows([one("Exec", `done${ESC}task`, "completed")]), [ESC], ["done"]],
		["a phase header", () => cardRows([one(`Set${ESC}up`, "a"), one("Ship", "b")]), [ESC], ["Set", "up"]],
		["the zero-task fallback", () => cardRows([], `Todo${ESC}not mirrored`), [ESC], ["not mirrored"]],
		["result tabs", () => cardRows([one("Set\tup", "ship\tit", "in_progress"), one("B", "b")]), ["\t"], ["Set"]],
		["fallback tabs", () => cardRows([], "Todo\tnot mirrored"), ["\t"], ["not mirrored"]],
		["stream", () => callRows({ op: "done", task: `ship${ESC}it`, phase: `Ex${BEL}ec` }), [ESC, BEL], ["ship", "Ex"]],
		["stream tabs", () => callRows({ op: "done", task: "ship\tit" }), ["\t"], ["ship", "it"]],
	])("sanitizes %s", (_label, render, forbidden, readable) => {
		const rendered = render();
		for (const bytes of forbidden) expect(rendered).not.toContain(bytes);
		for (const fragment of readable) expect(Bun.stripANSI(rendered)).toContain(fragment);
	});
});
