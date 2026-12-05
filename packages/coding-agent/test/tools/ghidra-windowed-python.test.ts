import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { windowedVenvPython } from "@oh-my-pi/pi-coding-agent/ghidra/windowed-python";
import { TempDir } from "@oh-my-pi/pi-utils";

const GUI = 2;
const CONSOLE = 3;

/** A minimal PE image: MZ header, `e_lfanew`, PE signature, and the optional-header subsystem; `tag` tells copies apart. */
function peImage(subsystem: number, tag: number): Uint8Array<ArrayBuffer> {
	const bytes = new Uint8Array(0x200);
	const view = new DataView(bytes.buffer);
	view.setUint16(0, 0x5a4d, true);
	view.setUint32(0x3c, 0x80, true);
	view.setUint32(0x80, 0x4550, true);
	view.setUint16(0x80 + 0x5c, subsystem, true);
	bytes[0x1ff] = tag;
	return bytes;
}

describe("windowedVenvPython", () => {
	let dir: TempDir | undefined;
	afterEach(async () => {
		mock.restore();
		await dir?.remove();
		dir = undefined;
	});

	/** Windows refuses to replace a running executable; `repairedBy` stands in for a process that won the race. */
	function failRename(pythonw: string, repairedBy?: Uint8Array) {
		spyOn(fs, "rename").mockImplementation(async () => {
			if (repairedBy) await Bun.write(pythonw, repairedBy);
			throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
		});
	}

	/** A venv whose `pyvenv.cfg` names `base` as home, with `pythonw.exe` of the given subsystem when set. */
	async function venv(pythonw: number | undefined, launcher?: number) {
		dir = await TempDir.create("@ghidra-windowed-python-");
		const base = dir.join("base");
		const scripts = dir.join("venv", "Scripts");
		await Bun.write(dir.join("venv", "pyvenv.cfg"), `home = ${base}\r\nimplementation = CPython\r\n`);
		await Bun.write(path.join(scripts, "python.exe"), peImage(CONSOLE, 1));
		if (pythonw !== undefined) await Bun.write(path.join(scripts, "pythonw.exe"), peImage(pythonw, 2));
		if (launcher !== undefined)
			await Bun.write(path.join(base, "Lib", "venv", "scripts", "nt", "venvwlauncher.exe"), peImage(launcher, 3));
		return { python: path.join(scripts, "python.exe"), pythonw: path.join(scripts, "pythonw.exe") };
	}

	it("selects a GUI-subsystem pythonw.exe as is", async () => {
		const { python, pythonw } = await venv(GUI, GUI);
		expect(await windowedVenvPython(python)).toBe(pythonw);
		expect(await Bun.file(pythonw).bytes()).toEqual(peImage(GUI, 2));
	});

	it("replaces a console-subsystem pythonw.exe with the base install's windowed venv launcher", async () => {
		const { python, pythonw } = await venv(CONSOLE, GUI);
		expect(await windowedVenvPython(python)).toBe(pythonw);
		expect(await Bun.file(pythonw).bytes()).toEqual(peImage(GUI, 3));
	});

	it("keeps python.exe when a console pythonw.exe has no windowed launcher to replace it", async () => {
		const { python, pythonw } = await venv(CONSOLE, CONSOLE);
		expect(await windowedVenvPython(python)).toBe(python);
		expect(await Bun.file(pythonw).bytes()).toEqual(peImage(CONSOLE, 2));
	});

	it("keeps python.exe when the venv has no pythonw.exe", async () => {
		const { python } = await venv(undefined, GUI);
		expect(await windowedVenvPython(python)).toBe(python);
	});

	it("uses pythonw.exe when its replacement fails because a concurrent process already repaired it", async () => {
		const { python, pythonw } = await venv(CONSOLE, GUI);
		failRename(pythonw, peImage(GUI, 4));
		expect(await windowedVenvPython(python)).toBe(pythonw);
	});

	it("keeps python.exe when replacing a console pythonw.exe fails and it is still a console launcher", async () => {
		const { python, pythonw } = await venv(CONSOLE, GUI);
		failRename(pythonw);
		expect(await windowedVenvPython(python)).toBe(python);
		expect(await Bun.file(pythonw).bytes()).toEqual(peImage(CONSOLE, 2));
	});
});
