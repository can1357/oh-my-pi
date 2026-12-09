import { describe, expect, it } from "bun:test";
import {
	cellAspectFromFont,
	fontConfigFromSettings,
	type WtSettingsIo,
	windowsTerminalCellAspect,
} from "../../src/driver/caps/windows-terminal";
import { buildFont, type FontSpec } from "../helpers/opentype";

const GUID = "{61C54BBD-C2C6-5271-96E7-009A87FF44BF}";

/** The aspect settings alone imply (no font file, no DPI). */
function aspect(settings: unknown, profileId: string | undefined): number | null {
	return cellAspectFromFont(fontConfigFromSettings(settings, profileId), null, null);
}

function withDefaults(font: Record<string, unknown>, list: unknown[] = []): unknown {
	return { profiles: { defaults: { font }, list } };
}

describe("cell aspect from settings alone", () => {
	it("resolves the reshaped defaults cell", () => {
		const reshaped = aspect(
			withDefaults({ face: "BigBlueTermPlus Nerd Font Mono", size: 8, cellWidth: "0.66", cellHeight: "0.8" }),
			undefined,
		);
		expect(reshaped).toBeCloseTo(0.825, 6);
	});

	it("lets the profile's font override defaults, matching the guid case-insensitively", () => {
		const settings = withDefaults({ cellWidth: "0.66", cellHeight: "0.8" }, [
			{ guid: GUID, font: { cellWidth: "0.5", cellHeight: "1" } },
		]);
		expect(aspect(settings, GUID.toLowerCase())).toBeCloseTo(0.5, 6);
	});

	it("uses the default profile by name when no profile id is given", () => {
		const settings = {
			defaultProfile: "Ubuntu",
			profiles: { list: [{ name: "Ubuntu", font: { cellWidth: "1", cellHeight: "1" } }] },
		};
		expect(aspect(settings, undefined)).toBeCloseTo(1, 6);
	});

	it("parses px, pt, % and ch units", () => {
		// size 12pt → em 16 DIP; 8px / (12pt = 16 DIP)
		expect(aspect(withDefaults({ cellWidth: "8px", cellHeight: "12pt" }), undefined)).toBeCloseTo(0.5, 6);
		// 50% em / 1ch (0.6 em)
		expect(aspect(withDefaults({ cellWidth: "50%", cellHeight: "1ch" }), undefined)).toBeCloseTo(0.5 / 0.6, 6);
	});

	it("treats an invalid suffix as unset and estimates that side", () => {
		// width unset → 0.6em; height 1em
		expect(aspect(withDefaults({ cellWidth: "3em", cellHeight: "1" }), undefined)).toBeCloseTo(0.6, 6);
	});

	it("returns null when neither cell dimension is set", () => {
		expect(aspect(withDefaults({ size: 10 }), undefined)).toBeNull();
		expect(aspect(withDefaults({ cellWidth: "-1", cellHeight: "0" }), undefined)).toBeNull();
	});

	it("reads legacy fontSize from a layer without a font object, and array profiles", () => {
		// fontSize 9pt → em 12 DIP; cellWidth 6px, height unset → 1.2em = 14.4 DIP
		const settings = { profiles: { defaults: { font: { cellWidth: "6px" } }, list: [{ guid: GUID, fontSize: 9 }] } };
		expect(aspect(settings, GUID)).toBeCloseTo(6 / 14.4, 6);
		// array profiles: size 12pt → em 16 DIP; height 1.2em = 19.2 DIP
		const legacy = { profiles: [{ guid: GUID, font: { cellWidth: "6px" } }] };
		expect(aspect(legacy, GUID)).toBeCloseTo(6 / 19.2, 6);
	});

	it("ignores the legacy key in a layer that has a font object", () => {
		// profile fontSize 9 is ignored; size inherits defaults' 12pt → em 16 DIP; 8px / 16 DIP
		const settings = withDefaults({ size: 12, cellHeight: "1" }, [
			{ guid: GUID, fontSize: 9, font: { cellWidth: "8px" } },
		]);
		expect(aspect(settings, GUID)).toBeCloseTo(0.5, 6);
	});

	it("treats trailing whitespace as unset and estimates that side", () => {
		// width "0.66 " unset → 0.6em; leading whitespace alone is accepted: height 1em
		expect(aspect(withDefaults({ cellWidth: "0.66 ", cellHeight: " 1" }), undefined)).toBeCloseTo(0.6, 6);
	});
});

type FakeFile = { text: string; mtimeMs: number } | { bytes: Uint8Array; mtimeMs: number };

