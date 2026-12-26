/** A subagent's result reaches its parent only once the subagent's transcript is saved. */
import { afterEach, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { RpcSubagentRegistry } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { handleRpcCancelSubagent } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession, AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	attachIrcWakeTurnMonitor,
	type ExecutorOptions,
	runSubagentFollowUpTurn,
	runSubprocess,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	SessionObserverRegistry,
	type SubagentLifecyclePayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { executorOptions, useJobManagers, yieldEnd } from "../helpers/Ucodingagen10";
import { drive, flush } from "../helpers/fake-clock";
import { stubTool } from "../helpers/agent-session-setup";
import { heldSession } from "../helpers/held-session";
import { disposeTestSessions } from "../helpers/t-agent-session-7";
import { fakeSession, mockCreateAgentSession, taskAgent } from "../helpers/ucodingagen9";

const jobManager = useJobManagers();

/** Longer than the executor's default cleanup grace; only ever passes on the fake clock. */
const LIMIT_MS = 60_000;

afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	await disposeTestSessions();
	IrcBus.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
});

type Observe = (records: AgentMessage[]) => ((error?: unknown) => Promise<void>) | undefined;

function parentMessage(id: string): AgentMessage {
	return {
		role: "custom",
		customType: "irc:incoming",
		content: "more work",
		display: true,
		details: { id, from: "Parent", message: "more work" },
		attribution: "agent",
		timestamp: Date.now(),
	};
}

const answer = (text: string) => ({
	role: "assistant",
	content: [{ type: "text", text }],
	stopReason: "stop",
	timestamp: Date.now(),
});

function registerRunning(id: string, session: AgentSession) {
	AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		parentId: "Parent",
		session,
		status: "running",
	});
}

/** An event bus, and a promise for the first settled lifecycle frame on it: the save wait follows that frame. */
function settledFrames() {
	const eventBus = new EventBus();
	const settled = Promise.withResolvers<void>();
	eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data => {
		if ((data as SubagentLifecyclePayload).status !== "started") settled.resolve();
	});
	return { eventBus, settled: settled.promise };
}

/** Session members of an agent whose background bash job still runs when it yields. */
function runningBashJob() {
	let running = [{ id: "job-1", label: "build" }];
	return {
		getAsyncJobSnapshot: () => ({ running, recent: [] }),
		handOffBashJobs: () => {
			const jobs = running;
			running = [];
			return jobs;
		},
	};
}

function heldRun(
	options?: Partial<ExecutorOptions>,
	onCreate?: (session: AgentSession) => void,
	extra?: Record<string, unknown>,
) {
	const save = Promise.withResolvers<void>();
	const asked = Promise.withResolvers<void>();
	const fake = fakeSession({
		onPrompt: session => session.emit(yieldEnd({ report: "done" })),
		extra: {
			...extra,
			waitForSaves: () => {
				asked.resolve();
				return save.promise;
			},
		},
	});
	mockCreateAgentSession(() => {
		onCreate?.(fake.session);
		return fake.session;
	});
	const outcome = { returned: false };
	const run = runSubprocess(executorOptions("held-save", options)).then(result => {
		outcome.returned = true;
		return result;
	});
	return { asked: asked.promise, fake, outcome, run, save };
}

it("holds the result until the transcript is saved", async () => {
	const { asked, outcome, run, save } = heldRun();
	await asked;
	await Bun.sleep(30);
	expect(outcome.returned).toBe(false);
	save.resolve();
	expect((await run).exitCode).toBe(0);
});

it("lets the parent cancel the wait", async () => {
	const cancel = new AbortController();
	const { asked, outcome, run } = heldRun({ signal: cancel.signal });
	await asked;
	cancel.abort();
	await run;
	expect(outcome.returned).toBe(true);
});

it("ends the wait at the runtime limit and keeps the yielded result", async () => {
	const { asked, run } = heldRun({ settings: Settings.isolated({ "task.maxRuntimeMs": 100 }) });
	await asked;
	expect(await run).toMatchObject({ exitCode: 0, aborted: false });
});

it("keeps a yield that left a job running when the runtime limit ends the wait", async () => {
	vi.useFakeTimers();
	const { eventBus, settled } = settledFrames();
	const { run } = heldRun(
		{ settings: Settings.isolated({ "task.maxRuntimeMs": LIMIT_MS }), parentAgentId: "Parent", eventBus },
		undefined,
		runningBashJob(),
	);
	await settled;
	vi.advanceTimersByTime(LIMIT_MS);
	expect(await run).toMatchObject({
		exitCode: 0,
		aborted: false,
		handedOffJobs: [{ id: "job-1", label: "build" }],
	});
});

