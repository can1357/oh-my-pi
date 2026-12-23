import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import {
	Agent,
	AgentBusyError,
	type AgentMessage,
	type AgentOptions,
	type AgentTool,
	type QueuedMessageGate,
} from "@oh-my-pi/pi-agent-core";
import { LiveSteeringChannel } from "@oh-my-pi/pi-agent-core/live-steering";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { createAssistantMessage, createUserMessage as user } from "./helpers";

function userTexts(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message => {
		if (message.role !== "user") return [];
		return typeof message.content === "string"
			? [message.content]
			: message.content.filter(block => block.type === "text").map(block => block.text);
	});
}

function occurrenceOrder(messages: readonly AgentMessage[], shared: AgentMessage): string[] {
	return messages.map(message => {
		if (message === shared) return "m";
		if (message.role === "assistant" && message.stopReason === "aborted") return "aborted";
		if (message.role === "assistant") {
			return message.content
				.filter(block => block.type === "text")
				.map(block => block.text)
				.join("");
		}
		return userTexts([message])[0] ?? message.role;
	});
}

/** User texts of every provider request. */
const sent = (mock: MockModel) => mock.calls.map(call => userTexts(call.context.messages));
const occurrences = (agent: Agent, message: AgentMessage) => agent.state.messages.filter(m => m === message).length;

function setup(options: AgentOptions = {}) {
	const mock = createMockModel({ handler: { content: ["done"] } });
	const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model }, ...options });
	return { mock, agent };
}

/** An agent whose transcript ends on an assistant turn, ready for idle queue delivery. */
function readySetup(options: AgentOptions = {}) {
	const ready = setup(options);
	ready.agent.replaceMessages([createAssistantMessage([{ type: "text", text: "ready" }])]);
	return ready;
}

/** Drops preparation and delivers what is still queued; returns the request's user texts. */
async function deliverUnprepared(agent: Agent, mock: MockModel): Promise<string[]> {
	agent.prepareQueuedMessages = undefined;
	await agent.continue();
	return userTexts(mock.calls.at(-1)!.context.messages);
}

/** A preparation that blocks until `release()`, counting the commits that still run. */
function blockingPreparation(agent: Agent, additions: () => AgentMessage[] = () => []) {
	const started = Promise.withResolvers<AbortSignal>();
	const gate = Promise.withResolvers<void>();
	const state = { commits: 0, started: started.promise, release: () => gate.resolve() };
	agent.prepareQueuedMessages = async (_messages, signal) => {
		started.resolve(signal);
		await gate.promise;
		return {
			commit: () => {
				state.commits++;
				return additions();
			},
		};
	};
	return state;
}

/** A preparation that records each batch and adds `context <n>`. */
function contextPreparation(agent: Agent): string[][] {
	const prepared: string[][] = [];
	agent.prepareQueuedMessages = messages => {
		prepared.push(userTexts(messages));
		return { commit: () => [user(`context ${prepared.length}`)] };
	};
	return prepared;
}

interface QueueView {
	steering: AgentMessage[];
	followUp: AgentMessage[];
	liveSteered: AgentMessage[];
}

/** The queue display's source of truth: pending queue contents plus live steering
 *  the provider already holds. Listeners recompute this on every notification. */
const queueView = (agent: Agent): QueueView => ({
	steering: [...agent.peekSteeringQueue()],
	followUp: [...agent.peekFollowUpQueue()],
	liveSteered: [...agent.peekLiveSteeredMessages()],
});
const EMPTY_VIEW: QueueView = { steering: [], followUp: [], liveSteered: [] };

function trackQueueViews(agent: Agent) {
	const views: QueueView[] = [];
	agent.onQueueChange(() => views.push(queueView(agent)));
	return { views, latest: () => views.at(-1) };
}

/** The queues are drained and the last notification matches them. */
function expectDrained(agent: Agent, latestView: QueueView | undefined) {
	expect(queueView(agent)).toEqual(EMPTY_VIEW);
	expect(latestView).toEqual(EMPTY_VIEW);
	expect(agent.peekUndeliveredQueuedMessages()).toEqual([]);
	expect(agent.hasQueuedMessages()).toBe(false);
}

