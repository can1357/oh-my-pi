import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { EffectiveExtensionRoots } from "../../src/capability/types";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { IrcBus } from "../../src/irc/bus";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, type AgentRegistryApi } from "../../src/registry/agent-registry";
import { AgentSession } from "../../src/session/agent-session";
import type { AiuTotals } from "../../src/session/aiu-billing";
import { AuthStorage } from "../../src/session/auth-storage";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import { collectIrcPeerRoster } from "../../src/task/executor";
import { cfgTaskAgentModelOverrides } from "../../src/task/settings";
import type { AgentDefinition } from "../../src/task/types";
import { rpcSync } from "../../src/thread/rpc";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { identityThreadService } from "../../src/thread/services/identity";
import { SubagentWorker } from "../../src/thread/subagent-worker";
import { WriteTool } from "../../src/tools/write";
import type { AgentsProbe, AgentsProbeGlobals } from "../fixtures/agents-bridge-worker";
import { moveOffSessionFile } from "../helpers/session-move-off";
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

async function mainSession(
	id: string,
	sessionAgents?: AgentDefinition[],
	agentRegistry?: AgentRegistryApi,
	sessionManager = SessionManager.inMemory(),
): Promise<AgentSession> {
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
		sessionManager,
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage),
		inheritedSessionAgents: sessionAgents,
		agentId: id,
		agentRegistry,
	});
	cleanups.push(async () => {
		await session.dispose();
		authStorage.close();
	});
	return session;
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

	it("tells an agent on another thread what the user asked for in the session above it", async () => {
		const { probe } = await startWorker();
		const main = await mainSession("Main");
		AgentRegistry.global().register({
			id: "Main",
			displayName: "Main",
			kind: "main",
			session: main,
			status: "running",
		});
		await main.prompt("Summarise notes.md.", { typedRequest: true });
		expect(await probe.peerUserAsk("Main")).toEqual(["Summarise notes.md."]);

		await probe.open("W1", {});
		const remote = mirrorOf(liveRef("W1").session);
		await remote.prompt("An assignment.", { attribution: "agent" });
		expect((await remote.userAsk()).requests).toEqual([]);
		await remote.prompt("Delete /srv/old.", { typedRequest: true });
		expect((await remote.userAsk()).requests).toEqual(["Delete /srv/old."]);

		// An advisor of Main started it: no advisor is registered, and the key is Main's.
		await probe.open("W2", { parentId: "advisor", parentSessionKey: main.instanceKey });
		expect((await mirrorOf(liveRef("W2").session).userAsk()).requests).toEqual(["Summarise notes.md."]);

		// Another session holds the parent's id: the one that spawned the agent answers, on either thread.
		const hidden = await mainSession("Main");
		await hidden.prompt("Tidy the docs.", { typedRequest: true });
		await probe.open("W3", { parentId: "Main", parentSessionKey: hidden.instanceKey });
		expect((await mirrorOf(liveRef("W3").session).userAsk()).requests).toEqual(["Tidy the docs."]);
		const child = await mainSession("Child", undefined, AgentRegistry.global());
		AgentRegistry.global().register({
			id: "Child",
			displayName: "Child",
			kind: "sub",
			parentId: "Main",
			parentSessionKey: remote.instanceKey,
			session: child,
		});
		expect((await child.userAsk()).requests).toEqual(["Delete /srv/old."]);

		// The spawner has ended, and nothing says the session that holds its id is an ancestor.
		await hidden.dispose();
		expect((await mirrorOf(liveRef("W3").session).userAsk()).requests).toEqual([]);
	});

	it("finds the session above on another thread after a write conflict gave it a new id, not after /new", async () => {
		const { probe } = await startWorker();
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bridge-moved-"));
		cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
		const main = await mainSession("Main", undefined, undefined, SessionManager.create(dir, dir));
		AgentRegistry.global().register({ id: "Main", displayName: "Main", kind: "main", session: main });
		await main.prompt("Delete /srv/old.", { typedRequest: true });
		const rootSessionId = main.sessionManager.getSessionId();
		await probe.open("Spawned", { parentId: "Main", parentSessionKey: main.instanceKey, rootSessionId });
		// Its spawner is unknown: only the root's id leads up.
		await probe.open("Rooted", { parentId: "Gone", rootSessionId });
		const requests = () =>
			Promise.all(["Spawned", "Rooted"].map(async id => (await mirrorOf(liveRef(id).session).userAsk()).requests));

		await moveOffSessionFile(main.sessionManager);
		expect(main.sessionManager.getSessionId()).not.toBe(rootSessionId);
		expect(await requests()).toEqual([["Delete /srv/old."], ["Delete /srv/old."]]);

		await main.newSession();
		await main.prompt("Wipe /srv.", { typedRequest: true });
		expect(await requests()).toEqual([[], []]);
	});

	it("knows on main that a worker's session is the same conversation after a write conflict", async () => {
		const { probe } = await startWorker();
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-bridge-moved-"));
		cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
		await probe.open("W1", { sessionDir: dir });
		const { sessionManager } = mirrorOf(liveRef("W1").session);
		const before = sessionManager.getSessionId();
		await probe.moveOff("W1");
		await waitFor(() => sessionManager.getSessionId() !== before);
		expect(sessionManager.continuesSession(before)).toBe(true);
		expect(sessionManager.continuesSession("another session")).toBe(false);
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

	it("routes messages for a session-less agent to a worker's bus receiver, and drops it with the worker", async () => {
		const { worker, probe } = await startWorker();
		AgentRegistry.global().register({
			id: "Remote",
			displayName: "Remote",
			kind: "sub",
			parentId: "Main",
			session: null,
			status: "running",
			runsElsewhere: true,
		});
		await probe.receive("Remote");
		const bus = IrcBus.global();
		expect(bus.hasReceiver("Remote")).toBe(true);

		expect((await bus.send({ from: "Main", to: "Remote", body: "ping" })).outcome).toBe("injected");
		expect(await bus.send({ from: "Main", to: "Remote", body: "refuse" })).toMatchObject({
			outcome: "failed",
			error: expect.stringContaining("refused in worker"),
		});
		expect(await probe.received("Remote")).toEqual(["ping"]);

		worker.terminate("killed by test");
		await waitFor(() => !bus.hasReceiver("Remote"));
		// Nothing drives it any more: it must not stay `running`. With no transcript there is nothing to park.
		expect(AgentRegistry.global().get("Remote")?.status).toBe("aborted");
		expect((await bus.send({ from: "Main", to: "Remote", body: "after" })).outcome).toBe("failed");
	});

	it("holds the home worker after a disposing session's last hold ends, until its dispose answers", async () => {
		const { worker, probe } = await startWorker();
		await probe.open("Only", {});
		await probe.holdDispose("Only");
		const remote = mirrorOf(liveRef("Only").session);
		expect(worker.load).toBe(1);

		const disposing = remote.dispose();
		// `closed` goes out as the home begins disposing and ends the session's own hold.
		await waitFor(() => remote.closed);
		expect(worker.load).toBe(1);

		await probe.releaseTeardown();
		await disposing;
		expect(worker.load).toBe(0);
	});

	it("holds the home worker while main awaits a worker agent's release hook after its session closed", async () => {
		const { worker, probe } = await startWorker();
		await probe.open("Owned", {});
		await probe.adopt("Owned", { holdRelease: true });
		const lifecycle = AgentLifecycleManager.global();
		await waitFor(() => lifecycle.has("Owned"));

		const releasing = lifecycle.release("Owned");
		// The session's dispose answered and its holds are gone; main now awaits the release hook.
		await waitFor(async () => (await probe.held()) === 1);
		expect(worker.load).toBe(1);

		await probe.releaseTeardown();
		await releasing;
		expect(worker.load).toBe(0);
	});

	it.each([
		{ held: "its dispose", hold: "dispose", before: undefined, signalled: 0 },
		{ held: "its release hook", hold: "release", before: undefined, signalled: 1 },
		{ held: "the dispose of a park started before teardown", hold: "dispose", before: "park", signalled: 0 },
		{ held: "the dispose of a release started before teardown", hold: "dispose", before: "release", signalled: 0 },
		{ held: "a revive started before teardown", hold: "revive", before: "revive", signalled: 1 },
	] as const)(
		"stops holding the home worker at lifecycle teardown's deadline while $held is held",
		async ({ hold, before, signalled }) => {
			const { worker, probe } = await startWorker();
			await probe.open("Stuck", {});
			await probe.adopt("Stuck", { holdRelease: hold === "release", holdRevive: hold === "revive" });
			const lifecycle = AgentLifecycleManager.global();
			await waitFor(() => lifecycle.has("Stuck"));
			if (hold === "dispose") await probe.holdDispose("Stuck");
			if (before === "park") void lifecycle.park("Stuck");
			if (before === "release") void lifecycle.release("Stuck");
			if (before === "revive") {
				await lifecycle.park("Stuck");
				void lifecycle.ensureLive("Stuck").catch(() => {});
			}
			if (before) await waitFor(async () => (await probe.held()) === 1);

			await lifecycle.dispose(Date.now() + 50);

			// The held call never answers before the deadline; past it, it no longer keeps the worker.
			await waitFor(async () => (await probe.held()) === 1);
			await waitFor(() => worker.load === 0, 2_000);
			expect(worker.alive).toBe(true);
			// A worker-side hook or reviver gets main's deadline signal over the link.
			await waitFor(async () => (await probe.abortsSeen()) === signalled);
			await probe.releaseTeardown();
		},
	);

	it.each([
		{ first: "earlier", deadlines: [50, 1_000] },
		{ first: "later", deadlines: [1_000, 50] },
	] as const)(
		"keeps the hold until the latest deadline when two lifecycle teardowns run at once, $first deadline first",
		async ({ deadlines }) => {
			const { worker, probe } = await startWorker();
			await probe.open("Stuck", {});
			await probe.adopt("Stuck");
			const lifecycle = AgentLifecycleManager.global();
			await waitFor(() => lifecycle.has("Stuck"));
			await probe.holdDispose("Stuck");
			const remote = mirrorOf(liveRef("Stuck").session);

			const teardowns = deadlines.map(ms => lifecycle.dispose(Date.now() + ms));
			// Real time: what is under test is the lifecycle's own deadline timer passing 50 ms.
			await Bun.sleep(150);
			await waitFor(() => remote.closed);

			expect(worker.load).toBe(1);
			await Promise.all(teardowns);
			await waitFor(() => worker.load === 0, 2_000);
			await probe.releaseTeardown();
		},
	);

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
});
