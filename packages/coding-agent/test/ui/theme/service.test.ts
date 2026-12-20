import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	applyTerminalCapabilities,
	enableAutoTheme,
	endThemePreview,
	followSystemAppearance,
	getAvailableThemesWithPaths,
	getCurrentThemeName,
	getResolvedThemeColors,
	initTheme,
	isAutoTheme,
	isLightTheme,
	onThemeChange,
	previewTheme,
	setColorBlindMode,
	setSymbolPreset,
	setTerminalAppearance,
	setTerminalSymbolPreset,
	setTheme,
	setThemeSlot,
	stopThemeWatcher,
	type SystemAppearanceWatcher,
	type ThemeChange,
} from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { CONSERVATIVE_EMOJI } from "@oh-my-pi/pi-tui/theme/contract";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const DARK_TRUECOLOR = {
	truecolor: true,
	colors: 16_777_216,
	dark: true,
	emoji: CONSERVATIVE_EMOJI,
	styledUnderlines: false,
	italics: true,
} as const;

let changes: ThemeChange[];
let unsubscribe: () => void;

beforeEach(() => {
	initTheme({
		dark: "dark",
		light: "light",
		symbolPreset: "unicode",
		colorBlindMode: false,
		capabilities: DARK_TRUECOLOR,
	});
	changes = [];
	unsubscribe = onThemeChange(change => changes.push(change));
});

afterEach(async () => {
	unsubscribe();
	stopThemeWatcher();
	await setTerminalSymbolPreset(undefined);
});

afterAll(() => {
	// Preferences outlive a restart; leave the defaults for later test files.
	initTheme({ dark: "dark", light: "light", symbolPreset: undefined, colorBlindMode: false });
});

describe("theme service", () => {
	it("starts in auto mode on the slot the terminal's appearance picks", () => {
		expect(isAutoTheme()).toBe(true);
		expect([getCurrentThemeName(), currentTheme().dark, currentTheme().depth]).toEqual(["dark", true, "truecolor"]);

		initTheme({ capabilities: { ...DARK_TRUECOLOR, truecolor: false, colors: 256, dark: false } });
		expect([getCurrentThemeName(), currentTheme().dark, currentTheme().depth]).toEqual(["light", false, "256"]);
	});

	it("follows appearance changes in auto mode as transient repaints", async () => {
		expect(await setTerminalAppearance("light")).toBe(true);
		expect(getCurrentThemeName()).toBe("light");
		expect(changes).toEqual([{ cause: "terminal", ephemeral: true }]);
		// The same appearance again publishes nothing.
		expect(await setTerminalAppearance("light")).toBe(false);
		expect(changes).toHaveLength(1);
	});

	it("re-resolves emoji glyph forms when the terminal's emoji support changes", async () => {
		expect(currentTheme().symbols.symbol("status.success")).toBe("✓");
		expect(await applyTerminalCapabilities({ ...DARK_TRUECOLOR, emoji: { vs16Wide: true, bareFits: true } })).toBe(
			true,
		);
		expect(currentTheme().symbols.symbol("status.success")).toBe("✔");
		expect(currentTheme().symbols.symbol("tool.irc")).toBe("✉\uFE0F");
		expect(changes).toEqual([{ cause: "terminal", ephemeral: true }]);
	});

	it("changes a slot's theme live in auto mode", async () => {
		await setThemeSlot("dark", "titanium");
		expect([getCurrentThemeName(), currentTheme().name]).toEqual(["titanium", "titanium"]);
		expect(changes).toEqual([{ cause: "settings", ephemeral: false }]);
	});

	it("leaves auto mode on an explicit switch until auto is enabled again", async () => {
		expect(await setTheme("light")).toEqual({ success: true });
		expect(isAutoTheme()).toBe(false);
		expect(changes.at(-1)).toEqual({ cause: "switch", ephemeral: false });

		// A dark terminal no longer picks the dark slot.
		await setTerminalAppearance("light");
		await setTerminalAppearance("dark");
		expect(getCurrentThemeName()).toBe("light");

		await enableAutoTheme();
		expect(isAutoTheme()).toBe(true);
		expect(getCurrentThemeName()).toBe("dark");
	});

	it("falls back to the built-in dark theme when a switch fails", async () => {
		const result = await setTheme("no-such-theme-for-tests");
		expect(result.success).toBe(false);
		expect(result.error).toContain("no-such-theme-for-tests");
		expect(getCurrentThemeName()).toBe("dark");
	});

	it("previews without changing the remembered theme and restores it", async () => {
		expect(await previewTheme("light")).toEqual({ success: true });
		expect(currentTheme().name).toBe("light");
		expect(getCurrentThemeName()).toBe("dark");
		expect(changes).toEqual([{ cause: "preview", ephemeral: true }]);

		expect((await previewTheme("no-such-theme-for-tests")).success).toBe(false);
		expect(currentTheme().name).toBe("light");

		await endThemePreview();
		expect(currentTheme().name).toBe("dark");
		expect(changes.at(-1)).toEqual({ cause: "preview", ephemeral: true });
	});

	it("applies the symbol preset and color-blind mode", async () => {
		const added = currentTheme().fgSgr("toolDiffAdded");
		await setSymbolPreset("ascii");
		expect(currentTheme().symbols.preset).toBe("ascii");
		await setColorBlindMode(true);
		expect(currentTheme().fgSgr("toolDiffAdded")).not.toBe(added);
		expect(currentTheme().symbols.preset).toBe("ascii");
	});

	it("keeps a terminal's symbol preset over the preference until the terminal hands it back", async () => {
		await setTerminalSymbolPreset("nerd");
		await setSymbolPreset("ascii");
		initTheme({ capabilities: DARK_TRUECOLOR });
		expect(currentTheme().symbols.preset).toBe("nerd");
		await setTerminalSymbolPreset(undefined);
		expect(currentTheme().symbols.preset).toBe("ascii");
	});

	it("remembers preferences that arrive before the service starts", () => {
		stopThemeWatcher();
		void setThemeSlot("dark", "titanium");
		initTheme({ capabilities: DARK_TRUECOLOR });
		expect(getCurrentThemeName()).toBe("titanium");
	});
});

