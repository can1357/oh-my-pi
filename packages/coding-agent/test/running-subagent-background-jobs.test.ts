/**
 * The one rule the HUD jobs pill, the status line, Ctrl+Z and the /pause screen share:
 * a job is a background job unless it is the task job of a subagent the badge counts.
 */
import { describe, expect, it } from "bun:test";
import { getBackgroundJobs } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/running-subagent-badge";
import type { AsyncJobSnapshotItem } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";

type Job = Pick<AsyncJobSnapshotItem, "id" | "type" | "agentId">;

describe("getBackgroundJobs", () => {
	it.each<{ name: string; jobs: Job[]; subagents: string[]; expected: string[] }>([
		{
			name: "keeps every bash and eval job",
			jobs: [
				{ id: "bash-1", type: "bash" },
				{ id: "eval-1", type: "eval" },
			],
			subagents: [],
			expected: ["bash-1", "eval-1"],
		},
		{
			name: "drops the task job of a running subagent",
			jobs: [
				{ id: "bash-1", type: "bash" },
				{ id: "Scout", type: "task", agentId: "Scout" },
			],
			subagents: ["Scout"],
			expected: ["bash-1"],
		},
		{
			name: "keeps a task job queued before its subagent runs",
			jobs: [{ id: "Scout", type: "task", agentId: "Scout" }],
			subagents: [],
			expected: ["Scout"],
		},
		{
			name: "keeps a task job without an agent",
			jobs: [{ id: "task-1", type: "task" }],
			subagents: ["Scout"],
			expected: ["task-1"],
		},
	])("$name", ({ jobs, subagents, expected }) => {
		expect(getBackgroundJobs(jobs, new Set(subagents)).map(job => job.id)).toEqual(expected);
	});
});
