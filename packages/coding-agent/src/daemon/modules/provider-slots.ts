/**
 * `provider-slots` daemon module: the in-flight request limits
 * (`providers.maxInFlightRequests`, plus auth-declared plan caps) shared by
 * every omp process of a config root, served to pi-ai as its
 * {@link ProviderSlotBroker}.
 *
 * One unit per config root (the tunnel key). A process attaches one tunnel
 * (LF-delimited JSON) and asks for a slot per request, naming its provider,
 * lane, and limit: the credential scope for plan-cap lanes (so processes
 * sharing one credential still meet), else `<config root>:<provider>`. The
 * unit grants requests in the order they asked while fewer than their limit
 * run in their lane (a request with a higher limit passes one with a
 * lower); a tunnel that closes gives back every slot it held or waited for,
 * so a process that died never holds one. A slot is a lease with no fencing
 * once the request is sent: tunnel loss frees the lane and grants the next
 * waiter while the running request keeps streaming, so the sharing is
 * best-effort, never a guarantee.
 *
 * The client half ({@link DaemonProviderSlots}) lives here too so both ends
 * of the contract stay in one file. pi-ai bounds each process before asking
 * it, so without a daemon, or until a lost one is back, limits still hold per
 * process and requests go ahead. After reattaching, the client announces
 * the requests it still runs, so the new unit counts them.
 *
 * The wire protocol stays v1: `lane` is an additive optional field. A v1
 * daemon ignores it and queues by provider inside the config root's unit; a
 * v1 client omits it and this unit derives `<config root>:<provider>`, so
 * mixed builds keep sharing ordinary limits across the upgrade. The
 * advertised version therefore does not bump for lanes.
 *
 * @example
 * configureProviderSlotBroker(new DaemonProviderSlots());
 */
import { configureProviderSlotBroker, hasProviderSlotBroker } from "@oh-my-pi/pi-ai/stream";
import type { ProviderSlotAcquireOptions, ProviderSlotBroker } from "@oh-my-pi/pi-ai/stream";
import { getConfigRootDir, isBunTestRuntime, isRecord, logger, toError } from "@oh-my-pi/pi-utils";
import { lineReader } from "../../irc/mesh-protocol";
import { daemonClient, openTunnel } from "../client";
import type { DaemonModule, ModuleTunnel, ModuleUnit } from "../module";
import { type DaemonClient, type DaemonTunnel, GLOBAL_SCOPE, type UnitPolicy } from "../protocol";

/** Unit kind and `caps` key. */
export const PROVIDER_SLOTS_KIND = "provider-slots";
/** Bumped only on incompatible changes to {@link SlotsUp} or {@link SlotsDown}. Credential lanes ride the additive optional `lane` field, so this stays v1. */
export const PROVIDER_SLOTS_VERSION = 1;
/** Bound on opening and attaching the unit once the daemon answered. */
const ATTACH_TIMEOUT_MS = 10_000;
/** After the unit could not be reached, requests go ahead without it for this long before a retry. */
const RETRY_MS = 60_000;

const POLICY: UnitPolicy = { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "none" };

/**
 * Process → unit. `release` gives a running request's slot back or withdraws
 * a pending `acquire`; `adopt` counts a request that already runs (it started
 * before this unit existed). `provider` is the v1 field every build sends;
 * `lane`, when present, names the queue instead (a credential scope for
 * plan-cap lanes) and older units ignore it. `priority`, when present, orders
 * the queue: higher first, FIFO within a level, strict; older units ignore it.
 */
type SlotsUp =
	| { t: "acquire"; id: number; provider: string; lane?: string; limit: number; priority?: number }
	| { t: "adopt"; id: number; provider: string; lane?: string }
	| { t: "release"; id: number };
/** Unit → process: request `id` may start. */
type SlotsDown = { t: "granted"; id: number };

function emit(tunnel: { send(data: string): boolean }, message: SlotsUp | SlotsDown): void {
	tunnel.send(`${JSON.stringify(message)}\n`);
}

/**
 * Neutral priority for requests without priority metadata (legacy clients):
 * the same level an ordinary main-session request carries, so undifferentiated
 * traffic competes FIFO among equals instead of being demoted to background.
 */
const DEFAULT_REQUEST_PRIORITY = 1;

/** A request waiting for a slot, with its tunnel's running requests (id → lane). */
interface Pending {
	tunnel: ModuleTunnel;
	running: Map<number, string>;
	id: number;
	lane: string;
	limit: number;
	priority: number;
}

