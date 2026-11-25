import { expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { createModeHarness } from "../helpers/tcodingagen19";

function within(root: UiNode, node: UiNode | null): boolean {
	return node !== null && (root === node || root.children().some(child => within(child, node)));
}

it("keeps /context focused fullscreen during a live turn and restores the draft", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const mock = createMockModel({
		responses: [
			async () => {
				entered.resolve();
				await release.promise;
				return { content: ["background progress completed"] };
			},
		],
	});
	const harness = await createModeHarness({
		terminal: { columns: 100, rows: 30 },
		startTerminal: true,
		setup: ({ authStorage }) => {
			authStorage.keys.setRuntime("anthropic", "test-key");
		},
		agent: { getApiKey: () => "test-key", streamFn: mock.stream },
		sessionManager: dir => SessionManager.inMemory(dir),
		session: () => ({
			settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
			autoTitle: false,
		}),
	});
	const { session, mode, term: screen } = harness;
	mode.isInitialized = true;
	new InputController(mode).setupKeyHandlers();
	mode.composer.setText("draft must survive");
	mode.shell.focus(mode.composer.field);
	const abort = vi.spyOn(session, "abort");
	const pending = session.prompt("run background fixture");
	try {
		await withTimeout(entered.promise, 2000, "fixture never entered model call");
		await mode.handleContextCommand();
		const overlay = mode.shell.overlays.top()!;
		expect(within(overlay.node, mode.shell.focused())).toBe(true);
		// Fullscreen: the viewer takes the alternate screen.
		await screen.waitFor(() => !screen.engine.isMainScreen);
		await screen.settle();
		const snapshot = screen.screen();
		const messages = JSON.stringify(session.messages);
		screen.press("enter");
		screen.press("escape");
		await screen.settle();
		expect(mode.shell.overlays.top()).toBe(overlay);
		expect(within(overlay.node, mode.shell.focused())).toBe(true);
		expect(abort).not.toHaveBeenCalled();
		expect(JSON.stringify(session.messages)).toBe(messages);
		expect(mock.calls).toHaveLength(1);
		release.resolve();
		await pending;
		expect(
			session.messages.some(
				message =>
					message.role === "assistant" &&
					message.content.some(block => block.type === "text" && block.text === "background progress completed"),
			),
		).toBe(true);
		await screen.settle();
		expect(screen.screen()).toEqual(snapshot);
		screen.press("escape");
		await screen.waitFor(() => !mode.shell.overlays.open());
		expect(mode.shell.focused()).toBe(mode.composer.field);
		expect(mode.composer.text()).toBe("draft must survive");
		expect(abort).not.toHaveBeenCalled();
		expect(mock.calls).toHaveLength(1);
		await mode.handleContextCommand();
		mode.handleToolsCommand();
		expect(mode.shell.overlays.open()).toBe(false);
		expect(mode.shell.dock.slot("report").occupied()).toBe(true);
		await mode.handleContextCommand(true);
		expect(mode.shell.overlays.open()).toBe(false);
		expect(mode.shell.dock.slot("report").occupied()).toBe(true);
		await screen.waitFor(rows => rows.some(row => row.includes("System tools")));
		const detailReport = screen.screen().join("\n");
		expect(detailReport).toContain("System tools");
		expect(detailReport).toContain("Skills");
		expect(detailReport).toContain("None");
	} finally {
		release.resolve();
		try {
			await pending;
		} finally {
			HistoryStorage.close();
			await harness.dispose();
		}
	}
});

// Regression: without blockUnderlyingFocus, a tool approval popping up under a fullscreen report
// took the keys from the /context page, so approval keys landed invisibly behind the report.
it("keeps the keys with the /context page when a tool approval arrives under it, then hands them to the ask", async () => {
	const harness = await createModeHarness({
		terminal: { columns: 100, rows: 30 },
		startTerminal: true,
		setup: ({ authStorage }) => {
			authStorage.keys.setRuntime("anthropic", "test-key");
		},
		sessionManager: dir => SessionManager.inMemory(dir),
		session: () => ({
			settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
			autoTitle: false,
		}),
	});
	const { mode, term: screen } = harness;
	try {
		await mode.init({ suppressWelcomeIntro: true });
		mode.shell.focus(mode.composer.field);
		await mode.handleContextCommand();
		const overlay = mode.shell.overlays.top()!;

		const abort = new AbortController();
		const FORM = `<form><label><input type="radio" name="db" value="sqlite" checked> SQLite</label></form>`;
		const form = mode.getToolUIContext()?.formDialog?.(FORM, { signal: abort.signal });
		if (!form) throw new Error("the interactive mode offers no form dialog");
		try {
			expect(within(overlay.node, mode.shell.focused())).toBe(true);

			screen.press("escape");
			await screen.settle();
			expect(mode.shell.overlays.open()).toBe(false);
			expect(mode.shell.focused()?.props().role).toBe("omp.ask.card");
		} finally {
			abort.abort();
			await form;
		}
	} finally {
		HistoryStorage.close();
		await harness.dispose();
	}
});
