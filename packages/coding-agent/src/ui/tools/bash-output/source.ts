import { classifyShellOutput } from "@oh-my-pi/pi-natives";
import { type BashOutputFormat, shellOutputFormat } from "./format";

/**
 * Display hint for a run without a trace, from omp-shell's format model on the command's text. Only a
 * literal pipeline qualifies; the command is never evaluated and the filesystem never inspected.
 * `differencesOnly`: the run exited 1, which only a standalone `diff` explains without a journal.
 */
export function bashOutputFormat(command: string | undefined, differencesOnly = false): BashOutputFormat | undefined {
	if (!command) return undefined;
	const verdict = classifyShellOutput(command);
	if (!verdict) return undefined;
	if (differencesOnly && (verdict.writer !== "diff" || verdict.fmt !== "diff")) return undefined;
	return shellOutputFormat(verdict.fmt);
}