/** All lanes of one config root's unit. */
class ProviderSlotsUnit implements ModuleUnit {
	readonly label = "provider request slots";
	readonly ready = Promise.resolve();
	readonly exited: Promise<{ exitCode?: number; reason?: string }>;
	readonly #exit = Promise.withResolvers<{ exitCode?: number; reason?: string }>();
	readonly #tunnels = new Set<ModuleTunnel>();
	/** Running requests per lane (provider, or credential scope when scoped). */
	readonly #counts = new Map<string, number>();
	/** Requests waiting for a slot, granted by effective priority (FIFO within a level). */
	#pending: Pending[] = [];
	/** The config root this unit serves (its routing key); lanes a v1 message omits derive from it. */
	readonly #key: string;

	constructor(key: string) {
		this.#key = key;
		this.exited = this.#exit.promise;
	}

	pids(): number[] {
		return [];
	}

	busy(): boolean {
		return this.#counts.size > 0 || this.#pending.length > 0;
	}

	attach(tunnel: ModuleTunnel): void {
		const running = new Map<number, string>();
		this.#tunnels.add(tunnel);
		tunnel.start(
			lineReader(message => {
				if (!isRecord(message) || typeof message.id !== "number") return;
				const id = message.id;
				if (message.t === "release") {
					this.#release(tunnel, running, id);
					return;
				}
				const lane =
					typeof message.lane === "string" && message.lane
						? message.lane
						: typeof message.provider === "string" && message.provider
							? `${this.#key}:${message.provider}`
							: undefined;
				if (lane === undefined) return;
				if (message.t === "adopt") {
					this.#start(running, id, lane);
				} else if (message.t === "acquire" && typeof message.limit === "number" && message.limit >= 1) {
					this.#pending.push({
						tunnel,
						running,
						id,
						lane,
						limit: message.limit,
						priority:
							typeof message.priority === "number" && Number.isFinite(message.priority)
								? message.priority
								: DEFAULT_REQUEST_PRIORITY,
					});
					this.#grant();
				}
			}),
			() => {
				this.#tunnels.delete(tunnel);
				for (const lane of running.values()) this.#finish(lane);
				running.clear();
				this.#pending = this.#pending.filter(request => request.tunnel !== tunnel);
				this.#grant();
			},
		);
	}

	#start(running: Map<number, string>, id: number, lane: string): void {
		running.set(id, lane);
		this.#counts.set(lane, (this.#counts.get(lane) ?? 0) + 1);
	}

	#finish(lane: string): void {
		const count = (this.#counts.get(lane) ?? 1) - 1;
		if (count > 0) this.#counts.set(lane, count);
		else this.#counts.delete(lane);
	}

	/** Give back request `id`'s slot, or take it out of the line. */
	#release(tunnel: ModuleTunnel, running: Map<number, string>, id: number): void {
		const lane = running.get(id);
		if (lane === undefined) {
			this.#pending = this.#pending.filter(request => request.tunnel !== tunnel || request.id !== id);
			return;
		}
		running.delete(id);
		this.#finish(lane);
		this.#grant();
	}

	/**
	 * Start every waiting request whose lane runs fewer than its limit, highest
	 * priority first. Mirrors the local lane in pi-ai's stream.ts: strict
	 * priority (an explicitly higher priority is never overridden), FIFO within
	 * a level via stable sort + enqueue-time tiebreak.
	 */
	#grant(): void {
		this.#pending.sort((a, b) => b.priority - a.priority);
		const pending: Pending[] = [];
		for (const request of this.#pending) {
			if ((this.#counts.get(request.lane) ?? 0) >= request.limit) {
				pending.push(request);
				continue;
			}
			this.#start(request.running, request.id, request.lane);
			emit(request.tunnel, { t: "granted", id: request.id });
		}
		this.#pending = pending;
	}

	async stop(reason: string): Promise<void> {
		this.#pending = [];
		this.#counts.clear();
		for (const tunnel of this.#tunnels) tunnel.close();
		this.#tunnels.clear();
		this.#exit.resolve({ reason });
	}
}

/** One provider-slots unit per config root (the tunnel key), as in v1. */
export const providerSlotsModule: DaemonModule = {
	kind: PROVIDER_SLOTS_KIND,
	version: PROVIDER_SLOTS_VERSION,
	policy: () => POLICY,
	open: (_context, request) => new ProviderSlotsUnit(request.key),
};

// ── Client half ──────────────────────────────────────────────────────

/** What a {@link DaemonProviderSlots} uses of the daemon connection. */
export type ProviderSlotsDaemon = Pick<DaemonClient, "welcome" | "open" | "release" | "attach" | "onReconnect">;

