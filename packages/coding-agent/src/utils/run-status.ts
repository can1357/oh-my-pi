/**
 * The agent's run status, published to every terminal surface that shows it:
 * the title's run-state separator, and the root record of the OSC 7501 Program
 * Status Protocol (https://mitchellh.com/writing/program-status-osc7501),
 * which tabs, multiplexers, and agent inboxes read from the PTY instead of
 * scraping the title.
 *
 * A report replaces the terminal's record whole, so each one carries `app` and
 * the full status. The root record is the agent's run, with what it is doing as
 * `msg` while `working`; each background job is a `working` child record under
 * `jobs/`. Teardown and opting out send `state=clear` so no stale record
 * outlives the session.
 *
 * Next to it goes the time of the next scheduled prompt (OSC 7578), so a terminal
 * that puts idle programs to sleep, as Tern does, waits for it.
 */
import { truncateLineBytes } from "../tools/streaming-output";
import { APP_NAME, isTerminalHeadless, sanitizeText } from "@oh-my-pi/pi-utils";
import {
	setTerminalTitleState,
	setTerminalTitleStateShownByTerminal,
	type TerminalTitleState,
} from "./title-generator";
import { type Accessor, signal } from "@oh-my-pi/pi-tui";
import { writeTerminalSequence } from "@oh-my-pi/pi-tui/driver/session";

/** What a blocked run waits on: an approval (`permission`) or an answer (`question`). */
export type BlockedKind = "permission" | "question";

/**
 * What an open dialog waits on: a {@link BlockedKind} reports the run `blocked`; `user`, a dialog the
 * user opened themselves (a paste, a command, a key), reports nothing, since they are already there.
 */
export type DialogKind = BlockedKind | "user";

/** A dialog waiting on the user; `msg` says for what. */
export type BlockedStatus = { readonly state: "blocked"; readonly kind: BlockedKind; readonly msg?: string };

/**
 * The agent's run status, in OSC 7501 terms:
 * - `idle`: at the prompt waiting for an instruction, including after the user interrupts a run;
 * - `working`: running;
 * - `blocked`: waiting on the user; `msg` says for what;
 * - `done`: finished a turn whose result the user has not looked at yet;
 * - `error`: the turn failed; `msg` says why.
 */
export type RunStatus =
	| { readonly state: "idle" | "working" | "done" }
	| BlockedStatus
	| { readonly state: "error"; readonly msg?: string };

/** The run's own status, as the event flow reports it; `blocked` comes only from open dialogs. */
export type RunFlowStatus = Exclude<RunStatus, BlockedStatus>;

const OSC_7501 = "\x1b]7501;";
const ST = "\x1b\\";
/** Removes every record on the terminal: the protocol has no id for the root alone. */
const CLEAR_REPORT = `${OSC_7501}state=clear${ST}`;
/** `<unix-ms>`: keep this program running until then, whatever its status; `0` withdraws it. */
const OSC_7578 = "\x1b]7578;";
/** The protocol's decoded `msg` limit; its base64 form stays within the 2732-byte encoded limit. */
const MSG_MAX_BYTES = 2048;
/** The protocol's decoded `title` limit (256 bytes encoded). */
const TITLE_MAX_BYTES = 192;
/** Parent id of the background job records; `state=clear:id=jobs` removes all of them. */
const JOBS_ID = "jobs";
/** One id segment: the protocol ignores a report whose id has anything else. */
const ID_SEGMENT = /^[A-Za-z0-9_.+-]{1,32}$/;
/**
 * Job records reported at most. Terminals keep at least 64 records, and past
 * their cap they drop the least recently updated one, which could be the root.
 */
const MAX_JOB_RECORDS = 32;

/**
 * What the run is doing while `working`, as the root record's `msg`. A function
 * is read at each report, so a label that names live work (the background jobs
 * a paused run waits on) is current whenever the record is written.
 */
export type RunActivity = string | (() => string | undefined);

/** A background job shown as a `working` child record: `id` is the job's id, `title` what it runs. */
export interface ProgramStatusJob {
	readonly id: string;
	readonly title: string;
	/** Percent complete, when the job knows it. */
	readonly progress?: number;
}

