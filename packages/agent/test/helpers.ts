import type { AgentToolContext, ToolCallContext } from "@oh-my-pi/pi-agent-core/types";
import type { AssistantMessage, Model, Usage, UserMessage } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

export * from "./helpers/queued-message-preparation";

/** Resolves on the next macrotask, after already-queued promise jobs and I/O callbacks. */
export function afterQueuedJobs(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

/** Creates a Codex model whose provider policy enables Harmony leak mitigation. */
export function createHarmonyMitigationModel(): Model<"openai-codex-responses"> {
	return buildModel({
		id: "gpt-5.4",
		name: "GPT-5.4",
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://chatgpt.example/backend-api",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 272000,
		maxTokens: 128000,
	});
}

/** A tool context carrying the loop's call context as `toolCall`, the field hosts (coding-agent) declare. */
interface HostToolContext extends AgentToolContext {
	toolCall?: ToolCallContext;
}

/** `getToolContext` handing each tool its loop call context, as hosts do. */
export function withToolCall(toolCall?: ToolCallContext): AgentToolContext {
	const context: HostToolContext = { toolCall };
	return context;
}

/** The `earlierSettled` of the call a tool runs for; the loop config must use {@link withToolCall}. */
export function earlierSettledOf(context: AgentToolContext | undefined) {
	const host: HostToolContext | undefined = context;
	const earlierSettled = host?.toolCall?.earlierSettled;
	if (!earlierSettled) throw new Error("the loop config must hand tools their call context (withToolCall)");
	return earlierSettled;
}

/** Creates a timestamped user message for agent-loop tests. */
export function createUserMessage(text: string): UserMessage {
	return { role: "user", content: text, timestamp: Date.now() };
}

/** Creates a timestamped mock assistant message with zero usage. */
export function createAssistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "mock",
		provider: "mock",
		model: "mock-model",
		usage: createUsage(),
		stopReason,
		timestamp: Date.now(),
	};
}

function createUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}
