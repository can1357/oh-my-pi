/** The supervisor alone owns public connections, leases and the board. Application
 * builds overlap on separate inherited pipes; a reply always goes to the caller
 * that submitted it, never to the build that happens to be current now. */
import { errorMessage, isRecord, logger, withTimeout } from "@oh-my-pi/pi-utils";
import { DAEMON_GENERATION_ARG } from "../cli/worker-selectors";
import { MCP_MODULE_KIND } from "../mcp/host/contract";
import type { PeerDown } from "../mcp/host/generation-peers";
import { RemoteMcpHost } from "../mcp/host/remote-host";
import {
	createWorkerSubprocess,
	resolveCliEntryCmd,
	type SpawnedSubprocess,
	workerEnvFromParent,
} from "../subprocess/worker-client";
import {
	GENERATION_PROTOCOL,
	type GenerationInput,
	type GenerationOutput,
	isGenerationModule,
} from "./generation-protocol";
import { GenerationUnit } from "./generation-unit";
import type { DaemonModule, ModuleTunnel } from "./module";
import { compareDaemonBuilds, parseDaemonBuild } from "./protocol";

type Ready = Extract<GenerationOutput, { type: "ready" }>;
type Request = Extract<GenerationInput, { id: string }>;
type Activation = "active" | "busy" | "replace";

export class ApplicationGeneration {
	readonly #worker: SpawnedSubprocess<GenerationOutput>;
	readonly #startup = Promise.withResolvers<Ready>();
	readonly #pending = new Map<string, PromiseWithResolvers<unknown>>();
	readonly #units = new Map<string, GenerationUnit>();
	readonly #tunnels = new Map<string, ModuleTunnel>();
	readonly command: string[];
	readonly startedAt = Date.now();
	#retiring = false;
	#closed = false;
	#failed = false;
	#info?: Ready;

