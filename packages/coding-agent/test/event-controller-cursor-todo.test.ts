import { describe, expect, it, vi } from "bun:test";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { TRUNCATE_LENGTHS } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { isSettled } from "@oh-my-pi/pi-tui";
import type { TranscriptBlock } from "../src/ui/shell";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { sessionEvent, useEventControllerEnv } from "./helpers/t-coding-agen-1";
import { blockText } from "./helpers/transcript-text";

type Phases = { name: string; tasks: { content: string; status: string }[] }[];

const PHASES: Phases = [{ name: "Tasks", tasks: [{ content: "step one", status: "completed" }] }];

function createFixture(pendingToolResults: ToolResultMessage[] = []) {
	const ctx = createInteractiveModeContext({
		session: { agent: { getPendingToolResults: () => pendingToolResults } },
	});
	ctx.streaming = ctx.presentAssistant();
	const controller = new EventController(ctx);
	return {
		ctx,
		controller,
		showWarning: vi.spyOn(ctx, "showWarning"),
		/** Tool blocks the controller mounted. */
		get blocks(): TranscriptBlock[] {
			return ctx.shell.transcript.blocks().filter(block => ctx.transcriptEntry(block)?.kind === "tool");
		},
		/** A cumulative `message_update` carrying one streamed tool-call block. */
		stream: (toolCallId: string, toolName = "todo", args: Record<string, unknown> = { todos: [] }) =>
			controller.handleEvent(
				sessionEvent("message_update", {
					assistantMessageEvent: { type: "toolcall_start" },
					message: {
						role: "assistant",
						content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: args }],
					},
				}),
			),
		todoEnd: (toolCallId: string, phases: Phases) =>
			controller.handleEvent(
				sessionEvent("tool_execution_end", {
					toolCallId,
					toolName: "todo",
					isError: false,
					result: { content: [{ type: "text", text: "" }], details: { phases } },
				}),
			),
		todoFailure: (text: string) =>
			controller.handleEvent(
				sessionEvent("tool_execution_end", {
					toolCallId: "todo-1",
					toolName: "todo",
					isError: true,
					result: { content: [{ type: "text", text }] },
				}),
			),
		evalEnd: (toolCallId: string, details?: unknown, isError = false) =>
			controller.handleEvent(
				sessionEvent("tool_execution_end", {
					toolCallId,
					toolName: "eval",
					isError,
					result: { content: [{ type: "text", text: "done" }], details },
				}),
			),
	};
}

/** The block is final (it can move into scrollback) and shows the finished result. */
function expectRetirableResult(block: TranscriptBlock): void {
	expect(isSettled(block.node)).toBe(true);
	const shown = blockText(block, 80);
	expect(shown).toContain("done");
	expect(shown).not.toContain("running");
}

