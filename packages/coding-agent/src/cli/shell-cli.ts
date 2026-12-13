/**
 * Shell CLI command handlers.
 *
 * Handles `omp shell` subcommand for the embedded bash console and native interactive shells.
 */
import * as path from "node:path";
import { createInterface } from "node:readline/promises";
import { Shell } from "@oh-my-pi/pi-natives";
import { APP_NAME, getProjectDir } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { isPowerShell } from "@oh-my-pi/pi-utils/procmgr";
import { Settings } from "../config/settings";
import { buildMinimizerOptions } from "../exec/bash-executor";
import { powerShellChildEnvironment, respectsPowerShellExecutionPolicy } from "../exec/exec";
import { cfgShellBackendSelection, cfgShellMinimizer, type ShellDefaultBackend } from "../exec/settings";
import { resolveShellBackend } from "../exec/shell-backend";
import { getOrCreateSnapshot } from "../utils/shell-snapshot";

export interface ShellCommandArgs {
	cwd?: string;
	timeoutMs?: number;
	noSnapshot?: boolean;
	backend?: ShellDefaultBackend;
}

export function powerShellInteractiveArgs(env: Record<string, string | undefined> = Bun.env): string[] {
	const args = ["-NoLogo"];
	if (env.PI_BASH_NO_LOGIN || env.CLAUDE_BASH_NO_LOGIN) args.push("-NoProfile");
	if (!respectsPowerShellExecutionPolicy(env)) args.push("-ExecutionPolicy", "Bypass");
	return args;
}

async function runInheritedShell(
	application: string,
	args: string[],
	cwd: string,
	env?: Record<string, string>,
): Promise<void> {
	const ignoreSigint = () => {};
	process.on("SIGINT", ignoreSigint);
	try {
		const child = Bun.spawn([application, ...args], {
			cwd,
			stdin: "inherit",
			stdout: "inherit",
			stderr: "inherit",
			env: powerShellChildEnvironment(application, env ?? Bun.env),
		});
		process.exitCode = await child.exited;
	} finally {
		process.off("SIGINT", ignoreSigint);
	}
}

async function runConfiguredShell(settings: Settings, shellPath: string, cwd: string): Promise<void> {
	const { env: shellEnv } = settings.getShellConfig();
	const args = isPowerShell(shellPath) ? powerShellInteractiveArgs(shellEnv) : [];
	await runInheritedShell(shellPath, args, cwd, shellEnv);
}

async function runBashShellCommand(cmd: ShellCommandArgs, cwd: string, settings: Settings): Promise<void> {
	const { shell, env: shellEnv } = settings.getShellConfig();
	const snapshotPath = cmd.noSnapshot || !shell.includes("bash") ? null : await getOrCreateSnapshot(shell, shellEnv);
	const minimizer = buildMinimizerOptions(cfgShellMinimizer.get(settings));
	const shellSession = new Shell({ sessionEnv: shellEnv, snapshotPath: snapshotPath ?? undefined, minimizer });

	let active = false;
	let lastChar: string | null = null;

	const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
	const prompt = chalk.cyan(`${APP_NAME} shell> `);

	const printHelp = () => {
		process.stdout.write(
			`${chalk.bold("Shell Console Commands")}

` +
				`${chalk.bold("Special Commands:")}
  .help           Show this help
  .exit, exit     Exit the console

` +
				`${chalk.bold("Options:")}
  --cwd, -C <path>     Set working directory for commands
  --timeout, -t <ms>   Timeout per command in milliseconds
  --no-snapshot        Skip sourcing snapshot from user shell

` +
				`${chalk.bold("Notes:")}
  Runs in a persistent embedded bash session.
  Variables and functions defined in one command persist for the next.

`,
		);
	};

	const interruptHandler = () => {
		if (active) {
			void shellSession.abort();
			return;
		}
		rl.close();
		process.exit(0);
	};

	process.on("SIGINT", interruptHandler);
	process.stdout.write(chalk.dim("Type .help for commands.\n"));

	try {
		while (true) {
			const line = (await rl.question(prompt)).trim();
			if (!line) {
				continue;
			}
			if (line === ".help") {
				printHelp();
				continue;
			}
			if (line === ".exit" || line === "exit" || line === "quit") {
				break;
			}

			active = true;
			lastChar = null;
			try {
				const result = await shellSession.run(
					{
						command: line,
						cwd,
						timeoutMs: cmd.timeoutMs,
					},
					(err, chunk) => {
						if (err) {
							process.stderr.write(`${err.message}\n`);
							return;
						}
						if (chunk.length > 0) {
							lastChar = chunk[chunk.length - 1] ?? null;
						}
						process.stdout.write(chunk);
					},
				);

				if (lastChar && lastChar !== "\n") {
					process.stdout.write("\n");
				}

				if (result.timedOut) {
					process.stderr.write(chalk.yellow("Command timed out.\n"));
				} else if (result.cancelled) {
					process.stderr.write(chalk.yellow("Command cancelled.\n"));
				} else if (result.exitCode !== 0 && result.exitCode !== undefined) {
					process.stderr.write(chalk.yellow(`Exit code: ${result.exitCode}\n`));
				}
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				process.stderr.write(chalk.red(`Error: ${message}\n`));
			} finally {
				active = false;
			}
		}
	} finally {
		process.off("SIGINT", interruptHandler);
		rl.close();
	}
}

export async function runShellCommand(cmd: ShellCommandArgs): Promise<void> {
	if (!process.stdin.isTTY) {
		process.stderr.write("Error: shell console requires an interactive TTY.\n");
		process.exit(1);
	}

	const cwd = cmd.cwd ? path.resolve(cmd.cwd) : getProjectDir();
	const settings = await Settings.init({ cwd });
	const selection = cfgShellBackendSelection.get(settings);
	const resolution = resolveShellBackend(cmd.backend ? { ...selection, default: cmd.backend } : selection);
	if (resolution.status === "unavailable") throw new Error(resolution.message);

	if (resolution.backend === "powershell") {
		await runInheritedShell(resolution.shellPath, powerShellInteractiveArgs(), cwd);
		return;
	}
	if (resolution.backend === "configured") {
		await runConfiguredShell(settings, resolution.shellPath, cwd);
		return;
	}
	await runBashShellCommand(cmd, cwd, settings);
}
