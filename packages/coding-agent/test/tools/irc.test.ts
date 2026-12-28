import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus, type IrcBusApi } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { type IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionSecrets } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AsyncNotifyEntry } from "@oh-my-pi/pi-coding-agent/session/async-notify";
import { IrcBridge, type IrcBridgeHost } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { ASYNC_NOTIFY_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { attachIrcWakeTurnMonitor } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { registerComputerController } from "@oh-my-pi/pi-coding-agent/tools/computer/supervisor";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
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

function createRealSession(
	overrides: Record<string, unknown> = {},
	sessionManager = SessionManager.inMemory("/tmp"),
): {
	session: AgentSession;
	sessionManager: SessionManager;
} {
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

		/**
		 * Closes the idle delivery window at once, so a wake delivered while a transition is parked closes its window
		 * inside it. `histories` gets the history each turn starts from, as the `markers` it holds; `prompt` is the stubbed
		 * model call.
		 */
		function recordWakeTurns(session: AgentSession, markers: readonly string[]) {
			const wait = scheduler.wait.bind(scheduler);
			vi.spyOn(scheduler, "wait").mockImplementation((_delay, options) => wait(0, options));
			const histories: string[][] = [];
			const prompt = vi.spyOn(session.agent, "prompt").mockImplementation(async () => {
				histories.push(
					session.agent.state.messages.flatMap(message => {
						const serialized = JSON.stringify(message);
						return markers.find(marker => serialized.includes(marker)) ?? [];
					}),
				);
			});
			return { histories, prompt };
		}

		/**
		 * Parks the next secrets load until `release()` or `fail(error)`. Tree navigation, switch and new session each
		 * await it after they moved the session and before they finish.
		 */
		function gateSecretsLoad() {
			const parked = Promise.withResolvers<void>();
			const proceed = Promise.withResolvers<void>();
			const load = SessionSecrets.prototype.load;
			vi.spyOn(SessionSecrets.prototype, "load").mockImplementationOnce(async function (
				this: SessionSecrets,
				...args
			) {
				parked.resolve();
				await proceed.promise;
				return load.apply(this, args);
			});
			return {
				parked: parked.promise,
				release: () => proceed.resolve(),
				fail: (error: Error) => proceed.reject(error),
			};
		}

		/** Waits out the delivery window and the wake it starts. */
		async function settleWake(session: AgentSession): Promise<void> {
			await session.waitForIdle();
			await session.waitForStreamEnd();
		}

		/**
		 * Waits out the wake a transition's end raises, then any window that wake's own end opens, where a second wake
		 * would start.
		 */
		async function settleAfterTransition(session: AgentSession): Promise<void> {
			await settleWake(session);
			await settleWake(session);
		}

		/**
		 * Delivers a peer's message while a transition is parked and waits out its delivery window. `window` tells
		 * whether the transition was running when the message arrived and still running once its window closed.
		 */
		async function deliverDuringTransition(session: AgentSession, histories: string[][], id: string) {
			const deliveredDuring = session.isSessionTransitioning;
			const outcome = await session.deliverIrcMessage(inbound(id, "status?"));
			await settleWake(session);
			return {
				window: { deliveredDuring, closedDuring: session.isSessionTransitioning },
				outcome,
				startedDuring: histories.length,
			};
		}

		const KEPT = "Request on the branch the navigation selects";
		const KEPT_REPLY = "Answer on the branch the navigation selects";
		const LEFT = "Request on the branch the navigation leaves";
		const LEFT_REPLY = "Answer on the branch the navigation leaves";

		/**
		 * A session on the branch KEPT, its reply, LEFT, its reply. `navigate()` starts a tree navigation to KEPT's reply
		 * and resolves once it parks after it moved the leaf and before it rebuilds the transcript.
		 */
		function sessionAboutToNavigate() {
			const { session, sessionManager } = createRealSession();
			sessions.push(session);
			sessionManager.appendMessage({ role: "user", content: KEPT, timestamp: Date.now() });
			const target = sessionManager.appendMessage(createAssistantMessage(KEPT_REPLY));
			sessionManager.appendMessage({ role: "user", content: LEFT, timestamp: Date.now() });
			const left = sessionManager.appendMessage(createAssistantMessage(LEFT_REPLY));
			session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
			const { histories, prompt } = recordWakeTurns(session, [KEPT, KEPT_REPLY, LEFT, LEFT_REPLY]);
			const navigate = async () => {
				const gate = gateSecretsLoad();
				const navigating = session.navigateTree(target, {});
				await gate.parked;
				return { navigating, release: gate.release };
			};
			return { session, histories, prompt, navigate, left };
		}

		/**
		 * Where a peer record landed once navigations ended: `finalBranch` is the live transcript as markers, "record" for
		 * the record; `recordsOnBranch` and `recordsSaved` count the record on the saved branch and in the whole file.
		 */
		function landedRecords(session: AgentSession) {
			const isIrcEntry = (entry: { type: string; customType?: string }) =>
				entry.type === "custom_message" && entry.customType === "irc:incoming";
			return {
				finalBranch: session.agent.state.messages.flatMap(message => {
					const serialized = JSON.stringify(message);
					if (message.role === "custom" && message.customType === "irc:incoming") return ["record"];
					return [KEPT, KEPT_REPLY, LEFT, LEFT_REPLY].find(marker => serialized.includes(marker)) ?? [];
				}),
				recordsOnBranch: session.sessionManager.getBranch().filter(isIrcEntry).length,
				recordsSaved: session.sessionManager.getEntries().filter(isIrcEntry).length,
			};
		}

		// Failure mode: a peer's message reaches a session while a tree navigation awaits, after the leaf moved and before
		// the transcript is rebuilt: its wake turn starts from the transcript the navigation leaves, so the model answers
		// over history the person navigated away from.
		it("starts a wake from the branch a tree navigation selected, not from the branch it left", async () => {
			const { session, histories, navigate } = sessionAboutToNavigate();
			const { navigating, release } = await navigate();

			const delivered = await deliverDuringTransition(session, histories, "msg-mid-navigation");
			release();
			await navigating;
			await settleAfterTransition(session);

			expect({ ...delivered, histories }).toEqual({
				window: { deliveredDuring: true, closedDuring: true },
				outcome: "woken",
				startedDuring: 0,
				histories: [[KEPT, KEPT_REPLY]],
			});
		});

		// Failure mode: a wake waits for a yield-contract change after its delivery window closed, a tree navigation starts
		// meanwhile, and once the change settles the wake starts from the transcript the navigation leaves.
		it("holds a wake that waited for a yield-contract change until a tree navigation started meanwhile ends", async () => {
			const { session, histories, navigate } = sessionAboutToNavigate();
			const refresh = vi.spyOn(session, "proposeHeadRefresh").mockResolvedValue(undefined);
			await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			const refreshing = Promise.withResolvers<void>();
			refresh.mockImplementationOnce(() => refreshing.promise);
			const clearing = session.setWorkPoolYieldItems([]);
			const outcome = await session.deliverIrcMessage(inbound("msg-behind-contract", "status?"));
			// The delivery window closes; its wake waits for the contract change.
			await session.waitForIdle();
			const wakeWaiting = session.isStreaming && !session.isSessionTransitioning;
			const { navigating, release } = await navigate();

			refreshing.resolve();
			await clearing;
			await settleWake(session);
			const settledDuring = session.isSessionTransitioning;
			const startedDuring = histories.length;
			release();
			await navigating;
			await settleAfterTransition(session);

			expect({ outcome, wakeWaiting, settledDuring, startedDuring, histories }).toEqual({
				outcome: "woken",
				wakeWaiting: true,
				settledDuring: true,
				startedDuring: 0,
				histories: [[KEPT, KEPT_REPLY]],
			});
		});

		// Failure mode: a wake held while a transition is parked raises itself again every delivery window until the
		// transition ends, and each time takes and ends a turn of the session, which among other things lets a computer
		// session's display sleep.
		it("raises a wake held by a parked tree navigation no more, and ends no turn, until the navigation ends", async () => {
			const { session, histories, navigate } = sessionAboutToNavigate();
			const turnsEnded: number[] = [];
			const unregister = registerComputerController(session.getEvalKernelOwnerId(), {
				run: () => Promise.reject(new Error("not used")),
				capabilities: async () => undefined,
				releaseDisplay: turn => turnsEnded.push(turn),
				reset: async () => {},
				close: async () => {},
			});
			try {
				const queued = vi.spyOn(IrcBridge.prototype, "queueIdleWake");
				const { navigating, release } = await navigate();
				await deliverDuringTransition(session, histories, "msg-parked");
				const windowClosed = { queued: queued.mock.calls.length, turnsEnded: [...turnsEnded] };
				await settleWake(session);
				const later = { queued: queued.mock.calls.length, turnsEnded: [...turnsEnded] };
				release();
				await navigating;
				await settleAfterTransition(session);

				expect({ windowClosed, later, turnsEnded, histories }).toEqual({
					// Queued once as it was delivered and once as its window closed inside the navigation.
					windowClosed: { queued: 2, turnsEnded: [] },
					later: { queued: 2, turnsEnded: [] },
					turnsEnded: [1],
					histories: [[KEPT, KEPT_REPLY]],
				});
			} finally {
				unregister();
			}
		});

		// Failure mode: a background notice that a transition holds rides a wake that starts inside the transition, on the
		// transcript it leaves; or, once it ends, the notice and the wake start a turn each where one was to take both.
		it("starts one turn for a wake and a background notice both held by a tree navigation, once it ends", async () => {
			const { session, histories, prompt, navigate } = sessionAboutToNavigate();
			const { navigating, release } = await navigate();
			session.yieldQueue.enqueue<AsyncNotifyEntry>(ASYNC_NOTIFY_MESSAGE_TYPE, {
				id: "bg-held",
				type: "bash",
				command: "make watch",
				pattern: "error",
				running: () => true,
				lines: ["error: build failed"],
				omitted: 0,
				stopped: false,
			});

			const delivered = await deliverDuringTransition(session, histories, "msg-with-notice");
			release();
			await navigating;
			await settleAfterTransition(session);

			expect({ ...delivered, histories }).toEqual({
				window: { deliveredDuring: true, closedDuring: true },
				outcome: "woken",
				startedDuring: 0,
				histories: [[KEPT, KEPT_REPLY]],
			});
			expect(prompt.mock.calls.map(([input]) => input)).toMatchObject([
				[
					{ customType: "irc:incoming", details: { id: "msg-with-notice" } },
					{ customType: ASYNC_NOTIFY_MESSAGE_TYPE },
				],
			]);
		});

		const SOURCE = "Request in the session the switch leaves";
		const SOURCE_REPLY = "Answer in the session the switch leaves";
		const TARGET = "Request in the session the switch opens";

		/** How a switch ends, what `switchSession` settles to, and the histories the held wake's turns start from. */
		interface SwitchEnd {
			end: "fails" | "commits";
			switched: boolean | string;
			histories: string[][];
		}

		/**
		 * A saved session holding SOURCE and its reply, and a saved target session holding TARGET, recorded in another
		 * directory when `otherCwd`. `cleanup()` disposes the session and removes both.
		 */
		async function sessionAboutToSwitch(options: { otherCwd?: boolean } = {}) {
			const tempDir = TempDir.createSync("pi-irc-switch-");
			const sessionDir = path.join(tempDir.path(), "sessions");
			const targetCwd = options.otherCwd ? path.join(tempDir.path(), "elsewhere") : tempDir.path();
			await fs.mkdir(targetCwd, { recursive: true });
			const target = SessionManager.create(targetCwd, sessionDir);
			target.appendMessage({ role: "user", content: TARGET, timestamp: Date.now() });
			await target.ensureOnDisk();
			const targetFile = target.getSessionFile();
			await target.close();
			if (!targetFile) throw new Error("Expected the target session file");
			const { session, sessionManager } = createRealSession({}, SessionManager.create(tempDir.path(), sessionDir));
			sessionManager.appendMessage({ role: "user", content: SOURCE, timestamp: Date.now() });
			sessionManager.appendMessage(createAssistantMessage(SOURCE_REPLY));
			session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
			const { histories } = recordWakeTurns(session, [SOURCE, SOURCE_REPLY, TARGET]);
			const cleanup = async () => {
				await session.dispose();
				tempDir.removeSync();
			};
			return { session, histories, targetFile, cleanup };
		}

		// Failure mode: a peer's message reaches a session while a switch to another session awaits, and the switch then
		// fails: its wake starts while the switch has the session disconnected, where no reply is saved and the rollback
		// drops the turn, instead of once the session is back on its own conversation.
		it("starts a wake held during a switch that fails once, on the session the switch returns to", async () => {
			const { session, histories, targetFile, cleanup } = await sessionAboutToSwitch();
			try {
				const gate = gateSecretsLoad();
				const switching = session.switchSession(targetFile);
				await gate.parked;

				const delivered = await deliverDuringTransition(session, histories, "msg-mid-switch");
				gate.fail(new Error("target secrets unavailable"));
				await expect(switching).rejects.toThrow("target secrets unavailable");
				await settleAfterTransition(session);

				expect({ ...delivered, histories }).toEqual({
					window: { deliveredDuring: true, closedDuring: true },
					outcome: "woken",
					startedDuring: 0,
					histories: [[SOURCE, SOURCE_REPLY]],
				});
			} finally {
				await cleanup();
			}
		});

		// Failure mode: as above, for a switch cancelled when the person declines to move to the target's directory.
		it("starts a wake held during a cancelled switch once, on the session the switch returns to", async () => {
			const { session, histories, targetFile, cleanup } = await sessionAboutToSwitch({ otherCwd: true });
			try {
				const asked = Promise.withResolvers<void>();
				const answer = Promise.withResolvers<boolean>();
				const switching = session.switchSession(targetFile, {
					onCwdChange: () => {
						asked.resolve();
						return answer.promise;
					},
				});
				await asked.promise;

				const delivered = await deliverDuringTransition(session, histories, "msg-mid-switch");
				answer.resolve(false);
				const switched = await switching;
				await settleAfterTransition(session);

				expect({ ...delivered, switched, histories }).toEqual({
					window: { deliveredDuring: true, closedDuring: true },
					outcome: "woken",
					startedDuring: 0,
					switched: false,
					histories: [[SOURCE, SOURCE_REPLY]],
				});
			} finally {
				await cleanup();
			}
		});

		// Failure mode: a peer's message for the conversation being left reaches a session while a new session is being
		// created: it must be dropped with the rest of the old conversation's queued IRC, not start a turn in the new one.
		it("drops a wake held while a new session is created", async () => {
			const OLD = "Request in the conversation a new session leaves";
			const { session, sessionManager } = createRealSession();
			sessions.push(session);
			sessionManager.appendMessage({ role: "user", content: OLD, timestamp: Date.now() });
			session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
			const { histories } = recordWakeTurns(session, [OLD]);
			const gate = gateSecretsLoad();
			const creating = session.newSession();
			await gate.parked;

			const delivered = await deliverDuringTransition(session, histories, "msg-mid-new");
			gate.release();
			const created = await creating;
			await settleAfterTransition(session);

			expect({ ...delivered, created, histories, pending: session.ircWakesPending }).toEqual({
				window: { deliveredDuring: true, closedDuring: true },
				outcome: "woken",
				startedDuring: 0,
				created: true,
				histories: [],
				pending: false,
			});
		});

		// Failure mode: a wake held before a switch clears the IRC queues is lost when the switch fails, because the
		// rollback does not restore it with the rest of the cleared IRC; or it outlives a switch that commits, and starts a
		// turn on a conversation it was not sent to.
		it.each<SwitchEnd>([
			{ end: "fails", switched: "target secrets unavailable", histories: [[SOURCE, SOURCE_REPLY]] },
			{ end: "commits", switched: true, histories: [] },
		])("keeps a wake held before a switch clears the IRC queues only if the switch rolls back ($end)", async row => {
			const { session, histories, targetFile, cleanup } = await sessionAboutToSwitch();
			try {
				const reconciling = Promise.withResolvers<void>();
				const proceed = Promise.withResolvers<void>();
				session.setSessionBeforeSwitchReconciler(async () => {
					reconciling.resolve();
					await proceed.promise;
				});
				const gate = gateSecretsLoad();
				const switching = session.switchSession(targetFile).then(
					switched => switched,
					(error: Error) => error.message,
				);
				await reconciling.promise;

				const delivered = await deliverDuringTransition(session, histories, "msg-before-clear");
				proceed.resolve();
				await gate.parked;
				if (row.end === "fails") gate.fail(new Error("target secrets unavailable"));
				else gate.release();
				const switched = await switching;
				await settleAfterTransition(session);

				expect({ ...delivered, switched, histories, pending: session.ircWakesPending }).toEqual({
					window: { deliveredDuring: true, closedDuring: true },
					outcome: "woken",
					startedDuring: 0,
					switched: row.switched,
					histories: row.histories,
					pending: false,
				});
			} finally {
				await cleanup();
			}
		});

		// Failure mode: a wake still waiting for a yield-contract change when a switch clears the IRC queues escapes the
		// clear, and a switch that commits then starts a turn on the target session with the message sent to the one it left.
		it.each<SwitchEnd>([
			{ end: "commits", switched: true, histories: [] },
			{ end: "fails", switched: "target secrets unavailable", histories: [[SOURCE, SOURCE_REPLY]] },
		])(
			"keeps a wake that waited for a yield-contract change across a switch's IRC clear only if the switch rolls back ($end)",
			async row => {
				const { session, histories, targetFile, cleanup } = await sessionAboutToSwitch();
				try {
					const refresh = vi.spyOn(session, "proposeHeadRefresh").mockResolvedValue(undefined);
					await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
					const refreshing = Promise.withResolvers<void>();
					refresh.mockImplementationOnce(() => refreshing.promise);
					const clearing = session.setWorkPoolYieldItems([]);
					const outcome = await session.deliverIrcMessage(inbound("msg-behind-contract", "status?"));
					// The delivery window closes; its wake waits for the contract change.
					await session.waitForIdle();
					const wakeWaiting = session.isStreaming && !session.isSessionTransitioning;
					const gate = gateSecretsLoad();
					const switching = session.switchSession(targetFile).then(
						switched => switched,
						(error: Error) => error.message,
					);
					await gate.parked;

					refreshing.resolve();
					await clearing;
					await settleWake(session);
					const settledDuring = session.isSessionTransitioning;
					const startedDuring = histories.length;
					if (row.end === "fails") gate.fail(new Error("target secrets unavailable"));
					else gate.release();
					const switched = await switching;
					await settleAfterTransition(session);

					expect({
						outcome,
						wakeWaiting,
						settledDuring,
						startedDuring,
						switched,
						histories,
						pending: session.ircWakesPending,
					}).toEqual({
						outcome: "woken",
						wakeWaiting: true,
						settledDuring: true,
						startedDuring: 0,
						switched: row.switched,
						histories: row.histories,
						pending: false,
					});
				} finally {
					await cleanup();
				}
			},
		);

		// Failure mode: a session that a transition leaves in plan mode answers a held peer message with a turn of its own,
		// where plan mode records the message in the conversation and leaves the next turn to the user.
		it("records a wake held by a tree navigation without a turn when the session lands in plan mode", async () => {
			const { session, histories, navigate } = sessionAboutToNavigate();
			const { navigating, release } = await navigate();
			const delivered = await deliverDuringTransition(session, histories, "msg-into-plan-mode");
			session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
			release();
			await navigating;
			await settleAfterTransition(session);

			expect({
				...delivered,
				histories,
				transcript: session.agent.state.messages.filter(
					message => message.role === "custom" && message.customType === "irc:incoming",
				).length,
				saved: session.sessionManager
					.getEntries()
					.filter(entry => entry.type === "custom_message" && entry.customType === "irc:incoming").length,
			}).toEqual({
				window: { deliveredDuring: true, closedDuring: true },
				outcome: "woken",
				startedDuring: 0,
				histories: [],
				transcript: 1,
				saved: 1,
			});
		});

		// Failure mode: a wake-state listener that throws while a transition's end raises a held wake turns the finished
		// transition into a failed one.
		it("finishes a tree navigation whose end raises a held wake when a wake-state listener throws", async () => {
			const { session, histories, navigate } = sessionAboutToNavigate();
			const { navigating, release } = await navigate();
			const delivered = await deliverDuringTransition(session, histories, "msg-throwing-listener");
			const unsubscribe = session.subscribeWakeState(() => {
				throw new Error("wake-state listener failed");
			});
			release();
			const navigated = await navigating.then(
				() => "finished",
				(error: Error) => error.message,
			);
			unsubscribe();
			await settleAfterTransition(session);

			expect({ ...delivered, navigated, histories }).toEqual({
				window: { deliveredDuring: true, closedDuring: true },
				outcome: "woken",
				startedDuring: 0,
				navigated: "finished",
				histories: [[KEPT, KEPT_REPLY]],
			});
		});

		// Failure mode: a peer's message held while a driven run holds wakes and a switch has the agent disconnected is
		// parked for the run, the hold is released while still disconnected, and nothing raises it once the switch ends.
		it("starts a peer's wake once after a switch that fails, when a driven run's wake hold ends during it", async () => {
			const { session, histories, targetFile, cleanup } = await sessionAboutToSwitch();
			try {
				registry.register({ id: "0-Me", displayName: "task", kind: "sub", parentId: "Main", session });
				const releaseHold = session.holdIrcWakes();
				const gate = gateSecretsLoad();
				const switching = session.switchSession(targetFile).then(
					switched => switched,
					(error: Error) => error.message,
				);
				await gate.parked;

				const delivered = await deliverDuringTransition(session, histories, "msg-under-wake-hold");
				releaseHold();
				gate.fail(new Error("target secrets unavailable"));
				const switched = await switching;
				await settleAfterTransition(session);

				expect({ ...delivered, switched, histories, pending: session.ircWakesPending }).toEqual({
					window: { deliveredDuring: true, closedDuring: true },
					outcome: "woken",
					startedDuring: 0,
					switched: "target secrets unavailable",
					histories: [[SOURCE, SOURCE_REPLY]],
					pending: false,
				});
			} finally {
				await cleanup();
			}
		});

		// Failure mode: a wake-state listener that throws while a rolled-back switch raises the records a wake kept across
		// the switch's clear leaves an unhandled rejection behind, which bun test reports as this row's failure.
		it("raises a wake kept across a rolled-back switch's clear without an unhandled rejection when a listener throws", async () => {
			const { session, histories, targetFile, cleanup } = await sessionAboutToSwitch();
			try {
				const refresh = vi.spyOn(session, "proposeHeadRefresh").mockResolvedValue(undefined);
				await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
				const refreshing = Promise.withResolvers<void>();
				refresh.mockImplementationOnce(() => refreshing.promise);
				const clearing = session.setWorkPoolYieldItems([]);
				await session.deliverIrcMessage(inbound("msg-behind-contract", "status?"));
				await session.waitForIdle();
				const gate = gateSecretsLoad();
				const switching = session.switchSession(targetFile).then(
					switched => switched,
					(error: Error) => error.message,
				);
				await gate.parked;
				refreshing.resolve();
				await clearing;
				await settleWake(session);

				const unsubscribe = session.subscribeWakeState(() => {
					throw new Error("wake-state listener failed");
				});
				gate.fail(new Error("target secrets unavailable"));
				const switched = await switching;
				unsubscribe();
				await settleAfterTransition(session);

				expect({ switched, histories }).toEqual({
					switched: "target secrets unavailable",
					histories: [[SOURCE, SOURCE_REPLY]],
				});
			} finally {
				await cleanup();
			}
		});

		// Failure mode: a session that a transition leaves in plan mode records a held peer message while a run streams,
		// and the record's message_start replaces the live stream message.
		it("leaves a held wake to the running turn when a tree navigation ends in plan mode mid-run", async () => {
			const { session, histories, navigate } = sessionAboutToNavigate();
			const { navigating, release } = await navigate();
			const delivered = await deliverDuringTransition(session, histories, "msg-into-running-plan");
			session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
			Object.defineProperty(session, "isStreaming", { value: true, configurable: true });
			try {
				release();
				await navigating;
				// The held wake is decided when its delivery window closes, which this waits out.
				await session.waitForIdle();
			} finally {
				Reflect.deleteProperty(session, "isStreaming");
			}
			await settleAfterTransition(session);

			expect({
				...delivered,
				histories,
				transcript: session.agent.state.messages.filter(
					message => message.role === "custom" && message.customType === "irc:incoming",
				).length,
				asides: await session.agent.hasQueuedAsides?.(),
			}).toEqual({
				window: { deliveredDuring: true, closedDuring: true },
				outcome: "woken",
				startedDuring: 0,
				histories: [],
				transcript: 0,
				asides: true,
			});
		});

		// Failure mode: a session disposed while a switch is parked restores, when the switch rolls back, a wake held before
		// the switch cleared its IRC queues, and the transition's end starts a turn for it after teardown.
		it("starts no turn after disposal for a wake that a rolled-back switch restores", async () => {
			const { session, histories, targetFile, cleanup } = await sessionAboutToSwitch({ otherCwd: true });
			try {
				const reconciling = Promise.withResolvers<void>();
				const proceed = Promise.withResolvers<void>();
				session.setSessionBeforeSwitchReconciler(async () => {
					reconciling.resolve();
					await proceed.promise;
				});
				const asked = Promise.withResolvers<void>();
				const answer = Promise.withResolvers<boolean>();
				const switching = session.switchSession(targetFile, {
					onCwdChange: () => {
						asked.resolve();
						return answer.promise;
					},
				});
				await reconciling.promise;

				const delivered = await deliverDuringTransition(session, histories, "msg-before-disposal");
				proceed.resolve();
				await asked.promise;
				session.beginDispose();
				answer.resolve(false);
				const switched = await switching;
				await settleAfterTransition(session);

				expect({ ...delivered, switched, histories }).toEqual({
					window: { deliveredDuring: true, closedDuring: true },
					outcome: "woken",
					startedDuring: 0,
					switched: false,
					histories: [],
				});
			} finally {
				await cleanup();
			}
		});

		// Failure mode: a session disposed while a wake waits across a switch's IRC clear, and the switch then rolls back:
		// the rollback raise starts a turn for the kept records after teardown.
		it("starts no turn after disposal for a wake kept across a rolled-back switch's IRC clear", async () => {
			const { session, histories, targetFile, cleanup } = await sessionAboutToSwitch();
			try {
				const refresh = vi.spyOn(session, "proposeHeadRefresh").mockResolvedValue(undefined);
				await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
				const refreshing = Promise.withResolvers<void>();
				refresh.mockImplementationOnce(() => refreshing.promise);
				const clearing = session.setWorkPoolYieldItems([]);
				const outcome = await session.deliverIrcMessage(inbound("msg-behind-contract", "status?"));
				// The delivery window closes; its wake waits for the contract change.
				await session.waitForIdle();
				const gate = gateSecretsLoad();
				const switching = session.switchSession(targetFile).then(
					switched => switched,
					(error: Error) => error.message,
				);
				await gate.parked;
				refreshing.resolve();
				await clearing;
				await settleWake(session);
				const settledDuring = session.isSessionTransitioning;

				session.beginDispose();
				gate.fail(new Error("target secrets unavailable"));
				const switched = await switching;
				await settleAfterTransition(session);

				expect({ outcome, settledDuring, switched, histories }).toEqual({
					outcome: "woken",
					settledDuring: true,
					switched: "target secrets unavailable",
					histories: [],
				});
			} finally {
				await cleanup();
			}
		});

		// Failure mode: a session disposed while a wake waits for a yield-contract change, with no transition running,
		// starts that wake's turn after teardown once the change settles.
		it("starts no turn after disposal for a wake that waited for a yield-contract change", async () => {
			const { session } = createRealSession();
			sessions.push(session);
			const { prompt } = recordWakeTurns(session, []);
			const refresh = vi.spyOn(session, "proposeHeadRefresh").mockResolvedValue(undefined);
			await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			const refreshing = Promise.withResolvers<void>();
			refresh.mockImplementationOnce(() => refreshing.promise);
			const clearing = session.setWorkPoolYieldItems([]);
			const outcome = await session.deliverIrcMessage(inbound("msg-behind-contract", "status?"));
			// The delivery window closes; its wake waits for the contract change.
			await session.waitForIdle();
			const wakeWaiting = session.isStreaming && !session.isSessionTransitioning;

			session.beginDispose();
			refreshing.resolve();
			await clearing;
			await settleWake(session);

			expect({ outcome, wakeWaiting, prompts: prompt.mock.calls.length }).toEqual({
				outcome: "woken",
				wakeWaiting: true,
				prompts: 0,
			});
		});

		// Failure mode: with a second tree navigation queued behind the first, a session in plan mode records the held peer
		// message when the first one ends, on the branch the second one then leaves.
		it("records a held wake once, on the final branch, when tree navigations queue up in plan mode", async () => {
			const { session, histories, navigate, left } = sessionAboutToNavigate();
			const { navigating, release } = await navigate();
			const delivered = await deliverDuringTransition(session, histories, "msg-across-navigations");
			session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
			const navigatingBack = session.navigateTree(left, {});
			release();
			await navigating;
			await navigatingBack;
			await settleAfterTransition(session);

			expect({ ...delivered, histories, ...landedRecords(session) }).toEqual({
				window: { deliveredDuring: true, closedDuring: true },
				outcome: "woken",
				startedDuring: 0,
				histories: [],
				finalBranch: [KEPT, KEPT_REPLY, LEFT, LEFT_REPLY, "record"],
				recordsOnBranch: 1,
				recordsSaved: 1,
			});
		});

		// Failure mode: a wake waits for a yield-contract change, a tree navigation parks meanwhile, plan mode is turned on,
		// and the change settles first: the transition holds the records, but the wake's end resumes them and records them
		// at once, on the transcript the navigation then replaces, or, with a second navigation queued, on the branch that
		// one leaves.
		it.each<{ navigations: string; queued: boolean }>([
			{ navigations: "a tree navigation", queued: false },
			{ navigations: "two queued tree navigations", queued: true },
		])(
			"records a wake that waited for a yield-contract change once, on the final branch, after $navigations in plan mode",
			async ({ queued }) => {
				const { session, histories, navigate, left } = sessionAboutToNavigate();
				const refresh = vi.spyOn(session, "proposeHeadRefresh").mockResolvedValue(undefined);
				await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
				const refreshing = Promise.withResolvers<void>();
				refresh.mockImplementationOnce(() => refreshing.promise);
				const clearing = session.setWorkPoolYieldItems([]);
				const outcome = await session.deliverIrcMessage(inbound("msg-behind-contract", "status?"));
				// The delivery window closes; its wake waits for the contract change.
				await session.waitForIdle();
				const wakeWaiting = session.isStreaming && !session.isSessionTransitioning;
				const { navigating, release } = await navigate();
				session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
				const navigatingBack = queued ? session.navigateTree(left, {}) : undefined;

				refreshing.resolve();
				await clearing;
				await settleWake(session);
				const settledDuring = session.isSessionTransitioning;
				release();
				await navigating;
				await navigatingBack;
				await settleAfterTransition(session);

				expect({ outcome, wakeWaiting, settledDuring, histories, ...landedRecords(session) }).toEqual({
					outcome: "woken",
					wakeWaiting: true,
					settledDuring: true,
					histories: [],
					finalBranch: queued ? [KEPT, KEPT_REPLY, LEFT, LEFT_REPLY, "record"] : [KEPT, KEPT_REPLY, "record"],
					recordsOnBranch: 1,
					recordsSaved: 1,
				});
			},
		);

		// Failure mode: a peer's wake parked under a driven run's wake hold before a tree navigation, whose hold ends while
		// the navigation is parked, stays parked: the stranded resume waits for the navigation, and nothing resumes the
		// parked wake once the navigation ends.
		it("starts a peer's wake parked before a tree navigation once after it, when the wake hold ends during it", async () => {
			const { session, histories, navigate } = sessionAboutToNavigate();
			registry.register({ id: "0-Me", displayName: "task", kind: "sub", parentId: "Main", session });
			const releaseHold = session.holdIrcWakes();
			const outcome = await session.deliverIrcMessage(inbound("msg-parked-before", "status?"));
			await settleWake(session);
			const startedBefore = histories.length;
			const { navigating, release } = await navigate();
			releaseHold();
			await settleWake(session);
			const startedDuring = histories.length;
			release();
			await navigating;
			await settleAfterTransition(session);

			expect({ outcome, startedBefore, startedDuring, histories }).toEqual({
				outcome: "woken",
				startedBefore: 0,
				startedDuring: 0,
				histories: [[KEPT, KEPT_REPLY]],
			});
		});

		// Failure mode: a peer's wake parked under a driven run's wake hold before a switch, whose hold ends while the
		// switch has the agent disconnected, stays parked once the switch fails: the release resumes nothing while
		// disconnected, the rollback puts the parked wake back, and nothing resumes it before the next prompt or settle.
		it("starts a peer's wake parked before a switch once after the switch fails, when the wake hold ends during it", async () => {
			const { session, histories, targetFile, cleanup } = await sessionAboutToSwitch();
			try {
				registry.register({ id: "0-Me", displayName: "task", kind: "sub", parentId: "Main", session });
				const releaseHold = session.holdIrcWakes();
				const outcome = await session.deliverIrcMessage(inbound("msg-parked-before-switch", "status?"));
				await settleWake(session);
				const startedBefore = histories.length;
				const gate = gateSecretsLoad();
				const switching = session.switchSession(targetFile).then(
					switched => switched,
					(error: Error) => error.message,
				);
				await gate.parked;
				const releasedDuring = session.isSessionTransitioning;
				releaseHold();
				await settleWake(session);
				const startedDuring = histories.length;
				gate.fail(new Error("target secrets unavailable"));
				const switched = await switching;
				await settleAfterTransition(session);

				expect({
					outcome,
					startedBefore,
					releasedDuring,
					startedDuring,
					switched,
					histories,
					pending: session.ircWakesPending,
				}).toEqual({
					outcome: "woken",
					startedBefore: 0,
					releasedDuring: true,
					startedDuring: 0,
					switched: "target secrets unavailable",
					histories: [[SOURCE, SOURCE_REPLY]],
					pending: false,
				});
			} finally {
				await cleanup();
			}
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
