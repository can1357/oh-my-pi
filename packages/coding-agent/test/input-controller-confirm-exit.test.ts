import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { cfgConfirmExit } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { createInputContext } from "./helpers/tcodingagen16";

beforeEach(async () => {
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
});

describe("InputController confirmExit", () => {
	it("quits immediately when the setting is off (default)", () => {
		const t = createInputContext({ ctx: { settings: Settings.instance } });
		new InputController(t.ctx).handleCtrlD();
		expect(t.fn.shutdown).toHaveBeenCalledTimes(1);
		expect(t.fn.showStatus).not.toHaveBeenCalled();
	});

	it("double: the first press hints instead of quitting, the second quits", async () => {
		cfgConfirmExit.set(Settings.instance, "double");
		const t = createInputContext({ ctx: { settings: Settings.instance } });
		const controller = new InputController(t.ctx);
		controller.handleCtrlD();
		expect(t.fn.shutdown).not.toHaveBeenCalled();
		expect(t.fn.showStatus).toHaveBeenCalledTimes(1);
		controller.handleCtrlD();
		expect(t.fn.shutdown).toHaveBeenCalledTimes(1);
	});

	it("confirm: shutdown only after the dialog answers yes", async () => {
		cfgConfirmExit.set(Settings.instance, "confirm");
		const confirm = vi.fn(() => Promise.resolve(true));
		const t = createInputContext({ ctx: { settings: Settings.instance, showHookConfirm: confirm } });
		const controller = new InputController(t.ctx);
		controller.handleCtrlD();
		expect(t.fn.shutdown).not.toHaveBeenCalled();
		await Bun.sleep(0);
		expect(confirm).toHaveBeenCalledTimes(1);
		expect(t.fn.shutdown).toHaveBeenCalledTimes(1);
	});

	it("confirm: no shutdown when the dialog is refused", async () => {
		cfgConfirmExit.set(Settings.instance, "confirm");
		const confirm = vi.fn(() => Promise.resolve(false));
		const t = createInputContext({ ctx: { settings: Settings.instance, showHookConfirm: confirm } });
		const controller = new InputController(t.ctx);
		controller.handleCtrlD();
		await Bun.sleep(0);
		expect(t.fn.shutdown).not.toHaveBeenCalled();
	});

	it("confirm: quits at once while teardown is already failing", () => {
		cfgConfirmExit.set(Settings.instance, "confirm");
		const confirm = vi.fn();
		const t = createInputContext({
			ctx: { settings: Settings.instance, showHookConfirm: confirm, teardownFailed: true },
		});
		new InputController(t.ctx).handleCtrlD();
		expect(confirm).not.toHaveBeenCalled();
		expect(t.fn.shutdown).toHaveBeenCalledTimes(1);
	});
});
