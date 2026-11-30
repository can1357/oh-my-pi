import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import * as harness from "./helpers/t-agent-session-7";

/** Stand-in base64 payload: its length is the frame's budget cost. */
const FRAME_DATA = "A".repeat(1000);
const INSTRUCTION = "USER_INTENT_SENTINEL: always preserve checksum SILVER-OTTER-663 across every compaction.";

/** A session whose archive holds three frames, the instruction, and the kept tail after it. */
function overflowingSession(): SessionManager {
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
	return sessionManager;
}

describe("snapcompact archive overflow", () => {
	const originalAgentDir = getAgentDir();
	beforeEach(() => setAgentDir(harness.harnessDir().join("agent")));
	afterEach(async () => {
		vi.restoreAllMocks();
		await harness.disposeTestSessions();
		setAgentDir(originalAgentDir);
	});

	it("keeps the latest user instruction in the rebuilt context when frames overflow the budget", () => {
		const sessionManager = overflowingSession();

		// The budget admits one of the three frames, so the archive overflows.
		const context = sessionManager.buildSessionContext({ maxFrameDataBytes: FRAME_DATA.length });
		const summary = context.messages.find(message => message.role === "compactionSummary");
		const omitted =
			summary?.role === "compactionSummary" &&
			summary.blocks?.some(block => block.type === "text" && block.text.includes("image middle omitted"));
		expect(omitted).toBe(true);

		expect(JSON.stringify(context.messages)).toContain(INSTRUCTION);
	});

	it("keeps the latest user instruction for a reader without image input when frames overflow the budget", async () => {
		const sessionManager = overflowingSession();
		const textOnly: Model = { ...getBundledModel("anthropic", "claude-opus-5-5")!, input: ["text"] };
		const { session } = harness.createTestSession({ model: textOnly, sessionManager });
		const messages = sessionManager.buildSessionContext({ maxFrameDataBytes: FRAME_DATA.length }).messages;

		const read = await session.convertMessagesToLlm(messages, undefined, textOnly);

		expect(JSON.stringify(read)).toContain(INSTRUCTION);
	});
});
