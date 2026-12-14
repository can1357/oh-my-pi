/**
 * Trailing finalization: the provider stream settles via `end(result)` without a `done`/`error`
 * event. The trailing message must still be appended, announced and replayed (#12543).
 */
import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type { AgentContext, AgentEvent, AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core/types";
import type { AssistantMessage, Context, Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createAssistantMessage, createUserMessage } from "./helpers";

/** A stream that ends at once with `result`: zero events. */
function zeroEventStream(result: AssistantMessage): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	stream.end(result);
	return stream;
}

/** A normal turn that ends the loop with a done event. */
function wrapUpStream(): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const message = createAssistantMessage([{ type: "text", text: "wrapped up" }], "stop");
	stream.push({ type: "start", partial: message });
	stream.push({ type: "done", reason: "stop", message });
	return stream;
}

/**
 * Runs the loop with a `ping` tool; provider call N is answered by `turns[N]`, later calls wrap up.
 * Returns the loop's messages, emitted events, executed tool calls and each provider call's context.
 */
async function runLoop(turns: (() => AssistantMessageEventStream)[]) {
	const executed: string[] = [];
	const contexts: Context[] = [];
	const events: AgentEvent[] = [];
	const tool: AgentTool = {
		name: "ping",
		label: "Ping",
		description: "Records executed tool calls",
		parameters: type({}) as unknown as AgentTool["parameters"],
		async execute(toolCallId) {
			executed.push(toolCallId);
			return { content: [{ type: "text", text: "pong" }], details: {} };
		},
	};
	const context: AgentContext = { systemPrompt: [""], messages: [], tools: [tool] };
	const streamFn = (_model: unknown, llmContext: Context) => {
		contexts.push(llmContext);
		return (turns[contexts.length - 1] ?? wrapUpStream)();
	};
	const stream = agentLoop(
		[createUserMessage("run the tool")],
		context,
		{
			model: createMockModel({ responses: [] }).model,
			convertToLlm: (messages: AgentMessage[]) =>
				messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[],
		},
		undefined,
		streamFn as never,
	);
	for await (const event of stream) events.push(event);
	return { messages: await stream.result(), events, executed, contexts };
}

const pingCall = (id: string) => ({ type: "toolCall" as const, id, name: "ping", arguments: {} });

describe("trailing finalization without done/error events (#12543)", () => {
	it("appends and announces a zero-event trailing turn", async () => {
		const trailing = createAssistantMessage([{ type: "text", text: "final answer" }], "stop");
		const { messages, events } = await runLoop([() => zeroEventStream(trailing)]);

		expect(messages.map(m => m.role)).toEqual(["user", "assistant"]);
		const assistantEvents = events.filter(
			e => (e.type === "message_start" || e.type === "message_end") && e.message.role === "assistant",
		);
		expect(assistantEvents.map(e => e.type)).toEqual(["message_start", "message_end"]);
	});

	it("keeps the zero-event trailing turn in the provider-replay context", async () => {
		const trailing = createAssistantMessage([pingCall("call-1")], "toolUse");
		const { executed, contexts } = await runLoop([() => zeroEventStream(trailing)]);

		expect(executed).toEqual(["call-1"]);
		expect(contexts).toHaveLength(2);
		// The replay must pair the assistant toolUse turn before its tool result.
		const replayRoles = contexts[1].messages.map(m => m.role);
		const toolResultIndex = replayRoles.indexOf("toolResult");
		expect(toolResultIndex).toBeGreaterThan(-1);
		expect(replayRoles.slice(0, toolResultIndex)).toContain("assistant");
	});
});

describe("trailing finalization of a transient stream error after completed tool calls", () => {
	/**
	 * Streams `ping` calls, then settles via `end(result)` with a transient stream-read error and
	 * no terminal event. Calls in `unfinished` get `toolcall_start` but never `toolcall_end`.
	 */
	function erroredToolTurn(finished: string[], unfinished: string[] = []) {
		return () => {
			const stream = new AssistantMessageEventStream();
			const output = createAssistantMessage([], "toolUse");
			stream.push({ type: "start", partial: output });
			for (const id of [...finished, ...unfinished]) {
				const toolCall = pingCall(id);
				output.content.push(toolCall);
				const contentIndex = output.content.length - 1;
				stream.push({ type: "toolcall_start", contentIndex, partial: output });
				if (finished.includes(id)) stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
			}
			output.stopReason = "error";
			output.errorMessage = "Error Code stream_read_error: stream_read_error";
			stream.end(output);
			return stream;
		};
	}

	it("dispatches completed tool calls like the done/error-event path", async () => {
		const { messages, executed, contexts } = await runLoop([erroredToolTurn(["call-1"])]);

		expect(executed).toEqual(["call-1"]);
		expect(contexts).toHaveLength(2);
		expect(messages.map(message => message.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
		expect(messages[1]).toMatchObject({
			stopReason: "toolUse",
			errorMessage: undefined,
			stopDetails: { type: "stream_interrupted_after_content" },
		});
	});

	it("drops a tool call that never finished streaming instead of dispatching it", async () => {
		const { messages, executed } = await runLoop([erroredToolTurn(["call-1"], ["call-2"])]);

		expect(executed).toEqual(["call-1"]);
		const recovered = messages[1] as AssistantMessage;
		expect(recovered.content.filter(block => block.type === "toolCall").map(block => block.id)).toEqual(["call-1"]);
	});
});
