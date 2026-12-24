import { afterEach, describe, expect, it, type Mock, setSystemTime, vi } from "bun:test";
import type { AfterToolCallContext, Agent, AgentEvent, AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, AssistantMessageEvent, ToolCall } from "@oh-my-pi/pi-ai";
import type { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { TtsrCoordinator, type TtsrCoordinatorHost } from "@oh-my-pi/pi-coding-agent/session/ttsr-coordinator";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { TtsrTool } from "@oh-my-pi/pi-coding-agent/session/ttsr-outputs";

const CONDITION = "FORBIDDEN";

function makeRule(scope: string): Rule {
	const name = `stream-boundary-${scope.replaceAll(/[^a-z0-9]+/gi, "-")}`;
	return {
		name,
		path: `${name}.md`,
		content: "Test reminder",
		condition: [CONDITION],
		scope: [scope],
		_source: {
			provider: "test",
			providerName: "test",
			path: `${name}.md`,
			level: "project",
		},
	};
}

interface CoordinatorHostBundle {
	host: TtsrCoordinatorHost;
	emitSessionEvent: Mock<(event: AgentSessionEvent) => Promise<void>>;
	followUp: Mock<(message: AgentMessage) => void>;
	hasQueuedMessages: Mock<() => boolean>;
	scheduleAgentContinue: Mock<(options: Parameters<TtsrCoordinatorHost["scheduleAgentContinue"]>[0]) => void>;
	appendMessage: Mock<(message: AgentMessage) => void>;
	replaceMessages: Mock<(messages: AgentMessage[]) => void>;
	waitForIdle: Mock<() => Promise<void>>;
	schedulePostPromptTask: Mock<(task: (signal: AbortSignal) => Promise<void>, options?: { delayMs?: number }) => void>;
}

function makeHost(tools: readonly TtsrTool[] = []): CoordinatorHostBundle {
	const emitSessionEvent = vi.fn(async (_event: AgentSessionEvent) => undefined);
	const followUp = vi.fn((_message: AgentMessage) => undefined);
	const hasQueuedMessages = vi.fn(() => true);
	const appendMessage = vi.fn((_message: AgentMessage) => undefined);
	const state = { messages: [] as AgentMessage[], tools };
	const replaceMessages = vi.fn((messages: AgentMessage[]) => {
		state.messages = messages.slice();
	});
	const waitForIdle = vi.fn(async () => undefined);
	const schedulePostPromptTask = vi.fn(
		(_task: (signal: AbortSignal) => Promise<void>, _options?: { delayMs?: number }) => undefined,
	);
	const scheduleAgentContinue = vi.fn(
		(_options: Parameters<TtsrCoordinatorHost["scheduleAgentContinue"]>[0]) => undefined,
	);
	const host = {
		agent: {
			state,
			abort: vi.fn(),
			followUp,
			hasQueuedMessages,
			appendMessage,
			replaceMessages,
			waitForIdle,
		} as unknown as Agent,
		sessionManager: {
			getCwd: () => "/tmp",
			appendTtsrInjection: vi.fn(),
			appendCustomMessageEntry: vi.fn(),
		} as unknown as SessionManager,
		settings: {} as Settings,
		emitSessionEvent,
		schedulePostPromptTask,
		scheduleAgentContinue,
		promptGeneration: () => 0,
	} as unknown as TtsrCoordinatorHost;
	return {
		host,
		emitSessionEvent,
		followUp,
		hasQueuedMessages,
		scheduleAgentContinue,
		appendMessage,
		replaceMessages,
		waitForIdle,
		schedulePostPromptTask,
	};
}

function assistantMessage(content: unknown[] = []): AgentMessage {
	return { role: "assistant", content, timestamp: Date.now() } as AgentMessage;
}

function update(message: AgentMessage, assistantMessageEvent: AssistantMessageEvent): AgentEvent {
	return {
		type: "message_update",
		message,
		assistantMessageEvent,
	} as unknown as AgentEvent;
}

/**
 * The agent loop turns the first provider `start` of a response into an
 * `AgentEvent` of type `message_start`, which the session routes to
 * `onAssistantMessageStart`; only a later `start` inside the same response
 * reaches `checkMessageUpdate`. Tests call `onAssistantMessageStart` where the
 * session would, so the reset is exercised on the event that actually occurs.
 */
function restart(message: AgentMessage): AgentEvent {
	return update(message, {
		type: "start",
		partial: message as AssistantMessage,
	});
}

function textDelta(message: AgentMessage, delta: string): AgentEvent {
	return update(message, {
		type: "text_delta",
		contentIndex: 0,
		delta,
		partial: message as AssistantMessage,
	});
}

function toolDelta(message: AgentMessage, delta: string): AgentEvent {
	return update(message, {
		type: "toolcall_delta",
		contentIndex: 0,
		delta,
		partial: message as AssistantMessage,
	});
}

function coordinatorFor(scope: string, tools: readonly TtsrTool[] = []) {
	const { host, emitSessionEvent } = makeHost(tools);
	const manager = new TtsrManager({
		enabled: true,
		contextMode: "discard",
		interruptMode: "always",
		repeatMode: "after-gap",
		repeatGap: 0,
	});
	expect(manager.addRule(makeRule(scope))).toBe(true);
	return { coordinator: new TtsrCoordinator(host, manager), emitSessionEvent };
}

describe("TTSR stream buffers", () => {
	it("does not re-queue a deferred rule before its first injection is persisted", async () => {
		const { host, scheduleAgentContinue } = makeHost();
		const manager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "never",
			repeatMode: "after-gap",
			repeatGap: 6,
		});
		expect(manager.addRule(makeRule("text"))).toBe(true);
		const coordinator = new TtsrCoordinator(host, manager);
		const first = assistantMessage();
		const second = assistantMessage();

		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(textDelta(first, CONDITION));
		coordinator.onAssistantMessageEnd({ ...first, stopReason: "stop" } as AssistantMessage);

		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(textDelta(second, CONDITION));
		coordinator.onAssistantMessageEnd({ ...second, stopReason: "stop" } as AssistantMessage);

		expect(host.agent.followUp).toHaveBeenCalledTimes(1);
		const scheduled = scheduleAgentContinue.mock.calls[0]?.[0];
		scheduled?.onSkip?.("should-continue-false");

		const third = assistantMessage();
		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(textDelta(third, CONDITION));
		coordinator.onAssistantMessageEnd({ ...third, stopReason: "stop" } as AssistantMessage);

		expect(host.agent.followUp).toHaveBeenCalledTimes(1);
	});

	it("commits repeatGap on persistence and counts completed turns", async () => {
		const { host, followUp } = makeHost();
		const manager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "never",
			repeatMode: "after-gap",
			repeatGap: 6,
		});
		expect(manager.addRule(makeRule("text"))).toBe(true);
		const coordinator = new TtsrCoordinator(host, manager);
		const first = assistantMessage();

		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(textDelta(first, CONDITION));
		coordinator.onAssistantMessageEnd({ ...first, stopReason: "stop" } as AssistantMessage);
		const delivery = followUp.mock.calls[0]?.[0];
		if (delivery?.role !== "custom") throw new Error("Expected a custom TTSR delivery");
		coordinator.markInjectedFromDetails(delivery.details);

		for (let turn = 0; turn < 5; turn++) coordinator.onTurnEnd();
		const beforeGap = assistantMessage();
		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(textDelta(beforeGap, CONDITION));
		coordinator.onAssistantMessageEnd({ ...beforeGap, stopReason: "stop" } as AssistantMessage);
		expect(host.agent.followUp).toHaveBeenCalledTimes(1);

		coordinator.onTurnEnd();
		const afterGap = assistantMessage();
		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(textDelta(afterGap, CONDITION));
		coordinator.onAssistantMessageEnd({ ...afterGap, stopReason: "stop" } as AssistantMessage);
		expect(host.agent.followUp).toHaveBeenCalledTimes(2);
	});

	it("rolls back only the cancelled deferred delivery", async () => {
		const { host, followUp, scheduleAgentContinue } = makeHost();
		const manager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "never",
			repeatMode: "after-gap",
			repeatGap: 6,
		});
		expect(manager.addRule(makeRule("text"))).toBe(true);
		const coordinator = new TtsrCoordinator(host, manager);
		const queueMatch = async () => {
			const message = assistantMessage();
			coordinator.onAssistantMessageStart();
			await coordinator.checkMessageUpdate(textDelta(message, CONDITION));
			coordinator.onAssistantMessageEnd({ ...message, stopReason: "stop" } as AssistantMessage);
		};

		await queueMatch();
		const firstDelivery = followUp.mock.calls[0]?.[0];
		if (firstDelivery?.role !== "custom") throw new Error("Expected a custom TTSR delivery");
		scheduleAgentContinue.mock.calls[0]?.[0].onSkip?.("stale-generation");
		await queueMatch();
		expect(host.agent.followUp).toHaveBeenCalledTimes(2);

		coordinator.markInjectedFromDetails(firstDelivery.details);
		for (let turn = 0; turn < 6; turn++) coordinator.onTurnEnd();
		await queueMatch();
		expect(host.agent.followUp).toHaveBeenCalledTimes(2);
	});

	it("allows retry when a deferred delivery is no longer queued", async () => {
		const { host, hasQueuedMessages, scheduleAgentContinue } = makeHost();
		const manager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "never",
			repeatMode: "after-gap",
			repeatGap: 6,
		});
		expect(manager.addRule(makeRule("text"))).toBe(true);
		const coordinator = new TtsrCoordinator(host, manager);
		const first = assistantMessage();

		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(textDelta(first, CONDITION));
		coordinator.onAssistantMessageEnd({ ...first, stopReason: "stop" } as AssistantMessage);
		hasQueuedMessages.mockReturnValue(false);
		expect(scheduleAgentContinue.mock.calls[0]?.[0].shouldContinue?.()).toBe(false);

		hasQueuedMessages.mockReturnValue(true);
		const second = assistantMessage();
		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(textDelta(second, CONDITION));
		coordinator.onAssistantMessageEnd({ ...second, stopReason: "stop" } as AssistantMessage);
		expect(host.agent.followUp).toHaveBeenCalledTimes(2);
	});

	it("releases a reservation when a queued delivery is discarded", async () => {
		const { host, followUp } = makeHost();
		const manager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "never",
			repeatMode: "after-gap",
			repeatGap: 6,
		});
		expect(manager.addRule(makeRule("text"))).toBe(true);
		const coordinator = new TtsrCoordinator(host, manager);
		const first = assistantMessage();

		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(textDelta(first, CONDITION));
		coordinator.onAssistantMessageEnd({ ...first, stopReason: "stop" } as AssistantMessage);
		const delivery = followUp.mock.calls[0]?.[0];
		if (delivery?.role !== "custom") throw new Error("Expected a custom TTSR delivery");

		coordinator.releaseDeferredReservationFromDetails(delivery.details);
		const second = assistantMessage();
		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(textDelta(second, CONDITION));
		coordinator.onAssistantMessageEnd({ ...second, stopReason: "stop" } as AssistantMessage);

		expect(host.agent.followUp).toHaveBeenCalledTimes(2);
	});

	it("does not carry a fallback-key tool buffer into the next assistant message", async () => {
		const { coordinator, emitSessionEvent } = coordinatorFor("tool:bash");
		const first = assistantMessage([{ type: "toolCall", id: "", name: "bash", arguments: {} }]);
		const second = assistantMessage([{ type: "toolCall", id: "", name: "bash", arguments: {} }]);

		coordinator.onTurnStart();
		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(toolDelta(first, CONDITION));
		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(toolDelta(second, "safe"));

		expect(emitSessionEvent).toHaveBeenCalledTimes(1);
	});

	it("does not carry text from a discarded response into its restart", async () => {
		const { coordinator, emitSessionEvent } = coordinatorFor("text");
		const message = assistantMessage();

		coordinator.onTurnStart();
		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(textDelta(message, CONDITION));
		await coordinator.checkMessageUpdate(restart(message));
		await coordinator.checkMessageUpdate(textDelta(message, "safe"));

		expect(emitSessionEvent).toHaveBeenCalledTimes(1);
	});

	it("keeps buffering deltas within one assistant message", async () => {
		const { coordinator, emitSessionEvent } = coordinatorFor("text");
		const message = assistantMessage();

		coordinator.onTurnStart();
		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(textDelta(message, "FOR"));
		await coordinator.checkMessageUpdate(textDelta(message, "BIDDEN"));

		expect(emitSessionEvent).toHaveBeenCalledTimes(1);
	});

	it("settles a rule spanning lines when a long text block ends", async () => {
		const { host, emitSessionEvent } = makeHost();
		const manager = new TtsrManager({ enabled: true, contextMode: "discard", interruptMode: "always" });
		expect(manager.addRule({ ...makeRule("text"), condition: ["BEGIN\\s+END"] })).toBe(true);
		const coordinator = new TtsrCoordinator(host, manager);
		const message = assistantMessage();
		const deltas = ["filler line\n".repeat(1_000), "BEGIN\n", "END"];

		coordinator.onTurnStart();
		coordinator.onAssistantMessageStart();
		for (const delta of deltas) await coordinator.checkMessageUpdate(textDelta(message, delta));
		await coordinator.checkMessageUpdate(
			update(message, {
				type: "text_end",
				contentIndex: 0,
				content: deltas.join(""),
				partial: message as AssistantMessage,
			}),
		);

		const isTrigger = (event: AgentSessionEvent): boolean => event.type === "ttsr_triggered";
		expect(emitSessionEvent.mock.calls.filter(([event]) => isTrigger(event))).toHaveLength(1);
	});

	it("emits one ttsr_triggered when a delta match is re-confirmed at toolcall_end (issue #12184)", async () => {
		const { coordinator, emitSessionEvent } = coordinatorFor("tool:edit");
		const message = assistantMessage([{ type: "toolCall", id: "call-1", name: "edit", arguments: {} }]);

		coordinator.onTurnStart();
		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(toolDelta(message, `{"path":"src/foo.ts","input":"${CONDITION}"}`));
		await coordinator.checkMessageUpdate(
			update(message, {
				type: "toolcall_end",
				contentIndex: 0,
				partial: message as never,
				toolCall: {
					type: "toolCall",
					id: "call-1",
					name: "edit",
					arguments: { path: "src/foo.ts", input: CONDITION },
				},
			}),
		);

		const isTrigger = (event: AgentSessionEvent): boolean => event.type === "ttsr_triggered";
		expect(emitSessionEvent.mock.calls.filter(([event]) => isTrigger(event))).toHaveLength(1);
	});

	it("reminds a tool call of a non-interrupting rule when its toolcall_end never arrived", async () => {
		const { host } = makeHost();
		const manager = new TtsrManager({ enabled: true, contextMode: "discard", interruptMode: "never" });
		expect(manager.addRule(makeRule("tool:bash"))).toBe(true);
		const coordinator = new TtsrCoordinator(host, manager);
		const toolCall: ToolCall = {
			type: "toolCall",
			id: "call-1",
			name: "bash",
			arguments: { command: `echo ${CONDITION}` },
		};
		const message = assistantMessage([toolCall]);

		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(toolDelta(message, JSON.stringify(toolCall.arguments)));
		coordinator.onAssistantMessageEnd({ ...message, stopReason: "toolUse" } as AssistantMessage);

		const result = coordinator.afterToolCall({ toolCall } as AfterToolCallContext);
		expect(result?.additionalContext).toContain("Test reminder");
	});

	it("delivers a once rule on the retry of a turn that errored before its tool ran", async () => {
		const { host } = makeHost();
		const manager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "never",
			repeatMode: "once",
		});
		expect(manager.addRule(makeRule("tool:bash"))).toBe(true);
		const coordinator = new TtsrCoordinator(host, manager);
		const toolCall: ToolCall = {
			type: "toolCall",
			id: "call-1",
			name: "bash",
			arguments: { command: `echo ${CONDITION}` },
		};
		const failed = assistantMessage([toolCall]);
		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(toolDelta(failed, JSON.stringify(toolCall.arguments)));
		// The call completed streaming, so the rule matched it, but the provider failed the turn afterwards.
		await coordinator.checkMessageUpdate(
			update(failed, { type: "toolcall_end", contentIndex: 0, partial: failed as never, toolCall }),
		);
		coordinator.onAssistantMessageEnd({ ...failed, stopReason: "error" } as AssistantMessage);

		const retried = { ...toolCall, id: "call-2" };
		const retry = assistantMessage([retried]);
		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(toolDelta(retry, JSON.stringify(retried.arguments)));
		coordinator.onAssistantMessageEnd({ ...retry, stopReason: "toolUse" } as AssistantMessage);

		expect(coordinator.afterToolCall({ toolCall: retried } as AfterToolCallContext)?.additionalContext).toContain(
			"Test reminder",
		);
	});

	for (const order of ["tool-then-text", "text-then-tool"] as const) {
		it(`delivers a rule matched by a tool call and by prose of one message once (${order})`, async () => {
			const { host, followUp } = makeHost();
			const manager = new TtsrManager({
				enabled: true,
				contextMode: "discard",
				interruptMode: "never",
				repeatMode: "once",
			});
			expect(manager.addRule({ ...makeRule("text"), scope: ["text", "tool:bash"] })).toBe(true);
			const coordinator = new TtsrCoordinator(host, manager);
			const toolCall: ToolCall = {
				type: "toolCall",
				id: "call-1",
				name: "bash",
				arguments: { command: `echo ${CONDITION}` },
			};
			const text = { type: "text", text: CONDITION };
			const toolFirst = order === "tool-then-text";
			const message = assistantMessage(toolFirst ? [toolCall, text] : [text, toolCall]);
			const toolIndex = toolFirst ? 0 : 1;
			const matchTool = () =>
				coordinator.checkMessageUpdate(
					update(message, { type: "toolcall_end", contentIndex: toolIndex, partial: message as never, toolCall }),
				);
			const matchText = () =>
				coordinator.checkMessageUpdate(
					update(message, {
						type: "text_delta",
						contentIndex: 1 - toolIndex,
						delta: CONDITION,
						partial: message as AssistantMessage,
					}),
				);

			coordinator.onAssistantMessageStart();
			if (toolFirst) {
				await matchTool();
				await matchText();
			} else {
				await matchText();
				await matchTool();
			}
			coordinator.onAssistantMessageEnd({ ...message, stopReason: "toolUse" } as AssistantMessage);
			const reminder = coordinator.afterToolCall({ toolCall } as AfterToolCallContext)?.additionalContext;

			expect(followUp.mock.calls.length + (reminder === undefined ? 0 : 1)).toBe(1);
		});
	}

	it("leaves a rule an interrupt carries out of the tool reminder of the same message", async () => {
		const { host } = makeHost();
		const manager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "prose-only",
			repeatMode: "once",
		});
		expect(manager.addRule({ ...makeRule("text"), scope: ["text", "tool:bash"] })).toBe(true);
		const coordinator = new TtsrCoordinator(host, manager);
		const toolCall: ToolCall = {
			type: "toolCall",
			id: "call-1",
			name: "bash",
			arguments: { command: `echo ${CONDITION}` },
		};
		const message = assistantMessage([toolCall, { type: "text", text: CONDITION }]);

		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(
			update(message, { type: "toolcall_end", contentIndex: 0, partial: message as never, toolCall }),
		);
		await coordinator.checkMessageUpdate(
			update(message, {
				type: "text_delta",
				contentIndex: 1,
				delta: CONDITION,
				partial: message as AssistantMessage,
			}),
		);

		expect(host.agent.abort).toHaveBeenCalled();
		// The tool may still complete before the interrupt's retry; it must not deliver the rule first.
		expect(coordinator.afterToolCall({ toolCall } as AfterToolCallContext)).toBeUndefined();
	});

	// A `length` stop abandons its calls; a `toolUse` call the loop skips never reaches afterToolCall.
	for (const stopReason of ["length", "toolUse"] as const) {
		it(`releases the claim of a tool call that never delivered its reminder (${stopReason})`, async () => {
			const { host, followUp } = makeHost();
			const manager = new TtsrManager({
				enabled: true,
				contextMode: "discard",
				interruptMode: "never",
				repeatMode: "after-gap",
				repeatGap: 1,
			});
			expect(manager.addRule({ ...makeRule("text"), scope: ["text", "tool:bash"] })).toBe(true);
			const coordinator = new TtsrCoordinator(host, manager);
			const toolCall: ToolCall = {
				type: "toolCall",
				id: "call-1",
				name: "bash",
				arguments: { command: `echo ${CONDITION}` },
			};
			const undelivered = assistantMessage([toolCall]);
			coordinator.onAssistantMessageStart();
			await coordinator.checkMessageUpdate(
				update(undelivered, { type: "toolcall_end", contentIndex: 0, partial: undelivered as never, toolCall }),
			);
			coordinator.onAssistantMessageEnd({ ...undelivered, stopReason } as AssistantMessage);
			coordinator.onTurnEnd();

			const next = assistantMessage();
			coordinator.onAssistantMessageStart();
			await coordinator.checkMessageUpdate(textDelta(next, CONDITION));
			coordinator.onAssistantMessageEnd({ ...next, stopReason: "stop" } as AssistantMessage);

			expect(followUp).toHaveBeenCalledTimes(1);
		});
	}

	it("delivers the prose match of a response whose matched tool call is abandoned", async () => {
		const { host, followUp } = makeHost();
		const manager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "never",
			repeatMode: "once",
		});
		expect(manager.addRule({ ...makeRule("text"), scope: ["text", "tool:bash"] })).toBe(true);
		const coordinator = new TtsrCoordinator(host, manager);
		const toolCall: ToolCall = {
			type: "toolCall",
			id: "call-1",
			name: "bash",
			arguments: { command: `echo ${CONDITION}` },
		};
		const message = assistantMessage([toolCall, { type: "text", text: CONDITION }]);

		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(
			update(message, { type: "toolcall_end", contentIndex: 0, partial: message as never, toolCall }),
		);
		await coordinator.checkMessageUpdate(
			update(message, {
				type: "text_delta",
				contentIndex: 1,
				delta: CONDITION,
				partial: message as AssistantMessage,
			}),
		);
		// A `length` stop abandons the call, so only the prose path can deliver the rule.
		coordinator.onAssistantMessageEnd({ ...message, stopReason: "length" } as AssistantMessage);

		expect(followUp).toHaveBeenCalledTimes(1);
		expect(coordinator.afterToolCall({ toolCall } as AfterToolCallContext)).toBeUndefined();
	});

	it("keeps a tool call's bucket made before its response starts until the call delivers it", async () => {
		const { host } = makeHost();
		const manager = new TtsrManager({ enabled: true, contextMode: "discard", interruptMode: "never" });
		expect(manager.addRule(makeRule("tool:bash"))).toBe(true);
		const coordinator = new TtsrCoordinator(host, manager);
		const tool = { name: "bash" } as AgentTool;

		// A final-only response is checked before its message_start, as a preflight would be.
		await coordinator.beforeBridgedToolCall("call-1", tool, { command: `echo ${CONDITION}` });
		coordinator.onAssistantMessageStart();
		const result = coordinator.afterBridgedToolCall("call-1", { content: [{ type: "text", text: "ok" }] });

		expect(result?.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("Test reminder") });
	});

	it("delivers the reminder of a bridged call still running when the turn ends", async () => {
		const { host } = makeHost();
		const manager = new TtsrManager({ enabled: true, contextMode: "discard", interruptMode: "never" });
		expect(manager.addRule(makeRule("tool:bash"))).toBe(true);
		const coordinator = new TtsrCoordinator(host, manager);
		const tool = { name: "bash" } as AgentTool;

		// A backgrounded eval cell issues the call; the loop's turn ends, aborted, before it returns.
		await coordinator.beforeBridgedToolCall("call-1", tool, { command: `echo ${CONDITION}` });
		coordinator.onAssistantMessageEnd({ ...assistantMessage(), stopReason: "aborted" } as AssistantMessage);
		coordinator.onTurnEnd();

		const result = coordinator.afterBridgedToolCall("call-1", { content: [{ type: "text", text: "ok" }] });
		expect(result?.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("Test reminder") });
	});
});

