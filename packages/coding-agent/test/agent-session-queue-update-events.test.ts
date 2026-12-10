/**
 * Contract: `AgentSession` emits `queue_update` (the RPC-facing snapshot mirrored by `getQueuedMessages()`)
 * whenever the displayable steering/follow-up queue actually changes, and never repeats an unchanged snapshot.
 * A live steer a refused request touched stays in that queue: no automatic drain delivers it, and a later explicit
 * request takes it once.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	type Context,
	type LiveSteering,
	type SimpleStreamOptions,
	streamSimple,
	unregisterCustomApis,
} from "@oh-my-pi/pi-ai";
import {
	createMockModel,
	type MockCall,
	type MockHandler,
	type MockResponse,
	registerMockApi,
} from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";
import { refusingAdmission } from "../../ai/test/helpers/refusing-admission";
import {
	hold,
	recordedUserMessages,
	requestsCarrying as countRequestsCarrying,
} from "./helpers/queued-message-fixtures";

interface QueueSnapshot {
	steering: readonly string[];
	followUp: readonly string[];
	liveSteered: number;
}

const EMPTY: QueueSnapshot = { steering: [], followUp: [], liveSteered: 0 };

afterEach(disposeTestSessions);

function create(responses: MockHandler[], followUpMode: "all" | "one-at-a-time" = "one-at-a-time") {
	const { session } = createTestSession({ responses, agent: { convertToLlm, followUpMode } });
	const updates: QueueSnapshot[] = [];
	session.subscribe(event => {
		if (event.type !== "queue_update") return;
		updates.push({ steering: [...event.steering], followUp: [...event.followUp], liveSteered: event.liveSteered });
	});
	return { target: session, updates };
}

/** Run `fn` at the first turn's yield boundary, while the session is still streaming. */
function onFirstYield(target: AgentSession, fn: () => Promise<void>): void {
	let ran = false;
	target.agent.setOnBeforeYield(async () => {
		if (ran) return;
		ran = true;
		await fn();
	});
}

/**
 * The first response stays open and claims a steer through live steering (like OpenAI Responses `response.steer`);
 * `finish` then ends it without recording the steer, else it stays open until aborted.
 */
async function claimLiveSteer(finish: boolean) {
	const streaming = Promise.withResolvers<void>();
	const claimed = Promise.withResolvers<void>();
	const liveResponse = async (_context: Context, options?: SimpleStreamOptions): Promise<MockResponse> => {
		const { liveSteering: live, signal } = options ?? {};
		if (!live || !signal) throw new Error("live steering was not offered");
		streaming.resolve();
		await live.wait(signal);
		if (!(await live.claim(signal))) throw new Error("steer was not claimed");
		claimed.resolve();
		if (!finish) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
		return { content: ["ok"] };
	};
	const { target, updates } = create([liveResponse, { content: ["answered"] }], finish ? "all" : "one-at-a-time");
	const running = target.prompt("start");
	await streaming.promise;
	await target.steer("use tabs");
	await claimed.promise;
	expect(target.getQueuedMessages()).toMatchObject({ steering: ["use tabs"], followUp: [], liveSteered: 1 });
	return { target, updates, running };
}

