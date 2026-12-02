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

describe("ToolCallLoopGuard cyclic polling detection", () => {
	test("detects a 2-turn alternating polling cycle at threshold and keeps reporting until broken", () => {
		const guard = new ToolCallLoopGuard({ threshold: 3, maxCycleLength: 4, exemptTools: ["wait"] });
		const pollSleep = () => turn([bash("sleep 30", "ok")]);
		const pollChecks = () => turn([bash("gh pr checks", "pending")]);

		// Cycles 1 and 2: below threshold
		expect(guard.recordTurn(pollSleep())).toBeNull();
		expect(guard.recordTurn(pollChecks())).toBeNull();
		expect(guard.recordTurn(pollSleep())).toBeNull();
		expect(guard.recordTurn(pollChecks())).toBeNull();
		expect(guard.recordTurn(pollSleep())).toBeNull();

		// Cycle 3 completes on pollChecks
		const hit = guard.recordTurn(pollChecks());
		expect(hit).toMatchObject({
			kind: "repeated_tool_call",
			toolName: "bash",
			count: 3,
			cycle: { length: 2 },
			resultSummary: "pending",
		});
		expect(hit!.cycle!.summary).toContain("sleep 30");
		expect(hit!.cycle!.summary).toContain("gh pr checks");

		// Continuing the cycle keeps steering (count increments on full cycle completion)
		expect(guard.recordTurn(pollSleep())).toMatchObject({ cycle: { length: 2 }, count: 3 });
		expect(guard.recordTurn(pollChecks())).toMatchObject({ cycle: { length: 2 }, count: 4 });

		// Breaking the cycle clears detection
		expect(guard.recordTurn(turn([{ name: "read", args: { path: "README.md" }, result: "ok" }]))).toBeNull();
		expect(guard.recordTurn(pollSleep())).toBeNull();
	});

	test("detects a 3-turn repeating cycle", () => {
		const guard = new ToolCallLoopGuard({ threshold: 2, maxCycleLength: 3, exemptTools: [] });
		const a = () => turn([bash("step-a", "ok")]);
		const b = () => turn([bash("step-b", "ok")]);
		const c = () => turn([bash("step-c", "ok")]);
		expect(guard.recordTurn(a())).toBeNull();
		expect(guard.recordTurn(b())).toBeNull();
		expect(guard.recordTurn(c())).toBeNull();
		expect(guard.recordTurn(a())).toBeNull();
		expect(guard.recordTurn(b())).toBeNull();
		expect(guard.recordTurn(c())).toMatchObject({
			kind: "repeated_tool_call",
			count: 2,
			cycle: { length: 3 },
		});
	});

	test("detects a 4-command verification cycle at threshold 5 on turn 20 (issue #21283)", () => {
		const commands = ["grep -n foo src/a.ts", "grep -n bar src/b.ts", "grep -n baz src/c.ts", "grep -n qux src/d.ts"];
		const guard4 = new ToolCallLoopGuard({ threshold: 5, maxCycleLength: 4, exemptTools: [] });
		const guard3 = new ToolCallLoopGuard({ threshold: 5, maxCycleLength: 3, exemptTools: [] });

		// Turns 1..19 stay below 5 full repetitions of the 4-command cycle
		for (let i = 0; i < 19; i++) {
			const cmd = commands[i % 4]!;
			expect(guard4.recordTurn(turn([bash(cmd, "no match")]))).toBeNull();
			expect(guard3.recordTurn(turn([bash(cmd, "no match")]))).toBeNull();
		}

		// Turn 20 completes the 5th repetition: maxCycleLength 4 trips, while maxCycleLength 3 misses it
		const hit = guard4.recordTurn(turn([bash(commands[3]!, "no match")]));
		expect(hit).toMatchObject({
			kind: "repeated_tool_call",
			toolName: "bash",
			count: 5,
			cycle: { length: 4 },
		});
		expect(guard3.recordTurn(turn([bash(commands[3]!, "no match")]))).toBeNull();
	});

	test("preserves cycle counting across idle exempt polls, but resets on productive exempt polls", () => {
		const guard = new ToolCallLoopGuard({ threshold: 2, maxCycleLength: 4, exemptTools: ["wait"] });
		const a = () => turn([bash("check-a", "ok")]);
		const b = () => turn([bash("check-b", "ok")]);
		const idleWait = () => turn([{ name: "wait", args: {}, result: "elapsed", useless: true }]);
		const activeWait = () => turn([{ name: "wait", args: {}, result: "job done", useless: false }]);

		expect(guard.recordTurn(a())).toBeNull();
		expect(guard.recordTurn(idleWait())).toBeNull();
		expect(guard.recordTurn(b())).toBeNull();
		expect(guard.recordTurn(a())).toBeNull();
		expect(guard.recordTurn(idleWait())).toBeNull();
		expect(guard.recordTurn(b())).toMatchObject({ cycle: { length: 2 }, count: 2 });

		// Productive exempt poll resets the cycle completely
		expect(guard.recordTurn(activeWait())).toBeNull();
		expect(guard.recordTurn(a())).toBeNull();
		expect(guard.recordTurn(b())).toBeNull();
	});

	test("reports primitive period only (never classifies period 1 as 2 or period 2 as 4)", () => {
		const guard = new ToolCallLoopGuard({ threshold: 2, maxCycleLength: 4, exemptTools: [] });
		const a = () => turn([bash("same", "ok")]);
		expect(guard.recordTurn(a())).toBeNull();
		const hit1 = guard.recordTurn(a());
		expect(hit1?.count).toBe(2);
		expect(hit1?.cycle).toBeUndefined();
		const hit2 = guard.recordTurn(a());
		expect(hit2?.count).toBe(3);
		expect(hit2?.cycle).toBeUndefined();

		const guard2 = new ToolCallLoopGuard({ threshold: 2, maxCycleLength: 4, exemptTools: [] });
		const x = () => turn([bash("x", "ok")]);
		const y = () => turn([bash("y", "ok")]);
		expect(guard2.recordTurn(x())).toBeNull();
		expect(guard2.recordTurn(y())).toBeNull();
		expect(guard2.recordTurn(x())).toBeNull();
		expect(guard2.recordTurn(y())).toMatchObject({ cycle: { length: 2 }, count: 2 });
		// Even after 8 alternating turns (which looks like [x,y,x,y] x 2), period stays 2.
		for (let i = 0; i < 4; i++) {
			const res = guard2.recordTurn(i % 2 === 0 ? x() : y());
			expect(res?.cycle?.length).toBe(2);
		}
	});

	test("handles overlapping cycles by preserving cycle counts across period-1 hits and picking the shortest qualifying period", () => {
		// ABAABAABA: adjacent AA triggers period-1 on turn 4 and 7 without resetting the 3-turn cycle count.
		const guard3 = new ToolCallLoopGuard({ threshold: 2, maxCycleLength: 3, exemptTools: [] });
		let last3 = null;
		for (const sym of "ABAABAABA") {
			last3 = guard3.recordTurn(turn([bash(sym, "ok")]));
		}
		expect(last3).toMatchObject({ cycle: { length: 3 }, count: 3 });

		// ABABCABABCABAB: once the trailing 2-turn cycle qualifies, report shortest period 2 rather than active period 5.
		const guard5 = new ToolCallLoopGuard({ threshold: 2, maxCycleLength: 5, exemptTools: [] });
		let last5 = null;
		for (const sym of "ABABCABABCABAB") {
			last5 = guard5.recordTurn(turn([bash(sym, "ok")]));
		}
		expect(last5).toMatchObject({ cycle: { length: 2 }, count: 2 });
	});

	test("preserves differing trailing suffixes in truncated cycle step summaries", () => {
		const guard = new ToolCallLoopGuard({ threshold: 2, maxCycleLength: 2, exemptTools: [] });
		const longPrefix = `rg -n ${"x".repeat(100)} `;
		let hit = null;
		for (const suffix of ["alpha.ts", "beta.ts", "alpha.ts", "beta.ts"]) {
			hit = guard.recordTurn(turn([bash(`${longPrefix}${suffix}`, "ok")]));
		}
		expect(hit?.cycle?.length).toBe(2);
		expect(hit?.cycle?.summary).toContain("alpha.ts");
		expect(hit?.cycle?.summary).toContain("beta.ts");
	});

	test("clamps pathological maxCycleLength values safely", () => {
		for (const badMax of [Number.NaN, 0, 10_000]) {
			const guard = new ToolCallLoopGuard({ threshold: 2, maxCycleLength: badMax, exemptTools: [] });
			const a = () => turn([bash("a", "ok")]);
			const b = () => turn([bash("b", "ok")]);
			expect(guard.recordTurn(a())).toBeNull();
			expect(guard.recordTurn(b())).toBeNull();
			expect(guard.recordTurn(a())).toBeNull();
			const res = guard.recordTurn(b());
			if (badMax === 10_000) {
				expect(res).toMatchObject({ cycle: { length: 2 }, count: 2 });
			} else {
				expect(res).toBeNull();
			}
		}
	});

	test("seeded property/fuzz pass: state-machine invariants across 300 randomized sequences", () => {
		let state = 0x9e3779b9;
		const nextInt = (max: number) => {
			state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
			return state % max;
		};

		for (let trial = 0; trial < 300; trial++) {
			const threshold = 2 + nextInt(3); // 2..4
			const maxCycleLength = 1 + nextInt(4); // 1..4
			const guard = new ToolCallLoopGuard({ threshold, maxCycleLength, exemptTools: ["wait"] });
			const alphabet = ["a", "b", "c", "d"];
			const observed: string[] = [];

			const steps = 10 + nextInt(20);
			for (let s = 0; s < steps; s++) {
				const roll = nextInt(10);
				if (roll === 0) {
					// Idle exempt wait: skipped without resetting observed sequence
					expect(
						guard.recordTurn(turn([{ name: "wait", args: {}, result: "elapsed", useless: true }])),
					).toBeNull();
					continue;
				}
				if (roll === 1) {
					// Non-idle exempt wait: resets everything
					expect(guard.recordTurn(turn([{ name: "wait", args: {}, result: "done", useless: false }]))).toBeNull();
					observed.length = 0;
					continue;
				}
				const sym = alphabet[nextInt(alphabet.length)]!;
				observed.push(sym);
				const det = guard.recordTurn(turn([bash(sym, "ok")]));

				// Independent oracle: check whether `observed` ends in a repeating cycle of period 1..maxCycleLength.
				let expectedPeriod: number | null = null;
				for (let p = 1; p <= maxCycleLength; p++) {
					const needed = p * threshold;
					if (observed.length < needed) continue;
					const tailStart = observed.length - p;
					let matches = true;
					for (let k = 0; k < needed; k++) {
						if (observed[observed.length - needed + k] !== observed[tailStart + (k % p)]) {
							matches = false;
							break;
						}
					}
					if (matches) {
						expectedPeriod = p;
						break;
					}
				}
				if (expectedPeriod !== null) {
					expect(det).not.toBeNull();
					expect(det!.cycle?.length ?? 1).toBe(expectedPeriod);
				}

				if (det) {
					expect(det.kind).toBe("repeated_tool_call");
					expect(det.count).toBeGreaterThanOrEqual(threshold);
					const period = det.cycle?.length ?? 1;
					expect(period).toBeGreaterThanOrEqual(1);
					expect(period).toBeLessThanOrEqual(maxCycleLength);
					const needed = period * threshold;
					expect(observed.length).toBeGreaterThanOrEqual(needed);
					// Verify the last `period * threshold` observed symbols truly repeat the last `period` symbols
					const tailStart = observed.length - period;
					for (let k = 0; k < needed; k++) {
						expect(observed[observed.length - needed + k]).toBe(observed[tailStart + (k % period)]);
					}
					// Verify primitivity for period > 1
					if (period > 1) {
						const tail = observed.slice(tailStart);
						let hasSmallerPeriod = false;
						for (let q = 1; q * 2 <= period; q++) {
							if (period % q !== 0) continue;
							if (tail.every((v, idx) => v === tail[idx % q])) hasSmallerPeriod = true;
						}
						expect(hasSmallerPeriod).toBe(false);
					}
				}
			}
		}
	});
});
