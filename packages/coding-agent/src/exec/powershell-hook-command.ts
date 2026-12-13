import { ptree } from "@oh-my-pi/pi-utils";
import { resolveWindowsPowerShell, type WindowsPowerShellEdition } from "@oh-my-pi/pi-utils/procmgr";
import { powerShellChildEnvironment, withPowerShellProcessDefaults } from "./exec";
import type { ExecResult } from "./exec";

const POWERSHELL_UTF8_SETUP = [
	"$OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
	"[Console]::InputEncoding = $OutputEncoding",
	"[Console]::OutputEncoding = $OutputEncoding",
].join(";");

function encodePowerShellCommand(command: string): string {
	return Buffer.from(`${POWERSHELL_UTF8_SETUP}\n${command}`, "utf16le").toString("base64");
}

const WIN32_COMMAND_LINE_CHARACTER_LIMIT = 32767;

function windowsArgumentCommandLineLength(argument: string): number {
	if (argument.length > 0 && !/[ \t"]/u.test(argument)) return argument.length;
	let length = 2;
	let backslashes = 0;
	for (let index = 0; index < argument.length; index++) {
		const character = argument[index];
		if (character === "\\") {
			backslashes++;
			continue;
		}
		length += character === '"' ? backslashes * 2 + 2 : backslashes + 1;
		backslashes = 0;
	}
	return length + backslashes * 2;
}

function windowsCommandLineLength(argv: readonly string[]): number {
	let length = 1;
	for (const [index, argument] of argv.entries()) {
		if (index > 0) length++;
		length += windowsArgumentCommandLineLength(argument);
	}
	return length;
}

function assertPowerShellEncodedCommandLength(
	executable: string,
	args: readonly string[],
	encodedCommand: string,
): void {
	const commandLineLength = windowsCommandLineLength([executable, ...args]);
	if (commandLineLength <= WIN32_COMMAND_LINE_CHARACTER_LIMIT) return;
	const encodedCommandLimit = Math.max(
		0,
		encodedCommand.length - (commandLineLength - WIN32_COMMAND_LINE_CHARACTER_LIMIT),
	);
	throw new Error(
		`PowerShell hook command is too large: the encoded command is ${encodedCommand.length} characters, but at most ${encodedCommandLimit} characters fit within the Win32 command-line limit of ${WIN32_COMMAND_LINE_CHARACTER_LIMIT} characters for this shell launch. Shorten the hook command.`,
	);
}

export async function execPowerShellHook(
	command: string,
	stdin: string,
	cwd: string,
	timeout?: number,
	signal?: AbortSignal,
	env: NodeJS.ProcessEnv = Bun.env,
	edition: WindowsPowerShellEdition = "auto",
): Promise<ExecResult> {
	if (process.platform !== "win32") {
		throw new Error(
			`PowerShell hook execution is supported only on Windows (current platform: ${process.platform}).`,
		);
	}

	const executable = resolveWindowsPowerShell(edition, env);
	if (!executable) {
		const required =
			edition === "7"
				? "PowerShell 7 (pwsh)"
				: edition === "5.1"
					? "Windows PowerShell 5.1 (powershell.exe)"
					: "pwsh or powershell.exe";
		throw new Error(`PowerShell hook execution requires ${required}`);
	}

	const encodedCommand = encodePowerShellCommand(command);
	const args = withPowerShellProcessDefaults(["-OutputFormat", "Text", "-EncodedCommand", encodedCommand], env);
	assertPowerShellEncodedCommandLength(executable, args, encodedCommand);
	const result = await ptree.exec([executable, ...args], {
		cwd,
		env: powerShellChildEnvironment(executable, env),
		input: stdin.length === 0 ? undefined : stdin,
		signal,
		timeout,
		allowNonZero: true,
		allowAbort: true,
		stderr: "full",
	});

	const killed = Boolean(result.exitError?.aborted);
	return {
		stdout: result.stdout,
		stderr: result.stderr,
		code: killed ? -1 : (result.exitCode ?? -1),
		killed,
	};
}
