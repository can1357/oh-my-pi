/**
 * Agent registry, awaits, lifecycle, IRC bus, and agent sessions across
 * subagent worker links.
 *
 * Main side, per worker:
 * - exports the main `AgentRegistry` and `IrcBus` by reference, and serves
 *   `AgentLifecycleManager` calls on the global manager as it is at each call;
 *   the worker installs proxies as its globals (see `./agents-remote`).
 *   Forwarding subscriptions, awaits holds, and IRC waits a worker opens are
 *   tracked and dropped when it dies.
 * - exports a session bridge: the worker's publishers report sessions homed
 *   there (main keeps one `RemoteAgentSession` per open session, strongly,
 *   and retains the worker while any is open or a command main awaits on one
 *   is in flight, until the agent lifecycle stops waiting at its teardown
 *   deadline), and the worker's peer handles
 *   read and command sessions homed elsewhere through it.
 * - on worker death: adoptions carrying that worker's revivers are dropped
 *   (the next `ensureLive` cold-revives through the persisted factory), the
 *   launch reservations it took are released, every registry ref holding a
 *   session homed there is detached and turns `parked` (session file on disk)
 *   or `aborted`, and the mirrors close, so in-flight commands reject with an
 *   error naming the worker.
 *
 * Worker side: proxies installed with `installGlobal`, the bridge handed to
 * peer handles, and a `SessionPublisher` for every session constructed here.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { IrcBus } from "../../irc/bus";
import { type AdoptOptions, type AgentReviver, AgentLifecycleManager } from "../../registry/agent-lifecycle";
import { AgentRegistry, type RegistryListener } from "../../registry/agent-registry";
import { PromptDroppedError, SessionBusyError } from "../../session/agent-session";
import type { WorkerThreadLink } from "../protocol";
import { installPeerBridge } from "../peer-agent-session";
import { RemoteAgentSession, SessionHostClient } from "../remote-agent-session";
import { isRpcProxy, registerRpcError, type RpcServe, rpcSync } from "../rpc";
import type { ThreadService, WorkerPeer } from "../services";
import { holdRemoteSession, onLocalSessionRegistered, releaseRemoteSession } from "../session-directory";
import {
	readSessionFields,
	SessionBridgeClient,
	type SessionBridgeProtocol,
	type SessionHostProtocol,
	type SessionOpened,
	toWireData,
} from "../session-mirror";
import { SESSION_HOST_SERVE, SessionPublisher } from "../session-publisher";
import {
	AGENT_LIFECYCLE_KIND,
	AGENT_REGISTRY_KIND,
	AGENT_SESSION_BRIDGE_KIND,
	AGENT_SESSION_HOST_KIND,
	type AgentLifecycleProtocol,
	type AgentRegistryProtocol,
	IRC_BUS_KIND,
	type IrcBusProtocol,
} from "./agents-protocol";
import { RemoteAgentLifecycle, RemoteAgentRegistry, RemoteIrcBus } from "./agents-remote";
import { ownWorkerToolScope } from "./integrations";
import { trackWorkerSubscription } from "./support";

/** Boot globals of {@link agentsThreadService}: main's singletons and this worker's session bridge. */
export interface AgentsThreadGlobals {
	readonly registry: AgentRegistry;
	readonly lifecycle: AgentLifecycleManager;
	readonly bus: IrcBus;
	readonly bridge: MainSessionBridge;
}

/**
 * Run `call`, holding `peer`'s worker (and its idle shutdown off) until it settles, or until
 * `wait` aborts: the caller stopped waiting, and the answer may never come.
 */
async function holdingWorker<R>(peer: WorkerPeer, call: () => Promise<R>, wait?: AbortSignal): Promise<R> {
	const release = peer.retain?.();
	if (release && wait) {
		if (wait.aborted) release();
		else wait.addEventListener("abort", release, { once: true });
	}
	try {
		return await call();
	} finally {
		if (release) wait?.removeEventListener("abort", release);
		release?.();
	}
}

function registerSessionErrors(): void {
	registerRpcError("PromptDroppedError", message => Object.assign(new PromptDroppedError(), { message }));
	registerRpcError("SessionBusyError", message => Object.assign(new SessionBusyError("continue"), { message }));
}

