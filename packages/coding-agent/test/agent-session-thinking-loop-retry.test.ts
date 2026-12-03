import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentOptions } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context, Message, ThinkingContent } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { withThinkingLoopGuard } from "@oh-my-pi/pi-ai/utils/thinking-loop";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { type CustomMessage, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";

const LOOP_PARAGRAPHS = [
	"I am now verifying the test module to guarantee there are no compile errors and the code is completely safe.",
	"I am now verifying the test module once more to ensure there are no compile errors and the code stays completely safe.",
	"I am now re-verifying the test module to confirm there are no compile errors and the code remains completely safe.",
];
const MODEL = { provider: "openrouter", id: "google/gemini-3.5-flash" };
const RECOVERED = [{ type: "text", text: "Recovered after retry." }];

type StreamFn = NonNullable<AgentOptions["streamFn"]>;

/** Thinking streamed in repeated chunks on every request, so the loop guard trips mid-stream and its continuation loops too. */
const chunkedThinkingLoop: StreamFn = (model, context, options) =>
	withThinkingLoopGuard(model, context, options, (_context, attemptOptions) => {
		const inner = new AssistantMessageEventStream();
		queueMicrotask(() => {
			const thinking: ThinkingContent = { type: "thinking", thinking: "" };
			const partial: AssistantMessage = { ...createAssistantMessage(""), content: [thinking] };
			inner.push({ type: "start", partial });
			inner.push({ type: "thinking_start", contentIndex: 0, partial });
			for (let index = 0; index < 12; index++) {
				if (attemptOptions?.signal?.aborted) return;
				const delta = `**Confirming Safety ${index}**\n\n${LOOP_PARAGRAPHS[index % LOOP_PARAGRAPHS.length]}\n\n\n`;
				thinking.thinking += delta;
				inner.push({ type: "thinking_delta", contentIndex: 0, delta, partial });
			}
			inner.push({ type: "thinking_end", contentIndex: 0, content: thinking.thinking, partial });
			inner.push({ type: "done", reason: "stop", message: partial });
		});
		return inner;
	});

/** A terminal error flagged only by its errorId, without transient wording. */
const errorIdOnlyThinkingLoop: StreamFn = () => {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() =>
		stream.push({
			type: "error",
			reason: "error",
			error: {
				...createAssistantMessage(""),
				content: [],
				stopReason: "error",
				errorMessage: "loop guard stopped repeated reasoning",
				errorId: AIError.create(AIError.Flag.ThinkingLoop),
			},
		}),
	);
	return stream;
};

/** Runs one prompt whose first `loops` attempts fail through `failure`, then recover. */
async function promptThroughLoops(failure: StreamFn, loops: number) {
	const recovery = createMockModel({ ...MODEL, handler: { content: ["Recovered after retry."] } });
	const contexts: Context[] = [];
	const models: string[] = [];
	const { session } = createTestSession({
		model: recovery.model,
		agent: {
			convertToLlm,
			streamFn: (model, context, options) => {
				contexts.push(context);
				models.push(`${model.provider}/${model.id}`);
				return contexts.length <= loops
					? failure(model, context, options)
					: recovery.stream(model, context, options);
			},
		},
		settings: {
			"retry.enabled": true,
			"retry.baseDelayMs": 0,
			"retry.maxDelayMs": 5_000,
			"retry.maxRetries": loops,
			"retry.modelFallback": false,
			"todo.enabled": false,
			"model.loopGuard.enabled": true,
			modelRoles: { default: `${MODEL.provider}/${MODEL.id}` },
		},
	});
	mockSchedulerWaitWithClock();
	const retryStarts: Array<Extract<AgentSessionEvent, { type: "auto_retry_start" }>> = [];
	const retryEnds: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
	session.subscribe(event => {
		if (event.type === "auto_retry_start") retryStarts.push(event);
		if (event.type === "auto_retry_end") retryEnds.push(event);
	});
	await session.prompt("Trigger thinking loop");
	await session.waitForIdle();

	const messages = session.agent.state.messages;
	const assistants = messages.filter((message): message is AssistantMessage => message.role === "assistant");
	expect(models).toEqual(Array(loops + 1).fill(`${MODEL.provider}/${MODEL.id}`));
	// The failed attempts are dropped: only the recovered turn remains.
	expect(assistants).toHaveLength(1);
	expect(assistants[0]).toMatchObject({ stopReason: "stop", content: RECOVERED });
	expect(assistants[0].errorMessage).toBeUndefined();
	expect(retryStarts).toHaveLength(loops);
	for (const event of retryStarts) expect(AIError.is(event.errorId, AIError.Flag.ThinkingLoop)).toBe(true);
	return {
		contexts,
		retryEnds,
		redirects: messages.filter(
			(message): message is CustomMessage =>
				message.role === "custom" && message.customType === "thinking-loop-redirect",
		),
	};
}

function redirectNotices(context: Context): Message[] {
	return context.messages.filter(
		message =>
			message.role === "developer" &&
			(typeof message.content === "string"
				? message.content
				: message.content.map(part => (part.type === "text" ? part.text : "")).join("")
			).includes("thinking_loop_detected"),
	);
}

describe("AgentSession thinking-loop retry", () => {
	afterEach(async () => {
		vi.restoreAllMocks();
		await disposeTestSessions();
	});

	it("drops a chunked thinking-loop error and retries the turn", async () => {
		const { contexts, retryEnds } = await promptThroughLoops(chunkedThinkingLoop, 1);
		expect(contexts).toHaveLength(2);
		expect(retryEnds).toHaveLength(1);
		expect(retryEnds[0]).toMatchObject({ type: "auto_retry_end", success: true, attempt: 1 });
		expect(retryEnds[0].retryErrors).toBeArray();
	});

	it.each([1, 2])(
		"retries an errorId-only thinking loop %i time(s), injecting a redirect notice per retry",
		async loops => {
			const { contexts, redirects } = await promptThroughLoops(errorIdOnlyThinkingLoop, loops);
			expect(contexts).toHaveLength(loops + 1);
			expect(redirectNotices(contexts[loops])).toHaveLength(loops);
			expect(redirects).toHaveLength(loops);
			for (const redirect of redirects) {
				expect(redirect).toMatchObject({ display: false, attribution: "agent" });
				expect(redirect.content).toBeString();
				expect(redirect.content).toContain("thinking_loop_detected");
			}
		},
	);
});
