import { afterEach, expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { USER_TODO_EDIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { captureStdio, mockModelSession } from "./helpers/ucodingagen17";

afterEach(() => vi.restoreAllMocks());

it("prints the requested answer without continuing stale todos in print mode", async () => {
	const stdio = captureStdio();
	const model = createMockModel({ responses: [{ content: ["PONG"] }, { content: ["UNREQUESTED FOLLOWUP"] }] });
	const sessionManager = SessionManager.inMemory();
	sessionManager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, {
		phases: [{ name: "Parked work", tasks: [{ content: "Await access", status: "in_progress" }] }],
	});
	await using fixture = await mockModelSession(model, {
		settings: { "compaction.enabled": false, "todo.enabled": true, "todo.reminders": true },
		sessionManager,
	});

	expect(await runPrintMode(fixture.session, { mode: "text", initialMessage: "Reply with PONG" })).toBe(0);
	expect(stdio.out()).toBe("PONG\n");
	expect(model.calls).toHaveLength(1);
});
