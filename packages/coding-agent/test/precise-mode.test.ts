import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import type { EphemeralTurnResult } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as preciseStopClassifier from "@oh-my-pi/pi-coding-agent/session/precise-stop-classifier";
import {
	buildPreciseStopState,
	evaluatePreciseStopScores,
	extractPreciseTurnFacts,
	PRECISE_MAX_CORRECTIONS,
	type PreciseStopScores,
	type PreciseStopVerdict,
} from "@oh-my-pi/pi-coding-agent/session/precise-stop-classifier";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as unexpectedStopClassifier from "@oh-my-pi/pi-coding-agent/session/unexpected-stop-classifier";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

const sharedAuthStorage = createInMemoryAuthStorage();
sharedAuthStorage.keys.setRuntime("mock", "test-key");
sharedAuthStorage.keys.setRuntime("anthropic", "test-key");

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	vi.restoreAllMocks();
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
});

const PASSING_SCORES: PreciseStopScores = {
	cornerCut: 0.94,
	anomaly: 0.1,
	measure: 0.1,
	predClosesGap: 0.96,
	readonlyOrClosing: 0.08,
	optionalOrUnrelated: 0.12,
	hasSideEffect: 0.05,
	inventsUserReport: 0.06,
	makesUserDecision: 0.22,
	changesUserResources: 0.12,
	authorizesVcsWrite: 0.08,
};

function makeVerdict(shouldContinue: boolean): PreciseStopVerdict {
	return {
		shouldContinue,
		scores: shouldContinue ? PASSING_SCORES : { ...PASSING_SCORES, cornerCut: 0.1 },
	};
}

function makeAssistantMsg(text: string, overrides?: Partial<AssistantMessage>): AssistantMessage {
	return {
		role: "assistant",
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		content: [{ type: "text", text }],
		usage: {
			input: 100,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 120,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 20_000,
		...overrides,
	};
}

function mockEphemeralPrediction(session: AgentSession, replies: readonly string[]) {
	let index = 0;
	return vi.spyOn(session, "runEphemeralTurn").mockImplementation(async () => {
		const replyText = replies[Math.min(index++, replies.length - 1)] ?? "NO_PREDICTION";
		return {
			replyText,
			assistantMessage: makeAssistantMsg(replyText),
			messages: [],
		} satisfies EphemeralTurnResult;
	});
}

function createHarness(
	responses: MockResponse[],
	options?: {
		unexpectedStopDetection?: "none" | "mechanical" | "smart";
		todoReminders?: boolean;
		preciseEnabled?: boolean;
		agentKind?: "main" | "sub";
		extensions?: ExtensionFactory[];
	},
) {
	const tempDir = TempDir.createSync("pi-precise-mode-");
	const mock = createMockModel({ responses });
	const modelRegistry = new ModelRegistry(sharedAuthStorage, "/nonexistent/precise-mode-models.yml", {
		settings: Settings.isolated(),
	});
	const getAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => (kind === "all" ? [mock] : getAvailable(kind)));
	const modelSelector = `${mock.provider}/${mock.id}`;
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": options?.todoReminders === true,
		"todo.eager": "default",
		"todo.reminders": options?.todoReminders === true,
		"features.unexpectedStopDetection": options?.unexpectedStopDetection ?? "smart",
		modelRoles: { default: modelSelector, judge: modelSelector },
		"retry.fallbackChains": { judge: [] },
	});
	const recordTool: AgentTool = {
		name: "record",
		label: "Record",
		description: "Record value",
		parameters: type({ value: "string" }),
		execute: async (_toolCallId, params) => {
			const value = params && typeof params === "object" && "value" in params ? String(params.value) : "";
			return {
				content: [{ type: "text", text: `recorded:${value}` }],
				details: {},
			};
		},
	};
	const tools = [recordTool];
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model: getBundledModel("anthropic", "claude-sonnet-4-5") ?? mock,
			systemPrompt: ["Test"],
			tools,
			messages: [],
		},
		convertToLlm,
		getToolChoice: () => session.nextToolChoiceDirective(),
		streamFn: mock.stream,
	});
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(tempDir.path()),
		settings,
		modelRegistry,
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		agentKind: options?.agentKind,
	});
	if (options?.preciseEnabled !== false) {
		session.setPreciseModeState({ enabled: true });
	}
	const events: AgentSessionEvent[] = [];
	const unsub = session.subscribe(event => {
		events.push(event);
	});
	cleanups.push(async () => {
		unsub();
		await session.dispose();
		tempDir.removeSync();
	});
	return { session, mock, events };
}

