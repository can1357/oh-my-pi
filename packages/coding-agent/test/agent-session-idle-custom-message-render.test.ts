import { expect, it, spyOn } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness({ openai: "openai-test-key" });

/** Append an idle custom message without triggering a turn; reports what subscribers, state and storage saw. */
async function sendIdle(display: boolean) {
	let streamCalls = 0;
	const { session } = h.create({
		model: createMockModel({ provider: "openai", id: "gpt-test" }).model,
		streamFn: () => {
			streamCalls++;
			return new AssistantMessageEventStream();
		},
		settings: { "compaction.enabled": false, "todo.enabled": false },
		defaultRole: true,
		toolRegistry: new Map(),
	});
	const events: string[] = [];
	session.subscribe(event => {
		if ((event.type === "message_start" || event.type === "message_end") && event.message.role === "custom") {
			events.push(`${event.type}:${event.message.customType}`);
		} else events.push(event.type);
	});
	const dispatched = await session.sendCustomMessage(
		{ customType: "idle", content: "IDLE_BODY", display, attribution: "agent" },
		{ triggerTurn: false },
	);
	const isIdle = (m: { role: string; customType?: string }) => m.role === "custom" && m.customType === "idle";
	return {
		dispatched,
		streaming: session.isStreaming,
		streamCalls,
		events: events.filter(e => e.endsWith(":idle") || e === "agent_start" || e === "agent_end"),
		inState: session.agent.state.messages.filter(isIdle).length,
		persisted: session.sessionManager.getEntries().filter(e => e.type === "custom_message" && e.customType === "idle")
			.length,
		rebuilt: session.buildDisplaySessionContext().messages.filter(isIdle).length,
	};
}

it("idle no-trigger append paints display:true exactly once, keeps display:false silent, and never starts a turn", async () => {
	expect(await sendIdle(true)).toEqual({
		dispatched: false,
		streaming: false,
		streamCalls: 0,
		events: ["message_start:idle", "message_end:idle"],
		inState: 1,
		persisted: 1,
		rebuilt: 1,
	});
	expect(await sendIdle(false)).toMatchObject({
		dispatched: false,
		streamCalls: 0,
		events: [],
		inState: 1,
		persisted: 1,
	});
});

it("persists an idle display message under the timestamp it was emitted with", async () => {
	// A focus switch rebuilding the view while this message's events are queued matches the
	// rebuilt copy to them by timestamp; otherwise it is drawn twice.
	const { session } = h.create({ settings: { "compaction.enabled": false, "todo.enabled": false } });
	let emitted: number | undefined;
	session.subscribe(event => {
		if (event.type === "message_end" && event.message.role === "custom") emitted = event.message.timestamp;
	});
	// The message reads `Date.now`, the entry `new Date()`: an old `Date.now` tells them apart.
	const clock = spyOn(Date, "now").mockReturnValue(1_000);
	try {
		await session.sendCustomMessage(
			{ customType: "idle-status", content: "IDLE_DISPLAY_BODY", display: true, attribution: "agent" },
			{ triggerTurn: false },
		);
	} finally {
		clock.mockRestore();
	}
	expect(emitted).toBe(1_000);
	expect(session.buildTranscriptSessionContext().messages.find(m => m.role === "custom")?.timestamp).toBe(emitted);
});
