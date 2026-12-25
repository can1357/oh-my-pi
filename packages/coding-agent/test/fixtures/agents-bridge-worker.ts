/**
 * Subagent worker entry for the agents-bridge tests: the real link wiring of
 * `subagent-worker-entry` with only the identity and agents services, plus a
 * probe service that hands the test functions driving real `AgentSession`s
 * homed on this worker.
 */
import { MessagePort, parentPort } from "node:worker_threads";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Effort } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import type { EffectiveExtensionRoots } from "../../src/capability/types";
import { IrcBus } from "../../src/irc/bus";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "../../src/registry/agent-registry";
import { AgentSession } from "../../src/session/agent-session";
import type { AiuTotals } from "../../src/session/aiu-billing";
import { AuthStorage } from "../../src/session/auth-storage";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import { attachIrcWakeTurnMonitor } from "../../src/task/executor";
import { isThreadId, setCurrentThreadId } from "../../src/thread/identity";
import { PeerAgentSession } from "../../src/thread/peer-agent-session";
import type { SubagentWorkerInit, SubagentWorkerReady, WorkerThreadLink } from "../../src/thread/protocol";
import { type RpcFrame, RpcLink } from "../../src/thread/rpc";
import type { ThreadService } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { asyncJobsThreadService } from "../../src/thread/services/async-jobs";
import { RemoteAsyncJobManager } from "../../src/thread/services/async-jobs-remote";
import { identityThreadService } from "../../src/thread/services/identity";

/** What a worker-side peer handle reports about a session homed elsewhere. */
export interface PeerReport {
	isPeer: boolean;
	key: string;
	isStreaming: boolean;
	messageCount: number;
	sessionFile: string | undefined;
	canonical: boolean;
	casBySession: boolean;
}

/** Identity and run options of a test worker session. */
export interface AgentsProbeOpenOptions {
	/** Persist the session under this directory (its transcript becomes the registered session file). */
	sessionDir?: string;
	/** Extension-root policy the session inherits (a main function, as a worker spawn's). */
	extensionRoots?: () => EffectiveExtensionRoots;
	sessionFile?: string;
	gated?: boolean;
	monitored?: boolean;
	parentId?: string;
	parentSessionKey?: string;
}

