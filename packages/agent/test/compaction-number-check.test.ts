import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	blankUnseenNumbers,
	type CompactionPreparation,
	compact,
	DEFAULT_COMPACTION_SETTINGS,
	generateHandoffFromContext,
	generateSummary,
	numbersSeenIn,
	SummaryNumberCheck,
	unseenNumbers,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, ImageContent, Message, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { Type } from "@sinclair/typebox";

/**
 * Defends `compaction.numberCheck`: a summary may keep only numbers its input
 * showed. Unseen ones go back to the writer once in the summary request's fork;
 * any still unseen become `?`. List and heading numbering are structure, not values.
 */

function reply(text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		timestamp: Date.now(),
		provider: "mock",
		model: "mock",
		api: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
	};
}

function getModel(): Model {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected built-in anthropic/claude-sonnet-4-5 to exist");
	return model;
}

const messages: AgentMessage[] = [
	{ role: "user", content: "run the suite and report", timestamp: 1 },
	reply("The suite ran: 4817 tests passed in 73.25s, coverage 88.4%."),
];

interface Call {
	context: Context;
	options: SimpleStreamOptions;
}

/** A writer that answers the summary request with `summary`, then each later request with `fixes` in order. */
function writer(summary: string, ...fixes: AssistantMessage[]) {
	const calls: Call[] = [];
	const completeImpl = async (_model: Model, context: Context, options: SimpleStreamOptions) => {
		calls.push({ context, options });
		return calls.length === 1 ? reply(summary) : (fixes[calls.length - 2] ?? reply(""));
	};
	return { calls, completeImpl };
}

function lastUserText(context: Context): string {
	const last = context.messages.at(-1);
	if (!last || last.role !== "user" || typeof last.content === "string") return String(last?.content);
	return last.content.map(block => (block.type === "text" ? block.text : "")).join("");
}

function summarize(summary: string, ...fixes: AssistantMessage[]) {
	const check = new SummaryNumberCheck();
	const mock = writer(summary, ...fixes);
	const result = generateSummary(messages, getModel(), 16_384, "test-key", undefined, undefined, undefined, {
		completeImpl: mock.completeImpl,
		oneshotRetry: false,
		numberCheck: check,
	});
	return { result, check, calls: mock.calls };
}

