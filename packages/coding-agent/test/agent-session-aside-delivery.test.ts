import { afterEach, beforeEach, describe, expect, it, mock as bunMock, spyOn } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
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
		tempDir = TempDir.createSync("@pi-aside-delivery-");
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

	/**
	 * Delivers a job result while another run takes the agent during the preparation of the result's own turn, so the
	 * result goes to that run as an aside. `firstResponse` answers that run's first request, and `duringPreparation`
	 * runs in the preparation once that run has taken the agent. With `laterWake`, the preparation of each later wake
	 * awaits it instead of starting another run. Returns once the delivery's flush has ended, with the outcome of the
	 * delivery's receipt so far.
	 */
	async function deliverJobResultDuringAnotherRun(
		firstResponse: MockHandler,
		duringPreparation?: (current: AgentSession) => void,
		laterWake?: () => Promise<void>,
	) {
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const runtime = new ExtensionRuntime();
		let wakes = 0;
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("before_agent_start", async event => {
					if (event.reason !== "wake" || !session) return;
					if (wakes++ > 0 && laterWake) {
						await laterWake();
						return;
					}
					// Another run takes the agent while the result's turn is prepared, as a scheduled continue can.
					void session.agent.prompt("other work").catch(() => {});
					duringPreparation?.(session);
				});
			},
			tempDir.path(),
			new EventBus(),
			runtime,
			"run-starting-hook",
		);
		const extensionRunner = new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);
		const manager = new AsyncJobManager({});
		AsyncJobManager.setInstance(manager);
		const { session: current, mock } = createSession({
			responses: [firstResponse, { content: ["done"] }],
			config: { sessionManager, extensionRunner, agentId: "Main", ownedAsyncJobManager: manager },
		});
		const flushed = Promise.withResolvers<void>();
		const flush = current.yieldQueue.flush.bind(current.yieldQueue);
		spyOn(current.yieldQueue, "flush").mockImplementation(async (mode, signal) => {
			try {
				await flush(mode, signal);
			} finally {
				if (mode === "idle") flushed.resolve();
			}
		});
		const enqueue = spyOn(current.yieldQueue, "enqueueWithReceipt");

		manager.register("bash", "build", async () => "BUILD_RESULT_TEXT", { id: "job-1", ownerId: "Main" });
		await flushed.promise;
		const receipt = enqueue.mock.results[0]?.value as Promise<void> | undefined;
		if (!receipt) throw new Error("Expected the job result's delivery");
		let outcome: "delivered" | "discarded" | undefined;
		let discardError: Error | undefined;
		const settled = receipt.then(
			() => {
				outcome = "delivered";
			},
			(error: Error) => {
				outcome = "discarded";
				discardError = error;
			},
		);
		for (let turn = 0; turn < 50; turn++) await setImmediate();
		return { current, mock, settled, outcome: () => outcome, discardError: () => discardError };
	}

	it("keeps a job result's receipt pending while its aside waits for the running turn, and discards it when newSession clears the aside first", async () => {
		const { current, settled, outcome } = await deliverJobResultDuringAnotherRun({
			content: ["working"],
			delayMs: 60_000,
		});
		// The running turn has not written the aside yet, so its receipt still waits.
		expect(outcome()).toBeUndefined();
		expect(transcriptCount(current, "BUILD_RESULT_TEXT")).toBe(0);

		// newSession() aborts that turn before it writes the aside, and clears it with the outgoing session.
		expect(await current.newSession()).toBe(true);
		await settled;
		expect(outcome()).toBe("discarded");
	});

	it("settles a job result's receipt when the running turn writes its aside", async () => {
		const release = Promise.withResolvers<void>();
		const { current, mock, settled, outcome } = await deliverJobResultDuringAnotherRun(async () => {
			await release.promise;
			return { content: ["working"] };
		});
		expect(outcome()).toBeUndefined();

		// The turn ends its first reply, takes the aside at that boundary and sends it in its next request.
		release.resolve();
		await settled;
		await current.waitForIdle();
		expect(outcome()).toBe("delivered");
		expect(mock.calls).toHaveLength(2);
		expect(sent(mock, 0)).not.toContain("BUILD_RESULT_TEXT");
		expect(sent(mock, 1)).toContain("BUILD_RESULT_TEXT");
	});

	it("discards a job result's receipt that waits as an aside when the session is disposed during the preparation of the result's turn", async () => {
		const release = Promise.withResolvers<void>();
		let disposed: Promise<void> | undefined;
		const { settled, outcome, discardError } = await deliverJobResultDuringAnotherRun(
			// The other run streams until released, through the dispose's abort too.
			async () => {
				await release.promise;
				return { content: ["working"] };
			},
			current => {
				disposed = current.dispose();
			},
		);
		if (!disposed) throw new Error("Expected the dispose to start during the preparation");
		// The preparation ends with the session disposed, so the asides it would hand the running turn are discarded
		// there and then, with the dispose's reason, instead of waiting for the dispose's own discard of the IRC queues.
		expect({ outcome: outcome(), reason: discardError()?.message }).toEqual({
			outcome: "discarded",
			reason: "Session disposed before the records reached it",
		});

		// The dispose ends, once the other run is released, with the receipt still discarded rather than pending.
		release.resolve();
		await disposed;
		for (let turn = 0; turn < 50 && outcome() === undefined; turn++) await setImmediate();
		expect(outcome()).toBe("discarded");
		await settled;
		// Without the discard, the job manager's dispose waits up to 3 s for the delivery while its receipt is pending.
	}, 15_000);

	it("discards a job result's receipt that an IRC wake carries when the session is disposed while the wake's preparation waits on a handler", async () => {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { current, settled, outcome, discardError } = await deliverJobResultDuringAnotherRun(
			{ content: ["working"], delayMs: 60_000 },
			undefined,
			async () => {
				entered.resolve();
				await release.promise;
			},
		);
		expect(outcome()).toBeUndefined();

		// A non-user abort skips the running turn's last aside poll: the aside strands and resumes as an IRC wake,
		// whose preparation waits on the handler.
		await current.abort({ reason: "internal" });
		await entered.promise;
		// The dispose does not end that wait; the handler returns only once the dispose is done.
		await current.dispose();
		release.resolve();
		for (let turn = 0; turn < 50 && outcome() === undefined; turn++) await setImmediate();
		expect({ outcome: outcome(), reason: discardError()?.message }).toEqual({
			outcome: "discarded",
			reason: "Session disposed before the records reached it",
		});
		await settled;
		// The job manager's dispose waits up to 3 s for the delivery while its receipt is pending.
	}, 15_000);

	it("rejects an idle delivery after dispose returns while its deferred extension loader is held", async () => {
		const { session, mock } = createSession();
		const loadStarted = Promise.withResolvers<void>();
		const releaseLoad = Promise.withResolvers<void>();
		session.setDeferredExtensionLoader(async () => {
			loadStarted.resolve();
			await releaseLoad.promise;
		});
		const body = "LATE_RESULT";
		session.yieldQueue.register<string>("late-result", {
			build: ([content]) => ({
				role: "custom",
				customType: "late-result",
				content,
				display: true,
				attribution: "agent",
				timestamp: Date.now(),
			}),
		});
		const outcome = session.yieldQueue.enqueueWithReceipt("late-result", body).then(
			() => "delivered",
			(error: Error) => error.message,
		);
		await loadStarted.promise;

		// Dispose's bounded drain returns while extension loading still blocks the idle flush.
		let streaming: boolean;
		let entries: number;
		try {
			await session.dispose();
			streaming = session.agent.state.isStreaming;
			entries = session.sessionManager.getEntries().length;
		} finally {
			releaseLoad.resolve();
		}
		expect({
			outcome: await outcome,
			streaming,
			recorded: transcriptCount(session, body),
			entriesAppended: session.sessionManager.getEntries().length - entries,
			calls: mock.calls.length,
		}).toEqual({
			outcome: "Session disposed before the records reached it",
			streaming: false,
			recorded: 0,
			entriesAppended: 0,
			calls: 0,
		});
	}, 15_000);

	const heldResult = "HELD_BACKGROUND_RESULT";

	async function holdIdleDelivery(awaitReceipt?: (receipt: Promise<void>) => Promise<void>) {
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const runtime = new ExtensionRuntime();
		let held = false;
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("before_agent_start", async event => {
					if (event.reason !== "wake" || held) return;
					held = true;
					entered.resolve();
					await release.promise;
				});
				if (awaitReceipt) {
					pi.registerCommand("await-result", { handler: () => awaitReceipt(receipt) });
				}
			},
			tempDir.path(),
			new EventBus(),
			runtime,
			"held-delivery",
		);
		const extensionRunner = new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);
		const { session, mock } = createSession({ config: { sessionManager, extensionRunner } });
		session.yieldQueue.register<string>("held-result", {
			build: ([content]) => ({
				role: "custom",
				customType: "held-result",
				content,
				display: true,
				attribution: "agent",
				timestamp: Date.now(),
			}),
		});
		const receipt = session.yieldQueue.enqueueWithReceipt("held-result", heldResult);
		await entered.promise;
		return { session, mock, receipt, release: release.resolve };
	}

	it("a custom send with pending image normalization does not take an idle delivery's turn", async () => {
		const { session, mock, receipt, release } = await holdIdleDelivery();
		const normalize = holdNormalize();
		const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
		const card = "AGENT_CARD";
		const sending = session.sendCustomMessage(
			{ ...extAside(card, true), content: [{ type: "text", text: card }, image] },
			{ triggerTurn: true },
		);
		try {
			await normalize.started.promise;
			release();
			await session.waitForIdle();
		} finally {
			release();
			normalize.release.resolve();
		}
		expect(await sending).toBe(true);
		await receipt;
		await session.waitForIdle();

		// The first request must carry the result, either on its own or with the card, not on a later turn.
		const firstRequest = sent(mock, 0);
		expect([heldResult, card].filter(body => firstRequest.includes(body))).toContain(heldResult);
		expect(sent(mock, -1)).toContain(card);
		expect(transcriptCount(session, heldResult)).toBe(1);
	});

	it("a local command that awaits a delivery's receipt does not stall the delivery's preparation", async () => {
		const entered = Promise.withResolvers<void>();
		const trace: string[] = [];
		let settlements = 0;
		const { session, mock, release } = await holdIdleDelivery(async receipt => {
			trace.push("command entered");
			entered.resolve();
			await receipt.finally(() => settlements++);
			trace.push("receipt delivered");
		});
		const command = session.prompt("/await-result").then(ranTurn => {
			trace.push(`command returned ${ranTurn}`);
		});
		await entered.promise;
		release();
		// Wait out the original window and any replacement. If the replacement waits on admission,
		// the session is now idle but neither the receipt nor the command has finished.
		await session.waitForIdle();
		await setImmediate();
		expect({ trace, settlements, calls: mock.calls.length }).toEqual({
			trace: ["command entered", "receipt delivered", "command returned false"],
			settlements: 1,
			calls: 1,
		});
		await command;
		expect(sent(mock, 0)).toContain(heldResult);
		expect(transcriptCount(session, heldResult)).toBe(1);
	});

	it("discards a cancelled idle delivery if disposal starts during generation revalidation", async () => {
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const runner = new ExtensionRunner([], new ExtensionRuntime(), tempDir.path(), sessionManager, modelRegistry);
		const { session, mock } = createSession({ config: { sessionManager, extensionRunner: runner } });
		const controller = new AbortController();
		let disposal: Promise<void> | undefined;
		spyOn(runner, "emitBeforeAgentStart").mockImplementation(() => {
			// Return an already-fulfilled hook result. This queues preparation's continuation behind the
			// first microtask, which queues cancellation behind that continuation but ahead of injectIdle.
			queueMicrotask(() => {
				queueMicrotask(() => {
					controller.abort();
					// The cancelled commit makes injectIdle await generation validation. With no session
					// switch that wait is one microtask, with this disposal queued just ahead of its resume.
					queueMicrotask(() => {
						disposal = session.dispose();
					});
				});
			});
			return Promise.resolve(undefined);
		});
		const body = "CANCELLED_RESULT";
		session.yieldQueue.register<string>("cancelled-result", {
			build: ([content]) => ({
				role: "custom",
				customType: "cancelled-result",
				content,
				display: true,
				attribution: "agent",
				timestamp: Date.now(),
			}),
		});
		const outcome = session.yieldQueue.enqueueWithReceipt("cancelled-result", body).then(
			() => "delivered",
			(error: Error) => error.message,
		);
		await session.yieldQueue.flush("idle", controller.signal);
		const recorded = transcriptCount(session, body);
		await disposal;
		const persisted = sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom_message" && entry.customType === "cancelled-result").length;
		expect({ outcome: await outcome, recorded, persisted, calls: mock.calls.length }).toEqual({
			outcome: "Session disposed before the records reached it",
			recorded: 0,
			persisted: 0,
			calls: 0,
		});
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
});