/** How a {@link DaemonProviderSlots} reaches the daemon and whose slots it shares; the defaults suit production. */
export interface DaemonProviderSlotsOptions {
	/** Reaches the daemon; default {@link daemonClient}, and none under the test runner. */
	connect?: () => Promise<ProviderSlotsDaemon | undefined>;
	/** Prefix for provider lanes, naming the processes that share their limits; default the config root. Scoped lanes use their credential scope instead. */
	key?: () => string;
}

/** A request of this process that holds or waits for a slot. */
interface SlotRequest {
	provider: string;
	lane: string;
	/** The in-flight limit this request acquired under; re-sent on reattach. */
	limit: number;
	/** Queue priority; re-sent on reattach so a re-queued request keeps its place. */
	priority: number;
	/** The link whose unit granted the admission; undefined for a fail-open. */
	admissionLink?: SlotsLink;
	/** Started: granted by the unit, or gone ahead without one. */
	running: boolean;
	/** Dispatched to the provider: genuinely active, not merely admitted. */
	dispatched: boolean;
	/** Ends the wait successfully; set while waiting. */
	grant?: () => void;
	/** Ends the wait with the abort reason; set while waiting. */
	fail?: (error: unknown) => void;
}

interface SlotsLink {
	daemon: ProviderSlotsDaemon;
	tunnel: DaemonTunnel;
	lease: string | undefined;
}

/** The test runner must never reach, or spawn, the user's daemon. */
async function connectDaemon(): Promise<ProviderSlotsDaemon | undefined> {
	return isBunTestRuntime() ? undefined : daemonClient();
}

/**
 * This process's side of the provider slots: each {@link acquire} waits until
 * fewer than its limit of requests in its lane run across processes (the
 * credential scope for scoped lanes, `<config root>:<provider>` otherwise).
 * Attaches to the unit on the first request and detaches once none holds or
 * waits for a slot; the open tunnel keeps a waiting process alive.
 */
export class DaemonProviderSlots implements ProviderSlotBroker {
	readonly #connect: () => Promise<ProviderSlotsDaemon | undefined>;
	readonly #key: () => string;
	#link: SlotsLink | undefined;
	/** The attempt to attach one, shared by the requests that started it. */
	#attaching: Promise<SlotsLink | undefined> | undefined;
	/** No attach attempt before this time: the last one failed. */
	#retryAt = 0;
	/** Subscribed to the daemon connection's reconnects. */
	#watchingReconnects = false;
	#nextId = 0;
	/** Requests holding or waiting for a slot, by id. */
	readonly #requests = new Map<number, SlotRequest>();

	constructor(options: DaemonProviderSlotsOptions = {}) {
		this.#connect = options.connect ?? connectDaemon;
		this.#key = options.key ?? getConfigRootDir;
	}

