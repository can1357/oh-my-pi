import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { retryEndRelation } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";

export type RetrySagaEvent = Extract<AgentSessionEvent, { type: "auto_retry_start" | "auto_retry_end" }>;

/**
 * The pairing rules of retry-saga events, as the violations found in `events`: at most one end per saga, no start
 * after its saga's end, and, once the run is idle, exactly one end for every saga whose start was published. A saga
 * that never announced a start may end silently or with a numbered end of its own.
 */
export function retrySagaViolations(events: readonly RetrySagaEvent[]): string[] {
	const violations: string[] = [];
	const started = new Set<number>();
	const ended = new Set<number>();
	for (const event of events) {
		if (event.saga === undefined) {
			violations.push(`${event.type} without a saga number`);
			continue;
		}
		if (event.type === "auto_retry_start") {
			if (ended.has(event.saga)) violations.push(`saga ${event.saga} started after its end`);
			started.add(event.saga);
			continue;
		}
		if (ended.has(event.saga)) violations.push(`saga ${event.saga} ended twice`);
		ended.add(event.saga);
	}
	for (const saga of started) {
		if (!ended.has(saga)) violations.push(`saga ${saga} started and never ended`);
	}
	return violations;
}

/** Whether a consumer keyed by saga (TUI latch, executor progress, collab host) still holds its retry window open. */
export function retryWindowOpen(events: readonly RetrySagaEvent[]): boolean {
	let newest: number | undefined;
	let open = false;
	for (const event of events) {
		if (event.type === "auto_retry_start") {
			newest = event.saga;
			open = true;
		} else if (retryEndRelation(event, newest) === "own") {
			open = false;
		}
	}
	return open;
}

/** Collects the retry-saga events `session` publishes from now on. */
export function trackRetrySagas(session: {
	subscribe(listener: (event: AgentSessionEvent) => void): unknown;
}): RetrySagaEvent[] {
	const events: RetrySagaEvent[] = [];
	session.subscribe(event => {
		if (event.type === "auto_retry_start" || event.type === "auto_retry_end") events.push(event);
	});
	return events;
}
