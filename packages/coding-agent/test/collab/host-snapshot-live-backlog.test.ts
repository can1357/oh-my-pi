/**
 * Contract: a guest joining a busy session never ends the room.
 *
 * A large session's welcome snapshot is one lazy batch that holds the head of
 * the host's shared FIFO for as long as the uplink takes to drain it. Every
 * live frame the agent emits meanwhile — tool events, entries, state — queues
 * behind it as its own entry and must not trip the send queue's admission cap,
 * which would end sharing for every guest (#17286).
 */
import { afterEach, expect, it } from "bun:test";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { cleanupCollab, collabEnded, hostFixture, startHost, unthrottle } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { instrumentRelay, makeSnapshot, waitFor } from "./helpers/throttled-host";

afterEach(cleanupCollab);

it("queues a busy agent's live frames behind a draining welcome snapshot instead of ending the room", async () => {
	// Throttled: the first 512 KB snapshot chunk crosses the high-water mark and
	// nothing drains it until the test says so — a snapshot still in flight.
	const probe = instrumentRelay(installInMemoryRelay(), { throttle: true });
	const { ctx, seen, emit } = hostFixture(makeSnapshot());
	const { frames } = (await startHost(ctx)).join("joiner");
	await waitFor(() => frames.some(frame => frame.t === "welcome"), "guest never received its welcome");
	await waitFor(() => seen.participantCounts.some(count => count > 0), "host never registered the guest");
	expect(frames.some(frame => frame.t === "snapshot-chunk" && frame.final)).toBe(false);

	// A busy agent: many short tool calls while the snapshot drains, none of
	// them a supersedable `message_update`.
	const calls = 400;
	const expected: string[] = [];
	for (let i = 0; i < calls; i++) {
		const toolCallId = `call-${i}`;
		emit({ type: "tool_execution_start", toolCallId, toolName: "read", args: { path: `f${i}` } });
		const result = { content: [{ type: "text" as const, text: "ok" }] };
		emit({ type: "tool_execution_end", toolCallId, toolName: "read", result, isError: false });
		expected.push(`tool_execution_start:${toolCallId}`, `tool_execution_end:${toolCallId}`);
	}
	// Admission refusal ends the room synchronously inside the emitting call.
	expect(collabEnded(seen)).toEqual([]);

	unthrottle(probe.hostSocket());
	const toolCalls = () =>
		frames.flatMap(frame => {
			const event = frame.t === "event" ? (frame.event as AgentSessionEvent) : undefined;
			return event?.type === "tool_execution_start" || event?.type === "tool_execution_end"
				? [`${event.type}:${event.toolCallId}`]
				: [];
		});
	await waitFor(() => toolCalls().length === calls * 2, "guest never received every tool event", 10_000);

	// The replica completes before any live frame lands, and every live frame arrives in emission order.
	const finalAt = frames.findIndex(frame => frame.t === "snapshot-chunk" && frame.final);
	expect(finalAt).toBeGreaterThan(-1);
	expect(frames.findIndex(frame => frame.t === "event")).toBeGreaterThan(finalAt);
	expect(toolCalls()).toEqual(expected);
	expect(collabEnded(seen)).toEqual([]);
}, 20_000);
