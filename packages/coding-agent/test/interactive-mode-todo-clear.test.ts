import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { SessionSecrets } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task";
import type { TodoPhase, TodoStatus } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { cfgTasksTodoClearDelay } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { ThemeSymbols } from "@oh-my-pi/pi-tui/theme/symbols";
import { StatusHud, TodoHud } from "../src/ui/dock";
import { getCurrentThemeName, setTheme } from "../src/ui/theme/service";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createModeTerminal, renderRows } from "./helpers/mode-terminal";
import { useModeHarness } from "./helpers/tcodingagen19";

/** One phase whose tasks map content → status. */
function todos(name: string, tasks: Record<string, TodoStatus>): TodoPhase[] {
	return [{ name, tasks: Object.entries(tasks).map(([content, status]) => ({ content, status })) }];
}

function todoRows(mode: InteractiveMode, columns = 120): string[] {
	return renderRows(() => TodoHud({ model: mode.hud.todo }), columns);
}

/** The status row's last line, plain. */
function statusLine(mode: InteractiveMode, columns = 100): string {
	return Bun.stripANSI(renderRows(() => StatusHud({ model: mode.hud.status }), columns).at(-1) ?? "");
}

describe("InteractiveMode extension todo edits", () => {
	const harness = useModeHarness({
		session: ({ dir, modelRegistry, sessionManager }) => {
			const settings = Settings.isolated();
			return {
				settings,
				secrets: new SessionSecrets(settings, dir, () => dir, dir),
				extensionRunner: new ExtensionRunner([], new ExtensionRuntime(), dir, sessionManager, modelRegistry),
			};
		},
	});

	it("auto-clears a completed masked replacement and keeps it dismissed on reload", async () => {
		const { mode, session } = harness;
		await mode.initHooksAndCustomTools();
		const secret = "synthetic-todo-hud-789";
		const { placeholder } = await session.registerNamedSecret("todo-token", secret);
		const ctx = session.extensionRunner!.createContext();
		vi.useFakeTimers();
		ctx.commitTodoPhases(todos(`Build ${secret}`, { [`Review ${secret}`]: "completed" }));
		const render = () => todoRows(mode).join("\n");
		expect(render()).toContain(`Review ${placeholder}`);
		expect(render()).not.toContain(secret);
		vi.advanceTimersByTime(cfgTasksTodoClearDelay.get(session.settings) * 1000);
		await session.settleInFlightMessagePersistence();
		await session.sessionManager.flush();
		expect(render()).toBe("");
		await mode.reloadTodos();
		expect(render()).toBe("");
		expect(JSON.stringify(session.sessionManager.getBranch())).not.toContain(secret);
	});
});

