/** Daemon end of the shared HTTP/SSE worker's inherited pipes. */
import { withTimeout } from "@oh-my-pi/pi-utils";
import { MCP_REMOTE_WORKER_ARG } from "../../cli/worker-selectors";
import type { ManagedChild, ManagedChildState, ModuleContext } from "../../daemon/module";
import { decodeMessage, encodeMessage, FrameDecoder, FrameWriter } from "../../daemon/modules/speech-frames";
import { resolveCliEntryCmd } from "../../subprocess/worker-client";
import { createMCPJsonRpcError, MCPTransportError } from "../errors";
import type { MCPSubscriptionFilter } from "../protocol";
import { decodeHostError, type McpEra, type McpRemoteSpec, type McpUpstreamExit } from "./contract";
import type { McpPeer, McpPeerDeps, McpPeerRequestOptions, McpUpstreams } from "./peer";
import { mcpUpstreams } from "./peers";
import type { RemoteCommand, RemoteEvent, RemoteInput } from "./remote-worker";

const CONTROL_TIMEOUT_MS = 5_000;

function workerGone(): MCPTransportError {
	return new MCPTransportError({
		transport: "http",
		stage: "receive",
		failure: "closed",
		message: "MCP remote transport worker exited",
		retryable: false,
	});
}

interface Pending {
	answer: PromiseWithResolvers<unknown>;
	onProgress?: McpPeerRequestOptions["onProgress"];
}

interface Listener {
	sink(method: string, params: Record<string, unknown>): void;
	ended: PromiseWithResolvers<void>;
}

/** A peer never migrates to a replacement worker: an unanswered call may already have run. */
class RemoteConnection {
	readonly child: ManagedChild;
	readonly #writer: FrameWriter;
	readonly #pending = new Map<string, Pending>();
	readonly #listeners = new Map<string, Listener>();
	readonly #peers = new Map<string, { deps: McpPeerDeps; exit: PromiseWithResolvers<McpUpstreamExit> }>();
	readonly #inherited = new Set<string>();
	#parked: RemoteInput[] | undefined;
	#gone = false;

