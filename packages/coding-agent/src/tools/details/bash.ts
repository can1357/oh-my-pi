import { type OutputMeta } from "../output-meta-format";
import type { RenderResultOptions } from "./renderer";
import { type ShellTrace } from "@oh-my-pi/pi-wire";
import type { SpotlightDetails } from "./spotlight";
import type { PublishedShellJob } from "../../exec/shell-job-controller";
import { type ToolCommandRenderDispatch } from "./tool-commands";

/**
 * Reports the effective timeout for a newly backgrounded call (`undefined` when disabled),
 * not time remaining or an exit status. `reason` explains an early handoff from the foreground.
 */
export function formatBackgroundNotice(jobId: string, timeoutSec: number | undefined, reason?: string): string {
	const deadline = timeoutSec === undefined ? "no deadline" : `deadline ${timeoutSec}s total`;
	const why = reason ? ` (${reason})` : "";
	return `[backgrounded as ${jobId}${why}, ${deadline}; result arrives as follow-up; never poll]`;
}

/**
 * The most consequential work a bash run did through the embedded shell's filesystem, least to most:
 * read files or listed directories, created/changed/removed entries, ran a program outside the shell.
 */
export type BashAccess = "read" | "write" | "execute";

/** Shell execution metadata used by transcript rendering. */
export interface BashToolDetails {
	/** Jobs the command left running, independent of its own exit code. */
	backgroundJobs?: readonly PublishedShellJob[];
	meta?: OutputMeta;
	timeoutSeconds?: number;
	requestedTimeoutSeconds?: number;
	timeoutDisabled?: boolean;
	wallTimeMs?: number;
	/** False when no wall-time footer was emitted; absent on older results. */
	wallTimeNoticeEmitted?: boolean;
	/** Exit code of a command that ran to completion (0 included); unset when it has no status (timeout, background start). */
	exitCode?: number;
	/** True when the command was killed by its timeout deadline (not a failure). */
	timedOut?: boolean;
	/** True when the shell stopped delivering output before the command's output ended, so the output lacks its tail. */
	outputIncomplete?: boolean;
	/**
	 * The embedded shell's live trace of the command (omp-shell `RunTrace`): every frame carries the
	 * latest snapshot and the final result the last one. Absent on the PTY and user-shell paths.
	 */
	trace?: ShellTrace;
	/**
	 * Working directory the command ran in when the call set one, explicitly or by the
	 * executor hoisting a leading `cd <dir>`; absent when it ran in the session cwd.
	 * Pairs with {@link trace}: the traced script is the command after hoisting.
	 */
	cwd?: string;
	/** `;` when the hoisted leading cd was `cd <dir>;`, so the card redraws it as written; absent means `&&`. */
	cdSeparator?: ";";
	/** Tool command invocations of this run, in invocation order; a card update carries only the latest. */
	toolCommands?: ToolCommandRenderDispatch[];
	/** Invocations before {@link toolCommands} that a card update leaves out; absent when it has them all. */
	toolCommandsOmitted?: number;
	/** What the run did through the embedded shell's filesystem; absent when it touched nothing or was not observed. */
	access?: BashAccess;
	/**
	 * Files the run's builtins and redirections changed, each as the tool that would have made the change
	 * shows it: an `edit` dispatch (diff) for a file that existed before the run, a `write` dispatch
	 * (content) for one it created. Only eligible text up to 4 MiB in the destination Git worktree.
	 * At most 32 cards and 256 KiB of card text, in the order first changed.
	 */
	changes?: ToolCommandRenderDispatch[];
	/** Changed files past the {@link changes} caps, which got no card; absent when every change has one. */
	changesOmitted?: number;
	/** What the session's Spotlight shaping did to the output. */
	spotlight?: SpotlightDetails;
	/**
	 * The job a live frame's run is while the call still waits on it (`async` names it once backgrounded):
	 * the card follows the pipes and files it writes. Live frames only.
	 */
	job?: string;
	service?: {
		name: string;
		state: string;
		ready: boolean;
		timedOut: boolean;
		pid?: number;
	};
	/** Background job behind the call; `cancelled`: killed (`proc://<id>/kill`) before it finished. */
	async?: {
		state: "running" | "completed" | "failed" | "cancelled";
		jobId: string;
		type: "bash";
	};
	/** Tool-owned programmatic result, attached at the outer execute boundary. */
	structuredContent?: BashStructuredContent;
}