describe("theme queries", () => {
	it("classifies themes by their status-line background", () => {
		expect(["light", "dark", "no-such-theme-for-tests"].map(name => isLightTheme(name))).toEqual([
			true,
			false,
			false,
		]);
	});

	it("lists built-ins without a file", async () => {
		const themes = await getAvailableThemesWithPaths();
		expect(themes.find(theme => theme.name === "dark")).toEqual({ name: "dark", path: undefined });
		const names = themes.map(theme => theme.name);
		expect(names).toEqual([...names].sort());
	});

	it("resolves export colors to CSS colors", async () => {
		const colors = await getResolvedThemeColors("dark");
		for (const key in colors) expect(colors[key]).toMatch(/^#[0-9a-f]{6}$/i);
		expect(colors.accent).toBe(currentTheme().hex("accent"));
	});
});

describe("followSystemAppearance", () => {
	/** A controllable appearance watcher that records how many times it was stopped. */
	function fakeWatcher() {
		const reports: Array<(appearance: "dark" | "light") => void> = [];
		let stops = 0;
		const watch: SystemAppearanceWatcher = report => {
			reports.push(report);
			return { stop: () => stops++ };
		};
		return { watch, reports, stops: () => stops };
	}

	it("re-queries the terminal background once per macOS appearance change, not for the initial report", () => {
		const { watch, reports, stops } = fakeWatcher();
		let refreshes = 0;
		const dispose = followSystemAppearance({ refreshAppearance: () => refreshes++ }, { platform: "darwin", watch });

		// The watcher reports the current appearance on start; that is not a change.
		reports[0]!("dark");
		expect(refreshes).toBe(0);

		// A repeat of the same value (e.g. distributed notification + poll fallback) is not a change.
		reports[0]!("dark");
		expect(refreshes).toBe(0);

		reports[0]!("light");
		expect(refreshes).toBe(1);
		reports[0]!("light");
		expect(refreshes).toBe(1);

		reports[0]!("dark");
		expect(refreshes).toBe(2);

		dispose();
		expect(stops()).toBe(1);
		// Late callbacks queued before the watcher stopped no longer reach the driver.
		reports[0]!("light");
		expect(refreshes).toBe(2);
		dispose();
		expect(stops()).toBe(1);
	});

	it("does not start a watcher off macOS", () => {
		let starts = 0;
		const watch: SystemAppearanceWatcher = () => {
			starts++;
			return { stop() {} };
		};
		const dispose = followSystemAppearance({ refreshAppearance() {} }, { platform: "linux", watch });
		expect(starts).toBe(0);
		dispose();
	});

	it("starts once and disables itself when the watcher cannot start", () => {
		let attempts = 0;
		const watch: SystemAppearanceWatcher = () => {
			attempts++;
			throw new Error("native appearance watcher missing");
		};
		const dispose = followSystemAppearance({ refreshAppearance() {} }, { platform: "darwin", watch });
		expect(attempts).toBe(1);
		dispose();
		dispose();
		expect(attempts).toBe(1);
	});
});
