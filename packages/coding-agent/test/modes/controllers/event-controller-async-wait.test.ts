/**
 * A run paused on outside work (`agent_pause { yielded: true }`) stays `working` and counts
 * the running agents and jobs; ending the wait interrupts the session, and a job that finishes
 * afterwards lands in context without starting a model turn.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { WorkText } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/running-subagent-badge";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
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
import { installInMemoryRelay } from "../../collab/helpers/in-memory-relay";
import { waitFor } from "../../collab/helpers/throttled-host";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { cleanupCollab, hostFixture, startHost } from "../../helpers/ucodingagen12";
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

/** Stub session paused on outside work, `detached` jobs running without holding it; `cancel(id)` drops one job without a wake, `end()` closes the run. */
function makeAwaitingContext(jobIds: string[], agentIds: string[] = [], detached: string[] = []) {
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
					running: [...jobs, ...detached].map(id => ({
						id,
						type: "bash",
						status: "running",
						label: `job ${id}`,
						startTime: 0,
						agentId: agentIds.includes(id) ? id : undefined,
					})),
					recent: [],
					delivery: { queued: 0, inFlight: 0, deliveredRecently: 0 },
				}) as unknown as AsyncJobSnapshot,
			getAsyncJobTree: () => ({
				running: [...jobs, ...detached].map((id, generation) => ({
					id,
					generation,
					type: "bash" as const,
					status: "running" as const,
					label: `job ${id}`,
					startTime: 0,
				})),
				recent: [],
				agents: [],
			}),
			abort,
		},
	});
	const setWorkingMessage = vi.spyOn(ctx, "setWorkingMessage");
	/** What the working row shows now, as the loader reads it on a tick, and the words it goes by. */
	const rowText = (): string | WorkText | undefined => {
		const message = setWorkingMessage.mock.calls.at(-1)?.[0];
		return typeof message === "function" ? message() : message;
	};
	const rowLabel = (): string | undefined => {
		const text = rowText();
		return typeof text === "object" ? text.words : text;
	};
	const controller = new EventController(ctx);
	return {
		ctx,
		abort,
		setWorkingMessage,
		rowText,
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
	it("keeps program status working and counts agents and jobs apart, then hands the row back to a woken loop", async () => {
		const { ctx, controller, emit, wake, rowLabel, setWorkingMessage } = makeAwaitingContext(
			["bg_1", "bg_2", "Scout"],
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
		expect(rowLabel()).toBe("Waiting for 1 agent and 2 jobs");
		expect(controller.isAwaitingAsyncWork()).toBe(true);

		wake();
		await emit(AGENT_START);
		expect(setWorkingMessage).toHaveBeenLastCalledWith();
		expect(controller.isAwaitingAsyncWork()).toBe(false);
	});

	it("waits only for what holds the run and counts apart what else runs", async () => {
		const { ctx, controller, end, emit, rowText } = makeAwaitingContext(["bg_1"], [], ["server"]);
		controller.subscribeToAgent();
		await emit(yieldedPause());
		expect(rowText()).toEqual({
			shown: `Waiting for ${currentTheme().symbols.symbol("icon.job")} 1 · 1 more running`,
			words: "Waiting for 1 job · 1 more running",
			drawn: ["Waiting for ", { icon: "job" }, "1 · 1 more running"],
		});

		await controller.stopAwaitingAsyncWork();
		end();
		await emit(agentEnd([assistantMessage()]));
		expect(ctx.showStatus).toHaveBeenCalledWith("Stopped waiting · 2 jobs still running (/jobs)");
	});

	it.each([
		["only an agent no job runs", [], "1 agent still running (/hub)"],
		["such an agent and a job", ["bg_1"], "1 agent and 1 job still running (/jobs)"],
	])("points at the list that shows what still runs: %s", async (_name, jobs, hint) => {
		const registry = AgentRegistry.global();
		const ref = registry.register({
			id: "Scout",
			displayName: "task",
			kind: "sub",
			parentId: "Main",
			session: null,
			status: "running",
		});
		try {
			const { ctx, controller, end, emit } = makeAwaitingContext(jobs, ["Scout"]);
			controller.subscribeToAgent();
			await emit(yieldedPause());
			await controller.stopAwaitingAsyncWork();
			end();
			await emit(agentEnd([assistantMessage()]));
			expect(ctx.showStatus).toHaveBeenCalledWith(`Stopped waiting · ${hint}`);
		} finally {
			registry.unregister(ref.id, ref);
		}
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
		expect(rowLabel()).toBe("Waiting for 2 jobs");

		cancel("bg_1");
		expect(rowLabel()).toBe("Waiting for 1 job");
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
		expect(ctx.showStatus).toHaveBeenCalledWith("Stopped waiting · 1 job still running (/jobs)");
	});

	it("ends the wait as stopped, not complete, when a collab guest interrupts it", async () => {
		installInMemoryRelay();
		const { ctx, controller, emit, abort, end } = makeAwaitingContext(["bg_1"]);
		const report = vi.spyOn(runStatus, "setRunStatus").mockImplementation(() => {});
		const notify = vi.spyOn(terminalSession, "notifyTerminal").mockImplementation(() => {});
		controller.subscribeToAgent();
		await emit(yieldedPause());
		const { ctx: room, seen } = hostFixture();
		Object.assign(room, { eventController: controller });
		Object.assign(room.session, { abort });
		try {
			const { join } = await startHost(room);
			const phone = join("phone", true);
			await waitFor(() => phone.frames.some(frame => frame.t === "welcome"), "the guest was not welcomed");
			phone.socket.send({ t: "abort" });
			await waitFor(() => seen.notices.includes("phone interrupted"), "the host did not name who interrupted");
		} finally {
			await cleanupCollab();
		}
		expect(abort).toHaveBeenCalledTimes(1);
		end();
		await emit(agentEnd([assistantMessage()]));

		expect(report).toHaveBeenLastCalledWith({ state: "idle" });
		expect(notify).not.toHaveBeenCalled();
		expect(ctx.showStatus).toHaveBeenCalledWith("Stopped waiting · 1 job still running (/jobs)");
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
		expect(ctx.showStatus).toHaveBeenCalledWith(expect.stringContaining("1 job still running"));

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
