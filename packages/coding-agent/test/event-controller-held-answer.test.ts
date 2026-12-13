import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall, Usage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { AssistantView, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { RequestMonitor } from "@oh-my-pi/pi-coding-agent/session/request-trace";
import type { AdvisorMessageDetails } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { sessionMessagePersistenceKey } from "@oh-my-pi/pi-coding-agent/session/turn-persistence";
import { cfgSpeechEnabled, cfgSpeechMode } from "@oh-my-pi/pi-coding-agent/tts/settings";
import { vocalizer } from "@oh-my-pi/pi-coding-agent/tts/vocalizer";
import { REVISED_HELD_ANSWER_LABEL } from "../src/ui/transcript/messages/assistant-message";
import { isSettled } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { initTheme } from "../src/ui/theme/service";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { blockText, transcriptText } from "./helpers/transcript-text";

const ANSWER = "HELD FINAL ANSWER BODY";
const REWRITE = "REWRITTEN ANSWER";
const THOUGHT = "PRIVATE REASONING TRACE";

function zeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function assistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-test",
		stopReason,
		usage: zeroUsage(),
		timestamp: 1,
	};
}

const answer = (text: string = ANSWER): AssistantMessage => assistantMessage([{ type: "text", text }]);

/** `message` with billed tokens, so its turn draws a usage line. */
function billed(message: AssistantMessage): AssistantMessage {
	return { ...message, usage: { ...zeroUsage(), input: 10, output: 5, totalTokens: 15 } };
}

/** An advisor card. With `revises`, it sends that draft (or the draft with that key) back for a rewrite. */
function advisorCard(revises?: AssistantMessage | string): AgentMessage {
	const details: AdvisorMessageDetails = { notes: [{ note: "fix the answer", severity: "blocker" }] };
	if (revises) {
		details.revisedHeldAnswer = typeof revises === "string" ? revises : sessionMessagePersistenceKey(revises);
	}
	return {
		role: "custom",
		customType: "advisor",
		content: "Advisor:\n- [blocker] fix the answer",
		display: true,
		attribution: "agent",
		timestamp: 2,
		details,
	} as AgentMessage;
}

type AnswerHold = "held" | "revised" | undefined;

function createFixture(holdActive: boolean, answerHold: (message: AgentMessage) => AnswerHold = () => undefined) {
	const ctx = createInteractiveModeContext({
		session: {
			isStreaming: true,
			isRunActive: true,
			isAdvisorAnswerHoldActive: () => holdActive,
			getAdvisorAnswerHold: answerHold,
			requests: new RequestMonitor(),
		},
		lastAssistantUsage: zeroUsage(),
	});
	const controller = new EventController(ctx);
	ctx.eventController = controller;
	const helpers = new UiHelpers(ctx);
	ctx.addMessageToChat = (message, options) => helpers.addMessageToChat(message, options);
	/** The run stops streaming, so the next `agent_end` is its terminal settle. */
	const stopStreaming = () => {
		// The context's session stub keeps `isStreaming` as a plain writable field.
		const sessionStub: { isStreaming: boolean; isRunActive: boolean } = ctx.session;
		sessionStub.isStreaming = false;
		sessionStub.isRunActive = false;
	};
	return { controller, ctx, helpers, stopStreaming };
}

/** Clear and replay committed messages, as `rebuildChatFromMessages` / `renderInitialMessages` do. */
function rebuild(helpers: UiHelpers, ctx: InteractiveModeContext, messages: AgentMessage[]): void {
	ctx.shell.transcript.clear();
	helpers.renderSessionContext({ messages, models: {}, injectedTtsrRules: [], mode: "none" });
}

const MESSAGE_START: AgentSessionEvent = { type: "message_start", message: assistantMessage([]) };

function textDelta(message: AssistantMessage, delta: string): AgentSessionEvent {
	return {
		type: "message_update",
		message,
		assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial: message },
	} as AgentSessionEvent;
}

async function streamFinalAnswer(
	controller: EventController,
	final: AssistantMessage,
	text: string = ANSWER,
): Promise<void> {
	await controller.handleEvent(MESSAGE_START);
	await controller.handleEvent(textDelta(final, text));
	await controller.handleEvent({ type: "message_end", message: final });
}

