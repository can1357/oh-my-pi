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
import type { LiveSteering, Message } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createUserMessage } from "./helpers";

/** Marks user text so tests can see the provider received the converted view. */
function convertToLlm(messages: AgentMessage[]): Message[] {
	const out: Message[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			out.push(
				typeof message.content === "string" ? { ...message, content: `<user>${message.content}</user>` } : message,
			);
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
	/** Replaces the default host queue, which hands out a new array per poll. */
	getSteeringMessages?: AgentLoopConfig["getSteeringMessages"];
	/** Rewrites each request's context and each live steering batch before conversion. */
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
		getSteeringMessages: setup.getSteeringMessages ?? (async () => queue.splice(0)),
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

/** User texts the run emitted as input (`message_end`) or ended with (`agent_end`), in order. */
const userTextsOf = (events: AgentEvent[], type: "message_end" | "agent_end"): string[] =>
	events
		.flatMap(event => {
			if (event.type === "message_end" && type === "message_end") return [event.message];
			if (event.type === "agent_end" && type === "agent_end") return event.messages;
			return [];
		})
		.filter(message => message.role === "user")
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

	it("records both of two claims in flight that the host answered with the same steering array", async () => {
		const steer = createUserMessage("use tabs");
		const batch = [steer];
		let offering = false;
		const { contexts, transcript, events } = await runSteered(
			async live => {
				offering = true;
				const signal = new AbortController().signal;
				const claims = await Promise.all([live.claim(signal), live.claim(signal)]);
				offering = false;
				for (const claim of claims) claim?.accept();
			},
			{ getSteeringMessages: async () => (offering ? batch : []) },
		);

		const copies = (messages: readonly AgentMessage[]) => messages.filter(message => message === steer).length;
		expect({
			continuation: contexts[1],
			recorded: copies(transcript),
			inputEvents: events
				.filter(
					event => (event.type === "message_start" || event.type === "message_end") && event.message === steer,
				)
				.map(event => event.type),
			terminalCopies: events.flatMap(event => (event.type === "agent_end" ? [copies(event.messages)] : [])),
		}).toEqual({
			continuation: ["<user>start</user>", "first", "<user>use tabs</user>", "<user>use tabs</user>"],
			recorded: 2,
			inputEvents: ["message_start", "message_end", "message_start", "message_end"],
			terminalCopies: [2],
		});
	});

	it.each([
		{ settle: "accepting the later claim, then rejecting the earlier", accept: "later" as const },
		{ settle: "rejecting the later claim, then accepting the earlier", accept: "earlier" as const },
	])(
		"gives each claim its own take's steering when the host refills one array between takes, $settle",
		async ({ accept }) => {
			const [earlierSteer, laterSteer] = [createUserMessage("use tabs"), createUserMessage("also lint")];
			const batch = [earlierSteer];
			let offering = false;
			let views: string[][] = [];
			const { contexts, transcript, events } = await runSteered(
				async live => {
					offering = true;
					const signal = new AbortController().signal;
					const earlier = await live.claim(signal);
					batch.splice(0, batch.length, laterSteer);
					const later = await live.claim(signal);
					offering = false;
					views = [earlier, later].map(claim => claim?.messages.map(textOf) ?? []);
					if (accept === "later") {
						later?.accept();
						earlier?.reject();
					} else {
						later?.reject();
						earlier?.accept();
					}
				},
				{ getSteeringMessages: async () => (offering ? batch : []) },
			);

			const [accepted, rejected] = accept === "later" ? ["also lint", "use tabs"] : ["use tabs", "also lint"];
			expect({
				views,
				continuation: contexts[1],
				liveSteered: liveSteeredTexts(transcript),
				inputs: userTextsOf(events, "message_end"),
				terminal: userTextsOf(events, "agent_end"),
			}).toEqual({
				views: [["<user>use tabs</user>"], ["<user>also lint</user>"]],
				continuation: ["<user>start</user>", "first", `<user>${accepted}</user>`, `<user>${rejected}</user>`],
				liveSteered: [accepted],
				inputs: ["start", accepted, rejected],
				terminal: ["start", accepted, rejected],
			});
		},
	);

	it("gives each claim its own take's steering when a later take's conversion finishes first", async () => {
		const [earlierSteer, laterSteer] = [createUserMessage("use tabs"), createUserMessage("also lint")];
		const batch = [earlierSteer];
		let offering = false;
		const converting = Promise.withResolvers<void>();
		const convert = Promise.withResolvers<void>();
		let views: string[][] = [];
		const { contexts, transcript, events } = await runSteered(
			async live => {
				offering = true;
				const signal = new AbortController().signal;
				const earlier = live.claim(signal);
				await converting.promise;
				batch.splice(0, batch.length, laterSteer);
				const later = await live.claim(signal);
				offering = false;
				later?.accept();
				convert.resolve();
				const held = await earlier;
				held?.reject();
				views = [held, later].map(claim => claim?.messages.map(textOf) ?? []);
			},
			{
				getSteeringMessages: async () => (offering ? batch : []),
				// Holds the earlier take's conversion until the later claim has settled.
				transformContext: async messages => {
					if (messages.length === 1 && messages[0] === earlierSteer) {
						converting.resolve();
						await convert.promise;
					}
					return messages;
				},
			},
		);

		expect({
			views,
			continuation: contexts[1],
			liveSteered: liveSteeredTexts(transcript),
			inputs: userTextsOf(events, "message_end"),
			terminal: userTextsOf(events, "agent_end"),
		}).toEqual({
			views: [["<user>use tabs</user>"], ["<user>also lint</user>"]],
			continuation: ["<user>start</user>", "first", "<user>also lint</user>", "<user>use tabs</user>"],
			liveSteered: ["also lint"],
			inputs: ["start", "also lint", "use tabs"],
			terminal: ["start", "also lint", "use tabs"],
		});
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

	it("holds steering that carries a recording for the next request, where the audio budget sees it", async () => {
		let claimed = true;
		const recording: AgentMessage = {
			role: "user",
			content: [
				{ type: "text", text: "hear this" },
				{ type: "audio", data: "UklGRg==", mimeType: "audio/wav" },
			],
			timestamp: Date.now(),
		};
		const { contexts } = await runSteered(
			async live => {
				claimed = (await live.claim(new AbortController().signal)) !== undefined;
			},
			{ initialQueue: [recording] },
		);

		expect(claimed).toBe(false);
		expect(contexts[1]).toEqual(["<user>start</user>", "first", "hear this"]);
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
