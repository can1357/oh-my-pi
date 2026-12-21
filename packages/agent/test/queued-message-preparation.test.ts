import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import {
	Agent,
	AgentBusyError,
	type AgentMessage,
	type AgentOptions,
	type AgentTool,
	type StreamFn,
} from "@oh-my-pi/pi-agent-core";
import type { LiveSteering, SimpleStreamOptions, ToolChoice } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import * as harmonyLeak from "@oh-my-pi/pi-ai/utils/harmony-leak";
import { refusalRows } from "../../ai/test/helpers/refusing-admission";
import {
	createAssistantMessage,
	createHarmonyMitigationModel,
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

/**
 * A ready agent whose first request reaches its stream function and waits there, written but unanswered, until
 * `accept()` starts and ends its response or `refuse()` refuses it from its dispatch; later requests are answered at
 * once. `requests` keeps each request's user texts.
 */
function parkFirstRequest() {
	const written = Promise.withResolvers<void>();
	const outcome = Promise.withResolvers<{ refusal: Error } | undefined>();
	const requests: string[][] = [];
	const streamFn: StreamFn = (_model, context, options) => {
		const first = requests.length === 0;
		requests.push(userTexts(context.messages));
		const stream = new AssistantMessageEventStream();
		const answer = () => {
			const message = createAssistantMessage([{ type: "text", text: "answered" }]);
			stream.push({ type: "start", partial: message });
			stream.push({ type: "done", reason: "stop", message });
		};
		if (first) {
			written.resolve();
			void outcome.promise.then(refused => {
				if (!refused) return answer();
				options?.onDispatchRefusal?.(refused.refusal);
				stream.fail(refused.refusal);
			});
		} else queueMicrotask(answer);
		return stream;
	};
	const { agent } = readySetup({ streamFn });
	return {
		agent,
		written: written.promise,
		accept: () => outcome.resolve(undefined),
		refuse: () => outcome.resolve({ refusal: new Error("request refused") }),
		requests,
	};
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

	it.each(["accepted", "failed"] as const)(
		"settles a fully replaced written request as %s without restoring its original",
		async outcome => {
			const entered = gate();
			let firstRequest = true;
			const mock = createMockModel({
				handler: async () => {
					if (firstRequest) {
						firstRequest = false;
						await entered.wait();
						if (outcome === "failed") throw new Error("provider failed before acceptance");
					}
					return { content: ["done"] };
				},
			});
			const agent = new Agent({
				streamFn: mock.stream,
				initialState: {
					model: mock.model,
					messages: [createAssistantMessage([{ type: "text", text: "ready" }])],
				},
			});
			const original = user("written original replaced while provider starts");
			const context = user("prepared context of replaced original");
			const ended: AgentMessage[][] = [];
			agent.subscribe(event => {
				if (event.type === "agent_end") ended.push(event.messages);
			});
			agent.prepareQueuedMessages = () => ({ commit: () => [context] });
			agent.steer(original);
			const running = agent.continue(undefined, { queuedOnly: true });
			try {
				await entered.entered;
				expect(mock.calls).toHaveLength(1);
				expect(userTexts(mock.calls[0]!.context.messages)).toEqual([
					"written original replaced while provider starts",
					"prepared context of replaced original",
				]);
				agent.replaceQueues([], []);
				expect(agent.peekDeliveringMessages()).toEqual([]);
				expect(agent.peekUndeliveredQueuedMessages()).toEqual([]);
				expect(agent.hasQueuedMessages()).toBe(false);
				expect(agent.hasDeliverableQueuedMessages()).toBe(false);
				expect(agent.withdrawUndeliveredQueuedMessages()).toEqual({ steering: [], followUp: [] });
				entered.release();
				await running;

				expect(occurrences(agent, original)).toBe(outcome === "accepted" ? 1 : 0);
				expect(occurrences(agent, context)).toBe(outcome === "accepted" ? 1 : 0);
				expect(ended.flat().filter(message => message === original)).toHaveLength(outcome === "accepted" ? 1 : 0);
				expect(agent.peekSteeringQueue()).toEqual([]);
				expect(agent.peekFollowUpQueue()).toEqual([]);
				agent.prepareQueuedMessages = undefined;
				await agent.prompt("next legal request");
				const next = userTexts(mock.calls.at(-1)!.context.messages);
				expect(next.filter(value => value === "written original replaced while provider starts")).toHaveLength(
					outcome === "accepted" ? 1 : 0,
				);
			} finally {
				entered.release();
				agent.abort();
				await running;
			}
		},
	);

	it.each(["replaceQueue", "moveFollowUpsToSteering"] as const)(
		"preserves committed follow-up custody when %s edits only pending input",
		async edit => {
			const { agent, mock } = readySetup();
			const original = user("committed follow-up");
			const pending = user("pending follow-up");
			const reached = gate();
			const detach = agent.addBeforeModelCallHook(reached.wait);
			agent.followUp(original);
			const running = agent.continue(undefined, { queuedOnly: true });
			try {
				await reached.entered;
				agent.followUp(pending);
				if (edit === "replaceQueue") agent.replaceQueue("followUp", [], "pending");
				else agent.moveFollowUpsToSteering([], [pending], "pending");
				expect(agent.peekDeliveringMessages("followUp")).toEqual([original]);
				agent.abort();
				reached.release();
				await running;
				detach();

				expect(occurrences(agent, original)).toBe(0);
				expect(agent.peekFollowUpQueue()).toEqual([original]);
				expect(agent.peekSteeringQueue()).toEqual(edit === "replaceQueue" ? [] : [pending]);
				await agent.continue(undefined, { queuedOnly: true });
				expect(occurrences(agent, original)).toBe(1);
				expect(occurrences(agent, pending)).toBe(edit === "replaceQueue" ? 0 : 1);
				expect(
					sent(mock)
						.flat()
						.filter(value => value === "committed follow-up"),
				).toHaveLength(1);
			} finally {
				reached.release();
				agent.abort();
				await running;
				detach();
			}
		},
	);

	it("cancels the stale claim during a pending-only edit without duplicating its surviving prefix", async () => {
		const { agent, mock } = readySetup({ followUpMode: "all" });
		const first = user("surviving claimed prefix");
		const removed = user("removed claimed suffix");
		const reached = gate();
		let commits = 0;
		agent.prepareQueuedMessages = async () => {
			await reached.wait();
			return {
				commit: () => {
					commits++;
					return [];
				},
			};
		};
		agent.followUp(first);
		agent.followUp(removed);
		const running = agent.continue(undefined, { queuedOnly: true });
		try {
			await reached.entered;
			agent.replaceQueue("followUp", [first], "pending");
			reached.release();
			await running;
			expect(commits).toBe(0);
			expect(mock.calls).toHaveLength(0);
			agent.prepareQueuedMessages = undefined;
			await agent.continue(undefined, { queuedOnly: true });
			expect(sent(mock)).toEqual([["surviving claimed prefix"]]);
			expect(occurrences(agent, first)).toBe(1);
			expect(occurrences(agent, removed)).toBe(0);
		} finally {
			reached.release();
			agent.abort();
			await running;
		}
	});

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

	// Failure mode: a withdrawal hands back a follow-up its written request carries, the provider then accepts that
	// request, and the run drops the follow-up: the model saw input that neither the transcript nor a queue holds.
	it("keeps a follow-up whose request was written with its run, which records it once the provider accepts it", async () => {
		const { agent, written, accept } = parkFirstRequest();
		const followUp = user("written follow-up");
		const inputSent: string[] = [];
		agent.onInputSent = messages => inputSent.push(...userTexts(messages));
		agent.followUp(followUp);
		const running = agent.continue();
		await written;

		const withdrawn = agent.withdrawUndeliveredQueuedMessages();
		accept();
		await running;

		expect({
			withdrawn,
			inputSent,
			recorded: occurrences(agent, followUp),
			queued: [...agent.peekFollowUpQueue(), ...agent.peekUndeliveredQueuedMessages()],
		}).toEqual({
			withdrawn: { steering: [], followUp: [] },
			inputSent: ["written follow-up"],
			recorded: 1,
			queued: [],
		});
	});

	// Failure mode: the next request still carries the follow-up from the run's context while the transcript lacks it,
	// so history and what the model saw part.
	it("records a follow-up kept with its written request once, ahead of the queued input the run sends next", async () => {
		const { agent, written, accept, requests } = parkFirstRequest();
		agent.followUp(user("written follow-up"));
		const running = agent.continue();
		await written;
		agent.followUp(user("next follow-up"));

		const withdrawn = agent.withdrawUndeliveredQueuedMessages();
		accept();
		await running;

		expect({ withdrawn, recorded: userTexts(agent.state.messages), requests }).toEqual({
			withdrawn: { steering: [], followUp: [] },
			recorded: ["written follow-up", "next follow-up"],
			requests: [["written follow-up"], ["written follow-up", "next follow-up"]],
		});
	});

	// Failure mode: the refused run withholds the follow-up again for a later request, so input the provider may already
	// hold leaves history and goes out a second time.
	it("records a follow-up kept with its written request once when a refusal ends its run first", async () => {
		const { agent, written, refuse, requests } = parkFirstRequest();
		const followUp = user("written follow-up");
		agent.followUp(followUp);
		const running = agent.continue();
		await written;

		const withdrawn = agent.withdrawUndeliveredQueuedMessages();
		refuse();
		await running;
		agent.releaseWithheldQueuedMessages();
		await agent.prompt("next");

		expect({
			withdrawn,
			recorded: occurrences(agent, followUp),
			queued: [...agent.peekFollowUpQueue(), ...agent.peekUndeliveredQueuedMessages()],
			requests,
		}).toEqual({
			withdrawn: { steering: [], followUp: [] },
			recorded: 1,
			queued: [],
			requests: [["written follow-up"], ["written follow-up", "next"]],
		});
	});

	// Failure mode: no abort follows the withdrawal, and the request still carries the input handed back, so the model
	// receives input its caller holds as unsent.
	it("drops input a withdrawal took back from the request it was dequeued for when no abort follows", async () => {
		const { mock, agent } = setup();
		const steer = user("withdrawn steer");
		const hold = gate();
		let calls = 0;
		agent.addBeforeModelCallHook(() => (calls++ === 0 ? hold.wait() : undefined));
		agent.steer(steer);
		const running = agent.prompt("prompt");
		await hold.entered;

		const withdrawn = agent.withdrawUndeliveredQueuedMessages();
		hold.release();
		await running;

		expect({
			withdrawn,
			sent: sent(mock),
			recorded: userTexts(agent.state.messages),
			queued: [...agent.peekSteeringQueue(), ...agent.peekUndeliveredQueuedMessages()],
		}).toEqual({
			withdrawn: { steering: [steer], followUp: [] },
			sent: [["prompt"]],
			recorded: ["prompt"],
			queued: [],
		});
	});

	// Failure mode: no abort follows the withdrawal, and the run sends the follow-up it handed back as its request's only
	// input.
	it("makes no model call for a request whose only input a withdrawal took back, and no later request carries it", async () => {
		const { mock, agent } = readySetup();
		const followUp = user("withdrawn follow-up");
		const hold = gate();
		let calls = 0;
		agent.addBeforeModelCallHook(() => (calls++ === 0 ? hold.wait() : undefined));
		agent.followUp(followUp);
		const running = agent.continue();
		await hold.entered;

		const withdrawn = agent.withdrawUndeliveredQueuedMessages();
		hold.release();
		await running;
		await agent.prompt("next");

		expect({
			withdrawn,
			sent: sent(mock),
			recorded: userTexts(agent.state.messages),
			queued: [...agent.peekFollowUpQueue(), ...agent.peekUndeliveredQueuedMessages()],
		}).toEqual({
			withdrawn: { steering: [], followUp: [followUp] },
			sent: [["next"]],
			recorded: ["next"],
			queued: [],
		});
	});

	// Failure mode: dropping the withdrawn steer also drops the request that answers the tool results, so the run ends on
	// results the model never saw.
	it("still answers tool results in a request whose new input a withdrawal took back", async () => {
		const parameters = type({});
		const steer = user("withdrawn steer");
		const tool: AgentTool<typeof parameters> = {
			name: "work",
			label: "Work",
			description: "Queues a steer while it runs",
			parameters,
			async execute() {
				agent.steer(steer);
				return { content: [{ type: "text", text: "worked" }], details: {} };
			},
		};
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "work-1", name: "work", arguments: {} }] },
				{ content: ["done"] },
			],
		});
		const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model, tools: [tool] } });
		const hold = gate();
		let calls = 0;
		agent.addBeforeModelCallHook(() => (calls++ === 1 ? hold.wait() : undefined));
		const running = agent.prompt("start");
		await hold.entered;

		const withdrawn = agent.withdrawUndeliveredQueuedMessages();
		hold.release();
		await running;

		expect({
			withdrawn,
			sent: sent(mock),
			answersResults: mock.calls[1]?.context.messages.some(message => message.role === "toolResult"),
		}).toEqual({
			withdrawn: { steering: [steer], followUp: [] },
			sent: [["start"], ["start"]],
			answersResults: true,
		});
	});

	// Failure mode: with the follow-up withdrawn, the request still goes out carrying only the reminder derived for it,
	// a model turn nobody asked for, and the reminder is spent before any real request carries it.
	it("sends no request left with only a reminder after a withdrawal, and the next request carries the reminder", async () => {
		const parameters = type({});
		let pending = true;
		const resolve: AgentTool<typeof parameters> = {
			name: "resolve",
			label: "Resolve",
			description: "Resolves the preview",
			parameters,
			async execute() {
				pending = false;
				return { content: [{ type: "text", text: "resolved" }], details: {} };
			},
		};
		const reminder = user("resolve the preview");
		const mock = createMockModel({
			responses: [{ content: [{ type: "toolCall", id: "resolve-1", name: "resolve", arguments: {} }] }],
			handler: { content: ["done"] },
		});
		const agent = new Agent({
			streamFn: mock.stream,
			initialState: { model: mock.model, tools: [resolve] },
			getToolChoice: () =>
				pending ? { soft: true, id: "preview-1", toolName: "resolve", reminder: [reminder] } : undefined,
		});
		agent.replaceMessages([createAssistantMessage([{ type: "text", text: "ready" }])]);
		const followUp = user("withdrawn follow-up");
		const hold = gate();
		let calls = 0;
		agent.addBeforeModelCallHook(() => (calls++ === 0 ? hold.wait() : undefined));
		agent.followUp(followUp);
		const running = agent.continue();
		await hold.entered;

		const withdrawn = agent.withdrawUndeliveredQueuedMessages();
		hold.release();
		await running;
		await agent.prompt("next");

		expect({ withdrawn, sent: sent(mock), recorded: userTexts(agent.state.messages) }).toEqual({
			withdrawn: { steering: [], followUp: [followUp] },
			sent: [
				["next", "resolve the preview"],
				["next", "resolve the preview"],
			],
			recorded: ["next", "resolve the preview"],
		});
	});

	// Failure mode: the request a withdrawal emptied took the host's forced tool choice and never served it, so the next
	// request runs without the choice the host asked for.
	it("gives the forced tool choice of a request a withdrawal emptied to the next request", async () => {
		const parameters = type({});
		const resolve: AgentTool<typeof parameters> = {
			name: "resolve",
			label: "Resolve",
			description: "Resolves the preview",
			parameters,
			async execute() {
				return { content: [{ type: "text", text: "resolved" }], details: {} };
			},
		};
		let forced: ToolChoice | undefined = { type: "tool", name: "resolve" };
		const mock = createMockModel({
			responses: [{ content: [{ type: "toolCall", id: "resolve-1", name: "resolve", arguments: {} }] }],
			handler: { content: ["done"] },
		});
		const agent = new Agent({
			streamFn: mock.stream,
			initialState: { model: mock.model, tools: [resolve] },
			getToolChoice: () => {
				const choice = forced;
				forced = undefined;
				return choice;
			},
		});
		agent.replaceMessages([createAssistantMessage([{ type: "text", text: "ready" }])]);
		const followUp = user("withdrawn follow-up");
		const hold = gate();
		let calls = 0;
		agent.addBeforeModelCallHook(() => (calls++ === 0 ? hold.wait() : undefined));
		agent.followUp(followUp);
		const running = agent.continue();
		await hold.entered;

		const withdrawn = agent.withdrawUndeliveredQueuedMessages();
		hold.release();
		await running;
		await agent.prompt("next");

		expect({
			withdrawn,
			sent: sent(mock),
			toolChoices: mock.calls.map(call => call.options?.toolChoice),
		}).toEqual({
			withdrawn: { steering: [], followUp: [followUp] },
			sent: [["next"], ["next"]],
			toolChoices: [{ type: "tool", name: "resolve" }, undefined],
		});
	});

	// Failure mode: the queue is replaced or cleared while the continuation that claimed a follow-up waits before writing
	// its request, and that request still carries the follow-up: the model answers input the person took back.
	it.each<{
		name: string;
		hold?: "beforeWrite" | "atProvider";
		edit?: (agent: Agent) => void;
		sent: string[][];
		recorded: string[];
		answer?: string;
	}>([
		...(
			[
				["replacement", (agent: Agent) => agent.replaceQueues([], [])],
				["clear", (agent: Agent) => agent.clearFollowUpQueue()],
			] as const
		).map(([kind, edit]) => ({
			name: `a ${kind} before the continuation writes its request withdraws the follow-up`,
			hold: "beforeWrite" as const,
			edit,
			sent: [["first"], ["first", "next"]],
			recorded: ["first", "next"],
		})),
		{
			name: "a replacement after the continuation wrote its request leaves the follow-up with its run",
			hold: "atProvider",
			edit: agent => agent.replaceQueues([], []),
			sent: [["first"], ["first", "follow-up"], ["first", "follow-up", "next"]],
			recorded: ["first", "follow-up", "next"],
			answer: "answer 2",
		},
		{
			name: "with no queue edit the continuation sends the follow-up",
			sent: [["first"], ["first", "follow-up"], ["first", "follow-up", "next"]],
			recorded: ["first", "follow-up", "next"],
			answer: "answer 2",
		},
	])("$name", async ({ hold, edit, sent: requests, recorded, answer }) => {
		const followUp = user("follow-up");
		const held = gate();
		const mock = createMockModel({
			handler: async () => {
				const call = mock.calls.length;
				// Queued while the first run streams, so the run's continuation claims it.
				if (call === 1) agent.followUp(followUp);
				if (call === 2 && hold === "atProvider") await held.wait();
				return { content: [`answer ${call}`] };
			},
		});
		const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model } });
		let modelCalls = 0;
		agent.addBeforeModelCallHook(() => (++modelCalls === 2 && hold === "beforeWrite" ? held.wait() : undefined));
		const persisted: AgentMessage[] = [];
		agent.subscribe(event => {
			if (event.type === "message_end") persisted.push(event.message);
		});

		const running = agent.prompt("first");
		if (edit) {
			await held.entered;
			edit(agent);
			held.release();
		}
		await running;
		await agent.prompt("next");

		const reply = agent.state.messages[agent.state.messages.indexOf(followUp) + 1];
		expect({
			sent: sent(mock),
			recorded: userTexts(agent.state.messages),
			persisted: userTexts(persisted),
			answer:
				occurrences(agent, followUp) > 0 && reply?.role === "assistant"
					? reply.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("")
					: undefined,
			queued: [...agent.peekSteeringQueue(), ...agent.peekFollowUpQueue(), ...agent.peekUndeliveredQueuedMessages()],
		}).toEqual({ sent: requests, recorded, persisted: recorded, answer, queued: [] });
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
	// Failure mode: a host deciding whether queued input starts work (a cold-resume pass, a precise-mode check) reads
	// withheld input as the next submission, starting a pass or a model call for input no automatic run may deliver.
	it("peeks only the queued input a drain would deliver", () => {
		const { agent } = readySetup();
		const withheldSteer = user("withheld steer");
		const steer = user("deliverable steer");
		const withheldFollowUp = user("withheld follow-up");
		agent.steer(withheldSteer);
		agent.steer(steer);
		agent.followUp(withheldFollowUp);
		agent.withholdQueuedMessages([withheldSteer, withheldFollowUp]);

		expect(agent.peekDeliverableSteeringQueue()).toEqual([steer]);
		expect(agent.peekDeliverableFollowUpQueue()).toEqual([]);
		expect(agent.peekSteeringQueue()).toEqual([withheldSteer, steer]);
	});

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

	it.each(["standalone", "public with session custody", "session custody"] as const)(
		"keeps refusal order and original generations through a rollback with %s",
		async mode => {
			const { mock, agent } = readySetup();
			if (mode !== "standalone") {
				agent.queuedMessageCustody = {
					toSession: generation => generation + 60,
					toAgent: generation => generation - 60,
				};
			}
			const refusal = new Error("dequeue denied");
			const detach = agent.addBeforeQueuedMessageDequeueHook(async (_signal, onRefusal) => {
				onRefusal?.(refusal);
				throw refusal;
			});
			const first = user("held by first refusal");
			const second = user("held by second refusal");
			agent.followUp(first);
			await expect(agent.continue(undefined, { queuedOnly: true })).rejects.toBe(refusal);
			expect(agent.refusalGeneration).toBe(1);
			agent.followUp(second);
			await expect(agent.continue(undefined, { queuedOnly: true })).rejects.toBe(refusal);
			expect(agent.refusalGeneration).toBe(2);
			detach();

			const release = (generation: number) =>
				mode === "session custody"
					? agent.releaseSessionQueuedMessages(generation)
					: agent.releaseWithheldQueuedMessages(generation);
			const generation = mode === "session custody" ? 61 : 1;
			expect(release(Number.NaN).size).toBe(0);
			expect([...release(generation)]).toEqual([[first, generation]]);
			const detachAbort = agent.addBeforeModelCallHook(() => {
				agent.abort();
				return undefined;
			});
			await agent.continue(undefined, { queuedOnly: true });
			expect(mock.calls).toHaveLength(0);
			detachAbort();
			expect([...release(generation)]).toEqual([[first, generation]]);
			await agent.continue(undefined, { queuedOnly: true });
			expect(sent(mock)).toEqual([["held by first refusal"]]);
			expect(agent.peekFollowUpQueue()).toEqual([second]);
			expect([...release(generation + 1)]).toEqual([[second, generation + 1]]);
			await agent.continue(undefined, { queuedOnly: true });
			expect(sent(mock).at(-1)).toContain("held by second refusal");
		},
	);

	// Failure mode: a release after the withheld input left the queues still starts a new release epoch, so a host's hold
	// on queued delivery taken in the current epoch reads as owned by a newer release and is dropped.
	it("starts no release epoch for a release that releases nothing", () => {
		const { agent } = readySetup();
		const notice = user("agent notice");
		agent.followUp(notice);
		agent.withholdQueuedMessages([notice]);
		agent.replaceQueues([], []);
		const epoch = agent.queuedMessageReleaseEpoch;

		expect(agent.releaseWithheldQueuedMessages().size).toBe(0);
		expect(agent.queuedMessageReleaseEpoch).toBe(epoch);
	});
});

