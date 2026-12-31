import { afterAll, describe, expect, it, vi } from "bun:test";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadHindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import { cfgHindsightApiToken } from "@oh-my-pi/pi-coding-agent/hindsight/settings";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { bubbleEvent, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import type { TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import type { TspPrefsProps } from "@oh-my-pi/pi-wire";
import { findKind } from "../../helpers/overlay-terminal";
import { settingsScreen, setupSettingsWindow } from "../../helpers/settings-window";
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

/** The row the window has open for editing, as its native node reports it. */
function editingRow(term: TestTerminal): string | undefined {
	return (findKind(term.surface.layer()[0]!, "prefs")!.props() as TspPrefsProps).editing?.row;
}

/** A Tern-native event on the token row: a click arrives as `select`, opening the row as `activate`. The host holds neither during a clipboard read. */
function tokenRowEvent(term: TestTerminal, type: "select" | "activate"): void {
	const layers = term.surface.layer();
	bubbleEvent(pathTo(layers, findKind(layers[0]!, "prefs")!), { type, key: "prefs", item: cfgHindsightApiToken.id });
}

/** A host whose clipboard reads end when the test delivers them: like the real one, it pastes a read's text only while the window still accepts it. */
function clipboardHost() {
	const reads: (() => boolean)[] = [];
	return {
		read: (accepts: () => boolean): void => {
			reads.push(accepts);
		},
		/** End every pending read with `text` on the clipboard, oldest first. */
		deliver(term: TestTerminal, text: string): void {
			if (reads.length === 0) throw new Error("No clipboard read is pending");
			for (const accepts of reads.splice(0)) if (accepts()) term.paste(text);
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

	it("saves a Hindsight API token pasted with the clipboard paste key", () => {
		cfgMemoryBackend.set(settings, "hindsight");
		const host = clipboardHost();
		const term = mountSettingsWindow({ callbacks: { onPasteClipboard: host.read } });

		term.type("hindsight api token");
		term.press("enter");
		term.press("ctrl+v");
		host.deliver(term, "pasted-token-456");
		term.press("enter");

		expect(cfgHindsightApiToken.get(settings)).toBe("pasted-token-456");
	});

	it("drops a clipboard paste that lands after a Tern click closed its field", () => {
		cfgMemoryBackend.set(settings, "hindsight");
		const host = clipboardHost();
		const term = mountSettingsWindow({ callbacks: { onPasteClipboard: host.read } });

		term.type("hindsight api token");
		term.press("enter");
		term.press("ctrl+v");
		tokenRowEvent(term, "select");
		expect(editingRow(term)).toBeUndefined();

		host.deliver(term, "late-secret-789");

		expect(settingsScreen(term)).not.toContain("late-secret-789");
	});

	it("drops a clipboard paste that lands after its field was closed and opened again", () => {
		cfgMemoryBackend.set(settings, "hindsight");
		cfgHindsightApiToken.set(settings, "saved-secret-token");
		const host = clipboardHost();
		const term = mountSettingsWindow({ callbacks: { onPasteClipboard: host.read } });

		term.type("hindsight api token");
		term.press("enter");
		term.press("ctrl+v");
		tokenRowEvent(term, "select");
		tokenRowEvent(term, "activate");
		expect(editingRow(term)).toBe(cfgHindsightApiToken.id);

		host.deliver(term, "late-secret-789");
		term.press("enter");

		expect(cfgHindsightApiToken.get(settings)).toBe("saved-secret-token");
	});

	it("pastes once when a second paste key overlaps a pending clipboard read", () => {
		cfgMemoryBackend.set(settings, "hindsight");
		const host = clipboardHost();
		const term = mountSettingsWindow({ callbacks: { onPasteClipboard: host.read } });

		term.type("hindsight api token");
		term.press("enter");
		term.press("ctrl+v");
		term.press("ctrl+v");
		host.deliver(term, "token-1");
		term.press("enter");

		expect(cfgHindsightApiToken.get(settings)).toBe("token-1");
	});

	it("asks the host for the clipboard once while the paste key is held down", () => {
		cfgMemoryBackend.set(settings, "hindsight");
		const read = vi.fn();
		const term = mountSettingsWindow({ callbacks: { onPasteClipboard: read } });

		term.type("hindsight api token");
		term.press("enter");
		term.press("ctrl+v");
		term.press("ctrl+v", { kind: "repeat" });

		expect(read).toHaveBeenCalledTimes(1);
	});

	it("keeps a terminal paste made while a clipboard read is still pending", () => {
		cfgMemoryBackend.set(settings, "hindsight");
		const host = clipboardHost();
		const term = mountSettingsWindow({ callbacks: { onPasteClipboard: host.read } });

		term.type("hindsight api token");
		term.press("enter");
		term.press("ctrl+v");
		// Escape freed the host's held input while its read ran on, so typing and a terminal paste reach the window first.
		term.press("x");
		term.paste("fresh-token");
		host.deliver(term, "stale-token");
		term.press("enter");

		expect(cfgHindsightApiToken.get(settings)).toBe("xfresh-token");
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
