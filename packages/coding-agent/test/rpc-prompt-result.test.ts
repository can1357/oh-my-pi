import { describe, expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	RpcExtensionUserMessageTracker,
	RpcPromptResults,
	type RpcPromptTicket,
	reportPromptResult,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import { RpcSessionSettleWatcher } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-settle";
import type { ExtensionActions } from "../src/extensibility/extensions/types";
import { type InitializeExtensionsOptions, initializeExtensions } from "../src/modes/runtime-init";
import type { AgentSession, AgentSessionEvent } from "../src/session/agent-session";
import type { CostCapRefusal } from "../src/session/cost-gate";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { fakeSettleSession } from "./helpers/settle-session";

/** Prompt results for a fake session whose streaming state the test drives. */
function createHarness() {
	const frames: object[] = [];
	const session = fakeSettleSession();
	const results = new RpcPromptResults(session, frame => frames.push(frame));
	return { frames, session, results };
}

/**
 * prompt_result frames are deferred one macrotask behind the command response: the
 * first hop drains the prompt's microtask chain, the second runs the deferred writes.
 */
async function flushFrames(): Promise<void> {
	for (let hop = 0; hop < 2; hop++) {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
	}
}

function assistant(fields: Record<string, unknown> = {}): AgentMessage {
	return { ...createAssistantMessage(""), model: "claude-sonnet-4-5", content: [], ...fields };
}

function agentEnd(messages: AgentMessage[]): AgentSessionEvent {
	return { type: "agent_end", messages };
}

function agentPause(messages: AgentMessage[], yielded: boolean): AgentSessionEvent {
	return { type: "agent_pause", messages, yielded, awaiting: false };
}

function outcome(id: string, status = "completed", fields: object = {}) {
	return { type: "prompt_result", id, agentInvoked: true, status, sessionSettled: true, ...fields };
}

const throwError = (error: Error): never => {
	throw error;
};

async function extensionActions(
	members: object,
	options: Partial<InitializeExtensionsOptions> = {},
): Promise<ExtensionActions> {
	const captured = Promise.withResolvers<ExtensionActions>();
	const session = {
		extensionRunner: { initialize: captured.resolve, onError: () => {}, emit: async () => {} },
		...members,
	} as unknown as AgentSession;
	await initializeExtensions(session, {
		reportSendError: () => {},
		reportRuntimeError: event => {
			throw event.error;
		},
		...options,
	});
	return captured.promise;
}

const custom = { customType: "test", content: "context", display: true, details: "context" } as const;

const agentStart: AgentSessionEvent = { type: "agent_start" };

describe("RpcPromptResults", () => {
	test("reports a joined prompt only at the run's yield, not an unyielded pause", async () => {
		const { frames, session, results } = createHarness();
		session.isStreaming = true;
		const ticket = results.begin("req_1");
		results.settle(ticket);

		results.observe(agentPause([assistant({ stopReason: "toolUse" })], false));
		await flushFrames();
		expect(frames).toEqual([]);

		results.observe(agentStart);
		session.isStreaming = false;
		results.observe(agentEnd([assistant()]));
		await flushFrames();
		expect(frames).toEqual([outcome("req_1")]);
	});

	test("reports the prompt's own run when a stale agent_end arrives after acceptance", async () => {
		const { frames, results } = createHarness();
		const ticket = results.begin("req_2");
		// The previous prompt's run fails and settles after req_2 was accepted.
		results.observe(agentEnd([assistant({ stopReason: "error", errorMessage: "old failure" })]));
		results.observe(agentStart);
		results.observe(agentEnd([assistant()]));
		results.settle(ticket);
		await flushFrames();

		expect(frames).toEqual([outcome("req_2")]);
	});

	test("waits for the continuation when the prompt resolves idle after an unyielded pause", async () => {
		const { frames, results } = createHarness();
		const ticket = results.begin("req_3");
		results.observe(agentStart);
		results.observe(agentPause([assistant()], false));
		results.settle(ticket);
		await flushFrames();
		expect(frames).toEqual([]);

		results.observe(agentStart);
		results.observe(agentEnd([assistant({ stopReason: "aborted" })]));
		await flushFrames();
		expect(frames).toEqual([outcome("req_3", "aborted")]);
	});

	test("reports at a yielded pause while background work can still resume the run", async () => {
		const { frames, session, results } = createHarness();
		const ticket = results.begin("req_bg");
		results.observe(agentStart);
		// The turn is complete but an async job will deliver and resume the session.
		session.isRunActive = true;
		results.observe(agentPause([assistant()], true));
		results.settle(ticket);
		await flushFrames();

		expect(frames).toEqual([outcome("req_bg", "completed", { sessionSettled: false })]);
	});

	test("reports aborted when the prompt settles without any run (abort won before dispatch)", async () => {
		const { frames, results } = createHarness();
		results.settle(results.begin("req_4"));
		await flushFrames();

		expect(frames).toEqual([outcome("req_4", "aborted")]);
	});

	test.each([
		[400, "400 invalid_request_error: bad block", "\nraw-http-request=/home/u/.omp/logs/x.json", false],
		[529, "529 overloaded_error: Overloaded", "", true],
	] as const)(
		"reports provider HTTP %d without local diagnostics",
		async (httpStatus, message, diagnostics, retryable) => {
			const { frames, session, results } = createHarness();
			session.isStreaming = true;
			results.settle(results.begin("failed"));
			results.observe(
				agentEnd([
					assistant({ stopReason: "error", errorStatus: httpStatus, errorMessage: message + diagnostics }),
				]),
			);
			await flushFrames();
			expect(frames).toEqual([
				outcome("failed", "error", {
					sessionSettled: false,
					error: { message, provider: "anthropic", model: "claude-sonnet-4-5", httpStatus, retryable },
				}),
			]);
		},
	);

	test("reports an interrupted prompt's own aborted run, not the replacement run still streaming", async () => {
		const { frames, session, results } = createHarness();
		const interrupted = results.begin("req_old");
		results.observe(agentStart);
		results.observe(agentEnd([assistant({ stopReason: "aborted" })]));
		const replacement = results.begin("req_new");
		results.observe(agentStart);
		session.isStreaming = true;
		// The interrupted prompt's promise resolves only after the replacement run began.
		results.settle(interrupted);
		results.settle(replacement);
		session.isStreaming = false;
		results.observe(agentEnd([assistant()]));
		await flushFrames();

		expect(frames).toEqual([outcome("req_old", "aborted"), outcome("req_new")]);
	});

	test("aborts every open prompt on a session transition", async () => {
		const { frames, session, results } = createHarness();
		session.isStreaming = true;
		results.settle(results.begin("req_queued"));
		const running = results.begin("req_running");
		results.observe(agentStart);
		results.abortOpen();
		// The detached run never publishes its agent_end; the running prompt resolves afterwards.
		session.isStreaming = false;
		results.settle(running);
		results.observe(agentEnd([assistant()]));
		await flushFrames();

		expect(frames).toEqual([outcome("req_queued", "aborted"), outcome("req_running", "aborted")]);
	});

	test("writes prompt_result after output queued synchronously with the settle", async () => {
		const { frames, results } = createHarness();
		results.completeLocal(results.begin("req_6"));
		frames.push({ type: "response", id: "req_6" });
		await flushFrames();

		expect(frames).toEqual([
			{ type: "response", id: "req_6" },
			outcome("req_6", "completed", { agentInvoked: false }),
		]);
	});

	test("reports a run the cost gate stopped as an error with code cost_cap, and only that run", async () => {
		const { frames, session } = createHarness();
		const gate: { refusal?: CostCapRefusal } = {};
		const results = new RpcPromptResults(session, frame => frames.push(frame), undefined, {
			costCapRefusal: () => gate.refusal,
		});
		const message = "Cost cap reached: this session spent $1.50 of its $1.00 cap";

		const capped = results.begin("req_cap");
		results.observe(agentStart);
		gate.refusal = { spent: 1.5, cap: 1, message };
		results.observe(agentEnd([assistant({ stopReason: "aborted", errorMessage: message })]));
		results.settle(capped);
		// The next run sends its request (the cap was raised) and ends normally.
		const next = results.begin("req_next");
		results.observe(agentStart);
		results.observe(agentEnd([assistant()]));
		results.settle(next);
		await flushFrames();

		expect(frames).toEqual([
			outcome("req_cap", "error", { error: { message, retryable: false, code: "cost_cap" } }),
			outcome("req_next"),
		]);
	});

	test("reports a prompt the cost gate refused before dispatch as cost_cap, then settles the session", async () => {
		const { frames, session } = createHarness();
		const watcher = new RpcSessionSettleWatcher(session, frame => frames.push(frame));
		// An earlier run's stretch is still open: its settle check saw this prompt admitted.
		watcher.markActive();
		const gate: { refusal?: CostCapRefusal } = {};
		const results = new RpcPromptResults(session, frame => frames.push(frame), undefined, {
			costCapRefusal: () => gate.refusal,
			settledWithoutRun: () => void watcher.check(),
		});
		const message = "Cost cap reached: this session spent $1.50 of its $1.00 cap";

		const refused = results.begin("req_refused");
		gate.refusal = { spent: 1.5, cap: 1, message };
		results.settle(refused);
		// An abort that wins before dispatch, with no newer refusal, stays aborted.
		const aborted = results.begin("req_aborted");
		results.settle(aborted);
		await flushFrames();
		await flushFrames();

		expect(frames).toEqual([
			outcome("req_refused", "error", { error: { message, retryable: false, code: "cost_cap" } }),
			outcome("req_aborted", "aborted"),
			{ type: "session_settled" },
		]);
	});

	test.each<[string, (results: RpcPromptResults, ticket: RpcPromptTicket) => void, object]>([
		["pre-dispatch drop", (results, ticket) => results.settle(ticket), outcome("req_second", "aborted")],
		[
			"local completion",
			(results, ticket) => results.completeLocal(ticket),
			outcome("req_second", "completed", { agentInvoked: false }),
		],
		[
			"failure",
			(results, ticket) => results.fail(ticket, "validation failed"),
			outcome("req_second", "error", {
				agentInvoked: false,
				error: { message: "validation failed", retryable: false },
			}),
		],
	])(
		"prompt_result reading sessionSettled: false opens the stretch so a subsequent %s settles",
		async (_exit, exit, expected) => {
			const { frames, session } = createHarness();
			const watcher = new RpcSessionSettleWatcher(session, frame => frames.push(frame));
			const results = new RpcPromptResults(session, frame => frames.push(frame), undefined, {
				sessionSettled: () => watcher.isSettled(),
				settledWithoutRun: () => void watcher.check(),
			});

			const first = results.begin("req_first");
			const second = results.begin("req_second");
			session.hasAdmittedSubmission = true;
			results.settle(first);
			await flushFrames();
			await flushFrames();
			expect(frames).toEqual([outcome("req_first", "aborted", { sessionSettled: false })]);

			session.hasAdmittedSubmission = false;
			exit(results, second);
			await flushFrames();
			await flushFrames();
			expect(frames).toEqual([
				outcome("req_first", "aborted", { sessionSettled: false }),
				expected,
				{ type: "session_settled" },
			]);
		},
	);

	// Guard: with no agent_start and no not-settled answer, no-run exits emit no session_settled.
	test("guard: pre-dispatch drop, local completion, and failure write no session_settled when never unsettled", async () => {
		const { frames, session } = createHarness();
		const watcher = new RpcSessionSettleWatcher(session, frame => frames.push(frame));
		const results = new RpcPromptResults(session, frame => frames.push(frame), undefined, {
			sessionSettled: () => watcher.isSettled(),
			settledWithoutRun: () => void watcher.check(),
		});

		results.settle(results.begin("req_drop"));
		results.completeLocal(results.begin("req_local"));
		results.fail(results.begin("req_fail"), "boom");
		await flushFrames();
		await flushFrames();
		expect(frames).toEqual([
			outcome("req_drop", "aborted"),
			outcome("req_local", "completed", { agentInvoked: false }),
			outcome("req_fail", "error", { agentInvoked: false, error: { message: "boom", retryable: false } }),
		]);
	});
});

describe("reportPromptResult", () => {
	test("waits for the run when an extension command schedules agent work", async () => {
		const { frames, session, results } = createHarness();
		const extensionUserMessages = new RpcExtensionUserMessageTracker();
		const trackedPrompt = extensionUserMessages.watchPrompt(() => {
			extensionUserMessages.markAgentMessageTask();
			return Promise.resolve(false);
		});

		const ticket = results.begin("req_1");
		session.isStreaming = true;
		reportPromptResult({
			ticket,
			prompt: trackedPrompt.prompt,
			results,
			onError: throwError,
			hasExtensionAgentMessageTask: trackedPrompt.hasAgentMessageTask,
		});
		await flushFrames();
		expect(frames).toEqual([]);

		results.observe(agentStart);
		session.isStreaming = false;
		results.observe(agentEnd([assistant()]));
		await flushFrames();
		expect(frames).toEqual([outcome("req_1")]);
	});

	test("ignores extension user messages scheduled before the watched prompt", async () => {
		const { frames, results } = createHarness();
		const extensionUserMessages = new RpcExtensionUserMessageTracker();
		extensionUserMessages.markAgentMessageTask();
		const trackedPrompt = extensionUserMessages.watchPrompt(() => Promise.resolve(false));

		reportPromptResult({
			ticket: results.begin("req_1"),
			prompt: trackedPrompt.prompt,
			results,
			onError: throwError,
			hasExtensionAgentMessageTask: trackedPrompt.hasAgentMessageTask,
		});
		await flushFrames();

		expect(frames).toEqual([outcome("req_1", "completed", { agentInvoked: false })]);
	});

	test.each([
		["custom aside does not start work", false, false],
		["custom aside starts work", false, true],
		["user send starts work", true, true],
		["user send rejects", true, false],
	] as const)("prompt_result follows the extension outcome: %s", async (_name, userSend, startsTurn) => {
		const tracker = new RpcExtensionUserMessageTracker();
		const actions = await extensionActions(
			{
				sendCustomMessage: async () => startsTurn,
				sendUserMessage: async () => {
					if (!startsTurn) throw new Error("missing model");
				},
			},
			{ trackAgentInvokingMessage: task => tracker.trackAgentMessageTask(task) },
		);
		const { frames, results } = createHarness();
		const ticket = results.begin("extension");
		const tracked = tracker.watchPrompt(() => {
			if (userSend) actions.sendUserMessage("start work");
			else actions.sendMessage({ ...custom, attribution: "agent" }, { deliverAs: "aside" });
			return Promise.resolve(false);
		});
		reportPromptResult({
			ticket,
			prompt: tracked.prompt,
			results,
			onError: throwError,
			hasExtensionAgentMessageTask: tracked.hasAgentMessageTask,
			waitForExtensionAgentMessageTasks: tracked.waitForAgentMessageTasks,
		});
		if (startsTurn) {
			results.observe(agentStart);
			results.observe(agentEnd([assistant()]));
		}
		await flushFrames();
		expect(frames).toEqual([outcome("extension", "completed", { agentInvoked: startsTurn })]);
	});

	test("reports a rejected prompt through onError and a failed prompt_result", async () => {
		const { frames, results } = createHarness();
		const reported: Error[] = [];

		reportPromptResult({
			ticket: results.begin("req_1"),
			prompt: Promise.reject(new Error("No model selected.")),
			results,
			onError: error => reported.push(error),
		});
		await flushFrames();

		expect(reported.map(error => error.message)).toEqual(["No model selected."]);
		expect(frames).toEqual([
			outcome("req_1", "error", { agentInvoked: false, error: { message: "No model selected.", retryable: false } }),
		]);
	});
});

test("marks triggerTurn extension custom messages as agent work", async () => {
	let markCount = 0;
	let sentOptions: { triggerTurn?: boolean } | undefined;
	const actions = await extensionActions(
		{
			sendCustomMessage: async (_message: unknown, options?: { triggerTurn?: boolean }) => {
				sentOptions = options;
				return true;
			},
		},
		{
			reportSendError: (_action, error) => {
				throw error;
			},
			markAgentInvokingMessage: () => {
				markCount++;
			},
		},
	);
	actions.sendMessage({ ...custom, attribution: "user" }, { triggerTurn: true });
	await flushFrames();
	expect(markCount).toBe(1);
	expect(sentOptions).toEqual({ triggerTurn: true });
});

test("a no-turn extension send outside a prompt scope does not leak a rejection", async () => {
	const tracker = new RpcExtensionUserMessageTracker();
	const actions = await extensionActions(
		{ sendCustomMessage: async () => false },
		{
			trackAgentInvokingMessage: task => tracker.trackAgentMessageTask(task),
		},
	);
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		actions.sendMessage({ ...custom, attribution: "agent" }, { deliverAs: "aside" });
		await flushFrames();
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
	expect(unhandled).toEqual([]);
});

describe("RpcPromptResults with input left queued", () => {
	const userMessage = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 0 });

	/** Prompt results over a fake steer/follow-up queue, with a real settle watcher behind `settledWithoutRun`. */
	function createQueueHarness() {
		const frames: object[] = [];
		const queue = new Set<AgentMessage>();
		const session = {
			isRunActive: false,
			isStreaming: false,
			hasAdmittedSubmission: false,
			get queuedMessageCount() {
				return queue.size;
			},
		};
		const watcher = new RpcSessionSettleWatcher(session, frame => frames.push(frame));
		const results = new RpcPromptResults(session, frame => frames.push(frame), undefined, {
			isQueued: (message: AgentMessage) => queue.has(message),
			settledWithoutRun: () => void watcher.check(),
		});
		return {
			frames,
			session,
			queue,
			watcher,
			results,
			/** Feeds an event to the prompt results, then to the watcher, as RPC mode does. */
			observe: (event: AgentSessionEvent) => {
				results.observe(event);
				watcher.observe(event);
			},
			/** Opens ticket `id` for a prompt that pushed its message onto the queue, as `onPromptQueued` reports. */
			queuePrompt: (id: string) => {
				const ticket = results.begin(id);
				const message = userMessage(`${id}'s message`);
				queue.add(message);
				results.queued(ticket, [message]);
				return { ticket, message };
			},
		};
	}

	test.each([
		["reports an own run's abort at that run's yield while a follow-up stays queued", false],
		["never gives an own-run prompt the outcome of the later run that drains the queue", true],
	] as const)("%s", async (_name, laterRun) => {
		const { frames, queue, results } = createQueueHarness();
		const ticket = results.begin("P");
		results.observe(agentStart);
		// The abort holds a follow-up queued during P's run, and P's prompt resolves before that run's agent_end.
		const followUp = userMessage("keep me queued");
		queue.add(followUp);
		results.settle(ticket);
		results.observe(agentEnd([assistant({ stopReason: "aborted" })]));
		await flushFrames();
		if (laterRun) {
			queue.delete(followUp);
			results.observe(agentStart);
			results.observe(agentEnd([assistant()]));
			await flushFrames();
		}
		expect(frames).toEqual([outcome("P", "aborted", { sessionSettled: false })]);
	});

	test("writes an own run's prompt_result before the session_settled that closes its stretch", async () => {
		const { frames, queue, results, watcher, observe } = createQueueHarness();
		const ticket = results.begin("P");
		observe(agentStart);
		const followUp = userMessage("keep me queued");
		queue.add(followUp);
		results.settle(ticket);
		observe(agentEnd([assistant({ stopReason: "aborted" })]));
		await flushFrames();
		await flushFrames();
		// The host removes the held follow-up, which leaves nothing to run.
		queue.delete(followUp);
		void watcher.check();
		await flushFrames();
		await flushFrames();
		expect(frames).toEqual([outcome("P", "aborted", { sessionSettled: false }), { type: "session_settled" }]);
	});

	// A regression reports the prompt for a run that never read its message, or holds it behind other input.
	test.each([
		["waits at a yield while its own message stays queued", false],
		["reports the first yield after its message left the queue, while other input stays queued", true],
	] as const)("a prompt queued into a live run %s", async (_name, taken) => {
		const { frames, session, queue, results, queuePrompt } = createQueueHarness();
		session.isStreaming = true;
		const { ticket, message } = queuePrompt("Q");
		results.settle(ticket);
		if (taken) queue.delete(message);
		queue.add(userMessage("queued later"));
		session.isStreaming = false;
		results.observe(agentEnd([assistant({ stopReason: "aborted" })]));
		await flushFrames();
		expect(frames).toEqual(taken ? [outcome("Q", "aborted", { sessionSettled: false })] : []);
	});

	test("withdraw reports a queued prompt the host takes back as aborted, before session_settled", async () => {
		const { frames, session, queue, results, observe, queuePrompt } = createQueueHarness();
		session.isStreaming = true;
		observe(agentStart);
		const { ticket, message } = queuePrompt("Q");
		results.settle(ticket);
		// An abort ends the run and holds the message.
		session.isStreaming = false;
		observe(agentEnd([assistant({ stopReason: "aborted" })]));
		await flushFrames();
		await flushFrames();
		expect(frames).toEqual([]);

		expect(results.withdraw(() => queue.delete(message))).toBe(true);
		await flushFrames();
		await flushFrames();
		expect(frames).toEqual([outcome("Q", "aborted"), { type: "session_settled" }]);
	});

	test("withdraw leaves a prompt whose message the run already took to report that run", async () => {
		const { frames, session, queue, results, queuePrompt } = createQueueHarness();
		session.isStreaming = true;
		const { ticket, message } = queuePrompt("Q");
		results.settle(ticket);
		const other = userMessage("queued later");
		queue.add(other);
		// The run takes Q's message, then the host removes the other one.
		queue.delete(message);
		results.withdraw(() => queue.delete(other));
		await flushFrames();
		expect(frames).toEqual([]);

		session.isStreaming = false;
		results.observe(agentEnd([assistant()]));
		await flushFrames();
		expect(frames).toEqual([outcome("Q")]);
	});

	test("withdraw before the prompt settles reports it once", async () => {
		const { frames, session, queue, results, queuePrompt } = createQueueHarness();
		session.isStreaming = true;
		const { ticket, message } = queuePrompt("Q");
		// The host takes the message back before the prompt's own promise settles.
		results.withdraw(() => queue.delete(message));
		results.settle(ticket);
		await flushFrames();
		session.isStreaming = false;
		results.observe(agentEnd([assistant()]));
		await flushFrames();
		expect(frames).toEqual([outcome("Q", "aborted", { sessionSettled: false })]);
	});

	test("a queued prompt settled on an idle session waits while its message stays queued", async () => {
		// A regression reports it aborted at once, and its message then runs with no prompt_result.
		const { frames, session, queue, results, queuePrompt } = createQueueHarness();
		session.isStreaming = true;
		const { ticket, message } = queuePrompt("Q");
		// An abort ends the live run and holds the message before the prompt's promise settles.
		session.isStreaming = false;
		results.observe(agentEnd([assistant({ stopReason: "aborted" })]));
		results.settle(ticket);
		await flushFrames();
		expect(frames).toEqual([]);

		// The held message runs later; that run is the prompt's outcome.
		queue.delete(message);
		results.observe(agentStart);
		results.observe(agentEnd([assistant()]));
		await flushFrames();
		expect(frames).toEqual([outcome("Q")]);
	});

	test("a joined prompt waits for the queue to drain across a later run that leaves input queued", async () => {
		// A regression gives it the outcome of a later run that never read the input it joined.
		const { frames, session, queue, results } = createQueueHarness();
		session.isStreaming = true;
		results.observe(agentStart);
		const ticket = results.begin("J");
		// J's extension command queues a follow-up into live run A; J records no message of its own.
		const followUp = userMessage("extension follow-up");
		queue.add(followUp);
		results.settle(ticket);
		// An abort ends run A and holds the follow-up; run B starts and aborts while it stays queued.
		session.isStreaming = false;
		results.observe(agentEnd([assistant({ stopReason: "aborted" })]));
		results.observe(agentStart);
		results.observe(agentEnd([assistant({ stopReason: "aborted" })]));
		await flushFrames();
		expect(frames).toEqual([]);

		// Run C reads the follow-up; its yield is J's outcome.
		queue.delete(followUp);
		results.observe(agentStart);
		results.observe(agentEnd([assistant()]));
		await flushFrames();
		expect(frames).toEqual([outcome("J")]);
	});
});
