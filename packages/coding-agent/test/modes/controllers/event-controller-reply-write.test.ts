import { describe, expect, it } from "bun:test";
import type { AssistantMessage, ToolCall } from "@oh-my-pi/pi-ai";
import { kStreamingPartialJson, setStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { parseStreamingJson } from "@oh-my-pi/pi-utils";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { TranscriptEntry } from "@oh-my-pi/pi-coding-agent/modes/types";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { obfuscateProviderStream } from "@oh-my-pi/pi-coding-agent/secrets/provider-stream";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { blockText } from "../../helpers/transcript-text";
import { assistantMessage, messageUpdate, toolEnd, toolStart, useControllerEnv } from "../../helpers/ucodingagen14";

// Without pacing, each update draws everything received so far.
useControllerEnv({ "display.smoothStreaming": false });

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
	return { ctx, controller, update, entries };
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

	it("streams a `write out://` under secrets as growing prose, never a card or a working-row intent", async () => {
		const { ctx, controller, update, entries } = fixture();
		const raw = assistantMessage([], { stopReason: "toolUse" });
		const inner = new AssistantMessageEventStream();
		const obfuscator = new SecretObfuscator([{ type: "plain", content: "synthetic-credential" }], "Q".repeat(43));
		const stream = obfuscateProviderStream(obfuscator, inner);
		const args = { path: "out://status.md", content: "Short answer: **yes**. ".repeat(12), i: "Answer mid-task" };
		const wire = JSON.stringify(args);
		const call: ToolCall = { type: "toolCall", id: "w1", name: "write", arguments: {} };
		inner.push({ type: "start", partial: raw });
		raw.content.push(call);
		inner.push({ type: "toolcall_start", contentIndex: 0, partial: raw });
		for (let at = 0; at < wire.length; at += 8) {
			const json = wire.slice(0, at + 8);
			setStreamingPartialJson(call, json);
			call.arguments = parseStreamingJson(json);
			inner.push({
				type: "toolcall_delta",
				contentIndex: 0,
				delta: wire.slice(at, at + 8),
				partial: { ...raw, content: [{ ...call }] },
			});
		}
		call.arguments = args;
		inner.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: raw });
		inner.push({ type: "done", reason: "toolUse", message: raw });

		const streamed: string[] = [];
		for await (const event of stream) {
			if (!("partial" in event)) continue;
			await update(event.partial.content);
			expect(entries().some(({ entry }) => isCard(entry))).toBe(false);
			const reply = entries().find(({ entry }) => entry?.kind === "tool" && entry.tool.reply !== undefined);
			if (event.type !== "toolcall_end" && reply?.text.trim()) streamed.push(reply.text.trim());
		}
		await controller.handleEvent(toolStart("w1", "write", args, args.i));
		// The text grew over several updates before the call closed, as streamed assistant text does.
		expect(new Set(streamed).size).toBeGreaterThan(2);
		expect(ctx.setWorkingMessage).not.toHaveBeenCalledWith(args.i);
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