it("leaves the advisor its time to finish after a save slower than the cleanup grace", async () => {
	vi.useFakeTimers();
	let catchupMs: number | undefined;
	const { asked, run, save } = heldRun({ keepAlive: false, cleanupGraceMs: 5_000 }, undefined, {
		waitForAdvisorCatchup: async (timeoutMs: number) => {
			catchupMs = timeoutMs;
			return true;
		},
	});
	await asked;
	vi.advanceTimersByTime(6_000);
	save.resolve();
	expect((await run).exitCode).toBe(0);
	expect(catchupMs).toBe(5_000);
});

it("ends the wait when the agent is killed", async () => {
	const { asked, outcome, run } = heldRun(undefined, session => registerRunning("held-save", session));
	await asked;
	expect(outcome.returned).toBe(false);
	AgentRegistry.global().setStatus("held-save", "aborted");
	await run;
});

function heldFollowUp(maxRuntimeMs?: number, extra?: Record<string, unknown>) {
	const asked = Promise.withResolvers<void>();
	const child = fakeSession({
		onPrompt: session => session.emit(yieldEnd({ report: "done" })),
		extra: {
			...extra,
			setWorkPoolYieldItems: () => {},
			holdIrcWakes: () => () => {},
			ownContinuations: () => () => {},
			waitForSaves: () => {
				asked.resolve();
				return new Promise<void>(() => {});
			},
		},
	});
	registerRunning("Followed", child.session);
	const { eventBus, settled } = settledFrames();
	const run = runSubagentFollowUpTurn({ id: "Followed", agent: taskAgent, message: "go on", maxRuntimeMs, eventBus });
	return { asked: asked.promise, run, settled };
}

it("ends the wait of a follow-up turn at the runtime limit", async () => {
	const { asked, run } = heldFollowUp(100);
	await asked;
	expect(await run).toMatchObject({ exitCode: 0, aborted: false });
});

it("keeps a follow-up turn's yield that left a job running when the runtime limit ends the wait", async () => {
	vi.useFakeTimers();
	const { run, settled } = heldFollowUp(LIMIT_MS, runningBashJob());
	await settled;
	vi.advanceTimersByTime(LIMIT_MS);
	expect(await run).toMatchObject({ exitCode: 0, aborted: false });
});

it("ends the wait of a follow-up turn when the agent is killed", async () => {
	const { asked, run } = heldFollowUp();
	await asked;
	AgentRegistry.global().setStatus("Followed", "aborted");
	await run;
});

function heldWake(maxRuntimeMs?: number, extra?: Record<string, unknown>) {
	const jobs = jobManager();
	const asked = Promise.withResolvers<void>();
	const outcome = { settled: false };
	let observe: ((records: AgentMessage[]) => ((error?: unknown) => Promise<void>) | undefined) | undefined;
	const child = fakeSession({
		extra: {
			...extra,
			asyncJobManager: jobs,
			setIrcWakeTurnObserver: (observer: typeof observe) => {
				observe = observer;
			},
			trackIrcReply: () => {},
			waitForSaves: () => {
				asked.resolve();
				return new Promise<void>(() => {});
			},
		},
	});
	AgentRegistry.global().register({
		id: "Woken",
		displayName: "Woken",
		kind: "sub",
		parentId: "Parent",
		session: child.session,
		status: "idle",
	});
	attachIrcWakeTurnMonitor(child.session, { id: "Woken", agent: taskAgent, maxRuntimeMs });
	const finish = observe?.([{ role: "user", content: "more work", timestamp: Date.now() }]);
	child.emit(yieldEnd({ report: "done" }));
	const finished = Promise.resolve(finish?.(undefined)).then(() => {
		outcome.settled = true;
	});
	return { asked: asked.promise, finished, jobs, outcome };
}

it("lets the parent cancel the wait of a woken agent's turn", async () => {
	const { asked, finished, jobs, outcome } = heldWake();
	await asked;
	const [job] = jobs.getRunningJobs({ ownerId: "Parent" });
	expect(outcome.settled).toBe(false);
	jobs.cancel(job!.id);
	await finished;
});

it("ends the wait of a woken agent's turn at the runtime limit", async () => {
	const { asked, finished, outcome } = heldWake(100);
	await asked;
	expect(outcome.settled).toBe(false);
	await finished;
});

