import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type { AgentEvent, AgentTool } from "@oh-my-pi/pi-agent-core/types";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createAssistantMessage, createUserMessage } from "./helpers";
import { toLlm } from "./helpers/uagent2";

/** Streams one tool call's argument `deltas`, then completes it (or fails the stream); records the receiver's calls. */
async function streamToolArgs(deltas: string[], fail: boolean) {
	const seen = { pushes: [] as string[], ends: [] as unknown[], cancels: 0 };
	const tool: AgentTool = {
		name: "streaming-tool",
		label: "Streaming tool",
		description: "Streams its arguments",
		parameters: type({ value: "string" }),
		openArgStream: init => ({
			push(delta) {
				seen.pushes.push(delta);
				init.emit({ delta });
			},
			end(args) {
				seen.ends.push(args);
			},
			cancel() {
				seen.cancels++;
			},
		}),
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	};
	const mock = createMockModel({ responses: [{ content: ["finished"] }] });
	let calls = 0;
	const streamFn: typeof mock.stream = (...args) => {
		if (calls++ > 0) return mock.stream(...args);
		const toolCall = { type: "toolCall" as const, id: "call-1", name: tool.name, arguments: { value: "hello" } };
		const partial: AssistantMessage = fail
			? { ...createAssistantMessage([toolCall], "error"), errorMessage: "provider failed" }
			: createAssistantMessage([toolCall], "toolUse");
		const response = new AssistantMessageEventStream();
		response.push({ type: "start", partial });
		response.push({ type: "toolcall_start", contentIndex: 0, partial });
		for (const delta of deltas) response.push({ type: "toolcall_delta", contentIndex: 0, delta, partial });
		if (fail) {
			response.push({ type: "error", reason: "error", error: partial });
		} else {
			response.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
			response.push({ type: "done", reason: "toolUse", message: partial });
		}
		return response;
	};
	const events: AgentEvent[] = [];
	const context = { systemPrompt: [""], messages: [], tools: [tool] };
	const run = agentLoop(
		[createUserMessage("run")],
		context,
		{ model: mock.model, convertToLlm: toLlm },
		undefined,
		streamFn,
	);
	for await (const event of run) events.push(event);
	await run.result();
	return { ...seen, updates: events.filter(event => event.type === "tool_stream_update") };
}

describe("streamed tool arguments", () => {
	it("forwards deltas, final arguments, and projected updates", async () => {
		const deltas = ['{"value":', '"hello"', "}"];
		const seen = await streamToolArgs(deltas, false);
		expect(seen.pushes).toEqual(deltas);
		expect(seen.ends).toEqual([{ value: "hello" }]);
		expect(seen.cancels).toBe(0);
		expect(seen.updates).toEqual(
			deltas.map(delta => ({
				type: "tool_stream_update",
				toolCallId: "call-1",
				toolName: "streaming-tool",
				update: { delta },
			})),
		);
	});

	it("cancels an unfinished receiver exactly once on a stream error", async () => {
		const seen = await streamToolArgs(['{"value":"half'], true);
		expect(seen.pushes).toEqual(['{"value":"half']);
		expect(seen.ends).toEqual([]);
		expect(seen.cancels).toBe(1);
	});
});
