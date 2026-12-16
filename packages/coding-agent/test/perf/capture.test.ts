import { describe, expect, it } from "bun:test";
import type { Profiler } from "node:inspector";
import { summarizeProfile } from "@oh-my-pi/pi-coding-agent/perf/capture";

function node(
	id: number,
	functionName: string,
	url: string,
	line: number,
	children: number[] = [],
): Profiler.ProfileNode {
	return {
		id,
		callFrame: { functionName, scriptId: "0", url, lineNumber: line, columnNumber: 0 },
		children,
	};
}

/** root → a → b → sqrt (native), plus the `(idle)` node `markIdleGaps` adds. */
const NODES = [
	node(1, "(root)", "", -1, [2, 9]),
	node(2, "a", "file:///x/pkg/a.ts", 9, [3]),
	node(3, "b", "file:///x/pkg/b.ts", 19, [4]),
	node(4, "sqrt", "", -1),
	node(9, "(idle)", "", -1),
];
const A = "a (/x/pkg/a.ts:10)";
const B = "b (/x/pkg/b.ts:20)";

function profile(runs: [nodeId: number, count: number][]): Profiler.Profile {
	const samples: number[] = [];
	const timeDeltas: number[] = [];
	for (const [id, count] of runs) {
		for (let i = 0; i < count; i++) {
			samples.push(id);
			timeDeltas.push(1_000);
		}
	}
	return { nodes: NODES, startTime: 0, endTime: samples.length * 1_000, samples, timeDeltas };
}

describe("summarizeProfile", () => {
	it("reports a busy stretch of 50 ms or more as a stall, split from the next stretch by idle", () => {
		const summary = summarizeProfile(
			profile([
				[4, 60],
				[9, 2],
				[3, 49],
			]),
			1_000_000,
		);
		expect(summary.busyMs).toBe(109);
		expect(summary.stacks).toEqual({ [`${A};${B};sqrt`]: 60_000, [`${A};${B}`]: 49_000 });
		// The native leaf is the stack's end, but the cause names the innermost source frame.
		expect(summary.stalls).toEqual([{ at: 1_000_000, ms: 60, cause: B, stack: `${A};${B};sqrt` }]);
	});

	// Regression: JSC names RegExp frames by their source, and the secrets redaction pattern embeds secret values.
	it("records a RegExp frame without its source", () => {
		const secret = "sk_live_0123456789abcdef";
		const summary = summarizeProfile(
			{
				nodes: [
					node(1, "(root)", "", -1, [2]),
					node(2, "redact", "file:///x/pkg/secrets.ts", 4, [3]),
					node(3, `/${secret}|ghp_[A-Za-z0-9]+/g`, "", -1),
				],
				startTime: 0,
				endTime: 60_000,
				samples: Array(60).fill(3),
				timeDeltas: Array(60).fill(1_000),
			},
			0,
		);
		expect(Object.keys(summary.stacks)).toEqual(["redact (/x/pkg/secrets.ts:5);(regexp)"]);
		expect(JSON.stringify(summary)).not.toContain(secret);
	});

	it("names the stack that held most of a stall that mixes stacks", () => {
		const summary = summarizeProfile(
			profile([
				[9, 5],
				[3, 20],
				[2, 35],
			]),
			0,
		);
		expect(summary.stalls).toEqual([{ at: 5, ms: 55, cause: A, stack: A }]);
	});
});
