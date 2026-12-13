import { describe, expect, it } from "bun:test";
import {
	ledgerEntries,
	planTurn,
	replayPrompt,
	toolResultDelivery,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import type { ImageContent, Message, UserContentBlock, UserMessage } from "@oh-my-pi/pi-ai/types";
import { NON_AUDIO_PLACEHOLDER } from "@oh-my-pi/pi-ai/providers/vision-guard";
import type { ContentBlock } from "@oh-my-pi/pi-utils/acp";
import { assistantMessage, toolResultMessage } from "./helpers/uai2";

function user(content: UserMessage["content"]): UserMessage {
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
	it("reuses a recovered conversation when pruning a result the replay already omitted", () => {
		const messages = turn();
		const result = toolResultMessage("agy_1", "x".repeat(160_000));
		messages[2] = result;
		const omitted = new Set<number>();
		const first = replayPrompt([...messages, user("fix it")], index => omitted.add(index));
		expect(first.some(block => block.type === "text" && block.text.includes("agy_1"))).toBe(false);
		const recovered = [...messages, user("fix it"), assistantMessage([{ type: "text", text: "fixed" }])];
		const ledger = { entries: ledgerEntries(recovered), omitted };
		recovered[2] = { ...result, content: [{ type: "text", text: "[Output pruned]" }], prunedAt: 1 };
		const followUp = user("Run the tests");
		expect(planTurn([...recovered, followUp], ledger)).toMatchObject({ kind: "resume", input: [followUp] });
	});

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

	it.each<[string, UserContentBlock[]]>([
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
	const oldRead = (text: string, id = "old"): Message[] => [
		assistantMessage([{ type: "toolCall", id, name: "read", arguments: { path: id } }]),
		toolResultMessage(id, text),
	];
	const turns = (count: number, outputBytes: number): Message[] =>
		Array.from({ length: count }, (_, index) => [
			user(`question ${index}`),
			...oldRead(`output ${index} `.padEnd(outputBytes, "a"), `file-${index}`),
			assistantMessage([{ type: "text", text: `answer ${index}` }], { stopReason: "stop" }),
		]).flat();
	const summary = (text: string): UserMessage => ({
		...user(text),
		attribution: "agent",
		historyRewriteAt: 1,
	});

	it("keeps every visible reply while dropping the oldest tool exchanges first", () => {
		const history = turns(20, 20_000);
		const blocks = replayPrompt([...history, user("latest request")]);
		const sent = texts(blocks);
		expect(bytes(blocks)).toBeLessThanOrEqual(LIMIT);
		expect(sent.filter(text => text.startsWith("answer "))).toEqual(
			Array.from({ length: 20 }, (_, i) => `answer ${i}`),
		);
		expect(sent.some(text => text.startsWith("output 19 "))).toBe(true);
		expect(sent.some(text => text.startsWith("output 0 "))).toBe(false);
		const keptResults = sent.filter(text => text.startsWith("output ")).length;
		expect(omittedCount(blocks)).toBe(2 * (20 - keptResults));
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
		expect(sent).toContain("answer 19");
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
			...oldRead("o".repeat(160_000)),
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
			...oldRead("o".repeat(160_000)),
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
	});

	it("preserves literal omission markup in the user's task", () => {
		const literal = '<omitted-history messages="0">literal user text</omitted-history>';
		const blocks = replayPrompt([
			user(literal),
			...oldRead("o".repeat(160_000)),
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
		expect(() => replayPrompt([user(`${atLimit}a`)])).toThrow(/input is 150001 bytes.*prompt was not sent/);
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
		expect(sent).toContain("answer 19");
		expect(bytes(blocks)).toBeLessThanOrEqual(LIMIT);
	});

	it("pairs reused tool call ids with their nearest earlier call", () => {
		const blocks = replayPrompt([
			user("original task"),
			assistantMessage([{ type: "toolCall", id: "reused", name: "read", arguments: { turn: 1 } }]),
			toolResultMessage("reused", "first result"),
			...oldRead("o".repeat(160_000)),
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
			...oldRead("o".repeat(160_000)),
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
			...oldRead("o".repeat(160_000)),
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

	it("refuses to resume without the unfinished reply or its task", () => {
		const paused = assistantMessage([{ type: "text", text: "Step 7 is done.".padEnd(146_000, "p") }], {
			stopReason: "stop",
			stopDetails: { type: "pause_turn" },
		});
		expect(() => replayPrompt([user("current task ".repeat(500)), paused])).toThrow(
			/required context.*prompt was not sent/,
		);
	});

	it("retains a visible decision without budgeting a hidden reasoning trace as the answer", () => {
		const reply = assistantMessage(
			[
				{ type: "thinking", thinking: "h".repeat(150_000) },
				{ type: "text", text: "Use backend ALPHA." },
			],
			{ stopReason: "stop" },
		);
		const blocks = replayPrompt([user("Choose a backend."), reply, user("Use it.")]);
		expect(texts(blocks)).toContain("Use backend ALPHA.");
		expect(texts(blocks).at(-1)).toBe("Use it.");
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
		const sent = texts(replayPrompt(history));
		expect(sent).toContain("current task ".repeat(500));
		expect(sent).toContain("Also run the tests");
		expect(sent).toContain("short reply");
		expect(sent.at(-1)).toBe("Continue.");
	});

	const constraint = "constraint ".repeat(550);
	const big = "r".repeat(146_000);
	const read = assistantMessage([{ type: "toolCall", id: "a", name: "read", arguments: {} }]);
	const result = toolResultMessage("a", big);
	const done = assistantMessage([{ type: "text", text: "done" }], { stopReason: "stop" });
	const resume: Message = { role: "developer", content: "Continue.", synthetic: true, timestamp: 0 };

	it.each<[string, Message[]]>([
		[
			"a steer at the compaction cut",
			[summary(constraint), { ...user("Also run the tests"), steering: true }, read, result],
		],
		["a branch summary after a tool result", [user("task"), read, result, summary(constraint), resume]],
		["a steer during resampling", [user("first"), done, user(constraint), done, { ...user(big), steering: true }]],
		["an assignment after frame retraction", [summary(constraint), done, user([img("aW1hZ2U=")]), done, user(big)]],
	])("rejects instead of dropping required input for %s", (_shape, history) => {
		expect(() => replayPrompt(history)).toThrow(/required context.*prompt was not sent/);
	});

	it("keeps prior developer restrictions and user input through a shell command and manual continue", () => {
		const sent = texts(
			replayPrompt([
				user("task"),
				{ role: "developer", content: constraint, timestamp: 0 },
				read,
				result,
				done,
				{ ...user("Ran `npm test`"), attribution: "user" },
				resume,
			]),
		);
		expect(sent).toContain(constraint);
		expect(sent).toContain("Ran `npm test`");
		expect(sent).not.toContain(big);
		expect(sent.at(-1)).toBe("Continue.");
	});

	it("never sends an approval stripped of its options, even across another reply and read", () => {
		const proposal = assistantMessage([{ type: "text", text: "A is cloud. B is offline.".padEnd(6000, " ") }]);
		expect(() =>
			replayPrompt([user("Choose storage."), proposal, user("B, please."), done, user("Continue."), read, result]),
		).toThrow(/required context.*prompt was not sent/);
	});

	it("keeps visible text even when a completed tool exchange in the same reply cannot fit", () => {
		const explanation = "B keeps data offline.";
		const mixed = assistantMessage([{ type: "text", text: explanation }, ...read.content]);
		const sent = texts(
			replayPrompt([user("Compare both."), mixed, toolResultMessage("a", "x".repeat(LIMIT)), done, user("Use B.")]),
		);
		expect(sent).toContain(explanation);
		expect(sent.at(-1)).toBe("Use B.");
		expect(sent.some(text => text.includes('id="a"'))).toBe(false);
	});

	it("refuses to discard a tool denial with no separate approval metadata", () => {
		const write = assistantMessage([
			{ type: "toolCall", id: "blocked", name: "write", arguments: { body: constraint } },
		]);
		const denial = toolResultMessage("blocked", "Tool call denied by user: write", {
			toolName: "write",
			isError: true,
			details: {},
		});
		expect(() => replayPrompt([user("Review the patch."), write, denial, read, result])).toThrow(
			/required context.*prompt was not sent/,
		);
	});

	it("keeps both active samples ahead of a background receipt", () => {
		const first = "First sample".padEnd(74_000, "a");
		const second = "Second sample".padEnd(74_000, "b");
		const lint: Message = { role: "developer", jobResult: true, content: "lint".repeat(3000), timestamp: 0 };
		const sent = texts(
			replayPrompt([
				user("Compare both one-shot readings."),
				read,
				toolResultMessage("a", first),
				lint,
				assistantMessage([{ type: "toolCall", name: "read", id: "b", arguments: {} }]),
				toolResultMessage("b", second),
			]),
		);
		expect(sent).toContain(first);
		expect(sent).toContain(second);
		expect(sent).not.toContain(lint.content);
	});

	it("preserves a settings refusal ahead of unrelated reads", () => {
		const call = assistantMessage([
			{ type: "toolCall", id: "cfg", name: "write", arguments: { path: "cfg://advisor/enabled" } },
			{ type: "toolCall", id: "spec", name: "read", arguments: {} },
		]);
		const denial = toolResultMessage("cfg", "User declined. Never retry.", {
			toolName: "write",
			details: { cfg: { outcome: "declined" } },
		});
		const sent = texts(
			replayPrompt([
				user("Configure the advisor."),
				call,
				denial,
				toolResultMessage("spec", constraint),
				read,
				result,
			]),
		);
		expect(sent).toContain("User declined. Never retry.");
		expect(sent.some(text => text.includes("cfg://advisor/enabled"))).toBe(true);
		expect(sent).toContain(big);
		expect(sent).not.toContain(constraint);
	});

	it("retains the definition of a chat choice across a later progress reply", () => {
		const options = "A means SQLite. B means Postgres.".padEnd(6000, " ");
		const sent = texts(
			replayPrompt([
				user("Give me two options"),
				assistantMessage([{ type: "text", text: options }], { stopReason: "stop" }),
				user("B, please."),
				read,
				result,
				done,
				user("Use my choice."),
			]),
		);
		expect(sent).toContain(options);
		expect(sent).toContain("B, please.");
		expect(sent).not.toContain(big);
	});

	it.each(["stop", "toolUse"] as const)("labels a pending read under %s without claiming it completed", stopReason => {
		const pending = assistantMessage(
			[
				{ type: "text", text: "Checking settings." },
				{ type: "toolCall", name: "read", id: "current", arguments: { path: "settings/invoices.toml" } },
			],
			{ stopReason },
		);
		const sent = texts(replayPrompt([...turns(1, 160_000), user("Check settings"), pending, user("Which file?")]));
		expect(sent).toContain("Checking settings.");
		expect(sent.some(text => text.startsWith("<pending_tool_call ") && text.includes("settings/invoices.toml"))).toBe(
			true,
		);
		expect(sent.some(text => text.startsWith("<tool_call ") || text.startsWith("<tool_result "))).toBe(false);
	});

	it("keeps the explanation behind a side question when the pending arguments cannot fit", () => {
		const explanation = "I am checking the release notes.";
		const pending = assistantMessage([
			{ type: "text", text: explanation },
			{ type: "toolCall", id: "pending", name: "read", arguments: { path: big } },
		]);
		const question = "Why did you choose that file?";
		const blocks = replayPrompt([user(constraint), pending, user(question)]);
		const sent = texts(blocks);
		expect(sent).toContain(constraint);
		expect(sent).toContain(explanation);
		expect(sent.some(text => text.includes("pending") || text.includes(big))).toBe(false);
		expect(sent.at(-1)).toBe(question);
		expect(bytes(blocks)).toBeLessThanOrEqual(LIMIT);
	});

	it("preserves the question and human answer ahead of newer optional work", () => {
		const ask = assistantMessage([
			{ type: "toolCall", name: "ask", id: "choice", arguments: { html: "Which files?" } },
		]);
		const answer = toolResultMessage("choice", constraint, { toolName: "ask" });
		const sent = texts(replayPrompt([user("task"), ask, answer, read, result, done, user("next")]));
		expect(sent.some(text => text.includes("Which files?"))).toBe(true);
		expect(sent).toContain(constraint);
		expect(sent).not.toContain(big);
		expect(sent.at(-1)).toBe("next");
	});

	it("retains an answer that arrived after a handoff removed the call, without inventing a call", () => {
		const sent = texts(
			replayPrompt([
				summary("Continue the release checks."),
				toolResultMessage("previous", "Keep the deployment local.", { toolName: "ask" }),
				...oldRead("output".repeat(26_000)),
				done,
				user("Proceed."),
			]),
		);
		expect(sent).toContain("Keep the deployment local.");
		expect(sent.some(text => text.startsWith("<tool_result") || text.startsWith("<tool_call"))).toBe(false);
	});

	it("retains the question a user answered even when their tool result uses a composite ID", () => {
		const exchange = assistantMessage(
			[
				{ type: "toolCall", id: "decision", name: "ask", arguments: { html: "Which backend?" } },
				{ type: "toolCall", id: "description", name: "read", arguments: {} },
			],
			{ api: "openai-responses" },
		);
		const sent = texts(
			replayPrompt([
				user("Choose the backend"),
				exchange,
				toolResultMessage("decision|fc_answer", "Only SQLite.", { toolName: "ask" }),
				toolResultMessage("description", constraint),
				read,
				result,
				done,
				user("Continue."),
			]),
		);
		expect(sent).toContain("Only SQLite.");
		expect(sent).toContain(constraint);
		expect(sent).not.toContain(big);
		expect(sent.some(text => text.includes("Which backend?"))).toBe(true);
	});

	it("drops older queued output rather than rejecting a short trailing request", () => {
		const receipt: Message = { role: "developer", content: "old job".repeat(22_000), jobResult: true, timestamp: 0 };
		const blocks = replayPrompt([user("run the job"), done, receipt, user("Explain what CI means.")]);
		expect(texts(blocks).at(-1)).toBe("Explain what CI means.");
		expect(omittedCount(blocks)).toBe(1);
		expect(bytes(blocks)).toBeLessThanOrEqual(LIMIT);
	});

	it("keeps the same media fallback and order in history and new input", () => {
		const preview = img("cHJldmlldw==");
		const input = user([
			{ type: "audio", data: "YQ==", mimeType: "audio/wav" },
			{ type: "video", videoId: "vid_1", sourcePath: "/example", mimeType: "video/mp4", preview },
		]);
		const blocks = replayPrompt([input, ...turns(2, 80_000), input]);
		const media = blocks.filter(
			block => block.type === "image" || (block.type === "text" && block.text === NON_AUDIO_PLACEHOLDER),
		);
		const audio = { type: "text" as const, text: NON_AUDIO_PLACEHOLDER };
		expect(media).toEqual([audio, preview, audio, preview]);
		expect(bytes(blocks)).toBeLessThanOrEqual(LIMIT);
	});

	it("does not send a result without its call inside a backfilled tool group", () => {
		const sent = texts(
			replayPrompt([
				user("original task"),
				assistantMessage([{ type: "toolCall", id: "a", name: "read", arguments: {} }]),
				toolResultMessage("orphan", "ORPHAN"),
				toolResultMessage("a", "OK"),
				...oldRead("old".repeat(50_000)),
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
			...oldRead("a".repeat(160_000)),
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
				...oldRead("a".repeat(160_000)),
				user("search"),
				assistantMessage([{ type: "toolCall", id: "call_A|fc_R", name: "search", arguments: {} }], {
					api: "openai-codex-responses",
				}),
				assistantMessage([{ type: "toolCall", id: "call_A|fc_other", name: "read", arguments: {} }], {
					api: "openai-responses",
				}),
				toolResultMessage("call_A|fc_R", "search result"),
			]),
		).join("\n");
		expect(sent).toContain('<tool_call id="call_A|fc_R" name="search">');
		expect(sent).toContain("search result");
		expect(sent).not.toContain("fc_other");
	});

	it("pairs each result only with calls made before it", () => {
		const sent = texts(
			replayPrompt([
				user("original task"),
				assistantMessage([{ type: "toolCall", id: "call_A", name: "read", arguments: {} }]),
				toolResultMessage("call_A|fc_missing", "orphan output"),
				...oldRead("a".repeat(160_000)),
				assistantMessage([{ type: "toolCall", id: "call_A|fc_B", name: "read", arguments: {} }], {
					api: "openai-codex-responses",
				}),
				toolResultMessage("call_A|fc_B", "latest result"),
			]),
		).join("\n");
		expect(sent).toContain("latest result");
		expect(sent).not.toContain("orphan output");
	});

	it("excludes malformed calls and orphan results without losing a valid sibling", () => {
		const batch = assistantMessage([
			{ type: "toolCall", id: "", name: "malformed", arguments: {} },
			{ type: "toolCall", id: "call_B", name: "read", arguments: {} },
		]);
		Reflect.deleteProperty(batch.content[0]!, "id");
		const orphan = toolResultMessage("", "orphan result");
		Reflect.deleteProperty(orphan, "toolCallId");
		const sent = texts(
			replayPrompt([...turns(1, 160_000), batch, orphan, toolResultMessage("call_B", "valid result")]),
		);
		expect(sent.filter(text => text.startsWith("<tool_call "))).toEqual([
			'<tool_call id="call_B" name="read">{}</tool_call>',
		]);
		expect(sent).toContain("valid result");
		expect(sent).not.toContain("orphan result");
	});

	it("does not let a job receipt separate an approval from the proposal it refers to", () => {
		const proposal = assistantMessage([{ type: "text", text: "B keeps the old interface.".padEnd(6_000, "x") }], {
			stopReason: "stop",
		});
		const receipt: Message = { role: "developer", jobResult: true, content: "lint succeeded", timestamp: 0 };
		expect(() =>
			replayPrompt([user("Offer two options"), proposal, receipt, user("Implement B"), read, result]),
		).toThrow(/required context.*prompt was not sent/);
	});

	it.each([
		["native", "toolUse"],
		["native", "stop"],
		["single reply", "toolUse"],
		["single reply", "stop"],
	] as const)(
		"identifies the pending file without relabelling a completed sibling in a %s batch under %s",
		(shape, stopReason) => {
			const first = { type: "toolCall" as const, name: "read", id: "one", arguments: { path: "finished.txt" } };
			const second = { ...first, id: "two", arguments: { path: "important-config.json" } };
			const completed = toolResultMessage(first.id, "CI passed");
			const step = (call: typeof first) =>
				assistantMessage([call], {
					api: "antigravity-acp",
					stopReason,
					providerPayload: {
						type: "antigravityCli",
						conversationId: "session",
						digest: call.id,
						toolBatch: first.id,
					},
				});
			const batch =
				shape === "native"
					? [step(first), completed, step(second)]
					: [assistantMessage([first, second], { stopReason }), completed];
			const sent = texts(
				replayPrompt([
					user("Inspect"),
					...oldRead("x".repeat(160_000)),
					...batch,
					user("Which file is being read?"),
				]),
			);
			expect(sent).toContain("CI passed");
			expect(sent.some(s => s.startsWith('<tool_call id="one"') && s.includes("finished.txt"))).toBe(true);
			expect(sent.filter(s => s.startsWith("<pending_tool_call "))).toEqual([
				expect.stringContaining("important-config.json"),
			]);
			expect(sent.some(s => s.startsWith('<tool_call id="two"') || s.startsWith('<tool_result id="two"'))).toBe(
				false,
			);
		},
	);

	it.each(["aborted", "error", "length"] as const)(
		"does not describe an unanswered call as pending after the reply ended with %s",
		stopReason => {
			const batch = assistantMessage(
				[
					{ type: "toolCall", id: "one", name: "read", arguments: {} },
					{ type: "toolCall", id: "two", name: "read", arguments: { path: "never-started.txt" } },
				],
				{ stopReason },
			);
			const sent = texts(
				replayPrompt([
					user("Inspect."),
					...oldRead("x".repeat(160_000)),
					batch,
					toolResultMessage("one", "CI passed"),
					user("Status?"),
				]),
			);
			expect(sent).toContain("CI passed");
			expect(sent.some(text => text.includes("never-started.txt"))).toBe(false);
		},
	);

	it("ignores a pending sibling's large arguments without dropping the completed result", () => {
		const batch = assistantMessage([
			{ type: "toolCall", id: "one", name: "read", arguments: {} },
			{ type: "toolCall", id: "two", name: "write", arguments: { data: "x".repeat(LIMIT) } },
		]);
		const sent = texts(
			replayPrompt([
				user("Inspect the build."),
				batch,
				toolResultMessage("one", "CI passed"),
				user("What happened?"),
			]),
		);
		expect(sent).toContain("CI passed");
		expect(sent.some(text => text.startsWith('<tool_call id="one"'))).toBe(true);
		expect(sent.some(text => text.includes('id="two"'))).toBe(false);
	});

	it("retains a form submission without insisting on an unrelated historical sibling", () => {
		const batch = assistantMessage([
			{ type: "toolCall", name: "ask", id: "limits", arguments: { html: "What limits?" } },
			{ type: "toolCall", name: "read", id: "logs", arguments: {} },
		]);
		const sent = texts(
			replayPrompt([
				user("Inspect"),
				batch,
				toolResultMessage("limits", "No network", { toolName: "ask" }),
				toolResultMessage("logs", "x".repeat(LIMIT)),
				done,
				user("Proceed"),
			]),
		);
		expect(sent).toContain("No network");
		expect(sent.some(text => text.includes("What limits?"))).toBe(true);
		expect(sent.some(text => text.includes('id="logs"'))).toBe(false);
	});

	it.each([{ answers: [] }, { __synthetic: true, executed: false, source: "assistant_stop_length" }])(
		"does not mistake an unanswered form for a human decision (%j)",
		details => {
			const malformed = assistantMessage([
				{ type: "toolCall", id: "form", name: "ask", arguments: { html: constraint } },
			]);
			const sent = texts(
				replayPrompt([
					user("Inspect"),
					malformed,
					toolResultMessage("form", "No named controls", { toolName: "ask", details }),
					done,
					user("Skip the form"),
					read,
					result,
				]),
			);
			expect(sent).toContain(big);
			expect(sent).not.toContain("No named controls");
		},
	);

	it("does not charge for a missing message when dropping only hidden reasoning", () => {
		const plain = [user("x"), done, user("more"), done, user("next")];
		const room = LIMIT - bytes(replayPrompt(plain));
		plain[0] = user("x".repeat(1 + room));
		const visible = replayPrompt(plain);
		const thought = assistantMessage([{ type: "thinking", thinking: "h".repeat(1000) }, ...done.content]);
		expect(replayPrompt([plain[0]!, thought, ...plain.slice(2)])).toEqual(visible);
	});

	it("keeps parallel reads together across an intervening job preview", () => {
		const step = (id: string) =>
			assistantMessage([{ type: "toolCall", id, name: "read", arguments: {} }], {
				api: "antigravity-acp",
				providerPayload: { type: "antigravityCli", conversationId: "same", digest: id, toolBatch: "left" },
			});
		const preview = { ...user([img("aW1hZ2U=")]), attribution: "agent" as const };
		expect(() =>
			replayPrompt([
				user("Compare both reports."),
				step("left"),
				toolResultMessage("left", constraint),
				preview,
				step("right"),
				toolResultMessage("right", big),
			]),
		).toThrow(/required context.*prompt was not sent/);
	});

	it("keeps a parked tool result ahead of a background job even without new user input", () => {
		const prefix = toolResultDelivery(result).prompt;
		const receipt: Message = { role: "developer", jobResult: true, content: constraint, timestamp: 0 };
		const blocks = replayPrompt([receipt], undefined, prefix);
		expect(texts(blocks)).toContain(big);
		expect(texts(blocks)).not.toContain(constraint);
		expect(bytes(blocks)).toBeLessThanOrEqual(LIMIT);
	});

	it("does not turn a legacy conversation ID into a single oversized batch", () => {
		const step = (id: string) =>
			assistantMessage([{ type: "toolCall", name: "read", id, arguments: {} }], {
				api: "antigravity-acp",
				providerPayload: { type: "antigravityCli", conversationId: "same", digest: id },
			});
		const blocks = replayPrompt([
			user("Review the latest report."),
			step("x"),
			toolResultMessage("x", constraint),
			step("y"),
			toolResultMessage("y", big),
		]);
		const sent = texts(blocks);
		expect(sent).toContain(big);
		expect(sent.some(text => text.startsWith('<tool_call id="y"'))).toBe(true);
		expect(sent).not.toContain(constraint);
		expect(omittedCount(blocks)).toBe(2);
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
