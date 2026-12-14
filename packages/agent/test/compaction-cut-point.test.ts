import { describe, expect, test } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	type BranchSummaryEntry,
	type CustomMessageEntry,
	DEFAULT_COMPACTION_SETTINGS,
	findCutPoint,
	isTurnStartEntry,
	prepareCompaction,
	type SessionMessageEntry,
} from "@oh-my-pi/pi-agent-core/compaction";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import { createAssistantMessage, createUserMessage } from "./helpers";

const tokenizer = new Tokenizer();

let seq = 0;
function base(type: string) {
	const id = `e${seq++}`;
	return { id, parentId: null, timestamp: new Date().toISOString(), type };
}

const message = (content: SessionMessageEntry["message"]): SessionMessageEntry => ({
	...base("message"),
	type: "message",
	message: content,
});
const assistantEntry = (text: string) => message(createAssistantMessage([{ type: "text", text }]));

const customMessageEntry = (content: string): CustomMessageEntry => ({
	...base("custom_message"),
	type: "custom_message",
	customType: "test",
	content,
	display: true,
});
const branchSummaryEntry = (summary: string): BranchSummaryEntry => ({
	...base("branch_summary"),
	type: "branch_summary",
	fromId: "branch-root",
	summary,
});

function userEntry(text: string): SessionMessageEntry {
	return { ...base("message"), type: "message", message: createUserMessage(text) };
}

function executionEntry(role: "bashExecution" | "pythonExecution", excludeFromContext = false): SessionMessageEntry {
	return {
		...base("message"),
		type: "message",
		message: {
			role,
			...(role === "bashExecution" ? { command: "cat build.log" } : { code: "print(open('build.log').read())" }),
			output: "build step finished without warnings",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: 0,
			...(excludeFromContext ? { excludeFromContext: true } : {}),
		} as unknown as SessionMessageEntry["message"],
	};
}

