import { afterEach, beforeEach, describe, expect, it, mock as bunMock, spyOn } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { Agent, AgentBusyError, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager, type AsyncJobManagerApi } from "@oh-my-pi/pi-coding-agent/async";
import type { Context, ImageContent } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockHandler, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession, PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { IrcBridge, type IrcBridgeHost } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { TempDir, untilAborted } from "@oh-my-pi/pi-utils";

const slowCall: MockHandler = { content: [{ type: "toolCall", name: "slow", arguments: {} }] };

/** A model call that signals `started`, then streams until aborted. */
function stall(started: PromiseWithResolvers<void>, content = "working"): MockHandler {
	return () => {
		started.resolve();
		return { content: [content], delayMs: 60_000 };
	};
}

function testSettings(overrides: Readonly<Record<string, unknown>> = {}): Settings {
	const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false, ...overrides });
	settings.setModelRole("default", "openai/gpt-test");
	return settings;
}

function createSlowTool() {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const state = { abortSeen: false };
	const tool: AgentTool = {
		name: "slow",
		label: "Slow",
		description: "Blocks until released",
		parameters: type({}),
		execute: async (_id, _params, signal) => {
			started.resolve();
			signal?.addEventListener("abort", () => {
				state.abortSeen = true;
			});
			await release.promise;
			return { content: [{ type: "text", text: "SLOW_DONE" }] };
		},
	};
	return { tool, started, release, state };
}

/** Holds image normalization (every aside awaits it) until released. */
function holdNormalize() {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
		started.resolve();
		await release.promise;
		return images;
	});
	return { started, release };
}

function extAside(content: string, display = false) {
	return { customType: "ext-aside", content, display, attribution: "agent" as const };
}

function sent(mock: MockModel, index: number): string {
	return JSON.stringify(mock.calls.at(index)?.context.messages);
}

function transcriptCount(session: AgentSession, text: string): number {
	return session.agent.state.messages.filter(message => JSON.stringify(message).includes(text)).length;
}

function ircMessage(id: string, from: string, to: string, body: string): IrcMessage {
	return { id, from, to, body, ts: Date.now() };
}

function bridgeHost(overrides: Partial<IrcBridgeHost> = {}): IrcBridgeHost {
	return {
		agent: {} as Agent,
		sessionManager: {} as SessionManager,
		isDisposed: () => false,
		isStreaming: () => false,
		planModeEnabled: () => false,
		emitSessionEvent: async () => {},
		wakeForIrc: () => {},
		...overrides,
	};
}

const userAside = (text: string): AgentMessage => ({
	role: "user",
	content: [{ type: "text", text }],
	attribution: "user",
	timestamp: Date.now(),
});

const peerWake: AgentMessage = {
	role: "custom",
	customType: "irc:incoming",
	content: "peer ping",
	display: true,
	details: { id: "w1", from: "peer", message: "peer ping" },
	attribution: "agent",
	timestamp: Date.now(),
};

function llmText(message: Context["messages"][number]): string {
	if (typeof message.content === "string") return message.content;
	return message.content.map(part => (part.type === "text" ? part.text : "")).join("");
}

/** The model call delivering `text` carries it with `m1` expanded, right after the only notice announcing `m1`. */
function expectAnnouncedMention(calls: readonly { context: Context }[], text: string): void {
	expect(calls.length).toBe(2);
	const texts = calls[1]!.context.messages.map(llmText);
	const messageIndex = texts.findIndex(candidate => candidate.startsWith(`${text} <MDL id="1" agent="m1"`));
	const noticeIndexes = texts.flatMap((candidate, index) => (candidate.includes("Now available:") ? [index] : []));
	expect(messageIndex).toBeGreaterThan(-1);
	expect(noticeIndexes).toEqual([messageIndex - 1]);
	expect(texts[messageIndex - 1]).toContain("`m1`");
	expect(texts.join("\n")).not.toContain("^openai/gpt-test");
}

