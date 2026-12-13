/** `o2ctl`: the embedded shell's control command, dispatching to its enabled namespaces. */
import type { ShellCommandRequest, ShellCommandResult } from "@oh-my-pi/pi-natives";
import type { ToolSession } from "../tools";
import { MCP_USAGE, runMcpCommand } from "./mcp";
import { canManageServices, runServicesCommand, SERVICES_USAGE } from "./services";
import { usageError, usageHelp } from "./usage";

/** Name of the embedded shell's control command. */
export const O2CTL_COMMAND = "o2ctl";

/** Whether `o2ctl` is not shadowed by a mounted tool command of the same name. */
export function isO2ctlCommandUnshadowed(mountedCommandNames: Iterable<string>): boolean {
	for (const name of mountedCommandNames) {
		if (name === O2CTL_COMMAND) return false;
	}
	return true;
}

/**
 * Whether `o2ctl mcp` is served in the embedded shell: MCP is enabled on the session and no
 * mounted tool command shadows `o2ctl`. Shared between `BashTool` and MCP prompt collapsing.
 */
export function isO2ctlMcpAvailable(mcpEnabled: boolean, mountedCommandNames: Iterable<string>): boolean {
	return mcpEnabled && isO2ctlCommandUnshadowed(mountedCommandNames);
}

/** Which `o2ctl` namespaces a session serves; a disabled one answers like an unknown one. */
export interface O2ctlNamespaces {
	/** `o2ctl services`: while the host permits service management. */
	services: boolean;
	/** `o2ctl mcp`: while the session has MCP. */
	mcp: boolean;
}

/** Serve one `o2ctl` invocation of the embedded shell; failures reject with their reason. */
export async function runO2ctlCommand(
	session: ToolSession,
	request: ShellCommandRequest,
	namespaces: O2ctlNamespaces,
	signal?: AbortSignal,
): Promise<ShellCommandResult> {
	const [namespace, ...rest] = request.argv;
	const services = namespaces.services && canManageServices(session);
	if (namespace === "services" && services) return runServicesCommand(session, rest, request, signal);
	if (namespace === "mcp" && namespaces.mcp) return runMcpCommand(session, rest, request, signal);
	const enabled: string[] = [];
	const lines: string[] = [];
	if (services) {
		enabled.push("`services`");
		lines.push(...SERVICES_USAGE);
	}
	if (namespaces.mcp) {
		enabled.push("`mcp`");
		lines.push(...MCP_USAGE);
	}
	switch (namespace) {
		case "-h":
		case "--help":
		case "help":
			return usageHelp(lines);
		case undefined:
			return usageError("missing namespace", lines);
		default:
			return usageError(`unknown namespace \`${namespace}\` (available: ${enabled.join(", ")})`, lines);
	}
}
