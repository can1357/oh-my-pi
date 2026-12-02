import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { kStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { TranscriptEntry } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { blockText } from "../../helpers/transcript-text";
import { assistantMessage, messageUpdate, toolEnd, useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();

const isCard = (entry: TranscriptEntry | undefined) => entry?.kind === "tool" && entry.tool.call !== undefined;

function fixture() {
	const ctx = createInteractiveModeContext({ streamingMessage: assistantMessage([]) });
	ctx.streaming = ctx.presentAssistant();
	const controller = new EventController(ctx);
	const update = (content: AssistantMessage["content"]) => {
		const streaming = assistantMessage(content, { stopReason: "toolUse" });
		ctx.streamingMessage = streaming;
		return controller.handleEvent(messageUpdate(streaming));
	};
	const entries = () =>
		ctx.shell.transcript.blocks().map(block => ({ entry: ctx.transcriptEntry(block), text: blockText(block, 100) }));
	return { controller, update, entries };
}

describe("EventController reply writes", () => {
	it("draws a streamed `write out://` as assistant prose once its path tells, never as a card", async () => {
		const { controller, update, entries } = fixture();
		const write = (args: Record<string, unknown>, partialJson: string) =>
			update([{ type: "toolCall", id: "w1", name: "write", arguments: args, [kStreamingPartialJson]: partialJson }]);
		// Neither the empty `toolcall_start` nor `ou` tells a reply from a card.
		await write({}, "");
		await write({ path: "ou" }, '{"path":"ou');
		expect(entries().filter(({ entry }) => entry?.kind === "tool")).toEqual([]);

		await write(
			{ path: "out://status.md", content: "Short answer: **yes**" },
			'{"path":"out://status.md","content":"Short answer: **yes**',
		);
		const reply = entries().find(({ entry }) => entry?.kind === "tool" && entry.tool.reply !== undefined);
		expect(reply?.text).toContain("Short answer: yes");
		expect(entries().some(({ entry }) => isCard(entry))).toBe(false);
		controller.dispose();
	});

	it("draws each reply a tool's frames carry once, after the call", async () => {
		const { controller, update, entries } = fixture();
		const args = { command: "./report.sh" };
		await update([{ type: "toolCall", id: "b1", name: "bash", arguments: args }]);
		const frame = (replies: string[]) =>
			controller.handleEvent({
				type: "tool_execution_update",
				toolCallId: "b1",
				toolName: "bash",
				args,
				partialResult: { content: [{ type: "text", text: "" }], details: { replies } },
			} as Extract<AgentSessionEvent, { type: "tool_execution_update" }>);
		const replyTexts = () =>
			entries()
				.filter(({ entry, text }) => entry?.kind === "assistant" && text.trim().length > 0)
				.map(({ text }) => text);

		await frame(["step **one** done"]);
		await frame(["step **one** done"]);
		expect(replyTexts()).toEqual([expect.stringContaining("step one done")]);

		await controller.handleEvent(
			toolEnd("b1", "bash", {
				content: [{ type: "text", text: "ok" }],
				details: { replies: ["step **one** done", "all done"] },
			}),
		);
		expect(replyTexts()).toEqual([expect.stringContaining("step one done"), expect.stringContaining("all done")]);
		const shown = entries();
		const card = shown.findIndex(({ entry }) => isCard(entry));
		expect(card).toBeGreaterThanOrEqual(0);
		expect(card).toBeLessThan(shown.findIndex(({ text }) => text.includes("all done")));
		controller.dispose();
	});
});
