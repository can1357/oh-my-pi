import { describe, expect, test } from "bun:test";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	createCompactionSummaryMessage,
	estimateTranscriptTokens,
	findTranscriptUsageAnchor,
	isTranscriptUsageAnchor,
	usageTailStart,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { createAssistantMessage, createUserMessage as user } from "./helpers";
import { usage } from "./helpers/uagent2";

const tokenizer = new Tokenizer();

/** A settled assistant reporting 1.2k tokens of usage. */
function assistant(text: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	const usageReport = usage({ input: 1_000, output: 200, totalTokens: 1_200 });
	return { ...createAssistantMessage([{ type: "text", text }]), usage: usageReport, ...overrides };
}

// Contract: transcript sizing charges the provider's own report for the prefix it already measured and
// tokenizes only the tail appended after it. Getting this wrong either re-tokenizes the whole history every
// turn or double-counts the anchored prefix into a false compaction trigger.
describe("findTranscriptUsageAnchor", () => {
	test("anchors on the newest settled assistant with usable usage", () => {
		const newer = assistant("newer");
		const anchor = findTranscriptUsageAnchor([user("a"), assistant("older"), user("b"), newer, user("c")]);
		expect(anchor?.message).toBe(newer);
		expect(anchor?.index).toBe(3);
		expect(anchor?.tokens).toBeGreaterThan(0);
	});

	test("skips aborted and errored turns and falls back to an older usable one", () => {
		const good = assistant("good");
		const messages = [
			good,
			assistant("aborted", { stopReason: "aborted" }),
			assistant("errored", { stopReason: "error" }),
		];
		expect(findTranscriptUsageAnchor(messages)?.message).toBe(good);
	});

	test("rejects usage carrying no usable context numbers and non-assistant roles", () => {
		const empty = assistant("empty", { usage: usage() });
		expect(isTranscriptUsageAnchor(empty)).toBe(false);
		expect(findTranscriptUsageAnchor([empty])).toBeUndefined();
		expect(isTranscriptUsageAnchor(user("hi"))).toBe(false);
	});

	test("fromIndex hides stale pre-compaction usage from the scan", () => {
		const stale = assistant("summarized away");
		const messages = [stale, user("kept")];
		expect(findTranscriptUsageAnchor(messages)?.message).toBe(stale);
		expect(findTranscriptUsageAnchor(messages, 1)).toBeUndefined();
	});
});

describe("estimateTranscriptTokens", () => {
	test("charges provider usage for the prefix and tokenizes only the tail", () => {
		const anchorMessage = assistant("anchored turn");
		const tail = user("x".repeat(4_000));
		const anchorTokens = findTranscriptUsageAnchor([anchorMessage])?.tokens ?? 0;
		expect(anchorTokens).toBeGreaterThan(0);
		// The pre-anchor "ancient" message is already inside the report.
		expect(estimateTranscriptTokens([user("ancient"), anchorMessage, tail], tokenizer)).toBe(
			anchorTokens + tokenizer.countMessages([tail]),
		);
	});

	test("the local floor ignores provider usage so it cannot be deflated", () => {
		const messages = [user("a".repeat(400)), assistant("reply"), user("b".repeat(400))];
		// The anchored arm inherits the provider's 1.2k-token report; the local floor counts only message bytes.
		expect(tokenizer.countMessages(messages)).toBeLessThan(estimateTranscriptTokens(messages, tokenizer));
	});

	test("unanchored transcripts fall back to counting every message from countFromIndex", () => {
		const messages = [user("a".repeat(400)), user("b".repeat(400))];
		const skipFirst = estimateTranscriptTokens(messages, tokenizer, { countFromIndex: 1 });
		expect(estimateTranscriptTokens(messages, tokenizer)).toBeGreaterThan(skipFirst);
		expect(skipFirst).toBeGreaterThan(0);
	});

	test("a hidden anchor still counts the whole transcript locally", () => {
		// anchorFromIndex gates only the anchor scan; countFromIndex alone governs content accounting.
		const messages = [assistant("stale usage"), user("y".repeat(400))];
		const hidden = estimateTranscriptTokens(messages, tokenizer, { anchorFromIndex: messages.length });
		expect(hidden).toBe(tokenizer.countMessages(messages));
	});
});

