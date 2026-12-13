import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { $which } from "@oh-my-pi/pi-utils/which";
import {
	executePowerShell,
	preparePowerShellLaunch,
	type PowerShellExecutorOptions,
} from "@oh-my-pi/pi-coding-agent/exec/powershell-executor";

interface PowerShellSpec {
	readonly edition: string;
	readonly executable: string;
	readonly majorVersion: number;
}

const POWER_SHELLS: readonly PowerShellSpec[] = [
	{ edition: "pwsh 7", executable: "pwsh", majorVersion: 7 },
	{ edition: "powershell 5.1", executable: "powershell", majorVersion: 5 },
];

function shellAvailable(executable: string): boolean {
	return process.platform === "win32" && Boolean($which(executable) || $which(`${executable}.exe`));
}

function runPowerShell(
	command: string,
	shell: PowerShellSpec,
	overrides: Partial<PowerShellExecutorOptions> = {},
): ReturnType<typeof executePowerShell> {
	return executePowerShell(command, {
		executable: shell.executable,
		timeout: 10_000,
		...overrides,
	});
}

function psSingleQuoted(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

function expectSameWindowsPath(actual: string | undefined, expected: string): void {
	expect(actual?.toLowerCase()).toBe(expected.toLowerCase());
}

async function pathExists(value: string): Promise<boolean> {
	try {
		await fs.stat(value);
		return true;
	} catch {
		return false;
	}
}

describe("preparePowerShellLaunch", () => {
	it("builds the default file launch contract and disposes its control files", async () => {
		const command = "Write-Output 'kept'";
		const trustedPrelude = "$script:ompPreparedProbe = $true";
		const env = { OMP_POWERSHELL_EXEC_TEST: "filtered ไทย" };
		const launch = await preparePowerShellLaunch(command, {
			executable: "pwsh",
			cwd: process.cwd(),
			env,
			inheritEnv: false,
			trustedPrelude,
		});
		const directory = path.dirname(launch.metadataPath);
		const bootstrapPath = path.join(directory, "bootstrap.ps1");
		const scriptPath = path.join(directory, "command.ps1data");
		const trustedPreludePath = path.join(directory, "trusted-prelude.ps1data");

		expect(launch.cwd).toBe(process.cwd());
		expect(launch.env).toEqual(env);
		expect(launch.argv.slice(1, 6)).toEqual([
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"Bypass",
		]);
		const fileIndex = launch.argv.indexOf("-File");
		expect(fileIndex).toBeGreaterThan(0);
		expect(launch.argv.slice(fileIndex + 1)).toEqual([
			bootstrapPath,
			"-ScriptPath",
			scriptPath,
			"-MetadataPath",
			launch.metadataPath,
			"-PreludePath",
			trustedPreludePath,
		]);
		expect(await Bun.file(scriptPath).text()).toBe(command);
		expect(await Bun.file(trustedPreludePath).text()).toBe(trustedPrelude);
		expect(await pathExists(bootstrapPath)).toBe(true);

		await launch.dispose();
		expect(await pathExists(directory)).toBe(false);
	});

	it("omits -NonInteractive for an interactive child", async () => {
		await using launch = await preparePowerShellLaunch("Write-Output 'interactive'", {
			executable: "pwsh",
			interactive: true,
		});

		expect(launch.argv).not.toContain("-NonInteractive");
		expect(launch.argv).toContain("-File");
	});

	it("uses an inline application bootstrap without changing a filtered environment when policy is respected", async () => {
		const env = {
			OMP_POWERSHELL_RESPECT_EXECUTION_POLICY: "1",
			OMP_POWERSHELL_EXEC_TEST: "unchanged ไทย",
		};
		await using launch = await preparePowerShellLaunch("Write-Output 'respected'", {
			executable: "pwsh",
			env,
			inheritEnv: false,
		});
		const inlineBootstrap = launch.argv[launch.argv.length - 1]!;

		expect(launch.env).toEqual(env);
		expect(launch.argv).not.toContain("-ExecutionPolicy");
		expect(launch.argv).not.toContain("-File");
		expect(launch.argv[launch.argv.length - 2]).toBe("-Command");
		expect(inlineBootstrap).toContain("& {");
		expect(inlineBootstrap).toContain("-ScriptPath ");
		expect(inlineBootstrap).toContain("-MetadataPath ");
	});
});

for (const shell of POWER_SHELLS) {
	describe.skipIf(!shellAvailable(shell.executable))(`powershell-executor (${shell.edition})`, () => {
		it("emits readable UTF-8 stdout and stderr from a fresh UTF-8 script", async () => {
			const result = await runPowerShell(
				`if ($PSVersionTable.PSVersion.Major -ne ${shell.majorVersion}) { throw 'unexpected PowerShell edition' }\n[Console]::Out.WriteLine('สวัสดี')\n[Console]::Error.WriteLine('ข้อผิดพลาด')`,
				shell,
			);

			expect(result.exitCode).toBe(0);
			expect(result.cancelled).toBe(false);
			expect(result.timedOut).toBe(false);
			expect(result.output).toContain("สวัสดี");
			expect(result.output).toContain("ข้อผิดพลาด");
			expect(result.control?.success).toBe(true);
			expect(result.control?.psVersion.startsWith(String(shell.majorVersion))).toBe(true);
		}, 15_000);

		it("makes cls a no-op in redirected captures before Unicode output", async () => {
			const result = await runPowerShell("cls\nWrite-Output 'สวัสดี'", shell);

			expect(result.exitCode).toBe(0);
			expect(result.output).toContain("สวัสดี");
			expect(result.output).not.toMatch(/cursor|handle/i);
			expect(result.control?.success).toBe(true);
			expect(result.control?.errorCount).toBe(0);
		}, 15_000);

		it("writes Thai text through both native redirection operators as UTF-8 bytes", async () => {
			await using outputDir = await TempDir.create("omp-powershell-redirection-");
			const writePath = outputDir.join("write.txt");
			const appendPath = outputDir.join("append.txt");
			const explicitPath = outputDir.join("explicit-unicode.txt");
			const thai = "ไทย";
			const command = [
				`$value = '${thai}'`,
				`$value > ${psSingleQuoted(writePath)}`,
				`$value > ${psSingleQuoted(appendPath)}`,
				`$value >> ${psSingleQuoted(appendPath)}`,
				`$value | Out-File -FilePath ${psSingleQuoted(explicitPath)} -Encoding unicode`,
			].join("\n");

			const result = await runPowerShell(command, shell);

			expect(result.exitCode).toBe(0);
			const utf8Bom = Buffer.from([0xef, 0xbb, 0xbf]);
			const utf8Line = Buffer.from(`${thai}\r\n`, "utf8");
			const expectedWrite = shell.majorVersion === 5 ? Buffer.concat([utf8Bom, utf8Line]) : Buffer.from(utf8Line);
			const expectedAppend =
				shell.majorVersion === 5
					? Buffer.concat([utf8Bom, utf8Line, utf8Line])
					: Buffer.concat([utf8Line, utf8Line]);
			const expectedExplicit = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`${thai}\r\n`, "utf16le")]);
			expect([...(await fs.readFile(writePath))]).toEqual([...expectedWrite]);
			expect([...(await fs.readFile(appendPath))]).toEqual([...expectedAppend]);
			expect([...(await fs.readFile(explicitPath))]).toEqual([...expectedExplicit]);
		}, 15_000);

		it("runs inline commands and writes control metadata when the respected policy is Restricted", async () => {
			const marker = `restricted-ไทย-${shell.majorVersion}`;
			await using launch = await preparePowerShellLaunch(`[Console]::Out.WriteLine('${marker}')`, {
				executable: shell.executable,
				env: { OMP_POWERSHELL_RESPECT_EXECUTION_POLICY: "1" },
			});
			const child = Bun.spawn([launch.argv[0]!, "-ExecutionPolicy", "Restricted", ...launch.argv.slice(1)], {
				cwd: launch.cwd,
				env: launch.env,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				windowsHide: true,
			});
			const [exitCode, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);

			expect(stderr).toBe("");
			expect(exitCode).toBe(0);
			expect(stdout).toContain(marker);
			const metadata = JSON.parse(await Bun.file(launch.metadataPath).text()) as {
				success?: unknown;
				psVersion?: unknown;
			};
			expect(metadata.success).toBe(true);
			expect(
				typeof metadata.psVersion === "string" && metadata.psVersion.startsWith(String(shell.majorVersion)),
			).toBe(true);
		}, 15_000);

		it("returns the raw process status for explicit exit N", async () => {
			const result = await runPowerShell("exit 7", shell);

			expect(result.exitCode).toBe(7);
			expect(result.cancelled).toBe(false);
			expect(result.timedOut).toBe(false);
		}, 15_000);

		it("keeps the final native-command status in independent control metadata", async () => {
			const result = await runPowerShell("cmd.exe /c exit 7", shell);

			expect(result.exitCode).toBe(0);
			expect(result.control?.lastExitCode).toBe(7);
			expect(result.control?.success).toBe(false);
		}, 15_000);

		it("reports the changed final location through metadata rather than stdout text", async () => {
			await using startDir = await TempDir.create("omp-powershell-start-");
			await using targetDir = await TempDir.create("omp-powershell-target-");
			const fakePath = "C:\\definitely-not-the-final-location";
			const result = await runPowerShell(
				`Write-Output '${fakePath}'\nSet-Location ${psSingleQuoted(targetDir.path())}`,
				shell,
				{ cwd: startDir.path() },
			);

			expect(result.exitCode).toBe(0);
			expect(result.output).toContain(fakePath);
			expect(result.output).not.toContain(targetDir.path());
			expectSameWindowsPath(result.control?.initialWorkingDir, startDir.path());
			expectSameWindowsPath(result.workingDir, targetDir.path());
			expect(result.movedCwd).toBe(true);
			expect(result.control?.movedCwd).toBe(true);
		}, 15_000);

		it("uses native stdin for input text and reaches EOF when no input is supplied", async () => {
			const script = `$text = [Console]::In.ReadToEnd()\nif ($text.Length -eq 0) { [Console]::Out.WriteLine('<eof>') } else { [Console]::Out.WriteLine($text) }`;

			const withInput = await runPowerShell(script, shell, { stdin: "first ไทย\nsecond" });
			expect(withInput.exitCode).toBe(0);
			expect(withInput.output).toContain("first ไทย\nsecond");

			const withoutInput = await runPowerShell(script, shell);
			expect(withoutInput.exitCode).toBe(0);
			expect(withoutInput.output).toBe("<eof>\n");
		}, 20_000);

		it("streams chunks and previews before the process completes", async () => {
			const firstPreview = Promise.withResolvers<string>();
			let resolved = false;
			const running = runPowerShell(
				"[Console]::Out.WriteLine('first'); Start-Sleep -Milliseconds 600; [Console]::Out.WriteLine('second')",
				shell,
				{
					chunkThrottleMs: 0,
					onPreview: preview => {
						if (!resolved && preview.includes("first")) {
							resolved = true;
							firstPreview.resolve(preview);
						}
					},
				},
			);

			const preview = await firstPreview.promise;
			expect(preview).toContain("first");
			expect(preview).not.toContain("second");
			const result = await running;
			expect(result.exitCode).toBe(0);
			expect(result.output).toContain("first");
			expect(result.output).toContain("second");
		}, 15_000);

		it("kills the process tree on caller cancellation", async () => {
			const controller = new AbortController();
			const running = runPowerShell("Start-Sleep -Seconds 30", shell, {
				signal: controller.signal,
				timeout: 10_000,
			});
			await Bun.sleep(200);
			controller.abort();
			const result = await running;

			expect(result.cancelled).toBe(true);
			expect(result.timedOut).toBe(false);
			expect(result.exitCode).toBeUndefined();
			expect(result.output).toContain("cancelled");
		}, 15_000);

		it("kills the process tree on timeout and keeps timeout distinct from cancellation", async () => {
			const result = await runPowerShell("Start-Sleep -Seconds 30", shell, { timeout: 250 });

			expect(result.timedOut).toBe(true);
			expect(result.cancelled).toBe(false);
			expect(result.exitCode).toBeUndefined();
			expect(result.output).toContain("timed out");
		}, 15_000);

		it("does not leak variables between calls", async () => {
			const first = await runPowerShell("$ompPowerShellExecutorProbe = 'set'", shell);
			expect(first.exitCode).toBe(0);

			const second = await runPowerShell(
				"if (Test-Path variable:ompPowerShellExecutorProbe) { 'leaked' } else { 'fresh' }",
				shell,
			);
			expect(second.exitCode).toBe(0);
			expect(second.output).toBe("fresh\n");
		}, 20_000);
	});
}

