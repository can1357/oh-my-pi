/**
 * Selects a console-free interpreter for the managed PyGhidra venv on Windows.
 *
 * `DisasmWorker.spawn` hides the window of the process it starts, but uv's `Scripts\python.exe`
 * trampoline relaunches the base interpreter without `CREATE_NO_WINDOW`. Under the console-less
 * daemon, Windows then gives that child a new visible console (#21895). The worker logs to a file and
 * talks over a socket, so the GUI-subsystem `Scripts\pythonw.exe` serves it without a console.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";

/** `IMAGE_SUBSYSTEM_WINDOWS_GUI`: Windows allocates no console for the process. */
const SUBSYSTEM_WINDOWS_GUI = 2;
/** Windowed venv launchers that CPython ships for `python -m venv` (3.11+ name first, then 3.10). */
const STDLIB_WINDOWED_LAUNCHERS = ["venvwlauncher.exe", "pythonw.exe"];

/** PE optional-header subsystem of `file`; undefined when the file is missing or not a PE image. */
async function peSubsystem(file: string): Promise<number | undefined> {
	let bytes: Uint8Array;
	try {
		bytes = await Bun.file(file).bytes();
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (bytes.byteLength < 0x40 || view.getUint16(0, true) !== 0x5a4d) return undefined; // "MZ"
	const pe = view.getUint32(0x3c, true);
	// The subsystem sits 68 bytes into the optional header, which follows the 4-byte signature and 20-byte file header.
	if (pe + 0x5e > bytes.byteLength || view.getUint32(pe, true) !== 0x4550) return undefined; // "PE\0\0"
	return view.getUint16(pe + 0x5c, true);
}

/** The base interpreter directory a venv's `pyvenv.cfg` names as `home`. */
async function venvHome(venvDir: string): Promise<string | undefined> {
	let cfg: string;
	try {
		cfg = await Bun.file(path.join(venvDir, "pyvenv.cfg")).text();
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	for (const line of cfg.split(/\r?\n/)) {
		const match = /^\s*home\s*=\s*(.+?)\s*$/.exec(line);
		if (match) return match[1];
	}
	return undefined;
}

/** The base install's windowed venv launcher, the file `python -m venv` writes as `Scripts\pythonw.exe`. */
async function stdlibWindowedLauncher(venvDir: string): Promise<string | undefined> {
	const home = await venvHome(venvDir);
	if (!home) return undefined;
	for (const name of STDLIB_WINDOWED_LAUNCHERS) {
		const launcher = path.join(home, "Lib", "venv", "scripts", "nt", name);
		if ((await peSubsystem(launcher)) === SUBSYSTEM_WINDOWS_GUI) return launcher;
	}
	return undefined;
}

/**
 * The windowed sibling of a venv's `Scripts\python.exe`, or `python` itself when none can be provided.
 *
 * Some uv releases write the console trampoline as `pythonw.exe` too (astral-sh/uv#19226). Such a
 * launcher is replaced with the base install's windowed venv launcher. When none exists, or the
 * replacement fails and no concurrent omp process has already repaired the launcher, this logs a
 * warning and returns `python`.
 */
export async function windowedVenvPython(python: string): Promise<string> {
	const scripts = path.dirname(python);
	const pythonw = path.join(scripts, "pythonw.exe");
	const subsystem = await peSubsystem(pythonw);
	if (subsystem === SUBSYSTEM_WINDOWS_GUI) return pythonw;
	if (subsystem === undefined) return python;
	const venvDir = path.dirname(scripts);
	const launcher = await stdlibWindowedLauncher(venvDir);
	if (!launcher) {
		logger.warn("PyGhidra venv has no windowed pythonw.exe; Ghidra workers will open a console window", {
			venvDir,
		});
		return python;
	}
	const staged = `${pythonw}.${process.pid}.tmp`;
	try {
		await fs.copyFile(launcher, staged);
		await fs.rename(staged, pythonw);
	} catch (error) {
		await fs.rm(staged, { force: true });
		// Another process may have repaired and started `pythonw.exe` first; Windows refuses to replace an in-use executable.
		if ((await peSubsystem(pythonw)) === SUBSYSTEM_WINDOWS_GUI) return pythonw;
		logger.warn("Could not replace the PyGhidra venv's console pythonw.exe", { venvDir, launcher, error });
		return python;
	}
	return pythonw;
}