// Contract: Cursor's reported context already holds the results of tools it ran server-side during the
// turn, which the host stores after the assistant message (#20510). Counting them again doubles a tool-heavy
// turn into a false compaction trigger; results the client ran afterwards are still unreported.
// Contract: a compaction summary is sized by everything it sends. Retained prompts travel beside a snapcompact
// archive's blocks; leaving them uncounted under-reports context by up to the retained budget.
describe("compaction summary sizing", () => {
	test("counts the retained prompts sent beside an archive", () => {
		const summary = createCompactionSummaryMessage("Archived.", 1_000, new Date(0).toISOString(), {
			blocks: [{ type: "text", text: "HEAD" }],
		});
		const prompts = "Always keep the checksum SILVER-OTTER-663. ".repeat(40);
		const retained = { ...summary, retainedPrompts: [{ type: "text" as const, text: prompts }] };
		expect(tokenizer.countMessage(retained) - tokenizer.countMessage(summary)).toBeGreaterThanOrEqual(
			tokenizer.countTokens(prompts) * 0.9,
		);
	});
});

describe("usageTailStart", () => {
	const anchorTs = 1_795_543_707_339;
	const completedAt = 1_795_544_121_270;

	function cursorTurn(callCount: number, overrides: Partial<AssistantMessage> = {}) {
		const calls: ToolCall[] = Array.from({ length: callCount }, (_, i) => ({
			type: "toolCall",
			id: `t${i}`,
			name: "bash",
			arguments: {},
		}));
		const anchor = assistant("done", {
			api: "cursor-agent",
			provider: "cursor",
			timestamp: anchorTs,
			completedAt,
			usage: usage({ input: 1_000, output: 200, totalTokens: 1_200, contextTokens: 183_384 }),
			content: [...calls, { type: "text", text: "done" }],
			...overrides,
		});
		const result = (call: ToolCall, timestamp: number): ToolResultMessage => ({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: "x".repeat(13_558) }],
			isError: false,
			timestamp,
		});
		return { anchor, calls, result };
	}

	test("a rebuilt Cursor turn's in-turn results are already in its usage", () => {
		const { anchor, calls, result } = cursorTurn(37);
		const messages = [user("go"), anchor, ...calls.map((call, i) => result(call, anchorTs + 1_000 + i * 1_000))];
		expect(usageTailStart(messages, 1)).toBe(messages.length);
		expect(estimateTranscriptTokens(messages, tokenizer)).toBe(183_384);
	});

	test("a live Cursor turn's exec-resolved results are already in its usage", () => {
		const { anchor, calls, result } = cursorTurn(2, { completedAt: undefined });
		for (const call of calls) (call as { [kCursorExecResolved]?: true })[kCursorExecResolved] = true;
		const messages = [user("go"), anchor, result(calls[0], anchorTs + 1), result(calls[1], anchorTs + 2)];
		expect(usageTailStart(messages, 1)).toBe(messages.length);
	});

	test("results the client ran after the turn and later messages stay in the tail", () => {
		const { anchor, calls, result } = cursorTurn(2);
		const messages = [
			user("go"),
			anchor,
			result(calls[0], completedAt - 1),
			result(calls[1], completedAt + 1),
			user("follow-up"),
		];
		expect(usageTailStart(messages, 1)).toBe(3);
		expect(estimateTranscriptTokens(messages, tokenizer)).toBe(183_384 + tokenizer.countMessages(messages.slice(3)));
	});

	test("other providers count every message after the anchor", () => {
		const { anchor, calls, result } = cursorTurn(1, { api: "mock", provider: "mock" });
		expect(usageTailStart([user("go"), anchor, result(calls[0], anchorTs + 1)], 1)).toBe(2);
	});
});
