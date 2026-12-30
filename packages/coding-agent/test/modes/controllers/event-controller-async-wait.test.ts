/**
 * A run paused on outside work (`agent_pause { yielded: true }`) stays `working` and names
 * the awaited jobs/agents; ending the wait interrupts the session, and a job that finishes
 * afterwards lands in context without starting a model turn.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AsyncJobSnapshot } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { RequestMonitor } from "@oh-my-pi/pi-coding-agent/session/request-trace";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as runStatus from "@oh-my-pi/pi-coding-agent/utils/run-status";
import * as titleGenerator from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import * as terminalSession from "@oh-my-pi/pi-tui/driver/session";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import {
	AGENT_START,
	agentEnd,
	agentPause,
	assistantMessage,
	sessionEvents,
	useControllerEnv,
} from "../../helpers/ucodingagen14";

useControllerEnv();
beforeEach(() => {
	vi.spyOn(titleGenerator, "setTerminalTitleState").mockImplementation(() => {});
});

const yieldedPause = () => agentPause(true, [assistantMessage()]);

/** Stub session paused on outside work; `cancel(id)` drops one job without a wake, `end()` closes the run. */
function makeAwaitingContext(jobIds: string[], agentIds: string[] = []) {
	const jobs = [...jobIds];
	let runActive = true;
	let streaming = false;
	const abort = vi.fn(async (_options?: { reason?: string }) => {});
	const events = sessionEvents();
	const ctx = createInteractiveModeContext({
		sessionManager: { getSessionName: () => "test-session" },
		session: {
			subscribe: events.subscribe,
			requests: new RequestMonitor(),
			get isRunActive() {
				return runActive;
			},
			get isStreaming() {
				return streaming;
			},
			get wakeSources() {
				return jobs.length + agentIds.length ? { jobs: [...jobs], agents: agentIds, queued: false } : undefined;
			},
			getAsyncJobSnapshot: () =>
				({
					running: jobs.map(id => ({ id, type: "bash", status: "running", label: `job ${id}`, startTime: 0 })),
					recent: [],
					delivery: { queued: 0, inFlight: 0, deliveredRecently: 0 },
				}) as unknown as AsyncJobSnapshot,
			abort,
		},
	});
	const setWorkingMessage = vi.spyOn(ctx, "setWorkingMessage");
	/** What the working row shows now, as the loader reads it on a tick. */
	const rowLabel = (): string | undefined => {
		const message = setWorkingMessage.mock.calls.at(-1)?.[0];
		return typeof message === "function" ? message() : message;
	};
	const controller = new EventController(ctx);
	return {
		ctx,
		abort,
		setWorkingMessage,
		rowLabel,
		controller,
		/** Deliver `event` as the main session emits it to a subscribed UI, then let its handling settle. */
		emit: async (event: AgentSessionEvent) => {
			events.emit(event);
			await controller.runSerialized(async () => {});
		},
		cancel: (id: string) => jobs.splice(jobs.indexOf(id), 1),
		wake: () => (streaming = true),
		end: () => {
			runActive = false;
			streaming = false;
		},
	};
}

describe("EventController — run paused on outside work", () => {
	it("keeps program status working and names the awaited jobs and agents, then hands the row back to a woken loop", async () => {
		const { ctx, controller, emit, wake, rowLabel, setWorkingMessage } = makeAwaitingContext(
			["bg_1", "bg_2"],
			["Scout"],
		);
		const report = vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const ensureWorkingRow = vi.spyOn(ctx, "ensureWorkingRow");
		const markActivityEnd = vi.spyOn(ctx.statusLine, "markActivityEnd");
		controller.subscribeToAgent();

		await emit(AGENT_START);
		report.mockClear();
		await emit(yieldedPause());

		expect(report).not.toHaveBeenCalled();
		expect(markActivityEnd).not.toHaveBeenCalled();
		expect(ensureWorkingRow).toHaveBeenCalled();
		for (const name of ["bg_1", "bg_2", "Scout"]) expect(rowLabel()).toContain(name);
		expect(controller.isAwaitingAsyncWork()).toBe(true);

		wake();
		await emit(AGENT_START);
		expect(setWorkingMessage).toHaveBeenLastCalledWith();
		expect(controller.isAwaitingAsyncWork()).toBe(false);
	});

	it("has the working record name the awaited jobs while paused, and drop them when the next loop starts", async () => {
		vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const activity = vi.spyOn(runStatus, "setRunActivity").mockImplementation(() => {});
		const { controller, emit, cancel, wake } = makeAwaitingContext(["bg_1", "bg_2"], ["Scout"]);
		controller.subscribeToAgent();
		const recorded = () => {
			const value = activity.mock.calls.at(-1)?.[0];
			return typeof value === "function" ? value() : value;
		};

		await emit(AGENT_START);
		await emit(yieldedPause());
		expect(recorded()).toBe("Waiting for 2 background jobs: bg_1, bg_2; agent Scout");
		// The label is read when the record is written, so a job that ended is gone from it.
		cancel("bg_1");
		expect(recorded()).toBe("Waiting for background job bg_2; agent Scout");

		wake();
		await emit(AGENT_START);
		expect(recorded()).toBeUndefined();
	});

	it("drops a job cancelled without a wake from the row on the next tick", async () => {
		const { controller, cancel, rowLabel } = makeAwaitingContext(["bg_1", "bg_2"]);
		await controller.handleEvent(yieldedPause());
		expect(rowLabel()).toContain("bg_1");

		cancel("bg_1");
		expect(rowLabel()).not.toContain("bg_1");
		expect(rowLabel()).toContain("bg_2");
		expect(rowLabel()).not.toContain("2 background jobs");
	});

	it("ends the wait with a user interrupt; the run's agent_end tears down as interrupted while its jobs keep running", async () => {
		const { ctx, controller, emit, abort, end } = makeAwaitingContext(["bg_1"]);
		const report = vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const markActivityEnd = vi.spyOn(ctx.statusLine, "markActivityEnd");
		const notify = vi.spyOn(terminalSession, "notifyTerminal").mockImplementation(() => {});
		const predict = vi.spyOn(controller.composerPrediction, "request");
		controller.subscribeToAgent();
		await emit(yieldedPause());
		expect(markActivityEnd).not.toHaveBeenCalled();

		await controller.stopAwaitingAsyncWork();
		expect(abort).toHaveBeenCalledWith({ reason: USER_INTERRUPT_LABEL });
		end();
		await emit(agentEnd([assistantMessage()]));

		expect(report).toHaveBeenLastCalledWith({ state: "idle" });
		expect(markActivityEnd).toHaveBeenCalledTimes(1);
		expect(controller.isAwaitingAsyncWork()).toBe(false);
		expect(notify).not.toHaveBeenCalled();
		expect(predict).not.toHaveBeenCalled();
		expect(ctx.showStatus).toHaveBeenCalledWith("Stopped waiting · 1 background job still running (/jobs)");
	});

	it("does not mount the wait row for a yielded pause nothing outside can resume", async () => {
		const { controller, setWorkingMessage } = makeAwaitingContext([]);
		await controller.handleEvent(yieldedPause());
		expect(controller.isAwaitingAsyncWork()).toBe(false);
		expect(setWorkingMessage).not.toHaveBeenCalled();
	});
});

