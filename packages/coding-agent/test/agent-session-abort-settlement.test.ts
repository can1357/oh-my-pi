/**
 * Contract: an abort settles only what it stopped. A person's interrupt marks the turn it stopped, and no later stop it
 * did not make. A plain abort keeps the saves of messages that already ended, the run's output and its input alike; a
 * session switch drops the old conversation's saves, and a live move re-places them where the history now stands.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import type { AgentMessage, StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm, isUserInterruptAbort, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createTestSession, disposeTestSessions, type TestSession } from "./helpers/t-agent-session-7";

const PERSON = { origin: "outside" } as const;
const EARLIER = "Earlier request the person typed";
const DECLINED = "Request the provider declines";
const FIRST = "First request the person typed";
const NEXT = "Next request the person typed";
const LATER = "Later request the person typed";
const INTERNAL_STOP = "Stopped by an internal guard";
const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

afterEach(async () => {
	await disposeTestSessions();
	vi.restoreAllMocks();
});

/** One primary request as the provider holds it: the test plays its events. */
interface ProviderCall {
	readonly context: Context;
	readonly stream: AssistantMessageEventStream;
	readonly message: AssistantMessage;
	ended: boolean;
}

/** The session's primary stream function, whose requests the test plays, and a side stream function that answers. */
class Provider {
	readonly #calls: PromiseWithResolvers<ProviderCall>[] = [];
	#made = 0;

	readonly stream: StreamFn = (model, context, options) => {
		const call: ProviderCall = {
			context,
			stream: new AssistantMessageEventStream(),
			message: {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: ZERO_USAGE,
				stopReason: "stop",
				timestamp: Date.now(),
			},
			ended: false,
		};
		// An abort ends a request still open as aborted, with what it streamed.
		options?.signal?.addEventListener(
			"abort",
			() => {
				if (call.ended) return;
				call.ended = true;
				call.stream.push({ type: "error", reason: "aborted", error: { ...call.message, stopReason: "aborted" } });
			},
			{ once: true },
		);
		this.#slot(this.#made++).resolve(call);
		return call.stream;
	};

	readonly side: StreamFn = model => {
		const stream = new AssistantMessageEventStream();
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: ZERO_USAGE,
			stopReason: "stop",
			timestamp: Date.now(),
		};
		queueMicrotask(() => stream.push({ type: "done", reason: "stop", message }));
		return stream;
	};

	/** The session's `index`th primary request, once it reaches the provider. */
	call(index: number): Promise<ProviderCall> {
		return this.#slot(index).promise;
	}

	#slot(index: number): PromiseWithResolvers<ProviderCall> {
		this.#calls[index] ??= Promise.withResolvers<ProviderCall>();
		return this.#calls[index];
	}
}

/** The provider accepts the request: its stream starts. */
function accept(call: ProviderCall): void {
	call.stream.push({ type: "start", partial: call.message });
}

function answer(call: ProviderCall, value: string): void {
	accept(call);
	call.message.content.push({ type: "text", text: value });
	call.stream.push({ type: "text_start", contentIndex: 0, partial: call.message });
	call.stream.push({ type: "text_delta", contentIndex: 0, delta: value, partial: call.message });
	call.stream.push({ type: "text_end", contentIndex: 0, content: value, partial: call.message });
	call.ended = true;
	call.stream.push({ type: "done", reason: "stop", message: call.message });
}

/** The provider declines the request with a content refusal: the session writes a report of it. */
function declineAsContent(call: ProviderCall): void {
	call.ended = true;
	call.stream.push({
		type: "error",
		reason: "error",
		error: { ...call.message, stopReason: "error", stopDetails: { type: "refusal" }, errorMessage: "Refusal" },
	});
}

interface Harness extends TestSession {
	s: AgentSession;
	provider: Provider;
}

function startSession(): Harness {
	const provider = new Provider();
	const test = createTestSession({
		sessionManager: "persisted",
		agent: { streamFn: provider.stream, convertToLlm },
		config: { sideStreamFn: provider.side },
	});
	return { ...test, s: test.session, provider };
}