describe("queue order a request that was not accepted restores", () => {
	/**
	 * An agent whose first response runs `steer` against the live steering it was offered, then answers; its second
	 * provider call plays `second`. `opened` resolves once the first response streams. `requests` records the user
	 * texts of each model call as its before-model-call hooks see them.
	 */
	function liveSteeringAgent(
		steer: (live: LiveSteering, signal: AbortSignal) => Promise<void>,
		second: MockHandler = { content: ["answered"] },
	) {
		const opened = Promise.withResolvers<void>();
		const mock = createMockModel({
			responses: [
				async (_context, options) => {
					const live = options?.liveSteering;
					const signal = options?.signal;
					if (!live || !signal) throw new Error("live steering was not offered");
					opened.resolve();
					await steer(live, signal);
					return { content: ["first"] };
				},
				second,
			],
			handler: { content: ["answered"] },
		});
		const agent = new Agent({ streamFn: mock.stream, initialState: { model: mock.model } });
		const requests: string[][] = [];
		agent.addBeforeModelCallHook((_signal, context) => {
			requests.push(userTexts(context.messages));
		});
		return { agent, mock, requests, opened: opened.promise };
	}

	// Failure mode: the request that sends a deferred live steer and the steer queued after it ends before the provider
	// accepts it, and the queue gets the two back swapped, so the next request sends the person's messages out of order.
	it.each(["a before-model-call hook's refusal", "an abort after the request was written"])(
		"restores a deferred live steer ahead of the steer queued after it when %s ends their request",
		async ending => {
			const deferred = gate();
			const written = Promise.withResolvers<void>();
			const { agent, requests, opened } = liveSteeringAgent(
				async (live, signal) => {
					await live.wait(signal);
					(await live.claim(signal))?.reject();
					await deferred.wait();
				},
				async (_context, options) => {
					written.resolve();
					const aborted = Promise.withResolvers<void>();
					options?.signal?.addEventListener("abort", () => aborted.resolve());
					await aborted.promise;
					return { stopReason: "aborted", errorMessage: "aborted" };
				},
			);
			const refused = ending === "a before-model-call hook's refusal";
			if (refused) {
				const refusal = new RangeError("usage denied");
				agent.addBeforeModelCallHook((_signal, _context, onRefusal) => {
					if (requests.length < 2) return;
					onRefusal(refusal);
					throw refusal;
				});
			}
			const live = user("deferred live steer");
			const queued = user("steer queued after it");
			const running = agent.prompt("start");
			await opened;
			agent.steer(live);
			await deferred.entered;
			agent.steer(queued);
			deferred.release();
			if (!refused) {
				await written.promise;
				agent.abort();
			}
			await running;

			expect(requests).toEqual([["start"], ["start", "deferred live steer", "steer queued after it"]]);
			expect(refusedTurns(agent.state.messages)).toHaveLength(refused ? 1 : 0);
			expect(agent.peekSteeringQueue()).toEqual([live, queued]);
		},
	);

	// Failure mode: an abort stops the request that sends an accepted live steer and the held companion carried behind
	// it before that request is written, and the queue gets the companion back behind the steer it was queued before.
	it("restores a carried held companion ahead of the accepted live steer queued after it when an abort lands before their request is written", async () => {
		const { agent, mock, requests, opened } = liveSteeringAgent(async (live, signal) => {
			await live.wait(signal);
			(await live.claim(signal))?.accept();
		});
		agent.addBeforeModelCallHook(() => {
			if (requests.length === 2) agent.abort();
		});
		const companion = user("held companion");
		const live = user("accepted live steer");
		agent.steer(companion);
		agent.withholdQueuedMessages([companion]);
		const running = agent.prompt("start");
		await opened;
		// Released while the response streams, the companion joins no live frame: the live steer's next request carries it.
		agent.releaseWithheldQueuedMessages();
		agent.steer(live);
		await running;

		expect(requests).toEqual([["start"], ["start", "accepted live steer", "held companion"]]);
		expect(mock.calls).toHaveLength(1);
		expect(agent.peekSteeringQueue()).toEqual([companion, live]);
	});
});

