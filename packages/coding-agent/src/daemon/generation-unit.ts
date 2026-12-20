/** A stable UnitTable entry. Only this unit's new attachments wait for its transfer. */
import { errorMessage, logger, withTimeout } from "@oh-my-pi/pi-utils";
import { MCP_MODULE_KIND } from "../mcp/host/contract";
import { PeerAnchor, type PeerUp } from "../mcp/host/generation-peers";
import type { McpPeerState, McpUpstreams } from "../mcp/host/peer";
import { mcpUpstreams } from "../mcp/host/peers";
import type { RemoteMcpHost } from "../mcp/host/remote-host";
import type { ApplicationGeneration } from "./generation";
import type { GenerationState } from "./generation-protocol";
import type { ModuleClient, ModuleContext, ModuleOpen, ModuleTunnel, ModuleUnit } from "./module";
import { mcpSpec } from "./modules/mcp";

type Exit = { exitCode?: number; reason?: string };

export class GenerationUnit implements ModuleUnit {
	readonly #exit = Promise.withResolvers<Exit>();
	readonly exited = this.#exit.promise;
	readonly ready = Promise.resolve();
	readonly #anchor?: PeerAnchor;
	readonly #upstreams?: McpUpstreams;
	readonly #remote?: RemoteMcpHost;
	readonly #kind: string;
	readonly #context: ModuleContext;
	readonly #request: ModuleOpen;
	readonly #active: () => ApplicationGeneration;
	#owner: ApplicationGeneration;
	#candidate?: ApplicationGeneration;
	#state?: GenerationState;
	#transfer?: Promise<void>;
	#stopping = false;
	#ended = false;

	constructor(
		kind: string,
		context: ModuleContext,
		request: ModuleOpen,
		owner: ApplicationGeneration,
		remote: RemoteMcpHost | undefined,
		active: () => ApplicationGeneration,
	) {
		this.#kind = kind;
		this.#context = context;
		this.#request = request;
		this.#active = active;
		this.#owner = owner;
		if (kind === MCP_MODULE_KIND) {
			const spec = mcpSpec(request.params);
			if (spec.transport !== "stdio") this.#remote = remote;
			this.#upstreams = spec.transport === "stdio" ? mcpUpstreams : remote!.forUnit(request.unitId, spec);
			this.#anchor = new PeerAnchor(this.#upstreams, context);
			this.#anchor.bind(owner.sendPeer);
		}
		owner.add(request.unitId, this);
	}

	get owner(): ApplicationGeneration {
		return this.#owner;
	}
	get label(): string {
		return this.#state!.label;
	}
	pids(): number[] {
		return this.#state!.pids;
	}
	busy(): boolean {
		return !!this.#transfer || !!this.#state?.busy;
	}

	/** The supervisor never serializes application data or credentials. */
	snapshot(): unknown {
		const remote = this.#upstreams?.remoteChild?.();
		return remote && { remote };
	}

	async open(): Promise<void> {
		try {
			this.#state = await this.#openOn(this.#owner);
			this.migrate();
		} catch (error) {
			this.ended(this.#owner, { exitCode: 1, reason: "Unit failed to open" });
			throw error;
		}
	}

	#openOn(worker: ApplicationGeneration, restore?: McpPeerState): Promise<GenerationState> {
		return worker.request({
			type: "open",
			id: crypto.randomUUID(),
			kind: this.#kind,
			request: this.#request,
			restore,
		});
	}

