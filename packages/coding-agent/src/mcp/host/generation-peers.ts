/** The router owns the transport; a generation owns only its requests and subscriptions. */
import type { ManagedChild, ManagedChildState } from "../../daemon/module";
import { createMCPJsonRpcError, MCPTransportError, type MCPTransportKind, normalizeMCPTransportError } from "../errors";
import type { MCPSubscriptionFilter } from "../protocol";
import { decodeHostError, encodeHostError, type McpEra, type McpServerSpec, type McpUpstreamExit } from "./contract";
import type {
	McpPeer,
	McpPeerDeps,
	McpPeerRequestOptions,
	McpPeerState,
	McpPeerSubscription,
	McpProbeResult,
	McpRoot,
	McpUpstreams,
} from "./peer";
import type { RemoteCommand, RemoteEvent, RemoteInput } from "./remote-worker";

type Command =
	| { type: "probe"; peer: string; spec: McpServerSpec }
	| { type: "start"; peer: string; spec: McpServerSpec; era: McpEra }
	| Extract<RemoteCommand, { type: "request" | "listen" | "close" }>;

export type PeerUp = { unitId: string } & (
	| (Command & { id: string })
	| { type: "adopt"; peer: string }
	| Extract<RemoteInput, { type: "cancel" | "roots" }>
);

export type PeerDown = { unitId: string } & (
	| Extract<RemoteEvent, { type: "result" | "error" | "progress" | "notification" | "ended" | "roots" }>
	| { type: "closed"; peer: string; exit: McpUpstreamExit }
);

type Send = (message: PeerDown) => void;

function closed(transport: MCPTransportKind): MCPTransportError {
	return new MCPTransportError({
		transport,
		stage: "receive",
		failure: "closed",
		message: "MCP upstream is no longer connected",
		retryable: false,
	});
}

/** Generation end of the private pipe. A released unit must not reach a subsequent owner. */
export class GenerationPeers {
	readonly #units = new Map<string, UnitPeers>();
	#disconnected = false;

	constructor(private readonly send: (message: PeerUp) => void) {}

