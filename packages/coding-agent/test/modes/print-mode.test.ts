/**
 * Contract: `--mode json` output stays linear in conversation size. Streaming
 * `message_update` events must not re-serialize the in-progress message, tool
 * progress updates must not re-send output an earlier update printed, no event
 * may carry bash's shell trace (TUI replay data that re-sends a run's output),
 * and printed messages must not carry provider-opaque replay payloads (encrypted
 * reasoning history), which previously produced multi-GB transcripts.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AsyncJobManager } from "../../src/async/job-manager";
import { resetSettingsForTest, Settings } from "../../src/config/settings";
import { printableEvent, ToolOutputDeltas } from "../../src/modes/print-mode";
import type { AgentSessionEvent } from "../../src/session/agent-session";
import type { ToolSession } from "../../src/tools";
import { BashTool } from "../../src/tools/bash";
import { DEFAULT_MAX_BYTES, TailBuffer } from "../../src/tools/streaming-output";
import { toolCallResponse, useSessionHarness } from "../helpers/agent-session-8";

const assistant: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "hello" }],
	api: "openai-responses",
	provider: "openai",
	model: "gpt-test",
	usage: {} as AssistantMessage["usage"],
	stopReason: "stop",
	timestamp: 1,
	providerPayload: { type: "openaiResponsesHistory", provider: "openai", dt: true, items: [{ big: "blob" }] },
};

const wire = (event: AgentSessionEvent): unknown =>
	JSON.parse(JSON.stringify(printableEvent(event, new ToolOutputDeltas())));

describe("printableEvent", () => {
	it.each([
		[
			{ type: "text_delta", contentIndex: 0, delta: "hel", partial: assistant },
			{ type: "text_delta", contentIndex: 0, delta: "hel" },
		],
		[
			{ type: "done", reason: "stop", message: assistant },
			{ type: "done", reason: "stop" },
		],
	] as const)("does not repeat message history in %o", (assistantMessageEvent, expected) => {
		expect(wire({ type: "message_update", message: assistant, assistantMessageEvent })).toEqual({
			type: "message_update",
			assistantMessageEvent: expected,
		});
	});

	it("strips provider replay history from message_end and agent_end without dropping visible content", () => {
		const { providerPayload: _payload, ...visible } = assistant;
		expect(wire({ type: "message_end", message: assistant })).toEqual({ type: "message_end", message: visible });
		const terminal = wire({ type: "agent_end", messages: [assistant, assistant] }) as {
			type: string;
			messages: unknown[];
		};
		expect(terminal.type).toBe("agent_end");
		expect(terminal.messages).toEqual([visible, visible]);
	});
});

interface PrintedMessage {
	role: string;
	content: unknown[];
}

/** The fields of a printed event the tests read; each exists only on its own event types. */
interface PrintedEvent {
	type: string;
	outputDelta?: string;
	partialResult: { content: unknown[]; details?: Record<string, unknown> };
	result: { content: unknown[] };
	message: PrintedMessage;
	toolResults: PrintedMessage[];
	messages: PrintedMessage[];
}

const update = (
	toolCallId: string,
	toolName: string,
	partialResult: unknown,
	args: unknown = {},
): AgentSessionEvent => ({
	type: "tool_execution_update",
	toolCallId,
	toolName,
	args,
	partialResult,
});