it("keeps a woken agent's yield that left a job running when the runtime limit ends the wait", async () => {
	vi.useFakeTimers();
	const { asked, finished, jobs } = heldWake(LIMIT_MS, runningBashJob());
	await asked;
	const [job] = jobs.getRunningJobs({ ownerId: "Parent" });
	vi.advanceTimersByTime(LIMIT_MS);
	await finished;
	await job!.promise;
	expect(job!.status).toBe("completed");
});

it("ends the wait of a woken agent's turn when the agent is killed", async () => {
	const { asked, finished, outcome } = heldWake();
	await asked;
	expect(outcome.settled).toBe(false);
	AgentRegistry.global().setStatus("Woken", "aborted");
	await finished;
});

it.each([
	{ kind: "with nothing left to save", slowSave: false, yields: false },
	{ kind: "while its save is slow", slowSave: true, yields: false },
	{ kind: "while its result is still being written", slowSave: false, yields: true },
])("keeps a woken agent visible and cancellable when a new turn supersedes one $kind", async ({ slowSave, yields }) => {
	using dir = TempDir.createSync("omp-superseded-turn-");
	const save = Promise.withResolvers<void>();
	const eventBus = new EventBus();
	const rpc = new RpcSubagentRegistry(eventBus, () => {});
	const hud = new SessionObserverRegistry();
	hud.subscribeToEventBus(eventBus, eventBus);
	let observe: Observe | undefined;
	const child = fakeSession({
		extra: {
			asyncJobManager: jobManager(),
			setIrcWakeTurnObserver: (observer: Observe) => {
				observe = observer;
			},
			trackIrcReply: () => {},
			waitForSaves: () => (slowSave ? save.promise : undefined),
		},
	});
	const sessionFile = dir.join("Woken.jsonl");
	AgentRegistry.global().register({
		id: "Woken",
		displayName: "Woken",
		kind: "sub",
		parentId: "Parent",
		session: child.session,
		sessionFile,
		status: "running",
	});
	attachIrcWakeTurnMonitor(child.session, {
		id: "Woken",
		agent: taskAgent,
		eventBus,
		outputSchema: { type: "object" },
		artifactsDir: dir.path(),
	});
	const finishFirst = observe?.([parentMessage("m1")]);
	child.say(answer("waiting for the build"));
	if (yields) child.emit(yieldEnd({ report: "done" }));
	// As AgentSession does when a message arrives while the ended turn waits for a background job.
	const first = finishFirst?.(undefined);
	const finishSecond = observe?.([parentMessage("m2")]);
	AgentRegistry.global().setStatus("Woken", "running", child.session);
	const expectVisible = () => {
		expect(rpc.getSubagents().map(({ id, status }) => ({ id, status }))).toEqual([
			{ id: "Woken", status: "running" },
		]);
		expect(hud.getSession("Woken")?.status).toBe("active");
	};
	if (slowSave) {
		await Bun.sleep(5);
		expectVisible();
		save.resolve();
	}
	await first;
	expectVisible();
	const abortsBefore = child.aborts;
	expect(await handleRpcCancelSubagent(rpc, "Woken")).toBe(true);
	expect(child.aborts).toBe(abortsBefore + 1);

	await finishSecond?.(undefined);
	expect(rpc.getSubagents()).toEqual([]);
	expect(hud.getSession("Woken")?.status).not.toBe("active");
	rpc.dispose();
	hud.dispose();
});

/** A real session without `yield` whose store holds the write of its answer. */
const heldAnswer = (config?: Partial<AgentSessionConfig>) =>
	heldSession("answer 42", { responses: [{ content: ["answer 42"] }], config });

/**
 * Passes the runtime limit once the run has settled and only its save is pending. A run that holds its end back for
 * the save instead reaches the limit unsettled, as the clock moves on while this waits.
 */
async function passLimitDuringSave(held: Promise<void>, settled: Promise<void>): Promise<void> {
	await drive(held);
	await drive(settled);
	vi.advanceTimersByTime(LIMIT_MS);
}

it("keeps the answer of a run without a yield when the runtime limit ends the wait", async () => {
	const { session, backend } = await heldAnswer();
	mockCreateAgentSession(session);
	const { eventBus, settled } = settledFrames();
	vi.useFakeTimers();
	const run = runSubprocess(
		executorOptions("held-answer", { settings: Settings.isolated({ "task.maxRuntimeMs": LIMIT_MS }), eventBus }),
	);
	await passLimitDuringSave(backend.held.promise, settled);
	expect(await drive(run)).toMatchObject({ exitCode: 0, aborted: false, output: "answer 42" });
});

