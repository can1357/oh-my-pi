import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { RpcSessionSettleWatcher } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-settle";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeWithRetries, withTimeout } from "@oh-my-pi/pi-utils";
import { fakeSettleSession } from "./helpers/settle-session";
import { createExtensionSession, disposeTestSessions } from "./helpers/t-agent-session-7";

const agentStart: AgentSessionEvent = { type: "agent_start" };
const yieldedPause: AgentSessionEvent = { type: "agent_pause", messages: [], yielded: true, awaiting: true };
const agentEnd: AgentSessionEvent = { type: "agent_end", messages: [] };

function harness(session = fakeSettleSession()) {
	const frames: object[] = [];
	const watcher = new RpcSessionSettleWatcher(session, frame => frames.push(frame));
	return { session, frames, watcher };
}

function nextMacrotask(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

async function settleLoop(): Promise<void> {
	for (let hop = 0; hop < 4; hop++) await nextMacrotask();
}

describe("RpcSessionSettleWatcher", () => {
	test("a paused run settles only at its agent_end", async () => {
		const { session, frames, watcher } = harness();

		// A transition check without agent activity owes no frame.
		await watcher.check();
		expect(frames).toEqual([]);

		// The model yields while a background job can still resume the run.
		session.isRunActive = true;
		watcher.observe(agentStart);
		watcher.observe(yieldedPause);
		await watcher.check();
		await settleLoop();
		expect(frames).toEqual([]);

		// The job result resumes the run; the follow-up loop ends it.
		watcher.observe(agentStart);
		session.isRunActive = false;
		watcher.observe(agentEnd);
		await settleLoop();

		expect(frames).toEqual([{ type: "session_settled" }]);
	});

	test("does not settle while another run is live, then settles on that run's end once", async () => {
		const { session, frames, watcher } = harness();

		watcher.observe(agentStart);
		session.isRunActive = true;
		session.isStreaming = true;
		watcher.observe(agentEnd);
		await settleLoop();
		expect(frames).toEqual([]);

		session.isRunActive = false;
		session.isStreaming = false;
		watcher.observe(agentEnd);
		await settleLoop();
		watcher.observe(agentEnd);
		await settleLoop();

		// One stretch of activity settles once, even with a repeated end.
		expect(frames).toEqual([{ type: "session_settled" }]);
	});

	test("isSettled() reporting false for an admitted submission marks active so check() settles once cleared", async () => {
		const { session, frames, watcher } = harness();
		session.hasAdmittedSubmission = true;

		expect(watcher.isSettled()).toBe(false);
		await watcher.check();
		await settleLoop();
		expect(frames).toEqual([]);

		session.hasAdmittedSubmission = false;
		await watcher.check();
		await settleLoop();
		expect(frames).toEqual([{ type: "session_settled" }]);
	});

	test("isSettled() arms one coalesced re-check on waitForAdmittedSubmissions and settles when it resolves", async () => {
		const session = fakeSettleSession();
		let waitCalls = 0;
		const waitForAdmittedSubmissions = session.waitForAdmittedSubmissions;
		session.waitForAdmittedSubmissions = () => {
			waitCalls++;
			return waitForAdmittedSubmissions();
		};
		session.hasAdmittedSubmission = true;
		const { frames, watcher } = harness(session);

		expect(watcher.isSettled()).toBe(false);
		expect(watcher.isSettled()).toBe(false);
		expect(watcher.isSettled()).toBe(false);
		expect(waitCalls).toBe(1);
		await settleLoop();
		expect(frames).toEqual([]);

		session.hasAdmittedSubmission = false;
		await settleLoop();
		expect(frames).toEqual([{ type: "session_settled" }]);
	});

	test("agent_end while another submission is admitted settles once that admitted submission exits without agent_start", async () => {
		const { session, frames, watcher } = harness();

		watcher.observe(agentStart);
		session.hasAdmittedSubmission = true;
		watcher.observe(agentEnd);
		await settleLoop();
		expect(frames).toEqual([]);

		session.hasAdmittedSubmission = false;
		await settleLoop();
		expect(frames).toEqual([{ type: "session_settled" }]);
	});

	test("disposing a session during a pending stream wait runs one check and arms no second re-check", async () => {
		const session = fakeSettleSession();
		let waitCalls = 0;
		const waitForStreamEnd = session.waitForStreamEnd;
		session.waitForStreamEnd = () => {
			waitCalls++;
			return waitForStreamEnd();
		};
		session.isStreaming = true;
		const { frames, watcher } = harness(session);
		let checkCalls = 0;
		const check = watcher.check.bind(watcher);
		watcher.check = () => {
			checkCalls++;
			return check();
		};

		expect(watcher.isSettled()).toBe(false);
		expect(waitCalls).toBe(1);
		await settleLoop();
		expect(checkCalls).toBe(0);

		// Dispose while isStreaming still holds: the pending wait resolves, one check runs, and no new wait is armed.
		session.isDisposed = true;
		await settleLoop();
		expect(checkCalls).toBe(1);
		expect(waitCalls).toBe(1);
		expect(frames).toEqual([]);
	});

	test("a wait that ends inside a session transition settles nothing until it ends, then re-arms for the restored state", async () => {
		const { session, frames, watcher } = harness();
		session.queuedMessageCount = 1;
		expect(watcher.isSettled()).toBe(false);

		// A switch moves the queue aside: the queue wait ends on that transient state.
		session.isSessionTransitioning = true;
		session.queuedMessageCount = 0;
		await settleLoop();
		expect(frames).toEqual([]);

		// The switch rolls back and restores the queue; no host check follows.
		session.queuedMessageCount = 1;
		session.isSessionTransitioning = false;
		await settleLoop();
		expect(frames).toEqual([]);

		// The host empties the restored queue: the stretch settles once.
		session.queuedMessageCount = 0;
		await settleLoop();
		expect(frames).toEqual([{ type: "session_settled" }]);
	});

	test("holds write no session_settled until the last one is released, which settles once", async () => {
		const { frames, watcher } = harness();
		const releaseFirst = watcher.hold();
		const releaseSecond = watcher.hold();

		// A run ends and a host check runs while both holds are open.
		watcher.observe(agentStart);
		watcher.observe(agentEnd);
		await watcher.check();
		await settleLoop();
		expect(frames).toEqual([]);

		releaseFirst();
		await settleLoop();
		expect(frames).toEqual([]);

		// A release acts once: calling it again must not close the other hold.
		releaseFirst();
		await settleLoop();
		expect(frames).toEqual([]);

		releaseSecond();
		await settleLoop();
		expect(frames).toEqual([{ type: "session_settled" }]);
	});

	test("a hold opened and released while a check waits between its hops writes a frame queued meanwhile first", async () => {
		const { frames, watcher } = harness();
		watcher.observe(agentStart);
		const checking = watcher.check();
		// The check's first hop runs, and the check queues its second hop in the microtasks after it.
		await nextMacrotask();
		for (let turn = 0; turn < 4; turn++) await Promise.resolve();

		const release = watcher.hold();
		// Stands for a prompt_result the held change reports: written one macrotask later.
		setImmediate(() => frames.push({ type: "prompt_result" }));
		release();
		await checking;
		await settleLoop();
		expect(frames).toEqual([{ type: "prompt_result" }, { type: "session_settled" }]);
	});

	test("isSettled() reads a running session transition as busy, and the transition's end settles that stretch once", async () => {
		const { session, frames, watcher } = harness();
		session.isSessionTransitioning = true;
		expect(watcher.isSettled()).toBe(false);
		// A check while the transition runs writes nothing.
		await watcher.check();
		await settleLoop();
		expect(frames).toEqual([]);

		// The change starts no run and no host check follows: its end alone closes the busy answer.
		session.isSessionTransitioning = false;
		await settleLoop();
		expect(frames).toEqual([{ type: "session_settled" }]);
	});

	test("isSettled() reads an open hold as busy, and the release of the last hold settles that stretch once", async () => {
		const { frames, watcher } = harness();
		const releaseFirst = watcher.hold();
		const releaseSecond = watcher.hold();
		expect(watcher.isSettled()).toBe(false);

		releaseFirst();
		await settleLoop();
		expect(frames).toEqual([]);

		releaseSecond();
		await settleLoop();
		expect(frames).toEqual([{ type: "session_settled" }]);
	});

	test("a transition that ends while a run is still open writes no frame, and the run's agent_end settles the stretch once", async () => {
		const { session, frames, watcher } = harness();
		session.isSessionTransitioning = true;
		expect(watcher.isSettled()).toBe(false);

		// A run is open when the transition ends.
		session.isRunActive = true;
		session.isSessionTransitioning = false;
		await settleLoop();
		expect(frames).toEqual([]);

		session.isRunActive = false;
		watcher.observe(agentEnd);
		await settleLoop();
		expect(frames).toEqual([{ type: "session_settled" }]);
	});
});

describe("AgentSession settle waits on dispose", () => {
	afterEach(async () => {
		await disposeTestSessions();
	});

	test("waitForStreamEnd resolves when a session is disposed while a prompt is held in before_agent_start", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { session } = await createExtensionSession(pi => {
			pi.on("before_agent_start", async () => {
				entered.resolve();
				await release.promise;
				return undefined;
			});
		});

		const prompt = session.prompt("hold in before_agent_start");
		try {
			await withTimeout(entered.promise, 5_000, "before_agent_start never ran");
			expect(session.isStreaming).toBe(true);

			const streamEnded = session.waitForStreamEnd();
			await session.dispose();
			await withTimeout(streamEnded, 1_000, "waitForStreamEnd did not resolve on dispose");
		} finally {
			release.resolve();
			await prompt.catch(() => {});
		}
	});
});

