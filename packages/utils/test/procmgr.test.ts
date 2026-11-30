import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir, MAIN_CONFIG_FILENAMES } from "../src/dirs";
import { getShellArgs, getShellConfig, isPosixShell, resolveWindowsShell } from "../src/procmgr";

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

	// The filter targets the launch project, so the first build or capture can come
	// after a switch without changing it.
	for (const [first, firstLine] of [
		["a refresh", "refreshShellConfigCache();"],
		["a build", "getShellConfig();"],
	] as const) {
		it(`keeps the launch project's dotenv values out of another project's session after ${first} in the launch project`, async () => {
			const launch = tempProject("OMP_REFRESH_LAUNCH_SECRET=a-secret\n");
			const other = tempProject("");
			const result = await probe(launch, { OMP_REFRESH_LAUNCH_SECRET: undefined }, [
				firstLine,
				`setProjectDir(${JSON.stringify(other)});`,
				"refreshShellConfigCache();",
				"process.stdout.write(JSON.stringify({",
				"  child: getShellConfig().env.OMP_REFRESH_LAUNCH_SECRET ?? null,",
				"  loaded: process.env.OMP_REFRESH_LAUNCH_SECRET ?? null,",
				"}));",
			]);
			expect(result).toEqual({ child: null, loaded: "a-secret" });
		});
	}

	// `omp --cwd B` launched from A (or a move before the first bash command) changes
	// the project dir before any spawn environment is built; the values to filter are
	// still the launch project's, which is where `process.env` got them from.
	for (const [name, lines] of [
		["a build", ["const child = getShellConfig().env;"]],
		["a refresh", ["refreshShellConfigCache();", "const child = getShellConfig().env;"]],
	] as const) {
		it(`filters the launch project's dotenv values when the project moves before ${name}`, async () => {
			const launch = tempProject("OMP_MOVE_ONLY_IN_LAUNCH=leak\n");
			const other = tempProject("OMP_MOVE_ONLY_IN_OTHER=other\n");
			const result = await probe(launch, { OMP_MOVE_ONLY_IN_LAUNCH: undefined, OMP_MOVE_ONLY_IN_OTHER: undefined }, [
				`setProjectDir(${JSON.stringify(other)});`,
				...lines,
				"process.stdout.write(JSON.stringify({",
				"  launch: child.OMP_MOVE_ONLY_IN_LAUNCH ?? null,",
				"  other: child.OMP_MOVE_ONLY_IN_OTHER ?? null,",
				"  loaded: process.env.OMP_MOVE_ONLY_IN_LAUNCH ?? null,",
				"}));",
			]);
			expect(result).toEqual({ launch: null, other: null, loaded: "leak" });
		});
	}

	it("keeps the plain-launch child environment: launch dotenv values dropped, parent-exported ones kept", async () => {
		const launch = tempProject("OMP_PLAIN_DOTENV_ONLY=from-dotenv\n");
		const result = await probe(launch, { OMP_PLAIN_DOTENV_ONLY: undefined, OMP_PLAIN_PARENT: "parent" }, [
			"const child = getShellConfig().env;",
			"process.stdout.write(JSON.stringify({",
			"  dotenvOnly: child.OMP_PLAIN_DOTENV_ONLY ?? null,",
			"  parent: child.OMP_PLAIN_PARENT ?? null,",
			"}));",
		]);
		expect(result).toEqual({ dotenvOnly: null, parent: "parent" });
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
