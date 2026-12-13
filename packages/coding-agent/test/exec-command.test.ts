import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { resolveWindowsPowerShell } from "@oh-my-pi/pi-utils/procmgr";
import { execCommand } from "../src/exec/exec";
import { execPowerShellHook } from "../src/exec/powershell-hook-command";

const HANG = ["-e", "setTimeout(() => {}, 30_000)"];
const POWER_SHELLS = [
	{ edition: "7" as const, executable: resolveWindowsPowerShell("7") },
	{ edition: "5.1" as const, executable: resolveWindowsPowerShell("5.1") },
];
const POWER_POLICY_PROBE =
	"[Console]::WriteLine([Environment]::GetEnvironmentVariable('PSExecutionPolicyPreference','Process'))";
const POWER_POLICY_CONTROLS = ["PSEXECUTIONPOLICYPREFERENCE", "OMP_POWERSHELL_RESPECT_EXECUTION_POLICY"];

function powerShellTestEnv(overrides: Record<string, string> = {}): Record<string, string> {
	const excluded = new Set([...POWER_POLICY_CONTROLS, ...Object.keys(overrides)].map(name => name.toUpperCase()));
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (value !== undefined && !excluded.has(name.toUpperCase())) env[name] = value;
	}
	return { ...env, ...overrides };
}

function expectPowerShellOutput(result: { code: number; stdout: string; stderr: string }, expected: string): void {
	expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
	expect(result.stdout.trim()).toBe(expected);
}

function powerShellExecutable(shell: (typeof POWER_SHELLS)[number]): string {
	if (!shell.executable) throw new Error(`PowerShell ${shell.edition} is unavailable`);
	return shell.executable;
}

describe("execCommand", () => {
	it.each([["timeout"], ["abort"]])("reports the killed exit code on %s", async mode => {
		const controller = new AbortController();
		const pending = execCommand(
			process.execPath,
			HANG,
			process.cwd(),
			mode === "abort" ? { signal: controller.signal } : { timeout: 50 },
		);
		if (mode === "abort") controller.abort();
		expect(await pending).toMatchObject({ killed: true, code: -1 });
	});

	it("reports cancellation when the child traps SIGTERM and exits zero", async () => {
		using dir = TempDir.createSync("omp-exec-graceful-");
		const marker = dir.join("ready");
		const watcher = fs.watch(dir.path());
		const ready = Promise.withResolvers<void>();
		watcher.once("change", () => ready.resolve());

		try {
			const controller = new AbortController();
			// The child signals readiness after installing its handler; its timer never fires.
			const script = `process.on("SIGTERM", () => process.exit(0)); await Bun.write(${JSON.stringify(marker)}, "ready"); setTimeout(() => {}, 30_000);`;
			const pending = execCommand(process.execPath, ["-e", script], process.cwd(), { signal: controller.signal });
			await ready.promise;
			controller.abort();
			const result = await pending;
			expect(result.killed).toBe(true);
			expect(result.code).toBe(-1);
		} finally {
			watcher.close();
		}
	});
});

describe.skipIf(process.platform !== "win32")("execPowerShellHook", () => {
	for (const shell of POWER_SHELLS) {
		describe.skipIf(shell.executable === undefined)(`PowerShell ${shell.edition}`, () => {
			it("preserves stdin EOF, Unicode Thai JSON stdio, and the exit code", async () => {
				const input = JSON.stringify({
					message: "stdin สวัสดี ",
					detail: "รายละเอียดทดสอบ ",
				});
				const result = await execPowerShellHook(
					[
						"$hookInput = [Console]::In.ReadToEnd()",
						"[Console]::WriteLine('stdout:' + $hookInput + ':สวัสดี ')",
						"[Console]::Error.WriteLine('stderr:สวัสดี ')",
						"exit 43",
					].join("\n"),
					input,
					process.cwd(),
					5000,
					undefined,
					powerShellTestEnv(),
					shell.edition,
				);
				expect(result.killed).toBe(false);
				expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(43);
				expect(result.stdout.replace(/\r?\n$/u, "")).toBe(`stdout:${input}:สวัสดี `);
				expect(result.stderr.replace(/\r?\n$/u, "")).toBe("stderr:สวัสดี ");
			}, 30_000);
		});
	}

	it("rejects commands whose encoded form exceeds the Win32 command-line limit", async () => {
		const oversizedCommand = `#${"x".repeat(20_000)}`;
		await expect(
			execPowerShellHook(oversizedCommand, "", process.cwd(), undefined, undefined, powerShellTestEnv()),
		).rejects.toThrow(/too large: the encoded command is .*characters.*Win32 command-line limit/u);
	});

	it.each([["timeout"], ["abort"]])(
		"reports cancellation on %s",
		async mode => {
			const controller = new AbortController();
			const pending = execPowerShellHook(
				"while ($true) { Start-Sleep -Milliseconds 100 }",
				"",
				process.cwd(),
				mode === "abort" ? undefined : 50,
				mode === "abort" ? controller.signal : undefined,
				powerShellTestEnv(),
			);
			if (mode === "abort") controller.abort();
			expect(await pending).toMatchObject({ killed: true, code: -1 });
		},
		30_000,
	);
});