/** Tool-owned programmatic bash result (`details.structuredContent`), the contract codemode/eval read. */
export interface BashStructuredContent {
	/** The final model-facing output text: text blocks joined with `\n`. */
	output: string;
	/** Exit code of a command that ran to completion; `null` when no exit status exists (background start, timeout). */
	exit_code: number | null;
	/** True when the run was killed by its timeout deadline. */
	timed_out: boolean;
	/** True when output was cut by a sink, inline cap, or column cap. */
	truncated: boolean;
	/** Artifact URL holding the full output when one was saved. */
	artifact?: string;
}

function formatWallTimeSeconds(wallTimeMs: number): string {
	return (wallTimeMs / 1000).toFixed(2);
}

/** Minimum duration for a model-facing wall-time notice; shorter runs keep timing only in details. */
export const WALL_TIME_NOTICE_MIN_MS = 1000;

/** Formats the model-facing command duration notice. */
export function formatWallTimeNotice(wallTimeMs: number): string {
	return `[took ${formatWallTimeSeconds(wallTimeMs)}s]`;
}

/**
 * Body of the timeout notice bash and eval put on a run their deadline ended (`timeoutMs` undefined:
 * no deadline known); callers bracket it, as `OutputSink.dump` does.
 */
export function formatTimeoutNotice(timeoutMs?: number): string {
	if (timeoutMs === undefined) return "timed out";
	return `timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s`;
}

/**
 * Body of the notice on a run whose output stream stopped before the command's output ended (the native bridge
 * gave up on a stalled or failed consumer and discarded the rest); callers bracket it, as `OutputSink.dump` does.
 */
export function formatOutputIncompleteNotice(exitCode: number | undefined): string {
	const status = exitCode === undefined ? "" : `; exit code ${exitCode} is still the command's own`;
	return `output incomplete: the shell stopped delivering output before the command finished, later output was lost${status}`;
}

/** Formats the notice bash and eval add when the requested `timeout` was clamped. */
export function formatTimeoutClampNotice(requestedSec: number, effectiveSec: number): string {
	return `[timeout clamped: ${requestedSec}s → ${effectiveSec}s]`;
}

/** The user-facing line of a bash card whose run made `count` tool command calls before those it lists. */
export function formatToolCommandsOmitted(count: number): string {
	return `+${count} earlier tool command${count === 1 ? "" : "s"}`;
}

/** The user-facing line of a bash or eval card whose run changed `count` more files than it lists cards for. */
export function formatChangesOmitted(count: number): string {
	return `+${count} more file${count === 1 ? "" : "s"} changed`;
}

/** Formats the model-facing command exit status notice. */
export function formatExitCodeNotice(exitCode: number): string {
	return `[exit code ${exitCode}]`;
}

/** The model-facing text of a command that printed nothing: a clean exit says so, so it never reads as broken. */
export function formatEmptyOutputNotice(exitCode: number | undefined): string {
	return exitCode === 0 ? "(no output, exit code 0)" : "(no output)";
}

/** Shell arguments used to build a command preview. */
export interface BashRenderArgs {
	command?: string;
	env?: Record<string, unknown>;
	timeout?: number;
	cwd?: string;
	/** How the `cd <dir>` prefix joins the command: `;` as written by the model, else `&&`. */
	cdSeparator?: ";";
	__partialJson?: string;
	[key: string]: unknown;
}

/** Caller-supplied shell labels and argument projections. */
export interface ShellRendererConfig<TArgs> {
	resolveTitle: (args: TArgs | undefined, options: RenderResultOptions) => string;
	resolveCommand?: (args: TArgs | undefined) => string | undefined;
	resolveCwd?: (args: TArgs | undefined) => string | undefined;
	resolveEnv?: (args: TArgs | undefined) => Record<string, unknown> | undefined;
	showHeader?: boolean;
}
