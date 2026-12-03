/**
 * What transcript views read of the fleet (the session's subagents and background jobs, as the
 * tray sees them): an agent row unfolded as a thread, item states for mention chips, and the
 * way a mention opens its thread. `modes/fleet-threads.ts` implements it; reads are reactive.
 */
import type { TspSpan, TspTrayStatus } from "@oh-my-pi/pi-wire";
import type { TrayEvent } from "../dock/tray";

/** An agent unfolded inline (`tray.thread`, a mention click) as its task card's row shows it. */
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

export interface FleetView {
	/** Agent `id`'s fleet state (reactive); undefined when the fleet does not know it. */
	status(id: string): TspTrayStatus | undefined;
	/** Agent `id`'s thread while it is unfolded (reactive). */
	thread(id: string): AgentThread | undefined;
	/** The fleet marks of prose `text`: one span per known agent or job name it mentions (reactive). */
	marks(text: string): readonly TspSpan[] | undefined;
	/** Open item `ref`'s thread as the tray's `tray.thread` does (a mention's `fleet.thread`). */
	openThread(ref: string): void;
}

/** The custom message type of a finished item's receipt (display only, never in context). */
export const FLEET_RECEIPT_MESSAGE_TYPE = "fleet-receipt";
/** The custom message type of a draft sent to an addressed agent (display only, never in context). */
export const FLEET_SENT_MESSAGE_TYPE = "fleet-sent";

/** What a finished background agent's receipt shows (`omp.fleet.receipt`). */
export interface FleetReceiptDetails {
	/** Unique per receipt: a live-drawn one is not drawn again when the session records it. */
	readonly fleetId: string;
	readonly ref: string;
	/** Always `agent` now; `job` receipts are in sessions recorded before, and are not drawn. */
	readonly kind: "agent" | "job";
	readonly name: string;
	readonly status: "done" | "failed" | "stopped";
	/** Lines its edits added and removed; absent when it made none. */
	readonly added?: number;
	readonly removed?: number;
	readonly durationMs?: number;
	readonly cost?: number;
	/** Its outcome or failure, one line; empty when it said nothing. */
	readonly summary: string;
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