describe("findCutPoint backward scan boundaries", () => {
	test("keeps an async result with the request that started the split turn", () => {
		const history = [
			message(createUserMessage("Design an export format. Do not deploy.")),
			...Array.from({ length: 69 }, (_, i) => assistantEntry(`progress ${i}`)),
		];
		const request = message(createUserMessage("Include migration steps in the report."));
		const progress = assistantEntry("Checking the existing exports.");
		const receipt: CustomMessageEntry = {
			...customMessageEntry("Background job finished: 5 attachments"),
			customType: "async-result",
			attribution: "agent",
		};
		const tail = Array.from({ length: 13 }, (_, i) => assistantEntry(`next step ${i}`));
		const preparation = prepareCompaction([...history, request, progress, receipt, ...tail], {
			...DEFAULT_COMPACTION_SETTINGS,
			keepRecentTokens: tokenizer.countMessages(tail.map(entry => entry.message)),
		});

		expect(preparation?.recentEntryIds).toEqual(tail.map(entry => entry.id));
		expect(preparation?.messagesToSummarize).toEqual(history.map(entry => entry.message));
		expect(preparation?.turnPrefixMessages).toEqual([
			request.message,
			progress.message,
			expect.objectContaining({ role: "custom", content: receipt.content, attribution: "agent" }),
		]);
	});

	test.each([
		["custom_message", () => customMessageEntry("x".repeat(100_000))],
		["branch_summary", () => branchSummaryEntry("s".repeat(100_000))],
	])("does not re-admit an oversized %s during backward scan", (_type, oversized) => {
		const assistant = assistantEntry("small answer");
		const entries = [oversized(), assistant];

		const cut = findCutPoint(entries, tokenizer, 0, entries.length, 20_000);
		expect(cut).toMatchObject({ firstKeptEntryIndex: 1, isSplitTurn: true, turnStartIndex: 0 });

		const preparation = prepareCompaction(entries, { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 20_000 });
		expect(preparation?.firstKeptEntryId).toBe(assistant.id);
		expect(preparation?.recentMessages).toEqual([assistant.message]);
	});

	test("retains fitting custom_message without marking a split turn", () => {
		const oldAssistant = assistantEntry("x".repeat(100_000));
		const custom = customMessageEntry("small question");
		const assistant = assistantEntry("small answer");
		const entries = [oldAssistant, custom, assistant];

		const cut = findCutPoint(entries, tokenizer, 0, entries.length, 20_000);
		expect(cut).toMatchObject({ firstKeptEntryIndex: 1, isSplitTurn: false, turnStartIndex: -1 });

		const preparation = prepareCompaction(entries, { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 20_000 });
		expect(preparation?.firstKeptEntryId).toBe(custom.id);
		expect(preparation?.messagesToSummarize).toEqual([oldAssistant.message]);
		expect(preparation?.turnPrefixMessages).toEqual([]);
		expect(preparation?.recentMessages).toHaveLength(2);
	});

	test("ignores excluded bash executions for both cut points and turn boundaries", () => {
		const user = userEntry("Review the build");
		const assistant = assistantEntry("x".repeat(100_000));
		const excluded = executionEntry("bashExecution", true);
		const entries = [user, assistant, excluded];

		expect(isTurnStartEntry(excluded)).toBe(false);
		const cut = findCutPoint(entries, tokenizer, 0, entries.length, 20_000);
		expect(cut).toEqual({ firstKeptEntryIndex: 1, turnStartIndex: 0, isSplitTurn: true });

		const preparation = prepareCompaction(entries, { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 20_000 });
		expect(preparation?.firstKeptEntryId).toBe(assistant.id);
		expect(preparation?.messagesToSummarize).toEqual([]);
		expect(preparation?.turnPrefixMessages).toEqual([user.message]);
		expect(preparation?.recentMessages).toEqual([assistant.message]);
	});

	test("treats a Python execution as the start of a retainable turn", () => {
		const user = userEntry("Review the old build");
		const oldAssistant = assistantEntry("x".repeat(100_000));
		const python = executionEntry("pythonExecution");
		const assistant = assistantEntry("small answer");
		const entries = [user, oldAssistant, python, assistant];

		const cut = findCutPoint(entries, tokenizer, 0, entries.length, 20_000);
		expect(cut).toEqual({ firstKeptEntryIndex: 2, turnStartIndex: -1, isSplitTurn: false });

		const preparation = prepareCompaction(entries, { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 20_000 });
		expect(preparation?.firstKeptEntryId).toBe(python.id);
		expect(preparation?.messagesToSummarize).toEqual([user.message, oldAssistant.message]);
		expect(preparation?.turnPrefixMessages).toEqual([]);
		expect(preparation?.recentMessages).toEqual([python.message, assistant.message]);
	});

	describe("counts the reasoning the latest turn replays when its tool calls were abandoned", () => {
		// The replay keeps the latest assistant turn byte-for-byte, so a turn
		// whose tool calls ended on max_tokens still sends its 30,000 tokens of
		// signed reasoning, and the kept tail must count them.
		const opus = getBundledModel("anthropic", "claude-opus-5-5");
		const fromOpus = (content: AssistantMessage["content"], stop: AssistantMessage["stopReason"]) => ({
			...createAssistantMessage(content, stop),
			api: opus.api,
			provider: opus.provider,
			model: opus.id,
		});
		const abandoned = (): SessionMessageEntry => {
			const latest = fromOpus(
				[
					{ type: "thinking", thinking: "Plan the read.", thinkingSignature: "s".repeat(4000) },
					{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } },
				],
				"length",
			);
			latest.usage = { ...latest.usage, output: 30_000, totalTokens: 30_000 };
			return message(latest);
		};
		const history = () => [
			message(createUserMessage("x".repeat(40_000))),
			assistantEntry("first answer"),
			message(createUserMessage("next question")),
		];

		test("as the newest entry", () => {
			const entries = [...history(), abandoned()];
			const cut = findCutPoint(entries, new Tokenizer(opus), 0, entries.length, 20_000);
			expect(cut.firstKeptEntryIndex).toBe(3);
		});

		test("behind a newer turn the replay drops for its malformed tool call", () => {
			// The replay drops the malformed call and with it the whole turn, so
			// the abandoned turn before it is the request's latest.
			const malformed = fromOpus([{ type: "toolCall", id: "call-2", name: "", arguments: {} }], "toolUse");
			const entries = [...history(), abandoned(), message(malformed)];
			const cut = findCutPoint(entries, new Tokenizer(opus), 0, entries.length, 20_000);
			expect(cut.firstKeptEntryIndex).toBe(4);
		});
	});
});
