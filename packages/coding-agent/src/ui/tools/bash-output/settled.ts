/**
 * Whether a run's output may be colored, decided from what the run reported. Pure: session code
 * decides from these which traces to persist without loading the highlighter.
 */
import type { ShellTrace } from "@oh-my-pi/pi-wire";

const TERMINAL_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]|\r(?!\n)/;

/** ANSI, cursor movement and binary controls belong to terminal replay, not a source-code grammar. */
export function plainShellOutput(text: string): boolean {
	return !TERMINAL_CONTROL.test(text);
}

/** What a settled run reports about its output; any of these, or cancellation, leaves it uncolored. */
export interface SettledShellOutput {
	readonly output?: string;
	readonly truncation?: unknown;
	readonly artifactError?: unknown;
	readonly minimized?: unknown;
	readonly images?: readonly unknown[];
}

/** The settled output is not what the command printed whole (cancelled, cut, rewritten, or with images or controls). */
export function unstyledShellOutput(cancelled: boolean, settled: SettledShellOutput | undefined): boolean {
	return (
		cancelled ||
		settled?.truncation !== undefined ||
		settled?.artifactError !== undefined ||
		settled?.minimized !== undefined ||
		(settled?.images?.length ?? 0) > 0 ||
		(settled?.output !== undefined && !plainShellOutput(settled.output))
	);
}

/**
 * A reload can color the run's output from `trace`: the shell named its writers' formats, its history
 * was not cut, the output is whole (not `unstyled`), and the run succeeded or exited 1 (`diff`,
 * `grep` finding differences or nothing; which writer explains exit 1 is the trace's to decide).
 */
export function reloadableTrace(
	trace: ShellTrace | undefined,
	exitCode: number | undefined,
	unstyled: boolean,
): trace is ShellTrace {
	return !unstyled && (exitCode === 0 || exitCode === 1) && !!trace?.formats?.length && !trace.historyTruncated;
}