const runtime: {
	/** The event flow's status, set by {@link setRunStatus}. */
	status: RunFlowStatus;
	/** Open dialogs' holds from {@link holdBlockedStatus}, newest last. */
	dialogs: BlockedStatus[];
	/** `terminal.programStatus`; off removes the record and stops reporting. */
	enabled: boolean;
	/** True only after a terminal confirms OSC 7501 with a feature-query reply. */
	supported: boolean;
	/** Set at teardown so a late transition cannot leave a record in the parent
	 *  shell's terminal. Released only by {@link initProgramStatus}. */
	disposed: boolean;
	/** The report the terminal holds, so a repeated status writes nothing. */
	reported: string | undefined;
	/** What the `working` run is doing; dropped whenever the run leaves `working`. */
	activity: RunActivity | undefined;
	/** The background jobs to show, from {@link setProgramStatusJobs}. */
	jobs: readonly ProgramStatusJob[];
	/** The job records the terminal holds, by record id, so an unchanged job writes nothing. */
	reportedJobs: Map<string, string>;
	/** When the next scheduled work is due (epoch ms), from {@link setScheduledWorkDue}. */
	dueAt: number | undefined;
	/** The due time the terminal holds, so an unchanged one writes nothing. */
	reportedDueAt: number | undefined;
	/** The `working` status a command-line prompt holds from startup until its run reports. */
	startup: RunFlowStatus | undefined;
} = {
	status: { state: "idle" },
	dialogs: [],
	enabled: true,
	supported: false,
	disposed: false,
	reported: undefined,
	activity: undefined,
	jobs: [],
	reportedJobs: new Map(),
	dueAt: undefined,
	reportedDueAt: undefined,
	startup: undefined,
};

/** What every surface shows: the newest open dialog, else the event flow's status. */
function shownStatus(): RunStatus {
	return runtime.dialogs.at(-1) ?? runtime.status;
}

function titleState(status: RunStatus): TerminalTitleState {
	if (status.state === "working") return "working";
	if (status.state === "blocked") return "attention";
	return "idle";
}

/**
 * Base64 of `text` as one line of control-free UTF-8 within `maxBytes`, or
 * undefined when nothing printable remains. A terminal discards the whole
 * report when decoded text holds a control character.
 */
function encodeText(text: string | undefined, maxBytes: number): string | undefined {
	if (!text) return undefined;
	const line = sanitizeText(text).replace(/\s+/g, " ").trim();
	if (!line) return undefined;
	return Buffer.from(truncateLineBytes(line, maxBytes).text).toString("base64");
}

function rootMsg(status: RunStatus): string | undefined {
	if (status.state === "working") {
		const activity = runtime.activity;
		return typeof activity === "function" ? activity() : activity;
	}
	return status.state === "blocked" || status.state === "error" ? status.msg : undefined;
}

function formatReport(status: RunStatus): string {
	let body = `state=${status.state}`;
	if (status.state === "blocked") body += `:kind=${status.kind}`;
	body += `:app=${APP_NAME}`;
	const msg = encodeText(rootMsg(status), MSG_MAX_BYTES);
	if (msg) body += `:msg=${msg}`;
	return `${OSC_7501}${body}${ST}`;
}

/** A job id as one valid id segment; an id the grammar rejects gets a stable hashed form. */
function jobSegment(id: string): string {
	if (ID_SEGMENT.test(id)) return id;
	const prefix = id.replace(/[^A-Za-z0-9_.+-]/g, "-").slice(0, 22);
	return `${prefix}.${Bun.hash(id).toString(36).slice(0, 9)}`;
}

function formatJobReport(job: ProgramStatusJob): string {
	let body = `state=working:id=${JOBS_ID}/${jobSegment(job.id)}:app=${APP_NAME}`;
	const progress = job.progress === undefined ? undefined : Math.round(job.progress);
	if (progress !== undefined && progress >= 0 && progress <= 100) body += `:progress=${progress}`;
	const title = encodeText(job.title, TITLE_MAX_BYTES);
	if (title) body += `:title=${title}`;
	return `${OSC_7501}${body}${ST}`;
}

function canReport(): boolean {
	return !runtime.disposed && runtime.enabled && !!process.stdout.isTTY && !isTerminalHeadless();
}

