import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, agentPauseGate } from "@oh-my-pi/pi-agent-core";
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
import type {
	AssistantMessageEvent,
	LiveSteerClaim,
	LiveSteering,
	Message,
	SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { logger } from "@oh-my-pi/pi-utils";
import { refusalRows } from "../../ai/test/helpers/refusing-admission";
import {
	afterQueuedJobs,
	createAssistantMessage,
	createHarmonyMitigationModel,
	createUserMessage,
	gate,
	refusalDisplayRows,
	refuseFirstPreparation,
	refusedTurns,
} from "./helpers";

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
	transformContext?: AgentLoopConfig["transformContext"];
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
		transformContext: setup.transformContext,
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

	it("keeps a steer the provider claimed live with its aborted run when a withdrawal comes", async () => {
		// The provider holds the steer for the streaming response, so it may have reached the model already: Esc leaves
		// it with the run, which records it like an aborted prompt and neither hands it back nor requeues it.
		const { agent, steer, running } = await startLiveSteeredRun();

		expect(agent.withdrawUndeliveredQueuedMessages()).toEqual({ steering: [], followUp: [] });
		agent.abort();
		await running;

		expect(agent.peekSteeringQueue()).toEqual([]);
		expect(agent.peekUndeliveredQueuedMessages()).toEqual([]);
		expect(agent.state.messages.filter(message => message === steer)).toHaveLength(1);
	});

	it("hands back a steer taken live that the provider never held, and the aborted run drops it", async () => {
		// Its provider view is no user message, so no live frame carried it: Esc may hand it back, and the aborted run
		// neither records nor requeues it.
		const deferred = Promise.withResolvers<void>();
		const agent = new Agent({
			convertToLlm,
			streamFn: async (_model, _context, options) => {
				const live = options?.liveSteering;
				const signal = options?.signal;
				if (!live || !signal) throw new Error("live steering was not offered");
				const stream = new AssistantMessageEventStream();
				signal.addEventListener("abort", () => stream.fail(new Error("aborted")), { once: true });
				await live.wait(signal);
				if (await live.claim(signal)) throw new Error("the card was claimed");
				deferred.resolve();
				return stream;
			},
		});
		const running = agent.prompt("start");
		const card: AgentMessage = {
			role: "custom",
			customType: "note",
			content: "heads up",
			display: true,
			timestamp: Date.now(),
		};
		agent.steer(card);
		await deferred.promise;

		expect(agent.withdrawUndeliveredQueuedMessages()).toEqual({ steering: [card], followUp: [] });
		agent.abort();
		await running;

		expect(agent.peekSteeringQueue()).toEqual([]);
		expect(agent.peekUndeliveredQueuedMessages()).toEqual([]);
		expect(agent.state.messages).not.toContain(card);
	});

	it("records a claimed steer a withdrawal left with its run once when the provider call rejects on the abort", async () => {
		// No aborted response streams: the run ends from its failure path, which records the kept steer the same way.
		const claimed = Promise.withResolvers<void>();
		const agent = new Agent({
			streamFn: async (_model, _context, options) => {
				const live = options?.liveSteering;
				const signal = options?.signal;
				if (!live || !signal) throw new Error("live steering was not offered");
				await live.wait(signal);
				if (!(await live.claim(signal))) throw new Error("steer was not claimed");
				claimed.resolve();
				const aborted = Promise.withResolvers<never>();
				signal.addEventListener("abort", () => aborted.reject(new Error("aborted")), { once: true });
				return aborted.promise;
			},
		});
		const running = agent.prompt("start");
		const steer = createUserMessage("use tabs");
		agent.steer(steer);
		await claimed.promise;

		const withdrawn = agent.withdrawUndeliveredQueuedMessages();
		agent.abort();
		await running;

		expect({
			withdrawn,
			recorded: agent.state.messages.filter(message => message === steer).length,
			queued: [...agent.peekSteeringQueue(), ...agent.peekUndeliveredQueuedMessages()],
		}).toEqual({ withdrawn: { steering: [], followUp: [] }, recorded: 1, queued: [] });
	});

	it("hands nothing over live for a steer a withdrawal took back while its claim converted it", async () => {
		// The withdrawal lands before the claim hands the steer to the provider: the claim offers nothing, and no later
		// request carries the steer.
		const converting = gate();
		const claimed = Promise.withResolvers<LiveSteerClaim | undefined>();
		const mock = createMockModel({ responses: [{ content: ["first"] }, { content: ["second"] }] });
		const contexts: string[][] = [];
		const agent = new Agent({
			initialState: { model: mock.model },
			convertToLlm,
			transformContext: async messages => {
				// Only the live claim converts the steer alone.
				if (messages.length === 1 && textOf(messages[0] as Message) === "use tabs") await converting.wait();
				return messages;
			},
			streamFn: async (model, context, options) => {
				contexts.push(context.messages.map(textOf));
				if (contexts.length === 1) {
					const live = options?.liveSteering;
					const signal = options?.signal;
					if (!live || !signal) throw new Error("live steering was not offered");
					await live.wait(signal);
					claimed.resolve(await live.claim(signal));
				}
				return mock.stream(model, context, options);
			},
		});
		const running = agent.prompt(createUserMessage("start"));
		const steer = createUserMessage("use tabs");
		agent.steer(steer);
		await converting.entered;

		const withdrawn = agent.withdrawUndeliveredQueuedMessages();
		converting.release();
		const claim = await claimed.promise;
		await running;

		expect({
			withdrawn,
			claimed: claim !== undefined,
			contexts,
			recorded: agent.state.messages.filter(message => message === steer).length,
			queued: [...agent.peekSteeringQueue(), ...agent.peekUndeliveredQueuedMessages()],
		}).toEqual({
			withdrawn: { steering: [steer], followUp: [] },
			claimed: false,
			contexts: [["<user>start</user>"]],
			recorded: 0,
			queued: [],
		});
	});

	/**
	 * An `Agent` whose first provider call claims one steer live and then runs `settle` with that claim before it
	 * answers; later calls answer. `claimed` resolves once the claim is held. `contexts` keeps each call's texts.
	 */
	function claimingAgent(settle: (claim: LiveSteerClaim) => Promise<void>) {
		const claimed = Promise.withResolvers<void>();
		const mock = createMockModel({ responses: [{ content: ["first"] }, { content: ["second"] }] });
		const contexts: string[][] = [];
		const agent = new Agent({
			initialState: { model: mock.model },
			convertToLlm,
			streamFn: async (model, context, options) => {
				contexts.push(context.messages.map(textOf));
				if (contexts.length === 1) {
					const live = options?.liveSteering;
					const signal = options?.signal;
					if (!live || !signal) throw new Error("live steering was not offered");
					await live.wait(signal);
					const claim = await live.claim(signal);
					if (!claim) throw new Error("steer was not claimed");
					claimed.resolve();
					await settle(claim);
				}
				return mock.stream(model, context, options);
			},
		});
		const running = agent.prompt(createUserMessage("start"));
		const steer = createUserMessage("use tabs");
		agent.steer(steer);
		return { agent, steer, contexts, running, claimed: claimed.promise };
	}

	it("hands back a steer whose live claim the provider declined before the withdrawal, and no request carries it", async () => {
		// Declined, the steer is no longer written: the withdrawal takes it back, and the next request drops it.
		const declined = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const { agent, steer, contexts, running } = claimingAgent(async claim => {
			claim.reject();
			declined.resolve();
			await finish.promise;
		});
		await declined.promise;

		const withdrawn = agent.withdrawUndeliveredQueuedMessages();
		finish.resolve();
		await running;

		expect({
			withdrawn,
			contexts,
			recorded: agent.state.messages.filter(message => message === steer).length,
			queued: [...agent.peekSteeringQueue(), ...agent.peekUndeliveredQueuedMessages()],
		}).toEqual({
			withdrawn: { steering: [steer], followUp: [] },
			contexts: [["<user>start</user>"]],
			recorded: 0,
			queued: [],
		});
	});

	it("keeps a steer whose live claim was pending at the withdrawal with its run, which records it once the provider declines it", async () => {
		// Pending, the claim may still deliver the steer: it stays with the run, and neither the decline nor a second
		// withdrawal after it changes that; the next request carries it once.
		const decline = Promise.withResolvers<void>();
		const declined = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const { agent, steer, contexts, running, claimed } = claimingAgent(async claim => {
			await decline.promise;
			claim.reject();
			declined.resolve();
			await finish.promise;
		});
		await claimed;

		const first = agent.withdrawUndeliveredQueuedMessages();
		decline.resolve();
		await declined.promise;
		const second = agent.withdrawUndeliveredQueuedMessages();
		finish.resolve();
		await running;

		expect({
			withdrawn: [first, second],
			contexts,
			recorded: agent.state.messages.filter(message => message === steer).length,
			queued: [...agent.peekSteeringQueue(), ...agent.peekUndeliveredQueuedMessages()],
		}).toEqual({
			withdrawn: [
				{ steering: [], followUp: [] },
				{ steering: [], followUp: [] },
			],
			contexts: [["<user>start</user>"], ["<user>start</user>", "first", "<user>use tabs</user>"]],
			recorded: 1,
			queued: [],
		});
	});

	it("keeps a steer the provider accepted live with its run, which records it with its prepared context", async () => {
		// The steer was taken live by a response that accepted it and ended normally, so the next turn carries it with its
		// prepared context; Esc before that turn's model call leaves both with the run, which records them once.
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

		expect(agent.withdrawUndeliveredQueuedMessages()).toEqual({ steering: [], followUp: [] });
		agent.abort();
		await running;

		const userTexts = (messages: AgentMessage[]) =>
			messages.filter(m => m.role === "user").map(m => textOf(m as Message));
		const recorded = ["start", "use tabs", "context for use tabs"];
		expect(userTexts(agent.state.messages)).toEqual(recorded);
		expect(userTexts(started)).toEqual(recorded);
		expect(ended.flatMap(userTexts)).toEqual(recorded);
		expect(agent.peekSteeringQueue()).toEqual([]);
	});

	it.each(refusalDisplayRows())(
		"defers converted steering after a %s provider-view failure instead of rejecting its claim",
		async (_, failure) => {
			const steer = createUserMessage("deferred conversion");
			const later = createUserMessage("later steering");
			let failed = false;
			let claimed: { rejected: boolean; claim: LiveSteerClaim | undefined } | undefined;
			let reclaimed: LiveSteerClaim | undefined;
			const logged: unknown[] = [];
			const unregister = logger.registerLogSink(event => {
				if (event.message === "Live steering conversion failed") logged.push(event.context?.error);
			});
			try {
				const { contexts, transcript, events } = await runSteered(
					async (live, queue) => {
						queue.push(steer);
						claimed = await live.claim(new AbortController().signal).then(
							claim => ({ rejected: false, claim }),
							() => ({ rejected: true, claim: undefined }),
						);
						queue.push(later);
						reclaimed = await live.claim(new AbortController().signal);
						reclaimed?.accept();
					},
					{
						transformContext: async messages => {
							if (!failed && messages.length === 1 && messages[0] === steer) {
								failed = true;
								throw failure;
							}
							return messages;
						},
					},
				);

				expect(claimed).toEqual({ rejected: false, claim: undefined });
				expect(reclaimed).toBeUndefined();
				expect(contexts).toHaveLength(2);
				expect(contexts[1].slice(-2)).toEqual(["<user>deferred conversion</user>", "<user>later steering</user>"]);
				expect(transcript.filter(message => message === steer)).toHaveLength(1);
				expect(transcript.filter(message => message === later)).toHaveLength(1);
				expect(events.filter(event => event.type === "agent_end")).toHaveLength(1);
				expect(logged).toHaveLength(1);
				expect(logged[0]).toBe(failure);
			} finally {
				unregister();
			}
		},
	);
});