function fakeIo(files: Record<string, FakeFile>, dpi: number | null = null): WtSettingsIo {
	const enoent = (p: string) => Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
	return {
		readText: async file => {
			const entry = files[file];
			if (entry === undefined || !("text" in entry)) throw enoent(file);
			return entry.text;
		},
		readBytes: async (file, offset, length) => {
			const entry = files[file];
			if (entry === undefined || !("bytes" in entry)) throw enoent(file);
			return entry.bytes.subarray(offset, offset + length);
		},
		windowDpi: async () => dpi,
		readDir: async dir => {
			const sep = dir.includes("\\") ? "\\" : "/";
			const prefix = `${dir}${sep}`;
			const names = new Set(
				Object.keys(files)
					.filter(file => file.startsWith(prefix))
					.map(file => file.slice(prefix.length).split(sep)[0]),
			);
			if (names.size === 0) throw enoent(dir);
			return [...names];
		},
		mtimeMs: async file => {
			const entry = files[file];
			if (entry === undefined) throw enoent(file);
			return entry.mtimeMs;
		},
	};
}

describe("fontConfigFromSettings", () => {
	// WT generates this guid for VSDebugConsole's fragment profile "Visual Studio Debug Console".
	const GENERATED = "{16208362-94fc-5b1f-a491-5b2624d5ab56}";
	const vsFragment = (font: Record<string, unknown>) => ({
		source: "VSDebugConsole",
		settings: { profiles: [{ name: "Visual Studio Debug Console", font }] },
	});

	it("lets profiles.defaults win over the fragment defining the profile, which fills unset keys", () => {
		const config = fontConfigFromSettings(withDefaults({ face: "FiraCode Nerd Font Mono" }), GENERATED, [
			vsFragment({ face: "Ubuntu Mono", size: 13 }),
		]);
		expect(config.faces[0]).toBe("FiraCode Nerd Font Mono");
		expect(config.sizePt).toBe(13);
	});

	it("layers updating fragments over the defining one, under the user's profile", () => {
		const defining = {
			source: "Acme",
			settings: { profiles: [{ guid: GUID, font: { size: 10, cellHeight: "1.5" } }] },
		};
		const updating = { source: "Other", settings: { profiles: [{ updates: GUID, font: { size: 14 } }] } };
		const config = fontConfigFromSettings({ profiles: { list: [] } }, GUID, [defining, updating]);
		expect(config.sizePt).toBe(14);
		expect(config.cellHeight).toBe("1.5");
		const own = fontConfigFromSettings({ profiles: { list: [{ guid: GUID, font: { size: 9 } }] } }, GUID, [
			defining,
			updating,
		]);
		expect(own.sizePt).toBe(9);
	});

	it("applies an update only once its target exists, as WT loads fragments in order", () => {
		const updating = { source: "Early", settings: { profiles: [{ updates: GUID, font: { size: 14 } }] } };
		const defining = { source: "Late", settings: { profiles: [{ guid: GUID, font: { size: 10 } }] } };
		const late = { source: "Later", settings: { profiles: [{ updates: GUID, font: { size: 11 } }] } };
		// The update loaded before the fragment defining GUID never attaches; the later one does.
		expect(fontConfigFromSettings({}, GUID, [updating, defining]).sizePt).toBe(10);
		expect(fontConfigFromSettings({}, GUID, [updating, defining, late]).sizePt).toBe(11);
		// A profile no fragment defines existed before every fragment: the update attaches.
		expect(fontConfigFromSettings({}, GUID, [updating]).sizePt).toBe(14);
	});

	it("reads font.weight names, numbers and the legacy fontWeight", () => {
		expect(fontConfigFromSettings(withDefaults({ weight: "semi-bold" }), undefined).weight).toBe(600);
		expect(fontConfigFromSettings(withDefaults({ weight: 250 }), undefined).weight).toBe(250);
		const legacy = { profiles: { defaults: { fontWeight: "light" }, list: [] } };
		expect(fontConfigFromSettings(legacy, undefined).weight).toBe(300);
	});

	it("splits a face list and falls back to Consolas, except for the Cascadia faces WT ships", () => {
		expect(fontConfigFromSettings(withDefaults({ face: "Iosevka, Segoe UI Emoji" }), undefined).faces).toEqual([
			"Iosevka",
			"Segoe UI Emoji",
			"Consolas",
		]);
		expect(fontConfigFromSettings(withDefaults({ face: "Cascadia Code, Iosevka" }), undefined).faces).toEqual([
			"Cascadia Code",
		]);
	});

	it("skips fragments from a source in disabledProfileSources", () => {
		const settings = { disabledProfileSources: ["VSDebugConsole"], profiles: { list: [] } };
		const config = fontConfigFromSettings(settings, GENERATED, [vsFragment({ size: 13 })]);
		// The fragment's 13pt is ignored: WT's default size applies.
		expect(config.sizePt).toBe(12);
	});
});