it("keeps the answer of a follow-up turn without a yield when the runtime limit ends the wait", async () => {
	const { session, backend } = await heldAnswer();
	registerRunning("Followed", session);
	const { eventBus, settled } = settledFrames();
	vi.useFakeTimers();
	const run = runSubagentFollowUpTurn({
		id: "Followed",
		agent: taskAgent,
		message: "go on",
		maxRuntimeMs: LIMIT_MS,
		eventBus,
	});
	await passLimitDuringSave(backend.held.promise, settled);
	expect(await drive(run)).toMatchObject({ exitCode: 0, aborted: false, output: "answer 42" });
});

it("keeps the answer of a woken agent without a yield when the runtime limit ends the wait", async () => {
	const jobs = jobManager();
	const { session, backend } = await heldAnswer({ agentId: "Woken", ownedAsyncJobManager: jobs });
	registerRunning("Woken", session);
	const { eventBus, settled } = settledFrames();
	attachIrcWakeTurnMonitor(session, { id: "Woken", agent: taskAgent, maxRuntimeMs: LIMIT_MS, eventBus });
	vi.useFakeTimers();
	await drive(session.deliverIrcMessage({ id: "m1", from: "Parent", to: "Woken", body: "more work", ts: Date.now() }));
	await passLimitDuringSave(backend.held.promise, settled);
	const [job] = jobs.getAllJobs({ ownerId: "Parent" });
	await drive(job!.promise);
	expect(job).toMatchObject({ status: "completed", resultText: "answer 42" });
});

it("keeps the answer of a one-shot run when the runtime limit passes while its session closes", async () => {
	const { session, backend } = await heldAnswer();
	mockCreateAgentSession(session);
	vi.useFakeTimers();
	const run = runSubprocess(
		executorOptions("held-close", {
			settings: Settings.isolated({ "task.maxRuntimeMs": LIMIT_MS }),
			keepAlive: false,
			cleanupGraceMs: 2 * LIMIT_MS,
		}),
	);
	await drive(backend.held.promise);
	vi.advanceTimersByTime(LIMIT_MS);
	await flush();
	backend.release();
	expect(await drive(run)).toMatchObject({ exitCode: 0, aborted: false, output: "answer 42" });
});

it("reports a step to the parent only after the step is saved", async () => {
	const send = vi.spyOn(IrcBus.global(), "send").mockResolvedValue({ to: "Parent", outcome: "injected" });
	const { asked, run, save } = heldRun(
		{ parentAgentId: "Parent", outputSchema: {}, steps: ["first", "second"] },
		undefined,
		{ sessionManager: { appendSessionInit: () => {}, appendCustomEntry: () => {} } },
	);
	await asked;
	await flush();
	expect(send).not.toHaveBeenCalled();
	save.resolve();
	expect((await run).exitCode).toBe(0);
	expect(send).toHaveBeenCalledTimes(1);
});

it("still reports a finished step when the runtime limit passes during its save", async () => {
	const send = vi.spyOn(IrcBus.global(), "send").mockResolvedValue({ to: "Parent", outcome: "injected" });
	vi.useFakeTimers();
	const { asked, run } = heldRun(
		{
			parentAgentId: "Parent",
			outputSchema: {},
			steps: ["first", "second"],
			settings: Settings.isolated({ "task.maxRuntimeMs": LIMIT_MS }),
		},
		undefined,
		{ sessionManager: { appendSessionInit: () => {}, appendCustomEntry: () => {} } },
	);
	await asked;
	expect(send).not.toHaveBeenCalled();
	vi.advanceTimersByTime(LIMIT_MS);
	expect(await run).toMatchObject({ exitCode: 1, aborted: true });
	expect(send.mock.calls.map(([message]) => message)).toMatchObject([
		{ from: "held-save", to: "Parent", body: expect.stringContaining("done"), progress: true },
	]);
});

it("sends no report and no further step when a restored agent is killed during a step's save", async () => {
	const send = vi.spyOn(IrcBus.global(), "send").mockResolvedValue({ to: "Parent", outcome: "injected" });
	const asked = Promise.withResolvers<void>();
	const child = fakeSession({
		onPrompt: session => session.emit(yieldEnd({ report: "second done" })),
		extra: {
			sessionManager: { appendCustomEntry: () => {} },
			setWorkPoolYieldItems: () => {},
			holdIrcWakes: () => () => {},
			ownContinuations: () => () => {},
			restoreInterruptedTurn: async () => child.emit(yieldEnd({ report: "first done" })),
			waitForSaves: () => {
				asked.resolve();
				return new Promise<void>(() => {});
			},
		},
	});
	registerRunning("Restored", child.session);
	const run = runSubagentFollowUpTurn({
		id: "Restored",
		agent: taskAgent,
		message: "first",
		restore: true,
		steps: { prompts: ["first", "second"], sent: 1 },
		outputSchema: {},
	});
	await asked.promise;
	// The kill of a cancelled job: the agent is released before the job's own signal is aborted.
	await AgentLifecycleManager.global().release("Restored", undefined, { tombstone: true });
	await run;
	expect(send).not.toHaveBeenCalled();
	expect(child.prompts).toHaveLength(0);
});

