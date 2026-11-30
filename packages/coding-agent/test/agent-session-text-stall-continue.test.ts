import { expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { useSessionHarness } from "./helpers/agent-session-9";

// A stream that died after the reply's text rendered used to end the session on the stall
// error: replay would duplicate the shown text and there was no tool call to resume from.
// The session must keep the partial turn and continue after it.
const h = useSessionHarness();

it("continues after committed text instead of stopping on a text-only stream stall", async () => {
	const { session, mock } = h.create({
		mock: {
			responses: [
				{
					content: ["Here is the first half of the answ"],
					stopReason: "error",
					errorMessage: "Anthropic stream stalled while waiting for the next event",
				},
				{ content: ["er, and the second half."], stopReason: "stop" },
			],
		},
		settings: { "compaction.enabled": false, "retry.enabled": true },
	});
	session.subscribe(() => {});

	await session.prompt("explain it");
	await session.waitForIdle();

	expect(mock.calls.length).toBe(2);
	const resumed = mock.calls[1]!.context.messages;
	const partial = resumed.findLast(message => message.role === "assistant") as AssistantMessage;
	expect(partial.content).toContainEqual({ type: "text", text: "Here is the first half of the answ" });
	expect(JSON.stringify(resumed.at(-1))).toContain("Continue exactly where it stopped");
	expect(session.agent.state.messages.at(-1)).toMatchObject({
		stopReason: "stop",
		content: expect.arrayContaining([{ type: "text", text: "er, and the second half." }]),
	});
});