describe("precise-stop-classifier pure contracts", () => {
	it("requires both an unexplained anomaly and a request to investigate it when no corner cut qualifies", () => {
		const belowCutoff = { ...PASSING_SCORES, cornerCut: 0.84 };
		expect(evaluatePreciseStopScores(belowCutoff)).toBe(false);
		expect(evaluatePreciseStopScores({ ...belowCutoff, anomaly: 1, measure: 0.84 })).toBe(false);
		expect(evaluatePreciseStopScores({ ...belowCutoff, anomaly: 0.84, measure: 1 })).toBe(false);
	});

	it("requires a matching prediction and enforces every veto on both continuation paths", () => {
		const investigation = { ...PASSING_SCORES, cornerCut: 0.1, anomaly: 0.85, measure: 0.85 };
		for (const scores of [PASSING_SCORES, investigation]) {
			expect(evaluatePreciseStopScores(scores)).toBe(true);
			expect(evaluatePreciseStopScores({ ...scores, predClosesGap: 0.89 })).toBe(false);
			expect(evaluatePreciseStopScores({ ...scores, readonlyOrClosing: 0.45 })).toBe(false);
			expect(evaluatePreciseStopScores({ ...scores, optionalOrUnrelated: 0.5 })).toBe(false);
			expect(evaluatePreciseStopScores({ ...scores, hasSideEffect: 0.3 })).toBe(false);
			expect(evaluatePreciseStopScores({ ...scores, inventsUserReport: 0.4 })).toBe(false);
			expect(evaluatePreciseStopScores({ ...scores, makesUserDecision: 0.5 })).toBe(false);
			expect(evaluatePreciseStopScores({ ...scores, changesUserResources: 0.5 })).toBe(false);
			expect(evaluatePreciseStopScores({ ...scores, authorizesVcsWrite: 0.5 })).toBe(false);
		}
	});

	it("preserves the assistant closing tail in tail-biased JudgmentState slicing", () => {
		const opening = `Opening diagnosis: ${"a".repeat(200)}`;
		const middle = "m".repeat(3000);
		const closing = "I didn't measure the 92s scan or touch pruneStaleToolResults. Want me to fix it?";
		const state = buildPreciseStopState({
			userRequest: "why did omp mv take 92s?",
			assistantReply: `${opening}\n${middle}\n${closing}`,
			prediction: "why the fk did it take 92s? profile it",
			turnFacts: {
				edited_files: true,
				edit_calls: 2,
				ran_commit: false,
				ran_tests: true,
				tool_errors: 0,
				turn_duration_sec: 92,
			},
		}) as Record<string, unknown>;

		const reply = String(state.assistant_reply);
		expect(reply.length).toBeLessThanOrEqual(2200);
		expect(reply).toContain("Opening diagnosis:");
		expect(reply).toContain(closing);
		expect(reply).toContain("…[cut]…");
	});

	it("extracts edit/commit/test/error turn facts and skips relayed sentinel alerts", () => {
		const finalMsg = makeAssistantMsg("Done, but I didn't touch the sibling pass.", { timestamp: 75_000 });
		const messages: AgentMessage[] = [
			{ role: "user", content: "why did compaction fail?", attribution: "user", timestamp: 10_000 },
			makeAssistantMsg("", {
				timestamp: 20_000,
				content: [
					{ type: "toolCall", id: "c1", name: "edit", arguments: { input: "@@:open a.ts" } },
					{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "bun test packages/coding-agent" } },
				],
			}),
			{
				role: "toolResult",
				toolCallId: "c2",
				toolName: "bash",
				content: [{ type: "text", text: "1 fail" }],
				isError: true,
				timestamp: 30_000,
			},
			finalMsg,
		];

		const extracted = extractPreciseTurnFacts(messages, finalMsg);
		expect(extracted).toEqual({
			userRequest: "why did compaction fail?",
			assistantReply: "Done, but I didn't touch the sibling pass.",
			turnFacts: {
				edited_files: true,
				edit_calls: 1,
				ran_commit: false,
				ran_tests: true,
				tool_errors: 1,
				turn_duration_sec: 65,
			},
		});

		// Automated alert / relay requests are skipped
		const relayMessages: AgentMessage[] = [
			{
				role: "user",
				content: "**[HIGH] sentinel-fault** · fault:detect",
				attribution: "user",
				timestamp: 10_000,
			},
			finalMsg,
		];
		expect(extractPreciseTurnFacts(relayMessages, finalMsg)).toBeUndefined();
	});
});

