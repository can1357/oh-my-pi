import { afterEach, describe, expect, it, type Mock, vi } from "bun:test";
import { TodoCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/todo-command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { TODO_USER_EDIT_DATA_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { type TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { TempDir } from "@oh-my-pi/pi-utils";

const WORK: TodoPhase[] = [{ name: "Work", tasks: [{ content: "Ship it", status: "pending" }] }];

const dirs: TempDir[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await dir.remove();
});

/** A controller over `phases` whose session cwd is a fresh temp dir. */
function setup(phases: TodoPhase[] = []) {
	const dir = TempDir.createSync("@omp-todo-");
	dirs.push(dir);
	const ctx = {
		agent: { appendMessage: vi.fn() },
		session: { getTodoPhases: () => phases, commitTodoPhases: vi.fn() },
		sessionManager: { appendMessage: vi.fn(), getBranch: () => [], getCwd: () => dir.path() },
		setTodos: vi.fn(),
		showError: vi.fn(),
		showStatus: vi.fn(),
		showWarning: vi.fn(),
	} as unknown as InteractiveModeContext;
	const run = (args: string) => new TodoCommandController(ctx).handleTodoCommand(args);
	/** The reminder text the command appended for the model. */
	const reminder = () => {
		const appendMessage = ctx.agent.appendMessage as unknown as Mock<(message: unknown) => void>;
		expect(appendMessage).toHaveBeenCalledTimes(1);
		return (appendMessage.mock.calls[0][0] as { content: Array<{ text: string }> }).content[0].text;
	};
	return { ctx, dir, run, reminder };
}

describe("TodoCommandController", () => {
	it.each([
		["the default TODO.md under the session cwd", "TODO.md", ""],
		["a quoted path with spaces", "todo file.md", "quoted"],
	])("exports to %s", async (_name, file, quoted) => {
		const { ctx, dir, run } = setup(WORK);
		const target = dir.join(file);
		await run(quoted ? `export "${target}"` : "export");
		expect(await Bun.file(target).text()).toBe("# Work\n- [ ] Ship it\n");
		expect(ctx.showStatus).toHaveBeenCalledWith(`Wrote todos to ${target}`);
		expect(ctx.showError).not.toHaveBeenCalled();
	});

	it("imports multiline tasks from an unchanged export", async () => {
		const phases: TodoPhase[] = [
			{
				name: "Work",
				tasks: [
					{ content: "Run tests\nCheck logs", status: "in_progress" },
					{ content: "Record results  \n\n# Output\n  - [x] Example\n\\- Literal backslash", status: "pending" },
				],
			},
			{ name: "Cleanup", tasks: [{ content: "Remove test files", status: "pending" }] },
		];
		const { ctx, run } = setup(phases);
		await run("export");
		await run("import");
		expect(ctx.showError).not.toHaveBeenCalled();
		expect(ctx.session.commitTodoPhases).toHaveBeenCalledWith(phases);
	});

	it.each([
		["the default TODO.md under the session cwd", "TODO.md", ""],
		["a quoted path with spaces", "todo file.md", "quoted"],
	])("imports %s", async (_name, file, quoted) => {
		const { ctx, dir, run } = setup();
		const target = dir.join(file);
		await Bun.write(target, "# Imported\n- [ ] From cwd\n");
		await run(quoted ? `import "${target}"` : "import");

		const expected: TodoPhase[] = [{ name: "Imported", tasks: [{ content: "From cwd", status: "in_progress" }] }];
		expect(ctx.session.commitTodoPhases).toHaveBeenCalledWith(expected);
		expect(ctx.setTodos).toHaveBeenCalledWith(expected);
		expect(ctx.agent.appendMessage).toHaveBeenCalledWith(expect.objectContaining({ role: "developer" }));
		expect(ctx.sessionManager.appendMessage).toHaveBeenCalledWith(expect.objectContaining({ role: "developer" }));
		expect(ctx.showStatus).toHaveBeenCalledWith(`Imported 1 phase(s), 1 task(s) from ${target}.`);
		expect(ctx.showError).not.toHaveBeenCalled();
	});

	it.each([
		["import parse errors", "import", "Could not parse ", "TODO.md:"],
		["invalid internal-scheme import paths", "import agent://todo", "Failed to read todos:", "internal scheme"],
		["invalid internal-scheme export paths", "export agent://todo", "Failed to write todos:", "internal scheme"],
	])("reports %s without committing", async (_name, command, prefix, detail) => {
		const { ctx, dir, run } = setup(WORK);
		await Bun.write(dir.join("TODO.md"), "# Imported\n- [ ] Valid task\nnot a todo\n");
		await run(command);
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining(prefix));
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining(detail));
		expect(ctx.session.commitTodoPhases).not.toHaveBeenCalled();
		expect(ctx.setTodos).not.toHaveBeenCalled();
	});

	it("reports invalid internal-scheme import paths without committing", async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-todo-import-scheme-"));
		const ctx = createContext(tempRoot, []);
		const controller = new TodoCommandController(ctx);

		await controller.handleTodoCommand("import agent://todo");

		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("Failed to read todos:"));
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("internal scheme"));
		expect(ctx.session.commitTodoPhases).not.toHaveBeenCalled();
		expect(ctx.setTodos).not.toHaveBeenCalled();
	});

	it("reports invalid internal-scheme export paths", async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-todo-export-invalid-"));
		const phases: TodoPhase[] = [{ name: "Work", tasks: [{ content: "Ship it", status: "pending" }] }];
		const ctx = createContext(tempRoot, phases);
		const controller = new TodoCommandController(ctx);

		await controller.handleTodoCommand("export agent://todo");

		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("Failed to write todos:"));
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("internal scheme"));
	});

	function reminderTextFrom(ctx: InteractiveModeContext): string {
		const appendMessage = ctx.agent.appendMessage as unknown as Mock<(message: unknown) => void>;
		const message = appendMessage.mock.calls[0][0] as { content: string | Array<{ text: string }> };
		return typeof message.content === "string" ? message.content : message.content[0].text;
	}

	function snapshotMessageFrom(ctx: InteractiveModeContext): {
		role: string;
		customType: string;
		display: boolean;
		content: Array<{ text: string }>;
	} {
		const appendMessage = ctx.agent.appendMessage as unknown as Mock<(message: unknown) => void>;
		return appendMessage.mock.calls[1][0] as {
			role: string;
			customType: string;
			display: boolean;
			content: Array<{ text: string }>;
		};
	}

	it("tells the model not to recreate the list after /todo rm (all)", async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-todo-rm-all-"));
		const phases: TodoPhase[] = [
	it.each([
		["rm", [/intentionally cleared the todo list/, /Do NOT recreate/i]],
		["rm Auth", [/Do NOT re-add them/i]],
	])("tells the model not to bring back what /todo %s removed", async (command, patterns) => {
		const { run, reminder } = setup([
			{ name: "Foundation", tasks: [{ content: "Scaffold crate", status: "in_progress" }] },
			{ name: "Auth", tasks: [{ content: "Port credential store", status: "pending" }] },
		]);
		await run(command);
		for (const pattern of patterns) expect(reminder()).toMatch(pattern);
	});

	it("keeps status-mutation reminders neutral (no do-not-recreate directive)", async () => {
		const { run, reminder } = setup([
			{ name: "Foundation", tasks: [{ content: "Scaffold crate", status: "in_progress" }] },
		]);
		await run("done");
		expect(reminder()).not.toMatch(/Do NOT/i);
	});

	it('removes the task Ship it for /todo rm "Ship it" and keeps the phase Notes for "Ship it"', async () => {
		tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pi-tui-todo-rm-quoted-"));
		const phaseName = 'Notes for "Ship it"';
		const phases: TodoPhase[] = [
			{ name: phaseName, tasks: [{ content: "Keep the notes", status: "pending" }] },
			{ name: "Release", tasks: [{ content: "Ship it", status: "pending" }] },
		];
		const ctx = createContext(tempRoot, phases);
		const controller = new TodoCommandController(ctx);

		await controller.handleTodoCommand('rm "Ship it"');

		expect(ctx.showError).not.toHaveBeenCalled();
		expect(ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining("Ship it"));
		expect(ctx.session.commitTodoPhases).toHaveBeenCalledWith([
			{ name: phaseName, tasks: [{ content: "Keep the notes", status: "in_progress" }] },
			{ name: "Release", tasks: [] },
		]);
		expect(reminderTextFrom(ctx)).toMatch(/Do NOT re-add them/i);
		expect(reminderTextFrom(ctx)).not.toContain("Keep the notes");
		expect(reminderTextFrom(ctx)).not.toContain(phaseName);
		const snapshot = snapshotMessageFrom(ctx);
		expect(snapshot).toEqual(
			expect.objectContaining({
				role: "custom",
				customType: TODO_USER_EDIT_DATA_MESSAGE_TYPE,
				display: false,
			}),
		);
		expect(snapshot.content[0].text).toContain("Keep the notes");
		expect(snapshot.content[0].text).toContain(phaseName);
	});
});