describe("InteractiveMode todo HUD", () => {
	// The compact todo follows the terminal's height: the shell runs on a terminal the tests resize.
	const harness = useModeHarness({ eventBus: true, terminal: { columns: 120, rows: 24 } });
	let session: AgentSession;
	let mode: InteractiveMode;
	const extraModes: InteractiveMode[] = [];

	beforeEach(() => {
		({ mode, session } = harness);
	});

	afterEach(async () => {
		vi.useRealTimers();
		for (const extra of extraModes.splice(0)) {
			extra.stop();
			await extra.session.dispose();
		}
	});

	const render = () => todoRows(mode).join("\n");
	const setDelay = (delay: number) => cfgTasksTodoClearDelay.override(session.settings, delay);
	const newSession = (sessionManager: SessionManager) =>
		new AgentSession({
			agent: new Agent({ initialState: { model: harness.model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry: harness.modelRegistry,
		});

	/** A canonical `user_todo_edit`, applied to the session and the HUD. */
	function commit(phases: TodoPhase[]): string {
		const id = session.sessionManager.appendCustomEntry("user_todo_edit", { phases });
		session.setTodoPhases(phases);
		mode.setTodos(phases);
		return id;
	}

	async function settle(): Promise<void> {
		await session.settleInFlightMessagePersistence();
		await session.sessionManager.flush();
	}

	const customEntries = (customType?: string) =>
		session.sessionManager
			.getBranch()
			.filter(entry => entry.type === "custom" && (customType === undefined || entry.customType === customType))
			.map(entry => entry.id);

	/** Rebuilds session and mode from the persisted session file. */
	async function reopen(): Promise<void> {
		await session.sessionManager.flush();
		session = newSession(await SessionManager.open(session.sessionManager.getSessionFile()!));
		mode = new InteractiveMode(
			session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
		extraModes.push(mode);
		await mode.reloadTodos();
	}

	it.each([
		[0, false],
		[-1, true],
	])(
		"with clear delay %d, a settled list keeps closed todos visible (%p) and history untouched",
		async (delay, visible) => {
			vi.useFakeTimers();
			setDelay(delay);
			const phases = todos("Implementation", { "done task": "completed", "abandoned task": "abandoned" });
			commit(phases);
			vi.advanceTimersByTime(0);
			await settle();
			expect(render().includes("done task")).toBe(visible);
			expect(render().includes("abandoned task")).toBe(visible);
			expect(session.getTodoPhases()).toEqual(phases);
		},
	);

	// Auto-clear on an unsettled list deleted a mid-plan's finished tasks from the HUD:
	// the counter reset and the stage renumbered. It may only fire on a settled list.
	it.each([1, 0])("keeps an unfinished plan's progress with clear delay %d", delay => {
		vi.useFakeTimers();
		setDelay(delay);
		mode.setTodos(
			todos("Implementation", { done: "completed", abandoned: "abandoned", "current task": "in_progress" }),
		);
		vi.advanceTimersByTime(60_000);
		// Abandoned counts: the walking viewport hides closed tasks, so the counter is their only trace.
		expect(render()).toContain("2/3");
		expect(render()).toContain("current task");
	});

	it("reloads the visible HUD from the explicitly attached session", async () => {
		setDelay(-1);
		const focused = newSession(SessionManager.inMemory(harness.dir));
		commit(todos("Main plan", { "stale main task": "in_progress" }));
		focused.setTodoPhases(todos("Worker plan", { finished: "completed", "current worker task": "in_progress" }));

		await mode.reloadTodos(focused);
		await focused.dispose();
		expect(render()).toContain("Worker plan");
		expect(render()).toContain("1/2");
		expect(render()).toContain("current worker task");
		expect(render()).not.toContain("stale main task");
	});

	it("keeps a matching todo open and the plan visible when its subagent completes", async () => {
		setDelay(0);
		const phases = todos("Implementation", { "Fix review comments": "pending" });
		const planEntryId = commit(phases);
		await mode.init();
		vi.useFakeTimers();
		harness.eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id: "ReviewFixer",
			index: 0,
			agent: "task",
			description: "Fix review comments",
			status: "completed",
			detached: true,
		});
		vi.advanceTimersByTime(100);
		await settle();
		// A finished subagent is not a `todo done`: nothing to dismiss, nothing persisted.
		expect(session.getTodoPhases()).toEqual(phases);
		expect(customEntries()).toEqual([planEntryId]);
		expect(render()).toContain("Fix review comments");
	});

	it("does not persist a stale reveal after the owning snapshot changes", async () => {
		vi.useFakeTimers();
		const settled = Promise.withResolvers<void>();
		vi.spyOn(session, "settleInFlightMessagePersistence").mockReturnValue(settled.promise);
		mode.setTodos(todos("Old", { old: "completed" }));
		mode.setTodoExpanded(true);
		mode.setTodos(todos("New", { new: "in_progress" }));
		settled.resolve();
		await Promise.resolve();
		expect(customEntries("todo_hud_state")).toEqual([]);
		expect(render()).toContain("new");
	});

	it("keeps a newer canonical TODO edit after an older result finishes persisting", async () => {
		const settled = Promise.withResolvers<void>();
		vi.spyOn(session, "settleInFlightMessagePersistence").mockReturnValue(settled.promise);
		const older = todos("Old", { "old task": "in_progress" });
		const newer = todos("New", { "new task": "in_progress" });
		session.setTodoPhases(older);
		mode.setTodos(older);
		const pending = mode.eventController.handleEvent({
			type: "message_end",
			message: {
				role: "toolResult",
				toolName: "todo",
				toolCallId: "old-todo",
				content: [],
				isError: false,
				timestamp: Date.now(),
				details: { phases: older },
			},
		});
		commit(newer);
		settled.resolve();
		await pending;
		expect(session.getTodoPhases()).toEqual(newer);
		expect(render()).toContain("new task");
		expect(render()).not.toContain("old task");
	});

	it("cancels an old dismissal timer when a replacement plan becomes visible", async () => {
		vi.useFakeTimers();
		setDelay(1);
		const completed = todos("Old", { old: "completed" });
		session.sessionManager.appendCustomEntry("user_todo_edit", { phases: completed });
		mode.setTodos(completed);
		vi.advanceTimersByTime(500);
		mode.setTodos(todos("New", { new: "in_progress" }));
		vi.advanceTimersByTime(1000);
		await Promise.resolve();
		expect(render()).toContain("new");
		expect(render()).not.toContain("old");
	});

	it("dismisses closed todos only once the delay elapses, treating identical edits as new snapshots", async () => {
		vi.useFakeTimers();
		setDelay(1);
		const phases = todos("Done", { "same task": "completed" });
		const ids: string[] = [];
		for (let i = 0; i < 2; i++) {
			ids.push(commit(phases));
			vi.advanceTimersByTime(999);
			expect(render()).toContain("same task");
			vi.advanceTimersByTime(1);
			await settle();
			expect(render()).toBe("");
		}
		expect(ids[1]).not.toBe(ids[0]);
		expect(session.getTodoPhases()).toEqual(phases);
		expect(customEntries("user_todo_edit")).toEqual(ids);
	});

	it("does not carry a pending dismissal into a new session with identical todos", async () => {
		vi.useFakeTimers();
		setDelay(1);
		const settled = Promise.withResolvers<void>();
		vi.spyOn(session, "settleInFlightMessagePersistence").mockReturnValue(settled.promise);
		const phases = todos("Done", { "same task": "completed" });
		commit(phases);
		const oldSessionId = session.sessionManager.getSessionId();
		vi.advanceTimersByTime(1000);

		await session.sessionManager.newSession();
		const newEntryId = commit(phases);
		expect(session.sessionManager.getSessionId()).not.toBe(oldSessionId);
		settled.resolve();
		await Promise.resolve();
		await session.sessionManager.flush();
		await Promise.resolve();
		expect(render()).toContain("same task");
		expect(session.getTodoPhases()).toEqual(phases);
		expect(session.sessionManager.getBranch().map(entry => entry.id)).toEqual([newEntryId]);
	});

	it("persists dismissal and explicit reveal across fresh session loads without losing tasks", async () => {
		vi.useFakeTimers();
		setDelay(0);
		const phases = todos("Done", { ship: "completed" });
		session.sessionManager.appendMessage(createAssistantMessage("Finished the plan."));
		commit(phases);
		vi.advanceTimersByTime(0);
		await settle();
		expect(render()).toBe("");

		await reopen();
		expect(render()).toBe("");
		expect(session.getTodoPhases()).toEqual(phases);
		mode.todoExpanded = true;
		await mode.handleTodoCommand("expand");
		expect(render()).toContain("ship");

		await reopen();
		expect(render()).toContain("ship");
		expect(session.getTodoPhases()).toEqual(phases);
	});

	const rowsWith = (lines: string[], ...parts: string[]) => lines.some(line => parts.every(p => line.includes(p)));

	it("renders a Todos tree: active stage expanded with its progress, others collapsed, none when empty", () => {
		mode.setTodos([
			...todos("Foundation", { "first task": "completed", "second task": "in_progress", "third task": "pending" }),
			...todos("Verification", { "run tests": "pending" }),
		]);
		const lines = todoRows(mode, 80);

		// Unboxed, with a bare title; overall progress colors the spine, not the title.
		expect(lines).not.toContain("─".repeat(80));
		expect(lines.find(line => line.includes("TODO"))?.trim()).toBe("TODO");
		// The completed task stays as the active stage's lead row.
		expect(rowsWith(lines, "I. Foundation", "1/3")).toBe(true);
		// The test terminal draws no emoji, so one-cell icons render as their fallbacks.
		const drawn = new ThemeSymbols({ preset: currentTheme().symbols.preset });
		const second = lines.find(line => line.includes("second task"));
		expect(second).toContain(drawn.symbol("tree.branch"));
		expect(second).toContain(drawn.symbol("checkbox.unchecked"));
		expect(lines.find(line => line.includes("first task"))).toContain(drawn.symbol("checkbox.checked"));
		expect(rowsWith(lines, "third task")).toBe(true);
		expect(rowsWith(lines, "II. Verification", "0/1")).toBe(true);
		expect(rowsWith(lines, "run tests")).toBe(false);
		expect(rowsWith(lines, "more")).toBe(false);

		mode.setTodos([]);
		expect(todoRows(mode, 80)).toHaveLength(0);
	});

	it("omits the roman numeral for a lone stage and caps long stage lists with an overflow row", () => {
		mode.setTodos(todos("Tasks", { alpha: "pending", beta: "pending" }));
		let lines = todoRows(mode, 80);
		expect(lines.find(line => line.includes("TODO"))?.trim()).toBe("TODO");
		expect(rowsWith(lines, "Tasks", "0/2")).toBe(true);
		expect(rowsWith(lines, "I. Tasks")).toBe(false);
		expect(rowsWith(lines, "alpha")).toBe(true);

		// The active stage and the four after it render; the rest collapse into one row.
		const names = ["Discovery", "Two", "Three", "Four", "Five", "Six", "Seven"];
		mode.setTodos(names.flatMap(name => todos(name, { [`${name} task`]: "pending" })));
		lines = todoRows(mode, 80);
		expect(rowsWith(lines, "II. Two")).toBe(true);
		expect(rowsWith(lines, "V. Five")).toBe(true);
		expect(rowsWith(lines, "Six")).toBe(false);
		expect(rowsWith(lines, "2 more stages")).toBe(true);
		expect(lines.find(line => line.includes("TODO"))?.trim()).toBe("TODO");
	});

	it("wraps a row wider than the panel beneath its own content instead of the panel edge", () => {
		mode.setTodos(
			todos("A stage whose name is far too long to fit on one sixty column row, stage-end", {
				finished: "completed",
				"a branch task described at such length that it has to wrap, branch-end": "in_progress",
				"the last task, also described at such length that it wraps, last-end": "pending",
			}),
		);
		const term = createTestTerminal(() => ({ main: TodoHud({ model: mode.hud.todo }) }), {
			columns: 60,
			rows: 200,
			theme: currentTheme(),
		});
		const styled = [...term.rows()];
		term.dispose();
		while (styled.length > 0 && Bun.stripANSI(styled.at(-1)!).trim() === "") styled.pop();
		const rows = styled.map(row => Bun.stripANSI(row).trimEnd());
		const indexOf = (part: string) => rows.findIndex(row => row.includes(part));
		const pad = " ".repeat(rows.find(row => row.trim() === "TODO")!.indexOf("TODO"));
		const symbols = currentTheme().symbols;
		const [branch, last, vertical] = (["tree.branch", "tree.last", "tree.vertical"] as const).map(name =>
			symbols.symbol(name),
		);
		const spine = `${pad} ${vertical}  `;
		/** Every continuation row of the logical row from `head` to `end` starts with `prefix`. */
		const expectHanging = (head: string, end: string, prefix: string) => {
			const continuations = rows.slice(indexOf(head) + 1, indexOf(end) + 1);
			expect(continuations.length).toBeGreaterThan(0);
			for (const row of continuations) expect(row).toMatch(new RegExp(`^${prefix}\\S`));
		};

		// A stage name hangs beneath itself beside the spine, which keeps the connector's
		// style instead of inheriting the bold name's weight.
		expectHanging("A stage whose", "stage-end", spine);
		const stageRow = indexOf("A stage whose");
		expect(styled[stageRow + 1]!.split(vertical)[0]).toBe(styled[stageRow]!.split(branch)[0]!);
		// A task hangs beneath its checkbox; the last task's rail ends while the spine continues.
		expect(rows[indexOf("a branch task")]).toStartWith(`${spine}${branch} `);
		expectHanging("a branch task", "branch-end", `${spine}${vertical}  `);
		expect(rows[indexOf("the last task")]).toStartWith(`${spine}${last} `);
		expectHanging("the last task", "last-end", `${spine}   `);
	});

	it("keeps a wrapped task hanging when a theme switch re-renders the panel", async () => {
		const long =
			"a task described at such length that it cannot fit on one row of the panel even at 120 columns, so it wraps";
		mode.setTodos(todos("Stage", { [long]: "in_progress", short: "pending" }));
		const before = todoRows(mode);
		const original = getCurrentThemeName() ?? "dark";
		try {
			await setTheme(original === "light" ? "dark" : "light");
			expect(todoRows(mode)).toEqual(before);
		} finally {
			await setTheme(original);
		}
	});

	it("expands and collapses the complete todo HUD through /todo", async () => {
		const tasks: Record<string, TodoStatus> = {};
		for (let i = 1; i <= 8; i++) tasks[`Task ${i}`] = i === 1 ? "in_progress" : "pending";
		mode.setTodos(todos("Implementation", tasks));

		await mode.handleTodoCommand("expand");
		await mode.handleTodoCommand("expand");
		expect(render()).toContain("Task 8");
		expect(render()).not.toContain("more todo");

		await mode.handleTodoCommand("collapse");
		await mode.handleTodoCommand("collapse");
		expect(render()).not.toContain("Task 8");
		expect(render()).toContain("3 more todos");
	});

	describe("compact todo for small terminal height (< 18 rows)", () => {
		beforeEach(() => harness.term.start());

		async function setTerminalRows(rows: number): Promise<void> {
			harness.term.resize(120, rows);
			await harness.term.waitFor(() => mode.shell.size().rows === rows);
		}

		it("switches between the tree HUD and a right-aligned status line (a done summary once finished) on resize", async () => {
			mode.setTodos(
				todos("Phase 1", { Setup: "completed", "Create API endpoints": "in_progress", Tests: "pending" }),
			);
			expect(todoRows(mode, 100).length).toBeGreaterThan(0);
			expect(statusLine(mode)).toBe("");

			await setTerminalRows(15);
			expect(todoRows(mode, 100)).toHaveLength(0);
			const line = statusLine(mode);
			expect(line).toContain("TODO 1/3");
			expect(line.trimEnd()).toEndWith("Create API endpoints");
			expect(line).toStartWith(" ");
			mode.setTodos(todos("Tasks", { "Task 1": "completed", "Task 2": "completed" }));
			expect(statusLine(mode)).toContain("TODO 2/2");
			expect(statusLine(mode)).toContain("done");

			await setTerminalRows(24);
			expect(todoRows(mode, 100).length).toBeGreaterThan(0);
			expect(statusLine(mode)).toBe("");
		});

		it("places compact todo on the right side of the active loader / intent spinner", async () => {
			await setTerminalRows(14);
			mode.setTodos(todos("Tasks", { "Inspect server": "in_progress", "Deploy fix": "pending" }));
			mode.ensureWorkingRow();
			mode.setWorkingMessage("Reading src/index.ts (esc to interrupt)");

			expect(todoRows(mode)).toHaveLength(0);
			const line = statusLine(mode, 120);
			expect(line).toContain("Inspect server");
			expect(line.indexOf("Reading src/index.ts")).toBeGreaterThanOrEqual(0);
			expect(line.indexOf("Reading src/index.ts")).toBeLessThan(line.indexOf("TODO 0/2"));
		});
	});
});
