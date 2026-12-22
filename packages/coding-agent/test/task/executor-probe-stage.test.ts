/**
 * What the executor does with a completion-probe estimate and with each
 * finished tool call: the estimate's percentage, stage and watch hint land on
 * the published `AgentProgress` (the wait/task rows and the job widget read
 * them), a probe that resolves after the terminal `yield` keeps the bar at 99%
 * and the stage unchanged, and every finished tool call reaches
 * `onToolResult` with its intent and result text (the task job's `tools`
 * widget source). The spawn's tiny-model label waits while the spawning
 * session's accepted refusal holds: the run publishes no `description`, so its
 * row shows the agent id and the assignment, as when no label came back.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as probeModule from "@oh-my-pi/pi-coding-agent/task/completion-probe";
import { runSubprocess, type SubagentToolResult } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as titleGenerator from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { childSessionDefaults, executorOptions, mockCreateAgentSession, sessionEvents } from "../helpers/Ucodingagen10";

const agent: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };

/** A session double that replays `script` from `prompt()`; the executor reads only this subset. */
function scriptedSession(script: (emit: (event: AgentSessionEvent) => void) => Promise<void>): AgentSession {
	const { emit, subscribe } = sessionEvents();
	let aborted = false;
	const session = {
		...childSessionDefaults(["bash", "yield"]),
		subscribe,
		prompt: async () => {
			await script(emit);
			return true;
		},
		abort: async () => {
			aborted = true;
		},
		isAborted: () => aborted,
	};
	// Structural test double, as in executor-recent-output.test.ts.
	return session as unknown as AgentSession;
}

function toolPair(id: string, toolName: string, intent: string | undefined, text: string): AgentSessionEvent[] {
	return [
		{ type: "tool_execution_start", toolCallId: id, toolName, args: {}, intent },
		{
			type: "tool_execution_end",
			toolCallId: id,
			toolName,
			result: { content: [{ type: "text", text }] },
			isError: false,
		},
	] as AgentSessionEvent[];
}

const yieldEvents = [
	{ type: "tool_execution_start", toolCallId: "final-yield", toolName: "yield", args: {} },
	{
		type: "tool_execution_end",
		toolCallId: "final-yield",
		toolName: "yield",
		result: { content: [{ type: "text", text: "Result submitted." }], details: { status: "success", data: "ok" } },
		isError: false,
	},
] as AgentSessionEvent[];

describe("executor completion-probe stage and tool results", () => {
	afterEach(() => vi.restoreAllMocks());

	it("publishes stage/watch from the probe, holds 99% and the stage after yield, and reports tool results", async () => {
		let onEstimate: probeModule.CompletionProbeOptions["onEstimate"] | undefined;
		vi.spyOn(probeModule, "isCompletionProbeEnabled").mockReturnValue(true);
		vi.spyOn(probeModule, "startCompletionProbe").mockImplementation(options => {
			onEstimate = options.onEstimate;
		});
		const snapshots: AgentProgress[] = [];
		const toolResults: SubagentToolResult[] = [];
		const session = scriptedSession(async emit => {
			for (const event of toolPair("bench-1", "bash", "run the decoder bench", "BENCH tok_s=182\nBENCH tok_s=186"))
				emit(event);
			onEstimate?.(
				{ percent: 40, stage: "benchmarking the decoder", watch: "BENCH lines, tok_s higher is better" },
				0.01,
			);
			for (const event of yieldEvents) emit(event);
			// A probe that was in flight when the yield landed.
			onEstimate?.({ percent: 55, stage: "stale step", watch: "tok_s in bg_1 pipe:1" }, 0.02);
		});
		mockCreateAgentSession(session);

		const result = await runSubprocess(
			executorOptions("probe-stage", {
				agent,
				task: "bench the decoder",
				description: "probe stage",
				settings: Settings.isolated(),
				eventBus: new EventBus(),
				onProgress: progress => snapshots.push({ ...progress, recentTools: progress.recentTools.slice() }),
				onToolResult: entry => toolResults.push(entry),
			}),
		);

		expect(result.exitCode).toBe(0);
		const probed = snapshots.find(progress => progress.stage !== undefined);
		expect(probed).toMatchObject({
			completionPercent: 40,
			stage: "benchmarking the decoder",
			watch: "BENCH lines, tok_s higher is better",
		});
		const last = snapshots.at(-1);
		expect(last?.completionPercent).toBe(99);
		expect(last?.stage).toBe("benchmarking the decoder");
		expect(last?.watch).toBe("tok_s in bg_1 pipe:1");
		expect(toolResults).toEqual([
			{ tool: "bash", intent: "run the decoder bench", text: "BENCH tok_s=182\nBENCH tok_s=186", isError: false },
			{ tool: "yield", intent: undefined, text: "Result submitted.", isError: false },
		]);
	});
});

describe("executor task label under the spawning session's refusal", () => {
	const LABEL = "Investigate the shutdown hang";

	afterEach(() => vi.restoreAllMocks());

	/** Runs one spawn whose label the spawning session holds per `held`; returns its label requests and descriptions. */
	async function spawnLabeled(held: () => boolean | Promise<boolean>) {
		const requests = vi.spyOn(titleGenerator, "generateSessionTitle").mockResolvedValue(LABEL);
		mockCreateAgentSession(
			scriptedSession(async emit => {
				for (const event of yieldEvents) emit(event);
			}),
		);
		const descriptions: Array<string | undefined> = [];
		const result = await runSubprocess(
			executorOptions("label-hold", {
				agent,
				assignment: "Investigate why shutdown hangs",
				settings: Settings.isolated(),
				eventBus: new EventBus(),
				taskLabelHeld: held,
				onProgress: progress => descriptions.push(progress.description),
			}),
		);
		return { requests: requests.mock.calls.length, descriptions: [...descriptions, result.description] };
	}

	// Failure mode: a subagent that starts while the spawning session's refusal holds (a background spawn parked at
	// `task.maxConcurrency`) asks the tiny model for its label, a model call no explicit request made.
	it("asks no label while the spawning session's refusal holds, and publishes no description", async () => {
		const { requests, descriptions } = await spawnLabeled(async () => true);

		expect({ requests, labeled: descriptions.some(description => description !== undefined) }).toEqual({
			requests: 0,
			labeled: false,
		});
	});

	// Failure mode: the hold check also stops the label of a spawn no refusal holds, so its row never gets one.
	it("labels a spawn the spawning session does not hold", async () => {
		const { requests, descriptions } = await spawnLabeled(() => false);

		expect({ requests, label: descriptions.at(-1) }).toEqual({ requests: 1, label: LABEL });
	});
});