/** Resolves on the session's next event `matches` accepts. */
function nextEvent(h: Harness, matches: (event: AgentSessionEvent) => boolean): Promise<void> {
	const seen = Promise.withResolvers<void>();
	const unsubscribe = h.s.subscribe(event => {
		if (!matches(event)) return;
		unsubscribe();
		seen.resolve();
	});
	return seen.promise;
}

const replyStarted = (event: AgentSessionEvent): boolean =>
	event.type === "message_start" && event.message.role === "assistant";

/** A record as a label: the person's request it holds, a reply, or a stopped turn. */
function label(message: AgentMessage): string | undefined {
	if (message.role === "assistant") return message.stopReason === "aborted" ? "aborted" : "reply";
	if (message.role !== "user") return undefined;
	const content = JSON.stringify(message.content);
	return [EARLIER, DECLINED, FIRST, NEXT, LATER].find(value => content.includes(value));
}

const labels = (messages: readonly AgentMessage[]): string[] => messages.flatMap(message => label(message) ?? []);

/** The messages the session file at `file` holds, as written on disk. */
async function writtenIn(file: string): Promise<AgentMessage[]> {
	const rows = Bun.JSONL.parse(await Bun.file(file).text()) as Array<{ type?: string; message?: AgentMessage }>;
	return rows.flatMap(row => (row.type === "message" && row.message ? [row.message] : []));
}

/** The session's file, once every write is on disk. */
async function sessionFile(h: Harness): Promise<string> {
	await h.s.sessionManager.flush();
	const file = h.s.sessionManager.getSessionFile();
	if (!file) throw new Error("Expected a session file");
	return file;
}

/** What a session resumed from the file builds its next request from. */
async function resumed(h: Harness): Promise<AgentMessage[]> {
	const reopened = await SessionManager.open(await sessionFile(h));
	const messages = reopened.buildSessionContext().messages;
	await reopened.close();
	return messages;
}

/** The stopped turn right after the person's request holding `prompt`. */
function stoppedAfter(messages: readonly AgentMessage[], prompt: string): AssistantMessage | undefined {
	const at = messages.findIndex(
		message => message.role === "user" && JSON.stringify(message.content).includes(prompt),
	);
	const next = messages[at + 1];
	return at >= 0 && next?.role === "assistant" && next.stopReason === "aborted" ? next : undefined;
}

const readAsInterrupt = (message: AssistantMessage | undefined): boolean | "missing" =>
	message === undefined ? "missing" : isUserInterruptAbort(message);

/** The person's `prompt`, answered by the session's `index`th request, settled. */
async function exchange(h: Harness, prompt: string, index: number): Promise<void> {
	const running = h.s.prompt(prompt, PERSON);
	answer(await h.provider.call(index), `Answer to ${prompt}`);
	await running;
	await h.s.waitForIdle();
}

/** The person's FIRST runs; its provider streams the whole answer, and the person interrupts as its message_end lands. */
async function interruptAtFinishedReply(h: Harness, from = 0): Promise<void> {
	const running = h.s.prompt(FIRST, PERSON);
	const call = await h.provider.call(from);
	let interrupting: Promise<void> | undefined;
	const unsubscribe = h.s.subscribe(event => {
		if (event.type !== "message_end" || event.message.role !== "assistant") return;
		unsubscribe();
		interrupting = h.s.abort({ reason: USER_INTERRUPT_LABEL });
	});
	answer(call, `Answer to ${FIRST}`);
	await running;
	await h.s.waitForIdle();
	await interrupting;
}

/** The person's FIRST is answered, then the person interrupts the idle session. */
async function interruptWhileIdle(h: Harness): Promise<void> {
	await exchange(h, FIRST, 0);
	await h.s.abort({ reason: USER_INTERRUPT_LABEL });
}

/**
 * The person's NEXT runs, and `stop` ends it once its provider started; then LATER runs. Returns NEXT's stopped turn as
 * the transcript and the session file hold it, and whether LATER's request carries it.
 */
