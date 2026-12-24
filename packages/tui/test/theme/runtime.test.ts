import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { __resetDirsFromEnvForTests, getCustomThemesDir, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createRoot, effect } from "@oh-my-pi/pi-tui";
import {
	builtinThemes,
	CONSERVATIVE_EMOJI,
	currentTheme,
	loadThemeSync,
	type ResolvedTheme,
	setCurrentTheme,
	ThemeController,
	type ThemeLoadError,
} from "@oh-my-pi/pi-tui/theme/index";
import * as loader from "@oh-my-pi/pi-tui/theme/loader";

const TRUECOLOR_DARK = {
	truecolor: true,
	colors: 16_777_216,
	dark: true,
	emoji: CONSERVATIVE_EMOJI,
	styledUnderlines: false,
	italics: true,
} as const;
const TRUECOLOR_LIGHT = { ...TRUECOLOR_DARK, dark: false };
const PALETTE_DARK = { ...TRUECOLOR_DARK, truecolor: false, colors: 256 } as const;

const originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
let tempAgentDir: string;
let published: ResolvedTheme[];
let onPublish: ((theme: ResolvedTheme) => void) | undefined;

function controller(settings?: ConstructorParameters<typeof ThemeController>[0]): ThemeController {
	const themes = new ThemeController(settings, theme => {
		published.push(theme);
		onPublish?.(theme);
	});
	themes.initSync(TRUECOLOR_DARK);
	return themes;
}

beforeEach(async () => {
	published = [];
	onPublish = undefined;
	tempAgentDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ui-theme-runtime-"));
	setAgentDir(tempAgentDir);
});

