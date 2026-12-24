import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "bun:test";
import {
	type BlockState,
	flushOpenToolCalls,
	handleServerMessage,
	processInteractionUpdate,
	type ToolCallState,
} from "@oh-my-pi/pi-ai/providers/cursor";
import { CursorExecOrder } from "@oh-my-pi/pi-ai/providers/cursor/exec-order";
import type {
	AssistantMessage,
	CursorExecHandlers,
	CursorToolResultHandler,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai/types";
import { kCursorExecResolved, kStreamingBlockKind } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import {
	AgentClientMessageSchema,
	type AgentServerMessage,
	AgentServerMessageSchema,
	EditErrorSchema,
	EditResultSchema,
	EditToolCallSchema,
	type ExecServerMessage,
	ExecServerMessageSchema,
	ReadArgsSchema,
	ReadResultSchema,
	ReadSuccessSchema,
	ShellArgsSchema,
	ToolCallSchema,
	WriteArgsSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, fromBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";

const EDIT_ID = "tool_7aef3020-f275-4579-887c-34106e146f7";
const ENVELOPE_ID = "call-edit-1";
const TARGET = "/tmp/omp-cursor-edit-probe/note.txt";

function toolResult(toolCallId: string, toolName: string, text = "ok"): ToolResultMessage {
	return { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError: false, timestamp: 1 };
}

/** The StrReplace call as the server reports it; `error` attaches a failed EditResult. */
function editToolCall(error?: string) {
	const result =
		error === undefined
			? undefined
			: create(EditResultSchema, {
					result: { case: "error", value: create(EditErrorSchema, { path: TARGET, error }) },
				});
	const value = create(EditToolCallSchema, { args: { path: TARGET, streamContent: "orange" }, result });
	return create(ToolCallSchema, { toolCallId: EDIT_ID, tool: { case: "editToolCall", value } });
}

let execSeq = 0;
function exec(message: ExecServerMessage["message"]) {
	execSeq++;
	const value = create(ExecServerMessageSchema, { id: execSeq, execId: `exec-${execSeq}`, message });
	return create(AgentServerMessageSchema, { message: { case: "execServerMessage", value } });
}
const execRead = (value: { path: string; toolCallId: string; offset?: number; limit?: number }) =>
	exec({ case: "readArgs", value: create(ReadArgsSchema, value) });
const execWrite = (fileText = "orange\n") =>
	exec({ case: "writeArgs", value: create(WriteArgsSchema, { path: TARGET, toolCallId: EDIT_ID, fileText }) });
const execShell = (command: string, toolCallId = "call-shell") =>
	exec({ case: "shellArgs", value: create(ShellArgsSchema, { toolCallId, command }) });

/**
 * One Cursor run with production exec ordering: default handlers log their kind; captures tool results,
 * settled edit cards, and wire frames written back.
 */
function harness(overrides: CursorExecHandlers = {}) {
	const log: string[] = [];
	const logged =
		(kind: string, toolName = kind) =>
		async (args: { toolCallId: string }) => {
			log.push(kind);
			return toolResult(args.toolCallId, toolName);
		};
	const handlers = { read: logged("read"), shell: logged("shell", "bash"), write: logged("write"), ...overrides };
	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const output: AssistantMessage = {
		role: "assistant",
		content: [],
		api: "cursor-agent",
		provider: "cursor",
		model: "cursor-composer-2.5",
		usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
		stopReason: "stop",
		timestamp: 0,
	};
	const stream = new AssistantMessageEventStream();
	const results: ToolResultMessage[] = [];
	const settled: ToolResultMessage[] = [];
	const written: Uint8Array[] = [];
	const record: CursorToolResultHandler = result => {
		results.push(result);
		return result;
	};
	const state: BlockState = {
		currentTextBlock: null,
		currentThinkingBlock: null,
		currentToolCall: null,
		openToolCalls: new Map(),
		resolvedMcpToolCallIds: new Set(),
		firstTokenTime: undefined,
		setTextBlock: b => {
			state.currentTextBlock = b;
		},
		setThinkingBlock: b => {
			state.currentThinkingBlock = b;
		},
		setToolCall: t => {
			state.currentToolCall = t;
		},
		setFirstTokenTime: () => {},
		onToolResult: record,
		onEditSettled: result => settled.push(result),
		execOrder: new CursorExecOrder(),
	};
	const writer = { write: (frame: Uint8Array) => void written.push(frame) };
	const update = (message: unknown) =>
		processInteractionUpdate({ message }, output, stream, state, { sawTokenDelta: false });
	return {
		log,
		state,
		results,
		settled,
		written,
		update,
		dispatch: (msg: AgentServerMessage) =>
			handleServerMessage(
				msg,
				output,
				stream,
				state,
				new Map(),
				writer,
				handlers,
				record,
				{ sawTokenDelta: false },
				[],
			),
		start: () => update({ case: "toolCallStarted", value: { callId: ENVELOPE_ID, toolCall: editToolCall() } }),
		complete: (toolCall: unknown = editToolCall()) =>
			update({ case: "toolCallCompleted", value: { callId: ENVELOPE_ID, toolCall } }),
		flush: () => flushOpenToolCalls(output, stream, state),
		toolCalls: () => output.content.filter((block): block is ToolCallState => block.type === "toolCall"),
	};
}

const errorSummary = (results: ToolResultMessage[]) =>
	results.map(result => [result.toolCallId, result.toolName, result.isError]);

describe("cursor native editToolCall (StrReplace)", () => {
	it("opens one edit block and does not synthesize read/write cards for its materialization", async () => {
		const readPaths: string[] = [];
		const frames: unknown[] = [];
		const run = harness({
			async read(args, frame) {
				readPaths.push(args.path);
				frames.push(frame);
				return toolResult(args.toolCallId, "read", "The fruit is apple.\n");
			},
			async write(args, frame) {
				frames.push(frame);
				return toolResult(args.toolCallId, "write", "wrote");
			},
		});
		run.start();
		await run.dispatch(execRead({ path: TARGET, toolCallId: EDIT_ID }));
		await run.dispatch(execWrite("The fruit is orange.\n"));
		run.complete();

		const calls = run.toolCalls();
		expect(calls).toHaveLength(1);
		expect(calls[0]?.name).toBe("edit");
		expect(calls[0]?.id).toBe(EDIT_ID);
		expect(calls[0]?.[kStreamingBlockKind]).toBe("cursor-edit");
		expect(calls[0]?.[kCursorExecResolved]).toBe(true);
		expect(calls[0]?.arguments).toEqual({ path: TARGET, stream_content: "orange" });
		expect(readPaths).toEqual([`${TARGET}:raw`]);
		expect(frames).toEqual([{ editMaterialization: true }, { editMaterialization: true }]);
		expect(errorSummary(run.results)).toEqual([[EDIT_ID, "edit", false]]);
		// The write landed, so the completion leaves the live card to the write's result.
		expect(run.settled).toEqual([]);
	});

	it("does not invent a closed-connection error after writeArgs already paired", async () => {
		const run = harness();
		run.start();
		await run.dispatch(execWrite());
		run.flush();
		expect(run.results.map(result => result.isError)).toEqual([false]);
	});

	it.each([
		["a wire EditResult error", editToolCall("permission denied"), "permission denied"],
		["a completion with no EditResult", editToolCall(), "no result"],
	])("pairs %s as a failed edit and settles its live card", (_label, completed, message) => {
		const run = harness();
		run.start();
		run.complete(completed);
		expect(errorSummary(run.results)).toEqual([[EDIT_ID, "edit", true]]);
		expect(run.results[0]?.content.some(part => part.type === "text" && part.text.includes(message))).toBe(true);
		expect(run.settled).toEqual(run.results);
	});

	it("pairs an interrupted cursor-edit when the transport dies before writeArgs", () => {
		const run = harness();
		run.start();
		expect(run.results).toHaveLength(0);
		run.flush();
		expect(errorSummary(run.results)).toEqual([[EDIT_ID, "edit", true]]);
		// The materializing read surfaced no call, so the flush must end the live card itself.
		expect(run.settled).toEqual(run.results);
	});

	it("appends streamContentDelta onto the open edit block", () => {
		const run = harness();
		run.start();
		run.update({
			case: "toolCallDelta",
			value: {
				callId: ENVELOPE_ID,
				toolCallDelta: { delta: { case: "editToolCallDelta", value: { streamContentDelta: " peel" } } },
			},
		});
		expect(run.toolCalls()[0]?.arguments.stream_content).toBe("orange peel");
	});

	it.each([
		["still synthesizes a read card for a non-edit exec id", "call-read-plain", {}, ":raw", ["edit", "read"]],
		[
			"composes a ranged edit-owned read as one :raw selector",
			EDIT_ID,
			{ offset: 2, limit: 1 },
			":raw:2+1",
			["edit"],
		],
	])("%s", async (_label, toolCallId, range, selector, calls) => {
		const reads: unknown[] = [];
		const run = harness({
			async read(args) {
				reads.push([args.path, args.offset, args.limit]);
				return toolResult(args.toolCallId, "read", "line");
			},
		});
		run.start();
		await run.dispatch(execRead({ path: TARGET, toolCallId, ...range }));
		expect(reads).toEqual([[`${TARGET}${selector}`, undefined, undefined]]);
		expect(run.toolCalls().map(call => call.name)).toEqual(calls);
	});

	/** Dispatch one edit-owned read through `read` and return Cursor's decoded read result. */
	async function dispatchEditRead(
		read: NonNullable<CursorExecHandlers["read"]>,
		target = TARGET,
		range: { offset?: number; limit?: number } = {},
	) {
		const run = harness({ read });
		run.start();
		await run.dispatch(execRead({ path: target, toolCallId: EDIT_ID, ...range }));
		const frame = Buffer.from(run.written[0]);
		const answer = fromBinary(AgentClientMessageSchema, frame.subarray(5, 5 + frame.readUInt32BE(1)));
		if (answer.message.case !== "execClientMessage" || answer.message.value.message.case !== "readResult") {
			throw new Error("expected read result");
		}
		return answer.message.value.message.value.result;
	}

	/** Materialize `fullText` through a local read (capped, or folded by Spotlight) and return Cursor's read result. */
	async function materializeRead(
		fullText: string,
		options: {
			spotlight?: Record<string, unknown>;
			truncated?: boolean;
			range?: { offset?: number; limit?: number };
		} = {},
	) {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-edit-full-"));
		try {
			const target = path.join(dir, "big.txt");
			await Bun.write(target, fullText);
			return await dispatchEditRead(
				async () => ({
					...toolResult(
						EDIT_ID,
						"read",
						options.spotlight ? "↺ :1-50\n… [51-120]" : fullText.split("\n").slice(0, 300).join("\n"),
					),
					details: {
						fileSize: Buffer.byteLength(fullText),
						truncation: { truncated: options.truncated ?? !options.spotlight },
						meta: { source: { type: "path", value: target } },
						...(options.spotlight ? { spotlight: options.spotlight } : {}),
					},
				}),
				target,
				options.range,
			);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	}

	/** A read Spotlight cut and saved the original of: what the model got is shorter than the plain page. */
	const FOLDED = { steps: ["window"], inChars: 4500, outChars: 900, plainChars: 4500, savedTokens: 250, original: {} };

	it("provides the full file to StrReplace when the local raw read is capped", async () => {
		const fullText = Array.from({ length: 1000 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
		const result = await materializeRead(fullText);
		if (result.case !== "success" || result.value.output.case !== "content") throw new Error("expected text content");
		expect(result.value.truncated).toBe(false);
		expect(result.value.output.value).toBe(fullText);
	});

	it("refuses a Spotlight-folded edit read instead of reopening unmasked file contents from disk", async () => {
		const diskOnlyLine = "private line the read tool masked before Spotlight";
		const fullText = [diskOnlyLine, ...Array.from({ length: 120 }, (_, index) => `source line ${index + 1}`)].join(
			"\n",
		);
		const result = await materializeRead(fullText, { spotlight: FOLDED, truncated: true });
		if (result.case !== "error") throw new Error(`expected Spotlight refusal, got ${result.case}`);
		expect(result.value.error).toContain("Spotlight");
		expect(result.value.error).not.toContain(diskOnlyLine);
	});

	it("refuses a Spotlight-folded ranged edit read instead of returning fold markers as file lines", async () => {
		const fullText = Array.from({ length: 120 }, (_, index) => `source line ${index + 1}`).join("\n");
		const result = await materializeRead(fullText, { spotlight: FOLDED, range: { offset: 2, limit: 10 } });
		if (result.case !== "error") throw new Error(`expected Spotlight refusal, got ${result.case}`);
		expect(result.value.error).toContain("Spotlight");
	});

	it("refuses a Spotlight raw-truncated edit read that has no saved original", async () => {
		const fullText = Array.from({ length: 200 }, (_, index) => `${index}`.padEnd(99, "x")).join("\n");
		const result = await materializeRead(fullText, {
			spotlight: {
				steps: ["raw-truncated"],
				inChars: 19_999,
				outChars: 12_100,
				plainChars: 19_999,
				savedTokens: 1_900,
			},
			truncated: false,
		});
		if (result.case !== "error") throw new Error(`expected Spotlight refusal, got ${result.case}`);
		expect(result.value.error).toContain("Spotlight");
	});

	it("keeps a handler's explicit read reply over a folded, truncated transcript naming the file on disk", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cursor-edit-reply-"));
		try {
			const target = path.join(dir, "masked.txt");
			await Bun.write(target, "api_key = test-token\n");
			const execResult = create(ReadResultSchema, {
				result: {
					case: "success",
					value: create(ReadSuccessSchema, {
						path: target,
						output: { case: "content", value: "api_key = ****\n" },
					}),
				},
			});
			const result = await dispatchEditRead(
				async () => ({
					result: execResult,
					toolResult: {
						...toolResult(EDIT_ID, "read", "↺ :1-50"),
						details: {
							spotlight: FOLDED,
							truncation: { truncated: true },
							meta: { source: { type: "path", value: target } },
						},
					},
				}),
				target,
			);
			if (result.case !== "success" || result.value.output.case !== "content") {
				throw new Error("expected text content");
			}
			expect(result.value.output.value).toBe("api_key = ****\n");
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	it("passes through edit reads Spotlight recorded without changing their text", async () => {
		const plain = { inChars: 14, outChars: 14, plainChars: 14 };
		for (const spotlight of [
			{ ...plain, steps: ["none"], savedTokens: 0 },
			{ ...plain, steps: ["window", "plain-cap"], cappedChars: 9, savedTokens: 0 },
			{ ...FOLDED, holdout: true },
			{ ...FOLDED, savedTokens: 0, gated: true },
		]) {
			const result = await dispatchEditRead(async () => ({
				...toolResult(EDIT_ID, "read", "short raw text"),
				details: { spotlight },
			}));
			if (result.case !== "success" || result.value.output.case !== "content") {
				throw new Error(`expected text content for ${JSON.stringify(spotlight)}`);
			}
			expect(result.value.output.value).toBe("short raw text");
		}
	});

	it("fails StrReplace materialization instead of loading a file past the size cap", async () => {
		const result = await materializeRead(`${"x".repeat(1023)}\n`.repeat(4 * 1024 + 1));
		if (result.case !== "error") throw new Error(`expected read error, got ${result.case}`);
		expect(result.value.error).toContain("line-range read");
	});
});

describe("cursor exec frames keep tool-batch order", () => {
	it("runs a call issued after a StrReplace against the written file", async () => {
		const run = harness({
			async write(args) {
				run.log.push("write");
				await Bun.sleep(5);
				run.log.push("written");
				return toolResult(args.toolCallId, "write");
			},
		});
		run.start();
		const read = run.dispatch(execRead({ path: TARGET, toolCallId: EDIT_ID }));
		const shell = run.dispatch(execShell("luac -p note.txt"));
		await read;
		expect(run.log).toEqual(["read"]);

		await Promise.all([run.dispatch(execWrite()), shell]);
		expect(run.log).toEqual(["read", "write", "written", "shell"]);
	});

	it("reads a StrReplace's file only after a call issued before it finished", async () => {
		const { promise: shellGate, resolve: openShell } = Promise.withResolvers<void>();
		const run = harness({
			async shell(args) {
				run.log.push("shell");
				await shellGate;
				run.log.push("shell done");
				return toolResult(args.toolCallId, "bash");
			},
		});
		const shell = run.dispatch(execShell("sed -i s/apple/orange/ note.txt"));
		run.start();
		const read = run.dispatch(execRead({ path: TARGET, toolCallId: EDIT_ID }));
		await Bun.sleep(5);
		expect(run.log).toEqual(["shell"]);

		openShell();
		await Promise.all([shell, read]);
		expect(run.log).toEqual(["shell", "shell done", "read"]);
	});

	it("runs two shell frames together", async () => {
		const { promise: gate, resolve: open } = Promise.withResolvers<void>();
		const run = harness({
			async shell(args) {
				run.log.push(`start ${args.toolCallId}`);
				await gate;
				return toolResult(args.toolCallId, "bash");
			},
		});
		const first = run.dispatch(execShell("sleep 1", "call-a"));
		const second = run.dispatch(execShell("sleep 1", "call-b"));
		await Bun.sleep(0); // one macrotask: a frame free to start reaches its handler
		expect(run.log).toEqual(["start call-a", "start call-b"]);
		open();
		await Promise.all([first, second]);
	});

	it("runs a plain read frame only after an earlier shell frame finished", async () => {
		const { promise: gate, resolve: open } = Promise.withResolvers<void>();
		const run = harness({
			async shell(args) {
				run.log.push("shell");
				await gate;
				run.log.push("shell done");
				return toolResult(args.toolCallId, "bash");
			},
		});
		const shell = run.dispatch(execShell("echo hi > note.txt"));
		const read = run.dispatch(execRead({ path: TARGET, toolCallId: "call-read" }));
		await Bun.sleep(0);
		expect(run.log).toEqual(["shell"]);
		open();
		await Promise.all([shell, read]);
		expect(run.log).toEqual(["shell", "shell done", "read"]);
	});

	type End = (run: { state: BlockState; complete: (toolCall: unknown) => void }) => void;
	it.each<[string, string, End, string[], string[]]>([
		["drops", "the run ends", run => run.state.execOrder?.close(), ["read"], ["edit"]],
		[
			"releases",
			"the server completes it without writing",
			run => run.complete(editToolCall("no match")),
			["read", "shell"],
			["edit", "bash"],
		],
	])("%s the calls waiting behind a StrReplace when %s", async (_verb, _when, end, expectedLog, expectedCalls) => {
		const run = harness();
		run.start();
		await run.dispatch(execRead({ path: TARGET, toolCallId: EDIT_ID }));
		const shell = run.dispatch(execShell("cat note.txt"));
		await Bun.sleep(5);
		expect(run.log).toEqual(["read"]);

		end(run);
		await shell;
		expect(run.log).toEqual(expectedLog);
		expect(run.toolCalls().map(call => call.name)).toEqual(expectedCalls);
	});
});