	peer(worker: ApplicationGeneration, message: PeerUp): void {
		if (!this.#ended && (worker === this.#owner || worker === this.#candidate))
			this.#anchor?.receive(message, worker.sendPeer);
	}

	changed(worker: ApplicationGeneration, state: GenerationState): void {
		if (this.#owner !== worker || !this.#state || this.#ended) return;
		this.#state = state;
		this.#context.changed(this.#request.unitId);
	}

	ended(worker: ApplicationGeneration, exit: Exit): void {
		if (worker !== this.#owner || this.#ended) return;
		this.#ended = true;
		worker.remove(this.#request.unitId);
		void this.#close(exit);
	}

	async #close(exit: Exit): Promise<void> {
		try {
			await this.#anchor?.close();
		} catch (error) {
			logger.warn("Could not close MCP transport", { error: errorMessage(error) });
		} finally {
			this.#remote?.release(this.#request.unitId);
			this.#exit.resolve(exit);
		}
	}

	async attach(tunnel: ModuleTunnel, channel?: string): Promise<void> {
		while (this.#transfer) await this.#transfer;
		if (tunnel.closed) return;
		if (this.#ended || this.#stopping) throw new Error("Daemon unit stopped");
		await this.#owner.attach(this.#request.unitId, tunnel, channel);
	}

	/** Retry a refused barrier when its participants change, not on each call or ACK. */
	disconnected(worker: ApplicationGeneration): void {
		if (worker !== this.#owner || !this.#anchor || this.#ended || this.#stopping) return;
		if (this.#transfer) void this.#transfer.then(() => this.migrate());
		else this.migrate();
	}

	released(client: ModuleClient): void {
		this.#owner.send({ type: "released", unitId: this.#request.unitId, client });
	}

	async stop(reason: string): Promise<void> {
		this.#stopping = true;
		if (this.#ended) return this.exited.then(() => {});
		const owner = this.#owner;
		try {
			await owner.request({ type: "stop", unitId: this.#request.unitId, id: crypto.randomUUID(), reason });
		} finally {
			this.ended(owner, { reason });
		}
	}

	flush(): Promise<void> {
		return this.#owner.request({ type: "flush", unitId: this.#request.unitId, id: crypto.randomUUID() });
	}

	migrate(): void {
		// Other application units retain their process-local state and retire on release.
		if (
			!this.#anchor ||
			this.#ended ||
			this.#stopping ||
			!this.#state ||
			this.#transfer ||
			this.#owner === this.#active()
		)
			return;
		const target = this.#active();
		this.#transfer = this.#move(this.#anchor)
			.catch(error => {
				if (!this.#stopping && !this.#ended)
					logger.warn("MCP endpoint stayed on its previous generation", { error: errorMessage(error) });
			})
			.finally(() => {
				this.#transfer = undefined;
				if (!this.#ended) this.#context.changed(this.#request.unitId);
				if (this.#active() !== target) this.migrate();
			});
	}

	async #move(anchor: PeerAnchor): Promise<void> {
		const source = this.#owner;
		const { unitId } = this.#request;
		try {
			// No deadline on the running tool. Its caller still owns timeout and cancellation.
			const peer = await source.request<McpPeerState | undefined>({
				type: "drain",
				unitId,
				id: crypto.randomUUID(),
			});
			if (this.#stopping || this.#ended) return;
			// Skip any intermediate builds that retired while this unit was busy.
			const next = this.#active();
			this.#candidate = next;
			next.add(unitId, this);
			const state = await withTimeout(this.#openOn(next, peer), 10_000, "MCP endpoint adoption timed out");
			if (!next.available || this.#stopping || this.#ended) throw new Error("MCP endpoint adoption interrupted");
			// Commit with no await between fencing the old peer and publishing its new owner.
			anchor.bind(next.sendPeer);
			this.#owner = next;
			this.#state = state;
			this.#candidate = undefined;
		} catch (error) {
			const candidate = this.#candidate;
			this.#candidate = undefined;
			if (candidate) {
				candidate.remove(unitId);
				void candidate.request({ type: "detach", unitId, id: crypto.randomUUID() }).catch(() => {});
			}
			if (!this.#stopping && !this.#ended) {
				anchor.bind(source.sendPeer);
				await source.request({ type: "resume", unitId, id: crypto.randomUUID() });
			}
			throw error;
		}
		// The successor can serve immediately. Detach only tears down the old tunnels.
		void source
			.request({ type: "detach", unitId, id: crypto.randomUUID() })
			.catch(error => {
				logger.warn("MCP endpoint detach failed", { error: errorMessage(error) });
			})
			.finally(() => source.remove(unitId));
	}
}
