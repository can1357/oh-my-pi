import { describe, expect, test } from "bun:test";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import { ToolCallLoopGuard } from "@oh-my-pi/pi-ai/utils/tool-call-loop-guard";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { assistantMessage, toolResultMessage } from "./helpers/uai2";

interface CallSpec {
	name: string;
	args?: Record<string, unknown>;
	/** Result text; omitted → no tool result recorded. */
	result?: string;
	isError?: boolean;
	useless?: boolean;
}

let nextId = 0;

/** One assistant turn issuing `calls` (optionally after `text`), with their results. */
function turn(calls: CallSpec[], text?: string) {
	const toolCalls: ToolCall[] = calls.map(({ name, args = {} }) => ({
		type: "toolCall",
		id: `tc_${nextId++}`,
		name,
		arguments: args,
	}));
	const message = assistantMessage([...(text ? [{ type: "text" as const, text }] : []), ...toolCalls], {
		api: "openai-responses",
		provider: "openai",
		model: "test-model",
	});
	const toolResults = calls.flatMap(({ name, result, isError = false, useless }, index) =>
		result === undefined
			? []
			: [
					toolResultMessage(toolCalls[index]!.id, result, {
						toolName: name,
						isError,
						...(useless === undefined ? {} : { useless }),
					}),
				],
	);
	return { message, toolResults };
}

const bash = (command: string, result?: string): CallSpec => ({ name: "bash", args: { command }, result });
const guardOf = (threshold: number, exemptTools: string[] = []) => new ToolCallLoopGuard({ threshold, exemptTools });

describe("ToolCallLoopGuard", () => {
	test("detects the fifth consecutive identical tool call", () => {
		const guard = guardOf(5, ["job", "irc"]);
		const call = { name: "bash", args: { command: "pytest -q", timeout: 120 }, result: "1263 passed, 4 skipped" };
		const detections = Array.from({ length: 5 }, () => guard.recordTurn(turn([call])));
		expect(detections.slice(0, 4)).toEqual([null, null, null, null]);
		expect(detections[4]).toEqual({
			kind: "repeated_tool_call",
			toolName: "bash",
			count: 5,
			resultSummary: "1263 passed, 4 skipped",
			argumentsSummary: '{"command":"pytest -q","timeout":120}',
		});
	});

	test("detects incrementing echo suffixes when assistant text repeats", () => {
		const guard = guardOf(5);
		const detections = Array.from({ length: 5 }, (_, i) =>
			guard.recordTurn(turn([bash(`echo merge-live-${i}`)], "Merging the next live revision.")),
		);
		expect(detections.slice(0, 4)).toEqual([null, null, null, null]);
		expect(detections[4]).toMatchObject({ toolName: "bash", count: 5 });
	});

	test.each([
		[
			"reads of distinct file paths",
			(i: number) => turn([{ name: "read", args: { path: `src/file-${i}.ts` } }], "Reading."),
		],
		[
			"grep pagination through skip",
			(i: number) => turn([{ name: "grep", args: { pattern: "todo", path: "src", skip: i * 100 } }], "Next page."),
		],
		[
			"a shell sweep over distinct test files",
			(i: number) => turn([bash(`bun test test/case-${i}.test.ts`)], "Next file."),
		],
		[
			"value drift when assistant text changes",
			(i: number) => turn([bash(`echo merge-live-${i}`)], `Iteration ${i}.`),
		],
	])("does not flag %s", (_, makeTurn) => {
		const guard = guardOf(5);
		for (let i = 0; i < 8; i++) expect(guard.recordTurn(makeTurn(i))).toBeNull();
	});

	test("resets value-drift counts after a turn without tool calls", () => {
		const guard = guardOf(3);
		const text = "Continue checking the merge status.";
		const drift = (i: number) => turn([bash(`echo merge-live-${i}`)], text);
		expect([drift(1), turn([], text), drift(2), drift(3)].map(t => guard.recordTurn(t))).toEqual([
			null,
			null,
			null,
			null,
		]);
		expect(guard.recordTurn(drift(4))).toMatchObject({ toolName: "bash", count: 3 });
	});

	test("canonicalizes argument key order and ignores harness intent fields", () => {
		const guard = guardOf(2);
		expect(guard.recordTurn(turn([{ name: "read", args: { path: "a.ts", [INTENT_FIELD]: "first" } }]))).toBeNull();
		expect(
			guard.recordTurn(turn([{ name: "read", args: { [INTENT_FIELD]: "second", path: "a.ts" } }])),
		).toMatchObject({
			toolName: "read",
			count: 2,
		});
	});

	test("resets the consecutive count on a different call", () => {
		const guard = guardOf(3);
		const turns = [
			turn([bash("pytest -q")]),
			turn([{ name: "read", args: { path: "src/index.ts" } }]),
			turn([bash("pytest -q")]),
		];
		expect(turns.map(t => guard.recordTurn(t))).toEqual([null, null, null]);
	});

	test("re-detects continued identical calls past the threshold (issue #12564)", () => {
		const guard = guardOf(2);
		const counts = Array.from({ length: 4 }, () => guard.recordTurn(turn([{ name: "todo" }]))?.count ?? null);
		expect(counts).toEqual([null, 2, 3, 4]);
	});

	test("ignores exempt polling tools", () => {
		const guard = guardOf(2, ["job"]);
		const poll = () => turn([{ name: "job", args: { poll: ["abc"] }, result: "running" }]);
		expect([poll(), poll()].map(t => guard.recordTurn(t))).toEqual([null, null]);
	});
});