/** Operations the test drives on the worker. */
export interface AgentsProbe {
	threadId(): Promise<string>;
	/** Build a real session (mock model) and register it as `id` in the (remote) registry. */
	open(id: string, options: AgentsProbeOpenOptions): Promise<string>;
	/** What the worker-homed session of `id` itself reports: tree-inclusive credits and extension roots. */
	localSpend(id: string): Promise<{ aiu: AiuTotals | undefined; extensionRoots: EffectiveExtensionRoots }>;
	/** Run a prompt and report the actual model and effort passed to its provider. */
	prompt(id: string, text: string): Promise<ProviderSelection | undefined>;
	/** Emit a tool call on a specific session, even after another session takes its id. */
	toolCall(key: string, toolName: string): Promise<void>;
	/** Let gated model calls answer. */
	openGate(): Promise<void>;
	/** Rewrite the second message's text through `replaceMessages`, keeping the first and last objects (as pruning does). */
	rewriteInterior(id: string, text: string): Promise<void>;
	/** Custom message types of the local session's transcript. */
	localCustomTypes(id: string): Promise<string[]>;
	/** Keep the current ref object for `id`. */
	grab(id: string): Promise<number>;
	/** CAS `setStatus` with the grabbed ref, then with a fresh one. */
	cas(id: string, status: "idle" | "running"): Promise<{ grabbed: boolean; fresh: boolean; canonical: boolean }>;
	/** Read a session homed elsewhere through its peer handle. */
	peer(id: string): Promise<PeerReport>;
	/** Subscribe to events and run state of the session of `id` through its peer handle. */
	peerSubscribe(id: string): Promise<void>;
	/** Prompt the session of `id` through its peer handle (main routes it to the home thread). */
	peerPrompt(id: string, text: string): Promise<{ accepted: boolean }>;
	/** Event types and run states the peer subscriptions received. */
	peerSeen(): Promise<{ events: string[]; runStates: string[] }>;
	/**
	 * Adopt `id` into the main lifecycle with a reviver that builds a fresh session here; with
	 * `holdRelease` its release hook, with `holdRevive` its reviver, waits for {@link releaseTeardown}.
	 */
	adopt(
		id: string,
		options?: { holdRelease?: boolean; holdRevive?: boolean; onAdopting?: (agent: AgentRef) => void },
	): Promise<void>;
	/** Release `id` through the worker's lifecycle proxy; resolves once its release hook has run. */
	release(id: string): Promise<boolean>;
	/** Held disposes, release hooks and revives waiting for {@link releaseTeardown}. */
	held(): Promise<number>;
	/** Release hooks of unheld adoptions that ran. */
	hookRuns(): Promise<string[]>;
	/** How many held release hooks and revives saw the `wait` main passed them abort. */
	abortsSeen(): Promise<number>;
	/** Whether the local session of `key` was disposed. */
	disposed(key: string): Promise<boolean>;
	/** Hold the dispose of the local session of `id` before it closes its session file, after `closed` went out. */
	holdDispose(id: string): Promise<void>;
	/** Let held disposes and release hooks finish. */
	releaseTeardown(): Promise<void>;
	/** Whether the worker's lifecycle proxy manages the worker's registry proxy. */
	manages(): Promise<boolean>;
	/** Attach a bus receiver for `id` here that records message bodies, refusing `"refuse"`. */
	receive(id: string): Promise<void>;
	/** Bodies the receiver of `id` took. */
	received(id: string): Promise<string[]>;
	/** Attach a bus receiver for `id` here whose deliveries wait for {@link releaseTeardown}. */
	receiveHeld(id: string): Promise<void>;
	/** Register a job without `outputs` on `manager` (main's) whose body ignores abort until {@link releaseTeardown}. */
	startJob(manager: unknown): Promise<void>;
}

/** Test-only boot globals of the probe service. */
export interface AgentsProbeGlobals {
	ready(probe: AgentsProbe): void;
}

const port = parentPort;
if (!port) throw new Error("fixture must run in a worker");

interface ProviderSelection {
	model: string;
	effort: Effort | undefined;
}

const selections = new Map<string, ProviderSelection>();
const sessions = new Map<string, AgentSession>();
const byKey = new Map<string, AgentSession>();
const grabbed = new Map<string, AgentRef>();
const peerSeen: { events: string[]; runStates: string[] } = { events: [], runStates: [] };
let threadName = "";
let gate = Promise.withResolvers<void>();
let gateOpen = false;
const teardownGate = Promise.withResolvers<void>();
let heldTeardowns = 0;
let abortsSeen = 0;
const hookRuns: string[] = [];

async function heldUntilReleased(wait?: AbortSignal): Promise<void> {
	if (wait?.aborted) abortsSeen++;
	else wait?.addEventListener("abort", () => abortsSeen++, { once: true });
	heldTeardowns++;
	try {
		await teardownGate.promise;
	} finally {
		heldTeardowns--;
	}
}

async function makeSession(id: string, gated: boolean, options: AgentsProbeOpenOptions = {}): Promise<AgentSession> {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("bundled model missing");
	const mock = createMockModel({
		handler: async () => {
			if (gated && !gateOpen) await gate.promise;
			return { content: ["Done"] };
		},
	});
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [] },
		convertToLlm,
		streamFn: (model, context, options) => {
			selections.set(id, { model: model.id, effort: options?.reasoning });
			return mock.stream(model, context, options);
		},
	});
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	const session = new AgentSession({
		agent,
		sessionManager: options.sessionDir
			? SessionManager.create(options.sessionDir, options.sessionDir)
			: SessionManager.inMemory(),
		extensionRoots: options.extensionRoots,
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage),
		agentId: id,
	});
	sessions.set(id, session);
	byKey.set(session.instanceKey, session);
	return session;
}