describe("live steering a refused request touched", () => {
	/** Each value a request's admission can refuse with, and the error text the refused run ends with. */
	const REFUSALS = refusalRows();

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
		const refused = refusedTurns(agent.state.messages);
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

	// Failure mode: the refused run withholds again the steer a live claim gave the provider before a withdrawal, so input
	// the model may have seen leaves history and a later request sends it a second time.
	it("records a claimed steer a withdrawal left with its run once when a refusal ends that run", async () => {
		const claimed = Promise.withResolvers<void>();
		const refuse = Promise.withResolvers<void>();
		const refusal = new RangeError("publication withdrawn");
		const { agent, running, opened } = steeredAgent(async (live, signal, options) => {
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

		const withdrawn = agent.withdrawUndeliveredQueuedMessages();
		refuse.resolve();
		await running;

		expect({
			withdrawn,
			refused: refusedTurns(agent.state.messages).length,
			recorded: agent.state.messages.filter(message => message === steer).length,
			queued: [...agent.peekSteeringQueue(), ...agent.peekUndeliveredQueuedMessages()],
		}).toEqual({ withdrawn: { steering: [], followUp: [] }, refused: 1, recorded: 1, queued: [] });
	});

	// Failure mode: the steer's preparation refuses during the live claim, the queue restores it, and the provider's
	// next claim in the same response delivers it once a later preparation admits.
	it.each(REFUSALS)(
		"keeps a live steer whose preparation refused with %s out of the response's later claims",
		async (_, refusal, text) => {
			let reclaimed: LiveSteerClaim | undefined;
			const { agent, mock, running, opened } = steeredAgent(async (live, signal) => {
				await live.wait(signal);
				if (await live.claim(signal)) throw new Error("a refused preparation was claimed");
				// The provider claims again after an empty claim, as the Codex pump does after its back-off.
				reclaimed = await live.claim(signal);
				reclaimed?.accept();
				return { content: ["first"] };
			});
			refuseFirstPreparation(agent, refusal);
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
		expect(refusedTurns(agent.state.messages).length > 0).toBe(false);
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

	/** The provider claims the waiting steer, whose preparation refuses, so the claim comes back empty; then it answers. */
	const answerAfterEmptyClaim =
		(answer: MockResponse): FirstCall =>
		async (live, signal) => {
			await live.wait(signal);
			if (await live.claim(signal)) throw new Error("a refused preparation was claimed");
			return answer;
		};

	const probeSchema = type({});
	/** A tool that records each run of it in `runs`. */
	function probeTool(runs: string[]): AgentTool<typeof probeSchema, Record<string, never>> {
		return {
			name: "probe",
			label: "Probe",
			description: "Records that it ran",
			parameters: probeSchema,
			async execute() {
				runs.push("probe");
				return { content: [{ type: "text", text: "probed" }], details: {} };
			},
		};
	}
	const PROBE_CALL: MockResponse = { content: [{ type: "toolCall", id: "probe-1", name: "probe", arguments: {} }] };
	const PROVIDER_ERROR: MockResponse = { stopReason: "error", errorMessage: "503 service unavailable" };

	// Failure mode: the live claim's preparation records the run's refusal, but the provider's later error event ends the
	// run as an ordinary provider failure, so recovery or a stop hook acts on the refused request.
	it.each(REFUSALS)(
		"ends the call on a live preparation refusal with %s, before the provider's later error event",
		async (_, refusal, text) => {
			const { agent, mock, running, opened } = steeredAgent(answerAfterEmptyClaim(PROVIDER_ERROR));
			refuseFirstPreparation(agent, refusal, {});
			await opened;
			const steer = createUserMessage("use tabs");
			agent.steer(steer);
			await running;

			await expectWithheld(agent, mock, steer, text);
			await expectTakenOnce(agent, mock, steer);
		},
	);

	// Failure mode: the provider answers with a tool call after the live claim's preparation refused, and the call is
	// dispatched before the run reads its refusal at the next dequeue.
	it.each(REFUSALS)(
		"dispatches no tool call the provider answers after a live preparation refusal with %s",
		async (_, refusal, text) => {
			const runs: string[] = [];
			const { agent, mock, running, opened } = steeredAgent(answerAfterEmptyClaim(PROBE_CALL));
			agent.setTools([probeTool(runs)]);
			refuseFirstPreparation(agent, refusal, {});
			await opened;
			const steer = createUserMessage("use tabs");
			agent.steer(steer);
			await running;

			expect(runs).toEqual([]);
			await expectWithheld(agent, mock, steer, text);
			await expectTakenOnce(agent, mock, steer);
		},
	);

	// Failure mode: Harmony-leaking output that the provider answers after the live claim's preparation refused is
	// retried or recovered as a Harmony leak, though the request already ended.
	it.each(REFUSALS)(
		"neither retries nor recovers Harmony output answered after a live preparation refusal with %s",
		async (_, refusal, text) => {
			const audits: string[] = [];
			const opened = Promise.withResolvers<void>();
			const mock = createMockModel({
				provider: "openai-codex",
				responses: [
					(_context, options) => {
						const live = options?.liveSteering;
						const signal = options?.signal;
						if (!options || !live || !signal) throw new Error("live steering was not offered");
						opened.resolve();
						return answerAfterEmptyClaim({ content: ["Some prose. analysis to=functions.edit code 大发官网"] })(
							live,
							signal,
							options,
						);
					},
				],
				handler: { content: ["answered"] },
			});
			const agent = new Agent({
				initialState: { model: createHarmonyMitigationModel() },
				convertToLlm,
				streamFn: mock.stream,
				onHarmonyLeak: event => void audits.push(event.action),
			});
			refuseFirstPreparation(agent, refusal, {});
			const running = agent.prompt("start");
			await opened.promise;
			const steer = createUserMessage("use tabs");
			agent.steer(steer);
			await running;

			expect(audits).toEqual([]);
			await expectWithheld(agent, mock, steer, text);
			await expectTakenOnce(agent, mock, steer);
		},
	);

	/** A tool response that finishes while its live claim's preparation still waits for `settlePreparation`. */
	function preparingToolCall(telemetry?: (settlePreparation: () => Promise<void>) => AgentLoopConfig["telemetry"]) {
		const runs: string[] = [];
		const opened = Promise.withResolvers<void>();
		const preparing = gate();
		let claiming: Promise<unknown> | undefined;
		const mock = createMockModel({
			responses: [
				async (_context, options) => {
					const live = options?.liveSteering;
					const signal = options?.signal;
					if (!live || !signal) throw new Error("live steering was not offered");
					opened.resolve();
					await live.wait(signal);
					// The claim's preparation is still running when the response ends.
					claiming = live.claim(signal);
					await preparing.entered;
					return PROBE_CALL;
				},
			],
			handler: { content: ["answered"] },
		});
		const settlePreparation = async () => {
			preparing.release();
			await claiming;
		};
		const agent = new Agent({
			initialState: { model: mock.model, tools: [probeTool(runs)] },
			convertToLlm,
			streamFn: mock.stream,
			telemetry: telemetry?.(settlePreparation),
		});
		refuseFirstPreparation(agent, new RangeError("publication withdrawn"), {
			before: async () => {
				await preparing.wait();
			},
		});
		return { agent, mock, runs, opened, settlePreparation };
	}

	// Failure mode: the run's refusal lands while the response is being transformed, and the transformed response's
	// tool call is dispatched anyway.
	it("dispatches no tool call once a live preparation refusal lands during the response transform", async () => {
		const { agent, mock, runs, opened, settlePreparation } = preparingToolCall();
		// The preparation refuses while the response is transformed.
		agent.transformAssistantMessage = settlePreparation;
		const running = agent.prompt("start");
		await opened.promise;
		const steer = createUserMessage("use tabs");
		agent.steer(steer);
		await running;

		expect(runs).toEqual([]);
		await expectWithheld(agent, mock, steer, "publication withdrawn");
		await expectTakenOnce(agent, mock, steer);
	});

	// Failure mode: the run's refusal lands after the response committed its tool call but before the call is
	// dispatched (here, while the call's usage telemetry is reported), and the tool runs anyway.
	it("dispatches no tool call once a live preparation refusal lands after the response committed it", async () => {
		const { agent, mock, runs, opened } = preparingToolCall(settlePreparation => ({
			// Reported once the response, its tool call included, is committed, and before that call is dispatched.
			onChatUsage: settlePreparation,
		}));
		const running = agent.prompt("start");
		await opened.promise;
		const steer = createUserMessage("use tabs");
		agent.steer(steer);
		await running;

		expect(runs).toEqual([]);
		// The committed call is answered, unexecuted, so the transcript keeps its tool-use pairing.
		expect(agent.state.messages).toContainEqual(
			expect.objectContaining({ role: "toolResult", toolCallId: "probe-1", isError: true }),
		);
		await expectWithheld(agent, mock, steer, "publication withdrawn");
		await expectTakenOnce(agent, mock, steer);
	});

	/**
	 * Leaves a live claim's preparation pending while the provider finishes. The finalizer and preparation
	 * gates are independent: the test chooses which terminal owner wins before releasing either one.
	 */
	function finalizingResponse(
		answer: MockResponse,
		refusal: unknown,
		path: "terminal event" | "trailing result" = "terminal event",
		finalizer: "telemetry" | "cursor result" | "none" = "telemetry",
		tools?: AgentTool[],
	) {
		const preparing = gate();
		const finalizing = gate();
		const opened = Promise.withResolvers<void>();
		const runs: string[] = [];
		let claiming: Promise<unknown> | undefined;
		let cursorResult: Promise<unknown> | undefined;
		let first = true;
		const mock = createMockModel({
			responses: [
				async (_context, options) => {
					const live = options?.liveSteering;
					const signal = options?.signal;
					if (!live || !signal) throw new Error("live steering was not offered");
					opened.resolve();
					await live.wait(signal);
					claiming = live.claim(signal);
					await preparing.entered;
					if (finalizer === "cursor result") {
						cursorResult = Promise.resolve(
							options?.cursorOnToolResult?.({
								role: "toolResult",
								toolCallId: "cursor-completed",
								toolName: "server-tool",
								content: [{ type: "text", text: "already completed" }],
								isError: false,
								timestamp: Date.now(),
							}),
						);
					}
					return answer;
				},
			],
			handler: { content: ["answered"] },
		});
		const streamFn: StreamFn = async (model, context, options) => {
			const response = await mock.stream(model, context, options);
			if (!first || path === "terminal event") {
				first = false;
				return response;
			}
			first = false;
			// Some providers end iteration without a terminal event and supply the final message only via result().
			const trailing = new AssistantMessageEventStream();
			trailing.result = () => response.result();
			trailing[Symbol.asyncIterator] = async function* (): AsyncGenerator<AssistantMessageEvent> {
				for await (const event of response) {
					if (event.type !== "done" && event.type !== "error") yield event;
				}
			};
			return trailing;
		};
		const agent = new Agent({
			initialState: { model: mock.model, tools: tools ?? [probeTool(runs)] },
			convertToLlm,
			streamFn,
			telemetry: finalizer === "telemetry" ? { onChatUsage: finalizing.wait } : undefined,
			cursorOnToolResult:
				finalizer === "cursor result"
					? async () => {
							await finalizing.wait();
							return undefined;
						}
					: undefined,
		});
		refuseFirstPreparation(agent, refusal, { before: preparing.wait });
		const settlePreparation = async () => {
			preparing.release();
			await claiming;
		};
		return { agent, mock, runs, opened, finalizing, settlePreparation, cursorResult: () => cursorResult };
	}

	const FINAL_RESULTS: [string, MockResponse][] = [
		["provider error", PROVIDER_ERROR],
		["aborted", { stopReason: "aborted", errorMessage: "provider stopped" }],
		["stop", { content: ["finished"] }],
		["tool use", PROBE_CALL],
	];
	for (const path of ["terminal event", "trailing result"] as const) {
		for (const finalizer of ["telemetry", "cursor result"] as const) {
			for (const [shape, answer] of FINAL_RESULTS) {
				it.each(REFUSALS)(
					`keeps %s accepted during ${finalizer} finalization of a ${shape} ${path}`,
					async (_, refusal, text) => {
						const fixture = finalizingResponse(answer, refusal, path, finalizer);
						const { agent, mock, runs, opened, finalizing, settlePreparation } = fixture;
						let refusalAccepted = false;
						const ordinaryCompletionsAfterRefusal: AgentMessage[] = [];
						let stopHooks = 0;
						agent.setOnTurnEnd(() => void stopHooks++);
						agent.subscribe(event => {
							if (
								refusalAccepted &&
								event.type === "message_end" &&
								event.message.role === "assistant" &&
								!event.message.errorDispatchRefused
							) {
								ordinaryCompletionsAfterRefusal.push(event.message);
							}
						});
						const running = agent.prompt("start");
						await opened.promise;
						const steer = createUserMessage("use tabs");
						agent.steer(steer);
						await finalizing.entered;
						// Drain the runnable microtasks: the only unfinished provider work is the cursor-result join.
						await afterQueuedJobs();
						await settlePreparation();
						refusalAccepted = true;
						finalizing.release();
						await running;
						await fixture.cursorResult();

						expect(ordinaryCompletionsAfterRefusal).toEqual([]);
						expect(stopHooks).toBe(0);
						expect(runs).toEqual([]);
						expect(agent.state.isStreaming).toBe(false);
						await expectWithheld(agent, mock, steer, text);
						await expectTakenOnce(agent, mock, steer);
					},
				);
			}
		}
	}

	it.each(REFUSALS)("does not attach a preparation's late %s to the successor run", async (_, refusal) => {
		const preparing = gate();
		const successor = gate();
		const firstOpened = Promise.withResolvers<void>();
		let claiming: Promise<unknown> | undefined;
		const mock = createMockModel({
			responses: [
				async (_context, options) => {
					const live = options?.liveSteering;
					const signal = options?.signal;
					if (!live || !signal) throw new Error("live steering was not offered");
					firstOpened.resolve();
					await live.wait(signal);
					claiming = live.claim(signal);
					await preparing.entered;
					return PROVIDER_ERROR;
				},
				async () => {
					await successor.wait();
					return { content: ["successor answered"] };
				},
			],
		});
		const agent = new Agent({ initialState: { model: mock.model }, convertToLlm, streamFn: mock.stream });
		refuseFirstPreparation(agent, refusal, { before: preparing.wait });
		const firstRun = agent.prompt("start");
		await firstOpened.promise;
		agent.steer(createUserMessage("late preparation"));
		await preparing.entered;
		await firstRun;
		const nextRun = agent.prompt("next");
		await successor.entered;
		preparing.release();
		await claiming;
		successor.release();
		await nextRun;

		expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		expect(refusedTurns(agent.state.messages).length > 0).toBe(false);
		expect(mock.calls).toHaveLength(2);
	});

	for (const order of ["refusal first", "cancellation first"] as const) {
		it.each(REFUSALS)(`preserves ${order} during finalization with %s`, async (_, refusal, text) => {
			const { agent, mock, opened, finalizing, settlePreparation } = finalizingResponse(PROVIDER_ERROR, refusal);
			const running = agent.prompt("start");
			await opened.promise;
			const steer = createUserMessage("use tabs");
			agent.steer(steer);
			await finalizing.entered;
			if (order === "refusal first") {
				await settlePreparation();
				agent.abort();
			} else {
				agent.abort();
				await settlePreparation();
			}
			finalizing.release();
			await running;

			if (order === "refusal first") {
				await expectWithheld(agent, mock, steer, text);
			} else {
				expect(refusedTurns(agent.state.messages).length > 0).toBe(false);
			}
			await expectTakenOnce(agent, mock, steer);
		});
	}

	it.each(REFUSALS)("ignores late %s while the aborted-stream finalizer waits", async (_, refusal) => {
		const preparing = gate();
		const finalizing = gate();
		const opened = Promise.withResolvers<void>();
		let claiming: Promise<unknown> | undefined;
		let calls = 0;
		const mock = createMockModel({ handler: { content: ["answered"] } });
		const streamFn: StreamFn = async (model, context, options) => {
			if (++calls > 1) return mock.stream(model, context, options);
			const live = options?.liveSteering;
			const signal = options?.signal;
			if (!live || !signal) throw new Error("live steering was not offered");
			opened.resolve();
			await live.wait(signal);
			claiming = live.claim(signal);
			await preparing.entered;
			const stream = new AssistantMessageEventStream();
			stream.push({ type: "start", partial: createAssistantMessage([{ type: "text", text: "partial" }]) });
			return stream;
		};
		const agent = new Agent({
			initialState: { model: mock.model },
			convertToLlm,
			streamFn,
			telemetry: { onChatUsage: finalizing.wait },
		});
		refuseFirstPreparation(agent, refusal, { before: preparing.wait });
		const running = agent.prompt("start");
		await opened.promise;
		const steer = createUserMessage("use tabs");
		agent.steer(steer);
		await preparing.entered;
		agent.abort();
		await finalizing.entered;
		preparing.release();
		await claiming;
		finalizing.release();
		await running;

		expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
		expect(refusedTurns(agent.state.messages).length > 0).toBe(false);
		await agent.prompt("next");
		expect(calls).toBe(2);
		expect(agent.state.messages.filter(message => message === steer)).toHaveLength(1);
	});

	for (const startedFirst of [false, true]) {
		it.each(REFUSALS)(
			`starts no ${startedFirst ? "later" : "parked"} tool after a live preparation refuses with %s`,
			async (_, refusal, text) => {
				const runs: string[] = [];
				const parked = Promise.withResolvers<void>();
				const probe = probeTool(runs);
				const originalExecute = probe.execute.bind(probe);
				probe.execute = async (...params) => {
					if (startedFirst && runs.length === 0) agentPauseGate.pause();
					return originalExecute(...params);
				};
				const fixture = finalizingResponse(
					{
						content: [
							{ type: "toolCall", id: "probe-1", name: "probe", arguments: {} },
							{ type: "toolCall", id: "probe-2", name: "probe", arguments: {} },
						],
					},
					refusal,
					"terminal event",
					startedFirst ? "none" : "telemetry",
					[probe],
				);
				const { agent, mock, opened, finalizing, settlePreparation } = fixture;
				const unsubscribe = agent.onPauseChange(paused => {
					if (paused) parked.resolve();
				});
				try {
					const running = agent.prompt("start");
					await opened.promise;
					const steer = createUserMessage("use tabs");
					agent.steer(steer);
					if (!startedFirst) {
						await finalizing.entered;
						agentPauseGate.pause();
						finalizing.release();
					}
					await parked.promise;
					await settlePreparation();
					agentPauseGate.resume();
					await running;

					expect(runs).toEqual(startedFirst ? ["probe"] : []);
					const results = agent.state.messages.filter(message => message.role === "toolResult");
					expect(results.map(result => result.toolCallId)).toEqual(["probe-1", "probe-2"]);
					expect(results.map(result => result.isError)).toEqual(startedFirst ? [false, true] : [true, true]);
					await expectWithheld(agent, mock, steer, text);
					await expectTakenOnce(agent, mock, steer);
				} finally {
					agentPauseGate.resume();
					unsubscribe();
				}
			},
		);
	}

	for (const hook of ["turn end", "before yield"] as const) {
		it.each(REFUSALS)(`projects %s accepted while the ${hook} hook waits`, async (_, refusal, text) => {
			const { agent, mock, opened, settlePreparation } = finalizingResponse(
				{ content: ["finished"] },
				refusal,
				"terminal event",
				"none",
			);
			const finalizing = gate();
			if (hook === "turn end") agent.setOnTurnEnd(finalizing.wait);
			else agent.setOnBeforeYield(finalizing.wait);
			const running = agent.prompt("start");
			await opened.promise;
			const steer = createUserMessage("use tabs");
			agent.steer(steer);
			await finalizing.entered;
			await settlePreparation();
			finalizing.release();
			await running;

			await expectWithheld(agent, mock, steer, text);
			await expectTakenOnce(agent, mock, steer);
		});
	}

	it("still ends on an ordinary provider error event, its steer drained, when no preparation refused", async () => {
		const { agent, mock, running, opened } = steeredAgent(async (live, signal) => {
			await live.wait(signal);
			(await live.claim(signal))?.reject();
			return PROVIDER_ERROR;
		});
		await opened;
		const steer = createUserMessage("use tabs");
		agent.steer(steer);
		await running;

		expect(agent.state.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorMessage: "503 service unavailable",
		});
		expect(agent.state.messages.at(-1)).not.toHaveProperty("errorDispatchRefused");
		await agent.continue(undefined, { queuedOnly: true });
		expect(mock.calls).toHaveLength(2);
		expect(agent.state.messages.filter(message => message === steer)).toHaveLength(1);
	});

	// Failure mode: the run is cancelled after the live claim's preparation recorded its refusal; the cancellation is read
	// in place of the refusal, so the run ends as cancelled and the steer goes back eligible for the next automatic drain.
	it.each(REFUSALS)(
		"keeps a live preparation refusal with %s that was recorded before the run was cancelled",
		async (_, refusal, text) => {
			const settle = gate();
			const { agent, mock, running, opened } = steeredAgent(answerAfterEmptyClaim({ content: ["first"] }));
			refuseFirstPreparation(agent, refusal, { after: settle.wait });
			await opened;
			const steer = createUserMessage("use tabs");
			agent.steer(steer);
			await settle.entered;
			agent.abort();
			settle.release();
			await running;

			await expectWithheld(agent, mock, steer, text);
			await expectTakenOnce(agent, mock, steer);
		},
	);

	it("ends a run cancelled before its live preparation refuses as cancelled, its steer still drained", async () => {
		const settle = gate();
		const { agent, mock, running, opened } = steeredAgent(answerAfterEmptyClaim({ content: ["first"] }));
		refuseFirstPreparation(agent, new RangeError("publication withdrawn"), { before: settle.wait });
		await opened;
		const steer = createUserMessage("use tabs");
		agent.steer(steer);
		await settle.entered;
		agent.abort();
		settle.release();
		await running;

		expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
		expect(refusedTurns(agent.state.messages).length > 0).toBe(false);
		expect(agent.peekSteeringQueue()).toEqual([steer]);
		await agent.continue(undefined, { queuedOnly: true });
		expect(mock.calls).toHaveLength(2);
		expect(agent.state.messages.filter(message => message === steer)).toHaveLength(1);
	});

	// Failure mode: the run is cancelled after its steer frame's admission recorded the refusal; the run reads the
	// cancellation from its signal's final state, ends as cancelled, and restores the steer eligible again.
	it.each(REFUSALS)(
		"keeps a steer admission's refusal with %s that was recorded before the run was cancelled",
		async (_, refusal, text) => {
			const recorded = Promise.withResolvers<void>();
			const settle = Promise.withResolvers<void>();
			const { agent, mock, running, opened } = steeredAgent(async (live, signal, options) => {
				await live.wait(signal);
				const claim = await live.claim(signal);
				if (!claim) throw new Error("steer was not claimed");
				options.onDispatchRefusal?.(refusal);
				recorded.resolve();
				await settle.promise;
				claim.reject();
				throw refusal;
			});
			await opened;
			const steer = createUserMessage("use tabs");
			agent.steer(steer);
			await recorded.promise;
			agent.abort();
			settle.resolve();
			await running;

			await expectWithheld(agent, mock, steer, text);
			await expectTakenOnce(agent, mock, steer);
		},
	);

	for (const refuses of [true, false]) {
		it.each(refusalDisplayRows())(
			`restores live steering after a %s dequeue failure (${refuses ? "accepted refusal" : "ordinary error"}) without rejecting its claim`,
			async (_, failure, text) => {
				let claimed: { rejected: boolean; claim: LiveSteerClaim | undefined } | undefined;
				const logged: unknown[] = [];
				const unregister = logger.registerLogSink(event => {
					if (event.message === "Live steering dequeue failed") logged.push(event.context?.error);
				});
				const { agent, mock, running, opened } = steeredAgent(async (live, signal) => {
					await live.wait(signal);
					claimed = await live.claim(signal).then(
						claim => ({ rejected: false, claim }),
						() => ({ rejected: true, claim: undefined }),
					);
					return { content: ["provider finished"] };
				});
				let first = true;
				agent.prepareQueuedMessages = async (_messages, _signal, _queue, onRefusal) => {
					if (!first) return undefined;
					first = false;
					if (refuses) onRefusal?.(failure);
					throw failure;
				};
				try {
					await opened;
					const steer = createUserMessage("restore this steering");
					agent.steer(steer);
					await running;

					expect(claimed).toEqual({ rejected: false, claim: undefined });
					expect(logged).toHaveLength(1);
					expect(logged[0]).toBe(failure);
					if (refuses) {
						await expectWithheld(agent, mock, steer, text);
						await expectTakenOnce(agent, mock, steer);
					} else {
						expect(refusedTurns(agent.state.messages).length > 0).toBe(false);
						expect(mock.calls).toHaveLength(2);
						expect(agent.state.messages.filter(message => message === steer)).toHaveLength(1);
						expect(agent.peekSteeringQueue()).toEqual([]);
						await agent.prompt("later explicit input");
						expect(mock.calls).toHaveLength(3);
					}
				} finally {
					unregister();
				}
			},
		);
	}
});
