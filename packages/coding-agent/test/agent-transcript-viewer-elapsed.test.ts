// Executors stop sending clock-only snapshots, so a running agent's time advances from the last snapshot's arrival.
// A parked agent whose observer row has left shows the stats its record keeps.
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { agentTranscriptSource } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { recordRunSummary } from "@oh-my-pi/pi-coding-agent/task/run-record";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { AgentTranscriptViewerModel } from "../src/ui/overlays/panels/agent-transcript-viewer-model";

const AGENT_ID = "Main/worker";

function viewerFor(status: string): AgentTranscriptViewerModel {
	const agents = new AgentRegistry();
	agents.register({ id: AGENT_ID, displayName: AGENT_ID, kind: "sub", parentId: "Main", session: null });
	const session = {
		status,
		progress: { durationMs: 2_000, toolCount: 1, cost: 0 },
		progressAt: 50_000,
	};
	return new AgentTranscriptViewerModel({
		transcript: agentTranscriptSource,
		agentId: AGENT_ID,
		registry: agents,
		observers: { getSession: id => (id === AGENT_ID ? session : undefined) },
		terminalRows: () => 40,
		expandKeys: ["ctrl+o"],
		hubKeys: ["ctrl+s"],
		onClose: () => {},
		onHubClose: () => {},
		settings,
	});
}

describe("transcript viewer elapsed time", () => {
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
	});

	it("advances a running agent's time from its last snapshot and holds a finished agent's", () => {
		const running = viewerFor("active");
		const finished = viewerFor("completed");
		try {
			vi.spyOn(Date, "now").mockReturnValue(53_000);
			expect(running.progress()?.durationMs).toBe(5_000);
			expect(finished.progress()?.durationMs).toBe(2_000);
		} finally {
			running.dispose();
			finished.dispose();
		}
	});

	it("shows a parked agent's stats from its record once its observer row has left, and an observed turn's own first", () => {
		// Regression: once a parked agent's observer row leaves, its transcript viewer shows no tool count, time,
		// context gauge or cost; or a revived turn's stats show the parked record instead of the turn.
		const agents = new AgentRegistry();
		const ref = agents.register({
			id: AGENT_ID,
			displayName: AGENT_ID,
			kind: "sub",
			parentId: "Main",
			session: null,
		});
		const last: AgentProgress = {
			index: 0,
			id: AGENT_ID,
			agent: "task",
			agentSource: "bundled",
			status: "completed",
			task: "Index the repository.",
			recentTools: [],
			recentOutput: [],
			toolCount: 7,
			requests: 3,
			tokens: 12_000,
			contextTokens: 9_000,
			contextWindow: 200_000,
			cost: 0.25,
			durationMs: 4_000,
		};
		recordRunSummary(agents, ref, last);
		agents.setStatus(AGENT_ID, "parked");
		let observed: { status: string; progress: { durationMs: number; toolCount: number; cost: number } } | undefined;
		const viewer = new AgentTranscriptViewerModel({
			transcript: agentTranscriptSource,
			agentId: AGENT_ID,
			registry: agents,
			observers: { getSession: id => (id === AGENT_ID ? observed : undefined) },
			terminalRows: () => 40,
			expandKeys: ["ctrl+o"],
			hubKeys: ["ctrl+s"],
			onClose: () => {},
			onHubClose: () => {},
			settings,
		});
		try {
			expect(viewer.progress()).toEqual({
				toolCount: 7,
				contextTokens: 9_000,
				contextWindow: 200_000,
				durationMs: 4_000,
				cost: 0.25,
			});

			observed = { status: "completed", progress: { durationMs: 500, toolCount: 1, cost: 0.01 } };
			expect(viewer.progress()).toEqual({ durationMs: 500, toolCount: 1, cost: 0.01 });
		} finally {
			viewer.dispose();
		}
	}, 15_000);
});
