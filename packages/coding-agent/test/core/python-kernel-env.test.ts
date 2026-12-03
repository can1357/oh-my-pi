import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	enumeratePythonRuntimes,
	filterEnv,
	resolveExplicitPythonRuntime,
	resolvePythonRuntime,
} from "@oh-my-pi/pi-coding-agent/eval/py/runtime";
import * as piUtils from "@oh-my-pi/pi-utils";

describe("Python gateway environment filtering", () => {
	it("keeps allowlisted and XDG/LC/PI-prefixed variables, drops secrets and unknowns", () => {
		const kept = {
			PATH: "/bin",
			HOME: "/home/test",
			PI_CUSTOM: "1",
			LC_ALL: "en_US.UTF-8",
			LC_CTYPE: "UTF-8",
			LD_LIBRARY_PATH: "/opt/conda/lib",
			XDG_CONFIG_HOME: "/home/test/.config",
			XDG_RUNTIME_DIR: "/run/user/1000",
		};
		const filtered = filterEnv({ ...kept, OPENAI_API_KEY: "secret", ANTHROPIC_API_KEY: "secret", UNSAFE_TOKEN: "x" });
		expect(filtered).toMatchObject(kept);
		expect(filtered.OPENAI_API_KEY).toBeUndefined();
		expect(filtered.ANTHROPIC_API_KEY).toBeUndefined();
		expect(filtered.UNSAFE_TOKEN).toBeUndefined();
	});
});

