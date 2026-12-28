/**
 * The status line's background-job badge: running jobs beside the running
 * subagents, a task job counted once its subagent is not yet registered.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { AsyncJobType } from "@oh-my-pi/pi-coding-agent/async";
import { disposeStatusLines, statusLine, statusSession } from "./helpers/session-status-line";
import { useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();

afterEach(() => {
	disposeStatusLines();
});

describe("status-line background-job badge", () => {
	it.each<{ name: string; jobs: AsyncJobType[]; subagents: string[]; expected: { subagents: number; jobs: number } }>([
		{
			name: "counts non-task jobs without duplicating running task subagents",
			jobs: ["task", "bash", "eval"],
			subagents: ["task-0"],
			expected: { subagents: 1, jobs: 2 },
		},
		{
			name: "counts queued task jobs before their subagent is registered",
			jobs: ["task"],
			subagents: [],
			expected: { subagents: 0, jobs: 1 },
		},
	])("$name", ({ jobs, subagents, expected }) => {
		const running = jobs.map((type, index) => ({
			id: `${type}-${index}`,
			type,
			status: "running",
			label: `${type} ${index}`,
			startTime: index,
			agentId: type === "task" ? `${type}-${index}` : undefined,
		}));
		const line = statusLine(statusSession({ getAsyncJobSnapshot: () => ({ running }) }), {
			preset: "custom",
			leftSegments: [],
			rightSegments: [],
		});
		line.setRunningSubagents(subagents);
		expect(line.facts()).toMatchObject(expected);
	});
});