/**
 * A ready agent on a Harmony-mitigated model. Its first request waits, written, in its stream function until `answer()`,
 * then `first` plays that request's stream; later requests start and answer at once. `requests` keeps each request's
 * user texts, `audits` each Harmony leak action; the leak audit then awaits `hooks.audit`.
 */
function answerFirstLater(first: (stream: AssistantMessageEventStream, options?: SimpleStreamOptions) => void) {
	const written = Promise.withResolvers<void>();
	const answered = Promise.withResolvers<void>();
	const requests: string[][] = [];
	const audits: string[] = [];
	const hooks: { audit?: () => unknown } = {};
	const streamFn: StreamFn = (_model, context, options) => {
		const stream = new AssistantMessageEventStream();
		requests.push(userTexts(context.messages));
		if (requests.length === 1) {
			written.resolve();
			void answered.promise.then(() => first(stream, options));
			return stream;
		}
		const message = createAssistantMessage([{ type: "text", text: "answered" }]);
		queueMicrotask(() => {
			stream.push({ type: "start", partial: message });
			stream.push({ type: "done", reason: "stop", message });
		});
		return stream;
	};
	const agent = new Agent({
		streamFn,
		initialState: {
			model: createHarmonyMitigationModel(),
			messages: [createAssistantMessage([{ type: "text", text: "ready" }])],
		},
		onHarmonyLeak: async event => {
			audits.push(event.action);
			await hooks.audit?.();
		},
	});
	return { agent, requests, audits, hooks, written: written.promise, answer: () => answered.resolve() };
}

