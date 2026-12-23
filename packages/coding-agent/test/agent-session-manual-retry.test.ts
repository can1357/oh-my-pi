import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentOptions, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, ToolCall } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { createInputContext } from "./helpers/tcodingagen16";

const model = getBundledModel("anthropic", "claude-sonnet-4-5");
const refusal: MockResponse = {
	stopReason: "error",
	stopDetails: { type: "refusal", category: "cyber", explanation: "Declined." },
	errorMessage: "Refusal (cyber): Declined.",
};
// The stream fails after a tool call streamed; the loop appends a synthetic result for the unrun call.
const stalledWrite: MockResponse = {
	content: [{ type: "toolCall", name: "write", arguments: { path: "plan.md", content: "x" } }],
	stopReason: "error",
	errorMessage: "OpenAI completions stream stalled while waiting for the next event",
};

const isAssistant = (message: AgentMessage): message is AssistantMessage => message.role === "assistant";
const user = (content: string): AgentMessage => ({ role: "user", content, timestamp: Date.now() });
const assistant = (overrides: Partial<AssistantMessage>): AssistantMessage => ({
	...createAssistantMessage(""),
	content: [],
	...overrides,
});
const abortedBoundary = () =>
	assistant({ content: [{ type: "text", text: "" }], stopReason: "aborted", errorMessage: "Interrupted by user" });

/** Esc during tool execution: the tool-calling turn, its result, then the aborted boundary. */
function interruptedToolTurn(name: string, args: Record<string, unknown>, resultText: string, isError = true) {
	return [
		assistant({ content: [{ type: "toolCall", id: "call_1", name, arguments: args }], stopReason: "toolUse" }),
		{
			role: "toolResult",
			toolCallId: "call_1",
			toolName: name,
			content: [{ type: "text", text: resultText }],
			isError,
			timestamp: Date.now(),
		},
		abortedBoundary(),
	] satisfies AgentMessage[];
}

const valueSchema = type({ value: type("string") });
function recordingTool(name: string, executed: string[]): AgentTool<typeof valueSchema, { value: string }> {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: valueSchema,
		async execute(_toolCallId, params) {
			executed.push(params.value);
			return { content: [{ type: "text", text: `ok:${params.value}` }], details: params };
		},
	};
}

function bareTool(name: string, execute: AgentTool["execute"]): AgentTool {
	return { name, label: name, description: `${name} tool`, parameters: type({}), execute };
}

function lastAgentMessage(session: AgentSession): AssistantMessage {
	const message = session.agent.state.messages.at(-1);
	if (message?.role !== "assistant") throw new Error("Expected trailing assistant message");
	return message;
}

/** A reply that streams `block` (if any), then hangs until the user interrupts it. */
function hangingReply(
	block: "text" | "toolCall" | undefined,
	signal: AbortSignal | undefined,
	started: () => void,
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const partial = assistant({ stopReason: "stop" });
	stream.push({ type: "start", partial });
	if (block === "text") {
		partial.content.push({ type: "text", text: "DISCARDED" });
		stream.push({ type: "text_start", contentIndex: 0, partial });
		stream.push({ type: "text_delta", contentIndex: 0, delta: "DISCARDED", partial });
	} else if (block === "toolCall") {
		const toolCall: ToolCall = { type: "toolCall", id: "cut_call", name: "probe", arguments: { value: "DISCARDED" } };
		partial.content.push(toolCall);
		stream.push({ type: "toolcall_start", contentIndex: 0, partial });
		stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
	}
	signal?.addEventListener(
		"abort",
		() => stream.push({ type: "error", reason: "aborted", error: { ...partial, stopReason: "aborted" } }),
		{ once: true },
	);
	started();
	return stream;
}

/** What a request carries, without per-load bookkeeping. */
const wire = (messages: AgentMessage[]) =>
	convertToLlm(messages).map((message: Message) => ({
		role: message.role,
		content: message.content,
		...(message.role === "toolResult" ? { toolCallId: message.toolCallId } : {}),
	}));

