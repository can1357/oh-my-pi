import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import * as fs from "node:fs";
import { setImmediate } from "node:timers/promises";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { cfgTasksTodoClearDelay } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { TODO_HUD_STATE_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { IsolatedDaemon } from "./fixtures/daemon-harness";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { type HeldSessionWrites, holdSessionWrites } from "./helpers/held-session-write";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

setDefaultTimeout(30_000);

let daemon: IsolatedDaemon;
beforeAll(async () => {
	daemon = await IsolatedDaemon.running();
});
afterAll(() => daemon.dispose());

describe.skipIf(process.platform === "win32")("InteractiveMode while the session file is slow", () => {
	let h: ModeHarness;
	let held: HeldSessionWrites | undefined;
	beforeEach(async () => {
		h = await createModeHarness({ sessionManager: dir => SessionManager.create(dir, dir) });
		const manager = h.session.sessionManager;
		manager.appendMessage({ role: "user", content: "hi", timestamp: 1 });
		manager.appendMessage(createAssistantMessage("yo"));
		await manager.ensureOnDisk();
		await h.mode.init();
		await manager.pendingSaves();
	});
	afterEach(async () => {
		held?.release();
		held = undefined;
		await h.dispose();
	});

	it("shows typed keys while a line waits for the disk, and saves the line afterwards", async () => {
		const manager = h.session.sessionManager;
		const file = manager.getSessionFile()!;
		// The terminal UI itself turned the background writes on.
		manager.appendCustomEntry("probe", "first");
		expect(manager.pendingSaves()).toBeDefined();
		await manager.pendingSaves();
		held = holdSessionWrites(h.dir);
		manager.appendCustomEntry("probe", "second");
		h.term.type("still typing");
		await h.term.waitFor(screen => screen.some(row => row.includes("still typing")));
		expect(fs.readFileSync(file, "utf8")).not.toContain('"second"');
		held.release();
		await manager.pendingSaves();
		expect(fs.readFileSync(file, "utf8")).toContain('"second"');
	});

	it("clears a finished to-do list without finishing the save on the thread that reads keys", async () => {
		const manager = h.session.sessionManager;
		const file = manager.getSessionFile()!;
		const phases: TodoPhase[] = [{ name: "Done", tasks: [{ content: "ship", status: "completed" }] }];
		cfgTasksTodoClearDelay.override(h.session.settings, 0);
		manager.appendCustomEntry("user_todo_edit", { phases });
		h.session.setTodoPhases(phases);
		await manager.pendingSaves();
		held = holdSessionWrites(h.dir);
		h.mode.setTodos(phases);
		while (!JSON.stringify(manager.getBranch().at(-1)).includes(TODO_HUD_STATE_CUSTOM_TYPE)) await setImmediate();
		await setImmediate();
		// A blocking flush would have written the line on this thread by now.
		expect(fs.readFileSync(file, "utf8")).not.toContain(TODO_HUD_STATE_CUSTOM_TYPE);
		expect(h.mode.hud.todo.hidden()).toBe(false);
		held.release();
		while (!h.mode.hud.todo.hidden()) await setImmediate();
		expect(fs.readFileSync(file, "utf8")).toContain(TODO_HUD_STATE_CUSTOM_TYPE);
	});

	it("schedules a prompt without finishing the save on the thread that reads keys", async () => {
		const manager = h.session.sessionManager;
		const file = manager.getSessionFile()!;
		held = holdSessionWrites(h.dir);
		h.session.scheduledPrompts.add("scheduled hello", Date.now() + 3_600_000);
		await setImmediate();
		expect(fs.readFileSync(file, "utf8")).not.toContain("scheduled hello");
		held.release();
		await manager.pendingSaves();
		expect(fs.readFileSync(file, "utf8")).toContain("scheduled hello");
	});
});