describe("AgentSession queue_update events", () => {
	it("shows both queued follow-ups, then one after removal, then empty after delivery", async () => {
		const { target, updates } = create([{ content: ["turn one"] }, { content: ["turn two"] }], "all");
		let streamingAtInject: boolean | undefined;
		let removedFirst: boolean | undefined;
		onFirstYield(target, async () => {
			streamingAtInject = target.isStreaming;
			await target.followUp("first");
			await target.followUp("second");
			removedFirst = target.removeQueuedMessage("first", "followUp");
		});

		await target.prompt("hello");

		expect({ streamingAtInject, removedFirst }).toEqual({ streamingAtInject: true, removedFirst: true });
		// Enqueue both, the removal, then the continuation turn dequeuing "second" — one distinct snapshot each.
		expect(updates.map(update => update.followUp)).toEqual([["first"], ["first", "second"], ["second"], []]);
		expect(updates.every(update => update.steering.length === 0)).toBe(true);
		expect(target.getQueuedMessages()).toMatchObject(updates.at(-1)!);
	});

	it("never re-emits when a mutation leaves the displayable queue unchanged", async () => {
		const { target, updates } = create([{ content: ["turn one"] }]);
		await target.steer("kept");
		target.agent.clearFollowUpQueue();
		expect(updates).toEqual([{ steering: ["kept"], followUp: [], liveSteered: 0 }]);
	});

	it("satisfies the snapshot-string-removal invariant for every queued chip", async () => {
		const { target } = create([{ content: ["turn one"] }, { content: ["turn two"] }]);
		let result: unknown;
		onFirstYield(target, async () => {
			await target.steer("steer one");
			await target.followUp("follow one");
			await target.followUp("follow two");
			const snapshot = target.getQueuedMessages();
			const removed = [
				...snapshot.steering.map(text => target.removeQueuedMessage(text, "steering")),
				...snapshot.followUp.map(text => target.removeQueuedMessage(text, "followUp")),
			];
			result = { snapshot, removed, remaining: target.getQueuedMessages() };
		});

		await target.prompt("hello");

		const snapshot = { steering: ["steer one"], followUp: ["follow one", "follow two"], liveSteered: 0 };
		expect(result).toMatchObject({ snapshot, removed: [true, true, true], remaining: EMPTY });
	});

	it("announces a live steer claim and its withdrawal by the interrupt path", async () => {
		const { target, updates, running } = await claimLiveSteer(false);
		expect(updates.at(-1)).toEqual({ steering: ["use tabs"], followUp: [], liveSteered: 1 });

		expect(target.clearQueue({ forInterrupt: true }).steering.map(message => message.text)).toEqual(["use tabs"]);
		expect(updates.at(-1)).toEqual(EMPTY);
		await target.abort();
		await running;
	});

	it("keeps a live-steered message listed until the run restores it", async () => {
		const { target, updates, running } = await claimLiveSteer(true);
		await running;

		// The run ends without recording the steer, so it is restored to the steering queue: it never drops out
		// of the snapshot meanwhile, and the restore is announced (liveSteered 0).
		expect(updates.every(update => update.steering.includes("use tabs"))).toBe(true);
		expect(updates.at(-1)).toEqual({ steering: ["use tabs"], followUp: [], liveSteered: 0 });
		expect(target.getQueuedMessages()).toMatchObject(updates.at(-1)!);
	});

	it("drops a claimed custom steer from queue_update once the transcript records it", async () => {
		const [firstCall, secondCall, prepare] = [hold(), hold(), hold()];
		const { target, updates } = create([
			firstCall.response,
			secondCall.response,
			{ content: ["answered follow-up"] },
		]);
		// Hold the steering preparation after its claim is installed and before it commits.
		const prepareQueued = target.agent.prepareQueuedMessages!;
		target.agent.prepareQueuedMessages = async (messages, signal, queue) => {
			if (queue === "steering") await prepare.wait();
			return prepareQueued(messages, signal, queue);
		};
		const custom = (text: string) => ({
			customType: "q",
			content: text,
			display: true,
			attribution: "user" as const,
		});
		const running = target.prompt("start");

		await firstCall.reached;
		await target.promptCustomMessage(custom("STEER_CUSTOM"), { streamingBehavior: "steer" });
		firstCall.release();
		await prepare.reached;
		// The claim counts as pending input during preparation, never the transient empty queue before it.
		expect(target.getQueuedMessages()).toMatchObject({ steering: ["STEER_CUSTOM"], followUp: [], liveSteered: 0 });
		expect(target.getQueuedMessages()).toMatchObject(updates.at(-1)!);

		// A different queue arriving mid-preparation must not freeze the claimed steer into later snapshots.
		await target.promptCustomMessage(custom("FOLLOW_CUSTOM"), { streamingBehavior: "followUp" });
		expect(updates.at(-1)).toEqual({ steering: ["STEER_CUSTOM"], followUp: ["FOLLOW_CUSTOM"], liveSteered: 0 });

		const steerCleared = Promise.withResolvers<void>();
		target.subscribe(event => event.type === "queue_update" && !event.steering.length && steerCleared.resolve());
		prepare.release();
		await secondCall.reached;
		await steerCleared.promise;
		const steerRecorded = { steering: [], followUp: ["FOLLOW_CUSTOM"], liveSteered: 0 };
		expect(target.getQueuedMessages()).toMatchObject(steerRecorded);
		expect(updates.at(-1)).toEqual(steerRecorded);

		secondCall.release();
		await running;
		expect(target.getQueuedMessages()).toMatchObject(EMPTY);
		expect(updates.at(-1)).toEqual(EMPTY);
		const customs = target.sessionManager.getBranch().flatMap(e => (e.type === "custom_message" ? [e.content] : []));
		expect(customs).toEqual(["STEER_CUSTOM", "FOLLOW_CUSTOM"]);
	});

	it("keeps a delivered follow-up listed until the transcript records it", async () => {
		const { target } = create([{ content: ["turn one"] }, { content: ["turn two"] }], "all");
		const recorded = () =>
			target.agent.state.messages.some(m => m.role === "user" && JSON.stringify(m.content).includes("later"));
		const recordedWhenUnlisted: boolean[] = [];
		target.subscribe(event => {
			if (event.type === "queue_update" && !event.followUp.includes("later")) recordedWhenUnlisted.push(recorded());
		});
		const request = hold();
		target.agent.addBeforeModelCallHook(async () => {
			if (target.agent.peekDeliveringMessages("followUp").length) await request.wait();
		});
		onFirstYield(target, () => target.followUp("later"));

		const running = target.prompt("hello");
		await request.reached;
		expect(recorded()).toBe(false);
		expect(target.getQueuedMessages()).toMatchObject({ steering: [], followUp: ["later"], liveSteered: 0 });
		request.release();
		await running;
		expect(target.getQueuedMessages()).toMatchObject(EMPTY);
		expect(recordedWhenUnlisted).toEqual([true]);
	});
});