describe("enumeratePythonRuntimes", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const win = process.platform === "win32";
	const p = (...parts: string[]) => path.join(path.sep, ...parts);
	const work = p("work");
	const usrBin = p("usr", "bin");
	const managedDir = p("fake", ".omp", "python-env");
	const managedBin = path.join(managedDir, win ? "Scripts" : "bin");
	const managedPy = path.join(managedBin, win ? "python.exe" : "python");
	const systemPy = p("usr", "bin", "python3");

	/** Fakes discovery: `which` maps a binary name to PATH hits; only `existing` paths exist. */
	function stubDiscovery(which: Record<string, string[]>, existing: string[] = []) {
		vi.spyOn(piUtils, "getPythonEnvDir").mockReturnValue(managedDir);
		vi.spyOn(piUtils, "$whichAll").mockImplementation(bin => which[bin] ?? []);
		vi.spyOn(fs, "existsSync").mockImplementation(candidate => existing.includes(String(candidate)));
	}

	it("enumerates the managed env AND the system interpreter so a broken managed env can fall through", () => {
		stubDiscovery({ python: [systemPy] }, [managedPy]);
		const runtimes = enumeratePythonRuntimes(work, { PATH: usrBin });
		expect(runtimes.map(r => r.pythonPath)).toEqual([managedPy, systemPy]);
		const [managed, system] = runtimes;
		expect(managed.venvPath).toBe(managedDir);
		expect(managed.env.VIRTUAL_ENV).toBe(managedDir);
		expect(managed.env.PATH).toBe(`${managedBin}${path.delimiter}${usrBin}`);
		// The system candidate must not inherit the managed env's VIRTUAL_ENV/PATH mutation.
		expect(system.venvPath).toBeUndefined();
		expect(system.env.VIRTUAL_ENV).toBeUndefined();
		expect(system.env.PATH).toBe(usrBin);
	});

	it("falls back to the system interpreter when no managed env or venv exists", () => {
		stubDiscovery({ python: [systemPy] });
		expect(enumeratePythonRuntimes(work, { PATH: usrBin }).map(r => r.pythonPath)).toEqual([systemPy]);
		expect(resolvePythonRuntime(work, {}).pythonPath).toBe(systemPy);
	});

	it("enumerates every python3, then python, on PATH so a broken first shim cannot hide a working interpreter", () => {
		const shimDir = p("home", "u", ".local", "share", "mise", "shims");
		const brewPy3 = p("opt", "homebrew", "bin", "python3");
		stubDiscovery({
			python: [path.join(shimDir, "python")],
			python3: [path.join(shimDir, "python3"), brewPy3, systemPy],
		});
<<<<<<< HEAD

		expect(runtime.pythonPath).toBe(explicitPy);
		expect(runtime.venvPath).toBeUndefined();
		expect(runtime.env.PATH).toBe(path.join(path.sep, "usr", "bin"));
	});

	it("sets venv env vars for an explicit interpreter inside a virtualenv", () => {
		const venvDir = path.join(path.sep, "work", ".venv");
		const binDir = path.join(venvDir, process.platform === "win32" ? "Scripts" : "bin");
		const explicitPy = path.join(binDir, process.platform === "win32" ? "python.exe" : "python");
		vi.spyOn(fs, "existsSync").mockImplementation(candidate => candidate === path.join(venvDir, "pyvenv.cfg"));

		const runtime = resolveExplicitPythonRuntime(explicitPy, path.join(path.sep, "work"), {
			PATH: path.join(path.sep, "usr", "bin"),
		});

		expect(runtime.venvPath).toBe(venvDir);
		expect(runtime.env.VIRTUAL_ENV).toBe(venvDir);
		expect(runtime.env.PATH).toBe(`${binDir}${path.delimiter}${path.join(path.sep, "usr", "bin")}`);
	});

	it("expands a home-relative explicit interpreter instead of resolving against cwd", () => {
		const home = path.join(path.sep, "home", "tester");
		vi.spyOn(os, "homedir").mockReturnValue(home);
		vi.spyOn(fs, "existsSync").mockReturnValue(false);

		const runtime = resolveExplicitPythonRuntime("~/venvs/py/bin/python", path.join(path.sep, "work"), {});

		expect(runtime.pythonPath).toBe(path.join(home, "venvs", "py", "bin", "python"));
	});

	it("normalizes dot segments in a home-relative explicit interpreter", () => {
		const home = path.join(path.sep, "home", "tester");
		vi.spyOn(os, "homedir").mockReturnValue(home);
		vi.spyOn(fs, "existsSync").mockReturnValue(false);

		const runtime = resolveExplicitPythonRuntime("~/missing/../venvs/py", path.join(path.sep, "work"), {});

		expect(runtime.pythonPath).toBe(path.join(home, "venvs", "py"));
	});

	it("resolves a relative explicit interpreter against cwd", () => {
		vi.spyOn(fs, "existsSync").mockReturnValue(false);

		const runtime = resolveExplicitPythonRuntime(
			path.join(".venv", "bin", "python"),
			path.join(path.sep, "work"),
			{},
		);

		expect(runtime.pythonPath).toBe(path.join(path.sep, "work", ".venv", "bin", "python"));
||||||| 4c3c430e73

		expect(runtime.pythonPath).toBe(explicitPy);
		expect(runtime.venvPath).toBeUndefined();
		expect(runtime.env.PATH).toBe(path.join(path.sep, "usr", "bin"));
	});

	it("sets venv env vars for an explicit interpreter inside a virtualenv", () => {
		const venvDir = path.join(path.sep, "work", ".venv");
		const binDir = path.join(venvDir, process.platform === "win32" ? "Scripts" : "bin");
		const explicitPy = path.join(binDir, process.platform === "win32" ? "python.exe" : "python");
		vi.spyOn(fs, "existsSync").mockImplementation(candidate => candidate === path.join(venvDir, "pyvenv.cfg"));

		const runtime = resolveExplicitPythonRuntime(explicitPy, path.join(path.sep, "work"), {
			PATH: path.join(path.sep, "usr", "bin"),
		});

		expect(runtime.venvPath).toBe(venvDir);
		expect(runtime.env.VIRTUAL_ENV).toBe(venvDir);
		expect(runtime.env.PATH).toBe(`${binDir}${path.delimiter}${path.join(path.sep, "usr", "bin")}`);
	});

	it("expands a home-relative explicit interpreter instead of resolving against cwd", () => {
		const home = path.join(path.sep, "home", "tester");
		vi.spyOn(os, "homedir").mockReturnValue(home);
		vi.spyOn(fs, "existsSync").mockReturnValue(false);

		const runtime = resolveExplicitPythonRuntime("~/venvs/py/bin/python", path.join(path.sep, "work"), {});

		expect(runtime.pythonPath).toBe(path.join(home, "venvs", "py", "bin", "python"));
	});

	it("resolves a relative explicit interpreter against cwd", () => {
		vi.spyOn(fs, "existsSync").mockReturnValue(false);

		const runtime = resolveExplicitPythonRuntime(
			path.join(".venv", "bin", "python"),
			path.join(path.sep, "work"),
			{},
		);

		expect(runtime.pythonPath).toBe(path.join(path.sep, "work", ".venv", "bin", "python"));
=======
		expect(enumeratePythonRuntimes(work, {}).map(r => r.pythonPath)).toEqual([
			path.join(shimDir, "python3"),
			brewPy3,
			systemPy,
			path.join(shimDir, "python"),
		]);
>>>>>>> fix/pi-config-dir-absolute
	});

	it("throws from resolvePythonRuntime when no interpreter can be found", () => {
		stubDiscovery({});
		expect(enumeratePythonRuntimes(work, {})).toEqual([]);
		expect(() => resolvePythonRuntime(work, {})).toThrow("Python executable not found");
	});

	it("resolves an explicit interpreter without falling through to discovery", () => {
		stubDiscovery({ python: [systemPy] });
		const explicitPy = p("custom", "python3.13");
		const runtime = resolveExplicitPythonRuntime(explicitPy, work, { PATH: usrBin });
		expect(runtime.pythonPath).toBe(explicitPy);
		expect(runtime.venvPath).toBeUndefined();
		expect(runtime.env.PATH).toBe(usrBin);
	});

	it("sets venv env vars for an explicit interpreter inside a virtualenv", () => {
		const venvDir = p("work", ".venv");
		const binDir = path.join(venvDir, win ? "Scripts" : "bin");
		stubDiscovery({}, [path.join(venvDir, "pyvenv.cfg")]);
		const runtime = resolveExplicitPythonRuntime(path.join(binDir, win ? "python.exe" : "python"), work, {
			PATH: usrBin,
		});
		expect(runtime.venvPath).toBe(venvDir);
		expect(runtime.env.VIRTUAL_ENV).toBe(venvDir);
		expect(runtime.env.PATH).toBe(`${binDir}${path.delimiter}${usrBin}`);
	});

	it("expands a home-relative explicit interpreter and resolves a relative one against cwd", () => {
		const home = p("home", "tester");
		vi.spyOn(os, "homedir").mockReturnValue(home);
		stubDiscovery({});
		expect(resolveExplicitPythonRuntime("~/venvs/py/bin/python", work, {}).pythonPath).toBe(
			path.join(home, "venvs", "py", "bin", "python"),
		);
		expect(resolveExplicitPythonRuntime(path.join(".venv", "bin", "python"), work, {}).pythonPath).toBe(
			path.join(work, ".venv", "bin", "python"),
		);
	});
});
