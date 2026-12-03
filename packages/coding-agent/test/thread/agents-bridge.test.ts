import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { EffectiveExtensionRoots } from "../../src/capability/types";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { IrcBus } from "../../src/irc/bus";
import { handleRpcSteerSubagent } from "../../src/modes/rpc/rpc-mode";
import { RpcSubagentRegistry } from "../../src/modes/rpc/rpc-subagents";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "../../src/registry/agent-registry";
import { AgentSession } from "../../src/session/agent-session";
import type { AiuTotals } from "../../src/session/aiu-billing";
import { AuthStorage } from "../../src/session/auth-storage";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import { collectIrcPeerRoster } from "../../src/task/executor";
import { cfgTaskAgentModelOverrides } from "../../src/task/settings";
import {
	type AgentDefinition,
	type SubagentLifecyclePayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
} from "../../src/task/types";
import { rpcSync } from "../../src/thread/rpc";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { identityThreadService } from "../../src/thread/services/identity";
import { SubagentWorker } from "../../src/thread/subagent-worker";
import { WriteTool } from "../../src/tools/write";
import { EventBus } from "../../src/utils/event-bus";
import type { AgentsProbe, AgentsProbeGlobals } from "../fixtures/agents-bridge-worker";
import { mirrorOf, useAgentGlobals, waitFor } from "../helpers/t-coding-agen-34";

const cleanups = useAgentGlobals();

async function startWorker(): Promise<{ worker: SubagentWorker; probe: AgentsProbe }> {
	const probe = Promise.withResolvers<AgentsProbe>();
	const probeService: ThreadService = {
		name: "agents-probe",
		globals: (): AgentsProbeGlobals => ({ ready: received => probe.resolve(received) }),
	};
	const worker = new SubagentWorker({
		entry: new URL("../fixtures/agents-bridge-worker.ts", import.meta.url),
		services: [identityThreadService, agentsThreadService, probeService],
		initTimeoutMs: 60_000,
	});
	cleanups.push(() => worker.terminate("test end"));
	await worker.ready;
	return { worker, probe: await probe.promise };
}

function liveRef(id: string): AgentRef {
	const ref = AgentRegistry.global().get(id);
	if (!ref) throw new Error(`no ref ${id}`);
	return ref;
}

async function mainSession(id: string, sessionAgents?: AgentDefinition[]): Promise<AgentSession> {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("bundled model missing");
	const mock = createMockModel({ handler: () => ({ content: ["Done"] }) });
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [] },
		convertToLlm,
		streamFn: mock.stream,
	});
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage),
		inheritedSessionAgents: sessionAgents,
		agentId: id,
	});
	cleanups.push(async () => {
		await session.dispose();
		authStorage.close();
	});
	return session;
}

/** This session's `get_subagents` roster, listing `id` running with its transcript at `sessionFile`. */
function rosterListing(id: string, sessionFile: string): RpcSubagentRegistry {
	const eventBus = new EventBus();
	const roster = new RpcSubagentRegistry(eventBus, () => {});
	cleanups.push(() => roster.dispose());
	eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
		id,
		index: 0,
		agent: "task",
		agentSource: "bundled",
		status: "started",
		sessionFile,
	} satisfies SubagentLifecyclePayload);
	return roster;
}

/** Subscriptions to `roster`, to the agent registry and to `shutdown` made from now on and not ended yet. */
function liveSubscriptions(roster: RpcSubagentRegistry, shutdown: AbortSignal) {
	// The lifecycle manager subscribes to the registry for good when first built; build it first.
	AgentLifecycleManager.global();
	cleanups.push(() => vi.restoreAllMocks());
	const live = { roster: 0, registry: 0, shutdown: 0 };
	const track = (target: { onChange(listener: () => void): () => void }, key: "roster" | "registry") => {
		const onChange = target.onChange.bind(target);
		vi.spyOn(target, "onChange").mockImplementation(listener => {
			live[key]++;
			const unsubscribe = onChange(listener);
			return () => {
				live[key]--;
				unsubscribe();
			};
		});
	};
	track(roster, "roster");
	track(AgentRegistry.global(), "registry");
	const addEventListener = shutdown.addEventListener.bind(shutdown);
	const removeEventListener = shutdown.removeEventListener.bind(shutdown);
	vi.spyOn(shutdown, "addEventListener").mockImplementation((type, listener, options) => {
		if (type === "abort" && listener) live.shutdown++;
		addEventListener(type, listener, options);
	});
	vi.spyOn(shutdown, "removeEventListener").mockImplementation((type, listener, options) => {
		if (type === "abort" && listener) live.shutdown--;
		removeEventListener(type, listener, options);
	});
	return live;
}

