/** The application side of the daemon's private IPC channel. The supervisor owns every public connection. */
import * as fs from "node:fs";
import { logger, postmortem, setProcessName, toError } from "@oh-my-pi/pi-utils";
import { unsetEnv } from "@oh-my-pi/pi-utils/unset-env";
import { normalizeMCPTransportError } from "../mcp/errors";
import { MCP_MODULE_KIND } from "../mcp/host/contract";
import { McpEndpoint } from "../mcp/host/endpoint";
import { GenerationPeers } from "../mcp/host/generation-peers";
import { redactUrlForLog } from "../utils/redact-url";
import { daemonBuildId } from "./build";
import { spawnManagedChild } from "./children";
import {
	GENERATION_PROTOCOL,
	type GenerationInput,
	type GenerationOutput,
	type GenerationState,
	isGenerationModule,
} from "./generation-protocol";
import type { DaemonModule, ManagedChild, ModuleClient, ModuleContext, ModuleTunnel, ModuleUnit } from "./module";
import { DAEMON_MODULES } from "./modules";
import { openGenerationMcp, setMcpGenerationPeers } from "./modules/mcp";
import { moduleStateDir } from "./paths";
import { scopeKey } from "./protocol";

const TUNNEL_HIGH_WATER_BYTES = 1024 * 1024;
const SHUTDOWN_GRACE_MS = 2_000;

type Request = Extract<GenerationInput, { id: string }>;

interface HostedUnit {
	id: string;
	kind: string;
	scope: string;
	key: string;
	unit: ModuleUnit;
	/** Undefined until the opening reply can supply the initial state. */
	busy?: boolean;
	drain?: AbortController;
	detaching?: boolean;
}

/** Credit is returned by the public socket's drain, not by a successful write to the IPC pipe. */
class WorkerTunnel implements ModuleTunnel {
	#bytes = 0;
	#drain?: PromiseWithResolvers<void>;
	#onData?: (chunk: Uint8Array) => void;
	#onClose?: () => void;
	#closed = false;

	constructor(
		readonly id: string,
		readonly client: ModuleClient,
		readonly owner: HostedUnit,
		private readonly worker: GenerationWorker,
	) {}

