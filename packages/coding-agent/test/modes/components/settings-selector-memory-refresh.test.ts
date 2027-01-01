import { afterAll, describe, expect, it } from "bun:test";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadHindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import { cfgHindsightApiToken } from "@oh-my-pi/pi-coding-agent/hindsight/settings";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { bubbleEvent, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import type { TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { flush } from "../../helpers/fake-clock";
import { findKind } from "../../helpers/overlay-terminal";
import { settingsScreen, setupSettingsWindow } from "../../helpers/settings-window";
import { createInputContext, fakeNode } from "../../helpers/tcodingagen16";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const mountSettingsWindow = setupSettingsWindow();

function createSelector(onCancel: () => void = () => {}, columns = 120): TestTerminal {
	return mountSettingsWindow({ callbacks: { onCancel } }, { columns });
}

/** Switch to the memory page (after appearance/model/interaction/context). */
function focusMemoryTab(term: TestTerminal): void {
	for (let i = 0; i < 4; i++) term.press("right");
}

/** The `N match(es)` search banner row. */
function banner(term: TestTerminal): string {
	return (
		settingsScreen(term)
			.split("\n")
			.find(line => /\d+ match/.test(line)) ?? ""
	);
}

/** A Tern-native event on the token row: a click arrives as `select`, opening the row as `activate`. The host holds neither during a clipboard read. */
function tokenRowEvent(term: TestTerminal, type: "select" | "activate"): void {
	const layers = term.surface.layer();
	bubbleEvent(pathTo(layers, findKind(layers[0]!, "prefs")!), { type, key: "prefs", item: cfgHindsightApiToken.id });
}

/**
 * The window with its token field open and its paste key served by the real input controller, which holds
 * later keys until the clipboard read ends. The clipboard offers text, beside `image` when given.
 */
function openTokenField(image?: { data: Uint8Array; mimeType: string }) {
	cfgMemoryBackend.set(settings, "hindsight");
	const host = createInputContext();
	const read = Promise.withResolvers<string>();
	const controller = new InputController(host.ctx, {
		readImage: async () => image ?? null,
		readText: () => read.promise,
	});
	controller.setupKeyHandlers();
	const term = mountSettingsWindow({
		callbacks: { onPasteClipboard: accepts => void controller.handleImagePaste(accepts) },
	});
	host.setFocused(
		fakeNode("col", key => {
			term.press(key.id, { kind: key.kind });
			return true;
		}),
	);
	host.fn.shell.paste.mockImplementation(text => {
		term.paste(text);
		return true;
	});
	term.type("hindsight api token");
	term.press("enter");
	return {
		term,
		/** Press a key as the terminal delivers it: past the controller's hold, then into the window. */
		press: host.press,
		/** End the pending clipboard read with `text`; the controller then replays the keys it held. */
		async deliver(text: string): Promise<void> {
			read.resolve(text);
			await flush();
		},
	};
}

describe("settings memory page and search", () => {
	it("reveals and hides condition-gated Hindsight rows the moment memory.backend changes via the submenu", () => {
		cfgMemoryBackend.set(settings, "off");
		const comp = createSelector();
		focusMemoryTab(comp);
		const hindsightRows = ["Hindsight API URL", "Hindsight API Token", "Hindsight Auto Recall"];
		const before = settingsScreen(comp);
		expect(before).toContain("Memory Backend");
		for (const row of hindsightRows) expect(before).not.toContain(row);

		// Memory Backend is the only visible row, so it is selected; its menu opens on the
		// current value, two steps from "hindsight".
		for (const key of ["enter", "down", "down", "enter"]) comp.press(key);
		expect(cfgMemoryBackend.get(settings)).toBe("hindsight");
		const after = settingsScreen(comp);
		for (const row of ["Memory Backend", ...hindsightRows]) expect(after).toContain(row);

		// Back to "off" without leaving the tab.
		for (const key of ["enter", "up", "up", "enter"]) comp.press(key);
		expect(cfgMemoryBackend.get(settings)).toBe("off");
		const off = settingsScreen(comp);
		expect(off).toContain("Memory Backend");
		for (const row of hindsightRows) expect(off).not.toContain(row);
	});

	it("saves a pasted Hindsight API token from its settings row", () => {
		cfgMemoryBackend.set(settings, "hindsight");
		cfgHindsightApiToken.set(settings, "saved-secret-token");
		const comp = createSelector();

		comp.type("hindsight api token");
		const row = settingsScreen(comp);
		expect(row).toContain("Hindsight API Token");
		expect(row).toContain("••••••••");
		expect(row).not.toContain("saved-secret-token");

		comp.press("enter");
		expect(settingsScreen(comp)).not.toContain("saved-secret-token");
		comp.press("enter");
		expect(cfgHindsightApiToken.get(settings)).toBe("saved-secret-token");
		expect(settingsScreen(comp)).not.toContain("saved-secret-token");

		comp.press("enter");
		comp.press("ctrl+u");
		comp.paste("test-token-123");
		expect(settingsScreen(comp)).not.toContain("test-token-123");
		comp.press("enter");

		expect(cfgHindsightApiToken.get(settings)).toBe("test-token-123");
		expect(loadHindsightConfig(settings).hindsightApiToken).toBe("test-token-123");
		expect(settingsScreen(comp)).not.toContain("test-token-123");
	});

	it("saves a Hindsight API token pasted with the clipboard paste key, even with an image copied beside it", async () => {
		const field = openTokenField({ data: new Uint8Array([0x89, 0x50]), mimeType: "image/png" });

		field.press("ctrl+v");
		await field.deliver("pasted-token-456");
		field.press("enter");

		expect(cfgHindsightApiToken.get(settings)).toBe("pasted-token-456");
	});

	it("keeps the saved token when Escape cancels a pending clipboard read", async () => {
		cfgHindsightApiToken.set(settings, "saved-secret-token");
		const field = openTokenField();

		field.press("ctrl+v");
		field.press("escape");
		await field.deliver("late-secret-789");
		field.press("enter");

		expect(cfgHindsightApiToken.get(settings)).toBe("saved-secret-token");
	});

	it("drops a clipboard paste that lands after a Tern click closed its field", async () => {
		cfgHindsightApiToken.set(settings, "saved-secret-token");
		const field = openTokenField();

		field.press("ctrl+v");
		tokenRowEvent(field.term, "select");
		await field.deliver("late-secret-789");
		expect(settingsScreen(field.term)).not.toContain("late-secret-789");

		// Enter would save the late text had the click left the field open.
		field.press("enter");
		expect(cfgHindsightApiToken.get(settings)).toBe("saved-secret-token");
	});

	it("drops a clipboard paste that lands after its field was closed and opened again", async () => {
		cfgHindsightApiToken.set(settings, "saved-secret-token");
		const field = openTokenField();

		field.press("ctrl+v");
		tokenRowEvent(field.term, "select");
		tokenRowEvent(field.term, "activate");
		// Held until the read ends, then typed into the reopened field.
		field.press("x");
		await field.deliver("late-secret-789");
		field.press("enter");

		expect(cfgHindsightApiToken.get(settings)).toBe("saved-secret-tokenx");
	});

	it("pastes once while the clipboard paste key is held down", async () => {
		const field = openTokenField();

		field.press("ctrl+v");
		field.press("ctrl+v", { kind: "repeat" });
		await field.deliver("token-1");
		field.press("enter");

		expect(cfgHindsightApiToken.get(settings)).toBe("token-1");
	});

	it("clears the global settings search on Escape before closing the selector", () => {
		let cancelCount = 0;
		const comp = createSelector(() => {
			cancelCount++;
		});

		// Typing starts the cross-tab search: the banner shows the query and its matches.
		comp.type("b");
		expect(banner(comp)).toContain(" b ");

		// First Escape exits search mode without closing the panel.
		comp.press("escape");
		expect(cancelCount).toBe(0);
		expect(settingsScreen(comp)).not.toMatch(/\d+ match/);

		comp.press("escape");
		expect(cancelCount).toBe(1);
	});

	it("puts the exact global settings search hit before incidental matches", () => {
		const comp = createSelector();
		comp.type("fetch provider");

		const rendered = settingsScreen(comp);
		const providersIndex = rendered.indexOf("Providers");
		const appearanceIndex = rendered.indexOf("Appearance");

		expect(rendered).toContain("Fetch Provider");
		expect(rendered).not.toContain("Include Model in Prompt");
		expect(rendered).not.toContain("Service Tier");
		expect(providersIndex).toBeGreaterThanOrEqual(0);
		if (appearanceIndex >= 0) {
			expect(appearanceIndex).toBeGreaterThan(providersIndex);
		}
	});

	it("supports editor hotkeys in the global search bar", () => {
		const comp = createSelector();

		// alt+backspace deletes the trailing word from the query.
		comp.type("image provider");
		comp.press("alt+backspace");
		expect(banner(comp)).toContain("image");
		expect(banner(comp)).not.toContain("provider");

		// Arrow keys move the cursor; typing inserts mid-query instead of appending.
		comp.press("ctrl+u"); // clears the query before the cursor
		comp.type("model");
		for (let i = 0; i < 5; i++) comp.press("left");
		comp.type("x");
		expect(banner(comp)).toContain("xmodel");
	});

	it("delegates Escape to an open settings submenu before closing the selector", () => {
		let cancelCount = 0;
		cfgMemoryBackend.set(settings, "off");
		const comp = createSelector(() => {
			cancelCount++;
		});
		focusMemoryTab(comp);

		comp.press("enter");
		comp.press("escape");
		expect(cancelCount).toBe(0);
		expect(settingsScreen(comp)).toContain("Memory Backend");

		comp.press("escape");
		expect(cancelCount).toBe(1);
	});
});