function local(id: string): AgentSession {
	const session = sessions.get(id);
	if (!session) throw new Error(`no local session ${id}`);
	return session;
}

const receivedBodies = new Map<string, string[]>();

const probe: AgentsProbe = {
	threadId: async () => threadName,
	receive: async id => {
		const bodies: string[] = [];
		receivedBodies.set(id, bodies);
		IrcBus.global().attachReceiver(id, message => {
			if (message.body === "refuse") throw new Error("refused in worker");
			bodies.push(message.body);
		});
	},
	received: async id => receivedBodies.get(id) ?? [],
	receiveHeld: async id => {
		IrcBus.global().attachReceiver(id, () => heldUntilReleased());
	},
	startJob: async manager => {
		if (!(manager instanceof RemoteAsyncJobManager)) throw new Error("expected a remote job manager");
		manager.register("extension", "held", () => heldUntilReleased().then(() => "done"), { ownerId: "Held" });
	},
	open: async (id, options) => {
		const session = await makeSession(id, options.gated === true, options);
		const registry = AgentRegistry.global();
		registry.register({
			id,
			displayName: id,
			kind: "sub",
			parentId: options.parentId,
			parentSessionKey: options.parentSessionKey,
			session,
			sessionFile: options.sessionFile ?? session.sessionFile ?? null,
			status: "idle",
		});
		registry.syncSessionStatus(id, session);
		if (options.monitored) {
			attachIrcWakeTurnMonitor(session, {
				id,
				agent: { name: id, description: "test", systemPrompt: "test", source: "bundled" },
			});
		}
		return session.instanceKey;
	},
	localSpend: async id => ({
		aiu: local(id).getSessionStats().aiu,
		extensionRoots: local(id).effectiveExtensionRoots,
	}),
	prompt: async (id, text) => {
		selections.delete(id);
		await local(id).prompt(text);
		return selections.get(id);
	},
	toolCall: async (key, toolName) => {
		const session = byKey.get(key);
		if (!session) throw new Error(`no session ${key}`);
		const call = { toolCallId: `${key}-${toolName}`, toolName };
		session.agent.emitExternalEvent({ type: "tool_execution_start", ...call, args: {} });
		session.agent.emitExternalEvent({ type: "tool_execution_end", ...call, result: { content: [] } });
	},
	rewriteInterior: async (id, text) => {
		const session = local(id);
		const messages = [...session.messages];
		const interior = messages[1];
		if (messages.length < 3 || interior?.role !== "assistant") throw new Error("need [user, assistant, …] history");
		messages[1] = { ...interior, content: [{ type: "text", text }] };
		session.agent.replaceMessages(messages);
	},
	openGate: async () => {
		gateOpen = true;
		gate.resolve();
		gate = Promise.withResolvers<void>();
	},
	localCustomTypes: async id =>
		local(id).messages.flatMap(message => (message.role === "custom" ? [message.customType] : [])),
	grab: async id => {
		const ref = AgentRegistry.global().get(id);
		if (!ref) throw new Error(`no ref ${id}`);
		grabbed.set(id, ref);
		return ref.generation;
	},
	cas: async (id, status) => {
		const registry = AgentRegistry.global();
		const old = grabbed.get(id);
		if (!old) throw new Error(`nothing grabbed for ${id}`);
		const grabbedOk = registry.setStatus(id, status, old);
		const fresh = registry.get(id);
		const freshOk = fresh ? registry.setStatus(id, status, fresh) : false;
		return { grabbed: grabbedOk, fresh: freshOk, canonical: fresh === registry.get(id) };
	},
	peer: async id => {
		const registry = AgentRegistry.global();
		const session = registry.get(id)?.session;
		if (!session) throw new Error(`no session for ${id}`);
		return {
			isPeer: session instanceof PeerAgentSession,
			key: session.instanceKey,
			isStreaming: session.isStreaming,
			messageCount: session.messages.length,
			sessionFile: session.sessionFile,
			canonical: session === registry.get(id)?.session,
			casBySession: registry.setStatus(id, "idle", session),
		};
	},
	peerSubscribe: async id => {
		const session = AgentRegistry.global().get(id)?.session;
		if (!session) throw new Error(`no session for ${id}`);
		session.subscribe(event => peerSeen.events.push(event.type));
		session.subscribeRunState(state => peerSeen.runStates.push(state));
	},
	peerPrompt: async (id, text) => {
		const session = AgentRegistry.global().get(id)?.session;
		if (!session) throw new Error(`no session for ${id}`);
		return { accepted: await session.prompt(text) };
	},
	peerSeen: async () => ({ events: [...peerSeen.events], runStates: [...peerSeen.runStates] }),
	adopt: async (id, options) => {
		const registry = AgentRegistry.global();
		const ref = registry.get(id);
		if (!ref) throw new Error(`no ref ${id}`);
		options?.onAdopting?.(ref);
		AgentLifecycleManager.global().adopt(
			id,
			{
				idleTtlMs: 0,
				revive: async (_expected, wait) => {
					if (options?.holdRevive) await heldUntilReleased(wait);
					return makeSession(id, false);
				},
				onRelease: options?.holdRelease ? heldUntilReleased : async () => void hookRuns.push(id),
			},
			ref,
		);
	},
	release: id => AgentLifecycleManager.global().release(id),
	held: async () => heldTeardowns,
	hookRuns: async () => [...hookRuns],
	abortsSeen: async () => abortsSeen,
	holdDispose: async id => {
		const manager = local(id).sessionManager;
		const close = manager.close.bind(manager);
		manager.close = async () => {
			await heldUntilReleased();
			await close();
		};
	},
	releaseTeardown: async () => teardownGate.resolve(),
	disposed: async key => {
		const session = byKey.get(key);
		if (!session) throw new Error(`no session ${key}`);
		return session.isDisposed;
	},
	manages: async () => AgentLifecycleManager.global().manages(AgentRegistry.global()),
};

