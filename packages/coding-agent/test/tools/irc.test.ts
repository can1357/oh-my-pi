import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage, type AgentToolResult, TOOL_INTERRUPT_ABORT_REASON } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus, type IrcBusApi } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { type IrcDeliveryReceipt, type IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { USER_AWAIT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-awaits";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AsyncNotifyEntry } from "@oh-my-pi/pi-coding-agent/session/async-notify";
import { IrcBridge, type IrcBridgeHost } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { ASYNC_NOTIFY_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { CoordinationDetails } from "@oh-my-pi/pi-coding-agent/tools/details/wait";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { logger } from "@oh-my-pi/pi-utils";
import { createSessionDefaults } from "../helpers/session-defaults";
import { toolSession } from "../helpers/tcodingagen12";
import { until } from "../helpers/tcodingagen21";

type IrcWakeObserver = (records: AgentMessage[]) => ((error?: unknown) => void | Promise<void>) | undefined;

const wakeAgent: AgentDefinition = { name: "task", description: "test", systemPrompt: "test", source: "bundled" };

interface FakeSession {
	session: AgentSession;
	/** Messages delivered into this session via deliverIrcMessage. */
	delivered: IrcMessage[];
	/** Display-only relay observations emitted on this session. */
	relayed: CustomMessage[];
	/** Outcome the fake reports (busy vs idle recipient). */
	setOutcome: (outcome: "injected" | "woken") => void;
	/** Cause the next deliverIrcMessage call to throw. */
	setError: (error: Error) => void;
}

function makeFakeSession(): FakeSession {
	let outcome: "injected" | "woken" = "injected";
	let nextError: Error | null = null;
	const delivered: IrcMessage[] = [];
	const relayed: CustomMessage[] = [];
	const session = {
		isStreaming: true,
		deliverIrcMessage: async (msg: IrcMessage) => {
			if (nextError) {
				const err = nextError;
				nextError = null;
				throw err;
			}
			delivered.push(msg);
			return outcome;
		},
		emitIrcRelayObservation: (record: CustomMessage) => {
			relayed.push(record);
		},
	};
	return {
		session: session as unknown as AgentSession,
		delivered,
		relayed,
		setOutcome: value => {
			outcome = value;
		},
		setError: error => {
			nextError = error;
		},
	};
}

function createRealSession(overrides: Record<string, unknown> = {}): {
	session: AgentSession;
	sessionManager: SessionManager;
} {
	const sessionManager = SessionManager.inMemory("/tmp");
	const session = new AgentSession({
		agent: new Agent({
			initialState: {
				systemPrompt: ["system prompt"],
				messages: [],
				tools: [],
			},
		}),
		sessionManager,
		settings: Settings.isolated({ "compaction.enabled": false, ...overrides }),
		modelRegistry: {} as never,
	});
	return { session, sessionManager };
}

describe("IRC", () => {
	let registry: AgentRegistryApi;
	let bus: IrcBusApi;

	const sessions: AgentSession[] = [];
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		registry = AgentRegistry.global();
		bus = IrcBus.global();
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		vi.useRealTimers();
		for (const session of sessions.splice(0)) {
			await session.dispose();
		}
	});

	function registerFake(id: string, kind: "main" | "sub" = "sub", status?: "idle") {
		const fake = makeFakeSession();
		registry.register({ id, kind, displayName: kind === "main" ? "main" : "task", session: fake.session, status });
		return fake;
	}

	const send = (from: string, to: string, body: string) => bus.send({ from, to, body });

	describe("IrcBus", () => {
		it("send delivers to a live recipient and reports the session outcome", async () => {
			const sub = registerFake("0-Sub");

			sub.setOutcome("injected");
			const injected = await send("0-Main", "0-Sub", "ping");
			expect(injected).toEqual({ to: "0-Sub", outcome: "injected" });

			sub.setOutcome("woken");
			const woken = await send("0-Main", "0-Sub", "ping again");
			expect(woken.outcome).toBe("woken");

			expect(sub.delivered.map(msg => msg.body)).toEqual(["ping", "ping again"]);
			expect(sub.delivered[0]?.from).toBe("0-Main");
			expect(sub.delivered[0]?.id).toBeTruthy();
			expect(bus.take("0-Sub")).toBeUndefined();
		});

		it("relays only subagent-to-subagent traffic to the main UI", async () => {
			const main = registerFake("Main", "main");
			registerFake("0-A");
			registerFake("0-B");

			await send("Main", "0-A", "outbound from main");
			await send("0-A", "Main", "inbound to main");
			await send("0-A", "0-B", "sibling note");

			expect(main.relayed).toHaveLength(1);
			expect(main.relayed[0]?.details).toEqual({ from: "0-A", to: "0-B", body: "sibling note" });
		});

		it("send to an unknown agent or a killed one without a transcript fails", async () => {
			const unknown = await send("0-Main", "0-Ghost", "hello?");
			expect(unknown.outcome).toBe("failed");

			const sub = registerFake("0-Dead");
			registry.setStatus("0-Dead", "aborted");
			const aborted = await send("0-Main", "0-Dead", "hello?");
			expect(aborted.outcome).toBe("failed");
			expect(sub.delivered).toEqual([]);
		});

		it("send revives a killed recipient from its transcript", async () => {
			const sub = makeFakeSession();
			sub.setOutcome("woken");
			registry.register({
				id: "0-Killed",
				displayName: "task",
				kind: "sub",
				session: null,
				sessionFile: "/tmp/0-Killed.jsonl",
				status: "aborted",
			});
			AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
				async () => async () => sub.session,
				() => 0,
			);

			const receipt = await send("0-Main", "0-Killed", "continue where you stopped");

			expect(receipt.outcome).toBe("revived");
			expect(sub.delivered.map(msg => msg.body)).toEqual(["continue where you stopped"]);
			expect(registry.get("0-Killed")?.status).toBe("idle");
		});

		it("send surfaces recipient delivery errors as failed", async () => {
			const sub = registerFake("0-Sub");
			sub.setError(new Error("boom"));
			const receipt = await send("0-Main", "0-Sub", "ping");
			expect(receipt).toEqual({ to: "0-Sub", outcome: "failed", error: "boom" });
			expect((await bus.wait("0-Sub", {}, 5))?.body).toBe("ping");
		});

		it("send revives a parked recipient through the lifecycle manager", async () => {
			const sub = makeFakeSession();
			sub.setOutcome("woken");
			registry.register({ id: "0-Parked", displayName: "task", kind: "sub", session: null, status: "parked" });
			AgentLifecycleManager.global().adopt("0-Parked", {
				idleTtlMs: 0,
				revive: async () => sub.session,
			});

			const receipt = await send("0-Main", "0-Parked", "wake up");
			expect(receipt.outcome).toBe("revived");
			expect(sub.delivered.map(msg => msg.body)).toEqual(["wake up"]);
			expect(registry.get("0-Parked")?.status).toBe("idle");
		});

		it("send fails cleanly when a parked recipient has no reviver", async () => {
			registry.register({ id: "0-Parked", displayName: "task", kind: "sub", session: null, status: "parked" });
			AgentLifecycleManager.global().adopt("0-Parked", { idleTtlMs: 0 });
			const receipt = await send("0-Main", "0-Parked", "wake up");
			expect(receipt.outcome).toBe("failed");
			expect(receipt.error).toBeTruthy();
		});

		it("custom-registry bus delivers live without gating on global park state for the same id", async () => {
			// Global lifecycle has this id adopted + mid-park; a bus on a separate
			// registry must NOT consult that unrelated state for its live recipient.
			const globalStub = makeFakeSession();
			registry.register({
				id: "0-Sub",
				displayName: "task",
				kind: "sub",
				session: globalStub.session,
				sessionFile: "/tmp/0-Sub.jsonl",
				status: "idle",
			});
			const dispose = Promise.withResolvers<void>();
			globalStub.session.dispose = () => dispose.promise;
			AgentLifecycleManager.global().adopt("0-Sub", { idleTtlMs: 0 });
			const parking = AgentLifecycleManager.global().park("0-Sub");

			const customRegistry = new AgentRegistry();
			const customBus = new IrcBus(customRegistry);
			const live = makeFakeSession();
			live.setOutcome("injected");
			customRegistry.register({ id: "0-Sub", displayName: "task", kind: "sub", session: live.session });

			try {
				const receipt = await customBus.send({ from: "0-Main", to: "0-Sub", body: "hi" });
				expect(receipt).toEqual({ to: "0-Sub", outcome: "injected" });
				expect(live.delivered.map(msg => msg.body)).toEqual(["hi"]);
				expect(globalStub.delivered).toEqual([]);
			} finally {
				dispose.resolve();
				await parking;
			}
		});

		it.each([0, 1, 3])("delivers before detach or coalesces %i sends during dispose", async afterDetach => {
			const id = "0-Parking";
			const live = makeFakeSession();
			const revived = makeFakeSession();
			const dispose = Promise.withResolvers<void>();
			const disposing = Promise.withResolvers<void>();
			const disposeLive = vi.fn(async () => {
				disposing.resolve();
				await dispose.promise;
			});
			live.session.dispose = disposeLive;
			const revive = vi.fn(async () => revived.session);
			registry.register({
				id,
				displayName: "task",
				kind: "sub",
				session: live.session,
				sessionFile: `/tmp/${id}.jsonl`,
				status: "idle",
			});
			const lifecycle = AgentLifecycleManager.global();
			lifecycle.adopt(id, { idleTtlMs: 0, revive });
			const parking = lifecycle.park(id);
			const messages = Array.from({ length: afterDetach || 1 }, (_, i) => `message ${i}`);
			if (afterDetach) {
				await disposing.promise;
				expect(registry.get(id)).toMatchObject({ status: "parked", session: null });
			}
			let delivered = false;
			const sending = Promise.all(messages.map(body => bus.send({ from: "0-Main", to: id, body }))).then(
				receipts => {
					delivered = true;
					return receipts;
				},
			);
			try {
				if (afterDetach) {
					await Promise.resolve();
					await Promise.resolve();
					expect(delivered).toBe(false);
					expect(revive).not.toHaveBeenCalled();
					expect(bus.take(id)).toBeUndefined();
				}
			} finally {
				dispose.resolve();
			}
			const receipts = await sending;
			await parking;
			expect(receipts.map(receipt => receipt.outcome)).toEqual(
				messages.map(() => (afterDetach ? "revived" : "injected")),
			);
			const recipient = afterDetach ? revived : live;
			expect(recipient.delivered.map(message => message.body).sort()).toEqual(messages);
			expect((afterDetach ? live : revived).delivered).toEqual([]);
			expect(disposeLive).toHaveBeenCalledTimes(afterDetach ? 1 : 0);
			expect(revive).toHaveBeenCalledTimes(afterDetach ? 1 : 0);
			expect(registry.get(id)?.session).toBe(recipient.session);
			expect(bus.take(id)).toBeUndefined();
		});

		it("wait intercepts only matching sends, without leaving an inbox copy", async () => {
			const main = registerFake("0-Main", "main");
			registerFake("0-A");
			registerFake("0-B");
			const waiting = bus.wait("0-Main", { from: "0-B" }, 1_000);
			await send("0-A", "0-Main", "for the session");
			expect(await send("0-B", "0-Main", "for the waiter")).toMatchObject({ outcome: "injected" });
			expect(await waiting).toMatchObject({ from: "0-B", body: "for the waiter" });
			expect(main.delivered.map(msg => msg.body)).toEqual(["for the session"]);
			expect(bus.take("0-Main")).toBeUndefined();
		});

		it("wait drains an already-pending mailbox message first", async () => {
			const main = registerFake("0-Main", "main");
			registerFake("0-Sub");

			main.setError(new Error("temporarily unavailable"));
			const receipt = await send("0-Sub", "0-Main", "earlier");
			expect(receipt.outcome).toBe("failed");

			// Resolves from the mailbox synchronously; the timeout never fires.
			const msg = await bus.wait("0-Main", { from: "0-Sub" }, 5);
			expect(msg?.body).toBe("earlier");
			expect(bus.take("0-Main")).toBeUndefined();
		});

		it("wait does not leak the waiter after timeout or abort", async () => {
			const main = registerFake("0-Main", "main");
			registerFake("0-Sub");

			// Timed-out waiter is removed: a later send goes to normal delivery.
			expect(await bus.wait("0-Main", {}, 5)).toBeNull();
			const afterTimeout = await send("0-Sub", "0-Main", "after timeout");
			expect(afterTimeout.outcome).toBe("injected");
			expect(main.delivered.map(msg => msg.body)).toEqual(["after timeout"]);
			expect(bus.take("0-Main")).toBeUndefined();

			// Aborted waiter is removed too: the dead waiter never consumes mail.
			const controller = new AbortController();
			const waiting = bus.wait("0-Main", {}, 1000, controller.signal);
			controller.abort(new Error("cancelled"));
			await expect(waiting).rejects.toThrow("cancelled");
			await send("0-Sub", "0-Main", "after abort");
			expect(main.delivered.map(msg => msg.body)).toEqual(["after timeout", "after abort"]);
			expect(bus.take("0-Main")).toBeUndefined();
		});

		it("resolves waiters in FIFO order", async () => {
			const main = registerFake("0-Main", "main");
			registerFake("0-Sub");

			const first = bus.wait("0-Main", {}, 1000);
			const second = bus.wait("0-Main", {}, 1000);
			await send("0-Sub", "0-Main", "one");
			await send("0-Sub", "0-Main", "two");

			expect((await first)?.body).toBe("one");
			expect((await second)?.body).toBe("two");
			// Both messages were consumed by waiters, none reached the session.
			expect(main.delivered).toEqual([]);
			expect(bus.take("0-Main")).toBeUndefined();
		});

		it("mailbox drops the oldest message beyond the 100-message cap", async () => {
			const main = registerFake("0-Main", "main");
			registerFake("0-Sub");

			for (let i = 0; i <= 100; i++) {
				main.setError(new Error(`down ${i}`));
				await send("0-Sub", "0-Main", `msg-${i}`);
			}

			expect(bus.take("0-Main")?.body).toBe("msg-1");
			for (let i = 2; i < 100; i++) bus.take("0-Main");
			expect(bus.take("0-Main")?.body).toBe("msg-100");
			expect(bus.take("0-Main")).toBeUndefined();
		});

		it("send surfaces the reviver's error message when revival fails", async () => {
			registry.register({ id: "0-Parked", displayName: "task", kind: "sub", session: null, status: "parked" });
			AgentLifecycleManager.global().adopt("0-Parked", {
				idleTtlMs: 0,
				revive: async () => {
					throw new Error("revive exploded");
				},
			});

			const receipt = await send("0-Main", "0-Parked", "wake up");
			expect(receipt).toEqual({ to: "0-Parked", outcome: "failed", error: "revive exploded" });
			// Failed revival never enqueues: the message is lost, not buffered.
			expect(bus.take("0-Parked")).toBeUndefined();
			// The send counted while the revival ran is taken back: no reply is owed for it.
			expect(bus.unansweredSends("0-Main", 0)).toEqual([]);
		});

		it("takes back a send whose delivery throws", async () => {
			registry.register({ id: "0-Parked", displayName: "task", kind: "sub", session: null, status: "parked" });
			// A revival that never settles.
			const revival = Promise.withResolvers<AgentSession>();
			AgentLifecycleManager.global().adopt("0-Parked", { idleTtlMs: 0, revive: () => revival.promise });
			// An unguarded throw inside the delivery, before any receipt (the failing paths above return one).
			vi.spyOn(AgentLifecycleManager.global(), "manages").mockImplementation(() => {
				throw new Error("lifecycle broke");
			});
			await expect(send("0-Main", "0-Parked", "one")).rejects.toThrow("lifecycle broke");
			expect(bus.unansweredSends("0-Main", 0)).toEqual([]);
		});

		it("keeps a live handoff that succeeds while a later send waits on a failed revival", async () => {
			vi.useFakeTimers();
			const id = "0-Sub";
			registry.register({ id, displayName: "task", kind: "sub", session: null, status: "idle" });
			const handoff = Promise.withResolvers<void>();
			const detach = bus.attachReceiver(id, () => handoff.promise);
			const sentAt = Date.now();
			const first = send("Main", id, "first ask");
			detach();

			registry.setStatus(id, "parked");
			const revival = Promise.withResolvers<AgentSession>();
			AgentLifecycleManager.global().adopt(id, { idleTtlMs: 0, revive: () => revival.promise });
			const second = send("Main", id, "second ask");
			handoff.resolve();
			expect((await first).outcome).toBe("injected");
			expect(bus.unansweredSends("Main", sentAt)).toMatchObject([{ ask: "second ask", delivering: true }]);

			revival.reject(new Error("revival failed"));
			expect((await second).outcome).toBe("failed");
			expect(bus.unansweredSends("Main", sentAt)).toEqual([{ to: id, sentAt, promised: false, ask: "first ask" }]);
			expect(bus.sentSince("Main", id, sentAt)).toBe(true);
			expect(bus.lastMessageAt("Main", id)).toBe(sentAt);
		});

		it("does not let a slower handoff replace a newer success during rollback", async () => {
			const id = "0-Sub";
			registry.register({ id, displayName: "task", kind: "sub", session: null, status: "idle" });
			const handoff = Promise.withResolvers<void>();
			const detach = bus.attachReceiver(id, message => (message.body === "slow" ? handoff.promise : undefined));
			const slow = send("Main", id, "slow");
			expect((await send("Main", id, "newer")).outcome).toBe("injected");
			detach();

			registry.setStatus(id, "parked");
			const revival = Promise.withResolvers<AgentSession>();
			AgentLifecycleManager.global().adopt(id, { idleTtlMs: 0, revive: () => revival.promise });
			const pending = send("Main", id, "pending");
			handoff.resolve();
			expect((await slow).outcome).toBe("injected");
			revival.reject(new Error("revival failed"));
			expect((await pending).outcome).toBe("failed");
			expect(bus.unansweredSends("Main", 0)).toMatchObject([{ ask: "newer" }]);
		});

		it("takes back both of two sends whose revival fails, the earlier one too", async () => {
			registry.register({ id: "0-Parked", displayName: "task", kind: "sub", session: null, status: "parked" });
			const revival = Promise.withResolvers<AgentSession>();
			AgentLifecycleManager.global().adopt("0-Parked", { idleTtlMs: 0, revive: () => revival.promise });
			const first = send("0-Main", "0-Parked", "one");
			const second = send("0-Main", "0-Parked", "two");
			revival.reject(new Error("revive exploded"));
			expect((await first).outcome).toBe("failed");
			expect((await second).outcome).toBe("failed");
			expect(bus.unansweredSends("0-Main", 0)).toEqual([]);
		});
	});

	describe("executeSend to a parked agent", () => {
		/** A parked `0-Slow` whose revival waits for the returned resolvers. */
		function parkedSlow() {
			const revival = Promise.withResolvers<AgentSession>();
			registry.register({ id: "0-Slow", displayName: "task", kind: "sub", session: null, status: "parked" });
			AgentLifecycleManager.global().adopt("0-Slow", { idleTtlMs: 0, revive: () => revival.promise });
			return revival;
		}

		/** Longer than any grace window a send gives a revival (the fake clock moves; no real time passes). */
		const PAST_GRACE_MS = 60_000;

		/** Settle the microtasks the send started until `done` holds; no clock moves here (the file's `until` sleeps on the clock these tests fake). */
		async function settleUntil(done: () => boolean, what: string): Promise<void> {
			for (let i = 0; i < 1_000 && !done(); i++) await Promise.resolve();
			if (!done()) throw new Error(`Timed out waiting for ${what}`);
		}

		/** The send's text once it has answered, `undefined` while it still waits. */
		function answered(sending: Promise<AgentToolResult<CoordinationDetails>>): () => string | undefined {
			let text: string | undefined;
			void sending.then(result => {
				text = result.content.map(block => (block.type === "text" ? block.text : "")).join("");
			});
			return () => text;
		}

		it("answers once the revival outlasts the grace window, then delivers when the agent is live", async () => {
			vi.useFakeTimers();
			registerFake("Main", "main");
			const revival = parkedSlow();
			const text = answered(executeSend({ registry, senderId: "Main" }, { to: "0-Slow", message: "status?" }));
			vi.advanceTimersByTime(PAST_GRACE_MS);
			await settleUntil(() => text() !== undefined, "the send's answer");
			// The caller is free while the revival runs on.
			expect(text()).toStartWith("Queued for 0-Slow (was parked; reviving).");

			const revived = makeFakeSession();
			revival.resolve(revived.session);
			await settleUntil(() => revived.delivered.length > 0, "the delivery to the revived session");
			expect(revived.delivered.map(msg => msg.body)).toEqual(["status?"]);
		});

		it("keeps a wait right after a queued send blocking while the agent asked is revived", async () => {
			vi.useFakeTimers();
			// The caller's own session, as `wait` reads it: no pending interrupt.
			Object.assign(registerFake("Main", "main").session, { hasIrcInterrupts: () => false });
			const revival = parkedSlow();
			const text = answered(executeSend({ registry, senderId: "Main" }, { to: "0-Slow", message: "status?" }));
			vi.advanceTimersByTime(PAST_GRACE_MS);
			await settleUntil(() => text() !== undefined, "the send's answer");
			expect(text()).toStartWith("Queued for 0-Slow");

			const interrupt = new AbortController();
			const { waiting, settled } = mainWait(interrupt.signal);
			await settleUntil(
				() => settled() || registry.awaits.waitersOn("0-Slow").length > 0,
				"the wait to hold on 0-Slow",
			);
			// The agent asked is being revived, not finished: the wait blocks for its answer.
			expect(settled()).toBe(false);

			const revived = makeFakeSession();
			revival.resolve(revived.session);
			await settleUntil(() => settled() || revived.delivered.length > 0, "the delivery to the revived session");
			// Revived, it is working on the message: still blocking.
			expect(settled()).toBe(false);
			interrupt.abort(TOOL_INTERRUPT_ABORT_REASON);
			expect((await waiting).details).toMatchObject({ op: "wait", interrupted: true });
		});

		/** The sender's real `wait`, as Main runs it, and whether it has returned. */
		function mainWait(signal?: AbortSignal) {
			const session = toolSession({
				settings: Settings.isolated({ "launch.enabled": false }),
				agentRegistry: registry,
				getAgentId: () => "Main",
			});
			let settled = false;
			const waiting = new WaitTool(session).execute("wait", {}, signal);
			const mark = () => {
				settled = true;
			};
			void waiting.then(mark, mark);
			return { waiting, settled: () => settled };
		}

		/** A session whose turn answers by a relay that goes out after the turn settles; `relayAsked` says a wait awaited it. */
		function relayingSession(relay: () => Promise<void>) {
			const fake = makeFakeSession();
			let asked = false;
			Object.assign(fake.session, {
				hasPendingWake: false,
				hasQueuedIrcFrom: () => false,
				waitForIrcReplies: () => {
					asked = true;
					return relay();
				},
				subscribeRunState: () => () => {},
			});
			return { ...fake, relayAsked: () => asked };
		}

		/** The agent's turn runs and settles idle; the registry mirrors both, before any relay goes out. */
		function turnSettles(id: string, session: AgentSession) {
			registry.setStatus(id, "running");
			Object.assign(session, { isStreaming: false });
			registry.setStatus(id, "idle");
		}

		function textOf(result: AgentToolResult<CoordinationDetails>): string {
			return result.content.map(block => (block.type === "text" ? block.text : "")).join("");
		}

		it("keeps a wait for an agent revived after it began blocking until its turn's relayed reply is out", async () => {
			vi.useFakeTimers();
			const main = registerFake("Main", "main");
			Object.assign(main.session, { hasIrcInterrupts: () => false });
			const revival = parkedSlow();
			const text = answered(executeSend({ registry, senderId: "Main" }, { to: "0-Slow", message: "status?" }));
			vi.advanceTimersByTime(PAST_GRACE_MS);
			await settleUntil(() => text() !== undefined, "the send's answer");
			const wait = mainWait();
			await settleUntil(
				() => wait.settled() || registry.awaits.waitersOn("0-Slow").length > 0,
				"the wait to hold on 0-Slow",
			);

			// The revived agent has no session until now.
			const relay = Promise.withResolvers<void>();
			const revived = relayingSession(() => relay.promise);
			revival.resolve(revived.session);
			await settleUntil(
				() =>
					wait.settled() || bus.unansweredSends("Main", 0).some(sent => sent.to === "0-Slow" && !sent.delivering),
				"the delivery to the revived session",
			);
			turnSettles("0-Slow", revived.session);
			await settleUntil(() => wait.settled() || revived.relayAsked(), "the wait to await the relay");
			expect(wait.settled()).toBe(false);

			await bus.send({ from: "0-Slow", to: "Main", body: "all green" });
			relay.resolve();
			expect((await wait.waiting).details).toMatchObject({ op: "wait", interrupted: true });
			expect(main.delivered.map(msg => msg.body)).toEqual(["all green"]);
		});

		it.each([
			["Main", "you"],
			[USER_AWAIT_ID, "the user"],
		])("ends a reply wait when the live turn blocks on %s with its relay pending", async (target, expected) => {
			const { session } = createRealSession();
			sessions.push(session);
			session.agent.state.isStreaming = true;
			const relay = Promise.withResolvers<void>();
			session.trackIrcReply(relay.promise);
			registry.register({ id: "0-Live", displayName: "task", kind: "sub", session, status: "running" });
			Object.assign(registerFake("Main", "main").session, { hasIrcInterrupts: () => false });
			await send("Main", "0-Live", "status?");
			const wait = mainWait();
			await settleUntil(() => registry.awaits.waitersOn("0-Live").length > 0, "Main to wait for 0-Live");

			const release = registry.awaits.hold("0-Live", [target], { interruptible: false });
			try {
				await settleUntil(wait.settled, `the block on ${target} to end the wait before the relay settles`);
				expect(textOf(await wait.waiting)).toContain(`\`0-Live\` is waiting on ${expected}`);
			} finally {
				release();
				session.agent.state.isStreaming = false;
				relay.resolve();
			}
		});

		it("keeps a wait for an agent live when it began until its turn's relayed reply is out", async () => {
			const main = registerFake("Main", "main");
			Object.assign(main.session, { hasIrcInterrupts: () => false });
			const relay = Promise.withResolvers<void>();
			const live = relayingSession(() => relay.promise);
			registry.register({ id: "0-Live", displayName: "task", kind: "sub", session: live.session, status: "idle" });
			await bus.send({ from: "Main", to: "0-Live", body: "status?" });
			const wait = mainWait();
			await settleUntil(
				() => wait.settled() || registry.awaits.waitersOn("0-Live").length > 0,
				"the wait to hold on 0-Live",
			);

			turnSettles("0-Live", live.session);
			await settleUntil(() => wait.settled() || live.relayAsked(), "the wait to await the relay");
			expect(wait.settled()).toBe(false);

			await bus.send({ from: "0-Live", to: "Main", body: "all green" });
			relay.resolve();
			expect((await wait.waiting).details).toMatchObject({ op: "wait", interrupted: true });
		});

		/** `0-Live` asked by Main, its turn settled idle with its relay in flight, and Main's wait awaiting that relay. */
		async function waitOnLiveRelay(signal?: AbortSignal) {
			const main = registerFake("Main", "main");
			Object.assign(main.session, { hasIrcInterrupts: () => false });
			const relay = Promise.withResolvers<void>();
			const live = relayingSession(() => relay.promise);
			registry.register({ id: "0-Live", displayName: "task", kind: "sub", session: live.session, status: "idle" });
			await bus.send({ from: "Main", to: "0-Live", body: "status?" });
			const wait = mainWait(signal);
			await settleUntil(
				() => wait.settled() || registry.awaits.waitersOn("0-Live").length > 0,
				"the wait to hold on 0-Live",
			);
			turnSettles("0-Live", live.session);
			await settleUntil(() => wait.settled() || live.relayAsked(), "the wait to await the relay");
			expect(wait.settled()).toBe(false);
			return { relay, wait };
		}

		it("logs a re-check that fails once the relays are through and keeps the wait for the reply", async () => {
			const { relay, wait } = await waitOnLiveRelay();
			const warn = vi.spyOn(logger, "warn");
			// As a read on a worker that main does not answer in time throws.
			vi.spyOn(bus, "unansweredSends").mockImplementationOnce(() => {
				throw new Error("sync call timed out");
			});
			relay.resolve();
			await settleUntil(
				() => warn.mock.calls.some(([message]) => String(message).includes("re-checking the agents asked failed")),
				"the failed re-check to be logged",
			);
			expect(wait.settled()).toBe(false);

			await bus.send({ from: "0-Live", to: "Main", body: "all green" });
			expect((await wait.waiting).details).toMatchObject({ op: "wait", interrupted: true });
		});

		it("does not re-check once the wait is over when a relay settles after it", async () => {
			const interrupt = new AbortController();
			const { relay, wait } = await waitOnLiveRelay(interrupt.signal);
			interrupt.abort(TOOL_INTERRUPT_ABORT_REASON);
			expect((await wait.waiting).details).toMatchObject({ op: "wait", interrupted: true });
			const reads = vi.spyOn(bus, "unansweredSends");
			relay.resolve();
			await relay.promise;
			// Let the continuations queued on the relay run.
			const turn = Promise.withResolvers<void>();
			setImmediate(turn.resolve);
			await turn.promise;
			expect(reads).not.toHaveBeenCalled();
		});

		it("tells the caller by message when a revival past the grace window fails", async () => {
			vi.useFakeTimers();
			const main = registerFake("Main", "main");
			const revival = parkedSlow();
			const text = answered(executeSend({ registry, senderId: "Main" }, { to: "0-Slow", message: "status?" }));
			vi.advanceTimersByTime(PAST_GRACE_MS);
			await settleUntil(() => text() !== undefined, "the send's answer");
			expect(text()).toStartWith("Queued for 0-Slow");

			revival.reject(new Error("revive exploded"));
			await settleUntil(() => main.delivered.length > 0, "the failure notice");
			expect(main.delivered).toHaveLength(1);
			expect(main.delivered[0]).toMatchObject({ from: "0-Slow", wakeRelay: true });
			expect(main.delivered[0]?.body).toContain("revive exploded");
		});

		it("keeps an earlier ask open when the notice of a failed send arrives", async () => {
			vi.useFakeTimers();
			const main = registerFake("Main", "main");
			const revival = parkedSlow();
			// An ask of Main's that 0-Slow has not answered yet.
			bus.park({ from: "Main", to: "0-Slow", body: "earlier ask" });
			const text = answered(executeSend({ registry, senderId: "Main" }, { to: "0-Slow", message: "status?" }));
			vi.advanceTimersByTime(PAST_GRACE_MS);
			await settleUntil(() => text() !== undefined, "the send's answer");
			const sends = vi.spyOn(bus, "send");
			revival.reject(new Error("revive exploded"));
			await settleUntil(() => sends.mock.calls.some(([msg]) => msg.wakeRelay === true), "the failure notice");
			// Its send settles (and would be recorded) after the delivery itself.
			await sends.mock.results.at(-1)?.value;
			expect(main.delivered.map(msg => msg.from)).toEqual(["0-Slow"]);
			// The notice comes from 0-Slow's id but is not its answer.
			expect(bus.unansweredSends("Main", 0).map(send => send.to)).toEqual(["0-Slow"]);
		});

		it("answers past the grace window while a revival that already marked the agent running is under way", async () => {
			vi.useFakeTimers();
			registerFake("Main", "main");
			registry.register({ id: "0-Slow", displayName: "task", kind: "sub", session: null, status: "parked" });
			const gate = Promise.withResolvers<void>();
			const revived = makeFakeSession();
			AgentLifecycleManager.global().adopt("0-Slow", {
				idleTtlMs: 0,
				revive: async ref => {
					// As a persisted revival does: the session attaches and runs before the reviver returns.
					registry.attachSession("0-Slow", revived.session, ref.sessionFile, ref);
					registry.setStatus("0-Slow", "running", ref);
					await gate.promise;
					return revived.session;
				},
			});
			const reviving = AgentLifecycleManager.global().ensureLive("0-Slow");
			await settleUntil(() => registry.get("0-Slow")?.status === "running", "the revival to mark the agent running");
			const text = answered(executeSend({ registry, senderId: "Main" }, { to: "0-Slow", message: "status?" }));
			vi.advanceTimersByTime(PAST_GRACE_MS);
			await settleUntil(() => text() !== undefined, "the send's answer");
			expect(text()).toStartWith("Queued for 0-Slow (was parked; reviving).");

			gate.resolve();
			await reviving;
			await settleUntil(() => revived.delivered.length > 0, "the delivery to the revived session");
			expect(revived.delivered.map(msg => msg.body)).toEqual(["status?"]);
		});

		it.each([
			{
				name: "rejects",
				settle: (late: PromiseWithResolvers<IrcDeliveryReceipt>) => late.reject(new Error("bus gone")),
				reason: "bus gone",
			},
			{
				name: "fails without a reason",
				settle: (late: PromiseWithResolvers<IrcDeliveryReceipt>) =>
					late.resolve({ to: "0-Slow", outcome: "failed" }),
				reason: "could not be revived",
			},
		])("tells the caller by message when a send past the grace window $name", async ({ settle, reason }) => {
			vi.useFakeTimers();
			const main = registerFake("Main", "main");
			registry.register({ id: "0-Slow", displayName: "task", kind: "sub", session: null, status: "parked" });
			const late = Promise.withResolvers<IrcDeliveryReceipt>();
			// Only the caller's send is held; the notice that follows goes through the bus.
			vi.spyOn(bus, "send").mockImplementationOnce(() => late.promise);
			const text = answered(executeSend({ registry, senderId: "Main" }, { to: "0-Slow", message: "status?" }));
			vi.advanceTimersByTime(PAST_GRACE_MS);
			await settleUntil(() => text() !== undefined, "the send's answer");
			expect(text()).toStartWith("Queued for 0-Slow");

			settle(late);
			await settleUntil(() => main.delivered.length > 0, "the failure notice");
			expect(main.delivered).toHaveLength(1);
			expect(main.delivered[0]).toMatchObject({ from: "0-Slow", wakeRelay: true });
			expect(main.delivered[0]?.body).toContain(reason);
		});

		it("still answers a revival refused within the grace window with its error", async () => {
			registry.register({ id: "0-Parked", displayName: "task", kind: "sub", session: null, status: "parked" });
			AgentLifecycleManager.global().adopt("0-Parked", {
				idleTtlMs: 0,
				revive: async () => {
					throw new Error("revive exploded");
				},
			});
			const result = await executeSend({ registry, senderId: "Main" }, { to: "0-Parked", message: "status?" });
			expect(result.isError).toBe(true);
			const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("");
			expect(text).toStartWith("Failed: 0-Parked");
			expect(text).toContain("revive exploded");
		});
	});

	describe("wake-turn replies to broadcasts", () => {
		/**
		 * An idle subagent wired like a real one: deliveries go through the real
		 * IrcBridge, a wake runs the executor's wake-turn monitor, and every turn
		 * ends with the stop text "Not for me." (after a `yield` when `yields`).
		 * Children share their parent's job manager, as spawned subagents do.
		 */
		function registerIdleSubagent(
			id: string,
			opts: { parentId?: string; yields?: boolean; jobManager?: AsyncJobManager } = {},
		) {
			let observer: IrcWakeObserver | undefined;
			const listeners: ((event: AgentSessionEvent) => void)[] = [];
			const turns: Promise<void>[] = [];
			const relays: Promise<void>[] = [];
			const wake = (records: AgentMessage[]): void => {
				const finish = observer?.(records);
				if (opts.yields) {
					const event = {
						type: "tool_execution_end",
						toolCallId: `yield-${turns.length}`,
						toolName: "yield",
						result: {
							content: [{ type: "text", text: "Result submitted." }],
							details: { status: "success", data: "Not for me." },
						},
						isError: false,
					} as AgentSessionEvent;
					for (const listener of listeners) listener(event);
				}
				turns.push(Promise.resolve(finish?.()));
			};
			const bridge = new IrcBridge({
				isDisposed: () => false,
				isStreaming: () => false,
				planModeEnabled: () => false,
				emitSessionEvent: async () => {},
				wakeForIrc: wake,
			} as unknown as IrcBridgeHost);
			const session = {
				...createSessionDefaults(),
				subscribe: (listener: (event: AgentSessionEvent) => void) => {
					listeners.push(listener);
					return () => listeners.splice(listeners.indexOf(listener), 1);
				},
				setIrcWakeTurnObserver: (next: IrcWakeObserver | undefined) => {
					observer = next;
				},
				trackIrcReply: (pending: Promise<void>) => {
					relays.push(pending);
				},
				getLastAssistantMessage: () => ({
					role: "assistant",
					content: [{ type: "text", text: "Not for me." }],
					stopReason: "stop",
				}),
				deliverIrcMessage: (msg: IrcMessage) => bridge.deliver(msg),
				asyncJobManager: opts.jobManager,
			} as unknown as AgentSession;
			registry.register({ id, displayName: "task", kind: "sub", status: "idle", session, parentId: opts.parentId });
			attachIrcWakeTurnMonitor(session, { id, agent: wakeAgent });
			return {
				wake,
				settled: async () => {
					await Promise.all(turns);
					await Promise.all(relays);
					await opts.jobManager?.waitForAll();
					await opts.jobManager?.drainDeliveries({ timeoutMs: 1000 });
				},
			};
		}

		const incoming = (id: string, from: string, extra: Record<string, unknown> = {}): CustomMessage => ({
			role: "custom",
			customType: "irc:incoming",
			content: "status?",
			display: true,
			details: { id, from, message: "status?", ...extra },
			attribution: "agent",
			timestamp: Date.now(),
		});

		/** The parent's job manager plus every result text delivered to `Main`. */
		function parentJobs() {
			const jobManager = new AsyncJobManager({});
			const delivered: string[] = [];
			jobManager.registerDeliverySink("Main", (_jobId, text) => {
				delivered.push(text);
			});
			return { jobManager, delivered };
		}

		it.each([false, true])(
			"suppresses broadcast replies but preserves a child yield (yielding: %s)",
			async yields => {
				const main = registerFake("Main", "main", "idle");
				const { jobManager, delivered } = parentJobs();
				try {
					const child = registerIdleSubagent("0-A", { parentId: "Main", yields, jobManager });
					const other = registerIdleSubagent("0-B", { parentId: "Main", jobManager });
					await executeSend({ registry, senderId: "Main" }, { to: "all", message: "everyone: status" });
					await child.settled();
					await other.settled();
					expect(main.delivered).toEqual([]);
					expect(delivered).toEqual(yields ? [expect.stringContaining("Not for me.")] : []);
					if (!yields) {
						await executeSend({ registry, senderId: "Main" }, { to: "0-A", message: "status?" });
						await child.settled();
						expect(delivered).toEqual([expect.stringContaining("Not for me.")]);
					}
				} finally {
					await jobManager.dispose();
				}
			},
		);

		it("relays once to a sender whose direct message shares the wake with its broadcast", async () => {
			const sender = registerFake("0-C", "sub", "idle");
			// One peer per order: a second relay from the same peer within the same
			// millisecond would be deduped by `sentSince`, not by the broadcast skip.
			const first = registerIdleSubagent("0-A");
			const second = registerIdleSubagent("0-B");
			first.wake([incoming("b-1", "0-C", { broadcast: true }), incoming("d-1", "0-C")]);
			second.wake([incoming("d-2", "0-C"), incoming("b-2", "0-C", { broadcast: true })]);
			await first.settled();
			await second.settled();
			expect(sender.delivered.map(msg => [msg.from, msg.replyTo])).toEqual([
				["0-A", "d-1"],
				["0-B", "d-2"],
			]);
		});

		it("does not relay a turn woken only by a progress note back to its sender", async () => {
			const sender = registerFake("0-C", "sub", "idle");
			const peer = registerIdleSubagent("0-A");
			peer.wake([incoming("p-1", "0-C", { progress: true })]);
			await peer.settled();
			expect(sender.delivered).toEqual([]);
		});
	});

	describe("AgentSession.deliverIrcMessage", () => {
		function realSession(streaming = false) {
			const { session } = createRealSession();
			sessions.push(session);
			const promptSpy = vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
			if (streaming) Object.defineProperty(session, "isStreaming", { value: true, configurable: true });
			return { session, promptSpy };
		}
		const inbound = (id: string, body: string, fields: Partial<IrcMessage> = {}): IrcMessage => ({
			id,
			from: "0-Peer",
			to: "0-Me",
			body,
			ts: Date.now(),
			...fields,
		});

		it("wakes an idle session with a real turn and emits the irc_message event", async () => {
			const { session, promptSpy } = realSession();
			const ircEvent = new Promise<AgentSessionEvent>(resolve => {
				session.subscribe(event => {
					if (event.type === "irc_message") resolve(event);
				});
			});

			const outcome = await session.deliverIrcMessage(inbound("msg-1", "wake up"));
			expect(outcome).toBe("woken");
			await until(() => promptSpy.mock.calls.length > 0, "the wake turn to start after the delivery window");
			expect(promptSpy).toHaveBeenCalledTimes(1);
			// The idle wake routes through #wakeForIrc, which batches records into one prompt —
			// even a lone incoming message is delivered as a one-element array.
			const prompted = (promptSpy.mock.calls[0]![0] as unknown as CustomMessage[])[0];
			expect(prompted).toMatchObject({ role: "custom", customType: "irc:incoming" });
			expect(prompted.details).toMatchObject({ id: "msg-1", from: "0-Peer", message: "wake up" });

			const event = await ircEvent;
			expect(event.type).toBe("irc_message");
		});
		it("defers an idle wake while a pooled yield contract is installed", async () => {
			const { session, promptSpy } = realSession();
			vi.spyOn(session, "refreshBaseSystemPrompt").mockResolvedValue(undefined);
			let observations = 0;
			session.setIrcWakeTurnObserver(() => () => {
				observations++;
			});
			await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			const queueDeferredWake = vi.spyOn(IrcBridge.prototype, "queueDeferredWake");
			queueDeferredWake.mockClear();
			const outcome = await session.deliverIrcMessage(inbound("msg-pooled", "status?"));
			expect(outcome).toBe("woken");
			await until(() => queueDeferredWake.mock.calls.length > 0, "the wake to park after the delivery window");
			// An ordinary wake under pooled items would emit keyed yields against
			// another turn's items, so no turn starts while the contract is pooled.
			expect(promptSpy).not.toHaveBeenCalled();
			// The deferral must not re-arm itself through the idle drain: the
			// records stay parked until the contract clears instead of chaining
			// wake observers indefinitely.
			// Yield the event loop repeatedly: a re-armed chain would schedule more
			// parking calls per turn of the loop, while fixed code schedules
			// nothing further, so extra yields cannot flake this assertion.
			for (let i = 0; i < 20; i++) {
				const { promise, resolve } = Promise.withResolvers<void>();
				setImmediate(resolve);
				await promise;
			}
			expect(queueDeferredWake).toHaveBeenCalledTimes(1);
			// No turn ran, so the wake observer must never have attached: otherwise
			// it would finalize the next turn's output as this wake's reply.
			expect(observations).toBe(0);
			// Clearing publishes the ordinary contract; the resume drain must turn
			// the parked record into a monitored wake with no later message.
			promptSpy.mockClear();
			await session.setWorkPoolYieldItems([]);
			await until(() => promptSpy.mock.calls.length > 0, "the parked wake to resume");
		});
		it("starts one turn for IRC messages and background notices that land within the delivery window", async () => {
			const { session, promptSpy } = realSession();
			await session.deliverIrcMessage(inbound("msg-a", "first"));
			session.yieldQueue.enqueue<AsyncNotifyEntry>(ASYNC_NOTIFY_MESSAGE_TYPE, {
				id: "bg-1",
				type: "bash",
				command: "make watch",
				pattern: "error",
				running: () => true,
				lines: ["error: build failed"],
				omitted: 0,
				stopped: false,
			});
			await session.deliverIrcMessage(inbound("msg-b", "second", { from: "0-Other" }));
			await until(() => promptSpy.mock.calls.length > 0, "the batched turn to start");
			expect(promptSpy).toHaveBeenCalledTimes(1);
			const prompted = promptSpy.mock.calls[0]![0];
			expect(prompted).toHaveLength(3);
			expect(prompted).toMatchObject([
				{ customType: "irc:incoming", details: { id: "msg-a" } },
				{ customType: "irc:incoming", details: { id: "msg-b" } },
				{ customType: ASYNC_NOTIFY_MESSAGE_TYPE },
			]);
			// The turn took everything along: nothing is left to start another.
			expect(session.yieldQueue.has()).toBe(false);
			expect(session.ircWakesPending).toBe(false);
		});

		it("queues peer IRC as an interrupt while a turn is streaming", async () => {
			const { session, promptSpy } = realSession(true);

			const outcome = await session.deliverIrcMessage(inbound("msg-2", "mid-turn note"));
			expect(outcome).toBe("injected");
			expect(promptSpy).not.toHaveBeenCalled();
			expect(await session.agent.hasIrcInterrupts?.()).toBe(true);
		});

		it("queues a mid-turn broadcast or progress note for the next boundary without interrupting a wait", async () => {
			const { session, promptSpy } = realSession(true);

			await session.deliverIrcMessage(inbound("msg-b", "editing auth.ts", { broadcast: true }));
			await session.deliverIrcMessage(inbound("msg-p", "halfway", { progress: true }));
			expect(promptSpy).not.toHaveBeenCalled();
			expect(await session.agent.hasIrcInterrupts?.()).toBe(false);
			expect(await session.agent.hasQueuedAsides?.()).toBe(false);
			expect(session.hasQueuedIrcFrom("0-Peer")).toBe(true);
		});

		it("queues parent IRC as steering while a subagent turn is streaming", async () => {
			const { session, promptSpy } = realSession(true);
			registry.register({ id: "0-Child", displayName: "task", kind: "sub", parentId: "Main", session });

			const outcome = await session.deliverIrcMessage(
				inbound("msg-parent", "change approach", { from: "Main", to: "0-Child" }),
			);
			const queued = session.agent.peekSteeringQueue();
			expect(outcome).toBe("injected");
			expect(promptSpy).not.toHaveBeenCalled();
			expect(session.agent.hasIrcInterrupts?.()).toBe(false);
			expect(queued).toHaveLength(1);
			const parentSteer = queued[0];
			expect(parentSteer?.role).toBe("user");
			if (parentSteer?.role !== "user") throw new Error("expected queued parent IRC steer");
			expect(parentSteer.content).toContain("change approach");
		});
	});
});