describe("RPC session settlement over RpcClient", () => {
	let client: RpcClient;
	let directory: string;

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-settle-"));
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "settle-hold-rpc-agent.ts")],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
		});
	});

	afterEach(async () => {
		await client?.stop();
		await removeWithRetries(directory);
	});

	test("waitForSettled resolves after abort drops an admitted prompt before agent_start", async () => {
		await client.start();
		let agentStarted = false;
		const startHeld = Promise.withResolvers<void>();
		const promptResultGate = Promise.withResolvers<RpcPromptResultFrame>();
		const frameLog: string[] = [];
		let promptId = "";

		const unsubEvent = client.onEvent(event => {
			if (event.type === "agent_start") agentStarted = true;
		});
		const unsubSession = client.onSessionEvent(event => {
			if (event.type === "notice" && event.message === "start held") startHeld.resolve();
		});
		const unsubPromptResult = client.onPromptResult(result => {
			frameLog.push(`prompt_result:${result.id ?? ""}`);
			if (result.id === promptId) promptResultGate.resolve(result);
		});
		const unsubSettled = client.onSessionSettled(() => {
			frameLog.push("session_settled");
		});

		try {
			promptId = await client.prompt("hold-start: abort me");
			await withTimeout(startHeld.promise, 10_000, "before_agent_start hold notice never arrived");
			expect((await client.getState()).isSettled).toBe(false);
			expect(agentStarted).toBe(false);

			const settled = client.waitForSettled(3000);
			// Ensure waitForSettled's own get_state has already been answered before aborting.
			expect((await client.getState()).isSettled).toBe(false);
			void settled.catch(() => {});

			await client.abort();
			const result = await withTimeout(promptResultGate.promise, 2_000, "aborted prompt_result never arrived");
			expect(result).toMatchObject({ id: promptId, status: "aborted" });

			await settled;
			expect(agentStarted).toBe(false);
			expect(frameLog).toEqual([`prompt_result:${promptId}`, "session_settled"]);
		} finally {
			unsubEvent();
			unsubSession();
			unsubPromptResult();
			unsubSettled();
		}
	}, 30_000);

	// An RPC abort holds a follow-up queued during the aborted run while the session is idle, so
	// get_state reports the session busy; the host then empties the queue without a run starting.
	test.each<[string, () => Promise<unknown>, unknown]>([
		["remove_queued_message", () => client.removeQueuedMessage("keep me queued", "followUp"), { removed: true }],
		[
			"abort_and_restore_queue",
			() => client.abortAndRestoreQueue(),
			{ steering: [], followUp: [{ text: "keep me queued", richText: ["keep me queued"] }] },
		],
	])(
		"waitForSettled resolves after %s empties a follow-up the abort held",
		async (_command, emptyQueue, emptied) => {
			await client.start();
			let abortSent = false;
			let agentStartedAfterAbort = false;
			let actionSent = false;
			let settledBeforeAction = false;
			let settledAfterAction = false;
			const turnStarted = Promise.withResolvers<void>();

			const unsubEvent = client.onEvent(event => {
				if (event.type === "turn_start") turnStarted.resolve();
				else if (event.type === "agent_start" && abortSent) agentStartedAfterAbort = true;
			});
			const unsubSettled = client.onSessionSettled(() => {
				if (actionSent) settledAfterAction = true;
				else settledBeforeAction = true;
			});

			try {
				await client.prompt("start a long turn");
				await withTimeout(turnStarted.promise, 10_000, "the long turn never started");
				await client.followUp("keep me queued");
				abortSent = true;
				await client.abort();
				expect(await client.getState()).toMatchObject({ isSettled: false, queuedMessageCount: 1 });

				const settled = client.waitForSettled(3000);
				// Ensure waitForSettled's own get_state has already been answered before emptying the queue.
				expect((await client.getState()).isSettled).toBe(false);
				void settled.catch(() => {});

				// Set before sending: the client can read the response and the session_settled behind it in one chunk.
				actionSent = true;
				expect(await emptyQueue()).toEqual(emptied);
				await settled;
				expect(settledBeforeAction).toBe(false);
				expect(settledAfterAction).toBe(true);
				expect(agentStartedAfterAbort).toBe(false);
			} finally {
				unsubEvent();
				unsubSettled();
			}
		},
		30_000,
	);

	// An extension's agent-attributed follow-up counts toward queuedMessageCount (and keeps
	// isSettled false) without appearing in the user-only queue_update snapshot; clearing it on
	// an idle session via abort_and_restore_queue emits neither queue_update nor agent_end.
	test("waitForSettled resolves after abort_and_restore_queue clears an agent-attributed follow-up the abort held", async () => {
		await client.start();
		let abortSent = false;
		let agentStartedAfterAbort = false;
		let actionSent = false;
		let settledBeforeAction = false;
		let settledAfterAction = 0;
		const followUpQueued = Promise.withResolvers<void>();

		const unsubEvent = client.onEvent(event => {
			if (event.type === "agent_start" && abortSent) agentStartedAfterAbort = true;
		});
		const unsubSession = client.onSessionEvent(event => {
			if (event.type === "notice" && event.message === "agent followup queued") followUpQueued.resolve();
		});
		const unsubSettled = client.onSessionSettled(() => {
			if (actionSent) settledAfterAction++;
			else settledBeforeAction = true;
		});

		try {
			await client.prompt("start a long turn agent-followup");
			await withTimeout(followUpQueued.promise, 10_000, "agent follow-up was never queued");
			abortSent = true;
			await client.abort();
			expect(await client.getState()).toMatchObject({ isSettled: false, queuedMessageCount: 1 });

			const settled = client.waitForSettled(3000);
			// Ensure waitForSettled's own get_state has already been answered before clearing the queue.
			expect((await client.getState()).isSettled).toBe(false);
			void settled.catch(() => {});

			// Set before sending: the client can read the response and the session_settled behind it in one chunk.
			actionSent = true;
			expect(await client.abortAndRestoreQueue()).toEqual({ steering: [], followUp: [] });
			await settled;
			expect(settledBeforeAction).toBe(false);
			expect(settledAfterAction).toBe(1);
			expect(agentStartedAfterAbort).toBe(false);
		} finally {
			unsubEvent();
			unsubSession();
			unsubSettled();
		}
	}, 30_000);

	// `resume` on an idle session schedules a continuation that streams before agent_start while
	// its usage preflight runs; an RPC abort there skips the continuation and no agent_end follows.
	test("waitForSettled resolves after abort skips a resume held in the usage preflight", async () => {
		await client.start();
		let resumeSent = false;
		let secondAbortSent = false;
		let agentStartedAfterResume = false;
		let settledBeforeSecondAbort = false;
		let settledAfterSecondAbort = false;
		const turnStarted = Promise.withResolvers<void>();
		const abortedRunSettled = Promise.withResolvers<void>();
		const preflightHeld = Promise.withResolvers<void>();

		const unsubEvent = client.onEvent(event => {
			if (event.type === "turn_start") turnStarted.resolve();
			else if (event.type === "agent_start" && resumeSent) agentStartedAfterResume = true;
		});
		const unsubSession = client.onSessionEvent(event => {
			if (event.type === "notice" && event.message === "preflight held") preflightHeld.resolve();
		});
		const unsubSettled = client.onSessionSettled(() => {
			if (secondAbortSent) settledAfterSecondAbort = true;
			else if (resumeSent) settledBeforeSecondAbort = true;
			else abortedRunSettled.resolve();
		});

		try {
			await client.prompt("start a long turn hold-resume");
			await withTimeout(turnStarted.promise, 10_000, "the long turn never started");
			await client.abort();
			// The aborted run's own stretch closes first, so a later session_settled belongs to the resume.
			await withTimeout(abortedRunSettled.promise, 10_000, "the aborted run never settled");

			resumeSent = true;
			await client.resume();
			await withTimeout(preflightHeld.promise, 10_000, "the resume never reached the usage preflight");
			expect((await client.getState()).isSettled).toBe(false);
			expect(agentStartedAfterResume).toBe(false);

			const settled = client.waitForSettled(3000);
			// Ensure waitForSettled's own get_state has already been answered before aborting.
			expect((await client.getState()).isSettled).toBe(false);
			void settled.catch(() => {});

			// Set before sending: the client can read the response and the session_settled behind it in one chunk.
			secondAbortSent = true;
			await client.abort();
			await settled;
			expect(settledBeforeSecondAbort).toBe(false);
			expect(settledAfterSecondAbort).toBe(true);
			expect(agentStartedAfterResume).toBe(false);
		} finally {
			unsubEvent();
			unsubSession();
			unsubSettled();
		}
	}, 30_000);

	// A paused run awaiting a background job can be the only busy settle input (isRunActive true;
	// stream, admission, and queue clear). `/session delete` sent as an RPC prompt calls
	// session.newSession({ drop: true }) directly, closing the run with no agent_end. A pinned provider
	// session id keeps the session id, so the builtin answers locally and writes no prompt_result; without
	// a pin the id changes and the prompt reports. Either way that report comes before session_settled.
	test.each<[string, Record<string, string>, boolean]>([
		["a pinned", { SETTLE_HOLD_PROVIDER_SESSION_ID: "pinned-provider-session" }, false],
		["an unpinned", {}, true],
	])(
		"waitForSettled resolves after /session delete closes a paused run on %s provider session id",
		async (_pin, pinEnv, deleteReports) => {
			client = new RpcClient({
				command: [process.execPath, path.join(import.meta.dir, "fixtures", "settle-hold-rpc-agent.ts")],
				cwd: directory,
				env: {
					PI_CODING_AGENT_DIR: directory,
					PI_NO_TITLE: "1",
					SETTLE_HOLD_PERSIST: "1",
					SETTLE_HOLD_PAUSED_JOB: "1",
					...pinEnv,
				},
			});
			await client.start();
			let deleteSent = false;
			let agentEndAfterDelete = false;
			let settledBeforeDelete = 0;
			const framesAfterDelete: string[] = [];
			let firstPromptId = "";
			const firstPromptResult = Promise.withResolvers<RpcPromptResultFrame>();

			const unsubEvent = client.onEvent(event => {
				if (event.type === "agent_end" && deleteSent) agentEndAfterDelete = true;
			});
			const unsubPromptResult = client.onPromptResult(result => {
				if (result.id === firstPromptId) firstPromptResult.resolve(result);
				else if (deleteSent) framesAfterDelete.push(`prompt_result:${result.id ?? ""}`);
			});
			const unsubSettled = client.onSessionSettled(() => {
				if (deleteSent) framesAfterDelete.push("session_settled");
				else settledBeforeDelete++;
			});

			try {
				firstPromptId = await client.prompt("finish and pause");
				const result = await withTimeout(firstPromptResult.promise, 10_000, "first prompt_result never arrived");
				expect(result).toMatchObject({ id: firstPromptId, status: "completed", sessionSettled: false });

				const beforeDelete = await client.getState();
				expect(beforeDelete).toMatchObject({
					isSettled: false,
					isStreaming: false,
					queuedMessageCount: 0,
					hasPendingAsyncWork: true,
				});
				expect(beforeDelete.sessionFile).toBeTruthy();

				const settled = client.waitForSettled(3000);
				// Ensure waitForSettled's own get_state has already been answered before deleting the session.
				expect((await client.getState()).isSettled).toBe(false);
				void settled.catch(() => {});

				// Set before sending: the client can read the response and the session_settled behind it in one chunk.
				deleteSent = true;
				const deleteId = await client.prompt("/session delete");
				await settled;
				const afterDelete = await client.getState();
				expect(settledBeforeDelete).toBe(0);
				expect(framesAfterDelete).toEqual(
					deleteReports ? [`prompt_result:${deleteId}`, "session_settled"] : ["session_settled"],
				);
				expect(agentEndAfterDelete).toBe(false);
				expect(afterDelete.isSettled).toBe(true);
				expect(afterDelete.sessionFile).not.toBe(beforeDelete.sessionFile);
				expect(afterDelete.sessionId).not.toBe(beforeDelete.sessionId);
			} finally {
				unsubEvent();
				unsubPromptResult();
				unsubSettled();
			}
		},
		30_000,
	);

	// A switch moves the queues aside while it loads its target; a rejected cwd change rolls it back
	// and restores them. A stretch that only a held follow-up keeps busy must not settle meanwhile.
	test("waitForSettled waits out a switch_session that rolls back a rejected cwd and settles once the restored follow-up is removed", async () => {
		const otherProject = path.join(directory, "other-project");
		await fs.mkdir(otherProject, { recursive: true });
		const target = SessionManager.create(await fs.realpath(directory), path.join(directory, "other-sessions"));
		target.appendMessage({ role: "user", content: "target", timestamp: 1 });
		await target.ensureOnDisk();
		await target.flush();
		await target.close();
		const targetFile = target.getSessionFile();
		if (!targetFile) throw new Error("the target session was not written");

		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "settle-hold-rpc-agent.ts")],
			cwd: directory,
			env: {
				PI_CODING_AGENT_DIR: directory,
				PI_NO_TITLE: "1",
				SETTLE_HOLD_PERSIST: "1",
				SETTLE_HOLD_SLOW_LOAD_MS: "300",
				SETTLE_HOLD_LOAD_CWD: otherProject,
			},
		});
		await client.start();
		type Phase = "setup" | "switching" | "switched" | "removing";
		let phase: Phase = "setup";
		const settledIn: Phase[] = [];
		let abortSent = false;
		let agentStartedAfterAbort = false;
		const turnStarted = Promise.withResolvers<void>();

		const unsubEvent = client.onEvent(event => {
			if (event.type === "turn_start") turnStarted.resolve();
			else if (event.type === "agent_start" && abortSent) agentStartedAfterAbort = true;
		});
		const unsubSettled = client.onSessionSettled(() => {
			settledIn.push(phase);
		});

		try {
			await client.prompt("start a long turn");
			await withTimeout(turnStarted.promise, 10_000, "the long turn never started");
			await client.followUp("keep me queued");
			abortSent = true;
			await client.abort();
			expect(await client.getState()).toMatchObject({ isSettled: false, queuedMessageCount: 1 });

			const settled = client.waitForSettled(3000);
			// Ensure waitForSettled's own get_state has already been answered before switching.
			expect((await client.getState()).isSettled).toBe(false);
			void settled.catch(() => {});

			phase = "switching";
			expect(await client.switchSession({ sessionPath: targetFile })).toEqual({ cancelled: true });
			phase = "switched";
			expect(settledIn).toEqual([]);
			expect(await client.getState()).toMatchObject({ isSettled: false, queuedMessageCount: 1 });

			// Set before sending: the client can read the response and the session_settled behind it in one chunk.
			phase = "removing";
			expect(await client.removeQueuedMessage("keep me queued", "followUp")).toEqual({ removed: true });
			await settled;
			expect((await client.getState()).isSettled).toBe(true);
			expect(settledIn).toEqual(["removing"]);
			expect(agentStartedAfterAbort).toBe(false);
		} finally {
			unsubEvent();
			unsubSettled();
		}
	}, 30_000);

	// A switch adopts the target's journaled goal after AgentSession's transition has ended: the goal
	// reconcile notifies extensions (goal_updated) before the handler closes the detached run's prompt.
	// A re-check armed by the busy answer must not settle the session while that hook holds the switch.
	test("waitForSettled after a switch_session that a goal_updated hook holds sees the detached prompt's aborted prompt_result first", async () => {
		const target = SessionManager.create(await fs.realpath(directory), path.join(directory, "saved-sessions"));
		target.appendMessage({ role: "user", content: "target", timestamp: 1 });
		target.appendModeChange("goal_paused", {
			goal: {
				id: "held-goal",
				objective: "hold-goal: adopted by the switch",
				status: "paused",
				tokensUsed: 0,
				timeUsedSeconds: 0,
				createdAt: 1,
				updatedAt: 1,
			},
		});
		await target.ensureOnDisk();
		await target.flush();
		await target.close();
		const targetFile = target.getSessionFile();
		if (!targetFile) throw new Error("the target session was not written");

		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "settle-hold-rpc-agent.ts")],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1", SETTLE_HOLD_PERSIST: "1" },
		});
		await client.start();
		const turnStarted = Promise.withResolvers<void>();
		const goalHookHeld = Promise.withResolvers<void>();
		const frameLog: string[] = [];

		const unsubEvent = client.onEvent(event => {
			if (event.type === "turn_start") turnStarted.resolve();
		});
		const unsubSession = client.onSessionEvent(event => {
			if (event.type === "notice" && event.message === "goal hook held") goalHookHeld.resolve();
		});
		const unsubPromptResult = client.onPromptResult(result => {
			frameLog.push(`prompt_result:${result.id ?? ""}:${result.status}`);
		});
		const unsubSettled = client.onSessionSettled(() => {
			frameLog.push("session_settled");
		});

		try {
			const promptId = await client.prompt("start a long turn");
			await withTimeout(turnStarted.promise, 10_000, "the long turn never started");
			expect((await client.getState()).isSettled).toBe(false);

			const settled = client.waitForSettled(10_000);
			// Ensure waitForSettled's own get_state has already been answered before switching.
			expect((await client.getState()).isSettled).toBe(false);
			void settled.catch(() => {});

			const switched = client.switchSession({ sessionPath: targetFile });
			void switched.catch(() => {});
			// The fixture's hook notifies only after a settle check due when it began could have written its frame.
			await withTimeout(goalHookHeld.promise, 10_000, "the adopted goal's goal_updated hook never ran");
			// abort_branch_summary overtakes the serialized switch and releases the hook.
			await client.abortBranchSummary();
			expect(await switched).toEqual({ cancelled: false });
			await settled;
			expect(frameLog).toEqual([`prompt_result:${promptId}:aborted`, "session_settled"]);
		} finally {
			unsubEvent();
			unsubSession();
			unsubPromptResult();
			unsubSettled();
		}
	}, 30_000);
});