	/**
	 * Resolve with the slot's release once the unit grants it. Goes ahead at
	 * once when the daemon cannot be reached, and when the unit is lost while
	 * it waits. Rejects with the abort reason when `signal` aborts first.
	 */
	async acquire(
		provider: string,
		limit: number,
		signal?: AbortSignal,
		options?: ProviderSlotAcquireOptions,
	): Promise<() => void> {
		signal?.throwIfAborted();
		const lane = options?.scope || `${this.#key()}:${provider}`;
		const id = ++this.#nextId;
		const request: SlotRequest = {
			provider,
			lane,
			limit,
			priority: options?.priority ?? DEFAULT_REQUEST_PRIORITY,
			running: false,
			dispatched: false,
		};
		this.#requests.set(id, request);
		// Install the dispatch checkpoint on the caller's options: the dispatcher
		// invokes it once the request holds its local slot and is about to stream.
		// A dispatched request is adopted as running on reattach, and — the
		// checkpoint — an admission that predates the current connection is
		// rejected: the dispatcher then releases both slots and re-acquires, so a
		// stale fail-open or a grant from a replaced daemon can never dispatch
		// against the recovered one without fresh admission. While no link exists
		// the fail-open admission stays valid: genuine unavailability still lets
		// requests go ahead.
		const callerOnDispatch = options?.onDispatch;
		if (options) {
			options.onDispatch = () => {
				callerOnDispatch?.();
				if (this.#link !== undefined && request.admissionLink !== this.#link) {
					throw Object.assign(new Error("Provider-slot admission predates the current daemon connection"), {
						staleAdmission: true,
					});
				}
				request.dispatched = true;
			};
		}
		const release = (): void => {
			if (!this.#requests.delete(id)) return;
			const link = this.#link;
			if (!link) return;
			emit(link.tunnel, { t: "release", id });
			if (this.#requests.size === 0) this.#drop(link);
		};
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		request.grant = () => {
			request.grant = undefined;
			request.fail = undefined;
			request.running = true;
			resolve();
		};
		request.fail = (error: unknown) => {
			if (!request.grant) return;
			request.grant = undefined;
			request.fail = undefined;
			reject(error);
		};
		const onAbort = (): void => request.fail?.(signal?.reason);
		signal?.addEventListener("abort", onAbort, { once: true });
		void this.#attach().then(link => {
			// Settled (granted or aborted) while attaching.
			if (!request.grant) return;
			if (link && this.#link === link)
				emit(link.tunnel, { t: "acquire", id, provider, lane, limit, priority: request.priority });
			else request.grant();
		});
		try {
			await promise;
		} catch (error) {
			request.grant = undefined;
			request.fail = undefined;
			release();
			throw error;
		} finally {
			signal?.removeEventListener("abort", onAbort);
		}
		return release;
	}

	#attach(): Promise<SlotsLink | undefined> {
		if (this.#link) return Promise.resolve(this.#link);
		if (this.#attaching) return this.#attaching;
		if (Date.now() < this.#retryAt) return Promise.resolve(undefined);
		const attaching = this.#open()
			.catch((error: unknown) => {
				logger.debug("Daemon provider slots unavailable; limiting requests per process", {
					error: toError(error).message,
				});
				return undefined;
			})
			.then(link => {
				this.#attaching = undefined;
				if (!link) this.#retryAt = Date.now() + RETRY_MS;
				// Every request that asked for it was aborted meanwhile.
				else if (this.#requests.size === 0) this.#drop(link);
				return link;
			});
		this.#attaching = attaching;
		return attaching;
	}

	async #open(): Promise<SlotsLink | undefined> {
		const daemon = await this.#connect();
		// A daemon of another build may not serve this module or this protocol.
		if (daemon?.welcome.caps[PROVIDER_SLOTS_KIND] !== PROVIDER_SLOTS_VERSION) return undefined;
		const { tunnel, lease } = await openTunnel(
			daemon,
			{ kind: PROVIDER_SLOTS_KIND, scope: GLOBAL_SCOPE, key: this.#key() },
			AbortSignal.timeout(ATTACH_TIMEOUT_MS),
		);
		if (!this.#watchingReconnects) {
			this.#watchingReconnects = true;
			// A new daemon answers: the old one's leases and tunnels are gone.
			daemon.onReconnect(() => {
				this.#retryAt = 0;
				if (this.#link) this.#lost(this.#link);
				else if (this.#requests.size > 0) void this.#attach();
			});
		}
		const link: SlotsLink = { daemon, tunnel, lease };
		// Current before the tunnel can close, so a close is never missed.
		this.#link = link;
		tunnel.start(
			lineReader(message => {
				if (this.#link !== link || !isRecord(message) || message.t !== "granted") return;
				if (typeof message.id !== "number") return;
				const request = this.#requests.get(message.id);
				if (!request?.grant) return;
				request.admissionLink = link;
				request.grant();
			}),
			() => this.#lost(link),
		);
		// Re-sync the requests that outlived the previous link: only dispatched
		// ones are adopted as running. The rest — still queued locally, or gone
		// ahead on a fail-open while the link was lost — hold admissions that
		// predate this connection, and the dispatch checkpoint rejects those: the
		// dispatcher re-acquires through this unit's queue with the request's
		// priority, so a recovered lane grants by priority (a foreground waiter
		// first) and never counts a stream it did not admit. A fail-opened request
		// dispatching while no link exists at all stays valid — genuine
		// unavailability keeps the fallback — and is adopted once a link returns.
		for (const [id, request] of this.#requests) {
			if (request.dispatched) emit(tunnel, { t: "adopt", id, provider: request.provider, lane: request.lane });
		}
		return link;
	}

	/** The unit or its daemon went away: requests still running move to the next unit, so it counts them. */
	#lost(link: SlotsLink): void {
		if (this.#link !== link) return;
		this.#drop(link);
		if (this.#requests.size > 0) void this.#attach();
	}

	/**
	 * Let go of `link`: its slots go back to the unit, and requests waiting on
	 * it go ahead without one (running ones keep streaming either way).
	 */
	#drop(link: SlotsLink): void {
		if (this.#link !== link) return;
		this.#link = undefined;
		link.tunnel.close();
		if (link.lease) void link.daemon.release(link.lease).catch(() => {});
		for (const request of this.#requests.values()) request.grant?.();
	}
}

/**
 * Install the daemon-backed broker unless the host already configured one.
 * Subprocess entrypoints call this explicitly so they never depend on
 * session/settings import side effects to de-broker a process; the settings
 * module calls it too for hosts embedded without the CLI.
 */
export function installDaemonProviderSlotBroker(): void {
	if (!hasProviderSlotBroker()) configureProviderSlotBroker(new DaemonProviderSlots());
}
