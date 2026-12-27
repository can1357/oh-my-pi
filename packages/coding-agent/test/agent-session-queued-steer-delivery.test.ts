/**
 * Contract: input queued into a streaming session (steers, follow-ups, collab and
 * skill custom messages) is always delivered exactly once — never stranded in the
 * agent's queues — unless the user removes it first. Collab regressions ("guest
 * messages just disappear"): a steer landing at the run's yield boundary must force
 * another turn, and one landing while the prompt unwinds must drain on settle.
 */
import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentMessage, AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { MockHandler, MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { PromptTemplate } from "@oh-my-pi/pi-coding-agent/config/prompt-templates";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { tryRunRpcSkillCommand } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { cfgMagicKeyword, cfgMagicKeywordsEnabled } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { type CustomMessage, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { tagImageAttachmentSource } from "@oh-my-pi/pi-coding-agent/utils/image-source";
import { withTimeout } from "@oh-my-pi/pi-utils";
import manualContinuePrompt from "../src/prompts/system/manual-continue.md" with { type: "text" };
import { useSessionHarness } from "./helpers/agent-session-9";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";

const COLLAB_PROMPT_TYPE = "collab-prompt";
const IMAGE_SOURCE_PATH = "/tmp/private-project/screenshot.png";
const IMAGE = {
	type: "image" as const,
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
};
/** A path-pasted image: its source path rides in a hidden `image-attachment` companion. */
const PATH_PASTED_IMAGE = tagImageAttachmentSource(IMAGE, IMAGE_SOURCE_PATH, "image");
const IMAGE_PROMPT = "What is in [Image #1]?";
const PAUSE_CALL = { type: "toolCall", id: "pause", name: "pause", arguments: {} } as const;
const SKILL_INVOCATION = "/skill:reviewer  focus on risks\nand correctness";
type Queue = "steering" | "followUp";

const kinds = (messages: readonly AgentMessage[]) =>
	messages.map(message => (message.role === "custom" ? message.customType : message.role));
const texts = (...values: string[]) => values.map(text => [{ type: "text" as const, text }]);
const sent = (mock: MockModel, call: number) => JSON.stringify(mock.calls[call].context.messages);
const userContents = (session: AgentSession) =>
	session.messages.filter(message => message.role === "user").map(message => message.content);
/** A user-attributed custom message; hidden unless `extra` says otherwise. */
function hidden(kind: string, content: string, timestamp: number, extra: Partial<CustomMessage> = {}): CustomMessage {
	return { role: "custom", customType: kind, content, attribution: "user", display: false, timestamp, ...extra };
}
const collabEntries = (sessionManager: SessionManager) =>
	sessionManager.getEntries().filter(e => e.type === "custom_message" && e.customType === COLLAB_PROMPT_TYPE);

function userText(message: AgentMessage): string | undefined {
	if (message.role !== "user") return undefined;
	const { content } = message;
	return typeof content === "string"
		? content
		: content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
}

/** Prompts "start", runs `fn` once at its first yield boundary (still streaming), and settles. */
async function runWithYield<T>(session: AgentSession, fn: () => T | Promise<T>): Promise<T> {
	let ran = false;
	let result: T | undefined;
	session.agent.setOnBeforeYield(async () => {
		if (ran) return;
		ran = true;
		result = await fn();
	});
	await session.prompt("start");
	await session.waitForIdle();
	return result as T;
}

/**
 * Installs a `pause` tool whose calls run one at a time (each gives up when aborted while waiting on the calls
 * before it) and whose first execution blocks until released or aborted.
 */
async function pauseTool(session: AgentSession, options: { interruptible?: boolean } = {}) {
	const started = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const aborted = Promise.withResolvers<void>();
	const executed: string[] = [];
	const schema = type({ "value?": "string" });
	const tool: AgentTool<typeof schema> = {
		name: "pause",
		label: "Pause",
		description: "Wait for release",
		parameters: schema,
		...options,
		async execute(_id, params, signal, _onUpdate, context) {
			await context!.toolCall!.earlierSettled!(() => true);
			signal?.throwIfAborted();
			executed.push(params.value ?? "pause");
			if (executed.length === 1) {
				signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
				started.resolve();
				await Promise.race([released.promise, aborted.promise]);
			}
			return { content: [{ type: "text", text: "released" }], details: {} };
		},
	};
	session.agent.setTools([tool]);
	// Out-of-band tools reach the wire at the next fold; the empty transcript allows one now.
	await session.proposeHeadRefresh();
	return {
		started: () => withTimeout(started.promise, 2_000, "tool did not start"),
		release: () => released.resolve(),
		aborted: aborted.promise,
		executed,
	};
}

/** A first model call that stays in flight until aborted; resolves `started` once requested. */
const slowTurn =
	(started: PromiseWithResolvers<void>): MockHandler =>
	() => {
		started.resolve();
		return { content: ["slow response"], delayMs: 60_000 };
	};

function nextUserMessage(session: AgentSession, expected: string): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const unsubscribe = session.subscribe(event => {
		if (event.type !== "message_end" || userText(event.message) !== expected) return;
		unsubscribe();
		resolve();
	});
	return promise;
}

describe("AgentSession queued steer delivery", () => {
	const harness = useSessionHarness();

	/** Strings are shorthand for a single-text-block response. */
	function createSession(responses: Array<MockHandler | string>, promptTemplates: PromptTemplate[] = []) {
		const mock = { responses: responses.map(r => (typeof r === "string" ? { content: [r] } : r)) };
		const { session, mock: model } = harness.create({
			mock,
			promptTemplates,
			agent: { getToolContext: toolCall => ({ toolCall }) as AgentToolContext },
		});
		return { session, sessionManager: session.sessionManager, mock: model };
	}

	/** Runs the `reviewer` skill through the RPC skill-command path. */
	async function runRpcSkill(target: AgentSession, invocation: string, behavior?: "followUp") {
		const filePath = harness.dir.join("SKILL.md");
		await Bun.write(filePath, "---\nname: reviewer\ndescription: Review code\n---\n\nReview the supplied code.\n");
		const skill = { name: "reviewer", description: "Review code", filePath, baseDir: harness.dir.path() };
		return tryRunRpcSkillCommand(
			{
				buildUserSkillPrompt: target.buildUserSkillPrompt.bind(target),
				renderUserSkillPrompt: target.renderUserSkillPrompt.bind(target),
				skillsSettings: { enableSkillCommands: true },
				skills: [{ ...skill, source: "project" }],
				promptCustomMessage: target.promptCustomMessage.bind(target),
			},
			invocation,
			behavior,
		);
	}

	it("delivers a collab steer that lands at the run's yield boundary", async () => {
		const { session, sessionManager, mock } = createSession(["host answer", "ack guest"]);
		const streamingAtInject = await runWithYield(session, async () => {
			// The session is still mid-prompt here, so this takes the steer path.
			const streaming = session.isStreaming;
			const message = { customType: COLLAB_PROMPT_TYPE, content: "guest steer", display: true };
			await session.promptCustomMessage({ ...message, attribution: "user" }, { streamingBehavior: "steer" });
			return streaming;
		});

		expect(streamingAtInject).toBe(true);
		expect(collabEntries(sessionManager)).toMatchObject([{ content: "guest steer" }]);
		expect(mock.calls.length).toBe(2);
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	it("drains a steer stranded in the agent queue when the session settles", async () => {
		const { session, sessionManager, mock } = createSession(["host answer", "ack guest"]);
		// Inject from the wire agent_end subscriber: it fires synchronously while
		// the session settles (#promptInFlightCount just hit 0), after the agent
		// loop's final queue poll — a message queued here is invisible to the run
		// and must be picked up by the settle-time drain.
		const secondRunDone = Promise.withResolvers<void>();
		let agentEnds = 0;
		session.subscribe(event => {
			if (event.type !== "agent_end") return;
			if (++agentEnds === 2) return secondRunDone.resolve();
			session.agent.steer(hidden(COLLAB_PROMPT_TYPE, "guest steer at settle", Date.now(), { display: true }));
		});

		await session.prompt("hello");
		await secondRunDone.promise;

		expect(collabEntries(sessionManager)).toMatchObject([{ content: "guest steer at settle" }]);
		expect(mock.calls.length).toBe(2);
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	/** Sends an idle follow-up and asserts it ran as the next turn, right after `previous`. */
	async function expectIdleFollowUpAfter(session: AgentSession, mock: MockModel, previous: object): Promise<void> {
		const calls = mock.calls.length;
		await session.sendUserMessage("WAKE", { deliverAs: "followUp" });
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(calls + 1);
		const wake = { role: "user", content: [{ type: "text", text: "WAKE" }] };
		expect(mock.calls[calls].context.messages.slice(-2)).toMatchObject([previous, wake]);
		expect(session.getQueuedMessages().followUp).toEqual([]);
	}

	it("delivers an extension follow-up as the first idle turn after a custom message", async () => {
		const { session, mock } = createSession(["ready", "awake"]);
		await session.prompt("Warm up");
		await session.sendCustomMessage({ customType: "digest", content: "DIGEST", display: true });
		await expectIdleFollowUpAfter(session, mock, { role: "developer", content: [{ type: "text", text: "DIGEST" }] });
	});

	it("delivers an idle follow-up when compaction left only its summary in context", async () => {
		const { session, sessionManager, mock } = createSession(["awake"]);
		sessionManager.appendCompaction("The build is ready.", undefined, "", 1_000);
		session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
		const summary = { type: "text", text: expect.stringContaining("The build is ready.") };
		await expectIdleFollowUpAfter(session, mock, { role: "user", content: [summary] });
	});

	// `.`/`c` on a running turn interrupts it and continues. A host driving the
	// session to a result (the subagent executor) awaits the interrupted prompt,
	// then waitForIdle(): reporting idle between the interrupt and the
	// continuation would end its run on the interrupted turn.
	for (const during of ["request", "tool"] as const) {
		it(`resume interrupts a running ${during} and continues without an idle gap`, async () => {
			const requested = Promise.withResolvers<void>();
			const first = during === "request" ? slowTurn(requested) : { content: ["checking", PAUSE_CALL] };
			const { session, mock } = createSession([first, "resumed"]);
			const tool = await pauseTool(session);

			const run = session.prompt("hello");
			await (during === "request" ? requested.promise : tool.started());
			const resumed = session.resume();
			await run;
			await withTimeout(session.waitForIdle(), 2_000, "continuation did not finish");

			expect(mock.calls.length).toBe(2);
			// A rerun request carries no notice; a tool interrupt continues with the hidden directive.
			if (during === "request") expect(sent(mock, 1)).not.toContain("<system-notice>");
			else expect(sent(mock, 1)).toContain(JSON.stringify(manualContinuePrompt).slice(1, -1));
			expect(session.getLastAssistantMessage()?.content).toEqual([{ type: "text", text: "resumed" }]);
			await resumed;
		});
	}

	it("persists an agent-authored steer with its steering marker", async () => {
		const { session, sessionManager } = createSession(["host answer", "ack parent"]);
		await runWithYield(session, () =>
			session.sendUserMessage("parent notice", { deliverAs: "steer", attribution: "agent" }),
		);

		const entry = sessionManager
			.getEntries()
			.find(candidate => candidate.type === "message" && userText(candidate.message) === "parent notice");
		expect(entry).toMatchObject({ message: { attribution: "agent", steering: true } });
	});

	it("attributes text messages to the user by default and to the agent when explicit", async () => {
		const { session } = createSession(["ack user"]);
		await session.sendUserMessage("typed normally");
		expect(session.state.messages.find(message => userText(message) === "typed normally")).toMatchObject({
			attribution: "user",
		});

		await session.steer("user steer");
		expect(session.agent.popLastSteer()).toMatchObject({ role: "user", attribution: "user", steering: true });
		await session.steer("parent steer", undefined, { attribution: "agent" });
		expect(session.agent.popLastSteer()).toMatchObject({ role: "user", attribution: "agent", steering: true });
		await session.followUp("parent follow-up", undefined, { attribution: "agent" });
		expect(session.agent.popLastFollowUp()).toMatchObject({ role: "user", attribution: "agent" });
		await session.sendUserMessage("host steer", { deliverAs: "steer", attribution: "agent" });
		expect(session.agent.popLastSteer()).toMatchObject({ role: "user", attribution: "agent" });
	});

	it("rewinds a streaming prompt without delivering its queued input to the edited turn", async () => {
		const started = Promise.withResolvers<void>();
		const { session, sessionManager, mock } = createSession([slowTurn(started), "new answer"]);
		const pending = { text: "original", submittedAt: Date.now() - 100, started: true, cancelled: false };
		const ctx = createInteractiveModeContext({
			session,
			sessionManager,
			eventController: { resetTranscriptAnchors: () => {} },
			cancelPendingSubmission: () => false,
			cancelGoalContinuation: () => {},
		});
		const run = session.prompt(pending.text, { submittedAt: pending.submittedAt });
		await started.promise;
		await session.steer("abandoned steer");
		await session.followUp("abandoned follow-up");

		await new SelectorController(ctx).runTurnAction("edit", { role: "user", at: pending.submittedAt }, pending);
		await run;
		expect(ctx.composer.text()).toBe("original");
		expect(sessionManager.getBranch().filter(e => e.type === "message" && e.message.role === "user")).toEqual([]);
		expect(mock.calls).toHaveLength(1);

		await session.prompt("replacement");
		expect(mock.calls).toHaveLength(2);
		expect(mock.calls[1].context.messages.filter(m => m.role === "user").map(m => m.content)).toEqual(
			texts("replacement"),
		);
	});

	// Interrupt-and-send (empty Enter with a queued steer): the abort's own drain
	// resumes the run, so the interrupted loop only pauses it — otherwise the UI
	// flips to idle (title, OSC 7501, loader) for one frame before the steer runs.
	// A host awaiting the interrupted prompt then waitForIdle() (the subagent
	// executor) must not see idle before the steer's turn, scheduled only as
	// abort() finishes unwinding, is answered.
	for (const queued of [true, false]) {
		it(`${queued ? "pauses the run on an interrupt until the queued steer is answered" : "ends the run on an interrupt with nothing queued"}`, async () => {
			const requested = Promise.withResolvers<void>();
			const { session, mock } = createSession([slowTurn(requested), "steered response"]);
			const settles: string[] = [];
			const runStates: string[] = [];
			session.subscribeRunState(state => runStates.push(state));
			session.subscribe(event => {
				if (event.type === "agent_end" || event.type === "agent_pause") settles.push(event.type);
			});

			const run = session.prompt("hello");
			await requested.promise;
			if (queued) await session.steer("change course");
			const interrupt = session.abort({ reason: USER_INTERRUPT_LABEL });
			await run;
			await session.waitForIdle();

			expect(mock.calls.length).toBe(queued ? 2 : 1);
			expect(session.getLastAssistantMessage()?.stopReason).toBe(queued ? "stop" : "aborted");
			expect(settles).toEqual(queued ? ["agent_pause", "agent_end"] : ["agent_end"]);
			expect(runStates).toEqual(["running", "idle"]);
			await interrupt;
		});
	}

	type ToolInterrupt = [string, (session: AgentSession, releaseTool: () => void) => Promise<unknown>];
	const toolInterrupts: ToolInterrupt[] = [
		[
			"a message submitted and forced with Enter while a tool runs",
			async session => {
				const ctx = createInteractiveModeContext({
					session,
					sessionManager: session.sessionManager,
					withLocalSubmission: async (_text, submit) => submit(),
					hasActiveBtw: () => false,
					hasActiveOmfg: () => false,
					isGuidedGoalInterviewActive: () => false,
				});
				new InputController(ctx).setupEditorSubmitHandler();
				await ctx.composer.onSubmit?.("change direction", ["change direction"]);
				await ctx.composer.onSubmit?.("", []);
			},
		],
		[
			"a queued follow-up when an empty submit interrupts a running tool",
			async session => {
				await session.followUp("change direction");
				const interrupt = session.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true });
				await withTimeout(interrupt, 2_000, "interrupt did not finish");
			},
		],
		...[false, true].map((throwOnAbort): ToolInterrupt => [
			`a steer interrupted during model preparation (${throwOnAbort ? "abort error" : "gate stop"})`,
			async (session, releaseTool) => {
				const preparing = Promise.withResolvers<void>();
				const releasePreparation = Promise.withResolvers<void>();
				let held = false;
				session.agent.addBeforeModelCallHook(async signal => {
					if (held) return;
					held = true;
					preparing.resolve();
					await releasePreparation.promise;
					if (throwOnAbort) signal?.throwIfAborted();
				});
				await session.steer("change direction");
				releaseTool();
				await withTimeout(preparing.promise, 2_000, "steered call was not prepared");
				// On its way into the prepared request: an empty Enter leaves it, a plain abort still answers it.
				expect(session.hasInterruptibleInput).toBe(false);
				const interrupt = session.abort({ reason: USER_INTERRUPT_LABEL });
				releasePreparation.resolve();
				await withTimeout(interrupt, 2_000, "interrupt did not finish");
			},
		]),
	];
	for (const [name, interrupt] of toolInterrupts) {
		it(`answers ${name}`, async () => {
			const { session, mock } = createSession([{ content: [PAUSE_CALL] }, "answered"]);
			const tool = await pauseTool(session);
			const run = session.prompt("start");
			await tool.started();
			await interrupt(session, tool.release);
			await withTimeout(session.waitForIdle(), 2_000, "queued input did not finish");
			await run;

			expect(mock.calls).toHaveLength(2);
			expect(sent(mock, 1)).toContain("change direction");
			expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
		});
	}

	it("a second empty Enter while the interrupt's continuation prepares its request does not interrupt it again", async () => {
		const { session, mock } = createSession([{ content: [PAUSE_CALL] }, "answered"]);
		const tool = await pauseTool(session);
		const ctx = createInteractiveModeContext({
			session,
			sessionManager: session.sessionManager,
			withLocalSubmission: async (_text, submit) => submit(),
			hasActiveBtw: () => false,
			hasActiveOmfg: () => false,
			isGuidedGoalInterviewActive: () => false,
		});
		new InputController(ctx).setupEditorSubmitHandler();
		const preparing = Promise.withResolvers<void>();
		const releasePreparation = Promise.withResolvers<void>();
		let held = false;
		const run = session.prompt("start");
		await tool.started();
		// A gate runs once the continuation has taken the steer off the queue, before its request opens.
		session.agent.addBeforeModelCall(async () => {
			if (held) return undefined;
			held = true;
			preparing.resolve();
			await releasePreparation.promise;
			return undefined;
		});
		try {
			await ctx.composer.onSubmit?.("change direction", ["change direction"]);
			const first = ctx.composer.onSubmit?.("", []);
			await withTimeout(preparing.promise, 2_000, "the continuation was not prepared");
			// The steer is already on its way into this request: interrupting would only restart it.
			const second = ctx.composer.onSubmit?.("", []);
			releasePreparation.resolve();
			await withTimeout(Promise.all([first, second]), 2_000, "the Enters did not settle");
			await withTimeout(session.waitForIdle(), 2_000, "queued input did not finish");
			await run;
		} finally {
			releasePreparation.resolve();
		}

		expect(mock.calls).toHaveLength(2);
		expect(sent(mock, 1)).toContain("change direction");
		expect(session.getLastAssistantMessage()?.stopReason).toBe("stop");
		// The first Enter's interrupt marker only: a second interrupt would add another and restart the request.
		const interrupted = session.agent.state.messages.filter(
			message => message.role === "assistant" && message.stopReason === "aborted" && message.content.length === 0,
		);
		expect(interrupted).toHaveLength(1);
	});

	const removals: Array<[string, Queue, (session: AgentSession) => unknown]> = [
		["dequeuing a steer", "steering", s => s.popLastQueuedMessage()],
		["dequeuing a follow-up", "followUp", s => s.popLastQueuedMessage()],
		["taking back a queued batch", "steering", s => s.dropQueuedMessages(s.agent.peekSteeringQueue())],
	];
	for (const [name, queue, remove] of removals) {
		it(`${name} keeps the one already on its way to the model listed, and an interrupt gives it back`, async () => {
			const { session } = createSession([{ content: [PAUSE_CALL] }, "answered", "answered"]);
			const tool = await pauseTool(session);
			const delivering = Promise.withResolvers<void>();
			const releaseDelivery = Promise.withResolvers<void>();
			// Holds the request that carries the first message after it left the queue, before the request opens.
			session.agent.addBeforeModelCall(async () => {
				if (session.agent.peekDeliveringMessages(queue).length === 0) return undefined;
				delivering.resolve();
				await releaseDelivery.promise;
				return undefined;
			});
			const run = session.prompt("start");
			try {
				await tool.started();
				const streamingBehavior = queue === "steering" ? "steer" : "followUp";
				await session.prompt("on its way", { streamingBehavior });
				await session.prompt("still queued", { streamingBehavior });
				tool.release();
				await withTimeout(delivering.promise, 2_000, "the first message was not taken for a request");

				remove(session);
				const listed = session.getQueuedMessages()[queue];
				const restored = session.clearQueue({ forInterrupt: true })[queue].map(message => message.text);
				const aborted = session.abort();
				releaseDelivery.resolve();
				await withTimeout(Promise.all([aborted, run]), 2_000, "the interrupted run did not end");

				expect({ listed, restored, recorded: userContents(session) }).toEqual({
					listed: ["on its way"],
					restored: ["on its way"],
					recorded: texts("start"),
				});
			} finally {
				tool.release();
				releaseDelivery.resolve();
			}
		});
	}

	it("dequeuing an ultrathink prompt mid-stream restores the text and drops its companion notice", async () => {
		const { session } = createSession(["host answer"]);
		const { queuedShape, cleared, hasQueuedAfterClear } = await runWithYield(session, async () => {
			// Real path: a magic-keyword prompt steered mid-stream enqueues the hidden
			// notice immediately before the user message.
			await session.prompt("ultrathink fix it", { streamingBehavior: "steer" });
			const queuedShape = kinds(session.agent.peekSteeringQueue());
			// Alt+Up restore mid-flight: only the user's text returns; the companion
			// notice must not be left orphaned in the queue.
			const cleared = session.clearQueue();
			return { queuedShape, cleared, hasQueuedAfterClear: session.agent.hasQueuedMessages() };
		});

		expect(queuedShape).toEqual(["ultrathink-notice", "user"]);
		expect(cleared.steering).toEqual([
			{ text: "ultrathink fix it", richText: ["ultrathink fix it"], images: undefined },
		]);
		expect(hasQueuedAfterClear).toBe(false);
	});

	const imageDeliveries: Array<[string, (session: AgentSession) => Promise<unknown>]> = [
		["a queued one-at-a-time follow-up", s => s.followUp(IMAGE_PROMPT, [PATH_PASTED_IMAGE])],
		[
			"an aside sent mid-stream",
			s => s.prompt(IMAGE_PROMPT, { images: [PATH_PASTED_IMAGE], streamingBehavior: "aside" }),
		],
	];
	for (const [name, submit] of imageDeliveries) {
		it(`delivers a path-pasted image's source path in the same turn as ${name}`, async () => {
			const { session, mock } = createSession(["initial", "image answer"]);
			session.agent.setFollowUpMode("one-at-a-time");
			await runWithYield(session, () => submit(session));

			expect(mock.calls).toHaveLength(2);
			expect(sent(mock, 1)).toContain(IMAGE_SOURCE_PATH);
			expect(sent(mock, 1)).toContain("What is in [Image #1]?");
			expect(session.agent.hasQueuedMessages()).toBe(false);
		});
	}

	it("a fresh user prompt delivers queued steer and follow-up work", async () => {
		const { session } = createSession(["one", "two", "three"]);
		const timestamp = Date.now();
		session.agent.steer({ role: "user", content: "queued steer", steering: true, attribution: "user", timestamp });
		session.agent.followUp({ role: "user", content: "queued follow-up", attribution: "user", timestamp });

		await session.prompt("hello");
		await session.waitForIdle();

		// Sending a fresh prompt is the opportunity to drain everything: the steer folds
		// into the new turn and the follow-up runs as its continuation — nothing stranded.
		expect(session.agent.state.messages.map(userText)).toEqual(
			expect.arrayContaining(["hello", "queued steer", "queued follow-up"]),
		);
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	it("resumes a queued steer left behind a non-advisor custom transcript tail", async () => {
		const { session } = createSession(["first answer", "resumed"]);
		await session.prompt("first");
		// A non-advisor custom (e.g. a flushed irc:incoming aside) is the literal transcript tail.
		// A queued steer must resume regardless of tail role — Agent.continue injects it via the
		// initial steering poll — so the old advisor-only look-back can no longer strand it.
		const aside = hidden("irc:incoming", "peer pinged you", Date.now(), { attribution: "agent", display: true });
		session.agent.emitExternalEvent({ type: "message_start", message: aside });
		session.agent.emitExternalEvent({ type: "message_end", message: aside });

		const delivered = nextUserMessage(session, "resume me");
		await session.steer("resume me");
		await delivered;
		await session.waitForIdle();

		expect(session.agent.peekSteeringQueue()).toEqual([]);
	});

	it("delivers an RPC skill through the default steering queue with its invocation intact", async () => {
		const { session, mock } = createSession(["initial", "skill response"]);
		const queued = await runWithYield(session, async () => {
			await runRpcSkill(session, SKILL_INVOCATION);
			return session.getQueuedMessages();
		});

		expect(queued).toMatchObject({ steering: [SKILL_INVOCATION], followUp: [], liveSteered: 0 });
		expect(session.messages.filter(m => m.role === "custom" && m.customType === "skill-prompt")).toMatchObject([
			{ content: expect.stringContaining("focus on risks\nand correctness") },
		]);
		expect(mock.calls).toHaveLength(2);
		expect(sent(mock, 1)).toContain("Review the supplied code.");
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});

	describe("removeQueuedMessage", () => {
		for (const kind of ["prompt", "skill"] as const) {
			it(`claims concurrent ${kind} companions atomically in one-at-a-time mode`, async () => {
				const { session, mock } = createSession(["initial", "kept B"]);
				const queue: Queue = kind === "prompt" ? "steering" : "followUp";
				const peek = () => [
					...(queue === "steering" ? session.agent.peekSteeringQueue() : session.agent.peekFollowUpQueue()),
				];
				session.agent.setSteeringMode("one-at-a-time");
				session.agent.setFollowUpMode("one-at-a-time");
				const chip = (name: string) => `${kind === "prompt" ? "" : "/skill:reviewer "}ultrathink ${name}`;
				const submit = (name: string) =>
					kind === "prompt"
						? session.prompt(chip(name), { streamingBehavior: "steer" })
						: session.promptCustomMessage(
								{
									customType: "skill-prompt",
									content: `Expanded review context for ${name}`,
									display: true,
									attribution: "user",
									details: { name: "reviewer", args: `ultrathink ${name}` },
								},
								{ streamingBehavior: "followUp", queueChipText: chip(name) },
							);
				let remaining: readonly AgentMessage[] = [];
				let pendingAtFirstRecord: readonly string[] | undefined;
				let removedAfterClaim: boolean | undefined;
				session.agent.subscribe(event => {
					if (event.type !== "message_start" || event.message !== remaining[0]) return;
					pendingAtFirstRecord = session.getQueuedMessages()[queue];
					removedAfterClaim = session.removeQueuedMessage(chip("keep B"), queue);
				});
				const { queued, removed } = await runWithYield(session, async () => {
					// Hold the running turn while both real submissions cross their async
					// preprocessing from the same barrier, without serializing either call.
					const release = Promise.withResolvers<void>();
					const both = Promise.all([
						release.promise.then(() => submit("cancel A")),
						release.promise.then(() => submit("keep B")),
					]);
					release.resolve();
					await both;
					const queued = peek();
					const removed = session.removeQueuedMessage(chip("cancel A"), queue);
					remaining = peek();
					return { queued, removed };
				});

				const userRole = kind === "prompt" ? "user" : "skill-prompt";
				expect(kinds(queued)).toEqual(["ultrathink-notice", userRole, "ultrathink-notice", userRole]);
				expect(removed).toBe(true);
				expect(remaining).toEqual(queued.slice(2));
				// The claimed message stays listed until the transcript records it (its companion
				// comes first), but removal can no longer reach it.
				expect(pendingAtFirstRecord).toEqual([chip("keep B")]);
				expect(removedAfterClaim).toBe(false);
				const notices = session.messages.filter(
					(message): message is CustomMessage =>
						message.role === "custom" && message.customType === "ultrathink-notice",
				);
				expect<readonly AgentMessage[]>(notices).toEqual([queued[2]]);
				expect(mock.calls).toHaveLength(2);
				expect(sent(mock, 1)).toContain("keep B");
				expect(sent(mock, 1)).not.toContain("cancel A");
				expect(sent(mock, 1)).toContain(JSON.stringify(notices[0].content).slice(1, -1));
				expect(session.agent.hasQueuedMessages()).toBe(false);
			});
		}

		const keyword = "cancel this ultrathink";
		const skill = "/skill:reviewer  ultrathink focus\non risks";
		const cancellations: Array<[Queue, string, (session: AgentSession) => Promise<unknown>]> = [
			["steering", keyword, s => s.prompt(keyword, { streamingBehavior: "steer" })],
			["followUp", keyword, s => s.prompt(keyword, { streamingBehavior: "followUp" })],
			["followUp", IMAGE_PROMPT, s => s.followUp(IMAGE_PROMPT, [PATH_PASTED_IMAGE])],
			["followUp", skill, s => runRpcSkill(s, skill, "followUp")],
		];
		for (const [queue, chip, submit] of cancellations) {
			it(`prevents delivery of a queued ${queue} ${JSON.stringify(chip)} and its hidden companions`, async () => {
				const { session, mock } = createSession(["initial"]);
				const { queued, removed } = await runWithYield(session, async () => {
					await submit(session);
					const queued = session.getQueuedMessages()[queue];
					return { queued, removed: session.removeQueuedMessage(chip, queue) };
				});

				expect(queued).toEqual([chip]);
				expect(removed).toBe(true);
				expect(session.removeQueuedMessage(chip, queue)).toBe(false);
				expect(session.agent.hasQueuedMessages()).toBe(false);
				expect(mock.calls).toHaveLength(1);
				expect(kinds(session.messages)).toEqual(["user", "assistant"]);
			});
		}

		for (const queue of ["steering", "followUp"] as const) {
			it(`removes only the first user match and its companions from ${queue}`, async () => {
				const { session } = createSession([]);
				const advisor = hidden("advisor", "duplicate", 1, { attribution: "agent", display: true });
				const handoff: AgentMessage = { role: "user", content: "duplicate", attribution: "agent", timestamp: 1 };
				const first: AgentMessage = { role: "user", content: "duplicate", timestamp: 3 };
				const keptCompanion = hidden("image-attachment-description", "hidden", 4);
				const duplicate: AgentMessage = { ...first, timestamp: 5 };
				const companions = ["ultrathink-notice", "video-attachment", "image-attachment-description"].map(type =>
					hidden(type, "hidden", 2),
				);
				const selected = [advisor, handoff, ...companions, first, keptCompanion, duplicate];
				const other = [hidden("image-attachment-description", "hidden", 6), { ...first, timestamp: 7 }];
				const expectQueues = (remaining: AgentMessage[]) => {
					expect(session.agent.peekSteeringQueue()).toEqual(queue === "steering" ? remaining : other);
					expect(session.agent.peekFollowUpQueue()).toEqual(queue === "followUp" ? remaining : other);
				};
				session.agent.replaceQueues(
					queue === "steering" ? selected : other,
					queue === "followUp" ? selected : other,
				);

				expect(session.getQueuedMessages()[queue]).toEqual(["duplicate", "duplicate"]);
				expect(session.removeQueuedMessage("duplicate", queue)).toBe(true);
				expectQueues([advisor, handoff, keptCompanion, duplicate]);
				// Hidden companions, agent-authored messages, and unknown text never match.
				expect(session.removeQueuedMessage("hidden", queue)).toBe(false);
				expect(session.removeQueuedMessage("absent", queue)).toBe(false);
				expect(session.removeQueuedMessage("duplicate", queue)).toBe(true);
				expect(session.removeQueuedMessage("duplicate", queue)).toBe(false);
				expectQueues([advisor, handoff]);
				expect(session.getQueuedMessages()[queue]).toEqual([]);
			});
		}
	});

	describe("promoteQueuedMessage", () => {
		it("moves the first duplicate behind existing steering and delivers every queued occurrence once", async () => {
			const { session } = createSession(["initial", "steered", "followed up"]);
			session.setSteeringMode("all");
			session.setFollowUpMode("all");
			let first: AgentMessage | undefined;
			let second: AgentMessage | undefined;
			const { promoted, queued } = await runWithYield(session, async () => {
				await session.steer("existing");
				await session.followUp("duplicate");
				await session.followUp("unrelated");
				await session.followUp("duplicate");
				[first, , second] = session.agent.peekFollowUpQueue();
				first!.timestamp = 1_000;
				second!.timestamp = 2_000;
				return { promoted: session.promoteQueuedMessage("duplicate"), queued: session.getQueuedMessages() };
			});

			expect(promoted).toBe(true);
			expect(queued).toMatchObject({
				steering: ["existing", "duplicate"],
				followUp: ["unrelated", "duplicate"],
				liveSteered: 0,
			});
			const delivered = session.messages.filter(message => message.role === "user");
			expect(delivered.map(message => message.content)).toEqual(
				texts("start", "existing", "duplicate", "unrelated", "duplicate"),
			);
			expect(delivered[2]).toMatchObject({ timestamp: first!.timestamp, steering: true });
			expect<AgentMessage | undefined>(delivered[4]).toEqual(second);
			expect(delivered[4]).not.toHaveProperty("steering");
			expect(session.agent.hasQueuedMessages()).toBe(false);
		});

		it("matches raw and expanded template chips without expanding a queued prompt again", async () => {
			const { session } = createSession(
				["initial", "steered"],
				[{ name: "review", description: "Review", content: "Review $1", source: "(test)" }],
			);
			session.setSteeringMode("all");
			const promoted = await runWithYield(session, async () => {
				await session.followUp("/review raw", undefined, { expandPromptTemplates: false });
				await session.followUp("/review expanded");
				await session.followUp("/review chip");
				return ["/review raw", "/review expanded", "Review chip"].map(chip => session.promoteQueuedMessage(chip));
			});

			expect(promoted).toEqual([true, true, true]);
			expect(userContents(session)).toEqual(texts("start", "/review raw", "Review expanded", "Review chip"));
			expect(session.agent.hasQueuedMessages()).toBe(false);
		});

		it("promotes a queued file-based slash command by its raw invocation, then removes it from steering", async () => {
			const { session } = createSession([]);
			session.setSlashCommands([{ name: "cmd", description: "Test", content: "Expanded $1", source: "(test)" }]);
			// #dispatchPrompt's slash-command rewrite only runs on prompt(); force
			// the busy-session queueing branch without a real turn.
			session.agent.state.isStreaming = true;
			try {
				expect(await session.prompt("/cmd args", { streamingBehavior: "followUp" })).toBe(true);
				expect(session.getQueuedMessages().followUp).toEqual(["Expanded args"]);
				// Promotion moves the same message object into the steering queue; its
				// raw-text record must follow so the caller can still remove it by the
				// exact "/cmd args" it originally submitted.
				expect(session.promoteQueuedMessage("/cmd args")).toBe(true);
				expect(session.getQueuedMessages()).toMatchObject({
					steering: ["Expanded args"],
					followUp: [],
					liveSteered: 0,
				});
				expect(session.removeQueuedMessage("/cmd args", "steering")).toBe(true);
				expect(session.getQueuedMessages().steering).toEqual([]);
			} finally {
				session.agent.state.isStreaming = false;
			}
		});

		it("delivers each promoted companion group in one model turn in one-at-a-time mode", async () => {
			const { session, sessionManager, mock } = createSession(["initial", "steered", "custom", "followed up"]);
			session.setSteeringMode("one-at-a-time");
			session.setFollowUpMode("one-at-a-time");
			const videoNotice = hidden("video-attachment", "Video source: /tmp/clip.mp4", 8);
			const keywordNotice = hidden("ultrathink-notice", "Use extended reasoning for this request.", 9);
			const companion = hidden("image-attachment-description", "The attached image contains a diagram.", 10);
			const imagePrompt: AgentMessage = { role: "user", content: [IMAGE], attribution: "user", timestamp: 11 };
			const guest = "Expanded guest request";
			const details = { from: "guest", __queueChipText: "/guest request", nested: { preserve: true } };
			const customPrompt = hidden(COLLAB_PROMPT_TYPE, guest, 12, { display: true, details });
			const otherCompanion = hidden("image-attachment-description", "Other image description", 13);
			const otherPrompt: AgentMessage = { role: "user", content: "Other request", timestamp: 14 };
			const queued = [videoNotice, keywordNotice, companion, imagePrompt, customPrompt, otherCompanion, otherPrompt];
			let promoted: boolean[] = [];
			session.subscribe(event => {
				if (event.type !== "turn_end" || promoted.length) return;
				session.agent.replaceQueues([], queued);
				promoted = [session.promoteQueuedMessage("[Image]"), session.promoteQueuedMessage("/guest request")];
			});

			await session.prompt("start");
			await session.waitForIdle();

			expect(promoted).toEqual([true, true]);
			const delivered = session.messages.filter(message => message.role === "custom" || message.role === "user");
			expect(delivered.slice(1)).toEqual([
				...queued.slice(0, 3),
				{ ...imagePrompt, steering: true },
				...queued.slice(4),
			]);
			expect(mock.calls).toHaveLength(4);
			expect(mock.calls[1].context.messages).toContainEqual(
				expect.objectContaining({ role: "user", content: [expect.objectContaining(IMAGE)] }),
			);
			const [firstSteered, secondSteered] = [sent(mock, 1), sent(mock, 2)];
			for (const notice of [companion, keywordNotice, videoNotice]) {
				expect(firstSteered).toContain(notice.content as string);
			}
			expect(firstSteered).not.toContain(guest);
			expect(firstSteered).not.toContain("Other request");
			expect(secondSteered).toContain(guest);
			expect(secondSteered).not.toContain("Other image description");
			expect(collabEntries(sessionManager)).toMatchObject([
				{ content: guest, details: { from: "guest", nested: { preserve: true } }, display: true },
			]);
			expect(session.agent.hasQueuedMessages()).toBe(false);
		});

		it("enqueues live keyword companion groups synchronously during streaming in one-at-a-time mode", async () => {
			const { session, mock } = createSession(["initial", "steered"]);
			cfgMagicKeywordsEnabled.set(session.settings, true);
			cfgMagicKeyword.ultrathink.set(session.settings, true);
			session.setSteeringMode("one-at-a-time");
			// Not awaited inside the yield hook: the steer must reach the queue before the hook returns.
			const { steer } = await runWithYield(session, () => ({
				steer: session.prompt("review this ?ultrathink", { images: [IMAGE], streamingBehavior: "steer" }),
			}));
			await steer;
			await session.waitForIdle();

			expect(mock.calls).toHaveLength(2);
			expect(sent(mock, 1)).toContain("Multi-step reasoning");
			// The early streaming branch queues before normalization runs; its
			// notice-only metadata must not be mistaken for prepared attachments,
			// or the attachment never reaches the model.
			const steered = mock.calls[1].context.messages.find(m => JSON.stringify(m).includes("review this"));
			expect(steered?.content).toContainEqual(expect.objectContaining({ type: "image" }));
			expect(session.agent.hasQueuedMessages()).toBe(false);
			expect(kinds(session.messages)).toContain("ultrathink-notice");
		});

		it("wakes an idle follow-up with one queue_update and rejects a stale promotion without replaying it", async () => {
			const { session, mock } = createSession(["delivered"]);
			await session.followUp("wake me");
			expect(session.getQueuedMessages()).toMatchObject({ steering: [], followUp: ["wake me"], liveSteered: 0 });
			const delivered = nextUserMessage(session, "wake me");
			const updates: object[] = [];
			const unsubscribe = session.subscribe(event => {
				if (event.type === "queue_update")
					updates.push({ steering: event.steering, followUp: event.followUp, liveSteered: event.liveSteered });
			});

			expect(session.promoteQueuedMessage("wake me")).toBe(true);
			// Synchronous snapshot: the idle drain has not dequeued it yet, so it never shows missing.
			expect(updates).toEqual([{ steering: ["wake me"], followUp: [], liveSteered: 0 }]);
			unsubscribe();
			await delivered;
			await session.waitForIdle();

			expect(session.promoteQueuedMessage("wake me")).toBe(false);
			expect(session.agent.hasQueuedMessages()).toBe(false);
			expect(mock.calls).toHaveLength(1);
			expect(userContents(session)).toHaveLength(1);
		});

		for (const mode of ["immediate", "wait"] as const) {
			it(`honors ${mode} interruption when promoting during an interruptible tool`, async () => {
				const calls = ["first", "second"].map(value => ({ ...PAUSE_CALL, id: value, arguments: { value } }));
				const { session } = createSession([{ content: calls }, "steered"]);
				// "wait" mode spares only side-effecting work; interruptible waits are cut short in either mode.
				const tool = await pauseTool(session, { interruptible: mode === "immediate" });
				session.setInterruptMode(mode);
				session.setSteeringMode("one-at-a-time");
				session.setFollowUpMode("one-at-a-time");
				const prompt = session.prompt("start");
				try {
					await tool.started();
					await session.followUp("change direction");
					expect(session.promoteQueuedMessage("change direction")).toBe(true);
					if (mode === "immediate")
						await withTimeout(tool.aborted, 2_000, "Promotion did not wake the tool interrupt");
				} finally {
					tool.release();
					await prompt;
				}
				await session.waitForIdle();

				expect(tool.executed).toEqual(mode === "immediate" ? ["first"] : ["first", "second"]);
				const modes = [session.interruptMode, session.steeringMode, session.followUpMode];
				expect(modes).toEqual([mode, "one-at-a-time", "one-at-a-time"]);
				expect(userContents(session)).toEqual(texts("start", "change direction"));
				expect(session.agent.hasQueuedMessages()).toBe(false);
			});
		}
	});
});