describe("queued message preparation", () => {
	it("prepares a fresh opening steering batch after independent gates and appends context exactly once", async () => {
		const { mock, agent } = setup({ steeringMode: "all" });
		const [first, second, context] = [user("first"), user("second"), user("prepared context")];
		const order: string[] = [];
		const batches: (readonly AgentMessage[])[] = [];
		agent.addBeforeQueuedMessageDequeueHook(() => {
			order.push("removed gate");
		})();
		agent.addBeforeQueuedMessageDequeueHook(() => {
			order.push("gate");
			agent.steer(second);
		});
		agent.prepareQueuedMessages = messages => {
			order.push("prepare");
			batches.push(messages);
			return {
				commit: () => {
					order.push("commit");
					agent.setSystemPrompt(["prepared policy"]);
					return [context];
				},
			};
		};
		agent.steer(first);

		await agent.continue();

		expect(order).toEqual(["gate", "prepare", "commit"]);
		expect(batches).toEqual([[first, second]]);
		expect(sent(mock)).toEqual([["first", "second", "prepared context"]]);
		expect(mock.calls[0]!.context.systemPrompt).toEqual(["prepared policy"]);
		expect(agent.state.messages.slice(0, 3)).toEqual([first, second, context]);
		expect(agent.state.messages[0]).toBe(first);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("prepares idle follow-up batches separately in one-at-a-time mode, then later idle steering", async () => {
		const { mock, agent } = readySetup();
		const prepared = contextPreparation(agent);
		agent.followUp(user("first"));
		agent.followUp(user("second"));
		await agent.continue();
		agent.steer(user("idle steering"));
		await agent.continue();

		// Each batch is prepared fresh; prior batches are never replayed.
		expect(prepared).toEqual([["first"], ["second"], ["idle steering"]]);
		expect(sent(mock)).toEqual([
			["first", "context 1"],
			["first", "context 1", "second", "context 2"],
			["first", "context 1", "second", "context 2", "idle steering", "context 3"],
		]);
	});

	it("prepares live steering and follow-up delivery, but not the ordinary prompt", async () => {
		const { mock, agent } = setup();
		const prepared = contextPreparation(agent);
		const unsubscribe = agent.subscribe(event => {
			if (event.type !== "turn_end") return;
			unsubscribe();
			agent.steer(user("steering"));
			agent.followUp(user("follow-up"));
		});

		await agent.prompt("ordinary");

		expect(prepared).toEqual([["steering"], ["follow-up"]]);
		expect(sent(mock)).toEqual([["ordinary"], ["ordinary", "steering", "context 1", "follow-up", "context 2"]]);
	});

	it.each(["steering", "followUp"] as const)(
		"does not leave a stale queue notification listing a delivered batch when a later %s arrives during preparation",
		async queue => {
			const { mock, agent } = setup({ steeringMode: "all", followUpMode: "all" });
			const [first, second, later] = [user("first"), user("second"), user("later")];
			const enqueue = (message: AgentMessage) =>
				queue === "steering" ? agent.steer(message) : agent.followUp(message);
			const peek = () => (queue === "steering" ? agent.peekSteeringQueue() : agent.peekFollowUpQueue());
			const otherPeek = () => (queue === "steering" ? agent.peekFollowUpQueue() : agent.peekSteeringQueue());
			const tracked = trackQueueViews(agent);
			const started = Promise.withResolvers<void>();
			const releasePreparation = Promise.withResolvers<void>();
			const atFirstModelCall = Promise.withResolvers<void>();
			const releaseModel = Promise.withResolvers<void>();
			const prepared: string[][] = [];
			agent.prepareQueuedMessages = async messages => {
				prepared.push(userTexts(messages));
				if (prepared.length === 1) {
					started.resolve();
					await releasePreparation.promise;
				}
				return { commit: () => [user(`prepared ${prepared.length}`)] };
			};
			let modelCalls = 0;
			agent.addBeforeModelCallHook(async () => {
				if (modelCalls++ > 0) return;
				atFirstModelCall.resolve();
				await releaseModel.promise;
			});
			enqueue(first);
			enqueue(second);
			const running = agent.continue();
			await started.promise;

			let assertionFailed = false;
			try {
				// The claim must be visible before the later enqueue: a notification emitted
				// before the claim is installed would leave an empty snapshot the enqueue contradicts.
				expect(peek()).toEqual([first, second]);
				expect(tracked.latest()).toEqual(queueView(agent));

				enqueue(later);
				expect(peek()).toEqual([first, second, later]);
				expect(otherPeek()).toEqual([]);
				expect(tracked.latest()).toEqual(queueView(agent));

				releasePreparation.resolve();
				await atFirstModelCall.promise;

				// The batch committed; the new notification must show only `later`, never
				// resurrect the two originals already on their way to the transcript.
				expect(prepared).toEqual([["first", "second"]]);
				expect(mock.calls).toHaveLength(0);
				expect(peek()).toEqual([later]);
				expect(otherPeek()).toEqual([]);
				expect(tracked.latest()).toEqual(queueView(agent));

				releaseModel.resolve();
				await running;

				expect(prepared).toEqual([["first", "second"], ["later"]]);
				expect(sent(mock)).toEqual([
					["first", "second", "prepared 1"],
					["first", "second", "prepared 1", "later", "prepared 2"],
				]);
				expect(agent.state.messages.map(message => message.role)).toEqual([
					"user",
					"user",
					"user",
					"assistant",
					"user",
					"user",
					"assistant",
				]);
				for (const message of [first, second, later]) expect(occurrences(agent, message)).toBe(1);
				expectDrained(agent, tracked.latest());
			} catch (error) {
				assertionFailed = true;
				throw error;
			} finally {
				releasePreparation.resolve();
				releaseModel.resolve();
				await running.catch(error => {
					if (!assertionFailed) throw error;
				});
			}
		},
	);

	it("notifies an accurate pending view on the no-preparation fast path and records delivered messages once", async () => {
		const { mock, agent } = setup({ steeringMode: "all", followUpMode: "all" });
		const tracked = trackQueueViews(agent);
		const [steering, followUp] = [user("fast steering"), user("fast follow-up")];
		agent.steer(steering);
		agent.followUp(followUp);

		await agent.continue();

		expect(sent(mock)).toEqual([["fast steering"], ["fast steering", "fast follow-up"]]);
		expect(occurrences(agent, steering)).toBe(1);
		expect(occurrences(agent, followUp)).toBe(1);
		expectDrained(agent, tracked.latest());
		// Once the fast path has drained both queues, no message reappears in a later notification.
		const firstEmpty = tracked.views.findIndex(view => Bun.deepEquals(view, EMPTY_VIEW));
		expect(firstEmpty).toBeGreaterThanOrEqual(0);
		for (const view of tracked.views.slice(firstEmpty)) expect(view).toEqual(EMPTY_VIEW);
	});

	it.each(["abort", "throw", "replace"] as const)(
		"restores only owned earlier batches when later preparation ends with %s",
		async failure => {
			const { mock, agent } = setup({ steeringMode: "all", followUpMode: "all" });
			const steering = user("late steering");
			const followUp = user("following batch");
			const laterSteering = user("newer steering");
			const laterFollowUp = user("newer follow-up");
			const tracked = trackQueueViews(agent);
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			agent.setOnBeforeYield(() => {
				agent.setOnBeforeYield(undefined);
				agent.steer(steering);
				agent.steer(steering);
				agent.followUp(followUp);
			});
			agent.prepareQueuedMessages = async messages => {
				if (messages.includes(steering)) return { commit: () => [user("undelivered generated context")] };
				started.resolve();
				await release.promise;
				if (failure === "throw") throw new Error("later preparation failed");
				return { commit: () => [] };
			};
			const running = agent.prompt("ordinary");
			await started.promise;
			agent.steer(laterSteering);
			agent.followUp(laterFollowUp);
			if (failure === "replace") agent.replaceQueues([laterSteering], [laterFollowUp]);
			if (failure !== "throw") agent.abort();
			release.resolve();
			await running;

			const replaced = failure === "replace";
			expect(userTexts(agent.state.messages)).toEqual(["ordinary"]);
			expect(agent.peekSteeringQueue()).toEqual(replaced ? [laterSteering] : [steering, steering, laterSteering]);
			expect(agent.peekFollowUpQueue()).toEqual(replaced ? [laterFollowUp] : [followUp, laterFollowUp]);
			expect(tracked.latest()).toEqual(queueView(agent));
			expect(await deliverUnprepared(agent, mock)).toEqual([
				"ordinary",
				...(replaced ? [] : ["late steering", "late steering"]),
				"newer steering",
				...(replaced ? [] : ["following batch"]),
				"newer follow-up",
			]);
			expect(occurrences(agent, steering)).toBe(replaced ? 0 : 2);
			expect(occurrences(agent, followUp)).toBe(replaced ? 0 : 1);
			expect(occurrences(agent, laterSteering)).toBe(1);
			expect(occurrences(agent, laterFollowUp)).toBe(1);
			expectDrained(agent, tracked.latest());
		},
	);

	it("restores an aborted idle claim ahead of new enqueues without committing stale context", async () => {
		const { mock, agent } = setup({ followUpMode: "all" });
		const preparation = blockingPreparation(agent, () => [user("stale")]);
		const [first, second, later] = [user("first"), user("second"), user("later")];
		agent.followUp(first);
		agent.followUp(second);
		const outcome = agent.continue().catch(error => error);
		const signal = await preparation.started;
		expect(agent.hasQueuedMessages()).toBe(true);
		await expect(agent.continue()).rejects.toBeInstanceOf(AgentBusyError);
		agent.followUp(later);
		agent.abort();
		expect(signal.aborted).toBe(true);
		preparation.release();
		await outcome;

		expect(preparation.commits).toBe(0);
		expect(mock.calls).toHaveLength(0);
		expect(agent.peekFollowUpQueue()).toEqual([first, second, later]);
		expect(agent.state.messages).toEqual([]);
		expect(await deliverUnprepared(agent, mock)).toEqual(["first", "second", "later"]);
		expect(agent.state.messages[0]).toBe(first);
		expect(agent.state.messages[1]).toBe(second);
	});

	it("restores a live claim on preparation failure and preserves it for the next run", async () => {
		const { mock, agent } = setup({ steeringMode: "all" });
		const [original, later] = [user("retry me"), user("later")];
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		agent.prepareQueuedMessages = async () => {
			started.resolve();
			await release.promise;
			throw new Error("preparation failed");
		};
		agent.steer(original);
		const running = agent.prompt("ordinary");
		await started.promise;
		agent.steer(later);
		release.resolve();
		await running;

		expect(mock.calls).toHaveLength(0);
		expect(agent.peekSteeringQueue()).toEqual([original, later]);
		expect(userTexts(agent.state.messages)).toEqual(["ordinary"]);
		expect(await deliverUnprepared(agent, mock)).toEqual(["ordinary", "retry me", "later"]);
	});

	const independent = user("independent steering");
	it.each<{
		name: string;
		queue: "steer" | "followUp";
		cancel: (agent: Agent, claimed: AgentMessage) => void;
		verify: (agent: Agent, mock: MockModel) => Promise<void> | void;
	}>([
		{
			name: "clearing a claimed steering queue aborts preparation and never resurrects it",
			queue: "steer",
			cancel: agent => agent.clearSteeringQueue(),
			verify: (agent, mock) => {
				expect(agent.peekSteeringQueue()).toEqual([]);
				expect(sent(mock)).toEqual([["ordinary"]]);
			},
		},
		...(["clearFollowUpQueue", "clearAllQueues"] as const).map(clear => ({
			name: `${clear} cancels a pending follow-up with the correct cross-queue scope`,
			queue: "followUp" as const,
			cancel: (agent: Agent) => {
				agent.steer(independent);
				agent[clear]();
			},
			verify: (agent: Agent, mock: MockModel) => {
				expect(mock.calls).toHaveLength(0);
				expect(agent.peekFollowUpQueue()).toEqual([]);
				expect(agent.peekSteeringQueue()).toEqual(clear === "clearAllQueues" ? [] : [independent]);
			},
		})),
		{
			name: "queue replacement promotes a claimed follow-up without allowing its stale commit",
			queue: "followUp",
			cancel: agent => agent.replaceQueues([...agent.peekFollowUpQueue()], []),
			verify: async (agent, mock) => {
				expect(agent.peekFollowUpQueue()).toEqual([]);
				expect(userTexts(agent.peekSteeringQueue())).toEqual(["claimed"]);
				expect(await deliverUnprepared(agent, mock)).toEqual(["claimed"]);
			},
		},
		// The removal path peeks (the peek prepends the claimed batch), drops the target, and
		// installs the rest. The claim must not survive that and deliver it anyway.
		{
			name: "single-queue replacement cancels the live claim it filtered a message out of",
			queue: "followUp",
			cancel: (agent, claimed) =>
				agent.replaceQueue(
					"followUp",
					agent.peekFollowUpQueue().filter(message => message !== claimed),
				),
			verify: (agent, mock) => {
				expect(agent.peekFollowUpQueue()).toEqual([]);
				expect(sent(mock).flat()).not.toContain("claimed");
			},
		},
	])("$name", async ({ queue, cancel, verify }) => {
		const { mock, agent } = setup();
		const preparation = blockingPreparation(agent);
		const claimed = user("claimed");
		agent[queue](claimed);
		const outcome = (queue === "steer" ? agent.prompt("ordinary") : agent.continue()).catch(error => error);
		const signal = await preparation.started;
		cancel(agent, claimed);
		expect(signal.aborted).toBe(true);
		preparation.release();
		await outcome;

		expect(preparation.commits).toBe(0);
		await verify(agent, mock);
	});

	it("LIFO editor restoration removes claimed originals and preserves the rest of the batch", async () => {
		const { mock, agent } = setup({ followUpMode: "all" });
		const preparation = blockingPreparation(agent);
		const [first, second, later] = [user("first"), user("second"), user("later")];
		agent.followUp(first);
		agent.followUp(second);
		const outcome = agent.continue().catch(error => error);
		const signal = await preparation.started;
		agent.followUp(later);
		expect(agent.popLastFollowUp()).toBe(later);
		expect(signal.aborted).toBe(false);
		expect(agent.popLastFollowUp()).toBe(second);
		expect(signal.aborted).toBe(true);
		preparation.release();
		await outcome;

		expect(preparation.commits).toBe(0);
		expect(agent.peekFollowUpQueue()).toEqual([first]);
		expect(await deliverUnprepared(agent, mock)).toEqual(["first"]);
	});

	it("reset cancels a live preparation without contaminating a successor prompt", async () => {
		const { mock, agent } = setup();
		const preparation = blockingPreparation(agent, () => [user("stale")]);
		agent.steer(user("cancelled"));
		const oldRun = agent.prompt("old prompt");
		const signal = await preparation.started;
		agent.reset();
		expect(signal.aborted).toBe(true);
		agent.prepareQueuedMessages = undefined;
		await agent.prompt("new prompt");
		preparation.release();
		await oldRun;

		expect(preparation.commits).toBe(0);
		expect(sent(mock)).toEqual([["new prompt"]]);
		expect(agent.state.messages.map(message => message.role)).toEqual(["user", "assistant"]);
		expect(userTexts(agent.state.messages)).toEqual(["new prompt"]);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("aborting live follow-up preparation leaves the original for a later response", async () => {
		const { mock, agent } = setup();
		const preparation = blockingPreparation(agent);
		const original = user("follow-up");
		const tracked = trackQueueViews(agent);
		agent.followUp(original);
		const running = agent.prompt("ordinary");
		const signal = await preparation.started;
		agent.abort();
		expect(signal.aborted).toBe(true);
		preparation.release();
		await running;

		expect(preparation.commits).toBe(0);
		expect(mock.calls).toHaveLength(1);
		expect(userTexts(agent.state.messages)).toEqual(["ordinary"]);
		expect(agent.peekFollowUpQueue()).toEqual([original]);
		expect(tracked.latest()).toEqual(queueView(agent));
		expect(await deliverUnprepared(agent, mock)).toEqual(["ordinary", "follow-up"]);
		expect(occurrences(agent, original)).toBe(1);
		expectDrained(agent, tracked.latest());
	});

	it("preserves handlerless delivery, undefined preparations, and successful empty additions", async () => {
		const { mock, agent } = setup();
		agent.followUp(user("handlerless"));
		await agent.continue();
		agent.prepareQueuedMessages = () => undefined;
		agent.followUp(user("unchanged"));
		await agent.continue();
		agent.prepareQueuedMessages = () => ({ commit: () => [] });
		agent.followUp(user("empty additions"));
		await agent.continue();

		expect(sent(mock)).toEqual([
			["handlerless"],
			["handlerless", "unchanged"],
			["handlerless", "unchanged", "empty additions"],
		]);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("does not prepare a steering peek until the running tool reaches its delivery boundary", async () => {
		const toolStarted = Promise.withResolvers<void>();
		const releaseTool = Promise.withResolvers<void>();
		const parameters = type({});
		const queued = user("queued during tool");
		let preparations = 0;
		const tool: AgentTool<typeof parameters> = {
			name: "wait",
			label: "Wait",
			description: "Wait for release",
			parameters,
			async execute() {
				agent.steer(queued);
				toolStarted.resolve();
				await releaseTool.promise;
				return { content: [{ type: "text", text: "released" }], details: {} };
			},
		};
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "wait-1", name: "wait", arguments: {} }] },
				{ content: ["done"] },
			],
		});
		const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model, tools: [tool] } });
		agent.prepareQueuedMessages = () => {
			preparations++;
			return { commit: () => [user("prepared after tool")] };
		};
		const running = agent.prompt("start");
		await toolStarted.promise;
		expect(agent.peekSteeringQueue()).toEqual([queued]);
		expect(preparations).toBe(0);
		releaseTool.resolve();
		await running;

		expect(preparations).toBe(1);
		expect(sent(mock)[1]).toEqual(["start", "queued during tool", "prepared after tool"]);
		expect(mock.calls[1]!.context.messages.some(message => message.role === "toolResult")).toBe(true);
	});

	it("does not prepare a batch cleared by a before-dequeue gate", async () => {
		const { mock, agent } = setup();
		let preparations = 0;
		agent.prepareQueuedMessages = () => {
			preparations++;
			return { commit: () => [] };
		};
		agent.addBeforeQueuedMessageDequeueHook(() => agent.clearSteeringQueue());
		agent.steer(user("cancelled before claim"));

		await agent.prompt("ordinary");

		expect(preparations).toBe(0);
		expect(sent(mock)).toEqual([["ordinary"]]);
	});

	it("makes no provider call when an idle drain's follow-up is withdrawn before delivery", async () => {
		const { mock, agent } = setup();
		agent.replaceMessages([user("previous request")]);
		agent.followUp(user("withdrawn follow-up"));
		agent.addBeforeQueuedMessageDequeueHook(() => agent.clearFollowUpQueue());

		await agent.continue(undefined, { queuedOnly: true });
		expect(mock.calls).toHaveLength(0);

		await agent.continue();
		expect(sent(mock)).toEqual([["previous request"]]);
	});

	it("a cancelled commit retains originals and unwinds instead of immediately preparing them again", async () => {
		const { mock, agent } = setup();
		let preparations = 0;
		agent.prepareQueuedMessages = () => {
			preparations++;
			return { commit: () => undefined };
		};
		agent.steer(user("retry after cancellation"));
		await agent.prompt("ordinary");

		expect(preparations).toBe(1);
		expect(mock.calls).toHaveLength(0);
		expect(userTexts(agent.peekSteeringQueue())).toEqual(["retry after cancellation"]);
		expect(userTexts(agent.state.messages)).toEqual(["ordinary"]);
		expect(await deliverUnprepared(agent, mock)).toEqual(["ordinary", "retry after cancellation"]);
	});

	it("a throwing synchronous commit restores the idle claim rather than losing user work", async () => {
		const { mock, agent } = setup();
		const original = user("retry failed commit");
		agent.prepareQueuedMessages = () => ({
			commit: () => {
				throw new Error("commit failed");
			},
		});
		agent.followUp(original);

		await expect(agent.continue()).rejects.toThrow("commit failed");

		expect(agent.peekFollowUpQueue()).toEqual([original]);
		expect(mock.calls).toHaveLength(0);
		expect(await deliverUnprepared(agent, mock)).toEqual(["retry failed commit"]);
	});

	it("withdrawn batches stay out of the aborted run but a later run records them", async () => {
		// Esc between dequeue and the next model call: the aborted run records neither the withdrawn
		// input nor its prepared context (in the transcript or in agent_end), yet the same message
		// queued again is a later run's input.
		const { agent } = setup({ steeringMode: "all" });
		const [first, second, followUp] = [user("first steer"), user("second steer"), user("follow-up")];
		agent.setOnBeforeYield(() => {
			agent.setOnBeforeYield(undefined);
			agent.steer(first);
			agent.steer(second);
			agent.followUp(followUp);
		});
		agent.prepareQueuedMessages = messages => ({
			commit: () => [user(`context for ${userTexts(messages).join(" + ")}`)],
		});
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let calls = 0;
		const removeGate = agent.addBeforeModelCallHook(async () => {
			if (calls++ === 0) return;
			reached.resolve();
			await release.promise;
		});
		const ends: AgentMessage[][] = [];
		agent.subscribe(event => {
			if (event.type === "agent_end") ends.push(event.messages);
		});
		const running = agent.prompt("ordinary");
		await reached.promise;

		expect(agent.withdrawUndeliveredQueuedMessages()).toEqual({ steering: [first, second], followUp: [followUp] });
		agent.abort();
		release.resolve();
		await running;
		removeGate();

		expect(userTexts(agent.state.messages)).toEqual(["ordinary"]);
		expect(userTexts(ends[0]!)).toEqual(["ordinary"]);
		expect(agent.hasQueuedMessages()).toBe(false);

		agent.prepareQueuedMessages = undefined;
		agent.steer(first);
		await agent.continue();
		expect(userTexts(agent.state.messages)).toEqual(["ordinary", "first steer"]);
		expect(ends[1]).toContain(first);
	});
});

