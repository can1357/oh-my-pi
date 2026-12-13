import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { __resetDirsFromEnvForTests, getCustomThemesDir, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import {
	builtinThemes,
	createTheme,
	listThemes,
	loadTheme,
	loadThemeSync,
	presetSymbols,
	type ThemeJson,
} from "@oh-my-pi/pi-tui/theme/index";

const originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
let tempAgentDir: string;

beforeEach(async () => {
	tempAgentDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ui-themes-"));
	setAgentDir(tempAgentDir);
});

afterEach(async () => {
	if (originalAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
	__resetDirsFromEnvForTests();
	await removeWithRetries(tempAgentDir);
});

function darkJson(): ThemeJson {
	return structuredClone(builtinThemes().dark!);
}

async function writeCustom(name: string, json: unknown): Promise<void> {
	await fs.mkdir(getCustomThemesDir(), { recursive: true });
	await Bun.write(path.join(getCustomThemesDir(), `${name}.json`), JSON.stringify(json));
}

describe("built-in themes", () => {
	it("lists the default palettes in sorted order", async () => {
		const names = await listThemes();
		expect(names).toEqual([...names].sort());
		for (const name of ["dark", "light", "titanium"]) expect(names).toContain(name);
		expect((await loadTheme("dark")).dark).toBe(true);
		expect(loadThemeSync("light").dark).toBe(false);
	});

	it("resolves every bundled palette", () => {
		const themes = builtinThemes();
		for (const name in themes) {
			const theme = createTheme(themes[name]!);
			expect(theme.fg("accent", "x")).toStartWith("\x1b[");
		}
	});
});

describe("custom themes", () => {
	it("loads a theme file from the custom themes directory", async () => {
		const json = darkJson();
		json.name = "mine";
		json.vars = { ...json.vars, brand: "#123456", alias: "brand" };
		json.colors.accent = "alias";
		json.colors.muted = 244;
		json.colors.text = "";
		await writeCustom("mine", json);

		expect(await listThemes()).toContain("mine");
		const theme = await loadTheme("mine");
		expect(theme.name).toBe("mine");
		expect(theme.fg("accent", "x")).toBe("\x1b[38;2;18;52;86mx\x1b[39m");
		expect(theme.fg("muted", "x")).toBe("\x1b[38;5;244mx\x1b[39m");
		expect(theme.fg("text", "x")).toBe("\x1b[39mx\x1b[39m");
		expect(theme.has("text")).toBe(false);
		expect(theme.has("accent")).toBe(true);
		expect(loadThemeSync("mine").fg("accent", "x")).toBe(theme.fg("accent", "x"));
	});

	it("lets built-ins win over a custom file of the same name", async () => {
		const json = darkJson();
		json.colors.accent = "#010203";
		await writeCustom("dark", json);
		expect((await loadTheme("dark")).fg("accent", "x")).toBe("\x1b[38;2;254;188;56mx\x1b[39m");
	});

	it("reports unknown themes", async () => {
		await expect(loadTheme("__nope__")).rejects.toThrow("Theme not found: __nope__");
	});

	it("does not load a file outside the themes directory through a path-like name", async () => {
		await Bun.write(path.join(getCustomThemesDir(), "..", "escape.json"), JSON.stringify(darkJson()));
		await expect(loadTheme("../escape")).rejects.toThrow("Theme not found: ../escape");
		expect(() => loadThemeSync("../escape")).toThrow("Theme not found: ../escape");
	});

	it("names every missing required color", async () => {
		const json = darkJson();
		delete json.colors.accent;
		delete json.colors.statusLineBg;
		delete json.colors.thinkingMax;
		await writeCustom("partial", json);
		await expect(loadTheme("partial")).rejects.toThrow(
			/Missing required color tokens(?=[\s\S]*- accent)(?=[\s\S]*- statusLineBg)(?![\s\S]*thinkingMax)/,
		);
	});

	it("loads a theme without btwMode and paints it with accent", async () => {
		const json = darkJson();
		json.colors.accent = "#123456";
		delete json.colors.btwMode;
		await writeCustom("no-btw", json);
		const theme = await loadTheme("no-btw");
		expect(theme.fg("btwMode", "x")).toBe(theme.fg("accent", "x"));
	});

	it("paints constants with the resolved number color in older themes", async () => {
		const json = darkJson();
		json.vars = { ...json.vars, literal: "#123456" };
		json.colors.syntaxNumber = "literal";
		delete json.colors.syntaxConstant;
		await writeCustom("legacy", json);
		const theme = await loadTheme("legacy");
		expect(theme.fg("syntaxConstant", "True")).toBe("\x1b[38;2;18;52;86mTrue\x1b[39m");
	});

	it("inherits the terminal default when numeric literals use it", async () => {
		const json = darkJson();
		json.colors.syntaxNumber = "";
		delete json.colors.syntaxConstant;
		await writeCustom("default-literals", json);
		const theme = await loadTheme("default-literals");
		expect(theme.fg("syntaxConstant", "True")).toBe("\x1b[39mTrue\x1b[39m");
	});

	it("paints constants independently of numeric literals when overridden", async () => {
		const json = darkJson();
		json.colors.syntaxNumber = 244;
		json.colors.syntaxConstant = "#123456";
		await writeCustom("constants", json);
		const theme = await loadTheme("constants");
		expect(theme.fg("syntaxConstant", "True")).toBe("\x1b[38;2;18;52;86mTrue\x1b[39m");
		expect(theme.fg("syntaxNumber", "8'd1")).toBe("\x1b[38;5;244m8'd1\x1b[39m");
	});

	it("rejects missing and circular variable references", async () => {
		const missing = darkJson();
		missing.colors.accent = "nowhere";
		await writeCustom("missing-var", missing);
		await expect(loadTheme("missing-var")).rejects.toThrow("Variable reference not found: nowhere");

		const circular = darkJson();
		circular.vars = { a: "b", b: "a" };
		circular.colors.accent = "a";
		await writeCustom("circular-var", circular);
		await expect(loadTheme("circular-var")).rejects.toThrow("Circular variable reference");
	});

	it("rejects empty spinner frame overrides", async () => {
		await writeCustom("empty-array", { ...darkJson(), symbols: { spinnerFrames: [] } });
		await expect(loadTheme("empty-array")).rejects.toThrow("spinnerFrames");
		await writeCustom("empty-object", { ...darkJson(), symbols: { spinnerFrames: {} } });
		await expect(loadTheme("empty-object")).rejects.toThrow("spinnerFrames");
	});

	it("applies symbol preset, overrides and spinner frames from the file", async () => {
		await writeCustom("nerdy", {
			...darkJson(),
			symbols: {
				preset: "nerd",
				overrides: { "boxRound.topLeft": "+", "nope.key": "?" },
				spinnerFrames: ["a", "b"],
			},
		});
		const theme = await loadTheme("nerdy");
		expect(theme.symbols.preset).toBe("nerd");
		expect(theme.symbols.symbol("icon.session")).toBe("\u{f0051}");
		expect(theme.symbols.langIcon("csharp")).toBe("\u{e7b2}");
		expect(theme.symbols.box.topLeft).toBe("+");
		expect(theme.symbols.symbol("nope.key")).toBe("");
		expect(theme.symbols.spinnerFrames).toEqual(["a", "b"]);
		expect(theme.symbols.activityFrames).toEqual(["a", "b"]);

		await writeCustom("status-only", { ...darkJson(), symbols: { spinnerFrames: { status: ["A", "B", "C"] } } });
		const statusOnly = await loadTheme("status-only");
		expect(statusOnly.symbols.spinnerFrames).toEqual(["A", "B", "C"]);
		expect(statusOnly.symbols.activityFrames).toEqual(loadThemeSync("dark").symbols.activityFrames);
	});

	it("lets the settings preset win over the file's", async () => {
		await writeCustom("nerd-file", { ...darkJson(), symbols: { preset: "nerd" } });
		const theme = await loadTheme("nerd-file", { symbolPreset: "ascii" });
		expect(theme.symbols.preset).toBe("ascii");
		expect(theme.symbols.symbol("status.success")).toBe(presetSymbols("ascii")["status.success"]!);
	});
});