	constructor(command: string[], onExit: (worker: ApplicationGeneration) => void) {
		this.command = command;
		this.#worker = createWorkerSubprocess<GenerationOutput>({
			spawnCommand: { cmd: [...command, DAEMON_GENERATION_ARG] },
			env: workerEnvFromParent(),
			exitLabel: "daemon generation",
			unref: false,
			reportCleanExit: true,
		});
		this.#worker.inbound.add(message => this.#receive(message));
		void this.#worker.disconnected.then(() => {
			this.#failed = true;
			const error = new Error("Daemon generation disconnected");
			this.#startup.reject(error);
			for (const pending of this.#pending.values()) pending.reject(error);
			this.#pending.clear();
			for (const tunnel of this.#tunnels.values()) tunnel.close();
			this.#tunnels.clear();
			onExit(this);
			for (const unit of this.#units.values()) unit.ended(this, { exitCode: 1, reason: error.message });
			this.#units.clear();
		});
	}

	get pid(): number {
		return this.#worker.proc.pid;
	}
	get build(): string {
		return this.#info!.build;
	}
	get available(): boolean {
		return !this.#failed && !this.#closed && this.#worker.proc.exitCode === null;
	}

	/** A valid candidate with a newer public module protocol needs a new supervisor too. */
	async ready(modules: readonly DaemonModule[]): Promise<"compatible" | "replace"> {
		const info = await withTimeout(this.#startup.promise, 15_000, "Daemon generation startup timed out");
		if (
			!this.available ||
			info.protocol !== GENERATION_PROTOCOL ||
			typeof info.build !== "string" ||
			!Bun.semver.satisfies(parseDaemonBuild(info.build).version, "* || >=0.0.0-0") ||
			!isRecord(info.caps)
		) {
			throw new Error("Incompatible daemon generation");
		}
		let compatible = true;
		for (const module of modules) {
			const version = info.caps[module.kind];
			if (!Number.isSafeInteger(version) || version < module.version) {
				throw new Error(`Incompatible daemon module: ${module.kind}`);
			}
			if (version > module.version) compatible = false;
		}
		this.#info = info;
		return compatible ? "compatible" : "replace";
	}

	#receive(message: GenerationOutput): void {
		switch (message.type) {
			case "ready":
				this.#startup.resolve(message);
				break;
			case "reply": {
				const pending = this.#pending.get(message.id);
				if (message.ok) pending?.resolve(message.value);
				else pending?.reject(new Error(message.error));
				break;
			}
			case "state":
				this.#units.get(message.unitId)?.changed(this, message.state);
				break;
			case "exit":
				this.#units.get(message.unitId)?.ended(this, message.exit);
				break;
			case "peer":
				this.#units.get(message.message.unitId)?.peer(this, message.message);
				break;
			case "data": {
				const tunnel = this.#tunnels.get(message.tunnel);
				if (!tunnel) break;
				tunnel.send(message.data);
				if (message.drain)
					void tunnel.drained().then(
						() => {
							if (this.#tunnels.has(message.tunnel)) this.send({ type: "drained", tunnel: message.tunnel });
						},
						() => tunnel.close(),
					);
				break;
			}
			case "end":
				this.#tunnels.get(message.tunnel)?.close();
				break;
		}
	}

	readonly sendPeer = (message: PeerDown): void => this.send({ type: "peer", message });

	send(message: GenerationInput): void {
		if (!this.available) return;
		try {
			this.#worker.proc.send(message);
		} catch {
			// A broken channel cannot safely replay a request or skip part of a tunnel.
			this.kill();
		}
	}

	async request<T>(message: Request): Promise<T> {
		if (!this.available) throw new Error("Daemon generation unavailable");
		const pending = Promise.withResolvers<unknown>();
		this.#pending.set(message.id, pending);
		try {
			this.send(message);
			return (await pending.promise) as T;
		} finally {
			this.#pending.delete(message.id);
			this.#collect();
		}
	}

	async attach(unitId: string, tunnel: ModuleTunnel, channel?: string): Promise<void> {
		const id = crypto.randomUUID();
		this.#tunnels.set(id, tunnel);
		const attached = this.request<void>({ type: "attach", id, unitId, client: tunnel.client, channel });
		// The attach frame must precede even bytes buffered before start().
		tunnel.start(
			data => this.send({ type: "data", tunnel: id, data }),
			() => {
				if (!this.#tunnels.delete(id)) return;
				this.send({ type: "end", tunnel: id });
				this.#units.get(unitId)?.disconnected(this);
			},
		);
		await attached;
	}

	add(id: string, unit: GenerationUnit): void {
		this.#units.set(id, unit);
	}
	remove(id: string): void {
		this.#units.delete(id);
		this.#collect();
	}

	retire(): void {
		this.#retiring = true;
		this.#collect();
	}

	#collect(): void {
		if (this.#retiring && !this.#units.size && !this.#pending.size) void this.shutdown();
	}

	kill(): void {
		if (this.#failed) return;
		this.#worker.intentionalExit.value = true;
		this.#worker.proc.kill("SIGKILL");
	}

	async shutdown(): Promise<void> {
		if (this.#closed || this.#failed) return;
		this.send({ type: "shutdown" });
		this.#closed = true;
		try {
			await withTimeout(this.#worker.proc.exited, 3_000, "Daemon generation did not exit");
		} catch {
			this.kill();
		}
	}
}

/** Only publication changes admission. A slow or failed candidate owns no client work. */
export class GenerationPool {
	readonly #modules: readonly DaemonModule[];
	readonly #live = new Set<ApplicationGeneration>();
	readonly #units = new Set<GenerationUnit>();
	#current?: ApplicationGeneration;
	#starting?: Promise<Activation>;
	#remote?: RemoteMcpHost;
	#closing = false;
	readonly modules: DaemonModule[];

	constructor(
		modules: readonly DaemonModule[],
		resumed: boolean,
		private readonly onUnavailable: () => void,
	) {
		this.#modules = modules;
		this.modules = modules.map(module => {
			const { kind } = module;
			if (!isGenerationModule(kind)) return module;
			return {
				kind,
				version: module.version,
				policy: module.policy,
				handoff: module.handoff,
				// Old daemons can still exec into this router with inherited pipes.
				// Restored endpoints keep their original owner until their last lease.
				restore: resumed ? module.restore : undefined,
				dispose: resumed ? module.dispose : undefined,
				init: async context => {
					if (resumed) await module.init?.(context);
					if (kind === MCP_MODULE_KIND) {
						this.#remote = new RemoteMcpHost(context);
						this.#remote.activate(this.active.command);
					}
				},
				open: async (context, request) => {
					const unit = new GenerationUnit(kind, context, request, this.active, this.#remote, () => this.active);
					this.#units.add(unit);
					void unit.exited.then(() => this.#units.delete(unit));
					await unit.open();
					return unit;
				},
				call:
					module.call &&
					((_context, method, params, client, target) => {
						const owner = target?.unit instanceof GenerationUnit ? target.unit.owner : this.active;
						return owner.request({
							type: "call",
							id: crypto.randomUUID(),
							kind,
							method,
							params,
							client,
							target: target?.snapshot,
						});
					}),
			};
		});
	}

	get active(): ApplicationGeneration {
		if (!this.#current) throw new Error("No active daemon generation");
		return this.#current;
	}

	get starting(): boolean {
		return this.#starting !== undefined;
	}

	start(command = resolveCliEntryCmd(), upgradeBuild?: string): Promise<Activation> {
		if (this.#starting || this.#closing) return Promise.resolve("busy");
		this.#starting = this.#activate(command, upgradeBuild).finally(() => {
			this.#starting = undefined;
		});
		return this.#starting;
	}

	async #activate(command: string[], upgradeBuild?: string): Promise<Activation> {
		const candidate = new ApplicationGeneration(command, worker => {
			this.#live.delete(worker);
			if (this.#closing || this.#current !== worker) return;
			// Let an already-starting candidate win. If it fails too, restore
			// admission from the last good command, never replaying a request.
			void this.#recover(worker).catch(error => {
				if (this.#closing || this.#current !== worker) return;
				logger.error("Daemon generation restart failed", { error: errorMessage(error) });
				this.onUnavailable();
			});
		});
		this.#live.add(candidate);
		try {
			const readiness = await candidate.ready(this.#modules);
			const order = this.#current && compareDaemonBuilds(candidate.build, this.#current.build);
			if (this.#closing || !candidate.available || (order !== undefined && order < 0)) {
				throw new Error("Daemon generation cannot replace the active build");
			}
			if (readiness === "replace") {
				// Only a verified upgrade can retire the supervisor, never startup or crash recovery.
				if (candidate.build !== upgradeBuild || order === undefined || order <= 0) {
					throw new Error("Daemon candidate does not match the requested upgrade");
				}
				candidate.kill();
				return "replace";
			}
		} catch (error) {
			candidate.kill();
			throw error;
		}
		const previous = this.#current;
		this.#current = candidate;
		this.#remote?.activate(command);
		previous?.retire();
		for (const unit of this.#units) unit.migrate();
		return "active";
	}

	async #recover(worker: ApplicationGeneration): Promise<void> {
		while (this.#starting) await this.#starting.catch(() => {});
		if (this.#current === worker && !this.#closing) await this.start(worker.command);
	}
	async shutdown(): Promise<void> {
		this.#closing = true;
		await Promise.all(Array.from(this.#live, worker => worker.shutdown()));
		this.#remote?.close();
	}
}
