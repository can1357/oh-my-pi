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
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { createExtensionSession, createTestSession, disposeTestSessions } from "./helpers/t-agent-session-7";
import {
	createAssistantMessage,
	refusedTurns,
	refuseFirstPreparation,
	refusalDisplayRows,
} from "../../agent/test/helpers";
import { refusalRows, refusingAdmission } from "../../ai/test/helpers/refusing-admission";
import {
	hold,
	holdUnrelatedWake,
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

/** How often `first` and each of `held` occur in `call`'s request, and whether every one of `held` follows `first`. */
function carriedBehind(call: MockCall | undefined, first: string, held: readonly string[]) {
	const sent = JSON.stringify(call?.context.messages ?? []);
	const at = sent.indexOf(first);
	return {
		counts: [first, ...held].map(text => sent.split(text).length - 1),
		behind: at >= 0 && held.every(text => sent.indexOf(text) > at),
	};
}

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

/** Options of a call that stands for the person: their prompt, steer or follow-up. */
const PERSON = { origin: "outside" } as const;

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
	it("restores a committed original when a selective pop removes only newer pending input before an abort", async () => {
		const first = "committed original not yet sent";
		const second = "newer pending input to remove";
		const h = createTestSession({ messages: [createAssistantMessage([{ type: "text", text: "ready" }])] });
		h.session.setClientBridge({ capabilities: {}, deferAgentInitiatedTurns: true });
		const reached = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		const detach = h.agent.addBeforeModelCallHook(async () => {
			reached.resolve();
			await proceed.promise;
		});
		let running: Promise<void> | undefined;
		try {
			await h.session.steer(first, undefined, { origin: "outside" });
			running = h.agent.continue(undefined, { queuedOnly: true });
			await reached.promise;
			expect(h.agent.peekSteeringQueue()).toEqual([]);
			expect(recordedUserMessages(h.agent.peekUndeliveredQueuedMessages(), first)).toBe(1);
			expect(h.mock.calls).toHaveLength(0);
			await h.session.steer(second, undefined, { origin: "outside" });
			expect(h.session.popLastQueuedMessage()).toMatchObject({ text: second, queue: "steering" });
			h.agent.abort();
			proceed.resolve();
			await running;
			detach();

			expect(recordedUserMessages(h.agent.state.messages, first)).toBe(0);
			expect(recordedUserMessages(h.agent.peekSteeringQueue(), first)).toBe(1);
			expect(h.mock.calls).toHaveLength(0);
			await h.agent.continue(undefined, { queuedOnly: true });
			expect(h.mock.calls).toHaveLength(1);
			expect(recordedUserMessages(h.mock.calls[0]!.context.messages, first)).toBe(1);
			expect(recordedUserMessages(h.agent.state.messages, first)).toBe(1);
			expect(recordedUserMessages(h.agent.state.messages, second)).toBe(0);
			expect(h.agent.hasQueuedMessages()).toBe(false);
		} finally {
			proceed.resolve();
			h.agent.abort();
			await running;
			detach();
			await disposeTestSessions();
		}
	});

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

	// Failure mode: the interrupt path hands a steer the provider already claimed back to the editor, though the model
	// may have read it, so it is sent a second time or lost from the conversation.
	it("announces a live steer claim and keeps it with its run on the interrupt path", async () => {
		const { target, updates, running } = await claimLiveSteer(false);
		expect(updates.at(-1)).toEqual({ steering: ["use tabs"], followUp: [], liveSteered: 1 });

		expect(target.clearQueue({ forInterrupt: true }).steering).toEqual([]);
		await target.abort();
		await running;
		expect({ recorded: recordedUserMessages(target.messages, "use tabs"), last: updates.at(-1) }).toEqual({
			recorded: 1,
			last: EMPTY,
		});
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

		const steerRecorded = { steering: [], followUp: ["FOLLOW_CUSTOM"], liveSteered: 0 };
		const steerCleared = Promise.withResolvers<{ recorded: boolean; update: QueueSnapshot | undefined }>();
		target.subscribe(event => {
			if (event.type !== "queue_update" || event.steering.length) return;
			steerCleared.resolve({
				recorded: JSON.stringify(target.messages).includes("STEER_CUSTOM"),
				update: updates.at(-1),
			});
		});
		prepare.release();
		await secondCall.reached;
		// Its request is written, but the provider has not accepted it, so the transcript has not recorded the steer: it
		// stays listed, counted as on its way.
		expect(target.getQueuedMessages()).toMatchObject({
			steering: ["STEER_CUSTOM"],
			followUp: ["FOLLOW_CUSTOM"],
			liveSteered: 1,
		});

		secondCall.release();
		expect(await steerCleared.promise).toEqual({ recorded: true, update: steerRecorded });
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

describe("AgentSession listener failure containment", () => {
	it.each(refusalDisplayRows())("notifies later subscribers when a %s subscriber throws", (_label, failure) => {
		const { session } = createTestSession();
		const received: string[] = [];
		const first = session.subscribe(event => {
			if (event.type === "notice") throw failure;
		});
		const second = session.subscribe(event => {
			if (event.type === "notice") received.push(event.message);
		});
		let threw = false;
		try {
			try {
				session.emitNotice("info", "Subscriber containment.");
			} catch {
				threw = true;
			}
			expect(received).toEqual(["Subscriber containment."]);
			expect(threw).toBe(false);
		} finally {
			first();
			second();
		}
	});

	it.each(refusalDisplayRows())(
		"contains a %s subscriber rejection without an escaping listener-handler rejection",
		async (_label, failure) => {
			const { session } = createTestSession();
			const rejection = Promise.withResolvers<void>();
			const settlement = Promise.withResolvers<{ rejected: boolean }>();
			const originalCatch = rejection.promise.catch.bind(rejection.promise);
			// bun test fails the running test on an unhandled rejection, even one a process listener takes.
			const catchSpy = vi.spyOn(rejection.promise, "catch").mockImplementation(onRejected => {
				const child = originalCatch(onRejected);
				void child.then(
					() => settlement.resolve({ rejected: false }),
					() => settlement.resolve({ rejected: true }),
				);
				return child;
			});
			const received: string[] = [];
			const first = session.subscribe(event => {
				if (event.type === "notice") return rejection.promise;
			});
			const second = session.subscribe(event => {
				if (event.type === "notice") received.push(event.message);
			});
			try {
				session.emitNotice("info", "Rejected subscriber containment.");
				rejection.reject(failure);
				expect(await settlement.promise, "No rejection may escape the listener's containment handler").toEqual({
					rejected: false,
				});
				expect(received).toEqual(["Rejected subscriber containment."]);
			} finally {
				first();
				second();
				catchSpy.mockRestore();
			}
		},
	);

	it.each(refusalDisplayRows())(
		"notifies later session-change callbacks when a %s callback throws",
		async (_label, failure) => {
			const { session } = createTestSession({ responses: [{ content: ["ok"] }] });
			const previousId = session.sessionId;
			const received: string[] = [];
			const first = session.registerSessionChangeCallback(() => {
				throw failure;
			});
			const second = session.registerSessionChangeCallback(() => received.push(session.sessionId));
			try {
				const outcome = await session.newSession().then(
					started => ({ started }),
					() => ({ started: false }),
				);
				expect(received).toEqual([session.sessionId]);
				expect(outcome).toEqual({ started: true });
				expect(session.sessionId).not.toBe(previousId);
				await session.prompt("Usable after the session change.");
				expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			} finally {
				first();
				second();
			}
		},
	);
});

describe("AgentSession live steering a refused request touched", () => {
	const SOURCE = "queue-update-refused-steer";
	afterEach(() => {
		unregisterCustomApis(SOURCE);
	});

	/** Each value a request's admission can refuse with, and the error text the refused turn ends with. */
	const REFUSALS = refusalRows();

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

	/** Asserts one refused request, no request after it, and the steer still queued; then a later prompt sends it once. */
	async function expectRetainedUntilExplicitRequest(
		target: AgentSession,
		provider: { calls: MockCall[] },
		text: string,
	) {
		await target.waitForIdle();
		expect(refusedTurns(target.agent.state.messages)).toHaveLength(1);
		expect(refusedTurns(target.agent.state.messages)[0]).toMatchObject({ stopReason: "error", errorMessage: text });
		expect(provider.calls).toHaveLength(1);
		expect(target.getQueuedMessages()).toMatchObject({ steering: ["use tabs"], followUp: [], liveSteered: 0 });

		await target.prompt("next", PERSON);
		await target.waitForIdle();
		expect(provider.calls).toHaveLength(2);
		expect(sentCount(provider.calls[1], "use tabs")).toBe(1);
		expect(target.getQueuedMessages()).toMatchObject(EMPTY);
		expect(refusedTurns(target.agent.state.messages)).toHaveLength(1);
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
		const running = target.prompt("start", PERSON);
		await opened;
		await target.steer("use tabs", undefined, PERSON);
		await running;

		await expectRetainedUntilExplicitRequest(target, provider, text);
	});

	// Failure mode: the refused request is a queue drain's own run; once it ends, the drain's settle schedules another
	// that sends the steer the refused request restored. The drain's own steer was never accepted (the refusal came
	// before its provider started), so it goes back to steering in its place, withheld like the live steer.
	it("puts back the steer a scheduled queue drain's refused request carried, beside the live steer, for a later explicit request", async () => {
		const { target, provider, opened } = admittedSession(refuseAfterClaim, {
			error: new RangeError("publication withdrawn"),
		});
		await target.steer("first", undefined, PERSON);
		await opened;
		await target.steer("use tabs", undefined, PERSON);
		await target.waitForIdle();

		expect(refusedTurns(target.agent.state.messages)).toHaveLength(1);
		expect(provider.calls).toHaveLength(1);
		expect(target.getQueuedMessages()).toMatchObject({
			steering: ["first", "use tabs"],
			followUp: [],
			liveSteered: 0,
		});
		await target.prompt("next", PERSON);
		await target.waitForIdle();
		expect(provider.calls).toHaveLength(2);
		expect(carriedBehind(provider.calls[1], "next", ["first", "use tabs"])).toEqual({
			counts: [1, 1, 1],
			behind: true,
		});
		expect(target.getQueuedMessages()).toMatchObject(EMPTY);
	});

	it("still gives new input its own request after a refused one", async () => {
		const { target, provider, opened } = admittedSession(refuseAfterClaim, {
			error: new RangeError("publication withdrawn"),
		});
		const running = target.prompt("start", PERSON);
		await opened;
		await target.steer("use tabs", undefined, PERSON);
		await running;
		await target.waitForIdle();
		expect(refusedTurns(target.agent.state.messages)).toHaveLength(1);

		await target.followUp("unrelated", undefined, PERSON);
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
		const running = target.prompt("start", PERSON);
		await opened;
		await target.steer("use tabs", undefined, PERSON);
		await refused.promise;
		await target.steer("also lint", undefined, PERSON);
		settle.resolve();
		await running;
		await target.waitForIdle();

		expect(refusedTurns(target.agent.state.messages)).toHaveLength(1);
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

		expect(refusedTurns(target.agent.state.messages)).toEqual([]);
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

		expect(refusedTurns(target.agent.state.messages)).toEqual([]);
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

		expect(refusedTurns(target.agent.state.messages)).toEqual([]);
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
		const running = target.prompt("start", PERSON);
		await opened.promise;
		await target.steer("use tabs", undefined, PERSON);
		await accepted.promise;
		await target.steer("also lint", undefined, PERSON);
		await running;
		await target.waitForIdle();

		const recordedSteers = (text: string) => recordedUserMessages(target.agent.state.messages, text);
		expect(refusedTurns(target.agent.state.messages)).toHaveLength(1);
		expect(provider.calls).toHaveLength(1);
		expect(recordedSteers("use tabs")).toBe(1);
		expect(target.getQueuedMessages()).toMatchObject({ steering: ["also lint"], followUp: [], liveSteered: 0 });

		await target.prompt("next", PERSON);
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
		const running = target.prompt("start", PERSON);
		await held.reached;
		await target.followUp(QUEUED, undefined, PERSON);
		refusing = true;
		held.release();
		return { target, calls: mock.calls, running };
	}

	// Failure mode: the session is interrupted after the follow-up's memory preparation recorded its refusal; the
	// preparation reads the interrupt first, drops the refusal, and the post-abort drain sends the follow-up although no
	// new input asked for it.
	it.each(refusalRows())(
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
			await target.prompt("next", PERSON);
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

		expect(refusedTurns(target.agent.state.messages)).toEqual([]);
		await target.prompt("next", PERSON);
		await target.waitForIdle();
		expect(deliveries(target, QUEUED)).toBe(1);
	});
});

describe("AgentSession cohort release ownership", () => {
	afterEach(() => vi.restoreAllMocks());

	const REFUSALS = refusalRows(new RangeError("old drain refused"));
	const RETAINED = "old retained task";
	const EXPLICIT = "new explicit task";

	for (const releaseFirst of [true, false]) {
		const order = releaseFirst ? "before" : "after";

		it.each(REFUSALS)(
			`drains both tasks when explicit input releases ${order} an idle pre-run memory refusal settles with %s`,
			async (_, refusal) => {
				const { session: target } = createTestSession({ mock: { handler: { content: ["answered"] } } });
				await target.prompt("seed");
				let runStarts = 0;
				target.subscribe(event => {
					if (event.type === "agent_start") runStarts++;
				});
				const settlement = hold();
				vi.spyOn(SessionMemory.prototype, "ensurePublishedMemory").mockImplementationOnce(
					async (_signal, _prompt, onRefusal) => {
						onRefusal?.(refusal);
						await settlement.wait();
						throw refusal;
					},
				);
				await target.followUp(RETAINED, undefined, PERSON);
				await settlement.reached;
				// Agent claims streaming during its idle dequeue, before a run or provider call starts.
				expect(runStarts).toBe(0);
				if (releaseFirst) await target.followUp(EXPLICIT, undefined, PERSON);
				settlement.release();
				await target.waitForIdle();
				if (!releaseFirst) {
					await target.followUp(EXPLICIT, undefined, PERSON);
					await target.waitForIdle();
				}

				expect([
					recordedUserMessages(target.messages, RETAINED),
					recordedUserMessages(target.messages, EXPLICIT),
				]).toEqual([1, 1]);
				expect(target.getQueuedMessages()).toMatchObject(EMPTY);
			},
		);

		it.each(REFUSALS)(
			`drains both tasks when explicit input releases ${order} an idle queued usage denial settles with %s`,
			async (_, refusal) => {
				const { session: target } = createTestSession({
					mock: { handler: { content: ["answered"] } },
					settings: { "retry.usageAwareFallback": true },
				});
				await target.prompt("seed");
				const settlement = hold();
				vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementationOnce(
					async (_signal, _confirmer, onDenial) => {
						onDenial?.(refusal);
						await settlement.wait();
						throw refusal;
					},
				);
				await target.followUp(RETAINED, undefined, PERSON);
				await settlement.reached;
				expect(target.agent.state.isStreaming).toBe(false);
				if (releaseFirst) await target.followUp(EXPLICIT, undefined, PERSON);
				settlement.release();
				await target.waitForIdle();
				if (!releaseFirst) {
					await target.followUp(EXPLICIT, undefined, PERSON);
					await target.waitForIdle();
				}

				expect([
					recordedUserMessages(target.messages, RETAINED),
					recordedUserMessages(target.messages, EXPLICIT),
				]).toEqual([1, 1]);
				expect(target.getQueuedMessages()).toMatchObject(EMPTY);
			},
		);

		it(`drains a parked refused follow-up when explicit input releases ${order} IRC restoration`, async () => {
			const wake = hold();
			const { session: target, mock } = createTestSession({
				responses: [{ content: ["seeded"] }, wake.response],
				mock: { handler: { content: ["answered"] } },
			});
			await target.prompt("seed");
			const refusing = hold();
			vi.spyOn(SessionMemory.prototype, "ensurePublishedMemory").mockImplementationOnce(
				async (_signal, _prompt, onRefusal) => {
					const refusal = new RangeError("old drain refused");
					onRefusal?.(refusal);
					await refusing.wait();
					throw refusal;
				},
			);
			await target.followUp(RETAINED, undefined, PERSON);
			await refusing.reached;
			// A real interrupt of the pending dequeue holds follow-ups during the later IRC wake.
			const interrupting = target.abort({ reason: USER_INTERRUPT_LABEL });
			refusing.release();
			await interrupting;
			await target.waitForIdle();
			expect(target.getQueuedMessages()).toMatchObject({ followUp: [RETAINED] });
			await target.deliverIrcMessage({
				id: `release-${order}`,
				from: "peer",
				to: "me",
				body: "unrelated wake",
				ts: Date.now(),
			});
			await wake.reached;
			expect(target.agent.peekFollowUpQueue()).toEqual([]);
			if (releaseFirst) await target.followUp(EXPLICIT, undefined, PERSON);
			wake.release();
			await target.waitForIdle();
			if (releaseFirst) {
				// Parked during EXPLICIT's request, RETAINED was not ready for it: it stays held for a later explicit request.
				expect(target.getQueuedMessages()).toMatchObject({ followUp: [RETAINED] });
				expect(target.agent.hasDeliverableQueuedMessages()).toBe(false);
				expect(
					countRequestsCarrying(
						mock.calls.map(call => call.context),
						RETAINED,
						true,
					),
				).toBe(0);
				expect(recordedUserMessages(target.messages, EXPLICIT)).toBe(1);
				const later = "later explicit task";
				await target.followUp(later, undefined, PERSON);
				await target.waitForIdle();
				expect([
					recordedUserMessages(target.messages, RETAINED),
					recordedUserMessages(target.messages, later),
				]).toEqual([1, 1]);
			} else {
				await target.followUp(EXPLICIT, undefined, PERSON);
				await target.waitForIdle();
				expect([
					recordedUserMessages(target.messages, RETAINED),
					recordedUserMessages(target.messages, EXPLICIT),
				]).toEqual([1, 1]);
			}
			expect(target.getQueuedMessages()).toMatchObject(EMPTY);
		});
	}

	it("keeps an ordinary idle preparation failure from retrying its own cohort until explicit input", async () => {
		const { session: target, mock } = createTestSession({ mock: { handler: { content: ["answered"] } } });
		await target.prompt("seed");
		let attempts = 0;
		const prepare = target.agent.prepareQueuedMessages!;
		target.agent.prepareQueuedMessages = (...args) => {
			if (++attempts === 1) throw new Error("ordinary preparation failure");
			return prepare(...args);
		};
		await target.followUp(RETAINED, undefined, PERSON);
		await target.waitForIdle();
		expect(attempts).toBe(1);
		expect(mock.calls).toHaveLength(1);
		expect(target.getQueuedMessages()).toMatchObject({ followUp: [RETAINED] });
		await target.followUp(EXPLICIT, undefined, PERSON);
		await target.waitForIdle();
		expect(recordedUserMessages(target.messages, RETAINED)).toBe(1);
		expect(recordedUserMessages(target.messages, EXPLICIT)).toBe(1);
		expect(target.getQueuedMessages()).toMatchObject(EMPTY);
	});

	// An inside steer is automatic: after the refusal it is held with the refused follow-up, and the next explicit
	// request carries both once, behind its own item. An outside steer is the person's request and carries them itself.
	it.each([
		{ label: "inside user-attributed", origin: "inside", attribution: "user", releases: false },
		{ label: "outside agent-attributed", origin: "outside", attribution: "agent", releases: true },
		{ label: "person", origin: "outside", attribution: "user", releases: true },
	] as const)("uses $label steer origin without changing attribution or user-message accounting", async row => {
		const { session: target, mock } = createTestSession({ mock: { handler: { content: ["answered"] } } });
		await target.prompt("seed");
		refuseFirstPreparation(target.agent, new RangeError("old drain refused"));
		await target.followUp(RETAINED, undefined, PERSON);
		await target.waitForIdle();
		const before = target.getSessionStatsWithoutAiu().userMessages;
		const instruction = "a new steering instruction";
		await target.steer(instruction, undefined, { origin: row.origin, attribution: row.attribution });
		await target.waitForIdle();

		expect(recordedUserMessages(target.messages, RETAINED)).toBe(row.releases ? 1 : 0);
		expect(
			countRequestsCarrying(
				mock.calls.map(call => call.context),
				instruction,
				true,
			),
		).toBe(row.releases ? 1 : 0);
		expect(target.getSessionStatsWithoutAiu().userMessages).toBe(before + (row.releases ? 2 : 0));

		await target.followUp(EXPLICIT, undefined, PERSON);
		await target.waitForIdle();
		if (!row.releases) {
			expect(carriedBehind(mock.calls.at(-1), EXPLICIT, [RETAINED, instruction])).toEqual({
				counts: [1, 1, 1],
				behind: true,
			});
		}
		expect(
			target.messages.filter(
				message => message.role === "user" && JSON.stringify(message.content).includes(instruction),
			),
		).toMatchObject([{ attribution: row.attribution }]);
		expect(recordedUserMessages(target.messages, RETAINED)).toBe(1);
		expect(recordedUserMessages(target.messages, EXPLICIT)).toBe(1);
		expect(target.getSessionStatsWithoutAiu().userMessages).toBe(before + 3);
		expect(target.getQueuedMessages()).toMatchObject(EMPTY);
	});

	// Failure mode: a synthetic follow-up after the refusal reaches the model on its own, or releases the follow-up the
	// refusal withheld. It is automatic: held with that follow-up, the next explicit request carries both once.
	it("holds a synthetic follow-up with the older refused follow-up for the next explicit request", async () => {
		const { session: target, mock } = createTestSession({ mock: { handler: { content: ["answered"] } } });
		await target.prompt("seed");
		refuseFirstPreparation(target.agent, new RangeError("old drain refused"));
		await target.followUp(RETAINED, undefined, PERSON);
		await target.waitForIdle();
		const directive = "automatic execution directive";
		await target.followUp(directive, undefined, { synthetic: true, attribution: "agent" });
		await target.waitForIdle();

		expect(
			countRequestsCarrying(
				mock.calls.map(call => call.context),
				directive,
			),
		).toBe(0);
		expect(recordedUserMessages(target.messages, RETAINED)).toBe(0);
		await target.followUp(EXPLICIT, undefined, PERSON);
		await target.waitForIdle();
		expect(carriedBehind(mock.calls.at(-1), EXPLICIT, [RETAINED, directive])).toEqual({
			counts: [1, 1, 1],
			behind: true,
		});
		expect(recordedUserMessages(target.messages, RETAINED)).toBe(1);
		expect(target.getQueuedMessages()).toMatchObject(EMPTY);
	});

	// Failure mode: a synthetic prompt its caller marks as no deliberate user action (`userInitiated: false`) reaches
	// the model while the refusal holds, or releases the cohort the refusal withheld, on the idle route as a prompt and
	// on the streaming route as queued input. It is automatic: held, the next explicit request carries it once.
	it.each([{ route: "idle" }, { route: "streaming" }])(
		"holds an automatic synthetic prompt on the $route route with the older refused follow-up for the next explicit request",
		async ({ route }) => {
			const AUTOMATIC = "automatic synthetic directive";
			const wake = hold();
			const { session: target, mock } = createTestSession({
				responses: [{ content: ["seeded"] }, ...(route === "streaming" ? [wake.response] : [])],
				mock: { handler: { content: ["answered"] } },
			});
			await target.prompt("seed");
			refuseFirstPreparation(target.agent, new RangeError("old drain refused"));
			await target.followUp(RETAINED, undefined, PERSON);
			await target.waitForIdle();
			expect(target.getQueuedMessages()).toMatchObject({ followUp: [RETAINED] });
			const automatic = { synthetic: true, userInitiated: false, expandPromptTemplates: false } as const;
			if (route === "idle") {
				await target.prompt(AUTOMATIC, automatic);
			} else {
				// A run of the session's own input takes no automatic input while the refusal holds it.
				const { inFlight: waking } = await holdUnrelatedWake(target, wake);
				await target.prompt(AUTOMATIC, { ...automatic, streamingBehavior: "followUp" });
				wake.release();
				await waking;
			}
			await target.waitForIdle();

			expect(mock.calls.some(call => JSON.stringify(call.context.messages).includes(AUTOMATIC))).toBe(false);
			expect(recordedUserMessages(target.messages, RETAINED)).toBe(0);
			await target.followUp(EXPLICIT, undefined, PERSON);
			await target.waitForIdle();
			expect(carriedBehind(mock.calls.at(-1), EXPLICIT, [RETAINED, AUTOMATIC])).toEqual({
				counts: [1, 1, 1],
				behind: true,
			});
			expect([
				recordedUserMessages(target.messages, RETAINED),
				recordedUserMessages(target.messages, EXPLICIT),
			]).toEqual([1, 1]);
			expect(target.getQueuedMessages()).toMatchObject(EMPTY);
		},
	);

	it.each([{ route: "idle" }, { route: "streaming" }])(
		"releases the cohort for explicitly requested agent-written synthetic input on the $route route",
		async ({ route }) => {
			const directive = "explicitly requested agent-written directive";
			const wake = hold();
			const { session: target } = createTestSession({
				responses: [{ content: ["seeded"] }, ...(route === "streaming" ? [wake.response] : [])],
				mock: { handler: { content: ["answered"] } },
			});
			await target.prompt("seed");
			refuseFirstPreparation(target.agent, new RangeError("old drain refused"));
			await target.followUp(RETAINED, undefined, PERSON);
			await target.waitForIdle();
			const explicit = { synthetic: true, userInitiated: true, attribution: "agent", origin: "outside" } as const;
			if (route === "idle") {
				await target.prompt(directive, explicit);
			} else {
				const { inFlight: waking } = await holdUnrelatedWake(target, wake);
				await target.prompt(directive, { ...explicit, streamingBehavior: "followUp" });
				wake.release();
				await waking;
			}
			await target.waitForIdle();

			const delivered = target.messages.filter(
				message =>
					(message.role === "user" || message.role === "developer") &&
					JSON.stringify(message.content).includes(directive),
			);
			expect(delivered).toHaveLength(1);
			expect(delivered[0]).toMatchObject({ attribution: "agent" });
			expect(recordedUserMessages(target.messages, RETAINED)).toBe(1);
			expect(target.getQueuedMessages()).toMatchObject(EMPTY);
			await target.followUp("next explicit request", undefined, PERSON);
			await target.waitForIdle();
			expect(recordedUserMessages(target.messages, RETAINED)).toBe(1);
		},
	);

	it("holds automatic input queued after a refusal before its old scheduled drain settles, for the next explicit request", async () => {
		const automatic = "automatic input during refused settlement";
		const { session: target, mock } = createTestSession({
			mock: { handler: { content: ["answered"] } },
		});
		await target.prompt("seed");
		const settlement = hold();
		vi.spyOn(SessionMemory.prototype, "ensurePublishedMemory").mockImplementationOnce(
			async (_signal, _prompt, onRefusal) => {
				const refusal = new RangeError("old drain refused");
				onRefusal?.(refusal);
				await settlement.wait();
				throw refusal;
			},
		);
		await target.followUp(RETAINED, undefined, PERSON);
		try {
			await settlement.reached;
			await target.prompt(automatic, {
				synthetic: true,
				userInitiated: false,
				streamingBehavior: "followUp",
			});
			settlement.release();
			await target.waitForIdle();

			expect(mock.calls.some(call => JSON.stringify(call.context.messages).includes(automatic))).toBe(false);
			expect(recordedUserMessages(target.messages, RETAINED)).toBe(0);
			await target.followUp(EXPLICIT, undefined, PERSON);
			await target.waitForIdle();
			expect(carriedBehind(mock.calls.at(-1), EXPLICIT, [RETAINED, automatic])).toEqual({
				counts: [1, 1, 1],
				behind: true,
			});
			expect([
				recordedUserMessages(target.messages, RETAINED),
				recordedUserMessages(target.messages, EXPLICIT),
				recordedUserMessages(target.messages, automatic),
				target.messages.filter(
					message =>
						message.role === "developer" &&
						message.synthetic === true &&
						JSON.stringify(message.content).includes(automatic),
				).length,
			]).toEqual([1, 1, 0, 1]);
			expect(target.getQueuedMessages()).toMatchObject(EMPTY);
		} finally {
			settlement.release();
		}
	});

	for (const caller of ["commit reminder", "task notice"]) {
		it.each([{ route: "idle" }, { route: "streaming" }])(
			`holds an unflagged automatic ${caller} on the $route route with refused input for the next explicit request`,
			async ({ route }) => {
				const automatic = `automatic ${caller} input`;
				const wake = hold();
				const { session: target, mock } = createTestSession({
					responses: [{ content: ["seeded"] }, ...(route === "streaming" ? [wake.response] : [])],
					mock: { handler: { content: ["answered"] } },
				});
				await target.prompt("seed");
				refuseFirstPreparation(target.agent, new RangeError("old drain refused"));
				await target.followUp(RETAINED, undefined, PERSON);
				await target.waitForIdle();
				const options = {
					synthetic: true,
					attribution: "agent",
					...(caller === "commit reminder" ? { expandPromptTemplates: false } : {}),
				} as const;
				if (route === "idle") {
					await target.prompt(automatic, options);
				} else {
					const { inFlight: waking } = await holdUnrelatedWake(target, wake);
					await target.prompt(automatic, { ...options, streamingBehavior: "followUp" });
					wake.release();
					await waking;
				}
				await target.waitForIdle();

				expect(mock.calls.some(call => JSON.stringify(call.context.messages).includes(automatic))).toBe(false);
				expect(recordedUserMessages(target.messages, RETAINED)).toBe(0);
				// Held, the automatic input is not recorded: the seed is the only user message.
				expect(target.getSessionStatsWithoutAiu().userMessages).toBe(1);
				await target.followUp(EXPLICIT, undefined, PERSON);
				await target.waitForIdle();
				expect(carriedBehind(mock.calls.at(-1), EXPLICIT, [RETAINED, automatic])).toEqual({
					counts: [1, 1, 1],
					behind: true,
				});
				const delivered = target.messages.filter(
					message =>
						(message.role === "user" || message.role === "developer") &&
						JSON.stringify(message.content).includes(automatic),
				);
				expect(delivered).toHaveLength(1);
				expect(delivered[0]).toMatchObject({ attribution: "agent" });
				expect(recordedUserMessages(target.messages, RETAINED)).toBe(1);
				expect(target.getQueuedMessages()).toMatchObject(EMPTY);
			},
		);
	}

	for (const route of [
		"idle custom prompt",
		"queued custom prompt",
		"streaming custom delivery",
		"idle custom delivery",
		"idle extension user message",
		"streaming extension user message",
	]) {
		// Outside input through the extension send API starts a run of its own and releases nothing; through a
		// prompt-family entry it is a person's request. Unflagged and inside input is automatic: the refusal holds it,
		// and the next explicit request carries it once, behind its own item.
		it.each([
			{
				label: "outside agent-written",
				origin: "outside",
				attribution: "agent",
				releases: route.endsWith("custom prompt"),
			},
			{ label: "unflagged user-attributed", origin: undefined, attribution: "user", releases: false },
			{ label: "inside user-attributed", origin: "inside", attribution: "user", releases: false },
		] as const)(
			`uses $label origin rather than attribution for ${route}`,
			async ({ origin, attribution, releases }) => {
				const automatic = `new input through ${route}`;
				const wake = hold();
				const streaming = route.startsWith("streaming");
				const { session: target, mock } = createTestSession({
					responses: [{ content: ["seeded"] }, ...(streaming ? [wake.response] : [])],
					mock: { handler: { content: ["answered"] } },
					agent: { convertToLlm },
				});
				await target.prompt("seed");
				refuseFirstPreparation(target.agent, new RangeError("old drain refused"));
				await target.steer(RETAINED, undefined, PERSON);
				await target.waitForIdle();
				const message = { customType: "origin-seam-control", content: automatic, display: true, attribution };
				let waking: Promise<boolean> | undefined;
				try {
					if (streaming) {
						({ inFlight: waking } = await holdUnrelatedWake(target, wake));
					}
					if (route === "idle custom prompt") {
						await target.promptCustomMessage(message, { origin });
					} else if (route === "queued custom prompt") {
						await target.promptCustomMessage(message, { origin, queueOnly: true, streamingBehavior: "steer" });
					} else if (route === "idle extension user message" || route === "streaming extension user message") {
						await target.sendUserMessage(automatic, { origin, attribution });
					} else {
						await target.sendCustomMessage(message, { origin, triggerTurn: true, deliverAs: "steer" });
					}
					wake.release();
					await waking;
					await target.waitForIdle();

					const held = origin !== "outside";
					expect(mock.calls.some(call => JSON.stringify(call.context.messages).includes(automatic))).toBe(!held);
					expect(recordedUserMessages(target.messages, RETAINED)).toBe(releases ? 1 : 0);
					expect(target.agent.hasQueuedMessages()).toBe(!releases);
					await target.followUp(EXPLICIT, undefined, PERSON);
					await target.waitForIdle();
					if (held) {
						expect(carriedBehind(mock.calls.at(-1), EXPLICIT, [RETAINED, automatic])).toEqual({
							counts: [1, 1, 1],
							behind: true,
						});
					}
					const delivered = target.messages.filter(
						message => "content" in message && JSON.stringify(message.content).includes(automatic),
					);
					expect(delivered).toHaveLength(1);
					expect(delivered[0]).toMatchObject({ attribution });
					expect(recordedUserMessages(target.messages, RETAINED)).toBe(1);
					expect(target.getQueuedMessages()).toMatchObject(EMPTY);
				} finally {
					wake.release();
					await waking;
				}
			},
		);
	}

	it("moves a refused follow-up to steering without treating promotion as a new request", async () => {
		const { session: target } = createTestSession({ mock: { handler: { content: ["answered"] } } });
		await target.prompt("seed");
		refuseFirstPreparation(target.agent, new RangeError("old drain refused"));
		await target.followUp(RETAINED, undefined, PERSON);
		await target.waitForIdle();
		expect(target.promoteQueuedMessage(RETAINED)).toBe(true);
		await target.waitForIdle();

		expect(recordedUserMessages(target.messages, RETAINED)).toBe(0);
		expect(target.getQueuedMessages()).toMatchObject({ steering: [RETAINED], followUp: [] });
		await target.followUp(EXPLICIT, undefined, PERSON);
		await target.waitForIdle();
		expect(recordedUserMessages(target.messages, RETAINED)).toBe(1);
		expect(target.getQueuedMessages()).toMatchObject(EMPTY);
	});

	it("keeps a usage-held cohort queued through the no-preparation frame-rescue continuation until explicit input", async () => {
		const { session: target, mock } = createTestSession({
			mock: { handler: { content: ["answered"] } },
			settings: {
				"retry.usageAwareFallback": true,
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.autoContinue": false,
				"compaction.methodOrder": ["soft"],
				"compaction.idleMethodOrder": ["soft"],
			},
		});
		await target.prompt("seed");
		const refusal = new RangeError("usage denied before Agent owns a run");
		vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockImplementationOnce(
			async (_signal, _confirmer, onDenial) => {
				onDenial?.(refusal);
				throw refusal;
			},
		);
		await target.followUp(RETAINED, undefined, PERSON);
		await target.waitForIdle();
		// This cohort belongs to the session's preflight hold, not Agent's withheld set.
		expect(target.agent.hasDeliverableQueuedMessages()).toBe(true);
		expect(recordedUserMessages(target.messages, RETAINED)).toBe(0);
		const ends: boolean[] = [];
		target.subscribe(event => {
			if (event.type === "auto_compaction_end") ends.push(event.skipped === true);
		});

		await target.runIdleCompaction();
		await target.waitForIdle();

		// Idle compaction is automatic side work: the hold keeps it from starting at all.
		expect(ends).toEqual([]);
		expect(mock.calls).toHaveLength(1);
		expect(recordedUserMessages(target.messages, RETAINED)).toBe(0);
		expect(target.getQueuedMessages()).toMatchObject({ followUp: [RETAINED] });
		await target.followUp(EXPLICIT, undefined, PERSON);
		await target.waitForIdle();
		// The usage denial refused the person's own follow-up, which stays the person's request: the next request
		// carries it and the new follow-up once each, in the order they were queued.
		expect(carriedBehind(mock.calls.at(-1), RETAINED, [EXPLICIT])).toEqual({ counts: [1, 1], behind: true });
		expect(recordedUserMessages(target.messages, RETAINED)).toBe(1);
		expect(recordedUserMessages(target.messages, EXPLICIT)).toBe(1);
		expect(target.getQueuedMessages()).toMatchObject(EMPTY);
	});

	const ORDINARY_ERRORS = [
		{ label: "Error", value: new RangeError("newer ordinary usage failure") },
		{ label: "string", value: "newer ordinary usage failure" },
		{ label: "undefined", value: undefined },
	];

	it.each(ORDINARY_ERRORS)(
		"does not let an older successful usage preflight clear a newer $label error hold",
		async ({ value }) => {
			const { session: target, mock } = createTestSession({
				mock: { handler: { content: ["answered"] } },
				agent: { convertToLlm, followUpMode: "all" },
				settings: { "retry.usageAwareFallback": true },
			});
			const preflight = vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockResolvedValue(false);
			await target.prompt("seed");
			const healthy = hold();
			let checks = 0;
			preflight.mockImplementation(async () => {
				if (++checks === 1) await healthy.wait();
				else if (checks === 2) throw value;
				return false;
			});
			await target.followUp(RETAINED, undefined, PERSON);
			try {
				await healthy.reached;
				await target.followUp(EXPLICIT, undefined, PERSON);
				// The scheduled preflight has not claimed Agent. An independent queued preflight
				// installs a newer ordinary-error hold through the session's real error path.
				await expect(target.agent.continue(undefined, { queuedOnly: true })).rejects.toBe(value);
				expect(mock.calls).toHaveLength(1);
				healthy.release();
				await target.waitForIdle();

				expect({
					queued: target.getQueuedMessages().followUp,
					delivered: [
						recordedUserMessages(target.messages, RETAINED),
						recordedUserMessages(target.messages, EXPLICIT),
					],
				}).toEqual({ queued: [RETAINED, EXPLICIT], delivered: [0, 0] });

				await target.followUp("release newer hold", undefined, PERSON);
				await target.waitForIdle();
				expect([
					recordedUserMessages(target.messages, RETAINED),
					recordedUserMessages(target.messages, EXPLICIT),
					recordedUserMessages(target.messages, "release newer hold"),
				]).toEqual([1, 1, 1]);
				expect(target.getQueuedMessages()).toMatchObject(EMPTY);
			} finally {
				healthy.release();
			}
		},
	);

	it.each(ORDINARY_ERRORS)(
		"does not invent a queue hold for an ordinary before-model $label error while an older preflight waits",
		async ({ value }) => {
			const { session: target } = createTestSession({
				mock: { handler: { content: ["answered"] } },
				agent: { convertToLlm, followUpMode: "all" },
				settings: { "retry.usageAwareFallback": true },
			});
			const preflight = vi.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback").mockResolvedValue(false);
			await target.prompt("seed");
			const healthy = hold();
			let checks = 0;
			preflight.mockImplementation(async () => {
				if (++checks === 1) await healthy.wait();
				else if (checks === 2) throw value;
				return false;
			});
			await target.followUp(RETAINED, undefined, PERSON);
			try {
				await healthy.reached;
				await target.followUp(EXPLICIT, undefined, PERSON);
				// An ordinary before-model error writes no queued hold: queued input remains deliverable.
				await target.agent.prompt("independent request");
				healthy.release();
				await target.waitForIdle();

				expect(checks).toBeGreaterThanOrEqual(2);
				expect([
					recordedUserMessages(target.messages, RETAINED),
					recordedUserMessages(target.messages, EXPLICIT),
				]).toEqual([1, 1]);
				expect(target.getQueuedMessages()).toMatchObject(EMPTY);
				await target.followUp("later explicit request", undefined, PERSON);
				await target.waitForIdle();
				expect([
					recordedUserMessages(target.messages, RETAINED),
					recordedUserMessages(target.messages, EXPLICIT),
					recordedUserMessages(target.messages, "later explicit request"),
				]).toEqual([1, 1, 1]);
			} finally {
				healthy.release();
			}
		},
	);
});

describe("AgentSession closure input release boundaries", () => {
	afterEach(() => vi.restoreAllMocks());

	const retained = "closure retained input";

	it("releases refused input once when resume interrupts a streaming turn with queued input", async () => {
		const wake = hold();
		const { session: target } = createTestSession({
			responses: [{ content: ["seeded"] }, wake.response],
			mock: { handler: { content: ["answered"] } },
		});
		await target.prompt("seed");
		refuseFirstPreparation(target.agent, new RangeError("preparation refused"));
		await target.followUp(retained, undefined, PERSON);
		await target.waitForIdle();
		const waking = target.sendCustomMessage(
			{ customType: "closure-wake", content: "unrelated wake", display: false },
			{ triggerTurn: true, origin: "outside" },
		);
		try {
			await wake.reached;
			const continuing = target.resume();
			wake.release();
			await continuing;
			await waking;
			await target.waitForIdle();

			expect(recordedUserMessages(target.messages, retained)).toBe(1);
			expect(target.getQueuedMessages()).toMatchObject({ followUp: [] });
			await target.prompt("later person prompt");
			await target.waitForIdle();
			expect(recordedUserMessages(target.messages, retained)).toBe(1);
		} finally {
			wake.release();
			await waking;
		}
	});

	// Through a prompt-family entry outside input is a person's request, so its aside releases; through the extension
	// send API it starts its own delivery and releases nothing. Inside and unflagged input is automatic: the refusal
	// holds the aside, and the next explicit request carries it once, behind its own item.
	for (const route of ["prompt", "custom prompt", "extension user send"] as const) {
		it.each([
			{ label: "outside", origin: "outside", releases: route !== "extension user send" },
			{ label: "inside", origin: "inside", releases: false },
			{ label: "unflagged", origin: undefined, releases: false },
		] as const)(
			`uses $label origin for a streaming ${route} aside without granting other inputs authority`,
			async row => {
				const wake = hold();
				const { session: target, mock } = createTestSession({
					responses: [{ content: ["seeded"] }, wake.response],
					mock: { handler: { content: ["answered"] } },
					agent: { convertToLlm },
				});
				await target.prompt("seed");
				refuseFirstPreparation(target.agent, new RangeError("preparation refused"));
				await target.followUp(retained, undefined, PERSON);
				await target.waitForIdle();
				const waking = target.sendCustomMessage(
					{ customType: "closure-wake", content: "unrelated wake", display: false },
					{ triggerTurn: true, origin: "outside" },
				);
				const aside = "closure noninterrupting instruction";
				try {
					await wake.reached;
					if (route === "prompt") {
						await target.prompt(aside, { origin: row.origin, streamingBehavior: "aside" });
					} else if (route === "custom prompt") {
						await target.promptCustomMessage(
							{ customType: "closure-aside", content: aside, display: true },
							{ origin: row.origin, streamingBehavior: "aside" },
						);
					} else {
						await target.sendUserMessage(aside, { origin: row.origin, deliverAs: "aside" });
					}
					wake.release();
					await waking;
					await target.waitForIdle();

					const held = row.origin !== "outside";
					expect(recordedUserMessages(target.messages, retained)).toBe(row.releases ? 1 : 0);
					expect(
						countRequestsCarrying(
							mock.calls.map(call => call.context),
							aside,
						) > 0,
					).toBe(!held);
					if (!held)
						expect(target.getQueuedMessages()).toMatchObject({ followUp: row.releases ? [] : [retained] });
					await target.prompt("later outside release", { origin: "outside" });
					await target.waitForIdle();
					if (held) {
						expect(carriedBehind(mock.calls.at(-1), "later outside release", [retained, aside])).toEqual({
							counts: [1, 1, 1],
							behind: true,
						});
					}
					expect(recordedUserMessages(target.messages, retained)).toBe(1);
				} finally {
					wake.release();
					await waking;
				}
			},
		);
	}

	// Failure mode: aside delivery takes away a person's prompt's release when the prompt runs idle, where it starts an
	// ordinary turn, so the person's prompt no longer delivers the input a refusal withheld.
	it("keeps the release for a person's idle prompt that names aside delivery", async () => {
		const { session: target, mock } = createTestSession({
			mock: { handler: { content: ["answered"] } },
			agent: { convertToLlm },
		});
		await target.prompt("seed");
		refuseFirstPreparation(target.agent, new RangeError("preparation refused"));
		await target.followUp(retained, undefined, PERSON);
		await target.waitForIdle();
		const request = "closure idle aside request";
		await target.prompt(request, { ...PERSON, streamingBehavior: "aside" });
		await target.waitForIdle();

		expect(
			countRequestsCarrying(
				mock.calls.map(call => call.context),
				request,
			),
		).toBeGreaterThan(0);
		expect(recordedUserMessages(target.messages, retained)).toBe(1);
		expect(target.getQueuedMessages()).toMatchObject({ followUp: [] });
	});

	it.each([
		{ label: "inside ordinary", custom: false, origin: "inside", releases: false },
		{ label: "person", custom: false, origin: "outside", releases: true },
		{ label: "inside custom", custom: true, origin: "inside", releases: false },
		{ label: "unflagged custom", custom: true, origin: undefined, releases: false },
		{ label: "outside custom", custom: true, origin: "outside", releases: true },
	] as const)("uses the $label leading prompt's authority for its follow-up batch", async row => {
		const { session: target, mock } = createTestSession({
			mock: { handler: { content: ["answered"] } },
			agent: { convertToLlm },
		});
		await target.prompt("seed");
		refuseFirstPreparation(target.agent, new RangeError("preparation refused"));
		await target.followUp(retained, undefined, PERSON);
		await target.waitForIdle();
		const leading = "closure batch leading input";
		const next = "closure batch next input";
		const options = { origin: row.origin, followUps: [next] };
		if (row.custom) {
			await target.promptCustomMessage({ customType: "closure-batch", content: leading, display: true }, options);
		} else {
			await target.prompt(leading, options);
		}
		await target.waitForIdle();

		// An inside or unflagged leading prompt is automatic: the refusal holds it and its follow-up batch, and the next
		// explicit request carries them once, behind its own item.
		const held = row.origin !== "outside";
		expect(recordedUserMessages(target.messages, retained)).toBe(row.releases ? 1 : 0);
		expect(
			countRequestsCarrying(
				mock.calls.map(call => call.context),
				leading,
			) > 0,
		).toBe(!held);
		expect(recordedUserMessages(target.messages, next)).toBe(held ? 0 : 1);
		await target.prompt("later outside release", { origin: "outside" });
		await target.waitForIdle();
		if (held) {
			expect(carriedBehind(mock.calls.at(-1), "later outside release", [retained, leading, next])).toEqual({
				counts: [1, 1, 1, 1],
				behind: true,
			});
		}
		expect(recordedUserMessages(target.messages, retained)).toBe(1);
		expect(recordedUserMessages(target.messages, next)).toBe(1);
	});
});

// Failure mode: a scheduled drain skips its failed outcome's hold, so a low-level queue update automatically resends it.
it.each(refusalDisplayRows())(
	"holds a failed queued drain across queue updates after a %s error-listener failure",
	async (_label, failure) => {
		let fail = true;
		const { session, mock } = await createExtensionSession(
			pi => {
				pi.on("before_agent_start", () => {
					if (fail) {
						fail = false;
						throw new Error("queued preparation failed");
					}
				});
			},
			{ mock: { handler: { content: ["done"] } }, config: { agentId: "Main" } },
		);
		const unsubscribe = session.extensionRunner!.onError(event => {
			if (event.event === "before_agent_start") throw failure;
		});
		const retained = "FAILED-QUEUED-DRAIN";
		try {
			await session.followUp(retained);
			await session.waitForIdle();
			session.agent.followUp({
				role: "user",
				content: "low-level queue update, not a new session request",
				timestamp: Date.now(),
			});
			await session.waitForIdle();
			expect(mock.calls.some(call => JSON.stringify(call.context.messages).includes(retained))).toBe(false);
			expect(session.getQueuedMessages().followUp).toContain(retained);
			await session.prompt("explicit retry", { origin: "outside" });
			expect(recordedUserMessages(session.messages, retained)).toBe(1);
		} finally {
			unsubscribe();
		}
	},
);
