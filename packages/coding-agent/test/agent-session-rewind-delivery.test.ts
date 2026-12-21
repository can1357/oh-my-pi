/**
 * Contract: a person's rewind ({@link AgentSession.withRewind}: the abort, the choices the rewind still asks for, the
 * tree navigation) delivers a background job's result that waited through it once, after the move, onto the history the
 * move landed on. The interrupt's auto-resume suppression outlasts the move, so the result is recorded there without a
 * turn, and the person's next prompt carries it as history. An abort outside a rewind is unchanged; a tree navigation
 * outside one keeps the interrupt's suppression as well.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createTestSession, disposeTestSessions, type TestSession } from "./helpers/t-agent-session-7";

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
const FIRST = "Request the person stops";
const PARTIAL = "Partial answer the interrupt cuts off";
const FIRST_REPLY = "Answer to the request the person did not stop";
const JOB_KIND = "rewind-job-result";
const JOB_RESULT = "Result of a background job";
const JOB_REPLY = "Answer to that background job result";
const NEXT = "Next request the person typed";
const NEXT_REPLY = "Answer to that next request";
const MARKERS = [EARLIER, EARLIER_REPLY, FIRST, PARTIAL, FIRST_REPLY, JOB_RESULT, JOB_REPLY, NEXT, NEXT_REPLY];

// The idle delivery window waits out its delay through `scheduler.wait`; one macrotask hop keeps its order.
const originalSchedulerWait = scheduler.wait.bind(scheduler);

beforeEach(() => {
	vi.spyOn(scheduler, "wait").mockImplementation((_delayMs, options) => originalSchedulerWait(0, options));
});

afterEach(async () => {
	await disposeTestSessions();
	vi.restoreAllMocks();
});

/** The marker each message carries, in order; messages without one are left out. */
function labels(messages: readonly unknown[]): string[] {
	return messages.flatMap(message => {
		const serialized = JSON.stringify(message);
		return MARKERS.find(marker => serialized.includes(marker)) ?? [];
	});
}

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

const ANSWERS = new Map([
	[EARLIER, EARLIER_REPLY],
	[FIRST, FIRST_REPLY],
	[JOB_RESULT, JOB_REPLY],
	[NEXT, NEXT_REPLY],
]);

/**
 * Records every primary request. Each is answered by its last input's answer, except FIRST's with `stallFirst`: its
 * reply streams PARTIAL and ends only when the run is aborted.
 */
class Provider {
	readonly requests: Context[] = [];
	readonly firstStreams = Promise.withResolvers<void>();
	readonly #stallFirst: boolean;

	constructor(stallFirst: boolean) {
		this.#stallFirst = stallFirst;
	}

	readonly stream: StreamFn = (_model, context, options) => {
		this.requests.push(context);
		const stream = new AssistantMessageEventStream();
		const last = labels(context.messages.slice(-1))[0];
		queueMicrotask(() => {
			if (last === FIRST && this.#stallFirst) {
				const partial = reply(PARTIAL);
				stream.push({ type: "start", partial });
				options?.signal?.addEventListener(
					"abort",
					() => stream.push({ type: "error", reason: "aborted", error: { ...partial, stopReason: "aborted" } }),
					{ once: true },
				);
				this.firstStreams.resolve();
				return;
			}
			const message = reply(ANSWERS.get(last ?? "") ?? "Answer");
			stream.push({ type: "start", partial: message });
			stream.push({ type: "done", reason: "stop", message });
		});
		return stream;
	};
}

interface Harness extends TestSession {
	provider: Provider;
}

/** A saved session with a background job kind registered, EARLIER answered. */
async function startSession(stallFirst: boolean): Promise<Harness> {
	const provider = new Provider(stallFirst);
	const test = createTestSession({ sessionManager: "persisted", agent: { streamFn: provider.stream, convertToLlm } });
	const h = { ...test, provider };
	// Outside input, as a background job's result: the yield queue delivers it as a run of its own.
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
	await explicit(h, EARLIER);
	return h;
}

async function explicit(h: Harness, text: string): Promise<void> {
	await h.session.prompt(text, PERSON);
	await h.session.waitForIdle();
}

/** FIRST's reply streams, the run the person stops; returns once it streams, with `running` its prompt. */
async function streamingRun(): Promise<Harness & { running: Promise<boolean> }> {
	const h = await startSession(true);
	const running = h.session.prompt(FIRST, PERSON);
	await h.provider.firstStreams.promise;
	return { ...h, running };
}

/** FIRST's reply streams and a background job's result is queued meanwhile. */
async function streamingRunWithQueuedJob(): Promise<Harness> {
	const h = await streamingRun();
	h.session.yieldQueue.enqueue(JOB_KIND, JOB_RESULT);
	return h;
}

function entryHolding(h: Harness, text: string): string {
	const entry = h.session.sessionManager
		.getBranch()
		.find(candidate => candidate.type === "message" && JSON.stringify(candidate.message).includes(text));
	if (!entry) throw new Error(`Expected a saved message holding ${text}`);
	return entry.id;
}

/** The interactive rewind's tree navigation, with #rewindTo's options. */
function navigate(h: Harness, target: string) {
	return h.session.navigateTree(entryHolding(h, target), {
		allowAskReopen: true,
		requireIdle: true,
		origin: "outside",
	});
}

/** The requests sent since `from`, each as the markers of its messages. */
const sentSince = (h: Harness, from: number): string[][] =>
	h.provider.requests.slice(from).map(request => labels(request.messages));

