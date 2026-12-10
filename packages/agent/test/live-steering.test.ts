import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { agentLoop } from "@oh-my-pi/pi-agent-core/agent-loop";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	AgentToolContext,
	StreamFn,
} from "@oh-my-pi/pi-agent-core/types";
import type { LiveSteerClaim, LiveSteering, Message, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createUserMessage } from "./helpers";

/** Marks user text so tests can see the provider received the converted view. */
function convertToLlm(messages: AgentMessage[]): Message[] {
	const out: Message[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			out.push({ ...message, content: `<user>${message.content}</user>` });
		} else if (message.role === "assistant" || message.role === "toolResult") {
			out.push(message);
		} else if (message.role === "custom") {
			out.push({ role: "developer", content: String(message.content), timestamp: message.timestamp });
		}
	}
	return out;
}

/** Text of a provider message; tool results and tool-call-only turns read as "". */
function textOf(message: Message): string {
	if (message.role === "toolResult") return "";
	if (typeof message.content === "string") return message.content;
	return message.content.map(block => (block.type === "text" ? block.text : "")).join("");
}

interface SteeredRunOptions {
	/** Steering already queued when the first provider call opens. */
	initialQueue?: AgentMessage[];
	/** First response; later ones are plain text. */
	first?: MockResponse;
	tools?: AgentTool[];
	getToolContext?: AgentLoopConfig["getToolContext"];
}

/**
 * Runs a three-response conversation whose first provider call runs `steer`
 * against the live-steering source it was offered; returns the text of every
 * provider call's context.
 */
async function runSteered(
	steer: (live: LiveSteering, queue: AgentMessage[]) => Promise<void>,
	setup: SteeredRunOptions = {},
): Promise<{ contexts: string[][]; transcript: AgentMessage[]; events: AgentEvent[] }> {
	const queue: AgentMessage[] = [];
	const mock = createMockModel({
		responses: [setup.first ?? { content: ["first"] }, { content: ["second"] }, { content: ["third"] }],
	});
	const contexts: string[][] = [];
	const streamFn: StreamFn = async (model, context, options) => {
		contexts.push(context.messages.map(textOf));
		if (contexts.length === 1) {
			if (!options?.liveSteering) throw new Error("live steering was not offered");
			queue.push(...(setup.initialQueue ?? []));
			await steer(options.liveSteering, queue);
		}
		return mock.stream(model, context, options);
	};
	const config: AgentLoopConfig = {
		model: mock.model,
		convertToLlm,
		getSteeringMessages: async () => queue.splice(0),
		waitForSteeringMessages: async () => {},
		getToolContext: setup.getToolContext,
	};
	const context: AgentContext = { systemPrompt: [""], messages: [], tools: setup.tools ?? [] };
	const run = agentLoop([createUserMessage("start")], context, config, undefined, streamFn);
	const events: AgentEvent[] = [];
	for await (const event of run) events.push(event);
	return { contexts, transcript: await run.result(), events };
}

/**
 * Starts an `Agent` run whose provider stream stays open until aborted and
 * claims one steer live without settling it, as while `response.steer` awaits
 * its acknowledgement; resolves once claimed.
 */
async function startLiveSteeredRun(): Promise<{ agent: Agent; steer: AgentMessage; running: Promise<void> }> {
	const claimed = Promise.withResolvers<void>();
	const agent = new Agent({
		streamFn: async (_model, _context, options) => {
			const live = options?.liveSteering;
			const signal = options?.signal;
			if (!live || !signal) throw new Error("live steering was not offered");
			const stream = new AssistantMessageEventStream();
			signal.addEventListener("abort", () => stream.fail(new Error("aborted")), { once: true });
			await live.wait(signal);
			if (!(await live.claim(signal))) throw new Error("steer was not claimed");
			claimed.resolve();
			return stream;
		},
	});
	const running = agent.prompt("start");
	const steer = createUserMessage("use tabs");
	agent.steer(steer);
	await claimed.promise;
	return { agent, steer, running };
}

/** Transcript user messages the UI marks as delivered live. */
const liveSteeredTexts = (transcript: AgentMessage[]) =>
	transcript
		.filter(message => message.role === "user" && message.liveSteered)
		.map(message => textOf(message as Message));

