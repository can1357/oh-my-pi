import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus, type IrcBusApi } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { type IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionSecrets } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AsyncNotifyEntry } from "@oh-my-pi/pi-coding-agent/session/async-notify";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { IrcBridge, type IrcBridgeHost } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	ASYNC_NOTIFY_MESSAGE_TYPE,
	LAUNCH_COMPLETION_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { TempDir, untilAborted } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { bareSessionOptions } from "../helpers/sdk-bare-session";
import { createSessionDefaults } from "../helpers/session-defaults";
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
			vi.spyOn(session, "proposeHeadRefresh").mockResolvedValue(undefined);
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

		const KEPT = "Request on the branch the navigation selects";
		const KEPT_REPLY = "Answer on the branch the navigation selects";
		const LEFT = "Request on the branch the navigation leaves";
		const LEFT_REPLY = "Answer on the branch the navigation leaves";

		/**
		 * A session on the branch KEPT, its reply, LEFT, its reply; each wake records the history its turn starts from in
		 * `histories`. `navigate()` starts a tree navigation to KEPT's reply, and resolves once it parks after it moved the
		 * leaf and before it rebuilds the transcript, with the navigation; `release()` lets it finish.
		 */
		function sessionAboutToNavigate() {
			const { session, sessionManager } = createRealSession();
			sessions.push(session);
			sessionManager.appendMessage({ role: "user", content: KEPT, timestamp: Date.now() });
			const target = sessionManager.appendMessage(createAssistantMessage(KEPT_REPLY));
			sessionManager.appendMessage({ role: "user", content: LEFT, timestamp: Date.now() });
			sessionManager.appendMessage(createAssistantMessage(LEFT_REPLY));
			session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
			const wait = scheduler.wait.bind(scheduler);
			vi.spyOn(scheduler, "wait").mockImplementation((_delay, options) => wait(0, options));
			const histories: string[][] = [];
			vi.spyOn(session.agent, "prompt").mockImplementation(async () => {
				histories.push(
					session.agent.state.messages.flatMap(message => {
						const serialized = JSON.stringify(message);
						return [KEPT, KEPT_REPLY, LEFT, LEFT_REPLY].find(marker => serialized.includes(marker)) ?? [];
					}),
				);
			});
			const proceed = Promise.withResolvers<void>();
			const navigate = async () => {
				const parked = Promise.withResolvers<void>();
				const load = SessionSecrets.prototype.load;
				vi.spyOn(SessionSecrets.prototype, "load").mockImplementationOnce(async function (
					this: SessionSecrets,
					...args
				) {
					parked.resolve();
					await proceed.promise;
					return load.apply(this, args);
				});
				const navigating = session.navigateTree(target, {});
				await parked.promise;
				return { navigating };
			};
			return { session, histories, navigate, release: () => proceed.resolve() };
		}

		/** Waits out the delivery window and the wake it starts. */
		async function settleWake(session: AgentSession): Promise<void> {
			await session.waitForIdle();
			await session.waitForStreamEnd();
		}

		// Failure mode: a peer's message reaches a session while a tree navigation awaits, after the leaf moved and before
		// the transcript is rebuilt: its wake turn starts from the transcript the navigation leaves, so the model answers
		// over history the person navigated away from, and the record and reply land on the selected branch without it.
		it("starts a wake from the branch a tree navigation selected, not from the branch it left", async () => {
			const { session, histories, navigate, release } = sessionAboutToNavigate();
			const { navigating } = await navigate();

			const outcome = await session.deliverIrcMessage(inbound("msg-mid-navigation", "status?"));
			await settleWake(session);
			const startedWhileNavigating = histories.length;
			release();
			await navigating;
			await settleWake(session);

			expect({ outcome, startedWhileNavigating, histories }).toEqual({
				outcome: "woken",
				startedWhileNavigating: 0,
				histories: [[KEPT, KEPT_REPLY]],
			});
		});

		// Failure mode: a wake waits for a yield-contract change after its delivery window closed, a tree navigation starts
		// meanwhile, and once the change settles the wake starts from the transcript the navigation leaves.
		it("holds a wake that waited for a yield-contract change until a tree navigation started meanwhile ends", async () => {
			const { session, histories, navigate, release } = sessionAboutToNavigate();
			const refresh = vi.spyOn(session, "proposeHeadRefresh").mockResolvedValue(undefined);
			await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			const refreshing = Promise.withResolvers<void>();
			refresh.mockImplementationOnce(() => refreshing.promise);
			const clearing = session.setWorkPoolYieldItems([]);
			expect(await session.deliverIrcMessage(inbound("msg-behind-contract", "status?"))).toBe("woken");
			// The delivery window closes; its wake waits for the contract change.
			await session.waitForIdle();
			const { navigating } = await navigate();

			refreshing.resolve();
			await clearing;
			await settleWake(session);
			const startedWhileNavigating = histories.length;
			release();
			await navigating;
			await settleWake(session);

			expect({ startedWhileNavigating, histories }).toEqual({
				startedWhileNavigating: 0,
				histories: [[KEPT, KEPT_REPLY]],
			});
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

		describe("on a session createAgentSession built", () => {
			/** The session's idle delivery window: how long a delivered message waits before its wake turn starts. */
			const IDLE_DELIVERY_WINDOW_MS = 1_000;
			const cleanups: Array<() => unknown> = [];
			afterEach(async () => {
				for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
			});

			/** Only runtime keys count: a key in the environment would give the model-less session a model. */
			function hideEnvAuth(authStorage: AuthStorage): void {
				const source = authStorage.keys.source.bind(authStorage.keys);
				vi.spyOn(authStorage.keys, "source").mockImplementation((provider, options) => {
					const auth = source(provider, options);
					return auth?.kind === "env" ? undefined : auth;
				});
			}

			/** Without credentials no model resolves, and the session starts without one. */
			async function sdkSession(withModel: boolean): Promise<AgentSession> {
				const dir = TempDir.createSync("pi-irc-wake-");
				cleanups.push(() => dir.removeSync());
				const authStorage = createInMemoryAuthStorage();
				cleanups.push(() => authStorage.close());
				hideEnvAuth(authStorage);
				if (withModel) authStorage.keys.setRuntime("anthropic", "test-key");
				const { session } = await createAgentSession({
					sessionManager: SessionManager.inMemory(dir.path()),
					...bareSessionOptions(),
					cwd: dir.path(),
					agentDir: dir.path(),
					extensions: [],
					rules: [],
					preloadedCustomToolPaths: [],
					toolNames: ["read"],
					authStorage,
					modelRegistry: new ModelRegistry(authStorage, path.join(dir.path(), "models.yml")),
					settings: Settings.isolated({ "compaction.enabled": false }),
				});
				cleanups.push(() => session.dispose());
				return session;
			}

			/**
			 * Closes the first two idle delivery windows at once and holds any later one open; `held` resolves once a third
			 * opens. Other scheduled waits end at once.
			 */
			function passTwoDeliveryWindows(): { opened: () => number; held: Promise<void> } {
				const wait = scheduler.wait.bind(scheduler);
				const held = Promise.withResolvers<void>();
				let opened = 0;
				vi.spyOn(scheduler, "wait").mockImplementation((delay, options) => {
					if (delay !== IDLE_DELIVERY_WINDOW_MS) return wait(0, options);
					if (++opened <= 2) return wait(0, options);
					held.resolve();
					return untilAborted(options?.signal, Promise.withResolvers<void>().promise);
				});
				return { opened: () => opened, held: held.promise };
			}

			/** Waits out the wake turn each passed window starts. */
			async function settleTwoWindows(session: AgentSession): Promise<void> {
				for (let window = 0; window < 2; window++) {
					await session.waitForIdle();
					await session.waitForStreamEnd();
				}
			}

			/** How often the transcript and the saved session hold a `customType` record whose details hold `marker`. */
			function recorded(
				session: AgentSession,
				marker: string,
				customType = "irc:incoming",
			): { transcript: number; saved: number } {
				return {
					transcript: session.messages.filter(
						message =>
							message.role === "custom" &&
							message.customType === customType &&
							JSON.stringify(message.details).includes(marker),
					).length,
					saved: session.sessionManager
						.getEntries()
						.filter(
							entry =>
								entry.type === "custom_message" &&
								entry.customType === customType &&
								JSON.stringify(entry.details).includes(marker),
						).length,
				};
			}

			// Failure mode: a peer's message reaches a session with no model; its wake turn cannot start and the message is
			// dropped, so no later request carries it, or the wake keeps retrying a start that cannot succeed.
			it("records a peer's message once without a turn when the session has no model to start one", async () => {
				const session = await sdkSession(false);
				expect(session.model).toBeUndefined();
				const windows = passTwoDeliveryWindows();
				const starts = vi.spyOn(session.agent, "prompt");

				expect(
					await session.deliverIrcMessage(inbound("msg-no-model", "Peer note for a session with no model")),
				).toBe("woken");
				await Promise.race([settleTwoWindows(session), windows.held]);

				expect({
					windows: windows.opened(),
					starts: starts.mock.calls.length,
					recorded: recorded(session, "msg-no-model"),
				}).toEqual({ windows: 1, starts: 1, recorded: { transcript: 1, saved: 1 } });
			});

			// Failure mode: a wake that runs its turn also has its message recorded without one, so the transcript holds it
			// twice, or the turn does not send it.
			it("sends a peer's message in its wake turn when the session has a model", async () => {
				const BODY = "Peer note for a session with a model";
				const session = await sdkSession(true);
				expect(session.model).toBeDefined();
				const mock = createMockModel({ responses: [{ content: ["on it"] }] });
				session.agent.streamFn = mock.stream;
				const windows = passTwoDeliveryWindows();
				const starts = vi.spyOn(session.agent, "prompt");

				expect(await session.deliverIrcMessage(inbound("msg-with-model", BODY))).toBe("woken");
				await Promise.race([settleTwoWindows(session), windows.held]);

				expect({
					windows: windows.opened(),
					starts: starts.mock.calls.length,
					requestsCarrying: mock.calls.filter(call => JSON.stringify(call.context.messages).includes(BODY)).length,
					recorded: recorded(session, "msg-with-model"),
				}).toEqual({ windows: 1, starts: 1, requestsCarrying: 1, recorded: { transcript: 1, saved: 1 } });
			});

			const NOTICE_LINE = "ERROR: the web service lost its database";
			const EXIT_UNIT = "web-unit-1";

			/**
			 * Queues a supervised service's matching line, which has no receipt, and its exit, whose receipt tells the broker
			 * whether to send it again. Returns how that receipt settles.
			 */
			function queueServiceNotices(session: AgentSession): Promise<unknown> {
				const owner = session.sessionManager.getSessionId();
				session.queueServiceNotify({
					id: "web",
					type: "service",
					pattern: "ERROR",
					owner,
					running: () => false,
					lines: [NOTICE_LINE],
					omitted: 0,
					stopped: false,
				});
				return session
					.queueLaunchCompletion({
						ev: "completed",
						completionId: "web-exit",
						owner,
						unit: {
							id: EXIT_UNIT,
							kind: "proc",
							scope: { kind: "session", id: owner },
							key: "web",
							label: "web",
							generation: "1",
							state: "failed",
							pids: [],
							exitCode: 1,
							createdAt: 1,
							startedAt: 1,
							exitedAt: 2,
							restartCount: 0,
							outputBytes: 0,
							owner,
							leases: 0,
							policy: { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "none" },
							supervised: true,
						},
					})
					.then(
						() => "delivered",
						(error: unknown) => error,
					);
			}

			/** The two starts that take queued background notices: the idle flush's own turn, and a peer's wake turn. */
			const NOTICE_STARTS: Array<{ name: string; start(session: AgentSession): unknown; carried: string[] }> = [
				{
					name: "the idle flush",
					start: () => undefined,
					carried: [ASYNC_NOTIFY_MESSAGE_TYPE, LAUNCH_COMPLETION_MESSAGE_TYPE],
				},
				{
					name: "a peer's wake",
					start: session => session.deliverIrcMessage(inbound("msg-notices", "Peer note while a service failed")),
					carried: ["irc:incoming", ASYNC_NOTIFY_MESSAGE_TYPE, LAUNCH_COMPLETION_MESSAGE_TYPE],
				},
			];

			// Failure mode: a background notice queued without a receipt rides a turn that cannot start for want of a model,
			// and is dropped with the start, since no sender sends it again; or it is queued again and starts another turn
			// that fails the same way. The exit notice, which has a receipt, must still fail back to its sender.
			it.each(NOTICE_STARTS)(
				"records a receiptless background notice once without a turn when $name cannot start one for want of a model",
				async row => {
					const session = await sdkSession(false);
					expect(session.model).toBeUndefined();
					const windows = passTwoDeliveryWindows();
					const starts = vi.spyOn(session.agent, "prompt");

					const started = row.start(session);
					const exit = queueServiceNotices(session);
					await started;
					await Promise.race([settleTwoWindows(session), windows.held]);

					expect({
						windows: windows.opened(),
						starts: starts.mock.calls.length,
						carried: [starts.mock.calls[0]?.[0] as unknown]
							.flat()
							.map(message => (message as CustomMessage).customType),
						notice: recorded(session, NOTICE_LINE, ASYNC_NOTIFY_MESSAGE_TYPE),
						exit: recorded(session, EXIT_UNIT, LAUNCH_COMPLETION_MESSAGE_TYPE),
						queued: session.yieldQueue.has(),
					}).toEqual({
						windows: 1,
						starts: 1,
						carried: row.carried,
						notice: { transcript: 1, saved: 1 },
						exit: { transcript: 0, saved: 0 },
						queued: false,
					});
					expect(await exit).toBeInstanceOf(Error);
				},
			);

			// Failure mode: a turn that runs also has its background notices recorded without one, so the transcript holds
			// them twice, or the turn does not send them and the exit notice's sender is never told it was delivered.
			it.each(NOTICE_STARTS)(
				"sends background notices in the turn $name starts when the session has a model",
				async row => {
					const session = await sdkSession(true);
					expect(session.model).toBeDefined();
					const mock = createMockModel({ responses: [{ content: ["on it"] }] });
					session.agent.streamFn = mock.stream;
					const windows = passTwoDeliveryWindows();
					const starts = vi.spyOn(session.agent, "prompt");

					const started = row.start(session);
					const exit = queueServiceNotices(session);
					await started;
					await Promise.race([settleTwoWindows(session), windows.held]);

					expect({
						windows: windows.opened(),
						starts: starts.mock.calls.length,
						carried: [starts.mock.calls[0]?.[0] as unknown]
							.flat()
							.map(message => (message as CustomMessage).customType),
						requestsCarrying: mock.calls.filter(call =>
							JSON.stringify(call.context.messages).includes(NOTICE_LINE),
						).length,
						notice: recorded(session, NOTICE_LINE, ASYNC_NOTIFY_MESSAGE_TYPE),
						exit: recorded(session, EXIT_UNIT, LAUNCH_COMPLETION_MESSAGE_TYPE),
						queued: session.yieldQueue.has(),
					}).toEqual({
						windows: 1,
						starts: 1,
						carried: row.carried,
						requestsCarrying: 1,
						notice: { transcript: 1, saved: 1 },
						exit: { transcript: 1, saved: 1 },
						queued: false,
					});
					expect(await exit).toBe("delivered");
				},
			);
		});
	});
});
