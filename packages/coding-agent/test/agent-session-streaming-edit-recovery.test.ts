/**
 * Regression: the native edit engine reports a final preview error mid-stream ("Streaming edit preview
 * failed"), the StreamingEditGuard aborts the run, and the whole prompt used to die. The guard now appends
 * the preview diagnostic and re-drives the turn so the model can read the file again and correct the patch.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { assistantMessage, useSessionHarness } from "./helpers/agent-session-8";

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
});