describe("ToolCallLoopGuard multi-call turns", () => {
	const batchA = () => [bash("echo a"), { name: "read", args: { path: "a.ts" } }];

	test("counts consecutive identical multi-call batches toward the threshold", () => {
		const guard = guardOf(3);
		expect([batchA(), batchA()].map(calls => guard.recordTurn(turn(calls)))).toEqual([null, null]);
		expect(guard.recordTurn(turn(batchA()))).toMatchObject({ toolName: "bash", count: 3 });
	});

	test("resets on a turn with no tool calls", () => {
		const guard = guardOf(2);
		expect([turn(batchA()), turn([]), turn(batchA())].map(t => guard.recordTurn(t))).toEqual([null, null, null]);
	});

	// An exempt poll between identical turns hides the loop only when it was idle: its tool
	// flagged the result useless, nothing was injected, and it did not fail.
	test.each([
		{
			label: "an idle wait",
			between: () => turn([{ name: "wait", result: "Wait limit reached.", useless: true }]),
			idle: true,
		},
		{
			label: "a wait that returned something, even repeated text",
			between: () => turn([{ name: "wait", result: "A service finished.", useless: false }]),
			idle: false,
		},
		{
			label: "an idle wait with injected context",
			between: () => ({
				...turn([{ name: "wait", result: "Wait limit reached.", useless: true }]),
				injectedContext: true,
			}),
			idle: false,
		},
		{
			label: "a failed exempt call",
			between: () => turn([{ name: "grep", args: { pattern: "x" }, result: "Invalid regex.", isError: true }]),
			idle: false,
		},
		{
			label: "an idle aliased poll",
			between: () => turn([{ name: "dispatch", result: "Poll completed", useless: true }]),
			idle: true,
			alias: true,
		},
		{
			label: "a non-idle aliased poll",
			between: () => turn([{ name: "dispatch", result: "Poll completed", useless: false }]),
			idle: false,
			alias: true,
		},
	])("$label between identical turns: keeps counting = $idle", ({ between, idle, alias }) => {
		const guard = new ToolCallLoopGuard({
			threshold: 2,
			exemptTools: alias ? ["poll"] : ["wait", "grep"],
			exemptionAlias: alias ? call => (call.name === "dispatch" ? "poll" : undefined) : undefined,
		});
		const pytest = () => turn([bash("pytest")]);
		const counts = [pytest(), between(), pytest(), between(), pytest()].map(t => guard.recordTurn(t)?.count ?? null);
		expect(counts).toEqual(idle ? [null, null, 2, null, 3] : [null, null, null, null, null]);
	});

	test("counts a mixed batch and reports the first non-exempt call", () => {
		const guard = guardOf(2, ["read"]);
		const mixed = (results: boolean) => [
			{ name: "read", args: { path: "a.ts" }, result: results ? "file contents" : undefined },
			bash("echo a", results ? "command output" : undefined),
		];
		expect(guard.recordTurn(turn(mixed(false)))).toBeNull();
		expect(guard.recordTurn(turn(mixed(true)))).toEqual({
			kind: "repeated_tool_call",
			toolName: "bash",
			count: 2,
			resultSummary: "command output",
			argumentsSummary: '{"command":"echo a"}',
		});
	});

	test("reports the non-exempt call in a batch containing an exempt alias", () => {
		const guard = new ToolCallLoopGuard({
			threshold: 2,
			exemptTools: ["poll"],
			exemptionAlias: call => call.arguments.target as string,
		});
		const calls = [
			{ name: "dispatch", args: { target: "poll" } },
			{ name: "dispatch", args: { target: "edit" } },
		];
		expect(guard.recordTurn(turn(calls))).toBeNull();
		expect(guard.recordTurn(turn(calls))).toMatchObject({
			toolName: "dispatch",
			count: 2,
			argumentsSummary: '{"target":"edit"}',
		});
	});

	test("treats reordered parallel calls as the same batch", () => {
		const guard = guardOf(2);
		expect(guard.recordTurn(turn(batchA()))).toBeNull();
		expect(guard.recordTurn(turn(batchA().reverse()))).toMatchObject({ count: 2 });
	});

	test("does not count alternating distinct batches", () => {
		const guard = guardOf(2);
		const turns = [batchA(), [bash("echo b")], batchA(), [bash("echo b")]];
		expect(turns.map(calls => guard.recordTurn(turn(calls)))).toEqual([null, null, null, null]);
	});

	test("detects a cycle once two alternating batches have both repeated", () => {
		const guard = guardOf(2);
		expect(guard.recordTurnWithCycles(turn(batchA()))).toBeNull();
		expect(guard.recordTurnWithCycles(turn([bash("echo b")]))).toBeNull();
		expect(guard.recordTurnWithCycles(turn(batchA()))).toBeNull();
		expect(guard.recordTurnWithCycles(turn([bash("echo b")]))).toMatchObject({ kind: "tool_call_cycle", period: 2 });
	});
	test("keeps a single repeated fingerprint in the consecutive-call guard", () => {
		const guard = guardOf(2);
		expect(guard.recordTurnWithCycles(turn([bash("git status")]))).toBeNull();
		for (let count = 2; count <= 8; count++) {
			expect(guard.recordTurnWithCycles(turn([bash("git status")]))).toMatchObject({
				kind: "repeated_tool_call",
				count,
			});
		}
	});

	test("counts only full consecutive rotations after confirming a cycle", () => {
		const guard = guardOf(3);
		const rotations = ["a", "b", "c", "d"];
		const repeat = () => rotations.map(command => turn([bash(command)]));
		const broken = [turn([bash("a")]), turn([bash("x")])];
		const beforeThreshold = [...repeat(), ...repeat(), ...broken, ...repeat(), ...repeat(), ...repeat().slice(0, -1)];

		for (const t of beforeThreshold) expect(guard.recordTurnWithCycles(t)).toBeNull();
		expect(guard.recordTurnWithCycles(turn([bash("d")]))).toMatchObject({ kind: "tool_call_cycle", period: 4 });
	});

	test("finds an overlapping long cycle when a shorter candidate keeps breaking", () => {
		const guard = guardOf(5);
		const block = "0010010100101";
		const detections = `${block.repeat(6)}`
			.split("")
			.map(symbol => guard.recordTurnWithCycles(turn([bash(`echo ${symbol}`)])));

		expect(detections.slice(0, block.length * 5 - 1).every(detection => detection === null)).toBe(true);
		expect(detections).toContainEqual(expect.objectContaining({ kind: "tool_call_cycle", period: block.length }));
	});
	test("keeps a paused turn as a boundary for consecutive-call counts", () => {
		const guard = guardOf(2);
		const check = () => turn([bash("git status")]);
		const pause = turn([], "Checking the next step.");
		pause.message.stopReason = "stop";
		pause.message.stopDetails = { type: "pause_turn" };

		expect([check(), pause, check()].map(t => guard.recordTurnWithCycles(t))).toEqual([null, null, null]);
		expect(guard.recordTurnWithCycles(check())).toMatchObject({ kind: "repeated_tool_call", count: 2 });
	});

	test("clearing cycle history preserves consecutive-call counts", () => {
		const guard = guardOf(2);
		const check = () => turn([bash("git status")]);

		expect(guard.recordTurnWithCycles(check())).toBeNull();
		guard.resetCycles();
		expect(guard.recordTurnWithCycles(check())).toMatchObject({ kind: "repeated_tool_call", count: 2 });
	});
});