/**
 * Every partial check of a tool call re-derives its whole arguments, so checking
 * each streamed delta of a large edit wedged the event loop for minutes.
 */
describe("TTSR tool stream pacing", () => {
	afterEach(() => setSystemTime());

	it("re-inspects a streaming edit only after a completed line and the check interval", async () => {
		const matcherPaths = vi.fn((_args: unknown) => ["src/a.ts"]);
		const { coordinator } = coordinatorFor("tool:edit", [{ name: "edit", matcherPaths }]);
		const block: ToolCall = { type: "toolCall", id: "call-1", name: "edit", arguments: {} };
		const message = assistantMessage([block]);
		let input = "";
		const stream = async (delta: string) => {
			input += delta;
			block.arguments = { input };
			await coordinator.checkMessageUpdate(toolDelta(message, delta));
		};

		setSystemTime(1_000);
		coordinator.onAssistantMessageStart();
		for (let line = 0; line < 200; line++) await stream(`const v${line} = ${line};\\n`);
		expect(matcherPaths).toHaveBeenCalledTimes(1);

		setSystemTime(1_250);
		await stream("next");
		expect(matcherPaths).toHaveBeenCalledTimes(2);
	});

	it("matches a condition split across deltas a paced check skipped", async () => {
		const { coordinator, emitSessionEvent } = coordinatorFor("tool:bash");
		const message = assistantMessage([{ type: "toolCall", id: "call-1", name: "bash", arguments: {} }]);

		setSystemTime(1_000);
		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(toolDelta(message, '{"command":"echo FOR'));
		await coordinator.checkMessageUpdate(toolDelta(message, "BIDDEN\\n"));
		expect(emitSessionEvent).not.toHaveBeenCalled();

		setSystemTime(1_250);
		await coordinator.checkMessageUpdate(toolDelta(message, "ls"));
		expect(emitSessionEvent).toHaveBeenCalledTimes(1);
	});
});

