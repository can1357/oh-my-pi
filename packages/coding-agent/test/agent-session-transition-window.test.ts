/**
 * Contract: a transition that rebuilds the transcript (a tree navigation, a session switch, a branch, a fork at an
 * entry, a /btw branch) leaves the transcript the next request is built from and the selected branch of the session
 * file holding the same records, also for a record saved while the transition awaits, after it moved the session and
 * before it rebuilt the transcript.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import type { AgentMessage, StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { ExtensionAPI, ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { SessionSecrets } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import * as artifacts from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { PROVIDER_REFUSAL_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/provider-refusal";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	createExtensionSession,
	createTestSession,
	disposeTestSessions,
	harnessDir,
	onDispose,
	type TestSession,
	type TestSessionOptions,
} from "./helpers/t-agent-session-7";

const PERSON = { origin: "outside" } as const;
const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const EARLIER = "Earlier request the person typed";
const EARLIER_REPLY = "Answer to that earlier request";
const FIRST = "First request the person typed";
const FIRST_REPLY = "Answer to that first request";
const LIVE_REPLY = "Answer the running request finished with";
const NOTE = "Notice an extension showed without a turn";
const NEXT_TURN_NOTE = "Context an extension left for the next turn";
const JOB_KIND = "window-job-result";
const JOB_RESULT = "Result of a background job";
const JOB_REPLY = "Answer to that background job result";
const PEER_MESSAGE = "Peer message for this session";
const PEER_REPLY = "Answer to that peer message";
const OTHER = "Request saved in the other session";
const BTW_QUESTION = "Side question the person asked with /btw";
const BTW_ANSWER = "Answer to that side question";
const NEXT = "Next request the person typed";
const NEXT_REPLY = "Answer to that next request";
const MARKERS = [
	EARLIER,
	EARLIER_REPLY,
	FIRST,
	FIRST_REPLY,
	LIVE_REPLY,
	NOTE,
	NEXT_TURN_NOTE,
	JOB_RESULT,
	JOB_REPLY,
	PEER_MESSAGE,
	PEER_REPLY,
	OTHER,
	BTW_QUESTION,
	BTW_ANSWER,
	NEXT,
	NEXT_REPLY,
];
const NOTE_PAYLOAD = { customType: "window-note", content: NOTE, display: true };

// The idle delivery window waits out its delay through `scheduler.wait`; one macrotask hop keeps its order.
const originalSchedulerWait = scheduler.wait.bind(scheduler);

beforeEach(() => {
	vi.spyOn(scheduler, "wait").mockImplementation((_delayMs, options) => originalSchedulerWait(0, options));
});

afterEach(async () => {
	await disposeTestSessions();
	vi.restoreAllMocks();
});

/** How one provider request plays out. */
type Turn = (stream: AssistantMessageEventStream) => unknown;

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: ZERO_USAGE,
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

const say =
	(text: string): Turn =>
	stream => {
		const message = reply(text);
		stream.push({ type: "start", partial: message });
		stream.push({ type: "done", reason: "stop", message });
	};

/** Every primary request plays the next of `turns` (the last repeats) and is recorded; side requests are answered. */
class Provider {
	readonly requests: Context[] = [];
	readonly #turns: Turn[];

	constructor(turns: Turn[]) {
		this.#turns = turns;
	}

	readonly stream: StreamFn = (_model, context) => {
		const turn = this.#turns[Math.min(this.requests.length, this.#turns.length - 1)]!;
		this.requests.push(context);
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => void turn(stream));
		return stream;
	};

	readonly side: StreamFn = () => {
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => say("side answer")(stream));
		return stream;
	};
}

interface Harness extends TestSession {
	provider: Provider;
}

async function startSession(turns: Turn[], extension?: ExtensionFactory): Promise<Harness> {
	const provider = new Provider(turns);
	const options: TestSessionOptions = {
		sessionManager: "persisted",
		agent: { streamFn: provider.stream, convertToLlm },
		config: { sideStreamFn: provider.side },
	};
	const test = extension ? await createExtensionSession(extension, options) : createTestSession(options);
	return { ...test, provider };
}

async function explicit(h: Harness, text: string): Promise<void> {
	await h.session.prompt(text, PERSON);
	await h.session.waitForIdle();
}

/** EARLIER and FIRST, each answered. */
async function answered(h: Harness): Promise<void> {
	await explicit(h, EARLIER);
	await explicit(h, FIRST);
}

/** The marker each message carries, in order; messages without one are left out. */
function labels(messages: readonly unknown[]): string[] {
	return messages.flatMap(message => {
		const serialized = JSON.stringify(message);
		return MARKERS.find(marker => serialized.includes(marker)) ?? [];
	});
}

/** The selected branch of the session file, as a resume rebuilds it. */
const savedLabels = (h: Harness): string[] => labels(h.session.sessionManager.buildSessionContext().messages);

