import { describe, expect, it } from "bun:test";
import { stringifyJsonLine } from "@oh-my-pi/pi-utils/json";
import type { ShellTrace } from "@oh-my-pi/pi-wire";
import {
	encodeRpcFrame,
	MAX_RPC_FRAME_BYTES,
	MAX_RPC_REASSEMBLED_BYTES,
	RpcFrameDecoder,
	RpcFrameEncoder,
} from "../src/modes/rpc/rpc-frame";

const OVERFLOW_ERROR = "RPC response exceeded the transport limit";
const decode = (frame: string) => JSON.parse(frame) as Record<string, unknown>;
const text = (value: string) => ({ role: "assistant", content: [{ type: "text", text: value }] });
const oversizedHistory = (prefix: string) =>
	Array.from({ length: 20 }, (_, index) => text(`${prefix}-${index}-${"x".repeat(64 * 1024)}`));

/** An encoder in a started run that has already streamed `message_end` for each of `streamed`. */
function streamingEncoder(version: 1 | 2, streamed: readonly object[] = []): RpcFrameEncoder {
	const encoder = new RpcFrameEncoder();
	encoder.setProtocolVersion(version);
	encoder.encode({ type: "agent_start" });
	for (const message of streamed) encoder.encode({ type: "message_end", message });
	return encoder;
}

/** Decodes a frame after asserting it fits the physical byte ceiling. */
function decodeBounded(encoded: string): Record<string, unknown> {
	expect(Buffer.byteLength(encoded, "utf8")).toBeLessThanOrEqual(MAX_RPC_FRAME_BYTES);
	return decode(encoded);
}

function bashUpdate(trace: ShellTrace, state?: "running" | "completed") {
	return {
		type: "tool_execution_update",
		toolCallId: "call-1",
		toolName: "bash",
		args: { command: trace.script },
		partialResult: {
			content: [{ type: "text", text: "latest output" }],
			details: { trace, ...(state && { async: { state, jobId: "job-1", type: "bash" } }) },
		},
	};
}

/** Asserts a terminal frame kept (shrunk) messages instead of compacting them against streamed snapshots. */
function expectUncompacted(encoded: string, messageCount: number): void {
	const decoded = decode(encoded);
	expect(decoded.messageCount).toBe(messageCount);
	expect(Array.isArray(decoded.messages) && decoded.messages.length > 0).toBe(true);
}