	forUnit(unitId: string, spec: McpServerSpec): McpUpstreams {
		const transport = spec.transport === "stdio" ? "stdio" : "http";
		if (this.#disconnected) throw closed(transport);
		const unit = new UnitPeers(unitId, transport, this.send);
		this.#units.set(unitId, unit);
		return unit;
	}

	receive(message: PeerDown): void {
		this.#units.get(message.unitId)?.receive(message);
	}

	release(unitId: string): void {
		this.#units.get(unitId)?.release();
		this.#units.delete(unitId);
	}

	disconnect(): void {
		this.#disconnected = true;
		for (const unit of this.#units.values()) unit.release();
		this.#units.clear();
	}
}

interface Pending {
	answer: PromiseWithResolvers<unknown>;
	onProgress?: McpPeerRequestOptions["onProgress"];
}

interface Listener {
	sink(method: string, params: Record<string, unknown>): void;
	ended: PromiseWithResolvers<void>;
}

class UnitPeers implements McpUpstreams {
	readonly #pending = new Map<string, Pending>();
	readonly #listeners = new Map<string, Listener>();
	readonly #peers = new Map<string, { deps: McpPeerDeps; exit?: PromiseWithResolvers<McpUpstreamExit> }>();
	#remote?: ManagedChildState;
	#starting?: Promise<void>;
	#released = false;

	constructor(
		private readonly unitId: string,
		private readonly transport: MCPTransportKind,
		private readonly send: (message: PeerUp) => void,
	) {}

	release(): void {
		this.#released = true;
		for (const { answer } of this.#pending.values()) answer.reject(closed(this.transport));
		for (const { ended } of this.#listeners.values()) ended.resolve();
		for (const { exit } of this.#peers.values()) exit?.resolve({ stderr: "" });
		this.#pending.clear();
		this.#listeners.clear();
		this.#peers.clear();
	}

	receive(message: PeerDown): void {
		switch (message.type) {
			case "roots": {
				const { unitId, id } = message;
				const roots = this.#peers.get(message.peer)?.deps.roots() ?? [];
				void Promise.resolve(roots).then(roots => {
					if (!this.#released) this.send({ unitId, type: "roots", id, roots });
				});
				break;
			}
			case "closed":
				this.#peers.get(message.peer)?.exit?.resolve(message.exit);
				this.#peers.delete(message.peer);
				break;
			case "ended":
				this.#listeners.get(message.id)?.ended.resolve();
				this.#listeners.delete(message.id);
				break;
			case "notification":
				this.#listeners.get(message.id)?.sink(message.method, message.params);
				break;
			case "progress":
				this.#pending.get(message.id)?.onProgress?.(message.progress);
				break;
			case "result":
				this.#pending.get(message.id)?.answer.resolve(message.result);
				break;
			case "error":
				this.#pending
					.get(message.id)
					?.answer.reject(decodeHostError(message.error) ?? createMCPJsonRpcError(this.transport, message.error));
				break;
		}
	}

	async #call<T>(command: Command, options?: McpPeerRequestOptions, id = crypto.randomUUID()): Promise<T> {
		if (this.#released) throw closed(this.transport);
		const signal = options?.signal;
		signal?.throwIfAborted();
		const answer = Promise.withResolvers<unknown>();
		const cancel = () => {
			if (!this.#released) this.send({ unitId: this.unitId, type: "cancel", id });
		};
		this.#pending.set(id, { answer, onProgress: options?.onProgress });
		signal?.addEventListener("abort", cancel, { once: true });
		try {
			this.send({ ...command, unitId: this.unitId, id });
			const result = await answer.promise;
			// A start that won the cancellation race still has a peer to close.
			if (command.type !== "start") signal?.throwIfAborted();
			return result as T;
		} catch (error) {
			signal?.throwIfAborted();
			throw error;
		} finally {
			signal?.removeEventListener("abort", cancel);
			this.#pending.delete(id);
		}
	}

	remoteChild(): ManagedChildState | undefined {
		return this.#remote;
	}

	async probe(spec: McpServerSpec, deps: McpPeerDeps, signal?: AbortSignal): Promise<McpProbeResult> {
		const peer = crypto.randomUUID();
		this.#peers.set(peer, { deps });
		try {
			return await this.#call({ type: "probe", peer, spec }, { signal });
		} finally {
			this.#peers.delete(peer);
		}
	}

	async start(spec: McpServerSpec, era: McpEra, deps: McpPeerDeps, signal?: AbortSignal): Promise<McpPeer> {
		// A timeout can overtake a successful start reply. Its proxy must close
		// the abandoned peer before a replacement reaches the router.
		const previous = this.#starting;
		const done = Promise.withResolvers<void>();
		this.#starting = done.promise;
		if (previous) await previous;
		const peer = crypto.randomUUID();
		const exit = Promise.withResolvers<McpUpstreamExit>();
		// A server can ask for roots during initialize, before start returns.
		this.#peers.set(peer, { deps, exit });
		try {
			const state = await this.#call<McpPeerState>({ type: "start", peer, spec, era }, { signal });
			const proxy = this.#proxy(peer, era, state, exit.promise);
			if (signal?.aborted) {
				await proxy.close("start abandoned");
				signal.throwIfAborted();
			}
			return proxy;
		} catch (error) {
			this.#peers.delete(peer);
			throw error;
		} finally {
			if (this.#starting === done.promise) this.#starting = undefined;
			done.resolve();
		}
	}

	restore(
		_spec: McpServerSpec,
		era: McpEra,
		state: McpPeerState,
		_adopt: (child: ManagedChildState) => ManagedChild | undefined,
		deps: McpPeerDeps,
	): McpPeer {
		const peer = state.state;
		if (typeof peer !== "string" || this.#released) throw closed(this.transport);
		const exit = Promise.withResolvers<McpUpstreamExit>();
		this.#peers.set(peer, { deps, exit });
		this.send({ unitId: this.unitId, type: "adopt", peer });
		return this.#proxy(peer, era, state, exit.promise);
	}

	#proxy(peer: string, era: McpEra, state: McpPeerState, exit: Promise<McpUpstreamExit>): McpPeer {
		if (this.transport === "http") this.#remote = state.child;
		return {
			era,
			pid: this.transport === "stdio" ? state.child.pid : undefined,
			closed: exit,
			request: (method, params, options) =>
				this.#call({ type: "request", peer, method, params, progress: !!options?.onProgress }, options),
			listen: async (filter, meta, sink, signal) => {
				const id = crypto.randomUUID();
				const ended = Promise.withResolvers<void>();
				this.#listeners.set(id, { sink, ended });
				try {
					const acknowledged = await this.#call<MCPSubscriptionFilter>(
						{ type: "listen", peer, filter, meta },
						{ signal },
						id,
					);
					return {
						acknowledged,
						ended: ended.promise,
						close: () => {
							if (this.#listeners.delete(id)) this.send({ unitId: this.unitId, type: "cancel", id });
							ended.resolve();
						},
					};
				} catch (error) {
					this.#listeners.delete(id);
					throw error;
				}
			},
			close: reason => this.#call<void>({ type: "close", peer, reason }),
			snapshot: () => state,
		};
	}
}

/** Router end, scoped to one unit. Only a committed endpoint can affect its live transport. */
export class PeerAnchor {
	readonly #requests = new Map<string, AbortController>();
	readonly #subscriptions = new Map<string, McpPeerSubscription>();
	readonly #roots = new Map<string, (roots: McpRoot[]) => void>();
	#send?: Send;
	#staged?: { send: Send; messages: PeerUp[] };
	#current?: { id: string; peer: McpPeer; state: McpPeerState };
	#lastExit?: { id: string; exit: McpUpstreamExit };
	#lifetime = Promise.resolve();
	#closed = false;

	constructor(
		private readonly upstreams: McpUpstreams,
		private readonly deps: Pick<McpPeerDeps, "spawn">,
	) {}

	snapshot(): McpPeerState | undefined {
		return this.#current?.state;
	}

	bind(send: Send): void {
		const staged = this.#staged;
		this.#staged = undefined;
		if (this.#send !== send) {
			this.#discard();
			this.#send = send;
		}
		if (staged?.send === send) for (const message of staged.messages) this.receive(message, send);
	}

	#discard(): void {
		for (const controller of this.#requests.values()) controller.abort();
		for (const subscription of this.#subscriptions.values()) subscription.close();
		for (const resolve of this.#roots.values()) resolve([]);
		this.#requests.clear();
		this.#subscriptions.clear();
		this.#roots.clear();
	}

	async close(): Promise<void> {
		this.#closed = true;
		this.#send = undefined;
		this.#staged = undefined;
		this.#discard();
		await this.#lifetime;
		await this.#current?.peer.close("MCP unit stopped");
	}

	receive(message: PeerUp, send: Send): void {
		if (this.#closed) return;
		if (send !== this.#send) {
			// Restoring starts background discovery. Hold it until commit so a failed
			// candidate cannot change the session or disturb the old subscriptions.
			if (message.type === "adopt") this.#staged = { send, messages: [message] };
			else if (this.#staged?.send === send) this.#staged.messages.push(message);
			return;
		}
		const { unitId } = message;
		if (message.type === "adopt") {
			if (this.#current?.id !== message.peer) {
				const exit = this.#lastExit?.id === message.peer ? this.#lastExit.exit : { stderr: "" };
				send({ unitId, type: "closed", peer: message.peer, exit });
			}
			return;
		}
		const { id } = message;
		if (message.type === "roots") {
			this.#roots.get(id)?.(message.roots);
			this.#roots.delete(id);
			return;
		}
		if (message.type === "cancel") {
			this.#requests.get(id)?.abort();
			this.#subscriptions.get(id)?.close();
			return;
		}
		const controller = new AbortController();
		this.#requests.set(id, controller);
		const run = () => this.#execute(message, send, controller.signal);
		// A restart can arrive before an interrupted start has finished cleaning up.
		const lifecycle = message.type === "start" || message.type === "close" || message.type === "probe";
		const answer = lifecycle ? this.#lifetime.then(run) : run();
		const done = answer.then(
			result => {
				if (this.#requests.delete(id)) send({ unitId, type: "result", id, result });
			},
			error => {
				if (!this.#requests.delete(id)) return;
				const transport = this.upstreams.remoteChild ? "http" : "stdio";
				const failure = normalizeMCPTransportError(error, { transport, stage: lifecycle ? "connect" : "receive" });
				send({ unitId, type: "error", id, error: encodeHostError(failure) });
			},
		);
		if (lifecycle) this.#lifetime = done;
	}

	#readRoots(unitId: string, peer: string): Promise<McpRoot[]> | McpRoot[] {
		if (!this.#send) return [];
		const id = crypto.randomUUID();
		const answer = Promise.withResolvers<McpRoot[]>();
		this.#roots.set(id, answer.resolve);
		this.#send({ unitId, type: "roots", id, peer });
		return answer.promise;
	}

	async #execute(
		command: Command & { unitId: string; id: string },
		send: Send,
		signal: AbortSignal,
	): Promise<unknown> {
		signal.throwIfAborted();
		const { id, unitId, peer } = command;
		if (command.type === "start" || command.type === "probe") {
			const deps: McpPeerDeps = {
				spawn: child => this.deps.spawn(child),
				roots: () => this.#readRoots(unitId, peer),
			};
			if (command.type === "probe") return this.upstreams.probe(command.spec, deps, signal);
			if (this.#current) throw new Error("MCP upstream is already running");
			const upstream = await this.upstreams.start(command.spec, command.era, deps, signal);
			if (signal.aborted) {
				await upstream.close("start abandoned");
				signal.throwIfAborted();
			}
			const remote = this.upstreams.remoteChild?.();
			// No generation owns descriptors. Only the opaque handle and process identity cross IPC.
			const state: McpPeerState = {
				child: {
					pid: upstream.pid ?? remote?.pid ?? 0,
					startedAt: remote?.startedAt ?? 0,
					stdin: -1,
					stdout: -1,
					stderr: -1,
				},
				state: peer,
			};
			this.#current = { id: peer, peer: upstream, state };
			this.#lastExit = undefined;
			void upstream.closed.then(exit => {
				if (this.#current?.peer === upstream) this.#current = undefined;
				this.#lastExit = { id: peer, exit };
				this.#send?.({ unitId, type: "closed", peer, exit });
			});
			return state;
		}
		const upstream = this.#current?.id === peer ? this.#current.peer : undefined;
		if (command.type === "close") return upstream?.close(command.reason);
		if (!upstream) throw closed(this.upstreams.remoteChild ? "http" : "stdio");
		if (command.type === "request") {
			return upstream.request(command.method, command.params, {
				signal,
				onProgress: command.progress ? progress => send({ unitId, type: "progress", id, progress }) : undefined,
			});
		}
		const subscription = await upstream.listen(
			command.filter,
			command.meta,
			(method, params) => send({ unitId, type: "notification", id, method, params }),
			signal,
		);
		if (signal.aborted) {
			subscription.close();
			signal.throwIfAborted();
		}
		this.#subscriptions.set(id, subscription);
		void subscription.ended.then(() => {
			// A transferred link reopens on its new attachment, not on the drained one.
			if (this.#subscriptions.delete(id)) send({ unitId, type: "ended", id });
		});
		return subscription.acknowledged;
	}
}