function entryHolding(h: Harness, text: string): string {
	const entry = h.session.sessionManager
		.getBranch()
		.find(candidate => candidate.type === "message" && JSON.stringify(candidate.message).includes(text));
	if (!entry) throw new Error(`Expected a saved message holding ${text}`);
	return entry.id;
}

/** Resolves once the session file records an entry holding `text`. */
function savedEntry(h: Harness, text: string): Promise<void> {
	const saved = Promise.withResolvers<void>();
	const manager = h.session.sessionManager;
	manager.onEntryAppended = entry => {
		if (!JSON.stringify(entry).includes(text)) return;
		manager.onEntryAppended = undefined;
		saved.resolve();
	};
	return saved.promise;
}

/** An await a transition is parked at: `parked` resolves once it is reached, `release()` lets it go on. */
interface Gate {
	parked: Promise<void>;
	release(): void;
}

/** Parks the next secrets load. */
function gateSecretsLoad(): Gate {
	const parked = Promise.withResolvers<void>();
	const proceed = Promise.withResolvers<void>();
	const load = SessionSecrets.prototype.load;
	vi.spyOn(SessionSecrets.prototype, "load").mockImplementationOnce(async function (this: SessionSecrets, ...args) {
		parked.resolve();
		await proceed.promise;
		return load.apply(this, args);
	});
	onDispose(() => proceed.resolve());
	return { parked: parked.promise, release: () => proceed.resolve() };
}

type SendOptions = { triggerTurn?: boolean; deliverAs?: "nextTurn" };

/** A session with one inline extension, EARLIER and FIRST answered. */
interface ExtensionSession {
	h: Harness;
	/** The extension's `sendMessage`; resolves once the session file records the payload and the send settled. */
	send(payload: { customType: string; content: string; display: boolean }, options: SendOptions): Promise<void>;
}

async function extensionSession(register?: (pi: ExtensionAPI) => void): Promise<ExtensionSession> {
	const loaded: { api?: ExtensionAPI } = {};
	const h = await startSession([say(EARLIER_REPLY), say(FIRST_REPLY), say(NEXT_REPLY)], pi => {
		loaded.api = pi;
		register?.(pi);
	});
	const sends: Promise<unknown>[] = [];
	await initializeExtensions(h.session, {
		reportSendError: () => {},
		reportRuntimeError: () => {},
		trackExtensionSend: task => sends.push(task),
	});
	const api = loaded.api;
	if (!api) throw new Error("Expected the extension to load");
	await answered(h);
	return {
		h,
		send: async (payload, options) => {
			const saved = savedEntry(h, payload.content);
			api.sendMessage(payload, options);
			await saved;
			await Promise.allSettled(sends);
		},
	};
}

/** A session ready for the write; the navigation goes to the reply to EARLIER, off the branch FIRST is on. */
interface Scene {
	h: Harness;
	/**
	 * Writes the record through its public path. Resolves once the session saved what the write starts, or once it
	 * settled with the write held back, so a held write cannot hang the window.
	 */
	write(): Promise<unknown>;
	/** Waits for what `write` left running. */
	settle(): Promise<unknown>;
	/** The last record the write saves. */
	last: string;
}

/** FIRST runs: its request reached the provider, which answers LIVE_REPLY on `write`, and FIRST is saved. */
async function liveRun(): Promise<Scene> {
	const started = Promise.withResolvers<void>();
	const proceed = Promise.withResolvers<void>();
	onDispose(() => proceed.resolve());
	const answerOnProceed: Turn = stream => {
		stream.push({ type: "start", partial: reply("") });
		started.resolve();
		void proceed.promise.then(() => stream.push({ type: "done", reason: "stop", message: reply(LIVE_REPLY) }));
	};
	const h = await startSession([say(EARLIER_REPLY), answerOnProceed, say(NEXT_REPLY)]);
	await explicit(h, EARLIER);
	const firstSaved = savedEntry(h, FIRST);
	const running = h.session.prompt(FIRST, PERSON);
	await started.promise;
	await firstSaved;
	return {
		h,
		write: () => {
			const saved = savedEntry(h, LIVE_REPLY);
			proceed.resolve();
			return saved;
		},
		settle: () => running,
		last: LIVE_REPLY,
	};
}

/** An extension's `sendMessage` on an idle session, which starts no turn. */
function extensionMessage(
	payload: { customType: string; content: string; display: boolean },
	options: SendOptions,
): () => Promise<Scene> {
	return async () => {
		const { h, send } = await extensionSession();
		return { h, write: () => send(payload, options), settle: async () => {}, last: payload.content };
	};
}

