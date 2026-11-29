import { describe, expect, it } from "bun:test";
import type { AgentMessage, StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { assistantMessage, sonnet, useSessionHarness } from "./helpers/agent-session-9";

// A well-formed `start`, then a `done` whose message drops `content`, as a proxy-wrapped stream did.
const malformedContentStream: StreamFn = model => {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const base = assistantMessage(model, []);
		stream.push({ type: "start", partial: base });
		const malformed = { ...base, content: undefined as unknown as AssistantMessage["content"] };
		stream.push({ type: "done", reason: "stop", message: malformed });
	});
	return stream;
};

describe("session_stop block continuation — idle recap resilience (#4323)", () => {
	const harness = useSessionHarness();

	it("runEphemeralTurn recovers from a provider 'done' event whose message.content is undefined", async () => {
		// The reporter's transcript: one real turn, then 8 persisted `session-stop-continuation` customs.
		const continuation: AgentMessage = {
			role: "custom",
			customType: "session-stop-continuation",
			content: "BLOCKED: Session cannot stop — lifecycle phases incomplete.\n\n  ✗ phase-1 not complete",
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		};
		const { session } = harness.create({
			streamFn: malformedContentStream,
			sideStreamFn: malformedContentStream,
			messages: [
				{ role: "user", content: [{ type: "text", text: "Hi" }], timestamp: Date.now() },
				assistantMessage(sonnet(), [{ type: "text", text: "Hello" }]),
				...Array.from({ length: 8 }, () => continuation),
			],
		});

		// Used to throw `TypeError: ... evaluating 'assistantMessage.content.filter'`.
		const result = await session.runEphemeralTurn({ promptText: "Recap the session." });
		expect(result.assistantMessage.role).toBe("assistant");
		expect(result.assistantMessage.content).toEqual([]);
	});
});
