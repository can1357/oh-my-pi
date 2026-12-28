/**
 * The subagent usage gauge divides context tokens by the window of the model
 * the run is attributed to. A retry fallback moves attribution to a model with
 * a different window, and the executor's progress record has to move with it —
 * the Agent Hub renders `progress.contextWindow` (`agent-hub-projection.ts`
 * `progressMetrics`), so a stale value shows the wrong percentage for the rest
 * of the run. The compaction positions RPC hosts draw on that gauge move too,
 * on the progress frame only: the `task` tool returns the progress record itself.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { TurnRecovery, type TurnRecoveryHost } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { type SubagentProgressPayload, TASK_SUBAGENT_PROGRESS_CHANNEL, TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import {
	assistantStop,
	childSessionDefaults,
	executorOptions,
	mockCreateAgentSession,
	mockDiscovery,
	sessionEvents,
	taskSession,
	testAgent,
	yieldEnd,
} from "../helpers/Ucodingagen10";

const { runSubprocess } = executorModule;

function model(provider: string, id: string, contextWindow: number | null): Model {
	return buildModel({
		provider,
		id,
		name: id,
		api: "openai-completions",
		baseUrl: `https://${provider}.example.test`,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens: 8192,
	});
}

const servedTurn = assistantStop("answered after the swap");
const primary = model("sub-omp", "k3-256k", 256_000);

/** Mocks a child session that starts on `primary` and is answered by `fallback`; it compacts at 128K tokens. */
function mockSwappingSession(fallback: Model) {
	const { emit, subscribe } = sessionEvents();
	let activeModel = primary;
	const recovery = new TurnRecovery({
		model: () => activeModel,
		thinkingLevel: () => undefined,
		sessionManager: { getSessionId: () => "context-window-swap" },
		settings: Settings.isolated({}),
		modelRegistry: {},
		configWarnings: [],
	} as unknown as TurnRecoveryHost);
	const session = {
		...childSessionDefaults(["yield"]),
		model: primary,
		subscribe,
		get servingModel() {
			return recovery.servingModel;
		},
		get compactionBoundaries() {
			const window = activeModel.contextWindow;
			return window ? { thresholdPercent: (128_000 / window) * 100, speculationPercent: null } : null;
		},
		prompt: async () => {
			emit({ type: "agent_start" });
			activeModel = fallback;
			session.model = fallback;
			await recovery.onAssistantSettledSuccessfully(servedTurn);
			emit({
				type: "retry_fallback_succeeded",
				model: "openai-codex/gpt-6-sol",
				role: "subagent:context-window-swap",
			});
			emit(yieldEnd(undefined));
			return true;
		},
	};
	mockCreateAgentSession(session as unknown as AgentSession);
	return {
		refresh: async () => {},
		getAvailable: () => [primary, fallback],
		getApiKey: async () => "test-key",
	} as never;
}

/** Collects the progress frames RPC hosts receive. */
function progressFrames() {
	const eventBus = new EventBus();
	const frames: SubagentProgressPayload[] = [];
	eventBus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, payload => {
		frames.push(payload as SubagentProgressPayload);
	});
	return { eventBus, frames };
}

describe("subagent context window after a model swap", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each([
		{
			label: "follows the serving model's window and compaction positions",
			fallbackWindow: 500_000,
			gaugeWindow: 500_000,
			boundaries: { thresholdPercent: 25.6, speculationPercent: null },
		},
		{
			label: "keeps the gauge window but no compaction positions when the serving model declares no window",
			fallbackWindow: null,
			gaugeWindow: 256_000,
			boundaries: null,
		},
	])("$label", async ({ fallbackWindow, gaugeWindow, boundaries }) => {
		const modelRegistry = mockSwappingSession(model("openai-codex", "gpt-6-sol", fallbackWindow));
		const { eventBus, frames } = progressFrames();
		const snapshots: AgentProgress[] = [];
		const settings = Settings.isolated({});
		settings.setModelRole("default", "sub-omp/k3-256k");
		const result = await runSubprocess(
			executorOptions("context-window-swap", {
				modelOverride: ["sub-omp/k3-256k", "openai-codex/gpt-6-sol"],
				settings,
				modelRegistry,
				eventBus,
				onProgress: progress => {
					snapshots.push({ ...progress });
				},
			}),
		);

		expect(result.resolvedModelIdentity).toBe("openai-codex/gpt-6-sol");
		expect(result.contextWindow).toBe(gaugeWindow);
		// The hub polls streamed progress, not just the settled result.
		expect(
			snapshots.findLast(snapshot => snapshot.resolvedModelIdentity === "openai-codex/gpt-6-sol")?.contextWindow,
		).toBe(gaugeWindow);
		// Until the fallback answered, the positions belonged to the model the run started on.
		expect(frames.find(frame => frame.compactionBoundaries !== undefined)).toMatchObject({
			progress: { contextWindow: 256_000 },
			compactionBoundaries: { thresholdPercent: 50 },
		});
		expect(frames.at(-1)?.progress.resolvedModelIdentity).toBe("openai-codex/gpt-6-sol");
		expect(frames.at(-1)?.compactionBoundaries).toEqual(boundaries);
	});

	it.each([{ outcome: "completed" }, { outcome: "failed" }])(
		"keeps compaction positions out of the updates and result of a $outcome task call",
		async ({ outcome }) => {
			const modelRegistry = mockSwappingSession(model("openai-codex", "gpt-6-sol", 500_000));
			const { eventBus, frames } = progressFrames();
			mockDiscovery([testAgent()]);
			vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
				const result = await runSubprocess(options);
				if (outcome === "failed") throw new Error("lost the child");
				return result;
			});
			const tool = await TaskTool.create(
				taskSession({ modelRoles: { default: "sub-omp/k3-256k" } }, { eventBus, modelRegistry }),
			);
			const updates: unknown[] = [];
			const result = await tool.execute(
				"tool-call",
				{ agent: "task", name: "Swap", task: "Do work." },
				undefined,
				update => {
					updates.push(structuredClone(update.details));
				},
			);

			expect(result.isError === true).toBe(outcome === "failed");
			if (outcome === "failed") expect(result.details?.progress).toHaveLength(1);
			expect(frames.some(frame => frame.compactionBoundaries)).toBe(true);
			expect(updates.length).toBeGreaterThan(0);
			expect(JSON.stringify([updates, result])).not.toContain("compactionBoundaries");
		},
	);
});
