import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Context } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { gate } from "../../../agent/test/helpers/queued-message-preparation";

/** How many transcript user messages carry `text`: each delivery records one. */
export function recordedUserMessages(messages: readonly AgentMessage[], text: string): number {
	return messages.filter(message => message.role === "user" && JSON.stringify(message.content).includes(text)).length;
}

/** How many requests carry `text`, optionally restricted to their user messages. */
export function requestsCarrying(contexts: readonly Context[], text: string, userOnly = false): number {
	return contexts.filter(context => {
		const messages = userOnly ? context.messages.filter(message => message.role === "user") : context.messages;
		return JSON.stringify(messages).includes(text);
	}).length;
}

/** One-shot gate: `wait()` (or the mock `response`) signals `reached`, then blocks until `release()`. */
export function hold() {
	const pending = gate();
	const wait = pending.wait;
	const response = async (): Promise<MockResponse> => {
		await wait();
		return { content: ["held"] };
	};
	return { reached: pending.entered, release: pending.release, wait, response };
}

/** Collects each `auto_retry_start` error message `session` emits. */
export function collectRetries(session: AgentSession): string[] {
	const retries: string[] = [];
	session.subscribe(event => {
		if (event.type === "auto_retry_start") retries.push(event.errorMessage);
	});
	return retries;
}

/**
 * Starts an unrelated wake of the session's own input (outside input an extension relays), waits until it is held,
 * and leaves its send in flight. Its own input starts a run while a refusal's hold stands; automatic input would not.
 */
export async function holdUnrelatedWake(
	session: AgentSession,
	wake: { reached: Promise<void> },
): Promise<{ inFlight: Promise<boolean> }> {
	const inFlight = session.sendCustomMessage(
		{ customType: "unrelated-wake", content: "background wake", display: false, attribution: "agent" },
		{ triggerTurn: true, origin: "outside" },
	);
	await wake.reached;
	return { inFlight };
}