function heldFollowUpRun() {
	const followUp = user("follow-up");
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const { agent } = followUpRun(followUp);
	agent.addBeforeModelCallHook(async () => {
		if (agent.peekDeliveringMessages("followUp").length === 0) return;
		reached.resolve();
		await release.promise;
	});
	return { agent, followUp, reached: reached.promise, release: () => release.resolve() };
}

function throwingReleaseGate() {
	const claimed = new Set<AgentMessage>();
	const released: AgentMessage[] = [];
	const gate: QueuedMessageGate = {
		claim: (_queue, candidates) => {
			for (const message of candidates) claimed.add(message);
			return [];
		},
		release: messages => {
			for (const message of messages) {
				claimed.delete(message);
				released.push(message);
			}
			throw new Error("release failed");
		},
	};
	return { gate, claimed, released };
}

function attempt<T>(fn: () => T): T | string {
	try {
		return fn();
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

const settled = (running: Promise<unknown>) =>
	running.then(
		() => "resolved",
		(error: unknown) => (error instanceof Error ? error.message : String(error)),
	);

function preparationUntilAbort(agent: Agent): Promise<void> {
	const preparing = Promise.withResolvers<void>();
	agent.prepareQueuedMessages = async (_messages, signal) => {
		preparing.resolve();
		const aborted = Promise.withResolvers<void>();
		signal.addEventListener("abort", () => aborted.resolve(), { once: true });
		await aborted.promise;
		return undefined;
	};
	return preparing.promise;
}

function reentrantGate(
	gate: QueuedMessageGate,
	reenter: () => void,
	on: "claim" | "release" = "release",
): QueuedMessageGate {
	let reentered = false;
	const reenterOnce = () => {
		if (reentered) return;
		reentered = true;
		reenter();
	};
	return {
		claim: (queue, candidates) => {
			const veto = gate.claim(queue, candidates);
			if (on === "claim") reenterOnce();
			return veto;
		},
		release: messages => {
			if (on === "release") reenterOnce();
			gate.release(messages);
		},
	};
}

function trackingGate(vetoed?: AgentMessage) {
	const claimed = new Set<AgentMessage>();
	const released: AgentMessage[] = [];
	const gate: QueuedMessageGate = {
		claim: (_queue, candidates) => {
			for (const message of candidates) if (message !== vetoed) claimed.add(message);
			return candidates.filter(message => message === vetoed);
		},
		release: messages => {
			for (const message of messages) {
				claimed.delete(message);
				released.push(message);
			}
		},
	};
	return { gate, claimed, released };
}

function abortThenReset(agent: Agent): void {
	agent.abort();
	agent.reset();
}

function followUpRun(followUp: AgentMessage) {
	const mock = createMockModel({
		handler: async () => {
			if (mock.calls.length === 1) agent.followUp(followUp);
			return { content: [`answer ${mock.calls.length}`] };
		},
	});
	const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model } });
	return { mock, agent };
}