/** FiraCode Nerd Font Mono's metrics (unitsPerEm 1950, typo 1800/-600/0, "0" advance 1200). */
const FIRA: FontSpec = {
	family: "FiraCode Nerd Font Mono",
	unitsPerEm: 1950,
	hhea: [1800, -600, 0],
	typo: [1800, -600, 0],
	win: [1800, 600],
	useTypoMetrics: true,
	zeroAdvance: 1200,
};

describe("cellAspectFromFont", () => {
	const fira = { lineHeight: 2400 / 1950, zeroAdvance: 1200 / 1950 };

	// Cells measured through UI Automation in Windows Terminal 1.26 at 96 DPI: each row rounds
	// width and height a different way (6.56→7 / 13.13→13, 7.38→7 / 14.77→15, 11.49→11 / 22.97→23).
	it.each([
		[8, 7, 13],
		[9, 7, 15],
		[14, 11, 23],
	])("rounds a %ipt cell to WT's %ix%i device pixels", (sizePt, w, h) => {
		const config = {
			faces: ["FiraCode Nerd Font Mono"],
			sizePt,
			weight: 400,
			cellWidth: undefined,
			cellHeight: undefined,
		};
		expect(cellAspectFromFont(config, fira, 96)).toBeCloseTo(w / h, 9);
	});

	it("rounds a reshaped cell the same way (12pt, cellWidth 0.8 → 13x16)", () => {
		const config = { faces: [], sizePt: 12, weight: 400, cellWidth: "0.8", cellHeight: "1.0" };
		expect(cellAspectFromFont(config, fira, 96)).toBeCloseTo(13 / 16, 9);
	});

	it("resolves ch from the font's real 0 advance and keeps the unrounded ratio without a DPI", () => {
		const config = { faces: [], sizePt: 12, weight: 400, cellWidth: "1ch", cellHeight: "1" };
		expect(cellAspectFromFont(config, fira, null)).toBeCloseTo(1200 / 1950, 9);
		const plain = { ...config, cellWidth: undefined, cellHeight: undefined };
		expect(cellAspectFromFont(plain, fira, null)).toBeCloseTo(0.5, 9);
		expect(cellAspectFromFont(plain, null, null)).toBeNull();
	});
});

describe("windowsTerminalCellAspect with fonts", () => {
	it("uses WT's bundled Cascadia Mono when Windows has no copy", async () => {
		const local = "C:\\Users\\adam\\AppData\\Local";
		const io = fakeIo(
			{
				[`${local}\\Packages\\Microsoft.WindowsTerminal_8wekyb3d8bbwe\\LocalState\\settings.json`]: {
					text: JSON.stringify({ profiles: { list: [{ guid: GUID }] } }),
					mtimeMs: 1,
				},
			},
			96,
		);
		const env = { LOCALAPPDATA: local, WINDIR: "C:\\Windows", WT_PROFILE_ID: GUID };
		// Cascadia Mono 12pt at 96 DPI: 9.375 → 9 by 18.59 → 19.
		expect(await windowsTerminalCellAspect(env, "win32", io)).toBeCloseTo(9 / 19, 9);
	});

	it("on native Windows reads the profile's font from a fragment and rounds at the window DPI", async () => {
		const local = "C:\\Users\\adam\\AppData\\Local";
		const io = fakeIo(
			{
				[`${local}\\Packages\\Microsoft.WindowsTerminal_8wekyb3d8bbwe\\LocalState\\settings.json`]: {
					text: JSON.stringify(withDefaults({ face: "FiraCode Nerd Font Mono" })),
					mtimeMs: 1,
				},
				[`${local}\\Microsoft\\Windows Terminal\\Fragments\\Acme\\p.json`]: {
					text: JSON.stringify({ profiles: [{ guid: GUID, name: "Acme", font: { size: 8 } }] }),
					mtimeMs: 1,
				},
				"C:\\Windows\\Fonts\\FiraCodeNerdFontMono-Regular.ttf": { bytes: buildFont(FIRA), mtimeMs: 1 },
			},
			96,
		);
		const env = { LOCALAPPDATA: local, WINDIR: "C:\\Windows", ProgramData: "C:\\ProgramData", WT_PROFILE_ID: GUID };
		expect(await windowsTerminalCellAspect(env, "win32", io)).toBeCloseTo(7 / 13, 9);
	});

	it("under WSL reads a per-user font and returns the unrounded ratio", async () => {
		const local = "/mnt/c/Users/adam/AppData/Local";
		const io = fakeIo({
			[`${local}/Microsoft/Windows Terminal/settings.json`]: {
				text: JSON.stringify(withDefaults({ face: "Narrow Mono" }, [{ guid: GUID }])),
				mtimeMs: 1,
			},
			[`${local}/Microsoft/Windows/Fonts/NarrowMono.ttf`]: {
				bytes: buildFont({ ...FIRA, family: "Narrow Mono", zeroAdvance: 1000 }),
				mtimeMs: 1,
			},
		});
		expect(
			await windowsTerminalCellAspect(
				{ WSL_DISTRO_NAME: "Ubuntu", WT_PROFILE_ID: GUID, LOCALAPPDATA: local },
				"linux",
				io,
			),
		).toBeCloseTo(1000 / 2400, 9);
	});
});

