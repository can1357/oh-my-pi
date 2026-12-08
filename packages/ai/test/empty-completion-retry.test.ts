import { assistant as replayedAssistant } from "./helpers/tai7";
/**
 * Contracts for replay-safe provider retries: empty and transient pre-output
 * attempts are bounded and discarded, while emitted content commits an attempt
 * so output is never duplicated.
 */
import { describe, expect, it } from "bun:test";
import type { AssistantMessage, AssistantMessageEvent, Context, ToolCall } from "@oh-my-pi/pi-ai/types";
import {
	MAX_EMPTY_COMPLETION_RETRIES,
	type ReplaySafeStreamRetryPolicy,
	type StreamRetryOptions,
	withReplaySafeStreamRetry,
} from "@oh-my-pi/pi-ai/utils/empty-completion-retry";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";

import { createCodexModel } from "./helpers";
import { usage } from "./helpers/tai7";

const context: Context = { messages: [] };

function assistant(texts: string[] = []): AssistantMessage {
	return replayedAssistant(
		texts.map(text => ({ type: "text" as const, text })),
		{
			api: "openai-completions",
			provider: "test",
			model: "test-model",
			timestamp: 1,
			usage: usage(),
		},
	);
}

function streamFromEvents(events: AssistantMessageEvent[]): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	for (const event of events) stream.push(event);
	return stream;
}

type Attempt = () => AssistantMessageEventStream;
const providerErrors = { retryProviderErrors: true, maxProviderErrorRetries: 1 };
const emptyRetries = { retryEmptyCompletion: true };
const hello: AssistantMessage["content"] = [{ type: "text", text: "hello" }];

function retry(
	factory: (attempt: number) => AssistantMessageEventStream,
	policy: ReplaySafeStreamRetryPolicy = emptyRetries,
	options: StreamRetryOptions = {},
) {
	let attempts = 0;
	const waits: number[] = [];
	const stream = withReplaySafeStreamRetry(
		createCodexModel("gpt-5"),
		context,
		{
			providerRetryWait: async ms => void waits.push(ms),
			...options,
		},
		() => factory(++attempts),
		policy,
	);
	return { stream, waits, attempts: () => attempts };
}

function attempt(message: AssistantMessage, events: AssistantMessageEvent[] = []): AssistantMessageEventStream {
	return streamFromEvents([
		{ type: "start", partial: message },
		...events,
		message.stopReason === "error"
			? { type: "error", reason: "error", error: message }
			: { type: "done", reason: "stop", message },
	]);
}

function emptyAttempt(): AssistantMessageEventStream {
	return attempt(assistant());
}

function eosOnlyAttempt(): AssistantMessageEventStream {
	return attempt({ ...assistant(), usage: usage({ output: 1, totalTokens: 1 }) });
}

function textEvents(message: AssistantMessage, text: string): AssistantMessageEvent[] {
	return [
		{ type: "text_start", contentIndex: 0, partial: message },
		{ type: "text_delta", contentIndex: 0, delta: text, partial: message },
		{ type: "text_end", contentIndex: 0, content: text, partial: message },
	];
}

function contentAttempt(): AssistantMessageEventStream {
	const message = assistant(["hello"]);
	return attempt(message, textEvents(message, "hello"));
}

function socketFailure(texts?: string[], billed = usage()): AssistantMessage {
	return {
		...assistant(texts),
		usage: billed,
		stopReason: "error",
		errorMessage: "The socket connection was closed unexpectedly",
	};
}

function toolEvents(message: AssistantMessage, toolCall: ToolCall, delta: string): AssistantMessageEvent[] {
	return [
		{ type: "toolcall_start", contentIndex: 0, partial: message },
		{ type: "toolcall_delta", contentIndex: 0, delta, partial: message },
		{ type: "toolcall_end", contentIndex: 0, toolCall, partial: message },
	];
}

