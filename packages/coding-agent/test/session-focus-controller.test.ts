import { describe, expect, it } from "bun:test";
import { SessionFocusController } from "@oh-my-pi/pi-coding-agent/modes/controllers/session-focus-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";

type Listener = (event: AgentSessionEvent) => Promise<void> | void;
type StubOptions = { isStreaming?: boolean; sessionId?: string; steering?: string[] };

function makeSessionStub(opts: StubOptions = {}) {
	let listener: Listener | undefined;
	const stub = {
		sessionId: "provider-session",
		sessionManager: { getSessionId: () => opts.sessionId ?? "session" },
		isStreaming: opts.isStreaming ?? false,
		runStartedAt: undefined as number | undefined,
		agent: { state: { streamMessage: null } },
		shownStreamMessage: null,
		subscribe(fn: Listener) {
			listener = fn;
			return () => {
				if (listener === fn) listener = undefined;
			};
		},
		async settleInFlightMessagePersistence() {},
		activeToolExecutionUpdates: () => [],
		getQueuedMessages: () => ({ steering: opts.steering ?? [], followUp: [] }),
	};
	return {
		stub,
		session: stub as unknown as AgentSession,
		/** Emit through the listener captured by the last subscribe(). */
		emit: async (event: unknown) => {
			if (!listener) throw new Error("no listener captured: subscribe() was never called");
			await listener(event as AgentSessionEvent);
		},
	};
}

function makeHarness(
	options: {
		/** Called on every `renderInitialMessages()` with its 1-based call number. */
		render?: (call: number) => void | Promise<void>;
		/** Replaces the real lifecycle's `ensureLive` (agent revive). */
		ensureLive?: (id: string) => Promise<AgentSession>;
		mainSteering?: string[];
	} = {},
) {
	const main = makeSessionStub({ sessionId: "main-session", steering: options.mainSteering });
	const log = {
		handled: [] as unknown[],
		retarget: [] as Array<[unknown, boolean]>,
		setSession: [] as Array<[AgentSession, string | undefined]>,
		reloadTodos: [] as AgentSession[],
		/** The steering queue the pending bar showed, per `updatePendingMessagesDisplay()`. */
		pending: [] as string[][],
		extension: [] as unknown[],
	};
	const counts = { clearUi: 0, resetAnchors: 0, render: 0, unsubscribe: 0, asyncWait: 0 };
	let extensionListener: (() => void) | undefined;
	Object.assign(main.session, {
		extensionRunner: {
			emit: async (event: unknown) => {
				log.extension.push(event);
				extensionListener?.();
				extensionListener = undefined;
			},
		},
	});

	const ctx = {
		session: main.session,
		get viewSession() {
			return controller.target ?? main.session;
		},
		compactionQueuedMessages: [],
		unsubscribe: () => counts.unsubscribe++,
		eventController: {
			handleEvent: async (event: unknown) => log.handled.push(event),
			resetTranscriptAnchors: () => counts.resetAnchors++,
			watchRequests() {},
			restorePendingReply() {},
			restorePendingToolResults() {},
			runSerialized: (run: () => Promise<void>) => run(),
			markViewIdle() {},
			retargetView: (target: unknown, runOpen: boolean) => log.retarget.push([target, runOpen]),
			showAsyncWait: () => counts.asyncWait++,
			restoreAdvisorWait() {},
			compactionWorkingSpec: () => undefined,
			clearStaleAutoCompactionSpec() {},
			watchCompactionRows() {},
		},
		statusLine: {
			setSession: (session: AgentSession, focusedAgentId?: string) => log.setSession.push([session, focusedAgentId]),
			refresh() {},
		},
		hud: {
			status: { background: { inView: { set() {} } } },
			jobs: { inView: { set() {} } },
			tangents: { viewed: { set() {} } },
		},
		clearWorking: () => false,
		parkView() {},
		clearTransientSessionUi: () => counts.clearUi++,
		renderInitialMessages: async () => {
			counts.render++;
			await options.render?.(counts.render);
		},
		reloadTodos: async (source?: AgentSession) => log.reloadTodos.push(source ?? main.session),
		updatePendingMessagesDisplay: () => log.pending.push([...ctx.viewSession.getQueuedMessages().steering]),
		updateEditorBorderColor() {},
		syncIdleMaintenanceView() {},
		showStatus() {},
		collabGuest: undefined,
	} as unknown as InteractiveModeContext;

	const registry = new AgentRegistry();
	const lifecycle = options.ensureLive
		? ({ ensureLive: options.ensureLive } as unknown as AgentLifecycleManager)
		: new AgentLifecycleManager(registry);
	const controller = new SessionFocusController(ctx, registry, () => lifecycle);
	/** Register a running subagent with a fresh session stub. */
	const sub = (id: string, opts: StubOptions = {}, parentId = MAIN_AGENT_ID) => {
		const agent = makeSessionStub(opts);
		registry.register({ id, displayName: id, kind: "sub", parentId, session: agent.session, status: "running" });
		return agent;
	};
	/** Call `listener` on the next event the main session's extension runner receives. */
	const onExtensionEvent = (listener: () => void) => {
		extensionListener = listener;
	};
	return { ctx, controller, registry, main, log, counts, sub, onExtensionEvent };
}

