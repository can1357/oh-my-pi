/** Daemon end of the shared HTTP/SSE worker's inherited pipes. */
import { withTimeout } from "@oh-my-pi/pi-utils";
import { MCP_REMOTE_WORKER_ARG } from "../../cli/worker-selectors";
import { spawnManagedChild } from "../../daemon/children";
import type { ManagedChild, ManagedChildState, ModuleContext } from "../../daemon/module";
import { decodeMessage, encodeMessage, FrameDecoder, FrameWriter } from "../../daemon/modules/speech-frames";
import { resolveCliEntryCmd } from "../../subprocess/worker-client";
import { createMCPJsonRpcError, MCPTransportError } from "../errors";
import type { MCPSubscriptionFilter } from "../protocol";
import {
	decodeHostError,
	MCP_REMOTE_PROTOCOL,
	type McpEra,
	type McpRemoteSpec,
	type McpUpstreamExit,
} from "./contract";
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
				if (event.protocol !== MCP_REMOTE_PROTOCOL) {
					this.#pending.get(event.id)?.answer.reject(new Error("Incompatible MCP worker protocol"));
					break;
				}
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
				this.#call<[string, McpRemoteSpec][]>({ type: "resume", protocol: MCP_REMOTE_PROTOCOL }),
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

interface RemoteUnit {
	spec: McpRemoteSpec;
	worker?: RemoteConnection;
}

/** Exercise the installed CLI and its framed pipes without contacting an MCP server. */
export async function smokeTestRemoteMcpWorker(): Promise<void> {
	const [application, ...args] = resolveCliEntryCmd();
	const child = spawnManagedChild({
		application: application!,
		args: [...args, MCP_REMOTE_WORKER_ARG],
		env: { PATH: process.env.PATH ?? "" },
		cwd: process.cwd(),
	});
	try {
		const worker = new RemoteConnection(child);
		await worker.park([], new AbortController().signal);
		child.closeInput();
		await withTimeout(child.exited, CONTROL_TIMEOUT_MS, "MCP worker did not exit after EOF");
	} catch (error) {
		child.kill("SIGKILL");
		throw error;
	}
}

/** Share one worker per daemon generation. Inherited workers only serve their existing peers. */
export class RemoteMcpHost {
	readonly #context: ModuleContext;
	readonly #units = new Map<string, RemoteUnit>();
	readonly #workers = new Set<RemoteConnection>();
	#current: RemoteConnection | undefined;
	#command = resolveCliEntryCmd();

	/** Existing sessions keep their worker; all new connections use the activated build. */
	activate(command: string[]): void {
		this.#command = command;
		this.#current = undefined;
	}

	constructor(context: ModuleContext) {
		this.#context = context;
	}

	#bind(child: ManagedChild): RemoteConnection {
		const connection = new RemoteConnection(child);
		this.#workers.add(connection);
		void child.exited.then(() => {
			this.#workers.delete(connection);
			if (this.#current === connection) this.#current = undefined;
			for (const unit of this.#units.values()) {
				if (unit.worker === connection) unit.worker = undefined;
			}
		});
		return connection;
	}

	#ensure(): RemoteConnection {
		if (this.#current) return this.#current;
		const [application, ...args] = this.#command;
		const env: Record<string, string> = {};
		for (const name of [
			"HOME",
			"PATH",
			"NODE_EXTRA_CA_CERTS",
			"NODE_TLS_REJECT_UNAUTHORIZED",
			"NODE_USE_SYSTEM_CA",
			"SSL_CERT_FILE",
			"SSL_CERT_DIR",
			"ALL_PROXY",
			"all_proxy",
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
		this.#current = this.#bind(
			this.#context.spawn({
				application: application!,
				args: [...args, MCP_REMOTE_WORKER_ARG],
				env,
				// Resolve relative trust paths against the same cwd as discovery.
				cwd: process.cwd(),
			}),
		);
		return this.#current;
	}

	#retire(worker: RemoteConnection | undefined): void {
		if (!worker) return;
		for (const unit of this.#units.values()) if (unit.worker === worker) return;
		if (this.#current === worker) this.#current = undefined;
		this.#workers.delete(worker);
		worker.child.closeInput();
	}

	release(unitId: string): void {
		const unit = this.#units.get(unitId);
		this.#units.delete(unitId);
		this.#retire(unit?.worker);
	}

	forUnit(unitId: string, spec: McpRemoteSpec): McpUpstreams {
		const unit = this.#units.get(unitId) ?? { spec, worker: this.#ensure() };
		this.#units.set(unitId, unit);
		return {
			probe: mcpUpstreams.probe,
			remoteChild: () => unit.worker?.child.state(),
			restore: (_spec, era, { state }, _adopt, deps) =>
				typeof state === "string" ? unit.worker?.restore(state, era, deps) : undefined,
			start: (_spec, era, deps, signal) => {
				const previous = unit.worker;
				unit.worker = this.#ensure();
				if (previous !== unit.worker) this.#retire(previous);
				return unit.worker.start(spec, era, deps, signal);
			},
		};
	}

	async park(signal: AbortSignal): Promise<void> {
		const groups = new Map<RemoteConnection, [string, McpRemoteSpec][]>();
		for (const [id, unit] of this.#units) {
			// A worker may have crashed while the unit was idle. Its spec still
			// needs a live pipe to cross exec, even without a connected peer.
			const worker = (unit.worker ??= this.#ensure());
			const specs = groups.get(worker);
			if (specs) specs.push([id, unit.spec]);
			else groups.set(worker, [[id, unit.spec]]);
		}
		await Promise.all(Array.from(groups, ([worker, specs]) => worker.park(specs, signal)));
	}

	rollback(): void {
		for (const worker of this.#workers) worker.rollback();
	}

	async adopt(unitId: string, state: ManagedChildState): Promise<McpRemoteSpec | undefined> {
		if (!this.#units.has(unitId)) {
			const child = this.#context.adoptChild(state);
			if (!child) return undefined;
			const worker = this.#bind(child);
			for (const [id, spec] of await worker.resume()) this.#units.set(id, { spec, worker });
		}
		const unit = this.#units.get(unitId);
		return unit?.worker?.child.pid === state.pid ? unit.spec : undefined;
	}

	close(): void {
		for (const worker of this.#workers) worker.child.closeInput();
		this.#workers.clear();
		this.#units.clear();
		this.#current = undefined;
	}
}
