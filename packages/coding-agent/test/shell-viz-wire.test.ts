import { describe, expect, it } from "bun:test";
import type { ShellTrace, ShellTraceHistoryEvent, ShellTraceNode } from "@oh-my-pi/pi-wire";
import { liveWireShellTrace, persistedShellTrace, ShellTraceWireEmitter } from "../src/tools/shell-viz";

const LIVE_TRACE_WIRE_BYTES = 256 * 1024;

let seq = 0;

function outputEvent(text: string): ShellTraceHistoryEvent {
	return { seq: ++seq, t_ns: seq, kind: "Output", text, fd: 1 };
}

function expandedEvent(argv: string[]): ShellTraceHistoryEvent {
	return { seq: ++seq, t_ns: seq, kind: "Spawn", argv };
}

function assignEvent(name: string, value: string): ShellTraceHistoryEvent {
	return { seq: ++seq, t_ns: seq, kind: "Assign", name, value, full_len: value.length, scope: "local" };
}

function node(argv?: string[]): ShellTraceNode {
	return argv ? { k: "simple", lo: 0, hi: 8, state: "ok", argv } : { k: "simple", lo: 0, hi: 8, state: "ok" };
}

function trace(history: ShellTraceHistoryEvent[], script = "for i in $(seq 1 3000); do /bin/true; done"): ShellTrace {
	return {
		v: 1,
		seq: history.length,
		t_ns: 0,
		script,
		units: [{ line: 1, nodes: [node(["/bin/true", "verbose-flag"])] }],
		history,
	};
}

describe("liveWireShellTrace", () => {
	it("returns a fitting trace verbatim so live views keep drawing values", () => {
		const small = trace([outputEvent("hello")]);
		expect(liveWireShellTrace(small)).toBe(small);
	});

	it("bounds an over-budget trace: every frame serializes under the cap with a newest-first history suffix", () => {
		const big = trace([
			...Array.from({ length: 4000 }, (_, i) => outputEvent(`line ${i} ${"x".repeat(96)}`)),
			expandedEvent(["/bin/true", "secret-argv-value"]),
			outputEvent("final line"),
		]);
		const wire = liveWireShellTrace(big);
		expect(wire).toBeDefined();
		expect(Buffer.byteLength(JSON.stringify(wire))).toBeLessThanOrEqual(LIVE_TRACE_WIRE_BYTES);
		expect(wire?.historyTruncated).toBe(true);
		// Values are stripped everywhere.
		expect(wire?.units.every(unit => unit.nodes.every(n => n.argv === undefined))).toBe(true);
		expect(wire?.history?.at(-2)?.argv).toEqual([]);
		// The newest records survive; old ones were evicted, not uniformly shrunk.
		expect(wire?.history?.at(-1)?.text).toBe("final line");
	});

	it("counts diagnostics even when no history can be trimmed", () => {
		const snapshot = { ...trace([]), diags: [{ code: "error", message: "界".repeat(90000) }] };
		expect(liveWireShellTrace(snapshot) === undefined).toBe(true);
	});

	it("skips the whole-trace measure once a run is known over budget", () => {
		const big = trace(Array.from({ length: 4000 }, (_, i) => outputEvent(`line ${i} ${"x".repeat(96)}`)));
		const state: import("../src/tools/shell-viz").LiveWireTraceState = {};
		expect(liveWireShellTrace(big, state)).toBeDefined();
		expect(state.overBudget).toBe(true);
		// A slightly different over-budget snapshot still bounds without measuring the whole trace.
		const next = { ...big, seq: big.seq + 1, history: [...big.history!, outputEvent("more")] };
		const wire = liveWireShellTrace(next, state);
		expect(wire).toBeDefined();
		expect(Buffer.byteLength(JSON.stringify(wire))).toBeLessThanOrEqual(LIVE_TRACE_WIRE_BYTES);
	});

	it("leaves trace out of the frame entirely when the stripped structure alone exceeds the cap", () => {
		const hugeStructure = trace([outputEvent("x")], `echo ${"y".repeat(LIVE_TRACE_WIRE_BYTES + 1024)}`);
		expect(liveWireShellTrace(hugeStructure)).toBeUndefined();
	});
});

