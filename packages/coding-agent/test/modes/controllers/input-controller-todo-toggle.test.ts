/**
 * `app.todo.toggle` (`Alt+T`): the keyboard twin of `/todo expand` and
 * `/todo collapse`. These cover the action's registration and discoverability,
 * that the key reaches the interactive mode's existing
 * `toggleTodoExpansion()` through the app-wide key path, that the slash
 * commands it mirrors are untouched, that a custom binding replaces the
 * default, and that the HUD's expanded state survives repeated toggles and
 * task updates.
 */
import { describe, expect, it, vi } from "bun:test";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { KEYBINDINGS } from "@oh-my-pi/pi-coding-agent/config/keybindings/app-keybindings";
import type { KeybindingsConfig } from "@oh-my-pi/pi-coding-agent/config/keybindings/config-file";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { TodoCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/todo-command-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { TodoPhase, TodoStatus } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { TodoHudModel } from "../../../src/ui/dock";
import { todoCollapsedRows, todoHudRows } from "../../../src/ui/styles/dock/todo";
import { hotkeyGroups } from "../../../src/ui/keys/hotkeys";
import { decodeInput } from "@oh-my-pi/pi-tui/driver/input/decoder";
import { createInputContext } from "../../helpers/tcodingagen16";

/** The plan the model holds: six stages, so the collapsed window and the expanded view differ. */
const PHASES: TodoPhase[] = [
	{ name: "Investigate", tasks: [{ content: "Read greet.ts", status: "completed" }] },
	{ name: "Change", tasks: [{ content: "Rename it", status: "in_progress" }] },
	{ name: "Test", tasks: [{ content: "Add a case", status: "pending" }] },
	{ name: "Document", tasks: [{ content: "Write the docs", status: "pending" }] },
	{ name: "Ship", tasks: [{ content: "Cut the release", status: "pending" }] },
	{ name: "Verify", tasks: [{ content: "Check the notes", status: "pending" }] },
];

/** A context with the controller's key handlers installed and the action bound to `alt+t`. */
function wired(keys: KeybindingsConfig = { "app.todo.toggle": "alt+t" }) {
	const t = createInputContext({ keys });
	new InputController(t.ctx).setupKeyHandlers();
	return t;
}

describe("app.todo.toggle registration", () => {
	it("declares the action with Alt+T and a description", () => {
		const definition = KEYBINDINGS["app.todo.toggle"];
		expect(definition).toBeDefined();
		expect(definition.defaultKeys).toBe("alt+t");
		expect(definition.description).toBe("Expand or collapse the TODO HUD");
	});

	it("shows the shortcut in the /hotkeys reference", () => {
		const rows = hotkeyGroups(KeybindingsManager.inMemory()).flatMap(group => group.rows);
		const row = rows.find(entry => entry.action === "Expand or collapse the TODO HUD");
		expect(row).toBeDefined();
		const keys = row!.keys.flatMap(part => ("keys" in part ? part.keys : []));
		expect(keys).toContain("alt+t");
	});

	it("does not conflict with another registered app/TUI keybinding", () => {
		const conflicts = Object.entries(KEYBINDINGS)
			.filter(([action]) => action !== "app.todo.toggle")
			.filter(([, definition]) => [definition.defaultKeys].flat().includes("alt+t"))
			.map(([action]) => action);
		expect(conflicts).toEqual([]);
	});
});

describe("app.todo.toggle dispatch", () => {
	it("reaches the existing toggle from the composer instead of typing into it", () => {
		const t = wired();
		expect(t.press("alt+t")).toBe("global");
		expect(t.fn.toggleTodoExpansion).toHaveBeenCalledTimes(1);
		expect(t.editor.text()).toBe("");
	});

	it("expands a collapsed HUD and collapses an expanded one", () => {
		const t = wired();
		// Drive the real method over one flag, so both directions are the same path the key takes.
		const host = {
			todoExpanded: false,
			setTodoExpanded(expanded: boolean) {
				this.todoExpanded = expanded;
			},
		};
		t.ctx.toggleTodoExpansion = () =>
			InteractiveMode.prototype.toggleTodoExpansion.call(host as unknown as InteractiveMode);

		t.press("alt+t");
		expect(host.todoExpanded).toBe(true);
		t.press("alt+t");
		expect(host.todoExpanded).toBe(false);
	});

	it("collapses a plan that `/todo expand` opened", () => {
		// One flag serves both entry points: the key is `setTodoExpanded(!todoExpanded)`, so a plan
		// opened by the slash command collapses with the key, and the reverse.
		for (const todoExpanded of [false, true]) {
			const setTodoExpanded = vi.fn();
			const host = {
				todoExpanded,
				setTodoExpanded(expanded: boolean) {
					setTodoExpanded(expanded);
					this.todoExpanded = expanded;
				},
			};
			InteractiveMode.prototype.toggleTodoExpansion.call(host as unknown as InteractiveMode);
			expect(setTodoExpanded).toHaveBeenCalledWith(!todoExpanded);
			expect(host.todoExpanded).toBe(!todoExpanded);
		}
	});

	it("honours a custom binding instead of the default", () => {
		// `alt+u`, not `alt+y`: the editor owns Alt+Y as yank-pop, so the composer would take it first.
		const t = wired({ "app.todo.toggle": "alt+u" });
		expect(t.press("alt+t")).not.toBe("global");
		expect(t.fn.toggleTodoExpansion).not.toHaveBeenCalled();
		expect(t.press("alt+u")).toBe("global");
		expect(t.fn.toggleTodoExpansion).toHaveBeenCalledTimes(1);
	});

	it("leaves Alt+T to an open overlay", () => {
		// An overlay owns the keys drawn over it, so the tree picker's own Alt+T filter still reaches
		// it: the global action only fires when nothing is covering the screen.
		const t = wired();
		t.setOverlayVisible(true);
		expect(t.press("alt+t")).not.toBe("global");
		expect(t.fn.toggleTodoExpansion).not.toHaveBeenCalled();
		t.setOverlayVisible(false);
		expect(t.press("alt+t")).toBe("global");
		expect(t.fn.toggleTodoExpansion).toHaveBeenCalledTimes(1);
	});

	it("toggles from the bytes a terminal actually sends for Alt+T", () => {
		// The boundary the other tests skip: raw ESC+t exactly as xterm and GNOME Terminal emit it,
		// decoded by the real driver and then dispatched through the controller's real key path.
		const t = wired();
		const events = decodeInput("\x1bt");
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({ type: "key", key: { id: "alt+t", kind: "press" } });
		expect(t.input.dispatch(t.ctx, events[0]!)).toBe("global");
		expect(t.fn.toggleTodoExpansion).toHaveBeenCalledTimes(1);
	});
});

describe("/todo expand and /todo collapse", () => {
	it("still expand and collapse through the slash commands", async () => {
		const setTodoExpanded = vi.fn();
		const toggleTodoExpansion = vi.fn();
		const ctx = {
			todoExpanded: false,
			setTodoExpanded,
			toggleTodoExpansion,
		} as unknown as InteractiveModeContext;
		const controller = new TodoCommandController(ctx);

		await controller.handleTodoCommand("expand");
		expect(setTodoExpanded).toHaveBeenCalledWith(true);

		// Already collapsed: `/todo collapse` stays a no-op rather than flipping the flag.
		await controller.handleTodoCommand("collapse");
		expect(toggleTodoExpansion).not.toHaveBeenCalled();

		(ctx as { todoExpanded: boolean }).todoExpanded = true;
		await controller.handleTodoCommand("collapse");
		expect(toggleTodoExpansion).toHaveBeenCalledTimes(1);
	});
});

describe("TODO HUD expansion state", () => {
	it("keeps the plan and the flag through repeated toggles", () => {
		const model = new TodoHudModel();
		model.phases.set(PHASES);
		for (let toggle = 0; toggle < 5; toggle++) model.expanded.set(!model.expanded());
		expect(model.expanded()).toBe(true);
		expect(model.phases()).toBe(PHASES);
		expect(model.window()?.total).toBe(6);
	});

	it("bounds the model window when collapsed and returns every stage when expanded", () => {
		const model = new TodoHudModel();
		model.phases.set(PHASES);
		model.expanded.set(false);
		const collapsed = model.window()!;
		expect(collapsed.total).toBe(6);
		// The active stage and the four after it; every stage fits, so nothing is folded away.
		expect(collapsed.stages).toHaveLength(5);
		expect(collapsed.hiddenStages).toBe(0);

		model.expanded.set(true);
		const expanded = model.window()!;
		expect(expanded.stages).toHaveLength(PHASES.length);
		expect(expanded.hiddenStages).toBe(0);
	});

	it("reports the stages past the window in the model when collapsed", () => {
		const many: TodoPhase[] = Array.from({ length: 9 }, (_, index) => ({
			name: `Stage ${index + 1}`,
			tasks: [{ content: `Task ${index + 1}`, status: "pending" }],
		}));
		const model = new TodoHudModel();
		model.phases.set(many);
		model.expanded.set(false);
		const collapsed = model.window()!;
		expect(collapsed.stages).toHaveLength(5);
		expect(collapsed.hiddenStages).toBe(4);

		model.expanded.set(true);
		const expanded = model.window()!;
		expect(expanded.stages).toHaveLength(9);
		expect(expanded.hiddenStages).toBe(0);
	});

	it("shows task updates made while collapsed, and the latest state after re-expanding", () => {
		const model = new TodoHudModel();
		model.phases.set(PHASES);
		model.expanded.set(false);
		expect(model.window()?.total).toBe(6);

		model.phases.set([
			...PHASES,
			{ name: "Follow up", tasks: [{ content: "Reply to the reviewer", status: "pending" }] },
		]);
		expect(model.window()?.total).toBe(7);

		model.expanded.set(true);
		const expanded = model.window()!;
		expect(expanded.total).toBe(7);
		expect(expanded.phases.flatMap(phase => phase.tasks.map(task => task.content))).toContain(
			"Reply to the reviewer",
		);
	});

	it("draws nothing while there is no plan", () => {
		const model = new TodoHudModel();
		model.expanded.set(true);
		expect(model.window()).toBeUndefined();
	});

	it("counts a fully closed plan without losing the window", () => {
		const done: TodoPhase[] = [
			{
				name: "Investigate",
				tasks: [
					{ content: "Read greet.ts", status: "completed" satisfies TodoStatus },
					{ content: "List callers", status: "abandoned" satisfies TodoStatus },
				],
			},
		];
		const model = new TodoHudModel();
		model.phases.set(done);
		const window = model.window()!;
		expect(window.closed).toBe(2);
		expect(window.total).toBe(2);
	});
});

describe("TODO HUD collapsed stage and task agreement", () => {
	const theme = loadThemeSync("dark");
	const plain = (rows: readonly string[]): string => stripEscapes(rows.join("\n"));
	const header = (rows: readonly string[]): string => rows.find(row => row.includes("TODO")) ?? "";

	it("names the stage of the running task, not an earlier stage that still has pending work", () => {
		// `TodoWindow`'s active stage is the first phase with any open work, so it picks
		// Investigation here; the running task lives in Implementation. Both lines must agree.
		const model = new TodoHudModel();
		model.phases.set([
			{ name: "Investigation", tasks: [{ content: "Review source", status: "pending" satisfies TodoStatus }] },
			{
				name: "Implementation",
				tasks: [{ content: "Build application", status: "in_progress" satisfies TodoStatus }],
			},
		]);
		const rows = todoCollapsedRows(theme, model.window()!, 80);
		expect(header(rows)).toContain("II. Implementation");
		expect(header(rows)).not.toContain("Investigation");
		expect(plain(rows)).toContain("Build application");
	});

	it("counts the other running tasks without moving the stage off the first one", () => {
		const model = new TodoHudModel();
		model.phases.set([
			{ name: "Investigation", tasks: [{ content: "Review source", status: "in_progress" satisfies TodoStatus }] },
			{
				name: "Implementation",
				tasks: [{ content: "Build application", status: "in_progress" satisfies TodoStatus }],
			},
		]);
		const rows = todoCollapsedRows(theme, model.window()!, 80);
		expect(header(rows)).toContain("I. Investigation");
		expect(plain(rows)).toContain("Review source");
		expect(plain(rows)).toContain("+1 running");
	});

	it("pairs the first pending task with its own stage", () => {
		const model = new TodoHudModel();
		model.phases.set([
			{ name: "Investigation", tasks: [{ content: "Review source", status: "pending" satisfies TodoStatus }] },
			{
				name: "Implementation",
				tasks: [{ content: "Build application", status: "pending" satisfies TodoStatus }],
			},
		]);
		const rows = todoCollapsedRows(theme, model.window()!, 80);
		expect(header(rows)).toContain("I. Investigation");
		expect(plain(rows)).toContain("Review source");
		expect(plain(rows)).not.toContain("Build application");
	});

	it("pairs the last completed task with its own stage", () => {
		const model = new TodoHudModel();
		model.phases.set([
			{ name: "Investigation", tasks: [{ content: "Review source", status: "completed" satisfies TodoStatus }] },
			{
				name: "Implementation",
				tasks: [{ content: "Build application", status: "completed" satisfies TodoStatus }],
			},
		]);
		const rows = todoCollapsedRows(theme, model.window()!, 80);
		expect(header(rows)).toContain("II. Implementation");
		expect(plain(rows)).toContain("Build application");
		expect(plain(rows)).not.toContain("Review source");
	});

	it("pairs the last abandoned task with its own stage when nothing else is open", () => {
		const model = new TodoHudModel();
		model.phases.set([
			{ name: "Investigation", tasks: [{ content: "Review source", status: "abandoned" satisfies TodoStatus }] },
			{
				name: "Implementation",
				tasks: [{ content: "Build application", status: "abandoned" satisfies TodoStatus }],
			},
		]);
		const rows = todoCollapsedRows(theme, model.window()!, 80);
		expect(header(rows)).toContain("II. Implementation");
		expect(plain(rows)).toContain("Build application");
	});

	it("prefers a completed task over a later abandoned one", () => {
		const model = new TodoHudModel();
		model.phases.set([
			{ name: "Investigation", tasks: [{ content: "Review source", status: "completed" satisfies TodoStatus }] },
			{
				name: "Implementation",
				tasks: [{ content: "Build application", status: "abandoned" satisfies TodoStatus }],
			},
		]);
		const rows = todoCollapsedRows(theme, model.window()!, 80);
		expect(header(rows)).toContain("I. Investigation");
		expect(plain(rows)).toContain("Review source");
	});
});

describe("TODO HUD rendering", () => {
	const theme = loadThemeSync("dark");
	const plain = (rows: readonly string[]): string => stripEscapes(rows.join("\n"));

	/** Eight tasks, one closed and one running: the collapsed status has something to report. */
	const EIGHT: readonly TodoPhase[] = [
		{
			name: "Execute long task",
			tasks: [
				{ content: "Stack detection", status: "completed" satisfies TodoStatus },
				{ content: "Build gate: bun check", status: "in_progress" satisfies TodoStatus },
				{ content: "Test gate: run test suite", status: "pending" satisfies TodoStatus },
				{ content: "Dependency hygiene", status: "pending" satisfies TodoStatus },
				{ content: "Docs pass", status: "pending" satisfies TodoStatus },
				{ content: "Changelog entry", status: "pending" satisfies TodoStatus },
				{ content: "Typecheck", status: "pending" satisfies TodoStatus },
				{ content: "Lint", status: "pending" satisfies TodoStatus },
			],
		},
	];

	it("collapses to a status line rather than the task tree", () => {
		const model = new TodoHudModel();
		model.phases.set(EIGHT);
		const collapsed = plain(todoCollapsedRows(theme, model.window()!, 80));
		expect(collapsed).toContain("TODO");
		expect(collapsed).toContain("Execute long task");
		expect(collapsed).toContain("1/8");
		expect(collapsed).toContain("8 tasks");
		// The task the plan is on, and nothing else from the list.
		expect(collapsed).toContain("Build gate: bun check");
		expect(collapsed).not.toContain("Test gate");
		expect(collapsed).not.toContain("Docs pass");
	});

	it("keeps the collapsed HUD to a few rows", () => {
		const model = new TodoHudModel();
		model.phases.set(EIGHT);
		const rows = todoCollapsedRows(theme, model.window()!, 80);
		expect(rows).toHaveLength(4);
	});

	it("expands back to every stage and task", () => {
		const model = new TodoHudModel();
		model.phases.set(EIGHT);
		model.expanded.set(true);
		const expanded = plain(todoHudRows(theme, model.window()!, 80));
		expect(expanded).toContain("Test gate: run test suite");
		expect(expanded).toContain("Docs pass");
		expect(expanded).toContain("Lint");
		expect(expanded).toContain("1/8");
	});

	it("reports a finished plan through its last closed task", () => {
		const model = new TodoHudModel();
		model.phases.set([
			{
				name: "Only",
				tasks: [
					{ content: "One", status: "completed" satisfies TodoStatus },
					{ content: "Two", status: "completed" satisfies TodoStatus },
				],
			},
		]);
		const collapsed = plain(todoCollapsedRows(theme, model.window()!, 80));
		expect(collapsed).toContain("2/2");
		expect(collapsed).toContain("Two");
		expect(collapsed).not.toContain("One");
	});

	it("counts the tasks a plan has abandoned among the closed", () => {
		const model = new TodoHudModel();
		model.phases.set([
			{
				name: "Only",
				tasks: [
					{ content: "Done one", status: "completed" satisfies TodoStatus },
					{ content: "Dropped one", status: "abandoned" satisfies TodoStatus },
				],
			},
		]);
		const collapsed = plain(todoCollapsedRows(theme, model.window()!, 80));
		// Abandoned counts as closed in the fraction; the last completed task is what it reports.
		expect(collapsed).toContain("2/2");
		expect(collapsed).toContain("Done one");
		expect(collapsed).not.toContain("Dropped one");
	});

	it("names one running task but counts several instead of hiding them", () => {
		const model = new TodoHudModel();
		model.phases.set([
			{
				name: "Only",
				tasks: [
					{ content: "First running", status: "in_progress" satisfies TodoStatus },
					{ content: "Second running", status: "in_progress" satisfies TodoStatus },
					{ content: "Third running", status: "in_progress" satisfies TodoStatus },
					{ content: "Waiting", status: "pending" satisfies TodoStatus },
				],
			},
		]);
		const collapsed = plain(todoCollapsedRows(theme, model.window()!, 80));
		expect(collapsed).toContain("First running");
		expect(collapsed).toContain("+2 running");
		expect(collapsed).not.toContain("Second running");
	});

	it("falls back to the next pending task when nothing is running", () => {
		const model = new TodoHudModel();
		model.phases.set([
			{
				name: "Only",
				tasks: [
					{ content: "Finished", status: "completed" satisfies TodoStatus },
					{ content: "Up next", status: "pending" satisfies TodoStatus },
				],
			},
		]);
		const collapsed = plain(todoCollapsedRows(theme, model.window()!, 80));
		expect(collapsed).toContain("Up next");
		expect(collapsed).not.toContain("Finished");
	});

	it("draws nothing while the plan is empty", () => {
		const model = new TodoHudModel();
		model.phases.set([]);
		expect(model.window()).toBeUndefined();
	});

	it("wraps a long task description to the width it is given", () => {
		const model = new TodoHudModel();
		model.phases.set([
			{
				name: "Only",
				tasks: [
					{
						content: "Verify the gateway enforces the per-tenant quota before routing any request upstream",
						status: "in_progress" satisfies TodoStatus,
					},
				],
			},
		]);
		const rows = todoCollapsedRows(theme, model.window()!, 40);
		for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(40);
		expect(plain(rows)).toContain("gateway");
	});

	it("follows task status updates without an expanded redraw", () => {
		const model = new TodoHudModel();
		model.phases.set([
			{
				name: "Only",
				tasks: [
					{ content: "Starting", status: "pending" satisfies TodoStatus },
					{ content: "Later", status: "pending" satisfies TodoStatus },
				],
			},
		]);
		expect(plain(todoCollapsedRows(theme, model.window()!, 80))).toContain("Starting");
		// The live session pushes a new snapshot rather than re-rendering the HUD.
		model.phases.set([
			{
				name: "Only",
				tasks: [
					{ content: "Starting", status: "completed" satisfies TodoStatus },
					{ content: "Later", status: "in_progress" satisfies TodoStatus },
				],
			},
		]);
		const after = plain(todoCollapsedRows(theme, model.window()!, 80));
		expect(after).toContain("1/2");
		expect(after).toContain("Later");
		expect(after).not.toContain("Starting");
	});
});