describe("compaction.numberCheck", () => {
	test("keeps numbers the input showed without a fix request", async () => {
		const summary = "## Progress\n- 4817 tests pass (73.25s), coverage 88.4%";
		const { result, check, calls } = summarize(summary);

		expect(await result).toBe(summary);
		expect(calls).toHaveLength(1);
		expect(check.report).toBeUndefined();
	});

	test("sends a fabricated number back once in the summary request's fork and applies the line fix", async () => {
		const summary = "## Progress\n- 4871 tests pass\n- coverage 88.4%";
		const { result, check, calls } = summarize(summary, reply("OLD: - 4871 tests pass\nNEW: - 4817 tests pass"));

		expect(await result).toBe("## Progress\n- 4817 tests pass\n- coverage 88.4%");
		expect(calls).toHaveLength(2);
		const [first, fix] = calls;
		// Same prefix and cache routing: the summary request, its reply, then the question.
		expect(fix.context.systemPrompt).toEqual(first.context.systemPrompt);
		expect(fix.context.messages.slice(0, first.context.messages.length)).toEqual(first.context.messages);
		expect(fix.context.messages[first.context.messages.length]).toMatchObject({
			role: "assistant",
			content: [{ type: "text", text: summary }],
		});
		// The question gives the line that holds the number, so the writer can copy it as OLD.
		expect(lastUserText(fix.context)).toContain("`4871` in: - 4871 tests pass");
		expect(fix.options.maxTokens).toBe(first.options.maxTokens);
		expect(check.report).toEqual({ unseenNumbers: ["4871"], blanked: [] });
	});

	test("blanks a number the fix round left unseen and refuses fixes to other lines", async () => {
		const summary = "## Progress\n- 4871 tests pass\n- coverage 88.4%";
		const { result, check, calls } = summarize(
			summary,
			// Neither fix applies: the first targets a line with no unseen number, the second keeps the number.
			reply("OLD: - coverage 88.4%\nNEW: - coverage unknown\nOLD: - 4871 tests pass\nNEW: - 4871 tests passed"),
		);

		expect(await result).toBe("## Progress\n- ? tests passed\n- coverage 88.4%");
		expect(calls).toHaveLength(2);
		expect(check.report).toEqual({ unseenNumbers: ["4871"], blanked: ["4871"] });
	});

	test("blanks unseen numbers when the fix request fails", async () => {
		const { result, check } = summarize("- took 97.5s", reply("", "error"));

		expect(await result).toBe("- took ?s");
		expect(check.report).toEqual({ unseenNumbers: ["97.5"], blanked: ["97.5"] });
	});

	test("leaves list ordinals and heading section numbers alone", async () => {
		const summary = [
			"## 21. Next Steps",
			"### 13.1 Scope",
			"11. rerun the suite",
			"12) report 4817 passes",
			"**13. Parser**",
			"**14.** Suite",
			"- 15. Docs",
			"> 16. Ship",
			"- [ ] 17. Rerun",
		].join("\n");
		const { result, calls } = summarize(summary);

		expect(await result).toBe(summary);
		expect(calls).toHaveLength(1);
	});

	test("leaves digits inside identifiers alone", () => {
		const seen = numbersSeenIn(["edited src/auth/oauth2.ts at commit 9f3c2e1a7b, tests pass"]);
		const summary = "tokens are base64url, served over HTTP/2 on IPv6\n- Model: claude-sonnet-4-5";

		expect(unseenNumbers(summary, seen)).toEqual([]);
		expect(blankUnseenNumbers(summary, seen)).toBe(summary);
	});

	test("reads a long digit run in linear time and keeps its versions and lists", () => {
		const run = "1".repeat(60_000);
		const start = performance.now();
		const seen = numbersSeenIn([`value ${run} then 18.20.2 and ids 120, 126`]);
		expect(performance.now() - start).toBeLessThan(1_000);

		expect(seen.has(run)).toBe(true);
		expect(seen.has("18.20.2")).toBe(true);
		expect(seen.has("120,126")).toBe(true);
	});

	test("skips code but still checks standalone numbers with units and versions", () => {
		const seen = numbersSeenIn(["upgraded to 18.20.2; bundle is 4KB, 3x smaller, 12ms load"]);
		const summary = [
			"- ran `sleep 9999` first",
			"```sh",
			"exit 4242",
			"```",
			"- version 18.20.3, 4KB, 3x, 12ms, 1234 left",
		].join("\n");

		expect(unseenNumbers(summary, seen)).toEqual(["1234", "18.20.3"]);
		expect(blankUnseenNumbers(summary, seen)).toBe(
			["- ran `sleep 9999` first", "```sh", "exit 4242", "```", "- version ?, 4KB, 3x, 12ms, ? left"].join("\n"),
		);
	});

	test("runs on handoff documents with the handoff request options", async () => {
		const context: Context = {
			systemPrompt: ["system"],
			messages: [{ role: "user", content: "build finished in 312ms", timestamp: 1 }],
		};
		const mock = writer(
			"## Goal\nship\n- build took 321ms",
			reply("OLD: - build took 321ms\nNEW: - build took 312ms"),
		);
		const check = new SummaryNumberCheck();

		const document = await generateHandoffFromContext(context, getModel(), {
			streamOptions: { apiKey: "test-key", promptCacheKey: "live-cache-key" },
			completeImpl: mock.completeImpl,
			numberCheck: check,
		});

		expect(document).toBe("## Goal\nship\n- build took 312ms");
		expect(mock.calls[1].options).toMatchObject({ promptCacheKey: "live-cache-key", toolChoice: "none" });
		expect(mock.calls[1].context.messages.slice(0, 1)).toEqual(context.messages);
	});

	test("blanks a live-session handoff's unseen numbers without a second request", async () => {
		const mock = writer("## Goal\n4871 tests pass", reply("OLD: 4871 tests pass\nNEW: 12 tests pass"));
		const check = new SummaryNumberCheck();
		const context: Context = { messages: [{ role: "user", content: "12 tests pass", timestamp: 1 }] };

		const document = await generateHandoffFromContext(context, getModel(), {
			streamOptions: { apiKey: "test-key" },
			completeImpl: mock.completeImpl,
			numberCheck: check,
			liveSession: true,
		});

		expect(document).toBe("## Goal\n? tests pass");
		expect(mock.calls).toHaveLength(1);
	});

	test("records unseen and blanked numbers on the compaction details only when enabled", async () => {
		const preparation = (numberCheck: boolean): CompactionPreparation => ({
			firstKeptEntryId: "kept",
			messagesToSummarize: messages,
			turnPrefixMessages: [],
			recentMessages: [{ role: "user", content: "recent", timestamp: 3 }],
			isSplitTurn: false,
			tokensBefore: 10_000,
			fileOps: snapcompact.createFileOps(),
			settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteEnabled: false, numberCheck },
		});
		const completeImpl = async (_model: Model, context: Context) =>
			reply(lastUserText(context).includes("OLD:") ? "OLD: nothing\nNEW: nothing" : "- 5555 tests pass");

		const checked = await compact(preparation(true), getModel(), "test-key", undefined, undefined, { completeImpl });
		const unchecked = await compact(preparation(false), getModel(), "test-key", undefined, undefined, {
			completeImpl,
		});

		expect(checked.summary).toStartWith("- ? tests pass");
		expect(checked.details).toMatchObject({ numberCheck: { unseenNumbers: ["5555"], blanked: ["5555"] } });
		expect(unchecked.summary).toStartWith("- 5555 tests pass");
		expect(unchecked.details).not.toHaveProperty("numberCheck");
	});

	test("checks a number without its sign, which the input may write in another way", () => {
		const seen = numbersSeenIn([
			"3 files changed, 120 insertions(+), 45 deletions(-)",
			"temperature \u221212, range 27-39 on claude-sonnet-4-5",
			JSON.stringify({ command: "tail -50 build.log", content: "offsets:\n-17" }),
		]);

		expect(unseenNumbers("PR is +120 -45; -12 degrees, 39, last 50 lines, offset -17", seen)).toEqual([]);
		expect(blankUnseenNumbers("now -13 degrees, range 27-39", seen)).toBe("now -? degrees, range 27-39");
	});

	test.each([
		["a list item", "- ```sh", "  sleep 45", "  ```"],
		["a numbered item", "1. ```bash", "   sleep 45 && bun test", "   ```"],
		["a checkbox item", "- [ ] ```bash", "  sleep 45", "  ```"],
		["a quote", "> ```", "> sleep 45", "> ```"],
		["a tilde fence", "~~~", "sleep 45\n```\nsleep 46", "~~~"],
		["a block that shows an opening fence", "```md", "sleep 45\n```sh\nsleep 46", "```"],
	])("leaves code in %s as written and checks the prose after it", (_label, open, code, close) => {
		const block = [open, code, close].join("\n");

		expect(blankUnseenNumbers(`${block}\n2. Expect 9999 passes`, numbersSeenIn(["run the suite"]))).toBe(
			`${block}\n2. Expect ? passes`,
		);
	});

	test("does not take a line that starts with an inline code span for a fence", () => {
		expect(blankUnseenNumbers("```exit 11``` was the result\n- 9999 pass", numbersSeenIn(["run it"]))).toBe(
			"```exit 11``` was the result\n- ? pass",
		);
	});

	test("reads a list spread over lines in tool arguments", () => {
		const content = "export const ids = [\n\t120,\n\t126,\n];";

		expect(unseenNumbers("ids 120,126", numbersSeenIn([JSON.stringify({ content })]))).toEqual([]);
	});

	test("keeps the leading part of a version or commit hash the input shows", () => {
		const seen = numbersSeenIn([
			"node v22.11.0 and react 19.1.0 installed",
			"commit 6528769389ae0c7ab78b5ea1e4104c0ff5547ed6",
		]);

		expect(unseenNumbers("Node 22, Node 22.11, React 19 at commit 6528769", seen)).toEqual([]);
		expect(unseenNumbers("Node 23, Node 22.12, commit 6528768", seen)).toEqual(["22.12", "23", "6528768"]);
	});

	test("reads the input's digit separators, bare decimals and compact lists by value", () => {
		const seen = numbersSeenIn(["TIMEOUT = 60_000; opacity: .5", JSON.stringify({ retryOn: [429, 500, 503] })]);

		expect(unseenNumbers("60,000 ms / 60000, opacity 0.5, retries on 429, 500 and 503", seen)).toEqual([]);
		expect(unseenNumbers("60,001 ms, opacity 0.6, retries on 502", seen)).toEqual(["0.6", "502", "60,001"]);
	});

	test("leaves what it cannot read as one plain number", () => {
		const summary = "3.13rc1, v22.12.0, 1,234tok, 59.94fps, 2026-11-28, 2 of the 5 files";

		expect(blankUnseenNumbers(summary, numbersSeenIn(["in 2026"]))).toBe(summary);
	});

	test("reads comma-joined digits as a grouped value or as a list of numbers the input shows", () => {
		const seen = numbersSeenIn(["ids 120, 126 and 12", "then 13", "rows 538791,481979", "total 1234567.80, limit 5"]);

		expect(unseenNumbers("ids 120,126 and 12,13; rows 538791,481979; total 1,234,567.8", seen)).toEqual([]);
		expect(unseenNumbers("ids 120,127, joined 1213, limit 5,000", seen)).toEqual(["120,127", "1213", "5,000"]);
	});

	test("the fix round leaves fenced code alone and cannot open a fence", async () => {
		const summary = ["- 4871 tests pass", "```sh", "exit 4242", "```", "- left 99"].join("\n");
		const { result, check } = summarize(
			summary,
			reply(
				[
					"OLD: - 4871 tests pass",
					"NEW: - 4817 tests pass",
					"OLD: exit 4242",
					"NEW: exit 1",
					"OLD: - left 99",
					"NEW: ```",
				].join("\n"),
			),
		);

		expect(await result).toBe(["- 4817 tests pass", "```sh", "exit 4242", "```", "- left ?"].join("\n"));
		expect(check.report).toEqual({ unseenNumbers: ["4871", "99"], blanked: ["99"] });
	});

	const image: ImageContent = { type: "image", data: "", mimeType: "image/png" };
	test.each<[string, Message]>([
		[
			"a tool result sent as an image",
			{
				role: "toolResult",
				toolCallId: "call",
				toolName: "bash",
				content: [{ type: "text", text: "Output is in the image." }, image],
				isError: false,
				timestamp: 1,
			},
		],
		[
			"a native compaction item",
			{
				role: "user",
				content: "Earlier turns were compacted.",
				providerPayload: {
					type: "openaiResponsesHistory",
					items: [{ type: "compaction", encrypted_content: "opaque" }],
				},
				timestamp: 1,
			},
		],
	])("leaves a handoff as written when its request shows %s", async (_label, message) => {
		const mock = writer("## Goal\n4817 tests pass");
		const check = new SummaryNumberCheck();

		const document = await generateHandoffFromContext({ messages: [message] }, getModel(), {
			streamOptions: { apiKey: "test-key" },
			completeImpl: mock.completeImpl,
			numberCheck: check,
		});

		expect(document).toBe("## Goal\n4817 tests pass");
		expect(mock.calls).toHaveLength(1);
		expect(check.report).toBeUndefined();
	});

	test("counts numbers in the tool parameter schemas a handoff request sends", async () => {
		const context: Context = {
			systemPrompt: ["system"],
			tools: [
				{
					name: "search",
					description: "Search the repo.",
					parameters: Type.Object({ limit: Type.Number({ description: "At most 250 results." }) }),
				},
			],
			messages: [{ role: "user", content: "search the repo", timestamp: 1 }],
		};
		const mock = writer("## Goal\nsearch, capped at 250 results");
		const check = new SummaryNumberCheck();

		const document = await generateHandoffFromContext(context, getModel(), {
			streamOptions: { apiKey: "test-key" },
			completeImpl: mock.completeImpl,
			numberCheck: check,
		});

		expect(document).toBe("## Goal\nsearch, capped at 250 results");
		expect(mock.calls).toHaveLength(1);
		expect(check.report).toBeUndefined();
	});

	test("does not let the fix round empty the summary", async () => {
		const { result } = summarize("- 4871 tests pass", reply("OLD: - 4871 tests pass\nNEW:"));

		expect(await result).toBe("- ? tests pass");
	});

	test("rejects a fix round that pushes the summary over its output budget and blanks instead", async () => {
		const check = new SummaryNumberCheck();
		const longLine = `- 4817 tests pass ${"and every other suite also passed cleanly ".repeat(40)}`.trim();
		const mock = writer("- 4871 tests pass", reply(`OLD: - 4871 tests pass\nNEW: ${longLine}`));
		const result = await generateSummary(messages, getModel(), 16_384, "test-key", undefined, undefined, undefined, {
			completeImpl: mock.completeImpl,
			oneshotRetry: false,
			numberCheck: check,
			summaryMaxTokens: 64,
		});

		expect(mock.calls[0].options.maxTokens).toBe(64);
		expect(result).toBe("- ? tests pass");
		expect(check.report).toEqual({ unseenNumbers: ["4871"], blanked: ["4871"] });
	});
});
