import { describe, expect, it } from "bun:test";
import { YAML } from "bun";
import * as path from "node:path";
import { PtySession } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { resolveWindowsPowerShell } from "@oh-my-pi/pi-utils/procmgr";
import { powerShellInteractiveArgs } from "../src/cli/shell-cli";

const cliEntry = path.join(import.meta.dir, "..", "src", "cli.ts");
const ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

interface ShellPtyOutcome {
	exitCode: number | undefined;
	timedOut: boolean;
	output: string;
}

function terminalText(output: string): string {
	return output.replace(ANSI_RE, "").replaceAll("\r\n", "\n").replaceAll("\r", "");
}

async function waitForOutput(
	output: () => string,
	predicate: (output: string) => boolean,
	label: string,
	timeoutMs = 10_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate(terminalText(output()))) {
		if (Date.now() > deadline) {
			throw new Error(`Timed out waiting for ${label}; output:\n${terminalText(output())}`);
		}
		await Bun.sleep(25);
	}
}

function ptyEnv(agentDir: string, overrides: Record<string, string> = {}): Record<string, string> {
	return {
		NO_COLOR: "1",
		TERM: "xterm-256color",
		PI_TEST_RUNTIME: "1",
		OMP_SKIP_SETUP: "1",
		PI_CODING_AGENT_DIR: agentDir,
		OMP_PROFILE: "",
		PI_PROFILE: "",
		PI_BASH_NO_LOGIN: "1",
		CLAUDE_BASH_NO_LOGIN: "",
		OMP_POWERSHELL_RESPECT_EXECUTION_POLICY: "",
		...overrides,
	};
}

async function runOmpShellPty(options: {
	cwd: string;
	agentDir: string;
	args?: string[];
	env?: Record<string, string>;
	ready: (output: string) => boolean;
	input: Array<string | { line: string; thenWaitFor: (output: string) => boolean }>;
}): Promise<ShellPtyOutcome> {
	const pty = new PtySession();
	let output = "";
	let callbackError: Error | undefined;
	const done = pty.startArgv(
		{
			application: process.execPath,
			args: [cliEntry, "shell", ...(options.args ?? [])],
			cwd: options.cwd,
			env: ptyEnv(options.agentDir, options.env),
			timeoutMs: 30_000,
			cols: 180,
			rows: 32,
		},
		(error, chunk) => {
			if (error) callbackError = error;
			output += chunk;
		},
	);
	try {
		await waitForOutput(
			() => output,
			text => options.ready(text),
			"the interactive shell prompt",
		);
		for (const step of options.input) {
			const line = typeof step === "string" ? step : step.line;
			pty.write(`${line}\r`);
			if (typeof step !== "string") {
				await waitForOutput(() => output, step.thenWaitFor, `output after input: ${line}`);
			}
		}
		const result = await done;
		if (callbackError) throw callbackError;
		return { exitCode: result.exitCode, timedOut: result.timedOut, output: terminalText(output) };
	} catch (error) {
		try {
			pty.kill();
		} catch {}
		await done.catch(() => {});
		throw error;
	}
}

function inheritedProcessEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) env[key] = value;
	}
	return env;
}

async function runOmpComposerPastePty(options: {
	cwd: string;
	agentDir: string;
	env?: Record<string, string>;
	paste: string;
	waitFor: (output: string) => boolean;
	label: string;
}): Promise<string> {
	const pty = new PtySession();
	let output = "";
	let callbackError: Error | undefined;
	const done = pty.startArgv(
		{
			application: process.execPath,
			args: [cliEntry, "--no-session", "--allow-home"],
			cwd: options.cwd,
			env: {
				...inheritedProcessEnv(),
				...ptyEnv(options.agentDir, options.env),
			},
			timeoutMs: 25_000,
			cols: 140,
			rows: 36,
		},
		(error, chunk) => {
			if (error) callbackError = error;
			output += chunk;
		},
	);
	try {
		await waitForOutput(
			() => output,
			text => text.includes("to change thinking effort"),
			"the interactive composer",
			15_000,
		);
		await Bun.sleep(700);
		const inputStart = output.length;
		pty.write(`\x1b[200~${options.paste}\x1b[201~`);
		await Bun.sleep(600);
		pty.write("\r");
		await waitForOutput(() => output.slice(inputStart), options.waitFor, options.label);
		if (callbackError) throw callbackError;
		return terminalText(output.slice(inputStart));
	} finally {
		try {
			pty.kill();
		} catch {}
		await done.catch(() => {});
	}
}