describe("agent loop live steering", () => {
	it("records accepted steering right after the steered response and holds later input for the next boundary", async () => {
		let claimedView: string[] | undefined;
		const { contexts, transcript } = await runSteered(async (live, queue) => {
			queue.push(createUserMessage("use tabs"));
			const claim = await live.claim(new AbortController().signal);
			claimedView = claim?.messages.map(textOf);
			claim?.accept();
			// Queued after the server took the first steer.
			queue.push(createUserMessage("also lint"));
		});

		// The provider submits the same bytes the transcript later replays.
		expect(claimedView).toEqual(["<user>use tabs</user>"]);
		// The continuation carries only the delivered steering…
		expect(contexts[1]).toEqual(["<user>start</user>", "first", "<user>use tabs</user>"]);
		// …and later input arrives at the following boundary.
		expect(contexts[2]).toEqual([
			"<user>start</user>",
			"first",
			"<user>use tabs</user>",
			"second",
			"<user>also lint</user>",
		]);
		// Only the delivered steer is marked in the transcript.
		expect(liveSteeredTexts(transcript)).toEqual(["use tabs"]);
	});

	it("delivers rejected steering at the next boundary ahead of input queued after it", async () => {
		const { contexts, transcript } = await runSteered(async (live, queue) => {
			queue.push(createUserMessage("use tabs"));
			const claim = await live.claim(new AbortController().signal);
			queue.push(createUserMessage("also lint"));
			claim?.reject();
		});

		expect(contexts[1]).toEqual(["<user>start</user>", "first", "<user>use tabs</user>", "<user>also lint</user>"]);
		expect(contexts).toHaveLength(2);
		expect(liveSteeredTexts(transcript)).toEqual([]);
	});

	it("keeps steering whose provider view is not a user message out of the live response", async () => {
		let claimed = true;
		const card: AgentMessage = {
			role: "custom",
			customType: "note",
			content: "heads up",
			display: true,
			timestamp: Date.now(),
		};
		const { contexts } = await runSteered(
			async live => {
				claimed = (await live.claim(new AbortController().signal)) !== undefined;
			},
			{ initialQueue: [card] },
		);

		expect(claimed).toBe(false);
		expect(contexts[1]).toEqual(["<user>start</user>", "first", "heads up"]);
	});

	it("soft-interrupts the tool batch of the response that took live steering", async () => {
		// The steer left the queue, so the batch's queue peek never sees it; the
		// loop must still signal foreground tools (bash auto-backgrounds on it).
		const schema = type({});
		let steeringSignal: AbortSignal | undefined;
		let softInterrupted = false;
		const work: AgentTool<typeof schema, Record<string, never>> = {
			name: "work",
			label: "Work",
			description: "Foreground work that yields to steering",
			parameters: schema,
			async execute() {
				// The steer is pending before the batch starts, so the signal is
				// already up when the tool runs.
				softInterrupted = steeringSignal?.aborted === true;
				return { content: [{ type: "text", text: "worked" }], details: {} };
			},
		};
		const { contexts, transcript } = await runSteered(
			async (live, queue) => {
				queue.push(createUserMessage("use tabs"));
				(await live.claim(new AbortController().signal))?.accept();
			},
			{
				first: { content: [{ type: "toolCall", id: "call-1", name: "work", arguments: {} }] },
				tools: [work],
				getToolContext: toolCall => {
					steeringSignal = toolCall?.steeringSignal;
					return { toolCall } as AgentToolContext;
				},
			},
		);

		expect(softInterrupted).toBe(true);
		expect(contexts[1]).toEqual(["<user>start</user>", "", "", "<user>use tabs</user>"]);
		expect(liveSteeredTexts(transcript)).toEqual(["use tabs"]);
	});

	it("requeues live steering when its run aborts, even after the queue was replaced", async () => {
		// The steer left the queue for the response (before any ack); queue edits
		// (Alt+Up, Esc's clear) must not lose it, and the empty-submit interrupt redelivers it.
		const { agent, steer, running } = await startLiveSteeredRun();
		expect(agent.peekSteeringQueue()).toEqual([]);
		expect(agent.peekLiveSteeredMessages()).toEqual([steer]);

		agent.replaceQueues([], []);
		agent.abort();
		await running;

		expect(agent.peekLiveSteeredMessages()).toEqual([]);
		expect(agent.peekSteeringQueue()).toEqual([steer]);
	});

	it("drops withdrawn live steering from the aborted run", async () => {
		// Esc hands the steer back to the editor: the abort must neither requeue nor record it.
		const { agent, steer, running } = await startLiveSteeredRun();

		expect(agent.withdrawUndeliveredQueuedMessages()).toEqual({ steering: [steer], followUp: [] });
		agent.abort();
		await running;

		expect(agent.peekSteeringQueue()).toEqual([]);
		expect(agent.peekUndeliveredQueuedMessages()).toEqual([]);
		expect(agent.state.messages).not.toContain(steer);
	});

	it("drops the prepared context of withdrawn live steering carried into the next turn", async () => {
		// The steer was taken live by a response that ended normally, so the next turn carries it
		// with its prepared context; Esc before that turn's model call must withdraw both.
		const mock = createMockModel({ responses: [{ content: ["first"] }, { content: ["second"] }] });
		let calls = 0;
		const agent = new Agent({
			initialState: { model: mock.model },
			streamFn: async (model, context, options) => {
				if (++calls === 1) {
					const live = options?.liveSteering;
					const signal = options?.signal;
					if (!live || !signal) throw new Error("live steering was not offered");
					await live.wait(signal);
					(await live.claim(signal))?.accept();
				}
				return mock.stream(model, context, options);
			},
		});
		agent.prepareQueuedMessages = messages => ({
			commit: () => messages.map(message => createUserMessage(`context for ${textOf(message as Message)}`)),
		});
		const held = Promise.withResolvers<void>();
		let beforeCalls = 0;
		agent.addBeforeModelCall(async (_context, signal) => {
			if (++beforeCalls !== 2) return;
			held.resolve();
			const aborted = Promise.withResolvers<void>();
			signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			await aborted.promise;
		});
		const ended: AgentMessage[][] = [];
		const started: AgentMessage[] = [];
		agent.subscribe(event => {
			if (event.type === "agent_end") ended.push(event.messages);
			if (event.type === "message_start") started.push(event.message);
		});
		const running = agent.prompt("start");
		const steer = createUserMessage("use tabs");
		agent.steer(steer);
		await held.promise;

		expect(agent.withdrawUndeliveredQueuedMessages()).toEqual({ steering: [steer], followUp: [] });
		agent.abort();
		await running;

		const userTexts = (messages: AgentMessage[]) =>
			messages.filter(m => m.role === "user").map(m => textOf(m as Message));
		expect(userTexts(agent.state.messages)).toEqual(["start"]);
		expect(userTexts(started)).toEqual(["start"]);
		expect(ended.flatMap(userTexts)).toEqual(["start"]);
		expect(agent.peekSteeringQueue()).toEqual([]);
	});
});