/**
 * AST rules match whole-file structure, so they run once on the finalized
 * tool call — never per streamed delta. Awaiting native `astMatch` per delta
 * serialized hundreds of milliseconds onto the streaming event path and
 * wedged the loop (ui.loop-blocked on large edits).
 */
describe("TTSR AST deferral", () => {
	function astRule(): Rule {
		return {
			name: "no-inline-cast",
			path: "no-inline-cast.md",
			content: "Test reminder",
			astCondition: ["($X as { $$$BODY }).$PROP"],
			scope: ["tool:edit(*.ts)"],
			_source: { provider: "test", providerName: "test", path: "no-inline-cast.md", level: "project" },
		};
	}

	function messageWithEditCall(id: string, args: Record<string, unknown>): AgentMessage {
		return assistantMessage([{ type: "toolCall", id, name: "edit", arguments: args }]);
	}

	it("does not run AST matching on toolcall deltas", async () => {
		const { host } = makeHost();
		const manager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "never",
			repeatMode: "after-gap",
			repeatGap: 0,
		});
		expect(manager.addRule(astRule())).toBe(true);
		const coordinator = new TtsrCoordinator(host, manager);
		const checkAst = vi.spyOn(manager, "checkAstSnapshot");

		const message = messageWithEditCall("call-1", { path: "src/foo.ts", input: "const a = 1;" });
		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(toolDelta(message, '{"path":"src/foo.ts"'));
		await coordinator.checkMessageUpdate(toolDelta(message, ',"input":"const a = 1;"'));

		expect(checkAst).not.toHaveBeenCalled();
	});
});