describe("interactive PowerShell arguments", () => {
	it("uses process-scoped bypass by default, honors the respect gate, and maps legacy no-login to no-profile", () => {
		expect(powerShellInteractiveArgs({})).toEqual(["-NoLogo", "-ExecutionPolicy", "Bypass"]);
		expect(powerShellInteractiveArgs({ PI_BASH_NO_LOGIN: "1" })).toEqual([
			"-NoLogo",
			"-NoProfile",
			"-ExecutionPolicy",
			"Bypass",
		]);
		expect(powerShellInteractiveArgs({ CLAUDE_BASH_NO_LOGIN: "1" })).toEqual([
			"-NoLogo",
			"-NoProfile",
			"-ExecutionPolicy",
			"Bypass",
		]);
		expect(powerShellInteractiveArgs({ OMP_POWERSHELL_RESPECT_EXECUTION_POLICY: "1" })).toEqual(["-NoLogo"]);
		expect(
			powerShellInteractiveArgs({ CLAUDE_BASH_NO_LOGIN: "1", OMP_POWERSHELL_RESPECT_EXECUTION_POLICY: "1" }),
		).toEqual(["-NoLogo", "-NoProfile"]);
	});
});

const powerShellEditions = [
	{ edition: "7" as const, major: 7, executable: resolveWindowsPowerShell("7") },
	{ edition: "5.1" as const, major: 5, executable: resolveWindowsPowerShell("5.1") },
];

for (const shell of powerShellEditions) {
	describe.skipIf(process.platform !== "win32" || shell.executable === undefined)(
		`omp shell PowerShell ${shell.edition}`,
		() => {
			it("runs the native interactive shell in the requested directory and propagates its exit status", async () => {
				await using tempDir = await TempDir.create("omp-shell-ps-");
				const cwd = tempDir.path();
				const agentDir = tempDir.join("agent");
				await Bun.write(
					path.join(agentDir, "config.yml"),
					YAML.stringify({ shell: { powerShell: { edition: shell.edition } } }),
				);
				const probe =
					'[Console]::Out.WriteLine("OMPPSTEST|major=$($PSVersionTable.PSVersion.Major)|cwd=$((Get-Location).ProviderPath)|policy=$(Get-ExecutionPolicy)")';

				const result = await runOmpShellPty({
					cwd,
					agentDir,
					ready: text => text.toLowerCase().includes(`ps ${cwd.toLowerCase()}>`),
					input: [probe, "exit 7"],
				});

				expect(result.timedOut).toBe(false);
				expect(result.exitCode).toBe(7);
				const expected = `OMPPSTEST|major=${shell.major}|cwd=${cwd}|policy=Bypass`;
				expect(result.output.toLowerCase()).toContain(expected.toLowerCase());
			}, 35_000);

			it("runs a composer ! command in the selected PowerShell edition and renders non-ASCII output", async () => {
				await using tempDir = await TempDir.create(`omp-cli-ps-${shell.edition.replace(".", "-")}-`);
				const cwd = tempDir.path();
				const agentDir = tempDir.join("agent");
				await Bun.write(
					path.join(agentDir, "config.yml"),
					YAML.stringify({
						powershell: { enabled: true },
						shell: { powerShell: { edition: shell.edition } },
					}),
				);
				const command =
					"! [Console]::WriteLine(('OMP-NATIVE-PROBE-' + [string][char]0x0E01 + $PSVersionTable.PSVersion.Major))";
				const marker = `OMP-NATIVE-PROBE-ก${shell.major}`;

				const output = await runOmpComposerPastePty({
					cwd,
					agentDir,
					env: {
						CLAUDE_CONFIG_DIR: tempDir.join("claude"),
						PI_NO_TITLE: "1",
					},
					paste: command,
					waitFor: text => text.includes(marker),
					label: `PowerShell ${shell.edition} ! command output`,
				});

				expect(output).toContain(marker);
			}, 35_000);
		},
	);
}

describe.skipIf(process.platform !== "win32")("omp shell backend routing on Windows", () => {
	it("keeps an explicit shellPath authoritative over the PowerShell auto backend", async () => {
		await using tempDir = await TempDir.create("omp-shell-configured-");
		const cwd = tempDir.path();
		const agentDir = tempDir.join("agent");
		const comspec = process.env.ComSpec ?? String.raw`C:\Windows\System32\cmd.exe`;
		await Bun.write(path.join(agentDir, "config.yml"), YAML.stringify({ shellPath: comspec }));

		const result = await runOmpShellPty({
			cwd,
			agentDir,
			ready: text => text.toLowerCase().includes(`${cwd.toLowerCase()}>`),
			input: ["echo OMPCONFIGURED_%CD%&exit 7"],
		});

		expect(result.timedOut).toBe(false);
		expect(result.exitCode).toBe(7);
		expect(result.output.toLowerCase()).toContain(`ompconfigured_${cwd}`.toLowerCase());
	}, 35_000);
});

describe("omp shell explicit bash backend", () => {
	it("keeps the persistent embedded bash console behind --backend bash", async () => {
		await using tempDir = await TempDir.create("omp-shell-bash-");
		const cwd = tempDir.path();
		const agentDir = tempDir.join("agent");

		const result = await runOmpShellPty({
			cwd,
			agentDir,
			args: ["--backend", "bash", "--no-snapshot"],
			ready: text => text.includes("omp shell>"),
			input: [
				{
					line: 'printf "BASHRESULT=%s\\n" $((40+2))',
					thenWaitFor: text => text.includes("BASHRESULT=42"),
				},
				"exit",
			],
		});

		expect(result.timedOut).toBe(false);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("BASHRESULT=42");
	}, 35_000);
});