describe("ToolCallLoopGuard unresolved tool calls (issue #10876)", () => {
	/** Calls naming no tool, each answered `Tool <name> not found`. */
	function missTurn(name: string, args: Record<string, unknown> = {}) {
		const t = turn([{ name, args, result: `Tool ${name} not found`, isError: true }]);
		return { ...t, unresolvedToolCallIds: t.toolResults.map(r => r.toolCallId) };
	}
	const hitTurn = (name: string, args: Record<string, unknown> = {}) => turn([{ name, args, result: "ok" }]);

	test("trips on a streak of unresolved calls that vary in name and arguments", () => {
		const guard = guardOf(3);
		expect(guard.recordTurn(missTurn("wri", { path: "a.txt" }))).toBeNull();
		expect(guard.recordTurn(missTurn("wri", { path: "b.txt" }))).toBeNull();
		expect(guard.recordTurn(missTurn("ed", { path: "c.txt" }))).toEqual({
			kind: "unresolved_tool_call",
			toolName: "ed",
			count: 3,
			resultSummary: "Tool ed not found",
			argumentsSummary: '{"path":"c.txt"}',
		});
		// Still stuck: keeps reporting past the threshold, like the identical-call bound.
		expect(guard.recordTurn(missTurn("ba"))).toMatchObject({ kind: "unresolved_tool_call", count: 4 });
	});

	test("reports identical unresolved calls as unresolved, not as an argument repeat", () => {
		const guard = guardOf(2);
		expect(guard.recordTurn(missTurn("wri"))).toBeNull();
		expect(guard.recordTurn(missTurn("wri"))).toMatchObject({
			kind: "unresolved_tool_call",
			toolName: "wri",
			count: 2,
		});
	});

	test("a resolved call breaks the streak, so a typo then a recovery never trips", () => {
		const guard = guardOf(2);
		const turns = [missTurn("wri"), hitTurn("write"), missTurn("ed"), hitTurn("edit")];
		expect(turns.map(t => guard.recordTurn(t))).toEqual([null, null, null, null]);
	});

	test("a turn mixing an unresolved call with a resolved one breaks the streak", () => {
		const guard = guardOf(2);
		const mixed = turn([
			{ name: "read", args: { path: "a.ts" }, result: "ok" },
			{ name: "ed", result: "Tool ed not found", isError: true },
		]);
		const turns = [
			missTurn("wri"),
			{ ...mixed, unresolvedToolCallIds: [mixed.toolResults[1]!.toolCallId] },
			missTurn("ba"),
		];
		expect(turns.map(t => guard.recordTurn(t))).toEqual([null, null, null]);
	});
});
