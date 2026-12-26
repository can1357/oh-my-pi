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
	noop?: boolean;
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
	const toolResults = calls.flatMap(({ name, result, isError = false, useless, noop }, index) =>
		result === undefined
			? []
			: [
					toolResultMessage(toolCalls[index]!.id, result, {
						toolName: name,
						isError,
						...(useless === undefined ? {} : { useless }),
						...(noop === undefined ? {} : { noop }),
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

	test("counts a run of empty wait polls despite the wait exemption", () => {
		const guard = guardOf(2, ["wait"]);
		const emptyWait = { name: "wait", result: "Nothing to wait for.", useless: true, noop: true };
		const counts = [turn([emptyWait]), turn([emptyWait]), turn([emptyWait])].map(
			t => guard.recordTurn(t)?.count ?? null,
		);
		expect(counts).toEqual([null, 2, 3]);
	});

	test("resets the empty poll streak on any other turn", () => {
		const guard = guardOf(2, ["wait"]);
		const emptyWait = { name: "wait", result: "Nothing to wait for.", useless: true, noop: true };
		const turns = [
			turn([emptyWait]),
			turn([emptyWait]),
			turn([bash("pytest -q")]),
			turn([emptyWait]),
			turn([emptyWait]),
		];
		expect(turns.map(t => guard.recordTurn(t)?.count ?? null)).toEqual([null, 2, null, null, 2]);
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
			label: "an empty wait poll",
			between: () => turn([{ name: "wait", result: "Nothing to wait for.", useless: true, noop: true }]),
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

describe("ToolCallLoopGuard multi-turn cycles", () => {
	test("detects a repeating 4-turn read cycle when results stay identical", () => {
		const guard = guardOf(5);
		const cycle: CallSpec[] = [
			{ name: "read", args: { path: "flags.ts:760-795" }, result: "chunk A" },
			{ name: "read", args: { path: "flags.ts:1020-1035" }, result: "chunk B" },
			{ name: "read", args: { path: "flags.ts:883-900" }, result: "chunk C" },
			{ name: "read", args: { path: "flags.ts:899-925" }, result: "chunk D" },
		];
		const detections = Array.from({ length: 20 }, (_, i) => guard.recordTurn(turn([cycle[i % 4]!], ".")));
		expect(detections.slice(0, 19)).toEqual(Array(19).fill(null));
		expect(detections[19]).toEqual({
			kind: "repeated_tool_call",
			toolName: "read",
			count: 5,
			cycleLength: 4,
			resultSummary: "chunk D",
			argumentsSummary: '{"path":"flags.ts:899-925"}',
		});
		// Continuing the cycle keeps detecting on the very next turn so callers can escalate.
		expect(guard.recordTurn(turn([cycle[0]!], "."))).toMatchObject({
			kind: "repeated_tool_call",
			toolName: "read",
			count: 5,
			cycleLength: 4,
		});
		// Breaking out with a distinct call clears the cycle immediately.
		expect(guard.recordTurn(turn([{ name: "edit", args: { path: "flags.ts" }, result: "updated" }]))).toBeNull();
	});

	test("detects a 2-turn cycle whose tool results vary by decimal timings or width shifts", () => {
		const guard = guardOf(2);
		const durations = ["0.41s", "9.8s", "10.23s"];
		const longBody = "assert failed in src/file2.ts: ".repeat(20);
		const step = (i: number) =>
			i % 2 === 0
				? turn([{ name: "read", args: { path: "a.ts" }, result: "const x = 1;" }])
				: turn([bash("pytest -q", `${longBody}1 failed in ${durations[Math.floor(i / 2)]}`)]);
		// Two cycles (4 turns) stay clear; the third cycle (6th turn) trips with period 2.
		const detections = Array.from({ length: 6 }, (_, i) => guard.recordTurn(step(i)));
		expect(detections.slice(0, 5)).toEqual([null, null, null, null, null]);
		expect(detections[5]).toMatchObject({
			kind: "repeated_tool_call",
			toolName: "bash",
			count: 3,
			cycleLength: 2,
		});
	});

	test("does not flag a repeating poll cycle whose text or media output keeps changing", () => {
		const guard = guardOf(3);
		const crates = ["wasmtime", "serde_repr", "tree-sitter-css", "omp-diff", "opusic-sys", "hayro"];
		for (const crate of crates) {
			expect(
				guard.recordTurn(turn([bash("timeout 55 pidwait -f build || true", "(no output) [took 55.01s]")])),
			).toBeNull();
			expect(
				guard.recordTurn(
					turn([{ name: "read", args: { path: "proc://build:-10" }, result: `Compiling ${crate}` }]),
				),
			).toBeNull();
		}

		// Long outputs sharing an identical >500-char prefix whose tail advances still count as progress.
		const sharedPrefix = "build header ".repeat(50);
		for (const crate of crates) {
			expect(guard.recordTurn(turn([bash("check-build", `${sharedPrefix}step ${crate}`)]))).toBeNull();
			expect(guard.recordTurn(turn([{ name: "read", args: { path: "status.log" }, result: "running" }]))).toBeNull();
		}

		// Distinct image-only tool results (screenshots) are not collapsed to an empty text fingerprint.
		const imageGuard = guardOf(2);
		for (let i = 0; i < 4; i++) {
			const shotCall: ToolCall = { type: "toolCall", id: `img_${i}`, name: "screenshot", arguments: {} };
			const shotMsg = assistantMessage([shotCall], {
				api: "openai-responses",
				provider: "openai",
				model: "test-model",
			});
			const shotResult = {
				role: "toolResult" as const,
				toolCallId: shotCall.id,
				toolName: "screenshot",
				isError: false,
				timestamp: Date.now(),
				content: [
					{ type: "image" as const, mimeType: "image/png", data: `frame-${String.fromCharCode(65 + i)}-payload` },
				],
			};
			expect(imageGuard.recordTurn({ message: shotMsg, toolResults: [shotResult] })).toBeNull();
			expect(imageGuard.recordTurn(turn([bash("click next", "ok")]))).toBeNull();
		}
	});

	test("transparent idle polls preserve cycle streaks while non-idle polls and text turns reset them", () => {
		const guard = guardOf(2, ["wait"]);
		const idleWait = () => turn([{ name: "wait", result: "elapsed", useless: true }]);
		const activeWait = () => turn([{ name: "wait", result: "job done", useless: false }]);
		const callA = () => turn([{ name: "read", args: { path: "a.ts" }, result: "A" }]);
		const callB = () => turn([{ name: "read", args: { path: "b.ts" }, result: "B" }]);

		expect(guard.recordTurn(callA())).toBeNull();
		expect(guard.lastTurnTransparent).toBe(false);
		expect(guard.recordTurn(idleWait())).toBeNull();
		expect(guard.lastTurnTransparent).toBe(true);
		expect(guard.recordTurn(callB())).toBeNull();
		expect(guard.recordTurn(callA())).toBeNull();
		expect(guard.recordTurn(callB())).toBeNull();
		expect(guard.recordTurn(callA())).toBeNull();
		expect(guard.recordTurn(callB())).toMatchObject({ cycleLength: 2, count: 3 });

		// A non-idle wait resets the cycle history.
		expect(guard.recordTurn(activeWait())).toBeNull();
		expect(guard.lastTurnTransparent).toBe(false);
		expect(guard.recordTurn(callA())).toBeNull();
		expect(guard.recordTurn(callB())).toBeNull();
	});
});