	start(onData: (chunk: Uint8Array) => void, onClose: () => void): void {
		if (this.#onData) throw new Error("Tunnel already started");
		this.#onData = onData;
		this.#onClose = onClose;
		if (this.#closed) onClose();
	}

	push(chunk: Uint8Array): void {
		// attach installs the reader synchronously. Do not defer it behind a later drain frame.
		if (!this.#onData) throw new Error("Tunnel has no reader");
		this.worker.activity(this.owner, "receiving");
		this.#onData(chunk);
		this.worker.activity(this.owner);
	}

	send(data: string | Uint8Array): boolean {
		// The endpoint sends its final handoff notification during detach, before end.
		if (this.#closed) return false;
		this.#bytes += typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
		const drain = !this.#drain && this.#bytes >= TUNNEL_HIGH_WATER_BYTES;
		if (drain) this.#drain = Promise.withResolvers<void>();
		this.worker.activity(this.owner);
		this.worker.send({ type: "data", tunnel: this.id, data, drain });
		return !this.#drain;
	}

	drained(): Promise<void> {
		return this.#drain?.promise ?? Promise.resolve();
	}

	acknowledge(): void {
		this.#bytes = 0;
		this.#drain?.resolve();
		this.#drain = undefined;
	}

	close(): void {
		if (this.#closed) return;
		// After a committed handoff the drained client reconnects to the new owner.
		this.worker.send({ type: "end", tunnel: this.id });
		this.ended();
	}

	ended(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.worker.tunnels.delete(this.id);
		this.acknowledge();
		this.#onClose?.();
		this.worker.activity(this.owner);
	}
}

class GenerationWorker {
	readonly tunnels = new Map<string, WorkerTunnel>();
	readonly #modules = new Map<string, { module: DaemonModule; context: ModuleContext }>();
	readonly #units = new Map<string, HostedUnit>();
	readonly #children = new Set<ManagedChild>();
	readonly #peers = new GenerationPeers(message => this.send({ type: "peer", message }));
	readonly #finished = Promise.withResolvers<void>();
	#closing = false;

	async run(): Promise<void> {
		if (!process.send || !process.connected) throw new Error("Missing daemon generation IPC channel");
		unsetEnv(["NODE_CHANNEL_FD", "NODE_CHANNEL_SERIALIZATION_MODE"]);
		setProcessName("omp daemon generation");
		const parent = process.ppid;
		process.once("disconnect", this.#disconnect);
		process.on("message", this.#receive);
		const cleanup = postmortem.register("daemon-generation", () => this.#shutdown());
		const watchdog = setInterval(() => {
			if (process.ppid !== parent || !process.connected) this.#disconnect();
			// Background work (a cache refresh, for example) can settle without a final tunnel write.
			for (const entry of this.#units.values()) if (entry.busy) this.activity(entry);
		}, 1_000);
		try {
			setMcpGenerationPeers((id, spec) => this.#peers.forUnit(id, spec));
			const caps: Record<string, number> = {};
			for (const module of DAEMON_MODULES) {
				// A supervisor-owned module can also require a different public protocol.
				caps[module.kind] = module.version;
				if (!isGenerationModule(module.kind)) continue;
				const context = this.#context(module.kind);
				this.#modules.set(module.kind, { module, context });
				await module.init?.(context);
				if (this.#closing) return;
			}
			this.send({ type: "ready", protocol: GENERATION_PROTOCOL, build: daemonBuildId(), caps });
			await this.#finished.promise;
		} finally {
			try {
				await this.#shutdown();
			} finally {
				cleanup();
				clearInterval(watchdog);
				process.off("message", this.#receive);
				process.off("disconnect", this.#disconnect);
				if (process.connected) process.disconnect?.();
			}
		}
	}

	#disconnect = (): void => {
		void this.#shutdown();
	};

	#shutdown(): Promise<void> {
		if (this.#closing) return this.#finished.promise;
		this.#closing = true;
		void this.#dispose().then(this.#finished.resolve, this.#finished.reject);
		return this.#finished.promise;
	}

	async #dispose(): Promise<void> {
		// A stuck module must not strand this process or its process groups after the supervisor dies.
		const deadline = setTimeout(() => {
			for (const child of this.#children) child.kill("SIGKILL");
			process.exit(1);
		}, SHUTDOWN_GRACE_MS);
		// The supervisor no longer answers reverse RPCs, including those issued by stop().
		this.#peers.disconnect();
		for (const tunnel of this.tunnels.values()) tunnel.ended();
		await Promise.allSettled(
			Array.from(this.#units.values(), async entry => {
				this.#resume(entry);
				await entry.unit.stop("daemon generation exited");
			}),
		);
		await Promise.allSettled(Array.from(this.#modules.values(), async ({ module }) => module.dispose?.()));
		for (const child of this.#children) child.kill("SIGKILL");
		clearTimeout(deadline);
	}

	send(message: GenerationOutput): void {
		if (!process.connected || !process.send) return this.#disconnect();
		try {
			process.send(message, this.#sent);
		} catch (error) {
			if (process.connected) throw error;
			this.#disconnect();
		}
	}

	#sent = (error: Error | null): void => {
		if (error) this.#disconnect();
	};

	#context(kind: string): ModuleContext {
		const dir = moduleStateDir(kind);
		let created = false;
		return {
			get stateDir() {
				if (!created) {
					fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
					created = true;
				}
				return dir;
			},
			spawn: spec => {
				if (this.#closing) throw new Error("Daemon generation is stopping");
				const child = spawnManagedChild(spec);
				this.#children.add(child);
				void child.exited.then(
					() => this.#children.delete(child),
					() => this.#children.delete(child),
				);
				return child;
			},
			// No child fds cross the process boundary. MCP restores a proxy to the supervisor's peer.
			adoptChild: () => undefined,
			changed: id => {
				const entry = this.#units.get(id);
				if (entry?.kind === kind && entry.busy !== undefined && !entry.detaching) {
					this.send({ type: "state", unitId: id, state: this.#state(entry) });
				}
			},
			unit: (scope, key) => {
				const wanted = scopeKey(scope);
				for (const entry of this.#units.values()) {
					if (entry.kind === kind && entry.key === key && entry.scope === wanted) return entry.unit;
				}
				return undefined;
			},
		};
	}

	#state(entry: HostedUnit, busy = entry.unit.busy()): GenerationState {
		entry.busy = busy;
		return { label: entry.unit.label, pids: entry.unit.pids(), busy };
	}

	activity(entry: HostedUnit, phase?: "receiving"): void {
		if (entry.busy === undefined || entry.detaching || this.#units.get(entry.id) !== entry) return;
		const busy = phase === "receiving" || entry.unit.busy();
		if (entry.busy !== busy) this.send({ type: "state", unitId: entry.id, state: this.#state(entry, busy) });
	}

	#remove(entry: HostedUnit): void {
		if (this.#units.get(entry.id) !== entry) return;
		this.#units.delete(entry.id);
		for (const tunnel of this.tunnels.values()) if (tunnel.owner === entry) tunnel.close();
		if (entry.kind === MCP_MODULE_KIND) this.#peers.release(entry.id);
	}

	async #open(message: Extract<Request, { type: "open" }>): Promise<GenerationState> {
		const { request, kind } = message;
		const { unitId: id, key, scope } = request;
		const host = this.#modules.get(kind);
		if (!host) throw new Error(`Unknown daemon module ${kind}`);
		if (this.#units.has(id)) throw new Error(`Duplicate unit ${id}`);
		let unit: ModuleUnit;
		if (kind === MCP_MODULE_KIND) {
			try {
				unit = openGenerationMcp(host.context, request, message.restore);
			} catch (error) {
				this.#peers.release(id);
				throw error;
			}
		} else {
			unit = await host.module.open(host.context, request);
		}
		const entry: HostedUnit = { id, key, kind, scope: scopeKey(scope), unit };
		this.#units.set(id, entry);
		const ended = (exit: { exitCode?: number; reason?: string }): void => {
			if (this.#units.get(id) !== entry) return;
			this.#remove(entry);
			if (!entry.detaching && entry.busy !== undefined) this.send({ type: "exit", unitId: id, exit });
		};
		void unit.exited.then(ended, () => ended({ exitCode: 1, reason: "Daemon module failed" }));
		try {
			if (this.#closing) throw new Error("Daemon generation is stopping");
			await unit.ready;
			if (this.#units.get(id) !== entry) throw new Error(`Unit ${id} exited during open`);
			return this.#state(entry);
		} catch (error) {
			try {
				await unit.stop("open failed");
			} finally {
				this.#remove(entry);
			}
			throw error;
		}
	}

	#resume(entry: HostedUnit): void {
		if (!entry.drain) return;
		entry.drain.abort();
		entry.drain = undefined;
		entry.unit.cancelUpgrade?.();
		this.activity(entry);
	}

	async #request(message: Request): Promise<unknown> {
		if (message.type === "open") return this.#open(message);
		if (message.type === "call") {
			const { kind, target, method, params, client } = message;
			const host = this.#modules.get(kind);
			if (!host?.module.call) throw new Error(`Daemon module ${kind} has no calls`);
			if (!target) return host.module.call(host.context, method, params, client, undefined);
			const entry = this.#units.get(target.id);
			if (
				target.kind !== kind ||
				entry?.kind !== kind ||
				target.key !== entry.key ||
				scopeKey(target.scope) !== entry.scope
			) {
				throw new Error(`Unit ${target.id} is not a ${kind} unit`);
			}
			try {
				const pending = host.module.call(host.context, method, params, client, {
					snapshot: target,
					unit: entry.unit,
				});
				this.activity(entry);
				return await pending;
			} finally {
				this.activity(entry);
			}
		}
		const entry = this.#units.get(message.unitId);
		if (!entry) throw new Error(`Unknown unit ${message.unitId}`);
		const { unit } = entry;
		switch (message.type) {
			case "attach": {
				const tunnel = new WorkerTunnel(message.id, message.client, entry, this);
				this.tunnels.set(message.id, tunnel);
				try {
					await unit.attach(tunnel, message.channel);
					this.activity(entry);
				} catch (error) {
					tunnel.ended();
					throw error;
				}
				return;
			}
			case "flush":
				return unit.flush?.();
			case "stop":
				this.#resume(entry);
				return unit.stop(message.reason);
			case "resume":
				return this.#resume(entry);
			case "drain": {
				if (!(unit instanceof McpEndpoint)) throw new Error("Only MCP endpoints can drain");
				if (entry.drain) throw new Error("MCP endpoint already draining");
				const controller = new AbortController();
				entry.drain = controller;
				try {
					const pending = unit.beginUpgrade(controller.signal);
					this.activity(entry);
					await pending;
					controller.signal.throwIfAborted();
					return unit.snapshot().peer;
				} catch (error) {
					if (entry.drain === controller) this.#resume(entry);
					throw error;
				}
			}
			case "detach":
				if (!unit.detachForUpgrade) throw new Error("Unit does not support handoff");
				entry.detaching = true;
				try {
					await unit.detachForUpgrade();
					this.#remove(entry);
				} catch (error) {
					entry.detaching = false;
					throw error;
				}
		}
	}

	#receive = (data: unknown): void => {
		const message = data as GenerationInput;
		if (message.type === "peer") return this.#peers.receive(message.message);
		if (this.#closing) return;
		if ("id" in message) {
			// A drain must not block the data, peer replies, stop, or resume which can settle it.
			void this.#request(message)
				.then(value => this.send({ type: "reply", id: message.id, ok: true, value }))
				.catch(error => {
					const text = toError(error).message.replace(/https?:\/\/\S+/gi, url => redactUrlForLog(url, "omit"));
					const failure = normalizeMCPTransportError(text, { transport: "unknown", stage: "receive" });
					this.send({ type: "reply", id: message.id, ok: false, error: failure.message });
				});
			return;
		}
		switch (message.type) {
			case "data": {
				const tunnel = this.tunnels.get(message.tunnel);
				try {
					tunnel?.push(message.data);
				} catch {
					logger.warn("Daemon module rejected tunnel data");
					tunnel?.close();
				}
				return;
			}
			case "drained":
				return this.tunnels.get(message.tunnel)?.acknowledge();
			case "end":
				return this.tunnels.get(message.tunnel)?.ended();
			case "released": {
				const entry = this.#units.get(message.unitId);
				if (entry) {
					entry.unit.released?.(message.client);
					this.activity(entry);
				}
				return;
			}
			case "shutdown":
				void this.#shutdown();
		}
	};
}

/** Re-entered by the CLI's generation selector, never by a public daemon request. */
export async function runDaemonGeneration(): Promise<void> {
	await new GenerationWorker().run();
}