// ─────────────────────────────────────────────────────────────────────────────
// Main side
// ─────────────────────────────────────────────────────────────────────────────

interface OpenSession {
	readonly session: RemoteAgentSession;
	readonly release: () => void;
}

/**
 * Main-side endpoint of one worker's sessions: mirrors of the sessions homed
 * there, and the peer surface for sessions homed elsewhere. Also the
 * per-worker ledger of everything that must end when the worker dies.
 */
export class MainSessionBridge {
	readonly #peer: WorkerPeer;
	readonly #open = new Map<string, OpenSession>();
	readonly #subscriptions = new Set<() => void>();
	readonly #revivers = new Set<{ lifecycle: AgentLifecycleManager; id: string; revive: AgentReviver }>();
	/** Launch reservations this worker took and has not released, by id. */
	readonly #launches = new Map<string, { registry: AgentRegistry; token: string }>();
	/** Aborts IRC waits the worker parked on main. */
	readonly exited = new AbortController();

	constructor(peer: WorkerPeer) {
		this.#peer = peer;
	}

	/** Worker the bridge serves. */
	get threadId(): WorkerPeer["threadId"] {
		return this.#peer.threadId;
	}

	/** Mirror of the open session `key` homed on this worker. */
	session(key: string): RemoteAgentSession | undefined {
		return this.#open.get(key)?.session;
	}