async function drain(stream: AssistantMessageEventStream): Promise<AssistantMessageEvent[]> {
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

describe("withReplaySafeStreamRetry", () => {
	it.each([
		["empty completions", emptyAttempt, MAX_EMPTY_COMPLETION_RETRIES],
		["an EOS-only completion", eosOnlyAttempt, 1],
	] as const)("discards %s and delivers the first content", async (_label, scenario, failures) => {
		const run = retry(n => (n <= failures ? scenario() : contentAttempt()));
		const events = await drain(run.stream);
		expect(run.attempts()).toBe(failures + 1);
		expect(run.waits).toHaveLength(failures);
		if (scenario === eosOnlyAttempt) expect(run.waits).toEqual([500]);
		expect(events.map(event => event.type)).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
		expect((await run.stream.result()).content).toEqual(hello);
	});

	it("delivers the empty completion after exhausting the retry cap", async () => {
		const run = retry(emptyAttempt);
		expect((await drain(run.stream)).map(event => event.type)).toEqual(["start", "done"]);
		expect(run.attempts()).toBe(MAX_EMPTY_COMPLETION_RETRIES + 1);
		expect(run.waits).toHaveLength(MAX_EMPTY_COMPLETION_RETRIES);
		expect((await run.stream.result()).content).toEqual([]);
	});

	it("does not retry an empty pause_turn", async () => {
		const run = retry(() => attempt({ ...assistant(), stopDetails: { type: "pause_turn" } }));
		expect((await drain(run.stream)).map(event => event.type)).toEqual(["start", "done"]);
		expect(run.attempts()).toBe(1);
		expect(run.waits).toEqual([]);
		expect((await run.stream.result()).stopDetails).toEqual({ type: "pause_turn" });
	});

	it("commits on a thinking delta, even without visible text", async () => {
		const message = assistant();
		const run = retry(() =>
			attempt(message, [{ type: "thinking_delta", contentIndex: 0, delta: "pondering", partial: message }]),
		);
		expect((await drain(run.stream)).map(event => event.type)).toEqual(["start", "thinking_delta", "done"]);
		expect(run.attempts()).toBe(1);
	});

	it("propagates a non-abort backoff failure instead of masking it as an empty result", async () => {
		const run = retry(emptyAttempt, emptyRetries, {
			providerRetryWait: async () => {
				throw new Error("wait boom");
			},
		});
		await expect(drain(run.stream)).rejects.toThrow("wait boom");
	});

	it("delivers an empty result aborted during backoff without counting it twice", async () => {
		const controller = new AbortController();
		const discarded: AssistantMessage[] = [];
		const run = retry(eosOnlyAttempt, emptyRetries, {
			signal: controller.signal,
			providerRetryWait: async () => {
				controller.abort();
				throw new Error("aborted");
			},
			onDiscardedAttempt: message => void discarded.push(message),
		});
		expect((await drain(run.stream)).at(-1)?.type).toBe("done");
		expect((await run.stream.result()).content).toEqual([]);
		expect(run.attempts()).toBe(1);
		expect(discarded).toEqual([]);
	});

	it("discards buffered thinking markers from a retried empty attempt", async () => {
		const partial = assistant();
		const run = retry(n =>
			n === 1 ? attempt(partial, [{ type: "thinking_start", contentIndex: 0, partial }]) : contentAttempt(),
		);
		expect((await drain(run.stream)).map(event => event.type)).toEqual([
			"start",
			"text_start",
			"text_delta",
			"text_end",
			"done",
		]);
		expect(run.attempts()).toBe(2);
	});

	it("yields committed output before the provider emits a terminal event", async () => {
		const message = assistant(["streamed"]);
		const inner = new AssistantMessageEventStream();
		const run = retry(() => inner);
		const iterator = run.stream[Symbol.asyncIterator]();
		inner.push({ type: "start", partial: message });
		inner.push({ type: "text_delta", contentIndex: 0, delta: "streamed", partial: message });
		expect((await iterator.next()).value?.type).toBe("start");
		expect((await iterator.next()).value?.type).toBe("text_delta");
		inner.push({ type: "done", reason: "stop", message });
		expect((await iterator.next()).value?.type).toBe("done");
		expect(run.waits).toEqual([]);
	});

	it.each([false, true])("transient error replay after text is committed: %s", async committed => {
		const message = socketFailure(committed ? ["partial"] : []);
		const events = committed ? textEvents(message, "partial").slice(0, 2) : [];
		const run = retry(n => (n === 1 ? attempt(message, events) : contentAttempt()), providerErrors);
		const received = await drain(run.stream);
		const result = await run.stream.result();
		expect(run.attempts()).toBe(committed ? 1 : 2);
		expect(received.filter(event => event.type === "start")).toHaveLength(1);
		expect(received.at(-1)?.type).toBe(committed ? "error" : "done");
		expect(result.stopReason).toBe(committed ? "error" : "stop");
		expect(result.content).toEqual(committed ? [{ type: "text", text: "partial" }] : hello);
	});

	it("settles the outer stream when the attempt factory throws synchronously", async () => {
		const error = new Error("explicit prompt caching is unsupported");
		const run = retry(() => {
			throw error;
		}, providerErrors);
		await expect(run.stream.result()).rejects.toBe(error);
	});

	// String-arg hosts emit `{}` as a delta, unlike hosts that stream an empty placeholder.
	it.each(["", "{}"])("handles a transient failure after tool arguments %j", async delta => {
		const tool: ToolCall = { type: "toolCall", id: "call-1", name: "read", arguments: {} };
		const committed = delta !== "";
		const message = { ...socketFailure(), content: committed ? [tool] : [] };
		const run = retry(
			n => (n === 1 ? attempt(message, toolEvents(message, tool, delta)) : contentAttempt()),
			providerErrors,
		);
		const types = (await drain(run.stream)).map(event => event.type);
		const result = await run.stream.result();
		expect(run.attempts()).toBe(committed ? 1 : 2);
		expect(types.includes("toolcall_start")).toBe(committed);
		expect(types.includes("toolcall_end")).toBe(committed);
		expect(types.at(-1)).toBe(committed ? "error" : "done");
		expect(result.stopReason).toBe(committed ? "error" : "stop");
		expect(result.content).toEqual(committed ? [tool] : hello);
	});

	it("treats non-empty tool arguments as content even without text", async () => {
		const tool: ToolCall = { type: "toolCall", id: "call-1", name: "read", arguments: { path: "/x" } };
		const message = { ...assistant(), content: [tool] };
		const run = retry(() => attempt(message, toolEvents(message, tool, '{"path":"/x"}')));
		await drain(run.stream);
		expect(run.attempts()).toBe(1);
		expect((await run.stream.result()).content).toEqual([tool]);
	});

	it("reports usage from each discarded attempt", async () => {
		const discarded: Array<{ reason: string; message: AssistantMessage }> = [];
		const failed = socketFailure([], usage({ input: 12, totalTokens: 12 }));
		const script: Attempt[] = [eosOnlyAttempt, () => attempt(failed), contentAttempt];
		const run = retry(
			n => script[n - 1]!(),
			{ ...providerErrors, ...emptyRetries },
			{
				onDiscardedAttempt: (message, reason) => void discarded.push({ reason, message }),
			},
		);
		await drain(run.stream);
		expect(discarded.map(entry => entry.reason)).toEqual(["empty-completion", "provider-error"]);
		expect(discarded[0]?.message.usage.output).toBe(1);
		expect(discarded[1]?.message).toBe(failed);
	});

	it("reports tokenless discarded attempts only if they carry a charge", async () => {
		const charged = socketFailure([], usage({ aiu: { nano: 5_000 } }));
		const discarded: AssistantMessage[] = [];
		const script: Attempt[] = [() => attempt(socketFailure()), () => attempt(charged), contentAttempt];
		const run = retry(
			n => script[n - 1]!(),
			{ ...providerErrors, maxProviderErrorRetries: 2 },
			{
				onDiscardedAttempt: message => void discarded.push(message),
			},
		);
		await drain(run.stream);
		expect(run.attempts()).toBe(3);
		expect(discarded).toEqual([charged]);
	});
});
