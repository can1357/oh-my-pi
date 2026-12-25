import type { ServerSentEvent } from "@oh-my-pi/pi-utils";
import type { RawSseEvent } from "../types";

type RawSseObserver = (event: RawSseEvent) => void;

/** A provider-owned copy of `event` for `onSseEvent` observers, which keep it after the reader moves on. */
export function rawSseEvent(event: ServerSentEvent): RawSseEvent {
	const raw: RawSseEvent = { event: event.event, data: event.data, raw: [...event.raw] };
	if (event.comment !== undefined) raw.comment = event.comment;
	return raw;
}

export function notifyRawSseEvent(
	observer: RawSseObserver | undefined,
	event: ServerSentEvent | RawSseEvent,
	requestId?: string | null,
): void {
	if (!observer) return;
	try {
		// Pass the event through without cloning `raw`. The only wired observer
		// (`RawSseDebugBuffer.recordEvent`) treats `raw` as owned and never
		// mutates it; new observers must adhere to the same contract.
		// `ServerSentEvent` and `RawSseEvent` are structurally identical
		// (`event: string | null`, `data: string`, `raw: string[]`).
		const raw = event as RawSseEvent;
		if (requestId) raw.requestId = requestId;
		observer(raw);
	} catch {
		// Raw stream observers are diagnostic only and must not affect generation.
	}
}