describe("agent bridging across subagent workers", () => {
	it("mirrors a real worker-homed AgentSession on main: streaming, run state, events, messages", async () => {
		const { worker, probe } = await startWorker();
		const key = await probe.open("W1", { gated: true });
		const ref = liveRef("W1");
		const remote = mirrorOf(ref.session);
		expect(remote.instanceKey).toBe(key);
		expect(remote.home).toBe(worker.threadId);
		expect(key.startsWith(`${worker.threadId}:`)).toBe(true);
		expect(worker.load).toBe(1);

		const runStates: string[] = [];
		remote.subscribeRunState(state => runStates.push(state));
		const events: string[] = [];
		remote.subscribe(event => events.push(event.type));

		const prompting = remote.prompt("hello from main");
		await waitFor(() => remote.isStreaming && ref.status === "running");
		expect(remote.runStartedAt).toBeNumber();

		await probe.openGate();
		expect(await prompting).toBe(true);
		await waitFor(() => !remote.isStreaming && ref.status === "idle");
		const roles = remote.messages.map(message => message.role);
		expect(roles).toContain("user");
		expect(roles).toContain("assistant");
		expect(remote.agent.state.messages).toBe(remote.messages);
		expect(remote.getSessionStats().assistantMessages).toBeGreaterThan(0);
		expect(runStates).toEqual(["running", "idle"]);
		expect(events).toContain("agent_end");
	});

	it("reports a worker session's tree credits and inherited extension roots on main as the session itself does, live", async () => {
		const { probe } = await startWorker();
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bridge-spend-"));
		cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
		let roots: EffectiveExtensionRoots = {
			explicit: ["/ext/a.ts"],
			mode: "merge",
			configured: [],
			configuredLevel: "user",
		};
		await probe.open("W1", { sessionDir: dir, extensionRoots: rpcSync(() => roots) });
		const remote = mirrorOf(liveRef("W1").session);
		const sessionFile = remote.sessionFile;
		if (!sessionFile) throw new Error("expected a persisted worker session");
		const artifacts = sessionFile.slice(0, -".jsonl".length);
		const registry = AgentRegistry.global();
		const child = (id: string, nano: number, unknownCalls: number, file = path.join(artifacts, `${id}.jsonl`)) =>
			registry.register({
				id,
				displayName: id,
				kind: "sub",
				parentId: "W1",
				session: null,
				sessionFile: file,
				status: "parked",
				history: { directCost: 1, directAiu: { nano, unknownCalls } },
			});
		child("C1", 1000, 0);
		child("C2", 2000, 1);
		// Another root's agent: never part of W1's tree.
		child("X1", 9999, 9, path.join(dir, "elsewhere", "X1.jsonl"));

		// Main reads right after each change, with no worker flush in between.
		const agree = async (aiu: AiuTotals): Promise<void> => {
			expect(remote.getSessionStats().aiu).toEqual(aiu);
			const local = await probe.localSpend("W1");
			expect(local.aiu).toEqual(aiu);
			expect(remote.effectiveExtensionRoots).toEqual(local.extensionRoots);
		};
		await agree({ nano: 3000, unknownCalls: 1 });

		registry.unregister("C1");
		registry.setHistory("C2", { directCost: 2, directAiu: { nano: 5000, unknownCalls: 2 } });
		child("C3", 700, 0);
		roots = { explicit: [], mode: "explicit-only", configured: ["/cfg"], configuredLevel: "project" };
		await agree({ nano: 5700, unknownCalls: 2 });
		expect(remote.effectiveExtensionRoots).toEqual(roots);
	});

	it("republishes the message mirror after a history rewrite that keeps both endpoints", async () => {
		const { probe } = await startWorker();
		await probe.open("W1", {});
		const remote = mirrorOf(liveRef("W1").session);
		await probe.prompt("W1", "first");
		await probe.prompt("W1", "second");
		await waitFor(() => remote.messages.length >= 4);

		// Pruning rebuilds the runtime history with new interior content but the same first/last objects.
		await probe.rewriteInterior("W1", "pruned");
		await probe.prompt("W1", "third");

		await waitFor(() => remote.messages.length >= 6);
		const interior = remote.messages[1];
		expect(interior?.role === "assistant" ? interior.content : undefined).toEqual([{ type: "text", text: "pruned" }]);
	});

	it("fails a worker's registry CAS against a stale main ref generation", async () => {
		const { probe } = await startWorker();
		await probe.open("W1", {});
		const before = await probe.grab("W1");
		const registry = AgentRegistry.global();
		const replaced = registry.register({
			id: "W1",
			displayName: "W1",
			kind: "sub",
			session: liveRef("W1").session,
			status: "idle",
		});
		expect(replaced.generation).not.toBe(before);

		expect(await probe.cas("W1", "running")).toEqual({ grabbed: false, fresh: true, canonical: true });
		expect(registry.get("W1")?.status).toBe("running");
		expect(await probe.manages()).toBe(true);
	});

	it("keeps late worker activity out of a same-id replacement's peer roster entry", async () => {
		const { probe } = await startWorker();
		const registry = AgentRegistry.global();
		const runs: Promise<boolean>[] = [];
		const openRun = async () => {
			const key = await probe.open("W1", { gated: true, monitored: true });
			const ref = liveRef("W1");
			const remote = mirrorOf(ref.session);
			runs.push(remote.prompt("Inspect the task"));
			await waitFor(() => ref.status === "running" && remote.isStreaming);
			return key;
		};
		const activity = () => collectIrcPeerRoster(registry, "Main").peers.find(peer => peer.id === "W1")?.activity;
		try {
			const old = await openRun();
			await probe.toolCall(old, "grep");
			expect(activity()).toBe("running grep");
			const current = await openRun();
			await probe.toolCall(current, "read");
			expect(activity()).toBe("running read");
			const lastActivity = liveRef("W1").lastActivity;

			// Tool start flushes progress at once (no 150ms coalescing), so the worker sends
			// the tool's heartbeat and then the probe reply on the same port.
			await probe.toolCall(old, "bash");
			expect(activity()).toBe("running read");
			expect(liveRef("W1").lastActivity).toBe(lastActivity);
		} finally {
			await probe.openGate();
			await Promise.all(runs);
		}
	});

	it("lets a worker read a main-homed session through one canonical peer handle", async () => {
		const { probe } = await startWorker();
		const main = await mainSession("Main");
		AgentRegistry.global().register({
			id: "Main",
			displayName: "Main",
			kind: "main",
			session: main,
			status: "running",
		});

		const report = await probe.peer("Main");
		expect(report).toEqual({
			isPeer: true,
			key: main.instanceKey,
			isStreaming: false,
			messageCount: 0,
			sessionFile: undefined,
			canonical: true,
			casBySession: true,
		});
		expect(liveRef("Main").status).toBe("idle");

		await probe.peerSubscribe("Main");
		expect(await probe.peerPrompt("Main", "hello from a worker")).toEqual({ accepted: true });
		expect(main.messages.map(message => message.role)).toContain("assistant");
		await waitFor(async () => {
			const seen = await probe.peerSeen();
			return seen.events.includes("agent_end") && seen.runStates.includes("idle");
		});
		expect((await probe.peerSeen()).runStates).toEqual(["running", "idle"]);
	});

	it("switches a worker-homed child to a granted model and applies viable effort on its next request", async () => {
		const [{ probe }, parent] = await Promise.all([
			startWorker(),
			mainSession("Parent", [
				{
					name: "m1",
					model: ["anthropic/claude-sonnet-4-6"],
					thinkingLevel: ThinkingLevel.Medium,
					description: "User-tagged model",
					systemPrompt: "",
					source: "bundled",
				},
			]),
		]);
		const registry = AgentRegistry.global();
		registry.register({ id: "Parent", displayName: "Parent", kind: "main", session: parent });
		await probe.open("Parent.Child", { parentId: "Parent", parentSessionKey: parent.instanceKey });
		const remote = mirrorOf(liveRef("Parent.Child").session);
		registry.register({
			id: "Foreign",
			displayName: "Foreign",
			kind: "sub",
			parentId: "Parent",
			parentSessionKey: "old-parent",
			session: remote,
		});

		let spawns = "task";
		cfgTaskAgentModelOverrides.override(parent.settings, { task: "anthropic/claude-sonnet-4-5" });
		const write = new WriteTool({
			cwd: parent.sessionManager.getCwd(),
			hasUI: false,
			settings: parent.settings,
			getSessionFile: () => parent.sessionFile ?? null,
			getSessionSpawns: () => spawns,
			getSessionAgents: () => parent.getSessionAgents(),
			getAgentId: () => "Parent",
			getAgentSession: () => parent,
			agentRegistry: registry,
		});
		const set = (path: string, content: string) => write.execute("control", { path: `agent://${path}`, content });

		await expect(set("Parent.Child/model", "m1:max")).rejects.toThrow("Allowed: task");
		await expect(set("Foreign/effort", "high")).rejects.toThrow("only yourself or a direct child");
		expect(remote.model?.id).toBe("claude-sonnet-4-5");

		spawns = "task,m1";
		const model = await set("Parent.Child/model", "m1:max");
		expect(model.content[0]).toMatchObject({
			text: expect.stringContaining("anthropic/claude-sonnet-4-6 (effort: high)"),
		});
		const effort = await set("Parent.Child/effort", "minimal");
		expect(effort.content[0]).toMatchObject({
			text: expect.stringContaining("anthropic/claude-sonnet-4-6 (effort: low)"),
		});
		expect(await probe.prompt("Parent.Child", "Check the settings for this turn")).toEqual({
			model: "claude-sonnet-4-6",
			effort: ThinkingLevel.Low,
		});
		await set("Parent.Child/model", "task:off");
		expect(remote.model?.id).toBe("claude-sonnet-4-5");
		expect(remote.thinkingLevel).toBe(ThinkingLevel.Off);
	}, 20_000);

	it("delivers an IRC message from main into a worker-homed session", async () => {
		const { probe } = await startWorker();
		await probe.open("W1", {});
		const remote = mirrorOf(liveRef("W1").session);

		const receipt = await IrcBus.global().send({ from: "Main", to: "W1", body: "ping from main" });
		expect(["injected", "woken"]).toContain(receipt.outcome);
		await waitFor(async () => (await probe.localCustomTypes("W1")).includes("irc:incoming"));
		await waitFor(() =>
			remote.messages.some(message => message.role === "custom" && message.customType === "irc:incoming"),
		);
	});

	it("detaches refs and rejects in-flight commands when the worker dies", async () => {
		const { worker, probe } = await startWorker();
		await probe.open("Parked", { sessionFile: "/tmp/agents-bridge-parked.jsonl", gated: true });
		await probe.open("Lost", {});
		await probe.adopt("Parked");
		const lifecycle = AgentLifecycleManager.global();
		await waitFor(() => lifecycle.has("Parked"));
		const parked = liveRef("Parked");
		const lost = liveRef("Lost");
		const remote = mirrorOf(parked.session);

		const pending = remote.prompt("never answered");
		await waitFor(() => remote.isStreaming);
		worker.terminate("killed by test");

		await expect(pending).rejects.toThrow(worker.threadId);
		expect(remote.closed).toBe(true);
		expect(parked.session).toBeNull();
		expect(parked.status).toBe("parked");
		expect(lost.session).toBeNull();
		expect(lost.status).toBe("aborted");
		// The adoption (and its release hook) survives; only the dead worker's warm reviver is gone.
		expect(lifecycle.has("Parked")).toBe(true);
		await expect(lifecycle.ensureLive("Parked")).rejects.toThrow("no reviver registered");
		await expect(remote.prompt("again")).rejects.toThrow(worker.threadId);
		await remote.dispose();
	});

	it("parks a worker-homed session and warm-revives it through the worker's reviver", async () => {
		const { worker, probe } = await startWorker();
		const key = await probe.open("W1", { sessionFile: "/tmp/agents-bridge-revive.jsonl" });
		await probe.adopt("W1");
		const lifecycle = AgentLifecycleManager.global();
		await waitFor(() => lifecycle.has("W1"));
		const ref = liveRef("W1");
		const first = mirrorOf(ref.session);

		await lifecycle.park("W1");
		expect(ref.status).toBe("parked");
		expect(ref.session).toBeNull();
		expect(first.closed).toBe(true);
		expect(await probe.disposed(key)).toBe(true);

		const revived = mirrorOf(await lifecycle.ensureLive("W1"));
		expect(revived).not.toBe(first);
		expect(revived.instanceKey.startsWith(`${worker.threadId}:`)).toBe(true);
		expect(liveRef("W1").session).toBe(revived);
		expect(liveRef("W1").status).toBe("idle");
		expect(worker.load).toBe(1);
	});

	it("queues a next-run steer on a worker-homed session, reports it on main, and takes it back", async () => {
		const { probe } = await startWorker();
		await probe.open("W1", {});
		const remote = mirrorOf(liveRef("W1").session);
		const reported: UserMessage[] = [];
		const taken: string[] = [];
		const queueNextRunSteer = (text: string, queueId: string) =>
			remote.prompt(text, {
				streamingBehavior: "steer",
				idleSteer: {
					queueId,
					onTaken: () => {
						taken.push(queueId);
					},
					onHeld: () => {},
				},
				onPromptQueued: messages => {
					const message = messages.at(-1);
					if (message?.role === "user") reported.push(message);
				},
			});

		await queueNextRunSteer("Take this back.", "only");
		await waitFor(() => reported.length === 1);
		expect(reported[0]).toMatchObject({
			role: "user",
			steering: true,
			content: [{ type: "text", text: "Take this back." }],
		});
		// The steer waits on the queue: no turn ran for it.
		expect(await probe.settled("W1")).toEqual({ messageCount: 0, steering: ["Take this back."] });
		expect(await remote.removeQueuedMessage({ queueId: "only" }, "steering")).toBe(true);
		expect(await probe.settled("W1")).toEqual({ messageCount: 0, steering: [] });
		expect(await remote.removeQueuedMessage({ queueId: "only" }, "steering")).toBe(false);

		// Two steers of the same text are two messages on the home worker: the
		// take-back by name removes the second, and the run takes the first.
		await queueNextRunSteer("Also check the README.", "first");
		await queueNextRunSteer("Also check the README.", "second");
		expect(await remote.removeQueuedMessage({ queueId: "second" }, "steering")).toBe(true);
		expect(await probe.settled("W1")).toEqual({ messageCount: 0, steering: ["Also check the README."] });
		expect(await remote.prompt("Submit your result.")).toBe(true);
		await waitFor(() => taken.length === 1);
		expect(taken).toEqual(["first"]);
		expect(await probe.settled("W1")).toMatchObject({ steering: [] });
	}, 60_000);

	it("queues and takes back a next-run steer on a main-homed session through a worker's peer handle", async () => {
		const { probe } = await startWorker();
		const main = await mainSession("Main");
		AgentRegistry.global().register({ id: "Main", displayName: "Main", kind: "main", session: main, status: "idle" });

		const result = await probe.peerQueueAndTakeBackNextRunSteer("Main", "Take this back.");

		expect(result).toEqual({
			reported: expect.objectContaining({
				role: "user",
				steering: true,
				content: [{ type: "text", text: "Take this back." }],
			}),
			removed: true,
			removedAgain: false,
		});
		// Of the two steers of that text, the one the take-back named is gone and the other waits.
		expect(main.agent.peekSteeringQueue()).toHaveLength(1);
		expect(await main.prompt("Submit your result.")).toBe(true);
		await main.waitForIdle();
		await waitFor(async () => (await probe.peerTaken()).length === 1);
		expect(await probe.peerTaken()).toEqual(["kept"]);
		expect(main.agent.peekSteeringQueue()).toEqual([]);
	}, 60_000);
});

