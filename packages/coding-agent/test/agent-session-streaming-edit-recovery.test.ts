/**
 * Regression: the native edit engine reports a final preview error mid-stream ("Streaming edit preview
 * failed"), the StreamingEditGuard aborts the run, and the whole prompt used to die. The guard now appends
 * the preview diagnostic and re-drives the turn so the model can read the file again and correct the patch.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessage, Context, Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { assistantMessage, useSessionHarness } from "./helpers/agent-session-8";

const emptyUsage = (): AssistantMessage["usage"] => ({
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

/** Concatenate the text of a user/developer/assistant LLM message. */
const messageText = (message: Message): string => {
	if (typeof message.content === "string") return message.content;
	let text = "";
	for (const block of message.content) {
		if (block.type === "text") text += block.text;
	}
	return text;
};

/**
 * Streams an `edit` call whose native preview fails (the diff context cannot match the file), then stays
 * open: in production the preview error lands mid-stream, so only the guard's abort can settle the run.
 */
function openFailingEditStream(): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const args = { path: "sample.txt", edits: [{ diff: "@@\n-missing\n+replacement\n" }] };
	const toolCall = { type: "toolCall" as const, id: "edit-call-1", name: "edit", arguments: args };
	const partial = assistantMessage([toolCall], { stopReason: "toolUse" });
	stream.push({ type: "start", partial });
	stream.push({ type: "toolcall_start", contentIndex: 0, partial });
	stream.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(args), partial });
	stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
	return stream;
}

/**
 * First-call stream with model identity: the model emits an `edit` tool call whose final native
 * preview will fail (the diff context cannot match the file), then the response stays open.
 */
const streamingEditFailureStream = (opts: {
	model: Model<Api>;
	args: Record<string, unknown>;
}): AssistantMessageEventStream => {
	const { model, args } = opts;
	const stream = new AssistantMessageEventStream();
	const toolCall = { type: "toolCall" as const, id: "edit-call-1", name: "edit", arguments: args };
	const partial: AssistantMessage = {
		role: "assistant",
		content: [toolCall],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: emptyUsage(),
		stopReason: "toolUse",
		timestamp: Date.now(),
	};
	stream.push({ type: "start", partial });
	stream.push({ type: "toolcall_start", contentIndex: 0, partial });
	const encoded = JSON.stringify(args);
	for (let offset = 0; offset < encoded.length; offset += 7) {
		stream.push({ type: "toolcall_delta", contentIndex: 0, delta: encoded.slice(offset, offset + 7), partial });
	}
	stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
	return stream;
};

/** Second-call stream: the re-driven turn answers with plain text. */
const textStream = (opts: { model: Model<Api>; text: string; gate?: Promise<void> }): AssistantMessageEventStream => {
	const { model, text, gate } = opts;
	const stream = new AssistantMessageEventStream();
	queueMicrotask(async () => {
		await gate;
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: Date.now(),
		};
		stream.push({ type: "start", partial: message });
		stream.push({ type: "text_start", contentIndex: 0, partial: message });
		stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
		stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
		stream.push({ type: "done", reason: "stop", message });
	});
	return stream;
};

