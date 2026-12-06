/**
 * Contract: `--mode json` output stays linear in conversation size. Streaming
 * `message_update` events must not re-serialize the in-progress message, tool
 * progress updates must not re-send output an earlier update printed nor drop
 * output the tool reports as new, no event may carry bash's shell trace (TUI
 * replay data that re-sends a run's output), and printed messages must not carry
 * provider-opaque replay payloads (encrypted reasoning history), which previously
 * produced multi-GB transcripts.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AsyncJobManager } from "../../src/async/job-manager";
import { resetSettingsForTest, Settings } from "../../src/config/settings";
import { printableEvent, ToolOutputDeltas } from "../../src/modes/print-mode";
import type { AgentSessionEvent } from "../../src/session/agent-session";
import type { ToolSession } from "../../src/tools";
import { BashTool } from "../../src/tools/bash";
import type { GhRunSnapshot } from "../../src/tools/details/github";
import { EvalTool } from "../../src/tools/eval";
import { formatRunWatchSnapshot } from "../../src/tools/gh-run-watch";
import { DEFAULT_MAX_BYTES, TailBuffer } from "../../src/tools/streaming-output";
import { toolCallResponse, useSessionHarness } from "../helpers/agent-session-8";
import { evalToolSandbox } from "../helpers/codingagen-11";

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
	partialResult: { content: unknown[]; details?: { cells?: Record<string, unknown>[]; [key: string]: unknown } };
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

	/** The bash tool on a bare session that leaves the developer's shell config out. */
	const bashTool = (manager: AsyncJobManager, settings: Record<string, unknown>) =>
		new BashTool({
			cwd: harness.cwd,
			hasUI: false,
			skills: [],
			getAgentId: () => "Main",
			getSessionFile: () => null,
			getClientBridge: () => undefined,
			asyncJobManager: manager,
			settings: Settings.isolated({ "bashInterceptor.enabled": false, ...settings }),
		} as unknown as ToolSession);

	it.each([
		["direct run", { "async.enabled": false, "bash.autoBackground.enabled": false }],
		["foreground job", { "bash.autoBackground.enabled": true, "bash.autoBackground.thresholdMs": 60_000 }],
	] as const)(
		"prints a bash %s's output once across progress ticks, and its result without the shell trace",
		async (_path, overrides) => {
			const manager = new AsyncJobManager({});
			const bash = bashTool(manager, overrides);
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

	it("prints a status snapshot whole when only its header changed above a long unchanged part", () => {
		const toolOutputs = new ToolOutputDeltas();
		const run: GhRunSnapshot = {
			id: 42,
			workflowName: "CI",
			status: "in_progress",
			jobs: ["lint", "unit tests (ubuntu-latest)", "integration tests (windows-latest)"].map((name, index) => ({
				id: index + 1,
				name,
				status: "in_progress",
			})),
		};
		// Each poll rewrites the `Poll` line in the header; the jobs section below it stays the same.
		const snapshots = [1, 2, 3].map(poll => formatRunWatchSnapshot("acme/app", run, poll));
		const deltas = snapshots.map(text => {
			const event = update("watch", "github", { content: [{ type: "text", text }], details: {} });
			return (printableEvent(event, toolOutputs) as PrintedEvent).outputDelta;
		});
		expect(deltas).toEqual(snapshots);
	});

	it("prints only the end a rolling window gained when its tool does not count new output", () => {
		const toolOutputs = new ToolOutputDeltas();
		const tail = new TailBuffer(1024);
		const lines = Array.from({ length: 300 }, (_, i) => `progress ${i}: loss ${(1 / (i + 1)).toFixed(6)}\n`);
		const deltas: (string | undefined)[] = [];
		for (let at = 0; at < lines.length; at += 20) {
			for (const line of lines.slice(at, at + 20)) tail.append(line);
			const event = update("follow", "remote", { content: [{ type: "text", text: tail.text() }] });
			deltas.push((printableEvent(event, toolOutputs) as PrintedEvent).outputDelta);
		}
		expect(deltas.join("")).toBe(lines.join(""));
	});

	it("prints the result a detached bash job settles with after streaming its progress", async () => {
		const manager = new AsyncJobManager({});
		const bash = bashTool(manager, { "async.enabled": true });
		const events: AgentSessionEvent[] = [];
		const frames: AgentToolResult<unknown>[] = [];
		try {
			const started = await bash.execute(
				"job",
				{ command: "printf 'started\\n'; printf 'done\\n'; exit 3", async: true },
				undefined,
				partialResult => {
					frames.push(partialResult);
					events.push(update("job", "bash", partialResult));
				},
			);
			// The call returns while the job runs; the job's updates keep the call's id.
			events.push({ type: "tool_execution_end", toolCallId: "job", toolName: "bash", result: started });
			await manager.waitForAll();
		} finally {
			await manager.dispose({ timeoutMs: 2_000 });
		}

		const toolOutputs = new ToolOutputDeltas();
		const printed = events.map(event => printableEvent(event, toolOutputs) as PrintedEvent);
		expect(printed.at(-1)?.partialResult.details?.async).toMatchObject({ state: "failed" });
		const resultText = (frames.at(-1)?.content ?? []).flatMap(block => (block.type === "text" ? [block.text] : []));
		expect(resultText.join("\n")).toContain("[exit code 3]");
		// A client appending each update's delta holds the job's result, with its output once.
		expect(printed.map(event => event.outputDelta ?? "").join("")).toBe(resultText.join("\n"));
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

describe("eval output in the printed stream", () => {
	const sandbox = evalToolSandbox("print-mode-eval");

	it("prints every line an eval cell repeats after its rolling window filled, without the cell's output copy", async () => {
		// The cell's live window holds twice the inline budget. The first print leaves room for three ticks;
		// later ticks roll the full window over repeats of one line, so it reads exactly as before. The cell
		// paces its ticks on the eval worker's own clock, which host fake timers cannot drive: each pause lets
		// the host's 50 ms update coalescing show the tick in a frame of its own.
		const line = "same line";
		const perTick = 8;
		const ticks = 6;
		const fill = (2 * DEFAULT_MAX_BYTES) / (line.length + 1) - 3 * perTick;
		const code = [
			`const burst = count => print(Array(count).fill(${JSON.stringify(line)}).join("\\n"));`,
			`burst(${fill});`,
			`for (let tick = 0; tick < ${ticks}; tick++) {`,
			"\tawait Bun.sleep(100);",
			`\tburst(${perTick});`,
			"}",
		].join("\n");
		const toolOutputs = new ToolOutputDeltas();
		const printed: PrintedEvent[] = [];
		const result = await new EvalTool(sandbox.session()).execute(
			"cell",
			// A timeout past the cap opens the call with its clamp notice, alone in the first update.
			{ language: "js", code, timeout: 7200 },
			undefined,
			partialResult =>
				printed.push(printableEvent(update("cell", "eval", partialResult), toolOutputs) as PrintedEvent),
		);
		expect(result.isError).not.toBe(true);
		const notice = printed[0]?.outputDelta;
		expect(notice).toStartWith("[timeout clamped: 7200s");
		expect(printed.map(event => event.outputDelta ?? "").join("")).toBe(
			`${notice}\n\n${`${line}\n`.repeat(fill + ticks * perTick)}`,
		);
		const cells = printed.flatMap(event => event.partialResult.details?.cells ?? []);
		expect(cells.length).toBeGreaterThan(0);
		for (const cell of cells) expect(cell).not.toHaveProperty("output");
		for (const event of printed) expect(event.partialResult.content).toEqual([]);
	}, 20_000);
});
