import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { encodeRpcFrame, MAX_RPC_FRAME_BYTES } from "../src/modes/rpc/rpc-frame";
import { pageRpcMessages, type RpcMessageSnapshot } from "../src/modes/rpc/rpc-messages";

function message(index: number, bytes = 32 * 1024): AgentMessage {
	return { role: "user", content: `${index}:${"x".repeat(bytes)}`, timestamp: index };
}

const snapshot: RpcMessageSnapshot = {
	sessionId: "session-1",
	leafId: "leaf-1",
	messageCount: 40,
};

describe("RPC message pagination", () => {
	it("reconstructs a large history from v1-safe pages without loss or overlap", () => {
		const messages = Array.from({ length: snapshot.messageCount }, (_, index) => message(index));
		const reconstructed: AgentMessage[] = [];
		let cursor: string | undefined;
		let pageCount = 0;

		do {
			const page = pageRpcMessages(messages, snapshot, { cursor, limit: 256 });
			const encoded = encodeRpcFrame({
				id: `page-${pageCount}`,
				type: "response",
				command: "get_messages_page",
				success: true,
				data: page,
			});
			expect(Buffer.byteLength(encoded, "utf8")).toBeLessThanOrEqual(MAX_RPC_FRAME_BYTES);
			expect(JSON.parse(encoded).data).toEqual(page);
			reconstructed.push(...page.messages);
			cursor = page.nextCursor;
			pageCount++;
		} while (cursor);

		expect(pageCount).toBeGreaterThan(1);
		expect(reconstructed).toEqual(messages);
	});

	it("sizes pages by escaped bytes, so line breakers that fit raw still split across pages", () => {
		// 100,000 U+0085 are 200 KB raw but 600 KB as `\u0085` escapes: two fit 768 KiB raw, not 1 MiB escaped.
		const messages: AgentMessage[] = [0, 1].map(index => ({
			role: "user",
			content: `${index}:${"\u0085".repeat(100_000)}`,
			timestamp: index,
		}));
		const nelSnapshot = { sessionId: "session-3", leafId: "leaf-3", messageCount: messages.length };
		const first = pageRpcMessages(messages, nelSnapshot, { limit: 256 });
		expect(first.messages).toEqual([messages[0]]);
		const second = pageRpcMessages(messages, nelSnapshot, { cursor: first.nextCursor, limit: 256 });
		expect(second.messages).toEqual([messages[1]]);
		expect(second.nextCursor).toBeUndefined();

		for (const [index, page] of [first, second].entries()) {
			const encoded = encodeRpcFrame({
				id: `page-${index}`,
				type: "response",
				command: "get_messages_page",
				success: true,
				data: page,
			});
			expect(JSON.parse(encoded)).toMatchObject({ success: true, data: page });
		}
	});

	it("rejects a cursor after the session snapshot changes", () => {
		const messages = [message(0, 10), message(1, 10)];
		const original = { ...snapshot, messageCount: messages.length };
		const first = pageRpcMessages(messages, original, { limit: 1 });
		if (!first.nextCursor) throw new Error("Expected the second page cursor");

		expect(() =>
			pageRpcMessages(messages, { ...original, leafId: "leaf-2" }, { cursor: first.nextCursor, limit: 1 }),
		).toThrow("RPC message cursor is stale");
	});

	it("returns one individually oversized message so negotiated v2 can carry it losslessly", () => {
		const messages = [message(0, 2 * 1024 * 1024), message(1, 128)];
		const first = pageRpcMessages(
			messages,
			{ sessionId: "session-2", leafId: "leaf-2", messageCount: messages.length },
			{ limit: 10 },
		);

		expect(first.messages).toEqual([messages[0]]);
		expect(first.nextCursor).toBeDefined();
	});
});
