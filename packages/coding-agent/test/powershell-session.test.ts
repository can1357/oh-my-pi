import { beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	cfgShellPowerShellAllowedDirectories,
	cfgShellPowerShellMaintainProjectWorkingDirectory,
} from "@oh-my-pi/pi-coding-agent/exec/settings";
import { PowerShellSessionState } from "@oh-my-pi/pi-coding-agent/session/powershell-runner";
import { loadHooks } from "@oh-my-pi/pi-coding-agent/extensibility/hooks/loader";
import { cfgPowerShellEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { useSettingsSandbox, writeYaml, type SettingsSandbox } from "./helpers/tcodingagen35-settings";

function psSingleQuoted(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

async function expectSameDirectory(actual: string | undefined, expected: string): Promise<void> {
	expect(actual).toBeDefined();
	const [actualRealPath, expectedRealPath] = await Promise.all([fs.realpath(actual!), fs.realpath(expected)]);
	expect(path.resolve(actualRealPath).toLowerCase()).toBe(path.resolve(expectedRealPath).toLowerCase());
}

async function createState(
	box: SettingsSandbox,
	allowedDirectories: string[],
	options: { maintainProjectWorkingDirectory?: boolean } = {},
) {
	await writeYaml(box.configPath, {
		shell: {
			powerShell: {
				allowedDirectories,
				...(options.maintainProjectWorkingDirectory === undefined
					? {}
					: { maintainProjectWorkingDirectory: options.maintainProjectWorkingDirectory }),
			},
		},
	});
	const settings = await Settings.loadIsolated({ cwd: box.cwd, agentDir: box.agentDir });
	const state = new PowerShellSessionState({
		cwd: box.cwd,
		approvedRoots: () => [box.cwd],
		settings,
	});
	return { settings, state };
}

async function expectNextCallStartsIn(state: PowerShellSessionState, expected: string): Promise<void> {
	const probe = await state.execute("[Console]::Out.WriteLine((Get-Location).Path)", { timeoutMs: 10_000 });
	expect(probe.exitCode).toBe(0);
	await expectSameDirectory(probe.output.trim(), expected);
}

function clearClaudeMaintainProjectWorkingDirectory(): void {
	delete Bun.env.CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR;
	delete process.env.CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR;
}

function setClaudeMaintainProjectWorkingDirectory(): void {
	Bun.env.CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR = "1";
	process.env.CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR = "1";
}

describe.skipIf(process.platform !== "win32")("PowerShell session cwd containment", () => {
	const box = useSettingsSandbox();
	beforeEach(clearClaudeMaintainProjectWorkingDirectory);

	it.each([
		{ outcome: "successful", commandTail: "", expectZeroExit: true },
		{ outcome: "failing", commandTail: "\nthrow 'command failed'", expectZeroExit: false },
	])(
		"resets an unauthorized final cwd to the project root after a $outcome command, not to the previous allowed cwd",
		async ({ commandTail, expectZeroExit }) => {
			const allowed = box.path("allowed");
			const outside = box.path("outside");
			await Promise.all([fs.mkdir(allowed, { recursive: true }), fs.mkdir(outside, { recursive: true })]);
			const { state } = await createState(box, [allowed]);
			try {
				const moved = await state.execute(`Set-Location ${psSingleQuoted(allowed)}`, { timeoutMs: 10_000 });
				expect(moved.exitCode).toBe(0);
				await expectSameDirectory(state.cwd, allowed);

				const escaped = await state.execute(`Set-Location ${psSingleQuoted(outside)}${commandTail}`, {
					timeoutMs: 10_000,
				});
				if (expectZeroExit) expect(escaped.exitCode).toBe(0);
				else expect(escaped.exitCode).not.toBe(0);
				expect(escaped.movedCwd).toBe(true);
				expect(escaped.workingDir).toBeUndefined();
				await expectSameDirectory(escaped.cwdResetTo, box.cwd);
				await expectSameDirectory(state.cwd, box.cwd);
				await expectNextCallStartsIn(state, box.cwd);
			} finally {
				await state.dispose();
			}
		},
		20_000,
	);

	it("keeps the previous valid cwd when an approved move does not complete successfully", async () => {
		const firstAllowed = box.path("allowed-first");
		const secondAllowed = box.path("allowed-second");
		await Promise.all([fs.mkdir(firstAllowed, { recursive: true }), fs.mkdir(secondAllowed, { recursive: true })]);
		const { state } = await createState(box, [firstAllowed, secondAllowed]);
		try {
			const moved = await state.execute(`Set-Location ${psSingleQuoted(firstAllowed)}`, { timeoutMs: 10_000 });
			expect(moved.exitCode).toBe(0);
			await expectSameDirectory(state.cwd, firstAllowed);

			const failed = await state.execute(`Set-Location ${psSingleQuoted(secondAllowed)}\nthrow 'command failed'`, {
				timeoutMs: 10_000,
			});
			expect(failed.exitCode).not.toBe(0);
			expect(failed.movedCwd).toBe(true);
			expect(failed.workingDir).toBeUndefined();
			await expectSameDirectory(failed.cwdResetTo, firstAllowed);
			await expectSameDirectory(state.cwd, firstAllowed);
			await expectNextCallStartsIn(state, firstAllowed);
		} finally {
			await state.dispose();
		}
	}, 20_000);

	it("does not persist an approved cwd when the final native command fails", async () => {
		const child = box.path("child");
		await fs.mkdir(child, { recursive: true });
		const { state } = await createState(box, [child]);
		try {
			const failed = await state.execute(`Set-Location ${psSingleQuoted(child)}; cmd.exe /d /c exit 7`, {
				timeoutMs: 10_000,
			});
			expect(failed.exitCode).toBe(7);
			expect(failed.control?.lastExitCode).toBe(7);
			expect(failed.control?.success).toBe(false);
			expect(failed.movedCwd).toBe(true);
			expect(failed.workingDir).toBeUndefined();
			await expectSameDirectory(failed.cwdResetTo, box.cwd);
			await expectSameDirectory(state.cwd, box.cwd);
			await expectNextCallStartsIn(state, box.cwd);
		} finally {
			await state.dispose();
		}
	}, 20_000);

	it("honors an explicit exit zero after a native failure and preserves the approved cwd", async () => {
		const child = box.path("child");
		await fs.mkdir(child, { recursive: true });
		const { state } = await createState(box, [child]);
		try {
			const result = await state.execute(`Set-Location ${psSingleQuoted(child)}; cmd.exe /d /c exit 7; exit 0`, {
				timeoutMs: 10_000,
			});
			expect(result.exitCode).toBe(0);
			await expectNextCallStartsIn(state, child);
		} finally {
			await state.dispose();
		}
	}, 20_000);

	it("resets a non-filesystem final location to the project root", async () => {
		const allowed = box.path("allowed");
		await fs.mkdir(allowed, { recursive: true });
		const { state } = await createState(box, [allowed]);
		try {
			const moved = await state.execute(`Set-Location ${psSingleQuoted(allowed)}`, { timeoutMs: 10_000 });
			expect(moved.exitCode).toBe(0);
			await expectSameDirectory(state.cwd, allowed);

			const escaped = await state.execute("Set-Location HKCU:\\", { timeoutMs: 10_000 });
			expect(escaped.exitCode).toBe(0);
			expect(escaped.movedCwd).toBe(true);
			expect(escaped.workingDir).toBeUndefined();
			await expectSameDirectory(escaped.cwdResetTo, box.cwd);
			await expectSameDirectory(state.cwd, box.cwd);
			await expectNextCallStartsIn(state, box.cwd);
		} finally {
			await state.dispose();
		}
	}, 20_000);

	it("revalidates the current cwd when an operator approved directory is revoked", async () => {
		const allowed = box.path("allowed");
		await fs.mkdir(allowed, { recursive: true });
		const { settings, state } = await createState(box, [allowed]);
		try {
			const moved = await state.execute(`Set-Location ${psSingleQuoted(allowed)}`, { timeoutMs: 10_000 });
			expect(moved.exitCode).toBe(0);
			await expectSameDirectory(state.cwd, allowed);

			cfgShellPowerShellAllowedDirectories.override(settings, []);
			const revoked = await state.execute("[Console]::Out.WriteLine('still runs')", { timeoutMs: 10_000 });
			expect(revoked.exitCode).toBe(0);
			await expectSameDirectory(revoked.cwdResetTo, box.cwd);
			await expectSameDirectory(state.cwd, box.cwd);
			await expectNextCallStartsIn(state, box.cwd);
		} finally {
			await state.dispose();
		}
	}, 20_000);
});

describe.skipIf(process.platform !== "win32")("PowerShell maintain project working directory", () => {
	const box = useSettingsSandbox();
	beforeEach(clearClaudeMaintainProjectWorkingDirectory);

	it("does not persist approved foreground cwd changes but keeps committed environment", async () => {
		const allowed = box.path("allowed");
		await fs.mkdir(allowed, { recursive: true });
		const variable = `OMP_PS_MAINTAIN_${crypto.randomUUID().replaceAll("-", "").toUpperCase()}`;
		const value = "kept across calls";
		const { state } = await createState(box, [allowed], { maintainProjectWorkingDirectory: true });
		try {
			const moved = await state.execute(
				[
					`Set-OmpEnvironment -Name ${psSingleQuoted(variable)} -Value ${psSingleQuoted(value)}`,
					`Set-Location ${psSingleQuoted(allowed)}`,
				].join("\n"),
				{ timeoutMs: 10_000 },
			);
			expect(moved.exitCode).toBe(0);
			expect(moved.movedCwd).toBe(true);
			expect(moved.workingDir).toBeUndefined();
			await expectSameDirectory(moved.cwdResetTo, box.cwd);
			await expectSameDirectory(state.cwd, box.cwd);

			const probe = await state.execute(
				["[Console]::Out.WriteLine((Get-Location).Path)", `[Console]::Out.Write($env:${variable})`].join("\n"),
				{ timeoutMs: 10_000 },
			);
			expect(probe.exitCode).toBe(0);
			const lines = probe.output.trimEnd().split(/\r?\n/);
			expect(lines).toHaveLength(2);
			await expectSameDirectory(lines[0], box.cwd);
			expect(lines[1]).toBe(value);
		} finally {
			await state.dispose();
		}
	}, 20_000);

	it("reports unauthorized cwd resets while maintaining the project working directory", async () => {
		const outside = box.path("outside");
		await fs.mkdir(outside, { recursive: true });
		const { state } = await createState(box, [], { maintainProjectWorkingDirectory: true });
		try {
			const escaped = await state.execute(`Set-Location ${psSingleQuoted(outside)}`, { timeoutMs: 10_000 });
			expect(escaped.exitCode).toBe(0);
			expect(escaped.movedCwd).toBe(true);
			expect(escaped.workingDir).toBeUndefined();
			await expectSameDirectory(escaped.cwdResetTo, box.cwd);
			await expectSameDirectory(state.cwd, box.cwd);
			await expectNextCallStartsIn(state, box.cwd);
		} finally {
			await state.dispose();
		}
	}, 20_000);

	it("uses the Claude migration alias when the setting is not configured", async () => {
		setClaudeMaintainProjectWorkingDirectory();
		const allowed = box.path("allowed");
		await fs.mkdir(allowed, { recursive: true });
		const { state } = await createState(box, [allowed]);
		try {
			const moved = await state.execute(`Set-Location ${psSingleQuoted(allowed)}`, { timeoutMs: 10_000 });
			expect(moved.exitCode).toBe(0);
			expect(moved.workingDir).toBeUndefined();
			await expectSameDirectory(moved.cwdResetTo, box.cwd);
			await expectSameDirectory(state.cwd, box.cwd);
			await expectNextCallStartsIn(state, box.cwd);
		} finally {
			await state.dispose();
		}
	}, 20_000);

	it("keeps approved cwd persistence when explicit false overrides the Claude migration alias", async () => {
		setClaudeMaintainProjectWorkingDirectory();
		const allowed = box.path("allowed");
		await fs.mkdir(allowed, { recursive: true });
		const { state } = await createState(box, [allowed], { maintainProjectWorkingDirectory: false });
		try {
			const moved = await state.execute(`Set-Location ${psSingleQuoted(allowed)}`, { timeoutMs: 10_000 });
			expect(moved.exitCode).toBe(0);
			expect(moved.movedCwd).toBe(true);
			await expectSameDirectory(moved.workingDir, allowed);
			expect(moved.cwdResetTo).toBeUndefined();
			await expectSameDirectory(state.cwd, allowed);
			await expectNextCallStartsIn(state, allowed);
		} finally {
			await state.dispose();
		}
	}, 20_000);

	it("starts the next foreground call at the project root when enabled after a cwd persisted", async () => {
		const allowed = box.path("allowed");
		await fs.mkdir(allowed, { recursive: true });
		const { settings, state } = await createState(box, [allowed]);
		try {
			const moved = await state.execute(`Set-Location ${psSingleQuoted(allowed)}`, { timeoutMs: 10_000 });
			expect(moved.exitCode).toBe(0);
			await expectSameDirectory(state.cwd, allowed);

			cfgShellPowerShellMaintainProjectWorkingDirectory.override(settings, true);
			const probe = await state.execute("[Console]::Out.WriteLine((Get-Location).Path)", {
				timeoutMs: 10_000,
			});
			expect(probe.exitCode).toBe(0);
			await expectSameDirectory(probe.output.trim(), box.cwd);
			await expectSameDirectory(probe.cwdResetTo, box.cwd);
			await expectSameDirectory(state.cwd, box.cwd);
		} finally {
			await state.dispose();
		}
	}, 20_000);
});

describe.skipIf(process.platform !== "win32")("PowerShell session-start environment", () => {
	const box = useSettingsSandbox();

	it("initializes the first command from session_start JSONL without deadlocking a hook command", async () => {
		const variable = `OMP_PS_SESSION_START_${crypto.randomUUID().replaceAll("-", "").toUpperCase()}`;
		const value = "from session start";
		const committedValue = "committed in hook command";
		const appendedVariable = `OMP_PS_SESSION_START_APPENDED_${crypto.randomUUID().replaceAll("-", "").toUpperCase()}`;
		const appendedValue = "appended after hook command";
		const initialRecord = `${JSON.stringify({ v: 1, op: "set", name: variable, value })}\n`;
		const appendedRecord = `${JSON.stringify({ v: 1, op: "set", name: appendedVariable, value: appendedValue })}\n`;
		const { settings, state } = await createState(box, []);
		cfgPowerShellEnabled.override(settings, true);
		let environmentFile: string | undefined;
		let emitCalls = 0;
		let hookOutput: string | undefined;
		try {
			await state.emitSessionStart(async event => {
				emitCalls++;
				environmentFile = event.powerShellEnvironmentFile;
				expect(environmentFile).toBeDefined();
				await Bun.write(environmentFile!, initialRecord);
				const inHook = await state.execute(
					[
						`[Console]::Out.Write($env:${variable})`,
						`Set-OmpEnvironment -Name ${psSingleQuoted(variable)} -Value ${psSingleQuoted(committedValue)}`,
					].join("\n"),
					{ timeoutMs: 10_000 },
				);
				expect(inHook.exitCode).toBe(0);
				hookOutput = inHook.output;
				await fs.appendFile(environmentFile!, appendedRecord);
			});

			expect(emitCalls).toBe(1);
			expect(hookOutput).toBe(value);
			expect(process.env[variable]).toBeUndefined();
			expect(process.env[appendedVariable]).toBeUndefined();
			expect(await Bun.file(environmentFile!).exists()).toBe(false);

			const afterStart = await state.execute(
				[
					`[Console]::Out.Write($env:${variable})`,
					"[Console]::Out.Write('|')",
					`[Console]::Out.Write($env:${appendedVariable})`,
				].join("\n"),
				{ timeoutMs: 10_000 },
			);
			expect(afterStart.exitCode).toBe(0);
			expect(afterStart.output).toBe(`${committedValue}|${appendedValue}`);
		} finally {
			await state.dispose();
		}
	}, 20_000);

	it("imports literal Claude environment values once and gives OMP startup records precedence", async () => {
		const legacy = box.path("claude-env.txt");
		await Bun.write(legacy, "export OMP_LEGACY_KEEP='เริ่มต้น'\nOMP_LEGACY_OVERRIDE=claude\n");
		const script = `
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { PowerShellSessionState } from "@oh-my-pi/pi-coding-agent/session/powershell-runner";
const state = new PowerShellSessionState({
  cwd: ${JSON.stringify(box.cwd)},
  approvedRoots: () => [${JSON.stringify(box.cwd)}],
  settings: Settings.isolated({ "powershell.enabled": true }),
});
try {
  await state.emitSessionStart(async event => {
    if (!event.powerShellEnvironmentFile) throw new Error("Missing OMP startup file");
    await Bun.write(event.powerShellEnvironmentFile, JSON.stringify({ v: 1, op: "set", name: "OMP_LEGACY_OVERRIDE", value: "omp" }) + "\\n");
  });
  const command = '[Console]::WriteLine($env:OMP_LEGACY_KEEP + ":" + $env:OMP_LEGACY_OVERRIDE)';
  const first = await state.execute(command, { timeoutMs: 10000 });
  await Bun.write(${JSON.stringify(legacy)}, "OMP_LEGACY_KEEP=edited\\n");
  const second = await state.execute(command, { timeoutMs: 10000 });
  if (first.exitCode !== 0 || second.exitCode !== 0) throw new Error("PowerShell probe failed");
  process.stdout.write(JSON.stringify([first.output.trim(), second.output.trim()]));
} finally {
  await state.dispose();
}`;
		const child = Bun.spawn([process.execPath, "-e", script], {
			cwd: import.meta.dir,
			env: { ...process.env, CLAUDE_ENV_FILE: legacy },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeout: 25_000,
		});
		const [exitCode, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(exitCode, stderr).toBe(0);
		expect(JSON.parse(stdout)).toEqual(["เริ่มต้น:omp", "เริ่มต้น:omp"]);
	}, 30_000);

	it("passes OMP_ENV_FILE to hook subprocesses only during session_start", async () => {
		const { settings, state } = await createState(box, []);
		cfgPowerShellEnabled.override(settings, true);
		const observedPath = box.path("omp-env-file-observed.txt");
		const childPath = box.path("omp-env-file-child.ts");
		const hookPath = box.path("omp-env-file-hook.ts");
		await Bun.write(
			childPath,
			`import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(observedPath)}, process.env.OMP_ENV_FILE ?? "");\n`,
		);
		await Bun.write(
			hookPath,
			`export default function hook(pi) {
	pi.on("session_start", async () => {
		await pi.exec(process.execPath, [${JSON.stringify(childPath)}]);
	});
}
`,
		);
		const { hooks, errors } = await loadHooks([hookPath], box.cwd);
		expect(errors).toEqual([]);
		const handler = hooks[0]?.handlers.get("session_start")?.[0];
		if (!handler) throw new Error("session_start hook handler was not registered");

		let environmentFile: string | undefined;
		try {
			await state.emitSessionStart(async event => {
				environmentFile = event.powerShellEnvironmentFile;
				await handler(event);
			});
			if (!environmentFile) throw new Error("session_start did not provide an environment file");
			expect(await Bun.file(observedPath).text()).toBe(environmentFile);

			await handler({ type: "session_start" });
			expect(await Bun.file(observedPath).text()).toBe("");
		} finally {
			await state.dispose();
		}
	}, 20_000);
});