	/**
	 * A publisher opened a session: create and hold its canonical mirror, and make its agent the owner of the MCP
	 * tool view the worker opened for it (the session's id), whose grants the worker's exit keeps on the record.
	 */
	opened(opened: SessionOpened): void {
		if (!(opened.host instanceof SessionHostClient)) throw new Error("Session opened without a host");
		const session = new RemoteAgentSession({
			key: opened.key,
			home: this.#peer.threadId,
			agentId: opened.agentId,
			host: opened.host,
			state: opened.state,
			messages: opened.messages,
			modelRegistry: opened.modelRegistry,
			asyncJobManager: opened.asyncJobManager,
			agentRegistry: opened.agentRegistry,
			retainHome: () => this.#peer.retain?.() ?? (() => {}),
		});
		holdRemoteSession(opened.key, session);
		this.#open.set(opened.key, { session, release: this.#peer.retain?.() ?? (() => {}) });
		if (opened.agentId !== undefined) ownWorkerToolScope(this.#peer.link, opened.state.sessionId, opened.agentId);
	}

	/** A publisher closed its session (dispose began). */
	closed(key: string, reason = "disposed"): void {
		const open = this.#open.get(key);
		if (!open) return;
		this.#open.delete(key);
		releaseRemoteSession(key);
		open.session.close(reason);
		open.release();
	}

	/**
	 * Keep `stop` until it runs or the worker dies; returns it marked sync so
	 * the worker can unsubscribe without a round trip of its own.
	 */
	track(stop: () => void): () => void {
		return trackWorkerSubscription(this.#subscriptions, stop);
	}

	/**
	 * Wrap a worker function as a main-side listener: delivery is async, and a
	 * failed delivery (closed link, collected receiver) ends the subscription.
	 */
	forward<A extends unknown[]>(
		deliver: (...args: A) => unknown,
		subscribe: (listener: (...args: A) => void) => () => void,
	): () => void {
		let stop: () => void = () => {};
		const listener = (...args: A): void => {
			Promise.resolve(deliver(...args)).catch(() => stop());
		};
		stop = this.track(subscribe(listener));
		return stop;
	}

	/** Live worker revivers adopted on main; test seam for ledger bounds. */
	get reviverCount(): number {
		return this.#revivers.size;
	}

	/**
	 * Record a reviver this worker handed to `lifecycle` for `id`; returns the adopt options
	 * to pass on, whose reviver, and release hook when it runs on the worker, hold the worker
	 * (and its idle shutdown off) while they run: main awaits the release hook after the agent's
	 * session closed and gave up its own hold. A hook of main's own that came back through the
	 * link runs here and needs no hold. The record is dropped when the adoption lets go of the reviver.
	 */
	adopted(lifecycle: AgentLifecycleManager, id: string, opts: AdoptOptions): AdoptOptions {
		const peer = this.#peer;
		const onRelease = opts.onRelease;
		const held =
			onRelease && isRpcProxy(onRelease)
				? { ...opts, onRelease: (wait?: AbortSignal) => holdingWorker(peer, () => onRelease(wait), wait) }
				: opts;
		const revive = held.revive;
		if (!revive) return held;
		const heldRevive: AgentReviver = (expected, wait) => holdingWorker(peer, () => revive(expected, wait), wait);
		const entry = { lifecycle, id, revive: heldRevive };
		this.#revivers.add(entry);
		const revivers = this.#revivers;
		const onReviverDropped = opts.onReviverDropped;
		return {
			...held,
			revive: heldRevive,
			onReviverDropped: () => {
				revivers.delete(entry);
				onReviverDropped?.();
			},
		};
	}

	/**
	 * Reserve `id` in `registry` for a launch on this worker (see {@link AgentRegistry.reserveLaunch}); a new
	 * reservation is kept here until the worker releases it or exits.
	 */
	reserveLaunch(registry: AgentRegistry, id: string, token?: string): string | undefined {
		const reserved = registry.reserveLaunch(id, token);
		if (reserved !== undefined && token === undefined) this.#launches.set(id, { registry, token: reserved });
		return reserved;
	}

	/** Release this worker's launch reservation of `id` when `token` holds it. */
	releaseLaunch(registry: AgentRegistry, id: string, token: string): void {
		registry.releaseLaunch(id, token);
		if (this.#launches.get(id)?.token === token) this.#launches.delete(id);
	}

	/** The worker died: see the module doc for the ordering. */
	exit(reason: string): void {
		this.exited.abort(new Error(`Subagent worker ${this.#peer.threadId} exited: ${reason}`));
		// oxlint-disable-next-line unicorn/no-useless-spread -- snapshot: the loop body may add or remove subscriptions
		for (const stop of [...this.#subscriptions]) {
			try {
				stop();
			} catch (error) {
				logger.debug("Dropping a dead worker's subscription failed", { error: String(error) });
			}
		}
		const revivers = [...this.#revivers];
		this.#revivers.clear();
		for (const { lifecycle, id, revive } of revivers) lifecycle.forgetReviver(id, revive);
		for (const [id, launch] of this.#launches) launch.registry.releaseLaunch(id, launch.token);
		this.#launches.clear();
		const registry = AgentRegistry.global();
		for (const ref of registry.list()) {
			const session = ref.session;
			if (!(session instanceof RemoteAgentSession) || session.home !== this.#peer.threadId) continue;
			registry.detachSession(ref.id, ref);
			if (ref.status !== "aborted") registry.setStatus(ref.id, ref.sessionFile ? "parked" : "aborted", ref);
		}
		const why = `worker ${this.#peer.threadId} exited: ${reason}`;
		// oxlint-disable-next-line unicorn/no-useless-spread -- snapshot: the loop body may add or remove open channels
		for (const key of [...this.#open.keys()]) this.closed(key, why);
	}
}

/** Publisher notifications for this worker's sessions, and peer reads/commands main routes to a session's home. */
function serveBridge(): RpcServe<MainSessionBridge, SessionBridgeProtocol> {
	return {
		opened: (bridge, opened) => bridge.opened(opened),
		patch: (bridge, key, patch) => bridge.session(key)?.applyPatch(patch),
		messages: (bridge, key, delta) => bridge.session(key)?.applyMessages(delta),
		event: (bridge, key, event, tokenRate) => bridge.session(key)?.applyEvent(event, tokenRate),
		streamEvents: (bridge, key, events) => {
			const session = bridge.session(key);
			if (session) for (const [event, tokenRate] of events) session.applyEvent(event, tokenRate);
		},
		request: (bridge, key, state) => bridge.session(key)?.applyRequest(state),
		runState: (bridge, key, state) => bridge.session(key)?.applyRunState(state),
		view: (bridge, key, state, entries, tokenRate) => bridge.session(key)?.applyView(state, entries, tokenRate),
		viewPatch: (bridge, key, patch) => bridge.session(key)?.applyViewPatch(patch),
		claimQueued: (bridge, key, ids) => bridge.session(key)?.claimQueued(ids) ?? [],
		entries: (bridge, key, delta) => bridge.session(key)?.applyEntries(delta),
		closed: (bridge, key) => bridge.closed(key),
		read: (_bridge, session, fields) => readSessionFields(session, fields),
		readMessages: (_bridge, session) => toWireData(session.messages),
		renderTranscript: (_bridge, session, options) => session.renderTranscript(options),
		hasQueuedIrcFrom: (_bridge, session, from) => session.hasQueuedIrcFrom(from),
		subscribe: (bridge, session, listener) =>
			bridge.forward(listener, forward => session.subscribe(event => forward(toWireData(event)))),
		subscribeRunState: (bridge, session, listener) =>
			bridge.forward(listener, forward => session.subscribeRunState(forward)),
		prompt: (_bridge, session, text, options) => session.prompt(text, options),
		steer: (_bridge, session, text, images, options) => session.steer(text, images, options),
		abort: (_bridge, session, options) => session.abort(options),
		dispose: (_bridge, session, options) => session.dispose(options),
		deliverIrcMessage: (_bridge, session, msg) => session.deliverIrcMessage(msg),
		waitForIrcReplies: (_bridge, session) => session.waitForIrcReplies(),
		applyAgentModelChange: (_bridge, session, change) => session.applyAgentModelChange(change),
		setWorkPoolYieldItems: (_bridge, session, items) => session.setWorkPoolYieldItems(items),
		reloadContext: (_bridge, session, keepCache) => session.reloadContext(keepCache),
		inheritableContext: (_bridge, session) => session.inheritableContext(),
		emitIrcRelayObservation: (_bridge, session, record) => session.emitIrcRelayObservation(record),
	};
}

function serveRegistry(bridge: MainSessionBridge): RpcServe<AgentRegistry, AgentRegistryProtocol> {
	return {
		register: (registry, input) => registry.register(input),
		registerIfAvailable: (registry, input, expected) => registry.registerIfAvailable(input, expected),
		reopen: (registry, id, expected) => registry.reopen(id, expected),
		reserveLaunch: (registry, id, token) => bridge.reserveLaunch(registry, id, token),
		releaseLaunch: (registry, id, token) => bridge.releaseLaunch(registry, id, token),
		setHistory: (registry, id, history, expectedSessionFile) => registry.setHistory(id, history, expectedSessionFile),
		adoptProjectPaths: (registry, token, paths) => registry.adoptProjectPaths(token, paths),
		setStatus: (registry, id, status, expected) => registry.setStatus(id, status, expected),
		markResultAccepted: (registry, id, expected, responseAt) => registry.markResultAccepted(id, expected, responseAt),
		staleAcceptedRuns: registry => registry.staleAcceptedRuns(),
		setActivity: (registry, id, activity, expected) => registry.setActivity(id, activity, expected),
		attachSession: (registry, id, session, sessionFile, expected) =>
			registry.attachSession(id, session, sessionFile, expected),
		detachSession: (registry, id, expected) => registry.detachSession(id, expected),
		unregister: (registry, id, expected) => registry.unregister(id, expected),
		get: (registry, id) => registry.get(id),
		list: registry => registry.list(),
		listVisibleTo: (registry, id) => registry.listVisibleTo(id),
		isRunning: (registry, ref) => registry.isRunning(ref),
		subscribe: (registry, listener: RegistryListener) =>
			bridge.forward(listener, forward => registry.onChange(forward)),
		awaitsHold: (registry, waiter, awaited, options) => bridge.track(registry.awaits.hold(waiter, awaited, options)),
		awaitsBlocksOn: (registry, agent, target, sentAt) => registry.awaits.blocksOn(agent, target, sentAt),
		awaitsBlockedVia: (registry, agent, target, sentAt) => registry.awaits.blockedVia(agent, target, sentAt),
		awaitsWaitersOn: (registry, target) => registry.awaits.waitersOn(target),
		awaitsSubscribe: (registry, listener) => bridge.forward(listener, forward => registry.awaits.onChange(forward)),
	};
}

/**
 * The global manager now. An SDK or ACP host disposes and replaces the global per session while the worker pool
 * outlives it, so the manager a worker booted under may be gone; main-thread callers already resolve it per call.
 */
function currentLifecycle(): AgentLifecycleManager {
	const lifecycle = AgentLifecycleManager.global();
	if (!(lifecycle instanceof AgentLifecycleManager)) {
		throw new Error("Agent lifecycle must be a main-thread instance to serve a worker");
	}
	return lifecycle;
}

function serveLifecycle(bridge: MainSessionBridge): RpcServe<AgentLifecycleManager, AgentLifecycleProtocol> {
	return {
		adopt: (_booted, id, opts, expected) => {
			const lifecycle = currentLifecycle();
			return lifecycle.adopt(id, bridge.adopted(lifecycle, id, opts), expected);
		},
		has: (_booted, id, expected) => currentLifecycle().has(id, expected),
		reclaimDeadCorpse: (_booted, id, expected) => currentLifecycle().reclaimDeadCorpse(id, expected),
		manages: (_booted, registry) => currentLifecycle().manages(registry),
		isParking: (_booted, id, expected) => currentLifecycle().isParking(id, expected),
		park: (_booted, id) => currentLifecycle().park(id),
		ensureLive: (_booted, id) => currentLifecycle().ensureLive(id),
		release: (_booted, id, expected, options) => currentLifecycle().release(id, expected, options),
	};
}

function serveBus(bridge: MainSessionBridge): RpcServe<IrcBus, IrcBusProtocol> {
	return {
		send: (bus, msg) => bus.send(msg),
		sentSince: (bus, from, to, sinceTs) => bus.sentSince(from, to, sinceTs),
		unansweredSends: (bus, from, sinceTs) => bus.unansweredSends(from, sinceTs),
		lastMessageAt: (bus, from, to) => bus.lastMessageAt(from, to),
		// A wait parked by a dead worker must not swallow the next message for its agent.
		wait: (bus, agentId, filter, timeoutMs, signal, options) =>
			bus.wait(
				agentId,
				filter,
				timeoutMs,
				signal ? AbortSignal.any([signal, bridge.exited.signal]) : bridge.exited.signal,
				options,
			),
		take: (bus, agentId, from) => bus.take(agentId, from),
		park: (bus, msg) => bus.park(msg),
		unreadCount: (bus, agentId) => bus.unreadCount(agentId),
		recordReply: (bus, from, to) => bus.recordReply(from, to),
		// A dead worker's receiver must not keep refusing (or swallowing) its agent's messages, and the agent its
		// extension drove there must not stay `running` or `idle` with nothing left to run, end or answer it.
		attachReceiver: (bus, agentId, receive) => {
			const onExit = (): void => {
				const registry = AgentRegistry.global();
				const ref = registry.get(agentId);
				if (ref?.runsElsewhere && (ref.status === "running" || ref.status === "idle")) {
					registry.setStatus(agentId, ref.sessionFile ? "parked" : "aborted", ref);
				}
			};
			// `exit` aborts this before it drops tracked subscriptions, so the receiver is still ours here.
			bridge.exited.signal.addEventListener("abort", onExit, { once: true });
			const detach = bridge.track(bus.attachReceiver(agentId, receive));
			return rpcSync(() => {
				bridge.exited.signal.removeEventListener("abort", onExit);
				detach();
			});
		},
		hasReceiver: (bus, agentId) => bus.hasReceiver(agentId),
		handToReceiver: (bus, agentId, message) => bus.handToReceiver(agentId, message),
	};
}

const bridges = new Map<WorkerPeer["threadId"], MainSessionBridge>();

function installMain(peer: WorkerPeer): void {
	registerSessionErrors();
	const bridge = new MainSessionBridge(peer);
	bridges.set(peer.threadId, bridge);
	const { link } = peer;
	link.exportClass(
		AGENT_SESSION_BRIDGE_KIND,
		(value): value is MainSessionBridge => value instanceof MainSessionBridge,
		serveBridge(),
	);
	link.exportClass(
		AGENT_REGISTRY_KIND,
		(value): value is AgentRegistry => value instanceof AgentRegistry,
		serveRegistry(bridge),
	);
	link.exportClass(
		AGENT_LIFECYCLE_KIND,
		(value): value is AgentLifecycleManager => value instanceof AgentLifecycleManager,
		serveLifecycle(bridge),
	);
	link.exportClass(IRC_BUS_KIND, (value): value is IrcBus => value instanceof IrcBus, serveBus(bridge));
	link.importClass<SessionHostClient, SessionHostProtocol>(
		AGENT_SESSION_HOST_KIND,
		remote => new SessionHostClient(remote),
	);
}

function mainGlobals(peer: WorkerPeer): AgentsThreadGlobals {
	const bridge = bridges.get(peer.threadId);
	const registry = AgentRegistry.global();
	const lifecycle = AgentLifecycleManager.global();
	const bus = IrcBus.global();
	if (!bridge) throw new Error(`No agent session bridge for ${peer.threadId}`);
	if (
		!(registry instanceof AgentRegistry) ||
		!(lifecycle instanceof AgentLifecycleManager) ||
		!(bus instanceof IrcBus)
	) {
		throw new Error("Agent singletons must be main-thread instances to bridge them into a worker");
	}
	return { registry, lifecycle, bus, bridge };
}

function onWorkerExit(peer: WorkerPeer, reason: string): void {
	const bridge = bridges.get(peer.threadId);
	bridges.delete(peer.threadId);
	bridge?.exit(reason);
}

// ─────────────────────────────────────────────────────────────────────────────
// Worker side
// ─────────────────────────────────────────────────────────────────────────────

function installWorker(link: WorkerThreadLink): void {
	registerSessionErrors();
	link.importClass<RemoteAgentRegistry, AgentRegistryProtocol>(
		AGENT_REGISTRY_KIND,
		remote => new RemoteAgentRegistry(remote),
	);
	link.importClass<RemoteAgentLifecycle, AgentLifecycleProtocol>(
		AGENT_LIFECYCLE_KIND,
		remote => new RemoteAgentLifecycle(remote),
	);
	link.importClass<RemoteIrcBus, IrcBusProtocol>(IRC_BUS_KIND, remote => new RemoteIrcBus(remote));
	link.importClass<SessionBridgeClient, SessionBridgeProtocol>(
		AGENT_SESSION_BRIDGE_KIND,
		remote => new SessionBridgeClient(remote),
	);
	link.exportClass<SessionPublisher, SessionHostProtocol>(
		AGENT_SESSION_HOST_KIND,
		(value): value is SessionPublisher => value instanceof SessionPublisher,
		SESSION_HOST_SERVE,
	);
}

interface WorkerAgentsGlobals {
	readonly registry: RemoteAgentRegistry;
	readonly lifecycle: RemoteAgentLifecycle;
	readonly bus: RemoteIrcBus;
	readonly bridge: SessionBridgeClient;
}

function isWorkerGlobals(value: unknown): value is WorkerAgentsGlobals {
	return (
		typeof value === "object" &&
		value !== null &&
		Reflect.get(value, "registry") instanceof RemoteAgentRegistry &&
		Reflect.get(value, "lifecycle") instanceof RemoteAgentLifecycle &&
		Reflect.get(value, "bus") instanceof RemoteIrcBus &&
		Reflect.get(value, "bridge") instanceof SessionBridgeClient
	);
}

let stopPublishing: (() => void) | undefined;

function bootWorker(globals: unknown): void {
	if (!isWorkerGlobals(globals)) throw new Error("Malformed agents thread globals");
	AgentRegistry.installGlobal(globals.registry);
	AgentLifecycleManager.installGlobal(globals.lifecycle);
	IrcBus.installGlobal(globals.bus);
	installPeerBridge(globals.bridge);
	stopPublishing?.();
	const bridge = globals.bridge;
	stopPublishing = onLocalSessionRegistered(session => {
		new SessionPublisher(session, bridge);
	});
}

/** Registry, awaits, lifecycle, IRC bus, and agent-session bridging; see the module doc. */
export const agentsThreadService: ThreadService = {
	name: "agents",
	installMain,
	globals: mainGlobals,
	onWorkerExit,
	installWorker,
	boot: bootWorker,
};
