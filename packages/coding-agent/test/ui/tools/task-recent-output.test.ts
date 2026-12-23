import { expect, test } from "bun:test";
import type { AgentProgress } from "../../../src/task/task-details";
import { progressRows, type Line, type RowContext } from "../../../src/ui/tools/task/rows";

const cx: RowContext = {
	glyph: () => "",
	expandKey: () => "ctrl+o",
	expanded: true,
	nowMs: 0,
	frozen: false,
};

function progress(recentOutput: string[]): AgentProgress {
	return {
		index: 0,
		id: "Anna",
		agent: "task",
		agentSource: "bundled",
		status: "running",
		task: "inspect output",
		recentTools: [],
		recentOutput,
		toolCount: 0,
		requests: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
	};
}

function cardText(lines: readonly Line[]): string {
	return lines.map(line => line.map(part => part.t).join("")).join("\n");
}

test("recent output keeps real bracketed assistant lines", () => {
	// recentOutput is assistant text verbatim, newest first; these are not runner notices.
	const text = cardText(
		progressRows(
			cx,
			progress([
				"[Showing lines 1-4 of 9. Use offset=5 to continue.]",
				"[exit code 0]",
				"[took 2.5s]",
				"Checked the failing cases.",
			]),
			[],
			[],
			120,
		),
	);
	expect(text).toContain("Checked the failing cases.");
	expect(text).toContain("[took 2.5s]");
	expect(text).toContain("[exit code 0]");
	expect(text).toContain("[Showing lines 1-4 of 9. Use offset=5 to continue.]");
});

test("a settled background card shows the worker report apart from the run status", () => {
	const settled = { ...progress([]), status: "completed" as const, workerResultStatus: "blocked" as const };
	expect(cardText(progressRows(cx, settled, [], [], 120))).toContain("Worker report: blocked");
	expect(cardText(progressRows(cx, { ...settled, workerResultStatus: undefined }, [], [], 120))).not.toContain(
		"Worker report",
	);
});