describe("AgentSession streaming edit preview recovery", () => {
	const harness = useSessionHarness();

	it("aborts the failed preview, then re-drives the model with the diagnostic", async () => {
		await Bun.write(path.join(harness.cwd, "sample.txt"), "alpha\n");
		const settings = Settings.isolated({
			"edit.mode": "patch",
			"edit.streamingAbort": true,
			"todo.enabled": false,
			"advisor.enabled": false,
		});
		const editTool = new EditTool(
			{
				cwd: harness.cwd,
				enableLsp: false,
				settings,
				getSessionFile: () => null,
				getArtifactsDir: () => null,
				getSessionId: () => null,
				getPlanModeState: () => undefined,
			} as unknown as ToolSession,
			"patch",
		) as AgentTool;
		const mock = createMockModel({ responses: [{ content: ["Recovered."] }] });
		let calls = 0;
		const { session } = harness.create({
			mock,
			tools: [editTool],
			agent: {
				convertToLlm,
				streamFn: (model, context, options) =>
					calls++ === 0 ? openFailingEditStream() : mock.stream(model, context, options),
			},
			config: { settings },
		});
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "streaming-edit") notices.push(event.message);
		});

		await session.prompt("Fix sample.txt");
		await session.waitForIdle();

		// The guard re-drove the turn with a hidden developer prompt naming the diagnostic and the way out.
		expect(calls).toBe(2);
		const recoveryPrompt = mock.calls[0]?.context.messages
			.filter(m => m.role === "developer")
			.map(m => JSON.stringify(m.content))
			.find(text => text.includes("Streaming edit preview failed"));
		expect(recoveryPrompt).toContain("sample.txt");
		expect(recoveryPrompt).toContain("Read the target file again");
		expect(notices.join("\n")).toContain("attempt 1/2");

		const messages = session.agent.state.messages;
		const aborted = messages.find((m): m is AssistantMessage => m.role === "assistant" && m.stopReason === "aborted");
		expect(aborted?.errorMessage).toContain("Streaming edit preview failed");
		// The unexecuted edit call stays paired with its aborted placeholder.
		const placeholder = messages.find(m => m.role === "toolResult" && m.toolCallId === "edit-call-1");
		expect(JSON.stringify(placeholder)).toContain("Tool execution was aborted");
		const recoveryEntry = messages.find(m => m.role === "custom" && m.customType === "streaming-edit-recovery");
		expect(recoveryEntry).toMatchObject({ display: false });
		expect(messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "stop",
			content: [{ text: "Recovered." }],
		});
	}, 20_000);

	it("admits a steer into the streaming edit recovery run", async () => {
		await Bun.write(path.join(harness.cwd, "sample.txt"), "alpha\n");
		const settings = Settings.isolated({
			"edit.mode": "patch",
			"edit.streamingAbort": true,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"advisor.enabled": false,
		});
		const editTool = new EditTool(
			{
				cwd: harness.cwd,
				enableLsp: false,
				settings,
				getSessionFile: () => null,
				getArtifactsDir: () => null,
				getSessionId: () => null,
				getPlanModeState: () => undefined,
			} as unknown as ToolSession,
			"patch",
		) as AgentTool;
		const model = createMockModel({ provider: "anthropic", id: "claude-streaming-edit-recovery" }).model;
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		const contexts: Context[] = [];
		const recoveryStarted = Promise.withResolvers<void>();
		const releaseRecovery = Promise.withResolvers<void>();
		let call = 0;
		const { session } = harness.create({
			model,
			tools: [editTool],
			config: { settings },
			agent: {
				convertToLlm,
				streamFn: (streamModel, context) => {
					contexts.push(context);
					call += 1;
					if (call === 1) {
						return streamingEditFailureStream({
							model: streamModel,
							args: { path: "sample.txt", edits: [{ diff: "@@\n-missing\n+replacement\n" }] },
						});
					}
					if (call === 2) {
						recoveryStarted.resolve();
						return textStream({
							model: streamModel,
							text: "Recovered after preview failure.",
							gate: releaseRecovery.promise,
						});
					}
					return textStream({ model: streamModel, text: "Answered the recovery steer." });
				},
			},
		});
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "streaming-edit") notices.push(event.message);
		});

		const promptDone = session.prompt("Fix sample.txt");
		await withTimeout(recoveryStarted.promise, 2_000, "Streaming edit recovery never streamed");
		expect(session.agent.state.isStreaming).toBe(true);

		// The recovery continues the client prompt's turn, so a steer joins
		// that run instead of parking until the bracket drains and refusing.
		const admitted = await withTimeout(
			session.joinActiveTurn("steer the streaming edit recovery"),
			1_000,
			"Steer was not admitted into streaming edit recovery",
		).finally(() => releaseRecovery.resolve());
		expect(admitted).toBe(true);
		await promptDone;
		await session.waitForIdle();

		// The failed run was followed by recovery and steered model calls: the
		// guard re-drove the turn and the admitted steer received an answer.
		expect(call).toBe(3);

		// The second call carried the hidden recovery prompt as a developer
		// message naming the diagnostic and the way out.
		const secondContext = contexts.at(1);
		if (!secondContext) throw new Error("expected a second model call after the aborted preview");
		const recoveryPrompt = secondContext.messages.find(
			m => m.role === "developer" && messageText(m).includes("Streaming edit preview failed"),
		);
		expect(recoveryPrompt).toBeDefined();
		if (recoveryPrompt) {
			const text = messageText(recoveryPrompt);
			expect(text).toContain("sample.txt");
			expect(text).toContain("Read the target file again");
		}

		// The user saw a notice explaining the retry.
		expect(notices.join("\n")).toContain("attempt 1/2");

		const messages = session.agent.state.messages;
		const aborted = messages.find((m): m is AssistantMessage => m.role === "assistant" && m.stopReason === "aborted");
		expect(aborted).toBeDefined();
		expect(aborted?.errorMessage ?? "").toContain("Streaming edit preview failed");

		// The unexecuted edit call stays paired with its aborted placeholder.
		const placeholder = messages.find(m => m.role === "toolResult" && m.toolCallId === "edit-call-1");
		expect(placeholder).toBeDefined();
		expect(JSON.stringify(placeholder)).toContain("Tool execution was aborted");

		const recoveryEntry = messages.find(m => m.role === "custom" && m.customType === "streaming-edit-recovery");
		expect(recoveryEntry).toBeDefined();
		if (recoveryEntry && recoveryEntry.role === "custom") expect(recoveryEntry.display).toBe(false);

		const finalAssistant = messages.findLast(
			(m): m is AssistantMessage => m.role === "assistant" && m.stopReason === "stop" && !m.errorMessage,
		);
		if (!finalAssistant) throw new Error("expected a recovered final assistant message");
		expect(messages.some(m => m.role === "assistant" && messageText(m).includes("Recovered"))).toBe(true);
		expect(messageText(finalAssistant)).toContain("Answered the recovery steer");
	}, 20_000);
});