function review(state: "reviewing" | "released" | "revised" | "completed" | "restored"): AgentSessionEvent {
	return { type: "advisor_answer_review", state };
}

const AGENT_END: AgentSessionEvent = { type: "agent_end", messages: [] };

function rendered(ctx: InteractiveModeContext): string {
	return transcriptText(ctx.shell, 120);
}

function assistantViews(ctx: InteractiveModeContext): AssistantView[] {
	return ctx.shell.transcript.blocks().flatMap(block => {
		const entry = ctx.transcriptEntry(block);
		return entry?.kind === "assistant" ? [entry.view] : [];
	});
}

/** The view's non-blank terminal rows, trimmed. */
function viewLines(view: AssistantView): string[] {
	return blockText(view.block)
		.split("\n")
		.map(line => line.trim())
		.filter(Boolean);
}

/** Whether the view's block may move into scrollback (settling runs in a microtask). */
async function settled(view: AssistantView): Promise<boolean> {
	await Promise.resolve();
	return isSettled(view.block.node);
}

/** Enable speech in `mode` and record every text the controller hands the vocalizer. */
function recordSpeech(mode: "assistant" | "all" | "yield"): () => string[] {
	cfgSpeechEnabled.set(settings, true);
	cfgSpeechMode.set(settings, mode);
	const spoken: string[] = [];
	vi.spyOn(vocalizer, "pushDelta").mockImplementation(text => {
		spoken.push(text);
	});
	vi.spyOn(vocalizer, "speak").mockImplementation(text => {
		spoken.push(text);
	});
	vi.spyOn(vocalizer, "flush").mockImplementation(() => {});
	return () => spoken;
}

