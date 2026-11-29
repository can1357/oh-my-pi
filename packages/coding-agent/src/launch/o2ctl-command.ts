/** `o2ctl`: project service management from the embedded shell. */
import * as fs from "node:fs/promises";
import type { ShellCommandRequest, ShellCommandResult } from "@oh-my-pi/pi-natives";
import { isEnoent } from "@oh-my-pi/pi-utils";
import type { ToolSession } from "../tools";
import {
	adoptService,
	describeService,
	detachService,
	listServices,
	restartService,
	serviceLogTail,
	serviceStatus,
	serviceUnitLogPath,
	stopService,
} from "./services";

/** Name of the embedded shell's control command. */
export const O2CTL_COMMAND = "o2ctl";

const USAGE = `usage: o2ctl services add <name> <pid|%job>     adopt a running process without restarting it
       o2ctl services list (or ls)              list this project's services
       o2ctl services status <name>             show a service's state
       o2ctl services logs <name> [--lines N]   show recent output (default 100, max 1000 lines)
       o2ctl services restart <name>            restart a service with a saved launch command
       o2ctl services stop <name>               stop a service and its process tree
       o2ctl services detach <name>             unregister an adopted service without stopping it
`;

function usage(message: string): ShellCommandResult {
	return { stdout: "", stderr: `o2ctl: ${message}\n${USAGE}`, exitCode: 2 };
}

function help(): ShellCommandResult {
	return { stdout: USAGE, stderr: "", exitCode: 0 };
}

/** The pid `target` names: a decimal pid, or a job spec of the calling shell that runs a program. */
function targetPid(target: string, request: ShellCommandRequest): number {
	if (/^\d+$/.test(target)) return Number(target);
	if (target.startsWith("%")) {
		const pid = request.jobs?.[target];
		if (pid === undefined) throw new Error(`${target}: no job of this shell runs a program by that spec`);
		return pid;
	}
	throw new Error(`${target}: not a pid or a %job spec`);
}

/** Where an adopted service's output comes from, read back from its unit log link. */
async function adoptedOutput(logPath: string): Promise<string | undefined> {
	try {
		return await fs.readlink(logPath);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

/** Serve one `o2ctl` invocation of the embedded shell; failures reject with their reason. */
export async function runO2ctlCommand(
	session: ToolSession,
	request: ShellCommandRequest,
	signal?: AbortSignal,
): Promise<ShellCommandResult> {
	const [namespace, ...rest] = request.argv;
	switch (namespace) {
		case "services":
			return services(session, rest, request, signal);
		case "-h":
		case "--help":
		case "help":
			return help();
		case undefined:
			return usage("missing namespace");
		default:
			return usage(`unknown namespace \`${namespace}\` (only \`services\` exists)`);
	}
}

/** Dispatch a project-scoped service command. */
async function services(
	session: ToolSession,
	argv: readonly string[],
	request: ShellCommandRequest,
	signal: AbortSignal | undefined,
): Promise<ShellCommandResult> {
	const [action, ...rest] = argv;
	switch (action) {
		case "add": {
			const [name, target] = rest;
			if (!name || !target || rest.length !== 2) return usage("services add takes a service name and a pid or %job");
			const unit = await adoptService(session, name, targetPid(target, request), signal);
			const output = await adoptedOutput(serviceUnitLogPath(unit));
			const source =
				output === undefined
					? "no output: its stdout and stderr are not regular files"
					: `output: ${output} (read proc://${name})`;
			return { stdout: `${serviceStatus(unit)}\n${source}\n`, stderr: "", exitCode: 0 };
		}
		case "list":
		case "ls": {
			if (rest.length !== 0) return usage(`services ${action} takes no arguments`);
			const units = await listServices(session, signal);
			const text = units.length === 0 ? "No services\n" : `${units.map(serviceStatus).join("\n")}\n`;
			return { stdout: text, stderr: "", exitCode: 0 };
		}
		case "logs": {
			const [name, flag, count] = rest;
			if (
				!name ||
				(rest.length !== 1 && (rest.length !== 3 || flag !== "--lines" || !count || !/^\d+$/.test(count)))
			) {
				return usage("services logs takes a service name and optionally --lines N");
			}
			const lines = count === undefined ? 100 : Number(count);
			if (lines < 1 || lines > 1_000) return usage("--lines must be between 1 and 1000");
			return { stdout: await serviceLogTail(session, name, lines, signal), stderr: "", exitCode: 0 };
		}
		case "status":
		case "restart":
		case "stop":
		case "detach": {
			const [name] = rest;
			if (!name || rest.length !== 1) return usage(`services ${action} takes a service name`);
			if (action === "detach") {
				await detachService(session, name, signal);
				return { stdout: `Detached ${name} without stopping its process.\n`, stderr: "", exitCode: 0 };
			}
			const operation = action === "status" ? describeService : action === "restart" ? restartService : stopService;
			const unit = await operation(session, name, signal);
			return { stdout: `${serviceStatus(unit)}\n`, stderr: "", exitCode: 0 };
		}
		case "-h":
		case "--help":
		case "help":
			return help();
		case undefined:
			return usage("services: missing subcommand");
		default:
			return usage(`services: unknown subcommand \`${action}\``);
	}
}
