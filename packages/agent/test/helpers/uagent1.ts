import { type ProxyAssistantMessageEvent, type ProxyStreamOptions, streamProxy } from "@oh-my-pi/pi-agent-core/proxy";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core/types";
import type { AssistantMessage, AssistantMessageEvent, Message, Model, ToolCall } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { expect } from "bun:test";

export const proxyModel: Model = buildModel({
	id: "test-model",
	name: "Test Model",
	api: "openai",
	provider: "test",
	baseUrl: "http://localhost:0",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 4096,
	maxTokens: 1024,
});

export const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** `{"command":"ls"}` split into deltas that each stay below the argument-parse throttle gate. */
export const THROTTLED_LS_DELTAS: ProxyAssistantMessageEvent[] = [
	"{",
	'"c',
	"om",
	"ma",
	"nd",
	'":',
	'"l',
	's"',
	"}",
].map(delta => ({ type: "toolcall_delta", contentIndex: 0, delta }));

/**
 * Streams `events` through `streamProxy` as one SSE body, draining the stream
 * (each event goes to `observe` as it arrives) before resolving its result.
 */
export async function runProxy(
	events: ProxyAssistantMessageEvent[],
	options: Partial<ProxyStreamOptions> = {},
	observe?: (event: AssistantMessageEvent) => void,
	model = proxyModel,
): Promise<{ events: AssistantMessageEvent[]; result: AssistantMessage }> {
	const body = events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
	const stream = streamProxy(
		model,
		{ messages: [{ role: "user", content: "hello", timestamp: Date.now() }] },
		{ proxyUrl: "http://localhost:0", authToken: "test", fetch: async () => new Response(body), ...options },
	);
	const seen: AssistantMessageEvent[] = [];
	for await (const event of stream) {
		observe?.(event);
		seen.push(event);
	}
	return { events: seen, result: await stream.result() };
}

export function firstToolCall(message: AssistantMessage): ToolCall {
	const toolCall = message.content.find((c): c is ToolCall => c.type === "toolCall");
	expect(toolCall).toBeDefined();
	return toolCall!;
}

/** Passes the standard LLM roles through unchanged. */
export const llmMessages = (messages: AgentMessage[]): Message[] =>
	messages.filter(m => m.role === "user" || m.role === "assistant" || m.role === "toolResult") as Message[];
