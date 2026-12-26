import { afterAll, afterEach, describe, expect, it, type Mock, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as unexpectedStopClassifier from "@oh-my-pi/pi-coding-agent/session/unexpected-stop-classifier";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { COLLAB_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-wire";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

type Mode = "none" | "mechanical" | "smart";

const recordToolSchema = type({ value: type("string") });
const recordTool: AgentTool<typeof recordToolSchema, { value: string }> = {
	name: "record",
	label: "Record",
	description: "Record a value",
	parameters: recordToolSchema,
	async execute(_toolCallId, params) {
		return { content: [{ type: "text", text: `recorded:${params.value}` }], details: { value: params.value } };
	},
};

const cleanups: (() => Promise<void>)[] = [];
const sharedAuthStorage = createInMemoryAuthStorage();
sharedAuthStorage.keys.setRuntime("mock", "test-key");
sharedAuthStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(sharedAuthStorage);

afterAll(() => sharedAuthStorage.close());
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups) await cleanup();
	cleanups.length = 0;
});

const recordCall = (value: string, id: string): MockResponse => ({
	content: [{ type: "toolCall", id, name: "record", arguments: { value } }],
	stopReason: "toolUse",
});
const textStop = (text: string): MockResponse => ({ content: [{ type: "text", text }], stopReason: "stop" });
const thinkingStop = (thinking: string): MockResponse => ({
	content: [{ type: "thinking", thinking, thinkingSignature: "reasoning_content" }],
	stopReason: "stop",
});
const reasoningLengthStop: MockResponse = {
	content: [{ type: "thinking", thinking: "planning", thinkingSignature: "reasoning_content" }],
	stopReason: "length",
};
const lengthStopToolCall = (id: string): MockResponse => ({ ...recordCall(id, id), stopReason: "length" });
const partialTextError: MockResponse = {
	content: ["partial answer"],
	stopReason: "error",
	errorMessage: "503 overloaded_error: provider returned error",
};
const PREMATURE = "Looks like that command syntax didn't work right — let me verify differently.";
const OPTIONS_ANSWER = "Option 1 is simpler. If you want it, I will start by finding where the flag is set.";
const COMPARE_REQUEST = "Compare the two options. Do not change anything yet.";

interface HarnessOptions {
	mode?: Mode;
	unexpectedStopJudgeTimeoutMs?: number;
	lengthRecovery?: boolean;
	autoRetry?: boolean;
}

function createHarness(
	responses: MockResponse[],
	{ mode, unexpectedStopJudgeTimeoutMs, lengthRecovery = false, autoRetry = false }: HarnessOptions = {},
) {
	const tempDir = TempDir.createSync("pi-unexpected-stop-guard-");
	const mock = createMockModel({ responses });
	const getAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => (kind === "all" ? [mock] : getAvailable(kind)));
	const modelSelector = `${mock.provider}/${mock.id}`;
	const settings = Settings.isolated({
		"compaction.enabled": lengthRecovery,
		"retry.enabled": autoRetry,
		"retry.baseDelayMs": 1,
		"todo.enabled": false,
		"todo.eager": "default",
		"todo.reminders": false,
		...(mode ? { "features.unexpectedStopDetection": mode } : {}),
		modelRoles: { default: modelSelector, judge: modelSelector },
		"retry.fallbackChains": { judge: [] },
	});
	const tools = [recordTool as AgentTool];
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			// Length-stop recovery only acts on turns from the session's own model.
			model: lengthRecovery ? mock : (getBundledModel("anthropic", "claude-sonnet-4-5") ?? mock),
			systemPrompt: ["Test"],
			tools,
			messages: [],
		},
		convertToLlm,
		getToolChoice: () => session.nextToolChoiceDirective(),
		streamFn: mock.stream,
	});
	const session: AgentSession = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(tempDir.path()),
		settings,
		modelRegistry,
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		unexpectedStopJudgeTimeoutMs,
	});
	// Only uncommitted partial text is replayed; print mode and subagents buffer it.
	if (autoRetry) session.setTextOutput("buffered");
	cleanups.push(async () => {
		await session.dispose();
		tempDir.removeSync();
	});
	return { session, mock };
}

async function run(responses: MockResponse[], mode?: Mode, prompt = "do the thing") {
	const harness = createHarness(responses, { mode });
	await harness.session.prompt(prompt);
	await harness.session.waitForIdle();
	return harness;
}

const spyClassifier = (verdict: boolean) =>
	vi.spyOn(unexpectedStopClassifier, "classifyUnexpectedStop").mockResolvedValue(verdict);

const assistantText = (session: AgentSession) =>
	JSON.stringify(session.agent.state.messages.filter(message => message.role === "assistant"));
