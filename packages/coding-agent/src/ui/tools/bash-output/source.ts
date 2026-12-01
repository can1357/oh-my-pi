import { classifyShellOutput } from "@oh-my-pi/pi-natives";
import { type BashOutputFormat, shellOutputFormat } from "./format";

/** omp-shell's verdict on what a command prints: how to draw it, and whether exit 1 leaves it intact (`diff`). */
export interface BashOutputVerdict {
	readonly format: BashOutputFormat;
	readonly exitOneOk: boolean;
}

/** The last command classified: a settled card re-renders on every expand toggle and shell-view action. */
let lastVerdict: { readonly command: string; readonly verdict: BashOutputVerdict | undefined } | undefined;

/**
 * Display hint for a run without a trace, from omp-shell's format model on the command's text. Only a
 * literal pipeline qualifies; the command is never evaluated and the filesystem never inspected.
 */
export function bashOutputVerdict(command: string | undefined): BashOutputVerdict | undefined {
	if (!command) return undefined;
	if (lastVerdict?.command === command) return lastVerdict.verdict;
	const native = classifyShellOutput(command);
	const format = native ? shellOutputFormat(native.fmt) : undefined;
	const verdict = native && format !== undefined ? { format, exitOneOk: native.exitOneOk } : undefined;
	lastVerdict = { command, verdict };
	return verdict;
}

/**
 * {@link bashOutputVerdict}'s format. `differencesOnly`: the run exited 1, which only a standalone
 * `diff` explains without a journal.
 */
export function bashOutputFormat(command: string | undefined, differencesOnly = false): BashOutputFormat | undefined {
	const verdict = bashOutputVerdict(command);
	return verdict && (!differencesOnly || verdict.exitOneOk) ? verdict.format : undefined;
}
