import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, AgentBusyError, type AgentMessage, type AgentOptions, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { refusalRows } from "../../ai/test/helpers/refusing-admission";
import {
	createAssistantMessage,
	createUserMessage as user,
	gate,
	type RefusalGates,
	refusalDisplayRows,
	refuseFirstPreparation,
	refusedTurns,
} from "./helpers";

function userTexts(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message => {
		if (message.role !== "user") return [];
		return typeof message.content === "string"
			? [message.content]
			: message.content.filter(block => block.type === "text").map(block => block.text);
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

describe("queued input a refused dequeue or preparation touched", () => {
	/** Each value a refusal can carry, and the error text a run it ends shows. */
	const REFUSALS = refusalRows(new RangeError("usage denied"));

	/** A before-dequeue hook that refuses the first dequeue it sees with `refusal`, recorded before it throws; later ones admit. */
	function refuseFirstDequeue(agent: Agent, refusal: unknown, gates: RefusalGates = {}) {
		let refused = false;
		agent.addBeforeQueuedMessageDequeueHook(async (_signal, onRefusal) => {
			if (refused) return;
			refused = true;
			await gates.before?.();
			onRefusal?.(refusal);
			await gates.after?.();
			throw refusal;
		});
	}

	/** Settles `run`, returning whether it rejected and with what. */
	async function outcomeOf(run: Promise<void>): Promise<{ rejected: boolean; reason?: unknown }> {
		try {
			await run;
			return { rejected: false };
		} catch (reason) {
			return { rejected: true, reason };
		}
	}

	/** A later explicit request releases what the refused request withheld; the next drain delivers `message` once. */
	async function expectReleasedOnce(agent: Agent, mock: MockModel, message: AgentMessage) {
		agent.releaseWithheldQueuedMessages();
		await agent.continue(undefined, { queuedOnly: true });
		expect(sent(mock).at(-1)).toContain(userTexts([message])[0]);
		expect(occurrences(agent, message)).toBe(1);
		expect(agent.hasQueuedMessages()).toBe(false);
	}

	// Failure mode: the hook refuses the run's dequeue of a follow-up before the batch is claimed; the run ends refused,
	// but the follow-up stays deliverable, so frame rescue or the next wake schedules a run that sends it.
	it.each(REFUSALS)(
		"withholds an unclaimed follow-up whose dequeue a hook refused with %s",
		async (_, refusal, text) => {
			const { mock, agent } = setup();
			const followUp = user("queued follow-up");
			refuseFirstDequeue(agent, refusal);
			agent.followUp(followUp);
			await agent.prompt("ordinary");

			expect(refusedTurns(agent.state.messages)).toHaveLength(1);
			expect(refusedTurns(agent.state.messages)[0]).toMatchObject({ stopReason: "error", errorMessage: text });
			expect(agent.peekFollowUpQueue()).toEqual([followUp]);
			// What frame rescue and the session's queue drain read before they schedule a run.
			expect(agent.hasDeliverableQueuedMessages()).toBe(false);
			await expectReleasedOnce(agent, mock, followUp);
		},
	);

	// Failure mode: a route that starts a run, or drains the queue, without new explicit input takes the follow-up the
	// refused dequeue left queued.
	it.each<{ route: string; scheduled?: boolean; wake: (agent: Agent) => Promise<void> }>([
		{ route: "an IRC wake", wake: agent => agent.prompt(user("peer message")) },
		{ route: "an idle background delivery", wake: agent => agent.prompt([user("background result")]) },
		{
			route: "a queue drain scheduled before the refusal",
			scheduled: true,
			wake: agent => agent.waitForIdle().then(() => agent.continue(undefined, { queuedOnly: true })),
		},
		{ route: "a continuation", wake: agent => agent.continue(undefined, { queuedOnly: true }) },
	])("keeps a follow-up whose dequeue a hook refused out of $route", async ({ scheduled, wake }) => {
		const { mock, agent } = setup();
		const followUp = user("queued follow-up");
		let drained: Promise<void> | undefined;
		refuseFirstDequeue(agent, new RangeError("usage denied"), {
			before: () => {
				if (scheduled) drained = wake(agent);
			},
		});
		agent.followUp(followUp);
		await agent.prompt("ordinary");
		await (drained ?? wake(agent));

		expect(sent(mock).flat()).not.toContain("queued follow-up");
		expect(agent.peekFollowUpQueue()).toEqual([followUp]);
		await expectReleasedOnce(agent, mock, followUp);
	});

	it("withholds a steering batch whose dequeue a hook refused", async () => {
		const { mock, agent } = setup();
		const steer = user("queued steer");
		refuseFirstDequeue(agent, new RangeError("usage denied"));
		agent.steer(steer);
		await agent.prompt("ordinary");

		expect(refusedTurns(agent.state.messages)).toHaveLength(1);
		expect(mock.calls).toHaveLength(0);
		expect(agent.peekSteeringQueue()).toEqual([steer]);
		expect(agent.hasDeliverableQueuedMessages()).toBe(false);
		await agent.continue(undefined, { queuedOnly: true });
		expect(mock.calls).toHaveLength(0);
		await expectReleasedOnce(agent, mock, steer);
	});

	// Failure mode: a dequeue before any run has no run record to report to, so the hook's refusal of the follow-up is
	// lost and the next automatic drain sends it.
	it.each(REFUSALS)(
		"withholds a follow-up whose dequeue before any run a hook refused with %s",
		async (_, refusal) => {
			const { mock, agent } = readySetup();
			const followUp = user("queued follow-up");
			refuseFirstDequeue(agent, refusal);
			agent.followUp(followUp);
			const outcome = await outcomeOf(agent.continue(undefined, { queuedOnly: true }));

			expect(outcome).toEqual({ rejected: true, reason: refusal });
			expect(agent.peekFollowUpQueue()).toEqual([followUp]);
			expect(agent.hasDeliverableQueuedMessages()).toBe(false);
			await agent.continue(undefined, { queuedOnly: true });
			expect(mock.calls).toHaveLength(0);
			await expectReleasedOnce(agent, mock, followUp);
		},
	);

	// Failure mode: the refused run withholds whatever steering is queued when it ends, so a steer queued after the
	// refusal, which no refused request touched, loses its own eligibility.
	it("keeps the eligibility of a steer queued after a follow-up's refusal, before the run ends", async () => {
		const { mock, agent } = setup();
		const followUp = user("queued follow-up");
		const later = user("later steer");
		refuseFirstDequeue(agent, new RangeError("usage denied"), { after: () => agent.steer(later) });
		agent.followUp(followUp);
		await agent.prompt("ordinary");
		expect(refusedTurns(agent.state.messages)).toHaveLength(1);

		await agent.continue(undefined, { queuedOnly: true });
		expect(sent(mock).at(-1)).toContain("later steer");
		expect(sent(mock).flat()).not.toContain("queued follow-up");
		expect(occurrences(agent, later)).toBe(1);
		expect(agent.peekFollowUpQueue()).toEqual([followUp]);
	});

	it.each(refusalDisplayRows())(
		"keeps a queued preparation's refusal and notifies the later queue observer when a %s observer throws",
		async (_label, failure) => {
			const { mock, agent } = readySetup();
			const retained = user("retained follow-up");
			const refusal = new Error("queued preparation refused");
			const settle = gate();
			refuseFirstPreparation(agent, refusal, { after: settle.wait });
			agent.followUp(retained);
			let armed = false;
			let laterSawRestoredQueue = false;
			const first = agent.onQueueChange(() => {
				if (armed) throw failure;
			});
			const second = agent.onQueueChange(() => {
				if (armed && agent.peekFollowUpQueue().includes(retained)) laterSawRestoredQueue = true;
			});
			const draining = outcomeOf(agent.continue(undefined, { queuedOnly: true }));
			try {
				await settle.entered;
				armed = true;
				settle.release();
				const outcome = await draining;
				expect({ originalRefusal: outcome.rejected && outcome.reason === refusal, laterSawRestoredQueue }).toEqual({
					originalRefusal: true,
					laterSawRestoredQueue: true,
				});
				expect(agent.peekFollowUpQueue()).toEqual([retained]);
				expect(agent.hasDeliverableQueuedMessages()).toBe(false);
				expect(mock.calls).toHaveLength(0);
			} finally {
				first();
				second();
				settle.release();
				agent.abort();
				await draining;
			}
		},
	);

	// Failure mode: the drain is cancelled after the batch's preparation recorded its refusal; the cancellation is read
	// first, the refusal is dropped, and the batch goes back eligible for the next automatic drain.
	it.each(REFUSALS)(
		"withholds a follow-up whose preparation refused with %s before its drain was cancelled",
		async (_, refusal) => {
			const { mock, agent } = readySetup();
			const followUp = user("queued follow-up");
			const settle = gate();
			refuseFirstPreparation(agent, refusal, { after: settle.wait });
			agent.followUp(followUp);
			const draining = outcomeOf(agent.continue(undefined, { queuedOnly: true }));
			await settle.entered;
			agent.abort();
			settle.release();
			await draining;

			expect(mock.calls).toHaveLength(0);
			expect(agent.peekFollowUpQueue()).toEqual([followUp]);
			expect(agent.hasDeliverableQueuedMessages()).toBe(false);
			await agent.continue(undefined, { queuedOnly: true });
			expect(mock.calls).toHaveLength(0);
			await expectReleasedOnce(agent, mock, followUp);
		},
	);

	it("keeps a follow-up eligible when its drain was cancelled before its preparation refused", async () => {
		const { mock, agent } = readySetup();
		const followUp = user("queued follow-up");
		const entered = gate();
		refuseFirstPreparation(agent, new RangeError("usage denied"), { before: entered.wait });
		agent.followUp(followUp);
		const draining = outcomeOf(agent.continue(undefined, { queuedOnly: true }));
		await entered.entered;
		agent.abort();
		entered.release();
		await draining;

		expect(mock.calls).toHaveLength(0);
		expect(agent.peekFollowUpQueue()).toEqual([followUp]);
		expect(agent.hasDeliverableQueuedMessages()).toBe(true);
		await agent.continue(undefined, { queuedOnly: true });
		expect(sent(mock)).toEqual([["queued follow-up"]]);
		expect(occurrences(agent, followUp)).toBe(1);
	});

	// Failure mode: explicit input arrives after the preparation recorded its refusal but before the batch is restored;
	// the late restoration withholds the batch again, so the explicit request's release is lost.
	it("lets explicit input that arrives after a preparation's refusal, before its batch is restored, release it once", async () => {
		const { mock, agent } = readySetup();
		const followUp = user("queued follow-up");
		const explicit = user("explicit input");
		const settle = gate();
		refuseFirstPreparation(agent, new RangeError("usage denied"), { after: settle.wait });
		agent.followUp(followUp);
		const draining = outcomeOf(agent.continue(undefined, { queuedOnly: true }));
		await settle.entered;
		// The host's explicit request releases what refused requests withheld and queues its own input.
		agent.releaseWithheldQueuedMessages();
		agent.followUp(explicit);
		settle.release();
		await draining;

		expect(agent.hasDeliverableQueuedMessages()).toBe(true);
		await agent.continue(undefined, { queuedOnly: true });
		expect(sent(mock).at(-1)).toEqual(["queued follow-up", "explicit input"]);
		expect(occurrences(agent, followUp)).toBe(1);
		expect(occurrences(agent, explicit)).toBe(1);
	});

	// Failure mode: the run is cancelled after its before-model-call hook recorded the refusal; the cancellation is read
	// from the signal's final state and the run ends as cancelled before any model call.
	it.each(REFUSALS)(
		"ends a run whose before-model-call hook refused with %s before it was cancelled as refused",
		async (_, refusal, text) => {
			const { mock, agent } = setup();
			const settle = gate();
			let asked = 0;
			agent.addBeforeModelCallHook(async (_signal, _context, onRefusal) => {
				if (++asked > 1) return;
				onRefusal?.(refusal);
				await settle.wait();
				throw refusal;
			});
			const running = agent.prompt("ordinary");
			await settle.entered;
			agent.abort();
			settle.release();
			await running;

			expect(mock.calls).toHaveLength(0);
			expect(agent.state.messages.at(-1)).toMatchObject({
				role: "assistant",
				stopReason: "error",
				errorDispatchRefused: true,
				errorMessage: text,
			});
			await agent.prompt("next");
			expect(mock.calls).toHaveLength(1);
		},
	);

	it("ends a run cancelled before its before-model-call hook refuses as cancelled", async () => {
		const { mock, agent } = setup();
		const entered = gate();
		let asked = 0;
		agent.addBeforeModelCallHook(async (_signal, _context, onRefusal) => {
			if (++asked > 1) return;
			await entered.wait();
			const refusal = new RangeError("usage denied");
			onRefusal?.(refusal);
			throw refusal;
		});
		const running = agent.prompt("ordinary");
		await entered.entered;
		agent.abort();
		entered.release();
		await running;

		expect(mock.calls).toHaveLength(0);
		expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
		expect(refusedTurns(agent.state.messages)).toEqual([]);
	});

	// Failure mode: the run is cancelled after the hook recorded its refusal of the follow-up's dequeue; the run ends as
	// cancelled, and the follow-up stays deliverable.
	it.each(REFUSALS)(
		"ends a run whose follow-up dequeue a hook refused with %s before it was cancelled as refused, withholding it",
		async (_, refusal, text) => {
			const { mock, agent } = setup();
			const followUp = user("queued follow-up");
			const settle = gate();
			refuseFirstDequeue(agent, refusal, { after: settle.wait });
			agent.followUp(followUp);
			const running = agent.prompt("ordinary");
			await settle.entered;
			agent.abort();
			settle.release();
			await running;

			expect(refusedTurns(agent.state.messages)).toHaveLength(1);
			expect(refusedTurns(agent.state.messages)[0]).toMatchObject({ stopReason: "error", errorMessage: text });
			expect(agent.hasDeliverableQueuedMessages()).toBe(false);
			await expectReleasedOnce(agent, mock, followUp);
		},
	);

	it("keeps a follow-up eligible when its run was cancelled before the hook refused its dequeue", async () => {
		const { mock, agent } = setup();
		const followUp = user("queued follow-up");
		const entered = gate();
		refuseFirstDequeue(agent, new RangeError("usage denied"), { before: entered.wait });
		agent.followUp(followUp);
		const running = agent.prompt("ordinary");
		await entered.entered;
		agent.abort();
		entered.release();
		await running;

		expect(refusedTurns(agent.state.messages)).toEqual([]);
		expect(agent.hasDeliverableQueuedMessages()).toBe(true);
		await agent.continue(undefined, { queuedOnly: true });
		expect(sent(mock).at(-1)).toContain("queued follow-up");
		expect(occurrences(agent, followUp)).toBe(1);
	});
});

describe("eligible input behind a refused cohort", () => {
	it.each([
		["steering", "all"],
		["steering", "one-at-a-time"],
		["followUp", "all"],
		["followUp", "one-at-a-time"],
	] as const)(
		"delivers eligible %s identities in %s mode without taking or removing withheld identities",
		async (queue, mode) => {
			const { agent, mock } = readySetup({ steeringMode: mode, followUpMode: mode });
			const retained = user("same text, different message");
			const eligible = user("same text, different message");
			const companion: AgentMessage = {
				role: "developer",
				content: [{ type: "text", text: "automatic companion" }],
				attribution: "agent",
				timestamp: Date.now(),
			};
			const enqueue = (message: AgentMessage) =>
				queue === "steering" ? agent.steer(message) : agent.followUp(message);
			const pending = () => (queue === "steering" ? agent.peekSteeringQueue() : agent.peekFollowUpQueue());
			const refusal = new RangeError("cohort refused");
			refuseFirstPreparation(agent, refusal);
			enqueue(retained);
			await expect(agent.continue(undefined, { queuedOnly: true })).rejects.toBe(refusal);
			expect(pending()).toEqual([retained]);
			expect(agent.hasQueuedMessages()).toBe(true);
			expect(agent.hasDeliverableQueuedMessages()).toBe(false);

			const batches: AgentMessage[][] = [];
			agent.prepareQueuedMessages = messages => {
				batches.push([...messages]);
				return undefined;
			};
			agent.setQueuedMessageGrouping(previous => previous === companion);
			enqueue(companion);
			enqueue(eligible);
			await agent.continue(undefined, { queuedOnly: true });

			expect(occurrences(agent, eligible)).toBe(1);
			expect(occurrences(agent, companion)).toBe(1);
			expect(occurrences(agent, retained)).toBe(0);
			expect(batches).toEqual([[companion, eligible]]);
			expect(pending()).toEqual([retained]);
			expect(agent.hasQueuedMessages()).toBe(true);
			expect(agent.hasDeliverableQueuedMessages()).toBe(false);
			expect(mock.calls).toHaveLength(1);

			agent.releaseWithheldQueuedMessages();
			await agent.continue(undefined, { queuedOnly: true });
			expect(occurrences(agent, retained)).toBe(1);
			expect(occurrences(agent, eligible)).toBe(1);
			expect(occurrences(agent, companion)).toBe(1);
			expect(agent.hasQueuedMessages()).toBe(false);
		},
	);
});

describe("queued input the host withholds", () => {
	// Failure mode: input the host withheld (a notice the agent queued before its run was refused) goes out with a queue
	// drain or a later run's boundary polls before an explicit request releases it, or the host withholds a message it
	// never queued, so that message is skipped once it is queued later.
	it("keeps withheld queued input out of every automatic dequeue until a release", async () => {
		const { mock, agent } = readySetup();
		const steer = user("agent steer");
		const notice = user("agent notice");
		const unqueued = user("queued after the hold");
		agent.steer(steer);
		agent.followUp(notice);
		agent.withholdQueuedMessages([steer, notice, unqueued]);

		expect(agent.hasQueuedMessages()).toBe(true);
		expect(agent.hasDeliverableQueuedMessages()).toBe(false);
		await agent.continue(undefined, { queuedOnly: true });
		expect(mock.calls).toHaveLength(0);

		await agent.prompt("unrelated wake");
		agent.followUp(unqueued);
		await agent.continue(undefined, { queuedOnly: true });
		expect(sent(mock)).toEqual([["unrelated wake"], ["unrelated wake", "queued after the hold"]]);
		expect(queueView(agent)).toMatchObject({ steering: [steer], followUp: [notice] });

		agent.releaseWithheldQueuedMessages();
		await agent.continue(undefined, { queuedOnly: true });
		expect(occurrences(agent, steer)).toBe(1);
		expect(occurrences(agent, notice)).toBe(1);
		expect(agent.hasQueuedMessages()).toBe(false);
	});
});
