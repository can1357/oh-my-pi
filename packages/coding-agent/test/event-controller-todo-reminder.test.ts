import { beforeAll, describe, expect, it, vi } from "bun:test";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { initTheme } from "../src/ui/theme/service";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { emit } from "./helpers/t-coding-agen-1";

beforeAll(() => {
	initTheme();
});

function createFixture() {
	const ctx = createInteractiveModeContext();
	return { ctx, controller: new EventController(ctx), present: vi.spyOn(ctx, "presentEvent") };
}

function reminder(controller: EventController, attempt: number, content = "pending task") {
	return emit(controller, "todo_reminder", { todos: [{ content, status: "pending" }], attempt, maxAttempts: 3 });
}

describe("EventController todo reminder", () => {
	it("commits each reminder into durable chat history as its own block", async () => {
		const { controller, present } = createFixture();

		await reminder(controller, 1, "old task");
		await reminder(controller, 2, "new task");

		expect(present).toHaveBeenCalledTimes(2);
		expect(present.mock.calls[0]![0]).not.toBe(present.mock.calls[1]![0]);
	});

	it("leaves committed reminders untouched when a todo tool succeeds, updating only the HUD", async () => {
		const { ctx, controller, present } = createFixture();
		const phases = [{ name: "Implementation", tasks: [{ content: "done task", status: "completed" as const }] }];
		await reminder(controller, 1);

		await emit(controller, "tool_execution_end", {
			toolCallId: "todo-1",
			toolName: "todo",
			isError: false,
			result: { content: [{ type: "text", text: "" }], details: { phases } },
		});

		expect(present).toHaveBeenCalledTimes(1);
		expect(ctx.setTodos).toHaveBeenCalledWith(phases);
	});

	it.each([{ op: "view" }, { op: "init", superseded: true }])(
		"does not replace the HUD with a read-only or superseded snapshot: %j",
		async metadata => {
			const { ctx, controller } = createFixture();
			const details = { ...metadata, phases: [{ name: "Done", tasks: [{ content: "ship", status: "completed" }] }] };

			await emit(controller, "tool_execution_end", {
				toolCallId: "todo-view",
				toolName: "todo",
				isError: false,
				result: { content: [{ type: "text", text: "Done" }], details },
			});
			await emit(controller, "message_end", {
				message: {
					role: "toolResult",
					toolName: "todo",
					toolCallId: "todo-view",
					content: [],
					isError: false,
					timestamp: 1,
					details,
				},
			});

			expect(ctx.setTodos).not.toHaveBeenCalled();
		},
	);
});