/** A background job's result: outside input the yield queue delivers as a run of its own. */
async function jobResult(): Promise<Scene> {
	const h = await startSession([say(EARLIER_REPLY), say(FIRST_REPLY), say(JOB_REPLY), say(NEXT_REPLY)]);
	h.session.yieldQueue.register<string>(JOB_KIND, {
		build: entries => ({
			role: "custom",
			customType: JOB_KIND,
			content: entries.join("\n"),
			display: false,
			attribution: "agent",
			timestamp: Date.now(),
		}),
		outside: true,
	});
	await answered(h);
	let receipt: Promise<void> = Promise.resolve();
	return {
		h,
		// The queue decides at enqueue whether to deliver now: while the session is busy or transitioning it holds the
		// entry for a flush after, so there is nothing to wait for here.
		write: async () => {
			receipt = h.session.yieldQueue.enqueueWithReceipt(JOB_KIND, JOB_RESULT);
		},
		settle: () => receipt,
		last: JOB_REPLY,
	};
}

/** A peer's IRC message on an idle session, which wakes a turn of its own once its delivery window closes. */
async function peerMessage(): Promise<Scene> {
	const h = await startSession([say(EARLIER_REPLY), say(FIRST_REPLY), say(PEER_REPLY), say(NEXT_REPLY)]);
	await answered(h);
	let saved: Promise<void> = Promise.resolve();
	return {
		h,
		// The wake's delivery window closes within the session's idle wait: its turn has run by then, unless the session
		// holds the wake back.
		write: async () => {
			saved = savedEntry(h, PEER_REPLY);
			await h.session.deliverIrcMessage({
				id: `peer-${Date.now()}`,
				from: "peer",
				to: "main",
				body: PEER_MESSAGE,
				ts: Date.now(),
			});
			await h.session.waitForIdle();
			await h.session.waitForStreamEnd();
		},
		settle: () => saved,
		last: PEER_REPLY,
	};
}

const PATHS: Array<{ name: string; scene: () => Promise<Scene> }> = [
	{ name: "a live run's reply", scene: liveRun },
	{
		name: "an extension message sent without a turn",
		scene: extensionMessage(NOTE_PAYLOAD, { triggerTurn: false }),
	},
	{
		name: "an extension message left for the next turn",
		scene: extensionMessage(
			{ customType: "window-next-turn", content: NEXT_TURN_NOTE, display: false },
			{ deliverAs: "nextTurn" },
		),
	},
	{ name: "a background job's result", scene: jobResult },
	{ name: "a peer's IRC message", scene: peerMessage },
];

/**
 * The transcript, the selected branch, and what the person's next request sends; then the session file reloaded,
 * whose last entries are that request and its answer, so it resumes on the selected branch. Each view is one line of
 * markers, so a failing diff shows the whole view beside its name.
 */
async function views(h: Harness) {
	const line = (messages: readonly unknown[], ...omit: string[]): string =>
		labels(messages)
			.filter(label => !omit.includes(label))
			.join(" | ");
	const transcript = line(h.session.messages);
	const saved = line(h.session.sessionManager.buildSessionContext().messages);
	await explicit(h, NEXT);
	const nextRequest = line(h.provider.requests.at(-1)?.messages ?? [], NEXT);
	await h.session.sessionManager.flush();
	const file = h.session.sessionFile;
	if (!file) throw new Error("Expected a session file");
	const reloaded = line((await SessionManager.open(file)).buildSessionContext().messages, NEXT, NEXT_REPLY);
	return { transcript, saved, nextRequest, reloaded };
}

describe("a record written while a tree navigation awaits the secrets load", () => {
	// Failure mode: the record is saved where the navigation moved the leaf, but the navigation then rebuilds the
	// transcript from the branch it read before the await: the next request goes out without the record, and a resume
	// of the session file brings it back.
	it.each(PATHS)("leaves the transcript and the selected branch in step for $name", async path => {
		const { h, write, settle } = await path.scene();
		const gate = gateSecretsLoad();
		const navigating = h.session.navigateTree(entryHolding(h, EARLIER_REPLY), {});
		await gate.parked;
		// The window: the leaf moved and the navigation has not rebuilt the transcript yet.
		expect({ saved: savedLabels(h), transitioning: h.session.isSessionTransitioning }).toEqual({
			saved: [EARLIER, EARLIER_REPLY],
			transitioning: true,
		});
		await write();
		gate.release();
		await navigating;
		await settle();
		await h.session.waitForIdle();

		const seen = await views(h);
		expect(seen).toEqual({
			transcript: seen.saved,
			saved: seen.saved,
			nextRequest: seen.saved,
			reloaded: seen.saved,
		});
	});

	// Failure mode: the views part even when the record is written and settled before the navigation starts.
	it.each(PATHS)("leaves them in step for $name written just before the navigation", async path => {
		const { h, write, settle, last } = await path.scene();
		await write();
		await settle();
		await h.session.waitForIdle();
		expect(savedLabels(h)).toContain(last);
		await h.session.navigateTree(entryHolding(h, EARLIER_REPLY), {});
		await h.session.waitForIdle();

		const seen = await views(h);
		expect(seen).toEqual({
			transcript: seen.saved,
			saved: seen.saved,
			nextRequest: seen.saved,
			reloaded: seen.saved,
		});
	});
});