function report(): void {
	if (!canReport()) return;
	const next = formatReport(shownStatus());
	if (next !== runtime.reported) {
		writeTerminalSequence(next);
		runtime.reported = next;
	}
	reportJobs();
	reportDue();
}

function reportDue(): void {
	const { dueAt } = runtime;
	if (dueAt === runtime.reportedDueAt) return;
	writeTerminalSequence(`${OSC_7578}${dueAt ?? 0}${ST}`);
	runtime.reportedDueAt = dueAt;
}

/** Write the job records that changed and clear the ones whose job ended. */
function reportJobs(): void {
	const next = new Map<string, string>();
	for (const job of runtime.jobs) {
		if (next.size === MAX_JOB_RECORDS) break;
		next.set(`${JOBS_ID}/${jobSegment(job.id)}`, formatJobReport(job));
	}
	for (const id of runtime.reportedJobs.keys()) {
		if (!next.has(id)) writeTerminalSequence(`${OSC_7501}state=clear:id=${id}${ST}`);
	}
	for (const [id, sequence] of next) {
		if (runtime.reportedJobs.get(id) !== sequence) writeTerminalSequence(sequence);
	}
	runtime.reportedJobs = next;
}

function publish(): void {
	setTerminalTitleState(titleState(shownStatus()));
	report();
	syncPromptZones();
}

function clear(): void {
	if (runtime.reportedDueAt !== undefined) {
		runtime.reportedDueAt = undefined;
		writeTerminalSequence(`${OSC_7578}0${ST}`);
	}
	if (runtime.reported === undefined && runtime.reportedJobs.size === 0) return;
	runtime.reported = undefined;
	runtime.reportedJobs = new Map();
	writeTerminalSequence(CLEAR_REPORT);
}

const promptZones = signal(true);

/**
 * Whether user messages mark OSC 133 prompt zones (reactive; the transcript's
 * user-message models read it). Off while a confirmed OSC 7501 receiver holds a
 * `working` or `blocked` record: emitting a mark drops it (#17307).
 * Unknown terminals keep their prompt navigation.
 */
export const promptZonesEnabled: Accessor<boolean> = () => promptZones();

function syncPromptZones(): void {
	const { state } = shownStatus();
	const rootDroppable = runtime.reported !== undefined && (state === "working" || state === "blocked");
	// Job records are `working` too, and outlive a root that went back to the prompt.
	const hasDroppableRecord = runtime.supported && (rootDroppable || runtime.reportedJobs.size > 0);
	promptZones.set(!hasDroppableRecord);
}

/**
 * Publish a run status transition from the interactive event flow: the title
 * separator (`tui.titleState`) and, unless `terminal.programStatus` is off, the
 * OSC 7501 root record. While a dialog is open, it shows instead.
 */
export function setRunStatus(status: RunFlowStatus): void {
	runtime.status = status;
	if (status.state !== "working") runtime.activity = undefined;
	publish();
}

/**
 * Say what the `working` run is doing (`undefined`: nothing in particular). It
 * shows as the root record's `msg` while the run works and no dialog holds it,
 * and is dropped when the run leaves `working`.
 */
export function setRunActivity(activity: RunActivity | undefined): void {
	if (runtime.status.state !== "working") return;
	runtime.activity = activity;
	report();
}

/**
 * Show the background jobs still running as `working` child records, so a
 * terminal lists them beside the run; a job missing from `jobs` is cleared. A
 * function activity re-reads here too, since the jobs it names may have moved.
 */
export function setProgramStatusJobs(jobs: readonly ProgramStatusJob[]): void {
	runtime.jobs = jobs;
	report();
	syncPromptZones();
}

/**
 * Report `working` for a prompt the UI accepted, ahead of the `agent_start` its
 * preparation (input hooks, `before_agent_start`, pre-prompt compaction) delays.
 * The returned settle goes back to `idle` unless a later transition replaced the
 * hold, so a prompt withdrawn, failed, or consumed without a turn does not stay
 * `working`. A status already `working` is left to whatever reported it.
 */
