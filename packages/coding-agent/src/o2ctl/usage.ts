/** Usage text and results shared by the `o2ctl` namespaces. */
import type { ShellCommandResult } from "@oh-my-pi/pi-natives";

/** Usage lines as printed: the first after `usage: `, the rest aligned under it. */
export function formatUsage(lines: readonly string[]): string {
	return lines.map((line, index) => (index === 0 ? `usage: ${line}` : `       ${line}`)).join("\n") + "\n";
}

/** Exit-2 result naming what was wrong, followed by `lines` as usage. */
export function usageError(message: string, lines: readonly string[]): ShellCommandResult {
	return { stdout: "", stderr: `o2ctl: ${message}\n${formatUsage(lines)}`, exitCode: 2 };
}

/** Successful `help` result printing `lines` as usage. */
export function usageHelp(lines: readonly string[]): ShellCommandResult {
	return { stdout: formatUsage(lines), stderr: "", exitCode: 0 };
}
