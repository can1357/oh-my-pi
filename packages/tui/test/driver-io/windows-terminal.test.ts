import { describe, expect, it } from "bun:test";
import {
	cellAspectFromSettings,
	type WtSettingsIo,
	windowsTerminalCellAspect,
} from "../../src/driver/caps/windows-terminal";

const GUID = "{61C54BBD-C2C6-5271-96E7-009A87FF44BF}";

function withDefaults(font: Record<string, unknown>, list: unknown[] = []): unknown {
	return { profiles: { defaults: { font }, list } };
}

describe("cellAspectFromSettings", () => {
	it("resolves the reshaped defaults cell", () => {
		const aspect = cellAspectFromSettings(
			withDefaults({ face: "BigBlueTermPlus Nerd Font Mono", size: 8, cellWidth: "0.66", cellHeight: "0.8" }),
			undefined,
		);
		expect(aspect).toBeCloseTo(0.825, 6);
	});

	it("lets the profile's font override defaults, matching the guid case-insensitively", () => {
		const settings = withDefaults({ cellWidth: "0.66", cellHeight: "0.8" }, [
			{ guid: GUID, font: { cellWidth: "0.5", cellHeight: "1" } },
		]);
		expect(cellAspectFromSettings(settings, GUID.toLowerCase())).toBeCloseTo(0.5, 6);
	});

	it("uses the default profile by name when no profile id is given", () => {
		const settings = {
			defaultProfile: "Ubuntu",
			profiles: { list: [{ name: "Ubuntu", font: { cellWidth: "1", cellHeight: "1" } }] },
		};
		expect(cellAspectFromSettings(settings, undefined)).toBeCloseTo(1, 6);
	});

	it("parses px, pt, % and ch units", () => {
		// size 12pt → em 16 DIP; 8px / (12pt = 16 DIP)
		expect(cellAspectFromSettings(withDefaults({ cellWidth: "8px", cellHeight: "12pt" }), undefined)).toBeCloseTo(
			0.5,
			6,
		);
		// 50% em / 1ch (0.6 em)
		expect(cellAspectFromSettings(withDefaults({ cellWidth: "50%", cellHeight: "1ch" }), undefined)).toBeCloseTo(
			0.5 / 0.6,
			6,
		);
	});

	it("treats an invalid suffix as unset and estimates that side", () => {
		// width unset → 0.6em; height 1em
		expect(cellAspectFromSettings(withDefaults({ cellWidth: "3em", cellHeight: "1" }), undefined)).toBeCloseTo(
			0.6,
			6,
		);
	});

	it("returns null when neither cell dimension is set", () => {
		expect(cellAspectFromSettings(withDefaults({ size: 10 }), undefined)).toBeNull();
		expect(cellAspectFromSettings(withDefaults({ cellWidth: "-1", cellHeight: "0" }), undefined)).toBeNull();
	});

	it("reads legacy fontSize from a layer without a font object, and array profiles", () => {
		// fontSize 9pt → em 12 DIP; cellWidth 6px, height unset → 1.2em = 14.4 DIP
		const settings = { profiles: { defaults: { font: { cellWidth: "6px" } }, list: [{ guid: GUID, fontSize: 9 }] } };
		expect(cellAspectFromSettings(settings, GUID)).toBeCloseTo(6 / 14.4, 6);
		// array profiles: size 12pt → em 16 DIP; height 1.2em = 19.2 DIP
		const legacy = { profiles: [{ guid: GUID, font: { cellWidth: "6px" } }] };
		expect(cellAspectFromSettings(legacy, GUID)).toBeCloseTo(6 / 19.2, 6);
	});

	it("ignores the legacy key in a layer that has a font object", () => {
		// profile fontSize 9 is ignored; size inherits defaults' 12pt → em 16 DIP; 8px / 16 DIP
		const settings = withDefaults({ size: 12, cellHeight: "1" }, [
			{ guid: GUID, fontSize: 9, font: { cellWidth: "8px" } },
		]);
		expect(cellAspectFromSettings(settings, GUID)).toBeCloseTo(0.5, 6);
	});

	it("treats trailing whitespace as unset and estimates that side", () => {
		// width "0.66 " unset → 0.6em; leading whitespace alone is accepted: height 1em
		expect(cellAspectFromSettings(withDefaults({ cellWidth: "0.66 ", cellHeight: " 1" }), undefined)).toBeCloseTo(
			0.6,
			6,
		);
	});
});

function fakeIo(files: Record<string, { text: string; mtimeMs: number }>): WtSettingsIo {
	const enoent = (p: string) => Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
	return {
		readText: async file => {
			const entry = files[file];
			if (entry === undefined) throw enoent(file);
			return entry.text;
		},
		readDir: async dir => {
			const prefix = `${dir}/`;
			const names = new Set(
				Object.keys(files)
					.filter(file => file.startsWith(prefix))
					.map(file => file.slice(prefix.length).split("/")[0]),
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
		// width unset → 0.6em over 0.6em
		const aspect = await windowsTerminalCellAspect({ ...wslEnv, LOCALAPPDATA: "D:\\Local" }, "linux", io);
		expect(aspect).toBeCloseTo(1, 6);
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
		expect(aspect).toBeCloseTo(1, 6);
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
		const failing: WtSettingsIo = { readText: eacces, readDir: eacces, mtimeMs: eacces };
		expect(await windowsTerminalCellAspect(wslEnv, "linux", failing)).toBeNull();
		expect(await windowsTerminalCellAspect({ ...wslEnv, LOCALAPPDATA: local }, "linux", failing)).toBeNull();
	});
});
