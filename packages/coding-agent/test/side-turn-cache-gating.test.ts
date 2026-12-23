import { afterEach, describe, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ComposerPredictionController } from "@oh-my-pi/pi-coding-agent/modes/controllers/composer-prediction-controller";
import type { AgentViewSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import type { EphemeralTurnOptions, EphemeralTurnResult } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { resolveIdleCompactionPlan, resolveSpeculationMethod } from "@oh-my-pi/pi-coding-agent/session/compaction";
import { cfgCompaction } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { IdleMaintenance, type IdleMaintenanceSession } from "@oh-my-pi/pi-coding-agent/session/idle-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { startCompletionProbe } from "@oh-my-pi/pi-coding-agent/task/completion-probe";
import { Composer } from "../src/ui/composer/composer";
import { createAssistantMessage } from "./helpers/agent-session-setup";

const claudeModel = getBundledModel("anthropic", "claude-sonnet-4-6")!;
const agyModel = getBundledModels("antigravity-cli").find(model => model.api === "antigravity-acp")!;
const neverProvider = "test-cold-fork-provider";
const neverModel: Model = { ...agyModel, provider: neverProvider, api: neverProvider as Model["api"] };

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	setRuntimeProviderRule(neverProvider, undefined);
});

describe("side-turn-cache gating", () => {
	it("gates speculative/bridge handoff on turn-end/never and idle-timer handoff on never", () => {
		setRuntimeProviderRule(neverProvider, { "side-turn-cache": "never" });

		const handoffSettings = cfgCompaction.get(
			Settings.isolated({
				"compaction.methodOrder": ["handoff", "soft"],
				"compaction.idleMethodOrder": ["handoff", "shake"],
			}),
		);

		// Speculation / bridge handoff requires mid-turn cache ("always").
		expect(resolveSpeculationMethod(claudeModel, handoffSettings)).toBe("handoff");
		expect(resolveSpeculationMethod(agyModel, handoffSettings)).toBeUndefined();
		// A never model's threshold pass skips the handoff, so its next method speculates.
		expect(resolveSpeculationMethod(neverModel, handoffSettings)).toBe("soft");
		const handoffOnly = cfgCompaction.get(Settings.isolated({ "compaction.methodOrder": ["handoff"] }));
		expect(resolveSpeculationMethod(neverModel, handoffOnly)).toBeUndefined();

		// Prefix-free / non-forked `soft` speculation is unaffected.
		const softSettings = cfgCompaction.get(Settings.isolated({ "compaction.methodOrder": ["soft"] }));
		expect(resolveSpeculationMethod(agyModel, softSettings)).toBe("soft");
		expect(resolveSpeculationMethod(neverModel, softSettings)).toBe("soft");

		// Idle-timer handoff requires turn-end cache ("always" | "turn-end").
		const agyIdle = resolveIdleCompactionPlan(agyModel, handoffSettings);
		expect(agyIdle.armsIdleTimer).toBe(true);
		expect(agyIdle.warmPrefixMethods).toEqual(["handoff"]);

		const neverIdle = resolveIdleCompactionPlan(neverModel, handoffSettings);
		expect(neverIdle.armsIdleTimer).toBe(false);
		expect(neverIdle.warmPrefixMethods).toEqual([]);
		expect(neverIdle.coldResumeMethods).toEqual(["shake"]);

		// The live session stays warm where forks never are: idle handoff arms, and a threshold pass keeps it.
		setRuntimeProviderRule(neverProvider, { "side-turn-cache": "never", "handoff-session": "live" });
		expect(resolveIdleCompactionPlan(neverModel, handoffSettings).warmPrefixMethods).toEqual(["handoff"]);
		expect(resolveSpeculationMethod(neverModel, handoffSettings)).toBeUndefined();
	});

	it("skips composer predictions on never models while keeping turn-end models active", () => {
		setRuntimeProviderRule(neverProvider, { "side-turn-cache": "never" });

		const runFor = (model: Model): number => {
			let calls = 0;
			const sessionManager = SessionManager.inMemory();
			const assistant = createAssistantMessage("Done.");
			const viewSession = {
				model,
				thinkingLevel: ThinkingLevel.Off,
				isStreaming: false,
				isCompacting: false,
				messages: [assistant],
				sessionManager,
				ephemeralMaxTokensPreservesRequest: () => false,
				runEphemeralTurn: async (_args: EphemeralTurnOptions): Promise<EphemeralTurnResult> => {
					calls++;
					return { replyText: "run tests", assistantMessage: assistant, messages: [] };
				},
			} as unknown as AgentViewSession;
			const controller = new ComposerPredictionController({
				settings: Settings.isolated({ "composer.predictions": true }),
				viewSession,
				focusedAgentId: undefined,
				composer: new Composer(),
			});
			controller.request();
			controller.cancel();
			return calls;
		};

		expect(runFor(agyModel)).toBe(1);
		expect(runFor(neverModel)).toBe(0);
	});

	it("skips completion probes when the subagent model cannot cache mid-turn side turns", async () => {
		vi.useFakeTimers();
		setRuntimeProviderRule(neverProvider, { "side-turn-cache": "never" });

		const probeModel = async (model: Model): Promise<number> => {
			let calls = 0;
			const controller = new AbortController();
			const session = {
				isStreaming: true,
				model,
				agent: { state: { streamMessage: undefined } },
				messages: [],
				sessionManager: SessionManager.inMemory(),
				runEphemeralTurn: async () => {
					calls++;
					return { replyText: '{"pct": 50}', assistantMessage: createAssistantMessage('{"pct": 50}') };
				},
			};
			startCompletionProbe({
				session: () =>
					session as unknown as Parameters<typeof startCompletionProbe>[0]["session"] extends () => infer R
						? R
						: never,
				signal: controller.signal,
				onEstimate: () => undefined,
			});
			await vi.advanceTimersByTimeAsync(2 * 60_000);
			controller.abort();
			return calls;
		};

		expect(await probeModel(claudeModel)).toBe(1);
		expect(await probeModel(agyModel)).toBe(0);
		expect(await probeModel(neverModel)).toBe(0);
	});

	it("skips idle recaps on never models while keeping turn-end models active", async () => {
		vi.useFakeTimers();
		setRuntimeProviderRule(neverProvider, { "side-turn-cache": "never" });

		const runRecap = async (model: Model): Promise<number> => {
			let calls = 0;
			let listener: ((event: { type: string; messages?: unknown[] }) => void) | undefined;
			const assistant = createAssistantMessage("Implemented the fix.");
			const sessionManager = SessionManager.inMemory();
			const session = {
				model,
				settings: Settings.isolated({
					"recap.enabled": true,
					"recap.idleSeconds": 1,
					"compaction.idleEnabled": false,
				}),
				messages: [assistant],
				sessionManager,
				isRunActive: false,
				isStreaming: false,
				isCompacting: false,
				isSessionTransitioning: false,
				isBackgroundCompacting: false,
				isRetrying: false,
				hasAdmittedSubmission: false,
				isWaitingForExternalInput: false,
				queuedMessageCount: 0,
				promptCacheEntry: undefined,
				subscribe: (fn: typeof listener) => {
					listener = fn;
					return () => {
						listener = undefined;
					};
				},
				waitForRunEnd: async () => undefined,
				waitForAdmittedSubmissions: async () => undefined,
				getGoalModeState: () => undefined,
				getTodoPhases: () => [],
				getContextUsage: () => undefined,
				isSpotlightCompactionAvailable: () => false,
				runIdleCompaction: async () => undefined,
				runEphemeralTurn: async () => {
					calls++;
					return { replyText: "Fixed it.", assistantMessage: assistant };
				},
			} as unknown as IdleMaintenanceSession;
			const maintenance = new IdleMaintenance(session, {});
			try {
				listener?.({ type: "agent_end", messages: [assistant] });
				await Promise.resolve();
				await Promise.resolve();
				await vi.advanceTimersByTimeAsync(2_000);
			} finally {
				maintenance.dispose();
			}
			return calls;
		};

		expect(await runRecap(agyModel)).toBe(1);
		expect(await runRecap(neverModel)).toBe(0);
	});
});