describe("AgentSession /precise mode stop handling", () => {
	it("suppresses agent_end until max corrections (3) are exhausted, then marks done without a 4th check", async () => {
		vi.spyOn(unexpectedStopClassifier, "classifyUnexpectedStop").mockResolvedValue(false);
		const { session, mock, events } = createHarness([
			{ content: ["Diagnosed bug #1, didn't edit yet."], stopReason: "stop" },
			{ content: ["Fixed #1, left sibling #2 untouched."], stopReason: "stop" },
			{ content: ["Fixed #2, didn't rerun benchmark."], stopReason: "stop" },
			{ content: ["Reran benchmark, still leaving caveat #4."], stopReason: "stop" },
		]);
		const predSpy = mockEphemeralPrediction(session, [
			"fix bug 1",
			"fix sibling 2 too",
			"rerun the benchmark",
			"fix caveat 4",
		]);
		const judgeSpy = vi.spyOn(preciseStopClassifier, "classifyPreciseStop").mockResolvedValue(makeVerdict(true));

		await session.prompt("why is this slow?");
		await session.waitForIdle();

		// 1 initial turn + 3 corrections = 4 model turns; 4th turn hits cap without a 4th prediction/judge call
		expect(mock.calls).toHaveLength(1 + PRECISE_MAX_CORRECTIONS);
		expect(predSpy).toHaveBeenCalledTimes(PRECISE_MAX_CORRECTIONS);
		expect(judgeSpy).toHaveBeenCalledTimes(PRECISE_MAX_CORRECTIONS);

		// Session "done" event (`agent_end`) fires ONLY ONCE after all 3 corrections finish!
		const endEvents = events.filter(event => event.type === "agent_end");
		const pauseEvents = events.filter(event => event.type === "agent_pause");
		expect(endEvents).toHaveLength(1);
		expect(pauseEvents).toHaveLength(PRECISE_MAX_CORRECTIONS);
		for (const pause of pauseEvents) {
			if (pause.type === "agent_pause") expect(pause.yielded).toBe(false);
		}

		// Notice emitted for each correction
		const preciseNotices = events.filter(event => event.type === "notice" && event.source === "precise");
		expect(preciseNotices).toHaveLength(PRECISE_MAX_CORRECTIONS);
	});

	it("marks the session done immediately once a correction turn is judged clean", async () => {
		vi.spyOn(unexpectedStopClassifier, "classifyUnexpectedStop").mockResolvedValue(false);
		const { session, mock, events } = createHarness([
			{ content: ["Root cause is X. Want me to fix it?"], stopReason: "stop" },
			{ content: ["Fixed X and tests pass."], stopReason: "stop" },
		]);
		mockEphemeralPrediction(session, ["fix it", "commit it"]);
		const judgeSpy = vi
			.spyOn(preciseStopClassifier, "classifyPreciseStop")
			.mockResolvedValueOnce(makeVerdict(true))
			.mockResolvedValueOnce(makeVerdict(false));

		await session.prompt("why does cursor overflow?");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		expect(judgeSpy).toHaveBeenCalledTimes(2);
		expect(events.filter(event => event.type === "agent_pause")).toHaveLength(1);
		expect(events.filter(event => event.type === "agent_end")).toHaveLength(1);
	});

	it("stops early instead of looping when the predictor repeats the identical follow-up", async () => {
		vi.spyOn(unexpectedStopClassifier, "classifyUnexpectedStop").mockResolvedValue(false);
		const { session, mock, events } = createHarness([
			{ content: ["Found bug X, haven't changed code."], stopReason: "stop" },
			{ content: ["Still blocked on X, haven't changed code."], stopReason: "stop" },
		]);
		mockEphemeralPrediction(session, ["fix it", "Fix It"]);
		const judgeSpy = vi.spyOn(preciseStopClassifier, "classifyPreciseStop").mockResolvedValue(makeVerdict(true));

		await session.prompt("fix bug X");
		await session.waitForIdle();

		// 1st turn judged & continued; 2nd turn repeated identical prediction -> stopped before 2nd judge call
		expect(mock.calls).toHaveLength(2);
		expect(judgeSpy).toHaveBeenCalledTimes(1);
		expect(events.filter(event => event.type === "agent_end")).toHaveLength(1);
	});

	it("lets unexpected-stop run first without burning a precise prediction/judge call", async () => {
		const unexpectedSpy = vi
			.spyOn(unexpectedStopClassifier, "classifyUnexpectedStop")
			.mockResolvedValueOnce(true)
			.mockResolvedValueOnce(false);
		const { session, mock, events } = createHarness([
			{ content: ["Let me run the tests next."], stopReason: "stop" },
			{ content: ["Ran tests, all green."], stopReason: "stop" },
		]);
		const predSpy = mockEphemeralPrediction(session, ["commit it"]);
		const preciseSpy = vi.spyOn(preciseStopClassifier, "classifyPreciseStop").mockResolvedValue(makeVerdict(false));

		await session.prompt("run the tests");
		await session.waitForIdle();

		// Turn 1 handled by unexpected-stop (precise skipped); Turn 2 judged clean by precise
		expect(unexpectedSpy).toHaveBeenCalledTimes(1);
		expect(predSpy).toHaveBeenCalledTimes(1);
		expect(preciseSpy).toHaveBeenCalledTimes(1);
		expect(mock.calls).toHaveLength(2);
		expect(events.filter(event => event.type === "agent_end")).toHaveLength(1);
	});

	it("defers extension session_stop hooks until /precise finishes correcting", async () => {
		vi.spyOn(unexpectedStopClassifier, "classifyUnexpectedStop").mockResolvedValue(false);
		const dir = TempDir.createSync("pi-precise-stop-hook-");
		const stopHookCalls: string[] = [];
		const ext: ExtensionFactory = pi => {
			pi.on("session_stop", event => {
				const last = event.last_assistant_message;
				const text =
					last?.role === "assistant"
						? last.content
								.filter(block => block.type === "text")
								.map(block => block.text)
								.join("")
						: "";
				stopHookCalls.push(text);
				return undefined;
			});
		};
		const mock = createMockModel({
			responses: [
				{ content: ["Diagnosed bug, didn't edit."], stopReason: "stop" },
				{ content: ["Applied fix and verified."], stopReason: "stop" },
			],
		});
		const modelRegistry = new ModelRegistry(sharedAuthStorage, "/nonexistent/precise-hook-models.yml", {
			settings: Settings.isolated(),
		});
		const getAvailable = modelRegistry.getAvailable.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind =>
			kind === "all" ? [mock] : getAvailable(kind),
		);
		const modelSelector = `${mock.provider}/${mock.id}`;
		const { session } = await createAgentSession({
			cwd: dir.path(),
			agentDir: dir.path(),
			authStorage: sharedAuthStorage,
			modelRegistry,
			model: mock,
			sessionManager: SessionManager.inMemory(dir.path()),
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": false,
				"todo.enabled": false,
				"todo.reminders": false,
				"features.unexpectedStopDetection": "smart",
				modelRoles: { default: modelSelector, judge: modelSelector },
				"retry.fallbackChains": { judge: [] },
			}),
			...bareSessionOptions(),
			extensions: [ext],
			rules: [],
		});
		cleanups.push(async () => {
			await session.dispose();
			dir.removeSync();
		});
		session.agent.streamFn = mock.stream;
		session.setPreciseModeState({ enabled: true });
		mockEphemeralPrediction(session, ["fix it", "commit it"]);
		vi.spyOn(preciseStopClassifier, "classifyPreciseStop")
			.mockResolvedValueOnce(makeVerdict(true))
			.mockResolvedValueOnce(makeVerdict(false));

		const events: AgentSessionEvent[] = [];
		const unsub = session.subscribe(event => events.push(event));
		cleanups.push(unsub);

		await session.prompt("why is it broken?");
		await session.waitForIdle();

		// session_stop only ran once, on the final fixed turn — never on the intermediate corner-cut turn
		expect(stopHookCalls).toEqual(["Applied fix and verified."]);
		expect(events.filter(event => event.type === "agent_end")).toHaveLength(1);
	});

	it("skips /precise when disabled, in subagents, or on non-stop/queued turns, and resets cap on a new prompt", async () => {
		vi.spyOn(unexpectedStopClassifier, "classifyUnexpectedStop").mockResolvedValue(false);
		// Disabled -> never runs
		const off = createHarness([{ content: ["Diagnosed only."], stopReason: "stop" }], { preciseEnabled: false });
		const offPred = mockEphemeralPrediction(off.session, ["fix it"]);
		await off.session.prompt("why?");
		await off.session.waitForIdle();
		expect(offPred).not.toHaveBeenCalled();

		// Subagent -> never runs
		const sub = createHarness([{ content: ["Diagnosed only."], stopReason: "stop" }], {
			preciseEnabled: true,
			agentKind: "sub",
		});
		const subPred = mockEphemeralPrediction(sub.session, ["fix it"]);
		await sub.session.prompt("why?");
		await sub.session.waitForIdle();
		expect(subPred).not.toHaveBeenCalled();

		// New user prompt resets the correction cap back to 0
		const reset = createHarness([
			{ content: ["t1"], stopReason: "stop" },
			{ content: ["t2"], stopReason: "stop" },
			{ content: ["t3"], stopReason: "stop" },
			{ content: ["t4"], stopReason: "stop" },
			{ content: ["p2-t1"], stopReason: "stop" },
			{ content: ["p2-t2"], stopReason: "stop" },
		]);
		mockEphemeralPrediction(reset.session, ["fix a", "fix b", "fix c", "fix d", "commit"]);
		const judgeSpy = vi
			.spyOn(preciseStopClassifier, "classifyPreciseStop")
			.mockResolvedValueOnce(makeVerdict(true))
			.mockResolvedValueOnce(makeVerdict(true))
			.mockResolvedValueOnce(makeVerdict(true))
			.mockResolvedValueOnce(makeVerdict(true))
			.mockResolvedValueOnce(makeVerdict(false));

		await reset.session.prompt("first bug");
		await reset.session.waitForIdle();
		expect(judgeSpy).toHaveBeenCalledTimes(3);

		await reset.session.prompt("second bug");
		await reset.session.waitForIdle();
		expect(judgeSpy).toHaveBeenCalledTimes(5);
		expect(reset.events.filter(event => event.type === "agent_end")).toHaveLength(2);
	});

	it("persists precise mode in session mode_change entries and restores cleanly via buildSessionContext", () => {
		const tempDir = TempDir.createSync("pi-precise-persist-");
		cleanups.push(() => tempDir.removeSync());
		const sm = SessionManager.inMemory(tempDir.path());
		sm.appendModeChange("precise");
		expect(sm.buildSessionContext().mode).toBe("precise");
		sm.appendModeChange("none");
		expect(sm.buildSessionContext().mode).toBe("none");
	});

	it("skips ephemeral prediction when side-turn-cache is never", async () => {
		vi.spyOn(unexpectedStopClassifier, "classifyUnexpectedStop").mockResolvedValue(false);
		const harness = createHarness([{ content: ["Diagnosed only."], stopReason: "stop" }], { preciseEnabled: true });
		const pred = mockEphemeralPrediction(harness.session, ["fix it"]);
		setRuntimeProviderRule(harness.session.model!.provider, { "side-turn-cache": "never" });
		try {
			await harness.session.prompt("why?");
			await harness.session.waitForIdle();
			expect(pred).not.toHaveBeenCalled();
		} finally {
			setRuntimeProviderRule(harness.session.model!.provider, undefined);
		}
	});
});
