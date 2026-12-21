/**
 * A superseded assistant attempt must not leave its tool cards above the attempt that replaces it.
 * Failed turns keep their card (settled by the synthetic aborted result) until an auto-retry
 * supersedes them; a TTSR rewind retracts the rewound turn's cards at message_end, so the re-run
 * renders each logical call exactly once.
 */
import { describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, ToolCall } from "@oh-my-pi/pi-ai";
import { renderRows, transcriptText } from "../../helpers/mode-terminal";
import { assistantMessage, messageUpdate, toolEnd, toolStart, useInteractiveMode } from "../../helpers/tcodingagen17";

const CMD = "which psql";
const READ_PATH = "src/index.ts";

const bash = (id: string): ToolCall => ({ type: "toolCall", id, name: "bash", arguments: { command: CMD } });
const readCall = (id: string, path = READ_PATH): ToolCall => ({
	type: "toolCall",
	id,
	name: "read",
	arguments: { path, i: "Inspect entrypoint" },
});
const reply = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]) =>
	assistantMessage(content, { stopReason, timestamp: 2 });

describe("EventController retracts tool cards of superseded turns", () => {
	const fixture = useInteractiveMode({ streaming: true });
	const { send } = fixture;

	/** Cards showing {@link CMD}; counts cards, not text (streaming and finished cards draw it differently). */
	const countCommand = () =>
		fixture.mode.shell.transcript.blocks().filter(block =>
			renderRows(() => block.node)
				.join("\n")
				.includes(CMD),
		).length;
	const ttsrRewind = (pending: boolean) =>
		Object.defineProperty(fixture.session, "isTtsrAbortPending", { configurable: true, get: () => pending });

	/** Streams one call to toolcall_end, then ends the message with `stopReason`. */
	const stream = (call: ToolCall, stopReason: AssistantMessage["stopReason"], end = true) =>
		send(
			{ type: "message_start", message: reply([], "toolUse") },
			messageUpdate(reply([call], "toolUse"), { type: "toolcall_end", contentIndex: 0, toolCall: call }),
			...(end ? [{ type: "message_end", message: reply([call], stopReason) }] : []),
		);
	const runBash = (id: string) =>
		send(toolStart(id, "bash", { command: CMD }), toolEnd(id, "bash", "(no output)", { isError: true }), {
			type: "message_end",
			message: reply([bash(id)], "toolUse"),
		});
	const syntheticAbort = (id: string) =>
		send(
			toolStart(id, "bash", { command: CMD }),
			toolEnd(id, "bash", "Tool execution was aborted.", {
				isError: true,
				details: { __synthetic: true, source: "assistant_stop_error", executed: false },
			}),
		);

	it("keeps a failed turn's card via its synthetic result, and removes it once an auto-retry supersedes the turn", async () => {
		await send({ type: "agent_start" });
		await stream(bash("call-attempt-1"), "error");
		await syntheticAbort("call-attempt-1");
		expect(countCommand()).toBe(1);

		await send({
			type: "auto_retry_start",
			attempt: 1,
			maxAttempts: 3,
			delayMs: 0,
			errorMessage: "overloaded",
			preserveFailedTurn: false,
		});
		expect(countCommand()).toBe(0);
		await send({ type: "auto_retry_end", success: true, attempt: 1 });
		await stream(bash("call-attempt-2"), "toolUse");
		await runBash("call-attempt-2");
		expect(countCommand()).toBe(1);
	});

	it("retracts a TTSR-rewound turn's tool card so the re-run renders it once", async () => {
		await send({ type: "agent_start" });
		ttsrRewind(true);
		await stream(bash("call-rewound"), "aborted");
		expect(countCommand()).toBe(0);
		ttsrRewind(false);
		await stream(bash("call-rerun"), "toolUse");
		await runBash("call-rerun");
		expect(countCommand()).toBe(1);
	});

	it("keeps a still-executing tool card live across agent_start, and seals one that never started (#11136)", async () => {
		const pending = fixture.mode.pendingTools;
		await send({ type: "agent_start" });
		await stream(bash("call-live"), "toolUse");
		await send(toolStart("call-live", "bash", { command: CMD }));
		await stream(bash("call-unstarted"), "toolUse");

		await send({ type: "agent_start" });
		expect(pending.has("call-unstarted")).toBeFalse();
		expect(pending.has("call-live")).toBeTrue();

		await send({
			type: "tool_execution_update",
			toolCallId: "call-live",
			toolName: "bash",
			args: { command: CMD },
			partialResult: { content: [{ type: "text", text: "progress after the boundary" }] },
		});
		expect(transcriptText(fixture.mode.shell)).toContain("progress after the boundary");
		await send(toolEnd("call-live", "bash", "late result after the boundary"));
		expect(pending.has("call-live")).toBeFalse();
		expect(transcriptText(fixture.mode.shell)).toContain("late result after the boundary");
	});

	it("stops and retracts an animated tool card on a TTSR rewind", async () => {
		vi.useFakeTimers();
		try {
			ttsrRewind(true);
			const write: ToolCall = {
				type: "toolCall",
				id: "write-rewound",
				name: "write",
				arguments: { path: "out.txt", content: "pending content", i: "Write output" },
			};
			await send({ type: "agent_start" });
			await stream(write, "aborted", false);
			const block = fixture.mode.pendingTools.get(write.id)!.block;
			vi.advanceTimersByTime(500);
			expect(fixture.mode.shell.transcript.blocks()).toContain(block);

			// The rewind is known at message_end (isTtsrAbortPending): the card and its animation go.
			await send({ type: "message_end", message: reply([write], "aborted") });
			expect(fixture.mode.pendingTools.has(write.id)).toBeFalse();
			expect(fixture.mode.shell.transcript.blocks()).not.toContain(block);
			expect(block.node.disposed).toBeTrue();
		} finally {
			vi.useRealTimers();
		}
	});

	it("resets a detached read group on a TTSR rewind so the re-run stays visible", async () => {
		await send({ type: "agent_start" });
		ttsrRewind(true);
		await stream(readCall("read-rewound"), "aborted");
		expect(fixture.mode.pendingTools.has("read-rewound")).toBeFalse();

		ttsrRewind(false);
		await stream(readCall("read-rerun"), "toolUse");
		const retryGroup = fixture.mode.pendingTools.get("read-rerun")!;
		expect(fixture.mode.shell.transcript.blocks()).toContain(retryGroup.block);
		await send(
			toolStart("read-rerun", "read", readCall("").arguments),
			toolEnd("read-rerun", "read", "entrypoint contents"),
		);
		expect(transcriptText(fixture.mode.shell)).toContain(READ_PATH);
	});

	it("preserves successful siblings when retracting a pending read from a shared group", async () => {
		await send({ type: "agent_start" });
		await stream(readCall("read-kept", "/tmp/kept.ts"), "toolUse");
		await send(
			toolStart("read-kept", "read", { path: "/tmp/kept.ts" }),
			toolEnd("read-kept", "read", "kept contents"),
		);
		ttsrRewind(true);
		await stream(readCall("read-superseded", "/tmp/superseded.ts"), "aborted");

		const rendered = transcriptText(fixture.mode.shell);
		expect(fixture.mode.pendingTools.has("read-superseded")).toBeFalse();
		expect(rendered).toContain("/tmp/kept.ts");
		expect(rendered).not.toContain("/tmp/superseded.ts");
	});
});
