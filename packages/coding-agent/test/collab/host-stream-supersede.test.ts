/**
 * Contract: ordinary streaming never ends the room.
 *
 * A streaming `message_update` carries the whole accumulating assistant
 * message, so a guest only ever needs the newest one. When the host emits
 * updates faster than its uplink drains them, the still-queued older updates
 * for the same message must be superseded rather than piling up until the send
 * queue's admission cap ends sharing for every guest (#16956).
 */
import { afterEach, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import {
	cleanupCollab,
	collabEnded,
	hostFixture,
	startHost,
	unthrottle,
	assistantMessage,
} from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { instrumentRelay, waitFor } from "./helpers/throttled-host";

afterEach(cleanupCollab);

const assistant = (text: string) => assistantMessage([{ type: "text", text }], { model: "claude-haiku-5-5" });

function update(text: string, delta: string): AgentSessionEvent {
	const message = assistant(text);
	return {
		type: "message_update",
		message,
		assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial: message },
	};
}

it("supersedes queued updates of a streaming message instead of ending the room", async () => {
	// Throttled: every update past the high-water mark stays queued — a host out-streaming its uplink.
	const probe = instrumentRelay(installInMemoryRelay(), { throttle: true });
	const { ctx, seen, emit } = hostFixture();
	const { frames } = (await startHost(ctx)).join("watcher");
	await waitFor(() => frames.some(frame => frame.t === "welcome"), "guest never received its welcome");
	await waitFor(() => seen.participantCounts.some(count => count > 0), "host never registered the guest");

	// One long answer: far more updates than the queue admits, each a cumulative
	// snapshot of the message so far. Two messages, so supersession must not
	// cross the message boundary.
	const chunk = "geology of the Carpathian basin ".repeat(4);
	let text = "";
	emit({ type: "message_start", message: assistant("") });
	for (let i = 0; i < 600; i++) {
		text += chunk;
		emit(update(text, chunk));
	}
	emit({ type: "message_end", message: assistant(text) });
	emit({ type: "message_start", message: assistant("") });
	emit(update("second", "second"));
	emit({ type: "message_end", message: assistant("second") });
	// Admission refusal ends the room synchronously inside the emitting call.
	expect(collabEnded(seen)).toEqual([]);

	unthrottle(probe.hostSocket());
	const events = () => frames.flatMap(frame => (frame.t === "event" ? [frame.event as AgentSessionEvent] : []));
	await waitFor(
		() => events().filter(event => event.type === "message_end").length === 2,
		"guest never received both message_end events",
	);
	const trace = events().flatMap((event): (number | string)[] => {
		if (event.type === "message_update") {
			const block = (event.message as AssistantMessage).content[0];
			return [block?.type === "text" ? block.text.length : 0];
		}
		return event.type === "message_start" || event.type === "message_end" ? [event.type] : [];
	});
	const firstEnd = trace.indexOf("message_end");
	const delivered = trace.slice(1, firstEnd);
	// Order survives: each message's newest update lands right before its end,
	// and the second message's update never supersedes the first's.
	expect(trace[0]).toBe("message_start");
	expect(trace.slice(firstEnd - 1)).toEqual([text.length, "message_end", "message_start", 6, "message_end"]);
	// Only updates already on their way were sent; the rest were superseded.
	expect(delivered.length).toBeLessThan(20);
	expect(delivered).toEqual(delivered.toSorted((a, b) => Number(a) - Number(b)));
	expect(collabEnded(seen)).toEqual([]);
}, 15_000);
