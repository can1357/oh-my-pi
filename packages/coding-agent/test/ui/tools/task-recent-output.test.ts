import { expect, test } from "bun:test";
import type { AgentProgress } from "../../../src/task/task-details";
import { progressRows, type RowContext } from "../../../src/ui/tools/task/rows";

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

function cardText(lines: ReturnType<typeof progressRows>): string {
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

test("the card's own truncation summary still replaces older lines", () => {
	// 25 one-line updates: the card keeps its newest 19 under a generated summary.
	const text = cardText(
		progressRows(cx, progress(Array.from({ length: 25 }, (_, index) => `update ${index + 1}`)), [], [], 120),
	);
	expect(text).toContain("… 6 earlier lines");
	expect(text).toContain("update 25");
	expect(text).not.toContain("update 6");
});