	constructor(child: ManagedChild) {
		this.child = child;
		this.#writer = new FrameWriter({ send: data => child.write(data), drained: () => child.drained() });
		const decoder = new FrameDecoder();
		child.onStdout(chunk => {
			try {
				decoder.push(chunk, frame => this.#receive(decodeMessage<RemoteEvent>(frame)));
			} catch {
				// A corrupt pipe cannot be resynchronized. Its bytes may contain credentials.
				child.kill("SIGKILL");
			}
		});
		child.onStderr(() => {});
		void child.exited.then(() => {
			this.#gone = true;
			this.#writer.close();
			for (const { answer } of this.#pending.values()) answer.reject(workerGone());
			for (const { ended } of this.#listeners.values()) ended.resolve();
			for (const { exit } of this.#peers.values()) exit.resolve({ stderr: "" });
			this.#peers.clear();
			this.#listeners.clear();
		});
	}

	#send(message: RemoteInput): void {
		if (this.#parked) this.#parked.push(message);
		else this.#writer.write(encodeMessage(message));
	}

	#receive(event: RemoteEvent): void {
		switch (event.type) {
			case "roots": {
				const roots = this.#peers.get(event.peer)?.deps.roots() ?? [];
				void Promise.resolve(roots).then(roots => this.#send({ type: "roots", id: event.id, roots }));
				break;
			}
			case "resumed":
				for (const peer of event.peers) this.#inherited.add(peer);
				this.#pending.get(event.id)?.answer.resolve(event.specs);
				break;
			case "closed":
				this.#inherited.delete(event.peer);
				this.#peers.get(event.peer)?.exit.resolve({ stderr: "" });
				this.#peers.delete(event.peer);
				break;
			case "ended":
				this.#listeners.get(event.id)?.ended.resolve();
				this.#listeners.delete(event.id);
				break;
			case "notification":
				this.#listeners.get(event.id)?.sink(event.method, event.params);
				break;
			case "progress":
				this.#pending.get(event.id)?.onProgress?.(event.progress);
				break;
			case "result":
				this.#pending.get(event.id)?.answer.resolve(event.result);
				break;
			case "error":
				this.#pending
					.get(event.id)
					?.answer.reject(decodeHostError(event.error) ?? createMCPJsonRpcError("http", event.error));
				break;
		}
	}

	async #call<T>(command: RemoteCommand, options?: McpPeerRequestOptions, id = crypto.randomUUID()): Promise<T> {
		if (this.#gone) throw workerGone();
		const signal = options?.signal;
		signal?.throwIfAborted();
		const answer = Promise.withResolvers<unknown>();
		const cancel = () => this.#send({ type: "cancel", id });
		this.#pending.set(id, { answer, onProgress: options?.onProgress });
		signal?.addEventListener("abort", cancel, { once: true });
		try {
			this.#send({ ...command, id });
			return (await answer.promise) as T;
		} finally {
			signal?.removeEventListener("abort", cancel);
			this.#pending.delete(id);
		}
	}

	async park(specs: [string, McpRemoteSpec][], signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();
		const ready = this.#call<void>({ type: "park", specs });
		// The worker's acknowledgement also fences stdin. Don't let an
		// unsolicited roots request or subscription teardown split that frame.
		this.#parked = [];
		await withTimeout(ready, CONTROL_TIMEOUT_MS, "MCP worker handoff timed out", signal);
	}

	rollback(): void {
		const queued = this.#parked;
		if (!queued) return;
		this.#parked = undefined;
		this.#send({ type: "rollback" });
		for (const message of queued) this.#send(message);
	}

	async resume(): Promise<[string, McpRemoteSpec][]> {
		try {
			return await withTimeout(
				this.#call<[string, McpRemoteSpec][]>({ type: "resume" }),
				CONTROL_TIMEOUT_MS,
				"MCP worker did not resume",
			);
		} catch (error) {
			this.child.kill("SIGKILL");
			throw error;
		}
	}

	async start(spec: McpRemoteSpec, era: McpEra, deps: McpPeerDeps, signal?: AbortSignal): Promise<McpPeer> {
		const peer = crypto.randomUUID();
		// A server may ask for roots during initialize, before start resolves.
		const proxy = this.#proxy(peer, era, deps);
		try {
			await this.#call({ type: "start", peer, spec, era }, { signal });
			return proxy;
		} catch (error) {
			this.#peers.delete(peer);
			throw error;
		}
	}

	restore(peer: string, era: McpEra, deps: McpPeerDeps): McpPeer | undefined {
		return this.#inherited.delete(peer) ? this.#proxy(peer, era, deps) : undefined;
	}

	#proxy(peer: string, era: McpEra, deps: McpPeerDeps): McpPeer {
		const exit = Promise.withResolvers<McpUpstreamExit>();
		this.#peers.set(peer, { deps, exit });
		return {
			era,
			pid: undefined,
			closed: exit.promise,
			request: (method, params, options) =>
				this.#call({ type: "request", peer, method, params, progress: !!options?.onProgress }, options),
			listen: async (filter, meta, sink, signal) => {
				const id = crypto.randomUUID();
				const ended = Promise.withResolvers<void>();
				this.#listeners.set(id, { sink, ended });
				const close = () => {
					if (this.#listeners.delete(id)) this.#send({ type: "cancel", id });
					ended.resolve();
				};
				try {
					const acknowledged = await this.#call<MCPSubscriptionFilter>(
						{ type: "listen", peer, filter, meta },
						{ signal },
						id,
					);
					return { acknowledged, ended: ended.promise, close };
				} catch (error) {
					close();
					throw error;
				}
			},
			close: reason => this.#call<void>({ type: "close", peer, reason }),
			snapshot: () => ({ child: this.child.state(), state: peer }),
		};
	}
}

/** One worker for every remote unit, created only when the daemon opens the first one. */
export class RemoteMcpHost implements McpUpstreams {
	readonly #context: ModuleContext;
	readonly #specs = new Map<string, McpRemoteSpec>();
	#connection: RemoteConnection | undefined;

	constructor(context: ModuleContext) {
		this.#context = context;
	}

	#bind(child: ManagedChild): RemoteConnection {
		const connection = new RemoteConnection(child);
		this.#connection = connection;
		void child.exited.then(() => {
			if (this.#connection === connection) this.#connection = undefined;
		});
		return connection;
	}

	#ensure(): RemoteConnection {
		if (this.#connection) return this.#connection;
		const [application, ...args] = resolveCliEntryCmd();
		const env: Record<string, string> = {};
		for (const name of [
			"HOME",
			"PATH",
			"NODE_EXTRA_CA_CERTS",
			"SSL_CERT_FILE",
			"SSL_CERT_DIR",
			"HTTP_PROXY",
			"HTTPS_PROXY",
			"NO_PROXY",
			"http_proxy",
			"https_proxy",
			"no_proxy",
		]) {
			const value = process.env[name];
			if (value !== undefined) env[name] = value;
		}
		return this.#bind(
			this.#context.spawn({
				application: application!,
				args: [...args, MCP_REMOTE_WORKER_ARG],
				env,
				cwd: this.#context.stateDir,
			}),
		);
	}

	register(unitId: string, spec: McpRemoteSpec, exited: Promise<unknown>): void {
		this.#ensure();
		this.#specs.set(unitId, spec);
		void exited.then(() => {
			this.#specs.delete(unitId);
			if (this.#specs.size === 0) this.close();
		});
	}

	remoteChild(): ManagedChildState | undefined {
		return this.#connection?.child.state();
	}

	readonly probe = mcpUpstreams.probe;

	start(spec: McpRemoteSpec, era: McpEra, deps: McpPeerDeps, signal?: AbortSignal): Promise<McpPeer> {
		return this.#ensure().start(spec, era, deps, signal);
	}

	readonly restore: McpUpstreams["restore"] = (_spec, era, { state }, _adopt, deps) => {
		return typeof state === "string" ? this.#connection?.restore(state, era, deps) : undefined;
	};

	async park(signal: AbortSignal): Promise<void> {
		if (this.#specs.size > 0) await this.#ensure().park([...this.#specs], signal);
	}

	rollback(): void {
		this.#connection?.rollback();
	}

	async adopt(unitId: string, state: ManagedChildState): Promise<McpRemoteSpec | undefined> {
		if (!this.#connection) {
			const child = this.#context.adoptChild(state);
			if (!child) return undefined;
			const connection = this.#bind(child);
			for (const [id, spec] of await connection.resume()) this.#specs.set(id, spec);
		}
		return this.#specs.get(unitId);
	}

	close(): void {
		this.#connection?.child.closeInput();
		this.#connection = undefined;
	}
}