describe("EventController advisor.holdFinalAnswer", () => {
	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.smoothStreaming": false } });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
	});

	it("keeps a held final answer and its usage line off screen and unsettled until the review releases it", async () => {
		const { controller, ctx } = createFixture(true);
		const final = billed(
			assistantMessage([
				{ type: "thinking", thinking: THOUGHT },
				{ type: "text", text: ANSWER },
			]),
		);

		await streamFinalAnswer(controller, final);

		const [held] = assistantViews(ctx);
		expect(rendered(ctx)).not.toContain(ANSWER);
		expect(rendered(ctx)).not.toContain("tok this turn");
		expect(rendered(ctx)).toContain(THOUGHT);
		expect(await settled(held!)).toBe(false);

		await controller.handleEvent(review("released"));

		expect(rendered(ctx)).toContain(ANSWER);
		expect(rendered(ctx)).toContain("tok this turn");
		expect(await settled(held!)).toBe(true);
		expect(ctx.setWorkingMessage).toHaveBeenLastCalledWith();
	});

	it("names the held answer's review on the working row, then the advisor wait once the answer is shown", async () => {
		const { controller, ctx } = createFixture(true);
		await streamFinalAnswer(controller, answer());
		await controller.handleEvent(review("reviewing"));
		await controller.handleEvent({ type: "advisor_catchup_start", advisors: ["verifier"] });

		expect(ctx.setWorkingMessage).toHaveBeenLastCalledWith(expect.stringContaining("/advisor show"));

		// The reveal timer shows the answer while the review goes on.
		await controller.handleEvent(review("released"));

		expect(rendered(ctx)).toContain(ANSWER);
		expect(ctx.setWorkingMessage).toHaveBeenLastCalledWith("Waiting for review by advisor verifier");
	});

	it("reports no stable rows while a held reply streams its thinking", async () => {
		const { controller, ctx } = createFixture(true);
		const thinking = assistantMessage([{ type: "thinking", thinking: `${THOUGHT}\n\nMORE REASONING\n\nSTILL MORE` }]);
		await controller.handleEvent(MESSAGE_START);
		await controller.handleEvent({
			type: "message_update",
			message: thinking,
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "STILL MORE", partial: thinking },
		} as AgentSessionEvent);

		const [held] = assistantViews(ctx);
		const env = staticEnvironment(loadThemeSync("dark"), { now: 0 });
		expect(blockText(held!.block)).toContain(THOUGHT);
		expect(paintNode(env, held!.block.node, 120).stable ?? 0).toBe(0);
	});

	it("shows a still-held answer when its loop pauses while background work keeps the run open", async () => {
		const { controller, ctx } = createFixture(true);
		await streamFinalAnswer(controller, answer());

		expect(rendered(ctx)).not.toContain(ANSWER);

		await controller.handleEvent({ type: "agent_pause", messages: [], yielded: true, awaiting: true });

		expect(rendered(ctx)).toContain(ANSWER);
		expect(await settled(assistantViews(ctx)[0]!)).toBe(true);
	});

	it("applies a review outcome that lands before the held answer's message_end", async () => {
		const { controller, ctx } = createFixture(true);
		const final = answer();
		await controller.handleEvent(MESSAGE_START);
		await controller.handleEvent(textDelta(final, ANSWER));

		await controller.handleEvent(review("released"));
		expect(rendered(ctx)).not.toContain(ANSWER);

		await controller.handleEvent({ type: "message_end", message: final });
		expect(rendered(ctx)).toContain(ANSWER);
		expect(await settled(assistantViews(ctx)[0]!)).toBe(true);
	});

	it("shows and speaks a held message as a working message once it gains a tool call", async () => {
		const spoken = recordSpeech("assistant");
		const { controller, ctx } = createFixture(true);
		const toolCall: ToolCall = { type: "toolCall", id: "toolu_held_probe", name: "held_probe", arguments: {} };
		const withTool = assistantMessage([{ type: "text", text: ANSWER }, toolCall], "toolUse");
		await controller.handleEvent(MESSAGE_START);
		await controller.handleEvent(textDelta(answer(), ANSWER));
		expect(rendered(ctx)).not.toContain(ANSWER);
		expect(spoken()).toEqual([]);

		await controller.handleEvent({
			type: "message_update",
			message: withTool,
			assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall, partial: withTool },
		} as AgentSessionEvent);

		expect(rendered(ctx)).toContain(ANSWER);
		expect(await settled(assistantViews(ctx)[0]!)).toBe(true);

		await controller.handleEvent({ type: "message_end", message: withTool });
		expect(spoken()).toEqual([ANSWER]);
	});

	// `assistant` withholds live deltas, `yield` the turn-end text; a replaced draft is never spoken.
	it.each([
		{ mode: "assistant", outcome: "released", speech: [ANSWER] },
		{ mode: "yield", outcome: "released", speech: [ANSWER] },
		{ mode: "all", outcome: "revised", speech: [] },
	] as const)(
		"speaks a held answer in $mode mode only once its review ends: $outcome",
		async ({ mode, outcome, speech }) => {
			const spoken = recordSpeech(mode);
			const { controller } = createFixture(true);
			const final = answer();
			await streamFinalAnswer(controller, final);
			await controller.handleEvent({ type: "turn_end", message: final, toolResults: [] });
			await controller.handleEvent(review("reviewing"));

			expect(spoken()).toEqual([]);

			await controller.handleEvent(review(outcome));
			await controller.handleEvent(AGENT_END);

			expect(spoken()).toEqual([...speech]);
		},
	);

	it("withholds a held answer's deltas that arrive before its queued message_start is handled", async () => {
		const spoken = recordSpeech("assistant");
		const { controller, ctx } = createFixture(true);
		const final = answer();
		// An in-flight handler run queues the following events behind it.
		ctx.isInitialized = false;
		const initGate = Promise.withResolvers<void>();
		ctx.init = vi.fn(async () => {
			ctx.isInitialized = true;
			await initGate.promise;
		});
		const inFlight = controller.dispatchSessionEvent({ type: "turn_start" });
		const started = controller.dispatchSessionEvent(MESSAGE_START);
		void controller.dispatchSessionEvent(textDelta(final, ANSWER));

		expect(spoken()).toEqual([]);

		initGate.resolve();
		await inFlight;
		await started;
		await controller.dispatchSessionEvent({ type: "message_end", message: final });
		expect(spoken()).toEqual([]);

		await controller.dispatchSessionEvent(review("released"));
		expect(spoken()).toEqual([ANSWER]);
	});

	// A focus switch resets the view, then restores the reply still streaming.
	// The restored hold owes speech the whole answer, the part streamed before
	// the switch included.
	it("speaks the whole held answer once when a focus resync restores its stream", async () => {
		const spoken = recordSpeech("assistant");
		const { controller } = createFixture(true);
		const partial = answer("FIRST HALF. ");
		const final = answer("FIRST HALF. SECOND HALF.");
		await controller.handleEvent(MESSAGE_START);
		await controller.handleEvent(textDelta(partial, "FIRST HALF. "));

		// As SessionFocusController does on attach: reset, then open the reply
		// from the next update's snapshot, which already holds that update's delta.
		controller.resetTranscriptAnchors();
		await controller.handleEvent({ type: "message_start", message: final });
		await controller.handleEvent(textDelta(final, "SECOND HALF."));
		await controller.handleEvent({ type: "message_end", message: final });
		expect(spoken()).toEqual([]);

		await controller.handleEvent(review("released"));

		expect(spoken()).toEqual(["FIRST HALF. SECOND HALF."]);
	});

	it("collapses a held answer to one dim line when the review steers a rewrite", async () => {
		const { controller, ctx } = createFixture(true);
		await streamFinalAnswer(controller, billed(answer()));

		await controller.handleEvent(review("revised"));

		const [revised] = assistantViews(ctx);
		expect(viewLines(revised!)).toEqual([REVISED_HELD_ANSWER_LABEL]);
		expect(rendered(ctx)).not.toContain(ANSWER);
		expect(await settled(revised!)).toBe(true);

		// Expanding errors must not disclose a rejected answer; the draft's own fold does.
		revised!.errorExpanded.set(true);
		expect(viewLines(revised!)).toEqual([REVISED_HELD_ANSWER_LABEL]);
		revised!.block.native()[0]!.handlers.onToggle!(false, { type: "toggle", key: "revised", collapsed: false });
		expect(viewLines(revised!)).toEqual([REVISED_HELD_ANSWER_LABEL, ANSWER]);
	});

	// A slow rewrite request: the loop stops before the request lands, and the
	// session reports a pause, not the run's end. The draft stays collapsed.
	it("keeps a draft sent back collapsed through a loop pause and once its rewrite answers", async () => {
		const { controller, ctx, stopStreaming } = createFixture(true);
		const draft = answer();
		await streamFinalAnswer(controller, draft);
		await controller.handleEvent(review("revised"));

		await controller.handleEvent({ type: "agent_pause", messages: [], yielded: false, awaiting: false });
		expect(rendered(ctx)).not.toContain(ANSWER);

		await controller.handleEvent({ type: "agent_start" });
		const card = advisorCard(draft);
		await controller.handleEvent({ type: "message_start", message: card });
		await controller.handleEvent({ type: "message_end", message: card });
		await streamFinalAnswer(controller, answer(REWRITE), REWRITE);
		await controller.handleEvent(review("completed"));
		await controller.handleEvent(review("released"));
		stopStreaming();
		await controller.handleEvent(AGENT_END);

		const text = rendered(ctx);
		expect(text).toContain(REWRITE);
		expect(text).not.toContain(ANSWER);
		expect(text).toContain(REVISED_HELD_ANSWER_LABEL);
	});

	it("restores a draft once when new user work arrives before the rewrite answers", async () => {
		const { controller, ctx, stopStreaming } = createFixture(true);
		await streamFinalAnswer(controller, answer());
		await controller.handleEvent(review("revised"));
		await controller.handleEvent(review("restored"));
		expect(rendered(ctx)).toContain(ANSWER);
		stopStreaming();
		await controller.handleEvent(AGENT_END);
		expect(rendered(ctx).split(ANSWER)).toHaveLength(2);
	});

	// One row per way a reply fails to be a complete answer: no text, a stop that is not `stop`, a pause.
	it.each([
		{ name: "thinking only", reply: assistantMessage([{ type: "thinking", thinking: THOUGHT }]) },
		{ name: "output limit", reply: assistantMessage([{ type: "text", text: "cut off" }], "length") },
		{ name: "paused progress", reply: { ...answer("checking"), stopDetails: { type: "pause_turn" as const } } },
	])("restores the draft live and on replay after $name without a complete rewrite", async ({ reply }) => {
		const { controller, ctx, helpers, stopStreaming } = createFixture(true);
		const draft = answer();
		await streamFinalAnswer(controller, draft);
		await controller.handleEvent(review("revised"));
		expect(rendered(ctx)).not.toContain(ANSWER);
		vi.spyOn(ctx.session, "isAdvisorAnswerHoldActive").mockReturnValue(false);
		await controller.handleEvent(MESSAGE_START);
		await controller.handleEvent({ type: "message_end", message: reply });
		stopStreaming();
		await controller.handleEvent(AGENT_END);
		expect(rendered(ctx)).toContain(ANSWER);

		rebuild(helpers, ctx, [draft, advisorCard(draft), reply]);
		expect(rendered(ctx)).toContain(ANSWER);
		expect(rendered(ctx)).not.toContain(REVISED_HELD_ANSWER_LABEL);
	});

	it("collapses a rebuilt draft whose rewrite request card is followed by the rewrite's answer", () => {
		const { ctx, helpers } = createFixture(false);
		const draft = answer();

		rebuild(helpers, ctx, [draft, advisorCard(draft), answer(REWRITE)]);

		const text = rendered(ctx);
		expect(text).toContain(REVISED_HELD_ANSWER_LABEL);
		expect(text).not.toContain(ANSWER);
		expect(text).toContain(REWRITE);
	});

	const fullDraftReplays: Array<{ name: string; after: (draft: AssistantMessage) => AgentMessage[] }> = [
		{ name: "its card sends back another draft", after: () => [advisorCard("another-draft"), answer(REWRITE)] },
		{
			name: "a new user request comes before the next answer",
			after: draft => [advisorCard(draft), { role: "user", content: "next", timestamp: 3 }, answer(REWRITE)],
		},
		{ name: "its rewrite never answered", after: draft => [advisorCard(draft)] },
		{ name: "the advisor card asks for no rewrite", after: () => [advisorCard(), answer(REWRITE)] },
	];
	it.each(fullDraftReplays)("rebuilds a draft in full when $name", ({ after }) => {
		const { ctx, helpers } = createFixture(false);
		const draft = answer();

		rebuild(helpers, ctx, [draft, ...after(draft)]);

		expect(rendered(ctx)).toContain(ANSWER);
		expect(rendered(ctx)).not.toContain(REVISED_HELD_ANSWER_LABEL);
	});

	it("renders a draft the session reports as revised in its one-line form before the card is persisted", () => {
		const final = answer();
		const { ctx, helpers } = createFixture(false, message => (message === final ? "revised" : undefined));

		rebuild(helpers, ctx, [final]);

		expect(rendered(ctx)).toContain(REVISED_HELD_ANSWER_LABEL);
		expect(rendered(ctx)).not.toContain(ANSWER);
	});

	it("keeps a draft the session still holds hidden across a rebuild, then shows and speaks it once on release", async () => {
		const spoken = recordSpeech("assistant");
		const final = answer();
		let hold: AnswerHold;
		const { controller, ctx, helpers } = createFixture(true, message => (message === final ? hold : undefined));
		await streamFinalAnswer(controller, final);
		hold = "held";
		const [outgoing] = assistantViews(ctx);

		controller.resetTranscriptAnchors();
		expect(await settled(outgoing!)).toBe(false);
		rebuild(helpers, ctx, [final]);
		const [rebuilt] = assistantViews(ctx);
		expect(rendered(ctx)).not.toContain(ANSWER);
		expect(await settled(rebuilt!)).toBe(false);

		hold = undefined;
		await controller.handleEvent(review("released"));
		await controller.handleEvent(AGENT_END);
		expect(rendered(ctx)).toContain(ANSWER);
		expect(await settled(rebuilt!)).toBe(true);
		expect(spoken()).toEqual([ANSWER]);
	});
});