/** Queues `steer` and `companion`, a held companion released for the next request, which carries it behind `steer`. */
function queueWithHeldCompanion(agent: Agent, steer: AgentMessage, companion: AgentMessage) {
	agent.followUp(companion);
	agent.withholdQueuedMessages([companion]);
	agent.releaseWithheldQueuedMessages();
	agent.steer(steer);
}

describe("queued input a Harmony re-sample sends again", () => {
	/** {@link answerFirstLater} whose first request leaks Harmony output, opened by a `start` only when `firstStarts`. */
	function harmonyResample(firstStarts: boolean) {
		return answerFirstLater(stream => {
			const message = createAssistantMessage([
				{ type: "text", text: "Some prose. analysis to=functions.edit code 大发官网" },
			]);
			if (firstStarts) stream.push({ type: "start", partial: message });
			stream.push({ type: "done", reason: "stop", message });
		});
	}

	const STARTS = [
		["opens no stream", false],
		["opens its stream", true],
	] as const;

	// Failure mode: the transcript drops replaced input that the leaked request wrote and its accepted re-sample sent.
	it.each(STARTS)(
		"records written input replaced before a re-sample once when the leaked request %s",
		async (_, starts) => {
			const { agent, requests, audits, written, answer } = harmonyResample(starts);
			const original = user("written original replaced before the re-sample");
			agent.steer(original);
			const running = agent.continue(undefined, { queuedOnly: true });
			await written;
			agent.replaceQueues([], []);
			answer();
			await running;

			expect(audits).toEqual(["abort_retry"]);
			expect(requests).toEqual([
				["written original replaced before the re-sample"],
				["written original replaced before the re-sample"],
			]);
			expect(occurrences(agent, original)).toBe(1);
			expect(agent.state.messages.indexOf(original)).toBe(1);
			expect(agent.state.messages.at(-1)).toMatchObject({ role: "assistant", content: [{ text: "answered" }] });
		},
	);

	// Failure mode: a held companion the accepted re-sample sent never reaches the transcript and is held for a resend.
	it.each(STARTS)("records a held companion once when the leaked request that carried it %s", async (_, starts) => {
		const { agent, requests, audits, answer } = harmonyResample(starts);
		const steer = user("queued steer");
		const companion = user("held companion");
		queueWithHeldCompanion(agent, steer, companion);
		answer();
		await agent.continue(undefined, { queuedOnly: true });

		expect(audits).toEqual(["abort_retry"]);
		expect(requests).toEqual([
			["queued steer", "held companion"],
			["queued steer", "held companion"],
		]);
		expect(occurrences(agent, steer)).toBe(1);
		expect(occurrences(agent, companion)).toBe(1);
		expect(agent.state.messages.indexOf(steer)).toBe(1);
		expect(agent.state.messages.indexOf(companion)).toBe(2);
		expect(agent.peekFollowUpQueue()).toEqual([]);
	});

	// Failure mode: input of a leaked request whose re-sample is refused is recorded or lost instead of going back queued.
	it("keeps the input of a leaked request queued and unrecorded when its re-sample is refused", async () => {
		const { agent, requests, audits, answer } = harmonyResample(false);
		const refusal = new RangeError("usage denied");
		let calls = 0;
		agent.addBeforeModelCallHook((_signal, _context, onRefusal) => {
			if (++calls < 2) return;
			onRefusal(refusal);
			throw refusal;
		});
		const steer = user("queued steer");
		const companion = user("held companion");
		queueWithHeldCompanion(agent, steer, companion);
		answer();
		await agent.continue(undefined, { queuedOnly: true });

		expect(audits).toEqual(["abort_retry"]);
		expect(requests).toEqual([["queued steer", "held companion"]]);
		expect(refusedTurns(agent.state.messages)).toHaveLength(1);
		expect(occurrences(agent, steer)).toBe(0);
		expect(occurrences(agent, companion)).toBe(0);
		expect(agent.peekSteeringQueue()).toEqual([steer]);
		expect(agent.peekFollowUpQueue()).toEqual([companion]);
		expect(agent.hasDeliverableQueuedMessages()).toBe(false);
	});
});

