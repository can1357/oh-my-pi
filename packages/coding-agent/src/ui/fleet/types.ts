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
	/** Still under way: Stop turn applies. */
	readonly live: boolean;
}

/** A background job's run as a wait card's console shows it. */
export interface JobRun {
	readonly status: JobSnapshot["status"];
	/** What it printed: its output so far while it runs, then its result (a failure's error). */
	readonly output: string;
	readonly exitCode?: number;
	readonly durationMs: number;
}

export interface FleetView {
	/** Agent `id`'s fleet state (reactive); undefined when the fleet does not know it. */
	status(id: string): TspTrayStatus | undefined;
	/** Agent `id`'s thread while it is unfolded (reactive). */
	thread(id: string): AgentThread | undefined;
	/** The fleet marks of prose `text`: one span per known agent or job name it mentions (reactive). */
	marks(text: string): readonly TspSpan[] | undefined;
	/** Open item `ref` for a mention chip's click (`fleet.thread`): an agent's chat, else its thread. */
	openMention(ref: string): void;
	/** Job `id`'s run as the session's job manager holds it now (reactive); undefined once it is gone. */
	job(id: string): JobRun | undefined;
}

/** The custom message type of a finished item's receipt (display only, never in context). */
export const FLEET_RECEIPT_MESSAGE_TYPE = "fleet-receipt";
/** The custom message type of a draft sent to an addressed agent (display only, never in context). */
export const FLEET_SENT_MESSAGE_TYPE = "fleet-sent";

/**
 * What a receipt shows (`omp.fleet.receipt`, `ui/fleet/thread.tsx`): a finished background
 * agent's ({@link FleetReceiptDetails}), or a background job's in its `async-result` delivery.
 */
export interface Receipt {
	/** What its buttons act on: the agent's id, or the job's. */
	readonly ref: string;
	/** Goto opens an agent's chat, or unfolds a job at its tool card. */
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
}

/**
 * A finished background agent's receipt, as the fleet records it (`fleet-receipt`). Its `kind`
 * is always `agent` now: `job` receipts are in sessions recorded before, and are not drawn (the
 * job's `async-result` draws its receipt).
 */
export interface FleetReceiptDetails extends Receipt {
	/** Unique per receipt: a live-drawn one is not drawn again when the session records it. */
	readonly fleetId: string;
}

/** What a sent row shows (`omp.fleet.sent`). */
export interface FleetSentDetails {
	readonly fleetId: string;
	/** The addressed agent's id. */
	readonly ref: string;
	readonly text: string;
}

/** Whether `value` is a live-drawn fleet row's details (they carry their {@link FleetReceiptDetails.fleetId}). */
export function fleetRowId(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null || !("fleetId" in value)) return undefined;
	return typeof value.fleetId === "string" ? value.fleetId : undefined;
}