it("sends no further step when a turn during a step's save uses up the request budget", async () => {
	vi.spyOn(IrcBus.global(), "send").mockResolvedValue({ to: "Parent", outcome: "injected" });
	const { asked, fake, run, save } = heldRun(
		{
			parentAgentId: "Parent",
			outputSchema: {},
			steps: ["first", "second"],
			settings: Settings.isolated({ "task.softRequestBudget": 2, "task.softRequestBudgetNotice": false }),
		},
		undefined,
		{ sessionManager: { appendSessionInit: () => {}, appendCustomEntry: () => {} } },
	);
	await asked;
	const abortsBefore = fake.aborts;
	// The run is stopped at 1.5 times its budget.
	for (const text of ["looking", "still looking", "almost there"]) fake.say(answer(text));
	expect(fake.aborts).toBe(abortsBefore + 1);
	fake.say({ ...answer(""), stopReason: "aborted" });
	save.resolve();
	const result = await run;
	expect(fake.prompts).toHaveLength(1);
	expect(result).toMatchObject({ exitCode: 0, aborted: false });
	expect(result.output).toContain("done");
});

it("does not take the yield of a turn the parent starts during a step's save as the next step's", async () => {
	const send = vi.spyOn(IrcBus.global(), "send").mockResolvedValue({ to: "Parent", outcome: "injected" });
	const yieldTool = stubTool("yield", async (_id, args) => {
		const { data } = args as { data: string };
		return { content: [{ type: "text", text: `accepted ${data}` }], details: { status: "success", data } };
	});
	const yields = (data: string) => ({
		content: [{ type: "toolCall" as const, id: `call-${data}`, name: "yield", arguments: { data } }],
	});
	const { session, backend, mock } = await heldSession("accepted one", {
		tools: [yieldTool],
		responses: [yields("one"), { ...yields("parent"), delayMs: 300 }, yields("two")],
	});
	mockCreateAgentSession(() => {
		registerRunning("held-steps", session);
		return session;
	});
	const run = runSubprocess(
		executorOptions("held-steps", { parentAgentId: "Parent", outputSchema: {}, steps: ["first", "second"] }),
	);
	await backend.held.promise;
	await Bun.sleep(30);
	void session.deliverIrcMessage({ id: "m1", from: "Parent", to: "held-steps", body: "a question", ts: Date.now() });
	// The idle delivery window is one second.
	await Bun.sleep(1_300);
	backend.release();
	const result = await run;
	expect(mock.calls).toHaveLength(3);
	expect(result).toMatchObject({ exitCode: 0, aborted: false });
	expect(result.output).toContain("two");
	expect(send).toHaveBeenCalledTimes(1);
});

it("observes a turn the parent starts while the first run waits for its save", async () => {
	const jobs = jobManager();
	const observers: Observe[] = [];
	const { eventBus, settled } = settledFrames();
	let child: AgentSession | undefined;
	const { fake, outcome, run, save } = heldRun(
		{ keepAlive: true, eventBus, asyncJobManager: jobs },
		session => {
			child = session;
			registerRunning("held-save", session);
		},
		{
			asyncJobManager: jobs,
			setIrcWakeTurnObserver: (observer: Observe | undefined) => {
				if (observer) observers.push(observer);
			},
			trackIrcReply: () => {},
		},
	);
	await settled;
	expect(outcome.returned).toBe(false);
	expect(AgentRegistry.global().get("held-save")?.session).toBe(child!);
	expect(observers).toHaveLength(1);

	const finish = observers[0]!([parentMessage("m1")]);
	const [job] = jobs.getRunningJobs({ ownerId: "Parent" });
	fake.say(answer("the second answer"));
	const finished = finish?.(undefined);
	await Bun.sleep(5);
	expect(job?.status).toBe("running");
	save.resolve();
	await finished;
	await job!.promise;
	expect(job!.resultText).toContain("the second answer");
	expect((await run).output).not.toContain("the second answer");
	expect(jobs.getAllJobs({ ownerId: "Parent" })).toHaveLength(1);
	expect(observers).toHaveLength(1);
});