function isProbeGlobals(value: unknown): value is AgentsProbeGlobals {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "ready") === "function";
}

const probeService: ThreadService = {
	name: "agents-probe",
	boot(globals) {
		if (!isProbeGlobals(globals)) throw new Error("probe globals missing");
		globals.ready(probe);
	},
};

const services: readonly ThreadService[] = [
	identityThreadService,
	agentsThreadService,
	asyncJobsThreadService,
	probeService,
];

function isInit(value: unknown): value is SubagentWorkerInit {
	return (
		typeof value === "object" &&
		value !== null &&
		Reflect.get(value, "type") === "subagent-worker-init" &&
		isThreadId(Reflect.get(value, "threadId")) &&
		Reflect.get(value, "replyPort") instanceof MessagePort &&
		Reflect.get(value, "counter") instanceof SharedArrayBuffer
	);
}

function isFrame(value: unknown): value is RpcFrame {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "t") === "string";
}

let frameHandler: ((frame: RpcFrame) => void) | undefined;

port.on("message", (message: unknown) => {
	if (!frameHandler) {
		if (!isInit(message)) return;
		threadName = message.threadId;
		setCurrentThreadId(message.threadId);
		const link: WorkerThreadLink = new RpcLink(
			{
				send: frame => port.postMessage(frame),
				listen: handler => {
					frameHandler = handler;
					return () => {
						frameHandler = undefined;
					};
				},
			},
			{
				name: `${message.threadId}↔main`,
				sync: { port: message.replyPort, counter: new Int32Array(message.counter) },
			},
		);
		for (const service of services) service.installWorker?.(link);
		link.handle("boot", async globals => {
			for (const service of services) await service.boot?.(globals[service.name], link);
		});
		link.handle("ping", nonce => nonce);
		const ready: SubagentWorkerReady = { type: "subagent-worker-ready" };
		port.postMessage(ready);
		return;
	}
	if (isFrame(message)) frameHandler(message);
});
