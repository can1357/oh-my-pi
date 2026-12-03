import { describe, expect, it } from "bun:test";
import {
	encodeRpcFrame,
	MAX_RPC_FRAME_BYTES,
	MAX_RPC_REASSEMBLED_BYTES,
	RpcFrameDecoder,
	RpcFrameEncoder,
	RPC_TREE_WRITER_DEPTH,
} from "../src/modes/rpc/rpc-frame";
import type { SessionTreeNode } from "../src/session/session-entries";
import { SessionManager } from "../src/session/session-manager";
import { DEEP_LEVELS, nestedChain, nestingOf } from "../../ai/test/helpers/deep-nesting";

const OVERFLOW_ERROR = "RPC response exceeded the transport limit";
const decode = (frame: string) => JSON.parse(frame) as Record<string, unknown>;
const text = (value: string) => ({ role: "assistant", content: [{ type: "text", text: value }] });
const oversizedHistory = (prefix: string) =>
	Array.from({ length: 20 }, (_, index) => text(`${prefix}-${index}-${"x".repeat(64 * 1024)}`));

/** The most entries on one path from a root of `roots` to a leaf. */
function treeDepth(roots: readonly SessionTreeNode[]): number {
	let deepest = 0;
	const pending = roots.map(node => ({ node, depth: 1 }));
	for (let next = pending.pop(); next; next = pending.pop()) {
		deepest = Math.max(deepest, next.depth);
		for (const child of next.node.children) pending.push({ node: child, depth: next.depth + 1 });
	}
	return deepest;
}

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

/** Asserts a terminal frame kept (shrunk) messages instead of compacting them against streamed snapshots. */
function expectUncompacted(encoded: string, messageCount: number): void {
	const decoded = decode(encoded);
	expect(decoded.messageCount).toBe(messageCount);
	expect(Array.isArray(decoded.messages) && decoded.messages.length > 0).toBe(true);
}

describe("RPC frame encoding", () => {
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

	it("encodes a message_update sharing its snapshot exactly like JSON.stringify", () => {
		const tricky = "replace $& and $1 and $$ then \u2028 line \u2029 sep";
		// 2 blocks stays on plain JSON.stringify; 32 small blocks takes the serialize-once path.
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
				const expected = `${JSON.stringify(frame)}\n`;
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

	// A tool call's arguments come from JSON.parse, which makes `__proto__` an own key; a shrunk frame
	// that drops it shows the client the arguments without one the model sent.
	it("keeps a tool call argument's own __proto__ key when it shrinks the frame", () => {
		const text = "x".repeat(2 * MAX_RPC_FRAME_BYTES);
		const args: unknown = JSON.parse(`{"__proto__":{"a":1},"text":${JSON.stringify(text)}}`);
		const encoded = encodeRpcFrame({ type: "tool_execution_start", toolCallId: "tool-1", toolName: "write", args });
		const decoded = decode(encoded).args as Record<string, unknown>;

		expect(Buffer.byteLength(encoded, "utf8")).toBeLessThanOrEqual(MAX_RPC_FRAME_BYTES);
		expect(String(decoded.text)).toContain("chars elided for RPC frame");
		expect(Object.hasOwn(decoded, "__proto__")).toBe(true);
		expect(Object.getOwnPropertyDescriptor(decoded, "__proto__")?.value).toEqual({ a: 1 });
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

	// A host reading the tree of a session deeper than the writer depth must get the bytes
	// `JSON.stringify` gives, branches, labels and every entry field included; a different byte is
	// a tree the client parses differently from the one the session holds.
	it("encodes a get_tree answer deeper than the writer depth exactly as JSON.stringify", () => {
		const manager = SessionManager.inMemory();
		const ids: string[] = [];
		for (let index = 0; ids.length < RPC_TREE_WRITER_DEPTH + 600; index++) {
			// Every 100 entries the leaf moves back one entry, so the next one starts a sibling branch.
			if (index % 100 === 99) manager.branch(ids[ids.length - 2]!);
			ids.push(
				index % 3 === 0
					? manager.appendMessage({ role: "user", content: `u${index} "quoted"\n`, timestamp: index })
					: manager.appendCustomEntry("probe", {
							index,
							at: new Date(index),
							skipped: undefined,
							list: [undefined],
						}),
			);
			if (index % 50 === 0) ids.push(manager.appendLabelChange(ids[ids.length - 1]!, `label ${index}`));
		}
		const tree = manager.getTree();
		expect(treeDepth(tree)).toBeGreaterThan(RPC_TREE_WRITER_DEPTH);
		const leafId = manager.getLeafId();
		const frame = { id: "tree", type: "response", command: "get_tree", success: true, data: { tree, leafId } };
		expect(new RpcFrameEncoder().encode(frame)).toBe(`${JSON.stringify(frame)}\n`);
	});

	// A tool returns any JSON and its result rides an event frame as deep as a transcript line holds; a frame
	// over 1 MiB is shrunk, and an `agent_end` over it drops the messages already streamed.
	describe("a frame over 1 MiB holding a value nested 50,000 levels", () => {
		const big = "z".repeat(2 * MAX_RPC_FRAME_BYTES);

		it("shrinks the frame's strings and keeps the nested value", () => {
			const frame = decode(encodeRpcFrame({ type: "tool_execution_end", result: { details: nestedChain(), big } }));
			const result = frame.result as Record<string, unknown>;
			expect(nestingOf(result.details).levels).toBe(DEEP_LEVELS);
			expect(String(result.big).length).toBeLessThan(big.length);
		}, 60_000);

		it("drops the streamed message from an agent_end", () => {
			const message = { role: "toolResult", details: nestedChain() };
			const streamed = JSON.parse(JSON.stringify({ role: "toolResult", details: { leaf: "stand-in" } }));
			streamed.details = nestedChain();
			const frame = decode(
				encodeRpcFrame({ type: "agent_end", messages: [message, { role: "user", content: big }] }, 0, [streamed]),
			);
			expect(frame.messageCount).toBe(2);
			expect((frame.messages as Array<Record<string, unknown>>).map(entry => entry.role)).toEqual(["user"]);
		}, 60_000);
	});
});