/** A saved session of this project holding one request: a switch target. */
async function otherSession(): Promise<string> {
	const other = SessionManager.create(harnessDir().path(), harnessDir().join("sessions"));
	other.appendMessage({ role: "user", content: OTHER, timestamp: Date.now() });
	await other.ensureOnDisk();
	const file = other.getSessionFile();
	if (!file) throw new Error("Expected a saved session file");
	await other.close();
	return file;
}

/** Promotes a /btw answer from the current leaf into a branched session. */
async function btwBranch(h: Harness): Promise<unknown> {
	const leafId = h.session.sessionManager.getLeafId();
	if (!leafId) throw new Error("Expected a leaf to branch /btw from");
	return h.session.branchFromBtw(BTW_QUESTION, reply(BTW_ANSWER), leafId, h.session.sessionManager.getSessionId());
}

/** Where a transition is held: its secrets load, or the extension's handler of the hook it awaits. */
type Hold = "secrets load" | "session_switch" | "session_branch";

/** An extension session whose `gate()` holds the transition at `hold`. */
async function transitionScene(hold: Hold): Promise<ExtensionSession & { gate(): Gate }> {
	const entered = Promise.withResolvers<void>();
	const proceed = Promise.withResolvers<void>();
	onDispose(() => proceed.resolve());
	const waitInHandler = async () => {
		entered.resolve();
		await proceed.promise;
	};
	const session = await extensionSession(pi => {
		if (hold === "session_switch") pi.on("session_switch", waitInHandler);
		if (hold === "session_branch") pi.on("session_branch", waitInHandler);
	});
	const handlerGate: Gate = { parked: entered.promise, release: () => proceed.resolve() };
	return { ...session, gate: () => (hold === "secrets load" ? gateSecretsLoad() : handlerGate) };
}

const TRANSITIONS: Array<{ name: string; hold: Hold; run(h: Harness): Promise<unknown>; moved: string[] }> = [
	{
		name: "a session switch held at its secrets load",
		hold: "secrets load",
		run: async h => h.session.switchSession(await otherSession()),
		moved: [OTHER],
	},
	{
		name: "a session switch held in its session_switch handler",
		hold: "session_switch",
		run: async h => h.session.switchSession(await otherSession()),
		moved: [OTHER],
	},
	{
		name: "a branch held in its session_branch handler",
		hold: "session_branch",
		run: h => h.session.branch(entryHolding(h, FIRST)),
		moved: [EARLIER, EARLIER_REPLY],
	},
	{
		name: "a fork at an entry held in its session_branch handler",
		hold: "session_branch",
		run: h => h.session.fork(entryHolding(h, EARLIER_REPLY)),
		moved: [EARLIER, EARLIER_REPLY],
	},
	{
		name: "a whole-session fork held in its session_switch handler",
		hold: "session_switch",
		run: h => h.session.fork(),
		moved: [EARLIER, EARLIER_REPLY, FIRST, FIRST_REPLY],
	},
	{
		name: "a new session held in its session_switch handler",
		hold: "session_switch",
		run: h => h.session.newSession(),
		moved: [],
	},
	{
		name: "a /btw branch held in its session_branch handler",
		hold: "session_branch",
		run: btwBranch,
		moved: [EARLIER, EARLIER_REPLY, FIRST, FIRST_REPLY, BTW_QUESTION, BTW_ANSWER],
	},
];

describe("an extension message sent without a turn while a transition to another transcript awaits", () => {
	// Failure mode: the message is saved in the transcript the transition moved to, but the transition then applies the
	// context it built before the await: the next request goes out without the message, and a resume brings it back.
	it.each(TRANSITIONS)("leaves the transcript and the selected branch in step for $name", async row => {
		const { h, send, gate } = await transitionScene(row.hold);
		const held = gate();
		const moving = row.run(h);
		await held.parked;
		// The window: the session moved to its new transcript and has not applied the rebuilt context yet.
		expect({ saved: savedLabels(h), transitioning: h.session.isSessionTransitioning }).toEqual({
			saved: row.moved,
			transitioning: true,
		});
		await send(NOTE_PAYLOAD, { triggerTurn: false });
		held.release();
		await moving;
		await h.session.waitForIdle();

		const seen = await views(h);
		expect(seen).toEqual({
			transcript: seen.saved,
			saved: seen.saved,
			nextRequest: seen.saved,
			reloaded: seen.saved,
		});
	});

	// Failure mode: the views part even when the message is sent and saved before the transition starts.
	it.each(TRANSITIONS)("leaves them in step for a message sent just before $name", async row => {
		const { h, send, gate } = await transitionScene(row.hold);
		gate().release();
		await send(NOTE_PAYLOAD, { triggerTurn: false });
		const before = h.session.sessionFile;
		await row.run(h);
		await h.session.waitForIdle();
		expect(h.session.sessionFile).not.toBe(before);

		const seen = await views(h);
		expect(seen).toEqual({
			transcript: seen.saved,
			saved: seen.saved,
			nextRequest: seen.saved,
			reloaded: seen.saved,
		});
	});
});

