/**
 * Shared command execution utilities for hooks and custom tools.
 */
import * as path from "node:path";
import { ptree } from "@oh-my-pi/pi-utils";
import { isPowerShell } from "@oh-my-pi/pi-utils/procmgr";

/**
 * Options for executing shell commands.
 */
export interface ExecOptions {
	/** AbortSignal to cancel the command */
	signal?: AbortSignal;
	/** Timeout in milliseconds */
	timeout?: number;
	/** Working directory */
	cwd?: string;
	/** Environment for this child process. */
	env?: NodeJS.ProcessEnv;
}

/**
 * Result of executing a shell command.
 */
export interface ExecResult {
	stdout: string;
	stderr: string;
	/** Process exit code; `-1` when execution was aborted or no exit code was available. */
	code: number;
	/** True when the process was killed by `timeout` or `signal`. */
	killed: boolean;
}

export const POWERSHELL_RESPECT_EXECUTION_POLICY = "OMP_POWERSHELL_RESPECT_EXECUTION_POLICY";

export type PowerShellEnvironment = Readonly<Record<string, string | undefined>>;

export function powerShellEnvironmentValue(env: PowerShellEnvironment, name: string): string | undefined {
	const folded = name.toUpperCase();
	for (const [key, value] of Object.entries(env)) {
		if (key.toUpperCase() === folded) return value;
	}
	return undefined;
}

export function respectsPowerShellExecutionPolicy(env: PowerShellEnvironment): boolean {
	return powerShellEnvironmentValue(env, POWERSHELL_RESPECT_EXECUTION_POLICY) === "1";
}

/** Let Windows PowerShell reconstruct its own defaults when launched through an intermediate host. */
export function powerShellChildEnvironment<T extends string | undefined>(
	executable: string,
	env: Record<string, T>,
): Record<string, T> {
	const command = path.win32.basename(executable).toLowerCase();
	if (process.platform !== "win32" || (command !== "powershell.exe" && command !== "powershell")) return env;
	const key = Object.keys(env).find(name => name.toLowerCase() === "psmodulepath");
	if (!key || env[key] !== powerShellEnvironmentValue(Bun.env, "PSModulePath")) return env;
	const child = { ...env };
	delete child[key];
	return child;
}

function isPowerShellDash(character: string | undefined): boolean {
	return character === "-" || character === "\u2013" || character === "\u2014" || character === "\u2015";
}

function powerShellHostSwitchKey(argument: string): string | undefined {
	const trimmed = argument.trim();
	const first = trimmed[0];
	if (!isPowerShellDash(first) && first !== "/") return undefined;
	let key = trimmed.slice(1);
	if (isPowerShellDash(first) && key[0] === first) key = key.slice(1);
	return key.toLowerCase();
}

interface PowerShellHostParameter {
	readonly name: string;
	readonly minimum: number;
	readonly aliases?: readonly string[];
}

function matchesPowerShellHostParameter(key: string, parameter: PowerShellHostParameter): boolean {
	return (
		(key.length >= parameter.minimum && parameter.name.startsWith(key)) || parameter.aliases?.includes(key) === true
	);
}

const POWERSHELL_EXECUTION_POLICY_PARAMETER: PowerShellHostParameter = {
	name: "executionpolicy",
	minimum: 2,
	aliases: ["ep"],
};

const POWERSHELL_COMMAND_PARAMETERS: readonly PowerShellHostParameter[] = [
	{ name: "command", minimum: 1 },
	{ name: "encodedcommand", minimum: 1 },
	{ name: "file", minimum: 1 },
	{ name: "commandwithargs", minimum: 15, aliases: ["cwa"] },
];

const POWERSHELL_HOST_VALUE_PARAMETERS: readonly PowerShellHostParameter[] = [
	{ name: "configurationname", minimum: 6 },
	{ name: "configurationfile", minimum: 17 },
	{ name: "custompipename", minimum: 3 },
	{ name: "inputformat", minimum: 3, aliases: ["if"] },
	{ name: "outputformat", minimum: 1, aliases: ["of"] },
	{ name: "psconsolefile", minimum: 2 },
	{ name: "settingsfile", minimum: 8 },
	{ name: "windowstyle", minimum: 1 },
	{ name: "workingdirectory", minimum: 2, aliases: ["wd"] },
];

const POWERSHELL_HOST_SWITCH_PARAMETERS: readonly PowerShellHostParameter[] = [
	{ name: "interactive", minimum: 1 },
	{ name: "login", minimum: 1 },
	{ name: "mta", minimum: 1 },
	{ name: "sta", minimum: 1 },
	{ name: "noexit", minimum: 3 },
	{ name: "nologo", minimum: 3 },
	{ name: "noninteractive", minimum: 4 },
	{ name: "noprofile", minimum: 3 },
	{ name: "noprofileloadtime", minimum: 17 },
	{ name: "removeworkingdirectorytrailingcharacter", minimum: 39 },
	{ name: "servermode", minimum: 6 },
	{ name: "socketservermode", minimum: 7 },
	{ name: "sshservermode", minimum: 4 },
];

function isPowerShellTerminalHostParameter(key: string): boolean {
	return (
		key === "?" ||
		matchesPowerShellHostParameter(key, { name: "help", minimum: 1 }) ||
		matchesPowerShellHostParameter(key, { name: "version", minimum: 1 })
	);
}

export function hasExplicitPowerShellExecutionPolicy(args: readonly string[]): boolean {
	for (let index = 0; index < args.length; index++) {
		const key = powerShellHostSwitchKey(args[index]!);
		if (key === undefined) return false;
		if (matchesPowerShellHostParameter(key, POWERSHELL_EXECUTION_POLICY_PARAMETER)) return true;
		if (
			POWERSHELL_COMMAND_PARAMETERS.some(parameter => matchesPowerShellHostParameter(key, parameter)) ||
			isPowerShellTerminalHostParameter(key)
		) {
			return false;
		}
		if (POWERSHELL_HOST_VALUE_PARAMETERS.some(parameter => matchesPowerShellHostParameter(key, parameter))) {
			index++;
			continue;
		}
		if (POWERSHELL_HOST_SWITCH_PARAMETERS.some(parameter => matchesPowerShellHostParameter(key, parameter))) {
			continue;
		}
		return false;
	}
	return false;
}

export function withPowerShellProcessDefaults(args: readonly string[], env: PowerShellEnvironment): string[] {
	const prefix = ["-NoProfile", "-NonInteractive"];
	if (!respectsPowerShellExecutionPolicy(env) && !hasExplicitPowerShellExecutionPolicy(args)) {
		prefix.push("-ExecutionPolicy", "Bypass");
	}
	return [...prefix, ...args];
}

/**
 * Execute a shell command and return stdout/stderr/code.
 * Supports timeout and abort signal.
 */
export async function execCommand(
	command: string,
	args: string[],
	cwd: string,
	options?: ExecOptions,
): Promise<ExecResult> {
	const env = options?.env ?? Bun.env;
	const nativePowerShell = process.platform === "win32" && isPowerShell(command);
	const argv = [command, ...(nativePowerShell ? withPowerShellProcessDefaults(args, env) : args)];
	const result = await ptree.exec(argv, {
		cwd,
		env: nativePowerShell ? powerShellChildEnvironment(command, env) : options?.env,
		signal: options?.signal,
		timeout: options?.timeout,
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