/** A prompt_result or session_settled frame, as the client received it. */
type RecordedFrame =
	| Pick<RpcPromptResultFrame, "type" | "id" | "status" | "agentInvoked" | "sessionSettled">
	| { type: "session_settled" };

describe("RPC session changes over RpcClient", () => {
	let client: RpcClient | undefined;
	let directory: string;

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-session-change-"));
	});

	afterEach(async () => {
		await client?.stop();
		client = undefined;
		await removeWithRetries(directory);
	});

	async function startClient(env: Record<string, string> = {}): Promise<RpcClient> {
		const started = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "session-change-rpc-agent.ts")],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1", ...env },
		});
		client = started;
		await started.start();
		return started;
	}

	/**
	 * Records every prompt_result and session_settled in arrival order. `reported(id)`, `noticed(message)` and
	 * `settled()` resolve once that prompt's result, that fixture notice or a session_settled has arrived, also
	 * when it arrived before the call.
	 */
	function watchFrames(rpc: RpcClient) {
		const frames: RecordedFrame[] = [];
		const arrivals = new Map<string, PromiseWithResolvers<void>>();
		const arrival = (key: string): PromiseWithResolvers<void> => {
			let entry = arrivals.get(key);
			if (!entry) {
				entry = Promise.withResolvers<void>();
				arrivals.set(key, entry);
			}
			return entry;
		};
		const unsubscribers = [
			rpc.onPromptResult(({ type, id, status, agentInvoked, sessionSettled }) => {
				frames.push({ type, id, status, agentInvoked, sessionSettled });
				arrival(`prompt_result:${id ?? ""}`).resolve();
			}),
			rpc.onSessionSettled(() => {
				frames.push({ type: "session_settled" });
				arrival("session_settled").resolve();
			}),
			rpc.onSessionEvent(event => {
				if (event.type === "notice") arrival(`notice:${event.message}`).resolve();
			}),
		];
		const arrived = (key: string, what: string): Promise<void> =>
			withTimeout(arrival(key).promise, 10_000, `${what} never arrived`);
		return {
			frames,
			reported: (id: string) => arrived(`prompt_result:${id}`, `the prompt_result of ${id}`),
			noticed: (message: string) => arrived(`notice:${message}`, `the fixture notice "${message}"`),
			settled: () => arrived("session_settled", "session_settled"),
			[Symbol.dispose]: () => {
				for (const unsubscribe of unsubscribers) unsubscribe();
			},
		};
	}

	/**
	 * While a fixture hook holds a session change, get_state answers busy and waitForSettled() waits. Releasing the
	 * hook lets the change end: waitForSettled() resolves at a session_settled, and get_state then reads settled.
	 */
	async function expectBusyUntilReleased(rpc: RpcClient, frames: readonly RecordedFrame[]): Promise<void> {
		expect((await rpc.getState()).isSettled).toBe(false);
		let framesAtSettle: RecordedFrame[] | undefined;
		const settled = rpc.waitForSettled(5_000).then(() => {
			framesAtSettle = [...frames];
		});
		void settled.catch(() => {});
		// Ensure waitForSettled's own get_state has already been answered before releasing the change.
		expect((await rpc.getState()).isSettled).toBe(false);
		expect(framesAtSettle).toBeUndefined();

		await rpc.abortBranchSummary();
		await settled;
		expect(framesAtSettle?.at(-1)).toEqual({ type: "session_settled" });
		expect((await rpc.getState()).isSettled).toBe(true);
	}

	// A builtin runs outside session.prompt(), so no admitted submission covers its session change, and the
	// RPC command queue does not order a get_state behind the prompt that runs it. A new provider session id
	// makes the prompt stale once the builtin returns, so it reports aborted.
	test("waitForSettled waits out an unpinned /session delete held in its transition, and settles after its aborted prompt_result", async () => {
		const rpc = await startClient();
		using watch = watchFrames(rpc);
		const before = await rpc.getState();
		const deleted = rpc.prompt("/session delete");
		void deleted.catch(() => {});
		await watch.noticed("change held");

		await expectBusyUntilReleased(rpc, watch.frames);
		const deleteId = await deleted;
		expect(watch.frames).toMatchObject([
			{ type: "prompt_result", id: deleteId, status: "aborted", agentInvoked: true },
			{ type: "session_settled" },
		]);
		expect((await rpc.getState()).sessionId).not.toBe(before.sessionId);
	}, 30_000);

	// A pinned provider session id keeps the prompt current, so the builtin answers locally and owes no prompt_result.
	test("waitForSettled waits out a pinned /session delete held in its transition, and settles once", async () => {
		const rpc = await startClient({ SESSION_CHANGE_PROVIDER_SESSION_ID: "pinned-provider-session" });
		using watch = watchFrames(rpc);
		const before = await rpc.getState();
		const deleted = rpc.prompt("/session delete");
		void deleted.catch(() => {});
		await watch.noticed("change held");

		await expectBusyUntilReleased(rpc, watch.frames);
		await deleted;
		expect(watch.frames).toEqual([{ type: "session_settled" }]);
		expect((await rpc.getState()).sessionFile).not.toBe(before.sessionFile);
	}, 30_000);

	// An extension's change made after its command returned: no command or admitted submission covers it. It detaches
	// the live run, so the run's prompt is closed as aborted once setup() has run, after the transition has ended.
	test("waitForSettled waits out newSession({ setup }) from a kept extension context that detaches a live run, and settles after the run's aborted prompt_result", async () => {
		const rpc = await startClient({ SESSION_CHANGE_HOLD: "switch" });
		using watch = watchFrames(rpc);
		const keepId = await rpc.prompt("/keep-context");
		await watch.reported(keepId);
		const turnStarted = Promise.withResolvers<void>();
		const unsubscribe = rpc.onEvent(event => {
			if (event.type === "turn_start") turnStarted.resolve();
		});
		const liveId = await rpc.prompt("start a long turn");
		await withTimeout(turnStarted.promise, 10_000, "the long turn never started").finally(unsubscribe);
		// With no hold open, the fixture starts the change from the kept context; session_switch holds it after the
		// live run is detached, inside the transition.
		await rpc.abortBranchSummary();
		await watch.noticed("change held");

		await expectBusyUntilReleased(rpc, watch.frames);
		expect(watch.frames).toMatchObject([
			{ type: "prompt_result", id: keepId, status: "completed", agentInvoked: false },
			{ type: "prompt_result", id: liveId, status: "aborted", agentInvoked: true },
			{ type: "session_settled" },
		]);
	}, 30_000);

	// get_state is serial behind switch_session, so the answer during its transition is the sessionSettled of a
	// prompt_result written then: a /wait-gate command that the fixture releases while the switch is held reports
	// locally, once its admitted submission has ended.
	test("a prompt_result written while a switch_session is held reads sessionSettled: false, and one session_settled follows the switch", async () => {
		const target = SessionManager.create(await fs.realpath(directory), path.join(directory, "saved-sessions"));
		target.appendMessage({ role: "user", content: "target", timestamp: 1 });
		await target.ensureOnDisk();
		await target.flush();
		await target.close();
		const targetFile = target.getSessionFile();
		if (!targetFile) throw new Error("the target session was not written");

		const rpc = await startClient();
		using watch = watchFrames(rpc);
		const commandId = await rpc.prompt("/wait-gate");
		await watch.noticed("command held");
		const switched = rpc.switchSession({ sessionPath: targetFile });
		void switched.catch(() => {});
		await watch.noticed("change held");
		// The oldest hold is the command's: it returns while session_before_switch still holds the switch.
		await rpc.abortBranchSummary();
		await watch.reported(commandId);
		expect(watch.frames).toEqual([
			{ type: "prompt_result", id: commandId, status: "completed", agentInvoked: false, sessionSettled: false },
		]);

		// The switch writes available_commands_update just before its response.
		const afterRelease: string[] = [];
		const unsubscribers = [
			rpc.onAvailableCommandsUpdate(() => afterRelease.push("available_commands_update")),
			rpc.onSessionSettled(() => afterRelease.push("session_settled")),
		];
		try {
			await rpc.abortBranchSummary();
			expect(await switched).toEqual({ cancelled: false });
			await watch.settled();
			expect((await rpc.getState()).isSettled).toBe(true);
		} finally {
			for (const unsubscribe of unsubscribers) unsubscribe();
		}
		expect(watch.frames).toEqual([
			{ type: "prompt_result", id: commandId, status: "completed", agentInvoked: false, sessionSettled: false },
			{ type: "session_settled" },
		]);
		expect(afterRelease.indexOf("available_commands_update")).toBeGreaterThanOrEqual(0);
		expect(afterRelease.indexOf("available_commands_update")).toBeLessThan(afterRelease.indexOf("session_settled"));
	}, 30_000);

	// Guard: the command runs inside its prompt's admitted submission, which reads busy without the session change.
	test("waitForSettled waits out an extension's new session made while its command runs, and settles after the command's prompt_result", async () => {
		const rpc = await startClient();
		using watch = watchFrames(rpc);
		const before = await rpc.getState();
		const commandId = await rpc.prompt("/new-session-now");
		await watch.noticed("change held");

		await expectBusyUntilReleased(rpc, watch.frames);
		expect(watch.frames).toMatchObject([
			{ type: "prompt_result", id: commandId, status: "completed", agentInvoked: false },
			{ type: "session_settled" },
		]);
		expect((await rpc.getState()).sessionId).not.toBe(before.sessionId);
	}, 30_000);
});
