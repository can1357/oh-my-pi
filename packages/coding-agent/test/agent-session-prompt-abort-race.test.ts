/**
 * abort() can land while prompt() still normalizes images, before PromptOptions.onPromptAdmitted fires: the
 * prompt must be dropped (handed to setPromptDropped) instead of starting a turn or entering a queue afterward.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type { MockHandler, MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { createExtensionSession, createTestSession, disposeTestSessions, onDispose } from "./helpers/t-agent-session-7";

// Normalization is always held by a spy, so the payload is never decoded.
const IMAGE: ImageContent = { type: "image", mimeType: "image/png", data: "AAAA" };
const interrupt = { reason: USER_INTERRUPT_LABEL };

afterEach(async () => {
	vi.restoreAllMocks();
	await disposeTestSessions();
});

/** `handled()` counts invoked responses; a call past the script fails without counting. */
function create(responses: MockHandler[]) {
	let handled = 0;
	const counted = responses.map((response): MockHandler => (context, options) => {
		handled++;
		return typeof response === "function" ? response(context, options) : response;
	});
	const harness = createTestSession({ responses: counted, settings: { "todo.enabled": false } });
	const dropped: string[] = [];
	harness.session.setPromptDropped(prompt => dropped.push(prompt.text));
	return { ...harness, dropped, handled: () => handled };
}

/** A gate: `wait()` (or the mock response `respond`) resolves `reached`, then blocks until `release()` or dispose. */
function hold() {
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	onDispose(() => gate.resolve());
	const wait = () => {
		reached.resolve();
		return gate.promise;
	};
	const respond = async (): Promise<MockResponse> => {
		await wait();
		return { content: ["first turn"] };
	};
	return { reached: reached.promise, release: () => gate.resolve(), wait, respond };
}

/** Holds image normalization for image-bearing calls until released. */
function holdImageNormalization() {
	const gate = hold();
	vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
		if (images?.length) await gate.wait();
		return images;
	});
	return gate;
}

/** Nothing stayed queued to ride a post-abort drain, and only the first response ran. */
function expectNoStrandedInput(session: AgentSession, handled: number) {
	expect(session.getQueuedMessages()).toMatchObject({ steering: [], followUp: [] });
	expect(handled).toBe(1);
}

