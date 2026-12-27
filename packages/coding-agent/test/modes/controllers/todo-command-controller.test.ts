import { afterEach, describe, expect, it, type Mock, vi } from "bun:test";
import { TodoCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/todo-command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { IdleRecord } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useInteractiveMode } from "../../helpers/tcodingagen17";

const WORK: TodoPhase[] = [{ name: "Work", tasks: [{ content: "Ship it", status: "pending" }] }];

const dirs: TempDir[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await dir.remove();
});

/** A controller over `phases` whose session cwd is a fresh temp dir. */
function setup(phases: TodoPhase[] = []) {
	const dir = TempDir.createSync("omp-todo-");
	dirs.push(dir);
	const sessionManager = { appendMessage: vi.fn(), getBranch: () => [], getCwd: () => dir.path() };
	const session = {
		getTodoPhases: () => phases,
		commitTodoPhases: vi.fn(),
		sessionManager,
		recordIdle: ({ make, save }: IdleRecord) => {
			make?.();
			save?.();
		},
	};
	const ctx = {
		agent: { appendMessage: vi.fn() },
		session,
		viewSession: session,
		sessionManager,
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
});

describe("TodoCommandController across /clear", () => {
	const fixture = useInteractiveMode();

	it("saves its reminder after the boundary of a /clear that clears the conversation while it runs", async () => {
		// `/clear` parks in its memory reset: after its reset point and before its boundary write.
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(async () => {
			reached.resolve();
			await release.promise;
		});
		const { session } = fixture;
		const clearing = session.resetSessionContext();
		await reached.promise;
		try {
			await fixture.mode.handleTodoCommand("append Ship");
		} finally {
			release.resolve();
		}
		expect(await clearing).toBeDefined();
		await session.waitForIdle();
		const entries = session.sessionManager.getEntries();
		const boundary = entries.findIndex(entry => entry.type === "reset_boundary");
		const reminder = entries.findIndex(entry => entry.type === "message" && entry.message.role === "developer");
		expect(boundary).toBeGreaterThan(-1);
		expect(reminder).toBeGreaterThan(boundary);
		expect(session.agent.state.messages.filter(message => message.role === "developer")).toHaveLength(1);
	});
});
