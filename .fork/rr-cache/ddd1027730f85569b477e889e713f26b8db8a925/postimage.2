import { afterEach, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { ExtensionEvent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { AgentEndEvent, SessionStopEventResult } from "@oh-my-pi/pi-coding-agent/extensibility/shared-events";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TodoTool } from "@oh-my-pi/pi-coding-agent/tools";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { assistantMessage, emitTurnEnd, useSessionHarness } from "./helpers/agent-session-8";

/**
 * Owned async jobs defer todo reminders, but every visible settle runs session_stop.
 * A pause carries awaiting_async_work and is judged without scheduling a hidden
 * continuation that would race async-result delivery. The terminal settle runs the
 * hook again and schedules any block reason exactly once.
 *
 * Negative assertions rely on `waitForIdle()`: the `agent_end` handler and anything it schedules
 * register as tracked post-prompt tasks before their first await, so once it resolves the settle has
 * decided whether to fire the stop-time passes.
 */
describe("AgentSession todo reminder async-job deferral", () => {
	const harness = useSessionHarness();
	let manager: AsyncJobManager;
	let extensionRunner: ExtensionRunner;
	let extensionEnds: AgentEndEvent[];
	let gates: Array<PromiseWithResolvers<string>>;
	let reminderAttempts: number[];
	/** `yielded` of every `agent_pause`. */
	let pauses: boolean[];
	let agentEnds: number;
	/** Result the session_stop mock returns; undefined means "no hook feedback". */
	let sessionStopResult: SessionStopEventResult | undefined;

	afterEach(async () => {
		for (const gate of gates.splice(0)) gate.resolve("done");
		manager.cancelAll();
		await manager.dispose();
	});

	function setup(withTodos: boolean) {
		manager = new AsyncJobManager({});
		gates = [];
		extensionEnds = [];
		sessionStopResult = undefined;
		extensionRunner = {
			emit: vi.fn(async (event: ExtensionEvent) => {
				if (event.type === "agent_end") extensionEnds.push(event);
			}),
			emitBeforeAgentStart: vi.fn().mockResolvedValue(undefined),
			hasHandlers: vi.fn((eventType: string) => eventType === "session_stop"),
			emitSessionStop: vi.fn(async () => sessionStopResult),
		} as unknown as ExtensionRunner;
		const settings = { "todo.enabled": true, "todo.reminders": true, "todo.remindersMax": 3 };
		const sessionManager = SessionManager.inMemory(harness.cwd);
		const todo = new TodoTool({
			cwd: harness.cwd,
			hasUI: false,
			getSessionFile: () => sessionManager.getSessionFile() ?? null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(settings),
		});
		const { session } = harness.create({
			settings,
			sessionManager,
			tools: [todo],
			config: { agentId: "Main", asyncJobManager: manager, extensionRunner },
		});
		// No-op sink: these tests exercise the async-wake deferral gates, not result injection.
		manager.registerDeliverySink("Main", () => {});
		if (withTodos) {
			session.setTodoPhases([{ name: "Pending review", tasks: [{ content: "Slice 81", status: "pending" }] }]);
		}
		const continueSpy = vi.spyOn(session.agent, "continue").mockResolvedValue();

		const reminderAttempts: number[] = [];
		/** `yielded` of every `agent_pause`. */
		const pauses: boolean[] = [];
		let agentEnds = 0;
		session.subscribe(event => {
			if (event.type === "todo_reminder") reminderAttempts.push(event.attempt);
			if (event.type === "agent_pause") pauses.push(event.yielded);
			if (event.type === "agent_end") agentEnds++;
		});

		return {
			session,
			continueSpy,
			extensionRunner,
			extensionEnds,
			reminderAttempts,
			pauses,
			agentEnds: () => agentEnds,
			/** Registers a job that keeps running until the returned drain completes it and its delivery. */
			startJob(ownerId: string) {
				const gate = Promise.withResolvers<string>();
				gates.push(gate);
				manager.register("bash", `gated job owned by ${ownerId}`, async () => await gate.promise, { ownerId });
				return async () => {
					gate.resolve("done");
					await manager.waitForAll();
					await manager.drainDeliveries();
				};
			},
			async stop() {
				emitTurnEnd(session.agent, assistantMessage("paused at your instruction"));
				await session.waitForIdle();
			},
		};
	}

	it("defers the reminder while an owned job runs and fires it once the job's delivery drains", async () => {
		const t = setup(true);
		const drain = t.startJob("Main");

		await t.stop();
		expect(t.reminderAttempts).toEqual([]);
		expect(t.continueSpy).not.toHaveBeenCalled();
		// The model yielded and only the job's result can resume the run: it pauses, open.
		expect(t.pauses).toEqual([true]);
		expect(t.agentEnds()).toBe(0);
		expect(t.session.isRunActive).toBe(true);
		expect(t.session.wakeSources?.jobs).toHaveLength(1);
		// Extensions keep their per-loop agent_end: this one continues, waiting on background work.
		expect(t.extensionEnds).toEqual([expect.objectContaining({ willContinue: true, awaitingAsyncWork: true })]);

		await drain();
		await t.stop();
		expect(t.reminderAttempts).toEqual([1]);
	});

	it("does not defer for a running job owned by a different agent", async () => {
		const t = setup(true);
		t.startJob("OtherAgent");

		await t.stop();
		expect(t.reminderAttempts).toEqual([1]);
		// The reminder is the agent's own continuation: the loop pauses without yielding; the mocked
		// continue never starts a loop, so the run ends once.
		expect(t.pauses).toEqual([false]);
		expect(t.agentEnds()).toBe(1);
		expect(t.extensionEnds.map(event => event.willContinue)).toEqual([true, undefined]);
		expect(t.extensionEnds[0]).not.toHaveProperty("awaitingAsyncWork");
	});

	it("runs the session_stop hook pass with awaiting_async_work while an owned async job is running", async () => {
		const t = setup(false);
		t.startJob("Main");
		await t.stop();
		expect(t.extensionRunner.emitSessionStop).toHaveBeenCalledTimes(1);
		expect(t.extensionRunner.emitSessionStop).toHaveBeenCalledWith(
			expect.objectContaining({ awaiting_async_work: true }),
		);
		expect(t.extensionEnds).toEqual([expect.objectContaining({ willContinue: true, awaitingAsyncWork: true })]);
	});

	it("re-runs the session_stop pass at the settle after the owned job drains", async () => {
		const t = setup(false);
		const drain = t.startJob("Main");
		await t.stop();
		expect(t.extensionRunner.emitSessionStop).toHaveBeenCalledTimes(1);
		expect(t.extensionRunner.emitSessionStop).toHaveBeenCalledWith(
			expect.objectContaining({ awaiting_async_work: true }),
		);
		await drain();
		await t.stop();
		expect(t.extensionRunner.emitSessionStop).toHaveBeenCalledTimes(2);
		expect(t.extensionRunner.emitSessionStop).toHaveBeenLastCalledWith(
			expect.objectContaining({ awaiting_async_work: false }),
		);
	});

	it("delivers a session_stop block exactly once and never races the async delivery", async () => {
		const t = setup(false);
		sessionStopResult = { decision: "block", reason: "finish the plan" };
		const promptSpy = vi.spyOn(t.session.agent, "prompt").mockResolvedValue(undefined as never);
		const drain = t.startJob("Main");
		await t.stop();
		expect(t.extensionRunner.emitSessionStop).toHaveBeenCalledTimes(1);
		expect(promptSpy).not.toHaveBeenCalled();
		await drain();
		await t.stop();
		expect(t.extensionRunner.emitSessionStop).toHaveBeenCalledTimes(2);
		expect(promptSpy).toHaveBeenCalledTimes(1);
		const prompted = promptSpy.mock.calls.flatMap(call => (Array.isArray(call[0]) ? call[0] : [call[0]]));
		const continuations = prompted.filter(
			message => message.role === "custom" && (message as CustomMessage).customType === "session-stop-continuation",
		);
		expect(continuations).toHaveLength(1);
		expect((continuations[0] as CustomMessage).content).toContain("finish the plan");
	});
});