describe("EventController + Cursor todo bridge", () => {
	useEventControllerEnv();

	it("sanitizes and bounds provider error text before it reaches the status line", async () => {
		// The bridge forwards the server's error string verbatim: untrusted terminal input.
		const f = createFixture();

		await f.todoFailure(`\u001b[31mrejected:\u001b[0m\tid 4\r\n\tconflicts with ${"x".repeat(400)}`);

		expect(f.showWarning).toHaveBeenCalledTimes(1);
		const [message, options] = f.showWarning.mock.calls[0]!;
		for (const control of ["\t", "\n", "\r", "\u001b"]) expect(message).not.toContain(control);
		// The prefix is ours and fixed; only the untrusted tail is bounded.
		expect(message.startsWith("Todo update failed: ")).toBe(true);
		expect(Bun.stringWidth(message.slice("Todo update failed: ".length))).toBeLessThanOrEqual(TRUNCATE_LENGTHS.LINE);
		expect(options).toEqual({ hideWithToolActivity: true });
	});

	it("keeps the standalone hint when the failure carries no text", async () => {
		const f = createFixture();
		await f.todoFailure("");
		expect(f.showWarning).toHaveBeenCalledWith("Todo update failed. Progress may be stale until todo succeeds.", {
			hideWithToolActivity: true,
		});
	});

	it("settles a card whose completion arrived before the streamed block created it, once", async () => {
		// The bridge's `tool_execution_end` fires mid-parse while the same call's `toolcall_start` is delivered a
		// microtask later, so a packed HTTP/2 chunk shows the completion first, with nothing pending to settle.
		const f = createFixture();

		await f.todoEnd("cursor-call-1", PHASES);
		expect(f.blocks).toHaveLength(0);
		expect(f.ctx.pendingTools.size).toBe(0);

		// `message_update` is cumulative: later updates re-list the block and must not recreate the card.
		for (let i = 0; i < 3; i++) await f.stream("cursor-call-1");

		expect(f.blocks).toHaveLength(1);
		expect(f.ctx.pendingTools.size).toBe(0);
		expect(f.ctx.setTodos).toHaveBeenCalledTimes(1);
		expect(f.ctx.setTodos).toHaveBeenCalledWith(PHASES);
	});

	it("still settles normally when the start precedes the completion", async () => {
		const f = createFixture();

		await f.stream("cursor-call-1");
		expect(f.ctx.pendingTools.size).toBe(1);
		await f.todoEnd("cursor-call-1", PHASES);

		expect(f.blocks).toHaveLength(1);
		expect(f.ctx.pendingTools.size).toBe(0);
		expect(f.ctx.setTodos).toHaveBeenCalledWith(PHASES);
	});

	it.each(["the streamed block", "execution start"])(
		"settles a fast eval completion when %s creates the card",
		async creator => {
			const f = createFixture();
			const args = { language: "py", code: "print('done')" };

			await f.evalEnd("eval-call-1");
			if (creator === "execution start") {
				await f.controller.handleEvent(
					sessionEvent("tool_execution_start", { toolCallId: "eval-call-1", toolName: "eval", args }),
				);
			} else {
				await f.stream("eval-call-1", "eval", args);
			}

			expect(f.blocks).toHaveLength(1);
			expect(f.ctx.pendingTools.size).toBe(0);
			expectRetirableResult(f.blocks[0]!);
		},
	);

	// Eval results keep status events per cell; the panel shows the session's current phases, never the
	// snapshot recorded in the cell, and only committed todo updates refresh it.
	it.each([
		{
			name: "a committed update, ignoring its recorded snapshot",
			cells: [{ statusEvents: [{ op: "todo", committed: true, phases: [{ name: "Old", tasks: [] }] }] }],
			refreshed: true,
		},
		{
			name: "a committed update on a later cell",
			cells: [{ statusEvents: [{ op: "read" }] }, { statusEvents: [{ op: "todo", committed: true }] }],
			refreshed: true,
		},
		{
			name: "a committed update before Eval failed",
			cells: [{ statusEvents: [{ op: "todo", committed: true }] }],
			isError: true,
			refreshed: true,
		},
		{
			name: "a read-only view (no auto-clear restart)",
			cells: [{ statusEvents: [{ op: "todo", committed: false }] }],
			refreshed: false,
		},
	])("refreshes the Todo panel from Eval after $name: $refreshed", async ({ cells, isError, refreshed }) => {
		const f = createFixture();
		const current = [{ name: "Current", tasks: [{ content: "Later", status: "in_progress" as const }] }];
		f.ctx.viewSession.getTodoPhases = () => current;

		await f.evalEnd("eval-todo", { cells }, isError);

		if (refreshed) expect(f.ctx.setTodos).toHaveBeenCalledWith(current);
		else expect(f.ctx.setTodos).not.toHaveBeenCalled();
	});

	it("fires the failure warning exactly once when a failed completion is replayed", async () => {
		// The held completion is replayed only to settle the late-created card; its side effects already ran.
		const f = createFixture();

		await f.todoFailure("boom");
		expect(f.showWarning).toHaveBeenCalledTimes(1);
		await f.stream("todo-1");

		expect(f.blocks).toHaveLength(1);
		expect(f.ctx.pendingTools.size).toBe(0);
		expect(f.showWarning).toHaveBeenCalledTimes(1);
	});

	it.each(["transcript reset", "agent_start"])(
		"restores buffered results as held completions after %s",
		async reseed => {
			const f = createFixture([
				{
					role: "toolResult",
					toolCallId: "grep-restore",
					toolName: "grep",
					content: [{ type: "text", text: "RESTORE_MATCH_LINE" }],
					isError: false,
					timestamp: 1,
				},
			]);

			if (reseed === "agent_start") await f.controller.handleEvent(sessionEvent("agent_start"));
			else f.controller.resetTranscriptAnchors();
			await f.stream("grep-restore", "grep", { pattern: "restore" });
			await f.stream("grep-restore", "grep", { pattern: "restore" });

			expect(f.blocks).toHaveLength(1);
			expect(f.ctx.pendingTools.size).toBe(0);
			expect(blockText(f.blocks[0]!)).toContain("RESTORE_MATCH_LINE");
			expect(f.showWarning).not.toHaveBeenCalled();
		},
	);
});
