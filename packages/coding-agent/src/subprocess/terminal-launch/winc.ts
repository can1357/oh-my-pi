import type { Env } from "@oh-my-pi/pi-tui/driver/mux/detect";
import { launchError, runStep } from "./shared";
import type {
	SupportedMultiplexerCapabilities,
	TerminalLaunchBackend,
	TerminalLaunchProvider,
	TerminalLaunchRequest,
} from "./types";

const capabilities = {
	displayName: "Winc",
	supported: true,
	pane: {
		displayName: "pane",
		execution: ["direct"],
		target: false,
		focus: true,
		name: true,
	},
	window: {
		displayName: "tab",
		execution: ["direct"],
		target: false,
		focus: true,
		name: true,
	},
} as const satisfies SupportedMultiplexerCapabilities;

/**
 * Winc terminals that support external launches export both the Winc IPC address and
 * the path of a CLI accepting `--terminal-new`/`--terminal-split`. Older Winc terminals
 * set only `WINC_TERMINAL`, so `WINC_CLI` is the capability signal for auto-detection.
 */
export function isWincTerminal(env: Env): boolean {
	return Boolean(env.WINC_TERMINAL?.trim() && env.WINC_CLI?.trim());
}

/** Winc exports its executable path; otherwise the CLI is resolved from PATH. */
function resolveWincCli(environment: NodeJS.ProcessEnv): string {
	const override = environment.WINC_CLI?.trim();
	return override || "winc";
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

interface WincCommand {
	readonly unset: readonly string[];
	readonly set: readonly (readonly [name: string, value: string])[];
	readonly program: string;
	readonly args: readonly string[];
}

/**
 * Split an optional leading `env [-u NAME]... [NAME=VALUE]... <program>...` prefix
 * into Winc's structured `--unset`/`--set` options. The `env` utility is never run.
 */
function parseCommand(request: TerminalLaunchRequest): WincCommand {
	const command = request.command;
	if (command[0] !== "env") {
		return { unset: [], set: [], program: command[0]!, args: command.slice(1) };
	}
	const unset: string[] = [];
	const set: Array<[string, string]> = [];
	let index = 1;
	while (command[index] === "-u") {
		const name = command[index + 1];
		if (name === undefined || !ENV_NAME.test(name)) {
			throw launchError(request, "command", "Winc env prefix has an invalid -u variable name.");
		}
		unset.push(name);
		index += 2;
	}
	while (index < command.length) {
		const word = command[index]!;
		if (word.startsWith("-")) {
			throw launchError(request, "command", "Winc env prefix has an unsupported option.");
		}
		const equals = word.indexOf("=");
		if (equals === -1) break;
		const name = word.slice(0, equals);
		if (!ENV_NAME.test(name)) {
			throw launchError(request, "command", "Winc env prefix has an invalid variable assignment.");
		}
		set.push([name, word.slice(equals + 1)]);
		index++;
	}
	const program = command[index];
	if (program === undefined) {
		throw launchError(request, "command", "Winc env prefix has no program to run.");
	}
	return { unset, set, program, args: command.slice(index + 1) };
}

const launchWinc: TerminalLaunchBackend<"winc", typeof capabilities> = async (
	request,
	{ environment: env, runCli },
) => {
	if (!env.WINC_TERMINAL?.trim()) {
		throw launchError(request, "capability", "Winc launch requires an active Winc terminal.");
	}
	const cli = resolveWincCli(env);
	const { unset, set, program, args } = parseCommand(request);
	const argv = [cli, request.placement === "pane" ? "--terminal-split" : "--terminal-new", "--cwd", request.cwd];
	if (request.name !== undefined) argv.push("--name", request.name);
	if (request.focus === false) argv.push("--no-focus");
	for (const name of unset) argv.push("--unset", name);
	for (const [name, value] of set) argv.push("--set", `${name}=${value}`);
	argv.push("--", program, ...args);
	await runStep(request, request.placement === "pane" ? "terminal split" : "terminal new", argv, request.cwd, runCli);
	return { multiplexer: "winc", placement: request.placement };
};

export const wincLaunchProvider: TerminalLaunchProvider<"winc", typeof capabilities> = {
	capabilities,
	launch: launchWinc,
};
