import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { cfgTerminalShowImages, type ToolActivityMode } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { isSettled } from "@oh-my-pi/pi-tui";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { assistant, emit, thinkingTracker, useEventControllerEnv } from "./helpers/t-coding-agen-1";
import { blockText, transcriptText } from "./helpers/transcript-text";

function toolCall(id: string, name: string, args: Record<string, unknown>): ToolCall {
	return { type: "toolCall", id, name, arguments: args };
}

/** Transcript line index of `marker`; throws when it is not rendered. */
function lineOf(lines: string[], marker: string): number {
	const index = lines.findIndex(line => line.includes(marker));
	if (index === -1) throw new Error(`Rendered transcript did not contain ${marker}:\n${lines.join("\n")}`);
	return index;
}

/** What the transcript's blocks show, in order. */
function entries(ctx: InteractiveModeContext) {
	return ctx.shell.transcript.blocks().map(block => ctx.transcriptEntry(block));
}

function readGroups(ctx: InteractiveModeContext) {
	return entries(ctx).flatMap(entry => (entry?.kind === "tool" && entry.tool.group ? [entry.tool] : []));
}

function createFixture(
	toolActivity: ToolActivityMode = "detailed",
	toolByName: (name: string) => AgentTool | undefined = () => undefined,
) {
	const ctx = createInteractiveModeContext(
		Object.assign(thinkingTracker(), {
			session: { getToolByName: toolByName },
			lastAssistantUsage: assistant().usage,
		}),
	);
	ctx.toolActivity = toolActivity;
	const controller = new EventController(ctx);
	return {
		controller,
		ctx,
		start: () => emit(controller, "message_start", { message: assistant() }),
		/** Stream `message` up to the `toolcall_end` of `call`. */
		streamCall: (message: AssistantMessage, call: ToolCall) =>
			emit(controller, "message_update", {
				message,
				assistantMessageEvent: {
					type: "toolcall_end",
					contentIndex: message.content.indexOf(call),
					toolCall: call,
					partial: message,
				},
			}),
		/** Stream `message`, whose last block is thinking, as a thinking delta. */
		streamThinking: (message: AssistantMessage, delta: string) =>
			emit(controller, "message_update", {
				message,
				assistantMessageEvent: {
					type: "thinking_delta",
					delta,
					contentIndex: message.content.length - 1,
					partial: message,
				},
			}),
		startTool: (call: ToolCall) =>
			emit(controller, "tool_execution_start", { toolCallId: call.id, toolName: call.name, args: call.arguments }),
		endTool: (call: ToolCall, text: string, isError = false) =>
			emit(controller, "tool_execution_end", {
				toolCallId: call.id,
				toolName: call.name,
				result: { content: [{ type: "text", text }] },
				isError,
			}),
	};
}