describe("windowsTerminalCellAspect", () => {
	const wslEnv = { WSL_DISTRO_NAME: "Ubuntu", WT_PROFILE_ID: GUID };

	it("prefers the WSL settings file that lists the running profile over a newer one", async () => {
		const stable =
			"/win/c/Users/adam/AppData/Local/Packages/Microsoft.WindowsTerminal_8wekyb3d8bbwe/LocalState/settings.json";
		const preview =
			"/win/c/Users/adam/AppData/Local/Packages/Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe/LocalState/settings.json";
		const io = fakeIo({
			"/proc/mounts": {
				text: "C:\\134 /win/c 9p rw,noatime,dirsync,aname=drvfs;path=C:\\134;uid=1000;gid=1000 0 0\n",
				mtimeMs: 0,
			},
			[stable]: {
				text: `// comment\n{ profiles: { defaults: {}, list: [{ guid: "${GUID.toLowerCase()}", font: { cellWidth: "0.66", cellHeight: "0.8", size: 8 } },] } }`,
				mtimeMs: 1,
			},
			[preview]: {
				text: JSON.stringify(withDefaults({ cellWidth: "1", cellHeight: "1" }, [{ guid: "{other}" }])),
				mtimeMs: 2,
			},
		});
		const aspect = await windowsTerminalCellAspect(wslEnv, "linux", io);
		expect(aspect).toBeCloseTo(0.825, 6);
	});

	it("returns null when no settings file exists", async () => {
		expect(await windowsTerminalCellAspect(wslEnv, "linux", fakeIo({}))).toBeNull();
	});

	it("translates a Windows LOCALAPPDATA to its drive mount", async () => {
		const file = "/mnt/d/Local/Microsoft/Windows Terminal/settings.json";
		const io = fakeIo({ [file]: { text: JSON.stringify(withDefaults({ cellHeight: "0.6" })), mtimeMs: 1 } });
		// width unset → bundled Cascadia Mono's "0" (1200/2048 em) over 0.6em
		const aspect = await windowsTerminalCellAspect({ ...wslEnv, LOCALAPPDATA: "D:\\Local" }, "linux", io);
		expect(aspect).toBeCloseTo(1200 / 2048 / 0.6, 6);
	});

	it("prefers the current user's settings over a newer other account listing the same profile", async () => {
		const file = (user: string) =>
			`/mnt/c/Users/${user}/AppData/Local/Packages/Microsoft.WindowsTerminal_8wekyb3d8bbwe/LocalState/settings.json`;
		const io = fakeIo({
			[file("Adam")]: {
				text: JSON.stringify(withDefaults({ cellWidth: "1", cellHeight: "1" }, [{ guid: GUID }])),
				mtimeMs: 1,
			},
			[file("other")]: {
				text: JSON.stringify(withDefaults({ cellWidth: "0.5", cellHeight: "1" }, [{ guid: GUID }])),
				mtimeMs: 2,
			},
		});
		const aspect = await windowsTerminalCellAspect({ ...wslEnv, USER: "adam" }, "linux", io);
		expect(aspect).toBeCloseTo(1, 6);
	});

	it("uses the only Windows account with settings when the Linux name matches none", async () => {
		const file = (user: string) => `/mnt/c/Users/${user}/AppData/Local/Microsoft/Windows Terminal/settings.json`;
		const base = fakeIo({
			[file("AdamW")]: { text: JSON.stringify(withDefaults({ cellWidth: "0.5", cellHeight: "1" })), mtimeMs: 1 },
			[file("Public")]: { text: JSON.stringify(withDefaults({ cellWidth: "1", cellHeight: "1" })), mtimeMs: 2 },
			[file("Default")]: { text: JSON.stringify(withDefaults({ cellWidth: "1", cellHeight: "1" })), mtimeMs: 3 },
		});
		const read: string[] = [];
		const io: WtSettingsIo = {
			...base,
			readText: file => {
				read.push(file);
				return base.readText(file);
			},
		};
		const aspect = await windowsTerminalCellAspect({ ...wslEnv, USER: "adam" }, "linux", io);
		expect(aspect).toBeCloseTo(0.5, 6);
		expect(read.some(f => f.includes("/Users/Public/") || f.includes("/Users/Default/"))).toBe(false);
	});

	it("reads the Windows account WSL's PATH names when the Linux user name differs", async () => {
		const file = (user: string) => `/mnt/c/Users/${user}/AppData/Local/Microsoft/Windows Terminal/settings.json`;
		const io = fakeIo({
			[file("Adam")]: { text: JSON.stringify(withDefaults({ cellWidth: "1", cellHeight: "1" })), mtimeMs: 1 },
			[file("other")]: { text: JSON.stringify(withDefaults({ cellWidth: "0.5", cellHeight: "1" })), mtimeMs: 2 },
		});
		const env = {
			...wslEnv,
			USER: "agradzki",
			PATH: "/usr/bin:/mnt/c/WINDOWS/system32:/mnt/c/Users/Adam/AppData/Local/Microsoft/WindowsApps",
		};
		expect(await windowsTerminalCellAspect(env, "linux", io)).toBeCloseTo(1, 6);
	});

	it("returns null when the Linux name matches no account and several accounts have settings", async () => {
		const file = (user: string) => `/mnt/c/Users/${user}/AppData/Local/Microsoft/Windows Terminal/settings.json`;
		const io = fakeIo({
			[file("alice")]: { text: JSON.stringify(withDefaults({ cellWidth: "0.5", cellHeight: "1" })), mtimeMs: 1 },
			[file("bob")]: { text: JSON.stringify(withDefaults({ cellWidth: "1", cellHeight: "1" })), mtimeMs: 2 },
		});
		expect(await windowsTerminalCellAspect({ ...wslEnv, USER: "adam" }, "linux", io)).toBeNull();
	});

	it("reads LOCALAPPDATA directly on win32", async () => {
		const file = "C:\\Users\\adam\\AppData\\Local\\Microsoft\\Windows Terminal\\settings.json";
		const base = fakeIo({ [file]: { text: JSON.stringify(withDefaults({ cellHeight: "0.6" })), mtimeMs: 1 } });
		const read: string[] = [];
		const io: WtSettingsIo = {
			...base,
			readText: file => {
				read.push(file);
				return base.readText(file);
			},
		};
		const aspect = await windowsTerminalCellAspect(
			{ LOCALAPPDATA: "C:\\Users\\adam\\AppData\\Local", WT_PROFILE_ID: GUID },
			"win32",
			io,
		);
		// No DPI from the fake io: unrounded bundled Cascadia Mono "0" over 0.6em.
		expect(aspect).toBeCloseTo(1200 / 2048 / 0.6, 6);
		expect(read).toContain(file);
		expect(read).not.toContain("/proc/mounts");
	});

	it("skips malformed settings and returns null when reads fail", async () => {
		const local = "/mnt/c/Users/adam/AppData/Local";
		const io = fakeIo({
			[`${local}/Packages/Microsoft.WindowsTerminal_8wekyb3d8bbwe/LocalState/settings.json`]: {
				text: "{ profiles: ",
				mtimeMs: 2,
			},
			[`${local}/Microsoft/Windows Terminal/settings.json`]: {
				text: JSON.stringify(withDefaults({ cellWidth: "0.5", cellHeight: "1" })),
				mtimeMs: 1,
			},
		});
		expect(await windowsTerminalCellAspect({ ...wslEnv, LOCALAPPDATA: local }, "linux", io)).toBeCloseTo(0.5, 6);

		const eacces = () => Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }));
		const failing: WtSettingsIo = {
			readText: eacces,
			readDir: eacces,
			readBytes: eacces,
			mtimeMs: eacces,
			windowDpi: async () => null,
		};
		expect(await windowsTerminalCellAspect(wslEnv, "linux", failing)).toBeNull();
		expect(await windowsTerminalCellAspect({ ...wslEnv, LOCALAPPDATA: local }, "linux", failing)).toBeNull();
	});
});