describe("AgentSession live steering a refused request touched", () => {
	const SOURCE = "queue-update-refused-steer";
	afterEach(() => {
		unregisterCustomApis(SOURCE);
	});

	/** Each value a request's admission can refuse with, and the error text the refused turn ends with. */
	const REFUSALS: [string, unknown, string][] = [
		["an Error", new RangeError("publication withdrawn"), "publication withdrawn"],
		["a string", "publication withdrawn", "publication withdrawn"],
		["undefined", undefined, "undefined"],
	];

	type FirstCall = (live: LiveSteering, signal: AbortSignal, admit: () => void) => Promise<MockResponse>;

	/**
	 * A session whose requests reach a mock provider through pi-ai's `streamSimple`, so the request root runs one
	 * admission at each send: the request, then the provider's steer frames. With `refuse`, the second admission refuses
	 * with its value and every later one would admit. The first request runs `first` with live steering offered.
	 */
	function admittedSession(first: FirstCall, refuse?: { error: unknown }) {
		registerMockApi(SOURCE);
		const opened = Promise.withResolvers<void>();
		const provider = createMockModel({
			responses: [
				(_context, options) => {
					const { liveSteering: live, signal, beforeDispatch } = options ?? {};
					if (!live || !signal || !beforeDispatch)
						throw new Error("live steering was not offered under an admission");
					opened.resolve();
					return first(live, signal, beforeDispatch);
				},
			],
			handler: { content: ["answered"] },
		});
		const admit = refuse ? refusingAdmission(refuse.error, 2).beforeDispatch : () => {};
		const { session } = createTestSession({
			agent: {
				convertToLlm,
				streamFn: (_model, context, options) =>
					streamSimple(provider, context, { ...options, beforeDispatch: admit }),
			},
		});
		return { target: session, provider, opened: opened.promise };
	}

	/** The steer frame's admission runs after the claim; refused, the provider hands the claim back unsent. */
	const refuseAfterClaim: FirstCall = async (live, signal, admit) => {
		await live.wait(signal);
		const claim = await live.claim(signal);
		if (!claim) throw new Error("steer was not claimed");
		try {
			admit();
		} catch (error) {
			claim.reject();
			throw error;
		}
		claim.accept();
		return { content: ["steered"] };
	};

	/** The provider admits its steer frame before it claims the waiting steer, which a refusal leaves with the caller. */
	const refuseBeforeClaim: FirstCall = async (live, signal, admit) => {
		await live.wait(signal);
		admit();
		(await live.claim(signal))?.accept();
		return { content: ["steered"] };
	};

	/** How many times `text` occurs in the user messages of `call`'s request. */
	const sentCount = (call: MockCall | undefined, text: string) =>
		JSON.stringify(call?.context.messages.filter(message => message.role === "user")).split(text).length - 1;

	const refusedTurns = (target: AgentSession) =>
		target.agent.state.messages.filter(
			message => message.role === "assistant" && message.errorDispatchRefused === true,
		);

	/** Asserts one refused request, no request after it, and the steer still queued; then a later prompt sends it once. */
	async function expectRetainedUntilExplicitRequest(
		target: AgentSession,
		provider: { calls: MockCall[] },
		text: string,
	) {
		await target.waitForIdle();
		expect(refusedTurns(target)).toHaveLength(1);
		expect(refusedTurns(target)[0]).toMatchObject({ stopReason: "error", errorMessage: text });
		expect(provider.calls).toHaveLength(1);
		expect(target.getQueuedMessages()).toMatchObject({ steering: ["use tabs"], followUp: [], liveSteered: 0 });

		await target.prompt("next");
		await target.waitForIdle();
		expect(provider.calls).toHaveLength(2);
		expect(sentCount(provider.calls[1], "use tabs")).toBe(1);
		expect(target.getQueuedMessages()).toMatchObject(EMPTY);
		expect(refusedTurns(target)).toHaveLength(1);
	}

	// Failure mode: the agent restores the steer its refused request touched, and the session's settle drain sends it
	// in a new request, though no new input asked for one.
	it.each([
		...REFUSALS.map(
			([label, refusal, text]) =>
				[`after the claim, refused with ${label}`, refuseAfterClaim, refusal, text] as const,
		),
		...REFUSALS.map(
			([label, refusal, text]) =>
				[`before the claim, refused with ${label}`, refuseBeforeClaim, refusal, text] as const,
		),
	])("keeps a live steer %s queued for a later explicit request", async (_, first, refusal, text) => {
		const { target, provider, opened } = admittedSession(first, { error: refusal });
		const running = target.prompt("start");
		await opened;
		await target.steer("use tabs");
		await running;

		await expectRetainedUntilExplicitRequest(target, provider, text);
	});

	// Failure mode: the refused request is a queue drain's own run; once it ends, the drain's settle schedules another
	// that sends the steer the refused request restored.
	it("keeps a steer the refused request of a scheduled queue drain claimed queued for a later explicit request", async () => {
		const { target, provider, opened } = admittedSession(refuseAfterClaim, {
			error: new RangeError("publication withdrawn"),
		});
		await target.steer("first");
		await opened;
		await target.steer("use tabs");

		await expectRetainedUntilExplicitRequest(target, provider, "publication withdrawn");
		expect(sentCount(provider.calls[1], "first")).toBe(1);
	});

	it("still gives new input its own request after a refused one", async () => {
		const { target, provider, opened } = admittedSession(refuseAfterClaim, {
			error: new RangeError("publication withdrawn"),
		});
		const running = target.prompt("start");
		await opened;
		await target.steer("use tabs");
		await running;
		await target.waitForIdle();
		expect(refusedTurns(target)).toHaveLength(1);

		await target.followUp("unrelated");
		await target.waitForIdle();
		expect(sentCount(provider.calls.at(-1), "unrelated")).toBe(1);
		expect(sentCount(provider.calls.at(-1), "use tabs")).toBe(1);
		expect(target.getQueuedMessages()).toMatchObject(EMPTY);
	});

	it("lets new input queued while the refused turn ends take the retained steer with it", async () => {
		const refused = Promise.withResolvers<void>();
		const settle = Promise.withResolvers<void>();
		const { target, provider, opened } = admittedSession(
			async (live, signal, admit) => {
				await live.wait(signal);
				const claim = await live.claim(signal);
				if (!claim) throw new Error("steer was not claimed");
				try {
					admit();
				} catch (error) {
					claim.reject();
					refused.resolve();
					await settle.promise;
					throw error;
				}
				return { content: ["steered"] };
			},
			{ error: new RangeError("publication withdrawn") },
		);
		const running = target.prompt("start");
		await opened;
		await target.steer("use tabs");
		await refused.promise;
		await target.steer("also lint");
		settle.resolve();
		await running;
		await target.waitForIdle();

		expect(refusedTurns(target)).toHaveLength(1);
		expect(sentCount(provider.calls.at(-1), "use tabs")).toBe(1);
		expect(sentCount(provider.calls.at(-1), "also lint")).toBe(1);
		expect(target.getQueuedMessages()).toMatchObject(EMPTY);
	});

	it("delivers a steer the provider declined without a refusal at the next boundary of the same run", async () => {
		const { target, provider, opened } = admittedSession(async (live, signal) => {
			await live.wait(signal);
			(await live.claim(signal))?.reject();
			return { content: ["first"] };
		});
		const running = target.prompt("start");
		await opened;
		await target.steer("use tabs");
		await running;
		await target.waitForIdle();

		expect(refusedTurns(target)).toEqual([]);
		expect(provider.calls).toHaveLength(2);
		expect(sentCount(provider.calls[1], "use tabs")).toBe(1);
		expect(target.getQueuedMessages()).toMatchObject(EMPTY);
	});

	it("still drains a steer whose response failed without a refusal", async () => {
		const { target, provider, opened } = admittedSession(async (live, signal) => {
			await live.wait(signal);
			(await live.claim(signal))?.reject();
			throw new Error("Codex error event: The experimental native turn lane cannot accept stateful messages.");
		});
		const running = target.prompt("start");
		await opened;
		await target.steer("use tabs");
		await running;
		await target.waitForIdle();

		expect(refusedTurns(target)).toEqual([]);
		expect(provider.calls).toHaveLength(2);
		expect(sentCount(provider.calls[1], "use tabs")).toBe(1);
		expect(target.getQueuedMessages()).toMatchObject(EMPTY);
	});

	it("ends a turn cancelled before its steer's admission throws as cancelled, its steer still drained", async () => {
		const claimed = Promise.withResolvers<void>();
		const { target, provider, opened } = admittedSession(
			async (live, signal, admit) => {
				await live.wait(signal);
				const claim = await live.claim(signal);
				if (!claim) throw new Error("steer was not claimed");
				claimed.resolve();
				const cancelled = Promise.withResolvers<void>();
				signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
				await cancelled.promise;
				try {
					admit();
				} catch (error) {
					claim.reject();
					throw error;
				}
				return { content: ["steered"] };
			},
			{ error: new RangeError("publication withdrawn") },
		);
		const running = target.prompt("start");
		await opened;
		await target.steer("use tabs");
		await claimed.promise;
		await target.abort();
		await running;
		await target.waitForIdle();

		expect(refusedTurns(target)).toEqual([]);
		expect(provider.calls).toHaveLength(2);
		expect(sentCount(provider.calls[1], "use tabs")).toBe(1);
		expect(target.getQueuedMessages()).toMatchObject(EMPTY);
	});

	// Failure mode: the response accepted a first steer, then its admission refused the next steer frame; the refused
	// run restores the accepted steer with the refused one, withheld, so the next explicit request sends it again
	// although it already reached the model.
	it("records a steer the response accepted before its admission refused the next one, withholding only that one", async () => {
		registerMockApi(SOURCE);
		const opened = Promise.withResolvers<void>();
		const accepted = Promise.withResolvers<void>();
		const provider = createMockModel({
			responses: [
				async (_context, options) => {
					const { liveSteering: live, signal, beforeDispatch } = options ?? {};
					if (!live || !signal || !beforeDispatch)
						throw new Error("live steering was not offered under an admission");
					opened.resolve();
					await live.wait(signal);
					const first = await live.claim(signal);
					if (!first) throw new Error("first steer was not claimed");
					beforeDispatch();
					first.accept();
					accepted.resolve();
					await live.wait(signal);
					const second = await live.claim(signal);
					if (!second) throw new Error("second steer was not claimed");
					try {
						beforeDispatch();
					} catch (error) {
						second.reject();
						throw error;
					}
					second.accept();
					return { content: ["steered"] };
				},
			],
			handler: { content: ["answered"] },
		});
		// The request and the first steer frame are admitted; the second steer frame is refused, later ones admitted.
		const admit = refusingAdmission(new RangeError("publication withdrawn"), 3).beforeDispatch;
		const { session: target } = createTestSession({
			agent: {
				convertToLlm,
				streamFn: (_model, context, options) =>
					streamSimple(provider, context, { ...options, beforeDispatch: admit }),
			},
		});
		const running = target.prompt("start");
		await opened.promise;
		await target.steer("use tabs");
		await accepted.promise;
		await target.steer("also lint");
		await running;
		await target.waitForIdle();

		const recordedSteers = (text: string) => recordedUserMessages(target.agent.state.messages, text);
		expect(refusedTurns(target)).toHaveLength(1);
		expect(provider.calls).toHaveLength(1);
		expect(recordedSteers("use tabs")).toBe(1);
		expect(target.getQueuedMessages()).toMatchObject({ steering: ["also lint"], followUp: [], liveSteered: 0 });

		await target.prompt("next");
		await target.waitForIdle();
		expect(provider.calls).toHaveLength(2);
		expect(sentCount(provider.calls[1], "also lint")).toBe(1);
		expect(sentCount(provider.calls[1], "use tabs")).toBe(1);
		expect(recordedSteers("use tabs")).toBe(1);
		expect(recordedSteers("also lint")).toBe(1);
		expect(target.getQueuedMessages()).toMatchObject(EMPTY);
	});
});