type StartOptions = Pick<AgentOptions, "getToolChoice" | "convertToLlm" | "streamFn"> & {
	tools?: AgentTool[];
	messages?: AgentMessage[];
	sessionManager?: SessionManager;
};

describe("AgentSession manual retry", () => {
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const sessions: AgentSession[] = [];

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
	});

	afterAll(() => authStorage.close());

	function startSession(
		mock: MockModel,
		{ tools = [], messages = [], sessionManager = SessionManager.inMemory(), ...agentOptions }: StartOptions = {},
	): AgentSession {
		const agent = new Agent({
			getApiKey: requested => `${requested.provider}-test-key`,
			initialState: { model, systemPrompt: ["Test"], tools, messages },
			streamFn: mock.stream,
			...agentOptions,
		});
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"retry.enabled": false,
				"retry.modelFallback": false,
			}),
			modelRegistry,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		});
		session.subscribe(() => {});
		sessions.push(session);
		return session;
	}

	async function prompt(session: AgentSession, text: string): Promise<void> {
		await session.prompt(text);
		await session.waitForIdle();
	}

	it.each([
		{
			failure: "a thrown request",
			response: { throw: "manual retry test failure" },
			tail: "assistant",
			aborted: false,
		},
		{ failure: "a mid-tool-call stream stall", response: stalledWrite, tail: "toolResult", aborted: true },
	] satisfies Array<{ failure: string; response: MockResponse; tail: AgentMessage["role"]; aborted: boolean }>)(
		"replaces the turn failed by $failure with a fresh attempt",
		async ({ response, tail, aborted }) => {
			const mock = createMockModel({ responses: [response, { content: ["recovered"], stopReason: "stop" }] });
			const session = startSession(mock);
			await prompt(session, "fail once");

			const messages = session.agent.state.messages;
			expect(messages.at(-1)?.role).toBe(tail);
			expect(messages.findLast(isAssistant)?.stopReason).toBe("error");
			expect(session.hasAbortedToolCallTail).toBe(aborted);

			await expect(session.retry()).resolves.toBe(true);
			await session.waitForIdle();
			expect(mock.calls).toHaveLength(2);
			expect(lastAgentMessage(session).stopReason).toBe("stop");
			expect(lastAgentMessage(session).content).toContainEqual({ type: "text", text: "recovered" });
		},
	);

	it.each(["retry", "new", "clear", "tree"])("handles a pruned refusal before %s", async action => {
		const mock = createMockModel({
			responses: [
				{ content: ["previous answer"], stopReason: "stop" },
				refusal,
				{ content: ["retried answer"], stopReason: "stop" },
			],
		});
		const session = startSession(mock);
		await prompt(session, "first prompt");
		const previousLeaf = session.sessionManager.getLeafId();
		if (!previousLeaf) throw new Error("Expected the previous answer to be persisted");

		await prompt(session, "second prompt");
		expect(session.getLastAssistantMessage()?.stopReason).toBe("error");
		expect(session.agent.state.messages.at(-1)?.role).toBe("user");
		expect(
			session.sessionManager
				.buildSessionContext({ transcript: true })
				.messages.some(message => message.role === "assistant" && message.stopReason === "error"),
		).toBe(false);

		if (action === "retry") {
			await expect(session.retry()).resolves.toBe(true);
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(3);
			const request = mock.calls[2].context.messages;
			expect(request.filter(message => message.role === "user").map(message => message.content)).toEqual([
				[{ type: "text", text: "first prompt" }],
				[{ type: "text", text: "second prompt" }],
			]);
			expect(request.filter(message => message.role === "assistant").map(message => message.content)).toEqual([
				[{ type: "text", text: "previous answer" }],
			]);
			expect(session.getLastAssistantMessage()?.content).toEqual([{ type: "text", text: "retried answer" }]);
		} else if (action === "new") {
			await session.newSession();
		} else if (action === "clear") {
			await session.resetSessionContext();
		} else {
			await session.navigateTree(previousLeaf, { summarize: false });
		}

		await expect(session.retry()).resolves.toBe(false);
		expect(mock.calls).toHaveLength(action === "retry" ? 3 : 2);
	});

	it("prunes a refused turn together with the synthetic results of its unrun tool calls", async () => {
		const mock = createMockModel({
			responses: [
				{
					...refusal,
					content: [{ type: "toolCall", id: "refused-call", name: "read", arguments: { path: "a.txt" } }],
				},
				{ content: ["next answer"], stopReason: "stop" },
			],
		});
		const session = startSession(mock);
		await prompt(session, "refused prompt");
		expect(session.getLastAssistantMessage()?.stopReason).toBe("error");
		expect(session.agent.state.messages.map(message => message.role)).toEqual(["user"]);
		expect(session.hasAbortedToolCallTail).toBe(true);

		await prompt(session, "next prompt");
		expect(mock.calls[1].context.messages.map(message => message.role)).toEqual(["user", "user"]);
		expect(session.hasAbortedToolCallTail).toBe(false);
	});

	it("returns false when the trailing assistant turn succeeded", async () => {
		const mock = createMockModel({ responses: [{ content: ["already done"], stopReason: "stop" }] });
		const session = startSession(mock);
		await prompt(session, "succeed");

		await expect(session.retry()).resolves.toBe(false);
		expect(mock.calls).toHaveLength(1);
		expect(lastAgentMessage(session).content).toContainEqual({ type: "text", text: "already done" });
	});

	it.each([
		{
			tail: "an errored tool result",
			messages: interruptedToolTurn("bash", { command: "ls" }, "aborted"),
			expected: true,
		},
		// The tool completed; the abort only killed the next model call.
		{
			tail: "a completed tool result",
			messages: interruptedToolTurn("bash", { command: "ls" }, "ok", false),
			expected: false,
		},
		{ tail: "no tool activity", messages: [abortedBoundary()], expected: false },
	])("reports hasAbortedToolCallTail=$expected for an aborted boundary after $tail", ({ messages, expected }) => {
		const session = startSession(createMockModel(), { messages: [user("run the tool"), ...messages] });
		expect(session.hasAbortedToolCallTail).toBe(expected);
	});

	it("re-executes the aborted tool call instead of re-issuing it via the model", async () => {
		const executed: string[] = [];
		// One response only: the retry must re-run the tool directly, spending the
		// single model call on the continuation after the fresh result.
		const mock = createMockModel({ responses: [{ content: ["done after replay"], stopReason: "stop" }] });
		const session = startSession(mock, {
			tools: [recordingTool("probe", executed)],
			messages: [
				user("run the probe"),
				...interruptedToolTurn("probe", { value: "again" }, "Execution interrupted"),
			],
		});

		await expect(session.retry()).resolves.toBe(true);
		await session.waitForIdle();

		expect(executed).toEqual(["again"]);
		expect(mock.calls).toHaveLength(1);
		const messages = session.agent.state.messages;
		expect(messages.map(message => message.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
		const replayResult = messages[2];
		if (replayResult.role !== "toolResult") throw new Error("Expected replayed tool result");
		expect(replayResult.isError).not.toBe(true);
		expect(replayResult.content).toContainEqual({ type: "text", text: "ok:again" });
		expect(lastAgentMessage(session).content).toContainEqual({ type: "text", text: "done after replay" });
	});

	const probeCall = (id: string, value: string): MockResponse => ({
		content: [{ type: "toolCall", id, name: "probe", arguments: { value } }],
	});

	it.each([
		{
			ending: "the loop aborts after the forced turns",
			// The reminded turn and all three forced turns call `probe` instead.
			failedTurns: [
				probeCall("call_1", "first"),
				probeCall("call_2", "second"),
				probeCall("call_3", "third"),
				probeCall("call_4", "refused"),
			],
		},
		{
			ending: "the forced turn after a refusal fails",
			failedTurns: [
				probeCall("call_1", "refused"),
				{ content: [], stopReason: "error", errorMessage: "invalid_request_error: bad request" },
			],
		},
	] satisfies Array<{ ending: string; failedTurns: MockResponse[] }>)(
		"does not replay a call the soft tool requirement refused when retrying after $ending",
		async ({ failedTurns }) => {
			const executed: string[] = [];
			let pending = true;
			const resolveTool = bareTool("resolve", async () => {
				pending = false;
				return { content: [{ type: "text", text: "resolved" }] };
			});
			const mock = createMockModel({
				responses: [
					...failedTurns,
					{ content: [{ type: "toolCall", id: "call_5", name: "resolve", arguments: {} }] },
					{ content: ["done"], stopReason: "stop" },
				],
			});
			const session = startSession(mock, {
				tools: [recordingTool("probe", executed), resolveTool],
				getToolChoice: () =>
					pending
						? {
								soft: true,
								id: "preview-1",
								toolName: "resolve",
								reminder: [user("Resolve the pending preview.")],
							}
						: undefined,
			});

			await session.prompt("rename the greeting");
			expect(lastAgentMessage(session).stopReason).toBe("error");
			// The turn's last tool results are refusals, not tools that died mid-run, so no retry hint.
			expect(session.hasAbortedToolCallTail).toBe(false);

			await expect(session.retry()).resolves.toBe(true);
			await session.waitForIdle();
			expect(executed).toEqual([]);
			expect(pending).toBe(false);
			expect(lastAgentMessage(session).content).toContainEqual({ type: "text", text: "done" });
		},
	);

	it("retries an aborted tool-call turn past a background-job result folded in after the interrupt (#17266)", async () => {
		const executed: string[] = [];
		const mock = createMockModel({ responses: [{ content: ["retried with job result"], stopReason: "stop" }] });
		// The user cancelled `ask`, then a background job finished while idle and
		// its async-result was folded in behind the aborted boundary.
		const session = startSession(mock, {
			tools: [recordingTool("ask", executed)],
			messages: [
				user("start the job, then ask me"),
				...interruptedToolTurn("ask", { value: "which?" }, "Ask tool was cancelled by the user"),
				{
					role: "custom",
					customType: "async-result",
					content: "Background job bg_1 finished: build ok",
					display: true,
					timestamp: Date.now(),
				},
			],
		});

		expect(session.hasAbortedToolCallTail).toBe(true);
		await expect(session.retry()).resolves.toBe(true);
		await session.waitForIdle();

		// A tool replay would cut the job result out of history; the retry
		// re-attempts the model call with the result still in context instead.
		expect(executed).toEqual([]);
		expect(mock.calls).toHaveLength(1);
		const messages = session.agent.state.messages;
		expect(messages.map(message => message.role)).toEqual(["user", "assistant", "toolResult", "custom", "assistant"]);
		const delivery = messages[3];
		expect(delivery.role === "custom" ? delivery.customType : undefined).toBe("async-result");
		expect(lastAgentMessage(session).content).toContainEqual({ type: "text", text: "retried with job result" });
	});

	it("does not offer or start a retry of the persisted failed tool call before /clear", async () => {
		const mock = createMockModel({ responses: [stalledWrite] });
		const session = startSession(mock);
		await prompt(session, "discard this write");
		expect(session.hasAbortedToolCallTail).toBe(true);

		await session.resetSessionContext();

		expect(session.hasAbortedToolCallTail).toBe(false);
		await expect(session.retry()).resolves.toBe(false);
	});

	it("retries a persisted failed turn after rebuilding provider context", async () => {
		const mock = createMockModel({
			responses: [stalledWrite, { content: ["recovered after session reopen"], stopReason: "stop" }],
		});
		const sessionManager = SessionManager.inMemory();
		const original = startSession(mock, { sessionManager });
		await prompt(original, "write before reopen");
		expect(original.agent.state.messages.findLast(isAssistant)?.stopReason).toBe("error");

		const reopenedManager = SessionManager.inMemory();
		reopenedManager.restoreState(sessionManager.captureState());
		// The failed tool-call turn AND its synthetic tool result both leave provider
		// context: a stranded tool result with no tool_use is rejected by converters.
		const restoredMessages = reopenedManager.buildSessionContext().messages;
		expect(restoredMessages.map(message => message.role)).toEqual(["user"]);
		const transcriptMessages = reopenedManager.buildSessionContext({ transcript: true }).messages;
		expect(transcriptMessages.at(-1)?.role).toBe("toolResult");
		expect(transcriptMessages.findLast(isAssistant)?.stopReason).toBe("error");

		const session = startSession(mock, { sessionManager: reopenedManager, messages: restoredMessages });
		// The tail predicate falls back to the persisted display transcript (mirrors retry()).
		expect(session.hasAbortedToolCallTail).toBe(true);
		await expect(session.retry()).resolves.toBe(true);
		await session.waitForIdle();
		expect(session.agent.state.messages.map(message => message.role)).toEqual(["user", "assistant"]);
		expect(mock.calls).toHaveLength(2);
		expect(lastAgentMessage(session).stopReason).toBe("stop");
		expect(lastAgentMessage(session).content).toContainEqual({
			type: "text",
			text: "recovered after session reopen",
		});
	});

	describe("a user-interrupted reply that /retry discarded stays discarded after reopening", () => {
		const tempDirs: string[] = [];

		afterEach(async () => {
			vi.restoreAllMocks();
			for (const dir of tempDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
		});

		type Step = MockResponse | "text" | "toolCall" | "silent";

		/** A file-backed session whose model calls follow `steps`; hanging steps wait for Esc. */
		async function startScripted(steps: Step[]) {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "manual-retry-"));
			tempDirs.push(dir);
			const sessionManager = SessionManager.create(dir, dir);
			const mock = createMockModel();
			const started: Array<PromiseWithResolvers<void>> = steps.map(() => Promise.withResolvers<void>());
			let calls = 0;
			let probes = 0;
			const sent: Array<ReturnType<typeof wire>> = [];
			const session = startSession(mock, {
				sessionManager,
				convertToLlm,
				tools: [
					bareTool("probe", async () => {
						probes++;
						throw new Error("probe failed");
					}),
				],
				streamFn: (requested, context, options) => {
					const index = calls++;
					sent.push(wire(context.messages));
					const step = steps[Math.min(index, steps.length - 1)];
					if (typeof step === "string") {
						return hangingReply(step === "silent" ? undefined : step, options?.signal, () =>
							started[index]?.resolve(),
						);
					}
					mock.push(step);
					return mock.stream(requested, context, options);
				},
			});

			async function escape(index: number, run: Promise<unknown>) {
				await started[index]!.promise;
				// Let the loop consume the streamed block before interrupting it.
				await Bun.sleep(10);
				await session.abort({ reason: USER_INTERRUPT_LABEL });
				await run.catch(() => {});
				await session.waitForIdle();
			}

			/** The request a reload builds, on the file's own leaf or on the branch ending at `leafId`. */
			async function reopenedRequest(leafId?: string) {
				await sessionManager.flush();
				const reopened = await SessionManager.open(sessionManager.getSessionFile()!, dir);
				if (leafId) reopened.branch(leafId);
				const messages = reopened.buildSessionContext().messages;
				await reopened.close();
				return wire(messages);
			}

			return {
				session,
				sessionManager,
				escape,
				reopenedRequest,
				sent,
				requests: () => calls,
				toolRuns: () => probes,
			};
		}

		function expectDiscarded(rebuilt: ReturnType<typeof wire>, session: AgentSession) {
			expect(JSON.stringify(rebuilt)).not.toContain("DISCARDED");
			// Never persisted or never replayed: empty-stop reminders and contentless failed turns.
			const live = wire(session.agent.state.messages).filter(
				message => message.role !== "developer" && !(message.role === "assistant" && message.content.length === 0),
			);
			expect(rebuilt.filter(message => message.role !== "assistant" || message.content.length > 0)).toEqual(live);
		}

		it.each([
			{ ending: "a provider refusal", response: refusal },
			{
				ending: "a context overflow",
				response: { stopReason: "error", errorMessage: "prompt is too long: 300000 tokens > 200000 maximum" },
			},
			{
				ending: "only empty stops",
				response: { content: [], stopReason: "stop", usage: { output: 0, cacheRead: 100 } },
			},
		] satisfies Array<{ ending: string; response: MockResponse }>)(
			"when the retry ends in $ending",
			async ({ response }) => {
				const { session, escape, reopenedRequest } = await startScripted(["text", response]);
				await escape(0, session.prompt("explain"));
				expect(JSON.stringify(session.agent.state.messages)).toContain("DISCARDED");

				await expect(session.retry()).resolves.toBe(true);
				await session.waitForIdle();

				expectDiscarded(await reopenedRequest(), session);
			},
		);

		it("keeps the reply on a sibling branch that was taken before /retry", async () => {
			const { session, sessionManager, escape, reopenedRequest, sent } = await startScripted([
				"text",
				{ content: ["follow-up answer"], stopReason: "stop" },
				{ content: ["retried answer"], stopReason: "stop" },
			]);
			await escape(0, session.prompt("explain"));
			const reply = sessionManager
				.getBranch()
				.find(entry => entry.type === "message" && entry.message.role === "assistant");
			if (!reply) throw new Error("Expected the interrupted reply to be persisted");
			await prompt(session, "follow-up");
			const siblingLeaf = sessionManager.getLeafId();
			if (!siblingLeaf) throw new Error("Expected the follow-up branch to be persisted");

			await session.navigateTree(reply.id, { summarize: false });
			await expect(session.retry()).resolves.toBe(true);
			await session.waitForIdle();

			const [, siblingRequest, retryRequest] = sent;
			expect(JSON.stringify(siblingRequest)).toContain("DISCARDED");
			expect(JSON.stringify(retryRequest)).not.toContain("DISCARDED");
			// Each rebuild is its branch's live request followed by the reply that request got.
			expect((await reopenedRequest()).slice(0, -1)).toEqual(retryRequest);
			expect((await reopenedRequest(siblingLeaf)).slice(0, -1)).toEqual(siblingRequest);
		});

		/** Fail the next atomic replace of a session file; appends still reach disk. */
		function failNextPublish() {
			vi.spyOn(FileSessionStorage.prototype, "renameSync").mockImplementationOnce(() => {
				throw new Error("disk full");
			});
		}

		it("keeps the reply and sends nothing when recording the /retry fails", async () => {
			const { session, sessionManager, escape, requests, reopenedRequest } = await startScripted(["text", "silent"]);
			await escape(0, session.prompt("explain"));
			await sessionManager.flush();
			failNextPublish();

			await expect(session.retry()).rejects.toThrow("disk full");
			// Well past the 1ms delay of a scheduled continuation.
			await Bun.sleep(50);
			await session.waitForIdle();

			expect(requests()).toBe(1);
			const live = wire(session.agent.state.messages);
			expect(JSON.stringify(live)).toContain("DISCARDED");
			expect(wire(sessionManager.buildSessionContext().messages)).toEqual(live);
			expect(await reopenedRequest()).toEqual(live);
		});

		it("shows an error for an F5 retry that cannot be recorded", async () => {
			const { session, sessionManager, escape, requests } = await startScripted(["text", "silent"]);
			await escape(0, session.prompt("explain"));
			await sessionManager.flush();
			failNextPublish();
			const showError = vi.fn();
			const controller = { ctx: { viewSession: session, showError, showStatus: vi.fn() } };

			await InputController.prototype.handleRetry.call(controller as unknown as InputController);
			await session.waitForIdle();

			expect(showError).toHaveBeenCalledTimes(1);
			expect(showError).toHaveBeenCalledWith(expect.stringContaining("disk full"));
			expect(requests()).toBe(1);
		});

		it("keeps the draft and shows an error for a focused follow-up /retry that cannot be recorded", async () => {
			const { session, sessionManager, escape, requests } = await startScripted(["text", "silent"]);
			await escape(0, session.prompt("explain"));
			await sessionManager.flush();
			failNextPublish();
			const t = createInputContext({ ctx: { viewSession: session, focusedAgentId: "Worker", collabGuest: false } });
			const controller = new InputController(t.ctx);
			t.editor.setText("/retry");

			await expect(controller.handleFollowUp()).resolves.toBeUndefined();
			await session.waitForIdle();

			expect(t.ctx.showError).toHaveBeenCalledWith(expect.stringContaining("disk full"));
			expect(t.editor.text()).toBe("/retry");
			expect(requests()).toBe(1);
		});

		/** Hold the next atomic replace of a session file until the returned release runs. */
		function holdNextPublish() {
			const held = Promise.withResolvers<void>();
			const writing = Promise.withResolvers<void>();
			const publish = FileSessionStorage.prototype.writeLinesAtomic;
			vi.spyOn(FileSessionStorage.prototype, "writeLinesAtomic").mockImplementationOnce(async function (
				this: FileSessionStorage,
				...args
			) {
				writing.resolve();
				await held.promise;
				return publish.apply(this, args);
			});
			return { writing: writing.promise, release: () => held.resolve() };
		}

		it("leaves a branch navigated to while /retry is being recorded intact", async () => {
			const { session, sessionManager, escape, requests } = await startScripted([
				"text",
				{ content: ["follow-up answer"], stopReason: "stop" },
			]);
			await escape(0, session.prompt("explain"));
			const reply = sessionManager
				.getBranch()
				.find(entry => entry.type === "message" && entry.message.role === "assistant");
			if (!reply) throw new Error("Expected the interrupted reply to be persisted");
			await prompt(session, "follow-up");
			const siblingLeaf = sessionManager.getLeafId();
			if (!siblingLeaf) throw new Error("Expected the follow-up branch to be persisted");
			await session.navigateTree(reply.id, { summarize: false });
			await sessionManager.flush();
			const { writing, release } = holdNextPublish();

			const retried = session.retry();
			await writing;
			await session.navigateTree(siblingLeaf, { summarize: false });
			release();
			await expect(retried).resolves.toBe(true);
			await session.waitForIdle();

			expect(JSON.stringify(wire(session.agent.state.messages))).toContain("DISCARDED");
			expect(wire(session.agent.state.messages)).toEqual(wire(sessionManager.buildSessionContext().messages));
			expect(requests()).toBe(2);
		});

		it("keeps a prompt that arrives while /retry is being recorded", async () => {
			const { session, sessionManager, escape, requests, reopenedRequest } = await startScripted([
				"text",
				{ content: ["next answer"], stopReason: "stop" },
			]);
			await escape(0, session.prompt("explain"));
			await sessionManager.flush();
			const { writing, release } = holdNextPublish();

			const retried = session.retry();
			await writing;
			await prompt(session, "next prompt");
			release();
			await expect(retried).resolves.toBe(true);
			await Bun.sleep(50);
			await session.waitForIdle();

			const live = wire(session.agent.state.messages);
			expect(JSON.stringify(live)).toContain("next prompt");
			expect(JSON.stringify(live)).toContain("next answer");
			expect(JSON.stringify(live)).not.toContain("DISCARDED");
			expect(requests()).toBe(2);
			expect(await reopenedRequest()).toEqual(live);
		});

		it("when Esc lands in the same tick as /retry", async () => {
			const { session, escape, reopenedRequest, requests } = await startScripted(["text", "silent"]);
			await escape(0, session.prompt("explain"));

			const retried = session.retry();
			await session.abort({ reason: USER_INTERRUPT_LABEL });
			await expect(retried).resolves.toBe(true);
			await session.waitForIdle();

			expect(requests()).toBe(1);
			expectDiscarded(await reopenedRequest(), session);
		});

		it("when a second Esc cuts the retry before any reply", async () => {
			const { session, escape, reopenedRequest } = await startScripted(["text", "silent"]);
			await escape(0, session.prompt("explain"));

			await expect(session.retry()).resolves.toBe(true);
			await escape(1, session.waitForIdle());

			expectDiscarded(await reopenedRequest(), session);
		});

		it("drops an interrupted tool call together with its result", async () => {
			const { session, escape, reopenedRequest } = await startScripted(["toolCall", refusal]);
			await escape(0, session.prompt("run it"));
			expect(session.agent.state.messages.map(message => message.role)).toEqual(["user", "assistant", "toolResult"]);

			await expect(session.retry()).resolves.toBe(true);
			await session.waitForIdle();

			const rebuilt = await reopenedRequest();
			expect(rebuilt.map(message => message.role)).toEqual(["user"]);
			expectDiscarded(rebuilt, session);
		});

		it("when a tool replay is interrupted before anything follows", async () => {
			const { session, escape, reopenedRequest } = await startScripted([
				{ content: [{ type: "toolCall", id: "call_1", name: "probe", arguments: {} }] },
				"text",
			]);
			await escape(1, session.prompt("run it"));

			await expect(session.retry()).resolves.toBe(true);
			await session.abort({ reason: USER_INTERRUPT_LABEL });
			await session.waitForIdle();

			// The file still holds the failed results the replay stripped, so they return paired with their call.
			const rebuilt = await reopenedRequest();
			expect(rebuilt.map(message => message.role)).toEqual(["user", "assistant", "toolResult"]);
			expect(JSON.stringify(rebuilt)).not.toContain("DISCARDED");
		});

		it("when Esc lands in the same tick as a tool-replay /retry", async () => {
			const { session, escape, reopenedRequest, requests, toolRuns } = await startScripted([
				{ content: [{ type: "toolCall", id: "call_1", name: "probe", arguments: {} }] },
				"text",
			]);
			await escape(1, session.prompt("run it"));

			const retried = session.retry();
			await session.abort({ reason: USER_INTERRUPT_LABEL });
			await retried;
			await session.waitForIdle();

			expect(requests()).toBe(2);
			expect(toolRuns()).toBe(1);
			expect(JSON.stringify(await reopenedRequest())).not.toContain("DISCARDED");
		});
	});

	it("lets an idle aside start a turn after the user resumes an interrupted run with retry", async () => {
		const firstRunStarted = Promise.withResolvers<void>();
		let probeRuns = 0;
		const probeTool = bareTool("probe", async (_toolCallId, _params, signal) => {
			probeRuns++;
			if (probeRuns === 1) {
				// Blocks until the user interrupt aborts it, like a pending `ask`.
				const aborted = Promise.withResolvers<never>();
				signal?.addEventListener("abort", () => aborted.reject(new Error("aborted")), { once: true });
				firstRunStarted.resolve();
				await aborted.promise;
			}
			return { content: [{ type: "text", text: "probed" }] };
		});
		const mock = createMockModel({
			handler: context => {
				const transcript = JSON.stringify(context.messages);
				if (transcript.includes("LATE_ASIDE")) return { content: ["handled late aside"] };
				if (context.messages.at(-1)?.role === "user") {
					return { content: [{ type: "toolCall", name: "probe", arguments: {} }] };
				}
				if (transcript.includes("probed")) return { content: ["done after retry"] };
				// The interrupted run's follow-up call after the aborted tool; the abort cancels it.
				return { content: ["unreachable"], delayMs: 60_000 };
			},
		});
		const session = startSession(mock, { tools: [probeTool], convertToLlm });

		// The user presses Esc while the tool runs, then resumes with /retry.
		const run = session.prompt("run the probe");
		await firstRunStarted.promise;
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await run.catch(() => {});
		await session.waitForIdle();
		await expect(session.retry()).resolves.toBe(true);
		await session.waitForIdle();
		expect(probeRuns).toBe(2);
		expect(lastAgentMessage(session).content).toContainEqual({ type: "text", text: "done after retry" });

		// The resumed run finished; a late aside must wake the agent, not stay folded
		// as if the earlier interrupt were still in effect.
		const dispatched = await session.sendCustomMessage(
			{ customType: "ext-aside", content: "LATE_ASIDE", display: false, attribution: "agent" },
			{ deliverAs: "aside" },
		);
		await session.waitForIdle();

		expect(dispatched).toBe(true);
		expect(mock.calls.filter(call => JSON.stringify(call.context.messages).includes("LATE_ASIDE"))).toHaveLength(1);
		expect(lastAgentMessage(session).content).toContainEqual({ type: "text", text: "handled late aside" });
	});
});
