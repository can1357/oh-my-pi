import { afterAll, afterEach, describe, expect, it, type Mock, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentEndEvent, SendMessageHandler } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as unexpectedStopClassifier from "@oh-my-pi/pi-coding-agent/session/unexpected-stop-classifier";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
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
const PREMATURE = "Looks like that command syntax didn't work right — let me verify differently.";
const OPTIONS_ANSWER = "Option 1 is simpler. If you want it, I will start by finding where the flag is set.";
const COMPARE_REQUEST = "Compare the two options. Do not change anything yet.";

function createHarness(
	responses: MockHandler[],
	mode?: Mode,
	unexpectedStopJudgeTimeoutMs?: number,
	extension?: { tempDir: TempDir; sessionManager: SessionManager; runner: ExtensionRunner },
) {
	const tempDir = extension?.tempDir ?? TempDir.createSync("pi-unexpected-stop-guard-");
	const mock = createMockModel({ responses });
	const getAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => (kind === "all" ? [mock] : getAvailable(kind)));
	const modelSelector = `${mock.provider}/${mock.id}`;
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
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
			model: getBundledModel("anthropic", "claude-sonnet-4-5") ?? mock,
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
		sessionManager: extension?.sessionManager ?? SessionManager.inMemory(tempDir.path()),
		extensionRunner: extension?.runner,
		settings,
		modelRegistry,
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		unexpectedStopJudgeTimeoutMs,
	});
	cleanups.push(async () => {
		await session.dispose();
		tempDir.removeSync();
	});
	return { session, mock };
}

const notification = {
	customType: "test.notification",
	content: "Informational update only",
	display: true,
	details: { id: "notification-1" },
};

async function createNotificationHarness(responses: MockHandler[]) {
	const tempDir = TempDir.createSync("pi-notification-stop-");
	const sessionManager = SessionManager.inMemory(tempDir.path());
	const runtime = new ExtensionRuntime();
	let send: SendMessageHandler | undefined;
	let sent: Promise<unknown> | undefined;
	const firstEnd = Promise.withResolvers<AgentEndEvent>();
	const ends: AgentEndEvent[] = [];
	const extension = await loadExtensionFromFactory(
		pi => {
			send = pi.sendMessage.bind(pi);
			pi.on("agent_end", event => {
				ends.push(event);
				firstEnd.resolve(event);
			});
		},
		tempDir.path(),
		new EventBus(),
		runtime,
		"notification-test",
	);
	const runner = new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);
	const harness = createHarness(responses, undefined, undefined, { tempDir, sessionManager, runner });
	await initializeExtensions(harness.session, {
		reportSendError: vi.fn(),
		reportRuntimeError: vi.fn(),
		trackExtensionSend: task => {
			sent = task;
		},
	});
	return {
		...harness,
		sendNotification(deliverAs: "followUp" | "nextTurn" = "followUp") {
			if (!send) throw new Error("Extension did not load");
			send(notification, { deliverAs, triggerTurn: true, acceptTerminalEmptyStop: true });
			return sent;
		},
		firstEnd: firstEnd.promise,
		ends,
	};
}

const silentResponses: [string, MockResponse][] = [
	["empty", { content: [], stopReason: "stop", usage: { output: 5 } }],
	["signed thinking-only", { ...thinkingStop("No action needed."), usage: { output: 5 } }],
];