describe("AgentSession prompt admission racing abort", () => {
	it.each([false, true])("drops a prompt (streaming: %p) when abort lands mid-normalization", async streaming => {
		const turn = hold();
		const { session, dropped, handled } = create([turn.respond, { content: ["should not run"] }]);
		const normalization = holdImageNormalization();
		const running = streaming ? session.prompt("start") : undefined;
		if (streaming) await turn.reached;

		let admitted = false;
		const racing = session.prompt("racing", {
			images: [IMAGE],
			streamingBehavior: "followUp",
			onPromptAdmitted: () => {
				admitted = true;
			},
		});
		await normalization.reached;
		const aborting = session.abort(interrupt);
		turn.release();
		await aborting;
		normalization.release();

		expect(await racing).toBe(true);
		await running;
		await session.waitForIdle();
		expect({ admitted, dropped }).toEqual({ admitted: false, dropped: ["racing"] });
		expect(session.getQueuedMessages()).toEqual({ steering: [], followUp: [], liveSteered: 0 });
		expect(handled()).toBe(streaming ? 1 : 0);
	});

	it("keeps pending input and a still-normalizing image steer out of a new branch", async () => {
		const { session, mock } = create([{ content: ["original answer"] }, { content: ["replacement answer"] }]);
		await session.prompt("original");
		const [{ entryId }] = session.getUserMessagesForBranching();
		const normalization = holdImageNormalization();
		await session.withQueueDrainPaused(async () => {
			await session.followUp("abandoned follow-up");
			const steer = session.steer("abandoned image", [IMAGE]);
			await normalization.reached;
			try {
				expect((await session.branch(entryId)).cancelled).toBe(false);
			} finally {
				normalization.release();
			}
			await steer;
		});
		await session.prompt("replacement");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(2);
		expect(JSON.stringify(mock.calls[1]!.context.messages)).not.toMatch(/abandoned|original/);
	});

	it("keeps the next prompt busy when an interrupted setup unwinds late", async () => {
		const { session, modelRegistry } = create([{ content: ["done"] }]);
		const setups = [hold(), hold()];
		const getApiKey = modelRegistry.getApiKey.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getApiKey").mockImplementation(async (...args) => {
			await setups.shift()?.wait();
			return getApiKey(...args);
		});
		const [first, second] = setups;

		const firstPrompt = session.prompt("first");
		await first.reached;
		await session.abort();
		const secondPrompt = session.prompt("second");
		await second.reached;
		expect(session.isStreaming).toBe(true);

		first.release();
		await firstPrompt;
		expect(session.isStreaming).toBe(true);
		second.release();
		await secondPrompt;
		expect(session.isStreaming).toBe(false);
	});

	it("settles a turn begun while abort() was finishing, running a steer queued as it ends", async () => {
		const turn = hold();
		const { session } = create([turn.respond, { content: ["steered"] }]);
		// Hold abort() at its last await, after the turn it interrupts is idle but before it resets the bracket.
		const abortEnd = hold();
		const onTaskAborted = session.goalRuntime.onTaskAborted.bind(session.goalRuntime);
		session.goalRuntime.onTaskAborted = async (...args) => {
			await onTaskAborted(...args);
			await abortEnd.wait();
		};
		// A steer that lands as the turn ends, after the agent loop's last look at its queue.
		const steered = Promise.withResolvers<void>();
		let agentEnds = 0;
		session.subscribe(event => {
			if (event.type !== "agent_end") return;
			if (++agentEnds > 1) return steered.resolve();
			session.agent.steer({ role: "user", content: "tail steer", attribution: "user", timestamp: Date.now() });
		});

		const aborting = session.abort();
		await abortEnd.reached;
		const running = session.prompt("go");
		await turn.reached;
		abortEnd.release();
		await aborting;
		turn.release();
		await running;

		await steered.promise;
		expect({ agentEnds, queued: session.agent.hasQueuedMessages() }).toEqual({ agentEnds: 2, queued: false });
	});

	it("joinActiveTurn refuses steers racing abort, including an image steer whose normalization outlives it", async () => {
		const turn = hold();
		const { session, handled } = create([turn.respond]);
		const running = session.prompt("start");
		await turn.reached;
		expect(await session.joinActiveTurn("steer the live run")).toBe(true);
		const normalization = holdImageNormalization();
		const imageSteer = session.joinActiveTurn("steer with an image", [IMAGE]);
		await normalization.reached;

		// `#abortInProgress` is set synchronously at abort() entry: a steer admitted behind it would ride the
		// post-abort drain, and the post-preprocessing recheck must use it too (`isStreaming` still reads true).
		const aborting = session.abort(interrupt);
		expect(await session.joinActiveTurn("steer during abort")).toBe(false);
		normalization.release();
		expect(await imageSteer).toBe(false);
		turn.release();
		await aborting;
		await running;
		await session.waitForIdle();
		// The user interrupt withdraws the earlier queued steer; the refused ones never reached a queue.
		expectNoStrandedInput(session, handled());
	});

	it("joinActiveTurn parks during a prompt's pre-dispatch window and injects into that turn", async () => {
		const normalization = holdImageNormalization();
		const turn = hold();
		const { session, handled } = create([turn.respond]);

		// The client claim is reserved while the prompt dispatches: the steer parks until its run goes live.
		const dispatching = session.prompt("start", { images: [IMAGE] });
		await normalization.reached;
		const steer = session.joinActiveTurn("steer during dispatch");
		// Proving the steer has not settled needs a bounded real wait.
		expect(await Promise.race([steer.then(() => "settled"), Bun.sleep(50).then(() => "parked")])).toBe("parked");

		normalization.release();
		await turn.reached;
		turn.release();
		expect(await steer).toBe(true);
		await dispatching;
		await session.waitForIdle();
		expect(handled()).toBe(1);
		// The steer lands in the run's history after its first response.
		const indexOf = (role: string, text: string) =>
			session.agent.state.messages.findIndex(m => m.role === role && JSON.stringify(m).includes(text));
		expect(indexOf("user", "steer during dispatch")).toBeGreaterThan(indexOf("assistant", "first turn"));
	});

	it("refuses a steer whose owning turn settled while the steer's preprocessing ran", async () => {
		const normalization = holdImageNormalization();
		const [turnA, wake] = [hold(), hold()];
		const { session, handled } = create([turnA.respond, wake.respond]);
		const runningA = session.prompt("start");
		await turnA.reached;
		const steer = session.joinActiveTurn("steer with an image", [IMAGE]);
		await normalization.reached;

		// Turn A settles mid-preprocessing and an agent-initiated turn takes the agent: streaming, not client-owned.
		turnA.release();
		await runningA;
		const waking = session.sendCustomMessage("wake up", { deliverAs: "nextTurn", triggerTurn: true });
		await wake.reached;

		// Client ownership is rechecked after preprocessing: no injecting into a run with no client forwarder.
		normalization.release();
		expect(await steer).toBe(false);
		expect(session.getQueuedMessages().steering).toEqual([]);
		wake.release();
		await waking;
		await session.waitForIdle();
		expect(handled()).toBe(2);
	});

	// deferAgentInitiatedTurns marks the session ACP-owned: no continuation may run without a client-owned prompt.
	// The park-until-live contract is client-independent: without a bridge the steer is refused the same way.
	it.each([
		["under an ACP client", { capabilities: {}, deferAgentInitiatedTurns: true }],
		["without a client", undefined],
	] as const)("refuses a steer whose owning prompt fails in setup, %s", async (_name, bridge) => {
		const { session, modelRegistry, handled } = create([{ content: ["one"] }, { content: ["two"] }]);
		if (bridge) session.setClientBridge(bridge satisfies ClientBridge);
		// The second key lookup holds turn two's setup, then fails it: an in-flight prompt no agent loop owns yet.
		const keyGate = hold();
		let keyCalls = 0;
		vi.spyOn(modelRegistry, "getApiKey").mockImplementation(async () => {
			if (++keyCalls === 1) return "test-key";
			await keyGate.wait();
			return undefined;
		});

		await session.prompt("turn one");
		const failing = session.prompt("turn two");
		void failing.catch(() => undefined);
		await keyGate.reached;

		// The setup failure wakes the parked steer with the run never live: refused, the caller keeps its content.
		const admitted = session.joinActiveTurn("steer the failing turn");
		keyGate.release();
		await expect(failing).rejects.toThrow("No API key found");
		expect(await admitted).toBe(false);
		await session.waitForIdle();
		expectNoStrandedInput(session, handled());
	});

	it("joinActiveTurn hands idle slash commands back instead of failing, and still refuses them mid-run", async () => {
		const turn = hold();
		const { session, mock } = await createExtensionSession(
			pi => pi.registerCommand("queued-cmd", { handler: async () => {} }),
			{ responses: [turn.respond], settings: { "todo.enabled": false } },
		);

		// Idle: handed back unconsumed (`promptRequired`) so the host resubmits it through session/prompt.
		expect(await session.joinActiveTurn("/queued-cmd now")).toBe(false);

		const running = session.prompt("start");
		await turn.reached;
		await expect(session.joinActiveTurn("/queued-cmd now")).rejects.toThrow("cannot be queued");
		turn.release();
		await running;
		await session.waitForIdle();
		expect(mock.calls.length).toBe(1);
	});
});
