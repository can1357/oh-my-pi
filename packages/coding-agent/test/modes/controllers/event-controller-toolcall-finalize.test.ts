/**
 * Regression: once a toolCall block appears in the streaming message, the assistant block
 * above it is transcript-finalized; an unfinalized block pins the commit-safe run and keeps a
 * long streaming tool preview out of native scrollback.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { cfgDisplayUsageItems } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { USAGE_ITEMS } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/usage-row";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { blockText } from "../../helpers/transcript-text";
import { assistantMessage, messageUpdate, useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();

// Contexts built by a test; their pending tool cards are sealed in afterEach.
const contexts: InteractiveModeContext[] = [];
afterEach(() => {
	for (const ctx of contexts.splice(0)) for (const tool of ctx.pendingTools.values()) tool.seal();
});

function createFixture(streamingMessage: AssistantMessage) {
	const ctx = createInteractiveModeContext({ streamingMessage });
	ctx.streaming = ctx.presentAssistant();
	contexts.push(ctx);
	return { controller: new EventController(ctx), streaming: ctx.streaming, ctx };
}

const writeCall = (id: string) =>
	({ type: "toolCall", id, name: "write", arguments: { file_path: `/tmp/${id}.ts`, content: "x" } }) as const;

describe("EventController finalizes assistant block when tool-call args stream", () => {
	it.each([
		["once a toolCall block appears", [{ type: "thinking", thinking: "planning" }, writeCall("tc-1")], false, true],
		["not while only thinking streams", [{ type: "thinking", thinking: "still thinking" }], false, false],
		[
			"even with the per-turn usage row enabled",
			[{ type: "thinking", thinking: "planning" }, writeCall("tc-2")],
			true,
			true,
		],
	] as const)("finalizes %s", async (_name, content, usageRow, finalized) => {
		if (usageRow) cfgDisplayUsageItems.set(settings, [...USAGE_ITEMS]);
		const message = assistantMessage([...content]);
		const { controller, streaming } = createFixture(message);
		await controller.handleEvent(messageUpdate(message));
		expect(streaming.finalized.peek()).toBe(finalized);
	});

	it("emits the per-turn usage row with the turn's local timestamp at message_end", async () => {
		cfgDisplayUsageItems.set(settings, [...USAGE_ITEMS]);
		const message = assistantMessage([{ type: "text", text: "done" }], {
			usage: { ...assistantMessage().usage, input: 1234, output: 7, totalTokens: 1241 },
			// Single-digit local fields exercise zero-padding.
			timestamp: new Date(2026, 0, 2, 3, 4, 5).getTime(),
		});
		const { controller, ctx } = createFixture(message);
		await controller.handleEvent({ type: "message_end", message });
		const row = ctx.shell.transcript.blocks().at(-1)!;
		expect(row).not.toBe(ctx.transcriptBlocks.get(message));
		expect(blockText(row)).toContain("03:04");
	});

	// A dropped message_end used to leave a post-tool segment unfinalized forever, blocking history retirement.
	it("finalizes a post-tool segment whose message_end never fired at the next message_start", async () => {
		const message = assistantMessage([writeCall("tc-seg"), { type: "text", text: "post-tool commentary" }]);
		const { controller, ctx } = createFixture(message);
		await controller.handleEvent(messageUpdate(message));
		const segment = ctx.shell.transcript
			.blocks()
			.map(block => ctx.transcriptEntry(block))
			.find(entry => entry?.kind === "assistant" && entry.view !== ctx.streaming);
		if (segment?.kind !== "assistant") throw new Error("no post-tool segment");
		expect(segment.view.finalized.peek()).toBe(false);

		await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
		expect(segment.view.finalized.peek()).toBe(true);
		controller.dispose();
	});
});
