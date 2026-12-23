import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import * as harness from "./helpers/t-agent-session-7";

/** Stand-in base64 payload: its length is the frame's budget cost. */
const FRAME_DATA = "A".repeat(1000);
const INSTRUCTION = "USER_INTENT_SENTINEL: always preserve checksum SILVER-OTTER-663 across every compaction.";

/** A session whose archive holds three frames, the prompts `appendPrompts` writes, and the kept tail after them. */
function archiveSession(appendPrompts: (sessionManager: SessionManager) => void): SessionManager {
	const sessionManager = SessionManager.inMemory();
	appendPrompts(sessionManager);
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

/** The archive whose only retained prompt is the user's instruction. */
function overflowingSession(): SessionManager {
	return archiveSession(sessionManager => {
		sessionManager.appendMessage({ role: "user", content: INSTRUCTION, timestamp: 1 });
	});
}

/** The rebuilt context's messages as text, with the retained blocks the frame budget admits. */
function retainedContextText(sessionManager: SessionManager, retainedMessageTokenBudget?: number): string {
	const context = sessionManager.buildSessionContext({
		maxFrameDataBytes: FRAME_DATA.length,
		retainedMessageTokenBudget,
	});
	return JSON.stringify(context.messages);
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

	it("drops the oldest retained prompts and cuts the one that overflows the budget", () => {
		const sessionManager = archiveSession(sessionManager => {
			sessionManager.appendMessage({ role: "user", content: `OLDEST-PROMPT ${"o".repeat(200)}`, timestamp: 1 });
			sessionManager.appendMessage({ role: "user", content: `MIDDLE-${"m".repeat(100)}-TAIL-END`, timestamp: 2 });
			sessionManager.appendMessage({ role: "user", content: "NEWEST-PROMPT", timestamp: 3 });
		});

		// A 30-token budget: the newest prompt (13 characters, 4 tokens) leaves 26 tokens, which cut the middle
		// prompt at 104 characters. The oldest prompt gets no budget at all.
		const text = retainedContextText(sessionManager, 30);

		expect(text).toContain("NEWEST-PROMPT");
		expect(text).toContain(`MIDDLE-${"m".repeat(97)}`);
		expect(text).not.toContain("m".repeat(98));
		expect(text).not.toContain("TAIL-END");
		expect(text).not.toContain("OLDEST-PROMPT");
		expect(text).toContain("The retained budget ran out");
	});

	it("omits the budget-cut notice when every retained prompt fits", () => {
		const sessionManager = archiveSession(sessionManager => {
			sessionManager.appendMessage({ role: "user", content: "FIRST-FITS", timestamp: 1 });
			sessionManager.appendMessage({ role: "user", content: "SECOND-FITS", timestamp: 2 });
		});

		const text = retainedContextText(sessionManager, 100);

		expect(text).toContain("FIRST-FITS");
		expect(text).toContain("SECOND-FITS");
		expect(text).not.toContain("The retained budget ran out");
	});

	it("leaves out prompts that the agent or a synthetic message wrote", () => {
		const sessionManager = archiveSession(sessionManager => {
			sessionManager.appendMessage({ role: "user", content: "TYPED-PROMPT", timestamp: 1 });
			sessionManager.appendMessage({
				role: "user",
				content: "AGENT-SENT-PROMPT",
				attribution: "agent",
				timestamp: 2,
			});
			sessionManager.appendMessage({ role: "user", content: "SYNTHETIC-PROMPT", synthetic: true, timestamp: 3 });
			sessionManager.appendCustomMessageEntry("agent-note", "AGENT-NOTE", true);
		});

		const text = retainedContextText(sessionManager);

		expect(text).toContain("TYPED-PROMPT");
		expect(text).not.toContain("AGENT-SENT-PROMPT");
		expect(text).not.toContain("SYNTHETIC-PROMPT");
		expect(text).not.toContain("AGENT-NOTE");
	});

	it("keeps a /skill: prompt's arguments and leaves out the expanded SKILL.md", () => {
		const sessionManager = archiveSession(sessionManager => {
			sessionManager.appendCustomMessageEntry(
				SKILL_PROMPT_MESSAGE_TYPE,
				`SKILL-BODY-SENTINEL ${"s".repeat(4000)}`,
				true,
				{ name: "review", path: "/skills/review/SKILL.md", args: "focus on retained prompts", lineCount: 2 },
				"user",
				1,
			);
		});

		const text = retainedContextText(sessionManager);

		expect(text).toContain("/skill:review focus on retained prompts");
		expect(text).not.toContain("SKILL-BODY-SENTINEL");
	});
});