describe("a transition that aborts the person's prompt while its request waits unanswered", () => {
	const PROMPT = "Person prompt the transition aborts";
	const KEYWORD_PROMPT = `${PROMPT}, ultrathink`;
	const NOTICE_TYPE = "ultrathink-notice";

	/**
	 * The request reaches the provider, which sends nothing back until the run is aborted; with `start`, its reply
	 * streams that content, each tool call in it complete, and the abort ends it there. `stalled.refuse()` ends it
	 * first as a classifier refusal. With `earlier`, the first request is answered.
	 */
	function stalledProvider(
		written: PromiseWithResolvers<void>,
		scenario: Scenario,
		stalled: { refuse?: () => void },
	): StreamFn {
		let requests = 0;
		return (_model, _context, options) => {
			const stream = new AssistantMessageEventStream();
			const stall = !scenario.earlier || requests++ > 0;
			queueMicrotask(() => {
				if (!stall) return say(EARLIER_REPLY)(stream);
				const { start } = scenario;
				const partial: AssistantMessage = { ...reply(""), ...(start && { content: start }) };
				if (start) stream.push({ type: "start", partial });
				for (const [contentIndex, block] of (start ?? []).entries()) {
					if (block.type !== "toolCall") continue;
					stream.push({ type: "toolcall_start", contentIndex, partial });
					stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial });
				}
				let refused = false;
				stalled.refuse = () => {
					refused = true;
					stream.push({
						type: "error",
						reason: "error",
						error: { ...partial, stopReason: "error", stopDetails: { type: "refusal" }, errorMessage: "Refused" },
					});
				};
				options?.signal?.addEventListener(
					"abort",
					() => {
						if (refused) return;
						stream.push({ type: "error", reason: "aborted", error: { ...partial, stopReason: "aborted" } });
					},
					{ once: true },
				);
				written.resolve();
			});
			return stream;
		};
	}

	/** The record each input message stands for; replies are left out. */
	const inputLabels = (messages: readonly AgentMessage[]): string[] =>
		messages.flatMap(message => {
			if (message.role === "custom") return message.customType === NOTICE_TYPE ? "notice" : message.customType;
			if (message.role !== "user") return [];
			const content = JSON.stringify(message.content);
			return content.includes(PROMPT) ? "prompt" : content.includes(EARLIER) ? "earlier" : "user";
		});

	interface Scenario {
		text: string;
		/** EARLIER is answered first, so the session file exists before the transition. */
		earlier?: boolean;
		/** The content the reply stream started with before the transition. */
		start?: AssistantMessage["content"];
		/** Runs on the reply after it ended and before it reaches the transcript, where an abort no longer changes it. */
		finish?: (message: AssistantMessage) => Promise<void>;
	}

	/** An extension's summary, so a foreground compaction sends no summary request. */
	const summarize: ExtensionFactory = pi => {
		pi.on("session_before_compact", async event => ({
			compaction: {
				summary: "compacted",
				shortSummary: undefined,
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
				details: {},
			},
		}));
	};

	/** The person's prompt runs: its request reached the provider, which has not answered. */
	async function runningPrompt(scenario: Scenario, compactable = false) {
		const written = Promise.withResolvers<void>();
		const stalled: { refuse?: () => void } = {};
		const options: TestSessionOptions = {
			sessionManager: "persisted",
			agent: {
				streamFn: stalledProvider(written, scenario, stalled),
				convertToLlm,
				transformAssistantMessage: scenario.finish,
			},
		};
		const h = compactable
			? await createExtensionSession(summarize, {
					...options,
					// A compaction resumes the turn it aborted unless told not to, and the stalled provider never answers it.
					settings: { "compaction.keepRecentTokens": 1, "compaction.autoContinue": false },
				})
			: createTestSession(options);
		if (scenario.earlier) {
			await h.session.prompt(EARLIER, PERSON);
			await h.session.waitForIdle();
		}
		const running = h.session.prompt(scenario.text, PERSON);
		await written.promise;
		// The agent hands on the loop's events a microtask at a time; one macrotask lets it hand on every event it does
		// not hold back. Held input emits none, so no event marks that point.
		const handedOn = Promise.withResolvers<void>();
		setImmediate(handedOn.resolve);
		await handedOn.promise;
		return { h, running, file: h.session.sessionFile, refuse: () => stalled.refuse?.() };
	}

	/** A session file whose header is malformed: a switch to it throws and rolls back. */
	async function malformedSessionFile(): Promise<string> {
		const file = harnessDir().join(`malformed-${Bun.randomUUIDv7()}.jsonl`);
		await Bun.write(file, '{"type":"message"}\n');
		return file;
	}

	const ROWS: Array<Scenario & { name: string }> = [
		{ name: "a keyword prompt on a new session", text: KEYWORD_PROMPT },
		{ name: "a plain prompt on a new session", text: PROMPT },
		{ name: "a keyword prompt on a saved session", text: KEYWORD_PROMPT, earlier: true },
		{ name: "a plain prompt on a saved session", text: PROMPT, earlier: true },
		{
			name: "a keyword prompt whose reply stream started",
			text: KEYWORD_PROMPT,
			start: [{ type: "text", text: "" }],
		},
	];

	// Failure mode: the switch aborts the prompt after it disconnected from the agent; the prompt's input, held back
	// behind its derived keyword notice, settles into the transcript while no handler saves it, so the rolled-back
	// session file holds neither the notice nor the prompt the transcript holds.
	it.each(ROWS)(
		"keeps the saved branch and the transcript in step when a switch that rolls back aborts $name",
		async row => {
			const { h, running } = await runningPrompt(row);
			const switched = await h.session.switchSession(await malformedSessionFile()).catch(() => false);
			await running.catch(() => undefined);
			await h.session.waitForIdle();

			const transcript = inputLabels(h.session.messages);
			expect({ switched, transcript, saved: inputLabels(h.sessionManager.buildSessionContext().messages) }).toEqual({
				switched: false,
				transcript,
				saved: transcript,
			});
		},
	);

	// Failure mode: a transition that leaves a saved session aborts the prompt after it disconnected; the prompt's input
	// settles while no handler saves it, so the session it was entered in loses it on disk. A session with no reply yet
	// is not kept on disk when it is left, so only saved sessions show it.
	it.each(
		ROWS.filter(row => row.earlier).flatMap(row => [
			{
				...row,
				transition: "a switch that commits",
				move: async (h: TestSession) => h.session.switchSession(await otherSession()),
			},
			{ ...row, transition: "a new session", move: (h: TestSession) => h.session.newSession() },
		]),
	)("saves $name in its own session when $transition aborts it", async row => {
		const { h, running, file } = await runningPrompt(row);
		await row.move(h);
		await running.catch(() => undefined);
		await h.session.waitForIdle();
		await h.sessionManager.flush();
		if (!file) throw new Error("Expected the session to name its file");

		const left = inputLabels((await SessionManager.open(file)).buildSessionContext().messages);
		const prompt = row.text === KEYWORD_PROMPT ? ["notice", "prompt"] : ["prompt"];
		expect(left).toEqual([...(row.earlier ? ["earlier"] : []), ...prompt]);
	});

	// Failure mode: a foreground compaction aborts the prompt after it disconnected; the prompt's input settles while no
	// handler saves it, so the compacted session file holds neither the notice nor the prompt.
	it.each(ROWS.filter(row => row.earlier))(
		"saves $name in the session file when a foreground compaction aborts it",
		async row => {
			const { h, running } = await runningPrompt(row, true);
			await h.session.compact();
			await running.catch(() => undefined);
			await h.session.waitForIdle();

			const entries = h.sessionManager.getEntries();
			const saved = entries.flatMap(entry => {
				if (entry.type === "custom_message") return entry.customType === NOTICE_TYPE ? "notice" : entry.customType;
				return entry.type === "message" ? inputLabels([entry.message]) : [];
			});
			const prompt = row.text === KEYWORD_PROMPT ? ["notice", "prompt"] : ["prompt"];
			expect({ compacted: entries.some(entry => entry.type === "compaction"), saved }).toEqual({
				compacted: true,
				saved: ["earlier", ...prompt],
			});
		},
	);

	// Failure mode: a custom message the session saves directly lands in the transcript past the point the transition
	// disconnected: a row kept out of context that the run queued, which the prompt's unwind draws and saves, or a
	// message appended without a turn once the session is idle. When the prompt unwinds before the abort reaches its
	// idle barrier, as it does while the abort drains post-prompt work, the abort's recovery of what it settled saves
	// that message a second time.
	it.each([
		{ name: "a row kept out of context that the run queued", queued: true },
		{ name: "a message appended without a turn while the abort settles", queued: false },
	])("saves $name once when the prompt unwinds before the abort settles", async row => {
		const { h, running } = await runningPrompt({ text: KEYWORD_PROMPT, earlier: true });
		const ROW_TYPE = "window-direct-row";
		const send = () =>
			h.session.sendCustomMessage({
				customType: ROW_TYPE,
				content: "Message the session saves directly",
				display: true,
				excludeFromContext: row.queued,
			});
		if (row.queued) await send();
		const waitForIdle = h.agent.waitForIdle.bind(h.agent);
		vi.spyOn(h.agent, "waitForIdle").mockImplementationOnce(async () => {
			await running.catch(() => undefined);
			if (!row.queued) await send();
			return waitForIdle();
		});
		const switched = await h.session.switchSession(await malformedSessionFile()).catch(() => false);
		await h.session.waitForIdle();

		const rows = h.sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom_message" && entry.customType === ROW_TYPE);
		expect({ switched, rows: rows.length }).toEqual({ switched: false, rows: 1 });
	});

	// Contrast: an abort alone leaves the session connected, so its handler saves what the transcript holds.
	it("keeps the saved branch and the transcript in step after an abort of a keyword prompt", async () => {
		const { h, running } = await runningPrompt({ text: KEYWORD_PROMPT });
		await h.session.abort();
		await running.catch(() => undefined);
		await h.session.waitForIdle();

		expect({
			transcript: inputLabels(h.session.messages),
			saved: inputLabels(h.sessionManager.buildSessionContext().messages),
		}).toEqual({ transcript: ["notice", "prompt"], saved: ["notice", "prompt"] });
	});

	const CUT_TEXT = "Reply text the abort cut short";
	const CUT_CALL = "call-the-abort-cut-short";
	const CUT_SHORT: Array<{ name: string; start: AssistantMessage["content"]; left: string[] }> = [
		{ name: "in its text", start: [{ type: "text", text: CUT_TEXT }], left: ["prompt", "reply"] },
		{
			name: "in a tool call",
			start: [{ type: "toolCall", id: CUT_CALL, name: "probe", arguments: {} }],
			left: ["prompt", "reply", "result"],
		},
	];

	/** The person's prompt and what the reply the abort cut short left: itself, and a result for its call. */
	const cutShortLabels = (messages: readonly AgentMessage[]): string[] =>
		messages.flatMap(message => {
			const serialized = JSON.stringify(message);
			if (message.role === "user") return serialized.includes(PROMPT) ? "prompt" : [];
			if (message.role === "assistant") {
				return serialized.includes(CUT_TEXT) || serialized.includes(CUT_CALL) ? "reply" : [];
			}
			return message.role === "toolResult" && message.toolCallId === CUT_CALL ? "result" : [];
		});

	/** The messages `entries` saved, as a resume's transcript shows them; a context build leaves aborted turns out. */
	const savedMessages = (entries: readonly SessionEntry[]): AgentMessage[] =>
		entries.flatMap(entry => (entry.type === "message" ? [entry.message] : []));

	// Failure mode: the switch aborts the reply mid-stream after it disconnected; the cut-short reply, and the result
	// the agent gives its call, settle into the transcript while no handler saves them, so the rolled-back session file
	// lacks the reply the transcript holds.
	it.each(CUT_SHORT)("keeps the reply cut short $name in step when a switch that rolls back aborts it", async row => {
		const { h, running } = await runningPrompt({ text: PROMPT, earlier: true, start: row.start });
		const switched = await h.session.switchSession(await malformedSessionFile()).catch(() => false);
		await running.catch(() => undefined);
		await h.session.waitForIdle();

		expect({
			switched,
			transcript: cutShortLabels(h.session.messages),
			saved: cutShortLabels(savedMessages(h.sessionManager.getBranch())),
		}).toEqual({ switched: false, transcript: row.left, saved: row.left });
	});

	// Failure mode: a transition that leaves or rewrites the session aborts the reply mid-stream after it disconnected;
	// the cut-short reply settles while no handler saves it, so the session file loses it.
	it.each([
		{
			transition: "a switch that commits",
			move: async (h: TestSession) => h.session.switchSession(await otherSession()),
		},
		{ transition: "a new session", move: (h: TestSession) => h.session.newSession() },
		{ transition: "a foreground compaction", move: (h: TestSession) => h.session.compact(), compactable: true },
	])("saves the reply cut short in its text when $transition aborts it", async row => {
		const { h, running, file } = await runningPrompt(
			{ text: PROMPT, earlier: true, start: CUT_SHORT[0].start },
			row.compactable === true,
		);
		await row.move(h);
		await running.catch(() => undefined);
		await h.session.waitForIdle();
		await h.sessionManager.flush();
		if (!file) throw new Error("Expected the session to name its file");

		const saved = savedMessages((await SessionManager.open(file)).getEntries());
		expect(cutShortLabels(saved)).toEqual(["prompt", "reply"]);
	});

	// Contrast: an abort alone leaves the session connected, so its handler saves the reply it cut short.
	it.each(CUT_SHORT)("keeps the reply cut short $name in step after an abort alone", async row => {
		const { h, running } = await runningPrompt({ text: PROMPT, earlier: true, start: row.start });
		await h.session.abort();
		await running.catch(() => undefined);
		await h.session.waitForIdle();

		expect({
			transcript: cutShortLabels(h.session.messages),
			saved: cutShortLabels(savedMessages(h.sessionManager.getBranch())),
		}).toEqual({ transcript: row.left, saved: row.left });
	});

	// Failure mode: the reply ends in a classifier refusal and reaches the transcript only after a switch disconnected
	// and aborted, so the abort's recovery records the refusal and writes its report; a report write that never settles
	// holds the abort, and the switch with it, for good. The report write gives up after its 3 s bound, so this test
	// waits that long; its own 8 s limit fails a hang instead of holding the file.
	it("finishes a switch that rolls back when the refusal report of the reply it cut short never finishes writing", async () => {
		vi.spyOn(artifacts, "writeArtifact").mockImplementation(() => Promise.withResolvers<number>().promise);
		const finishing = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		onDispose(() => proceed.resolve());
		const { h, running, refuse } = await runningPrompt({
			text: KEYWORD_PROMPT,
			earlier: true,
			start: CUT_SHORT[0].start,
			finish: async message => {
				if (message.stopReason !== "error") return;
				finishing.resolve();
				await proceed.promise;
			},
		});
		const target = await malformedSessionFile();
		refuse();
		await finishing.promise;
		const switching = h.session.switchSession(target).catch(() => false);
		proceed.resolve();
		const switched = await switching;
		await running.catch(() => undefined);
		await h.session.waitForIdle();

		const branch = h.sessionManager.getBranch();
		expect({
			switched,
			refusals: branch.filter(entry => entry.type === "custom" && entry.customType === PROVIDER_REFUSAL_CUSTOM_TYPE)
				.length,
			saved: inputLabels(h.sessionManager.buildSessionContext().messages),
		}).toEqual({ switched: false, refusals: 1, saved: ["earlier", "notice", "prompt"] });
	}, 8_000);
});

