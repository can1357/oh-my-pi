/**
 * Contract: in the same session instance, a refusal holds queued input out of the transcript until an authorized
 * request sends it once after its explicit input. Already-recorded input stays displayed but out of provider history
 * until an accepted full request carries it at its original position. Unaccepted requests and same-instance resets
 * preserve those holds. Requests are inspected where they reach the provider.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import {
	Agent,
	AgentBusyError,
	type AgentEvent,
	type AgentMessage,
	type AgentTool,
	type StreamFn,
} from "@oh-my-pi/pi-agent-core";
import type {
	AssistantMessage,
	Context,
	completeSimple,
	ImageContent,
	LiveSteerClaim,
	Model,
	SimpleStreamOptions,
	ToolCall,
} from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { AutoLearnController } from "@oh-my-pi/pi-coding-agent/autolearn/controller";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LoadedCustomCommand } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/types";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { MEMORY_RECALL_CHANGES_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { ULTRATHINK_NOTICE } from "@oh-my-pi/pi-coding-agent/modes/magic-keywords";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { createAutoLearnCaptureRunner } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionSecrets } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import {
	type AgentSession,
	PromptDroppedError,
	type PromptOptions,
	SESSION_DISPOSED_DROP_REASON,
	SESSION_DISPOSED_ERROR,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AutoParallelCoordinator } from "@oh-my-pi/pi-coding-agent/session/auto-parallel";
import { BashRunner } from "@oh-my-pi/pi-coding-agent/session/bash-runner";
import {
	convertToLlm,
	SKILL_PROMPT_MESSAGE_TYPE,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import * as preciseStopClassifier from "@oh-my-pi/pi-coding-agent/session/precise-stop-classifier";
import { PrewalkCoordinator } from "@oh-my-pi/pi-coding-agent/session/prewalk";
import { RefusalHold } from "@oh-my-pi/pi-coding-agent/session/refusal-hold";
import type { AdvisorToolFactory } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionMaintenance } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { cfgSessionMaxCost } from "@oh-my-pi/pi-coding-agent/session/settings";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import * as unexpectedStopClassifier from "@oh-my-pi/pi-coding-agent/session/unexpected-stop-classifier";
import { SUBAGENT_COMMAND_OUTPUT_TYPE } from "@oh-my-pi/pi-coding-agent/slash-commands/subagent-commands";
import { type CompletionEstimate, startCompletionProbe } from "@oh-my-pi/pi-coding-agent/task/completion-probe";
import { remindUntilYield } from "@oh-my-pi/pi-coding-agent/task/yield-driver";
import { TodoTool } from "@oh-my-pi/pi-coding-agent/tools";
import type { ToolCommandState } from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import * as fileMentions from "@oh-my-pi/pi-coding-agent/utils/file-mentions";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { tagImageAttachmentSource } from "@oh-my-pi/pi-coding-agent/utils/image-source";
import { ImageDescriptions } from "@oh-my-pi/pi-coding-agent/utils/image-vision-fallback";
import { getPreservedArchive } from "@oh-my-pi/snapcompact";
import { nextTitle, stubTitleModel, useTitlingEnabled } from "./helpers/agent-session-8";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { createModeTerminal } from "./helpers/mode-terminal";
import { hold, requestsCarrying } from "./helpers/queued-message-fixtures";
import { turn as fallbackTurn, MINI, SONNET, sel, useRetryFallbackHarness } from "./helpers/retry-fallback-harness";
import {
	createExtensionSession,
	createTestSession,
	disposeTestSessions,
	harnessDir,
	onDispose,
	type TestSession,
	type TestSessionOptions,
} from "./helpers/t-agent-session-7";
import { blockText } from "./helpers/transcript-text";

const REFUSAL = new RangeError("memory withdrawn before the request");
const DENIAL = new Error("usage limit reached for every candidate model");
const PERSON = { origin: "outside" } as const;
const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const PNG = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJTcAAAAASUVORK5CYII=",
} as const;

const EARLIER = "Earlier request the person typed";
const FIRST = "First request the person typed";
const EXPLICIT = "Follow-up the person typed after the refusal";
const NEXT = "Next request the person typed";
const AUTOMATIC = "Prompt the session sent on its own";
const SIDE_QUESTION = "Side question the session asked on its own";
const HELD_USER_TEXT = "User text an extension sent after the refusal";
const MCP_KIND = "hold-mcp";
const MCP_MARKER = "Notice an MCP server queued after the refusal";
const HELD_NEXT_TURN = "Next-turn context an extension sent after the refusal";
const HELD_CARD = "Card an extension showed after the refusal";
const HELD_ASIDE = "Aside an extension sent after the refusal";
const NOTICE_AFTER_SECOND_REFUSAL = "Notice an MCP server queued after the second refusal";
const PEER_MESSAGE = "Peer message for this session";
const JOB_KIND = "hold-job-result";
const JOB_RESULT = "Result of a background job";
const OWN_FOLLOW_UP = "Follow-up an extension relayed for an outside caller";
const HELD = [HELD_USER_TEXT, MCP_MARKER, HELD_NEXT_TURN];
/** The opening of the notice an `ultrathink` prompt derives, as it appears serialized in a request or transcript. */
const ULTRATHINK_TEXT = JSON.stringify(ULTRATHINK_NOTICE).slice(1, 61);

// Scheduled continuations wait out 50-100ms settle delays through `scheduler.wait`; one macrotask hop keeps their order.
const originalSchedulerWait = scheduler.wait.bind(scheduler);

beforeEach(() => {
	vi.spyOn(scheduler, "wait").mockImplementation((_delayMs, options) => originalSchedulerWait(0, options));
});

afterEach(async () => {
	await disposeTestSessions();
	vi.restoreAllMocks();
	AsyncJobManager.resetForTests();
});

interface ProviderCall {
	model: Model;
	context: Context;
	options?: SimpleStreamOptions;
}

/** How one provider request plays out. */
type Turn = (stream: AssistantMessageEventStream, call: ProviderCall) => unknown;

let replies = 0;

function reply(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: ZERO_USAGE,
		stopReason,
		// A provider names each response. Without that name, a second reply that ends in the first reply's millisecond
		// with the same content reads as the saved first reply and is not saved.
		responseId: `response-${++replies}`,
		timestamp: Date.now(),
	};
}

const text = (value: string, stopReason: AssistantMessage["stopReason"] = "stop") =>
	reply([{ type: "text", text: value }], stopReason);

const answer: Turn = stream => {
	const message = text("ok");
	stream.push({ type: "start", partial: message });
	stream.push({ type: "done", reason: "stop", message });
};

/** Ends a stream that already started with a plain answer. */
const stop: Turn = stream => stream.push({ type: "done", reason: "stop", message: text("ok") });

/** The request's admission refuses it before its stream starts: the refusal is recorded, then the request fails. */
const refuse: Turn = (stream, { options }) => {
	options?.onDispatchRefusal?.(REFUSAL);
	stream.fail(REFUSAL);
};

const failBeforeStart: Turn = stream => stream.fail(new Error("provider overloaded before the stream started"));

function finishWithToolCall(stream: AssistantMessageEventStream): void {
	const toolCall: ToolCall = { type: "toolCall", id: `probe-${Date.now()}`, name: "probe", arguments: {} };
	const message = reply([toolCall], "toolUse");
	stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
	stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
	stream.push({ type: "done", reason: "toolUse", message });
}

/**
 * Signals `reached` once the request reaches the provider, which starts its stream unless `start` is false, and ends
 * only when the run is aborted.
 */
const streamUntilAborted =
	(reached: PromiseWithResolvers<void>, start = true): Turn =>
	(stream, { options }) => {
		if (start) stream.push({ type: "start", partial: text("") });
		options?.signal?.addEventListener(
			"abort",
			() => stream.push({ type: "error", reason: "aborted", error: text("", "aborted") }),
			{ once: true },
		);
		reached.resolve();
	};

/** Starts its stream, signals `started`, waits for `proceed`, then plays `then`. */
const streamThen =
	(started: PromiseWithResolvers<void>, proceed: Promise<unknown>, then: Turn): Turn =>
	(stream, call) => {
		stream.push({ type: "start", partial: text("") });
		started.resolve();
		void proceed.then(() => then(stream, call));
	};

/** A gate `hold()` makes: `wait()` signals `reached`, then blocks until `release()`. */
interface SetupGate {
	reached: Promise<void>;
	release(): void;
	wait(): Promise<void>;
}

/** Waits at `gate` once the request reaches the provider, then answers, or ends as aborted when its run was aborted. */
const writtenThenAborted =
	(gate: SetupGate): Turn =>
	async (stream, call) => {
		await gate.wait();
		if (call.options?.signal?.aborted) stream.push({ type: "error", reason: "aborted", error: text("", "aborted") });
		else answer(stream, call);
	};

/**
 * One provider for the session's primary stream function and its side stream function. Every primary request plays
 * the next of `turns` (the last repeats); every side request is answered.
 */
class Provider {
	readonly requests: Context[] = [];
	readonly sideRequests: Context[] = [];
	readonly #turns: Turn[];

	constructor(turns: Turn[]) {
		this.#turns = turns;
	}

	readonly stream: StreamFn = (model, context, options) => {
		const turn = this.#turns[Math.min(this.requests.length, this.#turns.length - 1)]!;
		this.requests.push(context);
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => void turn(stream, { model, context, options }));
		return stream;
	};

	readonly side: StreamFn = (model, context) => {
		this.sideRequests.push(context);
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => answer(stream, { model, context }));
		return stream;
	};
}

const probeTool: AgentTool = {
	name: "probe",
	label: "probe",
	description: "probe",
	parameters: type({}),
	execute: async () => ({ content: [{ type: "text", text: "probed" }] }),
};

interface Harness extends TestSession {
	s: AgentSession;
	provider: Provider;
}

function startSession(turns: Turn[], options: TestSessionOptions = {}): Harness {
	const provider = new Provider(turns);
	const test = createTestSession({
		tools: [probeTool],
		...options,
		agent: { streamFn: provider.stream, convertToLlm, ...options.agent },
		config: { sideStreamFn: provider.side, ...options.config },
	});
	registerYieldKind(test.session, MCP_KIND);
	return { ...test, s: test.session, provider };
}

/** Registers `kind` on the session's yield queue; an `outside` kind stands for a background job's result. */
function registerYieldKind(s: AgentSession, kind: string, outside = false): void {
	s.yieldQueue.register<string>(kind, {
		build: entries => ({
			role: "custom",
			customType: kind,
			content: entries.join("\n"),
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		}),
		...(outside ? { outside: true } : {}),
	});
}

const peerMessage = (id: string) => ({ id, from: "peer", to: "main", body: PEER_MESSAGE, ts: Date.now() });

/** The person's typed prompt, settled. */
async function explicit(s: AgentSession, value: string): Promise<void> {
	await s.prompt(value, PERSON);
	await s.waitForIdle();
}

/** The person's first prompt, which the provider refuses. */
async function refusedRun(h: Harness): Promise<void> {
	await explicit(h.s, FIRST);
	expect(h.s.getLastAssistantMessage()).toMatchObject({ stopReason: "error", errorDispatchRefused: true });
}

/** Input that arrives without authority after the refusal: extension user text, an MCP notice, next-turn context. */
async function holdInput(s: AgentSession, nextTurn = true): Promise<void> {
	await s.sendUserMessage(HELD_USER_TEXT);
	s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
	if (nextTurn) {
		await s.sendCustomMessage(
			{ customType: "held-next-turn", content: HELD_NEXT_TURN, display: false },
			{ deliverAs: "nextTurn", triggerTurn: true },
		);
	}
}

const serialized = (context: Context | undefined): string => JSON.stringify(context?.messages ?? []);
const occurrences = (context: Context | undefined, value: string): number =>
	serialized(context).split(value).length - 1;

/** How often `first` and each of `held` occur in `context`, and whether every one of `held` follows `first`. */
function behind(context: Context | undefined, first: string, held: readonly string[]) {
	const sent = serialized(context);
	const at = sent.indexOf(first);
	return {
		counts: [first, ...held].map(value => sent.split(value).length - 1),
		behind: at >= 0 && held.every(value => sent.indexOf(value) > at),
	};
}

const firstCarrying = (h: Harness, value: string): Context | undefined =>
	h.provider.requests.find(context => serialized(context).includes(value));

/** The saved user entry whose content holds `value`, a branch or navigation target. */
function userEntryId(s: AgentSession, value: string): string {
	const entry = s.sessionManager
		.getBranch()
		.find(
			candidate =>
				candidate.type === "message" &&
				candidate.message.role === "user" &&
				JSON.stringify(candidate.message.content).includes(value),
		);
	if (!entry) throw new Error(`Expected a user entry holding ${value}`);
	return entry.id;
}

/** Each of `values` is absent from the transcript the next request is built from and from the saved session. */
function expectOutOfTranscript(s: AgentSession, values: readonly string[]): void {
	const transcript = JSON.stringify(s.messages);
	const saved = JSON.stringify(s.sessionManager.getEntries());
	for (const value of values) {
		expect({ value, recorded: transcript.includes(value) || saved.includes(value) }).toEqual({
			value,
			recorded: false,
		});
	}
}

/** A peer's IRC message, settled; returns the requests its run sent. */
async function peerRun(h: Harness, id: string): Promise<Context[]> {
	const from = h.provider.requests.length;
	await h.s.deliverIrcMessage(peerMessage(id));
	await h.s.waitForIdle();
	const sent = h.provider.requests.slice(from);
	expect(requestsCarrying(sent, PEER_MESSAGE)).toBeGreaterThan(0);
	return sent;
}

/**
 * Starts a side call whose memory preparation the provider refuses: the refusal is recorded, then thrown. Returns
 * once the refusal is recorded, with the side call's own settlement.
 */
async function refusedSideCall(h: Harness): Promise<{ settled: Promise<unknown> }> {
	const refused = Promise.withResolvers<void>();
	const spy = vi.spyOn(SessionMemory.prototype, "prepareMemoryRequest").mockImplementation(async (...args) => {
		spy.mockRestore();
		args[2]?.(REFUSAL);
		refused.resolve();
		throw REFUSAL;
	});
	const settled = h.s.runEphemeralTurn({ promptText: SIDE_QUESTION, tools: false }).catch(() => undefined);
	expect(await Promise.race([refused.promise.then(() => true), settled.then(() => false)])).toBe(true);
	return { settled };
}

function expectCarriesNone(requests: readonly Context[], held: readonly string[]): void {
	for (const value of held) {
		expect({ value, requests: requestsCarrying(requests, value) }).toEqual({ value, requests: 0 });
	}
}

/** A request's new input, serialized: the messages after its last assistant turn. */
function newInput(request: Context): string {
	const lastReply = request.messages.findLastIndex(message => message.role === "assistant");
	return JSON.stringify(request.messages.slice(lastReply + 1));
}

/**
 * Each of `held` that `requests` carry rides behind `explicit` among that request's new input; a stopped request may
 * requeue `explicit`, and the request that sends it again carries them. Returns the held values carried that way,
 * which the transcript may then hold.
 */
function expectHeldOnlyBehindNewInput(
	requests: readonly Context[],
	explicit: string,
	held: readonly string[],
): Set<string> {
	const carried = new Set<string>();
	for (const request of requests) {
		const fresh = newInput(request);
		const at = fresh.indexOf(explicit);
		for (const value of held) {
			if (carried.has(value) || !serialized(request).includes(value)) continue;
			const behindNew = at >= 0 && fresh.indexOf(value) > at;
			expect({ value, behindNew }).toEqual({ value, behindNew: true });
			carried.add(value);
		}
	}
	return carried;
}

/** A usage check the test can make deny the next model call it guards: the denial is recorded, then thrown. */
function usageGate(): { denyNext(): void } {
	let deny = false;
	vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementation(
		async (_signal, _confirmer, onDenial) => {
			if (!deny) return false;
			deny = false;
			onDenial?.(DENIAL);
			throw DENIAL;
		},
	);
	return { denyNext: () => (deny = true) };
}

describe("request-bound carry of held input", () => {
	// Failure mode: the person's follow-up goes out alone, and what the refusal held follows in a later request of its
	// run or ahead of it, so the model answers held input the person never sent along.
	it("carries held input in the explicit follow-up's own request, behind it", async () => {
		const h = startSession([refuse, answer]);
		await refusedRun(h);
		await holdInput(h.s);
		const from = h.provider.requests.length;

		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await h.s.waitForIdle();

		expect(behind(h.provider.requests[from], EXPLICIT, HELD)).toEqual({ counts: [1, 1, 1, 1], behind: true });
	});

	const UNSENT_EXITS: Array<{ name: string; turns: Turn[]; arm: (h: Harness) => () => void }> = [
		{
			name: "a before-model stop gate",
			turns: [refuse, answer],
			arm: h => h.agent.addBeforeModelCall(() => ({ stop: true, reason: "no request" })),
		},
		{
			name: "a provider failure before its stream starts",
			turns: [refuse, failBeforeStart, answer],
			arm: () => () => {},
		},
		{ name: "a refusal before its stream starts", turns: [refuse, refuse, answer], arm: () => () => {} },
	];

	// Failure mode: the person's request ends before the provider starts it, and what it was to carry lands in the
	// transcript, where every later request repeats it, or goes out with the next run that holds no explicit request.
	it.each(UNSENT_EXITS)("keeps held input held when $name ends the explicit follow-up's request", async row => {
		const h = startSession(row.turns);
		await refusedRun(h);
		await holdInput(h.s);
		const disarm = row.arm(h);

		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await h.s.waitForIdle();
		disarm();

		expectOutOfTranscript(h.s, HELD);
		expectCarriesNone(await peerRun(h, "peer-after-unsent-request"), HELD);
		await explicit(h.s, NEXT);
		expect(behind(h.provider.requests.at(-1), NEXT, HELD).counts).toEqual([1, 1, 1, 1]);
	});

	// Failure mode: the person aborts while their follow-up's request waits for the provider to start it, and what that
	// request was to carry is written into the transcript or goes out with the next run that holds no explicit request.
	it("keeps held input held when an abort stops the explicit follow-up's request before its provider starts", async () => {
		const written = Promise.withResolvers<void>();
		const h = startSession([refuse, streamUntilAborted(written, false), answer]);
		await refusedRun(h);
		await holdInput(h.s);
		const from = h.provider.requests.length + 1;

		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await written.promise;
		await h.s.abort();
		await h.s.waitForIdle();
		await peerRun(h, "peer-after-aborted-request");

		const carried = expectHeldOnlyBehindNewInput(h.provider.requests.slice(from), EXPLICIT, HELD);
		expectOutOfTranscript(
			h.s,
			HELD.filter(value => !carried.has(value)),
		);
		await explicit(h.s, NEXT);
		expect(behind(h.provider.requests.at(-1), NEXT, HELD).counts).toEqual([1, 1, 1, 1]);
	});

	// Failure mode: an abort before the provider starts the person's follow-up request puts the follow-up back without
	// its standing: it never goes out again, or its next request no longer carries the held input behind it, or carries
	// it twice.
	it("keeps a follow-up an abort puts back explicit, so its next request carries the held input once", async () => {
		const written = Promise.withResolvers<void>();
		const h = startSession([refuse, streamUntilAborted(written, false), answer]);
		await refusedRun(h);
		await holdInput(h.s);
		const from = h.provider.requests.length + 1;

		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await written.promise;
		await h.s.abort();
		await h.s.waitForIdle();
		await peerRun(h, "peer-after-put-back-follow-up");

		const resent = h.provider.requests.slice(from).filter(request => newInput(request).includes(EXPLICIT));
		expect(resent).toHaveLength(1);
		expect(behind(resent[0], EXPLICIT, HELD)).toEqual({ counts: [1, 1, 1, 1], behind: true });
		const transcript = JSON.stringify(h.s.messages);
		expect([EXPLICIT, ...HELD].map(value => transcript.split(value).length - 1)).toEqual([1, 1, 1, 1]);
	});

	// Failure mode: a refusal of the person's follow-up's own preparation leaves the follow-up claiming on its own, so a
	// peer's run sends it and the held input; or the person's next request carries it twice, ahead of them, or not at all.
	it("holds a follow-up whose own preparation is refused until the person's next request carries it behind them", async () => {
		const h = startSession([refuse, answer]);
		await refusedRun(h);
		await holdInput(h.s);
		const prepare = h.agent.prepareQueuedMessages!;
		h.agent.prepareQueuedMessages = async (...args) => {
			h.agent.prepareQueuedMessages = prepare;
			args[3]?.(REFUSAL);
			throw REFUSAL;
		};
		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await h.s.waitForIdle();

		expectCarriesNone(await peerRun(h, "peer-after-refused-preparation"), [EXPLICIT, ...HELD]);
		await explicit(h.s, NEXT);
		expect(behind(h.provider.requests.at(-1), NEXT, [EXPLICIT, ...HELD])).toEqual({
			counts: [1, 1, 1, 1, 1],
			behind: true,
		});
	});

	// Failure mode: a background job's result run takes the person's follow-up at its end, and the held input goes out
	// in a later request of that run instead of in the follow-up's own request, or before it.
	it("carries held input in the follow-up's own request when a job result's run takes it at its end", async () => {
		const streaming = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const h = startSession([refuse, streamThen(streaming, proceed.promise, stop), answer]);
		registerYieldKind(h.s, JOB_KIND, true);
		await refusedRun(h);
		await holdInput(h.s);

		const receipt = h.s.yieldQueue.enqueueWithReceipt(JOB_KIND, JOB_RESULT);
		await streaming.promise;
		await h.s.followUp(EXPLICIT, undefined, PERSON);
		proceed.resolve();
		await receipt;
		await h.s.waitForIdle();

		const take = h.provider.requests.findIndex(context => serialized(context).includes(EXPLICIT));
		expect(take).toBeGreaterThan(0);
		expectCarriesNone(h.provider.requests.slice(0, take), HELD);
		expect(behind(h.provider.requests[take], EXPLICIT, HELD)).toEqual({ counts: [1, 1, 1, 1], behind: true });
	});

	const LATER_VIAS = ["followUp", "steer", "custom", "aside"] as const;

	async function enterLater(s: AgentSession, via: (typeof LATER_VIAS)[number], value: string): Promise<void> {
		if (via === "custom") {
			await s.promptCustomMessage(
				{ customType: "explicit-custom", content: value, display: false },
				{ ...PERSON, streamingBehavior: "followUp" },
			);
		} else if (via === "aside") await s.prompt(value, { ...PERSON, streamingBehavior: "aside" });
		else await s[via](value, undefined, PERSON);
	}

	// Failure mode: the person's input entered while an own follow-up's drain had claimed the agent survives that
	// claim's end, and the run that later takes it sends the held input in a later request, ahead of it, or not at all.
	it.each((["throw", "withdraw", "abort"] as const).flatMap(exit => LATER_VIAS.map(via => ({ exit, via }))))(
		"carries held input behind surviving $via input once an own claim ends by $exit",
		async ({ exit, via }) => {
			const entered = Promise.withResolvers<void>();
			const proceed = Promise.withResolvers<void>();
			const h = startSession([refuse, answer]);
			await refusedRun(h);
			await holdInput(h.s);
			let waiting = true;
			h.agent.addBeforeQueuedMessageDequeueHook(async () => {
				if (!waiting) return;
				waiting = false;
				entered.resolve();
				await proceed.promise;
				if (exit === "throw") throw new Error("own claim failed");
				if (exit === "withdraw") h.s.removeQueuedMessage(OWN_FOLLOW_UP, "followUp");
			});
			await h.s.sendUserMessage(OWN_FOLLOW_UP, { origin: "outside", deliverAs: "followUp" });
			await entered.promise;
			const later = `Surviving ${via} the person entered before the claim ended by ${exit}`;

			await enterLater(h.s, via, later);
			const aborting = exit === "abort" ? h.s.abort() : undefined;
			proceed.resolve();
			await aborting;
			await h.s.waitForIdle();
			await peerRun(h, `peer-after-${exit}-${via}`);

			const take = h.provider.requests.findIndex(context => serialized(context).includes(later));
			expect(take).toBeGreaterThan(0);
			expectCarriesNone(h.provider.requests.slice(0, take), HELD);
			expect(behind(h.provider.requests[take], later, HELD)).toEqual({ counts: [1, 1, 1, 1], behind: true });
		},
	);

	// Failure mode: an abort stops the person's queued run at a setup await, and the held input then goes out ahead of
	// the follow-up, without it, or twice, once a later run takes the follow-up.
	it.each(["restore", "preflight", "prepare"] as const)(
		"carries held input behind a follow-up whose queued run an abort stopped at its %s await",
		async point => {
			const reached = Promise.withResolvers<void>();
			const proceed = Promise.withResolvers<void>();
			const h = startSession([refuse, answer], {
				settings: { "retry.usageAwareFallback": point === "preflight" },
			});
			await refusedRun(h);
			await holdInput(h.s, false);
			const pause = async () => {
				reached.resolve();
				await proceed.promise;
			};
			if (point === "restore") {
				const original = TurnRecovery.prototype.maybeRestoreRetryFallbackPrimary;
				vi.spyOn(TurnRecovery.prototype, "maybeRestoreRetryFallbackPrimary").mockImplementationOnce(async function (
					this: TurnRecovery,
					...args
				) {
					await pause();
					return original.apply(this, args);
				});
			} else if (point === "preflight") {
				vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementationOnce(async () => {
					await pause();
					return false;
				});
			} else {
				const original = h.agent.prepareQueuedMessages!;
				h.agent.prepareQueuedMessages = async (...args) => {
					h.agent.prepareQueuedMessages = original;
					await pause();
					return original(...args);
				};
			}

			await h.s.followUp(EXPLICIT, undefined, PERSON);
			await reached.promise;
			const aborting = h.s.abort();
			proceed.resolve();
			await aborting;
			await h.s.waitForIdle();
			await peerRun(h, `peer-after-abort-at-${point}`);

			const take = h.provider.requests.findIndex(context => serialized(context).includes(EXPLICIT));
			expect(take).toBeGreaterThan(0);
			expectCarriesNone(h.provider.requests.slice(0, take), [HELD_USER_TEXT, MCP_MARKER]);
			expect(behind(h.provider.requests[take], EXPLICIT, [HELD_USER_TEXT, MCP_MARKER])).toEqual({
				counts: [1, 1, 1],
				behind: true,
			});
		},
	);

	const REFUSED_FOLLOW_UP = "Follow-up the person typed whose drain's memory check then refuses it";
	const LATER_INPUT = "Input the person entered while that memory check waited";

	// Failure mode: input the person entered while the first follow-up's memory check waited goes out with that
	// follow-up, which the check's later refusal holds, so it carries input its entry came before.
	it.each<{ name: string; send: (s: AgentSession) => Promise<unknown> }>([
		{ name: "a follow-up", send: s => s.followUp(LATER_INPUT, undefined, PERSON) },
		{ name: "an aside", send: s => s.prompt(LATER_INPUT, { ...PERSON, streamingBehavior: "aside" }) },
	])(
		"keeps the follow-up a claim's own dequeue refuses out of $name entered before that refusal",
		async ({ send }) => {
			const h = startSession([refuse, answer]);
			await refusedRun(h);
			h.s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
			const checking = Promise.withResolvers<void>();
			const refusing = Promise.withResolvers<void>();
			vi.spyOn(SessionMemory.prototype, "ensurePublishedMemory").mockImplementationOnce(
				async (_signal, _prompt, onRefusal) => {
					checking.resolve();
					await refusing.promise;
					onRefusal?.(REFUSAL);
					throw REFUSAL;
				},
			);

			await h.s.followUp(REFUSED_FOLLOW_UP, undefined, PERSON);
			await checking.promise;
			await send(h.s);
			refusing.resolve();
			await h.s.waitForIdle();

			expectCarriesNone(h.provider.requests, [REFUSED_FOLLOW_UP]);
			expect(behind(firstCarrying(h, LATER_INPUT), LATER_INPUT, [MCP_MARKER])).toEqual({
				counts: [1, 1],
				behind: true,
			});
			await explicit(h.s, NEXT);
			expect(occurrences(h.provider.requests.at(-1), REFUSED_FOLLOW_UP)).toBe(1);
		},
	);

	const REFUSED_ITEM = "Follow-up a dequeue hook refused before any run";
	const AFTER_HOOK_REFUSAL = "Input the person entered after the hook accepted the refusal";

	// Failure mode: input the person enters after a dequeue hook accepted a refusal of their earlier follow-up goes out
	// without that follow-up, or behind it.
	it.each(["followUp", "steer"] as const)(
		"carries a follow-up a dequeue hook refused behind a %s entered after the refusal",
		async mode => {
			const accepted = Promise.withResolvers<void>();
			const proceed = Promise.withResolvers<void>();
			const h = startSession([answer]);
			await explicit(h.s, FIRST);
			let first = true;
			h.agent.addBeforeQueuedMessageDequeueHook(async (_signal, onRefusal) => {
				if (!first) return;
				first = false;
				onRefusal?.(REFUSAL);
				accepted.resolve();
				await proceed.promise;
				throw REFUSAL;
			});

			await h.s.followUp(REFUSED_ITEM, undefined, PERSON);
			await accepted.promise;
			await h.s[mode](AFTER_HOOK_REFUSAL, undefined, PERSON);
			proceed.resolve();
			await h.s.waitForIdle();

			expect(behind(h.provider.requests.at(-1), AFTER_HOOK_REFUSAL, [REFUSED_ITEM])).toEqual({
				counts: [1, 1],
				behind: true,
			});
		},
	);

	const FOLLOW_UP_BEFORE_REFUSAL = "Follow-up the person typed while a peer's run streamed, before its refusal";

	// Failure mode: a follow-up entered before a second refusal carries what that refusal held into a peer's run.
	it("keeps what a second refusal holds out of the run that takes a follow-up entered before it", async () => {
		const streaming = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const h = startSession([refuse, streamThen(streaming, proceed.promise, refuse), answer]);
		await refusedRun(h);
		h.s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		void h.s.deliverIrcMessage(peerMessage("peer-refused-again"));
		await streaming.promise;
		await h.s.followUp(FOLLOW_UP_BEFORE_REFUSAL, undefined, PERSON);
		proceed.resolve();
		await h.s.waitForIdle();
		h.s.yieldQueue.enqueue(MCP_KIND, NOTICE_AFTER_SECOND_REFUSAL);

		await peerRun(h, "peer-after-second-refusal");

		expectCarriesNone(h.provider.requests, [NOTICE_AFTER_SECOND_REFUSAL]);
		expect(behind(firstCarrying(h, FOLLOW_UP_BEFORE_REFUSAL), FOLLOW_UP_BEFORE_REFUSAL, [MCP_MARKER])).toEqual({
			counts: [1, 1],
			behind: true,
		});
		await explicit(h.s, NEXT);
		expect(occurrences(h.provider.requests.at(-1), NOTICE_AFTER_SECOND_REFUSAL)).toBe(1);
	});

	it("keeps a later run refusal distinct after repeated setup refusals", async () => {
		const streaming = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const h = startSession(
			[
				streamThen(streaming, proceed.promise, (stream, call) => {
					h.agent.followUp({ role: "user", content: HELD_USER_TEXT, timestamp: Date.now() });
					refuse(stream, call);
				}),
				answer,
			],
			{
				settings: { "retry.usageAwareFallback": true },
			},
		);
		const usage = usageGate();
		for (let attempt = 0; attempt < 60; attempt++) {
			usage.denyNext();
			await h.s.prompt(FIRST, PERSON).catch(() => undefined);
		}
		expect(h.provider.requests).toHaveLength(0);
		expect(h.agent.refusalGeneration).toBe(0);
		void h.s.deliverIrcMessage(peerMessage("peer-after-setup-refusals"));
		await streaming.promise;
		const normalize = imageLoading.normalizeModelContextImages;
		const normalizing = Promise.withResolvers<void>();
		const normalized = Promise.withResolvers<void>();
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(async (images, options) => {
			normalizing.resolve();
			await normalized.promise;
			return normalize(images, options);
		});
		const entering = h.s.followUp(FOLLOW_UP_BEFORE_REFUSAL, [PNG], PERSON);
		await normalizing.promise;
		proceed.resolve();
		await h.s.waitForIdle();
		expect(h.agent.refusalGeneration).toBe(1);
		const afterRefusal = h.provider.requests.length;
		normalized.resolve();
		await entering;
		await h.s.waitForIdle();
		const sent = h.provider.requests.slice(afterRefusal);
		expect(requestsCarrying(sent, FOLLOW_UP_BEFORE_REFUSAL)).toBeGreaterThan(0);
		expectCarriesNone(sent, [HELD_USER_TEXT]);
		await explicit(h.s, NEXT);
		expect(behind(h.provider.requests.at(-1), NEXT, [HELD_USER_TEXT])).toEqual({
			counts: [1, 1],
			behind: true,
		});
	});

	const PREPROCESSED = "Follow-up the person submitted before the refusal, its image still being prepared";

	// Failure mode: input submitted before a refusal finishes its preparation after it and carries what that refusal
	// held, as if the person had entered it afterwards.
	it("keeps input submitted before a refusal from carrying what that refusal held", async () => {
		const streaming = Promise.withResolvers<void>();
		const refusing = Promise.withResolvers<void>();
		const normalizing = Promise.withResolvers<void>();
		const normalized = Promise.withResolvers<void>();
		const h = startSession([streamThen(streaming, refusing.promise, refuse), answer]);
		const running = h.s.prompt(FIRST, PERSON);
		await streaming.promise;
		const normalize = imageLoading.normalizeModelContextImages;
		let delay = true;
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async (images, options) => {
			if (delay && images?.some(image => image.data === PNG.data)) {
				delay = false;
				normalizing.resolve();
				await normalized.promise;
			}
			return normalize(images, options);
		});

		const entering = h.s.followUp(PREPROCESSED, [PNG], PERSON);
		await normalizing.promise;
		refusing.resolve();
		await running;
		h.s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		normalized.resolve();
		await entering;
		await h.s.waitForIdle();

		expect(requestsCarrying(h.provider.requests, PREPROCESSED)).toBeGreaterThan(0);
		expectCarriesNone(h.provider.requests, [MCP_MARKER]);
		await explicit(h.s, NEXT);
		expect(occurrences(h.provider.requests.at(-1), MCP_MARKER)).toBe(1);
	});

	const PEER_HELD_FIRST = "Peer note the first refusal held first";
	const PEER_HELD_SECOND = "Peer note the first refusal held second";
	const PEER_HELD_LATER = "Peer note the second refusal held";
	const NEXT_TURN_UNMARKED = "Next-turn context sent while the first refused run streamed";
	const NEXT_TURN_FIRST = "Next-turn context the first refusal held first";
	const NEXT_TURN_SECOND = "Next-turn context the first refusal held second";

	/** `values` that `context` carries, in the order it first carries them. */
	function carriedOrder(context: Context | undefined, values: readonly string[]): string[] {
		const sent = serialized(context);
		return values.filter(value => sent.includes(value)).sort((a, b) => sent.indexOf(a) - sent.indexOf(b));
	}

	// Failure mode: a request that takes part of what refusals held is not accepted, and the records it took go back at
	// the head of their source, ahead of the record a later refusal held before them, or reversed; the request that
	// later carries them all sends them out of the order they were held in.
	it("puts records an unaccepted request took back at their own positions around the held records it left", async () => {
		const streaming = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const peerStreaming = Promise.withResolvers<void>();
		const peerProceed = Promise.withResolvers<void>();
		const h = startSession([
			streamThen(streaming, proceed.promise, stop),
			refuse,
			streamThen(peerStreaming, peerProceed.promise, finishWithToolCall),
			refuse,
			refuse,
			answer,
		]);
		const deliver = (id: string, body: string) => h.s.deliverIrcMessage({ ...peerMessage(id), body });
		const sendNextTurn = (content: string) =>
			h.s.sendCustomMessage({ customType: "held-next-turn", content, display: false }, { deliverAs: "nextTurn" });

		// The person's run: the request that takes two peer notes is refused. Context sent before that refusal waits
		// unmarked, which counts it as held by the latest refusal, so the second refusal below holds it ahead of the rest.
		const running = h.s.prompt(FIRST, PERSON);
		await streaming.promise;
		await deliver("held-first", PEER_HELD_FIRST);
		await deliver("held-second", PEER_HELD_SECOND);
		await sendNextTurn(NEXT_TURN_UNMARKED);
		proceed.resolve();
		await running;
		await h.s.waitForIdle();
		await sendNextTurn(NEXT_TURN_FIRST);
		await sendNextTurn(NEXT_TURN_SECOND);

		// A peer's run: the request that takes a third note is refused, while a follow-up the person typed before that
		// refusal waits. Its request carries only what the first refusal held, and is refused too.
		void h.s.deliverIrcMessage(peerMessage("peer-refused-again"));
		await peerStreaming.promise;
		await deliver("held-later", PEER_HELD_LATER);
		await h.s.followUp(FOLLOW_UP_BEFORE_REFUSAL, undefined, PERSON);
		peerProceed.resolve();
		await h.s.waitForIdle();
		const take = h.provider.requests[4];
		expect(
			behind(take, FOLLOW_UP_BEFORE_REFUSAL, [PEER_HELD_FIRST, PEER_HELD_SECOND, NEXT_TURN_FIRST, NEXT_TURN_SECOND]),
		).toEqual({ counts: [1, 1, 1, 1, 1], behind: true });
		expectCarriesNone([take!], [PEER_HELD_LATER, NEXT_TURN_UNMARKED]);

		await explicit(h.s, NEXT);
		const peer = [PEER_HELD_LATER, PEER_HELD_FIRST, PEER_HELD_SECOND];
		const nextTurn = [NEXT_TURN_UNMARKED, NEXT_TURN_FIRST, NEXT_TURN_SECOND];
		const last = h.provider.requests.at(-1);
		expect(behind(last, NEXT, [...peer, ...nextTurn])).toEqual({ counts: [1, 1, 1, 1, 1, 1, 1], behind: true });
		expect({ peer: carriedOrder(last, peer), nextTurn: carriedOrder(last, nextTurn) }).toEqual({ peer, nextTurn });
	});

	const PARKED_NEXT_TURN = "Next-turn context an extension sent while the request ending the hold waited";
	const PARKED_NOTICE = "Notice an MCP server queued while the request ending the hold waited";
	const LATER = "Later request the person typed";

	// Failure mode: input a refusal holds while the person's request that ends the hold waits for its provider, after
	// that request took what it carries, stays held once the hold ended, and no later request of the person carries it.
	it.each<{ name: string; value: string; park: (s: AgentSession) => void }>([
		{
			name: "next-turn context",
			value: PARKED_NEXT_TURN,
			park: s =>
				void s.promptCustomMessage({ customType: "held-next-turn", content: PARKED_NEXT_TURN, display: false }),
		},
		{ name: "a background notice", value: PARKED_NOTICE, park: s => s.yieldQueue.enqueue(MCP_KIND, PARKED_NOTICE) },
	])("carries $name held past the hold's end once, behind the person's next request", async row => {
		const h: Harness = startSession([
			refuse,
			(stream, call) => {
				row.park(h.s);
				answer(stream, call);
			},
			answer,
		]);
		await refusedRun(h);
		await explicit(h.s, EXPLICIT);
		expectCarriesNone(h.provider.requests, [row.value]);

		await explicit(h.s, NEXT);
		expect(behind(h.provider.requests.at(-1), NEXT, [row.value])).toEqual({ counts: [1, 1], behind: true });
		// Carried once, it no longer waits: a later request has it only as recorded history.
		await explicit(h.s, LATER);
		expect(newInput(h.provider.requests.at(-1)!).includes(row.value)).toBe(false);
		expect(JSON.stringify(h.s.messages).split(row.value).length - 1).toBe(1);
	});
});

describe("textless controls", () => {
	const CONTROLS = [
		{ name: "a retry", press: (s: AgentSession) => s.retry() },
		{ name: "a continue", press: (s: AgentSession) => s.resume() },
	];

	// Failure mode: a continue or a retry with only held input queued sends its request without that input, so the
	// person's control answers nothing they were shown waiting.
	it.each(CONTROLS)("carries held input in the first request of $name with only held input queued", async row => {
		const h = startSession([refuse, answer]);
		await refusedRun(h);
		await holdInput(h.s);
		const from = h.provider.requests.length;

		await row.press(h.s);
		await h.s.waitForIdle();

		expect(HELD.map(value => occurrences(h.provider.requests[from], value))).toEqual([1, 1, 1]);
	});

	/** Each value of `held` occurs once in `context`, after `own`; then the hold has ended: the session's own prompt goes
	 *  out, with `held` as history, sent once. */
	async function expectCarriedThenReleased(h: Harness, context: Context | undefined, own: string, held: string[]) {
		expect(behind(context, own, held)).toEqual({ counts: [1, ...held.map(() => 1)], behind: true });
		expect(await h.s.prompt(AUTOMATIC)).toBe(true);
		await h.s.waitForIdle();
		expect(behind(h.provider.requests.at(-1), AUTOMATIC, held).counts).toEqual([1, ...held.map(() => 1)]);
	}

	// Failure mode: a retry with nothing queued but a held notice never takes that notice: its request goes out without
	// it, and that request's acceptance still ends the hold, so the notice stays held with no request left to carry it.
	it("carries a held notice in the first request of a retry of a refused reply, with nothing queued", async () => {
		const h = startSession([refuse, answer]);
		await refusedRun(h);
		h.s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		const from = h.provider.requests.length;

		await h.s.retry();
		await h.s.waitForIdle();

		await expectCarriedThenReleased(h, h.provider.requests[from], FIRST, [MCP_MARKER]);
	});

	// Failure mode: a continue of a prompt an abort cut off before any output resumes that prompt with no input of its
	// own, so with nothing queued it never takes the held notice; its acceptance still ends the hold.
	it("carries a held notice in the first request of a continue of a reply an abort cut off, with nothing queued", async () => {
		const reached = Promise.withResolvers<void>();
		// The provider never starts the request: only the abort ends it, with nothing of the reply shown.
		const h = startSession([refuse, () => reached.resolve(), answer]);
		await refusedRun(h);
		h.s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		const prompting = h.s.prompt(EXPLICIT, PERSON).catch(() => undefined);
		await reached.promise;
		await h.s.abort();
		await prompting;
		await h.s.waitForIdle();
		const from = h.provider.requests.length;

		await h.s.resume();
		await h.s.waitForIdle();

		await expectCarriedThenReleased(h, h.provider.requests[from], EXPLICIT, [MCP_MARKER]);
	});

	// Failure mode: the control's request is refused and the held input it carried lands in the transcript or goes
	// out with the next run that holds no explicit request.
	it.each(CONTROLS)("keeps held input held when the first request of $name is refused", async row => {
		const h = startSession([refuse, refuse, answer]);
		await refusedRun(h);
		await holdInput(h.s);

		await row.press(h.s);
		await h.s.waitForIdle();

		expectOutOfTranscript(h.s, HELD);
		expectCarriesNone(await peerRun(h, "peer-after-refused-control"), HELD);
		await explicit(h.s, NEXT);
		expect(behind(h.provider.requests.at(-1), NEXT, HELD).counts).toEqual([1, 1, 1, 1]);
	});

	// Failure mode: once the claim of the person's continue or retry is refused, their next prompt cannot claim: it is
	// held instead of sent, goes out without the held input or with it twice, or the refused control sends again.
	it.each(CONTROLS)(
		"lets the person's next prompt claim and carry held input once after $name is refused",
		async row => {
			const h = startSession([refuse, refuse, answer]);
			await refusedRun(h);
			await holdInput(h.s);
			await row.press(h.s);
			await h.s.waitForIdle();
			const from = h.provider.requests.length;

			expect(await h.s.prompt(NEXT, PERSON)).toBe(true);
			await h.s.waitForIdle();

			const sent = h.provider.requests.slice(from);
			expect(sent).toHaveLength(1);
			expect(behind(sent[0], NEXT, HELD)).toEqual({ counts: [1, 1, 1, 1], behind: true });
			const transcript = JSON.stringify(h.s.messages);
			expect(HELD.map(value => transcript.split(value).length - 1)).toEqual([1, 1, 1]);
		},
	);

	// Failure mode: a continue pressed while the retry's request waits for its provider start records the held input
	// twice, with the stopped retry and with the continue's own request, so the model reads it repeated.
	it("sends held input once when a continue interrupts a retry whose request waits for its provider start", async () => {
		const written = Promise.withResolvers<void>();
		const h = startSession([refuse, streamUntilAborted(written, false), answer]);
		await refusedRun(h);
		await holdInput(h.s);

		await h.s.retry();
		await written.promise;
		await h.s.resume();
		await h.s.waitForIdle();

		const transcript = JSON.stringify(h.s.messages);
		expect(HELD.map(value => transcript.split(value).length - 1)).toEqual([1, 1, 1]);
		expect(HELD.map(value => occurrences(h.provider.requests.at(-1), value))).toEqual([1, 1, 1]);
	});
});

describe("folds without a turn", () => {
	// Failure mode: the person interrupts an idle session and the card the refusal held is recorded into the
	// transcript, so every later request carries it without an explicit request.
	it("keeps held input queued when the person interrupts an idle session", async () => {
		const h = startSession([refuse, answer]);
		await refusedRun(h);
		await h.s.sendCustomMessage(
			{ customType: "held-card", content: HELD_CARD, display: true, attribution: "agent" },
			{ deliverAs: "followUp" },
		);
		h.s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);

		h.s.clearQueue({ forInterrupt: true });
		await h.s.abort({ reason: USER_INTERRUPT_LABEL });
		await h.s.waitForIdle();

		expectOutOfTranscript(h.s, [HELD_CARD, MCP_MARKER]);
		expectCarriesNone(await peerRun(h, "peer-after-idle-interrupt"), [HELD_CARD, MCP_MARKER]);
		await explicit(h.s, NEXT);
		expect(behind(h.provider.requests.at(-1), NEXT, [HELD_CARD, MCP_MARKER]).counts).toEqual([1, 1, 1]);
	});

	const EXPLICIT_ASIDE = "Aside the person queued in plan mode";

	// Failure mode: the person's aside folded into the transcript in plan mode releases what the refusal held, so a
	// peer's run sends it.
	it("releases nothing when plan mode folds the person's aside without a turn", async () => {
		const h = startSession([refuse, answer]);
		await refusedRun(h);
		await holdInput(h.s, false);
		h.s.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });

		await h.s.promptCustomMessage(
			{ customType: "plan-aside", content: EXPLICIT_ASIDE, display: false },
			{ ...PERSON, streamingBehavior: "aside", queueOnly: true },
		);
		await h.s.waitForIdle();

		expect(h.provider.requests).toHaveLength(1);
		h.s.setPlanModeState(undefined);
		expectCarriesNone(await peerRun(h, "peer-after-plan-fold"), [HELD_USER_TEXT, MCP_MARKER]);
		await explicit(h.s, NEXT);
		expect(behind(h.provider.requests.at(-1), NEXT, [HELD_USER_TEXT, MCP_MARKER]).counts).toEqual([1, 1, 1]);
	});

	// Failure mode: after a peer's run, plan mode folds an aside an extension sent into the transcript, though the
	// refusal's hold still stands, so every later request carries it without an explicit request.
	it("keeps a held aside out of the transcript when plan mode folds asides after a peer's run", async () => {
		const h = startSession([refuse, answer]);
		await refusedRun(h);
		await holdInput(h.s, false);
		await peerRun(h, "peer-before-plan-fold");
		h.s.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });

		await h.s.sendUserMessage(HELD_ASIDE, { deliverAs: "aside" });
		await h.s.promptCustomMessage(
			{ customType: "plan-aside", content: EXPLICIT_ASIDE, display: false },
			{ ...PERSON, streamingBehavior: "aside", queueOnly: true },
		);
		await h.s.waitForIdle();

		expectOutOfTranscript(h.s, [HELD_USER_TEXT, MCP_MARKER, HELD_ASIDE]);
		h.s.setPlanModeState(undefined);
		await explicit(h.s, NEXT);
		expect(behind(h.provider.requests.at(-1), NEXT, [HELD_USER_TEXT, MCP_MARKER, HELD_ASIDE]).counts).toEqual([
			1, 1, 1, 1,
		]);
	});

	// Failure mode: the person interrupts a peer's run, and the aside an extension sent during it, which the refusal
	// holds, is folded into the transcript with what that run left, so every later request carries it.
	it("keeps a held aside out of the transcript when the person interrupts a peer's run", async () => {
		const streaming = Promise.withResolvers<void>();
		const h = startSession([refuse, streamUntilAborted(streaming), answer]);
		await refusedRun(h);
		await holdInput(h.s, false);
		void h.s.deliverIrcMessage(peerMessage("peer-interrupted"));
		await streaming.promise;

		await h.s.sendUserMessage(HELD_ASIDE, { deliverAs: "aside" });
		await h.s.abort({ reason: USER_INTERRUPT_LABEL });
		await h.s.waitForIdle();

		expectOutOfTranscript(h.s, [HELD_USER_TEXT, MCP_MARKER, HELD_ASIDE]);
		await explicit(h.s, NEXT);
		expect(behind(h.provider.requests.at(-1), NEXT, [HELD_USER_TEXT, MCP_MARKER, HELD_ASIDE]).counts).toEqual([
			1, 1, 1, 1,
		]);
	});

	// Failure mode: an aside folded while a job keeps the session's run paused releases what the refusal held, so the
	// peer's and the job's runs send it.
	it("releases nothing when an aside folds into a run a pending job keeps paused", async () => {
		const jobs = new AsyncJobManager({});
		const jobEnd = Promise.withResolvers<string>();
		const h = startSession([refuse, answer], { config: { agentId: "Main", asyncJobManager: jobs } });
		await refusedRun(h);
		await holdInput(h.s, false);
		jobs.register("bash", "keeps the session's run paused", () => jobEnd.promise, { ownerId: "Main" });
		await peerRun(h, "peer-with-pending-job");
		expect(h.s.isRunActive).toBe(true);
		const from = h.provider.requests.length;
		h.s.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });

		await h.s.promptCustomMessage(
			{ customType: "paused-aside", content: "Aside the person folded while the run paused", display: false },
			{ ...PERSON, streamingBehavior: "aside", queueOnly: true },
		);
		await h.s.waitForIdle();
		h.s.setPlanModeState(undefined);
		await peerRun(h, "peer-after-paused-fold");
		jobEnd.resolve("job done");
		await jobs.waitForAll();
		await jobs.drainDeliveries({ filter: { ownerId: "Main" } });
		await h.s.waitForIdle();

		expectCarriesNone(h.provider.requests.slice(from), [HELD_USER_TEXT, MCP_MARKER]);
		expectOutOfTranscript(h.s, [HELD_USER_TEXT, MCP_MARKER]);
		await explicit(h.s, NEXT);
		expect(behind(h.provider.requests.at(-1), NEXT, [HELD_USER_TEXT, MCP_MARKER]).counts).toEqual([1, 1, 1]);
	});
});

/** A saved session on disk with one user entry, a target to switch to. */
async function targetSessionFile(): Promise<string> {
	const target = SessionManager.create(harnessDir().path(), harnessDir().join("sessions"));
	target.appendMessage({ role: "user", content: "target", timestamp: Date.now() });
	await target.ensureOnDisk();
	const file = target.getSessionFile();
	if (!file) throw new Error("Expected a target session file");
	await target.close();
	return file;
}

/** A saved session recorded in another directory: a switch to it is refused and rolled back. */
async function foreignSessionFile(): Promise<string> {
	const elsewhere = harnessDir().join("elsewhere");
	fs.mkdirSync(elsewhere, { recursive: true });
	const target = SessionManager.create(elsewhere, harnessDir().join("sessions"));
	target.appendMessage({ role: "user", content: "target", timestamp: Date.now() });
	await target.ensureOnDisk();
	const file = target.getSessionFile();
	if (!file) throw new Error("Expected a target session file");
	await target.close();
	return file;
}

describe("transcript resets", () => {
	const RESETS: Array<{ name: string; reset: (s: AgentSession) => Promise<unknown> }> = [
		{ name: "a new session", reset: s => s.newSession() },
		{ name: "a switch to another session", reset: async s => s.switchSession(await targetSessionFile()) },
		{ name: "a branch from an earlier prompt", reset: s => s.branch(userEntryId(s, EARLIER)) },
		{ name: "a tree navigation to an earlier prompt", reset: s => s.navigateTree(userEntryId(s, EARLIER), {}) },
	];

	// Failure mode: a new transcript ends the refusal's hold, so the session's own work starts a model call before any
	// explicit request.
	it.each(RESETS)("holds automatic work after $name until an explicit request", async row => {
		const h = startSession([answer, refuse, answer], { sessionManager: "persisted" });
		await explicit(h.s, EARLIER);
		await refusedRun(h);
		await row.reset(h.s);
		await h.s.waitForIdle();
		const from = h.provider.requests.length;

		expect(await h.s.prompt(AUTOMATIC)).toBe(false);
		await h.s.waitForIdle();
		expect(h.provider.requests).toHaveLength(from);

		await explicit(h.s, NEXT);
		expect(requestsCarrying(h.provider.requests.slice(from), NEXT)).toBeGreaterThan(0);
		expect(occurrences(h.provider.requests.at(-1), AUTOMATIC)).toBe(1);
	});

	const AUTOMATIC_AGAIN = "Prompt the session sent on its own after the person's next request";

	// Failure mode: after a new session or a committed switch, the person's next request releases the old transcript's
	// withheld records, which have no place in the new transcript, so they count as omitted and the hold never ends
	// there; or a rolled-back switch drops held input it should restore.
	it.each([
		{ name: "a new session", reset: (s: AgentSession) => s.newSession(), restored: false },
		{
			name: "a switch to another session",
			reset: async (s: AgentSession) => s.switchSession(await targetSessionFile()),
			restored: false,
		},
		{
			name: "a switch that rolls back",
			reset: async (s: AgentSession) => s.switchSession(await foreignSessionFile()),
			restored: true,
		},
	])("ends the hold at the person's first request after $name, which carries the held input left there", async row => {
		const h = startSession([answer, refuse, answer], { sessionManager: "persisted" });
		await explicit(h.s, EARLIER);
		await refusedRun(h);
		await holdInput(h.s);
		await row.reset(h.s);
		const from = h.provider.requests.length;

		expect(await h.s.prompt(AUTOMATIC)).toBe(false);
		await h.s.waitForIdle();
		expect(h.provider.requests).toHaveLength(from);
		await explicit(h.s, NEXT);
		const held = row.restored ? [HELD_USER_TEXT, MCP_MARKER, HELD_NEXT_TURN, AUTOMATIC] : [MCP_MARKER, AUTOMATIC];
		const next = h.provider.requests.at(-1);
		expect(behind(next, NEXT, held)).toEqual({ counts: [1, ...held.map(() => 1)], behind: true });
		expect(occurrences(next, FIRST)).toBe(row.restored ? 1 : 0);

		expect(await h.s.prompt(AUTOMATIC_AGAIN)).toBe(true);
		await h.s.waitForIdle();
		expect(newInput(h.provider.requests.at(-1)!)).toContain(AUTOMATIC_AGAIN);
	});

	// Failure mode: a withheld record of a session the person left is dropped, or sent by automatic work, when the
	// person switches back to that session after the hold ended elsewhere.
	it("withholds an earlier session's record until the person's request carries it after switching back", async () => {
		const h = startSession([answer, refuse, answer], { sessionManager: "persisted" });
		await explicit(h.s, EARLIER);
		await refusedRun(h);
		await h.s.sessionManager.flush();
		const file = h.s.sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		expect(await h.s.switchSession(await targetSessionFile())).toBe(true);
		await explicit(h.s, NEXT);
		expect(await h.s.switchSession(file)).toBe(true);
		const from = h.provider.requests.length;

		await peerRun(h, "peer-after-switching-back");
		expectCarriesNone(h.provider.requests.slice(from), [FIRST]);
		await explicit(h.s, EXPLICIT);
		expect(occurrences(h.provider.requests.at(-1), FIRST)).toBe(1);
	});

	// Failure mode: a session's withheld records stay parked after its history is gone, so a new session that takes its
	// id gets them back withheld; no request there can carry them, so the hold never ends.
	it.each<{ name: string; options: TestSessionOptions; leave: (s: AgentSession) => Promise<unknown> }>([
		{ name: "an in-memory session a new session left", options: {}, leave: s => s.newSession() },
		{
			name: "a session /delete removed",
			options: { sessionManager: "persisted" },
			leave: s => s.newSession({ drop: true }),
		},
		{
			name: "a session deleted after a new session left it",
			options: { sessionManager: "persisted" },
			leave: async s => {
				const file = s.sessionFile;
				if (!file) throw new Error("Expected a persisted session");
				await s.newSession();
				await s.sessionManager.dropSession(file);
			},
		},
	])("drops the held input parked with $name, so a new session taking its id ends the hold", async row => {
		const h = startSession([answer, refuse, answer], row.options);
		await explicit(h.s, EARLIER);
		await refusedRun(h);
		const sessionId = h.s.sessionManager.getSessionId();
		await row.leave(h.s);
		expect(await h.s.newSession({ sessionId })).toBe(true);
		const from = h.provider.requests.length;

		expect(await h.s.prompt(AUTOMATIC)).toBe(false);
		await h.s.waitForIdle();
		expect(h.provider.requests).toHaveLength(from);
		await explicit(h.s, NEXT);
		const next = h.provider.requests.at(-1);
		expect(behind(next, NEXT, [AUTOMATIC])).toEqual({ counts: [1, 1], behind: true });
		expect(occurrences(next, FIRST)).toBe(0);

		expect(await h.s.prompt(AUTOMATIC_AGAIN)).toBe(true);
		await h.s.waitForIdle();
		expect(newInput(h.provider.requests.at(-1)!)).toContain(AUTOMATIC_AGAIN);
	});

	const BRANCH_A = "Prompt the person typed on the branch they return to";
	const BRANCH_B = "Prompt the person typed on the branch they leave";

	// Failure mode: a tree navigation after a refusal loads the wrong history, sends a reloaded message twice, counts it
	// as explicit input that ends the hold, or drops the input the refusal held in the queues.
	it("loads the shared prefix and the target branch on a tree navigation and keeps held input queued", async () => {
		const h = startSession([answer, answer, answer, refuse, answer], { sessionManager: "persisted" });
		await explicit(h.s, EARLIER);
		await explicit(h.s, BRANCH_A);
		const branchA = h.s.sessionManager.getLeafId()!;
		await h.s.navigateTree(userEntryId(h.s, BRANCH_A), {});
		await explicit(h.s, BRANCH_B);
		await refusedRun(h);
		await holdInput(h.s, false);

		await h.s.navigateTree(branchA, {});
		const from = h.provider.requests.length;
		expect(await h.s.prompt(AUTOMATIC)).toBe(false);
		await h.s.waitForIdle();
		expect(h.provider.requests).toHaveLength(from);
		await explicit(h.s, NEXT);

		const last = h.provider.requests.at(-1);
		expect([EARLIER, BRANCH_A, BRANCH_B, FIRST].map(value => occurrences(last, value))).toEqual([1, 1, 0, 0]);
		expect(behind(last, NEXT, [HELD_USER_TEXT, MCP_MARKER, AUTOMATIC])).toEqual({
			counts: [1, 1, 1, 1],
			behind: true,
		});
	});

	// Failure mode: a tree navigation while the person's run streams stops that run, so its prompt never completes and
	// the follow-up the person queued in it waits for another request; or the follow-up is dropped or sent twice.
	it("leaves the person's run streaming across a tree navigation and sends its queued follow-up once", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const streamsUntilReleased: Turn = async (stream, call) => {
			stream.push({ type: "start", partial: text("") });
			started.resolve();
			const signal = call.options?.signal;
			const aborted = new Promise<void>(resolve =>
				signal?.addEventListener("abort", () => resolve(), { once: true }),
			);
			await Promise.race([release.promise, aborted]);
			if (signal?.aborted) stream.push({ type: "error", reason: "aborted", error: text("", "aborted") });
			else stream.push({ type: "done", reason: "stop", message: text("ok") });
		};
		const h = startSession([answer, answer, streamsUntilReleased, answer], { sessionManager: "persisted" });
		await explicit(h.s, EARLIER);
		await explicit(h.s, BRANCH_A);
		const running = h.s.prompt(FIRST, PERSON);
		await started.promise;
		await h.s.followUp(EXPLICIT, undefined, PERSON);
		const from = h.provider.requests.length;

		await h.s.navigateTree(userEntryId(h.s, BRANCH_A), {});
		release.resolve();
		await running;
		await h.s.waitForIdle();

		const sent = h.provider.requests.slice(from);
		expect(sent.filter(request => newInput(request).includes(EXPLICIT))).toHaveLength(1);
		expect(h.s.getQueuedMessages().followUp.filter(value => value.includes(EXPLICIT))).toHaveLength(0);
		expect(JSON.stringify(h.s.messages).split(EXPLICIT).length - 1).toBe(1);
	});

	// Failure mode: a yield notice the person's refused request carried comes back as ordinary queued input, so a new
	// session drops it and the next explicit request never sends it.
	it("keeps a yield notice a refused request carried through a new session", async () => {
		const h = startSession([refuse, refuse, answer], { sessionManager: "persisted" });
		await refusedRun(h);
		h.s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await h.s.waitForIdle();

		await h.s.newSession();
		await explicit(h.s, NEXT);

		expect(occurrences(h.provider.requests.at(-1), MCP_MARKER)).toBe(1);
	});

	const HELD_STEER = "Steer the session queued while the refused request streamed";

	// Failure mode: a held steer the person's refused request carried comes back as a follow-up, so the queue the person
	// sees has moved it and it no longer steers the next run.
	it("returns a held steer a refused request carried to the steering queue", async () => {
		const streaming = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const h = startSession([streamThen(streaming, proceed.promise, refuse), refuse, answer]);
		const running = h.s.prompt(FIRST, PERSON);
		await streaming.promise;
		await h.s.steer(HELD_STEER);
		proceed.resolve();
		await running;
		await h.s.waitForIdle();

		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await h.s.waitForIdle();

		const queued = h.s.getQueuedMessages();
		expect({
			steering: queued.steering.filter(value => value.includes(HELD_STEER)).length,
			followUp: queued.followUp.filter(value => value.includes(HELD_STEER)).length,
		}).toEqual({ steering: 1, followUp: 0 });
	});
});

describe("recorded refusal history", () => {
	const RECORDED_CUSTOM = "Custom request refused before its provider accepted it";
	const RELOAD_ANCHOR = "Later automatic request used as a branch target";
	const SUMMARY_PREFIX = "Earlier material that the compaction must summarize";

	async function refuseCustom(h: Harness): Promise<void> {
		await h.s.promptCustomMessage(
			{ customType: "held-custom-request", content: RECORDED_CUSTOM, display: true, attribution: "user" },
			PERSON,
		);
		await h.s.waitForIdle();
		expect(h.s.getLastAssistantMessage()).toMatchObject({ errorDispatchRefused: true });
	}

	async function checkHeldUntilNextRequest(h: Harness, id: string): Promise<void> {
		const from = h.provider.requests.length;
		const sideFrom = h.provider.sideRequests.length;
		await peerRun(h, id);
		await h.s.runEphemeralTurn({ promptText: SIDE_QUESTION, tools: false, origin: "outside" });
		expect(h.provider.sideRequests.length).toBeGreaterThan(sideFrom);
		expectCarriesNone([...h.provider.requests.slice(from), ...h.provider.sideRequests], [RECORDED_CUSTOM]);
		const beforeAuto = h.provider.requests.length;
		expect(await h.s.prompt(AUTOMATIC)).toBe(false);
		expect(h.provider.requests).toHaveLength(beforeAuto);
		await explicit(h.s, NEXT);
		expect(occurrences(h.provider.requests.at(-1), RECORDED_CUSTOM)).toBe(1);
		expect(h.s.messages.filter(message => JSON.stringify(message).includes(RECORDED_CUSTOM))).toHaveLength(1);
	}

	// Failure mode: rebuilding or reloading a session changes a custom request's message object and forgets its refusal,
	// so an automatic run or a side request sends it before the person authorizes it again.
	it.each<{ name: string; reload: (h: Harness) => Promise<void> }>([
		{
			name: "branching after it",
			reload: async h => {
				await h.s.sendUserMessage(RELOAD_ANCHOR, { origin: "outside" });
				await h.s.waitForIdle();
				await h.s.branch(userEntryId(h.s, RELOAD_ANCHOR));
			},
		},
		{
			name: "navigating away and back",
			reload: async h => {
				const leaf = h.s.sessionManager.getLeafId();
				if (!leaf) throw new Error("Expected the refused custom request's reply");
				await h.s.navigateTree(userEntryId(h.s, EARLIER), {});
				await h.s.navigateTree(leaf, {});
			},
		},
		{
			name: "switching to another file and reloading the original",
			reload: async h => {
				await h.s.sessionManager.flush();
				const file = h.s.sessionManager.getSessionFile();
				if (!file) throw new Error("Expected a persisted session");
				await h.s.switchSession(await targetSessionFile());
				await h.s.switchSession(file);
			},
		},
		{
			name: "promoting a side answer",
			reload: async h => {
				const side = await h.s.runEphemeralTurn({
					promptText: SIDE_QUESTION,
					tools: false,
					origin: "outside",
				});
				const leaf = h.s.sessionManager.getLeafId();
				if (!leaf) throw new Error("Expected the refused custom request's reply");
				await h.s.branchFromBtw(SIDE_QUESTION, side.assistantMessage, leaf, h.s.sessionManager.getSessionId());
			},
		},
	])("keeps a refused custom request out of provider history after $name", async row => {
		const h = startSession([answer, refuse, answer], { sessionManager: "persisted" });
		await explicit(h.s, EARLIER);
		await refuseCustom(h);
		const original = h.s.messages.find(message => JSON.stringify(message).includes(RECORDED_CUSTOM));

		await row.reload(h);

		const rebuilt = h.s.messages.find(message => JSON.stringify(message).includes(RECORDED_CUSTOM));
		expect(rebuilt).toBeDefined();
		expect(rebuilt).not.toBe(original);
		await checkHeldUntilNextRequest(h, `peer-after-custom-${row.name}`);
	});

	// Failure mode: compaction sends a refused custom request to its summarizer or removes it from the retained tail,
	// so an automatic call leaks it or the person's next request can no longer carry the original request.
	it("keeps a refused custom request unsummarized in the retained tail and withheld after compaction", async () => {
		const h = startSession([answer, answer, refuse, answer], {
			sessionManager: "persisted",
			settings: {
				"compaction.methodOrder": ["soft"],
				"compaction.idleMethodOrder": ["soft"],
				"compaction.keepRecentTokens": 1,
				"compaction.autoContinue": false,
			},
		});
		await explicit(h.s, `${SUMMARY_PREFIX}: ${"previous work ".repeat(400)}`);
		await explicit(h.s, EARLIER);
		await refuseCustom(h);
		await peerRun(h, "peer-before-compaction-one");
		await peerRun(h, "peer-before-compaction-two");
		const sideFrom = h.provider.sideRequests.length;

		const result = await h.s.compact(undefined, { origin: "outside", suppressContinuation: true });

		const summaries = h.provider.sideRequests.slice(sideFrom);
		expect(requestsCarrying(summaries, SUMMARY_PREFIX)).toBeGreaterThan(0);
		expectCarriesNone(summaries, [RECORDED_CUSTOM]);
		const branch = h.s.sessionManager.getBranch();
		const customAt = branch.findIndex(entry => entry.type === "custom_message" && entry.content === RECORDED_CUSTOM);
		const retainedAt = branch.findIndex(entry => entry.id === result.firstKeptEntryId);
		expect(customAt).toBeGreaterThanOrEqual(0);
		expect(retainedAt).toBeGreaterThanOrEqual(0);
		expect(retainedAt).toBeLessThanOrEqual(customAt);
		await checkHeldUntilNextRequest(h, "peer-after-custom-compaction");
	});

	// Failure mode: snapcompact renders a refused custom request into its archive, which every later request replays
	// before the person authorizes it; or, once a carrier sent it, the archive drops it from provider history.
	it("keeps a refused custom request out of a snapcompact archive until its carrier sends it, then archives it", async () => {
		const h = startSession([answer, answer, refuse, answer], {
			sessionManager: "persisted",
			settings: { "compaction.keepRecentTokens": 1, "compaction.autoContinue": false },
		});
		const archiveText = () => {
			const compaction = h.s.sessionManager.getBranch().findLast(entry => entry.type === "compaction");
			if (compaction?.type !== "compaction") throw new Error("Expected a compaction entry");
			return getPreservedArchive(compaction.preserveData)?.text ?? "";
		};
		await explicit(h.s, `${SUMMARY_PREFIX}: ${"previous work ".repeat(4000)}`);
		await explicit(h.s, EARLIER);
		await refuseCustom(h);
		await peerRun(h, "peer-before-snapcompact");

		await h.s.compact(undefined, { mode: "snapcompact", origin: "outside", suppressContinuation: true });

		expect(archiveText()).toContain(SUMMARY_PREFIX);
		expect(archiveText()).not.toContain(RECORDED_CUSTOM);
		await checkHeldUntilNextRequest(h, "peer-after-snapcompact");

		await h.s.compact(undefined, { mode: "snapcompact", origin: "outside", suppressContinuation: true });

		expect(archiveText().split(RECORDED_CUSTOM)).toHaveLength(2);
	});

	// Failure mode: a peer run drops withheld history from its first context and never restores it when an explicit
	// input arrives mid-run, or appends the old record after that input instead of restoring its transcript position.
	it.each(["a boundary steer", "an explicit aside"] as const)(
		"restores a refused custom record before %s in the very next full request",
		async via => {
			const toolStarted = Promise.withResolvers<void>();
			const releaseTool = Promise.withResolvers<void>();
			const carrierPrepared = Promise.withResolvers<void>();
			const releaseCarrier = Promise.withResolvers<void>();
			const tool: AgentTool = {
				...probeTool,
				execute: async () => {
					toolStarted.resolve();
					await releaseTool.promise;
					return { content: [{ type: "text", text: "probed" }] };
				},
			};
			const callsProbe: Turn = stream => {
				stream.push({ type: "start", partial: text("") });
				finishWithToolCall(stream);
			};
			const h = startSession([refuse, callsProbe, answer], { tools: [tool] });
			await refuseCustom(h);
			const from = h.provider.requests.length;
			let waitingForCarrier = true;
			h.agent.addBeforeModelCallHook(async (_signal, context) => {
				if (!waitingForCarrier || !JSON.stringify(context.messages).includes(EXPLICIT)) return;
				waitingForCarrier = false;
				carrierPrepared.resolve();
				await releaseCarrier.promise;
			});
			const peering = h.s.deliverIrcMessage(peerMessage(`peer-before-${via}`));
			await toolStarted.promise;
			if (via === "a boundary steer") await h.s.steer(EXPLICIT, undefined, PERSON);
			else {
				await h.s.promptCustomMessage(
					{ customType: "explicit-record-carrier", content: EXPLICIT, display: true, attribution: "user" },
					{ ...PERSON, streamingBehavior: "aside" },
				);
			}
			releaseTool.resolve();
			await carrierPrepared.promise;
			const sideFrom = h.provider.sideRequests.length;
			try {
				await h.s.runEphemeralTurn({ promptText: SIDE_QUESTION, tools: false, origin: "outside" });
			} finally {
				releaseCarrier.resolve();
			}
			await peering;
			await h.s.waitForIdle();

			expectCarriesNone([h.provider.requests[from]!], [RECORDED_CUSTOM]);
			expect(h.provider.sideRequests.length).toBeGreaterThan(sideFrom);
			expectCarriesNone(h.provider.sideRequests.slice(sideFrom), [RECORDED_CUSTOM]);
			const next = h.provider.requests[from + 1];
			expect(behind(next, RECORDED_CUSTOM, [EXPLICIT])).toEqual({ counts: [1, 1], behind: true });
			expect(behind(next, RECORDED_CUSTOM, [PEER_MESSAGE]).behind).toBe(true);
		},
	);

	// Failure mode: accepting a live steer clears a historical record's hold before a full request carries it, or fails
	// to restore that record to the full request that follows the live frame.
	it.each([
		{ name: "is accepted", stopped: false, refused: false },
		{ name: "is stopped before sending", stopped: true, refused: false },
		{ name: "is refused before another request", stopped: false, refused: true },
	])("carries a refused custom record only in the full request after a live steer that $name", async row => {
		const ready = Promise.withResolvers<void>();
		const liveAccepted = Promise.withResolvers<void>();
		const finishLive = Promise.withResolvers<void>();
		let frame = "";
		const takesLive: Turn = async (stream, call) => {
			stream.push({ type: "start", partial: text("") });
			ready.resolve();
			const live = call.options?.liveSteering;
			const signal = call.options?.signal;
			if (!live || !signal) throw new Error("Expected a live steering channel");
			await live.wait(signal);
			const claim = await live.claim(signal);
			if (!claim) throw new Error("Expected the explicit steer");
			frame = JSON.stringify(claim.messages);
			claim.accept();
			liveAccepted.resolve();
			await finishLive.promise;
			if (row.refused) refuse(stream, call);
			else finishWithToolCall(stream);
		};
		const h = startSession([refuse, takesLive, answer]);
		await refuseCustom(h);
		const from = h.provider.requests.length;
		const removeGate = row.stopped
			? h.agent.addBeforeModelCall(context =>
					newInput(context).includes(EXPLICIT) ? { stop: true, reason: "end after live steering" } : undefined,
				)
			: undefined;
		const peering = h.s.deliverIrcMessage(peerMessage("peer-taking-record-carrier-live"));
		await ready.promise;
		await h.s.steer(EXPLICIT, undefined, PERSON);
		await liveAccepted.promise;
		const sideFrom = h.provider.sideRequests.length;
		try {
			await h.s.runEphemeralTurn({ promptText: SIDE_QUESTION, tools: false, origin: "outside" });
		} finally {
			finishLive.resolve();
		}
		await peering;
		await h.s.waitForIdle();
		removeGate?.();

		expectCarriesNone([h.provider.requests[from]!], [RECORDED_CUSTOM]);
		expect(h.provider.sideRequests.length).toBeGreaterThan(sideFrom);
		expectCarriesNone(h.provider.sideRequests.slice(sideFrom), [RECORDED_CUSTOM]);
		expect(frame).toContain(EXPLICIT);
		expect(frame).not.toContain(RECORDED_CUSTOM);
		if (row.stopped || row.refused) {
			expect(h.provider.requests).toHaveLength(from + 1);
			await checkHeldUntilNextRequest(h, "peer-after-last-live-carrier");
		} else {
			expect(behind(h.provider.requests[from + 1], RECORDED_CUSTOM, [EXPLICIT])).toEqual({
				counts: [1, 1],
				behind: true,
			});
		}
	});
});

describe("derived content", () => {
	// Failure mode: a refusal writes the notice derived from the prompt it refused into the transcript, so every later
	// request carries context made from a prompt the refusal holds.
	it("keeps the notice derived from a refused prompt out of the transcript", async () => {
		const h = startSession([refuse, answer]);

		await explicit(h.s, `${FIRST}, ultrathink`);

		expect(requestsCarrying(h.provider.requests, ULTRATHINK_TEXT)).toBe(1);
		expectOutOfTranscript(h.s, [ULTRATHINK_TEXT]);
	});

	// Failure mode: the person's prompt is refused and taken out of the history, but the notice derived from it stays
	// behind, so a peer's run or the person's next request carries context made from a prompt that never went through.
	it("drops a refused prompt's derived notice from every later request", async () => {
		const h = startSession([refuse, answer]);
		await explicit(h.s, `${FIRST}, ultrathink`);
		const from = h.provider.requests.length;

		await peerRun(h, "peer-after-refused-prompt");
		await explicit(h.s, NEXT);

		expectCarriesNone(h.provider.requests.slice(from), [ULTRATHINK_TEXT]);
		expectOutOfTranscript(h.s, [ULTRATHINK_TEXT]);
	});

	/** Runs the person's prompt with `arm`'s gate or hook in place, then removes it. */
	async function promptArmed(h: Harness, text: string, arm: () => () => void): Promise<void> {
		const disarm = arm();
		await h.s.prompt(text, PERSON).catch(() => undefined);
		await h.s.waitForIdle();
		disarm();
	}

	// Failure mode: a before-model failure, a stop gate or an abort ends the person's prompt before any request, and
	// its turn records the prompt without the notice derived from it, records that notice twice, or drops the prompt.
	it.each<{ name: string; end: (h: Harness, text: string) => Promise<void> }>([
		{
			name: "a before-model stop gate",
			end: (h, text) =>
				promptArmed(h, text, () => h.agent.addBeforeModelCall(() => ({ stop: true, reason: "no request" }))),
		},
		{
			name: "a before-model failure",
			end: (h, text) =>
				promptArmed(h, text, () =>
					h.agent.addBeforeModelCallHook(() => {
						throw new Error("before-model failure");
					}),
				),
		},
		{
			name: "an abort",
			end: async (h, text) => {
				const setup = hold();
				const disarm = h.agent.addBeforeModelCallHook(() => setup.wait());
				const prompting = h.s.prompt(text, PERSON).catch(() => undefined);
				await setup.reached;
				const aborting = h.s.abort();
				setup.release();
				await aborting;
				await prompting;
				await h.s.waitForIdle();
				disarm();
			},
		},
	])("records a prompt with its derived notice when $name ends its run before any request", async row => {
		const h = startSession([answer]);

		await row.end(h, `${FIRST}, ultrathink`);

		expect(h.provider.requests).toHaveLength(0);
		const transcript = JSON.stringify(h.s.messages);
		expect([FIRST, ULTRATHINK_TEXT].map(value => transcript.split(value).length - 1)).toEqual([1, 1]);
	});

	// Failure mode: a side call refused while the person's prompt waits for its provider costs the prompt its derived
	// notice, writes that notice into the transcript before the prompt's turn ends or twice, or lets the refused side
	// call's own question reach a request or the transcript.
	it("keeps a prompt's derived notice, recorded with its turn end, when a side call is refused meanwhile", async () => {
		const written = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const waitsForRelease: Turn = async (stream, call) => {
			written.resolve();
			await release.promise;
			if (!call.options?.signal?.aborted) answer(stream, call);
			else stream.push({ type: "error", reason: "aborted", error: text("", "aborted") });
		};
		const h = startSession([waitsForRelease, answer]);
		const running = h.s.prompt(`${FIRST}, ultrathink`, PERSON);
		await written.promise;

		const side = await refusedSideCall(h);
		await originalSchedulerWait(0);
		expectOutOfTranscript(h.s, [ULTRATHINK_TEXT]);
		release.resolve();
		await running.catch(() => undefined);
		await side.settled;
		await h.s.waitForIdle();

		const answered = h.s.messages.some(message => message.role === "assistant" && message.stopReason === "stop");
		expect({ answered, notices: JSON.stringify(h.s.messages).split(ULTRATHINK_TEXT).length - 1 }).toEqual({
			answered: true,
			notices: 1,
		});
		expectCarriesNone([...h.provider.requests, ...h.provider.sideRequests], [SIDE_QUESTION]);
		expectOutOfTranscript(h.s, [SIDE_QUESTION]);
	});

	const SETUP_PROMPT = "Prompt the person typed while a side call was refused, ultrathink";
	const PROMPT_RECALL = "Memory recall changes prepared for the person's prompt";

	// Failure mode: a side call refused while the person's prompt is still in its setup records the prompt's derived
	// notice before the prompt has an outcome, or strips the prompt of the recall notice its setup prepares afterwards,
	// so the prompt's request goes out without it or its turn never records it.
	it("keeps a prompt's notices for its own turn when a side call is refused during the prompt's setup", async () => {
		const reached = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const restore = TurnRecovery.prototype.maybeRestoreRetryFallbackPrimary;
		vi.spyOn(TurnRecovery.prototype, "maybeRestoreRetryFallbackPrimary").mockImplementationOnce(async function (
			this: TurnRecovery,
			...args
		) {
			reached.resolve();
			await proceed.promise;
			return restore.apply(this, args);
		});
		const build = SessionTools.prototype.buildSystemPromptForAgentStart;
		vi.spyOn(SessionTools.prototype, "buildSystemPromptForAgentStart").mockImplementation(async function (
			this: SessionTools,
			...args
		) {
			const prepared = await build.apply(this, args);
			if (!args[0].includes(SETUP_PROMPT)) return prepared;
			return { ...prepared, memoryNotice: { content: PROMPT_RECALL, details: undefined } };
		});
		const h = startSession([answer]);
		const prompting = h.s.prompt(SETUP_PROMPT, PERSON);
		await reached.promise;

		const side = await refusedSideCall(h);
		await originalSchedulerWait(0);
		expectOutOfTranscript(h.s, [ULTRATHINK_TEXT]);
		proceed.resolve();
		await prompting;
		await side.settled;
		await h.s.waitForIdle();

		expect(behind(firstCarrying(h, SETUP_PROMPT), SETUP_PROMPT, [ULTRATHINK_TEXT, PROMPT_RECALL]).counts).toEqual([
			1, 1, 1,
		]);
		const transcript = JSON.stringify(h.s.messages);
		expect([SETUP_PROMPT, ULTRATHINK_TEXT, PROMPT_RECALL].map(value => transcript.split(value).length - 1)).toEqual([
			1, 1, 1,
		]);
		expectCarriesNone([...h.provider.requests, ...h.provider.sideRequests], [SIDE_QUESTION]);
	});

	const PROMPT_DURING_PEER = "Prompt the person typed while a peer's run streamed, ultrathink";

	// Failure mode: a refusal of a peer's run the person's prompt took no part in ends that prompt's authority, so the
	// prompt entered before it no longer sends its own request, or sends it without the notice derived from it or
	// without what was held before it entered.
	it("sends a prompt entered before an unrelated refusal with its derived notice and earlier held input", async () => {
		const streaming = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const h = startSession([refuse, streamThen(streaming, proceed.promise, refuse), answer]);
		await refusedRun(h);
		h.s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		void h.s.deliverIrcMessage(peerMessage("peer-refused-while-prompt-waits"));
		await streaming.promise;

		const prompting = h.s.prompt(PROMPT_DURING_PEER, PERSON);
		proceed.resolve();
		await prompting;
		await h.s.waitForIdle();

		const own = firstCarrying(h, PROMPT_DURING_PEER);
		expect(occurrences(own, ULTRATHINK_TEXT)).toBe(1);
		expect(behind(own, PROMPT_DURING_PEER, [MCP_MARKER])).toEqual({ counts: [1, 1], behind: true });
	});

	const NUDGE = "still open. If you finished a task since last";
	const twelveWrites: Turn = stream => {
		const calls: ToolCall[] = Array.from({ length: 12 }, (_, index) => ({
			type: "toolCall",
			id: `write-${index}`,
			name: "write",
			arguments: {},
		}));
		const message = reply(calls, "toolUse");
		stream.push({ type: "start", partial: message });
		stream.push({ type: "done", reason: "toolUse", message });
	};
	const writeTool: AgentTool = {
		name: "write",
		label: "write",
		description: "write",
		parameters: type({}),
		execute: async () => ({ content: [{ type: "text", text: "written" }] }),
	};

	/**
	 * The run keeps calling a tool until a request carries the nudge, refuses that request, and answers every request
	 * after it; after five tool calls without the nudge it answers.
	 */
	function refuseTheNudgedRequest(): Turn {
		let probes = 0;
		let refused = false;
		return (stream, call) => {
			if (!refused && serialized(call.context).includes(NUDGE)) {
				refused = true;
				refuse(stream, call);
			} else if (refused || ++probes > 5) answer(stream, call);
			else {
				stream.push({ type: "start", partial: text("") });
				finishWithToolCall(stream);
			}
		};
	}

	/** A session with a pending todo: a run whose response calls `write` twelve times gets the todo nudge next. */
	function startTodoSession(turns: Turn[], write = writeTool): Harness {
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": true,
			"todo.reminders": true,
			"todo.remindersMax": 0,
		});
		const todo = new TodoTool({
			cwd: harnessDir().path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings,
		}) as unknown as AgentTool;
		const h = startSession(turns, {
			settings,
			tools: [todo, write, probeTool],
			config: { toolRegistry: new Map([["todo", todo]]) },
		});
		h.s.setTodoPhases([{ name: "Work", tasks: [{ content: "Finish the work", status: "pending" }] }]);
		return h;
	}

	// Failure mode: the todo nudge a run made from its own work for the person's follow-up is written into the
	// transcript, or sent later, after the request it joined was refused.
	it("drops a run's todo nudge for the person's follow-up when the request it joined is refused", async () => {
		const h = startTodoSession([answer, twelveWrites, refuseTheNudgedRequest()]);
		await explicit(h.s, FIRST);

		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await h.s.waitForIdle();

		expect(requestsCarrying(h.provider.requests, NUDGE)).toBe(1);
		expectOutOfTranscript(h.s, [NUDGE]);
		const from = h.provider.requests.length;
		await peerRun(h, "peer-after-refused-nudge");
		await explicit(h.s, NEXT);
		expectCarriesNone(h.provider.requests.slice(from), [NUDGE]);
	});

	// Failure mode: a side call refused while the person's run works stops that run's later step notices, so the todo
	// nudge its own work earns is never sent or never recorded.
	it("sends a run's later todo nudge after a side call during that run is refused", async () => {
		let side: { settled: Promise<unknown> } | undefined;
		let refusing: Promise<void> | undefined;
		const write: AgentTool = {
			...writeTool,
			execute: async () => {
				refusing ??= refusedSideCall(h).then(started => {
					side = started;
				});
				await refusing;
				return { content: [{ type: "text", text: "written" }] };
			},
		};
		const h = startTodoSession([answer, twelveWrites, answer], write);
		await explicit(h.s, FIRST);

		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await h.s.waitForIdle();
		await side?.settled;

		expect(requestsCarrying(h.provider.requests, NUDGE)).toBe(1);
		expect(JSON.stringify(h.s.messages).split(NUDGE).length - 1).toBe(1);
		expectCarriesNone([...h.provider.requests, ...h.provider.sideRequests], [SIDE_QUESTION]);
	});

	// Failure mode: the run a retry or continue starts after a refusal loses what it produces, as if the spent control
	// had vanished: its todo nudge is never sent or never recorded, unlike the same run started by a prompt.
	it.each<{ name: string; start: (s: AgentSession) => Promise<unknown> }>([
		{ name: "the person's prompt", start: s => s.prompt(NEXT, PERSON) },
		{ name: "a retry", start: s => s.retry() },
		{ name: "a continue", start: s => s.resume() },
	])("records the todo nudge of a run $name starts after a refusal", async row => {
		const h = startTodoSession([refuse, twelveWrites, answer]);
		await refusedRun(h);

		await row.start(h.s);
		await h.s.waitForIdle();

		expect(requestsCarrying(h.provider.requests, NUDGE)).toBe(1);
		expect(JSON.stringify(h.s.messages).split(NUDGE).length - 1).toBe(1);
		expect(h.s.getLastAssistantMessage()?.stopReason).toBe("stop");
	});

	const NUDGE_ENDINGS: Array<{ ending: string; turn: Turn; arm?: (h: Harness) => () => void }> = [
		{ ending: "ends with its answer", turn: answer },
		{ ending: "fails before its stream starts", turn: failBeforeStart },
		{
			ending: "is stopped by a before-model gate",
			turn: answer,
			arm: h =>
				h.agent.addBeforeModelCall(context =>
					serialized(context).includes(NUDGE) ? { stop: true, reason: "no request" } : undefined,
				),
		},
	];

	/** Where a run's todo nudge went: how many gates saw it, how many requests sent it, how often it was recorded. */
	async function nudgeFate(row: (typeof NUDGE_ENDINGS)[number], start: (s: AgentSession) => Promise<unknown>) {
		const h = startTodoSession([refuse, twelveWrites, answer, row.turn]);
		let made = 0;
		h.agent.addBeforeModelCall(context => {
			if (serialized(context).includes(NUDGE)) made++;
		});
		const disarm = row.arm?.(h);
		await refusedRun(h);
		await start(h.s);
		await h.s.waitForIdle();
		disarm?.();
		return {
			made,
			sent: requestsCarrying(h.provider.requests, NUDGE),
			recorded: JSON.stringify(h.s.messages).split(NUDGE).length - 1,
		};
	}

	// Failure mode: the todo nudge of a run a retry started after a refusal meets another fate than the same nudge of a
	// run the person's prompt started, when the request carrying it ends with an answer, a failure or a stop.
	it.each(NUDGE_ENDINGS)("gives a retry run's todo nudge a prompt run's fate when its request $ending", async row => {
		const prompted = await nudgeFate(row, s => s.prompt(NEXT, PERSON));
		const retried = await nudgeFate(row, s => s.retry());

		expect(prompted.made).toBe(1);
		expect(retried).toEqual(prompted);
	});

	const RECALL = "Memory recall changes prepared for the person's follow-up";

	/**
	 * Wraps the session's queued preparation so the next batch it prepares also carries a memory-recall notice; with
	 * `everyBatch`, every batch it prepares does.
	 */
	function addRecallNotice(h: Harness, everyBatch = false): void {
		const prepare = h.agent.prepareQueuedMessages!;
		let added = false;
		h.agent.prepareQueuedMessages = async (messages, signal, queue, onRefusal) => {
			const prepared = await prepare(messages, signal, queue, onRefusal);
			return {
				commit: () => {
					const additions = prepared ? prepared.commit() : [];
					if (!additions || (added && !everyBatch)) return additions;
					added = true;
					return [
						...additions,
						{
							role: "custom",
							customType: MEMORY_RECALL_CHANGES_MESSAGE_TYPE,
							content: RECALL,
							display: false,
							attribution: "agent",
							timestamp: Date.now(),
						},
					];
				},
			};
		};
	}

	const RECALL_FATES: Array<{
		name: string;
		turn: Turn;
		arm?: (h: Harness, setup: SetupGate) => () => void;
		end?: (h: Harness, setup: SetupGate) => Promise<void>;
		writes: number;
		recorded: boolean;
	}> = [
		{ name: "a refusal of its request", turn: refuse, writes: 1, recorded: false },
		{
			name: "an abort before its request is written",
			turn: answer,
			arm: (h, setup) => h.agent.addBeforeModelCallHook(() => setup.wait()),
			end: async (h, setup) => {
				await setup.reached;
				const aborting = h.s.abort();
				setup.release();
				await aborting;
			},
			writes: 0,
			recorded: false,
		},
		{ name: "a provider failure of its request", turn: failBeforeStart, writes: 1, recorded: true },
		{
			name: "a before-model stop gate",
			turn: answer,
			arm: h => h.agent.addBeforeModelCall(() => ({ stop: true, reason: "no request" })),
			writes: 0,
			recorded: true,
		},
	];

	// Failure mode: the memory-recall notice of the person's queued follow-up is written into the transcript after a
	// refusal of that follow-up's request, or reaches a later request; or it is lost when an abort, a failure or a stop
	// ends that request without a refusal.
	it.each(RECALL_FATES)("gives a queued follow-up's memory-recall notice its fate after $name", async row => {
		const setup = hold();
		const h = startSession([answer, row.turn, answer]);
		await explicit(h.s, FIRST);
		addRecallNotice(h);
		const disarm = row.arm?.(h, setup);

		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await row.end?.(h, setup);
		await h.s.waitForIdle();
		disarm?.();

		expect(requestsCarrying(h.provider.requests, RECALL)).toBe(row.writes);
		expect(JSON.stringify(h.s.messages).includes(RECALL)).toBe(row.recorded);
		if (row.recorded) return;
		const from = h.provider.requests.length;
		await peerRun(h, "peer-after-dropped-recall");
		await explicit(h.s, NEXT);
		expectCarriesNone(h.provider.requests.slice(from), [RECALL]);
	});

	// Failure mode: an abort after the person's follow-up request is written puts the follow-up back, but the
	// memory-recall notice made for that request is recorded with the aborted turn, or the resent follow-up goes out
	// without a notice of its own, or the transcript records the notice twice.
	it("drops a queued follow-up's recall notice when an abort after the write puts it back, keeping the resent turn's own", async () => {
		const setup = hold();
		const h = startSession([answer, writtenThenAborted(setup), answer]);
		await explicit(h.s, FIRST);
		addRecallNotice(h, true);
		const aborted = h.provider.requests.length;
		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await setup.reached;
		const aborting = h.s.abort();
		setup.release();
		await aborting;
		await h.s.waitForIdle();
		await explicit(h.s, NEXT);

		expect(newInput(h.provider.requests[aborted]!).includes(RECALL)).toBe(true);
		const resent = h.provider.requests.slice(aborted + 1).filter(request => newInput(request).includes(RECALL));
		expect(resent.map(request => newInput(request).includes(EXPLICIT))).toEqual([true]);
		const transcript = JSON.stringify(h.s.messages);
		expect([EXPLICIT, RECALL].map(value => transcript.split(value).length - 1)).toEqual([1, 1]);
	});

	const ATTACHED = "/tmp/refusal-hold-attachment.png";
	const ATTACHMENT_NOTICE = `Source path: \`${ATTACHED}\``;

	// Failure mode: an abort after the person's follow-up request is written puts the follow-up back, but the notice
	// naming its image's source file is recorded with the aborted turn, or the resent follow-up goes out without it, or
	// the transcript records it twice.
	it("drops a queued follow-up's attachment notice when an abort after the write puts it back, keeping the resent turn's", async () => {
		const setup = hold();
		const h = startSession([answer, writtenThenAborted(setup), answer]);
		await explicit(h.s, FIRST);
		const aborted = h.provider.requests.length;
		await h.s.followUp(EXPLICIT, [tagImageAttachmentSource(PNG, ATTACHED, "image")], PERSON);
		await setup.reached;
		const aborting = h.s.abort();
		setup.release();
		await aborting;
		await h.s.waitForIdle();
		await explicit(h.s, NEXT);

		expect(newInput(h.provider.requests[aborted]!).includes(ATTACHMENT_NOTICE)).toBe(true);
		const resent = h.provider.requests
			.slice(aborted + 1)
			.filter(request => newInput(request).includes(ATTACHMENT_NOTICE));
		expect(resent.map(request => newInput(request).includes(EXPLICIT))).toEqual([true]);
		const transcript = JSON.stringify(h.s.messages);
		expect([EXPLICIT, ATTACHMENT_NOTICE].map(value => transcript.split(value).length - 1)).toEqual([1, 1]);
	});

	// Failure mode: a provider failure or a stop gate ends the person's follow-up request, and its turn records the
	// follow-up without the notice naming its image's source file, or records that notice twice.
	it.each<{ name: string; turn: Turn; arm?: (h: Harness) => () => void }>([
		{ name: "a provider failure of its request", turn: failBeforeStart },
		{
			name: "a before-model stop gate",
			turn: answer,
			arm: h => h.agent.addBeforeModelCall(() => ({ stop: true, reason: "no request" })),
		},
	])("records a queued follow-up's attachment notice with its turn after $name", async row => {
		const h = startSession([answer, row.turn, answer]);
		await explicit(h.s, FIRST);
		const disarm = row.arm?.(h);
		await h.s.followUp(EXPLICIT, [tagImageAttachmentSource(PNG, ATTACHED, "image")], PERSON);
		await h.s.waitForIdle();
		disarm?.();

		const transcript = JSON.stringify(h.s.messages);
		expect([EXPLICIT, ATTACHMENT_NOTICE].map(value => transcript.split(value).length - 1)).toEqual([1, 1]);
	});
});

describe("live steering", () => {
	/**
	 * A peer's run whose response takes the person's steer live, records the frame's content in `frames`, accepts it,
	 * and then ends with a tool call, a plain stop, or a refusal. With `again`, it signals `again` after the first
	 * accept and takes one more steer live the same way before it ends.
	 */
	const liveSteered =
		(
			ready: PromiseWithResolvers<void>,
			frames: string[],
			end: "tool call" | "stop" | "refusal",
			again?: PromiseWithResolvers<void>,
		): Turn =>
		async (stream, call) => {
			stream.push({ type: "start", partial: text("") });
			ready.resolve();
			const live = call.options?.liveSteering;
			const signal = call.options?.signal;
			if (!live || !signal) throw new Error("live steering was not offered");
			for (let steers = again ? 2 : 1; steers > 0; steers--) {
				await live.wait(signal);
				const claim = await live.claim(signal);
				if (!claim) throw new Error("the steer was not claimed");
				frames.push(JSON.stringify(claim.messages));
				claim.accept();
				if (steers === 2) again?.resolve();
			}
			if (end === "refusal") refuse(stream, call);
			else if (end === "tool call") finishWithToolCall(stream);
			else stream.push({ type: "done", reason: "stop", message: text("ok") });
		};

	async function steerLive(h: Harness, ready: PromiseWithResolvers<void>, images?: ImageContent[]): Promise<number> {
		const from = h.provider.requests.length;
		void h.s.deliverIrcMessage(peerMessage("peer-takes-live-steer"));
		await ready.promise;
		await h.s.steer(EXPLICIT, images, PERSON);
		await h.s.waitForIdle();
		return from;
	}

	const HELD_LIVE = [HELD_USER_TEXT, MCP_MARKER];

	// Failure mode: held input rides the live frame of a peer's response, or its run's next request goes out without it,
	// so the steer the person sent is answered without what it was to carry.
	it("carries held input in the run's next request after a live-accepted steer, never in the live frame", async () => {
		const ready = Promise.withResolvers<void>();
		const frames: string[] = [];
		const h = startSession([refuse, liveSteered(ready, frames, "tool call"), answer]);
		await refusedRun(h);
		await holdInput(h.s, false);

		const from = await steerLive(h, ready);

		expect(frames).toHaveLength(1);
		expect(frames[0]).toContain(EXPLICIT);
		for (const value of HELD_LIVE) expect(frames[0]).not.toContain(value);
		expectCarriesNone([h.provider.requests[from]!], HELD_LIVE);
		expect(behind(h.provider.requests[from + 1], EXPLICIT, HELD_LIVE)).toEqual({ counts: [1, 1, 1], behind: true });
	});

	const OWN_STEER = "Steer an extension relayed for an outside caller after the person's steer";

	// Failure mode: an own steer taken live after the person's steer carries the held input the person's steer deferred
	// to its next request, so held input rides a live frame the person never sent.
	it("takes an own steer live after a live-accepted explicit steer with only itself", async () => {
		const ready = Promise.withResolvers<void>();
		const again = Promise.withResolvers<void>();
		const frames: string[] = [];
		const h = startSession([refuse, liveSteered(ready, frames, "tool call", again), answer]);
		await refusedRun(h);
		await holdInput(h.s, false);
		const from = h.provider.requests.length;
		void h.s.deliverIrcMessage(peerMessage("peer-takes-two-live-steers"));
		await ready.promise;

		await h.s.steer(EXPLICIT, undefined, PERSON);
		await again.promise;
		await h.s.sendUserMessage(OWN_STEER, { origin: "outside", deliverAs: "steer" });
		await h.s.waitForIdle();

		expect(frames).toHaveLength(2);
		expect(frames[1]).toContain(OWN_STEER);
		for (const value of [...HELD_LIVE, EXPLICIT]) expect(frames[1]).not.toContain(value);
		expect(behind(h.provider.requests[from + 1], EXPLICIT, HELD_LIVE)).toEqual({ counts: [1, 1, 1], behind: true });
	});

	// Failure mode: a response that accepted the person's steer live ends at a plain stop, and the request the run sends
	// after it goes out without the held input, carries it ahead of the steer, or the live frame carries it.
	it("carries held input in the request a run sends after a live-accepted steer at a plain stop", async () => {
		const ready = Promise.withResolvers<void>();
		const frames: string[] = [];
		const h = startSession([refuse, liveSteered(ready, frames, "stop"), answer]);
		await refusedRun(h);
		await holdInput(h.s, false);

		const from = await steerLive(h, ready);

		expect(frames).toHaveLength(1);
		for (const value of HELD_LIVE) expect(frames[0]).not.toContain(value);
		expectCarriesNone([h.provider.requests[from]!], HELD_LIVE);
		expect(behind(h.provider.requests[from + 1], EXPLICIT, HELD_LIVE)).toEqual({ counts: [1, 1, 1], behind: true });
	});

	// Failure mode: a refusal after the person's live-accepted steer leaves what that steer was to carry released, so a
	// peer's run sends it, or loses it, so the next explicit request does not.
	it.each<{ name: string; turns: (ready: PromiseWithResolvers<void>, frames: string[]) => Turn[] }>([
		{
			name: "the steered response is refused after it accepted the steer",
			turns: (ready, frames) => [refuse, liveSteered(ready, frames, "refusal"), answer],
		},
		{
			name: "the run's next request is refused",
			turns: (ready, frames) => [refuse, liveSteered(ready, frames, "tool call"), refuse, answer],
		},
	])("holds again what a live-accepted steer was to carry when $name", async row => {
		const ready = Promise.withResolvers<void>();
		const frames: string[] = [];
		const h = startSession(row.turns(ready, frames));
		await refusedRun(h);
		await holdInput(h.s, false);

		await steerLive(h, ready);
		h.s.yieldQueue.enqueue(MCP_KIND, NOTICE_AFTER_SECOND_REFUSAL);

		expect(frames).toHaveLength(1);
		expectOutOfTranscript(h.s, HELD_LIVE);
		expectCarriesNone(await peerRun(h, "peer-after-steer-refusal"), [...HELD_LIVE, NOTICE_AFTER_SECOND_REFUSAL]);
		await explicit(h.s, NEXT);
		expect(behind(h.provider.requests.at(-1), NEXT, [...HELD_LIVE, NOTICE_AFTER_SECOND_REFUSAL]).counts).toEqual([
			1, 1, 1, 1,
		]);
	});

	// Failure mode: the provider declines the person's steer live, since its image cannot join the streaming response,
	// and the request that sends it at the next boundary carries none of the held input; that request's acceptance still
	// ends the hold, so the held input stays held with no request left to carry it.
	it("carries held input behind an explicit steer the provider declined live, in the request that sends it", async () => {
		const ready = Promise.withResolvers<void>();
		let declined = "";
		const h = startSession([
			refuse,
			async (stream, call) => {
				stream.push({ type: "start", partial: text("") });
				ready.resolve();
				const live = call.options?.liveSteering;
				const signal = call.options?.signal;
				if (!live || !signal) throw new Error("live steering was not offered");
				await live.wait(signal);
				// A declined claim leaves the steer it took with the run, for the run's next request.
				if (!(await live.claim(signal))) declined = JSON.stringify(h.agent.peekLiveSteeredMessages());
				stream.push({ type: "done", reason: "stop", message: text("ok") });
			},
			answer,
		]);
		await refusedRun(h);
		await holdInput(h.s, false);

		const from = await steerLive(h, ready, [PNG]);

		expect(declined).toContain(EXPLICIT);
		expectCarriesNone([h.provider.requests[from]!], HELD_LIVE);
		expect(behind(h.provider.requests[from + 1], EXPLICIT, HELD_LIVE)).toEqual({ counts: [1, 1, 1], behind: true });
		// That request ended the hold: the session's own prompt goes out, with the held input as history, sent once.
		expect(await h.s.prompt(AUTOMATIC)).toBe(true);
		await h.s.waitForIdle();
		expect(behind(h.provider.requests.at(-1), AUTOMATIC, HELD_LIVE).counts).toEqual([1, 1, 1]);
	});
});

describe("refusals outside a run", () => {
	const REFUSED_PROMPT = "Prompt the person typed whose setup is refused";

	const SETUP_REFUSALS: Array<{
		name: string;
		turns: Turn[];
		settings?: Record<string, unknown>;
		refuse: (h: Harness, usage: { denyNext(): void }) => Promise<unknown>;
	}> = [
		{
			name: "the prompt's usage preflight",
			turns: [answer],
			settings: { "retry.usageAwareFallback": true },
			refuse: async (h, usage) => {
				usage.denyNext();
				await h.s.prompt(REFUSED_PROMPT, PERSON).catch(() => undefined);
			},
		},
		{
			name: "a scheduled continue's usage preflight",
			turns: [failBeforeStart, answer],
			settings: { "retry.usageAwareFallback": true },
			refuse: async (h, usage) => {
				usage.denyNext();
				expect(await h.s.retry()).toBe(true);
			},
		},
		{
			name: "the direct prompt's memory publication",
			turns: [answer],
			refuse: async h => {
				vi.spyOn(SessionMemory.prototype, "ensurePublishedMemory").mockImplementationOnce(
					async (_signal, _prompt, onRefusal) => {
						onRefusal?.(REFUSAL);
						throw REFUSAL;
					},
				);
				await h.s.prompt(REFUSED_PROMPT, PERSON).catch(() => undefined);
			},
		},
		{
			name: "the cost cap",
			turns: [answer],
			settings: { "session.maxCost": 1 },
			refuse: async h => {
				h.s.costGate.record(1.2);
				await h.s.prompt(REFUSED_PROMPT, PERSON).catch(() => undefined);
				cfgSessionMaxCost.override(h.s.settings, 100);
			},
		},
	];

	// Failure mode: a refusal accepted before any request leaves no hold, so the session's own prompt and side call
	// reach the model right after it.
	it.each(SETUP_REFUSALS)("holds automatic work after a refusal from $name", async row => {
		const h = startSession(row.turns, { settings: row.settings });
		const usage = usageGate();
		await explicit(h.s, FIRST);
		const from = h.provider.requests.length;
		await row.refuse(h, usage);
		await h.s.waitForIdle();
		expect(h.provider.requests).toHaveLength(from);

		expect(await h.s.prompt(AUTOMATIC)).toBe(false);
		await h.s.runEphemeralTurn({ promptText: SIDE_QUESTION, tools: false }).catch(() => undefined);
		await h.s.waitForIdle();

		expect(h.provider.requests).toHaveLength(from);
		expect(h.provider.sideRequests).toHaveLength(0);
	});

	// Failure mode: the session's cost cap is reached while a refusal hold stands, and a model call is stopped with the
	// hold's reason instead, so the session reports no cost-cap refusal and the person is never told the cap was hit.
	it("refuses a model call with the cost-cap reason when the cap is reached while a hold stands", async () => {
		const h = startSession([refuse, answer]);
		await refusedRun(h);
		cfgSessionMaxCost.override(h.s.settings, 1);
		h.s.costGate.record(1.2);
		const from = h.provider.requests.length;

		// The agent's own prompt: the order of the session's gates matters only for a model call without authority, and
		// every public prompt route either carries authority or is held before any gate.
		await h.agent
			.prompt({ role: "user", content: "direct agent prompt", timestamp: Date.now() })
			.catch(() => undefined);

		expect(h.s.costCapRefusal).toBeDefined();
		expect(h.provider.requests).toHaveLength(from);
	});

	// Failure mode: the cost cap stops the request that took the person's follow-up, and the follow-up is recorded as
	// if sent, so a peer's run or a side call sends it later; or it leaves the queue the person sees; or their next
	// request leaves it out or sends it twice.
	it("holds a follow-up whose request the cost cap refuses until the person's next request carries it", async () => {
		const streaming = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const h = startSession([streamThen(streaming, proceed.promise, answer), answer], {
			settings: { "session.maxCost": 1 },
		});
		const running = h.s.prompt(FIRST, PERSON);
		await streaming.promise;
		await h.s.followUp(EXPLICIT, undefined, PERSON);
		h.s.costGate.record(1.2);
		proceed.resolve();
		await running;
		await h.s.waitForIdle();
		expect(h.s.costCapRefusal).toBeDefined();

		cfgSessionMaxCost.override(h.s.settings, 100);
		const from = h.provider.requests.length;
		await peerRun(h, "peer-after-cost-cap");
		await h.s.runEphemeralTurn({ promptText: SIDE_QUESTION, tools: false }).catch(() => undefined);
		await h.s.waitForIdle();

		expectCarriesNone([...h.provider.requests.slice(from), ...h.provider.sideRequests], [EXPLICIT]);
		expect(h.s.getQueuedMessages().followUp.filter(value => value.includes(EXPLICIT))).toHaveLength(1);
		await explicit(h.s, NEXT);
		expect(behind(h.provider.requests.at(-1), NEXT, [EXPLICIT])).toEqual({ counts: [1, 1], behind: true });
	});

	// Failure mode: a dequeue hook or the queued preparation accepts the first refusal before any run, and the
	// session's own prompt and side call reach the model right after it.
	it.each(["a dequeue hook", "the queued preparation"] as const)(
		"holds automatic work after %s refuses the first follow-up before any run",
		async source => {
			const h = startSession([answer]);
			await explicit(h.s, FIRST);
			if (source === "a dequeue hook") {
				let first = true;
				h.agent.addBeforeQueuedMessageDequeueHook((_signal, onRefusal) => {
					if (!first) return;
					first = false;
					onRefusal?.(REFUSAL);
					throw REFUSAL;
				});
			} else {
				const prepare = h.agent.prepareQueuedMessages!;
				h.agent.prepareQueuedMessages = async (...args) => {
					h.agent.prepareQueuedMessages = prepare;
					args[3]?.(REFUSAL);
					throw REFUSAL;
				};
			}
			await h.s.followUp("Follow-up refused before its run", undefined, PERSON);
			await h.s.waitForIdle();
			const from = h.provider.requests.length;

			expect(await h.s.prompt(AUTOMATIC)).toBe(false);
			await h.s.runEphemeralTurn({ promptText: SIDE_QUESTION, tools: false }).catch(() => undefined);
			await h.s.waitForIdle();

			expect(h.provider.requests).toHaveLength(from);
			expect(h.provider.sideRequests).toHaveLength(0);
		},
	);
});

describe("runs of the session's own input", () => {
	// Failure mode: a peer's run ends the refusal's hold, so a side call the session makes on its own reaches the
	// model while the held input still waits.
	it("holds an automatic side call after a peer's run", async () => {
		const h = startSession([refuse, answer]);
		await refusedRun(h);
		h.s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		await peerRun(h, "peer-before-side-call");

		await h.s.runEphemeralTurn({ promptText: SIDE_QUESTION, tools: false }).catch(() => undefined);

		expect(h.provider.sideRequests).toHaveLength(0);
	});

	// Failure mode: the session's own prompt passes the hold check before its setup; a peer's or a job's run accepts a
	// refusal while that setup waits, and the prompt then sends once that run ends.
	it.each<{ name: string; start: (s: AgentSession) => void }>([
		{ name: "a peer's IRC message", start: s => void s.deliverIrcMessage(peerMessage("peer-during-setup")) },
		{
			name: "a job result",
			start: s => {
				registerYieldKind(s, JOB_KIND, true);
				s.yieldQueue.enqueueWithReceipt(JOB_KIND, JOB_RESULT).catch(() => undefined);
			},
		},
	])("sends nothing for an automatic prompt whose setup outlasts $name refused meanwhile", async row => {
		const streaming = Promise.withResolvers<void>();
		const accepting = Promise.withResolvers<void>();
		const accepted = Promise.withResolvers<void>();
		const ending = Promise.withResolvers<void>();
		const own: Turn = async (stream, { options }) => {
			stream.push({ type: "start", partial: text("") });
			streaming.resolve();
			await accepting.promise;
			options?.onDispatchRefusal?.(REFUSAL);
			accepted.resolve();
			await ending.promise;
			stream.fail(REFUSAL);
		};
		const h = startSession([answer, own, answer]);
		await explicit(h.s, FIRST);
		row.start(h.s);
		await streaming.promise;
		const setup = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const cleanup = SessionMaintenance.prototype.waitForMaintenanceCleanup;
		vi.spyOn(SessionMaintenance.prototype, "waitForMaintenanceCleanup").mockImplementationOnce(async function (
			this: SessionMaintenance,
			...args
		) {
			setup.resolve();
			await proceed.promise;
			return cleanup.apply(this, args);
		});

		const automatic = h.s.prompt(AUTOMATIC).catch(() => undefined);
		await setup.promise;
		accepting.resolve();
		await accepted.promise;
		const waiting = Promise.withResolvers<void>();
		const waitForIdle = h.agent.waitForIdle.bind(h.agent);
		vi.spyOn(h.agent, "waitForIdle").mockImplementation(() => {
			waiting.resolve();
			return waitForIdle();
		});
		proceed.resolve();
		await Promise.race([waiting.promise, automatic]);
		ending.resolve();
		await automatic;
		await h.s.waitForIdle();

		expectCarriesNone(h.provider.requests, [AUTOMATIC]);
		await explicit(h.s, NEXT);
		expect(occurrences(h.provider.requests.at(-1), AUTOMATIC)).toBe(1);
	});

	const OUTSIDE_A = "Hidden context an outside caller sent first";
	const OUTSIDE_B = "Hidden context an outside caller sent second";
	const INSIDE_HIDDEN = "Hidden context the session sent on its own";

	// Failure mode: one run of an outside caller's own input carries the session's own hidden context or held user text
	// with it.
	it("coalesces outside callers' own hidden input without inside or held input", async () => {
		const accepted = Promise.withResolvers<void>();
		const unwind = Promise.withResolvers<void>();
		const h = startSession([
			(stream, { options }) => {
				options?.onDispatchRefusal?.(REFUSAL);
				accepted.resolve();
				void unwind.promise.then(() => stream.fail(REFUSAL));
			},
			answer,
		]);
		const running = h.s.prompt(FIRST, PERSON);
		await accepted.promise;
		for (const value of [OUTSIDE_A, OUTSIDE_B]) {
			await h.s.sendCustomMessage(
				{ customType: "outside-hidden", content: value, display: false },
				{ origin: "outside", deliverAs: "nextTurn", triggerTurn: true },
			);
		}
		await h.s.sendCustomMessage(
			{ customType: "inside-hidden", content: INSIDE_HIDDEN, display: false },
			{ origin: "inside", deliverAs: "nextTurn", triggerTurn: true },
		);
		await h.s.sendUserMessage(HELD_USER_TEXT);
		unwind.resolve();
		await running;
		await h.s.waitForIdle();

		const own = h.provider.requests[1];
		expect([occurrences(own, OUTSIDE_A), occurrences(own, OUTSIDE_B)]).toEqual([1, 1]);
		expectCarriesNone(h.provider.requests, [HELD_USER_TEXT, INSIDE_HIDDEN]);
		await explicit(h.s, NEXT);
		expect(behind(h.provider.requests.at(-1), NEXT, [HELD_USER_TEXT, INSIDE_HIDDEN]).counts).toEqual([1, 1, 1]);
	});

	// Failure mode: the person's prompt is aborted at a setup await and releases what the refusal held, so a peer's run
	// sends it, or it is lost.
	it.each(["restore", "usage", "memory", "compaction", "key"] as const)(
		"releases nothing when an abort stops an explicit prompt at its %s setup await",
		async point => {
			const reached = Promise.withResolvers<void>();
			const proceed = Promise.withResolvers<void>();
			const h = startSession([refuse, answer]);
			await refusedRun(h);
			await holdInput(h.s);
			const pause = async () => {
				reached.resolve();
				await proceed.promise;
			};
			if (point === "restore") {
				const original = TurnRecovery.prototype.maybeRestoreRetryFallbackPrimary;
				vi.spyOn(TurnRecovery.prototype, "maybeRestoreRetryFallbackPrimary").mockImplementationOnce(async function (
					this: TurnRecovery,
					...args
				) {
					await pause();
					return original.apply(this, args);
				});
			} else if (point === "usage") {
				const original = TurnRecovery.prototype.maybeApplyUsageAwareFallback;
				vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementationOnce(async function (
					this: TurnRecovery,
					...args
				) {
					await pause();
					return original.apply(this, args);
				});
			} else if (point === "memory") {
				const original = SessionMemory.prototype.ensurePublishedMemory;
				vi.spyOn(SessionMemory.prototype, "ensurePublishedMemory").mockImplementationOnce(async function (
					this: SessionMemory,
					...args
				) {
					await pause();
					return original.apply(this, args);
				});
			} else if (point === "compaction") {
				const original = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
				vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(
					async function (this: SessionMaintenance, ...args) {
						await pause();
						return original.apply(this, args);
					},
				);
			} else {
				const original = h.modelRegistry.getApiKey.bind(h.modelRegistry);
				vi.spyOn(h.modelRegistry, "getApiKey").mockImplementationOnce(async (...args) => {
					await pause();
					return original(...args);
				});
			}

			const prompting = h.s.prompt(`Explicit prompt stopped at its ${point} await`, PERSON).catch(() => undefined);
			await reached.promise;
			const aborting = h.s.abort();
			proceed.resolve();
			await aborting;
			await prompting;

			expectCarriesNone(await peerRun(h, `peer-after-setup-${point}`), HELD);
			await explicit(h.s, NEXT);
			expect(behind(h.provider.requests.at(-1), NEXT, HELD).counts).toEqual([1, 1, 1, 1]);
		},
	);
});

describe("stop judges under a standing hold", () => {
	const OWN_RUN = "Request an extension relayed for an outside caller while the hold stands";
	const COMMAND_RUN = "Request a command the user ran sent while the hold stands";
	const PREDICTION = "Now fix the sibling call site too";
	const CONTINUE: preciseStopClassifier.PreciseStopVerdict = {
		shouldContinue: true,
		scores: {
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
		},
	};

	/**
	 * Answers a side request with `PREDICTION` as streamed text: a prediction turn reads its reply from the text deltas,
	 * not from the final message.
	 */
	const predict: Turn = stream => {
		const message = text(PREDICTION);
		stream.push({ type: "start", partial: message });
		stream.push({ type: "text_delta", contentIndex: 0, delta: PREDICTION, partial: message });
		stream.push({ type: "done", reason: "stop", message });
	};

	/** A refused run with input held behind it, precise mode on, and an own run that then stops. */
	async function ownRunStops(prepare?: (h: Harness) => void): Promise<{ h: Harness; from: number }> {
		vi.spyOn(unexpectedStopClassifier, "classifyUnexpectedStop").mockResolvedValue(false);
		const h = startSession([refuse, answer]);
		h.s.setPreciseModeState({ enabled: true });
		await refusedRun(h);
		await holdInput(h.s);
		prepare?.(h);
		const from = h.provider.requests.length;
		await h.s.sendUserMessage(OWN_RUN, PERSON);
		await h.s.waitForIdle();
		return { h, from };
	}

	/** Only the own run's request went out; the held input waits for the explicit request, which carries it once. */
	async function expectHeldUntilExplicit(h: Harness, from: number, own = OWN_RUN): Promise<void> {
		expect(h.provider.requests).toHaveLength(from + 1);
		expect(occurrences(h.provider.requests[from], own)).toBe(1);
		expectCarriesNone(h.provider.requests.slice(from), HELD);
		await explicit(h.s, NEXT);
		expect(behind(h.provider.requests.at(-1), NEXT, HELD).counts).toEqual([1, 1, 1, 1]);
	}

	/**
	 * A refused run with input held behind it, then a run a user command starts and awaits, which stops while the hold
	 * stands. Side requests are answered with `PREDICTION`.
	 */
	async function commandRunStops({
		precise = false,
		settings = {},
	}: { precise?: boolean; settings?: Record<string, unknown> } = {}): Promise<{
		h: Harness;
		from: number;
		predictions: Context[];
	}> {
		const provider = new Provider([refuse, answer]);
		const predictions: Context[] = [];
		const test = await createExtensionSession(
			pi => {
				pi.registerCommand("relay", {
					handler: async () => {
						await pi.sendUserMessage(COMMAND_RUN);
					},
				});
			},
			{
				tools: [probeTool],
				settings,
				agent: { streamFn: provider.stream, convertToLlm },
				config: {
					sideStreamFn: (model, context) => {
						predictions.push(context);
						const stream = new AssistantMessageEventStream();
						queueMicrotask(() => predict(stream, { model, context }));
						return stream;
					},
				},
			},
		);
		await initializeExtensions(test.session, { reportSendError: () => {}, reportRuntimeError: () => {} });
		const h: Harness = { ...test, s: test.session, provider };
		registerYieldKind(h.s, MCP_KIND);
		if (precise) h.s.setPreciseModeState({ enabled: true });
		await refusedRun(h);
		await holdInput(h.s);
		const from = h.provider.requests.length;
		await h.s.prompt("/relay", PERSON);
		await h.s.waitForIdle();
		return { h, from, predictions };
	}

	// Failure mode: an own run's stop starts precise mode's prediction turn, an automatic side call, while the hold
	// stands, so the model reads the conversation before the person's explicit request; or held input keeps precise
	// mode from judging the stop at all.
	it("refuses the prediction turn of an own run's stop", async () => {
		const judge = vi.spyOn(preciseStopClassifier, "classifyPreciseStop");
		const predictions: Promise<unknown>[] = [];
		const { h, from } = await ownRunStops(h => {
			const run = h.s.runEphemeralTurn.bind(h.s);
			vi.spyOn(h.s, "runEphemeralTurn").mockImplementation(args => {
				const prediction = run(args);
				predictions.push(prediction);
				return prediction;
			});
		});

		expect(predictions).toHaveLength(1);
		await expect(predictions[0]).rejects.toThrow("waits for an explicit request");
		expect(h.provider.sideRequests).toHaveLength(0);
		expect(judge).not.toHaveBeenCalled();
		await expectHeldUntilExplicit(h, from);
	});

	// Failure mode: an own run's text-only stop while the hold stands sends the smart unexpected-stop judge request, an
	// automatic side call, so a model reads the conversation before the person's explicit request.
	it("asks no unexpected-stop judge for an own run's stop", async () => {
		const judge = vi.spyOn(unexpectedStopClassifier, "classifyUnexpectedStop").mockResolvedValue(false);
		const h = startSession([refuse, answer], { settings: { "features.unexpectedStopDetection": "smart" } });
		await refusedRun(h);
		await holdInput(h.s);
		const from = h.provider.requests.length;

		await h.s.sendUserMessage(OWN_RUN, PERSON);
		await h.s.waitForIdle();

		expect(judge).not.toHaveBeenCalled();
		await expectHeldUntilExplicit(h, from);
	});

	// Failure mode: the judge of a run a command the user ran started is held although the command's authority admitted
	// its prediction turn; or the continuation the judge asks for starts before the person's explicit request, or the
	// hold refuses it and its reminder still rides with that request.
	it("judges the stop of a run a user command started, leaving no continuation or reminder", async () => {
		const judge = vi.spyOn(preciseStopClassifier, "classifyPreciseStop").mockResolvedValue(CONTINUE);
		const { h, from, predictions } = await commandRunStops({ precise: true });

		// The running command admits the prediction turn, so the stop reaches the judge.
		expect(predictions).toHaveLength(1);
		expect(judge).toHaveBeenCalledTimes(1);
		await expectHeldUntilExplicit(h, from, COMMAND_RUN);
		// The reminder quotes the prediction: the person's own request carries none for the continuation the hold
		// refused. That request resets precise mode's last prediction, so its stop is judged again, and the continuation
		// that follows once the hold has ended carries its own reminder.
		expect(h.provider.requests).toHaveLength(from + 3);
		const [personal, continued] = h.provider.requests.slice(from + 1);
		expect(occurrences(personal, PREDICTION)).toBe(0);
		expect(occurrences(continued, PREDICTION)).toBe(1);
	});

	// Failure mode: the hold refuses the retry an unexpected-stop judge asks for in a run a user command started, and
	// the retry's reminder stays in the context, so the person's next request nudges for a retry that never ran.
	it("leaves no retry reminder when the hold refuses the retry of a user command's run", async () => {
		const judge = vi.spyOn(unexpectedStopClassifier, "classifyUnexpectedStop").mockResolvedValue(true);
		const { h, from } = await commandRunStops({ settings: { "features.unexpectedStopDetection": "smart" } });

		expect(judge).toHaveBeenCalledTimes(1);
		expect(h.s.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		await expectHeldUntilExplicit(h, from, COMMAND_RUN);
	});
});

describe("auto-learn capture under a standing hold", () => {
	/** Opening of the capture prompt (`autolearn-nudge-autocontinue.md`). */
	const CAPTURE_MARKER = "Automated capture turn";
	const AUTOLEARN = { "autolearn.enabled": true, "autolearn.autoContinue": true, "autolearn.minToolCalls": 0 };
	const manageSkill: AgentTool = { ...probeTool, name: "manage_skill", label: "manage_skill" };

	/**
	 * The session's auto-learn capture wired as `createAgentSession` wires it, its model requests sent to `streamFn`.
	 * Returns the captures the controller starts, in order.
	 */
	function installAutolearn(h: Harness, streamFn: StreamFn = h.provider.side): Promise<void>[] {
		const runCapture = createAutoLearnCaptureRunner({
			sourceAgent: h.agent,
			settings: h.settings,
			captureTools: () => [manageSkill],
			createAgent: options => new Agent({ ...options, convertToLlm, streamFn }),
		});
		const captures: Promise<void>[] = [];
		new AutoLearnController({
			session: h.s,
			settings: h.settings,
			capture: content => {
				const capture = h.s.runAutolearnCapture((signal, hold) => runCapture(content, signal, hold));
				captures.push(capture);
				return capture;
			},
		});
		return captures;
	}

	// Failure mode: the capture a refused run's stop starts replays the conversation to the model before the person's
	// explicit request.
	it("sends no capture request after a refused run until the person's next request", async () => {
		const h = startSession([refuse, answer], { settings: AUTOLEARN });
		const captures = installAutolearn(h);

		await refusedRun(h);
		await h.s.waitForRunEnd();
		expect(captures).toHaveLength(1);
		await captures[0];
		expect(h.provider.sideRequests).toHaveLength(0);

		await explicit(h.s, NEXT);
		await h.s.waitForRunEnd();
		expect(captures).toHaveLength(2);
		await captures[1];
		expect(h.provider.sideRequests).toHaveLength(1);
	});

	// Failure mode: the hold check also stops the capture of a run no refusal touched, so auto-learn never captures.
	it("sends the capture of an ordinary run's stop over its conversation", async () => {
		const h = startSession([answer], { settings: AUTOLEARN });
		const captures = installAutolearn(h);

		await explicit(h.s, FIRST);
		await h.s.waitForRunEnd();
		await captures[0];

		expect(h.provider.sideRequests).toHaveLength(1);
		expect(behind(h.provider.sideRequests[0], FIRST, [CAPTURE_MARKER])).toEqual({ counts: [1, 1], behind: true });
	});

	// Failure mode: a capture still running when the person's next request is refused sends its next model request,
	// so the model reads the conversation again before the person's explicit request.
	it("stops a running capture at its next model request once a refusal holds", async () => {
		const reached = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const requests: Context[] = [];
		const capture: StreamFn = (model, context) => {
			requests.push(context);
			const stream = new AssistantMessageEventStream();
			if (requests.length === 1) {
				reached.resolve();
				void proceed.promise.then(() => finishWithToolCall(stream));
			} else {
				queueMicrotask(() => answer(stream, { model, context }));
			}
			return stream;
		};
		const h = startSession([answer, refuse, answer], { settings: AUTOLEARN });
		const captures = installAutolearn(h, capture);

		await explicit(h.s, FIRST);
		await reached.promise;
		await explicit(h.s, NEXT);
		expect(h.s.getLastAssistantMessage()).toMatchObject({ stopReason: "error", errorDispatchRefused: true });
		proceed.resolve();
		await captures[0];

		expect(requests).toHaveLength(1);
	});
});

describe("session titles under a standing hold", () => {
	useTitlingEnabled();
	const TITLE = "Stabilize park tests";
	const TITLED = { modelRoles: { tiny: "anthropic/claude-sonnet-4-5" }, "title.icons": "boring" };
	const PLAN = [{ name: "Park", tasks: [{ content: "Stabilize park test timing", status: "pending" }] }];
	const todo: AgentTool = {
		...probeTool,
		name: "todo",
		label: "todo",
		execute: async () => ({ content: [{ type: "text", text: "Planned" }], details: { op: "init", phases: PLAN } }),
	};

	/** Answers in a text block, whose start names a session that has no name yet. */
	const spoken: Turn = stream => {
		const message = text("ok");
		stream.push({ type: "start", partial: message });
		stream.push({ type: "text_start", contentIndex: 0, partial: message });
		stream.push({ type: "text_end", contentIndex: 0, content: "ok", partial: message });
		stream.push({ type: "done", reason: "stop", message });
	};

	/** Starts a plan with `todo`, a replan that retitles the session, then answers once the call has its result. */
	const replans: Turn = (stream, call) => {
		if (call.context.messages.at(-1)?.role === "toolResult") return answer(stream, call);
		const toolCall: ToolCall = { type: "toolCall", id: `todo-${Date.now()}`, name: "todo", arguments: {} };
		const message = reply([toolCall], "toolUse");
		stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
		stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
		stream.push({ type: "done", reason: "toolUse", message });
	};

	/** The title requests the session starts, fork side turns and title-model calls, each settled once it ends. */
	function titleRequests(h: Harness): Promise<unknown>[] {
		const requests: Promise<unknown>[] = [];
		const fork = h.s.runEphemeralTurn.bind(h.s);
		vi.spyOn(h.s, "runEphemeralTurn").mockImplementation(args => {
			const request = fork(args);
			requests.push(request.catch(() => undefined));
			return request;
		});
		const generate = h.s.generateTitle.bind(h.s);
		vi.spyOn(h.s, "generateTitle").mockImplementation((...args) => {
			const request = generate(...args);
			requests.push(request);
			return request;
		});
		return requests;
	}

	// Failure mode: a peer's reply under the hold starts the title fork, a side turn that reads the conversation before
	// the person's explicit request; or the dropped title counts as tried, and the session stays unnamed.
	it("names the session from no reply while the hold stands, and from the reply to the person's next request", async () => {
		const h = startSession([refuse, spoken], { settings: TITLED, config: { autoTitle: true } });
		const titleModel = stubTitleModel(`<title>${TITLE}</title>`);
		const requests = titleRequests(h);

		await refusedRun(h);
		await peerRun(h, "peer-before-title");
		await Promise.all(requests);
		expect({ forks: h.provider.sideRequests.length, titleModel: titleModel.length }).toEqual({
			forks: 0,
			titleModel: 0,
		});

		const named = nextTitle(h.s);
		await explicit(h.s, NEXT);
		await named;
		expect(h.s.sessionName).toBe(TITLE);
	});

	// Failure mode: a todo replan in a peer's run under the hold retitles the session, a title request that reads the
	// conversation before the person's explicit request.
	it("retitles the session on no replan while the hold stands, and on the replan of the person's next request", async () => {
		const h = startSession([answer, refuse, replans], {
			settings: TITLED,
			tools: [todo],
			config: { autoTitle: true },
		});
		await h.s.sessionManager.setSessionName("Earlier title", "auto");
		const titleModel = stubTitleModel(`<title>${TITLE}</title>`);
		const requests = titleRequests(h);
		await explicit(h.s, EARLIER);

		await refusedRun(h);
		await peerRun(h, "peer-replan");
		await Promise.all(requests);
		expect({ titleModel: titleModel.length, name: h.s.sessionName }).toEqual({
			titleModel: 0,
			name: "Earlier title",
		});

		const renamed = nextTitle(h.s);
		await explicit(h.s, NEXT);
		await renamed;
		expect(h.s.sessionName).toBe(TITLE);
	});

	// Failure mode: the hold check also stops the title of a run no refusal touched, so the session is never named.
	it("names the session from the reply to an ordinary run", async () => {
		const h = startSession([spoken], { settings: TITLED, config: { autoTitle: true } });
		stubTitleModel(`<title>${TITLE}</title>`);

		const named = nextTitle(h.s);
		await explicit(h.s, FIRST);
		await named;

		expect({ name: h.s.sessionName, forks: h.provider.sideRequests.length }).toEqual({ name: TITLE, forks: 1 });
	});

	// Failure mode: the hold also stops the title the person asks for with /rename after a refused run; or a rename
	// nobody asked for still asks the title model.
	it("asks the title model for the person's /rename while the hold stands, and for no unflagged rename", async () => {
		const h = startSession([answer, refuse], { settings: TITLED });
		const titleModel = stubTitleModel(`<title>${TITLE}</title>`);
		await explicit(h.s, EARLIER);
		await refusedRun(h);

		expect(await h.s.renameTitle()).toBeNull();
		expect(titleModel).toHaveLength(0);
		expect(await h.s.renameTitle(undefined, undefined, "outside")).toBe(TITLE);
		expect(titleModel).toHaveLength(1);
	});
});

describe("subagent completion probes under a standing hold", () => {
	const ESTIMATE = '{"pct": 40, "stage": "Reading the park tests"}';

	/** A side stream that records each request and answers it with `ESTIMATE` as streamed text. */
	function estimating(requests: Context[]): StreamFn {
		return (_model, context) => {
			requests.push(context);
			const stream = new AssistantMessageEventStream();
			const message = text(ESTIMATE);
			queueMicrotask(() => {
				stream.push({ type: "start", partial: message });
				stream.push({ type: "text_start", contentIndex: 0, partial: message });
				stream.push({ type: "text_delta", contentIndex: 0, delta: ESTIMATE, partial: message });
				stream.push({ type: "text_end", contentIndex: 0, content: ESTIMATE, partial: message });
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		};
	}

	/**
	 * Starts the run monitor's probe on `h.s` and runs its first tick now, not after its two-minute delay. Returns the
	 * estimates it reported, which the subagent's row shows, and how many probe turns it started.
	 */
	async function probeOnce(h: Harness): Promise<{ estimates: CompletionEstimate[]; turns: number }> {
		const estimates: CompletionEstimate[] = [];
		let turns = 0;
		const turn = h.s.runEphemeralTurn.bind(h.s);
		vi.spyOn(h.s, "runEphemeralTurn").mockImplementation(args => {
			turns++;
			return turn(args);
		});
		let tick: (() => Promise<void>) | undefined;
		const timer = vi.spyOn(globalThis, "setTimeout").mockImplementationOnce(((handler: () => Promise<void>) => {
			tick = handler;
			return { unref: () => {} };
		}) as unknown as typeof setTimeout);
		const controller = new AbortController();
		startCompletionProbe({
			session: () => h.s,
			signal: controller.signal,
			onEstimate: estimate => estimates.push(estimate),
		});
		timer.mockRestore();
		await tick?.();
		controller.abort();
		return { estimates, turns };
	}

	// Failure mode: while a refused subagent's hold stands, its progress probe asks the model how far the run got, a
	// side turn over the conversation before the person's explicit request.
	it("sends no completion probe while a refused subagent's hold stands, and reports no estimate", async () => {
		const requests: Context[] = [];
		const streaming = Promise.withResolvers<void>();
		const h = startSession([refuse, streamUntilAborted(streaming)], {
			config: { sideStreamFn: estimating(requests) },
		});
		await refusedRun(h);
		void h.s.deliverIrcMessage(peerMessage("peer-while-probed"));
		await streaming.promise;

		const { estimates, turns } = await probeOnce(h);

		expect({ turns, probes: requests.length, estimates }).toEqual({ turns: 1, probes: 0, estimates: [] });
		await h.s.abort();
		await h.s.waitForIdle();
	});

	// Failure mode: the hold check also stops the probe of a subagent run no refusal touched, so its row never shows
	// how far it got.
	it("estimates the completion of an ordinary subagent run", async () => {
		const requests: Context[] = [];
		const streaming = Promise.withResolvers<void>();
		const h = startSession([streamUntilAborted(streaming)], { config: { sideStreamFn: estimating(requests) } });
		const running = h.s.prompt(FIRST, PERSON);
		await streaming.promise;

		const { estimates } = await probeOnce(h);

		expect({ probes: requests.length, estimates }).toEqual({
			probes: 1,
			estimates: [{ percent: 40, stage: "Reading the park tests" }],
		});
		await h.s.abort();
		await running;
	});
});

describe("request settlement and provider history", () => {
	/** Pauses the next fallback restoration, a scheduled continue's first await, until `release()`. */
	function gateContinueSetup() {
		const reached = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const settled = Promise.withResolvers<void>();
		const original = TurnRecovery.prototype.maybeRestoreRetryFallbackPrimary;
		vi.spyOn(TurnRecovery.prototype, "maybeRestoreRetryFallbackPrimary").mockImplementationOnce(async function (
			this: TurnRecovery,
			...args
		) {
			reached.resolve();
			// The real restore ends on the setup's abort, so a parked one must too.
			const [signal] = args;
			const aborted = Promise.withResolvers<void>();
			signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			await Promise.race([proceed.promise, aborted.promise]);
			try {
				return await original.apply(this, args);
			} finally {
				settled.resolve();
			}
		});
		return { reached: reached.promise, release: () => proceed.resolve(), settled: settled.promise };
	}

	const BETWEEN_REPORTS = "Follow-up the person typed between two reports of one refusal";

	// Failure mode: a provider that reports one refusal twice has it counted twice, so the follow-up the person entered
	// between the reports can no longer carry what the refused request held, or carries it twice.
	it("settles a request whose refusal the provider reports twice as one refusal", async () => {
		const reported = Promise.withResolvers<void>();
		const again = Promise.withResolvers<void>();
		const refusedTwice: Turn = async (stream, { options }) => {
			options?.onDispatchRefusal?.(REFUSAL);
			reported.resolve();
			await again.promise;
			options?.onDispatchRefusal?.(REFUSAL);
			stream.fail(REFUSAL);
		};
		const h = startSession([refuse, refusedTwice, answer]);
		await refusedRun(h);
		await holdInput(h.s, false);

		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await reported.promise;
		await h.s.followUp(BETWEEN_REPORTS, undefined, PERSON);
		again.resolve();
		await h.s.waitForIdle();

		const take = firstCarrying(h, BETWEEN_REPORTS);
		expect(behind(take, BETWEEN_REPORTS, [HELD_USER_TEXT, MCP_MARKER])).toEqual({ counts: [1, 1, 1], behind: true });
		expect(occurrences(take, EXPLICIT)).toBe(1);
	});

	const EXPLICIT_SIDE = "Side question the person asked";

	// Failure mode: the person's follow-up, recorded with the request a refusal ended before the provider started it,
	// stays in provider history, so the next model call of any kind sends it without an explicit request; or the
	// refusal also drops the untouched earlier record or the notice derived from it.
	it.each<{ name: string; next: (h: Harness) => Promise<Context | undefined> }>([
		{ name: "a peer's request", next: async h => (await peerRun(h, "peer-after-withdrawn-batch"))[0] },
		{
			name: "an explicit side call",
			next: async h => {
				await h.s.runEphemeralTurn({ promptText: EXPLICIT_SIDE, tools: false, origin: "outside" });
				return h.provider.sideRequests.at(-1);
			},
		},
	])("withdraws a refused follow-up from provider history before $name and keeps the earlier record", async row => {
		const h = startSession([answer, refuse, answer]);
		await explicit(h.s, `${EARLIER}, ultrathink`);
		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await h.s.waitForIdle();

		const next = await row.next(h);

		expect({
			earlier: occurrences(next, EARLIER),
			notice: occurrences(next, ULTRATHINK_TEXT),
			refused: occurrences(next, EXPLICIT),
		}).toEqual({ earlier: 1, notice: 1, refused: 0 });
		await explicit(h.s, NEXT);
		expect(behind(h.provider.requests.at(-1), NEXT, [EXPLICIT])).toEqual({ counts: [1, 1], behind: true });
	});

	/** The saved branch shows `value` once, and the next message after it is the refused reply. */
	function expectShownOnceBeforeRefusedReply(s: AgentSession, value: string): void {
		const branch = s.sessionManager.getBranch();
		expect(branch.filter(entry => JSON.stringify(entry).includes(value))).toHaveLength(1);
		const at = branch.findIndex(entry => JSON.stringify(entry).includes(value));
		expect(branch.slice(at + 1).find(entry => entry.type === "message")).toMatchObject({
			message: { role: "assistant", errorDispatchRefused: true },
		});
	}

	// Failure mode: the person's refused prompt stays in the provider history, so a peer's run sends it without the
	// person; or it drops out of the transcript the person sees; or their next request sends it twice or not at all.
	it("keeps a refused prompt in the transcript but out of provider history until the person's next request", async () => {
		const h = startSession([refuse, answer]);
		await refusedRun(h);

		expectCarriesNone(await peerRun(h, "peer-after-refused-prompt"), [FIRST]);
		await explicit(h.s, NEXT);

		expect(occurrences(h.provider.requests.at(-1), FIRST)).toBe(1);
		expectShownOnceBeforeRefusedReply(h.s, FIRST);
	});

	// Failure mode: the session's own prompt, refused while no hold stood, stays in the provider history, so a peer's
	// run sends it; or it drops out of the transcript; or the person's next request sends it twice or not at all.
	it("keeps a refused automatic prompt out of provider history until the person's next request", async () => {
		const h = startSession([refuse, answer]);
		await h.s.prompt(AUTOMATIC).catch(() => undefined);
		await h.s.waitForIdle();
		expect(h.provider.requests).toHaveLength(1);

		expectCarriesNone(await peerRun(h, "peer-after-refused-automatic-prompt"), [AUTOMATIC]);
		await explicit(h.s, NEXT);

		expect(occurrences(h.provider.requests.at(-1), AUTOMATIC)).toBe(1);
		expectShownOnceBeforeRefusedReply(h.s, AUTOMATIC);
	});

	const AGENT_PROMPT = "Prompt sent through the agent past the session's checks";

	// Failure mode: a prompt sent straight through the agent while a hold stands reaches the provider, or a peer's run
	// sends it later, or the person's next request leaves it out or sends it twice.
	it("holds a prompt sent straight through the agent until the person's next request carries it once", async () => {
		const h = startSession([refuse, answer]);
		await refusedRun(h);
		const from = h.provider.requests.length;

		await h.agent.prompt({ role: "user", content: AGENT_PROMPT, timestamp: Date.now() }).catch(() => undefined);
		await h.s.waitForIdle();
		expect(h.provider.requests).toHaveLength(from);

		expectCarriesNone(await peerRun(h, "peer-after-agent-prompt"), [AGENT_PROMPT]);
		await explicit(h.s, NEXT);
		expect(occurrences(h.provider.requests.at(-1), AGENT_PROMPT)).toBe(1);
	});

	// Failure mode: a background job's result reaches a request that is refused, and stays in the provider history, so
	// a peer's run sends it again; or the person's next request leaves it out or sends it twice.
	it.each<{
		name: string;
		turns: (streaming: PromiseWithResolvers<void>, proceed: Promise<void>) => Turn[];
		deliver: (
			h: Harness,
			streaming: PromiseWithResolvers<void>,
			proceed: PromiseWithResolvers<void>,
		) => Promise<void>;
	}>([
		{
			name: "its own wake",
			turns: () => [refuse, answer],
			deliver: async h => {
				void h.s.yieldQueue.enqueueWithReceipt(JOB_KIND, JOB_RESULT).catch(() => undefined);
				await h.s.waitForIdle();
			},
		},
		{
			name: "a streaming peer run's next step",
			turns: (streaming, proceed) => [streamThen(streaming, proceed, finishWithToolCall), refuse, answer],
			deliver: async (h, streaming, proceed) => {
				const peering = h.s.deliverIrcMessage(peerMessage("peer-streaming-before-job"));
				await streaming.promise;
				void h.s.yieldQueue.enqueueWithReceipt(JOB_KIND, JOB_RESULT).catch(() => undefined);
				proceed.resolve();
				await peering;
				await h.s.waitForIdle();
			},
		},
	])("keeps a job result a refused request took out of provider history when $name took it", async row => {
		const streaming = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const h = startSession(row.turns(streaming, proceed.promise));
		registerYieldKind(h.s, JOB_KIND, true);

		await row.deliver(h, streaming, proceed);
		expect(h.s.getLastAssistantMessage()).toMatchObject({ errorDispatchRefused: true });
		expect(requestsCarrying(h.provider.requests, JOB_RESULT)).toBe(1);

		expectCarriesNone(await peerRun(h, "peer-after-refused-job-result"), [JOB_RESULT]);
		await explicit(h.s, NEXT);
		expect(occurrences(h.provider.requests.at(-1), JOB_RESULT)).toBe(1);
	});

	const BACKGROUND_NOTE = "Background notice queued without a delivery receipt";

	// Failure mode: an IRC wake takes a background notice queued without a receipt and then loses its race for the
	// agent, and the notice is dropped for good, or later goes out twice.
	it("sends a receiptless background notice once after the wake that took it loses its race for the agent", async () => {
		const h = startSession([answer]);
		h.s.yieldQueue.enqueue(MCP_KIND, BACKGROUND_NOTE);
		vi.spyOn(h.agent, "prompt").mockImplementationOnce(async () => {
			throw new AgentBusyError();
		});

		await h.s.deliverIrcMessage(peerMessage("peer-losing-the-race"));
		await h.s.waitForIdle();

		expect(requestsCarrying(h.provider.requests, BACKGROUND_NOTE)).toBe(1);
		expect(JSON.stringify(h.s.messages).split(BACKGROUND_NOTE).length - 1).toBe(1);
	});

	// Failure mode: the idle flush loses its race for the agent, and a background notice queued without a receipt is
	// dropped for good or sent twice; or one queued with a receipt is sent anyway instead of failing back to its sender.
	it.each([
		{ name: "without a receipt", receipt: false, sent: 1 },
		{ name: "with a receipt", receipt: true, sent: 0 },
	])("settles a background notice queued $name once the idle flush loses its race for the agent", async row => {
		const h = startSession([answer]);
		const lost = Promise.withResolvers<void>();
		vi.spyOn(h.agent, "prompt").mockImplementationOnce(async () => {
			lost.resolve();
			throw new AgentBusyError();
		});
		const receipt = row.receipt
			? h.s.yieldQueue.enqueueWithReceipt(MCP_KIND, BACKGROUND_NOTE).then(
					() => "delivered",
					(error: unknown) => error,
				)
			: undefined;
		if (!row.receipt) h.s.yieldQueue.enqueue(MCP_KIND, BACKGROUND_NOTE);
		await lost.promise;
		await h.s.waitForIdle();
		await peerRun(h, "peer-after-the-lost-idle-flush");

		expect(h.provider.requests.filter(request => newInput(request).includes(BACKGROUND_NOTE))).toHaveLength(row.sent);
		expect(JSON.stringify(h.s.messages).split(BACKGROUND_NOTE).length - 1).toBe(row.sent);
		if (receipt) expect(await receipt).toBeInstanceOf(AgentBusyError);
	});

	const JOB_NOTICE_KIND = "hold-job-notice";
	const JOB_NOTICE = "Notice a background job queued without a receipt while the hold stood";

	// Failure mode: while a refusal's hold stands, the idle flush's turn for a background job's notice fails to start for
	// another reason than a busy agent, and the notice, queued without a receipt, is dropped for good; or the input the
	// refusal holds is recorded with it, so later requests carry it ahead of the person's next request or twice.
	it("records a job's receiptless notice once and keeps held input held when the idle flush's turn fails to start", async () => {
		const h = startSession([refuse, answer]);
		registerYieldKind(h.s, JOB_NOTICE_KIND, true);
		await refusedRun(h);
		h.s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		const failed = Promise.withResolvers<void>();
		vi.spyOn(h.agent, "prompt").mockImplementationOnce(async () => {
			failed.resolve();
			throw new Error("No model configured");
		});

		h.s.yieldQueue.enqueue(JOB_NOTICE_KIND, JOB_NOTICE);
		await failed.promise;
		await h.s.waitForIdle();

		expect(JSON.stringify(h.s.messages).split(JOB_NOTICE).length - 1).toBe(1);
		expectOutOfTranscript(h.s, [MCP_MARKER]);
		await explicit(h.s, NEXT);
		const next = h.provider.requests.at(-1);
		expect(behind(next, NEXT, [MCP_MARKER])).toEqual({ counts: [1, 1], behind: true });
		expect(occurrences(next, JOB_NOTICE)).toBe(1);
	});

	const ASIDE_NOTE = "Notice an MCP server queued while the run worked";

	// Failure mode: a refusal accepted between the run's aside drain and its next request drops the asides that drain
	// took and never built, so the peer's message and the background notice are lost, or later sent twice.
	it("puts back the asides a refused run drained but never built, each sent once later", async () => {
		let refuseRun: ((error: unknown) => void) | undefined;
		const setProvider = Agent.prototype.setAsideMessageProvider;
		vi.spyOn(Agent.prototype, "setAsideMessageProvider").mockImplementation(function (this: Agent, provider) {
			setProvider.call(
				this,
				provider &&
					(async boundary => {
						const asides = await provider(boundary);
						if (boundary === "work") refuseRun?.(REFUSAL);
						return asides;
					}),
			);
		});
		const streaming = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const h = startSession([streamThen(streaming, proceed.promise, finishWithToolCall), answer]);
		// The run's own refusal callback, which a refusal accepted between its aside drain and their build goes through.
		h.agent.addBeforeModelCallHook((_signal, _context, onRefusal) => {
			refuseRun ??= onRefusal;
		});
		const running = h.s.prompt(FIRST, PERSON).catch(() => undefined);
		await streaming.promise;
		await h.s.deliverIrcMessage(peerMessage("peer-aside-during-work"));
		h.s.yieldQueue.enqueue(MCP_KIND, ASIDE_NOTE);
		proceed.resolve();
		await running;
		await h.s.waitForIdle();
		await explicit(h.s, NEXT);

		const later = h.provider.requests.slice(1);
		expect(
			[PEER_MESSAGE, ASIDE_NOTE].map(value => later.filter(request => newInput(request).includes(value)).length),
		).toEqual([1, 1]);
		expect(
			[PEER_MESSAGE, ASIDE_NOTE].map(
				value => h.s.messages.filter(message => JSON.stringify(message).includes(value)).length,
			),
		).toEqual([1, 1]);
	});

	const IDLE_ASIDE = "Aside an extension sent while the refused session sat idle";

	// Failure mode: the person's prompt folds an aside sent without authority under a refusal into the transcript at its
	// setup, so after that prompt's own refusal a peer's run or a side call sends the aside; or the person's next
	// request leaves it out or sends it twice.
	it("holds an idle aside a refused prompt's setup folds in until the person's next request carries it", async () => {
		let nextRefused = false;
		const refusesNext: Turn = (stream, call) => {
			if (nextRefused || !newInput(call.context).includes(NEXT)) return answer(stream, call);
			nextRefused = true;
			refuse(stream, call);
		};
		const h = startSession([refuse, refusesNext]);
		await refusedRun(h);
		await h.s.sendUserMessage(IDLE_ASIDE, { deliverAs: "aside" });
		await explicit(h.s, NEXT);
		expect(nextRefused).toBe(true);
		const from = h.provider.requests.length;

		await peerRun(h, "peer-after-idle-aside");
		await h.s.runEphemeralTurn({ promptText: SIDE_QUESTION, tools: false }).catch(() => undefined);
		await h.s.waitForIdle();

		expectCarriesNone([...h.provider.requests.slice(from), ...h.provider.sideRequests], [IDLE_ASIDE]);
		await explicit(h.s, EXPLICIT);
		expect(occurrences(h.provider.requests.at(-1), IDLE_ASIDE)).toBe(1);
	});

	const ADVISOR_CARD = "Concern an advisor queued after the refusal";

	// Failure mode: a user interrupt records a queued advisor card without authority under a refusal into provider
	// history, so a peer's run sends it; or the person's next request leaves it out or sends it twice.
	it("keeps an advisor card a user interrupt records under a hold out of provider history until the next request", async () => {
		const h = startSession([refuse, answer]);
		await refusedRun(h);
		h.agent.followUp({
			role: "custom",
			customType: "advisor",
			content: ADVISOR_CARD,
			display: true,
			attribution: "agent",
			timestamp: Date.now(),
		});
		await h.s.abort({ reason: USER_INTERRUPT_LABEL });
		await h.s.waitForIdle();
		expect(JSON.stringify(h.s.messages).split(ADVISOR_CARD).length - 1).toBe(1);
		const from = h.provider.requests.length;

		await peerRun(h, "peer-after-advisor-card");
		await h.s.runEphemeralTurn({ promptText: SIDE_QUESTION, tools: false }).catch(() => undefined);
		await h.s.waitForIdle();

		expectCarriesNone([...h.provider.requests.slice(from), ...h.provider.sideRequests], [ADVISOR_CARD]);
		await explicit(h.s, NEXT);
		expect(occurrences(h.provider.requests.at(-1), ADVISOR_CARD)).toBe(1);
	});

	const USER_WAKE = "Message the person wrote that an extension sent to wake the session";

	// Failure mode: a user-authored wake whose own preparation the provider refuses is recorded as sent, so a peer's run
	// or a side call sends it; or the person's next request leaves it out or sends it twice.
	it("holds a user-authored wake refused in its own preparation until the person's next request carries it", async () => {
		const h = startSession([answer]);
		vi.spyOn(SessionMemory.prototype, "ensurePublishedMemory").mockImplementationOnce(
			async (_signal, _prompt, onRefusal) => {
				onRefusal?.(REFUSAL);
				throw REFUSAL;
			},
		);
		await h.s
			.sendCustomMessage(
				{ customType: "user-wake", content: USER_WAKE, display: true, attribution: "user" },
				{ triggerTurn: true },
			)
			.catch(() => undefined);
		await h.s.waitForIdle();
		expect(h.provider.requests).toHaveLength(0);

		expectCarriesNone(await peerRun(h, "peer-after-refused-wake"), [USER_WAKE]);
		await h.s.runEphemeralTurn({ promptText: SIDE_QUESTION, tools: false }).catch(() => undefined);
		await h.s.waitForIdle();
		expectCarriesNone(h.provider.sideRequests, [USER_WAKE]);
		await explicit(h.s, NEXT);
		expect(occurrences(h.provider.requests.at(-1), USER_WAKE)).toBe(1);
	});

	// Failure mode: the session's title is generated from context that includes the person's refused prompt, so the
	// title names work the provider never accepted.
	it("leaves a refused prompt out of the context a title is generated from", async () => {
		const h = startSession([answer, refuse, answer]);
		await explicit(h.s, EARLIER);
		await refusedRun(h);
		const generate = vi.spyOn(h.s, "generateTitle").mockResolvedValue("Earlier work");

		await h.s.renameTitle();

		const context = String(generate.mock.calls[0]?.[0]);
		expect({ earlier: context.includes(EARLIER), refused: context.includes(FIRST) }).toEqual({
			earlier: true,
			refused: false,
		});
	});

	// Failure mode: the person removes their refused follow-up from the queue, and it comes back: a later request, or the
	// transcript, still holds the input the person took back.
	it("keeps a refused follow-up the person removed out of every later request and the transcript", async () => {
		const h = startSession([answer, refuse, answer]);
		await explicit(h.s, EARLIER);
		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await h.s.waitForIdle();
		const from = h.provider.requests.length;

		expect(h.s.removeQueuedMessage(EXPLICIT, "followUp")).toBe(true);
		await peerRun(h, "peer-after-removed-follow-up");
		await explicit(h.s, NEXT);

		expectCarriesNone(h.provider.requests.slice(from), [EXPLICIT]);
		expect(JSON.stringify(h.s.messages).includes(EXPLICIT)).toBe(false);
	});

	const AFTER_HOLD = "User text an extension sent once the hold ended";

	// Failure mode: the held input the person's next request would carry is withdrawn while that request claims the
	// agent; the request goes out and is accepted, but the hold still stands, so later automatic input never goes out,
	// or the withdrawn input is sent anyway.
	it("ends the hold at the person's next request when the held input it would carry is withdrawn during its claim", async () => {
		const h = startSession([answer, refuse, answer]);
		await explicit(h.s, EARLIER);
		await refusedRun(h);
		await h.s.sendUserMessage(HELD_USER_TEXT);
		await h.s.waitForIdle();
		let withdrawn = false;
		h.agent.addBeforeQueuedMessageDequeueHook(async () => {
			if (withdrawn) return;
			withdrawn =
				h.s.removeQueuedMessage(HELD_USER_TEXT, "followUp") || h.s.removeQueuedMessage(HELD_USER_TEXT, "steering");
		});
		const from = h.provider.requests.length;
		await explicit(h.s, NEXT);

		expect({ withdrawn, carried: requestsCarrying(h.provider.requests.slice(from), HELD_USER_TEXT) }).toEqual({
			withdrawn: true,
			carried: 0,
		});
		const after = h.provider.requests.length;
		await h.s.sendUserMessage(AFTER_HOLD);
		await h.s.waitForIdle();
		expect(requestsCarrying(h.provider.requests.slice(after), AFTER_HOLD)).toBe(1);
	});

	// Failure mode: a retry whose claim ends without a request keeps its authority, so the next run of the session's own
	// input sends what the refusal held.
	it.each<{ name: string; spend: (h: Harness) => Promise<void> }>([
		{
			name: "an abort stops it before its run writes a request",
			spend: async h => {
				const setup = gateContinueSetup();
				expect(await h.s.retry()).toBe(true);
				await setup.reached;
				const aborting = h.s.abort();
				setup.release();
				await aborting;
			},
		},
		{
			name: "a before-model stop gate ends its run",
			spend: async h => {
				const disarm = h.agent.addBeforeModelCall(() => ({ stop: true, reason: "no request" }));
				expect(await h.s.retry()).toBe(true);
				await h.s.waitForIdle();
				disarm();
			},
		},
	])("spends a retry when $name", async row => {
		const h = startSession([refuse, answer]);
		await refusedRun(h);
		await holdInput(h.s, false);
		const from = h.provider.requests.length;

		await row.spend(h);
		await h.s.waitForIdle();
		expect(h.provider.requests).toHaveLength(from);
		await h.s.sendUserMessage(OWN_FOLLOW_UP, { origin: "outside", deliverAs: "followUp" });
		await h.s.waitForIdle();

		const own = h.provider.requests.slice(from);
		expect(requestsCarrying(own, OWN_FOLLOW_UP)).toBeGreaterThan(0);
		expectCarriesNone(own, [HELD_USER_TEXT, MCP_MARKER]);
		await explicit(h.s, NEXT);
		expect(behind(h.provider.requests.at(-1), NEXT, [HELD_USER_TEXT, MCP_MARKER]).counts).toEqual([1, 1, 1]);
	});

	// Failure mode: a disposed session sends what was admitted before the disposal (a pending retry, the held input, a
	// queued follow-up or the old history), or runs the person's new prompt on a session that keeps nothing instead of
	// handing it back.
	it("refuses a prompt after dispose and sends nothing admitted before the disposal", async () => {
		const h = startSession([refuse, answer]);
		await refusedRun(h);
		await holdInput(h.s, false);
		const setup = gateContinueSetup();
		expect(await h.s.retry()).toBe(true);
		await setup.reached;
		await h.s.followUp(EXPLICIT, undefined, PERSON);
		const from = h.provider.requests.length;
		const dropped: string[] = [];
		h.s.setPromptDropped(prompt => dropped.push(prompt.text));

		await h.s.dispose();
		setup.release();
		await setup.settled;
		await originalSchedulerWait(0);
		await h.agent.waitForIdle();
		await h.s.prompt(NEXT, PERSON).catch(() => undefined);
		await h.s.waitForIdle();

		expect({ sent: h.provider.requests.length - from, dropped }).toEqual({ sent: 0, dropped: [NEXT] });
	});

	// Failure mode: a prompt the person sent before dispose, parked in its setup past its agent-start commit, resumes
	// after dispose: it starts a run on the disposed session and takes the input the refusal held into it, so that
	// input leaves its hold for a run that never sends it, and the host is never handed the prompt back.
	it("ends a prompt dispose lands on at its pre-prompt compaction as an abort ends it", async () => {
		const PROMPT = "Request the person typed before the session was disposed";
		const markersIn = (value: unknown): string[] => {
			const sent = JSON.stringify(value);
			return [PROMPT, ...HELD].filter(marker => sent.includes(marker));
		};
		const h = startSession([refuse, answer]);
		// Registered before the refusal installs the session's gate, so it runs first and sees every model call the
		// gate then stops, with the context that call would send.
		const modelCalls: string[][] = [];
		h.agent.addBeforeModelCall(context => {
			modelCalls.push(markersIn(context.messages));
			return undefined;
		});
		await refusedRun(h);
		await holdInput(h.s);
		await h.s.waitForIdle();
		const dropped: string[] = [];
		h.s.setPromptDropped(prompt => dropped.push(prompt.text));

		const reached = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const compact = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
		vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(async function (
			this: SessionMaintenance,
			...args
		) {
			reached.resolve();
			await proceed.promise;
			return compact.apply(this, args);
		});
		const settled = h.s.prompt(PROMPT, PERSON);
		await reached.promise;
		const requestsBeforeDispose = h.provider.requests.length;
		const modelCallsBeforeDispose = modelCalls.length;

		await h.s.dispose();
		const runEvents: AgentEvent[] = [];
		const unsubscribe = h.agent.subscribe(event => runEvents.push(event));
		proceed.resolve();
		await settled;
		await h.agent.waitForIdle();
		unsubscribe();

		expect({
			requestsAfterDispose: h.provider.requests.slice(requestsBeforeDispose).map(markersIn),
			runStarts: runEvents.filter(event => event.type === "agent_start").length,
			heldInModelCallsAfterDispose: modelCalls
				.slice(modelCallsBeforeDispose)
				.flat()
				.filter(marker => HELD.includes(marker)),
			droppedToHost: dropped,
		}).toEqual({ requestsAfterDispose: [], runStarts: 0, heldInModelCallsAfterDispose: [], droppedToHost: [PROMPT] });
	});

	/** A peer's response that takes the person's steer live and holds the claim without settling it. */
	const claimsAndWaits =
		(ready: PromiseWithResolvers<void>, claimed: PromiseWithResolvers<LiveSteerClaim>): Turn =>
		async (stream, { options }) => {
			stream.push({ type: "start", partial: text("") });
			const live = options?.liveSteering;
			const signal = options?.signal;
			if (!live || !signal) throw new Error("live steering was not offered");
			signal.addEventListener(
				"abort",
				() => stream.push({ type: "error", reason: "aborted", error: text("", "aborted") }),
				{ once: true },
			);
			ready.resolve();
			await live.wait(signal);
			const claim = await live.claim(signal);
			if (!claim) throw new Error("the steer was not claimed");
			claimed.resolve(claim);
		};

	// Failure mode: the provider accepts the person's live steer after the person aborted the run that claimed it, and
	// that late acceptance counts: the steer is recorded twice, or marked sent and never sent again.
	it("counts no live acceptance the provider reports after the person aborted its run", async () => {
		const ready = Promise.withResolvers<void>();
		const claimed = Promise.withResolvers<LiveSteerClaim>();
		const h = startSession([answer, claimsAndWaits(ready, claimed), answer]);
		await explicit(h.s, FIRST);
		void h.s.deliverIrcMessage(peerMessage("peer-whose-run-is-aborted"));
		await ready.promise;
		await h.s.steer(EXPLICIT, undefined, PERSON);
		const claim = await claimed.promise;

		await h.s.abort();
		claim.accept();
		await h.s.waitForIdle();
		await explicit(h.s, NEXT);

		expect(JSON.stringify(h.s.messages).split(EXPLICIT).length - 1).toBe(1);
		expect(occurrences(h.provider.requests.at(-1), EXPLICIT)).toBe(1);
	});

	// Failure mode: the provider accepts the person's live steer after a new session or a switch discarded the run that
	// claimed it, and that late acceptance counts: the steer, or the discarded transcript, reaches the new transcript.
	it.each<{ name: string; reset: (s: AgentSession) => Promise<unknown> }>([
		{ name: "a new session", reset: s => s.newSession() },
		{ name: "a switch to another session", reset: async s => s.switchSession(await targetSessionFile()) },
	])("counts no live acceptance the provider reports after $name", async row => {
		const ready = Promise.withResolvers<void>();
		const claimed = Promise.withResolvers<LiveSteerClaim>();
		const h = startSession([answer, claimsAndWaits(ready, claimed), answer], { sessionManager: "persisted" });
		await explicit(h.s, EARLIER);
		void h.s.deliverIrcMessage(peerMessage("peer-whose-transcript-is-reset"));
		await ready.promise;
		await h.s.steer(EXPLICIT, undefined, PERSON);
		const claim = await claimed.promise;

		await row.reset(h.s);
		const from = h.provider.requests.length;
		claim.accept();
		await h.s.waitForIdle();
		await explicit(h.s, NEXT);

		expectCarriesNone(h.provider.requests.slice(from), [EARLIER, PEER_MESSAGE, EXPLICIT]);
		expectOutOfTranscript(h.s, [EARLIER, PEER_MESSAGE, EXPLICIT]);
	});

	const LATE_REPLY = "Reply the provider started only after the reset";
	const RESETS_DURING_RUN: Array<{ name: string; reset: (s: AgentSession) => Promise<unknown> }> = [
		{ name: "a branch from an earlier prompt", reset: s => s.branch(userEntryId(s, EARLIER)) },
		{ name: "a tree navigation to an earlier prompt", reset: s => s.navigateTree(userEntryId(s, EARLIER), {}) },
	];

	/**
	 * Signals `written` once the request reaches the provider, then plays `outcome`: the provider starts it and answers
	 * with {@link LATE_REPLY}, or refuses it. An abort of the run ends it first.
	 */
	const waitsAtProvider =
		(written: PromiseWithResolvers<void>, outcome: Promise<"answer" | "refuse">): Turn =>
		async (stream, call) => {
			written.resolve();
			const aborted = Promise.withResolvers<"aborted">();
			call.options?.signal?.addEventListener("abort", () => aborted.resolve("aborted"), { once: true });
			const result = await Promise.race([outcome, aborted.promise]);
			if (result === "aborted") {
				stream.push({ type: "error", reason: "aborted", error: text("", "aborted") });
			} else if (result === "refuse") {
				refuse(stream, call);
			} else {
				const message = text(LATE_REPLY);
				stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason: "stop", message });
			}
		};

	/** The person's follow-up after a refusal, carrying held input, whose request reached the provider and waits there. */
	async function carrierAtProvider(
		outcome: Promise<"answer" | "refuse">,
		heldNextTurn: boolean,
	): Promise<{ h: Harness; from: number }> {
		const written = Promise.withResolvers<void>();
		const h = startSession([answer, refuse, waitsAtProvider(written, outcome), answer], {
			sessionManager: "persisted",
		});
		await explicit(h.s, EARLIER);
		await refusedRun(h);
		await holdInput(h.s, heldNextTurn);
		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await written.promise;
		return { h, from: h.provider.requests.length - 1 };
	}

	// Failure mode: a branch or tree navigation while the person's follow-up waits for its provider start stops that
	// request, so its reply and what it carried never reach the transcript; another request goes out before it; or the
	// hold outlives the explicit request that ended it, or its held input is sent again.
	it.each(RESETS_DURING_RUN)(
		"settles a request whose provider starts only after $name with what it carried",
		async row => {
			const outcome = Promise.withResolvers<"answer" | "refuse">();
			const { h, from } = await carrierAtProvider(outcome.promise, false);

			await row.reset(h.s);
			expect(h.provider.requests).toHaveLength(from + 1);
			outcome.resolve("answer");
			await h.s.waitForIdle();

			expect(behind(h.provider.requests[from], EXPLICIT, [HELD_USER_TEXT, MCP_MARKER])).toEqual({
				counts: [1, 1, 1],
				behind: true,
			});
			const transcript = JSON.stringify(h.s.messages);
			expect(
				[EXPLICIT, HELD_USER_TEXT, MCP_MARKER, LATE_REPLY].map(value => transcript.split(value).length - 1),
			).toEqual([1, 1, 1, 1]);
			expect(await h.s.prompt(AUTOMATIC)).toBe(true);
			await h.s.waitForIdle();
			const sent = h.provider.requests.slice(from + 1);
			expect(sent).toHaveLength(1);
			expect([EXPLICIT, HELD_USER_TEXT, MCP_MARKER].map(value => occurrences(sent[0], value))).toEqual([1, 1, 1]);
			expect(newInput(sent[0])).toContain(AUTOMATIC);
			expect([EXPLICIT, HELD_USER_TEXT, MCP_MARKER].some(value => newInput(sent[0]).includes(value))).toBe(false);
		},
	);

	// Failure mode: a branch or tree navigation while the person's follow-up waits for its provider start stops that
	// request without settling what it took from the hold: a held notice or held next-turn context is never sent or
	// recorded, or held text and the follow-up go out twice.
	it.each(RESETS_DURING_RUN)(
		"sends each held item a waiting request took exactly once, behind its explicit item, across $name",
		async row => {
			const outcome = Promise.withResolvers<"answer" | "refuse">();
			const { h, from } = await carrierAtProvider(outcome.promise, true);

			await row.reset(h.s);
			outcome.resolve("answer");
			await h.s.waitForIdle();
			await explicit(h.s, NEXT);

			const sent = h.provider.requests.slice(from);
			const items = [EXPLICIT, ...HELD];
			expect(items.map(value => sent.filter(request => newInput(request).includes(value)).length)).toEqual([
				1, 1, 1, 1,
			]);
			expect(behind(sent[0], EXPLICIT, HELD).behind).toBe(true);
			const transcript = JSON.stringify(h.s.messages);
			expect(items.map(value => transcript.split(value).length - 1)).toEqual([1, 1, 1, 1]);
		},
	);

	// Failure mode: a request the provider refuses after a branch or tree navigation loses what it took from the hold,
	// lets automatic work run before the person's next request, or puts back next-turn context that the branch dropped
	// with the old session's pending messages.
	it.each([
		{ ...RESETS_DURING_RUN[0], carried: [HELD_USER_TEXT, MCP_MARKER], dropped: [HELD_NEXT_TURN] },
		{ ...RESETS_DURING_RUN[1], carried: [HELD_USER_TEXT, MCP_MARKER, HELD_NEXT_TURN], dropped: [] },
	])("holds again what a request refused after $name took, except next-turn context the reset dropped", async row => {
		const outcome = Promise.withResolvers<"answer" | "refuse">();
		const { h } = await carrierAtProvider(outcome.promise, true);

		await row.reset(h.s);
		outcome.resolve("refuse");
		await h.s.waitForIdle();
		const from = h.provider.requests.length;
		expect(await h.s.prompt(AUTOMATIC)).toBe(false);
		await h.s.waitForIdle();
		expect(h.provider.requests).toHaveLength(from);
		await explicit(h.s, NEXT);

		const sent = h.provider.requests.slice(from);
		const items = [...row.carried, EXPLICIT];
		expect(items.map(value => sent.filter(request => newInput(request).includes(value)).length)).toEqual(
			items.map(() => 1),
		);
		expect(behind(sent[0], NEXT, items)).toEqual({ counts: [1, ...items.map(() => 1)], behind: true });
		expectCarriesNone(sent, row.dropped);
	});

	const HELD_STEER_TEXT = "Steer the session queued while the person's run worked";
	const NEXT_AGAIN = "Request the person typed after the next one";

	// Failure mode: a new session, a session switch or a compaction the person runs aborts the person's follow-up while
	// its request waits for its provider, with the session disconnected, so what that request took from the hold never
	// goes back: a held notice reaches only a later request, a peer's record from the old session reaches the new one, or
	// after a rolled-back switch or a compaction the follow-up's own request leaves held input behind. Held input nothing
	// took shows the expected outcome.
	it.each(
		[
			{ name: "a new session", reset: (s: AgentSession) => s.newSession(), committed: true, restored: false },
			{
				name: "a switch to another session",
				reset: async (s: AgentSession) => s.switchSession(await targetSessionFile()),
				committed: true,
				restored: false,
			},
			{
				name: "a switch that rolls back",
				reset: async (s: AgentSession) => s.switchSession(await foreignSessionFile()),
				committed: false,
				restored: true,
			},
			{
				name: "a compaction the person runs",
				reset: async (s: AgentSession) =>
					!!(await s.compact(undefined, { origin: "outside", suppressContinuation: true })),
				committed: true,
				restored: true,
				settings: {
					"compaction.methodOrder": ["soft"],
					"compaction.keepRecentTokens": 1,
					"compaction.autoContinue": false,
				},
			},
		].flatMap(row => [
			{ ...row, taken: true },
			{ ...row, taken: false },
		]),
	)("keeps or drops held input at $name as if no waiting request took it (taken: $taken)", async row => {
		const streaming = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const written = Promise.withResolvers<void>();
		const outcome = Promise.withResolvers<"answer" | "refuse">();
		const worksThenRefused = streamThen(streaming, proceed.promise, finishWithToolCall);
		const h = startSession(
			row.taken
				? [worksThenRefused, refuse, waitsAtProvider(written, outcome.promise), answer]
				: [worksThenRefused, refuse, answer],
			{ sessionManager: "persisted", settings: row.settings },
		);
		// The person's run takes a peer's aside and a steer without origin at its tool boundary; its next request is
		// refused, so both are held, as are the extension text, notice and next-turn context sent after it.
		const running = h.s.prompt(FIRST, PERSON);
		await streaming.promise;
		await h.s.deliverIrcMessage(peerMessage(`peer-held-at-${row.name}`));
		await h.s.steer(HELD_STEER_TEXT);
		proceed.resolve();
		await running;
		await h.s.waitForIdle();
		expect(h.s.getLastAssistantMessage()).toMatchObject({ errorDispatchRefused: true });
		await holdInput(h.s);
		if (row.taken) {
			await h.s.followUp(EXPLICIT, undefined, PERSON);
			await written.promise;
		}
		const from = h.provider.requests.length;

		expect(await row.reset(h.s)).toBe(row.committed);
		outcome.resolve("answer");
		await h.s.waitForIdle();
		await explicit(h.s, NEXT);
		await explicit(h.s, NEXT_AGAIN);

		const sent = h.provider.requests.slice(from);
		const held = [HELD_STEER_TEXT, HELD_USER_TEXT, PEER_MESSAGE, MCP_MARKER, HELD_NEXT_TURN];
		const kept = row.restored ? held : [MCP_MARKER];
		const lead = row.restored && row.taken ? EXPLICIT : NEXT;
		expect(kept.map(value => sent.filter(request => newInput(request).includes(value)).length)).toEqual(
			kept.map(() => 1),
		);
		expect(behind(sent[0], lead, kept)).toEqual({ counts: [1, ...kept.map(() => 1)], behind: true });
		expectCarriesNone(sent, row.restored ? [] : [...held.filter(value => value !== MCP_MARKER), EXPLICIT]);
	});

	const STOPPED_PROMPT = "Prompt the person typed whose request was stopped while it waited for its provider";
	const CAPPED_FOLLOW_UP = "Follow-up the person typed after that prompt was stopped";
	/** Ends the person's request that waits for its provider: an abort, or a failed switch that aborts it disconnected. */
	const STOPS: Array<{ name: string; stop: (s: AgentSession) => Promise<unknown> }> = [
		{ name: "an abort", stop: s => s.abort() },
		{
			name: "a session switch that fails",
			stop: async s => expect(await s.switchSession(await foreignSessionFile())).toBe(false),
		},
	];

	// Failure mode: a refusal of a later run holds the person's prompt that a failed session switch stopped, though no
	// request of that run carried it, so the next automatic request leaves it out of the history it sends.
	it.each([...STOPS.map(row => ({ ...row, capped: true })), { ...STOPS[1], capped: false }])(
		"sends a prompt $name stopped in the next automatic request after a later follow-up's run (capped: $capped)",
		async row => {
			const written = Promise.withResolvers<void>();
			const h = startSession([streamUntilAborted(written, false), answer], {
				sessionManager: "persisted",
				settings: { "session.maxCost": 1 },
			});
			const running = h.s.prompt(STOPPED_PROMPT, PERSON).catch(() => undefined);
			await written.promise;
			await row.stop(h.s);
			await running;
			await h.s.waitForIdle();
			if (row.capped) h.s.costGate.record(1.2);
			await h.s.followUp(CAPPED_FOLLOW_UP, undefined, PERSON);
			await h.s.waitForIdle();
			expect(h.s.costCapRefusal !== undefined).toBe(row.capped);
			cfgSessionMaxCost.override(h.s.settings, 100);

			const peer = await peerRun(h, "peer-after-the-follow-up");
			expect([STOPPED_PROMPT, CAPPED_FOLLOW_UP].map(value => occurrences(peer[0], value))).toEqual([
				1,
				row.capped ? 0 : 1,
			]);
			await explicit(h.s, NEXT);
			expect(behind(h.provider.requests.at(-1), NEXT, [CAPPED_FOLLOW_UP])).toEqual({
				counts: [1, 1],
				behind: row.capped,
			});
		},
	);

	// Failure mode: the authority of the person's request that a failed session switch stopped outlives its run, so a
	// prompt sent straight through the agent reaches the provider while the refusal's hold stands.
	it.each(STOPS)(
		"holds a prompt sent straight through the agent after $name stopped the person's request",
		async row => {
			const written = Promise.withResolvers<void>();
			const h = startSession([refuse, streamUntilAborted(written, false), answer], { sessionManager: "persisted" });
			await refusedRun(h);
			const running = h.s.prompt(NEXT, PERSON).catch(() => undefined);
			await written.promise;
			await row.stop(h.s);
			await running;
			await h.s.waitForIdle();
			const from = h.provider.requests.length;

			await h.agent.prompt({ role: "user", content: AGENT_PROMPT, timestamp: Date.now() }).catch(() => undefined);
			await h.s.waitForIdle();

			expect(h.provider.requests).toHaveLength(from);
		},
	);

	// Failure mode: F5 after a failed session switch restarts the connection line's trace of the request the switch
	// stopped, which no longer runs, instead of retrying the turn it cut off, so nothing is sent again.
	it.each(STOPS)("retries the turn on F5 after $name stopped its request", async row => {
		const written = Promise.withResolvers<void>();
		// Each request opens the connection line's trace, as the session's own stream function does.
		const traced =
			(turn: Turn): Turn =>
			(stream, call) => {
				h.s.requests.begin(call.model);
				return turn(stream, call);
			};
		const h = startSession([traced(streamUntilAborted(written, false)), traced(answer)], {
			sessionManager: "persisted",
		});
		const running = h.s.prompt(STOPPED_PROMPT, PERSON).catch(() => undefined);
		await written.promise;
		await row.stop(h.s);
		await running;
		await h.s.waitForIdle();
		const from = h.provider.requests.length;

		await new InputController(createInteractiveModeContext({ session: h.s })).handleRetry();
		await h.s.waitForIdle();

		expect(h.provider.requests.slice(from).map(request => occurrences(request, STOPPED_PROMPT))).toEqual([1]);
	});

	const LATE_TEXT = "User text an extension sent while the request waited at the hold gate";
	const LATE_MCP = "Notice an MCP server queued while the request waited at the hold gate";

	// Failure mode: the provider receives other held input, or the same input in another order, than the session's hold
	// gate permitted for the request: input that arrives while the request waits at that gate joins it afterwards, or
	// one held item takes the place of another.
	it("sends the provider exactly the held input the session's hold gate permitted", async () => {
		const reached = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const h = startSession([refuse, answer, answer]);
		let armed = true;
		let permitted: string | undefined;
		const addGate = h.agent.addBeforeModelCall.bind(h.agent);
		vi.spyOn(h.agent, "addBeforeModelCall").mockImplementation(gate =>
			addGate(async (context, signal) => {
				const watched = armed && serialized(context).includes(NEXT);
				if (watched) {
					armed = false;
					reached.resolve();
					await proceed.promise;
				}
				const result = await gate(context, signal);
				if (watched) permitted = serialized(context);
				return result;
			}),
		);
		await refusedRun(h);
		await holdInput(h.s, false);
		const prompting = h.s.prompt(NEXT, PERSON);
		expect(await Promise.race([reached.promise.then(() => true), prompting.then(() => false)])).toBe(true);

		const sending = h.s.sendUserMessage(LATE_TEXT);
		h.s.yieldQueue.enqueue(MCP_KIND, LATE_MCP);
		await originalSchedulerWait(0);
		proceed.resolve();
		await prompting;
		await sending;
		await h.s.waitForIdle();

		const markers = [NEXT, HELD_USER_TEXT, MCP_MARKER, LATE_TEXT, LATE_MCP];
		const inOrder = (sent: string) =>
			markers.filter(value => sent.includes(value)).sort((a, b) => sent.indexOf(a) - sent.indexOf(b));
		const own = firstCarrying(h, NEXT);
		expect(inOrder(serialized(own))).toEqual(inOrder(permitted ?? ""));
		expect(behind(own, NEXT, [HELD_USER_TEXT, MCP_MARKER])).toEqual({ counts: [1, 1, 1], behind: true });
		expectCarriesNone(own ? [own] : [], [LATE_TEXT, LATE_MCP]);
		await explicit(h.s, EXPLICIT);
		expect(behind(h.provider.requests.at(-1), EXPLICIT, [LATE_TEXT, LATE_MCP]).counts).toEqual([1, 1, 1]);
	});
});

describe("pending notices", () => {
	const ROSTER_NOTICE = "Enabled, callable once the next context refresh declares them: bash.";
	const MCP_INSTRUCTIONS = "Read the docs server's index before searching it";
	/** The notice's heading: unlike the instructions, which its details repeat, it occurs once per recorded notice. */
	const MCP_NOTICE = "MCP server instructions changed.";
	const MOUNT_NOTICE = "Tool command inventory changed.";
	const OPENING = "Opening request the person typed";

	/**
	 * Answers as the requested model with a prompt-cache write, so that model's cache is warm afterwards: a head
	 * change is held for the warm cache and waits as a pending notice instead of folding into the next request.
	 */
	const cachedAnswer: Turn = (stream, { model }) => {
		const message: AssistantMessage = {
			...text("ok"),
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: { ...ZERO_USAGE, input: 10, cacheWrite: 100, totalTokens: 110 },
		};
		stream.push({ type: "start", partial: message });
		stream.push({ type: "done", reason: "stop", message });
	};

	/**
	 * A session on the harness model, whose provider carries no tool change after the cached prefix, so a roster change
	 * held for its warm cache waits as a pending notice.
	 */
	function startRosterSession(turns: Turn[]): Harness {
		const read: AgentTool = { ...probeTool, name: "read", label: "read", description: "read" };
		const bash: AgentTool = { ...probeTool, name: "bash", label: "bash", description: "bash" };
		return startSession(turns, {
			tools: [read],
			config: {
				toolRegistry: new Map([
					[read.name, read],
					[bash.name, bash],
				]),
				builtInToolNames: [read.name, bash.name],
				rebuildSystemPrompt: async toolNames => ({ systemPrompt: [`tools:${toolNames.join(",")}`] }),
			},
		});
	}

	/** An MCP tool `mcp__docs_<tool>`, which a tool-command session mounts as a command route. */
	function mcpTool(tool: string): CustomTool {
		return {
			name: `mcp__docs_${tool}`,
			label: `docs/${tool}`,
			description: `${tool} docs`,
			parameters: type({}),
			mcpServerName: "docs",
			mcpToolName: tool,
			execute: async () => ({ content: [{ type: "text", text: "probed" }] }),
		} as CustomTool;
	}

	const SEARCH = mcpTool("search");
	const FETCH = mcpTool("fetch");

	/** A session whose MCP tools mount as tool commands, so a mount added mid-request waits as a pending notice. */
	function startMountSession(turns: Turn[]): Harness {
		const read: AgentTool = { ...probeTool, name: "read", label: "read", description: "read" };
		const bash: AgentTool = { ...probeTool, name: "bash", label: "bash", description: "bash" };
		const search = SEARCH as unknown as AgentTool;
		const toolCommands: ToolCommandState = {
			tools: new Map([
				[read.name, read],
				[bash.name, bash],
				[search.name, search],
			]),
			mountedNames: new Set(),
			builtInNames: new Set(["read", "write", "bash"]),
			isActive: () => true,
		};
		return startSession(turns, {
			tools: [read, bash, search],
			config: {
				toolRegistry: toolCommands.tools,
				toolCommands,
				builtInToolNames: [read.name, bash.name],
				rebuildSystemPrompt: async toolNames => ({ systemPrompt: [`tools:${toolNames.join(",")}`] }),
			},
		});
	}

	const NOTICES: Array<{ notice: string; text: string; start: (turns: Turn[]) => Promise<Harness> }> = [
		{
			notice: "a tool roster notice",
			text: ROSTER_NOTICE,
			start: async turns => {
				const h = startRosterSession(turns);
				await h.s.setActiveToolPresentation(["read"], []);
				await explicit(h.s, EARLIER);
				await h.s.setActiveToolPresentation(["read", "bash"], []);
				return h;
			},
		},
		{
			notice: "an MCP instructions notice",
			text: MCP_NOTICE,
			start: async turns => {
				const instructions = new Map<string, string>();
				const h = startSession(turns, { config: { getMcpServerInstructions: () => instructions } });
				await explicit(h.s, EARLIER);
				instructions.set("docs", MCP_INSTRUCTIONS);
				return h;
			},
		},
		{
			notice: "a tool command mount notice",
			text: MOUNT_NOTICE,
			start: async ([first, ...rest]) => {
				const started = Promise.withResolvers<void>();
				const proceed = Promise.withResolvers<void>();
				// A mount that arrives before the session's first reply settles is startup state and folds into the next
				// request, so this one arrives during a later request, while the reply that writes the cache is pending.
				const h = startMountSession([first!, streamThen(started, proceed.promise, first!), ...rest]);
				await explicit(h.s, OPENING);
				const prompting = h.s.prompt(EARLIER, PERSON);
				await started.promise;
				await h.s.refreshMCPTools([SEARCH]);
				await h.s.refreshMCPTools([SEARCH, FETCH]);
				proceed.resolve();
				await prompting;
				await h.s.waitForIdle();
				return h;
			},
		},
	];

	const ENDS: Array<{
		end: string;
		turn: (gate: SetupGate) => Turn;
		settle: (h: Harness, gate: SetupGate) => Promise<void>;
	}> = [
		{ end: "a refusal", turn: () => refuse, settle: h => refusedRun(h) },
		{
			end: "an abort after the request is written",
			turn: gate => writtenThenAborted(gate),
			settle: async (h, gate) => {
				const prompting = h.s.prompt(FIRST, PERSON).catch(() => undefined);
				await gate.reached;
				const aborting = h.s.abort();
				gate.release();
				await aborting;
				await prompting;
				await h.s.waitForIdle();
			},
		},
	];

	// Failure mode: a pending notice the person's prompt took is lost when that prompt's request ends unaccepted, is
	// recorded although that request was never accepted, or goes out twice afterwards.
	it.each(NOTICES.flatMap(notice => ENDS.map(end => ({ ...notice, ...end }))))(
		"puts $notice back after $end and sends it once with the next request",
		async row => {
			const gate = hold();
			const h = await row.start([cachedAnswer, row.turn(gate), answer]);
			await row.settle(h, gate);
			const from = h.provider.requests.length;

			expect({
				carried: requestsCarrying(h.provider.requests, row.text),
				recorded: JSON.stringify(h.s.messages).includes(row.text),
			}).toEqual({ carried: 1, recorded: false });
			await explicit(h.s, NEXT);

			expect(requestsCarrying(h.provider.requests.slice(from), row.text)).toBe(1);
			expect(newInput(h.provider.requests.at(-1)!).includes(row.text)).toBe(true);
			expect(JSON.stringify(h.s.messages).split(row.text).length - 1).toBe(1);
		},
	);
});

describe("retry fallback restore", () => {
	const fallback = useRetryFallbackHarness();

	// Failure mode: dispose lets a parked fallback restore finish, so the closed session switches back to its primary
	// model after it was disposed.
	it.each<{ name: string; afterFailure: boolean; start: (session: AgentSession) => Promise<unknown> }>([
		{
			name: "a retry",
			afterFailure: true,
			start: async session => {
				expect(await session.retry()).toBe(true);
			},
		},
		{ name: "a continue after a failed turn", afterFailure: true, start: session => session.resume() },
		{ name: "a continue after a finished turn", afterFailure: false, start: session => session.resume() },
	])("switches no model back when dispose ends the fallback restore $name parked", async row => {
		let primaryDown = true;
		let fallbackFails = false;
		const { session } = fallback.fallback({
			chains: [MINI],
			settings: { "retry.fallbackRevertPolicy": "cooldown-expiry" },
			respond: model => {
				if (sel(model) === SONNET) {
					return primaryDown
						? { throw: "rate limit exceeded retry-after-ms=200" }
						: { content: [`served by ${model.id}`] };
				}
				return fallbackFails ? { throw: "unrecoverable model quirk" } : { content: [`served by ${model.id}`] };
			},
		});
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);
		await fallbackTurn(session, "Fail over to the fallback");
		if (row.afterFailure) {
			fallbackFails = true;
			await fallbackTurn(session, "Fail on the fallback, leaving a turn to retry");
			fallbackFails = false;
		}
		expect(sel(session.model!)).toBe(MINI);
		primaryDown = false;
		now += 240;

		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const restored = Promise.withResolvers<void>();
		let signal: AbortSignal | undefined;
		const restore = TurnRecovery.prototype.maybeRestoreRetryFallbackPrimary;
		vi.spyOn(TurnRecovery.prototype, "maybeRestoreRetryFallbackPrimary").mockImplementationOnce(async function (
			this: TurnRecovery,
			...args
		) {
			signal = args[0];
			reached.resolve();
			const aborted = new Promise<void>(resolve =>
				signal?.addEventListener("abort", () => resolve(), { once: true }),
			);
			await Promise.race([release.promise, aborted]);
			try {
				return await restore.apply(this, args);
			} finally {
				restored.resolve();
			}
		});
		const starting = row.start(session);
		starting.catch(error => reached.reject(error));
		await reached.promise;

		await session.dispose();
		const abortedAtDispose = signal?.aborted === true;
		release.resolve();
		await restored.promise;
		await starting.catch(() => undefined);

		expect({ model: sel(session.model!), abortedAtDispose }).toEqual({ model: MINI, abortedAtDispose: true });
	});
});

describe("held input form", () => {
	const FORM = "Input the session kept for the person's next request";
	const TEMPLATE = "held-form";
	const WAV = {
		type: "audio",
		mimeType: "audio/wav",
		data: "UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=",
	} as const;
	const config = { promptTemplates: [{ name: TEMPLATE, description: "", content: `${FORM} $1`, source: "(test)" }] };

	const FOLLOW_UP = { streamingBehavior: "followUp" } as const;
	/** The reminder the yield ladder sent last, with its options: its queued copy sends the same reminder. */
	let reminder: { text: string; options: PromptOptions } | undefined;

	const customKind = (name: string, attribution: "agent" | "user", display: boolean) => ({
		name,
		send: async (s: AgentSession, queued: boolean) => {
			await s.promptCustomMessage(
				{ customType: "held-form", content: FORM, display, details: { kind: "held-form" }, attribution },
				queued ? FOLLOW_UP : undefined,
			);
			return [FORM];
		},
	});

	/**
	 * One kind of input the hold keeps. `send` sends it, or with `queued` the same input queued as a follow-up while a
	 * run streams, and returns the serialized text that marks the messages it makes.
	 */
	const KINDS: Array<{ name: string; send: (s: AgentSession, queued: boolean) => Promise<readonly string[]> }> = [
		{
			name: "a user-initiated synthetic prompt",
			send: async (s, queued) => {
				await s.prompt(FORM, { synthetic: true, userInitiated: true, ...(queued && FOLLOW_UP) });
				return [FORM];
			},
		},
		{
			name: "a print-mode yield reminder",
			send: async (s, queued) => {
				if (queued) {
					if (!reminder) throw new Error("The yield ladder sent no reminder to queue again");
					await s.prompt(reminder.text, { ...reminder.options, runCommands: false, ...FOLLOW_UP });
					return [JSON.stringify(reminder.text).slice(1, -1)];
				}
				let sent = "";
				await remindUntilYield({
					session: s,
					structured: true,
					yielded: () => false,
					stopped: () => sent !== "",
					// The send print mode gives the ladder.
					send: async (text, options) => {
						sent = text;
						reminder = { text, options };
						await s.prompt(text, { ...options, runCommands: false });
					},
				});
				return [JSON.stringify(sent).slice(1, -1)];
			},
		},
		{
			name: "an agent-attributed prompt with a magic keyword",
			send: async (s, queued) => {
				await s.prompt(`${FORM}, ultrathink`, { attribution: "agent", ...(queued && FOLLOW_UP) });
				return [FORM, ULTRATHINK_TEXT];
			},
		},
		{
			name: "a prompt with an image and audio",
			send: async (s, queued) => {
				const image = tagImageAttachmentSource(PNG, `/tmp/${FORM}.png`, "image");
				await s.prompt(FORM, { images: [image], audios: [WAV], ...(queued && FOLLOW_UP) });
				return [FORM];
			},
		},
		{
			name: "a prompt template with a templated follow-up",
			send: async (s, queued) => {
				await s.prompt(`/${TEMPLATE} first`, { followUps: [`/${TEMPLATE} second`], ...(queued && FOLLOW_UP) });
				return [FORM];
			},
		},
		{
			name: "an extension's user text with a magic keyword",
			send: async (s, queued) => {
				await s.sendUserMessage(`${FORM}, ultrathink`, queued ? { deliverAs: "followUp" } : undefined);
				return [FORM, ULTRATHINK_TEXT];
			},
		},
		{
			name: "an extension's steer",
			send: async s => {
				await s.sendUserMessage(FORM, { deliverAs: "steer" });
				return [FORM];
			},
		},
		customKind("an agent's custom message", "agent", true),
		customKind("a user-attributed custom message", "user", true),
		customKind("a hidden user-attributed custom message", "user", false),
		{
			name: "a user skill prompt with a magic keyword and an image",
			send: async (s, queued) => {
				await s.promptCustomMessage(
					{
						customType: SKILL_PROMPT_MESSAGE_TYPE,
						content: [{ type: "text", text: FORM }, PNG],
						display: true,
						details: { args: "ultrathink" },
						attribution: "user",
					},
					queued ? FOLLOW_UP : undefined,
				);
				return [FORM, ULTRATHINK_TEXT];
			},
		},
	];

	const userMessages = (s: AgentSession): number => s.getSessionStatsWithoutAiu().userMessages;

	/** `message` as serialized, without its timestamp. */
	const serializedForm = (message: unknown): object => {
		const { timestamp: _timestamp, ...form } = JSON.parse(JSON.stringify(message));
		return form;
	};

	/**
	 * The messages marked by `marks` that requests from `from` on sent, each once and in the order they were first
	 * sent, and the marked messages the transcript recorded, both as serialized and without timestamps; and `added`
	 * user messages.
	 */
	function formOf(h: Harness, from: number, marks: readonly string[], added: number) {
		const marked = (message: unknown): boolean => marks.some(mark => JSON.stringify(message).includes(mark));
		const sent = new Map<string, object>();
		for (const request of h.provider.requests.slice(from)) {
			for (const message of request.messages.filter(marked)) {
				const form = serializedForm(message);
				sent.set(JSON.stringify(form), form);
			}
		}
		return {
			sent: [...sent.values()],
			recorded: h.s.messages.filter(marked).map(serializedForm),
			userMessages: added,
		};
	}

	/**
	 * The queue the person sees after `act`: the chips `getQueuedMessages` lists, and each `queue_update` event `act`
	 * emits that changes what the queue shows. A session that never emitted one re-sends an unchanged queue once.
	 */
	async function queueShown(s: AgentSession, act: () => Promise<unknown>) {
		const { steering, followUp, liveSteered } = s.getQueuedMessages();
		let shown = JSON.stringify({ steering, followUp, liveSteered });
		const updates: unknown[] = [];
		const unsubscribe = s.subscribe(event => {
			if (event.type !== "queue_update") return;
			const update = { steering: event.steering, followUp: event.followUp, liveSteered: event.liveSteered };
			if (JSON.stringify(update) === shown) return;
			shown = JSON.stringify(update);
			updates.push(update);
		});
		try {
			await act();
		} finally {
			unsubscribe();
		}
		return { queued: s.getQueuedMessages(), updates };
	}

	// Failure mode: input a refusal held reaches the model, the transcript or the person's user-message count in another
	// form than the same input takes without a hold: a synthetic prompt as the person's turn, or input without its
	// expansion, its derived notices, its attachments or its steering. Or the queue shows held input otherwise than the
	// same input queued without a hold: a held skill without its chip, or a chip for input that never shows one.
	it.each(KINDS)("carries $name in the form it takes without a hold", async kind => {
		const unheld = startSession([answer], { config });
		await explicit(unheld.s, FIRST);
		const unheldFrom = unheld.provider.requests.length;
		const unheldUsers = userMessages(unheld.s);
		const unheldMarks = await kind.send(unheld.s, false);
		await unheld.s.waitForIdle();
		const expected = formOf(unheld, unheldFrom, unheldMarks, userMessages(unheld.s) - unheldUsers);
		expect(expected.sent).not.toHaveLength(0);

		const streaming = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const queuing = startSession([streamThen(streaming, proceed.promise, stop), answer], { config });
		const running = queuing.s.prompt(FIRST, PERSON);
		await streaming.promise;
		const queuedShown = await queueShown(queuing.s, () => kind.send(queuing.s, true));
		proceed.resolve();
		await running;
		await queuing.s.waitForIdle();

		const h = startSession([refuse, answer], { config });
		await refusedRun(h);
		// A run after the refusal ends on a plain stop, which the yield ladder needs before it reminds.
		await peerRun(h, "peer-before-held-input");
		const users = userMessages(h.s);
		let marks: readonly string[] = [];
		const heldShown = await queueShown(h.s, async () => {
			marks = await kind.send(h.s, false);
			await h.s.waitForIdle();
		});
		expectCarriesNone(h.provider.requests, marks);
		const from = h.provider.requests.length;
		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await h.s.waitForIdle();

		expect({ shown: heldShown, ...formOf(h, from, marks, userMessages(h.s) - users - 1) }).toEqual({
			shown: queuedShown,
			...expected,
		});
	});

	/** A session whose first request streams until `proceed` settles, with that request under way. */
	async function streamingSession(proceed: Promise<void>, options: TestSessionOptions = {}): Promise<Harness> {
		const streaming = Promise.withResolvers<void>();
		const h = startSession([streamThen(streaming, proceed, stop), answer], options);
		void h.s.prompt(FIRST, PERSON);
		await streaming.promise;
		return h;
	}

	// Failure mode: a caller tracking its prompt through onPromptQueued never learns the messages the hold put on the
	// follow-up queue, or is told the prompt was admitted though no run of its own takes it.
	it("reports a held prompt's queued messages to its caller as the same prompt queued without a hold", async () => {
		const send = async (s: AgentSession, queued: boolean) => {
			const reported: object[][] = [];
			let admitted = 0;
			const callbacks = {
				onPromptQueued: (messages: readonly AgentMessage[]) => reported.push(messages.map(serializedForm)),
				onPromptAdmitted: () => admitted++,
				...(queued && FOLLOW_UP),
			};
			await s.prompt(`${FORM}, ultrathink`, callbacks);
			await s.promptCustomMessage(
				{
					customType: SKILL_PROMPT_MESSAGE_TYPE,
					content: FORM,
					display: true,
					details: { args: "ultrathink" },
					attribution: "user",
				},
				callbacks,
			);
			return { reported, admitted };
		};
		const proceed = Promise.withResolvers<void>();
		const queuing = await streamingSession(proceed.promise);
		const expected = await send(queuing.s, true);
		proceed.resolve();
		await queuing.s.waitForIdle();
		expect(expected.admitted).toBe(2);

		const h = startSession([refuse, answer]);
		await refusedRun(h);
		expect(await send(h.s, false)).toEqual({ reported: expected.reported, admitted: 0 });
	});

	// Failure mode: a held prompt whose session changes while it is prepared rejects a caller that never asked a drop to
	// reject, or is not handed back, unlike the same prompt dropped without a hold.
	it.each([false, true])(
		"drops a held prompt as the same prompt drops without a hold, throwOnDrop %p",
		async throwOnDrop => {
			const dropOf = async (s: AgentSession) => {
				const dropped: string[] = [];
				s.setPromptDropped(prompt => dropped.push(prompt.text));
				const normalizing = Promise.withResolvers<void>();
				const normalized = Promise.withResolvers<void>();
				vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(async images => {
					normalizing.resolve();
					await normalized.promise;
					// Back at once, the prompt reaches its drop check before the new session's later awaits end.
					return images;
				});
				const outcome = s.prompt(AUTOMATIC, { images: [PNG], throwOnDrop }).then(
					sent => ({ sent }),
					(error: unknown) => ({ rejected: error instanceof PromptDroppedError }),
				);
				await normalizing.promise;
				const switching = s.newSession();
				normalized.resolve();
				await switching;
				return { outcome: await outcome, dropped };
			};
			const unheld = startSession([answer]);
			await explicit(unheld.s, FIRST);
			const expected = await dropOf(unheld.s);
			expect(expected.dropped).toEqual([AUTOMATIC]);

			const h = startSession([refuse, answer]);
			await refusedRun(h);
			expect(await dropOf(h.s)).toEqual(expected);
		},
	);

	const SKILL_FOLLOW_UP = "Follow-up queued behind the skill";

	// Failure mode: a held skill prompt whose session changes while its images are prepared lands in the new session or
	// resolves without handing back its follow-ups, or rejects a caller that never asked a drop to reject, unlike the
	// same prompt dropped without a hold.
	it.each([false, true])(
		"drops a held custom prompt as the same prompt drops without a hold, throwOnDrop %p",
		async throwOnDrop => {
			const dropOf = async (s: AgentSession) => {
				const dropped: Array<{ text: string; followUps: unknown }> = [];
				s.setPromptDropped(prompt => dropped.push({ text: prompt.text, followUps: prompt.followUps }));
				const normalize = imageLoading.normalizeModelContextImages;
				const normalizing = Promise.withResolvers<void>();
				const normalized = Promise.withResolvers<void>();
				// Follow-up preparation normalizes no images; only the skill's own image waits.
				const spy = vi
					.spyOn(imageLoading, "normalizeModelContextImages")
					.mockImplementation(async (images, options) => {
						if (images?.length) {
							normalizing.resolve();
							await normalized.promise;
						}
						return normalize(images, options);
					});
				const outcome = s
					.promptCustomMessage(
						{
							customType: SKILL_PROMPT_MESSAGE_TYPE,
							content: [{ type: "text", text: FORM }, PNG],
							display: true,
							details: {},
							attribution: "user",
						},
						{ followUps: [SKILL_FOLLOW_UP], throwOnDrop },
					)
					.then(
						sent => ({ sent }),
						(error: unknown) => ({ rejected: error instanceof PromptDroppedError }),
					);
				await normalizing.promise;
				const switching = s.newSession();
				normalized.resolve();
				await switching;
				const settled = await outcome;
				spy.mockRestore();
				return { outcome: settled, dropped, queued: s.getQueuedMessages() };
			};
			const unheld = startSession([answer]);
			await explicit(unheld.s, FIRST);
			const expected = await dropOf(unheld.s);
			expect(expected.dropped).toEqual([{ text: FORM, followUps: [SKILL_FOLLOW_UP] }]);

			const h = startSession([refuse, answer]);
			await refusedRun(h);
			expect(await dropOf(h.s)).toEqual(expected);
		},
	);

	/** A session for a command kind: what its command ran, and a wait for what its extension sent to settle. */
	interface CommandSession {
		h: Harness;
		ran: string[];
		sent(): Promise<void>;
	}

	async function commandSession(
		turns: Turn[],
		ran: string[],
		options: TestSessionOptions,
		extension?: ExtensionFactory,
	): Promise<CommandSession> {
		const provider = new Provider(turns);
		const sessionOptions = {
			tools: [probeTool],
			...options,
			agent: { streamFn: provider.stream, convertToLlm },
			config: { sideStreamFn: provider.side, ...options.config },
		};
		const test = extension
			? await createExtensionSession(extension, sessionOptions)
			: createTestSession(sessionOptions);
		const sends: Promise<unknown>[] = [];
		await initializeExtensions(test.session, {
			reportSendError: () => {},
			reportRuntimeError: () => {},
			trackExtensionSend: task => sends.push(task),
		});
		return {
			h: { ...test, s: test.session, provider },
			ran,
			sent: async () => {
				await Promise.allSettled(sends);
			},
		};
	}

	const customCommand = (ran: string[]): LoadedCustomCommand => ({
		path: "held-custom",
		resolvedPath: "held-custom",
		source: "bundled",
		command: {
			name: "held-custom",
			description: "",
			execute: args => {
				ran.push(args.join(" "));
				return `${FORM}, rewritten from ${args.join(" ")}`;
			},
		},
	});

	/** One kind of slash command a held prompt can name; `marks` mark what it runs, sends or leaves as literal text. */
	const COMMANDS: Array<{
		name: string;
		text: string;
		marks: readonly string[];
		start: (turns: Turn[], ran: string[]) => Promise<CommandSession>;
	}> = [
		{
			name: "an extension command",
			text: "/held-extension go",
			marks: [FORM, "/held-"],
			start: (turns, ran) =>
				commandSession(turns, ran, {}, pi => {
					pi.registerCommand("held-extension", {
						handler: async args => {
							ran.push(args);
							void pi.sendUserMessage(`${FORM}, sent by the command`, { deliverAs: "followUp" });
						},
					});
				}),
		},
		{
			name: "a custom TS command",
			text: "/held-custom go",
			marks: [FORM, "/held-"],
			start: (turns, ran) => commandSession(turns, ran, { config: { customCommands: [customCommand(ran)] } }),
		},
		{
			name: "a subagent built-in command",
			text: "/todo",
			marks: [SUBAGENT_COMMAND_OUTPUT_TYPE, "/todo"],
			start: (turns, ran) => commandSession(turns, ran, { config: { agentKind: "sub" } }),
		},
		{
			name: "a file command",
			text: "/held-file go",
			marks: [FORM, "/held-"],
			start: (turns, ran) =>
				commandSession(turns, ran, {
					config: {
						slashCommands: [
							{
								name: "held-file",
								description: "",
								content: `${FORM}, from a file: $ARGUMENTS`,
								source: "(test)",
							},
						],
					},
				}),
		},
	];

	// Failure mode: a held prompt naming a command sends its literal text to the model instead of running the command
	// as the same prompt does without a hold, or what the command sends escapes the hold, or reaches the model, the
	// transcript or the queue in another form than without a hold.
	it.each(COMMANDS)("runs $name as without a hold, holding only what it leaves to send", async kind => {
		const unheld = await kind.start([answer], []);
		await explicit(unheld.h.s, FIRST);
		const unheldFrom = unheld.h.provider.requests.length;
		const unheldUsers = userMessages(unheld.h.s);
		await unheld.h.s.prompt(kind.text);
		await unheld.sent();
		await unheld.h.s.waitForIdle();
		const expected = {
			ran: unheld.ran,
			...formOf(unheld.h, unheldFrom, kind.marks, userMessages(unheld.h.s) - unheldUsers),
		};

		const streaming = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const queuing = await kind.start([streamThen(streaming, proceed.promise, stop), answer], []);
		void queuing.h.s.prompt(FIRST, PERSON);
		await streaming.promise;
		const queuedShown = await queueShown(queuing.h.s, async () => {
			await queuing.h.s.prompt(kind.text, FOLLOW_UP);
			await queuing.sent();
		});
		proceed.resolve();
		await queuing.h.s.waitForIdle();

		const held = await kind.start([refuse, answer], []);
		await refusedRun(held.h);
		const users = userMessages(held.h.s);
		const heldShown = await queueShown(held.h.s, async () => {
			await held.h.s.prompt(kind.text);
			await held.sent();
			await held.h.s.waitForIdle();
		});
		expectCarriesNone(held.h.provider.requests, kind.marks);
		const from = held.h.provider.requests.length;
		await held.h.s.followUp(EXPLICIT, undefined, PERSON);
		await held.h.s.waitForIdle();

		expect({
			shown: heldShown,
			ran: held.ran,
			...formOf(held.h, from, kind.marks, userMessages(held.h.s) - users - 1),
		}).toEqual({ shown: queuedShown, ...expected });
	});

	// Failure mode: a subagent's prompt without authority that names /retry is kept after a refused run, and its command
	// still runs the session's retry, a request of explicit authority: a model call starts without the person's request
	// and carries what the refusal held.
	it("starts no run for a subagent's /retry kept after a refusal", async () => {
		const { h } = await commandSession([refuse, answer, answer], [], { config: { agentKind: "sub" } });
		await refusedRun(h);
		await h.s.sendUserMessage(HELD_USER_TEXT);
		const from = h.provider.requests.length;
		await h.s.prompt("/retry");
		await h.s.waitForIdle();
		const calls = h.provider.requests.length - from;
		await explicit(h.s, NEXT);

		expect({ calls, next: behind(h.provider.requests.at(-1), NEXT, [HELD_USER_TEXT]) }).toEqual({
			calls: 0,
			next: { counts: [1, 1], behind: true },
		});
	});

	/** Whether a prompt settled sent, or dropped (`throwOnDrop`). */
	const settledAs = (prompting: Promise<unknown>): Promise<string> =>
		prompting.then(
			() => "sent",
			(error: unknown) => (error instanceof PromptDroppedError ? "dropped" : String(error)),
		);

	/** Entries of `h`'s session that hold `value`. */
	const savedHolding = (h: Harness, value: string): number =>
		h.s.sessionManager.getEntries().filter(entry => JSON.stringify(entry).includes(value)).length;

	// Failure mode: a prompt entered before dispose is still in its command step when dispose begins, and resumes as a
	// new owner: its setup runs extension hooks on the closing session, and its run calls the model and saves into it,
	// though dispose ends what came before it; or it ends without telling the person the session is shutting down.
	it.each([
		{ kind: "explicit", entry: PERSON },
		{ kind: "own", entry: { hostTurn: true } },
		{ kind: "automatic", entry: {} },
	])("ends an $kind prompt whose command step spans the start of dispose", async ({ entry }) => {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const gated: LoadedCustomCommand = {
			path: "gated",
			resolvedPath: "gated",
			source: "bundled",
			command: {
				name: "gated",
				description: "",
				execute: async () => {
					entered.resolve();
					await gate.promise;
					return `${FIRST} after the command step`;
				},
			},
		};
		let setupHooks = 0;
		const { h } = await commandSession([answer, answer], [], { config: { customCommands: [gated] } }, pi => {
			pi.on("before_agent_start", async () => {
				setupHooks++;
			});
		});
		const reasons: string[] = [];
		h.s.setPromptDropped(prompt => reasons.push(prompt.reason ?? "none"));
		const from = h.provider.requests.length;
		const prompting = settledAs(h.s.prompt("/gated go", { ...entry, throwOnDrop: true }));
		await entered.promise;
		h.s.beginDispose();
		gate.resolve();
		const outcome = await prompting;
		await h.s.waitForIdle();

		expect({
			outcome,
			reasons,
			setupHooks,
			calls: h.provider.requests.length - from,
			saved: savedHolding(h, FIRST),
		}).toEqual({ outcome: "dropped", reasons: [SESSION_DISPOSED_DROP_REASON], setupHooks: 0, calls: 0, saved: 0 });
	});

	// Failure mode: a run queues a next-turn message that triggers a turn, and the run ends while dispose awaits an
	// extension's shutdown handler: the task queued before dispose then starts its turn as a new owner.
	it("starts no turn for a next-turn message queued before dispose began", async () => {
		const NEXT_TURN_TEXT = "Next-turn message queued during the run";
		const streaming = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const shuttingDown = Promise.withResolvers<void>();
		const shutdown = Promise.withResolvers<void>();
		const { h } = await commandSession([streamThen(streaming, proceed.promise, stop), answer, answer], [], {}, pi => {
			pi.on("session_shutdown", async () => {
				shuttingDown.resolve();
				await shutdown.promise;
			});
		});
		const running = h.s.prompt(FIRST, PERSON);
		await streaming.promise;
		await h.s.sendCustomMessage(
			{ customType: "next-turn-probe", content: NEXT_TURN_TEXT, display: true },
			{ deliverAs: "nextTurn", triggerTurn: true },
		);
		const from = h.provider.requests.length;
		const disposing = h.s.dispose();
		await shuttingDown.promise;
		proceed.resolve();
		await running;
		await h.s.waitForIdle();
		const sent = h.provider.requests.slice(from).map(request => occurrences(request, NEXT_TURN_TEXT));
		shutdown.resolve();
		await disposing;

		expect(sent).toEqual([]);
	});

	// Failure mode: a next-turn message queued during a run before dispose stays pending through it, and a prompt
	// entered after dispose runs and takes it along.
	it("sends no next-turn message queued before dispose, and no prompt entered after it", async () => {
		const PRE_DISPOSE_NOTE = "Next-turn message queued before dispose";
		const streaming = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const { h } = await commandSession([streamThen(streaming, proceed.promise, stop), answer], [], {});
		const running = h.s.prompt(EARLIER, PERSON);
		await streaming.promise;
		await h.s.sendCustomMessage(
			{ customType: "pre-dispose-note", content: PRE_DISPOSE_NOTE, display: false },
			{ deliverAs: "nextTurn" },
		);
		proceed.resolve();
		await running;
		await h.s.waitForIdle();
		const from = h.provider.requests.length;
		h.s.beginDispose();
		const outcome = await settledAs(h.s.prompt(FIRST, { ...PERSON, throwOnDrop: true }));
		await h.s.waitForIdle();

		expect({ outcome, sent: h.provider.requests.length - from }).toEqual({ outcome: "dropped", sent: 0 });
	});

	// Failure mode: a steer and a follow-up queued on the agent while a run streams are still queued when dispose
	// begins, so a later request sends them, or they come back to the person as a refusal of their own.
	it("clears a steer and a follow-up queued before dispose, sending and handing back neither", async () => {
		const PRE_DISPOSE_STEER = "Steer queued before dispose";
		const PRE_DISPOSE_FOLLOW_UP = "Follow-up queued before dispose";
		const streaming = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const { h } = await commandSession(
			[streamThen(streaming, proceed.promise, stop), answer, answer, answer],
			[],
			{},
		);
		const dropped: string[] = [];
		h.s.setPromptDropped(prompt => dropped.push(prompt.text));
		const running = h.s.prompt(EARLIER, PERSON);
		await streaming.promise;
		await h.s.steer(PRE_DISPOSE_STEER, undefined, PERSON);
		await h.s.followUp(PRE_DISPOSE_FOLLOW_UP, undefined, PERSON);
		const from = h.provider.requests.length;
		h.s.beginDispose();
		proceed.resolve();
		await running.catch(() => undefined);
		await h.s.waitForIdle();

		expect({
			sent: h.provider.requests.length - from,
			queued: h.agent.peekSteeringQueue().length + h.agent.peekFollowUpQueue().length,
			dropped,
		}).toEqual({ sent: 0, queued: 0, dropped: [] });
	});

	// Failure mode: a steer or a follow-up the person enters after dispose began is queued, and waits or runs on a
	// session that keeps nothing, instead of coming back to the person unsent.
	it("hands back a steer and a follow-up entered after dispose began", async () => {
		const h = startSession([answer, answer, answer]);
		await explicit(h.s, EARLIER);
		const dropped: string[] = [];
		h.s.setPromptDropped(prompt => dropped.push(prompt.text));
		const steered = vi.spyOn(h.agent, "steer");
		const followed = vi.spyOn(h.agent, "followUp");
		const from = h.provider.requests.length;
		h.s.beginDispose();
		await h.s.steer(NEXT, undefined, PERSON);
		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await h.s.waitForIdle();

		expect({
			dropped,
			queued: steered.mock.calls.length + followed.mock.calls.length,
			sent: h.provider.requests.length - from,
		}).toEqual({ dropped: [NEXT, EXPLICIT], queued: 0, sent: 0 });
	});

	// Failure mode: a prompt the person enters after dispose began has one of several fates by when it lands: rejected
	// as busy while the old call is open, its setup cut by dispose's setup abort, or a run whose call goes out and is
	// aborted or answered and saved while dispose waits on an extension's session_shutdown handler.
	it.each([
		{ name: "in dispose's own step while the old call is open", busy: true, held: false, answered: false },
		{
			name: "while dispose waits on session_shutdown and the old call is open",
			busy: true,
			held: true,
			answered: false,
		},
		{ name: "in dispose's own step with the session idle", busy: false, held: false, answered: false },
		{
			name: "while dispose waits on session_shutdown with the session idle",
			busy: false,
			held: true,
			answered: false,
		},
		{ name: "while dispose waits on session_shutdown, its call answered", busy: false, held: true, answered: true },
	])("refuses a prompt entered after dispose began $name", async row => {
		const reached = Promise.withResolvers<void>();
		const shutdown = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
		const { h } = await commandSession(
			[
				row.busy ? streamUntilAborted(reached) : answer,
				row.answered ? answer : streamUntilAborted(Promise.withResolvers<void>()),
			],
			[],
			{ sessionManager: "persisted" },
			row.held
				? pi => {
						pi.on("session_shutdown", async () => {
							shutdown.entered.resolve();
							await shutdown.release.promise;
						});
					}
				: undefined,
		);
		const reasons: Array<string | undefined> = [];
		h.s.setPromptDropped(prompt => reasons.push(prompt.reason));
		const first = h.s.prompt(FIRST, PERSON).catch(() => undefined);
		if (row.busy) await reached.promise;
		else await first;
		const from = h.provider.requests.length;
		const disposing = h.s.dispose();
		if (row.held) await shutdown.entered.promise;
		const outcome = await settledAs(h.s.prompt(NEXT, { ...PERSON, throwOnDrop: true }));
		shutdown.release.resolve();
		await disposing;
		await first;

		expect({ outcome, reasons, calls: h.provider.requests.length - from, saved: savedHolding(h, NEXT) }).toEqual({
			outcome: "dropped",
			reasons: [SESSION_DISPOSED_DROP_REASON],
			calls: 0,
			saved: 0,
		});
	});

	// Failure mode: a prompt entered after dispose settled starts a run on a session that saves nothing.
	it("refuses a prompt entered after dispose settled", async () => {
		const { h } = await commandSession([answer, answer], [], {});
		await explicit(h.s, EARLIER);
		await h.s.dispose();
		const from = h.provider.requests.length;
		const outcome = await settledAs(h.s.prompt(NEXT, { ...PERSON, throwOnDrop: true }));

		expect({ outcome, calls: h.provider.requests.length - from }).toEqual({ outcome: "dropped", calls: 0 });
	});

	/** What a public entry settled to: its value, `"dropped"` for a {@link PromptDroppedError}, or the error's text. */
	const outcomeOf = async (entering: () => unknown): Promise<unknown> => {
		try {
			return await entering();
		} catch (error) {
			if (error instanceof PromptDroppedError) return "dropped";
			return error instanceof Error ? error.message : String(error);
		}
	};
	const LATE_CUSTOM = { customType: "late-custom", content: NEXT, display: true } as const;

	// Failure mode: a public entry other than prompt, steer and followUp, used after dispose began, starts a run, a
	// model call or a side model call on a session that keeps nothing, or writes into it, instead of refusing visibly.
	it.each<{
		name: string;
		turns?: Turn[];
		setup?: (h: Harness) => Promise<unknown>;
		enter: (h: Harness) => unknown;
		outcome: unknown;
		/** The reasons the entry hands its input back with ({@link AgentSession.setPromptDropped}), `"none"` for none given. */
		handedBack?: string[];
	}>([
		{
			name: "promptCustomMessage",
			enter: h => h.s.promptCustomMessage({ ...LATE_CUSTOM, attribution: "user" }, { throwOnDrop: true }),
			outcome: "dropped",
			handedBack: [SESSION_DISPOSED_DROP_REASON],
		},
		{ name: "resume", enter: h => h.s.resume(), outcome: "dropped" },
		{ name: "sendUserMessage", enter: h => h.s.sendUserMessage(NEXT), outcome: "dropped" },
		{
			name: "sendUserMessage as a follow-up",
			enter: h => h.s.sendUserMessage(NEXT, { deliverAs: "followUp" }),
			outcome: "dropped",
		},
		{
			name: "sendCustomMessage with a trigger",
			enter: h => h.s.sendCustomMessage(LATE_CUSTOM, { triggerTurn: true }),
			outcome: "dropped",
		},
		{
			name: "sendCustomMessage without a trigger",
			enter: h => h.s.sendCustomMessage(LATE_CUSTOM),
			outcome: "dropped",
		},
		{
			name: "sendCustomMessage as an aside",
			enter: h => h.s.sendCustomMessage(LATE_CUSTOM, { deliverAs: "aside" }),
			outcome: "dropped",
		},
		{
			name: "retry",
			turns: [failBeforeStart, answer],
			setup: h => h.s.prompt(FIRST, PERSON).catch(() => undefined),
			enter: h => h.s.retry(),
			outcome: false,
		},
		{
			// No entry line of its own: its hidden turn is never counted as queued work, and the setup drop ends it.
			name: "queueDeferredMessage",
			enter: h => {
				h.s.queueDeferredMessage({ role: "custom", ...LATE_CUSTOM, attribution: "agent", timestamp: Date.now() });
				return h.s.queuedMessageCount;
			},
			outcome: 0,
		},
		{ name: "compact", enter: h => h.s.compact(), outcome: SESSION_DISPOSED_ERROR },
		{
			name: "navigateTree with summarize",
			enter: h => h.s.navigateTree(userEntryId(h.s, EARLIER), { summarize: true }),
			outcome: SESSION_DISPOSED_ERROR,
		},
		{
			name: "branchFromBtw",
			enter: h =>
				h.s.branchFromBtw(
					NEXT,
					text("Side answer"),
					h.s.sessionManager.getLeafId() ?? "",
					h.s.sessionManager.getSessionId(),
				),
			outcome: SESSION_DISPOSED_ERROR,
		},
		{
			name: "runEphemeralTurn",
			enter: h => h.s.runEphemeralTurn({ promptText: NEXT, tools: false }),
			outcome: SESSION_DISPOSED_ERROR,
		},
	])("refuses $name once dispose began", async row => {
		const h = startSession(row.turns ?? [answer, answer, answer], {
			sessionManager: "persisted",
			settings: { "retry.enabled": false },
		});
		await (row.setup ?? (h => explicit(h.s, EARLIER)))(h);
		await h.s.waitForIdle();
		const from = h.provider.requests.length;
		const sideFrom = h.provider.sideRequests.length;
		h.s.beginDispose();
		const handedBack: string[] = [];
		h.s.setPromptDropped(prompt => handedBack.push(prompt.reason ?? "none"));
		const outcome = await outcomeOf(() => row.enter(h));
		await h.s.waitForIdle();

		expect({
			outcome,
			handedBack,
			calls: h.provider.requests.length - from,
			sideCalls: h.provider.sideRequests.length - sideFrom,
			saved: savedHolding(h, NEXT),
		}).toEqual({ outcome: row.outcome, handedBack: row.handedBack ?? [], calls: 0, sideCalls: 0, saved: 0 });
	});

	const LATE_DELIVERY = "Background result delivered after dispose began";
	/** What a delivery's receipt settled to within `ms`: `"delivered"`, the rejection's text, or `"pending"`. */
	const receiptOutcome = (receipt: Promise<void>, ms = 3_000): Promise<string> =>
		Promise.race([
			receipt.then(
				() => "delivered",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			),
			originalSchedulerWait(ms).then(() => "pending"),
		]);
	/** Where a delivery landed: runs it started, and whether the file or the agent's history holds it. */
	const deliveryTrace = (h: Harness, runs: number) => ({
		runs,
		saved: savedHolding(h, LATE_DELIVERY),
		inHistory: JSON.stringify(h.agent.state.messages).includes(LATE_DELIVERY),
	});

	// Failure mode: a background job's result delivered while dispose waits on an extension's session_shutdown handler
	// starts a run on the session or is recorded into its file and history without one, and its receipt resolves as
	// delivered.
	it.each([
		{ name: "with a receipt, rejecting it", receipt: true },
		{ name: "without a receipt", receipt: false },
	])("drops a job result delivered while dispose waits $name", async row => {
		const shutdown = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
		const jobs = new AsyncJobManager({ retentionMs: 60_000 });
		const { h } = await commandSession(
			[answer, answer],
			[],
			{ sessionManager: "persisted", config: { agentId: "Main", asyncJobManager: jobs } },
			pi => {
				pi.on("session_shutdown", async () => {
					shutdown.entered.resolve();
					await shutdown.release.promise;
				});
			},
		);
		await explicit(h.s, EARLIER);
		const prompted = vi.spyOn(h.agent, "prompt");
		const disposing = h.s.dispose();
		await shutdown.entered.promise;
		const entry = { jobId: "late-job", result: LATE_DELIVERY, job: undefined, durationMs: undefined, epoch: 0 };
		let receipt = "none";
		if (row.receipt) receipt = await receiptOutcome(h.s.yieldQueue.enqueueWithReceipt("async-result", entry));
		else {
			h.s.yieldQueue.enqueue("async-result", entry);
			await h.s.waitForIdle();
		}
		const trace = deliveryTrace(h, prompted.mock.calls.length);
		shutdown.release.resolve();
		await disposing;

		expect({ receipt, ...trace }).toEqual({
			receipt: row.receipt ? SESSION_DISPOSED_ERROR : "none",
			runs: 0,
			saved: 0,
			inHistory: false,
		});
	});

	// Failure mode: a delivery of a kind registered from outside the session, with no staleness check of its own, made
	// after dispose settled, starts a run on the sealed session and lands in its history, and its receipt resolves.
	it("drops a delivery of an outside-registered kind after dispose settled, rejecting its receipt", async () => {
		const { h } = await commandSession([answer, answer], [], { sessionManager: "persisted" });
		await explicit(h.s, EARLIER);
		await h.s.dispose();
		const kind = "late-outside-kind";
		registerYieldKind(h.s, kind);
		const prompted = vi.spyOn(h.agent, "prompt");
		const receipt = await receiptOutcome(h.s.yieldQueue.enqueueWithReceipt(kind, LATE_DELIVERY));

		expect({ receipt, ...deliveryTrace(h, prompted.mock.calls.length) }).toEqual({
			receipt: SESSION_DISPOSED_ERROR,
			runs: 0,
			saved: 0,
			inHistory: false,
		});
	});

	// Failure mode: a run started before dispose, with no model-call gate in place at its start, sends its next model
	// call (the one after its tool) once dispose began.
	it("sends no model call of a run started before dispose once dispose began", async () => {
		const streaming = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const h = startSession([streamThen(streaming, proceed.promise, stream => finishWithToolCall(stream)), answer]);
		const running = h.s.prompt(EARLIER, PERSON);
		await streaming.promise;
		const from = h.provider.requests.length;
		h.s.beginDispose();
		proceed.resolve();
		await running.catch(() => undefined);
		await h.s.waitForIdle();

		expect(h.provider.requests.length - from).toBe(0);
	});

	// Failure mode: a prompt whose setup inside the dispatch spans the start of dispose goes on to call the model, and a
	// prompt entered after beginDispose (a host's synchronous teardown boundary) runs on the session it closes.
	it("ends a prompt whose before_agent_start hook spans the start of dispose", async () => {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const { h } = await commandSession([answer, answer], [], {}, pi => {
			pi.on("before_agent_start", async () => {
				entered.resolve();
				await gate.promise;
			});
		});
		const from = h.provider.requests.length;
		const prompting = settledAs(h.s.prompt(FIRST, { ...PERSON, throwOnDrop: true }));
		await entered.promise;
		h.s.beginDispose();
		gate.resolve();
		const outcome = await prompting;
		await h.s.waitForIdle();

		expect({ outcome, calls: h.provider.requests.length - from }).toEqual({ outcome: "dropped", calls: 0 });
	});

	it("refuses a prompt entered after beginDispose", async () => {
		const { h } = await commandSession([answer, answer], [], {});
		const from = h.provider.requests.length;
		h.s.beginDispose();
		const outcome = await settledAs(h.s.prompt(FIRST, { ...PERSON, throwOnDrop: true }));
		await h.s.waitForIdle();

		expect({ outcome, calls: h.provider.requests.length - from, saved: savedHolding(h, FIRST) }).toEqual({
			outcome: "dropped",
			calls: 0,
			saved: 0,
		});
	});

	const LATE_INPUT = "Input sent while dispose begins";

	interface LiveRun {
		h: Harness;
		proceed: PromiseWithResolvers<void>;
		running: Promise<unknown>;
		/** Provider requests sent before the input under test. */
		from: number;
	}

	/** The person's run, whose first call streams until `proceed`; the session registers the `held-extension` command. */
	async function liveRun(): Promise<LiveRun> {
		const streaming = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const { h } = await commandSession([streamThen(streaming, proceed.promise, stop), answer], [], {}, pi => {
			pi.registerCommand("held-extension", { handler: async () => {} });
		});
		const running = h.s.prompt(EARLIER, PERSON);
		await streaming.promise;
		return { h, proceed, running, from: h.provider.requests.length };
	}

	/** Ends the run and returns what became of `value`: queued on the agent before the end, sent, saved. */
	async function fateOf(run: LiveRun, value: string) {
		const queued = run.h.agent.peekSteeringQueue().length + run.h.agent.peekFollowUpQueue().length;
		run.proceed.resolve();
		await run.running.catch(() => undefined);
		await run.h.s.waitForIdle();
		return {
			queued,
			sent: requestsCarrying(run.h.provider.requests.slice(run.from), value),
			saved: savedHolding(run.h, value),
		};
	}

	// Failure mode: a steer joined to the client's live run once dispose began is queued and reported injected: the
	// gate stops the run's next call, but that call's input, the steer, is saved, and nothing is sent.
	it.each([
		{ name: "after beginDispose", text: LATE_INPUT, sameTick: false },
		{ name: "in the tick beginDispose runs in", text: LATE_INPUT, sameTick: true },
		{ name: "naming an extension command after beginDispose", text: "/held-extension now", sameTick: false },
	])("refuses a steer joined to the live run $name, so the caller keeps it", async row => {
		const run = await liveRun();
		if (!row.sameTick) run.h.s.beginDispose();
		const joining = run.h.s.joinActiveTurn(row.text);
		if (row.sameTick) run.h.s.beginDispose();
		const joined = await joining.catch((error: unknown) => String(error));

		expect({ joined, ...(await fateOf(run, row.text)) }).toEqual({ joined: false, queued: 0, sent: 0, saved: 0 });
	});

	// Failure mode: input sent before dispose whose preparation spans its start is queued after dispose cleared the
	// queues: the live run takes it at its next call, which the gate stops, and saves it, though nothing is sent.
	it.each<{ name: string; send: (h: Harness) => Promise<unknown>; outcome: string }>([
		{ name: "a steer", send: h => h.s.steer(LATE_INPUT, undefined, PERSON), outcome: "resolved" },
		{
			name: "a synthetic follow-up",
			send: h => h.s.followUp(LATE_INPUT, undefined, { synthetic: true }),
			outcome: "resolved",
		},
		{
			name: "a custom prompt",
			send: h =>
				h.s.promptCustomMessage(
					{ customType: "late-custom", content: LATE_INPUT, display: true },
					{ streamingBehavior: "steer", throwOnDrop: true },
				),
			outcome: "dropped",
		},
		{
			name: "a custom message",
			send: h =>
				h.s.sendCustomMessage(
					{ customType: "late-custom", content: LATE_INPUT, display: true },
					{ deliverAs: "steer" },
				),
			outcome: "resolved",
		},
	])("drops $name whose preparation spans the start of dispose", async row => {
		const run = await liveRun();
		const sending = row.send(run.h);
		run.h.s.beginDispose();
		const outcome = await sending.then(
			() => "resolved",
			(error: unknown) => (error instanceof PromptDroppedError ? "dropped" : String(error)),
		);

		expect({ outcome, ...(await fateOf(run, LATE_INPUT)) }).toEqual({
			outcome: row.outcome,
			queued: 0,
			sent: 0,
			saved: 0,
		});
	});

	// Failure mode: an extension's message that asks for a turn is sent while the session is idle, and dispose begins
	// while a usage-aware fallback is decided: the committed fallback ends the check without reading the disposal, and
	// the turn starts on the closing session, whose gate stops its call while the message is saved.
	it("starts no turn for a custom message whose usage check commits a fallback after dispose began", async () => {
		const WAKE = "Notice an extension sent to start a turn while dispose begins";
		const h = startSession([answer, answer]);
		await explicit(h.s, EARLIER);
		const reached = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementationOnce(async () => {
			reached.resolve();
			await proceed.promise;
			return true;
		});
		const prompted = vi.spyOn(h.agent, "prompt");
		const from = h.provider.requests.length;
		const sending = h.s.sendCustomMessage(
			{ customType: "probe-wake", content: WAKE, display: true },
			{ triggerTurn: true },
		);
		await reached.promise;
		h.s.beginDispose();
		proceed.resolve();
		await sending;
		await h.s.waitForIdle();

		expect({
			prompted: prompted.mock.calls.length,
			calls: h.provider.requests.length - from,
			saved: savedHolding(h, WAKE),
		}).toEqual({ prompted: 0, calls: 0, saved: 0 });
	});

	// Failure mode: a peer's message wakes the idle session just before dispose begins; the wake's turn starts once the
	// work-pool transition it joins settles, after dispose began, so a run starts on the closing session instead of the
	// message being kept as dispose keeps a peer message still pending.
	it("keeps a peer message whose wake would start its turn after dispose began, starting no run", async () => {
		const h = startSession([answer, answer]);
		await explicit(h.s, EARLIER);
		const settled = h.s.whenWorkPoolYieldSettled.bind(h.s);
		vi.spyOn(h.s, "whenWorkPoolYieldSettled").mockImplementationOnce(() => {
			h.s.beginDispose();
			return settled();
		});
		const prompted = vi.spyOn(h.agent, "prompt");
		const from = h.provider.requests.length;
		await h.s.deliverIrcMessage(peerMessage("peer-wake-at-dispose"));
		await h.s.waitForIdle();

		expect({
			prompted: prompted.mock.calls.length,
			calls: h.provider.requests.length - from,
			saved: savedHolding(h, PEER_MESSAGE),
		}).toEqual({ prompted: 0, calls: 0, saved: 1 });
	});

	// Failure mode: a prompt whose claim lost to a busy agent waits for it, and dispose or an abort lands meanwhile: the
	// claim after the wait starts a run all the same, so the prompt is saved on a session that sends nothing, or sent
	// past the abort, instead of coming back to the person, with the disposal reason when dispose ended it.
	it.each<{ name: string; supersede: (h: Harness) => unknown; reason: string }>([
		{ name: "dispose begins", supersede: h => h.s.beginDispose(), reason: SESSION_DISPOSED_DROP_REASON },
		{ name: "an abort lands", supersede: h => void h.s.abort(), reason: "none" },
	])("hands back a prompt whose claim waits for a busy agent while $name", async row => {
		const h = startSession([answer, answer, answer]);
		await explicit(h.s, EARLIER);
		const dropped: Array<{ text: string; reason: string }> = [];
		h.s.setPromptDropped(prompt => dropped.push({ text: prompt.text, reason: prompt.reason ?? "none" }));
		let waiting = false;
		vi.spyOn(h.agent, "prompt").mockImplementationOnce(() => {
			waiting = true;
			return Promise.reject(new AgentBusyError());
		});
		const idle = h.agent.waitForIdle.bind(h.agent);
		vi.spyOn(h.agent, "waitForIdle").mockImplementation(async () => {
			if (waiting) {
				waiting = false;
				row.supersede(h);
			}
			await idle();
		});
		const from = h.provider.requests.length;
		const outcome = await settledAs(h.s.prompt(FIRST, { ...PERSON, throwOnDrop: true }));
		await h.s.waitForIdle();

		expect({ outcome, dropped, calls: h.provider.requests.length - from, saved: savedHolding(h, FIRST) }).toEqual({
			outcome: "dropped",
			dropped: [{ text: FIRST, reason: row.reason }],
			calls: 0,
			saved: 0,
		});
	});

	// Failure mode: dispose begins while the prompt's dispatch waits (a named secret's authorization, image preparation):
	// the prompt comes back to the person without saying the session is shutting down.
	it.each<{ name: string; hold: (h: Harness, reached: () => void, gate: Promise<void>) => void; images?: true }>([
		{
			name: "authorizes a named secret",
			hold: (h, reached, gate) => {
				vi.spyOn(h.s, "activateNamedSecret").mockImplementationOnce(async () => {
					reached();
					await gate;
					return undefined;
				});
			},
		},
		{
			name: "prepares an image",
			hold: (_h, reached, gate) => {
				const normalize = imageLoading.normalizeModelContextImages;
				vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(async (images, options) => {
					reached();
					await gate;
					return normalize(images, options);
				});
			},
			images: true,
		},
	])("hands back a prompt whose dispatch $name while dispose begins, naming the shutdown", async row => {
		const h = startSession([answer, answer], { settings: { "secrets.enabled": "on" } });
		await explicit(h.s, EARLIER);
		const reasons: string[] = [];
		h.s.setPromptDropped(prompt => reasons.push(prompt.reason ?? "none"));
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		row.hold(h, reached.resolve, gate.promise);
		const from = h.provider.requests.length;
		const prompting = settledAs(
			h.s.prompt(FIRST, {
				...PERSON,
				throwOnDrop: true,
				...(row.images ? { images: [PNG] } : { richText: [`${FIRST} `, { type: "secret", id: "deploy_token" }] }),
			}),
		);
		await reached.promise;
		h.s.beginDispose();
		gate.resolve();
		const outcome = await prompting;
		await h.s.waitForIdle();

		expect({ outcome, reasons, calls: h.provider.requests.length - from, saved: savedHolding(h, FIRST) }).toEqual({
			outcome: "dropped",
			reasons: [SESSION_DISPOSED_DROP_REASON],
			calls: 0,
			saved: 0,
		});
	});

	// Failure mode: dispose begins while a prompt's setup waits for MCP discovery: the setup still asks the closing
	// session's memory for its publication, which can repair and republish it.
	it("hands back a prompt whose setup waits for MCP discovery while dispose begins, publishing nothing", async () => {
		const h = startSession([answer, answer]);
		await explicit(h.s, EARLIER);
		const reasons: string[] = [];
		h.s.setPromptDropped(prompt => reasons.push(prompt.reason ?? "none"));
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		h.s.setPendingMCPDiscovery(async () => {
			reached.resolve();
			await gate.promise;
		});
		const published = vi.spyOn(SessionMemory.prototype, "ensurePublishedMemory");
		const from = h.provider.requests.length;
		const prompting = settledAs(h.s.prompt(FIRST, { ...PERSON, throwOnDrop: true }));
		await reached.promise;
		h.s.beginDispose();
		gate.resolve();
		const outcome = await prompting;
		await h.s.waitForIdle();

		expect({
			outcome,
			reasons,
			published: published.mock.calls.length,
			calls: h.provider.requests.length - from,
			saved: savedHolding(h, FIRST),
		}).toEqual({ outcome: "dropped", reasons: [SESSION_DISPOSED_DROP_REASON], published: 0, calls: 0, saved: 0 });
	});

	// Failure mode: dispose begins while a prompt's setup reads its @mentioned files, and the setup then starts the
	// deferred MCP discovery's connection pass on the closing session.
	it("hands back a prompt whose @mention read spans the start of dispose, starting no MCP discovery", async () => {
		const h = startSession([answer, answer]);
		await explicit(h.s, EARLIER);
		const reasons: string[] = [];
		h.s.setPromptDropped(prompt => reasons.push(prompt.reason ?? "none"));
		let discoveries = 0;
		h.s.setPendingMCPDiscovery(async () => {
			discoveries++;
		});
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		vi.spyOn(fileMentions, "generateFileMentionMessages").mockImplementationOnce(async () => {
			reached.resolve();
			await gate.promise;
			return [];
		});
		const prompting = settledAs(h.s.prompt(`${FIRST} @notes.md`, { ...PERSON, throwOnDrop: true }));
		await reached.promise;
		h.s.beginDispose();
		gate.resolve();
		const outcome = await prompting;
		await h.s.waitForIdle();

		expect({ outcome, reasons, discoveries }).toEqual({
			outcome: "dropped",
			reasons: [SESSION_DISPOSED_DROP_REASON],
			discoveries: 0,
		});
	});

	// Failure mode: a run that started without admission (an IRC wake) dequeues a follow-up while the startup-deferred
	// extensions still load; dispose begins while the follow-up's setup waits for that load, and the setup then starts
	// the deferred MCP discovery's connection pass on the closing session.
	it("starts no MCP discovery for a queued follow-up whose setup waits for the deferred extensions when dispose begins", async () => {
		const wakeStarted = Promise.withResolvers<void>();
		const wakeReply = Promise.withResolvers<void>();
		const h = startSession([answer, streamThen(wakeStarted, wakeReply.promise, stop), answer]);
		await explicit(h.s, EARLIER);
		const loadStarted = Promise.withResolvers<void>();
		const loaded = Promise.withResolvers<void>();
		h.s.setDeferredExtensionLoader(async () => {
			loadStarted.resolve();
			await loaded.promise;
		});
		let discoveries = 0;
		h.s.setPendingMCPDiscovery(async () => {
			discoveries++;
		});
		// Started and not awaited, as interactive startup starts it.
		void h.s.loadDeferredExtensions();
		await loadStarted.promise;
		const setupWaits = Promise.withResolvers<void>();
		const load = h.s.loadDeferredExtensions.bind(h.s);
		vi.spyOn(h.s, "loadDeferredExtensions").mockImplementation(() => {
			setupWaits.resolve();
			return load();
		});
		void h.s.deliverIrcMessage(peerMessage("peer-wake-while-extensions-load"));
		await wakeStarted.promise;
		await h.s.sendUserMessage(FIRST, { deliverAs: "followUp" });
		wakeReply.resolve();
		await setupWaits.promise;
		h.s.beginDispose();
		loaded.resolve();
		await h.s.waitForIdle();

		expect({
			discoveries,
			sent: h.provider.requests.filter(context => JSON.stringify(context).includes(FIRST)).length,
		}).toEqual({ discoveries: 0, sent: 0 });
	});

	/**
	 * One wait of a prompt's setup, held from the moment it starts (`reached`) until `gate`; `started` counts what the
	 * setup starts or commits after that wait. `capped` reaches the session's cost cap before the prompt.
	 */
	interface SetupWait {
		name: string;
		hold: (h: Harness, reached: () => void, gate: Promise<void>) => () => number;
		capped?: true;
	}
	/** The key lookup right after the pending bash results are flushed resolves `lookup()`: no credential when undefined. */
	function afterBashFlush(h: Harness, lookup: () => Promise<string | undefined>): void {
		vi.spyOn(BashRunner.prototype, "flushPending").mockImplementationOnce(async () => {
			vi.spyOn(h.modelRegistry, "getApiKey").mockImplementationOnce(lookup);
		});
	}
	const handoffReturn: SetupWait["hold"] = (_h, reached, gate) => {
		vi.spyOn(PrewalkCoordinator.prototype, "beginAutoTask").mockImplementationOnce(async () => {
			reached();
			await gate;
		});
		const planned = vi.spyOn(AutoParallelCoordinator.prototype, "start");
		const judged = vi.spyOn(PrewalkCoordinator.prototype, "classifyAuto");
		return () => planned.mock.calls.length + judged.mock.calls.length;
	};
	const SETUP_WAITS: SetupWait[] = [
		{
			name: "restores the retry fallback primary (a model switch follows)",
			hold: (_h, reached, gate) => {
				vi.spyOn(TurnRecovery.prototype, "maybeRestoreRetryFallbackPrimary").mockImplementationOnce(async () => {
					reached();
					await gate;
					return false;
				});
				const begun = vi.spyOn(PrewalkCoordinator.prototype, "beginAutoTask");
				return () => begun.mock.calls.length;
			},
		},
		{ name: "returns from an auto handoff (the auto-parallel plan and prewalk judge follow)", hold: handoffReturn },
		{
			name: "returns from an auto handoff on a capped session (the cost-cap notice and refusal follow)",
			hold: (h, reached, gate) => {
				handoffReturn(h, reached, gate);
				const refused = vi.spyOn(RefusalHold.prototype, "refuse");
				return () => refused.mock.calls.length + (h.s.costCapRefusal ? 1 : 0);
			},
			capped: true,
		},
		{
			name: "judges the task for auto-prewalk (the usage check follows)",
			hold: (_h, reached, gate) => {
				vi.spyOn(PrewalkCoordinator.prototype, "classifyAuto").mockImplementationOnce(async () => {
					reached();
					await gate;
					return undefined;
				});
				const checked = vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback");
				return () => checked.mock.calls.length;
			},
		},
		{
			name: "flushes pending bash results (the credential lookup follows)",
			hold: (h, reached, gate) => {
				vi.spyOn(BashRunner.prototype, "flushPending").mockImplementationOnce(async () => {
					reached();
					await gate;
				});
				const looked = vi.spyOn(h.modelRegistry, "getApiKey");
				return () => looked.mock.calls.length;
			},
		},
		{
			name: "looks up a missing credential (the credential fallback follows)",
			hold: (h, reached, gate) => {
				afterBashFlush(h, async () => {
					reached();
					await gate;
					return undefined;
				});
				const fellBack = vi.spyOn(TurnRecovery.prototype, "applyMissingCredentialFallback");
				return () => fellBack.mock.calls.length;
			},
		},
		{
			name: "falls back from a missing credential (plan-mode arming follows)",
			hold: (h, reached, gate) => {
				afterBashFlush(h, async () => undefined);
				vi.spyOn(TurnRecovery.prototype, "applyMissingCredentialFallback").mockImplementationOnce(async () => {
					reached();
					await gate;
					return true;
				});
				const armed = vi.spyOn(PrewalkCoordinator.prototype, "armPlanYoloIfNeeded");
				return () => armed.mock.calls.length;
			},
		},
		{
			name: "walks the credential fallback chain and finds no candidate (the missing-key error follows)",
			hold: (h, reached, gate) => {
				afterBashFlush(h, async () => undefined);
				vi.spyOn(TurnRecovery.prototype, "applyMissingCredentialFallback").mockImplementationOnce(async () => {
					reached();
					await gate;
					return false;
				});
				const armed = vi.spyOn(PrewalkCoordinator.prototype, "armPlanYoloIfNeeded");
				return () => armed.mock.calls.length;
			},
		},
	];

	// Failure mode: dispose begins during one of a prompt's setup waits, and the setup goes on to start or commit the
	// next step on the closing session: a model switch, the auto-parallel plan and prewalk judge, a cost-cap notice and
	// refusal, a usage check, a credential lookup or fallback, plan-mode arming.
	it.each(SETUP_WAITS)("hands back a prompt whose setup $name while dispose begins, starting nothing", async row => {
		const h = startSession([answer, answer]);
		await explicit(h.s, EARLIER);
		if (row.capped) {
			cfgSessionMaxCost.override(h.s.settings, 1);
			h.s.costGate.record(1.2);
		}
		const reasons: string[] = [];
		h.s.setPromptDropped(prompt => reasons.push(prompt.reason ?? "none"));
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const started = row.hold(h, reached.resolve, gate.promise);
		const from = h.provider.requests.length;
		const prompting = settledAs(h.s.prompt(FIRST, { ...PERSON, throwOnDrop: true }));
		await reached.promise;
		const before = started();
		h.s.beginDispose();
		gate.resolve();
		const outcome = await prompting;
		await h.s.waitForIdle();

		expect({ outcome, reasons, started: started() - before, calls: h.provider.requests.length - from }).toEqual({
			outcome: "dropped",
			reasons: [SESSION_DISPOSED_DROP_REASON],
			started: 0,
			calls: 0,
		});
	});

	// Control for the credential rows: on a live session, a prompt whose model has no credential and no fallback still
	// fails with the missing-key error.
	it("rejects a prompt whose model has no credential on a live session", async () => {
		const h = startSession([answer, answer]);
		await explicit(h.s, EARLIER);
		afterBashFlush(h, async () => undefined);
		const outcome = await settledAs(h.s.prompt(FIRST, { ...PERSON, throwOnDrop: true }));

		expect(outcome).toStartWith("Error: No API key found for ");
	});

	// Failure mode: a custom command still runs when dispose has finished, holding a signal nothing aborts, so it never
	// learns the session is gone; or dispose cancels it before session_shutdown, which must still reach a running command.
	it("cancels a custom command that still runs when dispose ends, after session_shutdown", async () => {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let signal: AbortSignal | undefined;
		let abortedAtShutdown: boolean | undefined;
		const held: LoadedCustomCommand = {
			path: "held",
			resolvedPath: "held",
			source: "bundled",
			command: {
				name: "held",
				description: "",
				execute: async (_args, ctx) => {
					signal = ctx.signal;
					entered.resolve();
					const aborted = Promise.withResolvers<never>();
					ctx.signal?.addEventListener("abort", () => aborted.reject(ctx.signal?.reason), { once: true });
					await Promise.race([gate.promise, aborted.promise]);
				},
			},
		};
		const { h } = await commandSession([answer, answer], [], { config: { customCommands: [held] } }, pi => {
			pi.on("session_shutdown", async () => {
				abortedAtShutdown = signal?.aborted === true;
			});
		});
		const from = h.provider.requests.length;
		const running = settledAs(h.s.prompt("/held", PERSON));
		await entered.promise;
		await h.s.dispose();
		const abortedAfterDispose = signal?.aborted === true;
		gate.resolve();
		const outcome = await running;

		expect({ abortedAtShutdown, abortedAfterDispose, outcome, calls: h.provider.requests.length - from }).toEqual({
			abortedAtShutdown: false,
			abortedAfterDispose: true,
			outcome: "sent",
			calls: 0,
		});
	});

	// Failure mode: a side turn started just before dispose begins sends its side request once its preparation ends,
	// after dispose began, though a session that is shutting down starts no side request.
	it("refuses a side turn whose preparation spans the start of dispose", async () => {
		const h = startSession([answer, answer]);
		await explicit(h.s, EARLIER);
		const sideFrom = h.provider.sideRequests.length;
		const asking = h.s.runEphemeralTurn({ promptText: SIDE_QUESTION, tools: false, origin: "outside" });
		h.s.beginDispose();
		const outcome = await asking.then(
			() => "answered",
			(error: unknown) => String(error),
		);

		expect({ outcome, sideCalls: h.provider.sideRequests.length - sideFrom }).toEqual({
			outcome: `Error: ${SESSION_DISPOSED_ERROR}`,
			sideCalls: 0,
		});
	});

	// Failure mode: a side turn entered after dispose began still prepares its memory request, which can repair the
	// published memory or record a refusal on the closing session, before it is refused.
	it("prepares no memory request for a side turn entered after beginDispose", async () => {
		const h = startSession([answer, answer]);
		await explicit(h.s, EARLIER);
		const prepared = vi.spyOn(SessionMemory.prototype, "prepareMemoryRequest");
		h.s.beginDispose();
		const outcome = await h.s.runEphemeralTurn({ promptText: SIDE_QUESTION, tools: false, origin: "outside" }).then(
			() => "answered",
			(error: unknown) => String(error),
		);

		expect({ outcome, prepared: prepared.mock.calls.length }).toEqual({
			outcome: `Error: ${SESSION_DISPOSED_ERROR}`,
			prepared: 0,
		});
	});

	// Failure mode: a tree navigation with a summary is still in its session_before_tree hook when dispose begins: its
	// summary request goes out after dispose began, and the navigation moves the closing session's tree.
	it("refuses a summarized tree navigation whose hook spans the start of dispose", async () => {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const { h } = await commandSession([answer, answer], [], {}, pi => {
			pi.on("session_before_tree", async () => {
				entered.resolve();
				await gate.promise;
			});
		});
		await explicit(h.s, EARLIER);
		const leaf = h.s.sessionManager.getLeafId();
		const sideFrom = h.provider.sideRequests.length;
		const navigating = h.s.navigateTree(userEntryId(h.s, EARLIER), { summarize: true });
		await entered.promise;
		h.s.beginDispose();
		gate.resolve();
		const outcome = await navigating.then(
			() => "navigated",
			(error: unknown) => String(error),
		);

		expect({
			outcome,
			sideCalls: h.provider.sideRequests.length - sideFrom,
			leafKept: h.s.sessionManager.getLeafId() === leaf,
		}).toEqual({ outcome: `Error: ${SESSION_DISPOSED_ERROR}`, sideCalls: 0, leafKept: true });
	});

	// Failure mode: the person cancels a summarized tree navigation with abortBranchSummary() while an extension's
	// session_before_tree handler runs, and the handler returns its summary anyway: the navigation saves that summary and
	// moves the tree.
	it("ends a summarized tree navigation cancelled during its hook, writing the hook's summary nowhere", async () => {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const { h } = await commandSession([answer, answer], [], {}, pi => {
			pi.on("session_before_tree", async () => {
				entered.resolve();
				await gate.promise;
				return { summary: { summary: "Summary an extension wrote" } };
			});
		});
		await explicit(h.s, EARLIER);
		await explicit(h.s, FIRST);
		const [leaf, entries, sideFrom] = [
			h.s.sessionManager.getLeafId(),
			h.s.sessionManager.getEntries().length,
			h.provider.sideRequests.length,
		];
		const navigating = h.s.navigateTree(userEntryId(h.s, EARLIER), { summarize: true });
		await entered.promise;
		h.s.abortBranchSummary();
		gate.resolve();
		const result = await navigating.catch((error: unknown) => String(error));

		const movable = await h.s.awaitProjectMoveSafePoint(new AbortController().signal).then(
			() => true,
			(error: unknown) => String(error),
		);

		expect({ result, ...treeAfter(h, sideFrom, leaf, entries), movable }).toEqual({
			result: { cancelled: true, aborted: true },
			sideCalls: 0,
			leafKept: true,
			saved: 0,
			movable: true,
		});
	});

	// Failure mode: a summarized tree navigation entered after dispose began still runs the extensions'
	// session_before_tree hooks on the closing session before it is refused.
	it("runs no tree hook for a summarized tree navigation entered after beginDispose", async () => {
		let treeHooks = 0;
		const { h } = await commandSession([answer, answer], [], {}, pi => {
			pi.on("session_before_tree", async () => {
				treeHooks++;
			});
		});
		await explicit(h.s, EARLIER);
		h.s.beginDispose();
		const outcome = await h.s.navigateTree(userEntryId(h.s, EARLIER), { summarize: true }).then(
			() => "navigated",
			(error: unknown) => String(error),
		);

		expect({ outcome, treeHooks }).toEqual({ outcome: `Error: ${SESSION_DISPOSED_ERROR}`, treeHooks: 0 });
	});

	/** Holds the session's next API key lookup until `gate` resolves; `reached` fires when it starts. */
	function holdKeyLookup(h: Harness) {
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const getApiKey = h.modelRegistry.getApiKey.bind(h.modelRegistry);
		vi.spyOn(h.modelRegistry, "getApiKey").mockImplementationOnce(async (model, sessionId) => {
			reached.resolve();
			await gate.promise;
			return getApiKey(model, sessionId);
		});
		return { reached: reached.promise, release: gate.resolve };
	}

	/**
	 * A session on a text-only model whose branch after EARLIER holds `images` images (one by default): a summary of that
	 * branch needs them described first. `vision` counts the description requests; with `hold`, the first one waits for
	 * `hold.gate`, and with `hold.every` each one does.
	 * `descriptions` is where every description request starts (its `prepare` starts them before its first await). With
	 * `ledger`, the session is persisted and its session manager journals the description's usage, as the SDK wires it.
	 */
	async function describingSession(
		hold?: { reached: () => void; gate: Promise<void>; every?: true },
		ledger = false,
		images = 1,
	) {
		const vision: Model[] = [];
		const textOnly: Model = { ...getBundledModel("anthropic", "claude-sonnet-4-5")!, input: ["text"] };
		// The descriptions read the session's registry and settings, which exist only once the session does.
		const built: { harness?: Harness } = {};
		const descriptions = new ImageDescriptions(() => {
			if (!built.harness) throw new Error("Expected the session");
			return {
				modelRegistry: built.harness.modelRegistry,
				settings: built.harness.settings,
				localProtocolOptions: { getArtifactsDir: () => harnessDir().path(), getSessionId: () => "test-session" },
				...(ledger ? { usageLedger: built.harness.s.sessionManager } : {}),
				completeImpl: (async (model: Model) => {
					vision.push(model);
					if (hold && vision.length === 1) hold.reached();
					if (hold && (hold.every || vision.length === 1)) await hold.gate;
					return text("A red square.");
				}) as unknown as typeof completeSimple,
			};
		});
		const h = startSession([answer, answer], {
			model: textOnly,
			config: { imageDescriptions: descriptions },
			...(ledger ? { sessionManager: "persisted" as const } : {}),
		});
		built.harness = h;
		await explicit(h.s, EARLIER);
		// Each further image is the same picture in another file: the PNG with one more byte after its end.
		const more = Array.from({ length: images - 1 }, (_, index) => ({
			...PNG,
			data: Buffer.concat([Buffer.from(PNG.data, "base64"), Buffer.from([index])]).toString("base64"),
		}));
		h.s.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: FIRST }, PNG, ...more],
			timestamp: Date.now(),
		});
		h.s.sessionManager.appendMessage(text("Reply about the image"));
		h.agent.replaceMessages(h.s.sessionManager.buildSessionContext().messages);
		return { h, vision, descriptions, textOnly };
	}

	/** What a summarized navigation left behind: side requests sent since `sideFrom`, the leaf, and the saved entries. */
	function treeAfter(h: Harness, sideFrom: number, leaf: string | null, entries: number) {
		return {
			sideCalls: h.provider.sideRequests.length - sideFrom,
			leafKept: h.s.sessionManager.getLeafId() === leaf,
			saved: h.s.sessionManager.getEntries().length - entries,
		};
	}

	// Failure mode: a summarized tree navigation is past its hook when dispose begins: its summary request (and, for a
	// branch with images and a text-only model, its image descriptions) goes out after dispose began, and the navigation
	// writes the summary into the closing session's tree.
	it("ends a summarized tree navigation whose key lookup spans the start of dispose, sending nothing", async () => {
		const h = startSession([answer, answer]);
		await explicit(h.s, EARLIER);
		await explicit(h.s, FIRST);
		const [leaf, entries, sideFrom] = [
			h.s.sessionManager.getLeafId(),
			h.s.sessionManager.getEntries().length,
			h.provider.sideRequests.length,
		];
		const lookup = holdKeyLookup(h);
		const navigating = h.s.navigateTree(userEntryId(h.s, EARLIER), { summarize: true });
		await lookup.reached;
		h.s.beginDispose();
		lookup.release();
		const result = await navigating.catch((error: unknown) => String(error));

		expect({ result, ...treeAfter(h, sideFrom, leaf, entries) }).toEqual({
			result: { cancelled: true, aborted: true },
			sideCalls: 0,
			leafKept: true,
			saved: 0,
		});
	});

	it("ends a summarized tree navigation of images whose key lookup spans the start of dispose, describing nothing", async () => {
		const { h, vision, descriptions } = await describingSession();
		const [leaf, entries, sideFrom] = [
			h.s.sessionManager.getLeafId(),
			h.s.sessionManager.getEntries().length,
			h.provider.sideRequests.length,
		];
		const lookup = holdKeyLookup(h);
		const prepared = vi.spyOn(descriptions, "prepare");
		const navigating = h.s.navigateTree(userEntryId(h.s, EARLIER), { summarize: true });
		await lookup.reached;
		h.s.beginDispose();
		lookup.release();
		const result = await navigating.catch((error: unknown) => String(error));

		expect({
			result,
			prepared: prepared.mock.calls.length,
			vision: vision.length,
			...treeAfter(h, sideFrom, leaf, entries),
		}).toEqual({
			result: { cancelled: true, aborted: true },
			prepared: 0,
			vision: 0,
			sideCalls: 0,
			leafKept: true,
			saved: 0,
		});
	});

	it("ends a summarized tree navigation whose image description spans the start of dispose, sending no summary", async () => {
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const { h } = await describingSession({ reached: reached.resolve, gate: gate.promise });
		const [leaf, entries, sideFrom] = [
			h.s.sessionManager.getLeafId(),
			h.s.sessionManager.getEntries().length,
			h.provider.sideRequests.length,
		];
		const navigating = h.s.navigateTree(userEntryId(h.s, EARLIER), { summarize: true });
		await reached.promise;
		h.s.beginDispose();
		gate.resolve();
		const result = await navigating.catch((error: unknown) => String(error));

		expect({ result, ...treeAfter(h, sideFrom, leaf, entries) }).toEqual({
			result: { cancelled: true, aborted: true },
			sideCalls: 0,
			leafKept: true,
			saved: 0,
		});
	});

	/** The person's next prompt, refused by the session's cost cap before its run starts; the cap is lifted after it. */
	async function refusedOverCostCap(h: Harness): Promise<boolean> {
		cfgSessionMaxCost.override(h.s.settings, 1);
		h.s.costGate.record(1.2);
		await h.s.prompt(NEXT, PERSON).catch(() => undefined);
		cfgSessionMaxCost.override(h.s.settings, 100);
		return h.s.costCapRefusal !== undefined;
	}

	/** A session past EARLIER and FIRST whose next summarized navigation waits in its key lookup until `release`. */
	async function keyLookupSession() {
		const h = startSession([answer, answer]);
		await explicit(h.s, EARLIER);
		await explicit(h.s, FIRST);
		const lookup = holdKeyLookup(h);
		return { h, reached: lookup.reached, release: lookup.release };
	}

	/** A session whose next summarized navigation waits in its first image description until `release`. */
	async function describingNavigationSession() {
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const { h } = await describingSession({ reached: reached.resolve, gate: gate.promise });
		return { h, reached: reached.promise, release: gate.resolve };
	}

	// Failure mode: a summarized tree navigation without authority passes the hold's check at its entry, the person's
	// prompt is refused while the navigation waits for its key lookup or an image description, and its summary request
	// still goes out; or the refusal also stops a summary the person asked for.
	it.each([
		{ name: "an automatic navigation's key lookup", origin: undefined, start: keyLookupSession, sent: false },
		{
			name: "an automatic navigation's image description",
			origin: undefined,
			start: describingNavigationSession,
			sent: false,
		},
		{ name: "an explicit navigation's key lookup", origin: "outside", start: keyLookupSession, sent: true },
	] as const)("sends the branch summary of $name only with authority after a refusal meanwhile", async row => {
		const { h, reached, release } = await row.start();
		const navigating = h.s.navigateTree(userEntryId(h.s, EARLIER), { summarize: true, origin: row.origin });
		await reached;
		const refused = await refusedOverCostCap(h);
		const [leaf, sideFrom] = [h.s.sessionManager.getLeafId(), h.provider.sideRequests.length];
		release();
		const result = await navigating.catch((error: unknown) => String(error));

		expect({
			refused,
			cancelled: typeof result === "string" ? result : result.cancelled,
			sideCalls: h.provider.sideRequests.length - sideFrom,
			leafKept: h.s.sessionManager.getLeafId() === leaf,
		}).toEqual({ refused: true, cancelled: !row.sent, sideCalls: row.sent ? 1 : 0, leafKept: !row.sent });
	});

	// Failure mode: an automatic summarized navigation has more images to describe than are described at once; the
	// person's prompt is refused while the first descriptions are out, and the descriptions queued behind them still go
	// out after the refusal.
	it("sends no image description queued behind the running ones of an automatic navigation after a refusal", async () => {
		// More than the four descriptions that run at once.
		const images = 6;
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const { h, vision } = await describingSession(
			{ reached: reached.resolve, gate: gate.promise, every: true },
			false,
			images,
		);
		const navigating = h.s.navigateTree(userEntryId(h.s, EARLIER), { summarize: true });
		await reached.promise;
		const refused = await refusedOverCostCap(h);
		const sentBefore = vision.length;
		gate.resolve();
		const result = await navigating.catch((error: unknown) => String(error));

		expect({ refused, result, queued: sentBefore < images, sentAfter: vision.length - sentBefore }).toEqual({
			refused: true,
			result: { cancelled: true },
			queued: true,
			sentAfter: 0,
		});
	});

	// Failure mode: a command the person runs starts a summarized tree navigation without awaiting it while an earlier
	// transition still runs; the navigation runs after the command's handler returned, and the refusal's hold cancels the
	// summary the person asked for.
	it("keeps the authority of a command whose summarized tree navigation waits behind an earlier transition", async () => {
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let blocking = true;
		const queued: { navigation?: Promise<{ cancelled: boolean }> } = {};
		const { h } = await commandSession([answer, refuse, answer], [], {}, pi => {
			pi.on("session_before_tree", async () => {
				if (!blocking) return;
				blocking = false;
				entered.resolve();
				await gate.promise;
			});
			pi.registerCommand("summarize-to", {
				handler: async (args, ctx) => {
					queued.navigation = ctx.navigateTree(args, { summarize: true });
				},
			});
		});
		await explicit(h.s, EARLIER);
		await refusedRun(h);
		const earlier = userEntryId(h.s, EARLIER);
		const moving = h.s.navigateTree(userEntryId(h.s, FIRST), {});
		await entered.promise;
		const sideFrom = h.provider.sideRequests.length;
		await h.s.prompt(`/summarize-to ${earlier}`, PERSON);
		gate.resolve();
		await moving;
		const outcome = await queued.navigation;

		expect({ outcome, sideCalls: h.provider.sideRequests.length - sideFrom }).toEqual({
			outcome: { cancelled: false },
			sideCalls: 1,
		});
	});

	// Failure mode: dispose begins while a prompt's setup waits for an image description, and the wait goes on: the
	// prompt hangs on the closing session until the description settles, or, aborted, fails instead of being handed back.
	it("hands back a prompt whose image-description wait spans the start of dispose, stopping the wait", async () => {
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const { h, descriptions } = await describingSession({ reached: reached.resolve, gate: gate.promise });
		const reasons: string[] = [];
		h.s.setPromptDropped(prompt => reasons.push(prompt.reason ?? "none"));
		const prepared = vi.spyOn(descriptions, "prepare");
		const prompting = settledAs(h.s.prompt(NEXT, { ...PERSON, throwOnDrop: true }));
		await reached.promise;
		const signal = prepared.mock.calls.at(-1)?.[2];
		h.s.beginDispose();
		const abortedAtOnset = signal?.aborted === true;
		gate.resolve();
		const outcome = await prompting;
		await h.s.waitForIdle();

		expect({ abortedAtOnset, outcome, reasons }).toEqual({
			abortedAtOnset: true,
			outcome: "dropped",
			reasons: [SESSION_DISPOSED_DROP_REASON],
		});
	});

	// Failure mode: a summarized tree navigation's summary request is in flight when dispose begins or the person cancels
	// it with abortBranchSummary(), and its provider completes it normally (its reply had already arrived): the navigation
	// writes the summary into the tree. The request's usage entry, which becomes the leaf under the old one, is the
	// request's spend; for dispose, the accepted limit for a request that started before it.
	it.each<{ name: string; stop: (h: Harness) => void }>([
		{ name: "dispose began", stop: h => h.s.beginDispose() },
		{ name: "it was cancelled with abortBranchSummary()", stop: h => h.s.abortBranchSummary() },
	])("ends a summarized tree navigation whose summary request completes after $name, writing nothing", async row => {
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		let summaries = 0;
		const h = startSession([answer, answer], {
			config: {
				sideStreamFn: (model, context) => {
					summaries++;
					const stream = new AssistantMessageEventStream();
					reached.resolve();
					void gate.promise.then(() => answer(stream, { model, context }));
					return stream;
				},
			},
		});
		await explicit(h.s, EARLIER);
		await explicit(h.s, FIRST);
		const branch = () =>
			h.s.sessionManager.getBranch().flatMap(entry => (entry.type === "model_usage" ? [] : [entry.id]));
		const [kept, entries] = [branch(), h.s.sessionManager.getEntries().length];
		const navigating = h.s.navigateTree(userEntryId(h.s, EARLIER), { summarize: true });
		await reached.promise;
		row.stop(h);
		gate.resolve();
		const result = await navigating.catch((error: unknown) => String(error));

		expect({
			result,
			summaries,
			branch: branch(),
			saved: h.s.sessionManager
				.getEntries()
				.slice(entries)
				.map(entry => entry.type),
		}).toEqual({ result: { cancelled: true, aborted: true }, summaries: 1, branch: kept, saved: ["model_usage"] });
	});

	// Failure mode: a description request that started before dispose writes its usage into the closed session after
	// dispose sealed it, or is not counted when it settled before the seal. Proof of an accepted limit, not a fix.
	// Settled while dispose closes the sealed session, #recordEntry drops the entry; #appendToSessionFile's own release
	// check also keeps it out of the file. Settled after dispose, appendModelUsage's owner check drops it, since dispose
	// cleared the session's index, and #recordEntry's release check stands behind that: no single line fails that order.
	// The settle waits on the pending description run, which races its timeout plus grace and settles long before it.
	it.each([
		{ name: "before dispose seals the session", settle: "beforeSeal" },
		{ name: "while dispose closes the sealed session", settle: "whileClosing" },
		{ name: "after dispose ended", settle: "afterDispose" },
	] as const)("journals a description started before dispose only when it settles $name", async row => {
		const reached = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const { h, descriptions, textOnly } = await describingSession(
			{ reached: reached.resolve, gate: gate.promise },
			true,
		);
		const file = h.s.sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		const leaf = h.s.sessionManager.getLeafId();
		const described = (entries: SessionEntry[]) =>
			entries.flatMap(entry =>
				entry.type === "model_usage" && entry.purpose === "image-describe"
					? [{ parentId: entry.parentId, usage: entry.usage !== undefined, completion: "completion" in entry }]
					: [],
			);
		const closing = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		if (row.settle === "whileClosing") {
			const close = h.s.sessionManager.close.bind(h.s.sessionManager);
			vi.spyOn(h.s.sessionManager, "close").mockImplementationOnce(async () => {
				closing.resolve();
				await closed.promise;
				return close();
			});
		}
		void h.s.navigateTree(userEntryId(h.s, EARLIER), { summarize: true }).catch(() => undefined);
		await reached.promise;
		h.s.beginDispose();
		let disposing: Promise<void> | undefined;
		let sealed: Buffer | undefined;
		if (row.settle === "whileClosing") {
			disposing = h.s.dispose();
			await closing.promise;
			sealed = await fs.promises.readFile(file);
		} else if (row.settle === "afterDispose") {
			await h.s.dispose();
			sealed = await fs.promises.readFile(file);
		}
		gate.resolve();
		await descriptions.prepare(
			[{ role: "user", content: [{ type: "text", text: FIRST }, PNG], timestamp: Date.now() }],
			textOnly,
		);
		const recorded = described(h.s.sessionManager.getEntries()).length;
		const unchanged = sealed && (await fs.promises.readFile(file)).equals(sealed);
		closed.resolve();
		await (disposing ?? h.s.dispose());
		const reopened = await SessionManager.open(file);
		const journaled = described(reopened.getEntries());
		await reopened.close();

		expect({ recorded, unchanged, journaled }).toEqual(
			row.settle === "beforeSeal"
				? { recorded: 1, unchanged: undefined, journaled: [{ parentId: leaf, usage: true, completion: false }] }
				: { recorded: 0, unchanged: true, journaled: [] },
		);
	});

	// Failure mode: an extension's user-authored message that asks for a turn is sent while the session is idle, and
	// dispose begins while a usage-aware fallback is decided: the turn's setup still runs on the closing session (memory
	// publication and recall, before_agent_start hooks) before the turn is refused.
	it("runs no setup for a user-authored custom message whose usage check commits a fallback after dispose began", async () => {
		const WAKE = "User text an extension sends to start a turn while dispose begins";
		let setupHooks = 0;
		const { h } = await commandSession([answer, answer], [], {}, pi => {
			pi.on("before_agent_start", async () => {
				setupHooks++;
			});
		});
		await explicit(h.s, EARLIER);
		const hooksBefore = setupHooks;
		const reached = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementationOnce(async () => {
			reached.resolve();
			await proceed.promise;
			return true;
		});
		const published = vi.spyOn(SessionMemory.prototype, "ensurePublishedMemory");
		const recalled = vi.spyOn(SessionTools.prototype, "buildSystemPromptForAgentStart");
		const prompted = vi.spyOn(h.agent, "prompt");
		const sending = h.s.sendCustomMessage(
			{ customType: "probe-wake", content: WAKE, display: true, attribution: "user" },
			{ triggerTurn: true },
		);
		await reached.promise;
		h.s.beginDispose();
		proceed.resolve();
		await sending;
		await h.s.waitForIdle();

		expect({
			setupHooks: setupHooks - hooksBefore,
			published: published.mock.calls.length,
			recalled: recalled.mock.calls.length,
			prompted: prompted.mock.calls.length,
		}).toEqual({ setupHooks: 0, published: 0, recalled: 0, prompted: 0 });
	});

	// Failure mode: a custom prompt with follow-ups that dispose ends in its setup comes back to the person without
	// saying the session is shutting down.
	it("hands back a custom prompt with follow-ups that dispose ends, naming the shutdown", async () => {
		const h = startSession([answer, answer]);
		await explicit(h.s, EARLIER);
		const dropped: Array<{ text: string; reason: string; followUps: number }> = [];
		h.s.setPromptDropped(prompt =>
			dropped.push({ text: prompt.text, reason: prompt.reason ?? "none", followUps: prompt.followUps?.length ?? 0 }),
		);
		const from = h.provider.requests.length;
		const prompting = settledAs(
			h.s.promptCustomMessage(
				{ customType: "late-custom", content: LATE_INPUT, display: true, attribution: "user" },
				{ followUps: [NEXT], throwOnDrop: true },
			),
		);
		h.s.beginDispose();
		const outcome = await prompting;
		await h.s.waitForIdle();

		expect({ outcome, dropped, calls: h.provider.requests.length - from }).toEqual({
			outcome: "dropped",
			dropped: [{ text: LATE_INPUT, reason: SESSION_DISPOSED_DROP_REASON, followUps: 1 }],
			calls: 0,
		});
	});
});

/**
 * The public calls that change the prompt generation and keep the session. `dropsNextTurn`: the call also drops the
 * pending next-turn messages, which belong to the transcript it replaces.
 */
const SUPERSEDERS: Array<{
	name: string;
	supersede: (h: Harness) => Promise<unknown>;
	waitsForTurn?: true;
	dropsNextTurn?: true;
}> = [
	{ name: "an abort", supersede: h => h.s.abort(), waitsForTurn: true },
	{ name: "a branch", supersede: h => h.s.branch(userEntryId(h.s, FIRST)), dropsNextTurn: true },
	{ name: "a fork", supersede: h => h.s.fork() },
	{ name: "a tree navigation", supersede: h => h.s.navigateTree(userEntryId(h.s, FIRST), {}) },
];

describe("a turn-triggering custom message superseded during its usage check", () => {
	const WAKE = "Notice an extension sent to start a turn";
	const carries = (value: unknown): boolean => JSON.stringify(value).includes(WAKE);

	// Failure mode: an extension's notice that asks for a turn is sent while the session is idle; an abort, a branch, a
	// fork or a tree navigation lands during the turn's usage check, and the notice is neither recorded, queued nor
	// held, so the model never reads it and the caller, told `false`, does not send it again.
	it.each(SUPERSEDERS)("keeps the message when $name supersedes its turn", async row => {
		// A whole-session fork copies the session file: an in-memory session has none to fork.
		const h = startSession([answer], { sessionManager: "persisted" });
		await explicit(h.s, EARLIER);
		await explicit(h.s, FIRST);

		const reached = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const check = TurnRecovery.prototype.maybeApplyUsageAwareFallback;
		vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementationOnce(async function (
			this: TurnRecovery,
			...args
		) {
			reached.resolve();
			await proceed.promise;
			return check.apply(this, args);
		});
		const sent = h.s.sendCustomMessage(
			{ customType: "probe-wake", content: WAKE, display: true },
			{ triggerTurn: true },
		);
		await reached.promise;
		const requestsBeforeSupersede = h.provider.requests.length;

		await row.supersede(h);
		proceed.resolve();
		await sent;
		await h.s.waitForIdle();
		const observed = {
			inTranscript: carries(h.s.messages),
			inSavedEntries: carries(h.s.sessionManager.getEntries()),
			inAgentQueues: carries([...h.agent.peekSteeringQueue(), ...h.agent.peekFollowUpQueue()]),
			requestsCarryingBeforeNext: h.provider.requests.slice(requestsBeforeSupersede).filter(carries).length,
		};
		await explicit(h.s, NEXT);

		const kept =
			observed.inTranscript ||
			observed.inSavedEntries ||
			observed.inAgentQueues ||
			observed.requestsCarryingBeforeNext > 0 ||
			carries(h.provider.requests.at(-1));
		expect({ row: row.name, kept }).toEqual({ row: row.name, kept: true });
	});
});

describe("next-turn messages a superseded turn took", () => {
	const CONTEXTS = ["First next-turn context an extension sent", "Second next-turn context an extension sent"];
	const PARKED = "Prompt parked in its setup after it took the next-turn messages";

	/**
	 * Leaves both next-turn messages pending behind the person's run, then parks the turn that takes them at its
	 * pre-prompt compaction, after its prompt-generation stamp and its take. Without `prompt` that turn is the hidden
	 * turn the messages ask for once the run ends; with it, a prompt sent with those options after the run.
	 */
	async function parkTaker(prompt?: PromptOptions) {
		const started = Promise.withResolvers<void>();
		const ended = Promise.withResolvers<void>();
		// A whole-session fork copies the session file: an in-memory session has none to fork.
		const h = startSession([answer, streamThen(started, ended.promise, stop), answer], {
			sessionManager: "persisted",
		});
		await explicit(h.s, EARLIER);
		const running = h.s.prompt(FIRST, PERSON);
		await started.promise;
		for (const content of CONTEXTS) {
			await h.s.sendCustomMessage(
				{ customType: "next-turn-context", content, display: false },
				{ deliverAs: "nextTurn", triggerTurn: prompt === undefined },
			);
		}
		const reached = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const compact = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
		vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementationOnce(async function (
			this: SessionMaintenance,
			...args
		) {
			reached.resolve();
			await proceed.promise;
			return compact.apply(this, args);
		});
		ended.resolve();
		const taking = prompt === undefined ? running : running.then(() => h.s.prompt(PARKED, prompt));
		await reached.promise;
		const from = h.provider.requests.length;
		return {
			h,
			resume: () => proceed.resolve(),
			settled: async () => {
				await running;
				await taking;
				await h.s.waitForIdle();
			},
			/** How many requests since the turn parked sent each message as new input. */
			sends: () =>
				CONTEXTS.map(
					content => h.provider.requests.slice(from).filter(request => newInput(request).includes(content)).length,
				),
		};
	}

	const TAKERS: Array<{ taker: string; prompt?: PromptOptions }> = [
		{ taker: "a hidden turn" },
		{ taker: "the person's prompt", prompt: PERSON },
	];

	// Failure mode: an abort, a fork or a tree navigation cancels a turn's setup after it took the pending next-turn
	// messages, and nothing puts them back: no later request sends them. Or a branch, which drops the pending messages
	// with the transcript it replaces, has them put back, so the branch's next request sends them, unlike pending
	// messages no turn took.
	it.each(
		TAKERS.flatMap(taker =>
			SUPERSEDERS.map(row => ({
				...taker,
				...row,
				outcome: row.dropsNextTurn ? "drops" : "keeps",
				sends: row.dropsNextTurn ? [0, 0] : [1, 1],
			})),
		),
	)("$outcome the next-turn messages $taker took when $name supersedes it", async row => {
		const parked = await parkTaker(row.prompt);
		const superseding = row.supersede(parked.h);
		// An abort waits for the hidden turn it stops to settle; every other call returns before that turn resumes.
		if (!row.waitsForTurn) await superseding;
		parked.resume();
		await superseding;
		await parked.settled();
		await explicit(parked.h.s, NEXT);

		expect({ row: `${row.taker}, ${row.name}`, sends: parked.sends() }).toEqual({
			row: `${row.taker}, ${row.name}`,
			sends: row.sends,
		});
	});

	// Failure mode: the person switches sessions while a turn that took the left session's next-turn messages is in its
	// setup; the turn ends after the switch dropped that session's pending messages and puts them back, so the next
	// request in the new session sends context from the session the person left. A switch that rolls back keeps them.
	it.each(
		TAKERS.flatMap(taker => [
			{ ...taker, name: "a switch to another session", target: targetSessionFile, switched: true, sends: [0, 0] },
			{ ...taker, name: "a switch that rolls back", target: foreignSessionFile, switched: false, sends: [1, 1] },
		]),
	)("sends the messages $taker took only in their own session after $name", async row => {
		const parked = await parkTaker(row.prompt);
		const switching = parked.h.s.switchSession(await row.target());
		// The switch's abort waits for a hidden turn it stops, not for a prompt still in its setup.
		if (row.prompt !== undefined) await switching;
		parked.resume();
		const switched = await switching;
		await parked.settled();
		await explicit(parked.h.s, NEXT);

		expect({ row: `${row.taker}, ${row.name}`, switched, sends: parked.sends() }).toEqual({
			row: `${row.taker}, ${row.name}`,
			switched: row.switched,
			sends: row.sends,
		});
	});

	// Failure mode: the turn sends the messages twice, or leaves them pending for the next request too.
	it.each(TAKERS)("sends each message once in $taker when nothing supersedes it", async row => {
		const parked = await parkTaker(row.prompt);
		parked.resume();
		await parked.settled();
		await explicit(parked.h.s, NEXT);

		expect(parked.sends()).toEqual([1, 1]);
	});

	// Failure mode: a refusal accepted during the turn's setup holds its claim, and the messages it took are lost
	// instead of put back for the person's next request.
	it.each<{ taker: string; prompt?: PromptOptions }>([
		{ taker: "a hidden turn" },
		{ taker: "an automatic prompt", prompt: {} },
	])("puts the messages back for the person's next request when a refusal holds the claim of $taker", async row => {
		const parked = await parkTaker(row.prompt);
		const { settled } = await refusedSideCall(parked.h);
		parked.resume();
		await parked.settled();
		await settled;
		await explicit(parked.h.s, NEXT);

		expect(parked.sends()).toEqual([1, 1]);
	});
});

describe("a session_stop continuation a hidden turn took", () => {
	const STOP_CONTEXT = "Context the session_stop hook left for a continuation";

	/**
	 * The person's FIRST runs and ends; the session_stop hook asks once for a continuation, and the hidden turn that takes
	 * it parks at its pre-prompt compaction.
	 */
	async function parkedContinuation() {
		let stops = 0;
		const provider = new Provider([answer]);
		const test = await createExtensionSession(
			pi =>
				pi.on("session_stop", () =>
					++stops === 1 ? { continue: true, additionalContext: STOP_CONTEXT } : undefined,
				),
			{
				tools: [probeTool],
				agent: { streamFn: provider.stream, convertToLlm },
				config: { sideStreamFn: provider.side },
			},
		);
		await initializeExtensions(test.session, {
			reportSendError: () => {},
			reportRuntimeError: () => {},
			trackExtensionSend: () => {},
		});
		const h: Harness = { ...test, s: test.session, provider };
		const reached = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		onDispose(() => proceed.resolve());
		const compact = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
		let setups = 0;
		vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementation(async function (
			this: SessionMaintenance,
			...args
		) {
			if (++setups === 2) {
				reached.resolve();
				await proceed.promise;
			}
			return compact.apply(this, args);
		});
		const running = h.s.prompt(FIRST, PERSON);
		await reached.promise;
		return { h, running, resume: () => proceed.resolve() };
	}

	// Failure mode: the person aborts while the hidden turn that took the stop hook's continuation is in its setup; the
	// setup returns after the abort cleared the pending continuations and puts the one it took back, so the person's
	// next request carries a continuation they stopped.
	it("drops the continuation when the person aborts during the hidden turn's setup", async () => {
		const { h, running, resume } = await parkedContinuation();
		const aborting = h.s.abort();
		resume();
		await aborting;
		await running;
		await h.s.waitForIdle();
		const from = h.provider.requests.length;
		await explicit(h.s, NEXT);

		expect(h.provider.requests.slice(from).map(request => occurrences(request, STOP_CONTEXT))).toEqual([0]);
	});

	const LATER = "Later request the person typed";

	/** A session whose session_stop hook asks once for a continuation; `onStop` runs as the hook answers. */
	async function stopHookSession(onStop: (h: Harness) => void): Promise<Harness> {
		let stops = 0;
		const provider = new Provider([answer]);
		const loaded: { h?: Harness } = {};
		const test = await createExtensionSession(
			pi =>
				pi.on("session_stop", () => {
					if (++stops !== 1 || !loaded.h) return undefined;
					onStop(loaded.h);
					return { continue: true, additionalContext: STOP_CONTEXT };
				}),
			{
				tools: [probeTool],
				agent: { streamFn: provider.stream, convertToLlm },
				config: { sideStreamFn: provider.side },
			},
		);
		await initializeExtensions(test.session, {
			reportSendError: () => {},
			reportRuntimeError: () => {},
			trackExtensionSend: () => {},
		});
		loaded.h = { ...test, s: test.session, provider };
		return loaded.h;
	}

	/** Holds at `gate` the next wait for the agent's run to settle: the one the queued continuation's hidden turn makes. */
	const holdSettleWait = (gate: SetupGate) => (h: Harness) => {
		const waitForIdle = h.agent.waitForIdle.bind(h.agent);
		vi.spyOn(h.agent, "waitForIdle").mockImplementationOnce(async () => {
			await gate.wait();
			return waitForIdle();
		});
	};

	// Failure mode: the person aborts while the hidden turn waits for the run it continues to settle; that wait ends
	// inside the abort's drain, before the abort drops the continuations, so the hidden turn takes the continuation and
	// runs a turn with it.
	it("runs no hidden turn when the person aborts while it waits for the run to settle", async () => {
		const settle = hold();
		const h = await stopHookSession(holdSettleWait(settle));
		const running = h.s.prompt(FIRST, PERSON);
		await settle.reached;
		const aborting = h.s.abort();
		settle.release();
		await aborting;
		await running;
		await h.s.waitForIdle();
		await explicit(h.s, NEXT);

		expect(h.provider.requests.map(request => occurrences(request, STOP_CONTEXT))).toEqual([0, 0]);
	});

	// Contrast: with no abort, the hidden turn that waited for the run to settle runs once with the continuation, which
	// NEXT's request then carries once in its history.
	it("runs the hidden turn once after it waited for the run to settle", async () => {
		const settle = hold();
		const h = await stopHookSession(holdSettleWait(settle));
		const running = h.s.prompt(FIRST, PERSON);
		await settle.reached;
		settle.release();
		await running;
		await h.s.waitForIdle();
		await explicit(h.s, NEXT);

		expect(h.provider.requests.map(request => occurrences(request, STOP_CONTEXT))).toEqual([0, 1, 1]);
	});

	/**
	 * FIRST runs and ends; the hidden turn that takes the stop hook's continuation finds no API key and leaves it for the
	 * person's next prompt. NEXT's setup takes it, then runs `nextSetup` at its pre-prompt compaction.
	 */
	async function continuationLeftForPerson(nextSetup: () => Promise<void>): Promise<Harness> {
		const h = await stopHookSession(stopped => {
			vi.spyOn(stopped.modelRegistry, "getApiKey").mockImplementationOnce(async () => undefined);
		});
		const compact = SessionMaintenance.prototype.runPrePromptCompactionIfNeeded;
		vi.spyOn(SessionMaintenance.prototype, "runPrePromptCompactionIfNeeded").mockImplementation(async function (
			this: SessionMaintenance,
			...args
		) {
			if (JSON.stringify(args[0]).includes(NEXT)) await nextSetup();
			return compact.apply(this, args);
		});
		await explicit(h.s, FIRST);
		return h;
	}

	// Failure mode: the person aborts while the setup of the prompt that took the continuation waits; the abort drops the
	// continuations still pending, and the setup, returning after it, puts the one it took back, so the person's later
	// request carries a continuation they stopped.
	it("drops the continuation when the person aborts the setup of the prompt that took it", async () => {
		const setup = hold();
		const h = await continuationLeftForPerson(setup.wait);
		const running = h.s.prompt(NEXT, PERSON);
		await setup.reached;
		await h.s.abort();
		setup.release();
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await explicit(h.s, LATER);

		expect(h.provider.requests.map(request => occurrences(request, STOP_CONTEXT))).toEqual([0, 0]);
	});

	// Contrast: a setup that ends with no run and no abort puts the continuation back for the person's next request.
	it("keeps the continuation for the next request when the setup of the prompt that took it fails", async () => {
		const h = await continuationLeftForPerson(async () => {
			throw new Error("pre-prompt compaction failed");
		});
		await h.s.prompt(NEXT, PERSON).catch(() => undefined);
		await h.s.waitForIdle();
		await explicit(h.s, LATER);

		expect(h.provider.requests.map(request => occurrences(request, STOP_CONTEXT))).toEqual([0, 1]);
	});
});

describe("a live history edit that removes the running prompt", () => {
	const label = (message: AgentMessage): string | undefined => {
		if (message.role === "assistant") return "reply";
		if (message.role !== "user") return undefined;
		const content = JSON.stringify(message.content);
		return [EARLIER, FIRST, EXPLICIT].find(text => content.includes(text)) ?? "user";
	};

	/** The transcript the next request is built from and the saved branch, as prompts and replies in order. */
	const recorded = (h: Harness) => ({
		transcript: h.s.messages.flatMap(message => label(message) ?? []),
		saved: h.s.sessionManager
			.getBranch()
			.flatMap(entry => (entry.type === "message" ? (label(entry.message) ?? []) : [])),
	});

	/**
	 * After an answered EARLIER, the person's FIRST runs: its request reaches the provider, which waits at `gate`, and
	 * the session has recorded FIRST.
	 */
	async function runningPrompt(waiting: (gate: SetupGate) => Turn) {
		const gate = hold();
		const h = startSession([answer, waiting(gate), answer], { sessionManager: "persisted" });
		await explicit(h.s, EARLIER);
		const saved = Promise.withResolvers<void>();
		const unsubscribe = h.s.subscribe(event => {
			if (event.type === "message_end" && label(event.message) === FIRST) saved.resolve();
		});
		const running = h.s.prompt(FIRST, PERSON);
		await gate.reached;
		await saved.promise;
		unsubscribe();
		return { h, gate, running };
	}

	const branchAtPrompt = (h: Harness) => h.s.branch(userEntryId(h.s, FIRST));

	// Failure mode: a branch or tree navigation while the person's request waits cuts the prompt its run recorded at the
	// claim; the provider then accepts the request, and the reply is recorded without the prompt it answers.
	it.each<{ name: string; edit: (h: Harness) => Promise<unknown>; followUp?: true }>([
		{ name: "a branch at it", edit: branchAtPrompt },
		{ name: "a tree navigation to it", edit: h => h.s.navigateTree(userEntryId(h.s, FIRST), {}) },
		{ name: "a branch at it with a follow-up queued", edit: branchAtPrompt, followUp: true },
	])("records the running prompt once ahead of its accepted reply after $name", async row => {
		const { h, gate, running } = await runningPrompt(writtenThenAborted);
		if (row.followUp) await h.s.followUp(EXPLICIT, undefined, PERSON);
		await row.edit(h);
		gate.release();
		await running;
		await h.s.waitForIdle();

		const order = [EARLIER, "reply", FIRST, "reply", ...(row.followUp ? [EXPLICIT, "reply"] : [])];
		expect(recorded(h)).toEqual({ transcript: order, saved: order });
	});

	// Failure mode: the prompt is recorded twice when no history edit removed it.
	it.each<{ name: string; edit?: (h: Harness) => Promise<unknown> }>([
		{ name: "no history edit" },
		{ name: "a whole-session fork, which keeps it", edit: h => h.s.fork() },
	])("records the running prompt once ahead of its reply after $name", async row => {
		const { h, gate, running } = await runningPrompt(writtenThenAborted);
		await row.edit?.(h);
		gate.release();
		await running;
		await h.s.waitForIdle();

		const order = [EARLIER, "reply", FIRST, "reply"];
		expect(recorded(h)).toEqual({ transcript: order, saved: order });
	});

	/** The provider accepts the request (its stream starts), waits at `gate`, then answers. */
	const acceptedThenAnswered =
		(gate: SetupGate): Turn =>
		async (stream, call) => {
			stream.push({ type: "start", partial: text("") });
			await gate.wait();
			stop(stream, call);
		};

	/** The saved reply ahead of the user entry holding `value`. */
	function replyBefore(s: AgentSession, value: string): string {
		const branch = s.sessionManager.getBranch();
		const prompt = userEntryId(s, value);
		const entry = branch
			.slice(
				0,
				branch.findIndex(candidate => candidate.id === prompt),
			)
			.findLast(candidate => candidate.type === "message" && candidate.message.role === "assistant");
		if (!entry) throw new Error(`Expected a saved reply ahead of ${value}`);
		return entry.id;
	}

	// Failure mode: the provider accepted the request before a tree navigation moved the history off the running prompt,
	// and the reply is recorded on the selected branch without the prompt it answers, so a resume and the next request
	// show an answer to a question the history never asked.
	it.each([
		{ ends: "while the navigation awaits the secrets load", inWindow: true, target: "the running prompt" },
		{ ends: "after the navigation", inWindow: false, target: "the running prompt" },
		{ ends: "while the navigation awaits the secrets load", inWindow: true, target: "the reply before it" },
		{ ends: "after the navigation", inWindow: false, target: "the reply before it" },
	])("records the running prompt once ahead of a reply that ends $ends, after a navigation to $target", async row => {
		const { h, gate, running } = await runningPrompt(acceptedThenAnswered);
		const target = row.target === "the running prompt" ? userEntryId(h.s, FIRST) : replyBefore(h.s, FIRST);
		if (row.inWindow) {
			const parked = Promise.withResolvers<void>();
			const proceed = Promise.withResolvers<void>();
			const load = SessionSecrets.prototype.load;
			vi.spyOn(SessionSecrets.prototype, "load").mockImplementationOnce(async function (
				this: SessionSecrets,
				...args
			) {
				parked.resolve();
				await proceed.promise;
				return load.apply(this, args);
			});
			const navigating = h.s.navigateTree(target, {});
			await parked.promise;
			const replySaved = Promise.withResolvers<void>();
			h.s.sessionManager.onEntryAppended = entry => {
				if (entry.type === "message" && entry.message.role === "assistant") replySaved.resolve();
			};
			gate.release();
			await replySaved.promise;
			h.s.sessionManager.onEntryAppended = undefined;
			proceed.resolve();
			await navigating;
		} else {
			await h.s.navigateTree(target, {});
			gate.release();
		}
		await running;
		await h.s.waitForIdle();

		const order = [EARLIER, "reply", FIRST, "reply"];
		expect(recorded(h)).toEqual({ transcript: order, saved: order });
	});

	// Failure mode: a run that records no reply to its accepted request, or no accepted request at all, records its
	// prompt again on the branch a tree navigation selected.
	it.each<{
		name: string;
		waiting: (gate: SetupGate) => Turn;
		end: (h: Harness, gate: SetupGate) => Promise<unknown>;
	}>([
		{
			name: "an abort of a request the provider accepted before the navigation",
			waiting:
				gate =>
				async (stream, { options }) => {
					stream.push({ type: "start", partial: text("") });
					options?.signal?.addEventListener(
						"abort",
						() => stream.push({ type: "error", reason: "aborted", error: text("", "aborted") }),
						{ once: true },
					);
					await gate.wait();
				},
			end: async (h, gate) => {
				const aborting = h.s.abort();
				gate.release();
				await aborting;
			},
		},
		{
			name: "a refusal before the provider accepted the request",
			waiting: gate => async (stream, call) => {
				await gate.wait();
				refuse(stream, call);
			},
			end: async (_h, gate) => gate.release(),
		},
	])("records nothing new when $name ends the run after a tree navigation to it", async row => {
		const { h, gate, running } = await runningPrompt(row.waiting);
		await h.s.navigateTree(userEntryId(h.s, FIRST), {});
		await row.end(h, gate);
		await running.catch(() => undefined);
		await h.s.waitForIdle();

		const prompts = recorded(h);
		expect({
			transcript: prompts.transcript.filter(entry => entry !== "reply"),
			saved: prompts.saved.filter(entry => entry !== "reply"),
		}).toEqual({ transcript: [EARLIER], saved: [EARLIER] });
	});

	// Failure mode: the provider accepts the request after a tree navigation to its prompt took the prompt back into the
	// editor, and an abort ends the run: the acceptance committed the prompt, yet the selected history lacks it.
	it("records the prompt the provider accepts after a tree navigation to it, whose draft stays in the editor, before an abort", async () => {
		const { h, gate, running } = await runningPrompt(gate => async (stream, { options }) => {
			await gate.wait();
			options?.signal?.addEventListener(
				"abort",
				() => stream.push({ type: "error", reason: "aborted", error: text("", "aborted") }),
				{ once: true },
			);
			stream.push({ type: "start", partial: text("") });
		});
		const { editorText } = await h.s.navigateTree(userEntryId(h.s, FIRST), {});
		const accepted = Promise.withResolvers<void>();
		const unsubscribe = h.s.subscribe(event => {
			if (event.type === "message_start" && event.message.role === "assistant") accepted.resolve();
		});
		gate.release();
		await accepted.promise;
		unsubscribe();
		await h.s.abort();
		await running.catch(() => undefined);
		await h.s.waitForIdle();

		const prompts = recorded(h);
		expect({
			transcript: prompts.transcript.filter(entry => entry !== "reply"),
			saved: prompts.saved.filter(entry => entry !== "reply"),
			draft: editorText,
		}).toEqual({ transcript: [EARLIER, FIRST], saved: [EARLIER, FIRST], draft: FIRST });
	});

	// Failure mode: a request the provider never accepted records the prompt a live branch removed, though no reply
	// answers it there.
	it.each<{
		name: string;
		waiting: (gate: SetupGate) => Turn;
		end: (h: Harness, gate: SetupGate) => Promise<unknown>;
	}>([
		{
			name: "an abort",
			waiting: writtenThenAborted,
			end: async (h, gate) => {
				const aborting = h.s.abort();
				gate.release();
				await aborting;
			},
		},
		{
			name: "a refusal",
			waiting: gate => async (stream, call) => {
				await gate.wait();
				refuse(stream, call);
			},
			end: async (_h, gate) => gate.release(),
		},
	])("leaves the running prompt out of the selected history when $name ends it after a branch at it", async row => {
		const { h, gate, running } = await runningPrompt(row.waiting);
		await branchAtPrompt(h);
		await row.end(h, gate);
		await running.catch(() => undefined);
		await h.s.waitForIdle();

		const prompts = recorded(h);
		expect({
			transcript: prompts.transcript.filter(entry => entry !== "reply"),
			saved: prompts.saved.filter(entry => entry !== "reply"),
		}).toEqual({ transcript: [EARLIER], saved: [EARLIER] });
	});

	// Failure mode: a branch or tree navigation moves the history while the running prompt's input is being recorded:
	// the prompt is saved where the edit lands but left out of the transcript the edit rebuilds, so the accepted reply is
	// recorded there without the prompt it answers and the next request is built without it.
	it.each<{ name: string; edit: (h: Harness) => Promise<unknown> }>([
		{ name: "a tree navigation", edit: h => h.s.navigateTree(userEntryId(h.s, EARLIER), {}) },
		{ name: "a branch", edit: h => h.s.branch(userEntryId(h.s, EARLIER)) },
	])(
		"records the running prompt once ahead of its accepted reply when $name lands as the prompt is recorded",
		async row => {
			const gate = hold();
			const h = startSession([answer, writtenThenAborted(gate), answer], { sessionManager: "persisted" });
			await explicit(h.s, EARLIER);
			const recordedFirst = Promise.withResolvers<void>();
			let firstRecorded = false;
			h.s.subscribe(event => {
				if (event.type !== "message_end" || label(event.message) !== FIRST) return;
				firstRecorded = true;
				recordedFirst.resolve();
			});
			const running = h.s.prompt(FIRST, PERSON);
			await gate.reached;
			// The window this test needs: the request reached the provider before the session recorded its prompt.
			expect(firstRecorded).toBe(false);
			// Parks the edit after it moved the session's leaf and before it rebuilds the transcript from there.
			const parked = Promise.withResolvers<void>();
			const proceed = Promise.withResolvers<void>();
			const load = SessionSecrets.prototype.load;
			vi.spyOn(SessionSecrets.prototype, "load").mockImplementationOnce(async function (
				this: SessionSecrets,
				...args
			) {
				parked.resolve();
				await proceed.promise;
				return load.apply(this, args);
			});
			const editing = row.edit(h);
			await parked.promise;
			await recordedFirst.promise;
			proceed.resolve();
			await editing;
			gate.release();
			await running;
			await h.s.waitForIdle();

			expect(recorded(h)).toEqual({ transcript: [FIRST, "reply"], saved: [FIRST, "reply"] });
		},
	);

	/** The provider declines the request itself with a content refusal: the session writes a report of it. */
	const contentRefusal: Turn = stream =>
		stream.push({
			type: "error",
			reason: "error",
			error: { ...reply([], "error"), stopDetails: { type: "refusal" }, errorMessage: "Refusal" },
		});

	// Failure mode: the running prompt is recorded while an earlier save still waits for its write, and a tree
	// navigation lands before the prompt's own save: that save is dropped with the history the navigation left, so
	// neither the transcript nor the saved branch holds the prompt the accepted reply answers.
	it("records the running prompt once ahead of its accepted reply when a tree navigation drops its save", async () => {
		const gate = hold();
		const h = startSession([answer, contentRefusal, writtenThenAborted(gate), answer], {
			sessionManager: "persisted",
			settings: { "retry.enabled": false },
		});
		await explicit(h.s, EARLIER);
		// Holds the write of the refusal's report, and every save queued behind it.
		const reportDir = h.s.sessionManager.getArtifactsDir();
		const writing = Promise.withResolvers<void>();
		const written = Promise.withResolvers<void>();
		const mkdir = fs.promises.mkdir;
		vi.spyOn(fs.promises, "mkdir").mockImplementation(async function (this: typeof fs.promises, ...args) {
			if (args[0] === reportDir) {
				writing.resolve();
				await written.promise;
			}
			await mkdir.apply(this, args);
		});
		await h.s.prompt("Request the provider declines", PERSON);
		await writing.promise;
		const recordedFirst = Promise.withResolvers<void>();
		h.s.subscribe(event => {
			if (event.type === "message_end" && label(event.message) === FIRST) recordedFirst.resolve();
		});
		const running = h.s.prompt(FIRST, PERSON);
		await gate.reached;
		await recordedFirst.promise;
		await h.s.navigateTree(userEntryId(h.s, EARLIER), {});
		written.resolve();
		gate.release();
		await running;
		await h.s.waitForIdle();

		expect(recorded(h)).toEqual({ transcript: [FIRST, "reply"], saved: [FIRST, "reply"] });
	});

	// Failure mode: the reply ends while a tree navigation awaits, and its save waits behind an earlier one until the
	// navigation rebuilt the transcript: the file records the prompt again ahead of the reply, but the next request is
	// built without either, and no event shows the person the prompt recorded again, or two events show it. The provider
	// accepts the request before the navigation, or only after the navigation moved the history.
	it.each(["before", "after"] as const)(
		"sends the running prompt ahead of a reply whose save waits past the navigation's rebuild, accepted %s it",
		async acceptance => {
			const DECLINED = "Request the provider declines";
			const LIVE_REPLY = "Answer the running prompt finished with";
			const gate = hold();
			const answersLive: Turn = async stream => {
				if (acceptance === "before") stream.push({ type: "start", partial: text("") });
				await gate.wait();
				if (acceptance === "after") stream.push({ type: "start", partial: text("") });
				stream.push({ type: "done", reason: "stop", message: text(LIVE_REPLY) });
			};
			const h = startSession([answer, contentRefusal, answersLive, answer], {
				sessionManager: "persisted",
				settings: { "retry.enabled": false },
			});
			await explicit(h.s, EARLIER);
			// Holds the write of the refusal's report, and every save queued behind it.
			const reportDir = h.s.sessionManager.getArtifactsDir();
			const writing = Promise.withResolvers<void>();
			const written = Promise.withResolvers<void>();
			const mkdir = fs.promises.mkdir;
			vi.spyOn(fs.promises, "mkdir").mockImplementation(async function (this: typeof fs.promises, ...args) {
				if (args[0] === reportDir) {
					writing.resolve();
					await written.promise;
				}
				await mkdir.apply(this, args);
			});
			await h.s.prompt(DECLINED, PERSON);
			await writing.promise;
			const target = replyBefore(h.s, DECLINED);
			const shownBy: string[] = [];
			h.s.subscribe(event => {
				if (event.type === "transcript_rewritten") shownBy.push(event.type);
				if (event.type !== "message_start" && event.type !== "message_end") return;
				if (event.message.role === "user" && JSON.stringify(event.message.content).includes(FIRST)) {
					shownBy.push(event.type);
				}
			});
			const accepted = streamed(h, "accepted");
			const running = h.s.prompt(FIRST, PERSON);
			await gate.reached;
			// The loop hands the provider's start to the session later: only the session's own event shows the acceptance.
			if (acceptance === "before") await accepted;
			const parked = Promise.withResolvers<void>();
			const proceed = Promise.withResolvers<void>();
			const load = SessionSecrets.prototype.load;
			vi.spyOn(SessionSecrets.prototype, "load").mockImplementationOnce(async function (
				this: SessionSecrets,
				...args
			) {
				parked.resolve();
				await proceed.promise;
				return load.apply(this, args);
			});
			// The navigation moves the history before this load, so a start pushed after the gate is accepted after the move.
			const navigating = h.s.navigateTree(target, {});
			await parked.promise;
			const replied = Promise.withResolvers<void>();
			const unsubscribe = h.s.subscribe(event => {
				if (event.type === "message_end" && event.message.role === "assistant") replied.resolve();
			});
			gate.release();
			await replied.promise;
			unsubscribe();
			const shownBefore = shownBy.length;
			proceed.resolve();
			await navigating;
			written.resolve();
			await running;
			await h.s.waitForIdle();
			const from = h.provider.requests.length;
			await explicit(h.s, NEXT);
			const next = h.provider.requests[from];
			const sent = serialized(next);

			expect({
				counts: [FIRST, LIVE_REPLY].map(value => occurrences(next, value)),
				ahead: sent.indexOf(FIRST) < sent.indexOf(LIVE_REPLY) && sent.indexOf(LIVE_REPLY) < sent.indexOf(NEXT),
				shownBy: shownBy.slice(shownBefore),
			}).toEqual({ counts: [1, 1], ahead: true, shownBy: ["transcript_rewritten"] });
		},
	);

	/** A switch to a session recorded in another directory: it aborts the running prompt, then is refused and rolled back. */
	async function rollBackSwitch(h: Harness, gate: SetupGate): Promise<void> {
		const switching = h.s.switchSession(await foreignSessionFile());
		gate.release();
		expect(await switching).toBe(false);
	}

	// Failure mode: a session switch that fails after a live tree navigation removed the running prompt rolls the session
	// back to a selected branch that holds the prompt again while the transcript does not: the next request is built
	// without the prompt, and a reload of the session file brings it back.
	it.each<{
		name: string;
		navigate: boolean;
		end: (h: Harness, gate: SetupGate) => Promise<unknown>;
		prompts: string[];
	}>([
		{
			name: "a switch that rolls back after a tree navigation to it",
			navigate: true,
			end: (h, gate) => rollBackSwitch(h, gate),
			prompts: [EARLIER],
		},
		{
			name: "an abort after a tree navigation to it",
			navigate: true,
			end: async (h, gate) => {
				const aborting = h.s.abort();
				gate.release();
				await aborting;
			},
			prompts: [EARLIER],
		},
		{
			name: "a switch that rolls back",
			navigate: false,
			end: (h, gate) => rollBackSwitch(h, gate),
			prompts: [EARLIER, FIRST],
		},
	])("keeps the selected history and the transcript in step when $name stops the running prompt", async row => {
		const { h, gate, running } = await runningPrompt(writtenThenAborted);
		if (row.navigate) await h.s.navigateTree(userEntryId(h.s, FIRST), {});
		await row.end(h, gate);
		await running.catch(() => undefined);
		await h.s.waitForIdle();

		const prompts = recorded(h);
		expect({
			transcript: prompts.transcript.filter(entry => entry !== "reply"),
			saved: prompts.saved.filter(entry => entry !== "reply"),
		}).toEqual({ transcript: row.prompts, saved: row.prompts });
	});

	/** A turn that calls the probe tool under call id `id`. */
	const callsProbe =
		(id: string): Turn =>
		stream => {
			const toolCall: ToolCall = { type: "toolCall", id, name: "probe", arguments: {} };
			const message = reply([toolCall], "toolUse");
			stream.push({ type: "start", partial: message });
			stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
			stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
			stream.push({ type: "done", reason: "toolUse", message });
		};

	/** The request waits at `gate` once it reached the provider, then is refused. */
	const refusedAt =
		(gate: SetupGate): Turn =>
		async (stream, call) => {
			await gate.wait();
			refuse(stream, call);
		};

	const OWN_INPUT = "Request an extension relayed for an outside caller";
	const TOOL_CONTEXT = "Context a hook added to the probe's call";
	const DIRECTIVE = "Directive the host queued as a hidden follow-up";
	const RECALL_NOTICE = "Memory recall changes prepared for the running prompt";

	/**
	 * The input a run answers, by its content: a prompt, a follow-up, a peer's message, a keyword's notice, the context
	 * a tool batch adds after its results, a background notice, a prompt's memory-recall notice, input a refusal held.
	 */
	const input = (content: unknown): string | undefined => {
		const serializedContent = JSON.stringify(content);
		if (serializedContent.includes(PEER_MESSAGE)) return "peer";
		if (serializedContent.includes(ULTRATHINK_TEXT)) return "notice";
		if (serializedContent.includes(TOOL_CONTEXT)) return "context";
		if (serializedContent.includes(MCP_MARKER)) return "background";
		if (serializedContent.includes(RECALL_NOTICE)) return "recall";
		return [EARLIER, FIRST, NEXT, EXPLICIT, OWN_INPUT, DIRECTIVE, HELD_USER_TEXT, HELD_NEXT_TURN].find(value =>
			serializedContent.includes(value),
		);
	};

	/** A record as a label: the input a run answers, a turn calling the probe, its result, a reply. */
	const step = (message: AgentMessage): string | undefined => {
		if (message.role === "toolResult") return "result";
		if (message.role === "assistant")
			return message.content.some(part => part.type === "toolCall") ? "call" : "reply";
		// A request sends a keyword's notice as a developer message.
		if (message.role !== "user" && message.role !== "custom" && message.role !== "developer") return undefined;
		return input(message.content);
	};

	/** A saved branch as records in order. */
	const savedSteps = (manager: SessionManager): string[] =>
		manager.getBranch().flatMap(entry => {
			if (entry.type === "message") return step(entry.message) ?? [];
			return entry.type === "custom_message" ? (input(entry.content) ?? []) : [];
		});

	/** The transcript the next request is built from and the saved branch, as records in order. */
	const steps = (h: Harness) => ({
		transcript: h.s.messages.flatMap(message => step(message) ?? []),
		saved: savedSteps(h.s.sessionManager),
	});

	/** The saved turn that calls the probe first. */
	function firstCall(s: AgentSession): string {
		const entry = s.sessionManager
			.getBranch()
			.find(
				candidate =>
					candidate.type === "message" &&
					candidate.message.role === "assistant" &&
					candidate.message.content.some(part => part.type === "toolCall"),
			);
		if (!entry) throw new Error("Expected a saved turn that calls the probe");
		return entry.id;
	}

	/**
	 * Starts a run with `start` whose earlier requests call the probe and whose later request waits at `gate` once it
	 * reached the provider. Returns the run once the session saved what came before that request.
	 */
	async function laterRequestHeld(h: Harness, gate: SetupGate, start: () => Promise<unknown>) {
		const running = start();
		await gate.reached;
		await h.s.settleInFlightMessagePersistence();
		return { running };
	}

	/** A hook gives each tool call TOOL_CONTEXT, which the loop adds after the batch's results. */
	function addToolContext(h: Harness): void {
		const beforeToolCall = h.agent.beforeToolCall;
		h.agent.beforeToolCall = async (context, signal) => ({
			...(await beforeToolCall?.(context, signal)),
			additionalContext: TOOL_CONTEXT,
		});
	}

	// Failure mode: a branch or tree navigation while a later request of the run waits leaves the selected history without
	// what that request answers (the prompt, the follow-up that started the run, a keyword's notice or the peer's message,
	// the turn that called the probe, the probe's result), and the reply is recorded there alone: a resume and the next
	// request show an answer to history they do not hold.
	it.each<{
		name: string;
		earlier?: true;
		turns: (gate: SetupGate) => Turn[];
		start: (h: Harness) => Promise<unknown>;
		edit?: (h: Harness) => Promise<unknown>;
		chain: string[];
	}>([
		{
			name: "no history edit",
			turns: gate => [callsProbe("probe-1"), writtenThenAborted(gate), answer],
			start: h => h.s.prompt(FIRST, PERSON),
			chain: [FIRST, "call", "result", "reply"],
		},
		{
			name: "a branch at the prompt",
			turns: gate => [callsProbe("probe-1"), writtenThenAborted(gate), answer],
			start: h => h.s.prompt(FIRST, PERSON),
			edit: h => h.s.branch(userEntryId(h.s, FIRST)),
			chain: [FIRST, "call", "result", "reply"],
		},
		{
			name: "a tree navigation to the prompt",
			turns: gate => [callsProbe("probe-1"), writtenThenAborted(gate), answer],
			start: h => h.s.prompt(FIRST, PERSON),
			edit: h => h.s.navigateTree(userEntryId(h.s, FIRST), {}),
			chain: [FIRST, "call", "result", "reply"],
		},
		{
			name: "a branch at the request ahead of a peer's message that woke the run",
			earlier: true,
			turns: gate => [answer, callsProbe("probe-1"), writtenThenAborted(gate), answer],
			start: h => h.s.deliverIrcMessage(peerMessage("peer-wakes-chain")),
			edit: h => h.s.branch(userEntryId(h.s, EARLIER)),
			chain: ["peer", "call", "result", "reply"],
		},
		{
			name: "a tree navigation to the run's first tool call",
			turns: gate => [callsProbe("probe-1"), callsProbe("probe-2"), writtenThenAborted(gate), answer],
			start: h => h.s.prompt(FIRST, PERSON),
			edit: h => h.s.navigateTree(firstCall(h.s), {}),
			chain: [FIRST, "call", "result", "call", "result", "reply"],
		},
		{
			name: "a branch at a follow-up that started the run",
			turns: gate => [callsProbe("probe-1"), writtenThenAborted(gate), answer],
			start: h => h.s.followUp(EXPLICIT, undefined, PERSON),
			edit: h => h.s.branch(userEntryId(h.s, EXPLICIT)),
			chain: [EXPLICIT, "call", "result", "reply"],
		},
		{
			name: "a branch ahead of a prompt whose keyword adds a notice",
			earlier: true,
			turns: gate => [answer, callsProbe("probe-1"), writtenThenAborted(gate), answer],
			start: h => h.s.prompt(`${FIRST}, ultrathink`, PERSON),
			edit: h => h.s.branch(userEntryId(h.s, EARLIER)),
			chain: ["notice", FIRST, "call", "result", "reply"],
		},
		{
			name: "no history edit, with a tool call a hook gives context",
			turns: gate => [callsProbe("probe-1"), writtenThenAborted(gate), answer],
			start: h => {
				addToolContext(h);
				return h.s.prompt(FIRST, PERSON);
			},
			chain: [FIRST, "call", "result", "context", "reply"],
		},
		{
			name: "a branch at the prompt whose tool call a hook gives context",
			turns: gate => [callsProbe("probe-1"), writtenThenAborted(gate), answer],
			start: h => {
				addToolContext(h);
				return h.s.prompt(FIRST, PERSON);
			},
			edit: h => h.s.branch(userEntryId(h.s, FIRST)),
			chain: [FIRST, "call", "result", "context", "reply"],
		},
	])("records the run's earlier records once ahead of its later reply after $name", async row => {
		const gate = hold();
		const h = startSession(row.turns(gate), { sessionManager: "persisted" });
		if (row.earlier) await explicit(h.s, EARLIER);
		const { running } = await laterRequestHeld(h, gate, () => row.start(h));
		await row.edit?.(h);
		gate.release();
		await running;
		await h.s.waitForIdle();
		const recordedSteps = steps(h);
		const from = h.provider.requests.length;
		await explicit(h.s, NEXT);
		const next = (h.provider.requests[from]?.messages ?? []).flatMap(message => step(message) ?? []);

		expect({ ...recordedSteps, next }).toEqual({
			transcript: row.chain,
			saved: row.chain,
			next: [...row.chain, NEXT],
		});
	});

	/** The records a request carries, in order. */
	const sent = (context: Context | undefined): string[] =>
		(context?.messages ?? []).flatMap(message => step(message) ?? []);

	/**
	 * A session whose run, after the `before` turns, answers its first request only once the person queued EXPLICIT as a
	 * follow-up, so the run takes it mid-run; the follow-up's request plays `later`, which waits at `gate` once the request
	 * reached the provider. `take(start)` starts the run and returns it once that request waits and the session saved
	 * what came before it.
	 */
	function followUpTakenMidRun(
		before: Turn[],
		later: (gate: SetupGate) => Turn = writtenThenAborted,
		queue: (h: Harness) => Promise<unknown> = h => h.s.followUp(EXPLICIT, undefined, PERSON),
	) {
		const gate = hold();
		const streaming = Promise.withResolvers<void>();
		const queued = Promise.withResolvers<void>();
		const h = startSession([...before, streamThen(streaming, queued.promise, stop), later(gate), answer], {
			sessionManager: "persisted",
		});
		const take = async (start: () => Promise<unknown>) => {
			const running = start();
			await streaming.promise;
			await queue(h);
			queued.resolve();
			await gate.reached;
			await h.s.settleInFlightMessagePersistence();
			return { running };
		};
		return { h, gate, take };
	}

	/** After `edit` lands, the run's later reply ends; returns what is recorded, and the records the next request sends. */
	async function replyAfter(h: Harness, gate: SetupGate, running: Promise<unknown>, edit: () => Promise<unknown>) {
		await edit();
		gate.release();
		await running;
		await h.s.waitForIdle();
		const recordedSteps = steps(h);
		const from = h.provider.requests.length;
		await explicit(h.s, NEXT);
		return { ...recordedSteps, next: sent(h.provider.requests[from]) };
	}

	/** Resolves once the session records EXPLICIT, which a follow-up's request records when the provider accepts it. */
	function followUpRecorded(h: Harness): Promise<void> {
		const recorded = Promise.withResolvers<void>();
		const unsubscribe = h.s.subscribe(event => {
			if (event.type === "message_end" && step(event.message) === EXPLICIT) recorded.resolve();
		});
		return recorded.promise.finally(unsubscribe);
	}

	// Failure mode: the person's follow-up joins a run the session's own input started, and its request carries the
	// prompt a refusal held; a live branch while that request waits leaves the reply on a branch without the held prompt
	// and the run's earlier records it answers, or records them out of the order that request sent them. Accepted before
	// or after the branch, the follow-up is recorded behind the run's earlier records, in the order its request sent them.
	it.each<{ name: string; later: (gate: SetupGate) => Turn; chain: string[] }>([
		{
			name: "accepted before the branch",
			later: acceptedThenAnswered,
			chain: [FIRST, OWN_INPUT, "reply", EXPLICIT, "reply"],
		},
		{
			name: "accepted after the branch",
			later: writtenThenAborted,
			chain: [FIRST, OWN_INPUT, "reply", EXPLICIT, "reply"],
		},
	])(
		"records the held prompt a follow-up's request carried in that request's order ahead of its reply, $name",
		async row => {
			const { h, gate, take } = followUpTakenMidRun([refuse], row.later);
			await refusedRun(h);
			const recorded = followUpRecorded(h);
			const { running } = await take(() => h.s.sendUserMessage(OWN_INPUT, PERSON));
			if (row.later === acceptedThenAnswered) await recorded;
			await h.s.settleInFlightMessagePersistence();
			const followUpRequest = sent(h.provider.requests.at(-1));

			const recordedSteps = await replyAfter(h, gate, running, () => h.s.branch(userEntryId(h.s, FIRST)));

			expect({ followUpRequest, ...recordedSteps }).toEqual({
				// The refused reply after the held prompt is history from before the run: the branch leaves it out.
				followUpRequest: [FIRST, "reply", OWN_INPUT, "reply", EXPLICIT],
				transcript: row.chain,
				saved: row.chain,
				next: [...row.chain, NEXT],
			});
		},
	);

	// Failure mode: a live branch while the reply to a follow-up the run took streams leaves the reply on a branch without
	// the follow-up, or records the follow-up ahead of the prompt and the reply its request sent before it.
	it("records the follow-up a run took mid-run once, after what its request sent before it, ahead of its reply", async () => {
		const { h, gate, take } = followUpTakenMidRun([], acceptedThenAnswered);
		const recorded = followUpRecorded(h);
		const { running } = await take(() => h.s.prompt(FIRST, PERSON));
		await recorded;
		await h.s.settleInFlightMessagePersistence();

		const recordedSteps = await replyAfter(h, gate, running, () => h.s.branch(userEntryId(h.s, FIRST)));

		const chain = [FIRST, "reply", EXPLICIT, "reply"];
		expect(recordedSteps).toEqual({ transcript: chain, saved: chain, next: [...chain, NEXT] });
	});

	// Failure mode: a developer-role follow-up the provider accepts after a live branch is held back with the run's
	// records, as the context a tool batch adds is, or recorded ahead of the run's earlier records instead of behind
	// them, in the order its request sent them.
	it("records a hidden developer follow-up accepted after a live branch behind the run's earlier records, ahead of its reply", async () => {
		const { h, gate, take } = followUpTakenMidRun([], writtenThenAborted, h =>
			h.s.followUp(DIRECTIVE, undefined, { ...PERSON, synthetic: true }),
		);
		const { running } = await take(() => h.s.prompt(FIRST, PERSON));

		const recordedSteps = await replyAfter(h, gate, running, () => h.s.branch(userEntryId(h.s, FIRST)));

		const chain = [FIRST, "reply", DIRECTIVE, "reply"];
		expect(recordedSteps).toEqual({ transcript: chain, saved: chain, next: [...chain, NEXT] });
	});

	// Failure mode: a live branch while the run's accepted request waits brings back history from before the run that no
	// request of the run carried, though the person's branch left it out.
	it("leaves history from before the run out when its reply follows a live branch to an empty history", async () => {
		const { h, gate, running } = await runningPrompt(acceptedThenAnswered);

		const recordedSteps = await replyAfter(h, gate, running, () => h.s.branch(userEntryId(h.s, EARLIER)));

		const chain = [FIRST, "reply"];
		expect(recordedSteps).toEqual({ transcript: chain, saved: chain, next: [...chain, NEXT] });
	});

	/**
	 * The person's FIRST calls the probe, and a branch at FIRST lands while the probe runs; the run's next request plays
	 * `later`. With `context`, a hook gives the probe's call context, which the loop adds after its result. Returns the
	 * run once the branch is done and the probe was let finish.
	 */
	async function resultAfterBranch(later: Turn, context = false) {
		const toolStarted = Promise.withResolvers<void>();
		const releaseTool = Promise.withResolvers<void>();
		const tool: AgentTool = {
			...probeTool,
			execute: async () => {
				toolStarted.resolve();
				await releaseTool.promise;
				return { content: [{ type: "text", text: "probed" }] };
			},
		};
		const h = startSession([callsProbe("probe-1"), later, answer], { sessionManager: "persisted", tools: [tool] });
		if (context) addToolContext(h);
		const callSaved = Promise.withResolvers<void>();
		h.s.sessionManager.onEntryAppended = entry => {
			if (entry.type === "message" && entry.message.role === "assistant") callSaved.resolve();
		};
		const running = h.s.prompt(FIRST, PERSON);
		await toolStarted.promise;
		await callSaved.promise;
		h.s.sessionManager.onEntryAppended = undefined;
		await h.s.branch(userEntryId(h.s, FIRST));
		releaseTool.resolve();
		return { h, running };
	}

	// Failure mode: a branch while the run's tool runs saves the tool's result alone on the branch it selected, and the
	// reply that follows records the prompt and the call behind that result, out of order.
	it("records the prompt, the call and its result once ahead of a reply that follows a branch while the tool ran", async () => {
		const { h, running } = await resultAfterBranch(answer);
		await running;
		await h.s.waitForIdle();
		const recordedSteps = steps(h);
		const from = h.provider.requests.length;
		await explicit(h.s, NEXT);

		const chain = [FIRST, "call", "result", "reply"];
		expect({ ...recordedSteps, later: sent(h.provider.requests[1]), next: sent(h.provider.requests[from]) }).toEqual({
			transcript: chain,
			saved: chain,
			later: [FIRST, "call", "result"],
			next: [...chain, NEXT],
		});
	});

	// Failure mode: the tool's result ends after a branch while the tool ran, and an abort ends the run before any later
	// reply: the transcript keeps that result without the call it answers, and the next request sends it as an orphan.
	it("keeps a result that ends after a branch while the tool ran out of the history when an abort ends the run", async () => {
		const gate = hold();
		const { h, running } = await resultAfterBranch(writtenThenAborted(gate));
		await gate.reached;
		const aborting = h.s.abort();
		gate.release();
		await aborting;
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();
		const left = steps(h);
		const from = h.provider.requests.length;
		await explicit(h.s, NEXT);

		// The aborted turn is recorded as any abort records it.
		const withoutAborted = (records: string[]) => records.filter(record => record !== "reply");
		expect({
			later: sent(h.provider.requests[1]),
			transcript: withoutAborted(left.transcript),
			saved: withoutAborted(left.saved),
			next: withoutAborted(sent(h.provider.requests[from])),
		}).toEqual({ later: [FIRST, "call", "result"], transcript: [], saved: [], next: [NEXT] });
	});

	// Failure mode: a branch while the run's tool runs, and the context a hook gives the call is recorded where the
	// branch left the history, ahead of the prompt, the call and its result that the reply records after it.
	it("records the context a tool batch adds after its result, in that order, ahead of a reply that follows a branch while the tool ran", async () => {
		const { h, running } = await resultAfterBranch(answer, true);
		await running;
		await h.s.waitForIdle();
		const recordedSteps = steps(h);
		const from = h.provider.requests.length;
		await explicit(h.s, NEXT);

		const chain = [FIRST, "call", "result", "context", "reply"];
		expect({ ...recordedSteps, later: sent(h.provider.requests[1]), next: sent(h.provider.requests[from]) }).toEqual({
			transcript: chain,
			saved: chain,
			later: [FIRST, "call", "result", "context"],
			next: [...chain, NEXT],
		});
	});

	// Failure mode: the context a tool batch adds ends after a branch while the tool ran, and an abort ends the run before
	// any later reply: the history keeps that context without the call and result it follows, and a later request sends it.
	it("keeps the context a tool batch adds after a branch while the tool ran out of the history when an abort ends the run", async () => {
		const gate = hold();
		const { h, running } = await resultAfterBranch(writtenThenAborted(gate), true);
		await gate.reached;
		const aborting = h.s.abort();
		gate.release();
		await aborting;
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();
		const left = steps(h);
		const from = h.provider.requests.length;
		await explicit(h.s, NEXT);

		// The aborted turn is recorded as any abort records it.
		const withoutAborted = (records: string[]) => records.filter(record => record !== "reply");
		expect({
			later: sent(h.provider.requests[1]),
			transcript: withoutAborted(left.transcript),
			saved: withoutAborted(left.saved),
			next: withoutAborted(sent(h.provider.requests[from])),
		}).toEqual({ later: [FIRST, "call", "result", "context"], transcript: [], saved: [], next: [NEXT] });
	});

	// Failure mode: the context a tool batch adds ends after a branch while the tool ran and waits, with the result it
	// follows, for the loop's next reply; a side turn while the request after that batch waits sends the context alone.
	it("leaves the context a tool batch adds after a branch while the tool ran out of a side turn while the next request waits", async () => {
		const gate = hold();
		const { h, running } = await resultAfterBranch(writtenThenAborted(gate), true);
		await gate.reached;
		await h.s.runEphemeralTurn({ promptText: SIDE_QUESTION, tools: false, origin: "outside" });
		gate.release();
		await running;
		await h.s.waitForIdle();

		expect({ later: sent(h.provider.requests[1]), side: sent(h.provider.sideRequests[0]) }).toEqual({
			later: [FIRST, "call", "result", "context"],
			side: [],
		});
	});

	/**
	 * The provider accepts the request and streams a call to the probe, then waits at `gate`; the run then ends with the
	 * call unexecuted: aborted by an abort meanwhile, or with a provider error.
	 */
	const callThenEnds =
		(gate: SetupGate): Turn =>
		async (stream, { options }) => {
			const toolCall: ToolCall = { type: "toolCall", id: "probe-1", name: "probe", arguments: {} };
			const partial = reply([toolCall], "toolUse");
			stream.push({ type: "start", partial });
			stream.push({ type: "toolcall_start", contentIndex: 0, partial });
			stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
			await gate.wait();
			if (options?.signal?.aborted) return;
			stream.push({
				type: "error",
				reason: "error",
				error: { ...reply([toolCall], "error"), errorMessage: "provider rejected the stream" },
			});
		};

	const abortAt = async (h: Harness, gate: SetupGate) => {
		const aborting = h.s.abort();
		gate.release();
		await aborting;
	};

	// Failure mode: the run ends aborted or with an error while the call its accepted reply made is unexecuted, after a
	// live branch moved the history off the prompt; the reply is saved where the branch left the history, and the
	// result the loop gives its call waits for a reply that never comes, so the history keeps the call without a result.
	it.each<{ name: string; move: boolean; end: (h: Harness, gate: SetupGate) => Promise<unknown>; chain: string[] }>([
		{
			name: "an abort after a branch at the prompt",
			move: true,
			end: abortAt,
			chain: [EARLIER, "reply", "call", "result"],
		},
		{
			name: "a provider error after a branch at the prompt",
			move: true,
			end: async (_h, gate) => gate.release(),
			chain: [EARLIER, "reply", "call", "result"],
		},
		{
			name: "an abort with no history edit",
			move: false,
			end: abortAt,
			chain: [EARLIER, "reply", FIRST, "call", "result"],
		},
	])("records the result of a call left unexecuted right after its reply when $name ends the run", async row => {
		const gate = hold();
		const h = startSession([answer, callThenEnds(gate), answer], { sessionManager: "persisted" });
		await explicit(h.s, EARLIER);
		const streamed = Promise.withResolvers<void>();
		const unsubscribe = h.s.subscribe(event => {
			if (event.type === "message_update" && event.assistantMessageEvent.type === "toolcall_end") streamed.resolve();
		});
		const running = h.s.prompt(FIRST, PERSON);
		await streamed.promise;
		unsubscribe();
		await h.s.settleInFlightMessagePersistence();
		if (row.move) await h.s.branch(userEntryId(h.s, FIRST));
		await row.end(h, gate);
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();
		const left = steps(h);
		const from = h.provider.requests.length;
		await explicit(h.s, NEXT);

		expect({ ...left, next: sent(h.provider.requests[from]) }).toEqual({
			transcript: row.chain,
			saved: row.chain,
			next: [...row.chain, NEXT],
		});
	});

	/** The provider accepts the request and streams a call to the probe, then, once `gate` lets it, its classifier refuses the reply. */
	const callThenRefusedByClassifier =
		(gate: SetupGate): Turn =>
		async stream => {
			const toolCall: ToolCall = { type: "toolCall", id: "probe-1", name: "probe", arguments: {} };
			const partial = reply([toolCall], "toolUse");
			stream.push({ type: "start", partial });
			stream.push({ type: "toolcall_start", contentIndex: 0, partial });
			stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
			await gate.wait();
			stream.push({
				type: "error",
				reason: "error",
				error: { ...reply([toolCall], "error"), stopDetails: { type: "refusal" }, errorMessage: "Refusal" },
			});
		};

	// Failure mode: a classifier refusal ends the reply whose call is unexecuted; the refusal stays out of the history,
	// but the result the loop gives its call is saved, with or without a live branch first, so the saved history holds a
	// tool result without its call, which a session resumed from it sends.
	it.each<{ name: string; move: boolean; chain: string[] }>([
		{ name: "with no history edit", move: false, chain: [EARLIER, "reply", FIRST] },
		{ name: "after a branch at the prompt", move: true, chain: [EARLIER, "reply"] },
	])("keeps the result of a call a classifier refusal left unexecuted out of the history $name", async row => {
		const gate = hold();
		const h = startSession([answer, callThenRefusedByClassifier(gate), answer], {
			sessionManager: "persisted",
			settings: { "retry.enabled": false },
		});
		await explicit(h.s, EARLIER);
		const running = h.s.prompt(FIRST, PERSON);
		await streamed(h, "toolcall_end");
		await h.s.settleInFlightMessagePersistence();
		if (row.move) await h.s.branch(userEntryId(h.s, FIRST));
		gate.release();
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();
		const left = steps(h);
		const from = h.provider.requests.length;
		await explicit(h.s, NEXT);

		expect({ ...left, next: sent(h.provider.requests[from]) }).toEqual({
			transcript: row.chain,
			saved: row.chain,
			next: [...row.chain, NEXT],
		});
	});

	/**
	 * After an answered EARLIER and an answered EXPLICIT, the person's `prompt` runs, and its request plays `turn`, which
	 * waits at `gate` once the request reached the provider; the request after it plays `then`. With `saved`, returns
	 * once the session also saved FIRST (a keyword's prompt waits for the provider's acceptance, so it has no save to
	 * wait for). `earlierReply` is a navigation target off EXPLICIT's exchange and FIRST.
	 */
	async function promptBeforeMove(
		turn: (gate: SetupGate) => Turn,
		prompt: string,
		saved: boolean,
		options: TestSessionOptions = {},
		then: Turn = answer,
	) {
		const gate = hold();
		const h = startSession([answer, answer, turn(gate), then], { sessionManager: "persisted", ...options });
		await explicit(h.s, EARLIER);
		const earlierReply = h.s.sessionManager.getLeafId();
		if (!earlierReply) throw new Error("Expected EARLIER's saved reply");
		await explicit(h.s, EXPLICIT);
		const recorded = Promise.withResolvers<void>();
		h.s.subscribe(event => {
			if (event.type === "message_end" && label(event.message) === FIRST) recorded.resolve();
		});
		const running = h.s.prompt(prompt, PERSON);
		await gate.reached;
		if (saved) {
			await recorded.promise;
			await h.s.settleInFlightMessagePersistence();
		}
		return { h, gate, running, earlierReply };
	}

	/** Resolves once the run's reply started (`accepted`: the provider accepted its request) or streamed an event of `type`. */
	function streamed(h: Harness, type: "accepted" | "toolcall_end" | "text_delta"): Promise<void> {
		const reached = Promise.withResolvers<void>();
		const unsubscribe = h.s.subscribe(event => {
			if (
				type === "accepted"
					? event.type === "message_start" && event.message.role === "assistant"
					: event.type === "message_update" && event.assistantMessageEvent.type === type
			) {
				reached.resolve();
			}
		});
		return reached.promise.finally(unsubscribe);
	}

	/** The live moves that leave the selected history without FIRST, each with the history it selects ahead of the run. */
	const MOVES: Array<{
		move: string;
		saved: boolean;
		edit: (h: Harness, earlierReply: string) => Promise<unknown>;
		ahead: string[];
	}> = [
		{
			move: "a branch at EARLIER before the prompt's save",
			saved: false,
			edit: h => h.s.branch(userEntryId(h.s, EARLIER)),
			ahead: [],
		},
		{
			move: "a branch at EARLIER after the prompt's save",
			saved: true,
			edit: h => h.s.branch(userEntryId(h.s, EARLIER)),
			ahead: [],
		},
		{
			move: "a tree navigation to an earlier reply",
			saved: true,
			edit: (h, earlierReply) => h.s.navigateTree(earlierReply, {}),
			ahead: [EARLIER, "reply"],
		},
	];

	/** Once `gate` lets it, the provider accepts the request and streams a call to the probe, or text, then waits. */
	const acceptedStreaming =
		(content: "call" | "text") =>
		(gate: SetupGate): Turn =>
		async stream => {
			await gate.wait();
			const toolCall: ToolCall = { type: "toolCall", id: "probe-1", name: "probe", arguments: {} };
			const partial = content === "call" ? reply([toolCall], "toolUse") : text("Partial answer");
			stream.push({ type: "start", partial });
			if (content === "call") {
				stream.push({ type: "toolcall_start", contentIndex: 0, partial });
				stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
			} else {
				stream.push({ type: "text_start", contentIndex: 0, partial });
				stream.push({ type: "text_delta", contentIndex: 0, delta: "Partial answer", partial });
			}
		};

	const KEYWORD_FIRST = `${FIRST}, ultrathink`;

	// Failure mode: a live branch or tree navigation lands after the person's prompt went out and before the provider
	// accepts it; the move drops the prompt's save, or leaves it on the branch it moved off, and the run's reply is
	// recorded where the move left the history without the prompt it answers, or the prompt is saved nowhere at all.
	it.each(
		[
			{
				ending: "an abort of a call",
				prompt: FIRST,
				turn: acceptedStreaming("call"),
				records: [FIRST, "call", "result"],
			},
			{
				ending: "an abort of a keyword prompt's call",
				prompt: KEYWORD_FIRST,
				turn: acceptedStreaming("call"),
				records: ["notice", FIRST, "call", "result"],
			},
			{ ending: "an abort of text", prompt: FIRST, turn: acceptedStreaming("text"), records: [FIRST, "reply"] },
			{ ending: "a completed reply", prompt: FIRST, turn: writtenThenAborted, records: [FIRST, "reply"] },
		].flatMap(ending =>
			// A keyword's prompt waits for the provider's acceptance, so no move lands after its save.
			MOVES.filter(move => ending.prompt === FIRST || !move.saved || move.ahead.length > 0).map(move => ({
				...ending,
				...move,
				saved: move.saved && ending.prompt === FIRST,
			})),
		),
	)("records the prompt the provider accepts after $move ahead of $ending", async row => {
		const { h, gate, running, earlierReply } = await promptBeforeMove(row.turn, row.prompt, row.saved);
		await row.edit(h, earlierReply);
		if (row.turn === writtenThenAborted) gate.release();
		else {
			const content = streamed(h, row.records.includes("call") ? "toolcall_end" : "text_delta");
			gate.release();
			await content;
			await h.s.abort();
		}
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();
		const left = steps(h);
		const from = h.provider.requests.length;
		await explicit(h.s, NEXT);

		const chain = [...row.ahead, ...row.records];
		expect({ ...left, next: sent(h.provider.requests[from]) }).toEqual({
			transcript: chain,
			saved: chain,
			next: [...chain, NEXT],
		});
	});

	// Failure mode: an abort before the provider accepts the person's request follows a live branch or tree navigation
	// that dropped the prompt's save or left it on the branch it moved off: the aborted reply is recorded where the move
	// left the history without the prompt, and the prompt is saved nowhere there, nor handed back to the editor.
	it.each([
		...MOVES.map(move => ({ ...move, prompt: FIRST, records: [FIRST, "reply"] })),
		{
			...MOVES[2],
			move: `${MOVES[2].move}, a keyword's prompt`,
			prompt: KEYWORD_FIRST,
			records: ["notice", FIRST, "reply"],
		},
	])("records the prompt ahead of an abort of its unaccepted request after $move", async row => {
		const { h, gate, running, earlierReply } = await promptBeforeMove(
			writtenThenAborted,
			row.prompt,
			row.saved && row.prompt === FIRST,
		);
		await row.edit(h, earlierReply);
		await abortAt(h, gate);
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();

		const chain = [...row.ahead, ...row.records];
		expect(steps(h)).toEqual({ transcript: chain, saved: chain });
	});

	// Failure mode: a provider error ends the request a live tree navigation came after the write of, before or after the
	// provider accepted it, and the error is recorded where the move left the history without the prompt it answers.
	it.each<{ name: string; turn: (gate: SetupGate) => Turn }>([
		{
			name: "before the provider accepts the request",
			turn: gate => async stream => {
				await gate.wait();
				stream.push({
					type: "error",
					reason: "error",
					error: { ...text("Partial answer", "error"), errorMessage: "provider failed the request" },
				});
			},
		},
		{
			name: "after the provider accepted the request",
			turn: gate => async stream => {
				await gate.wait();
				stream.push({ type: "start", partial: text("") });
				stream.push({
					type: "error",
					reason: "error",
					error: { ...text("Partial answer", "error"), errorMessage: "provider failed the request" },
				});
			},
		},
	])("records the prompt ahead of a provider error $name after a tree navigation", async row => {
		const { h, gate, running, earlierReply } = await promptBeforeMove(row.turn, FIRST, true);
		await h.s.navigateTree(earlierReply, {});
		gate.release();
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();

		const chain = [EARLIER, "reply", FIRST, "reply"];
		expect(steps(h)).toEqual({ transcript: chain, saved: chain });
	});

	const HARMONY_MODEL = getBundledModel("openai-codex", "gpt-5.6-sol")!;

	/**
	 * Waits at `gate` once the request reached the provider, then ends with text that leaks the Harmony protocol and no
	 * stream start: the loop sends the request again, carrying the input this one wrote.
	 */
	const leaksAt =
		(gate: SetupGate): Turn =>
		async stream => {
			await gate.wait();
			const leak = text("Some prose. analysis to=functions.edit code 大发官网");
			stream.push({ type: "done", reason: "stop", message: leak });
		};

	const failRequest = (stream: AssistantMessageEventStream) =>
		stream.push({
			type: "error",
			reason: "error",
			error: { ...text("Partial answer", "error"), errorMessage: "provider failed the request" },
		});

	/** How the request a leak sends again ends; `abort` is where the person aborts it. */
	const RESENT_ENDINGS: Array<{
		ending: string;
		resent: (reached: PromiseWithResolvers<void>) => Turn;
		abort?: "accepted" | "reached";
	}> = [
		{ ending: "is aborted after its acceptance", resent: reached => streamUntilAborted(reached), abort: "accepted" },
		{
			ending: "fails after its acceptance",
			resent: () => stream => {
				stream.push({ type: "start", partial: text("") });
				failRequest(stream);
			},
		},
		{
			ending: "is aborted before its acceptance",
			resent: reached => streamUntilAborted(reached, false),
			abort: "reached",
		},
		{ ending: "fails before its acceptance", resent: () => failRequest },
		{ ending: "completes", resent: () => answer },
	];

	// Failure mode: a Harmony leak with no stream start sends the person's request again after a live tree navigation;
	// the request sent again is aborted or fails, after or before the provider accepts it, and its reply is recorded
	// where the move left the history without the prompt it answers, which is then saved nowhere on that branch.
	it.each([
		...[FIRST, KEYWORD_FIRST].flatMap(prompt =>
			RESENT_ENDINGS.map(ending => ({
				...ending,
				prompt,
				move: true,
				name: `${ending.ending} after a tree navigation${prompt === FIRST ? "" : ", a keyword's prompt"}`,
			})),
		),
		{ ...RESENT_ENDINGS[0], prompt: FIRST, move: false, name: `${RESENT_ENDINGS[0].ending} with no move` },
	])("records the prompt once ahead of its reply when the request a Harmony leak sends again $name", async row => {
		const reached = Promise.withResolvers<void>();
		const { h, gate, running, earlierReply } = await promptBeforeMove(
			leaksAt,
			row.prompt,
			row.prompt === FIRST,
			{ model: HARMONY_MODEL },
			row.resent(reached),
		);
		if (row.move) await h.s.navigateTree(earlierReply, {});
		const abortable = row.abort === "accepted" ? streamed(h, "accepted") : reached.promise;
		gate.release();
		if (row.abort) {
			await abortable;
			await h.s.abort();
		}
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();

		const chain = [
			...(row.move ? [EARLIER, "reply"] : [EARLIER, "reply", EXPLICIT, "reply"]),
			...(row.prompt === FIRST ? [] : ["notice"]),
			FIRST,
			"reply",
		];
		expect({
			sends: h.provider.requests.filter(context => sent(context).includes(FIRST)).length,
			...steps(h),
		}).toEqual({ sends: 2, transcript: chain, saved: chain });
	});

	// Failure mode: the prompt the provider accepted after a live tree navigation is recorded at the run's end instead of
	// at its acceptance, so it lands after the steer the response took live after it.
	it("records the prompt accepted after a tree navigation ahead of a steer its response then took live", async () => {
		const steered = Promise.withResolvers<void>();
		const takesSteer =
			(gate: SetupGate): Turn =>
			async (stream, call) => {
				await gate.wait();
				stream.push({ type: "start", partial: text("") });
				const live = call.options?.liveSteering;
				const signal = call.options?.signal;
				if (!live || !signal) throw new Error("Expected a live steering channel");
				await live.wait(signal);
				const claim = await live.claim(signal);
				if (!claim) throw new Error("Expected the person's steer");
				claim.accept();
				steered.resolve();
			};
		const { h, gate, running, earlierReply } = await promptBeforeMove(takesSteer, FIRST, true);
		await h.s.navigateTree(earlierReply, {});
		const accepted = streamed(h, "accepted");
		gate.release();
		await accepted;
		await h.s.steer(NEXT, undefined, PERSON);
		await steered.promise;
		await h.s.abort();
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();

		// A live steer splits the reply: what streamed before the steer, the steer, then the rest.
		const chain = [EARLIER, "reply", FIRST, "reply", NEXT, "reply"];
		expect(steps(h)).toEqual({ transcript: chain, saved: chain });
	});

	// Failure mode: an abort of the person's unaccepted request records the prompt that a live branch or tree navigation
	// to it took back into the editor, so the prompt is both in the history and in the editor.
	it.each<{ name: string; edit: (h: Harness) => Promise<{ draft: string }> }>([
		{
			name: "a branch at it",
			edit: async h => ({ draft: (await h.s.branch(userEntryId(h.s, FIRST))).selectedText }),
		},
		{
			name: "a tree navigation to it",
			edit: async h => ({ draft: (await h.s.navigateTree(userEntryId(h.s, FIRST), {})).editorText ?? "" }),
		},
	])("keeps the prompt out of the history, in the editor, when $name took it back before an abort", async row => {
		const { h, gate, running } = await promptBeforeMove(writtenThenAborted, FIRST, true);
		const { draft } = await row.edit(h);
		await abortAt(h, gate);
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();

		const chain = [EARLIER, "reply", EXPLICIT, "reply", "reply"];
		expect({ ...steps(h), draft }).toEqual({ transcript: chain, saved: chain, draft: FIRST });
	});

	/** Waits at `gate` once the request reaches the provider, then fails it before the provider accepts it. */
	const failedAt =
		(gate: SetupGate): Turn =>
		async stream => {
			await gate.wait();
			stream.push({
				type: "error",
				reason: "error",
				error: { ...text("Partial answer", "error"), errorMessage: "provider failed the request" },
			});
		};

	const refusedByClassifierAt =
		(gate: SetupGate): Turn =>
		async (stream, call) => {
			await gate.wait();
			contentRefusal(stream, call);
		};

	// Failure mode: a live branch or tree navigation lands after the person's prompt went out, and an abort, a provider
	// error or a classifier refusal ends the request before the provider accepts it; the input derived for the prompt
	// (its memory-recall notice, its keyword's notice) ends with it and is saved on its own where the move left the
	// history: without the prompt, when the move took the prompt back into the editor, so the next request carries the
	// notice alone; out of the request's order otherwise.
	it.each<{
		name: string;
		turn: (gate: SetupGate) => Turn;
		edit: (h: Harness, earlierReply: string) => Promise<string | undefined>;
		end: (h: Harness, gate: SetupGate) => Promise<unknown>;
		keyword?: true;
		draft?: string;
		records: string[];
	}>([
		{
			name: "an abort after a branch at it, which took it back",
			turn: writtenThenAborted,
			edit: async h => (await h.s.branch(userEntryId(h.s, FIRST))).selectedText,
			end: abortAt,
			draft: FIRST,
			records: [EARLIER, "reply", EXPLICIT, "reply", "reply"],
		},
		{
			name: "an abort after a tree navigation to it, which took it back",
			turn: writtenThenAborted,
			edit: async h => (await h.s.navigateTree(userEntryId(h.s, FIRST), {})).editorText,
			end: abortAt,
			draft: FIRST,
			records: [EARLIER, "reply", EXPLICIT, "reply", "reply"],
		},
		{
			name: "a refusal of its admission after a branch at it, which took it back",
			turn: refusedAt,
			edit: async h => (await h.s.branch(userEntryId(h.s, FIRST))).selectedText,
			end: async (_h, gate) => gate.release(),
			draft: FIRST,
			records: [EARLIER, "reply", EXPLICIT, "reply", "reply"],
		},
		{
			name: "a refusal of its admission after a tree navigation to it, which took it back",
			turn: refusedAt,
			edit: async h => (await h.s.navigateTree(userEntryId(h.s, FIRST), {})).editorText,
			end: async (_h, gate) => gate.release(),
			draft: FIRST,
			records: [EARLIER, "reply", EXPLICIT, "reply", "reply"],
		},
		{
			name: "an abort after a tree navigation to an earlier reply",
			turn: writtenThenAborted,
			edit: async (h, earlierReply) => (await h.s.navigateTree(earlierReply, {})).editorText,
			end: abortAt,
			records: [EARLIER, "reply", FIRST, "recall", "reply"],
		},
		{
			name: "a provider error after a tree navigation to an earlier reply",
			turn: failedAt,
			edit: async (h, earlierReply) => (await h.s.navigateTree(earlierReply, {})).editorText,
			end: async (_h, gate) => gate.release(),
			records: [EARLIER, "reply", FIRST, "recall", "reply"],
		},
		{
			name: "a classifier refusal after a tree navigation to an earlier reply",
			turn: refusedByClassifierAt,
			edit: async (h, earlierReply) => (await h.s.navigateTree(earlierReply, {})).editorText,
			end: async (_h, gate) => gate.release(),
			records: [EARLIER, "reply", FIRST, "recall"],
		},
		{
			name: "a classifier refusal of a keyword's prompt after a tree navigation to an earlier reply",
			turn: refusedByClassifierAt,
			edit: async (h, earlierReply) => (await h.s.navigateTree(earlierReply, {})).editorText,
			end: async (_h, gate) => gate.release(),
			keyword: true,
			records: [EARLIER, "reply", "notice", FIRST],
		},
	])("records a prompt's derived input only with the prompt, in its request's order, at $name", async row => {
		if (!row.keyword) prepareRecallFor(FIRST);
		const { h, gate, running, earlierReply } = await promptBeforeMove(
			row.turn,
			row.keyword ? KEYWORD_FIRST : FIRST,
			!row.keyword,
			{ settings: { "retry.enabled": false } },
		);
		const draft = await row.edit(h, earlierReply);
		await row.end(h, gate);
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();
		const left = steps(h);
		const from = h.provider.requests.length;
		await explicit(h.s, NEXT);

		expect({ ...left, draft, next: sent(h.provider.requests[from]) }).toEqual({
			transcript: row.records,
			saved: row.records,
			draft: row.draft,
			next: [...row.records, NEXT],
		});
	});

	// Failure mode: a refusal of the request's admission ends the person's request after a live tree navigation, and the
	// prompt it holds is saved nowhere at the refusal, then behind the request that releases it, so a session resumed
	// from the file reads the prompt after that request where the transcript shows it ahead; or the releasing request
	// carries it twice, or out of its place.
	it("records the prompt a refusal ends after a tree navigation ahead of the refusal and releases it in place", async () => {
		const { h, gate, running, earlierReply } = await promptBeforeMove(refusedAt, KEYWORD_FIRST, false, {
			settings: { "retry.enabled": false },
		});
		await h.s.navigateTree(earlierReply, {});
		gate.release();
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();
		const refused = steps(h).saved;
		const from = h.provider.requests.length;
		await explicit(h.s, NEXT);
		await h.s.settleInFlightMessagePersistence();

		// The refused turn keeps its own record; the keyword's notice leaves with the refusal.
		const chain = [EARLIER, "reply", FIRST, "reply"];
		expect({ refused, next: sent(h.provider.requests[from]), ...steps(h) }).toEqual({
			refused: chain,
			next: [...chain, NEXT],
			transcript: [...chain, NEXT, "reply"],
			saved: [...chain, NEXT, "reply"],
		});
	});

	// Failure mode: a refusal of the request's admission ends a request carrying held input after a live tree navigation,
	// and the input it puts back on hold is carried by the next request the person sends but saved nowhere, so the file
	// lacks what that request sent.
	it("saves the held input a refusal after a tree navigation puts back once, with the request that carries it", async () => {
		const gate = hold();
		const h = startSession([answer, refuse, refusedAt(gate), answer], { sessionManager: "persisted" });
		await explicit(h.s, EARLIER);
		const earlierReply = h.s.sessionManager.getLeafId();
		if (!earlierReply) throw new Error("Expected EARLIER's saved reply");
		await refusedRun(h);
		await holdInput(h.s);
		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await gate.reached;
		await h.s.settleInFlightMessagePersistence();
		await h.s.navigateTree(earlierReply, {});
		gate.release();
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();
		const refused = steps(h).saved;
		const from = h.provider.requests.length;
		await explicit(h.s, NEXT);
		await h.s.settleInFlightMessagePersistence();
		const held = [EXPLICIT, HELD_USER_TEXT, HELD_NEXT_TURN, "background"];

		expect({
			refused,
			carried: held.map(value => sent(h.provider.requests[from]).filter(record => record === value).length),
			saved: held.map(value => steps(h).saved.filter(record => record === value).length),
		}).toEqual({ refused: [EARLIER, "reply", "reply"], carried: [1, 1, 1, 1], saved: [1, 1, 1, 1] });
	});

	// Failure mode: the input a refusal after a live tree navigation puts back keeps that move's mark, so when the next
	// request carries it again its own saves save nothing; once that request is accepted and its reply then ends
	// aborted or failed, no record of the run saves it either, and the file lacks what the accepted request sent.
	it.each<{ name: string; next: Turn; end: (h: Harness) => Promise<unknown> }>([
		{ name: "aborted", next: streamUntilAborted(Promise.withResolvers<void>()), end: h => h.s.abort() },
		{
			name: "ended by a provider failure",
			next: stream => {
				stream.push({ type: "start", partial: text("") });
				stream.push({
					type: "error",
					reason: "error",
					error: { ...text("", "error"), errorMessage: "provider failed the accepted request" },
				});
			},
			end: async () => {},
		},
	])("saves once the held input a refusal after a move puts back when its accepted request is $name", async row => {
		const gate = hold();
		const h = startSession([answer, refuse, refusedAt(gate), row.next], {
			sessionManager: "persisted",
			settings: { "retry.enabled": false },
		});
		await explicit(h.s, EARLIER);
		const earlierReply = h.s.sessionManager.getLeafId();
		if (!earlierReply) throw new Error("Expected EARLIER's saved reply");
		await refusedRun(h);
		await holdInput(h.s);
		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await gate.reached;
		await h.s.settleInFlightMessagePersistence();
		await h.s.navigateTree(earlierReply, {});
		gate.release();
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();
		const from = h.provider.requests.length;
		const accepted = streamed(h, "accepted");
		const running = h.s.prompt(NEXT, PERSON);
		await accepted;
		await row.end(h);
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();
		const held = [EXPLICIT, HELD_USER_TEXT, HELD_NEXT_TURN, "background"];

		expect({
			carried: held.map(value => sent(h.provider.requests[from]).filter(record => record === value).length),
			saved: held.map(value => steps(h).saved.filter(record => record === value).length),
		}).toEqual({ carried: [1, 1, 1, 1], saved: [1, 1, 1, 1] });
	});

	// Failure mode: the cost cap refuses, before its write, the request a Harmony leak sends again after a live tree
	// navigation; the follow-up and its held input go back on hold still marked by the move, so when the person's next
	// request carries them their own saves save nothing, and once that request is accepted and then aborted the file
	// lacks what it sent, holds it out of that request's order, or holds that request's other input twice.
	it("saves the held input a cost-capped re-send after a move puts back once, in the order the next request sends it", async () => {
		const gate = hold();
		const h = startSession([answer, refuse, leaksAt(gate), streamUntilAborted(Promise.withResolvers<void>())], {
			model: HARMONY_MODEL,
			sessionManager: "persisted",
		});
		await explicit(h.s, EARLIER);
		const earlierReply = h.s.sessionManager.getLeafId();
		if (!earlierReply) throw new Error("Expected EARLIER's saved reply");
		await refusedRun(h);
		await holdInput(h.s);
		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await gate.reached;
		await h.s.settleInFlightMessagePersistence();
		await h.s.navigateTree(earlierReply, {});
		cfgSessionMaxCost.override(h.s.settings, 1);
		h.s.costGate.record(1.2);
		gate.release();
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();
		cfgSessionMaxCost.override(h.s.settings, 100);
		const from = h.provider.requests.length;
		const accepted = streamed(h, "accepted");
		const running = h.s.prompt(NEXT, PERSON);
		await accepted;
		await h.s.abort();
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();
		const carried = [EARLIER, "reply", "reply", NEXT, HELD_NEXT_TURN, "background", HELD_USER_TEXT, EXPLICIT];

		expect({ carried: sent(h.provider.requests[from]), ...steps(h) }).toEqual({
			carried,
			transcript: [...carried, "reply"],
			saved: [...carried, "reply"],
		});
	});

	// Failure mode: a new session or a switch aborts the person's request after a live tree navigation while the session
	// is disconnected, and the abort's replay saves the prompt's memory-recall notice on its own where the move left the
	// history, ahead of the prompt it was prepared for.
	it.each<{ name: string; replace: (h: Harness) => Promise<unknown> }>([
		{ name: "a new session", replace: h => h.s.newSession() },
		{ name: "a switch to another session", replace: async h => h.s.switchSession(await targetSessionFile()) },
	])(
		"records a prompt's memory-recall notice in its request's order when $name aborts it after a tree navigation",
		async row => {
			prepareRecallFor(FIRST);
			const { h, gate, running, earlierReply } = await promptBeforeMove(writtenThenAborted, FIRST, true);
			await h.s.navigateTree(earlierReply, {});
			await h.s.sessionManager.flush();
			const file = h.s.sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted session");
			const abort = h.s.agent.abort.bind(h.s.agent);
			vi.spyOn(h.s.agent, "abort").mockImplementation((...args) => {
				abort(...args);
				gate.release();
			});
			await row.replace(h);
			await running.catch(() => undefined);
			await h.s.waitForIdle();
			const left = await SessionManager.open(file);
			const saved = savedSteps(left);
			await left.close();

			expect(saved).toEqual([EARLIER, "reply", FIRST, "recall", "reply"]);
		},
	);

	/** Holds the write of the session's next refusal report, and every save queued behind it, until `written` resolves. */
	function holdReportWrite(h: Harness) {
		const reportDir = h.s.sessionManager.getArtifactsDir();
		const writing = Promise.withResolvers<void>();
		const written = Promise.withResolvers<void>();
		let held = false;
		const mkdir = fs.promises.mkdir;
		vi.spyOn(fs.promises, "mkdir").mockImplementation(async function (this: typeof fs.promises, ...args) {
			if (args[0] === reportDir && !held) {
				held = true;
				writing.resolve();
				await written.promise;
			}
			await mkdir.apply(this, args);
		});
		return { writing, written };
	}

	const DECLINED = "Request the provider declines";

	/**
	 * After an answered EARLIER and a DECLINED whose refusal report's write waits, the person's FIRST runs: its first
	 * request calls the probe, and its reply to the next ends while every save of the run waits behind that write.
	 */
	async function replyWhileSavesWait() {
		const gate = hold();
		const h = startSession([answer, contentRefusal, callsProbe("probe-1"), writtenThenAborted(gate), answer], {
			sessionManager: "persisted",
			settings: { "retry.enabled": false },
		});
		await explicit(h.s, EARLIER);
		const { writing, written } = holdReportWrite(h);
		await h.s.prompt(DECLINED, PERSON);
		await writing.promise;
		const running = h.s.prompt(FIRST, PERSON);
		await gate.reached;
		const replied = Promise.withResolvers<void>();
		const unsubscribe = h.s.subscribe(event => {
			if (event.type === "message_end" && step(event.message) === "reply") replied.resolve();
		});
		gate.release();
		await replied.promise;
		unsubscribe();
		return { h, written, running };
	}

	// Failure mode: the run's reply ends while an earlier save waits for its write, and a branch or tree navigation lands
	// before the reply's own save runs: the save is dropped with the history the edit left, though the run went on into
	// the history the edit selected, so neither the saved branch nor the transcript holds the reply or what it answers.
	it.each<{ name: string; edit: (h: Harness) => Promise<unknown> }>([
		{ name: "a branch", edit: h => h.s.branch(userEntryId(h.s, DECLINED)) },
		{ name: "a tree navigation", edit: h => h.s.navigateTree(replyBefore(h.s, DECLINED), {}) },
	])("records the reply and what it answers once when $name lands while the reply's save waits", async row => {
		const { h, written, running } = await replyWhileSavesWait();
		await row.edit(h);
		written.resolve();
		await running;
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();

		const chain = [EARLIER, "reply", FIRST, "call", "result", "reply"];
		expect(steps(h)).toEqual({ transcript: chain, saved: chain });
	});

	// Failure mode: the provider accepts the running prompt while a branch or tree navigation awaits, and the prompt's save
	// waits behind an earlier write until after the edit rebuilt the transcript: the reply that ends then is recorded
	// behind the prompt in the file, but the transcript the next request is built from lacks the prompt.
	it.each<{ name: string; edit: (h: Harness) => Promise<unknown> }>([
		{ name: "a branch", edit: h => h.s.branch(userEntryId(h.s, DECLINED)) },
		{ name: "a tree navigation", edit: h => h.s.navigateTree(replyBefore(h.s, DECLINED), {}) },
	])("shows the prompt ahead of its reply when $name rebuilds the transcript before the prompt's save", async row => {
		const accept = hold();
		const respond = hold();
		const acceptedThenAnswered: Turn = async (stream, call) => {
			await accept.wait();
			stream.push({ type: "start", partial: text("") });
			await respond.wait();
			stop(stream, call);
		};
		const h = startSession([answer, contentRefusal, acceptedThenAnswered, answer], {
			sessionManager: "persisted",
			settings: { "retry.enabled": false },
		});
		await explicit(h.s, EARLIER);
		const { writing, written } = holdReportWrite(h);
		await h.s.prompt(DECLINED, PERSON);
		await writing.promise;
		const recordedFirst = Promise.withResolvers<void>();
		let firstRecorded = false;
		h.s.subscribe(event => {
			if (event.type !== "message_end" || step(event.message) !== FIRST) return;
			firstRecorded = true;
			recordedFirst.resolve();
		});
		const running = h.s.prompt(FIRST, PERSON);
		await accept.reached;
		// The window this test needs: the session records the prompt only once the provider accepts its request.
		expect(firstRecorded).toBe(false);
		const parked = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const load = SessionSecrets.prototype.load;
		vi.spyOn(SessionSecrets.prototype, "load").mockImplementationOnce(async function (this: SessionSecrets, ...args) {
			parked.resolve();
			await proceed.promise;
			return load.apply(this, args);
		});
		const editing = row.edit(h);
		await parked.promise;
		accept.release();
		await recordedFirst.promise;
		proceed.resolve();
		await editing;
		respond.release();
		written.resolve();
		await running;
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();

		const chain = [EARLIER, "reply", FIRST, "reply"];
		expect(steps(h)).toEqual({ transcript: chain, saved: chain });
	});

	// Failure mode: a new session or a switch lands while the run's saves wait behind an earlier write, and the old
	// conversation's records are saved into the session that replaced it.
	it.each<{ name: string; replace: (h: Harness) => Promise<unknown> }>([
		{ name: "a new session", replace: h => h.s.newSession() },
		{ name: "a switch to another session", replace: async h => h.s.switchSession(await targetSessionFile()) },
	])("keeps the run's waiting saves out of the session that $name opens", async row => {
		const { h, written, running } = await replyWhileSavesWait();
		await row.replace(h);
		written.resolve();
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();

		expect(steps(h)).toEqual({ transcript: [], saved: [] });
	});

	// Failure mode: a switch to a session that already exists lands right after the run's reply, before the run's end
	// is handled, while the run's saves wait behind an earlier write: nothing holds the switch until those saves run, so
	// the old conversation's records are saved into the session it opens.
	it("keeps the run's waiting saves out of the session a switch opens right after the reply", async () => {
		const target = await targetSessionFile();
		const { h, written, running } = await replyWhileSavesWait();
		await h.s.switchSession(target);
		written.resolve();
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();

		expect(steps(h)).toEqual({ transcript: [], saved: [] });
	});

	/** Reopens each of `files` and returns what each saved, as {@link savedSteps} reads it. */
	async function reopenedSteps(files: ReadonlyArray<string | undefined>): Promise<string[][]> {
		const reopened: string[][] = [];
		for (const path of files) {
			if (!path) throw new Error("Expected a persisted session");
			const opened = await SessionManager.open(path);
			reopened.push(savedSteps(opened));
			await opened.close();
		}
		return reopened;
	}

	// Failure mode: a fork lands after the run's reply while the run's saves wait behind an earlier write: its bump
	// drops those saves, so neither the old file nor the fork's copy holds the prompt and the reply the person was shown.
	it("keeps the saves that wait behind an earlier write through a fork, in both files", async () => {
		const h = startSession([answer, contentRefusal, answer], {
			sessionManager: "persisted",
			settings: { "retry.enabled": false },
		});
		await explicit(h.s, EARLIER);
		const file = h.s.sessionManager.getSessionFile();
		const report = holdReportWrite(h);
		await h.s.prompt(DECLINED, PERSON);
		await report.writing.promise;
		const replied = Promise.withResolvers<void>();
		h.s.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "assistant" && step(event.message) === "reply") {
				replied.resolve();
			}
		});
		const running = h.s.prompt(FIRST, PERSON).catch(() => undefined);
		await replied.promise;
		await h.agent.waitForIdle();
		const forked = await h.s.fork();
		report.written.resolve();
		await running;
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();
		await h.s.sessionManager.flush();

		const chain = [EARLIER, "reply", FIRST, "reply"];
		expect({ forked, reopened: await reopenedSteps([file, h.s.sessionManager.getSessionFile()]) }).toEqual({
			forked: true,
			reopened: [chain, chain],
		});
	});

	// Failure mode: a context reset lands after a retried run ended while its saves wait behind the refused attempt's
	// report write: the reset's bump drops those saves, so the file lacks the prompt and the reply the person was shown.
	it("keeps the saves that wait behind a refusal report's write through a context reset", async () => {
		const h = startSession([answer, contentRefusal, answer], {
			sessionManager: "persisted",
			settings: { "retry.enabled": false },
		});
		await explicit(h.s, EARLIER);
		const file = h.s.sessionManager.getSessionFile();
		const report = holdReportWrite(h);
		await h.s.prompt(FIRST, PERSON);
		await report.writing.promise;
		const replied = Promise.withResolvers<void>();
		h.s.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "assistant" && step(event.message) === "reply") {
				replied.resolve();
			}
		});
		expect(await h.s.retry()).toBe(true);
		await replied.promise;
		await h.agent.waitForIdle();
		// The retry's run ends its in-flight bracket once its loop resolves, ahead of the saves it waits for.
		for (let tick = 0; tick < 100 && h.s.isStreaming; tick++) await originalSchedulerWait(1);
		const reset = await h.s.resetSessionContext();
		report.written.resolve();
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();
		await h.s.sessionManager.flush();

		expect({ reset: reset !== undefined, reopened: await reopenedSteps([file]) }).toEqual({
			reset: true,
			reopened: [[EARLIER, "reply", FIRST, "reply"]],
		});
	});

	// Failure mode: records the session keeps without a turn wait behind a refusal report's write with no keyed save
	// behind them, and a settle of the saves in flight returns before they land: a view rebuilt from the saved session
	// then (a focus attach) lacks records whose events it never saw.
	it("settles the saves of records kept without a turn that wait behind a refusal report's write", async () => {
		const KEPT_KIND = "kept-without-turn";
		const kept = ["First kept record", "Second kept record", "Third kept record"];
		const h = startSession([answer, contentRefusal], {
			sessionManager: "persisted",
			settings: { "retry.enabled": false },
		});
		await explicit(h.s, EARLIER);
		const report = holdReportWrite(h);
		await h.s.prompt(DECLINED, PERSON);
		await report.writing.promise;
		// The events the session emits for a record it keeps without a turn: they add it to the transcript and save it.
		for (const content of kept) {
			const record: AgentMessage = {
				role: "custom",
				customType: KEPT_KIND,
				content,
				display: true,
				timestamp: Date.now(),
			};
			h.agent.emitExternalEvent({ type: "message_start", message: record });
			h.agent.emitExternalEvent({ type: "message_end", message: record });
		}
		const settled = h.s.settleInFlightMessagePersistence();
		report.written.resolve();
		await settled;

		const saved = h.s.sessionManager
			.getBranch()
			.flatMap(entry => (entry.type === "custom_message" && entry.customType === KEPT_KIND ? [entry.content] : []));
		expect(saved).toEqual(kept);
	});

	// Failure mode: a run that records no reply to its later request records what that request answers on the branch a
	// live branch selected.
	it.each<{
		name: string;
		later: (gate: SetupGate) => Turn;
		end: (h: Harness, gate: SetupGate) => Promise<unknown>;
	}>([
		{
			name: "an abort",
			later: writtenThenAborted,
			end: async (h, gate) => {
				const aborting = h.s.abort();
				gate.release();
				await aborting;
			},
		},
		{ name: "a refusal", later: refusedAt, end: async (_h, gate) => gate.release() },
	])("records nothing new when $name ends the later request after a branch at the prompt", async row => {
		const gate = hold();
		const h = startSession([callsProbe("probe-1"), row.later(gate), answer], { sessionManager: "persisted" });
		const { running } = await laterRequestHeld(h, gate, () => h.s.prompt(FIRST, PERSON));
		await h.s.branch(userEntryId(h.s, FIRST));
		await row.end(h, gate);
		await running.catch(() => undefined);
		await h.s.waitForIdle();

		const left = steps(h);
		expect({
			transcript: left.transcript.filter(record => record !== "reply"),
			saved: left.saved.filter(record => record !== "reply"),
		}).toEqual({ transcript: [], saved: [] });
	});

	// Failure mode: the refusal of the later request after a branch ends the hold, so input that arrives without authority
	// reaches the model, or the person's next request goes out without it.
	it("holds input for the explicit request after a refusal of the later request that follows a branch", async () => {
		const gate = hold();
		const h = startSession([callsProbe("probe-1"), refusedAt(gate), answer], { sessionManager: "persisted" });
		const { running } = await laterRequestHeld(h, gate, () => h.s.prompt(FIRST, PERSON));
		await h.s.branch(userEntryId(h.s, FIRST));
		gate.release();
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await holdInput(h.s);
		const from = h.provider.requests.length;

		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await h.s.waitForIdle();

		expect(behind(h.provider.requests[from], EXPLICIT, HELD)).toEqual({ counts: [1, 1, 1, 1], behind: true });
	});

	/**
	 * The person's FIRST runs: its first request waits until a background notice is queued, then calls the probe; the
	 * run's next request carries the notice after the probe's result and plays `later`, which waits at `gate` once the
	 * request reached the provider. Returns the run once that request waits and the session saved what came before it.
	 */
	async function noticeRequestHeld(later: (gate: SetupGate) => Turn) {
		const queued = hold();
		const gate = hold();
		const callsOnceQueued: Turn = async (stream, call) => {
			await queued.wait();
			callsProbe("probe-1")(stream, call);
		};
		const h = startSession([callsOnceQueued, later(gate), answer], { sessionManager: "persisted" });
		const running = h.s.prompt(FIRST, PERSON);
		await queued.reached;
		h.s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		queued.release();
		await gate.reached;
		await h.s.settleInFlightMessagePersistence();
		return { h, gate, running };
	}

	// Failure mode: the run's next request carries a background notice recorded after the probe's result, and a live
	// tree navigation to the prompt lands after the request's write, leaving the notice on the branch it moved off: the
	// provider accepts the request, and the notice is recorded ahead of the run's earlier records instead of behind
	// them, in the order the request sent them. With no move it stays where it ended; an abort records it ahead of the
	// aborted reply, as an abort with no move does, and so does a refusal, which then holds it: a refusal decides only
	// whether the notice reaches the model, not where the history keeps it.
	it.each<{
		name: string;
		move: boolean;
		later: (gate: SetupGate) => Turn;
		end: (h: Harness, gate: SetupGate) => Promise<unknown>;
		records: string[];
	}>([
		{
			name: "accepted after a tree navigation to the prompt",
			move: true,
			later: writtenThenAborted,
			end: async (_h, gate) => gate.release(),
			records: [FIRST, "call", "result", "background", "reply"],
		},
		{
			name: "accepted with no history edit",
			move: false,
			later: writtenThenAborted,
			end: async (_h, gate) => gate.release(),
			records: [FIRST, "call", "result", "background", "reply"],
		},
		{
			name: "refused after a tree navigation to the prompt",
			move: true,
			later: refusedAt,
			end: async (_h, gate) => gate.release(),
			records: ["background", "reply"],
		},
		{
			name: "aborted after a tree navigation to the prompt",
			move: true,
			later: writtenThenAborted,
			end: abortAt,
			records: ["background", "reply"],
		},
	])("records a background notice the run's next request carries when that request is $name", async row => {
		const { h, gate, running } = await noticeRequestHeld(row.later);
		if (row.move) await h.s.navigateTree(userEntryId(h.s, FIRST), {});
		await row.end(h, gate);
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();

		expect({ request: sent(h.provider.requests[1]), ...steps(h) }).toEqual({
			request: [FIRST, "call", "result", "background"],
			transcript: row.records,
			saved: row.records,
		});
	});

	/** The failing sequence of the refused row above: its later request carries the notice, then is refused. */
	async function refuseNoticeRequestAfterMove(): Promise<Harness> {
		const { h, gate, running } = await noticeRequestHeld(refusedAt);
		await h.s.navigateTree(userEntryId(h.s, FIRST), {});
		gate.release();
		await running.catch(() => undefined);
		return h;
	}

	/**
	 * A refusal of its admission ends a request whose own input, saved before a live tree navigation, the refusal
	 * records again on the selected branch ahead of the refused reply: `held`, saved as `label`, is a background notice
	 * the run's later request carries after a navigation to the prompt, or the person's prompt, saved at its claim,
	 * after a navigation to an earlier reply.
	 */
	const REFUSED_AFTER_MOVE: Array<{ name: string; held: string; label: string; refuse: () => Promise<Harness> }> = [
		{
			name: "a background notice the run's later request carried",
			held: MCP_MARKER,
			label: "background",
			refuse: refuseNoticeRequestAfterMove,
		},
		{
			name: "the person's prompt",
			held: FIRST,
			label: FIRST,
			refuse: async () => {
				const { h, gate, running, earlierReply } = await promptBeforeMove(refusedAt, FIRST, true, {
					settings: { "retry.enabled": false },
				});
				await h.s.navigateTree(earlierReply, {});
				gate.release();
				await running.catch(() => undefined);
				return h;
			},
		},
	];

	/** Runs `refuse` until the session is idle with every save done, and registers a background job's result kind. */
	async function refusedAfterMove(refuse: () => Promise<Harness>): Promise<Harness> {
		const h = await refuse();
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();
		registerYieldKind(h.s, JOB_KIND, true);
		return h;
	}

	// Failure mode: the refusal holds the copy the move left behind while its record on the selected branch goes out
	// unheld, so a background job's result or a peer's message sends input the refusal withheld.
	it.each(REFUSED_AFTER_MOVE)(
		"holds $name a refusal records after a tree navigation until the person's next request carries it once",
		async row => {
			const h = await refusedAfterMove(row.refuse);
			const from = h.provider.requests.length;
			void h.s.yieldQueue.enqueueWithReceipt(JOB_KIND, JOB_RESULT).catch(() => undefined);
			await h.s.waitForIdle();
			await h.s.deliverIrcMessage(peerMessage("peer-after-moved-refusal"));
			await h.s.waitForIdle();
			const automatic = h.provider.requests.slice(from);
			const next = h.provider.requests.length;
			await explicit(h.s, NEXT);
			await h.s.settleInFlightMessagePersistence();

			expect({
				automatic: automatic.map(request => [MCP_MARKER, FIRST].map(value => occurrences(request, value))),
				next: occurrences(h.provider.requests[next], row.held),
				saved: savedSteps(h.s.sessionManager).filter(record => record === row.label).length,
			}).toEqual({
				automatic: [
					[0, 0],
					[0, 0],
				],
				next: 1,
				saved: 1,
			});
		},
	);

	// Failure mode: the refusal holds only the record on the selected branch, so after a navigation back to the copy
	// the move left behind, a background job's result sends that copy.
	it("holds the copy a tree navigation left behind of a background notice a refusal records on the selected branch", async () => {
		const h = await refusedAfterMove(refuseNoticeRequestAfterMove);
		const selected = new Set(h.s.sessionManager.getBranch().map(entry => entry.id));
		const left = h.s.sessionManager
			.getEntries()
			.find(
				entry =>
					entry.type === "custom_message" && input(entry.content) === "background" && !selected.has(entry.id),
			);
		if (!left) throw new Error("Expected the notice's copy on the branch the move left");
		await h.s.navigateTree(left.id, {});
		const from = h.provider.requests.length;
		void h.s.yieldQueue.enqueueWithReceipt(JOB_KIND, JOB_RESULT).catch(() => undefined);
		await h.s.waitForIdle();

		expect({
			shown: steps(h).transcript.includes("background"),
			automatic: h.provider.requests.slice(from).map(request => occurrences(request, MCP_MARKER)),
		}).toEqual({ shown: true, automatic: [0] });
	});

	// Failure mode: a steer the run takes after a request the provider accepted after a live tree navigation is recorded
	// ahead of the input that acceptance recorded, or not at all, or that input lands ahead of the run's earlier records,
	// so the history no longer holds what the run sent in the order it sent it.
	it("records a steer accepted later in the run behind the input recorded at an acceptance after a tree navigation", async () => {
		const streaming = hold();
		const callsAfterSteer =
			(gate: SetupGate): Turn =>
			async stream => {
				await gate.wait();
				stream.push({ type: "start", partial: text("") });
				await streaming.wait();
				finishWithToolCall(stream);
			};
		const { h, gate, running } = await noticeRequestHeld(callsAfterSteer);
		await h.s.navigateTree(userEntryId(h.s, FIRST), {});
		gate.release();
		await streaming.reached;
		await h.s.steer(NEXT, undefined, PERSON);
		streaming.release();
		await running;
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();

		const chain = [FIRST, "call", "result", "background", "call", "result", NEXT, "reply"];
		expect({ request: sent(h.provider.requests[2]), ...steps(h) }).toEqual({
			request: [FIRST, "call", "result", "background", "call", "result", NEXT],
			transcript: chain,
			saved: chain,
		});
	});

	/** The session's agent start for input holding `value` prepares RECALL_NOTICE, a memory-recall notice behind it. */
	function prepareRecallFor(value: string): void {
		const build = SessionTools.prototype.buildSystemPromptForAgentStart;
		vi.spyOn(SessionTools.prototype, "buildSystemPromptForAgentStart").mockImplementation(async function (
			this: SessionTools,
			...args
		) {
			const prepared = await build.apply(this, args);
			if (!args[0].includes(value)) return prepared;
			return { ...prepared, memoryNotice: { content: RECALL_NOTICE, details: undefined } };
		});
	}

	// Failure mode: a prompt's memory-recall notice waits for its request's acceptance, and a live branch at the prompt
	// lands after the write: the provider accepts the request, and the notice is recorded ahead of the prompt it was
	// prepared for, out of the order the request sent them.
	it("records a prompt and its memory-recall notice accepted after a branch at it in the order its request sent them", async () => {
		prepareRecallFor(FIRST);
		const gate = hold();
		const h = startSession([writtenThenAborted(gate), answer], { sessionManager: "persisted" });
		const prompted = Promise.withResolvers<void>();
		h.s.subscribe(event => {
			if (event.type === "message_end" && step(event.message) === FIRST) prompted.resolve();
		});
		const running = h.s.prompt(FIRST, PERSON);
		await gate.reached;
		await prompted.promise;
		await h.s.settleInFlightMessagePersistence();
		h.s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
		await h.s.branch(userEntryId(h.s, FIRST));
		gate.release();
		await running;
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();

		const chain = [FIRST, "recall", "reply", "background", "reply"];
		expect({ request: sent(h.provider.requests[0]), ...steps(h) }).toEqual({
			request: [FIRST, "recall"],
			transcript: chain,
			saved: chain,
		});
	});

	// Failure mode: the person's follow-up carries the input a refusal held, with its memory-recall notice, and a live
	// tree navigation lands after the request's write: the provider accepts it, and the held input and the notice are
	// recorded in the order their events ended, not the order the request sent them, ahead of the prompt the request
	// released, or twice; or the transcript holds them in another order than the saved branch.
	it("records the held input a follow-up carries, accepted after a tree navigation, once in that request's order", async () => {
		prepareRecallFor(EXPLICIT);
		const gate = hold();
		const h = startSession([answer, refuse, writtenThenAborted(gate), answer], { sessionManager: "persisted" });
		await explicit(h.s, EARLIER);
		const earlierReply = h.s.sessionManager.getLeafId();
		if (!earlierReply) throw new Error("Expected EARLIER's saved reply");
		await refusedRun(h);
		await holdInput(h.s);
		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await gate.reached;
		await h.s.settleInFlightMessagePersistence();
		await h.s.navigateTree(earlierReply, {});
		gate.release();
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();

		const carried = [EXPLICIT, HELD_USER_TEXT, "recall", HELD_NEXT_TURN, "background"];
		const chain = [EARLIER, "reply", FIRST, ...carried, "reply"];
		expect({ request: sent(h.provider.requests[2]), ...steps(h) }).toEqual({
			request: [EARLIER, "reply", FIRST, "reply", ...carried],
			transcript: chain,
			saved: chain,
		});
	});

	// Failure mode: a live tree navigation lands between the write and the acceptance of the person's follow-up that
	// carries input a refusal held; the provider accepts it and the reply is aborted, and the follow-up or a held
	// addition is saved twice, not at all, or out of the order the request sent them.
	it("saves a follow-up and its held additions accepted after a tree navigation once in order when the reply is aborted", async () => {
		const gate = hold();
		const h = startSession([answer, refuse, acceptedStreaming("text")(gate), answer], {
			sessionManager: "persisted",
		});
		await explicit(h.s, EARLIER);
		const earlierReply = h.s.sessionManager.getLeafId();
		if (!earlierReply) throw new Error("Expected EARLIER's saved reply");
		await refusedRun(h);
		await holdInput(h.s);
		await h.s.followUp(EXPLICIT, undefined, PERSON);
		await gate.reached;
		await h.s.settleInFlightMessagePersistence();
		await h.s.navigateTree(earlierReply, {});
		const content = streamed(h, "text_delta");
		gate.release();
		await content;
		await h.s.abort();
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();

		const carried = [EXPLICIT, HELD_USER_TEXT, HELD_NEXT_TURN, "background"];
		const own = (records: string[]) => records.filter(record => carried.includes(record));
		const { transcript, saved } = steps(h);
		expect({
			request: own(sent(h.provider.requests[2])),
			transcript: own(transcript),
			saved: own(saved),
		}).toEqual({ request: carried, transcript: carried, saved: carried });
	});

	// Failure mode: a live tree navigation to before the run lands while the run's later request, which carries a steer,
	// waits; the provider accepts it, and the steer is saved where the move left the history ahead of the run's earlier
	// records, which come back behind it, so the history holds them out of the order the request sent them, twice, or,
	// when the reply is aborted, differs from the transcript until a reload.
	it.each<{ name: string; later: (gate: SetupGate) => Turn; end: (h: Harness, gate: SetupGate) => Promise<void> }>([
		{ name: "completes", later: writtenThenAborted, end: async (_h, gate) => gate.release() },
		{
			name: "is aborted",
			later: acceptedStreaming("text"),
			end: async (h, gate) => {
				const content = streamed(h, "text_delta");
				gate.release();
				await content;
				await h.s.abort();
			},
		},
	])(
		"records the run's earlier records ahead of the steer its later request carried when the reply $name",
		async row => {
			const called = hold();
			const callsAfterGate: Turn = async stream => {
				const toolCall: ToolCall = { type: "toolCall", id: "probe-1", name: "probe", arguments: {} };
				const message = reply([toolCall], "toolUse");
				stream.push({ type: "start", partial: message });
				stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
				stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
				await called.wait();
				stream.push({ type: "done", reason: "toolUse", message });
			};
			const gate = hold();
			const h = startSession([answer, callsAfterGate, row.later(gate), answer], { sessionManager: "persisted" });
			await explicit(h.s, EARLIER);
			const earlierReply = h.s.sessionManager.getLeafId();
			if (!earlierReply) throw new Error("Expected EARLIER's saved reply");
			const running = h.s.prompt(FIRST, PERSON);
			await called.reached;
			await h.s.steer(NEXT, undefined, PERSON);
			called.release();
			await gate.reached;
			await h.s.settleInFlightMessagePersistence();
			await h.s.navigateTree(earlierReply, {});
			await row.end(h, gate);
			await running.catch(() => undefined);
			await h.s.waitForIdle();
			await h.s.settleInFlightMessagePersistence();

			const chain = [EARLIER, "reply", FIRST, "call", "result", NEXT, "reply"];
			expect({ request: sent(h.provider.requests[2]), ...steps(h) }).toEqual({
				request: [EARLIER, "reply", FIRST, "call", "result", NEXT],
				transcript: chain,
				saved: chain,
			});
		},
	);

	// Failure mode: the provider accepts the request after a tree navigation to its prompt took the prompt back into the
	// editor, and an abort ends the run: the acceptance committed the prompt and the memory-recall notice prepared for
	// it, yet the transcript drops the notice while the saved branch keeps it, or neither keeps it.
	it("keeps the memory-recall notice of a prompt accepted after a tree navigation to it took it back, before an abort", async () => {
		prepareRecallFor(FIRST);
		const { h, gate, running } = await runningPrompt(gate => async (stream, { options }) => {
			await gate.wait();
			options?.signal?.addEventListener(
				"abort",
				() => stream.push({ type: "error", reason: "aborted", error: text("", "aborted") }),
				{ once: true },
			);
			stream.push({ type: "start", partial: text("") });
		});
		const { editorText } = await h.s.navigateTree(userEntryId(h.s, FIRST), {});
		const accepted = streamed(h, "accepted");
		gate.release();
		await accepted;
		await h.s.abort();
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();

		const chain = [EARLIER, "reply", FIRST, "recall", "reply"];
		expect({ ...steps(h), draft: editorText }).toEqual({ transcript: chain, saved: chain, draft: FIRST });
	});

	/**
	 * After answered EARLIER and EXPLICIT, a DECLINED whose refusal report's write holds every later save, the person's
	 * FIRST is written and, unless `stay`, a tree navigation to EARLIER's reply lands; the provider then accepts the
	 * request and streams text, while the record of FIRST at that acceptance still waits behind the held write.
	 */
	async function acceptedWhileSavesWait(stay = false) {
		const gate = hold();
		const h = startSession([answer, answer, contentRefusal, acceptedStreaming("text")(gate), answer], {
			sessionManager: "persisted",
			settings: { "retry.enabled": false },
		});
		await explicit(h.s, EARLIER);
		const earlierReply = h.s.sessionManager.getLeafId();
		if (!earlierReply) throw new Error("Expected EARLIER's saved reply");
		await explicit(h.s, EXPLICIT);
		const explicitReply = h.s.sessionManager.getLeafId();
		if (!explicitReply) throw new Error("Expected EXPLICIT's saved reply");
		const { writing, written } = holdReportWrite(h);
		await h.s.prompt(DECLINED, PERSON);
		await writing.promise;
		const running = h.s.prompt(FIRST, PERSON);
		await gate.reached;
		if (!stay) await h.s.navigateTree(earlierReply, {});
		const content = streamed(h, "text_delta");
		gate.release();
		await content;
		return { h, written, running, explicitReply };
	}

	// Failure mode: a second tree navigation lands after the provider accepted the request the first one came before,
	// while the record of that request's input still waits behind an earlier save: the record is dropped with the
	// history the second navigation left, and the aborted reply is recorded at the newest leaf without the prompt.
	it("records the accepted prompt at the newest leaf when a second tree navigation lands before its record", async () => {
		const { h, written, running, explicitReply } = await acceptedWhileSavesWait();
		await h.s.navigateTree(explicitReply, {});
		written.resolve();
		await h.s.settleInFlightMessagePersistence();
		await h.s.abort();
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();

		const chain = [EARLIER, "reply", EXPLICIT, "reply", FIRST, "reply"];
		expect(steps(h)).toEqual({ transcript: chain, saved: chain });
	});

	// Failure mode: a new session lands after the provider accepted the request a tree navigation came before, while
	// the record of that request's input still waits behind an earlier save, and the old conversation's prompt is
	// recorded into the session that replaced it.
	it("keeps an accepted prompt's waiting record out of the session a new session opens", async () => {
		const { h, written, running } = await acceptedWhileSavesWait();
		await h.s.newSession();
		written.resolve();
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();

		expect(steps(h)).toEqual({ transcript: [], saved: [] });
	});

	// Failure mode: a new session or a switch replaces the conversation while the saves of the request the provider
	// accepted still wait behind an earlier write: the transition drops the prompt's waiting save and writes the reply it
	// aborted straight into the session it leaves, which, reopened, holds that reply without the prompt it answers.
	// Contrasts: a plain abort keeps both; a branch leaves the run's records to the session it opens.
	it.each<{ name: string; stay?: true; edit: (h: Harness) => Promise<unknown>; left: string[]; opened: string[] }>([
		{
			name: "a new session after a tree navigation",
			edit: h => h.s.newSession(),
			left: [EARLIER, "reply", FIRST, "reply"],
			opened: [],
		},
		{
			name: "a switch after a tree navigation",
			edit: async h => h.s.switchSession(await targetSessionFile()),
			left: [EARLIER, "reply", FIRST, "reply"],
			opened: [],
		},
		{
			name: "a new session with no move",
			stay: true,
			edit: h => h.s.newSession(),
			left: [EARLIER, "reply", EXPLICIT, "reply", FIRST, "reply"],
			opened: [],
		},
		{
			name: "a plain abort with no move",
			stay: true,
			edit: h => h.s.abort(),
			left: [EARLIER, "reply", EXPLICIT, "reply", FIRST, "reply"],
			opened: [EARLIER, "reply", EXPLICIT, "reply", FIRST, "reply"],
		},
		{
			name: "a branch at EARLIER after a tree navigation",
			edit: h => h.s.branch(userEntryId(h.s, EARLIER)),
			left: [EARLIER, "reply", EXPLICIT, "reply"],
			opened: [FIRST, "reply"],
		},
	])("saves the accepted prompt ahead of its aborted reply in its own session after $name", async row => {
		const { h, written, running } = await acceptedWhileSavesWait(row.stay);
		await h.s.sessionManager.flush();
		const file = h.s.sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		await row.edit(h);
		written.resolve();
		await h.s.settleInFlightMessagePersistence();
		await h.s.abort();
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();
		await h.s.sessionManager.flush();
		const left = await SessionManager.open(file);
		const reopened = savedSteps(left);
		await left.close();

		expect({ left: reopened, opened: steps(h) }).toEqual({
			left: row.left,
			opened: { transcript: row.opened, saved: row.opened },
		});
	});

	// Failure mode: a new session or a switch starts while the run is idle and its saves still wait behind an earlier
	// write: nothing ended while disconnected, so nothing makes the transition wait, and the old conversation's saves run
	// after the replacement, into the session it opens.
	it.each<{ name: string; replace: (h: Harness) => Promise<unknown> }>([
		{ name: "a new session", replace: h => h.s.newSession() },
		{ name: "a switch to another session", replace: async h => h.s.switchSession(await targetSessionFile()) },
	])("saves an idle run's waiting records in its own session when $name starts", async row => {
		const h = startSession([answer, contentRefusal, answer, answer], {
			sessionManager: "persisted",
			settings: { "retry.enabled": false },
		});
		await explicit(h.s, EARLIER);
		const file = h.s.sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		const { writing, written } = holdReportWrite(h);
		await h.s.prompt(DECLINED, PERSON);
		await writing.promise;
		const replied = Promise.withResolvers<void>();
		h.s.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "assistant") replied.resolve();
		});
		const running = h.s.prompt(FIRST, PERSON).catch(() => undefined);
		await replied.promise;
		await h.agent.waitForIdle();
		await row.replace(h);
		written.resolve();
		await running;
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();
		const left = await SessionManager.open(file);
		const reopened = savedSteps(left);
		await left.close();

		expect({ left: reopened, opened: steps(h) }).toEqual({
			left: [EARLIER, "reply", FIRST, "reply"],
			opened: { transcript: [], saved: [] },
		});
	});

	// Failure mode: the session is disposed in the same tick as a reply's message_end, as a host that closes at the
	// reply does, or while the run's saves wait behind an earlier write: dispose drops the saves of messages that
	// already ended, so the file a revival reopens lacks the reply, or the prompt and its reply, the person was shown.
	it.each<{ name: string; held: boolean }>([
		{ name: "in the same tick as the reply's message_end", held: false },
		{ name: "while the run's saves wait behind an earlier write", held: true },
	])("keeps the saves of what ended before a dispose $name", async row => {
		const h = startSession(row.held ? [answer, contentRefusal, answer] : [answer, answer], {
			sessionManager: "persisted",
			settings: { "retry.enabled": false },
		});
		await explicit(h.s, EARLIER);
		const file = h.s.sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		const report = row.held ? holdReportWrite(h) : undefined;
		if (report) {
			await h.s.prompt(DECLINED, PERSON);
			await report.writing.promise;
		}
		let disposing: Promise<void> | undefined;
		const replied = Promise.withResolvers<void>();
		h.s.subscribe(event => {
			if (event.type !== "message_end" || event.message.role !== "assistant") return;
			if (!row.held) disposing = h.s.dispose();
			replied.resolve();
		});
		const running = h.s.prompt(FIRST, PERSON).catch(() => undefined);
		await replied.promise;
		disposing ??= h.s.dispose();
		report?.written.resolve();
		await disposing;
		await running;
		const left = await SessionManager.open(file);
		const reopened = savedSteps(left);
		await left.close();

		expect(reopened).toEqual([EARLIER, "reply", FIRST, "reply"]);
	});

	// Failure mode: the session is disposed while the run's saves wait behind two refusal reports: the first never
	// finishes writing, and each waits out its own bound in turn, so the dispose's drain bound runs out first and the
	// file closes before the saves behind the second report run; or the second report's write starts after dispose and
	// fails with nothing left to observe it (an unhandled rejection, which fails the test run).
	it("keeps the saves that wait behind two pending refusal reports when the session is disposed", async () => {
		const DECLINED_AGAIN = "Request the provider declines again";
		const h = startSession([answer, contentRefusal, contentRefusal, answer], {
			sessionManager: "persisted",
			settings: { "retry.enabled": false },
		});
		await explicit(h.s, EARLIER);
		const file = h.s.sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		const reportDir = h.s.sessionManager.getArtifactsDir();
		const writing = Promise.withResolvers<void>();
		let reportWrites = 0;
		const mkdir = fs.promises.mkdir;
		vi.spyOn(fs.promises, "mkdir").mockImplementation(async function (this: typeof fs.promises, ...args) {
			if (args[0] === reportDir) {
				reportWrites++;
				if (reportWrites > 1) throw new Error("The report directory is gone");
				writing.resolve();
				await Promise.withResolvers<void>().promise;
			}
			await mkdir.apply(this, args);
		});
		await h.s.prompt(DECLINED, PERSON);
		await writing.promise;
		await h.s.prompt(DECLINED_AGAIN, PERSON);
		const replied = Promise.withResolvers<void>();
		h.s.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "assistant" && step(event.message) === "reply") {
				replied.resolve();
			}
		});
		const running = h.s.prompt(FIRST, PERSON).catch(() => undefined);
		await replied.promise;
		await h.s.dispose();
		await running;
		const left = await SessionManager.open(file);
		const reopened = savedSteps(left);
		await left.close();

		expect({ reopened, reportWrites }).toEqual({ reopened: [EARLIER, "reply", FIRST, "reply"], reportWrites: 1 });
	}, 15_000);

	// Failure mode: dispose lands after the run took the person's steer at its boundary and before its next request goes
	// out: the request is sent anyway, with the steer, its reply saved after dispose; or the steer, untaken input since
	// its request never went out, or the follow-up still queued is saved.
	it("sends nothing after dispose and saves no input a request stopped by dispose took", async () => {
		const streaming = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const h = startSession([streamThen(streaming, proceed.promise, stream => finishWithToolCall(stream)), answer], {
			sessionManager: "persisted",
			settings: { "retry.enabled": false },
		});
		const running = h.s.prompt(FIRST, PERSON).catch(() => undefined);
		await streaming.promise;
		const file = h.s.sessionManager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		await h.s.steer(NEXT, undefined, PERSON);
		await h.s.followUp(EXPLICIT, undefined, PERSON);
		let from: number | undefined;
		// Dispose begins once the run has taken the steer into its next request, before that request's gate is asked.
		h.agent.addBeforeModelCallHook((_signal, context) => {
			if (from !== undefined || !JSON.stringify(context.messages).includes(NEXT)) return;
			from = h.provider.requests.length;
			h.s.beginDispose();
		});
		proceed.resolve();
		await running;
		await h.s.dispose();
		const left = await SessionManager.open(file);
		const reopened = savedSteps(left);
		await left.close();

		expect({ sent: from === undefined ? undefined : h.provider.requests.length - from, reopened }).toEqual({
			sent: 0,
			reopened: [FIRST, "call", "result"],
		});
	});

	// Failure mode: a live tree navigation lands before the provider accepts the person's request, and its reply is
	// aborted while the saves wait behind an earlier write: the view redraws from the saved history before the aborted
	// reply's save, so the reply, whose live block already ended, vanishes from the view, or it redraws twice.
	it("redraws the transcript once, after the save of an accepted request's aborted reply", async () => {
		const { h, written, running } = await acceptedWhileSavesWait();
		const replies = () => savedSteps(h.s.sessionManager).filter(record => record === "reply").length;
		const redraws: number[] = [];
		const ended = Promise.withResolvers<void>();
		h.s.subscribe(event => {
			if (event.type === "transcript_rewritten") redraws.push(replies());
			if (event.type === "message_end" && event.message.role === "assistant") ended.resolve();
		});
		const aborting = h.s.abort();
		await ended.promise;
		written.resolve();
		await aborting;
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();
		await h.s.waitForIdle();

		const chain = [EARLIER, "reply", FIRST, "reply"];
		expect({ redraws, ...steps(h) }).toEqual({ redraws: [2], transcript: chain, saved: chain });
	});

	// Failure mode: a live tree navigation lands before the provider accepts the person's request, and the reply calls
	// tools whose results are saved behind the record of that acceptance: the view redraws before those saves are done,
	// so its redraw drops the records that end after it, or it redraws more than once.
	it("redraws the transcript once, after the saves of the tool batch its accepted reply called", async () => {
		const calls = ["probe-1", "probe-2", "probe-3"];
		const gate = hold();
		const callsBatch: Turn = async stream => {
			await gate.wait();
			const toolCalls: ToolCall[] = calls.map(id => ({ type: "toolCall", id, name: "probe", arguments: {} }));
			const message = reply(toolCalls, "toolUse");
			stream.push({ type: "start", partial: message });
			stream.push({ type: "done", reason: "toolUse", message });
		};
		const h = startSession([answer, answer, contentRefusal, callsBatch, answer], {
			sessionManager: "persisted",
			settings: { "retry.enabled": false },
		});
		await explicit(h.s, EARLIER);
		const earlierReply = h.s.sessionManager.getLeafId();
		if (!earlierReply) throw new Error("Expected EARLIER's saved reply");
		await explicit(h.s, EXPLICIT);
		const { writing, written } = holdReportWrite(h);
		await h.s.prompt(DECLINED, PERSON);
		await writing.promise;
		const running = h.s.prompt(FIRST, PERSON);
		await gate.reached;
		await h.s.navigateTree(earlierReply, {});
		const results = () => savedSteps(h.s.sessionManager).filter(record => record === "result").length;
		const redraws: number[] = [];
		const answered = Promise.withResolvers<void>();
		h.s.subscribe(event => {
			if (event.type === "transcript_rewritten") redraws.push(results());
			if (event.type === "message_end" && step(event.message) === "reply") answered.resolve();
		});
		gate.release();
		await answered.promise;
		written.resolve();
		await running;
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();
		await h.s.waitForIdle();

		const chain = [EARLIER, "reply", FIRST, "call", "result", "result", "result", "reply"];
		expect({ redraws, ...steps(h) }).toEqual({ redraws: [calls.length], transcript: chain, saved: chain });
	});

	// Failure mode: a live tree navigation lands before the provider accepts the person's request, and the request is
	// aborted: the redraw comes before the aborted reply's save, so a consumer that reads the saved branch at the redraw
	// (the collab host forwards entries and events in emission order) misses the reply, and no later event brings it.
	it("redraws the transcript after the save of a never-accepted request's aborted reply", async () => {
		const { h, gate, running } = await runningPrompt(writtenThenAborted);
		await h.s.navigateTree(replyBefore(h.s, FIRST), {});
		const atRedraw: string[][] = [];
		h.s.subscribe(event => {
			if (event.type === "transcript_rewritten") atRedraw.push(savedSteps(h.s.sessionManager));
		});
		const aborting = h.s.abort();
		gate.release();
		await aborting;
		await running.catch(() => undefined);
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();

		const chain = [EARLIER, "reply", FIRST, "reply"];
		expect({ atRedraw, ...steps(h) }).toEqual({ atRedraw: [chain], transcript: chain, saved: chain });
	});

	// Failure mode: a live tree navigation lands before the provider accepts the person's request, the reply calls
	// tools, and the run's next request carries a background notice queued during that batch, all while the saves wait
	// behind an earlier write: the record of the first acceptance saves the notice too, so the saved branch holds it
	// twice and a reload shows and sends it twice.
	it("saves once a background notice a later request of the run carries while the record of an acceptance waits", async () => {
		const calls = ["probe-1", "probe-2", "probe-3"];
		const gate = hold();
		const callsBatch: Turn = async stream => {
			await gate.wait();
			const toolCalls: ToolCall[] = calls.map(id => ({ type: "toolCall", id, name: "probe", arguments: {} }));
			const message = reply(toolCalls, "toolUse");
			stream.push({ type: "start", partial: message });
			stream.push({ type: "done", reason: "toolUse", message });
		};
		const h = startSession([answer, answer, contentRefusal, callsBatch, answer, answer], {
			sessionManager: "persisted",
			settings: { "retry.enabled": false },
		});
		await explicit(h.s, EARLIER);
		const earlierReply = h.s.sessionManager.getLeafId();
		if (!earlierReply) throw new Error("Expected EARLIER's saved reply");
		await explicit(h.s, EXPLICIT);
		const { writing, written } = holdReportWrite(h);
		await h.s.prompt(DECLINED, PERSON);
		await writing.promise;
		const running = h.s.prompt(FIRST, PERSON);
		await gate.reached;
		await h.s.navigateTree(earlierReply, {});
		const answered = Promise.withResolvers<void>();
		let queued = false;
		h.s.subscribe(event => {
			if (event.type === "tool_execution_start" && !queued) {
				queued = true;
				h.s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
			}
			if (event.type === "message_end" && step(event.message) === "reply") answered.resolve();
		});
		gate.release();
		await answered.promise;
		written.resolve();
		await running;
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();
		const recorded = steps(h);
		const next = h.provider.requests.length;
		await explicit(h.s, NEXT);

		const chain = [EARLIER, "reply", FIRST, "call", "result", "result", "result", "background", "reply"];
		expect({
			carried: occurrences(h.provider.requests[next - 1], MCP_MARKER),
			...recorded,
			next: occurrences(h.provider.requests[next], MCP_MARKER),
		}).toEqual({ carried: 1, transcript: chain, saved: chain, next: 1 });
	});

	describe("drawn live", () => {
		/**
		 * A session over `turns`, drawn by an InteractiveMode that follows its events. Its extension's command context
		 * makes the live edits, so they reach the view through the extension UI's session actions, as an extension's do.
		 */
		async function drawnSession(turns: Turn[], options: TestSessionOptions = {}) {
			resetSettingsForTest();
			await Settings.init({ inMemory: true, cwd: process.cwd() });
			onDispose(() => resetSettingsForTest());
			const provider = new Provider(turns);
			const test = await createExtensionSession(() => {}, {
				tools: [probeTool],
				sessionManager: "persisted",
				...options,
				agent: { streamFn: provider.stream, convertToLlm },
				config: { sideStreamFn: provider.side },
			});
			const h: Harness = { ...test, s: test.session, provider };
			initTheme();
			const mode = new InteractiveMode(
				h.s,
				"test",
				undefined,
				undefined,
				undefined,
				undefined,
				createModeTerminal().frame,
			);
			onDispose(() => mode.stop());
			mode.isInitialized = true;
			mode.eventController.subscribeToAgent();
			await mode.initHooksAndCustomTools();
			await mode.renderInitialMessages();
			const runner = h.s.extensionRunner;
			if (!runner) throw new Error("Expected the session's extension runner");
			return { h, mode, edits: runner.createCommandContext() };
		}

		/** The run settled, and the view handled every event it sent. */
		async function settled(h: Harness, mode: InteractiveMode): Promise<void> {
			await h.s.waitForIdle();
			await h.s.settleInFlightMessagePersistence();
			await mode.eventController.runSerialized(async () => {});
		}

		/**
		 * The view's blocks as the records they draw, in order: a user block as its prompt, the reply still streaming as
		 * `streaming`, another reply block as `reply`, or as `call` when it shows no text (the turn only calls the probe),
		 * the probe's card as `result` once it shows the result, else as `running`.
		 */
		const drawn = (mode: InteractiveMode): string[] =>
			mode.shell.transcript.blocks().flatMap(block => {
				const entry = mode.transcriptEntry(block);
				const shown = blockText(block).trim();
				if (entry?.kind === "message") return step(entry.message) ?? [];
				if (entry?.kind === "assistant") {
					if (block === mode.streaming?.block) return "streaming";
					return shown ? "reply" : "call";
				}
				if (entry?.kind === "tool") return shown.includes("probed") ? "result" : "running";
				return [];
			});

		// Failure mode: the run records the prompt, the call and its result again ahead of the reply that follows a live
		// branch while the tool ran, but the view draws them below that reply as appended rows, without the tool's card,
		// so the person sees an order the history does not hold until the transcript is drawn again.
		it.each<{ name: string; branch: boolean; abort: boolean; chain: string[] }>([
			{ name: "no history edit", branch: false, abort: false, chain: [FIRST, "call", "result", "reply"] },
			{
				name: "a branch at the prompt while the tool runs",
				branch: true,
				abort: false,
				chain: [FIRST, "call", "result", "reply"],
			},
			{
				name: "a branch at the prompt while the tool runs and an abort of the later request",
				branch: true,
				abort: true,
				chain: ["reply"],
			},
		])("draws the run's records live in the transcript's order after $name", async row => {
			const toolStarted = Promise.withResolvers<void>();
			const releaseTool = Promise.withResolvers<void>();
			const tool: AgentTool = {
				...probeTool,
				execute: async () => {
					toolStarted.resolve();
					await releaseTool.promise;
					return { content: [{ type: "text", text: "probed" }] };
				},
			};
			const gate = hold();
			const { h, mode, edits } = await drawnSession([callsProbe("probe-1"), writtenThenAborted(gate), answer], {
				tools: [tool],
			});
			const callSaved = Promise.withResolvers<void>();
			h.s.sessionManager.onEntryAppended = entry => {
				if (entry.type === "message" && entry.message.role === "assistant") callSaved.resolve();
			};
			const running = h.s.prompt(FIRST, PERSON);
			await toolStarted.promise;
			await callSaved.promise;
			h.s.sessionManager.onEntryAppended = undefined;
			if (row.branch) await edits.branch(userEntryId(h.s, FIRST));
			releaseTool.resolve();
			await gate.reached;
			if (row.abort) {
				const aborting = h.s.abort();
				gate.release();
				await aborting;
			} else gate.release();
			await running.catch(() => undefined);
			await settled(h, mode);

			expect({ drawn: drawn(mode), transcript: steps(h).transcript }).toEqual({
				drawn: row.chain,
				transcript: row.chain,
			});
		});

		// Failure mode: a live tree navigation lands while the provider streams the running prompt's reply, before the
		// prompt's save: the view's rebuild drops the streaming reply, and the prompt recorded again ahead of it is drawn
		// alone, so the person never sees the reply the history holds.
		it("draws the prompt and its reply live when a tree navigation rebuilds the transcript before the prompt's save", async () => {
			const accept = hold();
			const respond = hold();
			const acceptedThenAnswered: Turn = async (stream, call) => {
				await accept.wait();
				stream.push({ type: "start", partial: text("") });
				await respond.wait();
				stop(stream, call);
			};
			const { h, mode, edits } = await drawnSession([answer, contentRefusal, acceptedThenAnswered, answer]);
			await explicit(h.s, EARLIER);
			const { writing, written } = holdReportWrite(h);
			await h.s.prompt(DECLINED, PERSON);
			await writing.promise;
			const recordedFirst = Promise.withResolvers<void>();
			const replyStarted = Promise.withResolvers<void>();
			h.s.subscribe(event => {
				if (event.type === "message_end" && step(event.message) === FIRST) recordedFirst.resolve();
				if (event.type === "message_start" && event.message.role === "assistant") replyStarted.resolve();
			});
			const running = h.s.prompt(FIRST, PERSON);
			await accept.reached;
			const parked = Promise.withResolvers<void>();
			const proceed = Promise.withResolvers<void>();
			const load = SessionSecrets.prototype.load;
			vi.spyOn(SessionSecrets.prototype, "load").mockImplementationOnce(async function (
				this: SessionSecrets,
				...args
			) {
				parked.resolve();
				await proceed.promise;
				return load.apply(this, args);
			});
			const editing = edits.navigateTree(replyBefore(h.s, DECLINED), {});
			await parked.promise;
			accept.release();
			await recordedFirst.promise;
			await replyStarted.promise;
			proceed.resolve();
			await editing;
			await mode.eventController.runSerialized(async () => {});
			// The streaming reply keeps its row through the navigation's rebuild, below what the transcript holds.
			const streaming = drawn(mode);
			respond.release();
			written.resolve();
			await running;
			await settled(h, mode);

			const chain = [EARLIER, "reply", FIRST, "reply"];
			expect({ streaming, drawn: drawn(mode), transcript: steps(h).transcript }).toEqual({
				streaming: [EARLIER, "reply", "streaming"],
				drawn: chain,
				transcript: chain,
			});
		});
	});
});

describe("a side turn beside the run's written request", () => {
	/** The run's input a side request carries, in order: a keyword's notice, the prompt, a follow-up. */
	const runInput = (context: Context | undefined): string[] =>
		(context?.messages ?? []).flatMap(message => {
			const content = JSON.stringify(message.content);
			if (content.includes(ULTRATHINK_TEXT)) return ["notice"];
			return [FIRST, EXPLICIT].filter(value => content.includes(value));
		});

	const KEYWORD_PROMPT = `${FIRST}, ultrathink`;

	/**
	 * A session over `turns` and `options` whose side requests land in `sideRequests`, each answered once `sideGate`, when
	 * given, lets it.
	 */
	function sideSession(turns: Turn[], sideGate?: SetupGate, options: TestSessionOptions = {}) {
		const sideRequests: Context[] = [];
		const side: StreamFn = (model, context) => {
			sideRequests.push(context);
			const stream = new AssistantMessageEventStream();
			void (sideGate ? sideGate.wait() : Promise.resolve()).then(() => answer(stream, { model, context }));
			return stream;
		};
		return { h: startSession(turns, { ...options, config: { sideStreamFn: side } }), sideRequests };
	}

	const sideTurn = (h: Harness) =>
		h.s.runEphemeralTurn({ promptText: SIDE_QUESTION, tools: false, origin: "outside" });

	// Failure mode: a side turn while the run's request is written but not yet accepted is built without the input that
	// request sent (a keyword prompt with its notice, a follow-up the run took), whose events wait for the provider's
	// acceptance, so the side turn answers without the request it runs beside.
	it.each<{ name: string; start: (h: Harness) => Promise<unknown>; heldSide: boolean; carried: string[] }>([
		{
			name: "a prompt whose keyword adds a notice",
			start: h => h.s.prompt(KEYWORD_PROMPT, PERSON),
			heldSide: false,
			carried: ["notice", FIRST],
		},
		{
			name: "a prompt whose keyword adds a notice, the side request held at its provider",
			start: h => h.s.prompt(KEYWORD_PROMPT, PERSON),
			heldSide: true,
			carried: ["notice", FIRST],
		},
		{
			name: "a plain prompt",
			start: h => h.s.prompt(FIRST, PERSON),
			heldSide: false,
			carried: [FIRST],
		},
		{
			name: "a follow-up a continue run took, the side request held at its provider",
			start: h => h.s.followUp(EXPLICIT, undefined, PERSON),
			heldSide: true,
			carried: [EXPLICIT],
		},
	])("carries the run's written request input in a side turn's request during $name", async row => {
		const gate = hold();
		const sideGate = hold();
		const { h, sideRequests } = sideSession([writtenThenAborted(gate), answer], row.heldSide ? sideGate : undefined);
		const running = row.start(h);
		await gate.reached;
		const side = sideTurn(h);
		if (row.heldSide) await sideGate.reached;
		else await side;
		const carried = runInput(sideRequests[0]);
		sideGate.release();
		await side;
		gate.release();
		await running;
		await h.s.waitForIdle();

		expect(carried).toEqual(row.carried);
	});

	// Failure mode: a side turn started as the run's request is handed to its provider, before any event of that
	// request's input reaches the session, is built without that input.
	it("carries the written request input in a side turn started as the request is sent", async () => {
		const gate = hold();
		let side: Promise<unknown> | undefined;
		const sendsThenSides: Turn = (stream, call) => {
			side = sideTurn(h);
			return writtenThenAborted(gate)(stream, call);
		};
		const { h, sideRequests } = sideSession([sendsThenSides, answer]);
		const running = h.s.prompt(KEYWORD_PROMPT, PERSON);
		await gate.reached;
		await side;
		gate.release();
		await running;
		await h.s.waitForIdle();

		expect(runInput(sideRequests[0])).toEqual(["notice", FIRST]);
	});

	// Failure mode: a side turn while the person's request is written carries the input a refusal held, which that
	// request carries after its own input and the transcript records only once the provider accepts it, so the side turn
	// sends held input while the hold stands.
	it.each<{
		name: string;
		enter: (h: Harness) => Promise<unknown>;
		start: (h: Harness) => Promise<unknown>;
		held: string[];
		carried: string[];
	}>([
		{
			name: "held next-turn context and a held delivery a prompt takes",
			enter: h => {
				h.s.yieldQueue.enqueue(MCP_KIND, MCP_MARKER);
				return h.s.sendCustomMessage(
					{ customType: "held-next-turn", content: HELD_NEXT_TURN, display: false },
					{ deliverAs: "nextTurn", triggerTurn: true },
				);
			},
			start: h => h.s.prompt(`${EXPLICIT}, ultrathink`, PERSON),
			held: [HELD_NEXT_TURN, MCP_MARKER],
			carried: ["notice", EXPLICIT],
		},
		{
			name: "held queued input a follow-up's batch releases",
			enter: h => h.s.sendUserMessage(HELD_USER_TEXT),
			start: h => h.s.followUp(EXPLICIT, undefined, PERSON),
			held: [HELD_USER_TEXT],
			carried: [EXPLICIT],
		},
	])("leaves out of a side turn the $name, beside the request's own input", async row => {
		const gate = hold();
		const { h, sideRequests } = sideSession([refuse, writtenThenAborted(gate), answer]);
		await refusedRun(h);
		await row.enter(h);
		const running = row.start(h);
		await gate.reached;
		await sideTurn(h);
		gate.release();
		await running;
		await h.s.waitForIdle();

		expect({
			carried: runInput(sideRequests[0]),
			held: row.held.filter(value => occurrences(sideRequests[0], value) > 0),
		}).toEqual({ carried: row.carried, held: [] });
	});

	// Failure mode: a side turn after the provider refused the run's written request, or after an abort of it, and before
	// the run ends, carries that request's input, which the refusal or the abort hands back or drops.
	it.each<{ name: string; streamFn: (gate: SetupGate) => StreamFn; end: (h: Harness) => Promise<unknown> }>([
		{
			name: "a refusal",
			streamFn: gate => async (_model, _context, options) => {
				options?.onDispatchRefusal?.(REFUSAL);
				await gate.wait();
				const stream = new AssistantMessageEventStream();
				stream.fail(REFUSAL);
				return stream;
			},
			end: async () => {},
		},
		{
			name: "an abort",
			streamFn: gate => async () => {
				await gate.wait();
				return new AssistantMessageEventStream();
			},
			end: h => h.s.abort(),
		},
	])("leaves the written request input out of a side turn after $name, before its run ends", async row => {
		const gate = hold();
		const { h, sideRequests } = sideSession([answer], undefined, { agent: { streamFn: row.streamFn(gate) } });
		const running = h.s.prompt(KEYWORD_PROMPT, PERSON);
		await gate.reached;
		const ending = row.end(h);
		await sideTurn(h);
		gate.release();
		await ending;
		await running.catch(() => undefined);
		await h.s.waitForIdle();

		expect(runInput(sideRequests[0])).toEqual([]);
	});

	// Failure mode: a side turn after the provider accepted the run's request, while the run prepares its next request,
	// carries the steer that next request takes from the queue, which no request has sent yet.
	it("leaves out of a side turn the steer the run takes after the provider accepted its written request", async () => {
		const toolStarted = Promise.withResolvers<void>();
		const releaseTool = Promise.withResolvers<void>();
		const preparing = hold();
		let holdNextRequest = false;
		const prepare = SessionMemory.prototype.prepareMemoryRequest;
		// The run's own request preparation names the memory it installs; a side turn's names none.
		vi.spyOn(SessionMemory.prototype, "prepareMemoryRequest").mockImplementation(async function (
			this: SessionMemory,
			...args
		) {
			if (holdNextRequest && args[1] === "installed") {
				holdNextRequest = false;
				await preparing.wait();
			}
			return prepare.apply(this, args);
		});
		const tool: AgentTool = {
			...probeTool,
			execute: async () => {
				holdNextRequest = true;
				toolStarted.resolve();
				await releaseTool.promise;
				return { content: [{ type: "text", text: "probed" }] };
			},
		};
		const callsProbe: Turn = stream => {
			stream.push({ type: "start", partial: text("") });
			finishWithToolCall(stream);
		};
		const { h, sideRequests } = sideSession([callsProbe, answer], undefined, { tools: [tool] });
		const running = h.s.prompt(FIRST, PERSON);
		await toolStarted.promise;
		await h.s.steer(EXPLICIT, undefined, PERSON);
		releaseTool.resolve();
		await preparing.reached;
		await sideTurn(h);
		preparing.release();
		await running;
		await h.s.waitForIdle();

		expect({ carried: runInput(sideRequests[0]), next: occurrences(h.provider.requests[1], EXPLICIT) }).toEqual({
			carried: [FIRST],
			next: 1,
		});
	});

	// Failure mode: a side turn after a live branch or tree navigation while the run's request waits carries that
	// request's input, which follows history the selected one no longer holds.
	it.each<{ name: string; edit: (h: Harness) => Promise<unknown> }>([
		{ name: "a branch", edit: h => h.s.branch(userEntryId(h.s, EARLIER)) },
		{ name: "a tree navigation", edit: h => h.s.navigateTree(userEntryId(h.s, EARLIER), {}) },
	])("leaves the written request input out of a side turn after $name off the history", async row => {
		const gate = hold();
		const { h, sideRequests } = sideSession([answer, writtenThenAborted(gate), answer]);
		await explicit(h.s, EARLIER);
		const running = h.s.prompt(KEYWORD_PROMPT, PERSON);
		await gate.reached;
		await row.edit(h);
		await sideTurn(h);
		gate.release();
		await running;
		await h.s.waitForIdle();

		expect({ carried: runInput(sideRequests[0]), earlier: occurrences(sideRequests[0], EARLIER) }).toEqual({
			carried: [],
			earlier: 0,
		});
	});

	const EXTENSION_TEXT = "User text an extension sent while no refusal held";

	/** A side turn's slate that holds the probe: a first request whose reply calls it gets a second round. */
	const probeSlate: AdvisorToolFactory = { names: () => ["probe"], create: () => ({ tools: [probeTool] }) };

	/** The provider accepts the request: its reply starts, then calls the probe. */
	const acceptedWithProbe: Turn = stream => {
		stream.push({ type: "start", partial: text("") });
		finishWithToolCall(stream);
	};

	/** When the run's request plays its ending, relative to the side turn. */
	type SideEnding = "before the turn" | "during its first build" | "while its first request waits";

	/**
	 * The input `start` sends goes out in the run's request, which waits at its provider, then plays the first of `ends`;
	 * the run's later requests play the rest. A side turn that may read takes that input in its first request, whose
	 * reply calls the probe, so the turn sends a second one. The run's request plays `at` its point: before the side turn
	 * starts, inside the session's pre-model transform (`transformContext`) as the side turn first converts its history,
	 * or while the side turn's first request waits, which answers once the run settled. Returns how often each of
	 * `values` occurs in the side turn's two requests.
	 */
	async function sideRounds(
		start: (h: Harness) => Promise<unknown>,
		ends: readonly [Turn, ...Turn[]],
		values: readonly string[],
		at: SideEnding = "while its first request waits",
	): Promise<{ first: number[]; second: number[] }> {
		const gate = hold();
		const sideGate = hold();
		const sideRequests: Context[] = [];
		const side: StreamFn = (model, context) => {
			sideRequests.push(context);
			const stream = new AssistantMessageEventStream();
			if (sideRequests.length === 1) void sideGate.wait().then(() => finishWithToolCall(stream));
			else queueMicrotask(() => answer(stream, { model, context }));
			return stream;
		};
		const [first, ...later] = ends;
		const waitsThenEnds: Turn = async (stream, call) => {
			await gate.wait();
			await first(stream, call);
		};
		let settled: Promise<void> | undefined;
		const settle = (): Promise<void> =>
			(settled ??= (async () => {
				gate.release();
				await running;
				await h.s.waitForIdle();
			})());
		const transformContext = async (messages: AgentMessage[]): Promise<AgentMessage[]> => {
			if (at === "during its first build" && JSON.stringify(messages).includes(SIDE_QUESTION)) await settle();
			return messages;
		};
		const h = startSession([waitsThenEnds, ...later, answer], {
			config: { sideStreamFn: side, sideTools: probeSlate, transformContext },
		});
		const running = start(h).catch(() => undefined);
		await gate.reached;
		if (at === "before the turn") await settle();
		const turn = h.s.runEphemeralTurn({
			promptText: SIDE_QUESTION,
			origin: "outside",
			readTools: { names: ["probe"], maxRounds: 1 },
		});
		await sideGate.reached;
		await settle();
		sideGate.release();
		await turn;
		const counts = (context: Context | undefined) => values.map(value => occurrences(context, value));
		return { first: counts(sideRequests[0]), second: counts(sideRequests[1]) };
	}

	// Failure mode: a side turn whose first request took the run's written request input, or a record the run made as it
	// started, goes on to its next round after the provider refused that request, and that round sends what the refusal
	// now holds. The turn's outside origin lets it run; it does not let it carry held input.
	it.each<{ name: string; start: (h: Harness) => Promise<unknown>; input: string[] }>([
		{ name: "a follow-up", start: h => h.s.followUp(EXPLICIT, undefined, PERSON), input: [EXPLICIT] },
		{
			name: "a prompt whose keyword adds a notice",
			start: h => h.s.prompt(KEYWORD_PROMPT, PERSON),
			input: [ULTRATHINK_TEXT, FIRST],
		},
		{ name: "an extension's user text", start: h => h.s.sendUserMessage(EXTENSION_TEXT), input: [EXTENSION_TEXT] },
		{
			name: "a peer's message the run recorded as it started",
			start: h => h.s.deliverIrcMessage(peerMessage("peer-before-refusal")),
			input: [PEER_MESSAGE],
		},
	])("leaves $name out of a side turn's next round after a refusal of the request that sent it", async row => {
		const counts = await sideRounds(row.start, [refuse], row.input);

		expect(counts).toEqual({ first: row.input.map(() => 1), second: row.input.map(() => 0) });
	});

	// Failure mode: the provider refuses the run's written request while a side turn builds its first round from a
	// snapshot taken before the refusal, and that first round sends the input or the record the refusal now holds.
	it.each<{ name: string; start: (h: Harness) => Promise<unknown>; input: string[] }>([
		{ name: "a follow-up", start: h => h.s.followUp(EXPLICIT, undefined, PERSON), input: [EXPLICIT] },
		{
			name: "a peer's message the run recorded as it started",
			start: h => h.s.deliverIrcMessage(peerMessage("peer-before-refusal")),
			input: [PEER_MESSAGE],
		},
	])("leaves $name out of a side turn's first round when the refusal lands as the turn builds it", async row => {
		const counts = await sideRounds(row.start, [refuse], row.input, "during its first build");

		expect(counts).toEqual({ first: row.input.map(() => 0), second: row.input.map(() => 0) });
	});

	// Failure mode: a side turn's next round drops the run's request input the provider accepted, also when the run's
	// next request is refused, or a side turn started after the refusal sends the input it holds in its first round.
	it.each<{
		name: string;
		ends: readonly [Turn, ...Turn[]];
		at: SideEnding;
		counts: { first: number[]; second: number[] };
	}>([
		{
			name: "the provider answered the run's request",
			ends: [answer],
			at: "while its first request waits",
			counts: { first: [1], second: [1] },
		},
		{
			name: "the provider accepted the run's request, then refused the run's next one",
			ends: [acceptedWithProbe, refuse],
			at: "while its first request waits",
			counts: { first: [1], second: [1] },
		},
		{
			name: "the refusal came before the side turn started",
			ends: [refuse],
			at: "before the turn",
			counts: { first: [0], second: [0] },
		},
	])("sends a side turn's rounds the follow-up only while no refusal holds it, when $name", async row => {
		const counts = await sideRounds(h => h.s.followUp(EXPLICIT, undefined, PERSON), row.ends, [EXPLICIT], row.at);

		expect(counts).toEqual(row.counts);
	});
});

describe("a peer message a boundary built before the run ended", () => {
	const JOB_DURING_PEER = "Result of the job whose run a peer message reaches";
	const LATER_JOB = "Result of a job that finished after the run ended";
	const AT_STOP = "Follow-up the person queued while the job's run streamed";

	/**
	 * A job result's run streams until released; meanwhile a peer's message arrives and the person queues a follow-up, so
	 * the run's stop boundary builds the peer message, then prepares the follow-up. `arm` runs just before the release.
	 */
	async function peerBuiltAtStop(arm: (h: Harness) => void, options: TestSessionOptions = {}): Promise<Harness> {
		const streaming = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const h = startSession([streamThen(streaming, proceed.promise, stop), answer], options);
		registerYieldKind(h.s, JOB_KIND, true);
		h.s.yieldQueue.enqueue(JOB_KIND, JOB_DURING_PEER);
		await streaming.promise;
		await h.s.deliverIrcMessage(peerMessage("peer-built-at-stop"));
		await h.s.followUp(AT_STOP, undefined, PERSON);
		arm(h);
		proceed.resolve();
		await h.s.waitForIdle();
		return h;
	}

	const recorded = (h: Harness, value: string): number =>
		h.s.messages.filter(message => JSON.stringify(message).includes(value)).length;

	// Failure mode (control): the peer's message the stop boundary built does not go out with the follow-up's request.
	it("sends the peer message the stop boundary built in the follow-up's own request", async () => {
		const h = await peerBuiltAtStop(() => {});

		const take = h.provider.requests.at(-1)!;
		expect(behind(take, PEER_MESSAGE, [AT_STOP])).toEqual({ counts: [1, 1], behind: true });
		expect({
			carried: requestsCarrying(h.provider.requests, PEER_MESSAGE),
			recorded: recorded(h, PEER_MESSAGE),
		}).toEqual({ carried: 1, recorded: 1 });
	});

	const REFUSALS: Array<{
		name: string;
		settings?: Record<string, unknown>;
		arm: (h: Harness, usage: { denyNext(): void }) => void;
	}> = [
		{
			name: "its queued preparation",
			arm: h => {
				const prepare = h.agent.prepareQueuedMessages!;
				h.agent.prepareQueuedMessages = async (...args) => {
					h.agent.prepareQueuedMessages = prepare;
					args[3]?.(REFUSAL);
					throw REFUSAL;
				};
			},
		},
		{
			name: "its memory publication",
			arm: () => {
				vi.spyOn(SessionMemory.prototype, "ensurePublishedMemory").mockImplementationOnce(
					async (_signal, _prompt, onRefusal) => {
						onRefusal?.(REFUSAL);
						throw REFUSAL;
					},
				);
			},
		},
		{
			name: "its dequeue's usage check",
			settings: { "retry.usageAwareFallback": true },
			arm: (_h, usage) => usage.denyNext(),
		},
	];

	// Failure mode: the stop boundary takes the peer's message out of its queue and builds it, the refusal of the
	// follow-up behind it ends the run before any request carries it, and the message is gone: no request ever sends it
	// and the transcript never records it, so the peer is never answered.
	it.each(REFUSALS)(
		"holds the peer message the stop boundary built when $name is refused, for the person's next request",
		async row => {
			const usage = usageGate();
			const h = await peerBuiltAtStop(h => row.arm(h, usage), { settings: row.settings });
			expect(h.s.messages.some(message => message.role === "assistant" && message.errorDispatchRefused)).toBe(true);
			void h.s.yieldQueue.enqueueWithReceipt(JOB_KIND, LATER_JOB).catch(() => undefined);
			await h.s.waitForIdle();
			expectCarriesNone(h.provider.requests, [PEER_MESSAGE]);

			await explicit(h.s, NEXT);
			expect(behind(h.provider.requests.at(-1), NEXT, [PEER_MESSAGE])).toEqual({ counts: [1, 1], behind: true });
			expect(requestsCarrying(h.provider.requests, PEER_MESSAGE)).toBe(1);
			expect(recorded(h, PEER_MESSAGE)).toBe(1);
		},
	);

	// Failure mode: the follow-up's preparation fails without a refusal after the stop boundary built the peer's message,
	// and the message is lost instead of going back to its queue for the session's next delivery.
	it("delivers the peer message the stop boundary built once the follow-up's preparation fails", async () => {
		const h = await peerBuiltAtStop(h => {
			const prepare = h.agent.prepareQueuedMessages!;
			h.agent.prepareQueuedMessages = async () => {
				h.agent.prepareQueuedMessages = prepare;
				throw new Error("queued preparation failed");
			};
		});
		await h.s.waitForIdle();

		expect({
			carried: requestsCarrying(h.provider.requests, PEER_MESSAGE),
			recorded: recorded(h, PEER_MESSAGE),
		}).toEqual({ carried: 1, recorded: 1 });
	});

	// Failure mode: a refusal accepted partway through a work boundary's drain, after the peer's message was built, drops
	// the built message with the drain: no request sends it and the transcript never records it.
	it("holds the peer message a work boundary built before a refusal accepted later in that drain", async () => {
		let refuseRun: ((error: unknown) => void) | undefined;
		const setProvider = Agent.prototype.setAsideMessageProvider;
		vi.spyOn(Agent.prototype, "setAsideMessageProvider").mockImplementation(function (this: Agent, provider) {
			setProvider.call(
				this,
				provider &&
					(async boundary => {
						const asides = await provider(boundary);
						if (boundary !== "work") return asides;
						return [
							...asides,
							() => {
								refuseRun?.(REFUSAL);
								return null;
							},
						];
					}),
			);
		});
		const streaming = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const h = startSession([streamThen(streaming, proceed.promise, finishWithToolCall), answer]);
		h.agent.addBeforeModelCallHook((_signal, _context, onRefusal) => {
			refuseRun ??= onRefusal;
		});
		const running = h.s.prompt(FIRST, PERSON).catch(() => undefined);
		await streaming.promise;
		await h.s.deliverIrcMessage(peerMessage("peer-built-before-refusal"));
		proceed.resolve();
		await running;
		await h.s.waitForIdle();
		expectCarriesNone(h.provider.requests, [PEER_MESSAGE]);

		await explicit(h.s, NEXT);
		expect(behind(h.provider.requests.at(-1), NEXT, [PEER_MESSAGE])).toEqual({ counts: [1, 1], behind: true });
		expect(recorded(h, PEER_MESSAGE)).toBe(1);
	});
});
