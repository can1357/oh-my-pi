/**
 * Input that arrives with or right after a paste:
 * - a menu-sized paste whose stdin read also carries Enter (the driver marks that key
 *   `afterPaste`) is staged as a chip and submitted instead of opening the large-paste menu;
 * - keys typed while an image paste is still landing wait for it and replay in order, so an
 *   Enter right after Ctrl+V submits with the image attached.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { isSettingsInitialized, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { initTheme } from "../src/ui/theme/service";
import { attachTerminal, createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { gate } from "./helpers/tcodingagen16";

const PNG_1X1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);
const LARGE = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
const restoreTheme = currentTheme();

beforeAll(async () => {
	initTheme();
	if (!isSettingsInitialized()) await Settings.init({ inMemory: true });
});

afterAll(() => {
	setCurrentTheme(restoreTheme);
});

afterEach(() => {
	vi.restoreAllMocks();
});

function setup(readImage: () => Promise<{ data: Uint8Array; mimeType: string } | null> = async () => null) {
	const ctx = createInteractiveModeContext({
		settings: Settings.isolated({ "paste.largeMenuThreshold": 20, "images.autoResize": false }),
		session: { prewarmModelConnection: () => {} },
	});
	const submitted: string[] = [];
	const controller = new InputController(ctx, {
		readImage: readImage as never,
		readText: async () => "",
		readMacFileUrls: async () => [],
		isTerminalLocal: () => true,
	});
	controller.setupKeyHandlers();
	ctx.composer.onSubmit = text => void submitted.push(text);
	const enter = (afterPaste: boolean) =>
		ctx.shell.input({
			type: "key",
			key: { id: "enter", kind: "press", raw: "\r", ...(afterPaste ? { afterPaste } : {}) },
		});
	return { ctx, term: attachTerminal(ctx), submitted, enter };
}

describe("paste then Enter", () => {
	it("in one read stages the paste and submits it without the large-paste menu", async () => {
		const { ctx, term, submitted, enter } = setup();
		term.paste(LARGE);
		enter(true);
		await Promise.resolve();
		expect(ctx.showHookSelector).not.toHaveBeenCalled();
		// The chip is staged with the space after it, as a typed chip is.
		expect(submitted).toEqual([`${LARGE} `]);
	});

	it("in a later read lets the open menu take the Enter", async () => {
		const { ctx, term, submitted, enter } = setup();
		const menu = new ExtensionUiController(ctx);
		const opened = vi.spyOn(ctx, "showHookSelector").mockImplementation((...args) => menu.showHookSelector(...args));
		term.paste(LARGE);
		await Promise.resolve();
		expect(opened).toHaveBeenCalledTimes(1);
		// It picks the first action instead of submitting the draft.
		enter(false);
		expect(await opened.mock.results[0]?.value).toBe("Attach as a wrapped block");
		expect(submitted).toEqual([]);
	});
});

describe("keys typed during an image paste", () => {
	it("wait for the image and replay in order", async () => {
		const g = gate();
		const { ctx, term, submitted, enter } = setup(async () => {
			await g.hold();
			return { data: new Uint8Array(PNG_1X1), mimeType: "image/png" };
		});
		term.paste("");
		term.type("hi");
		enter(false);
		expect(ctx.composer.text()).toBe("");
		expect(submitted).toEqual([]);

		g.release();
		for (let i = 0; i < 200 && submitted.length === 0; i++) await Bun.sleep(5);
		expect(submitted[0]).toMatch(/^\[Image #1[^\]]*\] hi$/);
		// The submission carries the image the paste attached.
		expect(ctx.composer.pendingImages).toHaveLength(1);
		expect(ctx.composer.text()).toBe("");
	});
});