describe.skipIf(process.platform !== "win32")("execCommand Windows PowerShell hook launch", () => {
	for (const shell of POWER_SHELLS) {
		describe.skipIf(shell.executable === undefined)(`PowerShell ${shell.edition}`, () => {
			it("launches trusted hooks with the requested process policy and preserves -File arguments", async () => {
				const executable = powerShellExecutable(shell);
				await using dir = await TempDir.create("omp hook script with spaces ");
				const file = dir.join("fixture.ps1");
				await Bun.write(
					file,
					"param([string]$ExecutionPolicy)\n[Console]::WriteLine((Get-ExecutionPolicy -Scope Process).ToString() + ':' + $ExecutionPolicy)",
				);
				const base = powerShellTestEnv();
				const cases = [
					{
						name: "default process policy",
						args: ["-Command", POWER_POLICY_PROBE],
						env: base,
						expected: "Bypass",
					},
					{
						name: "respect flag",
						args: ["-Command", POWER_POLICY_PROBE],
						env: powerShellTestEnv({ OMP_POWERSHELL_RESPECT_EXECUTION_POLICY: "1" }),
						expected: "",
					},
					{
						name: "explicit host flag",
						args: ["-ExecutionPolicy", "AllSigned", "-Command", POWER_POLICY_PROBE],
						env: base,
						expected: "AllSigned",
					},
					{
						name: "-File arguments",
						args: ["-File", file, "-ExecutionPolicy", "script-data"],
						env: base,
						expected: "Bypass:script-data",
					},
				] as const;

				for (const testCase of cases) {
					const result = await execCommand(executable, [...testCase.args], dir.path(), {
						env: testCase.env,
						timeout: 5000,
					});
					try {
						expectPowerShellOutput(result, testCase.expected);
					} catch (error) {
						throw new Error(
							`PowerShell ${shell.edition} ${testCase.name}: ${error instanceof Error ? error.message : String(error)}`,
						);
					}
				}
			}, 30_000);
		});
	}

	describe.skipIf(POWER_SHELLS.some(shell => shell.executable === undefined))(
		"PowerShell 5.1 behind a PowerShell Core host",
		() => {
			it("drops the inherited Core module path so Desktop autoloads Get-ExecutionPolicy", async () => {
				const [core, desktopShell] = POWER_SHELLS;
				if (!core || !desktopShell) throw new Error("PowerShell editions are unavailable");
				const pwsh = powerShellExecutable(core);
				const desktop = powerShellExecutable(desktopShell);
				await using dir = await TempDir.create("omp hook script with spaces ");

				const psHome = await execCommand(pwsh, ["-Command", "[Console]::WriteLine($PSHOME)"], dir.path(), {
					env: powerShellTestEnv(),
					timeout: 5000,
				});
				expect(psHome.code, `${psHome.stdout}\n${psHome.stderr}`).toBe(0);
				const coreModules = path.join(psHome.stdout.trim(), "Modules");
				const coreModulesStat = await fs.promises.stat(coreModules).catch(() => undefined);
				if (!coreModulesStat?.isDirectory()) {
					throw new Error(`PowerShell Core module path is unavailable: ${coreModules}`);
				}

				const execModule = pathToFileURL(path.join(import.meta.dir, "../src/exec/exec.ts")).href;
				const script = `import { execCommand } from ${JSON.stringify(execModule)};
const executable = ${JSON.stringify(desktop)};
const expectedModulePath = ${JSON.stringify(coreModules)};
const actualModulePath = Object.entries(process.env).find(([name]) => name.toUpperCase() === "PSMODULEPATH")?.[1];
if (actualModulePath !== expectedModulePath) {
	throw new Error("child did not inherit the PowerShell Core module path: " + actualModulePath);
}
const result = await execCommand(
	executable,
	["-Command", "[Console]::WriteLine((Get-ExecutionPolicy -Scope Process).ToString())"],
	process.cwd(),
	{ timeout: 5000 },
);
if (result.code !== 0) throw new Error(JSON.stringify(result));
process.stdout.write(result.stdout);
`;
				const child = Bun.spawn({
					cmd: [process.execPath, "--eval", script],
					cwd: dir.path(),
					env: powerShellTestEnv({ PSModulePath: coreModules }),
					stdin: "ignore",
					stdout: "pipe",
					stderr: "pipe",
					timeout: 10_000,
				});
				const [exitCode, stdout, stderr] = await Promise.all([
					child.exited,
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
				]);
				expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
				expect(stdout.trim()).toBe("Bypass");
			}, 30_000);
		},
	);
});