describe("AgentSession queued preparation refused around an interrupt", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** How many requests carried `text` in a user message. */
	const requestsCarrying = (calls: MockCall[], text: string) =>
		countRequestsCarrying(
			calls.map(call => call.context),
			text,
			true,
		);
	/** How many times the transcript recorded the user message `text`: each delivery records it once. */
	const deliveries = (target: AgentSession, text: string) => recordedUserMessages(target.agent.state.messages, text);

	const QUEUED = "queued follow-up";

	/**
	 * A session whose first response waits until released, with `QUEUED` queued behind it as a follow-up. The memory
	 * preparation of that follow-up runs `refuse` in place of the real memory check; every other preparation runs it.
	 */
	async function queuedBehindHeldTurn(
		refuse: (onRefusal: ((error: unknown) => void) | undefined) => Promise<never>,
	): Promise<{ target: AgentSession; calls: MockCall[]; running: Promise<unknown> }> {
		const held = hold();
		const { session: target, mock } = createTestSession({
			responses: [held.response],
			mock: { handler: { content: ["answered"] } },
			agent: { convertToLlm },
		});
		let refusing = false;
		const ensure = SessionMemory.prototype.ensurePublishedMemory;
		vi.spyOn(SessionMemory.prototype, "ensurePublishedMemory").mockImplementation(function (
			this: SessionMemory,
			signal,
			prompt,
			onRefusal,
		) {
			if (!refusing) return ensure.call(this, signal, prompt, onRefusal);
			refusing = false;
			return refuse(onRefusal);
		});
		const running = target.prompt("start");
		await held.reached;
		await target.followUp(QUEUED);
		refusing = true;
		held.release();
		return { target, calls: mock.calls, running };
	}

	// Failure mode: the session is interrupted after the follow-up's memory preparation recorded its refusal; the
	// preparation reads the interrupt first, drops the refusal, and the post-abort drain sends the follow-up although no
	// new input asked for it.
	it.each([
		["an Error", new RangeError("publication withdrawn"), "publication withdrawn"],
		["a string", "publication withdrawn", "publication withdrawn"],
		["undefined", undefined, "undefined"],
	])(
		"keeps a follow-up whose memory preparation refused with %s before an interrupt out of the post-abort drain",
		async (_, refusal, errorMessage) => {
			const settle = hold();
			const { target, calls, running } = await queuedBehindHeldTurn(async onRefusal => {
				onRefusal?.(refusal);
				await settle.wait();
				throw refusal;
			});
			await settle.reached;
			const aborting = target.abort();
			settle.release();
			await aborting;
			await running;
			await target.waitForIdle();

			expect(requestsCarrying(calls, QUEUED)).toBe(0);
			expect(calls).toHaveLength(1);
			expect(target.agent.state.messages.at(-1)).toMatchObject({
				role: "assistant",
				stopReason: "error",
				errorDispatchRefused: true,
				errorMessage,
			});
			expect(target.getQueuedMessages()).toMatchObject({ followUp: [QUEUED] });
			await target.prompt("next");
			await target.waitForIdle();
			expect(deliveries(target, QUEUED)).toBe(1);
		},
	);

	it("delivers a follow-up whose memory preparation refused only after an interrupt as ordinary input", async () => {
		const settle = hold();
		const { target, running } = await queuedBehindHeldTurn(async onRefusal => {
			await settle.wait();
			const refusal = new RangeError("publication withdrawn");
			onRefusal?.(refusal);
			throw refusal;
		});
		await settle.reached;
		const aborting = target.abort();
		settle.release();
		await aborting;
		await running;
		await target.waitForIdle();

		expect(
			target.agent.state.messages.filter(message => message.role === "assistant" && message.errorDispatchRefused),
		).toEqual([]);
		await target.prompt("next");
		await target.waitForIdle();
		expect(deliveries(target, QUEUED)).toBe(1);
	});
});