describe("tool output in the printed stream", () => {
	const harness = useSessionHarness();
	beforeAll(async () => {
		// Isolated global settings so the developer's shell config stays out of the run.
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: harness.cwd });
	});
	afterAll(() => resetSettingsForTest());

	const TICKS = 8;
	const ROWS_PER_TICK = 800;
	const rows = Array.from(
		{ length: TICKS * ROWS_PER_TICK },
		(_, i) => `tick ${Math.floor(i / ROWS_PER_TICK) + 1} row ${(i % ROWS_PER_TICK) + 1}`,
	);
	const outputBytes = Buffer.byteLength(`${rows.join("\n")}\n`);

	it.each([
		["direct run", { "async.enabled": false, "bash.autoBackground.enabled": false }],
		["foreground job", { "bash.autoBackground.enabled": true, "bash.autoBackground.thresholdMs": 60_000 }],
	] as const)(
		"prints a bash %s's output once across progress ticks, and its result without the shell trace",
		async (_path, overrides) => {
			const manager = new AsyncJobManager({});
			const bash = new BashTool({
				cwd: harness.cwd,
				hasUI: false,
				skills: [],
				getAgentId: () => "Main",
				getSessionFile: () => null,
				getClientBridge: () => undefined,
				asyncJobManager: manager,
				settings: Settings.isolated({ "bashInterceptor.enabled": false, ...overrides }),
			} as unknown as ToolSession);
			// Each tick prints a burst; past the first few the sink's inline view rolls (head, marker, moving tail).
			const command = 'for t in 1 2 3 4 5 6 7 8; do printf "tick $t row %s\\n" {1..800}; sleep 0.1; done';
			const { session } = harness.create({
				mock: { responses: [toolCallResponse("bash", { command }, "ticks"), { content: ["done"] }] },
				settings: { "todo.enabled": false },
				tools: [bash as unknown as AgentTool],
			});
			const toolOutputs = new ToolOutputDeltas();
			const printed: string[] = [];
			const runEnded = Promise.withResolvers<void>();
			session.subscribe(event => {
				printed.push(JSON.stringify(printableEvent(event, toolOutputs)));
				if (event.type === "agent_end") runEnded.resolve();
			});
			try {
				await session.prompt("print the ticks");
				await runEnded.promise;
			} finally {
				await manager.dispose({ timeoutMs: 2_000 });
			}

			// Types of the printed events that carry a `details.trace`, at any depth.
			const traced: string[] = [];
			const events = printed.map(line => {
				let hasTrace = false;
				const event = JSON.parse(line, (key, value) => {
					if (key === "details" && typeof value === "object" && value !== null && "trace" in value)
						hasTrace = true;
					return value;
				}) as PrintedEvent;
				if (hasTrace) traced.push(event.type);
				return event;
			});
			expect(traced).toEqual([]);
			// The session keeps the shell trace for the TUI; only the printed copies leave it out.
			const toolResult = session.agent.state.messages.find(
				message => message.role === "toolResult" && message.toolCallId === "ticks",
			);
			if (toolResult?.role !== "toolResult") throw new Error("The bash call left no tool result");
			expect(toolResult.details).toHaveProperty("trace.v", 1);
			const resultText = toolResult.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
			expect(resultText).toContain(rows[rows.length - 1]);
			// The result and each tool-result message print the final result whole.
			const resultCopies = events.flatMap(event => {
				if (event.type === "tool_execution_end") return [{ type: event.type, content: event.result.content }];
				const messages =
					event.type === "message_start" || event.type === "message_end"
						? [event.message]
						: event.type === "turn_end"
							? event.toolResults
							: event.type === "agent_end"
								? event.messages
								: [];
				return messages
					.filter(message => message.role === "toolResult")
					.map(message => ({ type: event.type, content: message.content }));
			});
			expect(resultCopies.map(copy => copy.type)).toEqual(
				expect.arrayContaining(["tool_execution_end", "message_start", "message_end"]),
			);
			for (const copy of resultCopies) expect(copy.content).toEqual(toolResult.content);
			// No line replays the run: the largest holds the bounded result, under twice the inline output budget.
			for (const line of printed) expect(Buffer.byteLength(line)).toBeLessThan(2 * DEFAULT_MAX_BYTES);

			const updates = events.filter(event => event.type === "tool_execution_update");
			const streamed = updates.map(event => event.outputDelta ?? "").join("");
			const rowIndex = new Map(rows.map((row, i) => [row, i]));
			const seen = streamed.split("\n").flatMap(line => rowIndex.get(line) ?? []);
			expect(updates.filter(event => event.outputDelta).length).toBeGreaterThanOrEqual(3);
			// Rows arrive in order and at most once: no update re-sends output an earlier one printed.
			expect(seen.every((at, i) => i === 0 || at > seen[i - 1])).toBe(true);
			expect(seen[0]).toBe(0);
			expect(seen.at(-1)).toBe(rows.length - 1);
			expect(Buffer.byteLength(streamed)).toBeLessThanOrEqual(outputBytes);
			// The updates are the output once plus a small envelope each, not a window (or trace) per tick.
			const updateBytes = printed
				.filter((_, i) => events[i].type === "tool_execution_update")
				.reduce((sum, line) => sum + Buffer.byteLength(line), 0);
			expect(updateBytes).toBeLessThan(outputBytes + updates.length * 1024);
			for (const event of updates) {
				expect(event.partialResult.content).toEqual([]);
				expect(event.partialResult.details?.newOutputChars).toBeUndefined();
			}
		},
		20_000,
	);

	it("prints only what an eval cell's rolling output window gained, without its output copy", () => {
		const toolOutputs = new ToolOutputDeltas();
		const notice = "[timeout clamped: 900s → 300s]";
		const tail = new TailBuffer(4096);
		const lines = Array.from({ length: 2000 }, (_, i) => `progress ${i}: loss ${(1 / (i + 1)).toFixed(6)}\n`);
		// Eval's first update is its notice alone; later ones put it above the cell's rolling output window.
		const windows = [""];
		for (let at = 0; at < lines.length; at += 37) {
			for (const line of lines.slice(at, at + 37)) tail.append(line);
			windows.push(tail.text());
		}
		const deltas = windows.map(window => {
			const printed = printableEvent(
				update("cell", "eval", {
					content: [{ type: "text", text: window ? `${notice}\n\n${window}` : notice }],
					details: {
						language: "python",
						cells: [{ index: 0, code: "loop()", output: window, status: "running" }],
					},
				}),
				toolOutputs,
			) as PrintedEvent;
			expect(printed.partialResult.details?.cells).toEqual([{ index: 0, code: "loop()", status: "running" }]);
			return printed.outputDelta;
		});
		expect(deltas.join("")).toBe(`${notice}\n\n${lines.join("")}`);
	});

	it("keeps a call's place across the tool_execution_end of a call that left its job running", () => {
		const toolOutputs = new ToolOutputDeltas();
		const events: AgentSessionEvent[] = [
			update("build", "bash", {
				content: [{ type: "text", text: "compiling a\n" }],
				details: { newOutputChars: 12 },
			}),
			{
				type: "tool_execution_end",
				toolCallId: "build",
				toolName: "bash",
				result: {
					content: [{ type: "text", text: "compiling a\n[backgrounded as build]" }],
					details: { async: { state: "running", jobId: "build", type: "bash" } },
				},
			},
			update("build", "bash", {
				content: [{ type: "text", text: "compiling a\ncompiling b\n" }],
				details: { newOutputChars: 12 },
			}),
		];
		const deltas = events.map(event => (printableEvent(event, toolOutputs) as Partial<PrintedEvent>).outputDelta);
		expect(deltas).toEqual(["compiling a\n", undefined, "compiling b\n"]);
	});
});