const reminderCount = (session: AgentSession) =>
	session.agent.state.messages.filter(
		message =>
			message.role === "developer" && JSON.stringify(message.content).includes("You said you would continue"),
	).length;

/** Spies the judge model call (classifier and prompt rendering stay real); returns rendered judge prompts. */
function stubJudgeVerdict(verdict: "YES" | "NO"): string[] {
	const judgePrompts: string[] = [];
	vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
		const rendered = JSON.stringify(context);
		const isStopJudgment = rendered.includes("<message>");
		if (isStopJudgment) judgePrompts.push(rendered);
		return {
			stopReason: "stop",
			content: [{ type: "text", text: isStopJudgment ? verdict : "unrelated" }],
		} as never;
	});
	return judgePrompts;
}

async function waitForCall(spy: Mock<(...args: never[]) => unknown>): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (spy.mock.calls.length === 0 && Date.now() < deadline) await Bun.sleep(10);
	expect(spy).toHaveBeenCalledTimes(1);
}

describe("AgentSession unexpected stop guard", () => {
	it.each<[string, Mode | undefined, MockResponse[], boolean, number, number]>([
		["mode is none", "none", [textStop(PREMATURE)], true, 0, 1],
		["mechanical mode delivered text", undefined, [textStop(PREMATURE)], true, 0, 1],
		["the smart classifier returns false", "smart", [textStop(PREMATURE)], false, 1, 1],
		[
			"the stop contains a tool call",
			"smart",
			[recordCall("alpha", "call-record-alpha"), { content: ["tool path complete"], stopReason: "aborted" }],
			false,
			0,
			2,
		],
		[
			"the stop reason is not stop",
			"smart",
			[{ content: ["I should continue but hit the length limit"], stopReason: "length" }],
			true,
			0,
			1,
		],
	])("does not continue when %s", async (_case, mode, responses, verdict, classifierCalls, modelCalls) => {
		const spy = spyClassifier(verdict);
		const { session, mock } = await run(responses, mode);

		expect(spy).toHaveBeenCalledTimes(classifierCalls);
		expect(mock.calls).toHaveLength(modelCalls);
		expect(reminderCount(session)).toBe(0);
	});

	it("does not retry after a forced tool call", async () => {
		const spy = spyClassifier(true);
		const harness = createHarness([
			recordCall("alpha", "call-record-forced"),
			{ content: ["recorded"], stopReason: "stop" },
		]);
		harness.session.setForcedToolChoice("record");
		await harness.session.prompt("record alpha");
		await harness.session.waitForIdle();

		expect(harness.mock.calls.map(call => call.options?.toolChoice)).toEqual([
			{ type: "tool", name: "record" },
			"none",
		]);
		expect(spy).not.toHaveBeenCalled();
		expect(reminderCount(harness.session)).toBe(0);
	});

	it.each<[string, Mode | undefined, string[], "stop" | "aborted"]>([
		["by default (mechanical)", undefined, ["思考中..."], "stop"],
		["across consecutive thinking-only stops", undefined, ["first", "second", "third"], "stop"],
		["when the signed thinking is empty", undefined, [""], "stop"],
		["directly in smart mode", "smart", [" 响应"], "aborted"],
	])("retries thinking-only stops %s without classification", async (_case, mode, thoughts, finalReason) => {
		const spy = spyClassifier(false);
		const { session, mock } = await run(
			[...thoughts.map(thinkingStop), { content: ["finished"], stopReason: finalReason }],
			mode,
		);

		expect(spy).not.toHaveBeenCalled();
		expect(mock.calls).toHaveLength(thoughts.length + 1);
		expect(assistantText(session)).toContain("finished");
		expect(reminderCount(session)).toBe(thoughts.length);
		// The signed reasoning stays in context so the continuation replays it.
		expect(session.agent.state.messages.find(message => message.role === "assistant")?.content).toMatchObject([
			{ type: "thinking", thinking: thoughts[0], thinkingSignature: "reasoning_content" },
		]);
	});

	async function runLengthRecovery(responses: MockResponse[], { autoRetry }: Pick<HarnessOptions, "autoRetry"> = {}) {
		vi.spyOn(logger, "warn").mockImplementation(() => {});
		const harness = createHarness(responses, { lengthRecovery: true, autoRetry });
		const errorNotices: string[] = [];
		harness.session.subscribe(event => {
			if (event.type === "notice" && event.level === "error") errorNotices.push(event.message);
		});
		await harness.session.prompt("do the thing");
		await harness.session.waitForIdle();
		return { ...harness, errorNotices };
	}

	it("keeps recovering when tool-call turns separate reasoning-only length stops", async () => {
		const { session, mock, errorNotices } = await runLengthRecovery([
			reasoningLengthStop,
			recordCall("one", "call-one"),
			reasoningLengthStop,
			recordCall("two", "call-two"),
			reasoningLengthStop,
			recordCall("three", "call-three"),
			reasoningLengthStop,
			textStop("final answer"),
		]);

		expect(errorNotices).toEqual([]);
		expect(mock.calls).toHaveLength(8);
		expect(assistantText(session)).toContain("final answer");
	});

	it("still gives up on consecutive reasoning-only length stops after a tool-call turn", async () => {
		const { mock, errorNotices } = await runLengthRecovery([
			reasoningLengthStop,
			recordCall("one", "call-one"),
			reasoningLengthStop,
			reasoningLengthStop,
			reasoningLengthStop,
			reasoningLengthStop,
			textStop("never requested"),
		]);

		expect(mock.calls).toHaveLength(6);
		expect(errorNotices).toEqual([expect.stringContaining("Length-stop recovery gave up after 3 consecutive")]);
	});

	it("still gives up when retried mid-stream errors separate reasoning-only length stops", async () => {
		const { mock, errorNotices } = await runLengthRecovery(
			[
				reasoningLengthStop,
				partialTextError,
				reasoningLengthStop,
				partialTextError,
				reasoningLengthStop,
				partialTextError,
				reasoningLengthStop,
				textStop("never requested"),
			],
			{ autoRetry: true },
		);

		expect(mock.calls).toHaveLength(7);
		expect(errorNotices).toEqual([expect.stringContaining("Length-stop recovery gave up after 3 consecutive")]);
	});

	it("still gives up when truncated tool calls separate reasoning-only length stops", async () => {
		const { mock, errorNotices } = await runLengthRecovery([
			reasoningLengthStop,
			lengthStopToolCall("call-one"),
			reasoningLengthStop,
			lengthStopToolCall("call-two"),
			reasoningLengthStop,
			lengthStopToolCall("call-three"),
			reasoningLengthStop,
			textStop("never requested"),
		]);

		expect(mock.calls).toHaveLength(7);
		expect(errorNotices).toEqual([expect.stringContaining("Length-stop recovery gave up after 3 consecutive")]);
	});

	it("caps unexpected stop retries at three attempts", async () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { session, mock } = await run(["1", "2", "3", "4"].map(thinkingStop), "smart");

		expect(mock.calls).toHaveLength(4);
		expect(reminderCount(session)).toBe(3);
		expect(warnSpy).toHaveBeenCalled();
	});

	it.each<[string, (session: AgentSession) => Promise<unknown>, string, string]>([
		[
			"a collab peer's prompt, the operator's latest request",
			session =>
				session.promptCustomMessage({
					customType: COLLAB_PROMPT_MESSAGE_TYPE,
					content: "Rename the flag to strictMode.",
					display: true,
					details: { from: "web" },
					attribution: "user",
				}),
			"Rename the flag to strictMode.",
			"Compare the two options.",
		],
		[
			"an agent-attributed prompt, the operator's earlier typed request",
			session => session.prompt("Request budget low.", { attribution: "agent" }),
			"Compare the two options.",
			"Request budget low.",
		],
	])(
		"judges each text-only stop against the request, the second following %s",
		async (_case, send, request, notRequest) => {
			const judgePrompts = stubJudgeVerdict("NO");
			const { session, mock } = await run(
				[textStop(OPTIONS_ANSWER), textStop("Both are ready. If you want, I will apply one next.")],
				"smart",
				COMPARE_REQUEST,
			);
			// The first stop is judged against the typed request, and a complete answer ends the turn.
			expect(judgePrompts[0]).toContain("<request>");
			expect(judgePrompts[0]).toContain(COMPARE_REQUEST);
			expect(judgePrompts[0]).toContain("If you want it, I will start by finding where the flag is set.");
			expect(mock.calls).toHaveLength(1);
			expect(reminderCount(session)).toBe(0);
			await send(session);
			await session.waitForIdle();

			expect(judgePrompts).toHaveLength(2);
			expect(judgePrompts[1]).toContain(request);
			expect(judgePrompts[1]).not.toContain(notRequest);
		},
	);

	it("continues a premature stop once and ends on the nudged no-op reply", async () => {
		const judgePrompts = stubJudgeVerdict("YES");
		const { session, mock } = await run(
			[
				textStop("Found the bug in the parser. Let me run the tests now."),
				textStop("That was the full answer; I will run the tests when you ask."),
				textStop("unreachable third turn"),
			],
			"smart",
		);

		expect(judgePrompts).toHaveLength(1);
		expect(mock.calls).toHaveLength(2);
		expect(reminderCount(session)).toBe(1);
		expect(assistantText(session)).not.toContain("unreachable third turn");
	});

	/** Classifier held until `release`; mirrors the real one by yielding no verdict once its signal aborts. */
	function slowJudge() {
		const verdict = Promise.withResolvers<boolean | undefined>();
		const judge: { signal?: AbortSignal } = {};
		const spy = vi
			.spyOn(unexpectedStopClassifier, "classifyUnexpectedStop")
			.mockImplementation(async (_text, deps) => {
				judge.signal = deps.signal;
				const result = await verdict.promise;
				return deps.signal?.aborted === true ? undefined : result;
			});
		return { spy, judge, release: (value: boolean | undefined) => verdict.resolve(value) };
	}

	// Real delays: the judge budget is a real timer inside the session; the injected budgets stand in for the 15s default.
	it.each([
		["nudges a second turn when the verdict lands within the judge budget", 5000, false, 2, 1],
		["drops the verdict when the judge budget elapses first", 100, true, 1, 0],
	])("%s", async (_case, budget, expectAborted, modelCalls, reminders) => {
		const { spy, judge, release } = slowJudge();
		const { session, mock } = createHarness(
			[textStop(PREMATURE), { content: ["verified, all green"], stopReason: "stop" }],
			{ mode: "smart", unexpectedStopJudgeTimeoutMs: budget },
		);

		const pending = session.prompt("do the thing");
		try {
			await waitForCall(spy);
			await Bun.sleep(200);
			expect(judge.signal?.aborted).toBe(expectAborted);
			// A late verdict plus any later stop must not resurrect a timed-out turn.
			spy.mockResolvedValue(false);
			release(true);
			await pending;
			await session.waitForIdle();
		} finally {
			release(undefined);
		}

		expect(spy).toHaveBeenCalledTimes(1);
		expect(mock.calls).toHaveLength(modelCalls);
		expect(reminderCount(session)).toBe(reminders);
	});

	it("drops the nudge when the session aborts during a slow judge wait", async () => {
		// Esc must settle promptly (not hold the abort drain for the full budget) and must not schedule a retry.
		const { spy, release } = slowJudge();
		const { session, mock } = createHarness([textStop(PREMATURE)], { mode: "smart" });

		const pending = session.prompt("do the thing");
		try {
			await waitForCall(spy);
			const aborted = session.abort();
			release(true);
			await aborted;
			await pending;
			await session.waitForIdle();
		} finally {
			release(undefined);
		}

		expect(mock.calls).toHaveLength(1);
		expect(reminderCount(session)).toBe(0);
	}, 30000);

	it("settles a triggered wake's thinking-only stop silently when acceptTerminalEmptyStop is set", async () => {
		const { session, mock } = createHarness([thinkingStop("noted the notification")], "mechanical");

		const started = await session.sendCustomMessage(
			{ customType: "wake-test", content: "Background notification", display: false, attribution: "agent" },
			{ triggerTurn: true, acceptTerminalEmptyStop: true },
		);
		await session.waitForIdle();

		expect(started).toBe(true);
		// No unexpected-stop retry and no filler reminder for the caller-authorized settle.
		expect(mock.calls).toHaveLength(1);
		expect(reminderCount(session)).toBe(0);
		// The accepted settle prunes the assistant turn and the wake message from active context.
		const roles = session.agent.state.messages.map(message => message.role);
		expect(roles).not.toContain("custom");
		expect(roles.at(-1)).not.toBe("assistant");
		// The persisted branch records the accepted settle and drops the wake message.
		const branchEntries = session.sessionManager.getBranch();
		expect(
			branchEntries.some(
				entry =>
					entry.type === "custom" &&
					(entry as { customType?: string }).customType === "accepted-terminal-empty-stop",
			),
		).toBe(true);
		expect(
			branchEntries.some(
				entry => entry.type === "custom_message" && (entry as { customType?: string }).customType === "wake-test",
			),
		).toBe(false);
		expect(
			branchEntries.some(
				entry =>
					entry.type === "message" && (entry as { message?: { role?: string } }).message?.role === "assistant",
			),
		).toBe(false);
	});

	it("retries a triggered wake's thinking-only stop when acceptTerminalEmptyStop is not set", async () => {
		const { session, mock } = createHarness([thinkingStop("drifting"), textStop("finally answered")], "mechanical");

		const started = await session.sendCustomMessage(
			{ customType: "wake-test", content: "Background notification", display: false, attribution: "agent" },
			{ triggerTurn: true },
		);
		await session.waitForIdle();

		expect(started).toBe(true);
		expect(mock.calls).toHaveLength(2);
		expect(reminderCount(session)).toBe(1);
		const entries = session.sessionManager.getEntries();
		// The wake message stays: nothing was accepted, so nothing was pruned.
		expect(
			entries.some(
				entry => entry.type === "custom_message" && (entry as { customType?: string }).customType === "wake-test",
			),
		).toBe(true);
	}, 30000);
});