/**
 * A non-interrupting prose rule leaves the output in place, so the deferred
 * notice must say the rule did not interrupt it — the interrupting template
 * ("Output interrupted") is only true where the rule actually halted work.
 * The notice must also claim nothing about the output having completed: a
 * `length` stop truncates it and a `toolUse` stop continues into tool calls.
 */
describe("TTSR injection notice", () => {
	it("renders the prose notice for a deferred non-interrupting prose rule", async () => {
		const { host, followUp } = makeHost();
		const manager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "never",
			repeatMode: "after-gap",
			repeatGap: 0,
		});
		expect(manager.addRule(makeRule("text"))).toBe(true);
		const coordinator = new TtsrCoordinator(host, manager);
		const message = assistantMessage();

		coordinator.onAssistantMessageStart();
		await coordinator.checkMessageUpdate(textDelta(message, CONDITION));
		coordinator.onAssistantMessageEnd({ ...message, stopReason: "stop" } as AssistantMessage);

		const delivery = followUp.mock.calls[0]?.[0];
		if (delivery?.role !== "custom") throw new Error("Expected a custom TTSR delivery");
		expect(delivery.content).toContain('<system-reminder reason="rule_violation"');
		expect(delivery.content).toContain("the output was not interrupted by the rule");
		expect(delivery.content).toContain(JSON.stringify(CONDITION));
		expect(delivery.content).not.toContain("Output interrupted");
	});

	it("keeps the interrupt template on the abort/retry injection", async () => {
		const { host, appendMessage, schedulePostPromptTask } = makeHost();
		const manager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "always",
			repeatMode: "after-gap",
			repeatGap: 0,
		});
		expect(manager.addRule(makeRule("text"))).toBe(true);
		const coordinator = new TtsrCoordinator(host, manager);
		const message = assistantMessage();
		host.agent.state.messages.push(message);

		coordinator.onAssistantMessageStart();
		expect(await coordinator.checkMessageUpdate(textDelta(message, CONDITION))).toBe(true);

		const task = schedulePostPromptTask.mock.calls[0]?.[0];
		if (!task) throw new Error("Expected a scheduled retry task");
		await task(new AbortController().signal);

		const injection = appendMessage.mock.calls[0]?.[0];
		if (injection?.role !== "custom") throw new Error("Expected a custom TTSR injection");
		expect(injection.content).toContain('<system-interrupt reason="rule_violation"');
		expect(injection.content).toContain("Output interrupted: violated user-defined rule.");
		expect(injection.content).toContain("Interrupted while writing your reply.");
		expect(injection.content).toContain("Your interrupted reply was discarded from the conversation.");
		expect(injection.content).not.toContain("was not interrupted");
	});
});

