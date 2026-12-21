import { describe, expect, it } from "bun:test";
import { serializeConversation } from "@oh-my-pi/pi-agent-core/compaction/utils";
import type { Message } from "@oh-my-pi/pi-ai";
import { assistantMsg } from "./utilities";

const toolResult = (text: string): Message => ({
	role: "toolResult",
	toolCallId: "tc1",
	toolName: "read",
	content: [{ type: "text", text }],
	isError: false,
	timestamp: 0,
});

describe("serializeConversation", () => {
	it("truncates long tool results only", () => {
		const result = serializeConversation([toolResult("x".repeat(5000))]);
		expect(result).toContain("[... 3000 more characters truncated]");
		expect(result).toContain(`[Tool Result]: ${"x".repeat(2000)}`);
		expect(result).not.toContain("x".repeat(3000));

		const short = "x".repeat(1500);
		expect(serializeConversation([toolResult(short)])).toBe(`[Tool Result]: ${short}`);
	});

	it("does not truncate assistant or user messages", () => {
		const longText = "y".repeat(5000);
		const result = serializeConversation([
			{ role: "user", content: [{ type: "text", text: longText }], timestamp: 0 },
			assistantMsg(longText),
		]);
		expect(result).not.toContain("truncated");
		expect(result.split(longText)).toHaveLength(3);
	});
});