describe("steer_subagent to a worker-homed subagent idle between turns", () => {
	const id = "W1";
	const text = "Also check the README.";
	const notDelivered = `The message was not delivered to subagent: ${id}`;

	/** A worker homing subagent `W1` idle between two turns of its run, which this session's roster lists running. */
	async function startSubagent() {
		const { worker, probe } = await startWorker();
		const sessionFile = `/tmp/agents-bridge-steer-${id}.jsonl`;
		await probe.open(id, { sessionFile });
		return { worker, probe, roster: rosterListing(id, sessionFile), remote: mirrorOf(liveRef(id).session) };
	}

	/** Wait until the steer is on the subagent's steering queue on its worker. */
	async function steerQueued(probe: AgentsProbe): Promise<void> {
		await waitFor(async () => (await probe.settled(id)).steering.length === 1);
	}

	/** How many times the subagent's transcript holds the steer. */
	async function timesDelivered(probe: AgentsProbe): Promise<number> {
		return (await probe.userTexts(id)).filter(message => message === text).length;
	}

	it("answers success when the run takes the steer and its executor marks the run ended at once", async () => {
		// Race: the subagent's next run takes the steer and its drive ends on the
		// worker right then, so the parent's take-back and the report that the
		// run took the message cross the bridge together. A steer that read the
		// take-back first would tell the host the message was lost although the
		// subagent acted on it.
		const { probe, roster, remote } = await startSubagent();
		await probe.endRunWhenSteerTaken(id, text);
		const answer = handleRpcSteerSubagent(roster, id, text);
		await steerQueued(probe);

		expect(await remote.prompt("Submit your result.")).toBe(true);

		expect(await answer).toBeUndefined();
		expect(liveRef(id).lifecycle?.endedAt).toBeNumber();
		expect(await timesDelivered(probe)).toBe(1);
		expect((await probe.settled(id)).steering).toEqual([]);
		// A later run carries it no more.
		expect(await remote.prompt("Anything else?")).toBe(true);
		expect(await timesDelivered(probe)).toBe(1);
	}, 60_000);

	it("answers success when the take-back reaches the worker while the run holds the steer before its model call", async () => {
		// Regression: the RPC shutdown takes the steer back just after the
		// subagent's run took it off the queue on its worker; the take-back finds
		// nothing to remove, the steer tells the host the message was not
		// delivered, and the subagent then acts on it anyway.
		const { probe, roster, remote } = await startSubagent();
		await probe.holdNextModelCall(id);
		await probe.watchTakeBacks(id);
		const shutdown = new AbortController();
		const answer = handleRpcSteerSubagent(roster, id, text, shutdown.signal);
		await steerQueued(probe);
		const prompting = remote.prompt("Submit your result.");
		await probe.modelCallHeld();

		// The race: the take-back crosses the bridge while the run holds the steer.
		shutdown.abort();
		await probe.takeBackReceived();
		await probe.releaseModelCall();

		expect(await prompting).toBe(true);
		expect(await answer).toBeUndefined();
		expect(await timesDelivered(probe)).toBe(1);
		expect((await probe.settled(id)).steering).toEqual([]);
	}, 60_000);

	it("answers success when the run starts on the worker the moment the steer is queued", async () => {
		// Race: the subagent's next run starts and takes the steer before the
		// parent hears back that the steer was queued. A steer that followed its
		// message only from then on would miss the run taking it, and wait until
		// the subagent stops or tell the host the message was lost.
		const { probe, roster } = await startSubagent();
		await probe.promptWhenSteerQueued(id, "Submit your result.");

		expect(await handleRpcSteerSubagent(roster, id, text)).toBeUndefined();

		expect(await timesDelivered(probe)).toBe(1);
		expect((await probe.settled(id)).steering).toEqual([]);
	}, 60_000);

	it("answers an error at once, leaving no subscription, when the worker dies while the take-back waits on it", async () => {
		// Regression: the subagent's worker dies while the steer's take-back waits
		// there; a steer that waited on the lost reply would hold the host's
		// command, and the RPC shutdown that drains it, for good.
		const { worker, probe, roster, remote } = await startSubagent();
		await probe.holdNextModelCall(id);
		await probe.watchTakeBacks(id);
		const shutdown = new AbortController();
		const live = liveSubscriptions(roster, shutdown.signal);
		const answer = handleRpcSteerSubagent(roster, id, text, shutdown.signal);
		await steerQueued(probe);
		const prompting = remote.prompt("Submit your result.");
		await probe.modelCallHeld();
		shutdown.abort();
		await probe.takeBackReceived();

		worker.terminate("killed by test");

		await expect(prompting).rejects.toThrow(worker.threadId);
		expect(await answer).toBe(notDelivered);
		expect(live).toEqual({ roster: 0, registry: 0, shutdown: 0 });
	}, 60_000);

	it("answers an error at once, leaving no subscription, when the session is disposed while the take-back waits on it", async () => {
		// Regression: the subagent's session is disposed on its worker while the
		// steer's take-back waits there for the run that holds the steer; the
		// disposal ends that run before its model call, and a take-back that
		// waited only for the run to take the steer would never answer, holding
		// the host's command and the RPC shutdown that drains it.
		const { probe, roster, remote } = await startSubagent();
		await probe.holdNextModelCall(id);
		await probe.watchTakeBacks(id);
		const shutdown = new AbortController();
		const live = liveSubscriptions(roster, shutdown.signal);
		const answer = handleRpcSteerSubagent(roster, id, text, shutdown.signal);
		await steerQueued(probe);
		const prompting = remote.prompt("Submit your result.");
		await probe.modelCallHeld();
		shutdown.abort();
		await probe.takeBackReceived();

		await probe.disposeLocal(id);
		await Promise.allSettled([prompting]);

		const answered = (await answer) ?? "success";
		expect([`Subagent's run ended before the message reached it: ${id}`, notDelivered]).toContain(answered);
		expect(live).toEqual({ roster: 0, registry: 0, shutdown: 0 });
	}, 60_000);
});
