/**
 * What transcript views read of the fleet (the session's subagents and background jobs, as the
 * tray sees them): an agent row unfolded as a thread, item states for mention chips, what a
 * mention opens, and a job's run for a wait card's console. `modes/fleet-threads.ts` implements
 * it; reads are reactive.
 */
import type { TspSpan, TspTrayStatus } from "@oh-my-pi/pi-wire";
import type { JobSnapshot } from "../../tools/details/wait";
import type { TrayEvent } from "../dock/tray";

/** An agent unfolded inline (`tray.thread`) as its task card's row shows it. */
export interface AgentThread {
	/** Bumped each time the thread is asked for again: the host scrolls the row into view. */
	readonly reveal: number;
	/** Its live last steps, oldest first. */
	readonly tail: readonly TrayEvent[];
	/** Its last output lines. */
	readonly out: readonly string[];
	/** Under way in this session: Stop turn applies (an agent that runs elsewhere can only be killed). */
	readonly stoppable: boolean;
}

/** A background job's run as a wait card's console shows it. */
export interface JobRun {
	readonly status: JobSnapshot["status"];
	/** The traced shell step for the wait console, never the job's clipped label. */
	readonly step?: string;
	/**
	 * What it printed: its output so far while it runs, then its result (a failure's error); or the
	 * tail of the pipe or redirected file it writes instead, as the jobs sheet follows it (`source`).
	 */
	readonly output: string;
	/** The pipe (`producer | consumer`) or redirected file `output` comes from; absent for the job's own output. */
	readonly source?: string;

	readonly exitCode?: number;
	readonly durationMs: number;
}

/** Markdown with its fleet references shortened to chips: the text an `md` node draws and its marks, in text order. */
export interface FleetMentions {
	readonly text: string;
	readonly marks: readonly TspSpan[];
}

export interface FleetView {
	/** Agent `id`'s fleet state (reactive); undefined when the fleet does not know it. */
	status(id: string): TspTrayStatus | undefined;
	/** Agent `id`'s thread while it is unfolded (reactive). */
	thread(id: string): AgentThread | undefined;
	/**
	 * Markdown `text` with each prose `agent://<id>` / `proc://<id>` reference to a known agent or job
	 * drawn as its chip, the text's own `taken` marks kept (reactive); undefined when it references none.
	 */
	mentions(text: string, taken?: readonly TspSpan[]): FleetMentions | undefined;
	/** Open item `ref` for a mention chip's click (`fleet.thread`): an agent's chat, else its thread. */
	openMention(ref: string): void;
	/** Job `id`'s run as the session's job manager holds it now (reactive); undefined once it is gone. */
	job(id: string): JobRun | undefined;
	/** Whether job run `run` ({@link jobRunKey}) left a receipt in the shown transcript (its result card; reactive). */
	receipted(run: string): boolean;
}

/** A background job's run, as its receipt and its `async-result` delivery name it: its id and when it settled. */
export function jobRunKey(jobId: string, endTime: number): string {
	return `${jobId}@${endTime}`;
}

/** The custom message type of a finished item's receipt (display only, never in context). */
export const FLEET_RECEIPT_MESSAGE_TYPE = "fleet-receipt";
/** The custom message type of a draft sent to an addressed agent (display only, never in context). */
export const FLEET_SENT_MESSAGE_TYPE = "fleet-sent";

/**
 * What a receipt shows (`omp.fleet.receipt`, `ui/fleet/thread.tsx`): a finished background
 * agent's, recorded as a `fleet-receipt` message, or a background job's in its `async-result`
 * delivery. A recorded one's `kind` is always `agent` now: `job` receipts are in sessions recorded
 * before, and are not drawn (the job's `async-result` draws its receipt).
 */
export interface Receipt {
	/** What its buttons act on: the agent's id, or the job's. */
	readonly ref: string;
	/** Show opens an agent's chat, or unfolds a job at its tool card. */
	readonly kind: "agent" | "job";
	readonly name: string;
	readonly status: "done" | "failed" | "stopped";
	/** Lines its edits added and removed; absent when it made none. */
	readonly added?: number;
	readonly removed?: number;
	readonly durationMs?: number;
	readonly cost?: number;
	/** A command's exit code, when not 0. */
	readonly exitCode?: number;
	/** One line: an agent's outcome or failure, a job's purpose; empty when there is none. */
	readonly summary: string;
	/** The model an agent ran on, when known. */
	readonly model?: string;
	/**
	 * An agent's whole report: its output as Markdown, or its structured output as JSON; the
	 * result card shows its summary and folds the rest. Absent on receipts recorded before.
	 */
	readonly report?: string;
	/** The job run it settled ({@link jobRunKey}); absent on receipts recorded before, and on runs with no end time. */
	readonly run?: string;
}

/** What a sent row shows (`omp.fleet.sent`). */
export interface FleetSentDetails {
	/** The addressed agent's id. */
	readonly ref: string;
	readonly text: string;
}
