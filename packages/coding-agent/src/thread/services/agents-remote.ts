/**
 * Worker-side proxies of the main-owned agent singletons, installed with
 * `installGlobal` at worker boot (see `./agents`).
 *
 * The APIs are synchronous wherever the main classes are, so those calls are
 * `callSync` round trips; async APIs use `call`, and results nobody reads
 * (`setActivity`, `recordReply`, `adopt`) are ordered notifications. Change
 * listeners share one main-side forwarding subscription per proxy, which is
 * dropped once the last local listener unsubscribes; events arrive
 * asynchronously after the main-side change.
 */
import { logger } from "@oh-my-pi/pi-utils";
import type { AgentAwaitsApi } from "../../registry/agent-awaits";
import type { AgentLifecycleApi, PersistedSubagentReviverFactory } from "../../registry/agent-lifecycle";
import type {
	AgentRef,
	AgentRegistryApi,
	RegisterInput,
	RegistryEvent,
	RegistryListener,
} from "../../registry/agent-registry";
import type { IrcBusApi } from "../../irc/bus";
import type { AgentSessionHandle } from "../../session/agent-session-handle";
import { type RemoteObject, remoteClass } from "../rpc";
import type { AgentLifecycleProtocol, AgentRegistryProtocol, IrcBusProtocol } from "./agents-protocol";

/**
 * No storage instance crosses the RPC: a storage holds a database client or
 * open files, and none encodes. Main's side records file storage for every ref
 * a worker registers (see `serveRegistry`), since a worker run is always
 * file-backed.
 */
function withoutStorage(input: RegisterInput): RegisterInput {
	if (input.storage === undefined) return input;
	const { storage: _storage, ...wire } = input;
	return wire;
}

/** Local listeners fed by one lazily opened remote subscription. */
class ForwardedListeners<A extends unknown[]> {
	readonly #listeners = new Set<(...args: A) => void>();
	readonly #open: (forward: (...args: A) => void) => () => void;
	readonly #label: string;
	#close: (() => void) | undefined;

	constructor(label: string, open: (forward: (...args: A) => void) => () => void) {
		this.#label = label;
		this.#open = open;
	}

	add(listener: (...args: A) => void): () => void {
		this.#listeners.add(listener);
		this.#close ??= this.#open((...args) => this.#emit(args));
		return () => {
			if (!this.#listeners.delete(listener) || this.#listeners.size > 0) return;
			const close = this.#close;
			this.#close = undefined;
			close?.();
		};
	}

	#emit(args: A): void {
		// oxlint-disable-next-line unicorn/no-useless-spread -- snapshot: the loop body may add or remove listeners
		for (const listener of [...this.#listeners]) {
			try {
				listener(...args);
			} catch (error) {
				logger.debug("Forwarded listener threw", { source: this.#label, error: String(error) });
			}
		}
	}
}

/** Worker proxy of main's agent awaits table. */
export class RemoteAgentAwaits
	extends remoteClass<AgentRegistryProtocol>()({
		hold: ["callSync", "awaitsHold"],
		blocksOn: ["callSync", "awaitsBlocksOn"],
		blockedVia: ["callSync", "awaitsBlockedVia"],
		waitersOn: ["callSync", "awaitsWaitersOn"],
	})
	implements AgentAwaitsApi
{
	readonly #listeners: ForwardedListeners<[]>;

	constructor(remote: RemoteObject<AgentRegistryProtocol>) {
		super(remote);
		this.#listeners = new ForwardedListeners("agent-awaits", forward => remote.callSync("awaitsSubscribe", forward));
	}

	onChange(listener: () => void): () => void {
		return this.#listeners.add(listener);
	}
}

/** Worker proxy of main's {@link AgentRegistryApi}. */
export class RemoteAgentRegistry
	extends remoteClass<AgentRegistryProtocol>()({
		reopen: "callSync",
		reserveLaunch: "callSync",
		releaseLaunch: "callSync",
		setHistory: "callSync",
		setStatus: "callSync",
		markResultAccepted: "callSync",
		staleAcceptedRuns: "callSync",
		setActivity: "notify",
		attachSession: "callSync",
		detachSession: "callSync",
		unregister: "callSync",
		get: "callSync",
		list: "callSync",
		listVisibleTo: "callSync",
		isRunning: "callSync",
	})
	implements AgentRegistryApi
{
	readonly awaits: AgentAwaitsApi;
	readonly #remote: RemoteObject<AgentRegistryProtocol>;
	readonly #listeners: ForwardedListeners<[RegistryEvent]>;

	constructor(remote: RemoteObject<AgentRegistryProtocol>) {
		super(remote);
		this.#remote = remote;
		this.awaits = new RemoteAgentAwaits(remote);
		this.#listeners = new ForwardedListeners("agent-registry", forward => remote.callSync("subscribe", forward));
	}

	register(input: RegisterInput): AgentRef {
		return this.#remote.callSync("register", withoutStorage(input));
	}

	registerIfAvailable(input: RegisterInput, expected: AgentRef | null): AgentRef | undefined {
		return this.#remote.callSync("registerIfAvailable", withoutStorage(input), expected);
	}

	/** Subscribes on the session's own thread view and reports each transition to main in order. */
	syncSessionStatus(id: string, session: AgentSessionHandle): () => void {
		return session.subscribeRunState(status => {
			this.#remote.notify("setStatus", id, status, session);
		});
	}

	onChange(listener: RegistryListener): () => void {
		return this.#listeners.add(listener);
	}
}

/** Worker proxy of main's {@link AgentLifecycleApi}; the reviver factory and teardown are main-only. */
export class RemoteAgentLifecycle
	extends remoteClass<AgentLifecycleProtocol>()({
		adopt: "notify",
		has: "callSync",
		reclaimDeadCorpse: "call",
		isParking: "callSync",
		park: "call",
		ensureLive: "call",
		release: "call",
	})
	implements AgentLifecycleApi
{
	readonly #remote: RemoteObject<AgentLifecycleProtocol>;

	constructor(remote: RemoteObject<AgentLifecycleProtocol>) {
		super(remote);
		this.#remote = remote;
	}

	setPersistedSubagentReviverFactory(_factory: PersistedSubagentReviverFactory, _idleTtlMs: () => number): void {
		throw new Error("The persisted subagent reviver factory is owned by the main thread");
	}

	/** Identity across the link: only main's registry (this worker's proxy of it) is managed. */
	manages(registry: AgentRegistryApi): boolean {
		return registry instanceof RemoteAgentRegistry && this.#remote.callSync("manages", registry);
	}

	dispose(_deadlineAt?: number): Promise<void> {
		return Promise.reject(new Error("The agent lifecycle is torn down by the main thread"));
	}
}

/** Worker proxy of main's {@link IrcBusApi}. */
export class RemoteIrcBus
	extends remoteClass<IrcBusProtocol>()({
		send: "call",
		sentSince: "callSync",
		unansweredSends: "callSync",
		lastMessageAt: "callSync",
		wait: "call",
		take: "callSync",
		park: "callSync",
		unreadCount: "callSync",
		recordReply: "notify",
	})
	implements IrcBusApi {}