describe("queued message gate", () => {
	it("drops the candidates it vetoes and delivers the recomputed batch", async () => {
		const { mock, agent } = readySetup();
		const [first, second] = [user("first"), user("second")];
		const candidates: AgentMessage[][] = [];
		const released: AgentMessage[] = [];
		agent.queuedMessageGate = {
			claim: (queue, batch) => {
				expect(queue).toBe("followUp");
				candidates.push([...batch]);
				return batch.filter(message => message === first);
			},
			release: messages => released.push(...messages),
		};
		agent.followUp(first);
		agent.followUp(second);

		await agent.continue();

		expect(candidates).toEqual([[first], [second]]);
		expect(released).toEqual([]);
		expect(sent(mock)).toEqual([["second"]]);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("releases what it claimed when the final batch no longer holds it", async () => {
		const { mock, agent } = readySetup();
		const [lead, vetoed, tail] = [user("lead"), user("vetoed"), user("tail")];
		// One delivery unit while `vetoed` sits between the others; `lead` and `tail` alone are separate units.
		agent.setQueuedMessageGrouping((previous, next) => (previous === lead && next === vetoed) || previous === vetoed);
		const released: AgentMessage[] = [];
		agent.queuedMessageGate = {
			claim: (_queue, batch) => batch.filter(message => message === vetoed),
			release: messages => released.push(...messages),
		};
		agent.followUp(lead);
		agent.followUp(vetoed);
		agent.followUp(tail);

		await agent.continue();

		expect(released).toEqual([tail]);
		expect(sent(mock)).toEqual([["lead"], ["lead", "tail"]]);
	});

	it("a throwing release of claims the final batch no longer holds still delivers that batch", async () => {
		const { mock, agent } = readySetup();
		const [lead, vetoed, tail] = [user("lead"), user("vetoed"), user("tail")];
		agent.setQueuedMessageGrouping((previous, next) => (previous === lead && next === vetoed) || previous === vetoed);
		agent.queuedMessageGate = {
			claim: (_queue, batch) => batch.filter(message => message === vetoed),
			release: () => {
				throw new Error("release failed");
			},
		};
		agent.followUp(lead);
		agent.followUp(vetoed);
		agent.followUp(tail);

		const outcome = await settled(agent.continue());

		expect({ outcome, sent: sent(mock), queued: userTexts(agent.peekFollowUpQueue()) }).toEqual({
			outcome: "resolved",
			sent: [["lead"], ["lead", "tail"]],
			queued: [],
		});
	});

	it("a throwing release still puts the follow-up an aborted run did not send back in its queue", async () => {
		const { agent, followUp, reached, release } = heldFollowUpRun();
		agent.queuedMessageGate = throwingReleaseGate().gate;
		const running = agent.prompt("first");
		await reached;
		agent.abort();
		release();

		expect({ outcome: await settled(running), queued: agent.peekFollowUpQueue() }).toEqual({
			outcome: "resolved",
			queued: [followUp],
		});
		await agent.waitForIdle();
	});

	it("a throwing release still reports a failed run's own error and puts the steer it took back in its queue", async () => {
		const { mock, agent } = setup();
		agent.queuedMessageGate = throwingReleaseGate().gate;
		const steer = user("steer");
		// The late steering poll takes this input before the stop-boundary aside poll fails.
		agent.setOnBeforeYield(() => {
			agent.setOnBeforeYield(undefined);
			agent.steer(steer);
		});
		agent.setAsideMessageProvider(boundary => {
			if (boundary === "stop") throw new Error("aside failed");
			return [];
		});

		const outcome = await settled(agent.prompt("first"));

		expect({
			outcome,
			error: agent.state.error,
			steering: agent.peekSteeringQueue(),
			recorded: userTexts(agent.state.messages),
			sent: sent(mock),
		}).toEqual({
			outcome: "resolved",
			error: "aside failed",
			steering: [steer],
			recorded: ["first"],
			sent: [["first"]],
		});
	});

	it("a throwing release still puts back a batch whose preparation failed and reports the preparation's error", async () => {
		const { mock, agent } = readySetup();
		const first = user("first");
		agent.queuedMessageGate = throwingReleaseGate().gate;
		agent.prepareQueuedMessages = () => {
			throw new Error("prepare failed");
		};
		agent.followUp(first);

		const outcome = await settled(agent.continue());

		expect({ outcome, queued: agent.peekFollowUpQueue(), requests: mock.calls.length }).toEqual({
			outcome: "prepare failed",
			queued: [first],
			requests: 0,
		});
	});

	it("withdrawing with a throwing release still hands back the follow-up the run took", async () => {
		const { agent, followUp, reached, release } = heldFollowUpRun();
		agent.queuedMessageGate = throwingReleaseGate().gate;
		const running = agent.prompt("first");
		await reached;
		const withdrawn = attempt(() => agent.withdrawUndeliveredQueuedMessages());
		agent.abort();
		release();
		await running;

		expect({ withdrawn, queued: agent.peekFollowUpQueue(), recorded: userTexts(agent.state.messages) }).toEqual({
			withdrawn: { steering: [], followUp: [followUp] },
			queued: [],
			recorded: ["first"],
		});
	});

	it("a reset leaves the claim of the follow-up an aborted run took to that run, which releases it once when it ends, also when the release throws", async () => {
		const { agent, reached, release } = heldFollowUpRun();
		const { gate, claimed, released } = throwingReleaseGate();
		agent.queuedMessageGate = gate;
		const running = agent.prompt("first");
		await reached;
		agent.abort();
		const reset = attempt(() => agent.reset());
		const releasedAtReset = [...released];
		release();
		const outcome = await settled(running);

		expect({
			reset,
			outcome,
			releasedAtReset,
			claimed: [...claimed],
			released: userTexts(released),
			queued: agent.peekFollowUpQueue(),
		}).toEqual({
			reset: undefined,
			outcome: "resolved",
			releasedAtReset: [],
			claimed: [],
			released: ["follow-up"],
			queued: [],
		});
	});

	it("a run's end releases a taken claim once when its release callback resets the agent, and requeues nothing", async () => {
		const { agent, reached, release } = heldFollowUpRun();
		const { gate, claimed, released } = throwingReleaseGate();
		let resetDuringRelease = false;
		agent.queuedMessageGate = {
			claim: gate.claim,
			release: messages => {
				if (!resetDuringRelease) {
					resetDuringRelease = true;
					agent.reset();
				}
				gate.release(messages);
			},
		};
		const running = agent.prompt("first");
		await reached;
		agent.abort();
		agent.reset();
		release();
		await running;

		expect({ claimed: [...claimed], released: userTexts(released), queued: agent.peekFollowUpQueue() }).toEqual({
			claimed: [],
			released: ["follow-up"],
			queued: [],
		});
	});

	it.each<{ path: string; run: (gate: QueuedMessageGate) => Promise<Agent>; queued: string[] }>([
		{
			path: "a throwing release at run end and a reset",
			async run(gate) {
				const { agent, reached, release } = heldFollowUpRun();
				agent.queuedMessageGate = gate;
				const running = settled(agent.prompt("first"));
				await reached;
				agent.abort();
				release();
				await running;
				attempt(() => agent.reset());
				return agent;
			},
			queued: [],
		},
		{
			path: "a withdraw and the preparation's own cancellation",
			async run(gate) {
				const { agent } = readySetup();
				agent.queuedMessageGate = gate;
				const preparing = preparationUntilAbort(agent);
				agent.followUp(user("follow-up"));
				const running = settled(agent.continue());
				await preparing;
				agent.withdrawUndeliveredQueuedMessages();
				agent.abort();
				await running;
				return agent;
			},
			queued: ["follow-up"],
		},
		{
			path: "a reset while a preparation holds the batch",
			async run(gate) {
				const { agent } = readySetup();
				agent.queuedMessageGate = gate;
				const preparing = preparationUntilAbort(agent);
				agent.followUp(user("follow-up"));
				const running = settled(agent.continue());
				await preparing;
				attempt(() => agent.reset());
				await running;
				return agent;
			},
			queued: [],
		},
		{
			path: "a run-end release after a reset whose callback withdraws",
			async run(gate) {
				const { agent, reached, release } = heldFollowUpRun();
				agent.queuedMessageGate = reentrantGate(gate, () => agent.withdrawUndeliveredQueuedMessages());
				const running = settled(agent.prompt("first"));
				await reached;
				agent.abort();
				attempt(() => agent.reset());
				release();
				await running;
				return agent;
			},
			queued: [],
		},
		{
			path: "a run-end release whose callback resets",
			async run(gate) {
				const { agent, reached, release } = heldFollowUpRun();
				agent.queuedMessageGate = reentrantGate(gate, () => agent.reset());
				const running = settled(agent.prompt("first"));
				await reached;
				agent.abort();
				release();
				await running;
				return agent;
			},
			queued: [],
		},
		{
			path: "a withdraw whose release callback resets",
			async run(gate) {
				const { agent, reached, release } = heldFollowUpRun();
				agent.queuedMessageGate = reentrantGate(gate, () => abortThenReset(agent));
				const running = settled(agent.prompt("first"));
				await reached;
				attempt(() => agent.withdrawUndeliveredQueuedMessages());
				agent.abort();
				release();
				await running;
				return agent;
			},
			queued: [],
		},
		{
			path: "a preparation's cancellation whose release callback resets",
			async run(gate) {
				const { agent } = readySetup();
				agent.queuedMessageGate = reentrantGate(gate, () => agent.reset());
				const preparing = preparationUntilAbort(agent);
				agent.followUp(user("follow-up"));
				const running = settled(agent.continue());
				await preparing;
				agent.abort();
				await running;
				return agent;
			},
			queued: [],
		},
	])(
		"no claim is released twice or left claimed, and no input from before a reset is queued again, after $path",
		async ({ run, queued }) => {
			const { gate, claimed, released } = throwingReleaseGate();
			const agent = await run(gate);

			expect({
				claimed: [...claimed],
				released: userTexts(released),
				queued: userTexts([...agent.peekSteeringQueue(), ...agent.peekFollowUpQueue()]),
			}).toEqual({ claimed: [], released: ["follow-up"], queued });
		},
	);

	it("a pop whose release callback resets the agent returns nothing from before the reset", async () => {
		const { agent } = readySetup();
		const { gate, claimed, released } = throwingReleaseGate();
		agent.queuedMessageGate = reentrantGate(gate, () => abortThenReset(agent));
		const preparing = preparationUntilAbort(agent);
		agent.followUp(user("follow-up"));
		const running = settled(agent.continue());
		await preparing;
		const popped = agent.popLastFollowUp();
		await running;

		expect({
			popped,
			queued: agent.peekFollowUpQueue(),
			claimed: [...claimed],
			released: userTexts(released),
		}).toEqual({ popped: undefined, queued: [], claimed: [], released: ["follow-up"] });
	});

	it("a claim callback that aborts and resets delivers and requeues nothing from before the reset, and keeps input it queues after", async () => {
		const [followUp, fresh] = [user("follow-up"), user("fresh")];
		const { mock, agent } = followUpRun(followUp);
		const { gate, claimed, released } = trackingGate();
		agent.queuedMessageGate = reentrantGate(
			gate,
			() => {
				abortThenReset(agent);
				agent.followUp(fresh);
			},
			"claim",
		);

		await settled(agent.prompt("first"));

		expect({
			sent: sent(mock),
			recorded: userTexts(agent.state.messages),
			queued: userTexts(agent.peekFollowUpQueue()),
			claimed: userTexts([...claimed]),
			released: userTexts(released),
		}).toEqual({ sent: [["first"]], recorded: [], queued: ["fresh"], claimed: [], released: ["follow-up"] });
	});

	it("a claim callback that aborts, resets and queues the claimed follow-up again keeps it queued and undelivered", async () => {
		const followUp = user("follow-up");
		const { mock, agent } = followUpRun(followUp);
		const { gate, claimed, released } = trackingGate();
		agent.queuedMessageGate = reentrantGate(
			gate,
			() => {
				abortThenReset(agent);
				agent.followUp(followUp);
			},
			"claim",
		);

		await settled(agent.prompt("first"));

		expect({
			sent: sent(mock),
			recorded: userTexts(agent.state.messages),
			queued: userTexts(agent.peekFollowUpQueue()),
			claimed: userTexts([...claimed]),
			released: userTexts(released),
		}).toEqual({ sent: [["first"]], recorded: [], queued: ["follow-up"], claimed: [], released: ["follow-up"] });
	});

	it("a stale-claim release callback that aborts and resets delivers and requeues nothing from before the reset, and keeps input it queues after", async () => {
		const { mock, agent } = readySetup();
		const [lead, vetoed, tail, fresh] = [user("lead"), user("vetoed"), user("tail"), user("fresh")];
		agent.setQueuedMessageGrouping((previous, next) => (previous === lead && next === vetoed) || previous === vetoed);
		const { gate, claimed, released } = trackingGate(vetoed);
		agent.queuedMessageGate = reentrantGate(gate, () => {
			abortThenReset(agent);
			agent.followUp(fresh);
		});
		agent.followUp(lead);
		agent.followUp(vetoed);
		agent.followUp(tail);

		await settled(agent.continue(undefined, { queuedOnly: true }));

		expect({
			sent: sent(mock),
			queued: userTexts(agent.peekFollowUpQueue()),
			claimed: userTexts([...claimed]),
			released: userTexts(released),
		}).toEqual({ sent: [], queued: ["fresh"], claimed: [], released: ["tail", "lead"] });
	});

	it("moving follow-ups to steering puts none from before a reset its release callback made into the steering queue", async () => {
		const { agent } = readySetup();
		const { gate, claimed, released } = trackingGate();
		agent.queuedMessageGate = reentrantGate(gate, () => abortThenReset(agent));
		const preparing = preparationUntilAbort(agent);
		agent.followUp(user("follow-up"));
		const running = settled(agent.continue());
		await preparing;
		agent.moveFollowUpsToSteering([], [user("promoted")]);
		await running;

		expect({
			steering: userTexts(agent.peekSteeringQueue()),
			followUp: userTexts(agent.peekFollowUpQueue()),
			claimed: userTexts([...claimed]),
			released: userTexts(released),
		}).toEqual({ steering: [], followUp: [], claimed: [], released: ["follow-up"] });
	});

	it.each<{
		edit: string;
		queue: "steering" | "followUp";
		during: (agent: Agent) => void;
		requests: string[][];
		released: string[];
	}>([
		{
			edit: "clears the queue and queues a new follow-up",
			queue: "followUp",
			during: agent => {
				agent.clearFollowUpQueue();
				agent.followUp(user("c"));
			},
			requests: [["c"]],
			released: ["a"],
		},
		{
			edit: "replaces the queue",
			queue: "followUp",
			during: agent => agent.replaceQueue("followUp", [user("c"), user("d")]),
			requests: [["c"], ["c", "d"]],
			released: ["a"],
		},
		{
			edit: "replaces the queue without the claimed follow-up",
			queue: "followUp",
			during: agent =>
				agent.replaceQueue(
					"followUp",
					agent.peekFollowUpQueue().filter(message => userTexts([message])[0] !== "a"),
				),
			requests: [["b"]],
			released: ["a"],
		},
		{
			edit: "moves the second queued steer to the front",
			queue: "steering",
			during: agent => agent.prioritizeSteering(agent.peekSteeringQueue().slice(1)),
			requests: [["a"], ["a", "b"]],
			released: [],
		},
	])(
		"a claim callback that $edit gets only what it left queued delivered, each entry once",
		async ({ queue, during, requests, released: releasedTexts }) => {
			const { mock, agent } = readySetup();
			const { gate, released } = trackingGate();
			agent.queuedMessageGate = reentrantGate(gate, () => during(agent), "claim");
			for (const text of ["a", "b"]) {
				if (queue === "steering") agent.steer(user(text));
				else agent.followUp(user(text));
			}

			await agent.continue(undefined, { queuedOnly: true });
			await agent.continue(undefined, { queuedOnly: true });

			expect({ sent: sent(mock), queued: agent.hasQueuedMessages(), released: userTexts(released) }).toEqual({
				sent: requests,
				queued: false,
				released: releasedTexts,
			});
		},
	);

	it("a claim callback that moves one of two queued copies of a follow-up gets two deliveries, not three", async () => {
		const { mock, agent } = readySetup({ followUpMode: "all" });
		const twice = user("twice");
		const { gate, released } = trackingGate();
		agent.queuedMessageGate = reentrantGate(gate, () => agent.moveFollowUpsToSteering([twice], [twice]), "claim");
		agent.followUp(twice);
		agent.followUp(twice);

		await agent.continue(undefined, { queuedOnly: true });
		await agent.continue(undefined, { queuedOnly: true });

		// The moved copy joins the same request through the run's first steering poll.
		expect({ sent: sent(mock), queued: agent.hasQueuedMessages(), released: userTexts(released) }).toEqual({
			sent: [["twice", "twice"]],
			queued: false,
			released: [],
		});
	});

	it("a claim callback that also removes the message it vetoes keeps it out of the delivery", async () => {
		const { mock, agent } = readySetup({ followUpMode: "all" });
		const [kept, vetoed] = [user("kept"), user("vetoed")];
		const { gate, released } = trackingGate(vetoed);
		agent.queuedMessageGate = reentrantGate(gate, () => agent.replaceQueue("followUp", [kept]), "claim");
		agent.followUp(kept);
		agent.followUp(vetoed);

		await agent.continue(undefined, { queuedOnly: true });

		expect({ sent: sent(mock), queued: agent.hasQueuedMessages(), released: userTexts(released) }).toEqual({
			sent: [["kept"]],
			queued: false,
			released: [],
		});
	});

	it("a claim callback that vetoes, aborts and resets, then queues the vetoed message again keeps it queued", async () => {
		const { mock, agent } = readySetup();
		const vetoed = user("vetoed");
		const { gate, released } = trackingGate(vetoed);
		agent.queuedMessageGate = reentrantGate(
			gate,
			() => {
				abortThenReset(agent);
				agent.followUp(vetoed);
			},
			"claim",
		);
		agent.followUp(vetoed);

		await settled(agent.continue(undefined, { queuedOnly: true }));

		expect({ sent: sent(mock), queued: userTexts(agent.peekFollowUpQueue()), released: userTexts(released) }).toEqual(
			{
				sent: [],
				queued: ["vetoed"],
				released: [],
			},
		);
	});

	it("a claim callback that moves the claimed follow-up to steering gets it delivered once, from steering", async () => {
		const { mock, agent } = readySetup();
		const moved = user("moved");
		const { gate, released } = trackingGate();
		agent.queuedMessageGate = reentrantGate(gate, () => agent.moveFollowUpsToSteering([], [moved]), "claim");
		agent.followUp(moved);

		await agent.continue(undefined, { queuedOnly: true });
		await agent.continue(undefined, { queuedOnly: true });

		expect({ sent: sent(mock), queued: agent.hasQueuedMessages(), released: userTexts(released) }).toEqual({
			sent: [["moved"]],
			queued: false,
			released: ["moved"],
		});
	});

	it("a claim callback that pops a batch entry keeps that entry out of the delivery", async () => {
		const { mock, agent } = readySetup({ followUpMode: "all" });
		const { gate, released } = trackingGate();
		let popped: AgentMessage | undefined;
		agent.queuedMessageGate = reentrantGate(
			gate,
			() => {
				popped = agent.popLastFollowUp();
			},
			"claim",
		);
		agent.followUp(user("kept"));
		agent.followUp(user("popped"));

		await agent.continue(undefined, { queuedOnly: true });

		expect({
			popped: userTexts(popped ? [popped] : []),
			sent: sent(mock),
			queued: agent.hasQueuedMessages(),
			released: userTexts(released),
		}).toEqual({ popped: ["popped"], sent: [["kept"]], queued: false, released: ["popped"] });
	});

	it("a stale-claim release callback that pops gets nothing the batch delivers", async () => {
		const { mock, agent } = readySetup({ followUpMode: "all" });
		const [kept, vetoedFirst, vetoedLater] = [user("kept"), user("vetoed first"), user("vetoed later")];
		const released: AgentMessage[] = [];
		let claims = 0;
		let popped: AgentMessage | undefined;
		// The second pass vetoes what the first claimed, so its release is the stale-claim release.
		agent.queuedMessageGate = {
			claim: (_queue, candidates) => {
				const vetoed = ++claims === 1 ? vetoedFirst : claims === 2 ? vetoedLater : undefined;
				return candidates.filter(message => message === vetoed);
			},
			release: messages => {
				popped ??= agent.popLastFollowUp();
				released.push(...messages);
			},
		};
		agent.followUp(kept);
		agent.followUp(vetoedFirst);
		agent.followUp(vetoedLater);

		await agent.continue(undefined, { queuedOnly: true });

		expect({
			popped: userTexts(popped ? [popped] : []),
			sent: sent(mock),
			queued: agent.hasQueuedMessages(),
			released: userTexts(released),
		}).toEqual({ popped: [], sent: [["kept"]], queued: false, released: ["vetoed later"] });
	});

	it("a grouping predicate that breaks its contract by aborting and resetting gets nothing from before the reset delivered or requeued", async () => {
		const { mock, agent } = readySetup();
		const fresh = user("fresh");
		let reentered = false;
		agent.setQueuedMessageGrouping(() => {
			if (!reentered) {
				reentered = true;
				abortThenReset(agent);
				agent.followUp(fresh);
			}
			return false;
		});
		const { gate, claimed, released } = trackingGate();
		agent.queuedMessageGate = gate;
		agent.followUp(user("first"));
		agent.followUp(user("second"));

		await settled(agent.continue(undefined, { queuedOnly: true }));

		expect({
			sent: sent(mock),
			queued: userTexts(agent.peekFollowUpQueue()),
			claimed: userTexts([...claimed]),
			released: userTexts(released),
		}).toEqual({ sent: [], queued: ["fresh"], claimed: [], released: [] });
	});

	it("each acquisition is consumed by recording or released once, never both", async () => {
		const { agent } = readySetup({ followUpMode: "all" });
		const messages: AgentMessage[] = [user("first queued"), user("second queued")];
		const acquired: AgentMessage[] = [];
		const recorded: AgentMessage[] = [];
		const released: AgentMessage[] = [];
		agent.queuedMessageGate = {
			claim: (_queue, candidates) => {
				acquired.push(...candidates);
				return [];
			},
			release: messages => released.push(...messages),
		};
		agent.subscribe(event => {
			if (event.type === "message_end" && messages.includes(event.message)) recorded.push(event.message);
		});
		let resetWhileRecording = false;
		agent.onQueueChange(() => {
			if (resetWhileRecording || !agent.state.messages.includes(messages[0])) return;
			resetWhileRecording = true;
			abortThenReset(agent);
		});
		for (const message of messages) agent.followUp(message);

		const outcome = await settled(agent.continue());

		expect({
			outcome,
			resetWhileRecording,
			acquired,
			settlements: messages.map(message => [...recorded, ...released].filter(entry => entry === message).length),
			queued: agent.hasQueuedMessages(),
			undelivered: agent.peekUndeliveredQueuedMessages(),
		}).toEqual({
			outcome: "resolved",
			resetWhileRecording: true,
			acquired: messages,
			settlements: [1, 1],
			queued: false,
			undelivered: [],
		});
	});

	it("an abort and a reset during a run hide the taken input at once, release its claim once at the run's end, and requeue nothing", async () => {
		const { agent, followUp, reached, release } = heldFollowUpRun();
		const { gate, claimed, released } = trackingGate();
		agent.queuedMessageGate = gate;
		const running = agent.prompt("first");
		await reached;
		abortThenReset(agent);
		try {
			expect({
				undelivered: agent.peekUndeliveredQueuedMessages(),
				delivering: agent.peekDeliveringMessages(),
				liveSteered: agent.peekLiveSteeredMessages(),
				withdrawn: agent.withdrawUndeliveredQueuedMessages(),
				released: [...released],
			}).toEqual({
				undelivered: [],
				delivering: [],
				liveSteered: [],
				withdrawn: { steering: [], followUp: [] },
				released: [],
			});
		} finally {
			release();
		}
		const outcome = await settled(running);

		expect({
			outcome,
			claimed: [...claimed],
			released,
			queues: queueView(agent),
			recordedFollowUp: agent.state.messages.includes(followUp),
		}).toEqual({
			outcome: "resolved",
			claimed: [],
			released: [followUp],
			queues: EMPTY_VIEW,
			recordedFollowUp: false,
		});
		await agent.waitForIdle();
	});

	it("an old run's held claim and a successor's acquisition of the same message are settled each by its own run", async () => {
		const followUp = user("follow-up");
		const { agent } = followUpRun(followUp);
		const held = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		let holding = false;
		agent.addBeforeModelCallHook(async () => {
			if (holding || agent.peekDeliveringMessages("followUp").length === 0) return;
			holding = true;
			held.resolve();
			await resume.promise;
		});
		const { gate, released } = trackingGate();
		agent.queuedMessageGate = gate;
		const oldRun = agent.prompt("first");
		await held.promise;
		abortThenReset(agent);
		agent.followUp(followUp);
		const successorOutcome = await settled(agent.continue(undefined, { queuedOnly: true }));
		try {
			expect(released).toEqual([]);
		} finally {
			resume.resolve();
		}
		const oldOutcome = await settled(oldRun);

		expect({
			successorOutcome,
			oldOutcome,
			released,
			recorded: occurrences(agent, followUp),
			queues: queueView(agent),
			undelivered: agent.peekUndeliveredQueuedMessages(),
		}).toEqual({
			successorOutcome: "resolved",
			oldOutcome: "resolved",
			released: [followUp],
			recorded: 1,
			queues: EMPTY_VIEW,
			undelivered: [],
		});
	});

	it("an old continuation owns input it acquires after a reset while a successor runs", async () => {
		const { agent } = readySetup();
		const oldDequeuing = Promise.withResolvers<void>();
		const resumeOld = Promise.withResolvers<void>();
		const successorPreparing = Promise.withResolvers<void>();
		const resumeSuccessor = Promise.withResolvers<void>();
		let heldDequeue = false;
		agent.addBeforeQueuedMessageDequeueHook(async () => {
			if (heldDequeue) return;
			heldDequeue = true;
			oldDequeuing.resolve();
			await resumeOld.promise;
		});
		agent.addBeforeModelCallHook(async () => {
			successorPreparing.resolve();
			await resumeSuccessor.promise;
		});
		const { gate, claimed, released } = trackingGate();
		agent.queuedMessageGate = gate;
		agent.followUp(user("initial"));
		const old = agent.continue();
		await oldDequeuing.promise;
		agent.reset();
		const successor = agent.prompt("successor");
		await successorPreparing.promise;
		const fresh = user("fresh");
		agent.followUp(fresh);
		resumeOld.resolve();
		const oldOutcome = await settled(old);

		try {
			expect({
				oldOutcome,
				claimed: [...claimed],
				released,
				followUp: agent.peekFollowUpQueue(),
				delivering: agent.peekDeliveringMessages(),
			}).toEqual({
				oldOutcome: "resolved",
				claimed: [],
				released: [fresh],
				followUp: [fresh],
				delivering: [],
			});
		} finally {
			agent.abort();
			resumeSuccessor.resolve();
			await successor;
		}
	});

	it("withdrawing two current-generation acquisitions under different runs records neither released occurrence", async () => {
		const { agent } = readySetup();
		const m = user("shared");
		const oldDequeuing = Promise.withResolvers<void>();
		const resumeOld = Promise.withResolvers<void>();
		const successorPreparing = Promise.withResolvers<void>();
		const resumeSuccessor = Promise.withResolvers<void>();
		const withdrawalChecked = Promise.withResolvers<void>();
		const acquired: AgentMessage[] = [];
		const released: AgentMessage[] = [];
		const terminals: AgentMessage[][] = [];
		let heldDequeue = false;
		let withdrew = false;
		let oldFinished = false;
		let successorFinished = false;
		agent.queuedMessageGate = {
			claim: (_queue, messages) => {
				acquired.push(...messages);
				return [];
			},
			release: messages => released.push(...messages),
		};
		agent.subscribe(event => {
			if (event.type === "agent_end") terminals.push([...event.messages]);
		});
		agent.addBeforeQueuedMessageDequeueHook(async () => {
			if (heldDequeue) return;
			heldDequeue = true;
			oldDequeuing.resolve();
			await resumeOld.promise;
		});
		agent.addBeforeModelCallHook(async () => {
			successorPreparing.resolve();
			await resumeSuccessor.promise;
		});
		agent.onQueueChange(() => {
			if (withdrew || agent.peekDeliveringMessages("followUp").length !== 2) return;
			withdrew = true;
			const withdrawn = agent.withdrawUndeliveredQueuedMessages();
			agent.abort();
			try {
				expect({
					oldFinished,
					successorFinished,
					acquired,
					withdrawn,
					released,
					delivering: agent.peekDeliveringMessages(),
					recorded: occurrences(agent, m),
				}).toEqual({
					oldFinished: false,
					successorFinished: false,
					acquired: [m, m],
					withdrawn: { steering: [], followUp: [m, m] },
					released: [m, m],
					delivering: [],
					recorded: 0,
				});
				withdrawalChecked.resolve();
			} catch (error) {
				withdrawalChecked.reject(error);
			}
		});
		agent.followUp(user("initial"));
		const old = agent.continue().finally(() => {
			oldFinished = true;
		});
		await oldDequeuing.promise;
		agent.reset();
		agent.followUp(m);
		const successor = agent.continue().finally(() => {
			successorFinished = true;
		});
		try {
			await successorPreparing.promise;
			agent.followUp(m);
			resumeOld.resolve();
			await withdrawalChecked.promise;
			expect(await settled(old)).toBe("resolved");
			expect({ successorFinished, released, recorded: occurrences(agent, m) }).toEqual({
				successorFinished: false,
				released: [m, m],
				recorded: 0,
			});
			resumeSuccessor.resolve();
			expect(await settled(successor)).toBe("resolved");
			expect({
				released,
				recorded: occurrences(agent, m),
				terminalOccurrences: terminals.flat().filter(message => message === m).length,
				followUp: agent.peekFollowUpQueue(),
			}).toEqual({ released: [m, m], recorded: 0, terminalOccurrences: 0, followUp: [] });
		} finally {
			agent.abort();
			resumeOld.resolve();
			resumeSuccessor.resolve();
			await Promise.all([settled(old), settled(successor)]);
		}
	});

	it.each([{ withdraw: true }, { withdraw: false }])(
		"a recorded acquisition keeps its terminal position when a later acquisition is aborted (withdraw: $withdraw)",
		async ({ withdraw }) => {
			const m = user("shared");
			const reached = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const acquired: AgentMessage[] = [];
			const released: AgentMessage[] = [];
			const recorded: AgentMessage[] = [];
			const terminals: AgentMessage[][] = [];
			const mock = createMockModel({
				handler: () => {
					if (mock.calls.length === 1) agent.followUp(m);
					return { content: [`answer ${mock.calls.length}`] };
				},
			});
			const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model } });
			const ready = createAssistantMessage([{ type: "text", text: "ready" }]);
			agent.replaceMessages([ready]);
			agent.queuedMessageGate = {
				claim: (_queue, messages) => {
					acquired.push(...messages);
					return [];
				},
				release: messages => released.push(...messages),
			};
			agent.subscribe(event => {
				if (event.type === "message_end") recorded.push(event.message);
				if (event.type === "agent_end") terminals.push([...event.messages]);
			});
			agent.addBeforeModelCallHook(async () => {
				if (mock.calls.length !== 1) return;
				reached.resolve();
				await resume.promise;
			});
			agent.followUp(m);
			const running = agent.continue();
			try {
				await reached.promise;
				const withdrawn = withdraw ? agent.withdrawUndeliveredQueuedMessages() : undefined;
				agent.abort();
				expect({
					acquired,
					withdrawn,
					released,
					recorded: userTexts(agent.state.messages),
					terminalMessages: terminals,
					delivering: agent.peekDeliveringMessages(),
				}).toEqual({
					acquired: [m, m],
					withdrawn: withdraw ? { steering: [], followUp: [m] } : undefined,
					released: withdraw ? [m] : [],
					recorded: ["shared"],
					terminalMessages: [],
					delivering: withdraw ? [] : [m],
				});
				resume.resolve();
				expect(await settled(running)).toBe("resolved");
				expect({
					released,
					transcript: occurrenceOrder(agent.state.messages, m),
					terminalOrder: terminals.map(messages => occurrenceOrder(messages, m)),
					recordedOccurrences: recorded.filter(message => message === m).length,
					followUp: agent.peekFollowUpQueue(),
					delivering: agent.peekDeliveringMessages(),
				}).toEqual({
					released: [m],
					transcript: ["ready", "m", "answer 1", "aborted"],
					terminalOrder: [["m", "answer 1", "aborted"]],
					recordedOccurrences: 1,
					followUp: withdraw ? [] : [m],
					delivering: [],
				});
			} finally {
				agent.abort();
				resume.resolve();
				await settled(running);
			}
		},
	);

	it("withdrawing a batch's later follow-up while its provider call aborts keeps it out of agent_end and the transcript", async () => {
		const [kept, withdrawn] = [user("kept"), user("withdrawn")];
		const aborted = Promise.withResolvers<void>();
		const mock = createMockModel({
			handler: async () => {
				await aborted.promise;
				return { content: ["late answer"], delayMs: 60_000 };
			},
		});
		const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model }, followUpMode: "all" });
		const ready = createAssistantMessage([{ type: "text", text: "ready" }]);
		agent.replaceMessages([ready]);
		const released: AgentMessage[] = [];
		agent.queuedMessageGate = { claim: () => [], release: messages => released.push(...messages) };
		const terminals: AgentMessage[][] = [];
		agent.subscribe(event => {
			if (event.type === "agent_end") terminals.push([...event.messages]);
		});
		let withdrew = false;
		let returned: { steering: AgentMessage[]; followUp: AgentMessage[] } | undefined;
		agent.onQueueChange(() => {
			if (withdrew || !agent.state.messages.includes(kept)) return;
			withdrew = true;
			returned = agent.withdrawUndeliveredQueuedMessages();
			agent.abort();
			aborted.resolve();
		});
		agent.followUp(kept);
		agent.followUp(withdrawn);

		const outcome = await settled(agent.continue());

		const reply = agent.state.messages.at(-1);
		if (reply?.role !== "assistant") throw new Error(`expected the aborted reply last, got ${reply?.role}`);
		expect({
			outcome,
			returned,
			released,
			stopReason: reply.stopReason,
			transcript: agent.state.messages,
			followUp: agent.peekFollowUpQueue(),
		}).toEqual({
			outcome: "resolved",
			returned: { steering: [], followUp: [withdrawn] },
			released: [withdrawn],
			stopReason: "aborted",
			transcript: [ready, kept, reply],
			followUp: [],
		});
		expect(terminals).toEqual([[kept, reply]]);
	});

	it("input a superseded run is still taking when its event consumer exits is settled exactly once", async () => {
		const [trigger, fresh] = [user("trigger"), user("fresh")];
		const freshSent = Promise.withResolvers<void>();
		const freshReleased = Promise.withResolvers<void>();
		const mock = createMockModel({
			handler: context => {
				if (userTexts(context.messages).includes("fresh")) freshSent.resolve();
				return { content: ["answer"] };
			},
		});
		const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model } });
		const acquired: AgentMessage[] = [];
		const released: AgentMessage[] = [];
		agent.queuedMessageGate = {
			claim: (_queue, candidates) => {
				acquired.push(...candidates);
				return [];
			},
			release: messages => {
				released.push(...messages);
				if (messages.includes(fresh)) freshReleased.resolve();
			},
		};
		const holdTake = Promise.withResolvers<void>();
		const successorHeld = Promise.withResolvers<void>();
		const resumeSuccessor = Promise.withResolvers<void>();
		let started = false;
		let successorHolding = false;
		let successor: Promise<string> = Promise.resolve("not started");
		// The old run's first take waits here while the agent is reset and a successor starts.
		agent.addBeforeQueuedMessageDequeueHook(async () => {
			if (started) return;
			started = true;
			agent.reset();
			successor = settled(agent.prompt("second"));
			agent.steer(fresh);
			await holdTake.promise;
		});
		agent.addBeforeModelCallHook(async () => {
			if (!started || successorHolding) return;
			successorHolding = true;
			successorHeld.resolve();
			await resumeSuccessor.promise;
		});
		agent.steer(trigger);
		const old = settled(agent.prompt("first"));
		try {
			expect(await old).toBe("resolved");
			await successorHeld.promise;
			holdTake.resolve();
			await Promise.race([freshReleased.promise, freshSent.promise]);
			resumeSuccessor.resolve();
			expect(await successor).toBe("resolved");
			await agent.waitForIdle();
			const acquisitions = acquired.filter(message => message === fresh).length;
			const recorded = occurrences(agent, fresh);
			// Each acquisition is recorded or released once, and the input ends recorded or queued, not lost.
			expect({
				settlements: released.filter(message => message === fresh).length + recorded,
				delivering: agent.peekDeliveringMessages(),
				kept: recorded + agent.peekSteeringQueue().filter(message => message === fresh).length,
			}).toEqual({ settlements: acquisitions, delivering: [], kept: 1 });
		} finally {
			holdTake.resolve();
			resumeSuccessor.resolve();
			await Promise.all([old, successor]);
		}
	});

	it("a superseded run claims nothing in takes that start after its event consumer exits", async () => {
		const fresh = user("fresh");
		const mock = createMockModel({ handler: { content: ["answer"] } });
		const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model } });
		const acquired: AgentMessage[] = [];
		const released: AgentMessage[] = [];
		agent.queuedMessageGate = {
			claim: (_queue, candidates) => {
				acquired.push(...candidates);
				return [];
			},
			release: messages => released.push(...messages),
		};
		const holdOld = Promise.withResolvers<void>();
		const successorHeld = Promise.withResolvers<void>();
		const resumeSuccessor = Promise.withResolvers<void>();
		const oldYielding = Promise.withResolvers<void>();
		let started = false;
		let successorHolding = false;
		let successor: Promise<string> = Promise.resolve("not started");
		agent.setOnTurnEnd(async () => {
			if (started) return;
			started = true;
			agent.reset();
			successor = settled(agent.prompt("second"));
			await holdOld.promise;
		});
		agent.addBeforeModelCallHook(async () => {
			if (!started || successorHolding) return;
			successorHolding = true;
			successorHeld.resolve();
			await resumeSuccessor.promise;
		});
		// The old run asks for asides after both of its steering polls; the successor is still held.
		agent.setAsideMessageProvider(boundary => {
			if (boundary === "stop" && started) oldYielding.resolve();
			return [];
		});
		const old = settled(agent.prompt("first"));
		try {
			expect(await old).toBe("resolved");
			await successorHeld.promise;
			agent.steer(fresh);
			holdOld.resolve();
			await oldYielding.promise;
			expect({
				claimed: acquired.filter(message => message === fresh).length,
				released: released.filter(message => message === fresh).length,
				steering: agent.peekSteeringQueue(),
			}).toEqual({ claimed: 0, released: 0, steering: [fresh] });
			resumeSuccessor.resolve();
			expect(await successor).toBe("resolved");
			await agent.waitForIdle();
			expect({ recorded: occurrences(agent, fresh), delivering: agent.peekDeliveringMessages() }).toEqual({
				recorded: 1,
				delivering: [],
			});
		} finally {
			holdOld.resolve();
			resumeSuccessor.resolve();
			await Promise.all([old, successor]);
		}
	});

	it("a host that prompts with the live steering batch it was asked to prepare gets that prompt recorded", async () => {
		const steer = user("steer");
		const claimed = Promise.withResolvers<void>();
		const mock = createMockModel({ handler: { content: ["done"] } });
		let calls = 0;
		const agent = new Agent({
			initialState: { model: mock.model },
			streamFn: async (model, context, options) => {
				if (++calls > 1) return mock.stream(model, context, options);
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
		let exposed: AgentMessage[] | undefined;
		agent.prepareQueuedMessages = messages => {
			// A host may keep the array it was handed.
			exposed = messages as AgentMessage[];
			return undefined;
		};
		const first = settled(agent.prompt("start"));
		agent.steer(steer);
		await claimed.promise;
		const withdrawn = agent.withdrawUndeliveredQueuedMessages();
		agent.abort();
		await first;
		agent.prepareQueuedMessages = undefined;
		if (!exposed) throw new Error("the preparation did not see the live batch");
		const terminals: AgentMessage[][] = [];
		agent.subscribe(event => {
			if (event.type === "agent_end") terminals.push([...event.messages]);
		});

		const second = await settled(agent.prompt(exposed));

		expect({
			withdrawn,
			second,
			recorded: occurrences(agent, steer),
			terminalCopies: terminals.map(messages => messages.filter(message => message === steer).length),
		}).toEqual({
			withdrawn: { steering: [steer], followUp: [] },
			second: "resolved",
			recorded: 1,
			terminalCopies: [1],
		});
	});

	it.each([{ which: "accepted" as const }, { which: "deferred" as const }])(
		"a provider that prompts with its live steering source's $which array after a withdrawal, an abort and a reset gets that prompt recorded",
		async ({ which }) => {
			const [taken, declined] = [user("taken live"), user("declined live")];
			const prompted = which === "accepted" ? taken : declined;
			const mock = createMockModel({ handler: { content: ["done"] } });
			let calls = 0;
			let arrays: { accepted: AgentMessage[]; deferred: AgentMessage[] } | undefined;
			let withdrawn: { steering: AgentMessage[]; followUp: AgentMessage[] } | undefined;
			let second: Promise<string> | undefined;
			const agent = new Agent({
				initialState: { model: mock.model },
				streamFn: async (model, context, options) => {
					if (++calls > 1) return mock.stream(model, context, options);
					const live = options?.liveSteering;
					const signal = options?.signal;
					if (!(live instanceof LiveSteeringChannel) || !signal) throw new Error("live steering was not offered");
					await live.wait(signal);
					(await live.claim(signal))?.accept();
					(await live.claim(signal))?.reject();
					arrays = { accepted: live.accepted, deferred: live.deferred };
					withdrawn = agent.withdrawUndeliveredQueuedMessages();
					// Aborted, the old run sends no further request that could also carry the steering.
					agent.abort();
					agent.reset();
					const held = live[which];
					if (Array.isArray(held)) second = settled(agent.prompt(held));
					return mock.stream(model, context, options);
				},
			});
			const inputEvents: string[] = [];
			const terminals: AgentMessage[][] = [];
			agent.subscribe(event => {
				if ((event.type === "message_start" || event.type === "message_end") && event.message === prompted) {
					inputEvents.push(event.type);
				}
				if (event.type === "agent_end") terminals.push([...event.messages]);
			});

			const first = settled(agent.prompt("start"));
			agent.steer(taken);
			agent.steer(declined);
			await first;
			const outcome = second ? await second : "not prompted";
			await agent.waitForIdle();

			expect({
				arrays,
				withdrawn,
				outcome,
				sent: sent(mock).filter(texts => texts.includes(userTexts([prompted])[0])).length,
				recorded: occurrences(agent, prompted),
				inputEvents,
				terminalCopies: terminals.map(messages => messages.filter(message => message === prompted).length),
			}).toEqual({
				arrays: { accepted: [taken], deferred: [declined] },
				withdrawn: { steering: [taken, declined], followUp: [] },
				outcome: "resolved",
				sent: 1,
				recorded: 1,
				inputEvents: ["message_start", "message_end"],
				terminalCopies: [1],
			});
		},
	);

	it.each<{
		path: string;
		queue: "steering" | "followUp";
		start: (agent: Agent, trigger: AgentMessage) => Promise<void>;
	}>([
		{
			path: "run poll",
			queue: "steering",
			start: (agent, trigger) => {
				agent.steer(trigger);
				return agent.prompt("first");
			},
		},
		{
			path: "continuation steering",
			queue: "steering",
			start: (agent, trigger) => {
				agent.steer(trigger);
				return agent.continue();
			},
		},
		{
			path: "continuation follow-up",
			queue: "followUp",
			start: (agent, trigger) => {
				agent.followUp(trigger);
				return agent.continue();
			},
		},
	])(
		"a host that prompts with the batch a superseded take withdrew and gave up gets that prompt recorded ($path)",
		async ({ queue, start }) => {
			const { agent } = readySetup();
			const [trigger, fresh] = [user("trigger"), user("fresh")];
			const enqueue = (message: AgentMessage) =>
				queue === "steering" ? agent.steer(message) : agent.followUp(message);
			const holdTake = Promise.withResolvers<void>();
			const successorHeld = Promise.withResolvers<void>();
			const resumeSuccessor = Promise.withResolvers<void>();
			let started = false;
			let successorHolding = false;
			let withdrew = false;
			let successor: Promise<string> = Promise.resolve("not started");
			let exposed: AgentMessage[] | undefined;
			let withdrawn: { steering: AgentMessage[]; followUp: AgentMessage[] } | undefined;
			agent.prepareQueuedMessages = messages => {
				// A host may keep the array it was handed.
				if (messages.includes(fresh)) exposed ??= messages as AgentMessage[];
				return undefined;
			};
			// Withdraws the superseded take's batch once its record exists, before the take hands it back.
			agent.onQueueChange(() => {
				if (withdrew || !agent.peekDeliveringMessages().includes(fresh)) return;
				withdrew = true;
				withdrawn = agent.withdrawUndeliveredQueuedMessages();
			});
			agent.addBeforeQueuedMessageDequeueHook(async () => {
				if (started) return;
				started = true;
				agent.reset();
				successor = settled(agent.prompt("second"));
				enqueue(fresh);
				await holdTake.promise;
			});
			agent.addBeforeModelCallHook(async () => {
				if (!started || successorHolding) return;
				successorHolding = true;
				successorHeld.resolve();
				await resumeSuccessor.promise;
			});
			const old = settled(start(agent, trigger));
			try {
				await successorHeld.promise;
				holdTake.resolve();
				expect(await old).toBe("resolved");
				resumeSuccessor.resolve();
				expect(await successor).toBe("resolved");
				if (!exposed) throw new Error("the preparation did not see the batch");
				const terminals: AgentMessage[][] = [];
				agent.subscribe(event => {
					if (event.type === "agent_end") terminals.push([...event.messages]);
				});

				const outcome = await settled(agent.prompt(exposed));

				expect({
					withdrawn,
					outcome,
					recorded: occurrences(agent, fresh),
					terminalCopies: terminals.map(messages => messages.filter(message => message === fresh).length),
				}).toEqual({
					withdrawn: {
						steering: queue === "steering" ? [fresh] : [],
						followUp: queue === "followUp" ? [fresh] : [],
					},
					outcome: "resolved",
					recorded: 1,
					terminalCopies: [1],
				});
			} finally {
				holdTake.resolve();
				resumeSuccessor.resolve();
				await Promise.all([old, successor]);
			}
		},
	);

	it("a host that withdraws a batch during its delivery and prompts with the array it was asked to prepare gets that prompt recorded", async () => {
		const { mock, agent } = readySetup();
		const steer = user("steer");
		let exposed: AgentMessage[] | undefined;
		let acted = false;
		let withdrawn: { steering: AgentMessage[]; followUp: AgentMessage[] } | undefined;
		let second: Promise<string> | undefined;
		agent.prepareQueuedMessages = messages => {
			// A host may keep the array it was handed.
			exposed = messages as AgentMessage[];
			return undefined;
		};
		// Acts on the notification that follows the delivery record, before the continuation resumes.
		agent.onQueueChange(() => {
			if (acted || !exposed || !agent.peekDeliveringMessages().includes(steer)) return;
			acted = true;
			withdrawn = agent.withdrawUndeliveredQueuedMessages();
			agent.reset();
			const kept = exposed;
			const { promise, resolve } = Promise.withResolvers<string>();
			second = promise;
			queueMicrotask(() => resolve(settled(agent.prompt(kept))));
		});
		const inputEvents: string[] = [];
		const terminals: AgentMessage[][] = [];
		agent.subscribe(event => {
			if ((event.type === "message_start" || event.type === "message_end") && event.message === steer) {
				inputEvents.push(event.type);
			}
			if (event.type === "agent_end") terminals.push([...event.messages]);
		});
		agent.steer(steer);

		const first = await settled(agent.continue());
		if (!second) throw new Error("the queue listener did not see the delivery");
		const outcome = await second;
		await agent.waitForIdle();

		expect({
			first,
			withdrawn,
			outcome,
			sent: sent(mock),
			recorded: occurrences(agent, steer),
			inputEvents,
			terminalCopies: terminals.map(messages => messages.filter(message => message === steer).length),
		}).toEqual({
			first: "resolved",
			withdrawn: { steering: [steer], followUp: [] },
			outcome: "resolved",
			sent: [["steer"]],
			recorded: 1,
			inputEvents: ["message_start", "message_end"],
			terminalCopies: [1],
		});
	});

	it.each([{ context: false }, { context: true }])(
		"a host that prompts with the batch array it was asked to prepare gets that prompt recorded (context: $context)",
		async ({ context }) => {
			const { mock, agent } = readySetup();
			const followUp = user("follow-up");
			const reached = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			let held = false;
			let exposed: AgentMessage[] | undefined;
			agent.prepareQueuedMessages = messages => {
				// A host may keep the array it was handed.
				exposed = messages as AgentMessage[];
				return context ? { commit: () => [user("prepared context")] } : undefined;
			};
			agent.addBeforeModelCallHook(async () => {
				if (held) return;
				held = true;
				reached.resolve();
				await resume.promise;
			});
			agent.followUp(followUp);
			const first = agent.continue();
			await reached.promise;
			const withdrawn = agent.withdrawUndeliveredQueuedMessages();
			agent.abort();
			resume.resolve();
			expect(await settled(first)).toBe("resolved");
			agent.prepareQueuedMessages = undefined;
			if (!exposed) throw new Error("the preparation did not see the batch");
			const terminals: AgentMessage[][] = [];
			agent.subscribe(event => {
				if (event.type === "agent_end") terminals.push([...event.messages]);
			});

			const second = await settled(agent.prompt(exposed));

			expect({
				withdrawn,
				second,
				sent: sent(mock),
				recorded: occurrences(agent, followUp),
				terminalCopies: terminals.map(messages => messages.filter(message => message === followUp).length),
			}).toEqual({
				withdrawn: { steering: [], followUp: [followUp] },
				second: "resolved",
				sent: [["follow-up"]],
				recorded: 1,
				terminalCopies: [1],
			});
		},
	);

	it("a prompt aborted before its model call keeps its message when initial steering took the same message", async () => {
		const { agent } = setup();
		const m = user("shared");
		const reached = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const released: AgentMessage[] = [];
		agent.queuedMessageGate = { claim: () => [], release: messages => released.push(...messages) };
		const terminals: AgentMessage[][] = [];
		agent.subscribe(event => {
			if (event.type === "agent_end") terminals.push([...event.messages]);
		});
		agent.addBeforeModelCallHook(async () => {
			reached.resolve();
			await resume.promise;
		});
		agent.steer(m);
		const running = agent.prompt(m);
		await reached.promise;
		agent.abort();
		resume.resolve();

		expect(await settled(running)).toBe("resolved");
		expect({
			transcript: occurrenceOrder(agent.state.messages, m),
			terminalOrder: terminals.map(messages => occurrenceOrder(messages, m)),
			released,
			steering: agent.peekSteeringQueue(),
		}).toEqual({
			transcript: ["m", "aborted"],
			terminalOrder: [["m", "aborted"]],
			released: [m],
			steering: [m],
		});
	});

	it("releases a claimed batch that goes back to its queue undelivered", async () => {
		const { mock, agent } = readySetup();
		const first = user("first");
		const released: AgentMessage[][] = [];
		const preparing = Promise.withResolvers<void>();
		agent.queuedMessageGate = { claim: () => [], release: messages => released.push([...messages]) };
		agent.prepareQueuedMessages = async (_messages, signal) => {
			preparing.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			signal.addEventListener("abort", () => resolve(), { once: true });
			await promise;
			return undefined;
		};
		agent.followUp(first);
		const running = agent.continue();
		await preparing.promise;

		expect(agent.popLastFollowUp()).toBe(first);
		// Nothing is left to continue with once the only follow-up is taken back.
		await expect(running).rejects.toThrow("Cannot continue");
		expect(released).toEqual([[first]]);
		expect(mock.calls).toHaveLength(0);
	});
});