afterEach(async () => {
	vi.restoreAllMocks();
	if (originalAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
	__resetDirsFromEnvForTests();
	await removeWithRetries(tempAgentDir);
});

describe("current theme signal", () => {
	it("re-runs readers on every switch", () => {
		const seen: string[] = [];
		const dispose = createRoot(dispose => {
			effect(() => {
				seen.push(currentTheme().name);
			});
			return dispose;
		});
		const before = currentTheme();
		setCurrentTheme(loadThemeSync("light"));
		setCurrentTheme(loadThemeSync("titanium"));
		dispose();
		setCurrentTheme(before);
		expect(seen).toEqual([before.name, "light", "titanium"]);
	});
});

describe("ThemeController", () => {
	it("picks the auto slot from the terminal appearance", async () => {
		const themes = controller({ dark: "titanium", light: "light" });
		expect(themes.name).toBe("titanium");
		await themes.applyCapabilities(TRUECOLOR_LIGHT);
		expect(themes.name).toBe("light");
		expect(published.map(theme => theme.name)).toEqual(["titanium", "light"]);
	});

	it("re-resolves at the terminal's color depth", async () => {
		const themes = controller();
		await themes.applyCapabilities(PALETTE_DARK);
		expect(published.at(-1)!.depth).toBe("256");
		expect(published.at(-1)!.fg("accent", "x")).toStartWith("\x1b[38;5;");
		// Unchanged capabilities publish nothing.
		await themes.applyCapabilities(PALETTE_DARK);
		expect(published).toHaveLength(2);
	});

	it("re-resolves symbols when the terminal's emoji support changes", async () => {
		const themes = controller();
		const emojiCaps = { ...TRUECOLOR_DARK, emoji: { vs16Wide: true, bareFits: true } };
		expect(published.at(-1)!.symbols.symbol("status.warning")).toBe("▲");
		await themes.applyCapabilities(emojiCaps);
		expect(published.at(-1)!.symbols.symbol("status.warning")).toBe("⚠");
		expect(published.at(-1)!.symbols.symbol("tool.irc")).toBe("✉\uFE0F");
		// An equal support value publishes nothing.
		await themes.applyCapabilities(emojiCaps);
		expect(published).toHaveLength(2);
	});

	it("leaves auto mode on an explicit switch and returns on enableAuto", async () => {
		const themes = controller();
		expect(await themes.setTheme("titanium")).toEqual({ success: true });
		await themes.applyCapabilities(TRUECOLOR_LIGHT);
		expect(themes.name).toBe("titanium");
		await themes.enableAuto();
		expect(themes.name).toBe("light");
	});

	it("falls back to dark when an explicit switch fails", async () => {
		const themes = controller();
		await themes.setTheme("titanium");
		const result = await themes.setTheme("__missing__");
		expect(result.success).toBe(false);
		expect(result.error).toContain("Theme not found");
		expect(themes.name).toBe("dark");
		expect(published.at(-1)!.name).toBe("dark");
	});

	it("previews without changing the remembered theme and keeps it on failure", async () => {
		const themes = controller();
		expect(await themes.preview("titanium")).toEqual({ success: true });
		expect(published.at(-1)!.name).toBe("titanium");
		expect(themes.name).toBe("dark");
		const count = published.length;
		expect((await themes.preview("__missing__")).success).toBe(false);
		expect(published).toHaveLength(count);
		await themes.restore();
		expect(published.at(-1)!.name).toBe("dark");
	});

	it("applies symbol preset and color-blind settings", async () => {
		const themes = controller();
		await themes.setSymbolPreset("ascii");
		expect(published.at(-1)!.symbols.preset).toBe("ascii");
		await themes.setColorBlindMode(true);
		expect(published.at(-1)!.fgSgr("toolDiffAdded")).not.toBe(published[0]!.fgSgr("toolDiffAdded"));
	});

	it("falls back to dark at startup when the configured theme cannot load", () => {
		const themes = controller({ dark: "__missing__" });
		expect(themes.name).toBe("dark");
		expect(published[0]!.name).toBe("dark");
	});

	it("reports the failed theme to change listeners until a theme loads", async () => {
		let seen: ThemeLoadError | undefined;
		const themes: ThemeController = new ThemeController({ dark: "__missing__" }, () => {
			seen = themes.loadError;
		});
		themes.initSync(TRUECOLOR_DARK);
		expect(seen).toEqual({ name: "__missing__", error: "Theme not found: __missing__" });
		await themes.setSlot("dark", "titanium");
		expect(seen).toBeUndefined();
	});

	// Real stat polls: they run on real timers, which fake timers cannot drive.
	it("reloads a watched custom theme file", async () => {
		const file = path.join(getCustomThemesDir(), "live.json");
		await fs.mkdir(getCustomThemesDir(), { recursive: true });
		const json = structuredClone(builtinThemes().dark!);
		json.name = "live";
		await Bun.write(file, JSON.stringify(json));
		const themes = controller();
		await themes.setTheme("live");
		themes.watch();
		try {
			const reloaded = Promise.withResolvers<ResolvedTheme>();
			json.colors.accent = "#010203";
			// A write that lands before the poll's first stat becomes its baseline:
			// rewrite until the poll reports the change, as an editor saving again would.
			let published: ResolvedTheme | undefined;
			onPublish = theme => {
				published = theme;
				reloaded.resolve(theme);
			};
			for (let attempt = 0; attempt < 8 && !published; attempt++) {
				await Bun.write(file, JSON.stringify(json));
				await Promise.race([reloaded.promise, Bun.sleep(500)]);
			}
			expect(published?.fg("accent", "x")).toBe("\x1b[38;2;1;2;3mx\x1b[39m");
		} finally {
			themes.dispose();
		}
	});
});

/** Hold the next load of theme `name`, once it loaded, until `release`. */
function holdLoad(name: string): { readonly entered: Promise<void>; readonly release: () => void } {
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const load = loader.loadTheme;
	let armed = true;
	vi.spyOn(loader, "loadTheme").mockImplementation(async (requested, options) => {
		const theme = await load(requested, options);
		if (requested !== name || !armed) return theme;
		armed = false;
		entered.resolve();
		await released.promise;
		return theme;
	});
	return { entered: entered.promise, release: released.resolve };
}

/** Write a custom theme `name` (the built-in dark colors) to the custom themes directory. */
async function writeCustomTheme(name: string): Promise<void> {
	const json = structuredClone(builtinThemes().dark!);
	json.name = name;
	await Bun.write(path.join(getCustomThemesDir(), `${name}.json`), JSON.stringify(json));
}

describe("ThemeController loads that end unapplied", () => {
	it("applies no switch its caller cancelled while the theme loaded", async () => {
		const themes = controller();
		const loading = holdLoad("titanium");
		const cancel = new AbortController();
		const switching = themes.setTheme("titanium", cancel.signal);
		await loading.entered;
		cancel.abort();
		loading.release();
		expect((await switching).success).toBe(false);
		expect(published.map(theme => theme.name)).toEqual(["dark"]);
		expect(themes.name).toBe("dark");
	});

	it("changes nothing for a switch cancelled before it began: auto mode stays and a reload in flight applies", async () => {
		const themes = controller();
		const loading = holdLoad("light");
		const following = themes.applyCapabilities(TRUECOLOR_LIGHT);
		await loading.entered;
		expect(await themes.setTheme("titanium", AbortSignal.abort())).toEqual({
			success: false,
			error: "Theme change cancelled",
		});
		loading.release();
		await following;
		expect(themes.auto).toBe(true);
		expect(published.map(theme => theme.name)).toEqual(["dark", "light"]);
	});

	it("applies no fallback its caller cancelled while the fallback loaded", async () => {
		const themes = controller();
		const loading = holdLoad("dark");
		const cancel = new AbortController();
		const switching = themes.setTheme("__missing__", cancel.signal);
		await loading.entered;
		cancel.abort();
		loading.release();
		expect((await switching).success).toBe(false);
		expect(published).toHaveLength(1);
	});

	it("publishes nothing from a reload still loading when its controller is disposed", async () => {
		const themes = controller({ dark: "titanium" });
		const loading = holdLoad("titanium");
		const reloading = themes.applyCapabilities(PALETTE_DARK);
		await loading.entered;
		themes.dispose();
		const count = published.length;
		loading.release();
		await reloading;
		expect(published).toHaveLength(count);
	});

	it("publishes no reload that a preview superseded while it loaded", async () => {
		const themes = controller();
		const loading = holdLoad("dark");
		const following = themes.applyCapabilities(PALETTE_DARK);
		await loading.entered;
		expect(await themes.preview("titanium")).toEqual({ success: true });
		loading.release();
		await following;
		expect(published.map(theme => theme.name)).toEqual(["dark", "titanium"]);
	});

	it("applies no fallback a newer switch superseded while the fallback loaded", async () => {
		const themes = controller();
		const loading = holdLoad("dark");
		const switching = themes.setTheme("__missing__");
		await loading.entered;
		expect(await themes.setTheme("light")).toEqual({ success: true });
		loading.release();
		expect(await switching).toEqual({ success: false, error: "Theme change superseded by a newer request" });
		expect(themes.name).toBe("light");
		expect(published.map(theme => theme.name)).toEqual(["dark", "light"]);
	});

	it("publishes no symbol preset reload its caller cancelled", async () => {
		const themes = controller();
		const loading = holdLoad("dark");
		const cancel = new AbortController();
		const presetting = themes.setSymbolPreset("ascii", cancel.signal);
		await loading.entered;
		cancel.abort();
		loading.release();
		await presetting;
		expect(published).toHaveLength(1);
	});

	it("publishes no auto-mode fallback its caller cancelled while the fallback loaded", async () => {
		const themes = controller({ dark: "__missing__" });
		const loading = holdLoad("dark");
		const cancel = new AbortController();
		const following = themes.applyCapabilities(PALETTE_DARK, cancel.signal);
		await loading.entered;
		cancel.abort();
		loading.release();
		await following;
		expect(published).toHaveLength(1);
	});

	it("applies a terminal's capabilities a successor follows while a cancelled reload of them still loads", async () => {
		const themes = controller();
		const loading = holdLoad("dark");
		const cancel = new AbortController();
		const cancelled = themes.applyCapabilities(PALETTE_DARK, cancel.signal);
		await loading.entered;
		cancel.abort();
		await themes.applyCapabilities(PALETTE_DARK);
		loading.release();
		await cancelled;
		expect(published).toHaveLength(2);
		expect(published.at(-1)!.depth).toBe("256");
	});

	it("keeps a preview shown after a reload was cancelled when the terminal is followed again unchanged", async () => {
		const themes = controller();
		const loading = holdLoad("dark");
		const cancel = new AbortController();
		const cancelled = themes.applyCapabilities(PALETTE_DARK, cancel.signal);
		await loading.entered;
		cancel.abort();
		expect((await themes.preview("titanium")).success).toBe(true);
		loading.release();
		await cancelled;
		await themes.applyCapabilities(PALETTE_DARK);
		expect(published.map(theme => theme.name)).toEqual(["dark", "titanium"]);
	});

	it("publishes nothing more on the follow after one that published what a cancelled follow left", async () => {
		const themes = controller();
		await themes.applyCapabilities(PALETTE_DARK, AbortSignal.abort());
		await themes.applyCapabilities(PALETTE_DARK);
		const count = published.length;
		await themes.applyCapabilities(PALETTE_DARK);
		expect(published).toHaveLength(count);
	});

	it("owes nothing for a cancelled follow that a newer reload superseded", async () => {
		const themes = controller();
		const loading = holdLoad("dark");
		const cancel = new AbortController();
		const cancelled = themes.applyCapabilities(PALETTE_DARK, cancel.signal);
		await loading.entered;
		await themes.setSymbolPreset("ascii");
		cancel.abort();
		loading.release();
		await cancelled;
		const count = published.length;
		await themes.applyCapabilities(PALETTE_DARK);
		expect(published).toHaveLength(count);
	});

	it("owes nothing when a follow's signal aborts after its reload published", async () => {
		const themes = controller();
		const cancel = new AbortController();
		await themes.applyCapabilities(PALETTE_DARK, cancel.signal);
		cancel.abort();
		const count = published.length;
		await themes.applyCapabilities(PALETTE_DARK);
		expect(published).toHaveLength(count);
	});
});

describe("ThemeController explicit switches while the terminal changes", () => {
	it("applies an explicit switch over an appearance-only change that lands while it loads, and leaves auto mode", async () => {
		await writeCustomTheme("held");
		const themes = controller();
		const loading = holdLoad("held");
		const switching = themes.setTheme("held");
		await loading.entered;
		await themes.applyCapabilities(TRUECOLOR_LIGHT);
		loading.release();
		expect(await switching).toEqual({ success: true });
		expect(themes.name).toBe("held");
		expect(themes.auto).toBe(false);
		expect(published.map(theme => theme.name)).toEqual(["dark", "held"]);
	});

	it("applies the newer of two explicit switches and drops the older one", async () => {
		await writeCustomTheme("newer");
		const themes = controller();
		const older = themes.setTheme("titanium");
		const newer = themes.setTheme("newer");
		expect(await older).toEqual({ success: false, error: "Theme change superseded by a newer request" });
		expect(await newer).toEqual({ success: true });
		expect(themes.name).toBe("newer");
		expect(published.map(theme => theme.name)).toEqual(["dark", "newer"]);
	});
});

describe("ThemeController previews while the terminal is followed", () => {
	it("applies on the next follow the capabilities a cancelled reload left, once a preview has failed", async () => {
		const themes = controller();
		await themes.applyCapabilities(PALETTE_DARK, AbortSignal.abort());
		expect((await themes.preview("__missing__")).success).toBe(false);
		await themes.applyCapabilities(PALETTE_DARK);
		expect(published.at(-1)!.depth).toBe("256");
	});
});