describe("EventController mixed assistant text/tool rendering", () => {
	useEventControllerEnv();

	it("does not consume a stash when an older queued user message is delivered", async () => {
		const { controller, ctx } = createFixture();
		let stashedDraft = "rich draft";
		Object.assign(ctx, {
			restoreStashAfterSubmit: () => {
				stashedDraft = "";
			},
		});
		ctx.locallySubmittedUserSignatures.add("queued before stash\u00000");
		await emit(controller, "message_start", {
			message: {
				role: "user",
				content: [{ type: "text", text: "queued before stash" }],
				attribution: "user",
				timestamp: Date.now(),
			},
		});
		expect(ctx.locallySubmittedUserSignatures.has("queued before stash\u00000")).toBe(false);
		expect(stashedDraft).toBe("rich draft");
	});

	it("finalizes and removes an orphaned streaming component on the next message_start", async () => {
		// A stream that died between message_start and message_end left its component live; one unfinalized
		// block at the retirement frontier blocks history commits for everything after it.
		const { controller, ctx, start } = createFixture();
		await start();
		await emit(controller, "message_update", {
			message: assistant([{ type: "thinking", thinking: "**dead attempt**" }]),
		});
		const orphan = ctx.streaming!;
		expect(orphan.finalized.peek()).toBe(false);

		// Retry attempt streams a fresh message without the dead one ever ending.
		await start();

		expect(ctx.shell.transcript.blocks()).not.toContain(orphan.block);
		expect(orphan.finalized.peek()).toBe(true);
	});

	it("renders assistant text segments in order around two tool results from one mixed message", async () => {
		const f = createFixture();
		const callA = toolCall("toolu_a", "contract_probe_a", { value: "a" });
		const callB = toolCall("toolu_b", "contract_probe_b", { value: "b" });
		const intro = { type: "text" as const, text: "INTRO TEXT BEFORE FIRST TOOL" };
		const middle = { type: "text" as const, text: "MIDDLE TEXT BETWEEN TOOL CALLS" };

		await f.start();
		await f.streamCall(assistant([intro, callA]), callA);
		await f.streamCall(assistant([intro, callA, middle, callB]), callB);
		const live = transcriptText(f.ctx.shell, 120).split("\n");
		expect(lineOf(live, intro.text)).toBeLessThan(lineOf(live, middle.text));
		await f.startTool(callA);
		await f.endTool(callA, "TOOL RESULT A");
		await f.startTool(callB);
		await f.endTool(callB, "TOOL RESULT B");
		await emit(f.controller, "message_end", {
			message: assistant([intro, callA, middle, callB, { type: "text", text: "FINAL ANSWER" }]),
		});

		const lines = transcriptText(f.ctx.shell, 120).split("\n");
		const order = [intro.text, "TOOL RESULT A", middle.text, "TOOL RESULT B", "FINAL ANSWER"].map(m =>
			lineOf(lines, m),
		);
		expect(order).toEqual([...order].sort((a, b) => a - b));
		expect(new Set(order).size).toBe(order.length);
		expect(lines.filter(line => line.includes(middle.text))).toHaveLength(1);
	});

	it("uses the canonical mounted-tool renderer live, execution-only, and after transcript rebuild", async () => {
		const githubTool: AgentTool = {
			name: "github",
			label: "GitHub",
			description: "GitHub test tool",
			parameters: type({}),
			execute: async () => ({ content: [] }),
		};
		const toolByName = (name: string) => (name === "github" ? githubTool : undefined);
		const call = toolCall("toolu_mounted_github", "github", { op: "repo_view", repo: "can1357/oh-my-pi" });
		const streaming = assistant([call]);
		const label = "GitHub Repo can1357/oh-my-pi";

		const live = createFixture("detailed", toolByName);
		await live.start();
		await live.streamCall(streaming, call);
		expect(transcriptText(live.ctx.shell, 120)).toContain(label);

		const executionOnly = createFixture("detailed", toolByName);
		await executionOnly.startTool(call);
		expect(transcriptText(executionOnly.ctx.shell, 120)).toContain(label);

		const rebuilt = createFixture("detailed", toolByName).ctx;
		const helpers = new UiHelpers(rebuilt);
		rebuilt.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
		helpers.renderSessionContext({ messages: [streaming], models: {}, injectedTtsrRules: [], mode: "none" });
		expect(transcriptText(rebuilt.shell, 120)).toContain(label);
		// Presentation resolves the renderer by name; the tool call itself is untouched.
		expect(call.name).toBe("github");
	});

	it("keeps assistant text streaming while hiding bash failures and grouped read activity", async () => {
		const f = createFixture("hidden");
		const bash = toolCall("toolu_bash", "bash", { command: "printf 'HIDDEN BASH COMMAND'" });
		const read = toolCall("toolu_read", "read", { path: "hidden-tool-activity.ts" });
		const streaming = assistant([
			{ type: "text", text: "INTRO" },
			bash,
			{ type: "text", text: "MIDDLE" },
			read,
			{ type: "text", text: "FINAL" },
		]);

		await f.start();
		await f.streamCall(streaming, read);
		await f.startTool(bash);
		await f.endTool(bash, "HIDDEN BASH FAILURE", true);
		await f.startTool(read);
		await f.endTool(read, "read result must stay hidden");
		await emit(f.controller, "message_end", { message: streaming });

		const rendered = transcriptText(f.ctx.shell, 120);
		for (const shown of ["INTRO", "MIDDLE", "FINAL"]) expect(rendered).toContain(shown);
		for (const hidden of ["HIDDEN BASH COMMAND", "HIDDEN BASH FAILURE", "hidden-tool-activity.ts"]) {
			expect(rendered).not.toContain(hidden);
		}
	});

	it("does not recreate a completed grouped read when later thinking arrives", async () => {
		const f = createFixture();
		const read = toolCall("read-completed-stable", "read", { path: "stable-completed-read.ts" });
		const planning = { type: "thinking" as const, thinking: "planning the read" };

		await f.start();
		await f.streamCall(assistant([planning, read]), read);
		await f.endTool(read, "file contents");
		expect(f.ctx.pendingTools.size).toBe(0);
		expect(readGroups(f.ctx)).toHaveLength(1);

		await f.streamThinking(assistant([planning, read, { type: "thinking", thinking: "more reasoning" }]), "more");

		expect(readGroups(f.ctx)).toHaveLength(1);
		expect(f.ctx.pendingTools.size).toBe(0);
		expect(transcriptText(f.ctx.shell, 120)).toContain("stable-completed-read.ts");
	});

	it("settles a grouped read whose result arrives before the streamed card", async () => {
		const f = createFixture();
		const read = toolCall("read-result-before-card", "read", { path: "result-before-card.ts" });

		await f.start();
		await f.endTool(read, "held read body");
		expect(readGroups(f.ctx)).toHaveLength(0);
		expect(f.ctx.pendingTools.size).toBe(0);

		await f.streamCall(assistant([read]), read);

		const groups = readGroups(f.ctx);
		expect(groups).toHaveLength(1);
		expect(f.ctx.pendingTools.size).toBe(0);
		expect(blockText(groups[0]!.block, 120)).toContain("result-before-card.ts");
	});

	it("finalizes closed inter-tool reasoning so multiple completed greps can retire", async () => {
		const f = createFixture();
		await f.start();
		const content: AssistantMessage["content"] = [{ type: "thinking", thinking: "REASONING_BEFORE_TOOLS" }];
		for (const n of [1, 2, 3]) {
			const grep = toolCall(`grep-mixed-${n}`, "grep", { pattern: `pattern-${n}` });
			content.push(grep);
			await f.streamCall(assistant([...content]), grep);
			await f.endTool(grep, `GREP_RESULT_${n}_UNIQUE`);
			content.push({ type: "thinking", thinking: `REASONING_AFTER_GREP_${n}` });
			await f.streamThinking(assistant([...content]), `REASONING_AFTER_GREP_${n}`);
		}

		expect(f.ctx.pendingTools.size).toBe(0);
		const tools = entries(f.ctx).flatMap(entry => (entry?.kind === "tool" && entry.tool.call ? [entry.tool] : []));
		expect(tools).toHaveLength(3);
		for (const tool of tools) expect(isSettled(tool.block.node)).toBe(true);
		const replies = entries(f.ctx).flatMap(entry => (entry?.kind === "assistant" ? [entry.view] : []));
		expect(replies.length).toBeGreaterThanOrEqual(3);
		// Everything before the live tail is final, so it can move into scrollback.
		for (const reply of replies.slice(0, -1)) expect(reply.finalized.peek()).toBe(true);
		expect(replies.at(-1)!.finalized.peek()).toBe(false);
		const settled = tools.map(tool => blockText(tool.block, 120)).join("\n");
		expect(settled).toContain("GREP_RESULT_1_UNIQUE");
		expect(settled).toContain("GREP_RESULT_2_UNIQUE");
	});

	it.each(["early", "buffered"] as const)("renders inline images from %s held read results", async arrival => {
		const f = createFixture();
		cfgTerminalShowImages.set(f.ctx.settings, true);
		const read = toolCall(`read-image-${arrival}`, "read", { path: "pixel.png" });
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: read.id,
			toolName: "read",
			content: [
				{
					type: "image",
					mimeType: "image/png",
					data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
				},
			],
			isError: false,
			timestamp: 1,
		};
		if (arrival === "buffered") {
			f.ctx.session.agent.getPendingToolResults = () => [result];
			f.controller.resetTranscriptAnchors();
		}
		await f.start();
		if (arrival === "early") {
			await emit(f.controller, "tool_execution_end", {
				toolCallId: read.id,
				toolName: "read",
				result,
				isError: false,
			});
		}
		const message = assistant([{ type: "text", text: "Inspecting the sample image." }, read]);
		await f.streamCall(message, read);
		await f.streamCall(message, read);

		expect(transcriptText(f.ctx.shell, 120).match(/\[Image: image\/png\]/g)).toHaveLength(1);
		expect(f.ctx.pendingTools.size).toBe(0);
	});
});