describe("EventController — ending the wait on a real session", () => {
	const cleanups: Array<() => unknown> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	it("folds a job result that lands after the wait was ended into context without starting a turn", async () => {
		const tempDir = TempDir.createSync("pi-async-wait-esc-");
		cleanups.push(() => tempDir.remove());
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const mock = createMockModel({
			responses: [{ content: ["job started"], stopReason: "stop" }],
			handler: () => ({ content: ["woke up after the job"], stopReason: "stop" }),
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			streamFn: mock.stream,
		});
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const authStorage = await AuthStorage.create(":memory:");
		cleanups.push(() => authStorage.close());
		authStorage.keys.setRuntime("anthropic", "test-key");
		const manager = new AsyncJobManager({});
		cleanups.push(async () => {
			manager.cancelAll();
			await manager.dispose();
		});
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			agentId: "Main",
			asyncJobManager: manager,
		});
		cleanups.push(() => session.dispose());
		const gate = Promise.withResolvers<string>();
		cleanups.push(() => gate.resolve("done"));
		manager.register("bash", "sleep 150", async () => await gate.promise, { ownerId: "Main" });

		const ctx = createInteractiveModeContext({ session, sessionManager });
		const controller = new EventController(ctx);
		const events: AgentSessionEvent[] = [];
		session.subscribe(event => {
			events.push(event);
			void controller.dispatchSessionEvent(event);
		});
		const ends = () => events.filter(event => event.type === "agent_end").length;
		await session.prompt("start the long job");
		await session.waitForIdle();
		expect(events.some(event => event.type === "agent_pause" && event.yielded)).toBe(true);
		expect(ends()).toBe(0);
		expect(mock.calls.length).toBe(1);
		expect(controller.isAwaitingAsyncWork()).toBe(true);

		await controller.stopAwaitingAsyncWork();
		await session.waitForRunEnd();
		await controller.runSerialized(async () => {});
		expect(session.isRunActive).toBe(false);
		expect(ends()).toBe(1);
		expect(ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining("1 background job"));

		gate.resolve("JOB_FINISHED");
		await manager.waitForAll();
		await manager.drainDeliveries();
		await session.waitForRunEnd();

		expect(mock.calls.length).toBe(1);
		const results = session.agent.state.messages.filter(
			message => "customType" in message && message.customType === "async-result",
		);
		expect(results).toHaveLength(1);
	});
});

describe("EventController — prediction held through a run the user did not start", () => {
	it("retires it when the user queues a message or stops the run, not when the run starts", async () => {
		const { ctx, controller, emit, end } = makeAwaitingContext([]);
		vi.spyOn(terminalSession, "notifyTerminal").mockImplementation(() => {});
		controller.subscribeToAgent();
		const prediction = controller.composerPrediction;
		/** Put a prediction in the composer the way a finished turn does: request it, then let the side turn reply. */
		const predict = async (replyText: string) => {
			const message = assistantMessage();
			let reply: Promise<unknown> = Promise.resolve({ replyText, assistantMessage: message, messages: [message] });
			Object.assign(ctx.viewSession, {
				model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
				messages: [{ role: "user", content: "fix the bug", timestamp: 1 }, assistantMessage()],
				ephemeralMaxTokensPreservesRequest: () => true,
				// One reply per call of `predict`: a request the controller makes on its own stays pending.
				runEphemeralTurn: () => {
					const settled = reply;
					reply = Promise.withResolvers<unknown>().promise;
					return settled;
				},
			});
			prediction.request();
			await Promise.resolve();
			await Promise.resolve();
		};

		await predict("run the tests");
		await emit(AGENT_START);
		await emit({ type: "queue_update", steering: [], followUp: [], liveSteered: 0 });
		expect(prediction.choices).toEqual(["run the tests"]);

		await emit({ type: "queue_update", steering: ["wait"], followUp: [], liveSteered: 0 });
		expect(prediction.choices).toBeUndefined();

		await predict("run the tests");
		expect(prediction.choices).toEqual(["run the tests"]);
		end();
		await emit(agentEnd([assistantMessage([], { stopReason: "aborted", errorMessage: USER_INTERRUPT_LABEL })]));
		expect(prediction.choices).toBeUndefined();
	});
});