describe("RPC frame encoding", () => {
	it("bounds foreground bash and background subagent traces on the wire without losing output or recent replay", () => {
		const trace: ShellTrace = {
			v: 1,
			seq: 3,
			t_ns: 3,
			script: "printf x",
			units: [],
			history: [
				{ kind: "Output", seq: 1, t_ns: 1, text: "🙂\u2028".repeat(7_000) },
				{ kind: "IterStart", seq: 2, t_ns: 2, iteration: 4 },
				{ kind: "Output", seq: 3, t_ns: 3, text: "latest output" },
			],
		};
		const expectedTrace = { ...trace, history: trace.history?.slice(1), historyTruncated: true };
		const foreground = bashUpdate(trace);
		const background = bashUpdate(trace, "running");
		const subagent = { type: "subagent_event", payload: { id: "worker", event: background } };
		const expected = (event: typeof foreground) => ({
			...event,
			partialResult: {
				...event.partialResult,
				details: { ...event.partialResult.details, trace: expectedTrace },
			},
		});
		const v1 = streamingEncoder(1).encode(foreground);
		const v2 = streamingEncoder(2).encode(subagent);
		expect(Buffer.byteLength(v1)).toBeLessThan(64 * 1024);
		expect(Buffer.byteLength(v2)).toBeLessThan(64 * 1024);
		expect(decode(v1)).toEqual(expected(foreground));
		expect(decode(v2)).toEqual({ ...subagent, payload: { ...subagent.payload, event: expected(background) } });

		// The finished job may carry a larger persisted trace for replay.
		const settled = bashUpdate({ ...trace, status: 0 }, "completed");
		expect(decode(streamingEncoder(2).encode(settled))).toEqual(settled);
	});

	it("keeps bash progress text when even the trace structure is over budget", () => {
		const frame = bashUpdate({ v: 1, seq: 0, t_ns: 0, script: `# ${"🙂".repeat(20_000)}`, units: [] }, "running");
		expect(decode(encodeRpcFrame(frame))).toEqual({
			...frame,
			partialResult: {
				content: frame.partialResult.content,
				details: { async: { state: "running", jobId: "job-1", type: "bash" } },
			},
		});
	});

	it("passes fitting frames through verbatim and reads a message_end message once", () => {
		const response = { id: "request-1", type: "response", command: "get_state", success: true, data: { ok: true } };
		expect(encodeRpcFrame(response)).toBe(`${JSON.stringify(response)}\n`);
		// A fitting agent_end keeps every message, including a terminal error no message_end streamed.
		const done = text("done");
		const aborted = { ...text(""), stopReason: "aborted", errorMessage: "Request was aborted" };
		const end = { type: "agent_end", messages: [done, aborted] };
		expect(streamingEncoder(1, [done]).encode(end)).toBe(`${JSON.stringify(end)}\n`);

		for (const version of [1, 2] as const) {
			let reads = 0;
			const event = {
				type: "message_end",
				get message() {
					reads++;
					return done;
				},
			};
			expect(decode(streamingEncoder(version).encode(event))).toEqual({ type: "message_end", message: done });
			expect(reads).toBe(1);
		}
	});

	it("encodes a message_update sharing its snapshot exactly like stringifyJsonLine, one line that round-trips", () => {
		const tricky = "replace $& and $1 and $$ then \u2028 line \u2029 sep \u0085 nel";
		// 2 blocks stays on one whole-frame stringify; 32 small blocks takes the serialize-once path.
		for (const blockCount of [2, 32]) {
			const message = {
				role: "assistant",
				content: Array.from({ length: blockCount }, (_, index) =>
					index % 2 === 0
						? { type: "text", text: `${index}: ${tricky}` }
						: { type: "toolCall", id: `call-${index}`, arguments: { path: tricky, skipped: undefined } },
				),
				usage: { input: 1, output: 2 },
				errorMessage: undefined,
				timestamp: 1,
			};
			const event = { type: "text_delta", contentIndex: 0, delta: tricky, partial: message };
			for (const frame of [
				{ type: "message_update", message, assistantMessageEvent: event },
				{ assistantMessageEvent: event, type: "message_update", trailing: tricky, message },
			]) {
				const expected = `${stringifyJsonLine(frame)}\n`;
				expect(expected.slice(0, -1)).not.toMatch(/[\n\r\u0085\u2028\u2029]/);
				expect(JSON.parse(expected)).toEqual(JSON.parse(JSON.stringify(frame)));
				expect(encodeRpcFrame(frame)).toBe(expected);
				for (const version of [1, 2] as const) expect(streamingEncoder(version).encode(frame)).toBe(expected);
			}
		}
	});

	it("compacts an oversized agent_end past an explicit streamed message count", () => {
		const messages = oversizedHistory("message");
		const encoded = encodeRpcFrame({ type: "agent_end", messages, telemetry: { stepCount: 42 } }, messages.length);
		expect(decodeBounded(encoded)).toEqual({
			type: "agent_end",
			messages: [],
			messageCount: messages.length,
			telemetry: { stepCount: 42 },
		});
	});

	it("compacts agent_end against message_end snapshots, kept across a continuing run until it ends", () => {
		const active = oversizedHistory("active");
		// Undefined fields drop out of the message_end JSON, so the snapshots still match the terminal messages.
		const encoder = streamingEncoder(
			1,
			active.map(message => ({ ...message, disabledFeatures: undefined, toolCallAbortMessages: undefined })),
		);
		const stale = text("stale");
		const continuing = { type: "agent_end", messages: [stale], willContinue: true };
		expect(decode(encoder.encode(continuing))).toEqual(continuing);
		expect(decodeBounded(encoder.encode({ type: "agent_end", messages: active }))).toEqual({
			type: "agent_end",
			messages: [],
			messageCount: active.length,
		});
		// The run ended and dropped its snapshots, so a replay is shrunk instead of compacted.
		expectUncompacted(encoder.encode({ type: "agent_end", messages: active }), active.length);
	});

	it("does not let later mutation rewrite the message_end snapshot", () => {
		const messages = oversizedHistory("before");
		const encoder = streamingEncoder(1, messages);
		messages[0].content[0].text = "after";
		expectUncompacted(encoder.encode({ type: "agent_end", messages }), messages.length);
	});

	it.each([
		{
			name: "a multi-byte string",
			frame: { type: "message_end", message: text("😀".repeat(300_000)) },
			marker: "chars elided for RPC frame",
		},
		{
			name: "objects with many small fields",
			frame: {
				type: "tool_execution_end",
				toolCallId: "tool-1",
				details: Object.fromEntries(
					Array.from({ length: 12_000 }, (_, index) => [`field-${index}`, `value-${index}-${"x".repeat(64)}`]),
				),
			},
			marker: "rpcFrameElidedKeys",
		},
	])("bounds $name without losing the event discriminator", ({ frame, marker }) => {
		const encoded = encodeRpcFrame(frame);
		expect(decodeBounded(encoded).type).toBe(frame.type);
		expect(encoded).toContain(marker);
	});

	it("fails oversized responses instead of returning partial data, and bounds v2 frames above the reassembly ceiling", () => {
		const response = { id: "request-2", type: "response", command: "get_state" };
		const failed = { ...response, success: false, error: OVERFLOW_ERROR };
		const tooLarge = { ...response, success: true, data: { transcript: "x".repeat(MAX_RPC_FRAME_BYTES) } };
		expect(decodeBounded(encodeRpcFrame(tooLarge))).toEqual(failed);
		const hugeId = decodeBounded(
			encodeRpcFrame({ ...response, id: "😀".repeat(Math.ceil(MAX_RPC_FRAME_BYTES / 4)), success: true, data: {} }),
		);
		expect(hugeId.success).toBe(false);
		expect(hugeId.id).toContain("chars elided for RPC frame");

		const huge = "😀".repeat(Math.ceil(MAX_RPC_REASSEMBLED_BYTES / 4));
		const encoder = streamingEncoder(2);
		expect(decode(encoder.encode({ ...tooLarge, data: { transcript: huge } }))).toEqual(failed);
		// A terminal frame keeps its message count.
		expect(decode(encoder.encode({ type: "agent_end", messages: [{ role: "assistant", content: huge }] }))).toEqual({
			type: "agent_end",
			messages: [],
			messageCount: 1,
		});
	});

	it("losslessly chunks oversized protocol v2 frames into bounded lines, including one exactly at the boundary", () => {
		const roundTrip = (frame: object) => {
			const lines = streamingEncoder(2).encode(frame).trimEnd().split("\n");
			const decoder = new RpcFrameDecoder();
			let decoded: object | undefined;
			for (const line of lines) {
				expect(Buffer.byteLength(`${line}\n`, "utf8")).toBeLessThanOrEqual(MAX_RPC_FRAME_BYTES);
				decoded = decoder.push(JSON.parse(line));
			}
			expect(decoded).toEqual(frame);
			return lines.length;
		};
		const response = { id: "request-v2", type: "response", command: "get_messages", success: true };
		expect(
			roundTrip({ ...response, data: { messages: [{ role: "assistant", content: "😀".repeat(300_000) }] } }),
		).toBeGreaterThan(1);

		const boundary = { ...response, data: { payload: "" } };
		boundary.data.payload = "x".repeat(MAX_RPC_FRAME_BYTES - Buffer.byteLength(JSON.stringify(boundary), "utf8"));
		roundTrip(boundary);
	});

	it("rejects interrupted protocol v2 chunk sequences", () => {
		const decoder = new RpcFrameDecoder();
		const chunk = { type: "rpc_chunk", count: 2, byteLength: MAX_RPC_FRAME_BYTES + 1 };
		decoder.push({ ...chunk, chunkId: "chunk-1", index: 0, data: "ew==" });
		expect(() => decoder.push({ ...chunk, chunkId: "chunk-2", index: 1, data: "fQ==" })).toThrow(
			"rpc chunk sequence mismatch",
		);
	});
});
