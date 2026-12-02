import { describe, expect, it } from "bun:test";
import type { Message, Model, SimpleStreamOptions, ThinkingContent } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { GEMINI_HEADER_RUNAWAY_THRESHOLD } from "@oh-my-pi/pi-ai/utils/thinking-loop";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { assistantMessage, useSessionHarness } from "./helpers/agent-session-8";

function messageText(message: Message): string {
	if (typeof message.content === "string") return message.content;
	return message.content.map(block => (block.type === "text" ? block.text : "")).join("");
}

/**
 * A distinct planning runaway: each thought has a fresh title and new code anchors, so only the header-count guard
 * (not the similarity guard) catches it. Deltas yield so the guard's abort lands mid-stream; an uninterrupted run
 * ends with "Answer." prose so the empty-stop handler does not retry.
 */
function headerRunawayStream(model: Model, options?: SimpleStreamOptions) {
	const stream = new AssistantMessageEventStream();
	const thinking: ThinkingContent = { type: "thinking", thinking: "" };
	const partial = assistantMessage([thinking], { api: model.api, provider: model.provider, model: model.id });
	void (async () => {
		stream.push({ type: "start", partial });
		stream.push({ type: "thinking_start", contentIndex: 0, partial });
		for (let i = 0; i < GEMINI_HEADER_RUNAWAY_THRESHOLD + 2; i++) {
			const delta = `**Refining Stage ${i}**\n\nReworking module_${i} so handler_${i} routes Stage${i}Result through render_${i}.\n\n`;
			thinking.thinking += delta;
			stream.push({ type: "thinking_delta", contentIndex: 0, delta, partial });
			await Bun.sleep(0);
			if (options?.signal?.aborted) {
				return stream.push({ type: "error", reason: "aborted", error: { ...partial, stopReason: "aborted" } });
			}
		}
		stream.push({ type: "thinking_end", contentIndex: 0, content: thinking.thinking, partial });
		const message = { ...partial, content: [thinking, { type: "text" as const, text: "Answer." }] };
		stream.push({ type: "done", reason: "stop", message });
	})();
	return stream;
}

describe("AgentSession Gemini header-runaway interrupt", () => {
	const harness = useSessionHarness();

	/** Prompts a session on an openrouter model whose every reply is a header runaway ending in "Answer." prose. */
	async function run(options: { settings?: Record<string, unknown>; modelId?: string } = {}) {
		// The shared harness only holds an anthropic key; prompt preflight needs one for openrouter.
		harness.authStorage.keys.setRuntime("openrouter", "test-key");
		const mock = createMockModel({ provider: "openrouter", id: options.modelId ?? "google/gemini-3.5-flash" });
		const contexts: Message[][] = [];
		const { session, settings } = harness.create({
			model: mock.model,
			settings: {
				"model.loopGuard.enabled": true,
				"model.loopGuard.toolCallReminder": true,
				...options.settings,
			},
			agent: {
				convertToLlm,
				streamFn: (model, context, streamOptions) => {
					contexts.push(context.messages);
					return headerRunawayStream(model, streamOptions);
				},
			},
		});
		settings.setModelRole("default", `openrouter/${mock.model.id}`);
		const guardNotices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "loop-guard") guardNotices.push(event.source);
		});
		await session.prompt("Do the task");
		await session.waitForIdle();
		const messages = session.agent.state.messages;
		const answers = messages.flatMap(m => (m.role === "assistant" ? [m.content.at(-1)] : []));
		return { contexts, guardNotices, messages, answers };
	}

	it("interrupts the runaway once with a tool-call reminder, then lets the next reasoning run finish", async () => {
		const { contexts, guardNotices, answers } = await run();

		expect(contexts).toHaveLength(2);
		expect(guardNotices).toHaveLength(1);
		// The continuation carried the hidden reminder (custom -> developer) naming the header count.
		const reminder = contexts[1]
			.filter(m => m.role === "developer")
			.map(messageText)
			.find(text => /consecutive planning headers/.test(text));
		expect(reminder).toMatch(/tool call/);
		expect(reminder).toContain(String(GEMINI_HEADER_RUNAWAY_THRESHOLD));
		// The stalled reasoning-only turn was discarded, not replayed as loop fuel.
		expect(answers).toEqual([{ type: "text", text: "Answer." }]);
	});

	it.each([
		{ name: "the tool-call reminder setting is off", settings: { "model.loopGuard.toolCallReminder": false } },
		{ name: "the model is DeepSeek", modelId: "deepseek-reasoner" },
	])("does not interrupt when $name", async options => {
		const { contexts, guardNotices, messages, answers } = await run(options);

		expect(contexts).toHaveLength(1);
		expect(guardNotices).toEqual([]);
		expect(messages.some(m => m.role === "custom" && m.customType === "gemini-tool-call-reminder")).toBe(false);
		expect(answers).toEqual([{ type: "text", text: "Answer." }]);
	});
});