async function run(responses: MockResponse[], mode?: Mode, prompt = "do the thing") {
	const harness = createHarness(responses, mode);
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
	it.each(silentResponses)(
		"settles an opted-in follow-up wake with a %s response without retrying",
		async (_shape, response) => {
			const { session, mock, sendNotification, firstEnd, ends } = await createNotificationHarness([
				response,
				textStop("Later"),
			]);
			await sendNotification();
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(1);
			expect((await firstEnd).completedNotifications).toMatchObject([notification]);
			const history = session.sessionManager.buildSessionContext().messages;
			expect(history.find(message => message.role === "custom")).toMatchObject(notification);
			expect(history.find(message => message.role === "assistant")).toMatchObject({
				content: response.content,
				usage: { output: 5 },
			});

			await session.prompt("A new question");
			await session.waitForIdle();
			expect(mock.calls[1]?.context.messages.filter(message => message.role === "assistant")).toMatchObject(
				response.content?.length ? [{ content: response.content }] : [],
			);
			expect(ends.flatMap(event => event.completedNotifications ?? [])).toMatchObject([notification]);
		},
	);

	it.each(silentResponses)(
		"allows a queued notification's %s stop after the human task finishes",
		async (_shape, response) => {
			const started = Promise.withResolvers<void>();
			const reply = Promise.withResolvers<MockResponse>();
			const { session, mock, sendNotification, firstEnd } = await createNotificationHarness([
				() => {
					started.resolve();
					return reply.promise;
				},
				response,
				textStop("Unexpected retry"),
			]);
			const task = session.prompt("Complete the human task");
			await started.promise;
			await sendNotification();
			reply.resolve(textStop("Human task complete"));
			await task;
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(2);
			expect((await firstEnd).completedNotifications).toMatchObject([notification]);
		},
	);

	it.each(["unfinished human task", "mixed follow-up batch"])("preserves recovery for a %s", async scenario => {
		const started = Promise.withResolvers<void>();
		const reply = Promise.withResolvers<MockResponse>();
		const { session, mock, sendNotification, firstEnd } = await createNotificationHarness([
			() => {
				started.resolve();
				return reply.promise;
			},
			thinkingStop("Still have work to do."),
			textStop("Recovered answer"),
		]);
		session.agent.setFollowUpMode("all");
		const task = session.prompt("Complete the human task");
		await started.promise;
		await sendNotification();
		if (scenario === "mixed follow-up batch") {
			await session.sendUserMessage("Finish this new request too", { deliverAs: "followUp" });
			reply.resolve(textStop("First task complete"));
		} else {
			reply.resolve(thinkingStop("First task unfinished."));
		}
		await task;
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(3);
		expect(reminderCount(session)).toBe(1);
		expect((await firstEnd).completedNotifications).toBeUndefined();
	});

	it.each<[string, MockResponse, number]>([
		["an orphaned tool stop", { content: [], stopReason: "toolUse" }, 2],
		["an aborted stop", { content: [], stopReason: "aborted", errorMessage: "Interrupted by user" }, 1],
		["a provider error", { content: [], stopReason: "error", errorMessage: "Bad request" }, 1],
	])("does not acknowledge %s as a completed notification", async (_shape, response, calls) => {
		const { session, mock, sendNotification, firstEnd } = await createNotificationHarness([
			response,
			textStop("Recovery"),
		]);
		await sendNotification();
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(calls);
		expect((await firstEnd).completedNotifications).toBeUndefined();
	});

	it("does not acknowledge a notification when the session stops before the provider call", async () => {
		const { session, mock, sendNotification, firstEnd, ends } = await createNotificationHarness([textStop("Answer")]);
		const removeGate = session.agent.addBeforeModelCall(() => ({ stop: true }));
		await sendNotification();
		expect(mock.calls).toHaveLength(0);
		removeGate();

		await session.prompt("A new question");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(1);
		expect((await firstEnd).completedNotifications).toBeUndefined();
		expect(ends.flatMap(event => event.completedNotifications ?? [])).toEqual([]);
	});

	it("keeps the silent-stop allowance on a deferred next-turn wake", async () => {
		const started = Promise.withResolvers<void>();
		const reply = Promise.withResolvers<MockResponse>();
		const { session, mock, sendNotification, firstEnd, ends } = await createNotificationHarness([
			() => {
				started.resolve();
				return reply.promise;
			},
			thinkingStop("No action needed."),
			textStop("Unexpected retry"),
		]);
		const task = session.prompt("Complete the human task");
		await started.promise;
		await sendNotification("nextTurn");
		reply.resolve(textStop("Human task complete"));
		await task;
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		await firstEnd;
		expect(ends.flatMap(event => event.completedNotifications ?? [])).toMatchObject([notification]);
	});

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
			"smart",
			budget,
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
		const { session, mock } = createHarness([textStop(PREMATURE)], "smart");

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
});