describe("ShellTraceWireEmitter", () => {
	it("bounds terminal progress without changing the persisted result", () => {
		const emitter = new ShellTraceWireEmitter();
		const final = persistedShellTrace(trace([outputEvent("done")], "x".repeat(300000)));
		expect(final).toBeDefined();
		emitter.update(trace([outputEvent("running")]));
		expect(emitter.attach(final) === undefined).toBe(true);
		expect(emitter.attach()).toBeUndefined();
		expect(final?.script.length).toBe(300000);
	});

	it("bounds every poll of a growing loop journal", () => {
		const history: ShellTraceHistoryEvent[] = [];
		const state = {};
		for (let i = 1; i <= 3000; i++) {
			history.push(expandedEvent(["echo", `${i}`]), outputEvent(`${i} ${"界".repeat(48)}`));
			if (i % 150 !== 0) continue;
			const wire = liveWireShellTrace(trace(history.slice()), state);
			expect(wire?.history?.at(-1)?.seq).toBe(history.at(-1)?.seq);
			expect(Buffer.byteLength(JSON.stringify(wire))).toBeLessThanOrEqual(LIVE_TRACE_WIRE_BYTES);
		}
	});

	it("coalesces changed snapshots below the cap and drops pending data on completion", () => {
		const emitter = new ShellTraceWireEmitter();
		const first = trace([outputEvent("x".repeat(200000))]);
		emitter.update(first);
		expect(emitter.attach()).toBe(first);
		emitter.update({ ...first, seq: first.seq + 1 });
		expect(emitter.attach() === undefined).toBe(true);
		emitter.clear();
		expect(emitter.attach()).toBeUndefined();
	});
	it("carries a trace on one frame per snapshot revision, then omits it until the snapshot changes", () => {
		const emitter = new ShellTraceWireEmitter();
		const first = trace([outputEvent("a")]);
		emitter.update(first);
		const sent = emitter.attach();
		expect(sent).toBe(first);
		expect(emitter.attach()).toBeUndefined();
		emitter.update({ ...first, seq: first.seq + 1 });
		expect(emitter.attach()).toBeDefined();
		expect(emitter.attach()).toBeUndefined();
	});

	it("throttles an over-budget run so backgrounded jobs do not resend on every poll", () => {
		const emitter = new ShellTraceWireEmitter();
		const big = trace(Array.from({ length: 4000 }, (_, i) => outputEvent(`line ${i} ${"x".repeat(96)}`)));
		emitter.update(big);
		const sent = emitter.attach();
		expect(sent).toBeDefined();
		expect(Buffer.byteLength(JSON.stringify(sent))).toBeLessThanOrEqual(LIVE_TRACE_WIRE_BYTES);
		emitter.update({ ...big, seq: big.seq + 1, history: [...big.history!, outputEvent("more")] });
		expect(emitter.attach()).toBeUndefined();
	});
});

describe("persistedShellTrace (shared strip/budget)", () => {
	it("strips values and bounds history, keeping the newest records", () => {
		const big = trace([
			assignEvent("SECRET", "hunter2"),
			...Array.from({ length: 4000 }, (_, i) => outputEvent(`line ${i} ${"x".repeat(96)}`)),
			expandedEvent(["/bin/true", "secret-argv-value"]),
		]);
		const kept = persistedShellTrace(big);
		expect(kept).toBeDefined();
		expect(kept?.historyTruncated).toBe(true);
		expect(kept?.units.every(unit => unit.nodes.every(n => n.argv === undefined))).toBe(true);
		expect(kept?.history?.at(-1)?.argv).toEqual([]);
		expect(persistedShellTrace(trace([assignEvent("SECRET", "hunter2")]))?.history).toEqual([]);
	});

	it("declines to persist a unit that ran script text read at run time", () => {
		const withRunner = {
			...trace([outputEvent("x")]),
			units: [{ line: 1, nodes: [node()], runner: { unit: 0, node: 0 } }],
		};
		expect(persistedShellTrace(withRunner)).toBeUndefined();
	});
});