async function internalStopAfter(h: Harness, stop: (h: Harness) => void, from: number) {
	const running = h.s.prompt(NEXT, PERSON);
	const call = await h.provider.call(from);
	const started = nextEvent(h, replyStarted);
	accept(call);
	await started;
	stop(h);
	await running;
	await h.s.waitForIdle();
	const live = stoppedAfter(h.s.messages, NEXT);
	const written = stoppedAfter(await writtenIn(await sessionFile(h)), NEXT);
	const later = h.s.prompt(LATER, PERSON);
	const laterCall = await h.provider.call(from + 1);
	answer(laterCall, "Answer to the later request");
	await later;
	await h.s.waitForIdle();
	return { live, written, carried: stoppedAfter(laterCall.context.messages, NEXT) !== undefined };
}

describe("the person's interrupt mark", () => {
	const INTERRUPTS = [
		{ name: "the provider's last event wins the race against the interrupt", interrupt: interruptAtFinishedReply },
		{ name: "the person interrupts the idle session", interrupt: interruptWhileIdle },
	];
	const STOPS = [
		{ stop: "a bare agent abort, as a tool's ctx.abort makes", end: (h: Harness) => h.agent.abort() },
		{
			stop: "an agent abort with a reason, as an internal guard makes",
			end: (h: Harness) => h.agent.abort(INTERNAL_STOP),
		},
	];

	// Failure mode: an interrupt that stops no turn leaves its mark for the next stopped turn, so a later internal stop
	// is written as the person's interrupt (in memory and in the file a resume reads), and its empty turn is left out
	// of the next request.
	it.each(INTERRUPTS.flatMap(interrupt => STOPS.map(stop => ({ ...interrupt, ...stop }))))(
		"leaves no interrupt mark for $stop after $name",
		async row => {
			const h = startSession();
			await row.interrupt(h);
			const answered = h.s.messages.some(message => message.role === "assistant" && message.stopReason === "stop");

			const { live, written, carried } = await internalStopAfter(h, row.end, 1);

			expect({ answered, live: readAsInterrupt(live), written: readAsInterrupt(written), carried }).toEqual({
				answered: true,
				live: false,
				written: false,
				carried: true,
			});
		},
	);

	// Failure mode: the interrupt of a streaming run no longer marks the turn it stopped, so the person's stop reads as
	// a failure in the transcript and in the file.
	it("marks the turn an interrupt of a streaming run stops, in memory and in the file", async () => {
		const h = startSession();
		const running = h.s.prompt(FIRST, PERSON);
		const call = await h.provider.call(0);
		const started = nextEvent(h, replyStarted);
		accept(call);
		await started;

		await h.s.abort({ reason: USER_INTERRUPT_LABEL });
		await running;
		await h.s.waitForIdle();

		const written = stoppedAfter(await writtenIn(await sessionFile(h)), FIRST);
		expect({
			live: readAsInterrupt(stoppedAfter(h.s.messages, FIRST)),
			written: readAsInterrupt(written),
		}).toEqual({ live: true, written: true });
	});

	// Failure mode: a new session's switch aborts the person's run with the session disconnected, and the person
	// interrupts while the switch still runs: the stopped turn never reaches the session's handler, so nothing takes the
	// interrupt's mark and the new session's first internal stop is read as the person's interrupt; or the stopped turn
	// is not written to the session it belonged to.
	it("writes the turn a switch stops disconnected to its session and leaves no interrupt mark for the new session", async () => {
		const h = startSession();
		const running = h.s.prompt(FIRST, PERSON);
		const call = await h.provider.call(0);
		const started = nextEvent(h, replyStarted);
		accept(call);
		await started;
		const left = await sessionFile(h);

		const replacing = h.s.newSession();
		await running;
		const interrupting = h.s.abort({ reason: USER_INTERRUPT_LABEL });
		await Promise.all([replacing, interrupting]);
		await h.s.waitForIdle();
		const leftTurn = stoppedAfter(await writtenIn(left), FIRST);

		const { live, written, carried } = await internalStopAfter(h, h => h.agent.abort(INTERNAL_STOP), 1);

		expect({
			leftTurn: leftTurn !== undefined,
			live: readAsInterrupt(live),
			written: readAsInterrupt(written),
			carried,
		}).toEqual({ leftTurn: true, live: false, written: false, carried: true });
	});
});