/** Where the job's result stands: the transcript, the selected branch, the session file, the yield queue. */
function delivery(h: Harness) {
	const manager = h.session.sessionManager;
	const holdsResult = (entry: unknown) => JSON.stringify(entry).includes(JOB_RESULT);
	return {
		transcript: labels(h.session.messages),
		saved: labels(manager.buildSessionContext().messages),
		recorded: manager.getEntries().filter(holdsResult).length,
		onLandedHistory: manager.getBranch().some(holdsResult),
		queued: h.session.yieldQueue.has(JOB_KIND),
	};
}

const TARGETS = [
	{ name: "the stopped request, handed back", target: FIRST },
	{ name: "the reply before it", target: EARLIER_REPLY },
];

const LANDED = {
	transcript: [EARLIER, EARLIER_REPLY, JOB_RESULT],
	saved: [EARLIER, EARLIER_REPLY, JOB_RESULT],
	recorded: 1,
	onLandedHistory: true,
	queued: false,
};

describe("a person's rewind while a background job's result waits", () => {
	// Failure mode: the move clears the interrupt's auto-resume suppression, so the result starts a model turn by itself
	// on the landed history once its delivery window closes.
	it.each(TARGETS)(
		"records the result on the landed history without a turn when the move follows the abort, $name",
		async ({ target }) => {
			const h = await streamingRunWithQueuedJob();
			const before = h.provider.requests.length;
			await h.session.withRewind(true, () => navigate(h, target));
			await h.session.waitForIdle();

			expect({ ...delivery(h), sent: sentSince(h, before) }).toEqual({ ...LANDED, sent: [] });
		},
	);

	// Failure mode: the delivery window the abort leaves open closes while the person picks, and records the result on
	// the reply the rewind abandons; the move then leaves it on that branch, out of the landed history and the queue.
	it.each(TARGETS)(
		"records the result on the landed history when the person's summary choice outlasts the delivery window, $name",
		async ({ target }) => {
			const h = await streamingRunWithQueuedJob();
			const before = h.provider.requests.length;
			await h.session.withRewind(true, async () => {
				// The summary choice #rewindTo shows between the abort and the move: every delivery window open now closes
				// before the person picks.
				await h.session.waitForIdle();
				return navigate(h, target);
			});
			await h.session.waitForIdle();

			expect({ ...delivery(h), sent: sentSince(h, before) }).toEqual({ ...LANDED, sent: [] });
		},
	);

	it("lets the person's next prompt carry the result once, as history", async () => {
		const h = await streamingRunWithQueuedJob();
		await h.session.withRewind(true, () => navigate(h, FIRST));
		await h.session.waitForIdle();
		const before = h.provider.requests.length;
		await explicit(h, NEXT);

		expect({ sent: sentSince(h, before), ...delivery(h) }).toEqual({
			sent: [[EARLIER, EARLIER_REPLY, JOB_RESULT, NEXT]],
			transcript: [EARLIER, EARLIER_REPLY, JOB_RESULT, NEXT, NEXT_REPLY],
			saved: [EARLIER, EARLIER_REPLY, JOB_RESULT, NEXT, NEXT_REPLY],
			recorded: 1,
			onLandedHistory: true,
			queued: false,
		});
	});
});

describe("outside a person's rewind", () => {
	it("an idle abort leaves the result a turn of its own once its delivery window closes", async () => {
		const h = await startSession(false);
		await explicit(h, FIRST);
		h.session.yieldQueue.enqueue(JOB_KIND, JOB_RESULT);
		const before = h.provider.requests.length;
		await h.session.abort({ reason: USER_INTERRUPT_LABEL });
		await h.session.waitForIdle();

		expect({ saved: delivery(h).saved, sent: sentSince(h, before) }).toEqual({
			saved: [EARLIER, EARLIER_REPLY, FIRST, FIRST_REPLY, JOB_RESULT, JOB_REPLY],
			sent: [[EARLIER, EARLIER_REPLY, FIRST, FIRST_REPLY, JOB_RESULT]],
		});
	});

	// Failure mode: a tree navigation an extension or an RPC client asks for after an interrupt clears the suppression, so
	// a later result starts a model turn by itself instead of waiting for the person's next prompt.
	it("a tree navigation after an interrupt records a later result without a turn, and the next prompt carries it", async () => {
		const h = await streamingRun();
		await h.session.abort({ reason: USER_INTERRUPT_LABEL });
		await h.running;
		const leafBefore = h.session.sessionManager.getLeafId();
		await navigate(h, EARLIER_REPLY);
		const leafAfter = h.session.sessionManager.getLeafId();
		expect({ moved: leafAfter !== leafBefore, leaf: leafAfter }).toEqual({
			moved: true,
			leaf: entryHolding(h, EARLIER_REPLY),
		});
		const before = h.provider.requests.length;
		h.session.yieldQueue.enqueue(JOB_KIND, JOB_RESULT);
		await h.session.waitForIdle();

		expect({ saved: delivery(h).saved, sent: sentSince(h, before) }).toEqual({
			saved: [EARLIER, EARLIER_REPLY, JOB_RESULT],
			sent: [],
		});
		await explicit(h, NEXT);
		expect(sentSince(h, before)).toEqual([[EARLIER, EARLIER_REPLY, JOB_RESULT, NEXT]]);
	});
});