describe("live steering a refused request touched", () => {
	/** Each value a request's admission can refuse with, and the error text the refused run ends with. */
	const REFUSALS: [string, unknown, string][] = [
		["an Error", new RangeError("publication withdrawn"), "publication withdrawn"],
		["a string", "publication withdrawn", "publication withdrawn"],
		["undefined", undefined, "undefined"],
	];

	type FirstCall = (live: LiveSteering, signal: AbortSignal, options: SimpleStreamOptions) => Promise<MockResponse>;

	/**
	 * An `Agent` whose first provider call runs `first` with live steering offered; later calls answer. The call's
	 * `onDispatchRefusal` is its request's record, as a request root tells it. `opened` resolves once the first call
	 * runs, so steering queued after it reaches that response, not the run's first request.
	 */
	function steeredAgent(first: FirstCall) {
		const opened = Promise.withResolvers<void>();
		const mock = createMockModel({
			responses: [
				(_context, options) => {
					const live = options?.liveSteering;
					const signal = options?.signal;
					if (!options || !live || !signal) throw new Error("live steering was not offered");
					opened.resolve();
					return first(live, signal, options);
				},
			],
			handler: { content: ["answered"] },
		});
		const agent = new Agent({ initialState: { model: mock.model }, convertToLlm, streamFn: mock.stream });
		const running = agent.prompt("start");
		return { agent, mock, running, opened: opened.promise };
	}

	/** Asserts the run ended refused, once, with `errorMessage`, keeping `steer` queued with no automatic drain of it. */
	async function expectWithheld(agent: Agent, mock: MockModel, steer: AgentMessage, errorMessage: string) {
		const refused = agent.state.messages.filter(
			message => message.role === "assistant" && message.errorDispatchRefused === true,
		);
		expect(refused).toHaveLength(1);
		expect(refused[0]).toMatchObject({ stopReason: "error", errorMessage });
		expect(agent.peekSteeringQueue()).toEqual([steer]);
		// The queue drain is automatic: it leaves the refused request's input queued.
		await agent.continue(undefined, { queuedOnly: true });
		expect(mock.calls).toHaveLength(1);
		expect(agent.peekSteeringQueue()).toEqual([steer]);
	}

	/** A later explicit request takes the retained `steer`: the provider receives it once, and the transcript records it once. */
	async function expectTakenOnce(agent: Agent, mock: MockModel, steer: AgentMessage, calls = 2) {
		agent.releaseWithheldQueuedMessages();
		await agent.prompt("next");
		expect(mock.calls).toHaveLength(calls);
		const sent = mock.calls.at(-1)!.context.messages.map(textOf);
		expect(sent.filter(text => text === `<user>${textOf(steer as Message)}</user>`)).toHaveLength(1);
		expect(agent.state.messages.filter(message => message === steer)).toHaveLength(1);
		expect(agent.peekSteeringQueue()).toEqual([]);
	}

	/** The steer frame's admission refuses after the claim: the provider hands the claim back and fails with the value. */
	const refuseAfterClaim =
		(refusal: unknown): FirstCall =>
		async (live, signal, options) => {
			await live.wait(signal);
			const claim = await live.claim(signal);
			if (!claim) throw new Error("steer was not claimed");
			options.onDispatchRefusal?.(refusal);
			claim.reject();
			throw refusal;
		};

	/** The request's admission refuses before the provider claims the waiting steer, which stays with the caller. */
	const refuseBeforeClaim =
		(refusal: unknown): FirstCall =>
		async (live, signal, options) => {
			await live.wait(signal);
			options.onDispatchRefusal?.(refusal);
			throw refusal;
		};

	// Failure mode: the run restores the steer its refused request touched, and the next automatic queue drain sends
	// it in a new request, though no new input asked for one.
	it.each([
		...REFUSALS.map(
			([label, refusal, text]) =>
				[`after the claim, refused with ${label}`, refuseAfterClaim(refusal), text] as const,
		),
		...REFUSALS.map(
			([label, refusal, text]) =>
				[`before the claim, refused with ${label}`, refuseBeforeClaim(refusal), text] as const,
		),
	])(
		"retains a live steer %s, withheld from automatic drains until a new request takes it",
		async (_, first, text) => {
			const { agent, mock, running, opened } = steeredAgent(first);
			await opened;
			const steer = createUserMessage("use tabs");
			agent.steer(steer);
			await running;

			await expectWithheld(agent, mock, steer, text);
			await expectTakenOnce(agent, mock, steer);
		},
	);

	// Failure mode: a queue drain scheduled while the steer was claimed waits for the run, then drains the steer the
	// run restored after its refusal.
	it("keeps a queue drain scheduled before the refusal from delivering the steer once the run ends", async () => {
		const claimed = Promise.withResolvers<void>();
		const refuse = Promise.withResolvers<void>();
		const refusal = new RangeError("publication withdrawn");
		const { agent, mock, running, opened } = steeredAgent(async (live, signal, options) => {
			await live.wait(signal);
			const claim = await live.claim(signal);
			if (!claim) throw new Error("steer was not claimed");
			claimed.resolve();
			await refuse.promise;
			options.onDispatchRefusal?.(refusal);
			claim.reject();
			throw refusal;
		});
		await opened;
		const steer = createUserMessage("use tabs");
		agent.steer(steer);
		await claimed.promise;
		const drain = agent.waitForIdle().then(() => agent.continue(undefined, { queuedOnly: true }));
		refuse.resolve();
		await running;
		await drain;

		expect(mock.calls).toHaveLength(1);
		await expectWithheld(agent, mock, steer, "publication withdrawn");
		await expectTakenOnce(agent, mock, steer);
	});

	// Failure mode: the steer's preparation refuses during the live claim, the queue restores it, and the provider's
	// next claim in the same response delivers it once a later preparation admits.
	it.each(REFUSALS)(
		"keeps a live steer whose preparation refused with %s out of the response's later claims",
		async (_, refusal, text) => {
			let preparations = 0;
			let reclaimed: LiveSteerClaim | undefined;
			const { agent, mock, running, opened } = steeredAgent(async (live, signal) => {
				await live.wait(signal);
				if (await live.claim(signal)) throw new Error("a refused preparation was claimed");
				// The provider claims again after an empty claim, as the Codex pump does after its back-off.
				reclaimed = await live.claim(signal);
				reclaimed?.accept();
				return { content: ["first"] };
			});
			agent.prepareQueuedMessages = async (_messages, _signal, _queue, onRefusal) => {
				if (++preparations > 1) return undefined;
				onRefusal?.(refusal);
				throw refusal;
			};
			await opened;
			const steer = createUserMessage("use tabs");
			agent.steer(steer);
			await running;

			expect(reclaimed).toBeUndefined();
			await expectWithheld(agent, mock, steer, text);
			await expectTakenOnce(agent, mock, steer);
		},
	);

	// Failure mode: a provider that still completes the response after its steer frame's admission refused leaves the
	// steer deferred, and the next model call of the refused request delivers it.
	it("records the steer the response accepted and keeps the one its admission refused out of the next model call", async () => {
		const refusal = new RangeError("publication withdrawn");
		const { agent, mock, running, opened } = steeredAgent(async (live, signal, options) => {
			await live.wait(signal);
			(await live.claim(signal))?.accept();
			const refused = await live.claim(signal);
			if (!refused) throw new Error("second steer was not claimed");
			options.onDispatchRefusal?.(refusal);
			refused.reject();
			return { content: ["first"] };
		});
		await opened;
		const accepted = createUserMessage("use tabs");
		const refused = createUserMessage("also lint");
		agent.steer(accepted);
		agent.steer(refused);
		await running;

		expect(mock.calls).toHaveLength(1);
		expect(agent.state.messages).toContain(accepted);
		expect(agent.state.messages).not.toContain(refused);
		await expectWithheld(agent, mock, refused, "publication withdrawn");
		await expectTakenOnce(agent, mock, refused);
	});

	// Failure mode: the drain that delivers new input sends the refused request's retained steer with it.
	it("gives new input its own request without the steer a refused request retains", async () => {
		const { agent, mock, running, opened } = steeredAgent(refuseAfterClaim(new RangeError("publication withdrawn")));
		await opened;
		const steer = createUserMessage("use tabs");
		agent.steer(steer);
		await running;

		agent.followUp(createUserMessage("unrelated"));
		await agent.continue(undefined, { queuedOnly: true });
		expect(mock.calls).toHaveLength(2);
		const sent = mock.calls[1].context.messages.map(textOf);
		expect(sent).toContain("<user>unrelated</user>");
		expect(sent).not.toContain("<user>use tabs</user>");
		expect(agent.peekSteeringQueue()).toEqual([steer]);
		await expectTakenOnce(agent, mock, steer, 3);
	});

	it("ends a run cancelled before its steer's admission refuses as cancelled, its steer still drained", async () => {
		const claimed = Promise.withResolvers<void>();
		const { agent, mock, running, opened } = steeredAgent(async (live, signal, options) => {
			await live.wait(signal);
			const claim = await live.claim(signal);
			if (!claim) throw new Error("steer was not claimed");
			claimed.resolve();
			const cancelled = Promise.withResolvers<void>();
			signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
			await cancelled.promise;
			const refusal = new RangeError("publication withdrawn");
			options.onDispatchRefusal?.(refusal);
			claim.reject();
			throw refusal;
		});
		await opened;
		const steer = createUserMessage("use tabs");
		agent.steer(steer);
		await claimed.promise;
		agent.abort();
		await running;

		expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
		expect(agent.state.messages.some(message => message.role === "assistant" && message.errorDispatchRefused)).toBe(
			false,
		);
		expect(agent.peekSteeringQueue()).toEqual([steer]);
		await agent.continue(undefined, { queuedOnly: true });
		expect(mock.calls).toHaveLength(2);
		expect(agent.state.messages.filter(message => message === steer)).toHaveLength(1);
	});

	it("still drains a steer whose response failed without a refusal", async () => {
		const { agent, mock, running, opened } = steeredAgent(async (live, signal) => {
			await live.wait(signal);
			(await live.claim(signal))?.reject();
			throw new Error("Codex error event: The experimental native turn lane cannot accept stateful messages.");
		});
		await opened;
		const steer = createUserMessage("use tabs");
		agent.steer(steer);
		await running;

		expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
		expect(agent.state.messages.at(-1)).not.toHaveProperty("errorDispatchRefused");
		await agent.continue(undefined, { queuedOnly: true });
		expect(mock.calls).toHaveLength(2);
		expect(agent.state.messages.filter(message => message === steer)).toHaveLength(1);
		expect(agent.peekSteeringQueue()).toEqual([]);
	});
});
