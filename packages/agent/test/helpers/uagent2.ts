import { afterEach, beforeEach } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AssistantMessage, Context, Message, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { Agent, type AgentOptions } from "../../src/agent";
import type { SessionMessageEntry } from "../../src/compaction/entries";
import type { AgentMessage, AgentTool } from "../../src/types";
import { createAssistantMessage } from "../helpers";

/** Passes the LLM roles of an agent transcript through unchanged. */
export function toLlm(messages: AgentMessage[]): Message[] {
	return messages.filter((m): m is Message => m.role === "user" || m.role === "assistant" || m.role === "toolResult");
}

/** Sets an env var; `undefined` deletes it. */
export function setEnv(key: string, value: string | undefined): void {
	if (value === undefined) delete Bun.env[key];
	else Bun.env[key] = value;
}

/** Runs `fn` with `key` set to `value`, restoring the previous value afterwards. */
export async function withEnv(key: string, value: string | undefined, fn: () => unknown): Promise<void> {
	const saved = Bun.env[key];
	setEnv(key, value);
	try {
		await fn();
	} finally {
		setEnv(key, saved);
	}
}

/** Runs `run` with `env` applied, restoring every value and resetting dependent caches before and after it. */
export async function withEnvValues<T>(
	env: Record<string, string | undefined>,
	run: () => Promise<T>,
	reset: () => void = () => {},
): Promise<T> {
	const previous = Object.keys(env).map(key => [key, Bun.env[key]] as const);
	const apply = (entries: Iterable<readonly [string, string | undefined]>) => {
		for (const [key, value] of entries) setEnv(key, value);
		reset();
	};
	apply(Object.entries(env));
	try {
		return await run();
	} finally {
		apply(previous);
	}
}

/** Runs every test of the calling scope without `PI_DIALECT`, so native tool calling is in effect. */
export function clearDialectPerTest(): void {
	let saved: string | undefined;
	beforeEach(() => {
		saved = Bun.env.PI_DIALECT;
		delete Bun.env.PI_DIALECT;
	});
	afterEach(() => setEnv("PI_DIALECT", saved));
}

/** Zero usage with `overrides` applied. */
export function usage(overrides: Partial<Usage> = {}): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		...overrides,
	};
}

/** A tool with one string `arg` (plus `extra` when asked) that answers "ok". */
export function okTool(name: string, description = `${name} tool`, extraArg = false): AgentTool {
	const parameters = extraArg ? type({ arg: "string", extra: "string" }) : type({ arg: "string" });
	return {
		name,
		label: name,
		description,
		parameters: parameters as unknown as AgentTool["parameters"],
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	};
}

/** A settled plain-text "ok" assistant reply, optionally carrying request controls. */
export function okReply(requestControls?: AssistantMessage["requestControls"]): AssistantMessage {
	return { ...createAssistantMessage([{ type: "text", text: "ok" }]), ...(requestControls && { requestControls }) };
}

/** An Agent over a stub stream that records each request context and answers with `replies` in turn, then {@link okReply}. */
export function recordingAgent(
	tools: AgentTool[],
	replies: AssistantMessage[] = [],
	options: AgentOptions = {},
): { agent: Agent; contexts: Context[] } {
	const contexts: Context[] = [];
	const agent = new Agent({
		...options,
		initialState: { model: createMockModel(), systemPrompt: ["system"], tools, ...options.initialState },
		streamFn: (_model, context) => {
			contexts.push(context);
			const message = replies[contexts.length - 1] ?? okReply();
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => stream.push({ type: "done", reason: "stop", message }));
			return stream;
		},
	});
	return { agent, contexts };
}

let seq = 0;

/** Wraps a message in a session entry with a unique id. */
export function messageEntry(message: AgentMessage): SessionMessageEntry {
	return { type: "message", id: `entry-${seq++}`, parentId: null, timestamp: new Date().toISOString(), message };
}

/** A successful text tool result with a unique call id. */
export function toolResult(toolName: string, text: string, extra?: Partial<ToolResultMessage>): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: `call-${seq++}`,
		toolName,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: Date.now(),
		...extra,
	};
}