describe("saves an abort leaves", () => {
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

	/**
	 * After an answered EARLIER and a DECLINED whose refusal report's write waits, holding every save queued behind it,
	 * the person's FIRST runs: its save waits too, and its request waits at the provider. `earlierReply` is a
	 * navigation target off DECLINED and FIRST.
	 */
	async function promptWhileSavesWait() {
		const h = startSession();
		await exchange(h, EARLIER, 0);
		const earlierReply = h.s.sessionManager.getLeafId();
		if (!earlierReply) throw new Error("Expected EARLIER's saved reply");
		const { writing, written } = holdReportWrite(h);
		const declined = h.s.prompt(DECLINED, PERSON);
		declineAsContent(await h.provider.call(1));
		await declined;
		await writing.promise;
		const ended = nextEvent(h, event => event.type === "message_end" && label(event.message) === FIRST);
		const running = h.s.prompt(FIRST, PERSON);
		const call = await h.provider.call(2);
		await ended;
		return { h, running, call, written, earlierReply };
	}

	/** The saved branch as records in order. */
	const saved = (h: Harness): string[] =>
		h.s.sessionManager.getBranch().flatMap(entry => (entry.type === "message" ? (label(entry.message) ?? []) : []));

	/** Lets the held saves go and waits until the run and every save settled. */
	async function settle(h: Harness, written: PromiseWithResolvers<void>, running: Promise<unknown>): Promise<void> {
		written.resolve();
		await running;
		await h.s.waitForIdle();
		await h.s.settleInFlightMessagePersistence();
	}

	// Failure mode: the person interrupts as their finished reply's message_end is delivered, and the interrupt's
	// generation bump drops the reply's save still queued: the file, and a session resumed from it, lack the reply the
	// person was shown.
	it("keeps the save of a finished reply interrupted at its message_end, in the file and in a resumed session", async () => {
		const h = startSession();
		await exchange(h, EARLIER, 0);
		await interruptAtFinishedReply(h, 1);

		const chain = [EARLIER, "reply", FIRST, "reply"];
		expect({
			transcript: labels(h.s.messages),
			written: labels(await writtenIn(await sessionFile(h))),
			resumed: labels(await resumed(h)),
		}).toEqual({ transcript: chain, written: chain, resumed: chain });
	});

	// Failure mode: the person interrupts while their prompt's save waits behind an earlier write, and the interrupt's
	// generation bump drops that save: the transcript shows the prompt ahead of the stopped turn, but the file lacks it.
	it("keeps a prompt's queued save when the person interrupts its run", async () => {
		const { h, running, written } = await promptWhileSavesWait();

		await h.s.abort({ reason: USER_INTERRUPT_LABEL });
		await settle(h, written, running);

		expect(saved(h)).toEqual([EARLIER, "reply", DECLINED, FIRST, "aborted"]);
	});

	// Failure mode: a new session opens while the old conversation's saves wait behind an earlier write, and the old
	// conversation's prompt is saved into the session that replaced it.
	it("drops the old conversation's queued save when a new session replaces it", async () => {
		const { h, running, written } = await promptWhileSavesWait();

		await h.s.newSession();
		await settle(h, written, running);

		expect({ transcript: labels(h.s.messages), saved: saved(h) }).toEqual({ transcript: [], saved: [] });
	});

	// Failure mode: a live tree navigation moves the history off the prompt whose save waits, the provider then accepts
	// the request, and the person interrupts before that acceptance's record of the prompt runs: the interrupt drops
	// the record, the prompt's own save leaves the recording to it, and the prompt is saved nowhere.
	it("records a prompt accepted after a tree navigation where the history stands when the person then interrupts", async () => {
		const { h, running, call, written, earlierReply } = await promptWhileSavesWait();
		await h.s.navigateTree(earlierReply, {});
		const started = nextEvent(h, replyStarted);
		accept(call);
		await started;

		await h.s.abort({ reason: USER_INTERRUPT_LABEL });
		await settle(h, written, running);

		const chain = [EARLIER, "reply", FIRST, "aborted"];
		expect({ transcript: labels(h.s.messages), saved: saved(h) }).toEqual({ transcript: chain, saved: chain });
	});
});