export function holdAcceptedRun(): () => void {
	if (runtime.status.state === "working") return () => {};
	const held: RunFlowStatus = { state: "working" };
	setRunStatus(held);
	return () => {
		if (runtime.status === held) setRunStatus({ state: "idle" });
	};
}

/**
 * Show the run as `blocked` while a dialog waits on the user, whatever the event
 * flow reports meanwhile: a run that ends under an open dialog still waits on
 * the user. The returned release drops the hold, and the surfaces show the next
 * open dialog, else the event flow's current status.
 */
export function holdBlockedStatus(status: BlockedStatus): () => void {
	const hold = { ...status };
	runtime.dialogs.push(hold);
	publish();
	return () => {
		const index = runtime.dialogs.indexOf(hold);
		if (index === -1) return;
		runtime.dialogs.splice(index, 1);
		publish();
	};
}

/** Report when the next scheduled work is due (epoch ms), or `undefined` once nothing is pending. */
export function setScheduledWorkDue(dueAt: number | undefined): void {
	runtime.dueAt = dueAt === undefined ? undefined : Math.ceil(dueAt);
	if (canReport()) reportDue();
}

/** Turn OSC 7501 reporting on or off (`terminal.programStatus`); off removes the record. */
export function setProgramStatusEnabled(enabled: boolean): void {
	runtime.enabled = enabled;
	if (enabled) report();
	else clear();
	syncPromptZones();
	syncTitleState();
}

/** Update prompt-zone rendering and the title's run-state separator when the terminal's OSC 7501 probe resolves. */
export function setProgramStatusSupported(supported: boolean): void {
	runtime.supported = supported;
	syncPromptZones();
	syncTitleState();
}

/** A confirmed receiver of omp's record shows the run state, so the title leaves it out. */
function syncTitleState(): void {
	setTerminalTitleStateShownByTerminal(runtime.supported && runtime.enabled && !runtime.disposed);
}

/**
 * Re-send the record after resuming from a suspend: the shell prompt shown
 * meanwhile made the terminal drop `working` and `blocked` records. `done` and
 * `error` survive a prompt, so they are left alone rather than reported twice.
 * The `fg` that resumed omp also dropped its due time.
 */
export function resendProgramStatus(): void {
	const { state } = shownStatus();
	if (state !== "done" && state !== "error") runtime.reported = undefined;
	runtime.reportedJobs = new Map();
	runtime.reportedDueAt = undefined;
	report();
}

/**
 * Claim the terminal's status record when the UI takes over the terminal: the
 * counterpart to {@link disposeProgramStatus} and the only release of its latch.
 * A UI starts with no dialog open, so holds left by a previous one are dropped.
 *
 * `startupRun` marks a command-line prompt that runs once startup ends: the
 * first report is then `working`, not the `idle` that a supervisor waiting on
 * this terminal would take as "finished" before the prompt even starts.
 * {@link settleStartupRun} ends that hold.
 */
export function initProgramStatus(options?: { startupRun?: boolean }): void {
	runtime.disposed = false;
	runtime.dialogs.length = 0;
	runtime.startup = undefined;
	runtime.supported = false;
	runtime.activity = undefined;
	runtime.jobs = [];
	runtime.dueAt = undefined;
	syncTitleState();
	if (options?.startupRun) {
		runtime.startup = { state: "working" };
		runtime.status = runtime.startup;
		// Not `setRunStatus`: the record waits for `setProgramStatusEnabled`, but the title follows now.
		setTerminalTitleState(titleState(shownStatus()));
	}
	syncPromptZones();
}

/**
 * End the startup hold once the command-line prompts are dispatched. A prompt
 * that ran reported its own status, which stays; one that failed or ran no turn
 * leaves the startup `working`, which goes back to `idle`.
 */
export function settleStartupRun(): void {
	const startup = runtime.startup;
	runtime.startup = undefined;
	if (startup && runtime.status === startup) setRunStatus({ state: "idle" });
}

/**
 * Remove omp's record and latch reporting off at UI teardown, before the
 * terminal goes back to the shell. A `done` record would otherwise survive the
 * exit and advertise a result nobody is left to show.
 */
export function disposeProgramStatus(): void {
	clear();
	runtime.disposed = true;
	runtime.supported = false;
	syncPromptZones();
}
