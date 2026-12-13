import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, MAIN_CONFIG_FILENAMES } from "../src/dirs";
import {
	getShellArgs,
	getShellConfig,
	isPosixShell,
	resolveWindowsPowerShell,
	resolveWindowsShell,
} from "../src/procmgr";

describe("getShellConfig", () => {
	it("directs invalid custom shell paths to the canonical config file", () => {
		const missingShell = path.join(os.tmpdir(), `omp-missing-shell-${process.pid}`, "bash");
		const configPath = path.join(getAgentDir(), MAIN_CONFIG_FILENAMES[0]);
		expect(() => getShellConfig(missingShell)).toThrow(
			`Custom shell path not found: ${missingShell}\nPlease update shellPath in ${configPath}`,
		);
	});

	it("falls back to the default shell once a custom shell path is cleared", () => {
		const defaultShell = getShellConfig().shell;
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-custom-shell-"));
		try {
			const customShell = path.join(dir, "bash");
			fs.writeFileSync(customShell, "");
			expect(getShellConfig(customShell).shell).toBe(customShell);
			const cleared = getShellConfig();
			expect(cleared.shell).toBe(defaultShell);
			expect(cleared.env.SHELL).toBe(defaultShell);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("refreshShellConfigCache", () => {
	const procmgrPath = path.join(import.meta.dir, "..", "src", "procmgr.ts");
	const dirsPath = path.join(import.meta.dir, "..", "src", "dirs.ts");
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	function tempProject(dotenv: string): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-refresh-project-"));
		tempDirs.push(dir);
		fs.writeFileSync(path.join(dir, ".env"), dotenv);
		return dir;
	}

	// Dotenv provenance comes from the launch environment and the launch project's
	// dotenv files, so each case runs in a fresh process launched in `cwd`.
	async function probe(cwd: string, env: Record<string, string | undefined>, lines: string[]): Promise<unknown> {
		const script = [
			`import { getShellConfig, refreshShellConfigCache } from ${JSON.stringify(procmgrPath)};`,
			`import { setProjectDir } from ${JSON.stringify(dirsPath)};`,
			...lines,
		].join("\n");
		const proc = Bun.spawn([process.execPath, "--no-install", "--eval", script], {
			cwd,
			env: { ...process.env, NODE_ENV: undefined, ...env },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(exitCode, stderr).toBe(0);
		return JSON.parse(stdout);
	}

	// Knowing which names the launcher set needs /proc/self/environ.
	it.skipIf(process.platform !== "linux")(
		"keeps a launcher-exported value the project's dotenv file repeats, and drops dotenv-only values",
		async () => {
			const project = tempProject("OMP_REFRESH_SHARED=same\nOMP_REFRESH_DOTENV_ONLY=from-dotenv\n");
			const result = await probe(project, { OMP_REFRESH_SHARED: "same", OMP_REFRESH_DOTENV_ONLY: undefined }, [
				"refreshShellConfigCache();",
				"const env = getShellConfig().env;",
				"process.stdout.write(JSON.stringify({",
				"  shared: env.OMP_REFRESH_SHARED ?? null,",
				"  dotenvOnly: env.OMP_REFRESH_DOTENV_ONLY ?? null,",
				"  loaded: process.env.OMP_REFRESH_DOTENV_ONLY ?? null,",
				"}));",
			]);
			expect(result).toEqual({ shared: "same", dotenvOnly: null, loaded: "from-dotenv" });
		},
	);

	// `omp --cwd B` launched from A (or a move before the first bash command) changes
	// the project before any spawn environment is built; the values to filter are
	// still the launch project's, which is where `process.env` got them from.
	for (const [name, lines] of [
		["a build", ["const child = getShellConfig().env;"]],
		["a refresh", ["refreshShellConfigCache();", "const child = getShellConfig().env;"]],
	] as const) {
		it(`filters the launch project's dotenv values when the project moves before ${name}`, async () => {
			const launch = tempProject("OMP_MOVE_ONLY_IN_LAUNCH=leak\n");
			const other = tempProject("");
			const result = await probe(launch, { OMP_MOVE_ONLY_IN_LAUNCH: undefined }, [
				`setProjectDir(${JSON.stringify(other)});`,
				...lines,
				"process.stdout.write(JSON.stringify({",
				"  launch: child.OMP_MOVE_ONLY_IN_LAUNCH ?? null,",
				"  loaded: process.env.OMP_MOVE_ONLY_IN_LAUNCH ?? null,",
				"}));",
			]);
			expect(result).toEqual({ launch: null, loaded: "leak" });
		});
	}

	// A launch from the home directory pins the project current at the first build or
	// refresh, as before the launch directory was recorded.
	it("a launch from home keeps the lazy pin", async () => {
		const home = tempProject("OMP_HOME_DOTENV=from-home\n");
		const scratch = path.join(home, "tmp");
		fs.mkdirSync(scratch);
		const other = tempProject("OMP_HOME_DOTENV=from-home\n");
		const result = await probe(home, { HOME: home, USERPROFILE: home, OMP_HOME_DOTENV: undefined }, [
			`setProjectDir(${JSON.stringify(scratch)});`,
			"const first = getShellConfig().env.OMP_HOME_DOTENV ?? null;",
			`setProjectDir(${JSON.stringify(other)});`,
			"refreshShellConfigCache();",
			"const afterMove = getShellConfig().env.OMP_HOME_DOTENV ?? null;",
			"process.stdout.write(JSON.stringify({ first, afterMove }));",
		]);
		expect(result).toEqual({ first: "from-home", afterMove: "from-home" });
	});
});

it.each([
	["/bin/BaSh", true],
	[String.raw`C:\Program Files\Git\bin\DASH.EXE`, true],
	["/bin/ash", true],
	["/bin/zsh", true],
	["ksh.exe", true],
	["sh", true],
	["fish", false],
	["cmd.exe", false],
	["/usr/local/bin/bash-wrapper", false],
	["", false],
] as const)("classifies POSIX quoting for %j", (shell, posix) => expect(isPosixShell(shell)).toBe(posix));

it.each([
	[String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`, {}, ["-NoLogo", "-Command"]],
	["/usr/bin/pwsh", {}, ["-NoLogo", "-Command"]],
	["pwsh.exe", { PI_BASH_NO_LOGIN: "1" }, ["-NoLogo", "-NoProfile", "-Command"]],
	[String.raw`C:\Windows\System32\cmd.exe`, {}, ["/c"]],
	["/bin/bash", {}, ["-l", "-c"]],
	["/bin/bash", { PI_BASH_NO_LOGIN: "1" }, ["-c"]],
] as const)("builds the invocation arguments for %s (%j)", (shell, env, args) => {
	expect(getShellArgs(shell, env)).toEqual([...args]);
});

describe("resolveWindowsPowerShell", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	function makeTempDir(prefix: string): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	}

	function writeExecutable(filePath: string): void {
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, "");
		if (process.platform !== "win32") fs.chmodSync(filePath, 0o755);
	}

	function setupPowerShellPath(binaries: string[]): { bin: string; systemRoot: string } {
		const bin = makeTempDir("omp-pwsh-bin-");
		const systemRoot = makeTempDir("omp-pwsh-root-");
		for (const binary of binaries) writeExecutable(path.join(bin, binary));
		return { bin, systemRoot };
	}

	function canonicalPowerShell(systemRoot: string): string {
		return path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	}

	function powerShellEnv(bin: string, systemRoot: string, pathKey: "PATH" | "Path" | "path" = "PATH") {
		return { SystemRoot: systemRoot, [pathKey]: bin };
	}

	function withPath<T>(pathValue: string, run: () => T): T {
		const pathKeys = Object.keys(process.env).filter(key => key.toLowerCase() === "path");
		const originalEntries = pathKeys.map(key => [key, process.env[key]] as const);
		for (const key of pathKeys) delete process.env[key];
		process.env.PATH = pathValue;
		try {
			return run();
		} finally {
			delete process.env.PATH;
			for (const [key, value] of originalEntries) {
				if (value === undefined) {
					delete process.env[key];
				} else {
					process.env[key] = value;
				}
			}
		}
	}

	it("prefers pwsh ahead of powershell in auto", () => {
		const { bin, systemRoot } = setupPowerShellPath(["pwsh.exe", "powershell.exe"]);
		const pwsh = path.join(bin, "pwsh.exe");
		expect(resolveWindowsPowerShell("auto", powerShellEnv(bin, systemRoot))).toBe(pwsh);
	});

	it("uses the explicit environment PATH with Windows casing instead of the host PATH", () => {
		const explicit = setupPowerShellPath(["pwsh.exe"]);
		const host = setupPowerShellPath(["powershell.exe"]);
		const pwsh = path.join(explicit.bin, "pwsh.exe");
		withPath(host.bin, () => {
			expect(resolveWindowsPowerShell("auto", powerShellEnv(explicit.bin, explicit.systemRoot, "Path"))).toBe(pwsh);
			expect(process.env.PATH).toBe(host.bin);
		});
	});

	it("falls back to powershell ahead of the canonical location in auto when pwsh is absent", () => {
		const { bin, systemRoot } = setupPowerShellPath(["powershell.exe"]);
		writeExecutable(canonicalPowerShell(systemRoot));
		const powerShell = path.join(bin, "powershell.exe");
		expect(resolveWindowsPowerShell("auto", powerShellEnv(bin, systemRoot))).toBe(powerShell);
	});

	it.each([["auto"], ["5.1"]] as const)(
		"uses the canonical Windows PowerShell location for %s when powershell is not on PATH",
		edition => {
			const { bin, systemRoot } = setupPowerShellPath([]);
			const canonical = canonicalPowerShell(systemRoot);
			writeExecutable(canonical);
			expect(resolveWindowsPowerShell(edition, powerShellEnv(bin, systemRoot))).toBe(canonical);
		},
	);

	it.each([
		["7", "pwsh.exe"],
		["5.1", "powershell.exe"],
	] as const)("resolves explicit edition %s from its own executable", (edition, binary) => {
		const { bin, systemRoot } = setupPowerShellPath([binary]);
		expect(resolveWindowsPowerShell(edition, powerShellEnv(bin, systemRoot))).toBe(path.join(bin, binary));
	});

	it.each([
		["7", "powershell.exe"],
		["5.1", "pwsh.exe"],
	] as const)("does not resolve explicit edition %s from the other edition", (edition, binary) => {
		const { bin, systemRoot } = setupPowerShellPath([binary]);
		expect(resolveWindowsPowerShell(edition, powerShellEnv(bin, systemRoot))).toBeUndefined();
	});

	it("does not resolve explicit edition 7 from canonical Windows PowerShell", () => {
		const { bin, systemRoot } = setupPowerShellPath([]);
		writeExecutable(canonicalPowerShell(systemRoot));
		expect(resolveWindowsPowerShell("7", powerShellEnv(bin, systemRoot))).toBeUndefined();
	});
});

describe("resolveWindowsShell", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it.each([
		["GIT_INSTALL_ROOT", ""],
		["USERPROFILE", "scoop/apps/git/current"],
		["ProgramFiles", "Git"],
	] as const)("discovers Git Bash via %s ahead of cmd.exe", (key, relative) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-git-root-"));
		tempDirs.push(root);
		const bash = path.join(root, relative, "bin", "bash.exe");
		fs.mkdirSync(path.dirname(bash), { recursive: true });
		fs.writeFileSync(bash, "");
		expect(resolveWindowsShell({ [key]: root, ComSpec: String.raw`C:\Windows\System32\cmd.exe` })).toBe(bash);
	});

	// On a real Windows host — or under WSL, which inherits the Windows PATH —
	// bash.exe/sh.exe may resolve from PATH before the cmd.exe fallback is
	// reached, so the fallback contract is only deterministic off-Windows.
	const isWindowsHost =
		process.platform === "win32" ||
		(process.platform === "linux" && Boolean(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP));
	it.skipIf(isWindowsHost)("falls back to cmd.exe instead of failing when no bash exists", () => {
		expect(resolveWindowsShell({})).toBe("C:\\Windows\\System32\\cmd.exe");
		expect(resolveWindowsShell({ ComSpec: "D:\\win\\cmd.exe" })).toBe("D:\\win\\cmd.exe");
	});
});
