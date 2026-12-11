import { describe, expect, it } from "bun:test";
import {
	ledgerEntries,
	planTurn,
	replayPrompt,
	toolResultDelivery,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import type { ImageContent, Message, TextContent, UserMessage } from "@oh-my-pi/pi-ai/types";
import type { ContentBlock } from "@oh-my-pi/pi-utils/acp";
import { assistantMessage, toolResultMessage } from "./helpers/uai2";

function user(content: string | (TextContent | ImageContent)[]): UserMessage {
	return { role: "user", content, timestamp: 0 };
}

function img(data: string): ImageContent {
	return { type: "image", data, mimeType: "image/png" };
}

/** A finished agy turn: read a file, then answer. */
function turn(): Message[] {
	return [
		user("check foo"),
		assistantMessage([{ type: "toolCall", id: "agy_1", name: "read", arguments: { path: "foo" } }]),
		toolResultMessage("agy_1", "x".repeat(200)),
		assistantMessage([{ type: "text", text: "done" }], { stopReason: "stop" }),
	];
}

describe("antigravity-cli planTurn", () => {
	it("resumes the live conversation after omp prunes a tool result agy already received", () => {
		const messages = turn();
		const ledger = { entries: ledgerEntries(messages) };
		messages[2] = toolResultMessage("agy_1", "[Uneventful result elided]", { prunedAt: 1 });
		const next = user("commit and push the changes");

		expect(planTurn([...messages, next], ledger)).toEqual({ kind: "resume", toolResult: undefined, input: [next] });
	});

	it("reseeds when a tool result changes without being pruned or a pruned result belongs to another call", () => {
		const rewritten = turn();
		const ledger = { entries: ledgerEntries(rewritten) };
		rewritten[2] = toolResultMessage("agy_1", "different output");
		expect(planTurn([...rewritten, user("next")], ledger).kind).toBe("fresh");

		const foreign = turn();
		foreign[2] = toolResultMessage("agy_2", "[Uneventful result elided]", { prunedAt: 1 });
		expect(planTurn([...foreign, user("next")], ledger).kind).toBe("fresh");
	});

	it("resumes after shaking assistant text and thinking while clamping a user image", () => {
		const fence = "```ts\nconst oldSource = true;\n```";
		const answer = assistantMessage(
			[
				{ type: "thinking", thinking: "old reasoning" },
				{ type: "text", text: `Original answer\n${fence}\nKeep this` },
			],
			{ stopReason: "stop" },
		);
		const messages = [user([{ type: "text", text: `Analyze\n${fence}` }, img("A")]), answer];
		const ledger = { entries: ledgerEntries(messages) };
		const next = user("latest request");
		const reduced = user([
			{ type: "text", text: "Analyze\n[shaken ~10 tokens]" },
			{ type: "text", text: "[1 image omitted: provider image limit]" },
		]);
		const shaken = assistantMessage([{ type: "text", text: "Original answer\n[shaken ~10 tokens]\nKeep this" }]);
		expect(planTurn([reduced, shaken, next], ledger)).toEqual({
			kind: "resume",
			toolResult: undefined,
			input: [next],
		});
	});

	it("reseeds if a shake placeholder conceals an edit to non-eligible text", () => {
		const messages = [user("Please keep this instruction"), ...turn().slice(1)];
		const ledger = { entries: ledgerEntries(messages) };
		messages[0] = user("[shaken ~20 tokens]");
		expect(planTurn([...messages, user("next")], ledger).kind).toBe("fresh");
	});

	it("reseeds when dropping thinking also changes a tool call", () => {
		const call = { type: "toolCall" as const, id: "agy_1", name: "read", arguments: { path: "foo" } };
		const messages = [user("check foo"), assistantMessage([{ type: "thinking", thinking: "old" }, call])];
		const ledger = { entries: ledgerEntries(messages), pendingToolCallId: call.id };
		const result = toolResultMessage(call.id);
		const edited = assistantMessage([{ ...call, arguments: { path: "bar" } }]);
		expect(planTurn([messages[0], edited, result], ledger).kind).toBe("fresh");
	});

	it("resumes across multi-step, reminder-prefixed image-only, and stacked count+byte clamps", () => {
		const reminder = { type: "text" as const, text: "<system-reminder>Today: 2026-12-05</system-reminder>" };
		const messages: Message[] = [
			user([reminder, img("D")]),
			assistantMessage([{ type: "text", text: "ok0" }], { stopReason: "stop" }),
			user([{ type: "text", text: "compare" }, img("A"), img("B"), img("C")]),
			assistantMessage([{ type: "text", text: "ok" }], { stopReason: "stop" }),
		];
		const ledger1 = { entries: ledgerEntries(messages) };
		messages[0] = user([reminder, { type: "text", text: "[image omitted: provider image limit]" }]);
		messages[2] = user([
			{ type: "text", text: "compare" },
			img("C"),
			{ type: "text", text: "[1 image omitted: provider image limit]" },
			{ type: "text", text: "[1 image omitted: provider image limit]" },
		]);
		const next1 = user("step 1");
		expect(planTurn([...messages, next1], ledger1)).toEqual({
			kind: "resume",
			toolResult: undefined,
			input: [next1],
		});

		const ledger2 = { entries: ledgerEntries([...messages, next1]) };
		messages[2] = user([
			{ type: "text", text: "compare" },
			{ type: "text", text: "[3 images omitted: provider image limit]" },
		]);
		const next2 = user("step 2");
		expect(planTurn([...messages, next1, next2], ledger2)).toEqual({
			kind: "resume",
			toolResult: undefined,
			input: [next2],
		});
	});

	it.each<[string, (TextContent | ImageContent)[]]>([
		[
			"text changed",
			[
				{ type: "text", text: "edited" },
				img("A"),
				{ type: "text", text: "after" },
				{ type: "text", text: "[1 image omitted: provider image limit]" },
			],
		],
		[
			"image swapped",
			[
				{ type: "text", text: "before" },
				img("OTHER"),
				{ type: "text", text: "after" },
				{ type: "text", text: "[1 image omitted: provider image limit]" },
			],
		],
		[
			"image moved across text",
			[
				{ type: "text", text: "before" },
				img("B"),
				{ type: "text", text: "after" },
				{ type: "text", text: "[1 image omitted: provider image limit]" },
			],
		],
		["unlabelled drop", [{ type: "text", text: "before" }, img("A"), { type: "text", text: "after" }]],
	])("reseeds on %s", (_label, replacement) => {
		const messages: Message[] = [
			user([{ type: "text", text: "before" }, img("A"), { type: "text", text: "after" }, img("B")]),
			assistantMessage([{ type: "text", text: "ok" }], { stopReason: "stop" }),
		];
		const ledger = { entries: ledgerEntries(messages) };
		messages[0] = user(replacement);
		expect(planTurn([...messages, user("next")], ledger).kind).toBe("fresh");
	});
});

describe("antigravity-cli toolResultDelivery", () => {
	it("keeps small text inline over MCP and sends nothing ahead of it", () => {
		expect(toolResultDelivery(toolResultMessage("agy_1", "x".repeat(8 * 1024)))).toEqual({
			mcp: { content: [{ type: "text", text: "x".repeat(8 * 1024) }], isError: false },
			prompt: [],
		});
	});

	it("moves text over agy's MCP inline limit, measured in UTF-8 bytes, into a tool_result prompt block", () => {
		// 3,000 CJK chars = 9,000 UTF-8 bytes: under the limit in UTF-16 units, over it in bytes.
		const text = "表".repeat(3000);
		const image = img("c21hbGw=");
		const delivery = toolResultDelivery(
			toolResultMessage("agy_1", "", { content: [{ type: "text", text }, image], isError: true }),
		);

		expect(delivery.mcp).toEqual({
			content: [
				{
					type: "text",
					text: '[Full output delivered in the matching <tool_result id="agy_1" name="read" error="true"> prompt block]',
				},
			],
			isError: true,
		});
		expect(delivery.prompt).toEqual([
			{ type: "text", text: '<tool_result id="agy_1" name="read" error="true">' },
			{ type: "text", text },
			image,
			{ type: "text", text: "</tool_result>" },
		]);
	});

	it("keeps small text inline but moves images into the prompt block", () => {
		const image = img("c21hbGw=");
		const delivery = toolResultDelivery(
			toolResultMessage("agy_1", "", { content: [{ type: "text", text: "Read image" }, image] }),
		);

		expect(delivery.mcp.content).toEqual([
			{ type: "text", text: "Read image" },
			{ type: "text", text: '[Images delivered in the matching <tool_result id="agy_1" name="read"> prompt block]' },
		]);
		expect(delivery.prompt.slice(1)).toEqual([image, { type: "text", text: "</tool_result>" }]);
	});
});

describe("antigravity-cli replayPrompt", () => {
	const LIMIT = 150_000;
	const texts = (blocks: ContentBlock[]) => blocks.flatMap(block => (block.type === "text" ? [block.text] : []));
	// agy counts UTF-8 text, plus framing per block.
	const bytes = (blocks: ContentBlock[]) =>
		texts(blocks).reduce((sum, text) => sum + Buffer.byteLength(text, "utf8") + 2, 0);
	const omittedCount = (blocks: ContentBlock[]) => {
		const match = texts(blocks)
			.join("\n")
			.match(/<omitted-history messages="(\d+)">/);
		return match ? Number(match[1]) : undefined;
	};
	/** `count` finished turns, each answer padded to `answerBytes`. */
	const turns = (count: number, answerBytes: number): Message[] =>
		Array.from({ length: count }, (_, index) => [
			user(`question ${index}`),
			assistantMessage([{ type: "text", text: `answer ${index} `.padEnd(answerBytes, "a") }], {
				stopReason: "stop",
			}),
		]).flat();
	const summary = (text: string): UserMessage => ({
		...user(text),
		attribution: "agent",
		historyRewriteAt: 1,
	});

	it("replays the newest turns that fit and counts the earlier messages it left out", () => {
		const history = turns(20, 20_000);
		const blocks = replayPrompt([...history, user("latest request")]);
		const sent = texts(blocks);
		expect(bytes(blocks)).toBeLessThanOrEqual(LIMIT);
		expect(sent.some(text => text.startsWith("answer 19 "))).toBe(true);
		expect(sent.some(text => text.startsWith("answer 0 "))).toBe(false);
		const kept = sent.filter(text => text === "<user>" || text === "<assistant>").length;
		expect(kept).toBeGreaterThan(0);
		expect(omittedCount(blocks)).toBe(history.length - kept);
		expect(sent.at(-1)).toBe("latest request");
	});

	it("leaves out a tool result whose call did not fit", () => {
		const history: Message[] = [
			user("read it"),
			assistantMessage([{ type: "toolCall", id: "agy_1", name: "read", arguments: { note: "c".repeat(20_000) } }]),
			toolResultMessage("agy_1", "r".repeat(130_000)),
			assistantMessage([{ type: "text", text: "after the read" }], { stopReason: "stop" }),
		];
		const sent = texts(replayPrompt([...history, user("latest request")]));
		expect(sent.some(text => text.startsWith("<tool_result"))).toBe(false);
		expect(sent).toContain("after the read");
		expect(sent.at(-1)).toBe("latest request");
	});

	it("keeps a leading compaction summary ahead of the newest turns", () => {
		const blocks = replayPrompt([summary("SUMMARY of older work"), ...turns(20, 20_000), user("latest request")]);
		const sent = texts(blocks);
		expect(bytes(blocks)).toBeLessThanOrEqual(LIMIT);
		const noteAt = sent.findIndex(text => text.startsWith("<omitted-history"));
		expect(sent.indexOf("SUMMARY of older work")).toBeGreaterThan(-1);
		expect(sent.indexOf("SUMMARY of older work")).toBeLessThan(noteAt);
		expect(sent.some(text => text.startsWith("answer 19 "))).toBe(true);
	});

	it("keeps system instruction frames carried by a compaction summary", () => {
		const systemFrame = img("c3lzdGVtLWZyYW1l");
		const carrier: UserMessage = {
			role: "user",
			attribution: "agent",
			historyRewriteAt: 1,
			timestamp: 0,
			content: [
				{ type: "text", text: "=== OPERATING INSTRUCTIONS" },
				systemFrame,
				{ type: "text", text: "summary" },
			],
		};
		const blocks = replayPrompt([carrier, ...turns(20, 20_000), user("latest request")]);
		expect(blocks).toContainEqual(systemFrame);
		expect(bytes(blocks)).toBeLessThanOrEqual(LIMIT);
	});

	it("keeps a recent tool call with all of its results when backfilling", () => {
		const blocks = replayPrompt([
			user("original task"),
			assistantMessage([{ type: "text", text: "o".repeat(160_000) }], { stopReason: "stop" }),
			user("inspect recent items"),
			assistantMessage([
				{ type: "toolCall", id: "recent-1", name: "read", arguments: { path: "one" } },
				{ type: "toolCall", id: "recent-2", name: "read", arguments: { path: "two" } },
			]),
			toolResultMessage("recent-1", "result one"),
			toolResultMessage("recent-2", "result two"),
			assistantMessage([{ type: "text", text: "recent answer" }], { stopReason: "stop" }),
			user("latest request"),
		]);
		const sent = texts(blocks).join("\n");
		expect(sent).toContain("recent-1");
		expect(sent).toContain("result one");
		expect(sent).toContain("recent-2");
		expect(sent).toContain("result two");
		expect(sent).not.toContain("o".repeat(149_000));
		expect(bytes(blocks)).toBeLessThanOrEqual(LIMIT);
	});

	it("keeps the task and tool results across mid-run steering", () => {
		const history: Message[] = [
			user("original task"),
			assistantMessage([{ type: "text", text: "o".repeat(160_000) }], { stopReason: "stop" }),
			user("active task"),
			assistantMessage([{ type: "toolCall", id: "call-one", name: "read", arguments: {} }]),
			toolResultMessage("call-one", "first result"),
			{ role: "developer", content: "Steer the current run.", timestamp: 0 },
			assistantMessage([{ type: "toolCall", id: "call-two", name: "read", arguments: {} }]),
			toolResultMessage("call-two", "second result"),
		];
		const sent = texts(replayPrompt(history)).join("\n");
		expect(sent).toContain("original task");
		expect(sent).toContain("active task");
		expect(sent).toContain("Steer the current run.");
		expect(sent).toContain("first result");
		expect(sent).toContain("second result");
		expect(sent).not.toContain("o".repeat(160_000));
		expect(sent).toEndWith("do not ask what to work on.");
	});

	it("preserves literal omission markup in the user's task", () => {
		const literal = '<omitted-history messages="0">literal user text</omitted-history>';
		const blocks = replayPrompt([
			user(literal),
			assistantMessage([{ type: "text", text: "o".repeat(160_000) }], { stopReason: "stop" }),
			user("recent task"),
			assistantMessage([{ type: "text", text: "recent answer" }], { stopReason: "stop" }),
			user("latest request"),
		]);
		const sent = texts(blocks);
		expect(sent).toContain(literal);
		expect(sent.filter(text => text.startsWith("<omitted-history")).length).toBe(2);
	});

	it("rejects a compaction summary too large to replay instead of dropping it", () => {
		expect(() => replayPrompt([summary("s".repeat(160_000)), user("latest request")])).toThrow(/prompt was not sent/);
	});

	it("sends input at the limit alone and rejects input over it", () => {
		// 74,999 two-byte characters plus 2 bytes of framing is exactly the limit.
		const atLimit = "é".repeat(74_999);
		expect(replayPrompt([user(atLimit)])).toEqual([{ type: "text", text: atLimit }]);
		expect(() => replayPrompt([user(`${atLimit}é`)])).toThrow(
			"Antigravity CLI input is 150002 bytes, over the 150000-byte replay limit. Shorten it or use another model; the prompt was not sent.",
		);
	});

	it("rejects when a prompt at the limit leaves no room for a history note", () => {
		expect(() => replayPrompt([...turns(1, 100), user("é".repeat(74_999))])).toThrow(
			/required context.*prompt was not sent/,
		);
	});

	it("preserves the original task and its snapcompact instruction frames when trimming", () => {
		const systemFrame = img("c3lzdGVtLWZyYW1l");
		const task = {
			...user([{ type: "text", text: "original task" }, systemFrame]),
			attribution: "user" as const,
			historyRewriteAt: 1,
		};
		const blocks = replayPrompt([task, ...turns(20, 20_000), user("latest request")]);
		const sent = texts(blocks);
		expect(blocks).toContainEqual(systemFrame);
		expect(sent).toContain("original task");
		expect(sent.some(text => text.startsWith("answer 19 "))).toBe(true);
		expect(bytes(blocks)).toBeLessThanOrEqual(LIMIT);
	});

	it("pairs reused tool call ids with their nearest earlier call", () => {
		const blocks = replayPrompt([
			user("original task"),
			assistantMessage([{ type: "toolCall", id: "reused", name: "read", arguments: { turn: 1 } }]),
			toolResultMessage("reused", "first result"),
			assistantMessage([{ type: "text", text: "o".repeat(160_000) }], { stopReason: "stop" }),
			user("second task"),
			assistantMessage([{ type: "toolCall", id: "reused", name: "read", arguments: { turn: 2 } }]),
			toolResultMessage("reused", "second result"),
			assistantMessage([{ type: "text", text: "latest answer" }], { stopReason: "stop" }),
			user("latest request"),
		]);
		const sent = texts(blocks).join("\n");
		expect(sent).toContain('"turn":2');
		expect(sent).toContain("second result");
		expect(sent).not.toContain("o".repeat(160_000));
		expect(bytes(blocks)).toBeLessThanOrEqual(LIMIT);
	});

	it("keeps a developer-only continuation with its active tool result", () => {
		const blocks = replayPrompt([
			user("task"),
			assistantMessage([{ type: "text", text: "o".repeat(160_000) }], { stopReason: "stop" }),
			user("active operation"),
			assistantMessage([{ type: "toolCall", id: "active-call", name: "read", arguments: {} }]),
			toolResultMessage("active-call", "latest result"),
			{ role: "developer", content: "Continue the operation.", timestamp: 0 },
		]);
		const sent = texts(blocks);
		expect(sent).toContain("Continue the operation.");
		expect(sent).toContain("task");
		expect(sent).toContain("active operation");
		expect(sent).toContain("latest result");
		expect(sent).not.toContain("o".repeat(160_000));
		expect(bytes(blocks)).toBeLessThanOrEqual(LIMIT);
	});

	it("rejects an oversized active tool continuation instead of dropping its task", () => {
		const history: Message[] = [
			user("t".repeat(147_000)),
			assistantMessage([{ type: "toolCall", id: "active-call", name: "read", arguments: {} }]),
			toolResultMessage("active-call", "r".repeat(6_000)),
		];
		expect(() => replayPrompt(history)).toThrow(/required context.*prompt was not sent/);
	});

	it("keeps a completed tool result over a pending call for a side question", () => {
		const blocks = replayPrompt([
			user("original task"),
			assistantMessage([{ type: "text", text: "o".repeat(160_000) }], { stopReason: "stop" }),
			user("active task"),
			assistantMessage([{ type: "toolCall", id: "done", name: "read", arguments: {} }]),
			toolResultMessage("done", "completed result ".padEnd(60_000, "r")),
			assistantMessage([
				{ type: "toolCall", id: "pending", name: "read", arguments: { note: "p".repeat(100_000) } },
			]),
			user("what did the read return?"),
		]);
		const sent = texts(blocks);
		expect(sent.some(text => text.startsWith("completed result "))).toBe(true);
		expect(sent.at(-1)).toBe("what did the read return?");
		expect(bytes(blocks)).toBeLessThanOrEqual(LIMIT);
	});

	it("rejects a mid-turn replay when the summary holding its request cannot fit", () => {
		const history: Message[] = [
			summary("SUMMARY: the current request ".padEnd(60_000, "s")),
			assistantMessage([{ type: "toolCall", id: "active", name: "read", arguments: {} }]),
			toolResultMessage("active", "r".repeat(100_000)),
		];
		expect(() => replayPrompt(history)).toThrow(/required context.*prompt was not sent/);
	});

	it("rejects a truncated tool call continuation that would drop its current task", () => {
		const history: Message[] = [
			user("original task"),
			assistantMessage([{ type: "text", text: "finished the original task" }], { stopReason: "stop" }),
			user("current task ".repeat(500)),
			assistantMessage([{ type: "toolCall", id: "cut", name: "write", arguments: { body: "b".repeat(146_000) } }], {
				stopReason: "length",
			}),
			toolResultMessage("cut", "skipped"),
		];
		expect(() => replayPrompt(history)).toThrow(/required context.*prompt was not sent/);
	});

	it("keeps the current task when a paused reply continues the turn", () => {
		const blocks = replayPrompt([
			user("original task"),
			assistantMessage([{ type: "text", text: "finished the original task" }], { stopReason: "stop" }),
			user("current task ".repeat(500)),
			assistantMessage([{ type: "text", text: "p".repeat(146_000) }], {
				stopReason: "stop",
				stopDetails: { type: "pause_turn" },
			}),
		]);
		expect(texts(blocks).join("\n")).toContain("current task current task");
		expect(bytes(blocks)).toBeLessThanOrEqual(LIMIT);
	});

	it("keeps the latest user task when only a continue directive follows a finished reply", () => {
		const blocks = replayPrompt([
			user("original task"),
			assistantMessage([{ type: "text", text: "finished the original task" }], { stopReason: "stop" }),
			user("current task ".repeat(500)),
			assistantMessage([{ type: "toolCall", id: "big", name: "read", arguments: {} }]),
			toolResultMessage("big", "r".repeat(146_000)),
			assistantMessage([{ type: "text", text: "short reply" }], { stopReason: "stop" }),
			{ role: "developer", content: "Continue.", timestamp: 0 },
		]);
		const sent = texts(blocks).join("\n");
		expect(sent).toContain("current task current task");
		expect(sent).toContain("Continue.");
		expect(bytes(blocks)).toBeLessThanOrEqual(LIMIT);
	});

	it("rejects an unfinished turn instead of dropping an earlier steering message", () => {
		const history: Message[] = [
			user("task"),
			assistantMessage([{ type: "toolCall", id: "one", name: "read", arguments: {} }]),
			toolResultMessage("one", "first result"),
			{ role: "developer", content: "constraint ".repeat(550), timestamp: 0 },
			assistantMessage([{ type: "toolCall", id: "two", name: "read", arguments: {} }]),
			toolResultMessage("two", "second result"),
			{ role: "developer", content: "Later steer.", timestamp: 0 },
			assistantMessage([{ type: "toolCall", id: "three", name: "read", arguments: {} }]),
			toolResultMessage("three", "r".repeat(146_000)),
		];
		expect(() => replayPrompt(history)).toThrow(/required context.*prompt was not sent/);
	});

	it("rejects a user steer that would replace the summary holding its task", () => {
		const history: Message[] = [
			summary("SUMMARY: the current task ".padEnd(6_000, "s")),
			assistantMessage([{ type: "toolCall", id: "active", name: "read", arguments: {} }]),
			toolResultMessage("active", "r".repeat(146_000)),
			user("Also run the tests"),
		];
		expect(() => replayPrompt(history)).toThrow(/required context.*prompt was not sent/);
	});

	it("keeps the task when a continue directive follows a steered, finished turn", () => {
		const history: Message[] = [
			user("original task"),
			assistantMessage([{ type: "text", text: "finished the original task" }], { stopReason: "stop" }),
			user("current task ".repeat(500)),
			assistantMessage([{ type: "toolCall", id: "big", name: "read", arguments: {} }]),
			toolResultMessage("big", "r".repeat(146_000)),
			user("Also run the tests"),
			assistantMessage([{ type: "text", text: "short reply" }], { stopReason: "stop" }),
			{ role: "developer", content: "Continue.", timestamp: 0 },
		];
		let sent: string;
		try {
			sent = texts(replayPrompt(history)).join("\n");
		} catch (error) {
			expect(String(error)).toMatch(/required context.*prompt was not sent/);
			return;
		}
		expect(sent).toContain("current task current task");
		expect(sent).toContain("Also run the tests");
	});

	const constraint = "constraint ".repeat(550);
	const big = "r".repeat(146_000);
	it.each<[string, Message[]]>([
		[
			"a steer that opens the turn kept after compaction",
			[
				summary(constraint),
				{ ...user("Also run the tests"), steering: true },
				assistantMessage([{ type: "toolCall", id: "a", name: "read", arguments: {} }]),
				toolResultMessage("a", big),
			],
		],
		[
			"a bash card before a continue directive",
			[
				user("original task"),
				assistantMessage([{ type: "text", text: "finished" }], { stopReason: "stop" }),
				user(constraint),
				assistantMessage([{ type: "toolCall", id: "a", name: "read", arguments: {} }]),
				toolResultMessage("a", "r".repeat(144_500)),
				assistantMessage([{ type: "text", text: "short reply" }], { stopReason: "stop" }),
				{ ...user("Ran `npm test`"), attribution: "user" },
				{ role: "developer", content: "Continue.", synthetic: true, timestamp: 0 },
			],
		],
		[
			"a branch summary after a tool result",
			[
				user("original task"),
				assistantMessage([{ type: "toolCall", id: "a", name: "read", arguments: {} }]),
				toolResultMessage("a", big),
				summary(constraint),
				{ role: "developer", content: "Continue.", timestamp: 0 },
			],
		],
		[
			"a steer during a resampled text reply",
			[
				user("original task"),
				assistantMessage([{ type: "text", text: "done" }], { stopReason: "stop" }),
				user(constraint),
				assistantMessage([{ type: "text", text: "Let me know if anything else is needed." }], {
					stopReason: "stop",
				}),
				user(`steer ${"s".repeat(146_000)}`),
			],
		],
		[
			"a side question after a partial reply",
			[
				user("original task"),
				assistantMessage([{ type: "text", text: "finished" }], { stopReason: "stop" }),
				user(constraint),
				assistantMessage([{ type: "toolCall", id: "a", name: "read", arguments: {} }]),
				toolResultMessage("a", big),
				assistantMessage([{ type: "text", text: "I am checking." }], { stopReason: "stop" }),
				user("What am I asking you to do?"),
			],
		],
		[
			"an assignment whose system frames were retracted",
			[
				{ ...user(constraint), attribution: "agent", historyRewriteAt: 1 },
				assistantMessage([{ type: "text", text: "finished" }], { stopReason: "stop" }),
				user([{ type: "text", text: "look" }, img("aW1hZ2U=")]),
				assistantMessage([{ type: "text", text: "seen" }], { stopReason: "stop" }),
				user(`new task ${"n".repeat(146_000)}`),
			],
		],
		[
			"a developer restriction before a continue directive",
			[
				user("task"),
				{ role: "developer", content: constraint, timestamp: 0 },
				assistantMessage([{ type: "toolCall", id: "a", name: "read", arguments: {} }]),
				toolResultMessage("a", big),
				assistantMessage([{ type: "text", text: "short reply" }], { stopReason: "stop" }),
				{ role: "developer", content: "Continue.", synthetic: true, timestamp: 0 },
			],
		],
	])("keeps every user and developer message, or rejects, for %s", (_shape, history) => {
		let sent: string[];
		try {
			sent = texts(replayPrompt(history));
		} catch (error) {
			expect(String(error)).toMatch(/required context.*prompt was not sent/);
			return;
		}
		for (const message of history) {
			if (message.role !== "user" && message.role !== "developer") continue;
			for (const part of typeof message.content === "string" ? [message.content] : message.content) {
				if (typeof part === "string") expect(sent).toContain(part);
				else if (part.type === "text") expect(sent).toContain(part.text);
			}
		}
	});

	it("does not send a result without its call inside a backfilled tool group", () => {
		const sent = texts(
			replayPrompt([
				user("original task"),
				assistantMessage([{ type: "toolCall", id: "a", name: "read", arguments: {} }]),
				toolResultMessage("orphan", "ORPHAN"),
				toolResultMessage("a", "OK"),
				assistantMessage([{ type: "text", text: "old".repeat(50_000) }], { stopReason: "stop" }),
				user("intermediate"),
				assistantMessage([{ type: "text", text: "done" }], { stopReason: "stop" }),
				user("latest"),
			]),
		);
		expect(sent).toContain("OK");
		expect(sent).not.toContain("ORPHAN");
	});

	it("drops old background job results, oldest first, but keeps other agent notices", () => {
		const notice = (index: number): Message => ({
			role: "developer",
			content: `<system-notice> job ${index} finished ${"n".repeat(6_000)}`,
			attribution: "agent",
			jobResult: true,
			timestamp: 0,
		});
		const blocks = replayPrompt([
			user("original task"),
			{ role: "developer", content: "<system-reminder> plan mode is read-only", attribution: "agent", timestamp: 0 },
			...Array.from({ length: 30 }, (_, index) => notice(index)),
			assistantMessage([{ type: "text", text: "progress so far" }], { stopReason: "stop" }),
			user("latest request"),
		]);
		const sent = texts(blocks).join("\n");
		expect(sent).toContain("original task");
		expect(sent).toContain("plan mode is read-only");
		expect(sent).toContain("progress so far");
		expect(sent).toContain("job 29 finished");
		expect(sent).not.toContain("job 0 finished");
		expect(texts(blocks).at(-1)).toBe("latest request");
		expect(bytes(blocks)).toBeLessThanOrEqual(LIMIT);
	});

	it("pairs a Codex composite tool result with its call", () => {
		const blocks = replayPrompt([
			user("original task"),
			assistantMessage([{ type: "text", text: "a".repeat(160_000) }], { stopReason: "stop" }),
			user("search"),
			assistantMessage([{ type: "toolCall", id: "call_ABC", name: "search", arguments: {} }], {
				api: "openai-codex-responses",
			}),
			toolResultMessage("call_ABC|fc_XYZ", "205 tools found"),
		]);
		const sent = texts(blocks).join("\n");
		expect(sent).toContain('<tool_call id="call_ABC"');
		expect(sent).toContain("205 tools found");
	});

	it("prefers an exact tool call id over a Codex component match", () => {
		const sent = texts(
			replayPrompt([
				user("original task"),
				assistantMessage([{ type: "text", text: "a".repeat(160_000) }], { stopReason: "stop" }),
				user("search"),
				assistantMessage([{ type: "toolCall", id: "call_A|fc_R", name: "search", arguments: {} }], {
					api: "openai-codex-responses",
				}),
				assistantMessage([{ type: "toolCall", id: "call_A", name: "read", arguments: {} }]),
				toolResultMessage("call_A|fc_R", "search result"),
			]),
		).join("\n");
		expect(sent).toContain('<tool_call id="call_A|fc_R" name="search">');
		expect(sent).toContain("search result");
	});

	it("pairs each result only with calls made before it", () => {
		const sent = texts(
			replayPrompt([
				user("original task"),
				assistantMessage([{ type: "toolCall", id: "call_A", name: "read", arguments: {} }]),
				toolResultMessage("call_A|fc_missing", "orphan output"),
				assistantMessage([{ type: "text", text: "a".repeat(160_000) }], { stopReason: "stop" }),
				assistantMessage([{ type: "toolCall", id: "call_A|fc_B", name: "read", arguments: {} }], {
					api: "openai-codex-responses",
				}),
				toolResultMessage("call_A|fc_B", "latest result"),
			]),
		).join("\n");
		expect(sent).toContain("latest result");
		expect(sent).not.toContain("orphan output");
	});

	it("skips a historical tool call without an id", () => {
		const malformed = assistantMessage([{ type: "toolCall", id: "", name: "read", arguments: {} }]);
		Reflect.deleteProperty(malformed.content[0]!, "id");
		expect(() =>
			replayPrompt([
				user("original task"),
				malformed,
				assistantMessage([{ type: "text", text: "a".repeat(160_000) }], { stopReason: "stop" }),
				assistantMessage([{ type: "toolCall", id: "call_B", name: "read", arguments: {} }]),
				toolResultMessage("call_B", "valid result"),
			]),
		).not.toThrow();
	});

	it("skips a historical tool result without a string id", () => {
		const malformed = toolResultMessage("", "malformed");
		Reflect.deleteProperty(malformed, "toolCallId");
		const sent = texts(
			replayPrompt([
				user("original task"),
				malformed,
				assistantMessage([{ type: "text", text: "a".repeat(160_000) }], { stopReason: "stop" }),
				assistantMessage([{ type: "toolCall", id: "call_B", name: "read", arguments: {} }]),
				toolResultMessage("call_B", "valid result"),
			]),
		);
		expect(sent).toContain("valid result");
	});

	it("keeps a job result's image carrier and anything attached to it when its caption is dropped", () => {
		const preview = img("cHJldmlldw==");
		const systemFrame = img("c3lzdGVtLWZyYW1l");
		const blocks = replayPrompt([
			{
				role: "developer",
				content: [{ type: "text", text: `job-37 rendered a preview ${"c".repeat(20_000)}` }],
				attribution: "agent",
				jobResult: true,
				timestamp: 0,
			},
			user([{ type: "text", text: "Images attached to async-result." }, systemFrame, preview]),
			assistantMessage([{ type: "text", text: "a".repeat(135_000) }], { stopReason: "stop" }),
			user("latest request"),
		]);
		expect(blocks).toContainEqual(systemFrame);
		expect(blocks).toContainEqual(preview);
		expect(texts(blocks).some(text => text.startsWith("job-37 rendered a preview"))).toBe(false);
		expect(bytes(blocks)).toBeLessThanOrEqual(LIMIT);
	});

	it("treats an empty developer card as new input after a finished answer", () => {
		expect(() =>
			replayPrompt([
				user("task"),
				assistantMessage([{ type: "text", text: "a".repeat(150_000) }], { stopReason: "stop" }),
				{ role: "developer", content: [], timestamp: 0 },
			]),
		).toThrow(/required context.*prompt was not sent/);
	});

	it("sends input that fits on its own when no history is required", () => {
		const input = "u".repeat(149_990);
		const blocks = replayPrompt([
			assistantMessage([{ type: "toolCall", id: "c", name: "read", arguments: {} }], { stopReason: "aborted" }),
			toolResultMessage("c", "r".repeat(160_000)),
			user(input),
		]);
		expect(blocks).toEqual([{ type: "text", text: input }]);
	});

	it("keeps the newer of two interleaved tool calls that fit on their own", () => {
		const sent = texts(
			replayPrompt([
				user("task"),
				assistantMessage([{ type: "toolCall", id: "slow", name: "read", arguments: {} }]),
				assistantMessage([{ type: "text", text: "I will also check the other file." }], { stopReason: "stop" }),
				assistantMessage([{ type: "toolCall", id: "fast", name: "read", arguments: {} }]),
				toolResultMessage("slow", `SLOW ${"s".repeat(79_000)}`),
				toolResultMessage("fast", `FAST ${"f".repeat(79_000)}`),
				user("what did fast find?"),
			]),
		).join("\n");
		expect(sent).toContain("FAST ");
		expect(sent).not.toContain("SLOW ");
	});

	it.each(["error", "aborted"] as const)(
		"does not require a %s tool call before an independent request",
		stopReason => {
			const blocks = replayPrompt([
				user("original task"),
				assistantMessage([{ type: "text", text: "done" }], { stopReason: "stop" }),
				user("old task ".repeat(700)),
				assistantMessage(
					[{ type: "toolCall", id: "failed", name: "write", arguments: { body: "b".repeat(146_000) } }],
					{
						stopReason,
					},
				),
				toolResultMessage("failed", "Tool call was not executed"),
				user("New independent task"),
			]);
			expect(texts(blocks).at(-1)).toBe("New independent task");
			expect(bytes(blocks)).toBeLessThanOrEqual(LIMIT);
		},
	);

	it("resumes the running turn when a mid-turn transcript ends in a tool result", () => {
		const blocks = replayPrompt(turn().slice(0, 3));
		const last = blocks.at(-1);

		expect(blocks).toContainEqual({ type: "text", text: "check foo" });
		expect(blocks.at(-2)).toEqual({ type: "text", text: "</conversation-checkpoint>" });
		expect(last?.type === "text" && last.text).toContain("latest user request in the checkpoint");
	});

	it("sends trailing input after the checkpoint without a resume instruction", () => {
		const blocks = replayPrompt([...turn(), user("commit and push the changes")]);

		expect(blocks.at(-2)).toEqual({ type: "text", text: "</conversation-checkpoint>" });
		expect(blocks.at(-1)).toEqual({ type: "text", text: "commit and push the changes" });
	});
});
