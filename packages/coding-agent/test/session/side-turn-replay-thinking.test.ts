import { describe, expect, it } from "bun:test";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, ToolCall } from "@oh-my-pi/pi-ai";
import { convertMessages } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { AgentSessionConfig } from "../../src/session/agent-session-types";
import { btwPromptMessage, runBtwTurn } from "../../src/session/btw-turn";
import { assistantMessage, stubTool, userMessage, useSessionHarness } from "../helpers/agent-session-8";
import { emptyUsage } from "../helpers/retry-fallback-harness";

const harness = useSessionHarness();

const gatewayModel = (id: string) =>
	buildModel({
		id,
		name: id,
		provider: "litellm",
		api: "openai-completions",
		baseUrl: "http://localhost:4000/v1",
		reasoning: true,
		input: ["text"],
		contextWindow: 1_000_000,
		maxTokens: 64_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	});

/**
 * A working main session and the side topic answering messages sent meanwhile. Every side reply is signed
 * `sig-side-<n>`, `n` counting requests; `ask` returns the signatures and text its last request sent.
 */
function workingSession(modelId: string, config?: Partial<AgentSessionConfig>) {
	const model = gatewayModel(modelId);
	const signed = (signature: string, timestamp: number): AssistantMessage => ({
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "Considering.", thinkingSignature: signature },
			{ type: "text", text: `Reply ${signature}` },
		],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: emptyUsage(),
		stopReason: "stop",
		timestamp,
	});
	const wires: string[] = [];
	let nextCall: ToolCall | undefined;
	const sideStreamFn: StreamFn = (_model, context) => {
		wires.push(JSON.stringify(convertMessages(model, context, model.compat)));
		const message = signed(`sig-side-${wires.length}`, 1_000 + wires.length);
		if (nextCall) {
			message.content.push(nextCall);
			message.stopReason = "toolUse";
			nextCall = undefined;
		}
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() =>
			stream.push({ type: "done", reason: message.stopReason === "toolUse" ? "toolUse" : "stop", message }),
		);
		return stream;
	};
	const { session, agent } = harness.create({
		model,
		messages: [userMessage("Build the page."), signed("sig-main", 2)],
		config: {
			sideStreamFn,
			sideTools: { names: () => ["read"], create: () => ({ tools: [stubTool("read")] }) },
			...config,
		},
	});
	const replay: Message[] = [];
	const ask = async (question: string, call?: ToolCall) => {
		nextCall = call;
		const { messages } = await runBtwTurn(session, {
			question,
			replay: [...replay],
			working: true,
			conversationKey: "btw:topic:0",
			onTextDelta: () => {},
			signal: new AbortController().signal,
		});
		replay.push(btwPromptMessage(question, undefined, { working: true }, 1_000), ...messages);
		const wire = wires.at(-1)!;
		return {
			wire,
			signatures: Array.from(wire.matchAll(/"signature":"([^"]+)"/g), match => match[1]),
		};
	};
	return { agent, ask };
}

describe("signed thinking of replayed side turns", () => {
	it("goes back only while main's messages before it are the ones it was signed after", async () => {
		const { agent, ask } = workingSession("claude-opus-5-6");
		// Two requests: a lookup round (sig-side-1), then the answer (sig-side-2).
		const lookup = await ask("What colour?", { type: "toolCall", id: "c1", name: "read", arguments: {} });
		// The round in progress keeps its own thinking.
		expect(lookup.signatures).toEqual(["sig-main", "sig-side-1"]);
		expect((await ask("Sure?")).signatures).toEqual(["sig-main", "sig-side-1", "sig-side-2"]);

		agent.appendMessage(userMessage("Main moved on."));
		const advanced = await ask("And now?");
		expect(advanced.signatures).toEqual(["sig-main"]);
		// Only the thinking goes: the earlier answers and the lookup still read back.
		expect(advanced.wire).toContain("Reply sig-side-2");
		expect(advanced.wire).toContain("Reply sig-side-3");
		expect(advanced.wire).toContain('"tool_call_id":"c1"');

		// Main stood still since: that answer's thinking is valid, the older ones stay dropped.
		expect((await ask("Still?")).signatures).toEqual(["sig-main", "sig-side-4"]);

		// Main's reply in progress is part of the prefix too.
		agent.state.streamMessage = assistantMessage("Working on");
		expect((await ask("Streaming?")).signatures).toEqual(["sig-main"]);
		agent.state.streamMessage = assistantMessage("Working on the header");
		expect((await ask("Further?")).signatures).toEqual(["sig-main"]);
	});

	it("is dropped when a context transform hides where the side turn starts", async () => {
		const { ask } = workingSession("claude-opus-5-6", {
			// `structuredClone` drops the symbol-keyed boundary, as an extension rewriting every message does.
			transformContext: async messages => structuredClone(messages),
		});
		await ask("First?");
		const second = await ask("Second?");
		expect(second.signatures).not.toContain("sig-side-1");
		expect(second.wire).toContain("Reply sig-side-1");
	});

	it("keeps going back after main advances on a model whose thinking is not bound to its prefix", async () => {
		const { agent, ask } = workingSession("claude-sonnet-4-6");
		await ask("First?");
		agent.appendMessage(userMessage("Main moved on."));
		expect((await ask("Second?")).signatures).toEqual(["sig-main", "sig-side-1"]);
	});
});
