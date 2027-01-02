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

test("a held subagent says at what time it goes on, with the day when that is not today", () => {
	const nowMs = new Date(2026, 9, 16, 23, 30).getTime();
	const text = (resumesAt: number) =>
		cardText(
			progressRows(
				{ ...cx, nowMs },
				{
					...progress([]),
					usageWait: {
						provider: "anthropic",
						window: "7 Day",
						remainingPercent: 5,
						depleted: false,
						resetsAt: resumesAt,
						resumesAt,
					},
				},
				[],
				[],
				120,
			),
		);
	expect(text(new Date(2026, 9, 16, 23, 52).getTime())).toMatch(/quota \(7 Day, 5% left\).*resumes at [^\n]*52/);
	expect(text(new Date(2026, 9, 17, 3, 10).getTime())).toMatch(/resumes (?!at)[^\n]*17[^\n]*10/);
});
