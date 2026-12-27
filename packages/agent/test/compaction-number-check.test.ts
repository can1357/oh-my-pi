import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	blankUnseenNumbers,
	type CompactionPreparation,
	compact,
	DEFAULT_COMPACTION_SETTINGS,
	generateHandoffFromContext,
	generateSummary,
	SeenNumbers,
	SummaryNumberCheck,
	unseenNumbers,
} from "@oh-my-pi/pi-agent-core/compaction";
import type {
	AssistantMessage,
	Context,
	ImageContent,
	Message,
	Model,
	SimpleStreamOptions,
	ToolResultProviderMetadata,
} from "@oh-my-pi/pi-ai";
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
		expect(lastUserText(fix.context)).toContain("- 4871 tests pass");
		expect(fix.options.maxTokens).toBe(first.options.maxTokens);
		expect(check.report).toEqual({ unseenNumbers: ["4871"], blanked: [] });
	});

	test("a writer that answers each listed line fixes repeated numbers and lines with several", async () => {
		const corrected = {
			"- 4871 pass in 73.52s": "- 4817 pass in 73.25s",
			"- Baseline: 4871 passing": "- Baseline: 4817 passing",
		};
		const check = new SummaryNumberCheck();
		let calls = 0;
		const result = await generateSummary(messages, getModel(), 16_384, "test-key", undefined, undefined, undefined, {
			completeImpl: async (_model, context) => {
				if (++calls === 1) return reply(Object.keys(corrected).join("\n"));
				const question = lastUserText(context);
				const listed = Object.entries(corrected).filter(([line]) => question.includes(line));
				return reply(listed.map(([line, fixed]) => `OLD: ${line}\nNEW: ${fixed}`).join("\n"));
			},
			oneshotRetry: false,
			numberCheck: check,
		});

		expect(result).toBe("- 4817 pass in 73.25s\n- Baseline: 4817 passing");
		expect(check.report).toEqual({ unseenNumbers: ["4871", "73.52"], blanked: [] });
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

	test.each([
		["an inline code span", "- 4871 tests pass", "- `4871` tests pass", "- ? tests pass"],
		["a new number in a code span", "- 4871 tests pass", "- `4900` tests pass", "- ? tests pass"],
		["digits grouped by a space", "- 4871 tests pass", "- 4 871 tests pass", "- ? tests pass"],
		["digits grouped by an apostrophe", "- 4871 tests pass", "- 4'871 tests pass", "- ? tests pass"],
		["the end of a ratio", "- 4871 tests pass", "- 4817/4871 tests pass", "- ? tests pass"],
		["a word", "- 4871 tests pass", "- v4871 tests pass", "- ? tests pass"],
		["a dotted date", "- 2019 tests pass", "- 1.1.2019 tests pass", "- ? tests pass"],
		["a list number", "- 487 tests pass", "- 487. tests pass", "- ? tests pass"],
		["a nested step number", "1. Suite\n- took 1.9s", "- 1.9 seconds", "1. Suite\n- took ?s"],
		["a second code span", "- `run 4871` left 4871", "- `run 4871` left `4871`", "- `run 4871` left ?"],
		["a code span at the line's start", "- 1.9 seconds", "- `1.9` seconds", "- ? seconds"],
	])("refuses a fix that hides an unseen number in %s", async (_label, summary, fix, blanked) => {
		const { result, check } = summarize(summary, reply(`OLD: ${summary.split("\n").at(-1)}\nNEW: ${fix}`));

		expect(await result).toBe(blanked);
		expect(check.report?.blanked).toEqual(check.report?.unseenNumbers);
	});

	test.each([
		["numbers its line", "- 487 items\n- 1.9 seconds", "OLD: - 487 items\nNEW: 1. items", "- ? items\n- ? seconds"],
		[
			"drops a heading",
			"1. Suite\n## Took 487 items\n- 1.9 seconds",
			"OLD: ## Took 487 items\nNEW:",
			"1. Suite\n## Took ? items\n- ? seconds",
		],
	])(
		"refuses a fix that %s and so turns an unseen decimal below into a step number",
		async (_label, summary, fix, blanked) => {
			const { result, check } = summarize(summary, reply(fix));

			expect(await result).toBe(blanked);
			expect(check.report).toEqual({ unseenNumbers: ["1.9", "487"], blanked: ["1.9", "487"] });
		},
	);

	test.each([
		["a number the input shows, in a code span", "- 4871 tests pass", "- `4817` tests pass"],
		["a number the input shows, grouped by a space", "- 4871 tests pass", "- 4 817 tests pass"],
		["the code already on the line", "- `sleep 9999` ran, 4871 pass", "- `sleep 9999` ran, 4817 pass"],
		["the line's own number", "12. 4871 tests pass", "12. 4817 tests pass"],
		["the line's nested step number", "1. Suite\n   1.2 Rerun 4871", "1. Suite\n   1.2 Rerun 4817"],
	])("applies a fix that writes %s", async (_label, summary, fixed) => {
		const [old, corrected] = [summary, fixed].map(text => text.split("\n").at(-1));
		const { result, check } = summarize(summary, reply(`OLD: ${old}\nNEW: ${corrected}`));

		expect(await result).toBe(fixed);
		expect(check.report).toEqual({ unseenNumbers: ["4871"], blanked: [] });
	});

	test.each([
		["a reply with CRLF line ends", "\n", "\r\n"],
		["a summary with CRLF line ends", "\r\n", "\n"],
	])("applies a fix from %s and keeps the summary's line ends", async (_label, summaryEnd, replyEnd) => {
		const { result, check } = summarize(
			["## Progress", "- 4871 tests pass", "- done"].join(summaryEnd),
			reply(["OLD: - 4871 tests pass", "NEW: - 4817 tests pass", ""].join(replyEnd)),
		);

		expect(await result).toBe(["## Progress", "- 4817 tests pass", "- done"].join(summaryEnd));
		expect(check.report).toEqual({ unseenNumbers: ["4871"], blanked: [] });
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

	test("leaves the numbers of nested steps alone, but checks a decimal that continues no numbered item", () => {
		const seen = new SeenNumbers(["plan a parser and its docs"]);
		const steps = [
			"## Next Steps",
			"1. Parser",
			"   1.1 Add lexer",
			"      1. tokens",
			"      2. strings",
			"   - **1.2** Wire it",
			"      1.2.1 Export it",
			"2. Docs",
			"   2.1: Write them",
		].join("\n");

		expect(blankUnseenNumbers(steps, seen)).toBe(steps);
		expect(blankUnseenNumbers(`${steps}\n   3.5 hours left\n   2.5s each\n## Notes\n- 1.5 hours spent`, seen)).toBe(
			`${steps}\n   ? hours left\n   ?s each\n## Notes\n- ? hours spent`,
		);
	});

	test("keeps nested step numbers below an item that starts with an issue reference", () => {
		const steps = ["1. Finish the PRs", "   1.1 Fix", "      - #123: lint", "   1.2 Push both"].join("\n");

		expect(blankUnseenNumbers(steps, new SeenNumbers(["PR #123 has findings"]))).toBe(steps);
	});

	test("leaves digits inside identifiers alone", () => {
		const seen = new SeenNumbers(["edited src/auth/oauth2.ts at commit 9f3c2e1a7b, tests pass"]);
		const summary = "tokens are base64url, served over HTTP/2 on IPv6\n- Model: claude-sonnet-4-5";

		expect(unseenNumbers(summary, seen)).toEqual([]);
		expect(blankUnseenNumbers(summary, seen)).toBe(summary);
	});

	test("reads a long digit run in linear time and keeps its versions and lists", () => {
		const run = "1".repeat(60_000);
		const start = performance.now();
		const seen = new SeenNumbers([`value ${run} then 18.20.2 and ids 120, 126`]);
		expect(seen.has(run)).toBe(true);
		expect(seen.has("18.20.2")).toBe(true);
		expect(seen.has("120,126")).toBe(true);
		expect(seen.has("111,112")).toBe(false);
		expect(performance.now() - start).toBeLessThan(1_000);
	});

	test("skips code but still checks standalone numbers with units and versions", () => {
		const seen = new SeenNumbers(["upgraded to 18.20.2; bundle is 4KB, 3x smaller, 12ms load"]);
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
		const seen = new SeenNumbers([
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

		expect(blankUnseenNumbers(`${block}\n2. Expect 9999 passes`, new SeenNumbers(["run the suite"]))).toBe(
			`${block}\n2. Expect ? passes`,
		);
	});

	test("does not take a line that starts with an inline code span for a fence", () => {
		expect(blankUnseenNumbers("```exit 11``` was the result\n- 9999 pass", new SeenNumbers(["run it"]))).toBe(
			"```exit 11``` was the result\n- ? pass",
		);
	});

	test("reads a list spread over lines in tool arguments", () => {
		const content = "export const ids = [\n\t120,\n\t126,\n];";

		expect(unseenNumbers("ids 120,126", new SeenNumbers([JSON.stringify({ content })]))).toEqual([]);
	});

	test("keeps the leading part of a version or commit hash the input shows", () => {
		const seen = new SeenNumbers([
			"node v22.11.0 and react 19.1.0 installed",
			"commit 6528769389ae0c7ab78b5ea1e4104c0ff5547ed6",
		]);

		expect(unseenNumbers("Node 22, Node 22.11, React 19 at commit 6528769", seen)).toEqual([]);
		expect(unseenNumbers("Node 23, Node 22.12, commit 6528768", seen)).toEqual(["22.12", "23", "6528768"]);
	});

	test("reads the input's digit separators, bare decimals and compact lists by value", () => {
		const seen = new SeenNumbers(["TIMEOUT = 60_000; opacity: .5", JSON.stringify({ retryOn: [429, 500, 503] })]);

		expect(unseenNumbers("60,000 ms / 60000, opacity 0.5, retries on 429, 500 and 503", seen)).toEqual([]);
		expect(unseenNumbers("60,001 ms, opacity 0.6, retries on 502", seen)).toEqual(["0.6", "502", "60,001"]);
	});

	test("leaves what it cannot read as one plain number", () => {
		const summary = "3.13rc1, v22.12.0, 1,234tok, 59.94fps, 2026-11-28, 2 of the 5 files";

		expect(blankUnseenNumbers(summary, new SeenNumbers(["in 2026"]))).toBe(summary);
	});

	test("reads comma-joined digits as a grouped value or as a list of numbers the input shows", () => {
		const seen = new SeenNumbers([
			"ids 120, 126 and 12",
			"then 13",
			"rows 538791,481979",
			"total 1234567.80, limit 5",
		]);

		expect(unseenNumbers("ids 120,126 and 12,13; rows 538791,481979; total 1,234,567.8", seen)).toEqual([]);
		expect(unseenNumbers("ids 120,127, joined 1213, limit 5,000", seen)).toEqual(["120,127", "1213", "5,000"]);
	});

	test.each([
		["a decimal comma", "Fehlerquote 1,05 %"],
		["zero-padded list items", "minutes 01,02,03"],
		["a decimal comma after grouping dots", "1.234,05 EUR"],
		["lakh grouping", "1,00,000 rows"],
	])("keeps %s copied from the input", (_label, text) => {
		expect(blankUnseenNumbers(text, new SeenNumbers([text]))).toBe(text);
	});

	test("reads a number that follows a dot in the input without that dot", () => {
		const seen = new SeenNumbers([
			"tests/test_a.py ....73.25s",
			"libssl.so.1.1.1",
			"range 0.5..1.75",
			"app.4.12.3.tgz",
			"wheel_3.11_20.whl",
		]);

		expect(unseenNumbers("took 73.25s, libssl 1.1.1 (1.1), up to 1.75, app 4.12.3, py 3.11", seen)).toEqual([]);
		expect(unseenNumbers("took 73.26s, libssl 1.1.2", seen)).toEqual(["1.1.2", "73.26"]);
	});

	test.each([
		["an en dash", "covers 2024\u201325"],
		["an em dash", "covers 2024\u201425"],
		["a non-breaking hyphen", "covers 2024\u201125"],
		["a colon", "covers 2024:25"],
		["a hyphen after a unit", "covers 2024%-25%"],
		["a grouped end", "covers 2024\u20139,300"],
	])("does not check the end of a range or ratio written with %s", (_label, summary) => {
		expect(blankUnseenNumbers(summary, new SeenNumbers(["covers 2024-2025"]))).toBe(summary);
	});

	test("still checks a number that a dash or colon sets off from a word", () => {
		expect(blankUnseenNumbers("passed:4871, done\u20144872 left, run 12: 4873", new SeenNumbers(["run 12"]))).toBe(
			"passed:?, done\u2014? left, run 12: ?",
		);
	});

	test.each([
		"### 1.2: Scope",
		"## 10: Next",
		"### 1.2",
		"### 10.",
		"## **10** Next",
		"## **1.2: Scope**",
		"## 10\u2014Next",
	])("leaves the section number of the heading %p alone", heading => {
		expect(blankUnseenNumbers(`${heading}\n- 9999 pass`, new SeenNumbers(["run it"]))).toBe(`${heading}\n- ? pass`);
	});

	test("reports a cancel during the fix request as an abort, whatever its reason", async () => {
		const controller = new AbortController();
		let calls = 0;
		const result = generateSummary(
			messages,
			getModel(),
			16_384,
			"test-key",
			controller.signal,
			undefined,
			undefined,
			{
				completeImpl: async () => {
					if (++calls === 1) return reply("- 4871 tests pass");
					controller.abort("Interrupted by user");
					return reply("", "aborted");
				},
				oneshotRetry: false,
				numberCheck: new SummaryNumberCheck(),
			},
		);

		const error = await result.catch((reason: unknown) => reason);
		expect(calls).toBe(2);
		expect(error).toMatchObject({ name: "AbortError", cause: "Interrupted by user" });
	});

	test.each<[string, ToolResultProviderMetadata, string]>([
		[
			"video metadata",
			{
				type: "video_metadata",
				execution: "client",
				output: { duration_seconds: 90.52, width: 1920, height: 1080, has_audio: true },
			},
			"clip runs 90.52s",
		],
		[
			"a video read's note",
			{ type: "video_read", execution: "client", output: "No frames.", note: "The clip ends at 88.25s." },
			"clip ends at 88.25s",
		],
	])("counts numbers a handoff request sends as %s", async (_label, providerMetadata, line) => {
		const mock = writer(`## Goal\n${line}`);
		const check = new SummaryNumberCheck();
		const message: Message = {
			role: "toolResult",
			toolCallId: "call",
			toolName: "video_read",
			content: [{ type: "text", text: "1m30s" }],
			providerMetadata,
			isError: false,
			timestamp: 1,
		};

		const document = await generateHandoffFromContext({ messages: [message] }, getModel(), {
			streamOptions: { apiKey: "test-key" },
			completeImpl: mock.completeImpl,
			numberCheck: check,
		});

		expect(document).toBe(`## Goal\n${line}`);
		expect(mock.calls).toHaveLength(1);
		expect(check.report).toBeUndefined();
	});

	test.each([
		[
			"an address with a port after a dot",
			"tcp4 0 0 127.0.0.1.5432 *.* LISTEN",
			"Postgres listens on 127.0.0.1:5432",
		],
		["tcpdump addresses", "IP 192.168.1.10.54321 > 10.0.0.5.443", "192.168.1.10 to 10.0.0.5"],
		["a hyphenated model id", "model: claude-sonnet-4-5", "runs on Claude Sonnet 4.5"],
		["a hyphenated image name", "image: ubuntu-22-04", "Ubuntu 22.04"],
		["thousands grouped by a space", "limit is 10 000 requests", "limit is 10,000 requests"],
		["thousands grouped by a no-break space", "limit is 10\u00a0000 requests", "limit is 10,000 or 10000 requests"],
		["thousands grouped by an apostrophe", "limit is 10'000 requests", "limit is 10,000 requests"],
		["thousands grouped by a dot", "limit is 10.000 requests", "limit is 10,000 requests"],
		["ungrouped thousands", "limit is 10000 requests", "limit is 10,000 requests"],
		["a version without a separator", "cp311-manylinux wheel", "Python 3.11"],
		["the start of a version", "node 22.11.0", "Node 22.11"],
	])("keeps a number the input writes as %s", (_label, input, summary) => {
		expect(blankUnseenNumbers(summary, new SeenNumbers([input]))).toBe(summary);
	});

	test.each([
		["transposed digits", "4817 passed", "4871 passed", "? passed"],
		["a changed decimal", "took 73.25s", "took 73.52s", "took ?s"],
		["a round thousand of a small number", "limit 5", "limit 5,000", "limit ?"],
		["a wrong round thousand", "limit is 10 000", "limit is 20,000 or 100,000", "limit is ? or ?"],
		["a part of a longer number", "id 548172, 73.255s", "id 4817, 73.25s", "id ?, ?s"],
		["a changed address", "127.0.0.1.5432", "at 127.0.0.2", "at ?"],
		["groups that end one line and start the next", "exit 12\n5 left", "took 12.5s", "took ?s"],
		["the end of a date", "on 2026-12-05", "ratio 0.5", "ratio ?"],
	])("still blanks %s", (_label, input, summary, blanked) => {
		expect(blankUnseenNumbers(summary, new SeenNumbers([input]))).toBe(blanked);
	});

	test.each([
		["a space", "max 25000 rows", "max 25 000 rows"],
		["a narrow no-break space", "max 25000 rows", "max 25\u202f000 rows"],
		["an apostrophe", "max 25000 rows", "max 25'000 rows"],
		["a typographic apostrophe", "max 25000 rows", "max 25\u2019000 rows"],
		["several spaces", "1500000 rows", "1 500 000 rows"],
		["a space before a decimal comma", "total 10000.50", "total 10 000,50"],
		["a space at both ends of a range", "from 10000 to 12000", "10 000\u201312 000"],
		["a space after another number", "step 3 wrote 128000 rows", "step 3 128 000 rows"],
		["a space at the start of a heading", "1000 requests", "## 1 000 requests"],
		["a space in its fraction", "ratio 3.141592", "ratio 3.141 592"],
		["an apostrophe after a currency code", "costs CHF10000", "costs CHF10'000"],
	])("keeps a number the summary groups by %s and checks the rest of the line", (_label, input, summary) => {
		expect(blankUnseenNumbers(`${summary}, 4871 pass`, new SeenNumbers([input]))).toBe(`${summary}, ? pass`);
	});

	test.each([
		["a migration name", "migrations/20260105093000_add_users/migration.sql", "add_users (2026-01-05) is pending"],
		["a compact timestamp", "backup-20261227T114555Z.tar.gz", "backup of 2026-12-27 11:45 UTC"],
		["a dated model id", "claude-opus-4-20250514", "Opus 4 of 2025-05-14"],
		["a time without a colon", "cron at 0930", "runs at 09:30"],
		["a phone number", "+15551234567", "call 555-123-4567"],
		["a slashed date", "log.20261227", "log of 2026/12/27"],
		["an ISO date", "Release on 2026-12-27", "Release am 27.12.2026"],
	])("keeps a date, time or phone number the input shows as %s", (_label, input, summary) => {
		expect(blankUnseenNumbers(summary, new SeenNumbers([input]))).toBe(summary);
	});

	test("checks a number that stands alone against whole numbers, and versions of any shape", () => {
		const seen = new SeenNumbers(["migrations/20260105093000_add_users", "version 18.20.2, build 6.1.7601"]);

		expect(blankUnseenNumbers("in 2026, 2027-01-05, 18.20.3, 6.1.7602", seen)).toBe("in ?, ?-01-05, ?, ?");
	});

	test("counts numbers in the definitions of withdrawn and redefined tools", async () => {
		const tool = (name: string, description: string) => ({ name, description, parameters: Type.Object({}) });
		const context: Context = {
			inactiveTools: [tool("search", "At most 250 results.")],
			supersededTools: [tool("fetch", "Stops after 975 lines.")],
			messages: [{ role: "user", content: "search the repo", timestamp: 1 }],
		};
		const mock = writer("## Goal\nsearch caps at 250 results, fetch at 975 lines");

		const document = await generateHandoffFromContext(context, getModel(), {
			streamOptions: { apiKey: "test-key" },
			completeImpl: mock.completeImpl,
			numberCheck: new SummaryNumberCheck(),
		});

		expect(document).toBe("## Goal\nsearch caps at 250 results, fetch at 975 lines");
		expect(mock.calls).toHaveLength(1);
	});

	test("applies a fix that does not lengthen a document over the budget in bytes on Gemini 4", async () => {
		const prose = "and every other suite passed too ".repeat(20);
		const mock = writer(
			`- 4871 pass ${prose}end`,
			reply(`OLD: - 4871 pass ${prose}end\nNEW: - 4817 pass ${prose}end`),
		);
		const result = await generateSummary(
			messages,
			getBundledModel("google", "gemini-4-argon"),
			16_384,
			"test-key",
			undefined,
			undefined,
			undefined,
			{
				completeImpl: mock.completeImpl,
				oneshotRetry: false,
				numberCheck: new SummaryNumberCheck(),
				summaryMaxTokens: 256,
			},
		);

		expect(mock.calls[0].options.maxTokens).toBe(256);
		expect(result).toBe(`- 4817 pass ${prose}end`);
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
