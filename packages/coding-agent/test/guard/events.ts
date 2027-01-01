/** What can happen in a session, as steps that a test records in it. */
import { setSystemTime } from "bun:test";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { submitForm } from "./harness";

export type Event = (session: SessionManager) => unknown;

export async function record(session: SessionManager, ...events: readonly Event[]): Promise<void> {
	for (const event of events) await event(session);
}

/** `event`, recorded at `minute` past the hour: what two sessions hold is ordered by time. */
export const at =
	(minute: number, event: Event): Event =>
	async session => {
		setSystemTime(Date.UTC(2026, 0, 1, 0, minute));
		try {
			await event(session);
		} finally {
			setSystemTime();
		}
	};

function message(fields: object): Event {
	return session => session.appendMessage({ timestamp: Date.now(), ...fields } as never);
}

export const text = (text: string) => ({ type: "text", text });

export const user = (content: string, fields?: object) => message({ role: "user", content, ...fields });

/** The user runs a skill, whose body the agent reads as a message. */
export const skill =
	(prompt: string): Event =>
	session =>
		session.appendCustomMessageEntry("skill-prompt", "PRIVATE_SKILL_BODY", true, { prompt }, "user");

/** A message of the agent: its texts, and the tool calls made with `call`. */
export const agent = (...parts: (string | object)[]) =>
	message({ role: "assistant", content: parts.map(part => (typeof part === "string" ? text(part) : part)) });

export const call = (name: string, args: object, id = name) => ({ type: "toolCall", id, name, arguments: args });

/** The result of a `call`, by default of the one that has its tool's name for an id. */
export const result = (toolName: string, output: string, fields?: object) =>
	message({ role: "toolResult", toolCallId: toolName, toolName, content: [text(output)], isError: false, ...fields });

/** A finished tool call: the agent's message, then the result. */
export function ran(name: string, args: object, output = "done", fields?: object): Event {
	const id = crypto.randomUUID();
	return session => record(session, agent(call(name, args, id)), result(name, output, { toolCallId: id, ...fields }));
}

/** The user answers `question` in a form of the ask tool. */
export function form(question: string, reply: string): Event {
	const html = `<form><label>${question}<input name="reply"></label></form>`;
	return session => submitForm(session, crypto.randomUUID(), html, { data: { reply } });
}