describe.skipIf(process.platform !== "win32" || !shellAvailable("pwsh"))("powershell-executor sinks", () => {
	it("passes output through the existing artifact allocation and sanitization sink contract", async () => {
		await using artifactDir = await TempDir.create("omp-powershell-artifact-");
		const secret = "secret-ไทย-token";
		const artifactPath = path.join(artifactDir.path(), "artifact.log");
		const result = await executePowerShell(`1..20 | ForEach-Object { Write-Output '${secret}-' + $_ }`, {
			executable: "pwsh",
			timeout: 10_000,
			spillThreshold: 64,
			headBytes: 24,
			artifactMaxBytes: 4_096,
			sanitizeOutput: text => text.replaceAll(secret, "<redacted>"),
			allocateArtifact: async () => ({ id: "powershell-test-artifact", path: artifactPath }),
		});

		expect(result.exitCode).toBe(0);
		expect(result.artifactId).toBe("powershell-test-artifact");
		expect(result.output).toContain("<redacted>");
		expect(result.output).not.toContain(secret);
		const artifact = await fs.readFile(artifactPath, "utf8");
		expect(artifact).toContain("<redacted>");
		expect(artifact).not.toContain(secret);
	}, 15_000);

	it("applies the caller environment overlay", async () => {
		const result = await executePowerShell("[Console]::Out.WriteLine($env:OMP_POWERSHELL_EXEC_TEST)", {
			executable: "pwsh",
			timeout: 10_000,
			env: { OMP_POWERSHELL_EXEC_TEST: "overlay ไทย" },
		});

		expect(result.exitCode).toBe(0);
		expect(result.output).toBe("overlay ไทย\n");
	}, 15_000);
});