describe("AgentSession aside delivery", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("pi-aside-delivery-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("openai", "openai-test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		await session?.dispose();
		authStorage.close();
		tempDir.removeSync();
		AsyncJobManager.resetForTests();
		bunMock.restore();
	});

	interface SessionSetup {
		responses?: MockHandler[];
		tools?: AgentTool[];
		settings?: Settings;
		config?: Partial<AgentSessionConfig>;
	}

	/** Model calls follow `responses`, then answer "ok". */
	function createSession({ responses = [], tools = [], settings = testSettings(), config }: SessionSetup = {}) {
		const mock = createMockModel({ provider: "openai", id: "gpt-test", responses, handler: { content: ["ok"] } });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Test"], tools, messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		const created = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			...config,
		});
		session = created;
		return { session: created, mock, agent };
	}

	async function createTargetSessionFile(sessionDir: string): Promise<string> {
		const target = SessionManager.create(tempDir.path(), sessionDir);
		target.appendMessage({ role: "user", content: "target", timestamp: Date.now() });
		await target.ensureOnDisk();
		const file = target.getSessionFile();
		if (!file) throw new Error("Expected target session file");
		await target.close();
		return file;
	}

	const asideVia: Record<string, (session: AgentSession) => Promise<unknown>> = {
		sendCustomMessage: s => s.sendCustomMessage(extAside("MID_RUN_ASIDE"), { deliverAs: "aside" }),
		sendUserMessage: s => s.sendUserMessage("MID_RUN_ASIDE", { deliverAs: "aside" }),
		// prompt()'s internal isStreaming re-check (the race sendUserMessage hands it) must keep the
		// caller's aside intent instead of degrading it into a tool-aborting steer.
		"prompt({ streamingBehavior: 'aside' })": s =>
			s.prompt("MID_RUN_ASIDE", { expandPromptTemplates: false, streamingBehavior: "aside" }),
	};
	it.each(Object.keys(asideVia))(
		"an aside delivered mid-run via %s neither aborts the in-flight tool nor drains agent-core queues",
		async via => {
			const slow = createSlowTool();
			const { session, mock } = createSession({ responses: [slowCall], tools: [slow.tool] });
			const run = session.prompt("go");
			await slow.started.promise;
			await asideVia[via]!(session);

			expect(slow.state.abortSeen).toBe(false);
			expect(session.agent.hasQueuedMessages()).toBe(false);
			expect(session.agent.peekSteeringQueue()).toHaveLength(0);
			expect(session.agent.peekFollowUpQueue()).toHaveLength(0);

			slow.release.resolve();
			await run;
			await session.waitForIdle();
			expect(sent(mock, 1)).toContain("SLOW_DONE");
			expect(sent(mock, 1)).toContain("MID_RUN_ASIDE");
			expect(transcriptCount(session, "MID_RUN_ASIDE")).toBe(1);
		},
	);

	it.each([false, true])(
		"a user aside ends an owned-job wait without consuming the later job result (agent registry: %s)",
		async withRegistry => {
			const nextCall = Promise.withResolvers<void>();
			const waitStarted = Promise.withResolvers<void>();
			const job = Promise.withResolvers<string>();
			const manager: AsyncJobManagerApi = new AsyncJobManager({});
			const settings = testSettings({ "launch.enabled": false });
			const wait = new WaitTool({
				cwd: tempDir.path(),
				settings,
				asyncJobManager: manager,
				getAgentId: () => "Main",
				...(withRegistry ? { agentRegistry: AgentRegistry.global() } : {}),
			} as ToolSession);
			const { session, mock } = createSession({
				responses: [
					{ content: [{ type: "toolCall", id: "wait-1", name: "wait", arguments: {} }] },
					() => {
						nextCall.resolve();
						return { content: ["Acknowledged."] };
					},
				],
				tools: [wait as unknown as AgentTool],
				settings,
				config: { agentId: "Main", asyncJobManager: manager },
			});
			await session.setWorkPoolYieldItems([{ id: "pool#1", index: 1 }]);
			await session.deliverIrcMessage(ircMessage("parked-peer", "Peer", "Main", "deferred wake"));
			await setImmediate();
			session.subscribe(event => {
				if (event.type === "tool_execution_start" && event.toolName === "wait") waitStarted.resolve();
			});
			manager.register("bash", "pending", () => job.promise, { ownerId: "Main" });
			const run = session.prompt("go");
			try {
				await waitStarted.promise;
				await Bun.sleep(450);
				expect(mock.calls).toHaveLength(1);
				expect(manager.getRunningJobs({ ownerId: "Main" })).toHaveLength(1);
				await session.sendUserMessage("ASIDE_DURING_WAIT", { deliverAs: "aside" });
				const timer = setTimeout(() => nextCall.reject(new Error("Aside remained behind the pending wait")), 1_500);
				try {
					await nextCall.promise;
				} finally {
					clearTimeout(timer);
				}
				expect(sent(mock, 1)).toContain("ASIDE_DURING_WAIT");
				expect(sent(mock, 1)).toContain("Wait interrupted by message.");
				expect(sent(mock, 1)).not.toContain("deferred wake");
				expect(manager.getRunningJobs({ ownerId: "Main" })).toHaveLength(1);
			} finally {
				job.resolve("JOB_RESULT_AFTER_ASIDE");
				await run;
				await session.waitForRunEnd();
			}
			expect(
				session.agent.state.messages.filter(
					message => message.role === "user" && JSON.stringify(message.content).includes("ASIDE_DURING_WAIT"),
				),
			).toHaveLength(1);
			expect(sent(mock, -1)).toContain("JOB_RESULT_AFTER_ASIDE");
			expect(transcriptCount(session, "JOB_RESULT_AFTER_ASIDE")).toBe(1);
			await session.setWorkPoolYieldItems([]);
			await session.waitForIdle();
			expect(sent(mock, -1)).toContain("deferred wake");
		},
	);

	it("runs a prompt sent during an IRC wake turn as the next turn instead of failing busy", async () => {
		const wakeStarted = Promise.withResolvers<void>();
		const wakeReply = Promise.withResolvers<void>();
		const { session, mock } = createSession({
			responses: [
				async () => {
					wakeStarted.resolve();
					await wakeReply.promise;
					return { content: ["wake reply"] };
				},
				{ content: ["prompt reply"] },
			],
			config: { agentId: "Main" },
		});
		await session.deliverIrcMessage(ircMessage("wake-1", "Peer", "Main", "PING_FROM_PEER"));
		await wakeStarted.promise;
		expect(session.isStreaming).toBe(true);
		// No streaming behavior: the caller asked for a turn of its own, which the agent-started run must not refuse.
		const prompted = session.prompt("CLIENT_PROMPT");
		wakeReply.resolve();
		expect(await prompted).toBe(true);
		expect(mock.calls).toHaveLength(2);
		expect(sent(mock, 0)).toContain("PING_FROM_PEER");
		expect(sent(mock, 0)).not.toContain("CLIENT_PROMPT");
		expect(sent(mock, 1)).toContain("CLIENT_PROMPT");
	});

	it("a user aside stranded past run completion resumes as a wake turn carrying the user text", async () => {
		const started = Promise.withResolvers<void>();
		const { session, mock } = createSession({ responses: [stall(started), { content: ["peer reply"] }] });
		let observedRecords: unknown[] | undefined;
		session.setIrcWakeTurnObserver(records => {
			observedRecords = records;
			return undefined;
		});

		const run = session.prompt("go");
		await started.promise;
		await session.sendUserMessage("STRANDED_USER_ASIDE", { deliverAs: "aside" });
		// A non-user abort does not suppress auto-resume like Esc does; it skips the loop's final
		// aside poll, stranding the aside with no loop left to drain it.
		await session.abort({ reason: "internal" });
		await session.waitForIdle();
		await run.catch(() => {});

		expect(JSON.stringify(observedRecords)).toContain("STRANDED_USER_ASIDE");
		expect(
			session.agent.state.messages.some(
				message => message.role === "user" && JSON.stringify(message.content).includes("STRANDED_USER_ASIDE"),
			),
		).toBe(true);
		expect(mock.calls.length).toBe(2);
	});

	it("an idle session receiving an aside starts a turn", async () => {
		const { session, mock } = createSession();
		const startedTurn = await session.sendCustomMessage(extAside("IDLE_ASIDE_BODY"), { deliverAs: "aside" });
		await session.waitForIdle();

		expect(startedTurn).toBe(true);
		expect(mock.calls).toHaveLength(1);
		expect(sent(mock, 0)).toContain("IDLE_ASIDE_BODY");
	});

	// #21768: a kept-alive subagent's agent-initiated turn ran unobserved, so its result never reached the parent.
	it("an agent-initiated turn on an idle session is observed until it ends", async () => {
		const { session } = createSession();
		const events: string[] = [];
		session.setIrcWakeTurnObserver(records => {
			events.push(`start:${JSON.stringify(records).includes("ADVISOR_NOTE")}`);
			return async () => {
				events.push("finish");
			};
		});
		await session.sendCustomMessage(extAside("ADVISOR_NOTE"), { triggerTurn: true });
		await session.waitForIdle();
		await session.waitForTurnObservations();

		expect(events).toEqual(["start:true", "finish"]);
	});

	it("two asides sent back to back to an idle session both reach the model, in order", async () => {
		const { session, mock } = createSession();
		await Promise.all([
			session.sendCustomMessage(extAside("FIRST_ASIDE", true), { deliverAs: "aside", triggerTurn: true }),
			session.sendCustomMessage(extAside("SECOND_ASIDE", true), { deliverAs: "aside", triggerTurn: true }),
		]);
		await session.waitForIdle();

		const last = sent(mock, -1);
		expect(last).toContain("SECOND_ASIDE");
		expect(last.indexOf("FIRST_ASIDE")).toBeGreaterThan(-1);
		expect(last.indexOf("FIRST_ASIDE")).toBeLessThan(last.indexOf("SECOND_ASIDE"));
		const persisted = session.sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom_message")
			.map(entry => entry.content);
		expect(persisted).toEqual(["FIRST_ASIDE", "SECOND_ASIDE"]);
	});

	it.each([
		["newSession", (s: AgentSession, _target: string) => s.newSession()],
		["switchSession", (s: AgentSession, target: string) => s.switchSession(target)],
	] as const)("a stranded aside queued during an aborted turn does not leak across %s", async (_name, transition) => {
		const sessionDir = path.join(tempDir.path(), "sessions");
		const targetFile = await createTargetSessionFile(sessionDir);
		const started = Promise.withResolvers<void>();
		const { session, mock } = createSession({
			responses: [stall(started)],
			config: { sessionManager: SessionManager.create(tempDir.path(), sessionDir) },
		});
		const run = session.prompt("go");
		await started.promise;
		await session.sendUserMessage("LEAK_CANDIDATE_ASIDE", { deliverAs: "aside" });

		// The transition aborts the run, skipping the loop's final aside poll; uncleared, the aside
		// would flush into the new transcript at the next prompt.
		expect(await transition(session, targetFile)).toBe(true);
		await run.catch(() => {});
		await session.waitForIdle();
		expect(transcriptCount(session, "LEAK_CANDIDATE_ASIDE")).toBe(0);

		await session.prompt("ping");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(2);
		expect(sent(mock, 1)).not.toContain("LEAK_CANDIDATE_ASIDE");
	});

	it("#queueCustomMessage resumes a stranded aside instead of leaving it queued with no loop to drain it", async () => {
		// The run can settle while #queueCustomMessage awaits normalization; promptCustomMessage's
		// queueOnly path on an idle session hits the same code and must wake the aside itself.
		const { session, mock } = createSession();
		let observedRecords: unknown[] | undefined;
		session.setIrcWakeTurnObserver(records => {
			observedRecords = records;
			return undefined;
		});

		await session.promptCustomMessage(extAside("SETTLED_RACE_ASIDE"), {
			streamingBehavior: "aside",
			queueOnly: true,
		});
		await session.waitForIdle();

		expect(JSON.stringify(observedRecords)).toContain("SETTLED_RACE_ASIDE");
		expect(mock.calls).toHaveLength(1);
		expect(sent(mock, 0)).toContain("SETTLED_RACE_ASIDE");
	});

	it("sendCustomMessage(deliverAs: 'aside') folds into context instead of starting a turn after a user interrupt", async () => {
		// A user Esc that settled the run (possibly while normalization ran) must not be undone by
		// a fresh autonomous turn.
		const slow = createSlowTool();
		const { session, mock } = createSession({ responses: [slowCall], tools: [slow.tool] });
		const run = session.prompt("go");
		await slow.started.promise;
		slow.release.resolve();
		await session.abort({ reason: USER_INTERRUPT_LABEL });
		await run.catch(() => {});
		await session.waitForIdle();
		const callsBefore = mock.calls.length;

		const dispatched = await session.sendCustomMessage(extAside("SUPPRESSED_ASIDE"), { deliverAs: "aside" });

		expect(dispatched).toBe(false);
		expect(mock.calls).toHaveLength(callsBefore);
		expect(transcriptCount(session, "SUPPRESSED_ASIDE")).toBe(1);
	});

	it("an idle aside starts a turn after an interrupt delivered the queued steer, until the user stops a run again", async () => {
		const firstStarted = Promise.withResolvers<void>();
		const laterStarted = Promise.withResolvers<void>();
		const { session, mock } = createSession({
			responses: [
				stall(firstStarted),
				{ content: ["steer answered"] },
				{ content: ["aside answered"] },
				stall(laterStarted),
			],
		});
		const run = session.prompt("go");
		await firstStarted.promise;
		await session.steer("QUEUED_STEER");
		await session.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true });
		await run;
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(2);
		expect(sent(mock, 1)).toContain("QUEUED_STEER");

		await session.sendCustomMessage(extAside("WAKE_ASIDE"), { deliverAs: "aside", triggerTurn: false });
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(3);
		expect(sent(mock, 2)).toContain("WAKE_ASIDE");
		expect(transcriptCount(session, "WAKE_ASIDE")).toBe(1);

		const stopped = session.prompt("more");
		await laterStarted.promise;
		await session.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true });
		await stopped;
		await session.sendCustomMessage(extAside("STOPPED_ASIDE"), { deliverAs: "aside", triggerTurn: false });
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(4);
		expect(transcriptCount(session, "STOPPED_ASIDE")).toBe(1);
	});

	it("sendCustomMessage(deliverAs: 'aside') reports false when the agent-initiated turn never dispatches", async () => {
		// An abort racing the usage-aware preflight returns before agent.prompt; callers treating the
		// boolean as proof of dispatched work (RPC's hasAgentMessageTask gate) must see false.
		const { session, mock } = createSession();
		const dispatched = session.sendCustomMessage(extAside("PREFLIGHT_RACE_ASIDE"), { deliverAs: "aside" });
		// isStreaming flips synchronously with the preflight's abort-controller registration; abort
		// lands inside the preflight's first await.
		while (!session.isStreaming) await Promise.resolve();
		await session.abort({ reason: "internal" });

		expect(await dispatched).toBe(false);
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(0);
	});

	it("marks parent IRC but not peer IRC across idle wake and plan-mode persistence", async () => {
		const manager = SessionManager.inMemory();
		const wakeRecords: AgentMessage[] = [];
		const appended: AgentMessage[] = [];
		let planMode = false;
		const irc = new IrcBridge(
			bridgeHost({
				agent: { appendMessage: (message: AgentMessage) => appended.push(message) } as unknown as Agent,
				sessionManager: manager,
				planModeEnabled: () => planMode,
				wakeForIrc: records => wakeRecords.push(...records),
			}),
		);
		const registry = AgentRegistry.global();
		const recipient = "ParentMarkerRecipient";
		registry.register({
			id: recipient,
			displayName: "task",
			kind: "sub",
			parentId: "ParentMarkerSender",
			session: null,
		});
		try {
			await irc.deliver(ircMessage("parent-wake", "ParentMarkerSender", recipient, "parent assignment"));
			await irc.deliver(ircMessage("peer-wake", "PeerMarkerSender", recipient, "peer note"));
			expect(wakeRecords[0]).toMatchObject({
				customType: "irc:incoming",
				details: { from: "ParentMarkerSender", fromParent: true },
			});
			const peer = wakeRecords[1];
			if (peer?.role !== "custom") throw new Error("Expected peer IRC wake record");
			expect(peer).toMatchObject({ customType: "irc:incoming", details: { from: "PeerMarkerSender" } });
			expect(peer.details).not.toHaveProperty("fromParent");

			planMode = true;
			await irc.deliver(ircMessage("parent-plan", "ParentMarkerSender", recipient, "plan-mode parent assignment"));
			expect(appended).toHaveLength(1);
			expect(manager.getBranch().find(entry => entry.type === "custom_message")).toMatchObject({
				customType: "irc:incoming",
				details: { from: "ParentMarkerSender", fromParent: true },
			});
		} finally {
			registry.unregister(recipient);
		}
	});

	it("IrcBridge.restorePending merges a rolled-back snapshot ahead of records queued during the rollback", () => {
		// e.g. an IRC auto-reply appended while a rolled-back switchSession's async work ran.
		const irc = new IrcBridge(bridgeHost());
		const original = userAside("ORIGINAL");
		irc.queueAside([original]);
		const snapshot = irc.clearPending();
		expect(irc.hasPending()).toBe(false);
		const duringRollback = userAside("DURING_ROLLBACK");
		irc.queueAside([duringRollback]);

		irc.restorePending(snapshot);
		expect(irc.drainPending()).toEqual([original, duringRollback]);
	});

	it("IrcBridge boundary snapshots carry deferred wakes with the other queues", () => {
		// A parked wake surviving a session switch would wake the new transcript with the old peer message.
		const irc = new IrcBridge(bridgeHost());
		irc.queueDeferredWake([peerWake]);
		const snapshot = irc.clearPending();
		expect(irc.hasPending()).toBe(false);
		expect(irc.drainDeferredWakes()).toEqual([]);
		irc.restorePending(snapshot);
		expect(irc.drainDeferredWakes()).toEqual([peerWake]);
		expect(irc.hasPending()).toBe(false);
	});

	it("IrcBridge parks deferred wakes where turn injection cannot flush them", () => {
		// Flushing a pooled deferred wake as an ordinary aside, with no observer, would never answer the sender.
		const emitted: AgentMessage[] = [];
		const irc = new IrcBridge(
			bridgeHost({
				agent: {
					emitExternalEvent: (event: { message: AgentMessage }) => emitted.push(event.message),
				} as unknown as Agent,
			}),
		);
		const aside = userAside("NOTE");
		irc.queueDeferredWake([peerWake]);
		irc.queueAside([aside]);
		expect(irc.hasPending()).toBe(true);
		irc.flushPending();
		expect(emitted).toEqual([aside, aside]);
		expect(irc.drainPending()).toEqual([]);
		expect(irc.drainDeferredWakes()).toEqual([peerWake]);
		expect(irc.hasPending()).toBe(false);
	});

	it("drops a queued aside before a committed newSession() hook finishes", async () => {
		const started = Promise.withResolvers<void>();
		const hookReached = Promise.withResolvers<void>();
		const releaseHook = Promise.withResolvers<void>();
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("session_switch", async () => {
					hookReached.resolve();
					await releaseHook.promise;
				});
			},
			tempDir.path(),
			new EventBus(),
			runtime,
			"held-new-session-hook",
		);
		const extensionRunner = new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);
		const { session } = createSession({ responses: [stall(started)], config: { sessionManager, extensionRunner } });
		const run = session.prompt("go");
		await started.promise;

		const normalize = holdNormalize();
		let asideError: unknown;
		const aside = session.sendUserMessage("GENERATION_RACE_ASIDE", { deliverAs: "aside" }).catch(error => {
			asideError = error;
		});
		await normalize.started.promise;
		const previousId = session.sessionId;
		const created = session.newSession();
		await hookReached.promise;
		expect(session.sessionId).not.toBe(previousId);
		let ready = false;
		const waiting = session.waitForSessionTransition().then(() => {
			ready = true;
		});

		// newSession never rolls its generation back: the aside drops while the readiness hook is held.
		normalize.release.resolve();
		await setImmediate();
		expect(asideError).toBeInstanceOf(PromptDroppedError);
		expect(session.isSessionTransitioning).toBe(true);
		expect(ready).toBe(false);
		expect(transcriptCount(session, "GENERATION_RACE_ASIDE")).toBe(0);

		releaseHook.resolve();
		expect(await created).toBe(true);
		await waiting;
		await session.waitForIdle();
		expect(session.isSessionTransitioning).toBe(false);
		expect(transcriptCount(session, "GENERATION_RACE_ASIDE")).toBe(0);
		await aside;
		await run.catch(() => {});
	});

	it("routes a custom aside folded in plan mode through the event-emitting path so message_end fires", async () => {
		// The interactive extension sender relies on message_end to rebuild its transcript; plan mode
		// reaches the fold branch deterministically.
		const { session } = createSession();
		session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
		const messageEndTypes: string[] = [];
		const messageEndSeen = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "custom") {
				messageEndTypes.push(event.message.customType);
				messageEndSeen.resolve();
			}
		});

		const dispatched = await session.sendCustomMessage(extAside("PLAN_MODE_FOLD_ASIDE", true), {
			deliverAs: "aside",
		});
		await messageEndSeen.promise;

		expect(dispatched).toBe(false);
		expect(messageEndTypes).toContain("ext-aside");
		expect(transcriptCount(session, "PLAN_MODE_FOLD_ASIDE")).toBe(1);
	});

	it("validates the session generation before an idle sendCustomMessage aside dispatch", async () => {
		// Normalization outliving a concurrent newSession() must not prompt or fold the stale message.
		const { session } = createSession();
		const normalize = holdNormalize();
		const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
		const dispatched = session.sendCustomMessage(
			{
				customType: "ext-aside",
				content: [{ type: "text", text: "IDLE_GENERATION_ASIDE" }, image],
				display: true,
				attribution: "agent",
			},
			{ deliverAs: "aside" },
		);
		await normalize.started.promise;
		await session.newSession();
		normalize.release.resolve();

		expect(await dispatched).toBe(false);
		expect(transcriptCount(session, "IDLE_GENERATION_ASIDE")).toBe(0);
	});

	it("rejects a queued custom aside with throwOnDrop when newSession replaces its transcript", async () => {
		const sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions"));
		const { session } = createSession({ config: { sessionManager } });
		await session.prompt("original session");
		await session.waitForIdle();
		await sessionManager.ensureOnDisk();
		const originalFile = sessionManager.getSessionFile();
		if (!originalFile) throw new Error("Expected original session file");

		const marker = "DROPPED_CUSTOM_ASIDE";
		const normalize = holdNormalize();
		const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
		const aside = session.promptCustomMessage(
			{ ...extAside(marker, true), content: [{ type: "text", text: marker }, image] },
			{ streamingBehavior: "aside", queueOnly: true, throwOnDrop: true },
		);
		try {
			await normalize.started.promise;
			expect(await session.newSession()).toBe(true);
		} finally {
			normalize.release.resolve();
		}

		await expect(aside).rejects.toBeInstanceOf(PromptDroppedError);
		await session.waitForIdle();
		expect(await Bun.file(originalFile).text()).not.toContain(marker);
		expect(JSON.stringify(sessionManager.getEntries())).not.toContain(marker);
		expect(transcriptCount(session, marker)).toBe(0);
	});

	it("does not wake a stranded aside into an agent disconnected by an in-flight newSession()", async () => {
		// newSession() disconnects the agent before bumping the generation; an aside resolving in that
		// gap must not wake agent.prompt() on the disconnected agent.
		const started = Promise.withResolvers<void>();
		const { session, mock } = createSession({ responses: [stall(started)] });
		const run = session.prompt("go");
		await started.promise;

		const advisorsGateReached = Promise.withResolvers<void>();
		const releaseAdvisorsGate = Promise.withResolvers<void>();
		const drainAndDetach = SessionAdvisors.prototype.drainAndDetachRecorders;
		spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockImplementation(async function (
			this: SessionAdvisors,
		) {
			advisorsGateReached.resolve();
			await releaseAdvisorsGate.promise;
			return drainAndDetach.call(this);
		});
		const normalize = holdNormalize();

		const aside = session.sendUserMessage("DISCONNECTED_ASIDE", { deliverAs: "aside" });
		await normalize.started.promise;
		const created = session.newSession();
		// Disconnect/abort have run; agent.reset() and the generation bump have not.
		await advisorsGateReached.promise;
		normalize.release.resolve();
		await aside;
		// A stray wake starts agent.prompt() asynchronously.
		for (let i = 0; i < 5; i++) await Promise.resolve();
		expect(mock.calls).toHaveLength(1);

		releaseAdvisorsGate.resolve();
		expect(await created).toBe(true);
		await run.catch(() => {});
		await session.waitForIdle();
		expect(transcriptCount(session, "DISCONNECTED_ASIDE")).toBe(0);
	});

	it("preserves a normalized aside across a rolled-back switchSession()", async () => {
		// switchSession() bumps the generation, then restores it on failure; an aside normalized in
		// that window belongs to the still-live original session.
		const sessionDir = path.join(tempDir.path(), "sessions");
		const targetFile = await createTargetSessionFile(sessionDir);
		const started = Promise.withResolvers<void>();
		const { session, mock } = createSession({
			responses: [stall(started)],
			config: { sessionManager: SessionManager.create(tempDir.path(), sessionDir) },
		});
		const run = session.prompt("go");
		await started.promise;

		const normalize = holdNormalize();
		const setSessionFileReached = Promise.withResolvers<void>();
		const failSetSessionFile = Promise.withResolvers<void>();
		spyOn(SessionManager.prototype, "setSessionFile").mockImplementation(async () => {
			setSessionFileReached.resolve();
			await failSetSessionFile.promise;
			throw new Error("forced switchSession failure");
		});
		const rollbackReached = Promise.withResolvers<void>();
		const releaseRollback = Promise.withResolvers<void>();
		session.setSessionSwitchReconciler(async () => {
			rollbackReached.resolve();
			await releaseRollback.promise;
		});
		let asideSettled = false;
		const aside = session.sendUserMessage("ROLLBACK_ASIDE", { deliverAs: "aside" }).then(() => {
			asideSettled = true;
		});

		await normalize.started.promise;
		const switched = session.switchSession(targetFile);
		await setSessionFileReached.promise;
		let ready = false;
		const waiting = session.waitForSessionTransition().then(() => {
			ready = true;
		});
		normalize.release.resolve();
		await setImmediate();
		expect(asideSettled).toBe(false);

		failSetSessionFile.resolve();
		await rollbackReached.promise;
		await setImmediate();
		// The restored generation owns the aside again while readiness still awaits reconciliation.
		expect(asideSettled).toBe(true);
		expect(session.isSessionTransitioning).toBe(true);
		expect(ready).toBe(false);

		releaseRollback.resolve();
		await expect(switched).rejects.toThrow("forced switchSession failure");
		await waiting;
		await session.waitForIdle();
		expect(session.isSessionTransitioning).toBe(false);
		expect(mock.calls).toHaveLength(2);
		expect(sent(mock, 1)).toContain("ROLLBACK_ASIDE");
		await aside;
		await run.catch(() => {});
	});

	/**
	 * A "SubAgent" session whose wake turn backgrounds a job gated on `gate`; the job's continuation
	 * is the model call after the wake reply.
	 */
	function createBackgroundJobSession(before: MockHandler[]) {
		const events: string[] = [];
		const wakeCalled = Promise.withResolvers<void>();
		const observerFinished = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<string>();
		const manager = new AsyncJobManager({});
		AsyncJobManager.setInstance(manager);
		const { session, mock } = createSession({
			responses: [
				...before,
				() => {
					wakeCalled.resolve();
					return { content: ["started the rebuild"] };
				},
				() => {
					events.push("continuation-ran");
					return { content: ["rebuild finished"] };
				},
			],
			config: { agentId: "SubAgent", ownedAsyncJobManager: manager },
		});
		session.setIrcWakeTurnObserver(() => {
			events.push("observer-start");
			manager.register(
				"bash",
				"wake rebuild",
				({ signal }) => untilAborted(signal, gate.promise).then(() => "build ok"),
				{ id: "wake-job", ownerId: "SubAgent" },
			);
			return async () => {
				events.push("observer-finish");
				observerFinished.resolve();
			};
		});
		return { session, mock, events, wakeCalled, observerFinished, gate };
	}

	it("holds the wake observer across the async-result continuation so a late yield still registers (#11564)", async () => {
		const started = Promise.withResolvers<void>();
		const { session, mock, events, wakeCalled, observerFinished, gate } = createBackgroundJobSession([
			stall(started, "go turn"),
		]);
		// The agent-attributed run opens no observation; only the aside wake turn does.
		const run = session.prompt("go", { attribution: "agent" });
		await started.promise;
		await session.sendUserMessage("WAKE_BG_ASIDE", { deliverAs: "aside" });
		await session.abort({ reason: "internal" });
		await session.waitForIdle();
		await run.catch(() => {});
		await wakeCalled.promise;

		gate.resolve("BUILD GREEN");
		await observerFinished.promise;
		await session.waitForIdle();

		expect(events).toEqual(["observer-start", "continuation-ran", "observer-finish"]);
		expect(mock.calls.length).toBe(3);
		expect(sent(mock, 2)).toContain("build ok");
	});

	it("a plain idle IRC wake holds its observer through a background job's continuation (#11564)", async () => {
		const { session, mock, events, wakeCalled, observerFinished, gate } = createBackgroundJobSession([]);
		await session.deliverIrcMessage(ircMessage("m1", "peer", "SubAgent", "status?"));
		await wakeCalled.promise;

		// Must wait for the continuation without deadlocking the delivery on the in-flight bracket.
		gate.resolve("BUILD GREEN");
		await observerFinished.promise;
		await session.waitForIdle();

		expect(events).toEqual(["observer-start", "continuation-ran", "observer-finish"]);
		expect(mock.calls.length).toBe(2);
		expect(sent(mock, 1)).toContain("build ok");
	});

	it("waits for a wake turn's observer to report after the session has gone idle", async () => {
		const { session } = createSession({ config: { agentId: "SubAgent" } });
		const events: string[] = [];
		const reporting = Promise.withResolvers<void>();
		const artifactWritten = Promise.withResolvers<void>();
		session.setIrcWakeTurnObserver(() => async () => {
			reporting.resolve();
			// The task executor's observer writes the turn's artifact before it settles the agent.
			await artifactWritten.promise;
			events.push("reported");
		});

		await session.deliverIrcMessage(ircMessage("m1", "peer", "SubAgent", "status?"));
		await reporting.promise;
		await session.waitForIdle();
		events.push("idle");

		// A follow-up that lost the prompt race to this wake waits here before announcing its own turn.
		const observed = session.waitForTurnObservations().then(() => events.push("observed"));
		artifactWritten.resolve();
		await observed;
		expect(events).toEqual(["idle", "reported", "observed"]);
	});

	/** A session whose first model call blocks until `release`, with `^openai/gpt-test` taggable. */
	function createMentionSession() {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const created = createSession({
			responses: [
				async () => {
					started.resolve();
					await release.promise;
					return { content: ["done"] };
				},
			],
		});
		spyOn(modelRegistry, "getAvailable").mockReturnValue([created.mock]);
		return { ...created, started, release };
	}

	/** Runs `queue` while the first turn is busy, then returns the texts of the last model call. */
	async function queueWhileBusy(queue: (session: AgentSession) => Promise<unknown>) {
		const { session, mock, started, release } = createMentionSession();
		const run = session.prompt("go");
		try {
			await started.promise;
			await queue(session);
		} finally {
			release.resolve();
		}
		await run;
		await session.waitForIdle();
		return { session, mock, texts: mock.calls.at(-1)!.context.messages.map(llmText) };
	}

	// The TUI's `->` queue shorthand while busy, messages held during compaction, RPC
	// steer/follow_up, ACP steering, and extensions' queued sendUserMessage reach the
	// session through these; a mid-stream prompt steer must match an idle prompt (#14093).
	const queueMentionVia = {
		steer: (session: AgentSession, text: string) => session.steer(text),
		followUp: (session: AgentSession, text: string) => session.followUp(text),
		joinActiveTurn: (session: AgentSession, text: string) => session.joinActiveTurn(text),
		"prompt({ streamingBehavior: 'steer' })": (session: AgentSession, text: string) =>
			session.prompt(text, { streamingBehavior: "steer" }),
		"sendUserMessage({ deliverAs: 'steer' })": (session: AgentSession, text: string) =>
			session.sendUserMessage(text, { deliverAs: "steer" }),
		"sendUserMessage({ deliverAs: 'followUp' })": (session: AgentSession, text: string) =>
			session.sendUserMessage(text, { deliverAs: "followUp" }),
		"sendUserMessage({ deliverAs: 'aside' })": (session: AgentSession, text: string) =>
			session.sendUserMessage(text, { deliverAs: "aside" }),
	};
	it.each(Object.keys(queueMentionVia) as (keyof typeof queueMentionVia)[])(
		"a mention queued mid-run through session.%s mints its alias and rides the session-agent notice",
		async method => {
			const { mock } = await queueWhileBusy(async session => {
				await queueMentionVia[method](session, "delegate to ^openai/gpt-test");
				expect(session.getSessionAgents().map(agentDef => agentDef.name)).toContain("m1");
			});
			expectAnnouncedMention(mock.calls, "delegate to");
		},
	);

	// Plain-first separates the two into batches: the earlier batch must not announce
	// the mention still queued behind it with its own notice. Cross-queue rows deliver
	// the plain steer ahead of a mention whose notice waits in another queue.
	const mention = "delegate to ^openai/gpt-test";
	const plain = "plain other";
	it.each([
		[
			["steer", mention],
			["steer", plain],
		],
		[
			["followUp", mention],
			["followUp", plain],
		],
		[
			["steer", plain],
			["steer", mention],
		],
		[
			["followUp", plain],
			["followUp", mention],
		],
		[
			["followUp", mention],
			["steer", plain],
		],
		[
			["sendUserMessage({ deliverAs: 'aside' })", mention],
			["steer", plain],
		],
	] as const)("messages queued as %j then %j announce the mention once", async (first, second) => {
		const { texts } = await queueWhileBusy(async session => {
			for (const [method, text] of [first, second]) await queueMentionVia[method](session, text);
		});
		const notices = texts.flatMap((text, index) => (text.includes("Now available:") ? [index] : []));
		expect(notices).toEqual([texts.findIndex(text => text.startsWith('delegate to <MDL id="1" agent="m1"')) - 1]);
		expect(texts).toContain(plain);
	});

	it("a reused alias is announced on delivery when the message carrying its notice was withdrawn", async () => {
		const { texts } = await queueWhileBusy(async session => {
			await session.followUp("delegate to ^openai/gpt-test");
			// Reuses `m1`, whose notice rides on the message ahead.
			await session.followUp("again ^openai/gpt-test");
			expect(session.removeQueuedMessage("delegate to ^openai/gpt-test", "followUp")).toBe(true);
		});
		expect(texts.some(text => text.startsWith("delegate to"))).toBe(false);
		expect(texts.some(text => text.startsWith('again <MDL id="1" agent="m1"'))).toBe(true);
		const notices = texts.filter(text => text.includes("Now available:"));
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("`m1`");
	});

	it("a mention withdrawn from the queue is announced again when its alias is reused", async () => {
		const { mock } = await queueWhileBusy(async session => {
			await session.followUp("delegate to ^openai/gpt-test");
			// Alt+Up takes the message back to the editor; its notice leaves the queue with it.
			expect(session.clearQueue().followUp).toHaveLength(1);
			await session.followUp("again ^openai/gpt-test");
		});
		expectAnnouncedMention(mock.calls, "again");
	});

	it("an agent-attributed steer keeps its `^` text literal and mints no alias", async () => {
		const { session, texts } = await queueWhileBusy(session =>
			session.steer("relay ^openai/gpt-test", undefined, { attribution: "agent" }),
		);
		expect(session.getSessionAgents().map(agentDef => agentDef.name)).not.toContain("m1");
		expect(texts).toContain("relay ^openai/gpt-test");
		expect(texts.some(text => text.includes("Now available:"))).toBe(false);
	});

	it("a mention in a later item of a queued list mints its alias and rides the session-agent notice", async () => {
		const { session, mock, started, release } = createMentionSession();
		// `=>` with a numbered list on an idle session: the first item starts the turn, the rest queue as follow-ups.
		const run = session.prompt("go", { streamingBehavior: "followUp", followUps: ["delegate to ^openai/gpt-test"] });
		try {
			await started.promise;
			expect(session.getSessionAgents().map(agentDef => agentDef.name)).toContain("m1");
		} finally {
			release.resolve();
		}
		await run;
		await session.waitForIdle();
		expectAnnouncedMention(mock.calls, "delegate to");
	});

	describe("an idle turn that cannot start for want of a model", () => {
		const NOTICE = "HOST_NOTICE_BODY";
		const PING = "PEER_PING_BODY";
		const EXIT = "RECEIPTED_EXIT_UNIT";

		/** A receiptless delivery with no stale check of its own, registered and queued as a host queues MCP notifications. */
		function queueHostNotice(session: AgentSession): void {
			session.yieldQueue.register<string>("host-notice", {
				build: lines => ({
					role: "custom",
					customType: "host-notice",
					content: lines.join("\n"),
					display: false,
					attribution: "agent",
					timestamp: Date.now(),
				}),
			});
			session.yieldQueue.enqueue("host-notice", NOTICE);
		}

		/** A receipted delivery: the launch daemon client asks for a service exit again when its receipt rejects. */
		function queueServiceExit(session: AgentSession): Promise<void> {
			const owner = session.sessionManager.getSessionId();
			return session.queueLaunchCompletion({
				ev: "completed",
				completionId: "exit-1",
				owner,
				unit: {
					id: "daemon-id",
					kind: "proc",
					scope: { kind: "session", id: owner },
					key: EXIT,
					label: EXIT,
					generation: "1",
					state: "exited",
					pids: [],
					createdAt: 1,
					startedAt: 1,
					exitedAt: 2,
					exitCode: 0,
					restartCount: 0,
					outputBytes: 0,
					owner,
					leases: 0,
					policy: { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "none" },
					supervised: true,
				},
			});
		}

		const idleStarts: Record<string, (session: AgentSession) => Promise<unknown>> = {
			// The queued delivery opens the idle delivery window by itself.
			"the idle flush": async () => {},
			// The window's close wakes a turn for the message, which takes the queued delivery along.
			"a peer's IRC wake": session => session.deliverIrcMessage(ircMessage("wake-1", "Peer", "Main", PING)),
		};
		const carriedBy = (start: string): string[] => (start === "the idle flush" ? [NOTICE] : [NOTICE, PING]);

		/** Resolves with the error of the first `agent.prompt`, which still runs for real. */
		function firstStartFailure(agent: Agent): Promise<unknown> {
			const failed = Promise.withResolvers<unknown>();
			const prompt = agent.prompt.bind(agent);
			spyOn(agent, "prompt").mockImplementationOnce(async input => {
				try {
					// An agent-initiated start prompts with messages, never text.
					return await prompt(input as AgentMessage | AgentMessage[]);
				} catch (error) {
					failed.resolve(error);
					throw error;
				}
			});
			return failed.promise;
		}

		/** Indexes of the messages of model call `call` that carry `text`. */
		function carriedAt(mock: MockModel, call: number, text: string): number[] {
			return (mock.calls[call]?.context.messages ?? []).flatMap((message, index) =>
				llmText(message).includes(text) ? [index] : [],
			);
		}

		function savedCount(session: AgentSession, text: string): number {
			return session.sessionManager.getEntries().filter(entry => JSON.stringify(entry).includes(text)).length;
		}

		it.each(Object.keys(idleStarts))(
			"keeps what %s took for a turn it could not start, and the next request carries it once, before the prompt",
			async start => {
				const { session, mock, agent } = createSession({ config: { agentId: "Main" } });
				agent.setModel(undefined);
				const failed = firstStartFailure(agent);
				await idleStarts[start]!(session);
				queueHostNotice(session);
				// The start reached the agent, which refused it for want of a model before any loop ran.
				expect(String(await failed)).toContain("No model configured");
				await session.waitForIdle();
				expect(mock.calls).toHaveLength(0);
				const texts = carriedBy(start);
				// Recorded at the failure, not put back in a queue for the next prompt to take along.
				expect(
					Object.fromEntries(
						texts.map(text => [text, [transcriptCount(session, text), savedCount(session, text)]]),
					),
				).toEqual(Object.fromEntries(texts.map(text => [text, [1, 1]])));

				agent.setModel(mock);
				await session.prompt("NEXT");
				await session.waitForIdle();
				expect(mock.calls).toHaveLength(1);
				const prompted = carriedAt(mock, 0, "NEXT");
				expect(prompted).toHaveLength(1);
				expect(Object.fromEntries(texts.map(text => [text, carriedAt(mock, 0, text).length]))).toEqual(
					Object.fromEntries(texts.map(text => [text, 1])),
				);
				for (const text of texts) {
					expect(carriedAt(mock, 0, text)[0]).toBeLessThan(prompted[0]!);
					expect(savedCount(session, text)).toBe(1);
				}
			},
		);

		it.each(Object.keys(idleStarts))(
			"returns a receipted delivery %s took to its sender and never records it",
			async start => {
				const { session, mock, agent } = createSession({ config: { agentId: "Main" } });
				agent.setModel(undefined);
				await idleStarts[start]!(session);
				const receipt = queueServiceExit(session).then(
					() => "delivered",
					(error: unknown) => String(error),
				);
				expect(await receipt).toContain("No model configured");
				await session.waitForIdle();

				agent.setModel(mock);
				await session.prompt("NEXT");
				await session.waitForIdle();
				expect(mock.calls).toHaveLength(1);
				expect(carriedAt(mock, 0, EXIT)).toEqual([]);
				expect(transcriptCount(session, EXIT)).toBe(0);
				expect(savedCount(session, EXIT)).toBe(0);
			},
		);

		it.each(Object.keys(idleStarts))(
			"with a model, %s sends the same deliveries once, in a turn of their own",
			async start => {
				const answered = Promise.withResolvers<void>();
				const { session, mock } = createSession({
					responses: [
						() => {
							answered.resolve();
							return { content: ["ok"] };
						},
					],
					config: { agentId: "Main" },
				});
				await idleStarts[start]!(session);
				queueHostNotice(session);
				await answered.promise;
				await session.waitForIdle();
				expect(mock.calls).toHaveLength(1);
				for (const text of carriedBy(start)) {
					expect(carriedAt(mock, 0, text)).toHaveLength(1);
					expect(transcriptCount(session, text)).toBe(1);
					expect(savedCount(session, text)).toBe(1);
				}
			},
		);

		it("a peer's IRC wake that loses the prompt race keeps its message for a turn of its own", async () => {
			const answered = Promise.withResolvers<void>();
			const { session, mock, agent } = createSession({
				responses: [
					() => {
						answered.resolve();
						return { content: ["ok"] };
					},
				],
				config: { agentId: "Main" },
			});
			const refused = Promise.withResolvers<void>();
			spyOn(agent, "prompt").mockImplementationOnce(async () => {
				refused.resolve();
				throw new AgentBusyError();
			});
			await session.deliverIrcMessage(ircMessage("wake-1", "Peer", "Main", PING));
			await refused.promise;
			await setImmediate();
			expect(transcriptCount(session, PING)).toBe(0);
			expect(session.hasQueuedIrcFrom("Peer")).toBe(true);

			await answered.promise;
			await session.waitForIdle();
			expect(carriedAt(mock, 0, PING)).toHaveLength(1);
			expect(transcriptCount(session, PING)).toBe(1);
		});

		it("a peer's IRC wake whose prompt rejects after its turn ran records its message once", async () => {
			const { session, agent } = createSession({ config: { agentId: "Main" } });
			const failed = Promise.withResolvers<void>();
			const prompt = agent.prompt.bind(agent);
			// As when a host hook in the run's error handling throws after the turn put its prompt in context.
			spyOn(agent, "prompt").mockImplementationOnce(async input => {
				await prompt(input as AgentMessage | AgentMessage[]);
				failed.resolve();
				throw new Error("host hook failed after the turn");
			});
			await idleStarts["a peer's IRC wake"]!(session);
			queueHostNotice(session);
			await failed.promise;
			await session.waitForIdle();
			const texts = carriedBy("a peer's IRC wake");
			expect(
				Object.fromEntries(texts.map(text => [text, [transcriptCount(session, text), savedCount(session, text)]])),
			).toEqual(Object.fromEntries(texts.map(text => [text, [1, 1]])));
		});

		it.each(Object.keys(idleStarts))(
			"records nothing %s took when the session is disposed before its start fails",
			async start => {
				const { session, agent } = createSession({ config: { agentId: "Main" } });
				agent.setModel(undefined);
				// Dispose releases the transcript it held, so watch the message events that subscribers and persistence act on.
				const recorded: string[] = [];
				session.subscribe(event => {
					if (event.type === "message_end") recorded.push(JSON.stringify(event.message));
				});
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const prompt = agent.prompt.bind(agent);
				spyOn(agent, "prompt").mockImplementationOnce(async input => {
					entered.resolve();
					await release.promise;
					return prompt(input as AgentMessage | AgentMessage[]);
				});
				await idleStarts[start]!(session);
				queueHostNotice(session);
				await entered.promise;
				const disposed = session.dispose();
				release.resolve();
				await disposed;
				expect(carriedBy(start).filter(text => recorded.some(message => message.includes(text)))).toEqual([]);
			},
		);
	});
});
