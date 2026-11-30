import { describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as snapcompact from "@oh-my-pi/snapcompact";

/** Stand-in base64 payload: its length is the frame's budget cost. */
const FRAME_DATA = "A".repeat(1000);
const INSTRUCTION = "USER_INTENT_SENTINEL: always preserve checksum SILVER-OTTER-663 across every compaction.";

describe("snapcompact archive overflow", () => {
	it("keeps the latest user instruction in the rebuilt context when frames overflow the budget", () => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({ role: "user", content: INSTRUCTION, timestamp: 1 });
		const firstKeptEntryId = sessionManager.appendMessage({ role: "user", content: "continue", timestamp: 2 });
		const frames = Array.from({ length: 3 }, () => ({
			data: FRAME_DATA,
			mimeType: "image/png",
			cols: 8,
			rows: 8,
			chars: 8,
		}));
		sessionManager.appendCompaction("Archived history.", undefined, firstKeptEntryId, 150_000, {
			preserveData: {
				[snapcompact.PRESERVE_KEY]: {
					frames,
					totalChars: 24,
					truncatedChars: 0,
					textHead: "HEAD",
					textTail: "TAIL",
				},
			},
		});

		// The budget admits one of the three frames, so the archive overflows.
		const context = sessionManager.buildSessionContext({ maxFrameDataBytes: FRAME_DATA.length });
		const summary = context.messages.find(message => message.role === "compactionSummary");
		const omitted =
			summary?.role === "compactionSummary" &&
			summary.blocks?.some(block => block.type === "text" && block.text.includes("image middle omitted"));
		expect(omitted).toBe(true);

		expect(JSON.stringify(context.messages)).toContain(INSTRUCTION);
	});
});
