import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	ExtensionAgentIncomingMessage,
	ExtensionAgentRunContext,
	ExtensionAgentSpec,
	ExtensionAgentStarted,
	ExtensionContext,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { ProcProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/proc-protocol";
import { AgentProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/agent-protocol";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls/router";
import { agentRunOf } from "@oh-my-pi/pi-coding-agent/async/job-control";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { handleRpcCancelSubagent, handleRpcSteerSubagent } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { sendOperatorMessage } from "@oh-my-pi/pi-coding-agent/registry/agent-chat";
import { executeSend } from "@oh-my-pi/pi-coding-agent/irc/messaging";
import { readRpcSubagentTranscript } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { SessionFocusController } from "@oh-my-pi/pi-coding-agent/modes/controllers/session-focus-controller";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AsyncResultEntry } from "@oh-my-pi/pi-coding-agent/session/async-job-delivery";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { loadSessionMessagesReadOnly } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage, type SessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { projectAgentTree } from "@oh-my-pi/pi-coding-agent/ui/overlays/pickers/agent-hub-model";
import { Snowflake } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

function assistant(text: string, tool?: string): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{ type: "text", text },
			...(tool ? [{ type: "toolCall" as const, id: "c1", name: tool, arguments: {} }] : []),
		],
		api: "anthropic-messages",
		provider: "remote",
		model: "remote-model",
		usage: {
			input: 100,
			output: 20,
			cacheRead: 0,
			cacheWrite: 5,
			totalTokens: 125,
			cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
		},
		stopReason: tool ? "toolUse" : "stop",
		timestamp: Date.now(),
	} as AssistantMessage;
}

/** A gate a run awaits until the test opens it, and that rejects with the run's abort. */
function gated(): { open(text: string): void; run(agent: ExtensionAgentRunContext): Promise<string> } {
	const gate = Promise.withResolvers<string>();
	return {
		open: text => gate.resolve(text),
		run: agent => {
			agent.signal.addEventListener("abort", () => gate.reject(new Error("aborted")), { once: true });
			return gate.promise;
		},
	};
}

/** Resolves once registry ref `id` reaches `status`. */
function untilStatus(id: string, status: string): Promise<void> {
	const reached = Promise.withResolvers<void>();
	const registry = AgentRegistry.global();
	if (registry.get(id)?.status === status) return Promise.resolve();
	const stop = registry.onChange(event => {
		if (event.ref.id === id && event.ref.status === status) {
			stop();
			reached.resolve();
		}
	});
	return reached.promise;
}

/**
 * Resolves once `file` holds `text`. The transcript's writes are queued with no completion signal a reader could
 * await, which is how `agent://` and the Agent Hub see it too, so this polls the file like they do.
 */
async function untilFileContains(file: string, text: string): Promise<void> {
	while (!(await Bun.file(file).text()).includes(text)) await Bun.sleep(5);
}