describe("a transcript edit while a background job's result waits for its delivery window", () => {
	/** The requests sent since `from`, each as the markers of its messages. */
	const sentSince = (h: Harness, from: number): string[][] =>
		h.provider.requests.slice(from).map(request => labels(request.messages));

	const EDITS = [
		{
			name: "a job result waits and the rewind moves to an earlier entry",
			queued: true,
			navigate: true,
			saved: [EARLIER, EARLIER_REPLY, JOB_RESULT, JOB_REPLY],
			sent: [[EARLIER, EARLIER_REPLY, JOB_RESULT]],
		},
		{
			name: "a job result waits and the leaf stays where it was",
			queued: true,
			navigate: false,
			saved: [EARLIER, EARLIER_REPLY, FIRST, FIRST_REPLY, JOB_RESULT, JOB_REPLY],
			sent: [[EARLIER, EARLIER_REPLY, FIRST, FIRST_REPLY, JOB_RESULT]],
		},
		{
			name: "nothing waits and the rewind moves to an earlier entry",
			queued: false,
			navigate: true,
			saved: [EARLIER, EARLIER_REPLY],
			sent: [],
		},
	];

	// Failure mode: the abort inside the edit (/rewind, /tree, Esc Esc) opens an idle delivery window that closes
	// before the edit ends and starts a model turn for the job's result on the branch the edit abandons; the edit waits
	// out that whole turn. Or the result, held back, is never delivered once the edit ends.
	it.each(EDITS)("starts no turn inside the edit and delivers what waits once after it when $name", async row => {
		const { h, write } = await jobResult();
		if (row.queued) await write();
		const before = h.provider.requests.length;
		await h.session.abortForRewind();
		const duringEdit = { sent: sentSince(h, before), saved: savedLabels(h) };
		if (row.navigate) await h.session.navigateTree(entryHolding(h, EARLIER_REPLY), {});
		await h.session.waitForIdle();

		const results = h.session.sessionManager.getEntries().filter(entry => JSON.stringify(entry).includes(JOB_RESULT));
		expect({ duringEdit, saved: savedLabels(h), results: results.length, sent: sentSince(h, before) }).toEqual({
			duringEdit: { sent: [], saved: [EARLIER, EARLIER_REPLY, FIRST, FIRST_REPLY] },
			saved: row.saved,
			results: row.queued ? 1 : 0,
			sent: row.sent,
		});
	});

	// Contrast: an abort outside a transcript edit leaves idle delivery as it is: the job's result starts a turn of its
	// own once the delivery window the abort opens closes.
	it("delivers a job result as a turn of its own after an idle abort outside a transcript edit", async () => {
		const { h, write } = await jobResult();
		await write();
		const before = h.provider.requests.length;
		await h.session.abort({ reason: USER_INTERRUPT_LABEL });
		await h.session.waitForIdle();

		expect({ saved: savedLabels(h), sent: sentSince(h, before) }).toEqual({
			saved: [EARLIER, EARLIER_REPLY, FIRST, FIRST_REPLY, JOB_RESULT, JOB_REPLY],
			sent: [[EARLIER, EARLIER_REPLY, FIRST, FIRST_REPLY, JOB_RESULT]],
		});
	});
});
