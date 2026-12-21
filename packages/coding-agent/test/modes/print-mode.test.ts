/**
 * Contract: `--mode json` output stays linear in conversation size. Streaming
 * `message_update` events must not re-serialize the in-progress message, and
 * printed messages must not carry provider-opaque replay payloads (encrypted
 * reasoning history), which previously produced multi-GB transcripts.
 */
import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { printableEvent } from "../../src/modes/print-mode";
import type { AgentSessionEvent } from "../../src/session/agent-session";

const assistant: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "hello" }],
	api: "openai-responses",
	provider: "openai",
	model: "gpt-test",
	usage: {} as AssistantMessage["usage"],
	stopReason: "stop",
	timestamp: 1,
	providerPayload: { type: "openaiResponsesHistory", provider: "openai", dt: true, items: [{ big: "blob" }] },
};

const wire = (event: AgentSessionEvent): unknown => JSON.parse(JSON.stringify(printableEvent(event)));

describe("printableEvent", () => {
	it.each([
		[
			{ type: "text_delta", contentIndex: 0, delta: "hel", partial: assistant },
			{ type: "text_delta", contentIndex: 0, delta: "hel" },
		],
		[
			{ type: "done", reason: "stop", message: assistant },
			{ type: "done", reason: "stop" },
		],
	] as const)("does not repeat message history in %o", (assistantMessageEvent, expected) => {
		expect(wire({ type: "message_update", message: assistant, assistantMessageEvent })).toEqual({
			type: "message_update",
			assistantMessageEvent: expected,
		});
	});

	it("strips provider replay history from message_end and agent_end without dropping visible content", () => {
		const { providerPayload: _payload, ...visible } = assistant;
		expect(wire({ type: "message_end", message: assistant })).toEqual({ type: "message_end", message: visible });
		const terminal = wire({ type: "agent_end", messages: [assistant, assistant] }) as {
			type: string;
			messages: unknown[];
		};
		expect(terminal.type).toBe("agent_end");
		expect(terminal.messages).toEqual([visible, visible]);
	});
});