describe("queued input of a request answered without a start", () => {
	afterEach(() => vi.restoreAllMocks());

	const parameters = type({ input: "string" });
	const edit: AgentTool<typeof parameters> = {
		name: "edit",
		label: "Edit",
		description: "Edits",
		parameters,
		async execute() {
			return { content: [{ type: "text", text: "edited" }], details: {} };
		},
	};
	const editCall = (input: string) =>
		createAssistantMessage([{ type: "toolCall", id: "edit-1", name: "edit", arguments: { input } }], "toolUse");
	const firstReply = () => createAssistantMessage([{ type: "text", text: "first reply" }]);
	const replyEnding = (stream: AssistantMessageEventStream) =>
		stream.push({ type: "done", reason: "stop", message: firstReply() });
	const editEnding = (stream: AssistantMessageEventStream) =>
		stream.push({ type: "done", reason: "toolUse", message: editCall("plain edit") });
	/** An edit call whose leaked Harmony output the loop recovers by truncating it. */
	const recoveredEditEnding = (stream: AssistantMessageEventStream) => {
		// The loop leaves `tool_arg` scanning inert, so the detector's verdict is stubbed for this reply.
		const input = "@fixtures/x.ts\n+line\nanalysis to=functions.edit code 大发官网\n";
		const start = input.indexOf("analysis");
		const detect = harmonyLeak.detectHarmonyLeakInAssistantMessage;
		let stubbed = false;
		vi.spyOn(harmonyLeak, "detectHarmonyLeakInAssistantMessage").mockImplementation((message, parseEnd) => {
			if (stubbed) return detect(message, parseEnd);
			stubbed = true;
			return {
				surface: "tool_arg",
				contentIndex: 0,
				toolName: "edit",
				toolCallId: "edit-1",
				signals: [{ classes: ["M", "T"], start, end: start + 22, text: "to=functions.edit" }],
			};
		});
		stream.push({ type: "done", reason: "toolUse", message: editCall(input) });
	};

	/** How the first request's stream ends without a `start`, whether that accepts it, and the roles recorded after it. */
	const ENDINGS: {
		ending: string;
		accepted: boolean;
		after: string[];
		play: (stream: AssistantMessageEventStream) => void;
	}[] = [
		{
			ending: "a tool call the next request answers",
			accepted: true,
			after: ["assistant", "toolResult", "assistant"],
			play: editEnding,
		},
		{
			ending: "a tool call recovered from leaked Harmony output",
			accepted: true,
			after: ["assistant", "toolResult", "assistant"],
			play: recoveredEditEnding,
		},
		{
			ending: "a reply that ends the turn",
			accepted: true,
			after: ["assistant"],
			play: replyEnding,
		},
		{
			ending: "a reply the stream ends with, no terminal event",
			accepted: true,
			after: ["assistant"],
			play: stream => stream.end(firstReply()),
		},
		{
			ending: "a provider error",
			accepted: false,
			after: ["assistant"],
			play: stream =>
				stream.push({
					type: "error",
					reason: "error",
					error: { ...createAssistantMessage([], "error"), errorMessage: "provider failed" },
				}),
		},
	];

	/** The transcript as message roles, with `named` messages by their name. */
	const roles = (agent: Agent, named: Map<AgentMessage, string>) =>
		agent.state.messages.map(message => named.get(message) ?? message.role);

	// Failure mode: replaced input whose request is answered without a `start` is dropped though the answer is recorded.
	it.each(ENDINGS)(
		"records written input replaced before its request ends in $ending without a start only if that accepts it",
		async ({ accepted, after, play }) => {
			const { agent, written, answer } = answerFirstLater(play);
			agent.setTools([edit]);
			const original = user("written original replaced before the answer");
			agent.steer(original);
			const running = agent.continue(undefined, { queuedOnly: true });
			await written;
			agent.replaceQueues([], []);
			answer();
			await running;

			expect(roles(agent, new Map([[original, "original"]]))).toEqual([
				"assistant",
				...(accepted ? ["original"] : []),
				...after,
			]);
		},
	);

	// Failure mode: a held companion whose request is answered without a `start` is recorded after that answer, or never.
	it.each(ENDINGS)(
		"records a held companion before its request's answer when it ends in $ending without a start only if that accepts it",
		async ({ accepted, after, play }) => {
			const { agent, answer } = answerFirstLater(play);
			agent.setTools([edit]);
			const steer = user("queued steer");
			const companion = user("held companion");
			queueWithHeldCompanion(agent, steer, companion);
			answer();
			await agent.continue(undefined, { queuedOnly: true });

			expect(
				roles(
					agent,
					new Map([
						[steer, "steer"],
						[companion, "companion"],
					]),
				),
			).toEqual(["assistant", "steer", ...(accepted ? ["companion"] : []), ...after]);
			expect(agent.peekFollowUpQueue()).toEqual(accepted ? [] : [companion]);
		},
	);

	/** Each hook the loop awaits after it took a no-start reply and before it records it, with a reply that reaches it. */
	const AWAITS: {
		at: string;
		answers: "stop" | "toolUse";
		play: (stream: AssistantMessageEventStream) => void;
		arm: (agent: Agent, hooks: { audit?: () => unknown }, stop: () => void) => void;
	}[] = [
		{
			at: "the reply's transform",
			answers: "stop",
			play: replyEnding,
			arm: (agent, _hooks, stop) => {
				agent.transformAssistantMessage = async () => stop();
			},
		},
		{
			at: "the transform of a reply the stream ends with, no terminal event",
			answers: "stop",
			play: stream => stream.end(firstReply()),
			arm: (agent, _hooks, stop) => {
				agent.transformAssistantMessage = async () => stop();
			},
		},
		{
			at: "tool-dispatch preparation",
			answers: "toolUse",
			play: editEnding,
			arm: (agent, _hooks, stop) => {
				agent.beforeToolCall = async () => {
					stop();
					return undefined;
				};
			},
		},
		{
			at: "the Harmony recovery audit",
			answers: "toolUse",
			play: recoveredEditEnding,
			arm: (_agent, hooks, stop) => {
				hooks.audit = stop;
			},
		},
	];

	// Failure mode: an abort after the provider answered records the reply but queues the steer it answers to send again.
	it.each(AWAITS)(
		"records the steer before a no-start reply when an abort lands during $at",
		async ({ answers, play, arm }) => {
			const { agent, hooks, answer } = answerFirstLater(play);
			agent.setTools([edit]);
			arm(agent, hooks, () => agent.abort());
			const steer = user("queued steer");
			agent.steer(steer);
			answer();
			await agent.continue(undefined, { queuedOnly: true });

			expect(occurrences(agent, steer)).toBe(1);
			expect(agent.state.messages.indexOf(steer)).toBe(1);
			expect(agent.state.messages[2]).toMatchObject({ role: "assistant", stopReason: answers });
			expect(agent.peekSteeringQueue()).toEqual([]);
		},
	);

	// Failure mode: an abort before the provider answers counts as acceptance and records a steer no reply answered.
	it("keeps the steer queued and unrecorded when an abort lands before the no-start reply", async () => {
		const { agent, written, answer } = answerFirstLater(replyEnding);
		const steer = user("queued steer");
		agent.steer(steer);
		const running = agent.continue(undefined, { queuedOnly: true });
		await written;
		agent.abort();
		answer();
		await running;

		expect(occurrences(agent, steer)).toBe(0);
		expect(
			agent.state.messages.map(message => (message.role === "assistant" ? message.stopReason : message.role)),
		).toEqual(["stop", "aborted"]);
		expect(agent.peekSteeringQueue()).toEqual([steer]);
	});

	// Failure mode: a refusal after the loop took a no-start reply sends the steer that reply answered back to its queue.
	it("keeps the steer recorded when a refusal lands while the no-start reply is transformed", async () => {
		const refusal = new RangeError("usage denied");
		let refuse: ((error: unknown) => void) | undefined;
		const { agent, answer } = answerFirstLater((stream, options) => {
			refuse = options?.onDispatchRefusal;
			replyEnding(stream);
		});
		agent.transformAssistantMessage = async () => refuse?.(refusal);
		const steer = user("queued steer");
		agent.steer(steer);
		answer();
		await agent.continue(undefined, { queuedOnly: true });

		expect(roles(agent, new Map([[steer, "steer"]]))).toEqual(["assistant", "steer", "assistant"]);
		expect(refusedTurns(agent.state.messages)).toHaveLength(1);
		expect(agent.peekSteeringQueue()).toEqual([]);
	});

	// Failure mode: the host aborts as the provider's no-start reply arrives, and that reply is recorded while the steer
	// it answers goes back to the queue to be sent again.
	it.each([
		["opens no stream", false],
		["opens its stream", true],
	] as const)(
		"ends aborted with the steer requeued when the host aborts as a reply that %s arrives",
		async (_, starts) => {
			const { agent, answer } = answerFirstLater(stream => {
				const message = firstReply();
				if (starts) stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason: "stop", message });
			});
			agent.setOnModelCallDispatch(() => agent.abort());
			const steer = user("queued steer");
			agent.steer(steer);
			answer();
			await agent.continue(undefined, { queuedOnly: true });

			expect(
				agent.state.messages.map(message => (message.role === "assistant" ? message.stopReason : message.role)),
			).toEqual(["stop", "aborted"]);
			expect(agent.peekSteeringQueue()).toEqual([steer]);
		},
	);

	/**
	 * Aborts the run `depth` microtasks after `end` ends the first request's stream with a no-start reply, for each depth
	 * from 0 to 30. Returns the depths at which that reply (`replied`) and the steer it answers did not settle together,
	 * and the outcomes seen, so a sweep that never reaches the reply shows as such.
	 */
	async function sweepAborts(end: (stream: AssistantMessageEventStream) => void, replied: (agent: Agent) => boolean) {
		const split: number[] = [];
		const outcomes = new Set<string>();
		for (let depth = 0; depth <= 30; depth++) {
			const { agent, answer } = answerFirstLater(stream => {
				end(stream);
				let left = depth;
				const tick = () => (left-- > 0 ? queueMicrotask(tick) : agent.abort());
				tick();
			});
			agent.setTools([edit]);
			const steer = user("queued steer");
			agent.steer(steer);
			answer();
			await agent.continue(undefined, { queuedOnly: true });
			vi.restoreAllMocks();
			const answered = replied(agent);
			const recorded = occurrences(agent, steer) === 1 && agent.state.messages.indexOf(steer) === 1;
			const requeued = agent.peekSteeringQueue().includes(steer);
			outcomes.add(answered ? "replied" : "aborted");
			if (answered ? !recorded || requeued : recorded || !requeued) split.push(depth);
		}
		return { split, outcomes: [...outcomes].sort() };
	}

	// Failure mode: an abort a few ticks after a no-start reply arrives records that reply but queues the steer it answers
	// to be sent again.
	it.each([
		{
			reply: "reply the stream ends with, no terminal event",
			end: (stream: AssistantMessageEventStream) => stream.end(firstReply()),
			replied: (agent: Agent) =>
				agent.state.messages.some(
					message =>
						message.role === "assistant" &&
						message.content.some(block => block.type === "text" && block.text === "first reply"),
				),
		},
		{
			reply: "tool call recovered from leaked Harmony output",
			end: recoveredEditEnding,
			replied: (agent: Agent) =>
				agent.state.messages.some(message => message.role === "assistant" && message.stopReason === "toolUse"),
		},
	])("settles a no-start $reply and its steer together whenever an abort lands", async ({ end, replied }) => {
		expect(await sweepAborts(end, replied)).toEqual({ split: [], outcomes: ["aborted", "replied"] });
	});
});