// An extension that drives an agent elsewhere shows it as a subagent: a `task` job runs it,
// core keeps its transcript, and peer messages reach the extension.
describe("ExtensionContext.startAgent", () => {
	let tempDir: string;
	let session: AgentSession | undefined;
	let ctx: ExtensionContext;
	let eventBus: EventBus;
	const frames: { channel: string; payload: unknown }[] = [];
	const authStorages: AuthStorage[] = [];

	beforeEach(() => {
		tempDir = path.join(os.tmpdir(), `pi-ext-agents-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		frames.length = 0;
		eventBus = new EventBus();
		eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, payload =>
			frames.push({ channel: TASK_SUBAGENT_LIFECYCLE_CHANNEL, payload }),
		);
		eventBus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, payload =>
			frames.push({ channel: TASK_SUBAGENT_PROGRESS_CHANNEL, payload }),
		);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
		eventBus.clear();
		for (const authStorage of authStorages.splice(0)) authStorage.close();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		InternalUrlRouter.resetForTests();
		resetRegisteredArtifactDirsForTests();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	async function start(
		settings = Settings.isolated(),
		storage?: SessionStorage,
		sessionManager = SessionManager.create(tempDir, path.join(tempDir, "sessions"), storage),
	): Promise<void> {
		const authStorage = createInMemoryAuthStorage();
		authStorages.push(authStorage);
		let seen: ExtensionContext | undefined;
		({ session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir, "models.yml")),
			settings,
			sessionManager,
			eventBus,
			disableExtensionDiscovery: true,
			extensions: [
				pi => {
					pi.on("before_agent_start", (_event, extensionCtx) => {
						seen = extensionCtx;
					});
				},
			],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		}));
		await session!.extensionRunner!.emitBeforeAgentStart("hi", undefined, []);
		ctx = seen!;
	}

	/** The session's agent killing `id` with a `proc://<id>/kill` write. */
	const kill = (id: string) =>
		new ProcProtocolHandler().write(parseInternalUrl(`proc://${id}/kill`), "", {
			session: {
				cwd: tempDir,
				hasUI: false,
				getAgentId: () => "Main",
				asyncJobManager: session!.asyncJobManager,
				agentRegistry: AgentRegistry.global(),
				agentLifecycle: () => AgentLifecycleManager.global(),
				settings: Settings.isolated({ "launch.enabled": false }),
			} as unknown as ToolSession,
		});

	function deliveries(count: number): Promise<AsyncResultEntry[]> {
		const entries: AsyncResultEntry[] = [];
		const done = Promise.withResolvers<AsyncResultEntry[]>();
		const enqueue = session!.yieldQueue.enqueueWithReceipt.bind(session!.yieldQueue);
		vi.spyOn(session!.yieldQueue, "enqueueWithReceipt").mockImplementation((kind, entry) => {
			if (kind !== "async-result") return enqueue(kind, entry);
			entries.push(entry as AsyncResultEntry);
			if (entries.length === count) done.resolve(entries);
			return Promise.resolve();
		});
		return done.promise;
	}

	/**
	 * Resolves once agent `id`'s bus receiver is gone: it closed for good. Closing awaits transcript I/O and emits
	 * nothing for an idle agent, so this yields to the event loop (no wall-clock wait) between checks.
	 */
	async function untilClosed(id: string): Promise<void> {
		while (IrcBus.global().hasReceiver(id)) await untilTick();
	}

	/** One event-loop turn, for pending I/O; no wall-clock wait. */
	function untilTick(): Promise<void> {
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		return turn.promise;
	}

	/** Resolves once agent `id`'s lifecycle frame with `status` went out. */
	function untilLifecycle(id: string, status: SubagentLifecyclePayload["status"]): Promise<void> {
		const seen = Promise.withResolvers<void>();
		if (lifecycleStatuses(id).includes(status)) return Promise.resolve();
		const stop = eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, payload => {
			const frame = payload as SubagentLifecyclePayload;
			if (frame.id === id && frame.status === status) {
				stop();
				seen.resolve();
			}
		});
		return seen.promise;
	}
	const lifecycleStatuses = (id: string) =>
		frames
			.filter(frame => frame.channel === TASK_SUBAGENT_LIFECYCLE_CHANNEL)
			.map(frame => frame.payload as SubagentLifecyclePayload)
			.filter(payload => payload.id === id)
			.map(payload => payload.status);

	it("registers a session-less subagent with a transcript on disk and a task job", async () => {
		await start();
		const agent = gated();
		const { id, jobId } = await ctx.startAgent!(
			{ name: "Reviewer", agent: "remote-reviewer", description: "review PR 42", task: "Review PR 42" },
			agent.run,
		);

		expect(id).toBe("Reviewer");
		const ref = AgentRegistry.global().get(id)!;
		expect(ref).toMatchObject({ kind: "sub", parentId: "Main", session: null, status: "running" });
		expect(fs.existsSync(ref.sessionFile!)).toBe(true);
		expect(path.dirname(ref.sessionFile!)).toBe(session!.sessionManager.getSessionFile()!.slice(0, -6));
		expect(session!.asyncJobManager!.getJob(jobId)).toMatchObject({ type: "task", agentId: id, ownerId: "Main" });
		expect(lifecycleStatuses(id)).toEqual(["started"]);
		agent.open("done");
	});

	it("keeps the transcript in the owner's custom storage, where the owner's history reads it", async () => {
		const storage = new MemorySessionStorage();
		await start(Settings.isolated(), storage);
		const agent = gated();
		let runCtx: ExtensionAgentRunContext | undefined;
		const { id } = await ctx.startAgent!({ name: "Stored", task: "Fix the flaky test" }, async run => {
			runCtx = run;
			return agent.run(run);
		});
		runCtx!.append([assistant("Found the race.")]);
		const sessionFile = AgentRegistry.global().get(id)!.sessionFile!;
		while (!(await storage.readText(sessionFile)).includes("Found the race.")) await untilTick();
		expect(fs.existsSync(sessionFile)).toBe(false);

		const context = { sessionFile: session!.sessionFile, sessionStorage: storage };
		const history = await InternalUrlRouter.instance().resolve(`history://${id}`, context);
		expect(history.content).toContain("Found the race.");
		agent.open("done");
	});

	it("keeps what the run appends as a transcript every reader serves, during and after the run", async () => {
		await start();
		const settled = deliveries(1);
		const agent = gated();
		let runCtx: ExtensionAgentRunContext | undefined;
		const { id } = await ctx.startAgent!({ name: "Remote", task: "Fix the flaky test" }, async run => {
			runCtx = run;
			return agent.run(run);
		});
		runCtx!.append([assistant("Looking at the test.", "read"), assistant("Found the race.")]);
		const sessionFile = AgentRegistry.global().get(id)!.sessionFile!;
		await untilFileContains(sessionFile, "Found the race.");

		const live = await loadSessionMessagesReadOnly(sessionFile);
		expect(live.map(message => message.role)).toEqual(["user", "assistant", "assistant"]);
		const rpc = await readRpcSubagentTranscript(sessionFile);
		expect(rpc.messages).toHaveLength(3);
		const history = await InternalUrlRouter.instance().resolve(`history://${id}`);
		expect(history.content).toContain("Found the race.");

		agent.open("The race is fixed.");
		await settled;
		const output = await new AgentProtocolHandler().resolve(new URL(`agent://${id}`) as never);
		expect(output.content).toContain("The race is fixed.");
		expect(await Bun.file(sessionFile).text()).not.toContain('"session_init"');
	});

	it("sums tokens, requests, cost and tools from appended messages into its progress", async () => {
		await start();
		const agent = gated();
		let runCtx: ExtensionAgentRunContext | undefined;
		const { id, jobId } = await ctx.startAgent!({ name: "Metered" }, async run => {
			runCtx = run;
			return agent.run(run);
		});
		runCtx!.append([assistant("one", "grep"), assistant("two")]);
		runCtx!.setActivity("reading src/");

		const progress = frames
			.filter(frame => frame.channel === TASK_SUBAGENT_PROGRESS_CHANNEL)
			.map(frame => (frame.payload as SubagentProgressPayload).progress)
			.at(-1)!;
		expect(progress).toMatchObject({ id, tokens: 250, requests: 2, toolCount: 1, lastIntent: "reading src/" });
		expect(progress.cost).toBeCloseTo(0.6);
		const snapshot = session!.getAsyncJobSnapshot()!.running.find(job => job.id === jobId)!;
		expect(snapshot).toMatchObject({ type: "task", agentId: id });
		expect(AgentRegistry.global().get(id)?.activity).toBe("reading src/");
		agent.open("done");
	});

	it("delivers its result once, writes its output, and parks it when the run resolves", async () => {
		await start();
		const settled = deliveries(1);
		const { id, jobId } = await ctx.startAgent!({ name: "Quick" }, async () => "LGTM");

		const [entry] = await settled;
		expect(entry).toMatchObject({ jobId, result: "LGTM" });
		const ref = AgentRegistry.global().get(id)!;
		expect(ref.status).toBe("parked");
		expect(await Bun.file(path.join(path.dirname(ref.sessionFile!), `${id}.md`)).text()).toBe("LGTM");
		expect(ref.history?.outputPath).toEndWith(`${id}.md`);
		expect(lifecycleStatuses(id)).toEqual(["started", "completed"]);
	});

	it("fails the job and parks the agent when the run rejects", async () => {
		await start();
		const settled = deliveries(1);
		const { id, jobId } = await ctx.startAgent!({ name: "Broken" }, async () => {
			throw new Error("remote host unreachable");
		});

		await settled;
		expect(session!.asyncJobManager!.getJob(jobId)).toMatchObject({
			status: "failed",
			errorText: "remote host unreachable",
		});
		expect(AgentRegistry.global().get(id)?.status).toBe("parked");
		expect(lifecycleStatuses(id)).toEqual(["started", "failed"]);
	});

	it("aborts the run and kills the agent when its job is cancelled", async () => {
		await start();
		const aborted = Promise.withResolvers<boolean>();
		const { id, jobId } = await ctx.startAgent!({ name: "Cancelled" }, run => {
			run.signal.addEventListener("abort", () => aborted.resolve(run.isShutdown()), { once: true });
			return new Promise(() => {});
		});

		expect(session!.cancelAsyncJob(jobId)).toBe(true);
		expect(await aborted.promise).toBe(false);
		await untilLifecycle(id, "aborted");
		expect(session!.asyncJobManager!.getJob(jobId)?.status).toBe("cancelled");
		expect(AgentRegistry.global().get(id)?.status).toBe("aborted");
		expect(lifecycleStatuses(id)).toEqual(["started", "aborted"]);
	});

	it("aborts the run when the agent is killed through the lifecycle, as the Agent Hub does", async () => {
		await start();
		const aborted = Promise.withResolvers<void>();
		const { id, jobId } = await ctx.startAgent!({ name: "Killed" }, run => {
			run.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
			return new Promise(() => {});
		});
		const ref = AgentRegistry.global().get(id)!;

		expect(await AgentLifecycleManager.global().release(id, ref, { tombstone: true })).toBe(true);
		await aborted.promise;
		expect(session!.asyncJobManager!.getJob(jobId)?.status).toBe("cancelled");
		expect(AgentRegistry.global().get(id)?.status).toBe("aborted");
	});

	it("settles a killed agent, and its job row, when its run ignores its signal", async () => {
		await start();
		const { id, jobId } = await ctx.startAgent!({ name: "Stubborn" }, () => new Promise(() => {}));
		const ref = AgentRegistry.global().get(id)!;

		await AgentLifecycleManager.global().release(id, ref, { tombstone: true });
		await untilLifecycle(id, "aborted");
		// The job body returned at the abort instead of waiting on a run that never settles.
		await session!.asyncJobManager!.getJob(jobId)!.promise;
		expect(session!.asyncJobManager!.getJob(jobId)?.status).toBe("cancelled");
		expect(AgentRegistry.global().get(id)?.status).toBe("aborted");
		expect(IrcBus.global().hasReceiver(id)).toBe(false);
	});

	it("counts as running while a turn runs, for readers that ask the registry", async () => {
		await start();
		const agent = gated();
		const { id } = await ctx.startAgent!({ name: "Busy", onFollowUp: async () => "next" }, agent.run);
		const registry = AgentRegistry.global();

		expect(registry.get(id)?.runsElsewhere).toBe(true);
		expect(registry.isRunning(registry.get(id)!)).toBe(true);
		agent.open("done");
		await untilStatus(id, "idle");
		expect(registry.isRunning(registry.get(id)!)).toBe(false);
	});

	it("refuses to focus an agent run elsewhere into the main view, pointing at its transcript", async () => {
		await start();
		const { id } = await ctx.startAgent!({ name: "Unfocusable" }, gated().run);
		const focus = new SessionFocusController({ collabGuest: undefined } as never, AgentRegistry.global());

		await expect(focus.focusAgent(id)).rejects.toThrow("runs outside this session");
	});

	it("keeps RPC steer to running agents, as for local subagents", async () => {
		await start();
		const { id } = await ctx.startAgent!(
			{ name: "RpcIdle", onMessage: () => {}, onFollowUp: async () => "next" },
			async () => "turn 1",
		);
		await untilStatus(id, "idle");
		expect(await handleRpcSteerSubagent(rpcRoster(id), id, "wake")).toBe(`Subagent not running: ${id}`);
	});

	it("does not let RPC cancel_subagent kill a local spawn still opening its session", async () => {
		await start();
		const sessionFile = path.join(tempDir, "Opening.jsonl");
		AgentRegistry.global().register({
			id: "Opening",
			displayName: "Opening",
			kind: "sub",
			parentId: "Main",
			session: null,
			sessionFile,
			status: "running",
		});
		const roster = { getSubagents: () => [{ id: "Opening", status: "running", sessionFile }] as never };
		expect(await handleRpcCancelSubagent(roster, "Opening")).toBe(false);
		expect(AgentRegistry.global().get("Opening")?.status).toBe("running");
	});

	it("still kills the agent when its tombstone cannot be released", async () => {
		await start();
		const { id, jobId } = await ctx.startAgent!({ name: "NoTombstone" }, () => new Promise(() => {}));
		vi.spyOn(AgentLifecycleManager.global(), "release").mockRejectedValue(new Error("tombstone write failed"));

		expect(session!.cancelAsyncJob(jobId)).toBe(true);
		await untilLifecycle(id, "aborted");
		expect(session!.asyncJobManager!.getJob(jobId)?.status).toBe("cancelled");
		expect(AgentRegistry.global().get(id)?.status).toBe("aborted");
	});

	it("refuses, rather than queues, a message sent while the finished run is still settling", async () => {
		await start();
		const flushGate = Promise.withResolvers<void>();
		const flushing = Promise.withResolvers<void>();
		const flush = SessionManager.prototype.flush;
		let held = false;
		vi.spyOn(SessionManager.prototype, "flush").mockImplementation(async function (this: SessionManager) {
			if (!held && this.getSessionFile()?.endsWith("Settling.jsonl")) {
				held = true;
				flushing.resolve();
				await flushGate.promise;
			}
			return flush.call(this);
		});
		const received: string[] = [];
		const { id } = await ctx.startAgent!(
			{ name: "Settling", onMessage: message => void received.push(message.text) },
			async () => "done",
		);
		await flushing.promise;

		const registry = AgentRegistry.global();
		const toolSession = {
			agentRegistry: registry,
			getAgentId: () => "Main",
			settings: Settings.isolated(),
			asyncJobManager: session!.asyncJobManager,
			getSessionFile: () => session!.sessionManager.getSessionFile(),
		};
		const reply = await new AgentProtocolHandler().write(new URL(`agent://${id}`) as never, "late", {
			session: toolSession as never,
		});
		expect(JSON.stringify(reply)).toContain("has finished");
		expect(JSON.stringify(reply)).not.toContain("not started yet");
		expect(IrcBus.global().take(id)).toBeUndefined();
		expect(received).toEqual([]);
		flushGate.resolve();
		await untilStatus(id, "parked");
	});

	it("parks the agent without a kill when the session ends", async () => {
		await start();
		const shutdown = Promise.withResolvers<boolean>();
		const { id } = await ctx.startAgent!({ name: "Detached" }, run => {
			run.signal.addEventListener("abort", () => shutdown.resolve(run.isShutdown()), { once: true });
			return new Promise(() => {});
		});

		await session!.dispose();
		session = undefined;
		expect(await shutdown.promise).toBe(true);
		await untilStatus(id, "parked");
		expect(lifecycleStatuses(id)).toEqual(["started"]);
	});

	it("hands peer messages to onMessage, and refuses them without it or once settled", async () => {
		await start();
		const received: { from: string; text: string }[] = [];
		const listening = gated();
		const { id: listener } = await ctx.startAgent!(
			{
				name: "Listener",
				onMessage: message => {
					if (message.text === "boom") throw new Error("remote refused");
					received.push(message);
				},
			},
			listening.run,
		);
		const { id: deaf } = await ctx.startAgent!({ name: "Deaf" }, gated().run);
		const registry = AgentRegistry.global();

		const [one, two] = await Promise.all([
			executeSend({ registry, senderId: "Main" }, { to: listener, message: "first" }),
			executeSend({ registry, senderId: "Main" }, { to: listener, message: "second" }),
		]);
		expect(one.details?.receipts?.[0]?.outcome).toBe("injected");
		expect(two.details?.receipts?.[0]?.outcome).toBe("injected");
		expect(received).toEqual([
			{ from: "Main", text: "first" },
			{ from: "Main", text: "second" },
		]);

		const toolSession = {
			agentRegistry: registry,
			getAgentId: () => "Main",
			settings: Settings.isolated(),
			asyncJobManager: session!.asyncJobManager,
			getSessionFile: () => session!.sessionManager.getSessionFile(),
		};
		const viaUrl = await new AgentProtocolHandler().write(new URL(`agent://${listener}`) as never, "third", {
			session: toolSession as never,
		});
		expect(JSON.stringify(viaUrl)).not.toContain("not started yet");
		expect(received.at(-1)).toEqual({ from: "Main", text: "third" });

		const refused = await executeSend({ registry, senderId: "Main" }, { to: listener, message: "boom" });
		expect(refused.details?.receipts?.[0]).toMatchObject({ outcome: "failed", error: "remote refused" });
		const deafReceipt = await executeSend({ registry, senderId: "Main" }, { to: deaf, message: "hello" });
		expect(deafReceipt.details?.receipts?.[0]?.error).toContain("does not accept messages");
		// A broadcast it cannot take is dropped, not reported as a failure.
		expect((await IrcBus.global().send({ from: "Main", to: deaf, body: "all", broadcast: true })).outcome).toBe(
			"injected",
		);

		const settled = deliveries(1);
		listening.open("done");
		await settled;
		const late = await executeSend({ registry, senderId: "Main" }, { to: listener, message: "too late" });
		expect(late.details?.receipts?.[0]?.outcome).toBe("failed");
		expect(received.map(message => message.text)).not.toContain("too late");
	});

	it("leaves nothing behind when the session's running-job limit refuses it", async () => {
		await start(Settings.isolated({ "async.maxJobs": 1 }));
		const gate = Promise.withResolvers<string>();
		ctx.startAsyncJob!("occupies the only slot", () => gate.promise);

		await expect(ctx.startAgent!({ name: "Refused" }, async () => "never")).rejects.toThrow(/limit/i);
		expect(AgentRegistry.global().get("Refused")).toBeUndefined();
		expect(IrcBus.global().hasReceiver("Refused")).toBe(false);
		const artifacts = session!.sessionManager.getSessionFile()!.slice(0, -6);
		expect(fs.existsSync(path.join(artifacts, "Refused.jsonl"))).toBe(false);
		gate.resolve("done");
	});

	it("gives a taken name a suffix", async () => {
		await start();
		const first = await ctx.startAgent!({ name: "Twin" }, gated().run);
		const second = await ctx.startAgent!({ name: "Twin" }, gated().run);
		expect(first.id).toBe("Twin");
		expect(second.id).toBe("Twin-2");
	});

	it("nests agents in the Agent Hub's tree under the parent they name, still owned by the session", async () => {
		await start();
		const work = await ctx.startAgent!({ name: "Work" }, gated().run);
		const reviewer = await ctx.startAgent!({ name: "Reviewer", parent: work.id }, gated().run);
		const helper = await ctx.startAgent!({ name: "Helper", parent: reviewer.id }, gated().run);

		const agents = AgentRegistry.global()
			.list()
			.filter(ref => ref.kind === "sub");
		const { rows, depthById } = projectAgentTree(agents, () => false);
		expect(rows.map(ref => [ref.id, depthById.get(ref.id)])).toEqual([
			[work.id, 0],
			[reviewer.id, 1],
			[helper.id, 2],
		]);
		const folder = session!.sessionManager.getSessionFile()!.slice(0, -6);
		expect(agents.map(ref => path.dirname(ref.sessionFile!))).toEqual([folder, folder, folder]);
		expect(session!.asyncJobManager!.getJob(helper.jobId)?.ownerId).toBe("Main");
	});

	it("rejects a parent the session did not start with startAgent, and leaves the name free", async () => {
		await start();
		const registry = AgentRegistry.global();
		const folder = session!.sessionManager.getSessionFile()!.slice(0, -6);
		const foreign = { kind: "sub", session: null, status: "running" } as const;
		const register = (id: string, parentId: string, dir: string, runsElsewhere?: true) =>
			registry.register({
				...foreign,
				id,
				displayName: id,
				parentId,
				sessionFile: path.join(dir, `${id}.jsonl`),
				runsElsewhere,
			});
		register("TaskSpawn", "Main", folder);
		register("SubagentOwned", "TaskSpawn", path.join(folder, "TaskSpawn"), true);
		register("OtherSession", "Main", path.join(tempDir, "sessions", "other"), true);

		for (const parent of ["Nobody", "Main", "TaskSpawn", "SubagentOwned", "OtherSession"]) {
			await expect(ctx.startAgent!({ name: "Refused", parent }, gated().run)).rejects.toThrow(`"${parent}"`);
		}
		expect(registry.get("Refused")).toBeUndefined();
		expect(fs.existsSync(path.join(folder, "Refused.jsonl"))).toBe(false);
		expect((await ctx.startAgent!({ name: "Refused" }, gated().run)).id).toBe("Refused");
	});

	it("keeps agents nested after a restart, and nests new ones under a parent from before it", async () => {
		await start();
		const settled = deliveries(2);
		const run = async (agent: ExtensionAgentRunContext) => {
			agent.append(assistant("Finished."));
			return "done";
		};
		const work = await ctx.startAgent!({ name: "Work" }, run);
		const reviewer = await ctx.startAgent!({ name: "Reviewer", parent: work.id }, run);
		await settled;
		await Promise.all([untilClosed(work.id), untilClosed(reviewer.id)]);
		const sessionFile = session!.sessionManager.getSessionFile()!;
		await session!.sessionManager.ensureOnDisk();
		await session!.dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();

		await start(undefined, undefined, await SessionManager.open(sessionFile));
		const registry = AgentRegistry.global();
		const helper = await ctx.startAgent!({ name: "Helper", parent: work.id }, gated().run);
		expect(registry.get(helper.id)?.parentId).toBe(work.id);
		expect(registry.get(reviewer.id)).toMatchObject({ parentId: work.id, status: "parked" });
		const checker = await ctx.startAgent!({ name: "Checker", parent: reviewer.id }, gated().run);
		expect(registry.get(checker.id)?.parentId).toBe(reviewer.id);
	});

	it("takes a plain value or a synchronous throw from an untyped run", async () => {
		await start();
		const settled = deliveries(2);
		const plain = await ctx.startAgent!({ name: "Plain" }, (() => "plain result") as never);
		const throwing = await ctx.startAgent!({ name: "Throwing" }, (() => {
			throw new Error("sync failure");
		}) as never);

		await settled;
		expect(session!.asyncJobManager!.getJob(plain.jobId)).toMatchObject({
			status: "completed",
			resultText: "plain result",
		});
		expect(session!.asyncJobManager!.getJob(throwing.jobId)).toMatchObject({
			status: "failed",
			errorText: "sync failure",
		});
	});

	it("rejects a message that is not a transcript message", async () => {
		await start();
		let runCtx: ExtensionAgentRunContext | undefined;
		await ctx.startAgent!({ name: "Strict" }, async run => {
			runCtx = run;
			return new Promise(() => {});
		});
		expect(() => runCtx!.append({ role: "system", content: "x" } as never)).toThrow(TypeError);
	});

	it("lists a finished agent's transcript as a parked, non-revivable subagent after a restart", async () => {
		await start();
		const settled = deliveries(1);
		const { id } = await ctx.startAgent!({ name: "Persisted", task: "Summarize" }, async run => {
			run.append(assistant("Summary written."));
			return "Summary";
		});
		await settled;
		const parentSessionFile = session!.sessionManager.getSessionFile()!;
		const parent = session!.sessionManager;
		parent.appendMessage(assistant("parent turn"));
		await parent.flush();

		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		const registry = AgentRegistry.global();
		await registerPersistedSubagents(registry, parentSessionFile);
		expect(registry.get(id)).toMatchObject({ kind: "sub", status: "parked", session: null, runsElsewhere: true });
		await expect(AgentLifecycleManager.global().ensureLive(id)).rejects.toThrow();
	});

	/** An RPC roster listing `id` as running with its transcript, as `get_subagents` does from the frames. */
	const rpcRoster = (id: string) => ({
		getSubagents: () =>
			[{ id, status: "running", sessionFile: AgentRegistry.global().get(id)?.sessionFile }] as never,
	});

	it("takes operator chat through onMessage, marked as the operator, from the Hub, RPC and the shared helper", async () => {
		await start();
		const received: unknown[] = [];
		const { id } = await ctx.startAgent!(
			{
				name: "Chatty",
				onMessage: message => {
					if (message.text === "refuse") throw new Error("remote busy");
					received.push(message);
				},
			},
			gated().run,
		);

		expect(await sendOperatorMessage(id, "from helper", { lifecycle: AgentLifecycleManager.global() })).toBe(
			"receiver",
		);
		expect(await handleRpcSteerSubagent(rpcRoster(id), id, "from rpc")).toBeUndefined();
		expect(await handleRpcSteerSubagent(rpcRoster(id), id, "refuse")).toBe(
			"Subagent refused the message: remote busy",
		);
		expect(received).toEqual([
			{ from: "user", text: "from helper", operator: true },
			{ from: "user", text: "from rpc", operator: true },
		]);
	});

	it("cancels a running agent through RPC cancel_subagent", async () => {
		await start();
		const aborted = Promise.withResolvers<void>();
		const { id, jobId } = await ctx.startAgent!({ name: "RpcKilled" }, run => {
			run.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
			return new Promise(() => {});
		});

		expect(await handleRpcCancelSubagent(rpcRoster(id), id)).toBe(true);
		await aborted.promise;
		await untilLifecycle(id, "aborted");
		expect(session!.asyncJobManager!.getJob(jobId)?.status).toBe("cancelled");
		expect(AgentRegistry.global().get(id)?.status).toBe("aborted");
		expect(await handleRpcCancelSubagent(rpcRoster("Nobody"), "Nobody")).toBe(false);
	});

	describe("follow-up turns", () => {
		/** Starts an agent whose turns answer `turn N: <text>`, failing on "fail". */
		async function followUpAgent(name: string, extra: Partial<ExtensionAgentSpec> = {}) {
			const followUps: ExtensionAgentIncomingMessage[] = [];
			const started = await ctx.startAgent!(
				{
					name,
					...extra,
					onFollowUp: async (message, turn) => {
						followUps.push(message);
						if (message.text === "fail") throw new Error("turn failed");
						turn.append(assistant(`reply to ${message.text}`));
						return `turn ${followUps.length + 1}: ${message.text}`;
					},
				},
				async run => {
					run.append(assistant("first turn"));
					return "turn 1";
				},
			);
			await untilStatus(started.id, "idle");
			return { ...started, followUps };
		}

		const send = (to: string, message: string) =>
			executeSend({ registry: AgentRegistry.global(), senderId: "Main" }, { to, message });

		it("goes idle after a turn and runs the next one, as a task job, on a direct message", async () => {
			await start();
			const delivered = deliveries(2);
			const { id, jobId, followUps } = await followUpAgent("Resumable");
			const ref = AgentRegistry.global().get(id)!;
			expect(ref.status).toBe("idle");
			expect(IrcBus.global().hasReceiver(id)).toBe(true);

			const receipt = await send(id, "and the docs?");
			expect(receipt.details?.receipts?.[0]?.outcome).toBe("injected");
			const [first, second] = await delivered;
			expect(first).toMatchObject({ jobId, result: "turn 1" });
			expect(second?.result).toBe("turn 2: and the docs?");
			const followUpJob = session!.asyncJobManager!.getJob(second!.jobId)!;
			expect(followUpJob.id).not.toBe(jobId);
			expect(agentRunOf(followUpJob)).toBe(id);
			expect(followUps).toEqual([{ from: "Main", text: "and the docs?" }]);

			await untilStatus(id, "idle");
			const messages = await loadSessionMessagesReadOnly(ref.sessionFile!);
			expect(messages.filter(message => message.role === "assistant")).toHaveLength(2);
			expect(await Bun.file(path.join(path.dirname(ref.sessionFile!), `${id}.md`)).text()).toBe(
				"turn 2: and the docs?",
			);
		});

		it("stays idle after a failed turn and runs the one after it", async () => {
			await start();
			const delivered = deliveries(3);
			const { id } = await followUpAgent("Resilient");

			await send(id, "fail");
			await untilLifecycle(id, "failed");
			await untilStatus(id, "idle");
			await send(id, "again");
			const entries = await delivered;
			expect(entries.at(-1)?.result).toBe("turn 3: again");
		});

		it("starts a turn for operator chat, recording it first, and drops a broadcast without failing it", async () => {
			await start();
			const delivered = deliveries(2);
			const { id, followUps } = await followUpAgent("Operated");

			await expect(
				IrcBus.global().send({ from: "Main", to: id, body: "all hands", broadcast: true }),
			).resolves.toMatchObject({ outcome: "injected" });
			await sendOperatorMessage(id, "status?", { lifecycle: AgentLifecycleManager.global() });
			await delivered;
			expect(followUps).toEqual([{ from: "user", text: "status?", operator: true }]);
			await untilStatus(id, "idle");
			const messages = await loadSessionMessagesReadOnly(AgentRegistry.global().get(id)!.sessionFile!);
			const asked = messages.findIndex(message => message.role === "user" && message.content === "status?");
			expect(asked).toBeGreaterThanOrEqual(0);
			expect(messages.slice(asked + 1).some(message => message.role === "assistant")).toBe(true);
		});

		it("leaves operator messages to the extension when it records them itself", async () => {
			await start();
			const delivered = deliveries(2);
			const { id } = await followUpAgent("Echoing", { recordOperatorMessages: false });

			await sendOperatorMessage(id, "status?", { lifecycle: AgentLifecycleManager.global() });
			await delivered;
			await untilStatus(id, "idle");
			const messages = await loadSessionMessagesReadOnly(AgentRegistry.global().get(id)!.sessionFile!);
			expect(messages.some(message => message.role === "user" && message.content === "status?")).toBe(false);
		});

		it("refuses mid-turn messages without onMessage", async () => {
			await start();
			const agent = gated();
			const { id } = await ctx.startAgent!({ name: "Focused", onFollowUp: async () => "next" }, agent.run);

			const receipt = await send(id, "hey");
			expect(receipt.details?.receipts?.[0]?.error).toContain("takes no messages mid-turn");
			agent.open("done");
		});

		it("ends for good when a follow-up turn's job is cancelled", async () => {
			await start();
			const turnAborted = Promise.withResolvers<void>();
			const { id } = await ctx.startAgent!(
				{
					name: "Ended",
					onFollowUp: (_message, turn) => {
						turn.signal.addEventListener("abort", () => turnAborted.resolve(), { once: true });
						return new Promise(() => {});
					},
				},
				async () => "turn 1",
			);
			await untilStatus(id, "idle");
			await sendOperatorMessage(id, "long one", { lifecycle: AgentLifecycleManager.global() });
			const turnJob = session!.asyncJobManager!.getRunningJobs().find(job => job.agentId === id)!;
			expect(AgentRegistry.global().get(id)?.status).toBe("running");

			expect(session!.cancelAsyncJob(turnJob.id)).toBe(true);
			await turnAborted.promise;
			await untilStatus(id, "aborted");
			await untilClosed(id);
			expect((await send(id, "still there?")).details?.receipts?.[0]?.outcome).toBe("failed");
		});

		it("closes an idle agent killed through the lifecycle, leaving no receiver", async () => {
			await start();
			const { id } = await followUpAgent("IdleKilled");

			await AgentLifecycleManager.global().release(id, AgentRegistry.global().get(id)!, { tombstone: true });
			await untilClosed(id);
			expect(AgentRegistry.global().get(id)?.status).toBe("aborted");
			expect((await send(id, "anyone?")).details?.receipts?.[0]?.outcome).toBe("failed");
		});

		it("stays idle until the extension closes it, which parks it", async () => {
			await start();
			const started = await followUpAgent("Closable");
			expect(AgentRegistry.global().get(started.id)?.status).toBe("idle");

			await started.close();
			expect(AgentRegistry.global().get(started.id)?.status).toBe("parked");
			expect(IrcBus.global().hasReceiver(started.id)).toBe(false);
			expect((await send(started.id, "wake up")).details?.receipts?.[0]?.outcome).toBe("failed");
		});

		it("close() cancels a running turn and parks the agent instead of killing it", async () => {
			await start();
			const turnAborted = Promise.withResolvers<void>();
			const started = await ctx.startAgent!({ name: "ClosedMidTurn", onFollowUp: async () => "next" }, run => {
				run.signal.addEventListener("abort", () => turnAborted.resolve(), { once: true });
				return new Promise(() => {});
			});

			await started.close();
			await turnAborted.promise;
			expect(session!.asyncJobManager!.getJob(started.jobId)?.status).toBe("cancelled");
			expect(AgentRegistry.global().get(started.id)?.status).toBe("parked");
			expect(IrcBus.global().hasReceiver(started.id)).toBe(false);
			// Observers read a park, not a kill.
			expect(lifecycleStatuses(started.id)).toEqual(["started", "completed"]);
		});

		it("close() awaited at the start of a follow-up turn ends that turn and parks the agent", async () => {
			await start();
			// The turn needs the handle `startAgent` resolves to; it only runs once that is set.
			const self: { handle?: ExtensionAgentStarted } = {};
			const closedFromTurn = Promise.withResolvers<void>();
			const handle = await ctx.startAgent!(
				{
					name: "SelfClosing",
					onFollowUp: async () => {
						// The remote side is gone: end the agent from inside its own turn.
						await self.handle!.close();
						closedFromTurn.resolve();
						return "gone";
					},
				},
				async () => "turn 1",
			);
			self.handle = handle;
			await untilStatus(handle.id, "idle");

			await sendOperatorMessage(handle.id, "still there?", { lifecycle: AgentLifecycleManager.global() });
			await closedFromTurn.promise;
			expect(AgentRegistry.global().get(handle.id)?.status).toBe("parked");
			expect(IrcBus.global().hasReceiver(handle.id)).toBe(false);
		});

		it("parks, rather than idles, an agent whose turn outlived its session's teardown", async () => {
			await start();
			const agent = gated();
			const { id } = await ctx.startAgent!({ name: "Outlived", onFollowUp: async () => "next" }, agent.run);

			await session!.extensionRunner!.closeExtensionAgents();
			agent.open("done after teardown");
			await untilStatus(id, "parked");
			await untilClosed(id);
			expect((await send(id, "hello?")).details?.receipts?.[0]?.outcome).toBe("failed");
		});

		it("ends the agent when a cancel reaches a turn's row after the turn completed", async () => {
			await start();
			const gate = Promise.withResolvers<string>();
			const { id, jobId } = await ctx.startAgent!(
				{ name: "LateCancel", onFollowUp: async () => "next" },
				() => gate.promise,
			);
			// The completed frame goes out before the turn's job row settles: cancel in that window.
			eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, payload => {
				const frame = payload as SubagentLifecyclePayload;
				if (frame.id === id && frame.status === "completed") session!.asyncJobManager!.cancel(jobId);
			});

			gate.resolve("done");
			await untilClosed(id);
			expect(session!.asyncJobManager!.getJob(jobId)?.status).toBe("cancelled");
			expect(AgentRegistry.global().get(id)?.status).toBe("aborted");
		});

		it("leaves nested agents running when their parent is killed, and lets the session cancel them idle", async () => {
			await start();
			const work = await followUpAgent("Work");
			const reviewer = await followUpAgent("Reviewer", { parent: work.id });

			await kill(work.id);
			await untilClosed(work.id);
			expect(AgentRegistry.global().get(work.id)?.status).toBe("aborted");
			expect(AgentRegistry.global().get(reviewer.id)).toMatchObject({ parentId: work.id, status: "idle" });

			await kill(reviewer.id);
			await untilClosed(reviewer.id);
			expect(AgentRegistry.global().get(reviewer.id)?.status).toBe("aborted");
		});

		it("parks nested agents, idle or running, when the session ends", async () => {
			await start();
			const work = await followUpAgent("Work");
			const idle = await followUpAgent("Idle", { parent: work.id });
			const running = await ctx.startAgent!({ name: "Running", parent: work.id }, gated().run);

			await session!.dispose();
			session = undefined;
			await untilStatus(running.id, "parked");
			for (const id of [idle.id, running.id]) {
				expect(AgentRegistry.global().get(id)).toMatchObject({ parentId: work.id, status: "parked" });
				expect(IrcBus.global().hasReceiver(id)).toBe(false);
			}
		});

		it("parks an idle agent without a kill when the session ends", async () => {
			await start();
			const { id } = await followUpAgent("Teardown");

			await session!.dispose();
			session = undefined;
			expect(AgentRegistry.global().get(id)?.status).toBe("parked");
			expect(IrcBus.global().hasReceiver(id)).toBe(false);
		});
	});
});
