import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
	createCustomMessage,
} from "../../src/session/messages";
import type { SessionContext } from "../../src/session/session-context";
import { TranscriptReplayPrefix } from "../../src/session/transcript/replay-prefix";
import { makeAssistantMessage } from "../session-manager/helpers";

const timestamp = "2026-07-09T00:00:00.000Z";
const user = (content: string): AgentMessage => ({ role: "user", timestamp: 1, content });
const custom = (display = true) => createCustomMessage("status", "status", display, { step: 1 }, timestamp);
const rewritten = (strippedToolCalls = 1) => ({ ...makeAssistantMessage(), timestamp: 2, strippedToolCalls });
const summary = () => createBranchSummaryMessage("branch", "entry-id", timestamp);
const context = (messages: AgentMessage[], cacheMissExplainedAt?: boolean[]): SessionContext => ({
	messages,
	cacheMissExplainedAt,
	models: {},
	injectedTtsrRules: [],
	mode: "none",
});

describe("TranscriptReplayPrefix", () => {
	it("keeps the replay boundary when a host appends to or revises the same array", () => {
		const live = context([]);
		const empty = new TranscriptReplayPrefix(live);
		live.messages.push(user("first"), user("second"));
		const firstTwo = new TranscriptReplayPrefix(live);
		live.messages.push(user("third"));
		expect(empty.length).toBe(0);
		expect(empty.matches(live)).toBe(true);
		expect(firstTwo.length).toBe(2);
		expect(firstTwo.matches(live)).toBe(true);
		live.messages[0] = user("edited");
		expect(firstTwo.matches(live)).toBe(false);
	});

	it("rejects a parked prompt that became permanent while a different session was focused", () => {
		const live = context([user("task"), createCompactionSummaryMessage("summary", 9000, timestamp)]);
		const parked = new TranscriptReplayPrefix({ ...live, terminalPinCount: 1 });
		live.messages.push({ role: "user", content: "clarify", steering: true, timestamp: 2 });
		expect(parked.matches(live)).toBe(false);
	});

	it("accepts independently rebuilt synthetic, custom and rewritten assistant projections", () => {
		const prefix = new TranscriptReplayPrefix(context([summary(), custom(), rewritten()]));
		expect(prefix.matches(context([summary(), custom(), rewritten(), user("later")]))).toBe(true);
		expect(prefix.matches(context([summary(), custom()]))).toBe(false);
	});

	it("replaces a parked history notice when the hidden count changes but the visible rows do not", () => {
		const visible = context([summary(), user("tail")]);
		const parked = new TranscriptReplayPrefix({ ...visible, hiddenTranscriptMessages: 2 });
		expect(parked.matches({ ...visible, hiddenTranscriptMessages: 2 })).toBe(true);
		expect(parked.matches({ ...visible, hiddenTranscriptMessages: 3 })).toBe(false);
		expect(parked.matches(visible)).toBe(false);
	});

	it("rejects revised display metadata even when the content and message identity fields match", () => {
		const prefix = new TranscriptReplayPrefix(context([custom(), rewritten()]));
		expect(prefix.matches(context([custom(false), rewritten()]))).toBe(false);
		expect(prefix.matches(context([custom(), rewritten(2)]))).toBe(false);
	});

	it("compares the parked cache flags, not pending or appended cache resets", () => {
		const flags = [true];
		const live = context([rewritten()], flags);
		const prefix = new TranscriptReplayPrefix(live);
		live.nextCacheMissExplained = true;
		live.messages.push(rewritten());
		flags.push(true);
		expect(prefix.matches(live)).toBe(true);
		flags[0] = false;
		expect(prefix.matches(live)).toBe(false);
		const withoutFlags = new TranscriptReplayPrefix(context([live.messages[0]!]));
		expect(withoutFlags.matches(live)).toBe(true);
	});
});