/** A render hold: `hold()` marks it started and returns a promise settled by `release`/`fail`. */
interface RenderGate {
	started: Promise<void>;
	release(): void;
	fail(error: Error): void;
	hold(): Promise<void>;
}

function renderGate(): RenderGate {
	const started = Promise.withResolvers<void>();
	const done = Promise.withResolvers<void>();
	const hold = () => {
		started.resolve();
		return done.promise;
	};
	return { started: started.promise, release: done.resolve, fail: done.reject, hold };
}

/** Settle the async unfocus chain (registry event → void unfocus() → #attach). */
async function flushAsync(): Promise<void> {
	for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe("SessionFocusController", () => {
	it("focus and unfocus retarget subscription, status line, todo HUD (#9571), and pending steering (#11379)", async () => {
		const h = makeHarness({ mainSteering: ["main steer alpha"] });
		const worker = h.sub("Worker", { steering: ["worker steer beta"] });

		await h.controller.focusAgent("Worker");
		expect(h.controller.focusedAgentId).toBe("Worker");
		expect(h.controller.target).toBe(worker.session);
		expect(h.counts).toMatchObject({ unsubscribe: 1, clearUi: 1, resetAnchors: 1, render: 1 });
		expect(h.log.reloadTodos).toEqual([worker.session]);
		expect(h.log.setSession).toEqual([[worker.session, "Worker"]]);
		expect(h.log.pending.at(-1)).toEqual(["worker steer beta"]);
		const event = { type: "message_start", message: { role: "user" } };
		await worker.emit(event);
		expect(h.log.handled).toEqual([event]);

		// Main's todo completions never reached the HUD while focused away; returning must reload it,
		// and repaint main's steering block that the attach cleared.
		await h.controller.unfocus();
		expect(h.controller.focusedAgentId).toBeUndefined();
		expect(h.log.setSession.at(-1)).toEqual([h.main.session, undefined]);
		expect(h.log.reloadTodos).toEqual([worker.session, h.main.session]);
		expect(h.log.pending.at(-1)).toEqual(["main steer alpha"]);
	});

	it("returning to a main session whose run awaits outside work keeps it running, not idle", async () => {
		const h = makeHarness();
		h.sub("Worker");
		await h.controller.focusAgent("Worker");
		h.log.handled.length = 0;

		// Main's loop stopped but its run waits on a background job or child agent.
		h.main.stub.runStartedAt = 1;
		await h.controller.unfocus();
		// The worker's view activity is dropped, and main's open run counts from here.
		expect(h.log.retarget.at(-1)).toEqual([h.main.session, true]);
		expect(h.log.handled).toContainEqual({ type: "agent_start" });
		expect(h.counts.asyncWait).toBe(1);
	});

	it("does not let a superseded focus attachment restore the worker todo HUD after unfocusing", async () => {
		const gate = renderGate();
		const h = makeHarness({ render: n => (n === 1 ? gate.hold() : undefined) });
		h.sub("Worker");

		const focus = h.controller.focusAgent("Worker");
		await gate.started;
		await h.controller.unfocus();
		expect(h.log.reloadTodos).toEqual([h.main.session]);
		gate.release();
		await focus;
		expect(h.controller.focusedAgentId).toBeUndefined();
		expect(h.log.setSession.at(-1)).toEqual([h.main.session, undefined]);
		expect(h.log.reloadTodos).toEqual([h.main.session]);
	});

	it("mid-turn attach synthesizes agent_start, and an orphaned assistant message_update gets a synthesized message_start", async () => {
		const h = makeHarness();
		const worker = h.sub("Worker", { isStreaming: true });

		await h.controller.focusAgent("Worker");
		expect(h.log.handled).toEqual([{ type: "agent_start" }]);
		const message = { role: "assistant", content: "partial" };
		await worker.emit({ type: "message_update", message });
		// Guard fires once: the second update passes through unsynthesized.
		await worker.emit({ type: "message_update", message });
		expect(h.log.handled.slice(1)).toEqual([
			{ type: "message_start", message },
			{ type: "message_update", message },
			{ type: "message_update", message },
		]);
	});

	it("does not restart the next assistant when an older message end finishes rendering", async () => {
		const h = makeHarness();
		const worker = h.sub("Worker", { isStreaming: true });
		await h.controller.focusAgent("Worker");
		const endGate = Promise.withResolvers<void>();
		const endStarted = Promise.withResolvers<void>();
		const handleEvent = h.ctx.eventController.handleEvent.bind(h.ctx.eventController);
		h.ctx.eventController.handleEvent = async event => {
			await handleEvent(event);
			if (event.type === "message_end") {
				endStarted.resolve();
				await endGate.promise;
			}
		};
		const previous = { role: "assistant", content: "previous" };
		const next = { role: "assistant", content: "next" };
		await worker.emit({ type: "message_start", message: previous });
		const ending = worker.emit({ type: "message_end", message: previous });
		await endStarted.promise;
		await worker.emit({ type: "message_start", message: next });
		endGate.resolve();
		await ending;
		h.log.handled.length = 0;
		const update = { type: "message_update", message: next };
		await worker.emit(update);
		expect(h.log.handled).toEqual([update]);
	});

	it("focusParent walks parentId to a registered non-main agent, then re-attaches the main session", async () => {
		const h = makeHarness();
		const parent = h.sub("Parent");
		const worker = h.sub("Worker", {}, "Parent");

		await h.controller.focusAgent("Worker");
		await h.controller.focusParent();
		expect(h.controller.focusedAgentId).toBe("Parent");
		// Parent's parent is Main → unfocus back to ctx.session.
		await h.controller.focusParent();
		expect(h.controller.focusedAgentId).toBeUndefined();
		expect(h.controller.target).toBeUndefined();
		expect(h.log.setSession).toEqual([
			[worker.session, "Worker"],
			[parent.session, "Parent"],
			[h.main.session, undefined],
		]);
	});

	it("reports each attached view change to extensions, and parking the focused agent returns to its parent (#16546)", async () => {
		const h = makeHarness();
		const parent = h.sub("Parent", { sessionId: "parent-session" });
		h.sub("Worker", { sessionId: "worker-session" }, "Parent");

		await h.controller.focusAgent("Worker");
		await h.controller.focusAgent("Worker");
		await h.controller.focusParent();
		await h.controller.unfocus();
		await h.controller.unfocus();
		await h.controller.focusAgent("Worker");
		// The reactive return is fire-and-forget: wait for the report it ends with.
		const returned = Promise.withResolvers<void>();
		h.onExtensionEvent(returned.resolve);
		h.registry.setStatus("Worker", "parked");
		await returned.promise;
		await flushAsync();

		const change = (agentId: string | undefined, previousAgentId: string | undefined, sessionId: string) => ({
			type: "agent_view_changed",
			agentId,
			previousAgentId,
			sessionId,
		});
		expect(h.log.extension).toEqual([
			change("Worker", undefined, "worker-session"),
			change("Parent", "Worker", "parent-session"),
			change(undefined, "Parent", "main-session"),
			change("Worker", undefined, "worker-session"),
			change("Parent", "Worker", "parent-session"),
		]);
		expect(h.controller.focusedAgentId).toBe("Parent");
		expect(h.log.setSession.at(-1)).toEqual([parent.session, "Parent"]);
	});

	it("a viewed agent that ends returns to its live parent, else to the main session", async () => {
		const h = makeHarness();
		const parent = h.sub("Parent");
		h.sub("Worker", {}, "Parent");
		/** Run `end` and wait for the view the controller returns to. */
		const ending = async (end: () => void) => {
			const returned = Promise.withResolvers<void>();
			h.onExtensionEvent(returned.resolve);
			end();
			await returned.promise;
		};

		await h.controller.focusAgent("Worker");
		// Its run handed its result over: it is done.
		await ending(() => h.registry.markResultAccepted("Worker"));
		expect(h.controller.focusedAgentId).toBe("Parent");
		expect(h.controller.target).toBe(parent.session);

		// Opened after it finished, a reply to the user's own message hands nothing over: the view stays.
		await h.controller.focusAgent("Worker");
		h.registry.setStatus("Worker", "running");
		h.registry.setStatus("Worker", "idle");
		await flushAsync();
		expect(h.controller.focusedAgentId).toBe("Worker");

		// A parked parent is not revived for it.
		await h.controller.unfocus();
		h.registry.setStatus("Parent", "parked");
		await h.controller.focusAgent("Worker");
		await ending(() => h.registry.setStatus("Worker", "aborted"));
		expect(h.controller.focusedAgentId).toBeUndefined();
		expect(h.controller.target).toBeUndefined();
	});

	it("a focus pending when the viewed agent ends lands after the return to its parent", async () => {
		const parent = makeSessionStub();
		const worker = makeSessionStub();
		const slow = Promise.withResolvers<AgentSession>();
		const h = makeHarness({
			ensureLive: id =>
				id === "Slow" ? slow.promise : Promise.resolve(id === "Parent" ? parent.session : worker.session),
		});
		h.sub("Parent");
		h.sub("Worker", {}, "Parent");
		await h.controller.focusAgent("Worker");

		const slowFocus = h.controller.focusAgent("Slow");
		const returned = Promise.withResolvers<void>();
		h.onExtensionEvent(returned.resolve);
		h.registry.markResultAccepted("Worker");
		await returned.promise;
		expect(h.controller.focusedAgentId).toBe("Parent");

		const later = makeSessionStub();
		slow.resolve(later.session);
		await slowFocus;
		expect(h.controller.focusedAgentId).toBe("Slow");
		expect(h.controller.target).toBe(later.session);
	});

	type Interrupt = (c: SessionFocusController) => unknown;
	const focusFast: Interrupt = c => c.focusAgent("Fast");
	it.each([
		{ name: "a newer focus wins over a slower revive", interrupt: focusFast, expected: "Fast" },
		{
			name: "a newer focus drops the failure of a slower revive",
			interrupt: focusFast,
			fail: true,
			expected: "Fast",
		},
		{ name: "returning to main drops a pending revive", interrupt: c => c.unfocus(), expected: undefined },
		{ name: "dispose drops a pending revive", interrupt: c => c.dispose(), expected: undefined },
		{ name: "reaffirming the view drops a pending revive", before: true, interrupt: c => c.invalidatePendingFocus() },
		{ name: "refocusing the attached session drops a pending revive", before: true, interrupt: focusFast },
	] as Array<{ name: string; before?: boolean; interrupt: Interrupt; fail?: boolean; expected?: string }>)(
		"$name",
		async ({ before, interrupt, fail, expected = before ? "Fast" : undefined }) => {
			const fast = makeSessionStub();
			const slow = Promise.withResolvers<AgentSession>();
			const h = makeHarness({ ensureLive: id => (id === "Slow" ? slow.promise : Promise.resolve(fast.session)) });
			if (before) await h.controller.focusAgent("Fast");

			const slowFocus = h.controller.focusAgent("Slow");
			await interrupt(h.controller);
			if (fail) slow.reject(new Error("revive failed"));
			else slow.resolve(makeSessionStub().session);
			await slowFocus;
			expect(h.controller.focusedAgentId).toBe(expected);
			expect(h.controller.target).toBe(expected ? fast.session : undefined);
		},
	);

	/** Focus `A` and hold its replay; `B`'s revive waits on `reviveB`. */
	async function raceAgainstHeldReplay() {
		const a = makeSessionStub();
		const gate = renderGate();
		const reviveB = Promise.withResolvers<AgentSession>();
		const h = makeHarness({
			render: () => gate.hold(),
			ensureLive: id => (id === "A" ? Promise.resolve(a.session) : reviveB.promise),
		});
		const focusA = h.controller.focusAgent("A");
		await gate.started;
		return { h, a, gate, reviveB, focusA };
	}

	it("drops a superseded attachment once the newer request attaches", async () => {
		const { h, gate, reviveB, focusA } = await raceAgainstHeldReplay();
		const b = makeSessionStub();
		const focusB = h.controller.focusAgent("B");
		reviveB.resolve(b.session);
		// B's attach starts first and dooms A's; releasing the shared render gate lets A bail out.
		for (let i = 0; i < 50 && h.counts.render < 2; i++) await Promise.resolve();
		gate.release();
		await focusA;
		await focusB;
		expect(h.controller.focusedAgentId).toBe("B");
		expect(h.log.reloadTodos).toEqual([b.session]);
	});

	it("keeps the current attachment when a newer revive fails", async () => {
		const { h, a, gate, reviveB, focusA } = await raceAgainstHeldReplay();
		const focusB = h.controller.focusAgent("B");
		gate.release();
		await focusA;
		expect(h.controller.focusedAgentId).toBe("A");
		expect(h.log.reloadTodos).toEqual([a.session]);

		const failure = new Error("revive failed");
		reviveB.reject(failure);
		await expect(focusB).rejects.toBe(failure);
		expect(h.controller.focusedAgentId).toBe("A");
		expect(h.controller.target).toBe(a.session);
	});

	it("drops a running attachment on dispose", async () => {
		const { h, gate, focusA } = await raceAgainstHeldReplay();
		h.controller.dispose();
		gate.release();
		await focusA;
		expect(h.log.reloadTodos).toEqual([]);
	});

	it.each([false, true])(
		"a repeated same-session focus shares the in-flight attach outcome (fails: %p)",
		async fail => {
			const gate = renderGate();
			const failure = new Error("worker replay failed");
			const h = makeHarness({ render: n => (n === 1 ? gate.hold() : undefined) });
			const worker = h.sub("Worker", { steering: ["queued worker input"] });

			const first = h.controller.focusAgent("Worker");
			await gate.started;
			const second = h.controller.focusAgent("Worker").then(
				() => undefined,
				error => error,
			);
			await flushAsync();
			if (fail) gate.fail(failure);
			else gate.release();
			await first;
			if (fail) {
				expect(await second).toBe(failure);
				expect(h.controller.focusedAgentId).toBeUndefined();
			} else {
				expect(await second).toBeUndefined();
				expect(h.controller.target).toBe(worker.session);
				expect(h.log.pending.at(-1)).toContain("queued worker input");
			}
		},
	);

	it("attaches once when a second same-session request arrives before revive completes", async () => {
		const worker = makeSessionStub();
		const revive = Promise.withResolvers<AgentSession>();
		const h = makeHarness({ ensureLive: () => revive.promise });

		const first = h.controller.focusAgent("Worker");
		const second = h.controller.focusAgent("Worker");
		expect(h.controller.focusedAgentId).toBeUndefined();
		revive.resolve(worker.session);
		await first;
		await second;
		expect(h.controller.focusedAgentId).toBe("Worker");
		expect(h.controller.target).toBe(worker.session);
		expect(h.counts.render).toBe(1);
	});

	it("an unreported failed focus restores main delivery and the same worker can be retried (#16546)", async () => {
		const h = makeHarness({
			mainSteering: ["main input after recovery"],
			render: n => {
				if (n === 1) throw new Error("replay failed");
			},
		});
		const worker = h.sub("Worker", { steering: ["worker input after retry"] });

		await expect(h.controller.focusAgent("Worker")).rejects.toThrow("replay failed");
		expect(h.log.extension).toEqual([]);
		expect(h.controller.focusedAgentId).toBeUndefined();
		expect(h.log.pending.at(-1)).toContain("main input after recovery");
		const mainEvent = {
			type: "message_start",
			message: { role: "user", content: "MAIN_AFTER_FAILURE", timestamp: 1 },
		};
		await h.main.emit(mainEvent);
		expect(h.log.handled).toContainEqual(mainEvent);

		await h.controller.focusAgent("Worker");
		expect(h.log.pending.at(-1)).toContain("worker input after retry");
		expect(h.controller.target).toBe(worker.session);
	});

	it("retains main event delivery if its recovery replay also fails", async () => {
		const workerFailure = new Error("worker replay failed");
		const mainFailure = new Error("main replay failed");
		const h = makeHarness({
			render: n => {
				throw n === 1 ? workerFailure : mainFailure;
			},
		});
		h.sub("Worker");

		const failure = await h.controller.focusAgent("Worker").catch((error: unknown) => error);
		if (!(failure instanceof AggregateError)) throw new Error("Expected both attachment errors");
		expect(failure.errors).toEqual([workerFailure, mainFailure]);
		const mainEvent = {
			type: "message_start",
			message: { role: "user", content: "MAIN_AFTER_DOUBLE", timestamp: 1 },
		};
		await h.main.emit(mainEvent);
		expect(h.log.handled).toContainEqual(mainEvent);
		expect(h.controller.focusedAgentId).toBeUndefined();
	});

	it.each([
		{
			name: "an older attachment failing",
			render: (n: number, gate: RenderGate) => (n === 1 ? gate.hold() : undefined),
			settle: (gate: RenderGate) => gate.fail(new Error("old replay failed")),
		},
		{
			name: "recovering main after an older attachment failed",
			render: (n: number, gate: RenderGate) => {
				if (n === 1) throw new Error("worker replay failed");
				return n === 2 ? gate.hold() : undefined;
			},
			settle: (gate: RenderGate) => gate.release(),
		},
	])("does not clear a newer focused view by $name", async ({ render, settle }) => {
		const gate = renderGate();
		const h = makeHarness({ render: n => render(n, gate) });
		h.sub("First");
		const newer = h.sub("Newer", { steering: ["newer view stays active"] });

		const firstFocus = h.controller.focusAgent("First");
		await Promise.race([gate.started, firstFocus]);
		await h.controller.focusAgent("Newer");
		settle(gate);
		await firstFocus;
		expect(h.controller.target).toBe(newer.session);
		expect(h.log.pending.at(-1)).toContain("newer view stays active");
	});
});
