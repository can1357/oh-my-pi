import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Context } from "@oh-my-pi/pi-ai";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";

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
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const wait = () => {
		reached.resolve();
		return gate.promise;
	};
	const response = async (): Promise<MockResponse> => {
		await wait();
		return { content: ["held"] };
	};
	return { reached: reached.promise, release: () => gate.resolve(), wait, response };
}
