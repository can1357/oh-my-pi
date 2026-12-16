import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { cfgConfirmClear, cfgConfirmInterrupt } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { createInputContext } from "./helpers/tcodingagen16";

beforeEach(async () => {
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
});

describe("InputController confirmClear", () => {
	it("off (default): the first press clears and a second quits", () => {
		const t = createInputContext({ ctx: { settings: Settings.instance } });
		t.editor.setText("draft");
		const controller = new InputController(t.ctx);
		controller.handleCtrlC();
		expect(t.fn.clearEditor).toHaveBeenCalledTimes(1);
		controller.handleCtrlC();
		expect(t.fn.shutdown).toHaveBeenCalledTimes(1);
	});

	it("double: hints first, clears on the second press, and that clear does not arm the exit", () => {
		cfgConfirmClear.set(Settings.instance, "double");
		const t = createInputContext({ ctx: { settings: Settings.instance } });
		t.editor.setText("draft");
		const controller = new InputController(t.ctx);
		controller.handleCtrlC();
		expect(t.fn.clearEditor).not.toHaveBeenCalled();
		expect(t.fn.showStatus).toHaveBeenCalledTimes(1);
		controller.handleCtrlC();
		expect(t.fn.clearEditor).toHaveBeenCalledTimes(1);
		expect(t.fn.shutdown).not.toHaveBeenCalled();
	});

	it("double: an empty draft keeps the clear-then-exit ladder", () => {
		cfgConfirmClear.set(Settings.instance, "double");
		const t = createInputContext({ ctx: { settings: Settings.instance } });
		const controller = new InputController(t.ctx);
		controller.handleCtrlC();
		controller.handleCtrlC();
		expect(t.fn.showStatus).not.toHaveBeenCalled();
		expect(t.fn.shutdown).toHaveBeenCalledTimes(1);
	});

	it.each([true, false])("confirm: clears only on yes (answer %p)", async answer => {
		cfgConfirmClear.set(Settings.instance, "confirm");
		const confirm = vi.fn(() => Promise.resolve(answer));
		const t = createInputContext({ ctx: { settings: Settings.instance, showHookConfirm: confirm } });
		t.editor.setText("draft");
		new InputController(t.ctx).handleCtrlC();
		expect(t.fn.clearEditor).not.toHaveBeenCalled();
		expect(confirm).toHaveBeenCalledTimes(1);
		await confirm.mock.results[0]?.value;
		expect(t.fn.clearEditor).toHaveBeenCalledTimes(answer ? 1 : 0);
		expect(t.fn.shutdown).not.toHaveBeenCalled();
	});
});

describe("InputController confirmInterrupt", () => {
	it("off (default): Esc aborts a streaming turn at once", () => {
		const t = createInputContext({ ctx: { settings: Settings.instance }, session: { isStreaming: true } });
		new InputController(t.ctx).handleInterrupt();
		expect(t.session.abort).toHaveBeenCalledTimes(1);
	});

	it.each([true, false])("on: Esc aborts a streaming turn only on yes (answer %p)", async answer => {
		cfgConfirmInterrupt.set(Settings.instance, true);
		const confirm = vi.fn(() => Promise.resolve(answer));
		const t = createInputContext({
			ctx: { settings: Settings.instance, showHookConfirm: confirm },
			session: { isStreaming: true },
		});
		new InputController(t.ctx).handleInterrupt();
		expect(t.session.abort).not.toHaveBeenCalled();
		expect(confirm).toHaveBeenCalledTimes(1);
		await confirm.mock.results[0]?.value;
		expect(t.session.abort).toHaveBeenCalledTimes(answer ? 1 : 0);
	});

	it.each([true, false])("on: Esc cancels a retry whose request is running only on yes (answer %p)", async answer => {
		cfgConfirmInterrupt.set(Settings.instance, true);
		const confirm = vi.fn(() => Promise.resolve(answer));
		const t = createInputContext({
			ctx: { settings: Settings.instance, showHookConfirm: confirm },
			session: { isStreaming: true, isRetrying: true, isRetryRequestInFlight: true },
		});
		new InputController(t.ctx).handleInterrupt();
		expect(t.session.abortRetry).not.toHaveBeenCalled();
		expect(confirm).toHaveBeenCalledTimes(1);
		await confirm.mock.results[0]?.value;
		expect(t.session.abortRetry).toHaveBeenCalledTimes(answer ? 1 : 0);
	});

	it("on: Esc cancels a retry still waiting to send without asking", () => {
		cfgConfirmInterrupt.set(Settings.instance, true);
		const confirm = vi.fn(() => Promise.resolve(false));
		const t = createInputContext({
			ctx: { settings: Settings.instance, showHookConfirm: confirm },
			session: { isStreaming: true, isRetrying: true },
		});
		new InputController(t.ctx).handleInterrupt();
		expect(confirm).not.toHaveBeenCalled();
		expect(t.session.abortRetry).toHaveBeenCalledTimes(1);
	});

	it("on: a yes given after its turn ended does not stop the next turn", async () => {
		cfgConfirmInterrupt.set(Settings.instance, true);
		const answer = Promise.withResolvers<boolean>();
		let dialogSignal: AbortSignal | undefined;
		const confirm = vi.fn((_title: string, _message: string, options?: { signal?: AbortSignal }) => {
			dialogSignal = options?.signal;
			return answer.promise;
		});
		const t = createInputContext({
			ctx: { settings: Settings.instance, showHookConfirm: confirm },
			session: { isStreaming: true },
		});
		new InputController(t.ctx).handleInterrupt();
		// The turn that opened the dialog ends; loop mode starts another one, still streaming.
		for (const [listener] of t.session.subscribe.mock.calls) listener({ type: "agent_end" });
		expect(dialogSignal?.aborted).toBe(true);
		answer.resolve(true);
		// The controller's handler was attached first, so it has run once this await resumes.
		await answer.promise;
		expect(t.session.abort).not.toHaveBeenCalled();
	});

	it("on: guards the working-turn abort and skips the dialog for the stop control", async () => {
		cfgConfirmInterrupt.set(Settings.instance, true);
		const confirm = vi.fn(() => Promise.resolve(false));
		const t = createInputContext({ ctx: { settings: Settings.instance, showHookConfirm: confirm, working: "turn" } });
		const controller = new InputController(t.ctx);
		controller.handleInterrupt();
		expect(confirm).toHaveBeenCalledTimes(1);
		await confirm.mock.results[0]?.value;
		expect(t.session.abort).not.toHaveBeenCalled();

		controller.handleInterrupt({ confirmed: true });
		expect(confirm).toHaveBeenCalledTimes(1);
		expect(t.session.abort).toHaveBeenCalledTimes(1);
	});
});