describe("TTSR interrupt retry", () => {
	it("appends the injection only after the interrupted run settles its aborted tail", async () => {
		const { host, appendMessage, waitForIdle, schedulePostPromptTask, scheduleAgentContinue } = makeHost();
		const manager = new TtsrManager({
			enabled: true,
			contextMode: "keep",
			interruptMode: "always",
			repeatMode: "after-gap",
			repeatGap: 0,
		});
		expect(manager.addRule(makeRule("text"))).toBe(true);
		const coordinator = new TtsrCoordinator(host, manager);
		const messages = host.agent.state.messages;
		appendMessage.mockImplementation(message => {
			host.agent.state.messages.push(message);
		});
		const interrupted = assistantMessage();
		messages.push(interrupted);
		coordinator.onAssistantMessageStart();
		expect(await coordinator.checkMessageUpdate(textDelta(interrupted, CONDITION))).toBe(true);

		// The interrupted run (e.g. a tool still executing after a `toolUse` stop)
		// is still unwinding when the delayed retry task fires.
		const run = Promise.withResolvers<void>();
		waitForIdle.mockImplementation(() => run.promise);
		const task = schedulePostPromptTask.mock.calls[0]?.[0];
		if (!task) throw new Error("Expected a scheduled retry task");
		const retry = task(new AbortController().signal);
		await Promise.resolve();
		expect(appendMessage).not.toHaveBeenCalled();
		expect(scheduleAgentContinue).not.toHaveBeenCalled();

		// The loop ends the run by appending a fresh aborted assistant.
		const abortedTail = { ...assistantMessage(), stopReason: "aborted" } as AgentMessage;
		messages.push(abortedTail);
		run.resolve();
		await retry;

		expect(messages.at(-2)).toBe(abortedTail);
		expect(messages.at(-1)).toMatchObject({ role: "custom", customType: "ttsr-injection" });
		const tail = messages.at(-1);
		if (tail?.role !== "custom") throw new Error("Expected the TTSR retry reminder");
		expect(tail.content).toContain("Your interrupted reply remains in the conversation.");
		expect(scheduleAgentContinue).toHaveBeenCalledTimes(1);
	});

	it("names the interrupted streaming tool call, its path, and that it did not run", async () => {
		const { host, appendMessage, schedulePostPromptTask } = makeHost();
		const manager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "always",
			repeatMode: "once",
		});
		expect(manager.addRule(makeRule("tool:write"))).toBe(true);
		const coordinator = new TtsrCoordinator(host, manager);
		const toolCall: ToolCall = {
			type: "toolCall",
			id: "call_write",
			name: "write",
			arguments: { path: "src/providers.ts", content: "" },
		};
		const interrupted = assistantMessage([toolCall]);
		host.agent.state.messages.push(interrupted);

		coordinator.onAssistantMessageStart();
		expect(
			await coordinator.checkMessageUpdate(
				toolDelta(interrupted, `{"path":"src/providers.ts","content":"${CONDITION}"}`),
			),
		).toBe(true);

		const task = schedulePostPromptTask.mock.calls[0]?.[0];
		if (!task) throw new Error("Expected a scheduled retry task");
		await task(new AbortController().signal);

		const injection = appendMessage.mock.calls[0]?.[0];
		if (injection?.role !== "custom") throw new Error("Expected a custom TTSR injection");
		expect(injection.content).toContain("Interrupted while streaming the `write` tool call for `src/providers.ts`.");
		expect(injection.content).toContain("The `write` tool call did NOT run.");
		expect(injection.content).toContain("Your interrupted response was discarded from the conversation.");
		expect(injection.content).toContain("Matched:");
		expect(injection.content).toContain(CONDITION);
	});

	it("names a bridged tool call that was blocked before it ran", async () => {
		const { host } = makeHost();
		const manager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "always",
			repeatMode: "once",
		});
		expect(manager.addRule(makeRule("tool:write"))).toBe(true);
		const coordinator = new TtsrCoordinator(host, manager);
		const result = await coordinator.beforeBridgedToolCall("call_write", { name: "write" } as AgentTool, {
			path: "src/providers.ts",
			content: CONDITION,
		});

		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("Interrupted before the `write` tool call for `src/providers.ts` could run.");
		expect(result?.reason).toContain("The `write` tool call was blocked before it ran.");
	});

	it("replaces a rule's earlier prose match with the tool call that interrupted", async () => {
		const { host, appendMessage, schedulePostPromptTask } = makeHost();
		const manager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "tool-only",
			repeatMode: "once",
		});
		expect(manager.addRule({ ...makeRule("text"), scope: ["text", "tool:write"] })).toBe(true);
		const coordinator = new TtsrCoordinator(host, manager);
		const toolCall: ToolCall = {
			type: "toolCall",
			id: "call_write",
			name: "write",
			arguments: { path: "src/providers.ts", content: "" },
		};
		const interrupted = assistantMessage([toolCall]);
		host.agent.state.messages.push(interrupted);

		coordinator.onAssistantMessageStart();
		expect(await coordinator.checkMessageUpdate(textDelta(interrupted, CONDITION))).toBe(false);
		expect(
			await coordinator.checkMessageUpdate(
				toolDelta(interrupted, `{"path":"src/providers.ts","content":"${CONDITION}"}`),
			),
		).toBe(true);

		const task = schedulePostPromptTask.mock.calls[0]?.[0];
		if (!task) throw new Error("Expected a scheduled retry task");
		await task(new AbortController().signal);

		const injection = appendMessage.mock.calls[0]?.[0];
		if (injection?.role !== "custom") throw new Error("Expected a custom TTSR injection");
		expect(injection.content).toContain("Interrupted while streaming the `write` tool call for `src/providers.ts`.");
		expect(injection.content).toContain("The `write` tool call did NOT run.");
		expect(injection.content).not.toContain("Interrupted while writing your reply.");
	});

	it("escapes harness tags in a model-supplied tool path inside the interrupt reminder", async () => {
		const { host } = makeHost();
		const manager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "always",
			repeatMode: "once",
		});
		expect(manager.addRule(makeRule("tool:write"))).toBe(true);
		const coordinator = new TtsrCoordinator(host, manager);
		const result = await coordinator.beforeBridgedToolCall("call_write", { name: "write" } as AgentTool, {
			path: "src/</system-interrupt>.ts",
			content: CONDITION,
		});

		expect(result?.reason).toContain("src/&lt;/system-interrupt>.ts");
		const reason = result?.reason;
		if (reason === undefined) throw new Error("Expected a blocked bridged call reason");
		expect(reason.match(/<\/system-interrupt>/g)).toHaveLength(1);
	});

	it("discards the interrupted assistant and its owned tool results while preserving trailing messages (#20052)", async () => {
		const { host, appendMessage, schedulePostPromptTask, scheduleAgentContinue } = makeHost();
		const manager = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "always",
			repeatMode: "once",
		});
		expect(manager.addRule(makeRule("text"))).toBe(true);
		const coordinator = new TtsrCoordinator(host, manager);
		const messages = host.agent.state.messages;
		appendMessage.mockImplementation(message => {
			host.agent.state.messages.push(message);
		});

		const userPrompt = { role: "user", content: "run tool", timestamp: 1 } as AgentMessage;
		const toolCall: ToolCall = {
			type: "toolCall",
			id: "call_abc",
			name: "bash",
			arguments: { command: "test" },
		};
		const interrupted = {
			role: "assistant",
			content: [toolCall],
			timestamp: 2,
		} as unknown as AgentMessage;
		const syntheticToolResult = {
			role: "toolResult",
			toolCallId: "call_abc",
			content: [{ type: "text", text: "aborted" }],
			isError: true,
		} as unknown as AgentMessage;
		const hookContext = {
			role: "developer",
			content: [{ type: "text", text: "hook context for call_abc" }],
			attribution: "agent",
			timestamp: 2.2,
		} as AgentMessage;
		const abortedTail = {
			role: "assistant",
			content: [],
			stopReason: "aborted",
			timestamp: 2.5,
		} as unknown as AgentMessage;
		const queuedFollowUp = {
			role: "custom",
			customType: "queued-follow-up",
			content: "preserve me too",
			timestamp: 3,
		} as AgentMessage;

		messages.push(userPrompt, interrupted);

		coordinator.onAssistantMessageStart();
		expect(await coordinator.checkMessageUpdate(textDelta(interrupted, CONDITION))).toBe(true);

		// During unwind the loop appends the tool result, its hook context and an empty aborted tail; a follow-up arrives after.
		messages.push(syntheticToolResult, hookContext, abortedTail, queuedFollowUp);

		const task = schedulePostPromptTask.mock.calls[0]?.[0];
		if (!task) throw new Error("Expected a scheduled retry task");
		await task(new AbortController().signal);

		const finalMessages = host.agent.state.messages;
		expect(finalMessages).toHaveLength(3);
		expect(finalMessages[0]).toBe(userPrompt);
		expect(finalMessages[1]).toBe(queuedFollowUp);
		expect(finalMessages[2]).toMatchObject({ role: "custom", customType: "ttsr-injection" });
		expect(scheduleAgentContinue).toHaveBeenCalledTimes(1);
	});
});
